import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import * as sandbox from "../../src/tools/confine-sandbox";
import { runWithWorkspaceConfine } from "../../src/tools/path-utils";
import { ReadTool } from "../../src/tools/read";
import { WorkspaceConfinement } from "../../src/tools/workspace-confine";
import { swapAfterCheck } from "../helpers/confine-swap";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(part => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

describe("confined directory read", () => {
	const cleanup: string[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const root of cleanup.splice(0)) await fs.rm(root, { recursive: true, force: true });
	});

	async function fixture() {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-directory-")));
		cleanup.push(root);
		await fs.mkdir(path.join(root, "nested"));
		await fs.mkdir(path.join(root, "empty"));
		await Bun.write(path.join(root, "note.txt"), "normal file\n");
		await Bun.write(path.join(root, ".hidden"), "hidden file\n");
		await Bun.write(path.join(root, "nested", "child.txt"), "nested file\n");
		const session = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		} as unknown as ToolSession;
		return { root, read: new ReadTool(session) };
	}

	it("keeps ordinary unconfined directory listings available", async () => {
		const { read } = await fixture();
		const result = await read.execute("normal-directory", { path: "." });
		const output = text(result);
		expect(output).toContain("note.txt");
		expect(output).toContain("nested/");
		expect(output).toContain("child.txt");
		expect(result.details?.isDirectory).toBe(true);
	});

	it("fails closed when sandboxed directory walks are unavailable", async () => {
		const { root, read } = await fixture();
		vi.spyOn(sandbox, "sandboxExecAvailable").mockReturnValue(false);
		await expect(
			runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				read.execute("unavailable-directory", { path: "." }),
			),
		).rejects.toThrow("Confined directory listing is unavailable");
	});

	it.skipIf(process.platform !== "darwin")(
		"lists normal confined files, hidden entries and nested children",
		async () => {
			const { root, read } = await fixture();
			const result = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				read.execute("confined-directory", { path: "." }),
			);
			const output = text(result);
			expect(output).toContain("note.txt");
			expect(output).toContain(".hidden");
			expect(output).toContain("nested/");
			expect(output).toContain("child.txt");
			expect(output).toContain("empty/");
			expect(result.details?.isDirectory).toBe(true);
			const empty = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				read.execute("empty-directory", { path: "empty" }),
			);
			expect(text(empty)).toContain("(empty directory)");
		},
	);

	it("resolves a missing path by suffix only through the sandboxed worker", async () => {
		const { root, read } = await fixture();
		const confined = () =>
			runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				read.execute("suffix-read", { path: "child.txt" }),
			).then(text, error => String(error));
		if (process.platform === "darwin") expect(await confined()).toContain("nested file");
		vi.spyOn(sandbox, "sandboxExecAvailable").mockReturnValue(false);
		const refused = await confined();
		expect(refused).toContain("not found");
		expect(refused).not.toContain("nested file");
	});

	it.skipIf(process.platform !== "darwin")(
		"does not list an outside tree when the directory is swapped for a symlink after its path check",
		async () => {
			const { root, read } = await fixture();
			const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-directory-outside-")));
			cleanup.push(outside);
			await Bun.write(path.join(outside, "outside-secret.txt"), "secret\n");
			const nested = path.join(root, "nested");
			swapAfterCheck(nested, outside);
			const output = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
				read.execute("swapped-directory", { path: "nested" }),
			).then(text, error => String(error));
			expect(await fs.readlink(nested)).toBe(outside);
			expect(output).not.toContain("outside-secret");
		},
	);
});
