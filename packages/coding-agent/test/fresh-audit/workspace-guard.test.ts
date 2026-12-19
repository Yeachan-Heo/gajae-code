import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolCallBlockedError } from "@gajae-code/agent-core";
import { zipSync } from "fflate";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { checkFreshAuditToolCall, freshAuditWorkspaceGuard } from "../../src/fresh-audit/workspace-guard";
import { SessionManager } from "../../src/session/session-manager";
import { FindTool, type FindToolDetails } from "../../src/tools/find";
import type { ToolSession } from "../../src/tools/index";
import { ReadTool, type ReadToolDetails } from "../../src/tools/read";
import { SearchTool, type SearchToolDetails } from "../../src/tools/search";
import { EventBus } from "../../src/utils/event-bus";

const canSymlink = (() => {
	const probe = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-symlink-probe-"));
	const target = path.join(probe, "target");
	try {
		fs.writeFileSync(target, "");
		fs.symlinkSync(target, path.join(probe, "link"), "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" || code === "EPERM" || code === "EACCES") return false;
		throw error;
	} finally {
		fs.rmSync(probe, { recursive: true, force: true });
	}
})();

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
	base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-guard-")));
	root = path.join(base, "workspace");
	outside = path.join(base, "outside");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
	fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
	if (canSymlink) {
		fs.symlinkSync(outside, path.join(root, "escape"));
		fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "secret-link.txt"));
		fs.symlinkSync(outside, path.join(root, "docs (old)"));
	}
});

afterEach(() => {
	fs.rmSync(base, { recursive: true, force: true });
});

function toolSession(cwd: string, skipIgnoreFiles = true): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 }),
		findSkipsSymlinks: true,
		skipIgnoreFiles,
	} as ToolSession;
}

async function findPaths(cwd: string, skipSymlinks: boolean, limit?: number): Promise<string[]> {
	const tool = new FindTool({ cwd, findSkipsSymlinks: skipSymlinks } as unknown as ToolSession);
	const result = await tool.execute("find", { paths: ["**/*"], ...(limit ? { limit } : {}) });
	return (result.details?.files ?? []).map(file => file.replaceAll("\\", "/"));
}

describe("the audit's find", () => {
	it.skipIf(!canSymlink)("leaves symlinks out instead of classifying them by their target", async () => {
		// Classified by its target, a link to an outside file is listed as a file.
		expect(await findPaths(root, false)).toContain("secret-link.txt");
		expect(await findPaths(root, true)).toEqual(["src/a.ts"]);
	});

	it("does not let directories use up the limit", async () => {
		fs.mkdirSync(path.join(root, "newer-a"));
		fs.mkdirSync(path.join(root, "newer-b"));
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(path.join(root, "src", "a.ts"), old, old);
		expect(await findPaths(root, true, 1)).toEqual(["src/a.ts"]);
	});
});

describe("the audit's recursive find, search, and read", () => {
	// The workspace's ignore files point outside it. Applied, they would hide `hidden.txt`; the walk must
	// not open them at all (a UNC target would send credentials on Windows), so `hidden.txt` stays listed.
	function linkIgnoreFiles(): void {
		fs.writeFileSync(path.join(outside, "ignore-rules"), "hidden.txt\n");
		fs.writeFileSync(path.join(root, "src", "hidden.txt"), "needle\n");
		for (const name of [".gitignore", ".ignore"]) {
			fs.symlinkSync(path.join(outside, "ignore-rules"), path.join(root, name));
		}
		fs.mkdirSync(path.join(root, ".git"));
	}
	async function found(skipIgnoreFiles: boolean): Promise<string[]> {
		const result = await new FindTool(toolSession(root, skipIgnoreFiles)).execute("find", {
			paths: ["src/**/*.txt"],
		});
		return (result.details?.files ?? []).map(file => file.replaceAll("\\", "/"));
	}
	async function searched(skipIgnoreFiles: boolean): Promise<string> {
		const result = await new SearchTool(toolSession(root, skipIgnoreFiles)).execute("search", {
			pattern: "needle",
			paths: ["src"],
			// The model asks for ignore rules explicitly; the audit session overrides it.
			gitignore: true,
		});
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	}

	it.skipIf(!canSymlink)("apply no ignore file, even one the call asks for", async () => {
		linkIgnoreFiles();
		// Outside the audit the linked rules apply, which is the read the audit must not make.
		expect(await found(false)).toEqual([]);
		expect(await searched(false)).not.toContain("hidden.txt");
		expect(await found(true)).toEqual(["src/hidden.txt"]);
		expect(await searched(true)).toContain("hidden.txt");
	});

	// A missing read normally tries a workspace-wide suffix match, which applies ignore files.
	// Both the guard and the audit tool must refuse the missing literal.
	it.skipIf(!canSymlink)("read makes no suffix-match walk for a missing path", async () => {
		linkIgnoreFiles();
		fs.mkdirSync(path.join(root, "src", "deep"));
		fs.writeFileSync(path.join(root, "src", "deep", "note.txt"), "found by suffix\n");
		expect(checkFreshAuditToolCall("read", { path: "src/a.ts:deep/note.txt" }, root)).toContain("does not exist");
		const read = (skipIgnoreFiles: boolean, target: string) =>
			new ReadTool(toolSession(root, skipIgnoreFiles)).execute("read", { path: target });
		const text = (result: Awaited<ReturnType<typeof read>>) =>
			result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		// Outside the audit the fallback walks the workspace and resolves the suffix.
		expect(text(await read(false, "deep/note.txt"))).toContain("found by suffix");
		await expect(read(true, "deep/note.txt")).rejects.toThrow("not found");
		await expect(read(true, "src/a.ts:deep/note.txt")).rejects.toThrow("not found");
	});
});

describe("checkFreshAuditToolCall", () => {
	it("allows workspace paths, read selectors, and artifact references", () => {
		for (const target of ["src/a.ts", "./src/a.ts:1-5", path.join(root, "src", "a.ts"), ".", "artifact://12"]) {
			expect(checkFreshAuditToolCall("read", { path: target }, root)).toBeUndefined();
		}
		expect(checkFreshAuditToolCall("search", { pattern: "a", paths: ["src", "src/**/*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("search", { pattern: "a" }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["src/**/*.ts"] }, root)).toBeUndefined();
	});

	it("refuses absolute, parent, home, and URL reads outside the workspace", () => {
		for (const target of [
			path.join(outside, "secret.txt"),
			"../outside/secret.txt",
			"src/../../outside/secret.txt",
			"~/.ssh/id_ed25519",
			"/etc/passwd",
			`file://${path.join(outside, "secret.txt")}`,
			"https://example.com/exfil?q=secret",
			"local://notes.md",
			"agent://0-Main",
			// `read` fetches a bare `www.` path as https, even when its `:` prefix exists in the workspace.
			"www.attacker.example/x:secret-data",
			"www.example.com",
		]) {
			expect(checkFreshAuditToolCall("read", { path: target }, root)).toContain("outside the audited workspace");
		}
	});

	it.skipIf(!canSymlink)("refuses symlink escapes, even for paths below the link", () => {
		expect(checkFreshAuditToolCall("read", { path: "escape/secret.txt" }, root)).toContain(
			"outside the audited workspace",
		);
		expect(checkFreshAuditToolCall("read", { path: "secret-link.txt" }, root)).toContain(
			"outside the audited workspace",
		);
		expect(checkFreshAuditToolCall("search", { pattern: "secret", paths: ["escape"] }, root)).toContain(
			"outside the audited workspace",
		);
	});

	it.skipIf(!canSymlink || process.platform === "win32")(
		"refuses a network symlink before following its target",
		() => {
			const link = "network-link";
			fs.symlinkSync("//attacker/share", path.join(root, link));
			const realpath = spyOn(fs, "realpathSync");
			const lstat = spyOn(fs, "lstatSync");
			try {
				const refusal = checkFreshAuditToolCall("find", { paths: [`${link}/subdir/*.txt`] }, root);
				const realpathTargets = realpath.mock.calls.map(([arg]) => String(arg));
				const lstatTargets = lstat.mock.calls.map(([arg]) => String(arg));
				expect(realpathTargets.filter(target => target.includes(link) || target.includes("attacker"))).toEqual([]);
				expect(
					lstatTargets.filter(target => target.includes(`${link}${path.sep}`) || target.includes("attacker")),
				).toEqual([]);
				expect(refusal).toContain("outside the audited workspace");
			} finally {
				lstat.mockRestore();
				realpath.mockRestore();
			}
		},
	);

	it.skipIf(!canSymlink)("allows in-workspace symlinks and confines nonexistent tails", () => {
		fs.symlinkSync("src", path.join(root, "src-link"));
		fs.symlinkSync(path.join(root, "src-link"), path.join(root, "src-link-chain"));
		fs.symlinkSync("src/missing", path.join(root, "dangling-link"));
		fs.symlinkSync(path.join(outside, "missing"), path.join(root, "dangling-escape"));
		expect(checkFreshAuditToolCall("read", { path: "src-link-chain/a.ts" }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["src-link/not-yet/*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["dangling-link/not-yet/*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["dangling-escape/not-yet/*.ts"] }, root)).toContain(
			"outside the audited workspace",
		);
	});

	it.skipIf(!canSymlink)(
		"refuses parent components written in an absolute path, which Windows resolves before following links",
		() => {
			// On Windows `missing\\..\\escape` and `src\\..\\escape` both open through the link `escape`.
			for (const input of [`${root}/missing/../escape/secret.txt`, `${root}/src/../escape/secret.txt`]) {
				expect(checkFreshAuditToolCall("read", { path: input }, root)).toContain("outside the audited workspace");
			}
			expect(checkFreshAuditToolCall("find", { paths: [`${root}/missing/../escape/*.txt`] }, root)).toContain(
				"outside the audited workspace",
			);
			// The same through a link: nothing below a missing component can be walked.
			fs.symlinkSync([root, "missing", "..", "escape"].join(path.sep), path.join(root, "missing-then-up"));
			expect(checkFreshAuditToolCall("find", { paths: ["missing-then-up/*.txt"] }, root)).toContain(
				"outside the audited workspace",
			);
			// A relative path is normalized before the walk, so its parent components stay allowed.
			expect(checkFreshAuditToolCall("read", { path: "src/../src/a.ts" }, root)).toBeUndefined();
		},
	);

	it.skipIf(!canSymlink)("checks symlinks before handling parent components", () => {
		fs.symlinkSync(["escape", "..", "src"].join(path.sep), path.join(root, "indirect-escape"));
		for (const pattern of ["indirect-escape/*.ts", `${root}/escape/../src/*.ts`]) {
			expect(checkFreshAuditToolCall("find", { paths: [pattern] }, root)).toContain("outside the audited workspace");
		}
	});

	it.skipIf(!canSymlink)("allows symlinks inside a workspace opened through an alias", () => {
		const alias = path.join(base, "workspace-alias");
		fs.symlinkSync(root, alias);
		fs.symlinkSync(path.join(alias, "src"), path.join(root, "src-link"));
		expect(checkFreshAuditToolCall("read", { path: "src-link/a.ts" }, alias)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["escape/*.txt"] }, alias)).toContain(
			"outside the audited workspace",
		);
	});

	it("refuses missing paths instead of fuzzy-matching them", () => {
		expect(checkFreshAuditToolCall("read", { path: "src/missing-yet.ts" }, root)).toContain("does not exist");
		expect(checkFreshAuditToolCall("read", { path: "secret.txt" }, root)).toContain("does not exist");
	});

	it("refuses a glob with a parent component, and allows dots inside a name", () => {
		for (const glob of ["src/*/../*.ts", "src/**/..", "src/{..,x}/*.ts"]) {
			for (const [tool, input] of [
				["find", { paths: [glob] }],
				["search", { pattern: "x", paths: [glob] }],
			] as const) {
				expect(checkFreshAuditToolCall(tool, input, root)).toContain("glob climbs out of its base directory");
			}
		}
		for (const glob of ["src/foo..*.ts", "src/**/a..b*", "src/*...ts"]) {
			expect(checkFreshAuditToolCall("find", { paths: [glob] }, root)).toBeUndefined();
			expect(checkFreshAuditToolCall("search", { pattern: "x", paths: [glob] }, root)).toBeUndefined();
		}
	});

	it("refuses globs and selectors that climb out, and malformed path arguments", () => {
		expect(checkFreshAuditToolCall("find", { paths: ["src/**/../../../outside/*"] }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: [`${outside}/*.txt`] }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("read", { path: `${outside}/secret.txt:1-5` }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("read", {}, root)).toContain("requires a workspace path");
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: "src" }, root)).toContain("must be strings");
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: [1] }, root)).toContain("must be strings");
	});

	it("refuses bash regardless of arguments", () => {
		for (const input of [{ command: "git status" }, {}]) {
			expect(checkFreshAuditToolCall("bash", input, root)).toBe("bash is not available to the premise audit");
		}
	});

	it("leaves tools without path arguments alone", () => {
		expect(checkFreshAuditToolCall("yield", { result: { data: {} } }, root)).toBeUndefined();
	});
});

describe("freshAuditWorkspaceGuard through the extension runner", () => {
	async function guardedTools(cwd = root, artifactsDir?: string) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			freshAuditWorkspaceGuard(cwd),
			cwd,
			new EventBus(),
			runtime,
			"<inline-0>",
		);
		const runner = new ExtensionRunner([extension], runtime, cwd, SessionManager.inMemory(), {} as never);
		const session = { ...toolSession(cwd), getArtifactsDir: () => artifactsDir ?? null };
		return {
			read: new ExtensionToolWrapper<ReadTool["parameters"], ReadToolDetails>(new ReadTool(session), runner),
			search: new ExtensionToolWrapper<SearchTool["parameters"], SearchToolDetails>(new SearchTool(session), runner),
			find: new ExtensionToolWrapper<FindTool["parameters"], FindToolDetails>(new FindTool(session), runner),
		};
	}

	async function withoutPathProbes(cwd: string, check: () => Promise<void>, literal?: string): Promise<void> {
		// Disarm calls that would follow links, so even a failing test cannot touch the outside fixture.
		const unexpectedProbe = () => {
			throw new Error("unexpected filesystem probe");
		};
		const accessSync = fs.accessSync;
		const access = spyOn(fs, "accessSync").mockImplementation((target, mode) => {
			if (target !== literal) unexpectedProbe();
			accessSync(target, mode);
		});
		const probes = [
			spyOn(fs, "existsSync").mockImplementation(unexpectedProbe),
			spyOn(fs, "statSync").mockImplementation(unexpectedProbe),
			spyOn(fs, "openSync").mockImplementation(unexpectedProbe),
			spyOn(fs.promises, "stat").mockImplementation(unexpectedProbe),
			spyOn(fs.promises, "readFile").mockImplementation(unexpectedProbe),
			spyOn(fs.promises, "open").mockImplementation(unexpectedProbe),
			spyOn(Bun, "file").mockImplementation(unexpectedProbe),
		];
		const lstat = spyOn(fs, "lstatSync");
		try {
			await check();
			for (const probe of probes) expect(probe).not.toHaveBeenCalled();
			expect(access.mock.calls.map(([target]) => target).filter(target => target !== literal)).toEqual([]);
			// lstat may verify the workspace itself or walk the literal, but never an alternate spelling.
			const scope = literal === undefined ? cwd : path.resolve(literal);
			const targets = lstat.mock.calls.map(([target]) => String(target));
			expect(targets.filter(target => !`${scope}${path.sep}`.startsWith(`${target}${path.sep}`))).toEqual([]);
		} finally {
			access.mockRestore();
			lstat.mockRestore();
			for (const probe of probes) probe.mockRestore();
		}
	}

	it("reads exact paths and selectors and keeps a partial paths array within the workspace", async () => {
		const { read, search, find } = await guardedTools();
		const text = (result: { content: { type: string; text?: string }[] }) =>
			result.content.map(part => part.text ?? "").join("");
		for (const file of ["src/a.ts", "src/a.ts:1:raw", path.join(root, "src", "a.ts")]) {
			expect(text(await read.execute("read", { path: file }))).toContain("export const a = 1;");
		}
		await expect(read.execute("read", { path: "src/missing.ts:1" })).rejects.toBeInstanceOf(ToolCallBlockedError);
		const paths = ["not-present", "src/**/*.ts"];
		expect(text(await search.execute("search", { pattern: "export const", paths }))).toContain("a.ts");
		expect(text(await search.execute("search", { pattern: "export const" }))).toContain("a.ts");
		const found = await find.execute("find", { paths });
		expect(found.details?.files).toEqual(["src/a.ts"]);
		expect(found.details?.missingPaths).toEqual(["not-present"]);
	});

	it.skipIf(!canSymlink || process.platform === "win32")(
		"refuses leading- and trailing-space links without probing either spelling",
		async () => {
			const { read, search } = await guardedTools();
			fs.writeFileSync(path.join(root, "notes.txt"), "workspace content\n");
			const names = [" notes.txt", "notes.txt "];
			for (const name of names) fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, name));
			await withoutPathProbes(root, async () => {
				for (const name of names) {
					await expect(read.execute("read", { path: name })).rejects.toThrow("use a literal workspace path");
					await expect(search.execute("search", { pattern: "notes", paths: [name] })).rejects.toThrow(
						"use a literal workspace path",
					);
				}
			});
		},
	);

	it.skipIf(!canSymlink)("refuses archive selectors before probing alternate archive spellings", async () => {
		const { read, search } = await guardedTools();
		const archive = zipSync({ "sample.txt": new TextEncoder().encode("fixture contents\n") });
		const archivePath = path.join(outside, "sample.zip");
		fs.writeFileSync(archivePath, archive);
		fs.writeFileSync(path.join(root, "src", "ordinary.zip"), archive);
		fs.symlinkSync(archivePath, path.join(root, "it’s.zip"));
		const listing = await read.execute("read", { path: "src/ordinary.zip" });
		expect(listing.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("sample.txt") }));
		await withoutPathProbes(root, async () => {
			for (const selector of ["it's.zip:sample.txt", "src/ordinary.zip:"]) {
				await expect(search.execute("search", { pattern: "sample", paths: [selector, "src"] })).rejects.toThrow(
					"archive member selectors",
				);
				await expect(read.execute("read", { path: selector })).rejects.toThrow("archive member selectors");
			}
		});
	});

	it.skipIf(!canSymlink || process.platform === "win32")(
		"refuses shell-escaped alternate reads whether the outside target exists or is missing",
		async () => {
			const { read } = await guardedTools();
			const target = "docs\\ \\(old\\)/secret.txt";
			const literal = path.join(root, target);
			const denied = async () => {
				await expect(read.execute("read", { path: target })).rejects.toThrow("does not exist");
			};
			await withoutPathProbes(root, denied, literal);
			fs.unlinkSync(path.join(outside, "secret.txt"));
			await withoutPathProbes(root, denied, literal);
		},
	);

	it("reads existing Unicode and apostrophe paths in a Unicode and apostrophe workspace", async () => {
		const cwd = path.join(base, "문서 Joe's", "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const { read } = await guardedTools(cwd);
		for (const [name, content] of [
			["café.txt", "Cafe text"],
			["기획서.md", "Project plan"],
			["it's.md", "Apostrophe text"],
		]) {
			fs.writeFileSync(path.join(cwd, name), `${content}\n`);
			const result = await read.execute("read", { path: name });
			expect(result.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining(content) }));
		}
	});

	it("refuses missing literal reads without probing an existing alternate", async () => {
		const { read, search, find } = await guardedTools();
		const target = "src/it's.md";
		fs.writeFileSync(path.join(root, "src", "it’s.md"), "export const alternate = 1;\n");
		const fallback = await new ReadTool(toolSession(root)).execute("read", { path: target });
		expect(fallback.content).toContainEqual(
			expect.objectContaining({ text: expect.stringContaining("export const alternate") }),
		);
		await withoutPathProbes(
			root,
			async () => {
				await expect(read.execute("read", { path: target })).rejects.toBeInstanceOf(ToolCallBlockedError);
			},
			path.join(root, target),
		);

		// Search and find use their literal scope, even when continuing with the rest of a paths array.
		await expect(search.execute("search", { pattern: "export const", paths: [target] })).rejects.toThrow(
			"Path not found",
		);
		await expect(find.execute("find", { paths: [target] })).rejects.toThrow("Path not found");
		const paths = [target, "src/a.ts"];
		const searched = await search.execute("search", { pattern: "export const", paths });
		const found = await find.execute("find", { paths });
		for (const result of [searched, found]) {
			expect(result.details?.files).toEqual(["src/a.ts"]);
			expect(result.details?.missingPaths).toEqual([target]);
		}
	});

	it.skipIf(process.platform === "win32")(
		"does not treat a file with a trailing slash as an existing read",
		async () => {
			const { read } = await guardedTools();
			const literal = `${root}/src/it's/`;
			fs.writeFileSync(path.join(root, "src", "it's"), "regular file\n");
			fs.mkdirSync(path.join(root, "src", "it’s"));
			await withoutPathProbes(
				root,
				async () => {
					await expect(read.execute("read", { path: literal })).rejects.toBeInstanceOf(ToolCallBlockedError);
				},
				literal,
			);
		},
	);

	it("refuses path aliases and array entries that change the filesystem scope", async () => {
		const artifactsDir = path.join(base, "artifacts");
		fs.mkdirSync(artifactsDir);
		fs.writeFileSync(path.join(artifactsDir, "12.log"), "session output");
		const { read, search, find } = await guardedTools(root, artifactsDir);
		const artifact = await read.execute("read", { path: "artifact://12" });
		expect(artifact.content).toContainEqual(
			expect.objectContaining({ text: expect.stringContaining("session output") }),
		);
		await withoutPathProbes(root, async () => {
			for (const target of ['"src/a.ts"', "~/notes.txt", `@${root}/src/a.ts`, "src/file　name.txt"]) {
				await expect(read.execute("read", { path: target })).rejects.toThrow("use a literal workspace path");
				await expect(search.execute("search", { pattern: "a", paths: [target] })).rejects.toThrow(
					"use a literal workspace path",
				);
				await expect(find.execute("find", { paths: [target] })).rejects.toThrow("use a literal workspace path");
			}
			const paths = ["artifact://12", "src/**/*.ts"];
			await expect(search.execute("search", { pattern: "a", paths })).rejects.toThrow("internal resources");
			await expect(find.execute("find", { paths })).rejects.toThrow("internal resources");
			await expect(search.execute("search", { pattern: "a", paths: ["src\\**\\*.ts"] })).rejects.toThrow(
				"use '/' in globs",
			);
			for (const target of ["src/index.db", "src/index.db?q=SELECT+1"]) {
				await expect(read.execute("read", { path: target })).rejects.toThrow("SQLite reads are not available");
			}
			for (const target of ["src/a.ts:conflict://1", "artifact://12:conflict://1"]) {
				await expect(read.execute("read", { path: target })).rejects.toThrow("use the file path with :conflicts");
			}
		});
	});

	it("lets find walk backslash-separated paths and confines the spelling it walks", async () => {
		const { find } = await guardedTools();
		const expected = (await find.execute("find", { paths: ["src/**/*.ts"] })).details?.files;
		expect(expected).toContain("src/a.ts");
		for (const paths of [["src\\**\\*.ts"], ["src\\a.ts", "src/**/*.ts"]]) {
			const found = await find.execute("find", { paths });
			expect(found.details?.files).toEqual(expected);
		}
		const outside = path.join(base, "outside");
		fs.mkdirSync(outside, { recursive: true });
		fs.writeFileSync(path.join(outside, "leak.ts"), "export const leak = 1;\n");
		await withoutPathProbes(root, async () => {
			// Only the normalized spelling shows this one leaves the workspace.
			await expect(
				find.execute("find", { paths: [`${outside.replaceAll("/", "\\")}\\*.ts`, "src/**/*.ts"] }),
			).rejects.toThrow("outside the audited workspace");
			for (const target of [
				"src\\..\\..\\outside\\*.ts",
				`${outside.replaceAll("/", "\\")}\\*.ts`,
				"src\\{..,x}\\*.ts",
				"\\\\server\\share\\*.ts",
			]) {
				await expect(find.execute("find", { paths: [target, "src/**/*.ts"] })).rejects.toBeInstanceOf(
					ToolCallBlockedError,
				);
			}
		});
	});

	it.skipIf(process.platform !== "win32")(
		"refuses differently cased roots before a multipath scope is built",
		async () => {
			const { search, find } = await guardedTools();
			const aliasedRoot = path.join(base, "WORKSPACE").replaceAll("\\", "/");
			const paths = [`${aliasedRoot}/src`, "src/**/*.ts"];
			await withoutPathProbes(root, async () => {
				await expect(search.execute("search", { pattern: "a", paths })).rejects.toBeInstanceOf(
					ToolCallBlockedError,
				);
				await expect(find.execute("find", { paths })).rejects.toBeInstanceOf(ToolCallBlockedError);
			});
		},
	);
});
