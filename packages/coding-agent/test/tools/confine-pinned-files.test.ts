import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as fileLock from "@gajae-code/coding-agent/config/file-lock";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { withEditPathMutation } from "@gajae-code/coding-agent/edit/path-mutation-lock";
import { MAX_EDIT_FILE_BYTES, readEditFileText } from "@gajae-code/coding-agent/edit/read-file";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import * as themeModule from "@gajae-code/coding-agent/modes/theme/theme";
import { createTools, type ToolSession } from "@gajae-code/coding-agent/tools";
import {
	existsInsideActiveWorkspace,
	pathKindInsideActiveWorkspace,
	runWithWorkspaceConfine,
} from "@gajae-code/coding-agent/tools/path-utils";
import { VimTool } from "@gajae-code/coding-agent/tools/vim";
import { WorkspaceConfinement } from "@gajae-code/coding-agent/tools/workspace-confine";
import type { TUI } from "@gajae-code/tui";
import { swapAfterCheck } from "../helpers/confine-swap";
import { PNG_SIGNATURE, pngChunk } from "../helpers/png";
import { loadTestTheme } from "../helpers/test-theme";

function session(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

function text(result: { content: Array<{ type: string; text?: string; data?: string }> }): string {
	return result.content.map(part => part.text ?? part.data ?? "").join("\n");
}

async function tool(root: string, name: "read" | "write") {
	const found = (await createTools(session(root))).find(entry => entry.name === name);
	if (!found) throw new Error(`Missing ${name} tool`);
	return found;
}

/** Run `fn` as a confined tool call and return its text, or the error it threw. */
async function confined(root: string, fn: () => Promise<{ content: Array<{ type: string }> }>): Promise<string> {
	return runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), fn).then(
		result => text(result as never),
		error => `error: ${String(error)}`,
	);
}

function png(marker: string): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(1, 0);
	header.writeUInt32BE(1, 4);
	header[8] = 8;
	header[9] = 2;
	return Buffer.concat([
		PNG_SIGNATURE,
		pngChunk("IHDR", header),
		pngChunk("tEXt", Buffer.from(marker)),
		pngChunk("IEND"),
	]);
}

describe("--confine specialized file routes read and write through the pinned walk", () => {
	const cleanup: string[] = [];
	let root: string;
	let outside: string;

	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	async function fixture(): Promise<void> {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-pinned-")));
		cleanup.push(parent);
		root = path.join(parent, "root");
		outside = path.join(parent, "outside");
		await fs.mkdir(root);
		await fs.mkdir(outside);
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	it("read does not open an archive swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "bundle.tar.gz");
		const secret = path.join(outside, "secret.tar.gz");
		await fs.writeFile(inside, await new Bun.Archive({ "note.txt": "inside" }, { compress: "gzip" }).bytes());
		await fs.writeFile(secret, await new Bun.Archive({ "note.txt": "secret-archive" }, { compress: "gzip" }).bytes());
		swapAfterCheck(inside, secret);
		const read = await tool(root, "read");
		const output = await confined(root, () => read.execute("r", { path: "bundle.tar.gz:note.txt" }));
		expect(await fs.readlink(inside)).toBe(secret);
		expect(output).not.toContain("secret-archive");
		expect(output).toContain("outside the confined session root");
	});

	it("read does not load an image swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "image.png");
		const secret = path.join(outside, "secret.png");
		await fs.writeFile(inside, png("inside"));
		await fs.writeFile(secret, png("secret-image"));
		swapAfterCheck(inside, secret);
		const read = await tool(root, "read");
		const output = await confined(root, () => read.execute("r", { path: "image.png" }));
		expect(await fs.readlink(inside)).toBe(secret);
		expect(output).not.toContain(png("secret-image").toString("base64"));
		expect(output).toContain("outside the confined session root");
	});

	it("read does not convert a document swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "doc.rtf");
		const secret = path.join(outside, "secret.rtf");
		await fs.writeFile(inside, "{\\rtf1\\ansi inside document}");
		await fs.writeFile(secret, "{\\rtf1\\ansi secret document}");
		swapAfterCheck(inside, secret);
		const read = await tool(root, "read");
		const output = await confined(root, () => read.execute("r", { path: "doc.rtf" }));
		expect(await fs.readlink(inside)).toBe(secret);
		expect(output).not.toContain("secret document");
		expect(output).toContain("outside the confined session root");
	});

	it("read :conflicts does not scan a file swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "merge.txt");
		const secret = path.join(outside, "secret.txt");
		const conflict = (body: string) => `<<<<<<< HEAD\n${body}\n=======\nother\n>>>>>>> branch\n`;
		await fs.writeFile(inside, conflict("inside"));
		await fs.writeFile(secret, conflict("secret-conflict"));
		swapAfterCheck(inside, secret);
		const read = await tool(root, "read");
		const output = await confined(root, () => read.execute("r", { path: "merge.txt:conflicts" }));
		expect(await fs.readlink(inside)).toBe(secret);
		// The index names no block bodies, so a scan of the outside file shows as a conflict count.
		expect(output).not.toContain("unresolved conflict");
		expect(output).toContain("outside the confined session root");
	});

	it("vim does not load a file swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "note.txt");
		const secret = path.join(outside, "secret.txt");
		await fs.writeFile(inside, "inside\n");
		await fs.writeFile(secret, "secret-vim\n");
		// The second check is the buffer load's, the last one before vim reads the file.
		swapAfterCheck(inside, secret, 2);
		const vim = new VimTool(session(root));
		const output = await confined(root, () => vim.execute("v", { file: "note.txt" }));
		expect(await fs.readlink(inside)).toBe(secret);
		expect(output).not.toContain("secret-vim");
		expect(output).toContain("outside the confined session root");
	});

	it("write does not rewrite an archive swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "bundle.tar");
		const secret = path.join(outside, "secret.tar");
		const secretBytes = await new Bun.Archive({ "keep.txt": "secret" }).bytes();
		await fs.writeFile(inside, await new Bun.Archive({ "keep.txt": "inside" }).bytes());
		await fs.writeFile(secret, secretBytes);
		// The second check is the existing-archive candidate's, the last one before the rewrite.
		swapAfterCheck(inside, secret, 2);
		const write = await tool(root, "write");
		const output = await confined(root, () => write.execute("w", { path: "bundle.tar:added.txt", content: "x" }));
		expect(await fs.readlink(inside)).toBe(secret);
		expect(Buffer.from(await fs.readFile(secret)).equals(Buffer.from(secretBytes))).toBe(true);
		expect(output).toContain("outside the confined session root");
	});

	it("write's generated-file guard does not peek a file swapped for an outside symlink after its path check", async () => {
		await fixture();
		const inside = path.join(root, "note.ts");
		const secret = path.join(outside, "secret.ts");
		await fs.writeFile(inside, "export const inside = 1;\n");
		await fs.writeFile(secret, "// Code generated by protoc. DO NOT EDIT.\nexport const secret = 1;\n");
		swapAfterCheck(inside, secret);
		const write = await tool(root, "write");
		const output = await confined(root, () => write.execute("w", { path: "note.ts", content: "x" }));
		expect(await fs.readlink(inside)).toBe(secret);
		// A by-name peek would refuse the write as auto-generated, revealing the outside file's header.
		expect(output).not.toContain("auto-generated");
		expect(output).toContain("outside the confined session root");
		expect(await fs.readFile(secret, "utf8")).toContain("DO NOT EDIT");
	});

	it("looks up path kinds through the pinned walk and refuses an outside symlink", async () => {
		await fixture();
		await fs.writeFile(path.join(root, "file.txt"), "inside\n");
		await fs.mkdir(path.join(root, "dir"));
		await fs.writeFile(path.join(outside, "secret.txt"), "secret\n");
		await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
		await fs.symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
		const unconfinedExists = vi.fn(async () => true);
		const kinds = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => ({
			file: await pathKindInsideActiveWorkspace(path.join(root, "file.txt")),
			dir: await pathKindInsideActiveWorkspace(path.join(root, "dir")),
			missing: await pathKindInsideActiveWorkspace(path.join(root, "missing.txt")),
			underFile: await pathKindInsideActiveWorkspace(path.join(root, "file.txt", "child")),
			exists: await existsInsideActiveWorkspace(path.join(root, "dir"), unconfinedExists),
			absent: await existsInsideActiveWorkspace(path.join(root, "missing.txt"), unconfinedExists),
			link: await pathKindInsideActiveWorkspace(path.join(root, "link.txt")).catch(String),
			dangling: await existsInsideActiveWorkspace(path.join(root, "dangling.txt"), unconfinedExists).catch(String),
		}));
		expect(kinds).toMatchObject({
			file: "file",
			dir: "directory",
			missing: "missing",
			underFile: "missing",
			exists: true,
			absent: false,
		});
		// An outside target fails the same way whether or not it exists.
		expect(kinds.link).toContain("outside the confined session root");
		expect(kinds.dangling).toContain("outside the confined session root");
		expect(unconfinedExists).not.toHaveBeenCalled();
		expect(await existsInsideActiveWorkspace(path.join(root, "link.txt"), unconfinedExists)).toBe(true);
		expect(unconfinedExists).toHaveBeenCalledTimes(1);
		expect(await pathKindInsideActiveWorkspace(path.join(root, "link.txt"))).toBe("file");
	});

	it("sizes an edit target from the descriptor it reads, not the swapped path", async () => {
		await fixture();
		const inside = path.join(root, "note.ts");
		await fs.writeFile(path.join(outside, "big.ts"), "x".repeat(MAX_EDIT_FILE_BYTES + 1));
		await fs.symlink(path.join(outside, "big.ts"), inside);
		const output = await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
			readEditFileText(inside, "note.ts"),
		).catch(String);
		// A by-name stat would report the outside file's size in the too-large error.
		expect(output).not.toContain("too large");
		expect(output).not.toContain(String(MAX_EDIT_FILE_BYTES + 1));
		expect(output).toContain("outside the confined session root");
	});

	it("takes no host file lock for a confined edit", async () => {
		await fixture();
		const target = path.join(root, "note.ts");
		await fs.writeFile(target, "inside\n");
		const lock = vi.spyOn(fileLock, "withFileLock");
		await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
			withEditPathMutation([target], async () => undefined),
		);
		expect(lock).not.toHaveBeenCalled();
		await withEditPathMutation([target], async () => undefined);
		expect(lock).toHaveBeenCalledTimes(1);
	});

	it("reads a confined session's edit preview through the pinned walk", async () => {
		await fixture();
		await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
		expect(await loadTestTheme()).toBeDefined();
		await fs.writeFile(path.join(root, "preview.ts"), "const value = 1;\nconst kept = 'INSIDE';\n");
		await fs.writeFile(path.join(outside, "secret.ts"), "const value = 1;\nconst hidden = 'TOPSECRET';\n");
		await fs.symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
		WorkspaceConfinement.forRoot(root);
		const patch = (file: string) =>
			[
				"*** Begin Patch",
				`*** Update File: ${file}`,
				"@@",
				"-const value = 1;",
				"+const value = 2;",
				"*** End Patch",
			].join("\n");
		const preview = async (file: string) => {
			const component = new ToolExecutionComponent(
				"apply_patch",
				{ input: patch(file) },
				{},
				undefined,
				{ requestRender() {} } as unknown as TUI,
				root,
			);
			component.setArgsComplete();
			component.setExpanded(true);
			await Bun.sleep(100);
			const rendered = Bun.stripANSI(component.render(160).join("\n"));
			component.dispose();
			return rendered;
		};
		expect(await preview("preview.ts")).toContain("INSIDE");
		expect(await preview("link.ts")).not.toContain("TOPSECRET");
	});

	it("write publishes an in-root archive through the pinned walk", async () => {
		await fixture();
		const archivePath = path.join(root, "bundle.tar");
		await fs.writeFile(archivePath, await new Bun.Archive({ "keep.txt": "kept" }).bytes());
		const write = await tool(root, "write");
		const output = await confined(root, () => write.execute("w", { path: "bundle.tar:added.txt", content: "new" }));
		expect(output).toContain("Successfully wrote");
		const files = await new Bun.Archive(await fs.readFile(archivePath)).files();
		expect(await files.get("keep.txt")?.text()).toBe("kept");
		expect(await files.get("added.txt")?.text()).toBe("new");
	});

	it("refuses SQLite reads and writes in a confined session and leaves the database unchanged", async () => {
		await fixture();
		const dbPath = path.join(root, "data.db");
		const db = new Database(dbPath);
		db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
		db.run("INSERT INTO t (id, v) VALUES (1, 'kept')");
		db.close();
		const read = await tool(root, "read");
		const write = await tool(root, "write");
		const readOutput = await confined(root, () => read.execute("r", { path: "data.db:t:1" }));
		const writeOutput = await confined(root, () => write.execute("w", { path: "data.db:t:1", content: '{"v":"x"}' }));
		expect(readOutput).toContain("unavailable to read and write in a confined session");
		expect(writeOutput).toContain("unavailable to read and write in a confined session");
		const check = new Database(dbPath, { readonly: true });
		expect(check.query("SELECT v FROM t WHERE id = 1").get()).toEqual({ v: "kept" });
		check.close();
		expect(text(await read.execute("r", { path: "data.db:t:1" }))).toContain("kept");
	});
});
