import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { FindTool } from "@gajae-code/coding-agent/tools/find";
import * as pathUtils from "@gajae-code/coding-agent/tools/path-utils";
import { SearchTool } from "@gajae-code/coding-agent/tools/search";
import { WorkspaceConfinement } from "@gajae-code/coding-agent/tools/workspace-confine";
import { confinedGlob, confinedGrep } from "../../src/tools/confine-walk";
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

	it("search does not read a file swapped for an outside symlink after its path check", async () => {
		if (process.platform !== "darwin") return;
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
	});

	it("find does not list a directory swapped for an outside symlink after its path check", async () => {
		if (process.platform !== "darwin") return;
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
	});

	it("returns in-root matches and streams glob matches from the worker", async () => {
		if (process.platform !== "darwin") return;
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
	});

	it("streams grep matches from the worker when a callback is given", async () => {
		if (process.platform !== "darwin") return;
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
	});

	it("reports a native walk error and honors an aborted signal", async () => {
		if (process.platform !== "darwin") return;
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
