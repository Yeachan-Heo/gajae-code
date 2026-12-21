import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ToolChoiceQueue } from "@gajae-code/coding-agent/session/tool-choice-queue";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { AstEditTool } from "@gajae-code/coding-agent/tools/ast-edit";
import { AstGrepTool } from "@gajae-code/coding-agent/tools/ast-grep";
import { FindTool } from "@gajae-code/coding-agent/tools/find";
import * as pathUtils from "@gajae-code/coding-agent/tools/path-utils";
import { SearchTool } from "@gajae-code/coding-agent/tools/search";
import { WorkspaceConfinement } from "@gajae-code/coding-agent/tools/workspace-confine";
import { confinedAstEdit, confinedAstGrep, confinedGlob, confinedGrep } from "../../src/tools/confine-walk";
import { swapAfterCheck } from "../helpers/confine-swap";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

async function fixture() {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-walk-")));
	const root = path.join(parent, "repo");
	const inside = path.join(root, "dir");
	const outside = path.join(parent, "outside");
	await fs.mkdir(inside, { recursive: true });
	await fs.mkdir(outside);
	await fs.writeFile(path.join(inside, "inside-file.txt"), "needle inside\n");
	await fs.writeFile(path.join(outside, "secret-file.txt"), "needle secret\n");
	return { parent, root, inside, outside };
}

function session(root: string): ToolSession {
	return {
		cwd: root,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 }),
	} as ToolSession;
}

describe("--confine search/find walk worker", () => {
	const cleanup: string[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "darwin")(
		"refuses native walks even for valid in-root targets without a sandbox",
		async () => {
			const { parent, root } = await fixture();
			cleanup.push(parent);
			const file = path.join(root, "code.ts");
			const original = "legacyWrap(inside, token)\n";
			await Bun.write(file, original);
			const tools = session(root);
			const paths = ["code.ts"];
			const pat = "legacyWrap($A, $B)";
			await pathUtils.runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
				for (const execute of [
					() => new SearchTool(tools).execute("search", { pattern: "legacyWrap", paths }),
					() => new FindTool(tools).execute("find", { paths: ["**/*.ts"] }),
					() => new AstGrepTool(tools).execute("grep", { pat, paths }),
					() => new AstEditTool(tools).execute("edit", { ops: [{ pat, out: "modernWrap($A, $B)" }], paths }),
				]) {
					expect(await execute().then(text, error => String(error))).toContain("a process sandbox is required");
				}
			});
			expect(await Bun.file(file).text()).toBe(original);
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"search does not read a file swapped for an outside symlink after its path check",
		async () => {
			const { parent, root, inside, outside } = await fixture();
			cleanup.push(parent);
			const target = path.join(inside, "inside-file.txt");
			const secret = path.join(outside, "secret-file.txt");
			swapAfterCheck(target, secret);
			const output = await pathUtils
				.runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
					new SearchTool(session(root)).execute("confined-search", {
						pattern: "needle",
						paths: ["dir/inside-file.txt"],
					}),
				)
				.then(text, error => String(error));
			expect(await fs.readlink(target)).toBe(secret);
			expect(output).not.toContain("secret");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"find does not list a directory swapped for an outside symlink after its path check",
		async () => {
			const { parent, root, inside, outside } = await fixture();
			cleanup.push(parent);
			swapAfterCheck(inside, outside);
			const output = await pathUtils
				.runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
					new FindTool(session(root)).execute("confined-find", { paths: ["dir/**/*.txt"] }),
				)
				.then(text, error => String(error));
			expect(await fs.readlink(inside)).toBe(outside);
			expect(output).not.toContain("secret-file");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"returns in-root matches and streams glob matches from the worker",
		async () => {
			const { parent, root } = await fixture();
			cleanup.push(parent);
			const grep = await confinedGrep(root)({ pattern: "needle", path: root, hidden: true, cache: false });
			expect(grep.matches.map(match => match.path)).toEqual(["dir/inside-file.txt"]);
			const streamed: string[] = [];
			const glob = await confinedGlob(root, { pattern: "**/*.txt", path: root, hidden: true }, (_error, match) =>
				streamed.push(match.path),
			);
			expect(glob.matches.map(match => match.path)).toEqual(["dir/inside-file.txt"]);
			expect(streamed).toEqual(["dir/inside-file.txt"]);
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"streams grep matches from the worker when a callback is given",
		async () => {
			const { parent, root, inside } = await fixture();
			cleanup.push(parent);
			await fs.writeFile(path.join(inside, "second.txt"), "needle second\n");
			const streamed: string[] = [];
			const grep = await confinedGrep(root)(
				{ pattern: "needle", path: root, hidden: true, cache: false },
				(_error, match) => streamed.push(match.path),
			);
			expect(streamed.sort()).toEqual(grep.matches.map(match => match.path).sort());
			expect(streamed.sort()).toEqual(["dir/inside-file.txt", "dir/second.txt"]);
			// A match arrives while the walk runs: aborting from the first one cancels the walk,
			// which a replay after the worker exits could not do.
			const controller = new AbortController();
			const early: string[] = [];
			await expect(
				confinedGrep(root)(
					{ pattern: "needle", path: root, hidden: true, cache: false, signal: controller.signal },
					(_error, match) => {
						early.push(match.path);
						controller.abort();
					},
				),
			).rejects.toThrow();
			expect(early.length).toBeGreaterThan(0);
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"ast_grep and ast_edit in the worker do not follow an in-root symlink to an outside file",
		async () => {
			const { parent, root, outside } = await fixture();
			cleanup.push(parent);
			const secret = path.join(outside, "secret.ts");
			const original = "legacyWrap(secret, token)\n";
			await fs.writeFile(secret, original);
			const link = path.join(root, "link.ts");
			await fs.symlink(secret, link);
			const found = await confinedAstGrep(root, {
				patterns: ["legacyWrap($A, $B)"],
				path: link,
				literalPath: true,
			}).catch(error => String(error));
			expect(JSON.stringify(found)).not.toContain("secret");
			await confinedAstEdit(root, {
				rewrites: { "legacyWrap($A, $B)": "modernWrap($A, $B)" },
				path: link,
				literalPath: true,
				dryRun: false,
			}).catch(() => undefined);
			expect(await fs.readFile(secret, "utf8")).toBe(original);
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"ast_grep and ast_edit tools do not read a target swapped for an outside symlink after the scope check",
		async () => {
			const { parent, root, outside } = await fixture();
			cleanup.push(parent);
			const target = path.join(root, "code.ts");
			const secret = path.join(outside, "secret.ts");
			await fs.writeFile(secret, "legacyWrap(secretValue, token)\n");
			const realScope = pathUtils.resolveToolSearchScope;
			vi.spyOn(pathUtils, "resolveToolSearchScope").mockImplementation(async options => {
				await fs.rm(target, { force: true });
				await fs.writeFile(target, "legacyWrap(inside, token)\n");
				const scope = await realScope(options);
				await fs.rm(target);
				await fs.symlink(secret, target);
				return scope;
			});
			const queue = new ToolChoiceQueue();
			const toolSession = {
				...session(root),
				getToolChoiceQueue: () => queue,
				buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
			} as ToolSession;
			const confinement = WorkspaceConfinement.forRoot(root);
			const grepOutput = await pathUtils
				.runWithWorkspaceConfine(confinement, () =>
					new AstGrepTool(toolSession).execute("confined-ast-grep", {
						pat: "legacyWrap($A, $B)",
						paths: ["code.ts"],
					}),
				)
				.then(text, error => String(error));
			const editOutput = await pathUtils
				.runWithWorkspaceConfine(confinement, () =>
					new AstEditTool(toolSession).execute("confined-ast-edit", {
						ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
						paths: ["code.ts"],
					}),
				)
				.then(text, error => String(error));
			expect(await fs.readlink(target)).toBe(secret);
			expect(grepOutput).not.toContain("secretValue");
			expect(editOutput).not.toContain("secretValue");
			expect(await fs.readFile(secret, "utf8")).toBe("legacyWrap(secretValue, token)\n");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"search, ast_grep, and ast_edit do not read or write outside files through in-root hard links",
		async () => {
			const { parent, root, inside, outside } = await fixture();
			cleanup.push(parent);
			const secret = path.join(outside, "secret.ts");
			const original = "legacyWrap(secretValue, token)\n";
			await fs.writeFile(secret, original);
			await fs.link(secret, path.join(inside, "alias.ts"));
			const output = await pathUtils.runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
				const search = await new SearchTool(session(root))
					.execute("confined-hard-link-search", { pattern: "secretValue", paths: ["dir/alias.ts"] })
					.then(text, error => String(error));
				const astGrep = await new AstGrepTool(session(root))
					.execute("confined-hard-link-grep", { pat: "legacyWrap($A, $B)", paths: ["dir/alias.ts"] })
					.then(text, error => String(error));
				const astEdit = await new AstEditTool(session(root))
					.execute("confined-hard-link-edit", {
						ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
						paths: ["dir/alias.ts"],
					})
					.then(text, error => String(error));
				return { astEdit, astGrep, search };
			});
			expect(output.search).not.toContain("secretValue");
			expect(output.astGrep).not.toContain("secretValue");
			expect(output.astEdit).not.toContain("secretValue");
			expect(await fs.readFile(secret, "utf8")).toBe(original);
			const grep = await confinedGrep(root)({
				pattern: "secretValue",
				path: root,
				hidden: true,
				cache: false,
			});
			expect(JSON.stringify(grep)).not.toContain("secretValue");
			const found = await confinedAstGrep(root, {
				patterns: ["legacyWrap($A, $B)"],
				path: root,
			});
			expect(JSON.stringify(found)).not.toContain("secretValue");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"find and glob do not honor a hard-linked outside ignore source",
		async () => {
			const { parent, root } = await fixture();
			cleanup.push(parent);
			const outsideIgnore = path.join(parent, "outside-ignore");
			await fs.writeFile(outsideIgnore, "probe.txt\n");
			await fs.link(outsideIgnore, path.join(root, ".gitignore"));
			await fs.writeFile(path.join(root, "probe.txt"), "probe");
			const found = await pathUtils
				.runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
					new FindTool(session(root)).execute("confined-hardlink-ignore-find", { paths: ["**/*.txt"] }),
				)
				.then(text, error => String(error));
			expect(found).toContain("probe.txt");
			const glob = await confinedGlob(root, { pattern: "**/*.txt", path: root, hidden: true });
			expect(glob.matches.map(match => match.path)).toContain("probe.txt");
		},
	);

	it.skipIf(process.platform !== "darwin")(
		"ast_edit in the worker writes beneath the root only on apply",
		async () => {
			const { parent, root } = await fixture();
			cleanup.push(parent);
			const file = path.join(root, "edit.ts");
			await fs.writeFile(file, "legacyWrap(x, y)\n");
			const options = {
				rewrites: { "legacyWrap($A, $B)": "modernWrap($A, $B)" },
				path: file,
				literalPath: true,
			};
			const preview = await confinedAstEdit(root, { ...options, dryRun: true });
			expect(preview).toMatchObject({ totalReplacements: 1, applied: false });
			expect(await fs.readFile(file, "utf8")).toBe("legacyWrap(x, y)\n");
			const applied = await confinedAstEdit(root, { ...options, dryRun: false });
			expect(applied).toMatchObject({ totalReplacements: 1, applied: true });
			expect(await fs.readFile(file, "utf8")).toBe("modernWrap(x, y)\n");
			const grep = await confinedAstGrep(root, { patterns: ["modernWrap($A, $B)"], path: root });
			expect(grep.matches.map(match => match.path)).toEqual(["edit.ts"]);
		},
	);

	it.skipIf(process.platform !== "darwin")("reports a native walk error and honors an aborted signal", async () => {
		const { parent, root } = await fixture();
		cleanup.push(parent);
		await expect(confinedGlob(root, { pattern: "*", path: path.join(root, "missing") })).rejects.toThrow(
			"Native directory scan failed",
		);
		const controller = new AbortController();
		controller.abort();
		await expect(confinedGrep(root)({ pattern: "needle", path: root, signal: controller.signal })).rejects.toThrow();
	});
});
