import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "../../src/extensibility/extensions/types";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { Type } from "../../src/extensibility/typebox";
import { checkFreshAuditToolCall, freshAuditWorkspaceGuard } from "../../src/fresh-audit/workspace-guard";
import { SessionManager } from "../../src/session/session-manager";
import { FindTool } from "../../src/tools/find";
import type { ToolSession } from "../../src/tools/index";
import { ReadTool } from "../../src/tools/read";
import { SearchTool } from "../../src/tools/search";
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
	function session(skipIgnoreFiles: boolean): ToolSession {
		return {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 }),
			findSkipsSymlinks: true,
			skipIgnoreFiles,
		} as ToolSession;
	}
	async function found(skipIgnoreFiles: boolean): Promise<string[]> {
		const result = await new FindTool(session(skipIgnoreFiles)).execute("find", { paths: ["src/**/*.txt"] });
		return (result.details?.files ?? []).map(file => file.replaceAll("\\", "/"));
	}
	async function searched(skipIgnoreFiles: boolean): Promise<string> {
		const result = await new SearchTool(session(skipIgnoreFiles)).execute("search", {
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

	// `read` of a missing path falls back to a workspace-wide suffix match, a walk that applies
	// ignore files. The guard lets a missing path through when one of its `:` prefixes exists
	// (`src/a.ts:deep/note.txt`), so the audit session's `read` must have no such fallback.
	it.skipIf(!canSymlink)("read makes no suffix-match walk for a missing path", async () => {
		linkIgnoreFiles();
		fs.mkdirSync(path.join(root, "src", "deep"));
		fs.writeFileSync(path.join(root, "src", "deep", "note.txt"), "found by suffix\n");
		expect(checkFreshAuditToolCall("read", { path: "src/a.ts:deep/note.txt" }, root)).toBeUndefined();
		const read = (skipIgnoreFiles: boolean, target: string) =>
			new ReadTool(session(skipIgnoreFiles)).execute("read", { path: target });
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
		expect(checkFreshAuditToolCall("ast_grep", { pat: "x", paths: ["src/a.ts"] }, root)).toBeUndefined();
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

	it.skipIf(!canSymlink)(
		"checks the path read actually opens, and refuses missing paths instead of fuzzy-matching them",
		() => {
			// `read` retries a missing literal shell-unescaped; the unescaped name is a symlink out.
			expect(checkFreshAuditToolCall("read", { path: "docs\\ \\(old\\)/secret.txt" }, root)).toContain(
				"outside the audited workspace",
			);
			expect(checkFreshAuditToolCall("read", { path: "src/missing-yet.ts" }, root)).toContain("does not exist");
			expect(checkFreshAuditToolCall("read", { path: "secret.txt" }, root)).toContain("does not exist");
		},
	);

	it.skipIf(!canSymlink)("normalizes find separators before confining glob roots", () => {
		for (const pattern of ["escape\\*.txt", "..\\outside\\*.txt"]) {
			expect(checkFreshAuditToolCall("find", { paths: [pattern] }, root)).toContain("outside the audited workspace");
		}
		expect(checkFreshAuditToolCall("find", { paths: ['  "src\\**\\*.ts"  '] }, root)).toBeUndefined();
	});

	it.skipIf(!canSymlink)("confines search glob roots with backslash separators", () => {
		expect(checkFreshAuditToolCall("search", { pattern: "a", paths: ["src\\**\\*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("search", { pattern: "a", paths: ["escape\\*.txt"] }, root)).toContain(
			"outside the audited workspace",
		);
	});

	it("refuses a glob with a parent component, and allows dots inside a name", () => {
		for (const glob of ["src/*/../*.ts", "src/**/..", "src/*\\..\\*.ts", "src/{..,x}/*.ts"]) {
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

describe("freshAuditWorkspaceGuard", () => {
	it("blocks an escaping tool call through the extension tool_call hook", async () => {
		const handlers: Array<(event: ToolCallEvent) => ToolCallEventResult | undefined> = [];
		const api = {
			on: (event: string, handler: (event: ToolCallEvent) => ToolCallEventResult | undefined) => {
				if (event === "tool_call") handlers.push(handler);
			},
		} as unknown as ExtensionAPI;
		await freshAuditWorkspaceGuard(root)(api);
		expect(handlers).toHaveLength(1);
		const call = (toolName: string, input: Record<string, unknown>) =>
			handlers[0]({ type: "tool_call", toolName, toolCallId: "t1", input } as ToolCallEvent);
		expect(call("read", { path: "/etc/passwd" })).toEqual({
			block: true,
			reason: expect.stringContaining("outside the audited workspace"),
		});
		expect(call("read", { path: "src/a.ts" })).toBeUndefined();
	});
});

describe("freshAuditWorkspaceGuard through the extension runner", () => {
	it("stops an escaping read before the tool runs and lets a workspace read through", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			freshAuditWorkspaceGuard(root),
			root,
			new EventBus(),
			runtime,
			"<inline-0>",
		);
		const runner = new ExtensionRunner([extension], runtime, root, SessionManager.inMemory(), {} as never);
		const opened: string[] = [];
		const read = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id: string, params: { path: unknown }) => {
					opened.push(String(params.path));
					return { content: [{ type: "text" as const, text: "ok" }] };
				},
			},
			runner,
		);
		await expect(read.execute("call-1", { path: path.join(outside, "secret.txt") })).rejects.toThrow(
			"outside the audited workspace",
		);
		await expect(read.execute("call-2", { path: "src/a.ts" })).resolves.toBeDefined();
		expect(opened).toEqual(["src/a.ts"]);
	});
});
