import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { confinedMkdirAll, confinedOpenRead, confinedUnlink, confinedWriteFileAtomic } from "@gajae-code/natives";
import fc from "fast-check";
import { writethroughNoop } from "../src/lsp";
import { getOrCreateClient } from "../src/lsp/client";
import { applyTextEdits } from "../src/lsp/edits";
import { readLocationContext, resolveSymbolColumn } from "../src/lsp/utils";
import {
	getActiveWorkspaceConfinement,
	readFileTextInsideActiveWorkspace,
	runWithWorkspaceConfine,
	writeFileTextInsideActiveWorkspace,
} from "../src/tools/path-utils";
import { directoryEscapesWorkspace, pathEscapesWorkspace, WorkspaceConfinement } from "../src/tools/workspace-confine";

async function rootIdentity(dir: string): Promise<string> {
	const stat = await fs.stat(dir, { bigint: true });
	return `${stat.dev}:${stat.ino}`;
}

describe("--confine path boundary", () => {
	it("refuses language server acquisition in a confined session", async () => {
		const root = process.cwd();
		await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
			const config = { command: "unused-test-lsp", fileTypes: ["ts"], rootMarkers: [] };
			await expect(getOrCreateClient(config, root)).rejects.toThrow("Language servers are disabled");
		});
	});
	it("accepts the root and a descendant, and rejects a parent", () => {
		const root = path.join(os.tmpdir(), "confine-root");
		expect(pathEscapesWorkspace(root, root)).toBe(false);
		expect(pathEscapesWorkspace(root, path.join(root, "src", "file.ts"))).toBe(false);
		expect(pathEscapesWorkspace(root, path.resolve(root, "..", "secret"))).toBe(true);
		expect(pathEscapesWorkspace(root, path.resolve(root, ".."))).toBe(true);
	});

	it("accepts a root containing spaces and rejects its parent", () => {
		const root = path.join(os.tmpdir(), "My Project");
		expect(pathEscapesWorkspace(root, path.join(root, "src"))).toBe(false);
		expect(pathEscapesWorkspace(root, path.resolve(root, ".."))).toBe(true);
	});

	it("rejects a dangling symlink whose target is outside the root", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-dangling-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "outside-missing.txt");
		const linked = path.join(root, "link");
		await fs.mkdir(root);
		await fs.symlink(outside, linked);
		await expect(WorkspaceConfinement.forRoot(root).realpathEscapes(linked)).resolves.toBe(true);
		await fs.rm(parent, { recursive: true, force: true });
	});
	it("admits the root and descendants, and rejects parents and sibling prefixes", () => {
		const root = path.join(os.tmpdir(), "confine-root");
		const cases = ["", "a", "a/b", "a/b/c", ".hidden", "name with space"];
		for (const relative of cases) {
			expect(pathEscapesWorkspace(root, relative ? path.join(root, relative) : root)).toBe(false);
		}
		expect(pathEscapesWorkspace(root, path.resolve(root, ".."))).toBe(true);
		expect(pathEscapesWorkspace(root, path.resolve(root, "..", "secret"))).toBe(true);
		expect(pathEscapesWorkspace(root, `${root}-sibling`)).toBe(true);
		expect(pathEscapesWorkspace(root, `${root}-sibling/file`)).toBe(true);
	});

	it("generates containment cases for descendants, dot segments, parents, and sibling prefixes", () => {
		const segment = fc
			.stringMatching(/^[A-Za-z0-9가-힣 ._-]{1,12}$/)
			.filter(value => value !== "." && value !== "..");
		fc.assert(
			fc.property(
				fc.array(segment, { minLength: 1, maxLength: 3 }),
				fc.array(segment, { maxLength: 3 }),
				(rootParts, relativeParts) => {
					const root = path.join(os.tmpdir(), ...rootParts);
					const descendant = path.resolve(root, ...relativeParts);
					expect(pathEscapesWorkspace(root, descendant)).toBe(false);
					expect(pathEscapesWorkspace(root, path.resolve(root, ".."))).toBe(true);
					expect(pathEscapesWorkspace(root, `${root}-sibling`)).toBe(true);
				},
			),
		);
	});
	it("follows the real directory when checking a shell cwd", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-cwd-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "outside");
		const linked = path.join(root, "link");
		await fs.mkdir(root);
		await fs.mkdir(outside);
		await fs.symlink(outside, linked);
		await expect(directoryEscapesWorkspace(root, root)).resolves.toBe(false);
		await expect(directoryEscapesWorkspace(root, outside)).resolves.toBe(true);
		await expect(directoryEscapesWorkspace(root, linked)).resolves.toBe(true);
		await fs.rm(parent, { recursive: true, force: true });
	});
	it("rejects an in-root symlink and a new file below it when they resolve outside", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-realpath-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "outside");
		const linked = path.join(root, "link");
		await fs.mkdir(root);
		await fs.mkdir(outside);
		await fs.writeFile(path.join(outside, "secret.txt"), "hidden");
		await fs.symlink(outside, linked);
		await expect(WorkspaceConfinement.forRoot(root).realpathEscapes(path.join(linked, "secret.txt"))).resolves.toBe(
			true,
		);
		await expect(WorkspaceConfinement.forRoot(root).realpathEscapes(path.join(linked, "new.txt"))).resolves.toBe(
			true,
		);
		await expect(WorkspaceConfinement.forRoot(root).realpathEscapes(path.join(root, "visible.txt"))).resolves.toBe(
			false,
		);
		await fs.rm(parent, { recursive: true, force: true });
	});
	it("checks containment lexically without following the candidate's symlinks", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-lexical-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "outside");
		await fs.mkdir(root);
		await fs.mkdir(outside);
		await fs.writeFile(path.join(outside, "id_rsa"), "hidden");
		await fs.symlink(outside, path.join(root, "link"));
		try {
			// Whether the outside target exists, the in-root spelling is admitted lexically
			// and left to the realpath stage, which refuses both the same way.
			expect(pathEscapesWorkspace(root, path.join(root, "link", "id_rsa"))).toBe(false);
			expect(pathEscapesWorkspace(root, path.join(root, "link", "missing"))).toBe(false);
			expect(pathEscapesWorkspace(root, outside)).toBe(true);
			// The root's canonical spelling (macOS /private/var for /var) is still inside.
			const realRoot = await fs.realpath(root);
			expect(pathEscapesWorkspace(root, path.join(realRoot, "file.txt"))).toBe(false);
			expect(pathEscapesWorkspace(realRoot, path.join(root, "file.txt"))).toBe(false);
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform === "win32")(
		"gives one escape error through an outside symlink whatever lies behind it",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-oracle-"));
			const root = path.join(parent, "repo");
			const outside = path.join(parent, "outside");
			await fs.mkdir(root);
			await fs.mkdir(path.join(outside, "locked"), { recursive: true });
			await fs.writeFile(path.join(outside, "id_rsa"), "hidden");
			await fs.chmod(path.join(outside, "locked"), 0o000);
			await fs.symlink(outside, path.join(root, "link"));
			const confinement = WorkspaceConfinement.forRoot(root);
			try {
				for (const probe of ["id_rsa/x", "missing/x", "locked/x"]) {
					const candidate = path.join(root, "link", probe);
					const message = await confinement.readFile(candidate).then(
						() => "read",
						error => String((error as Error).message),
					);
					expect(message).toBe(`Path resolves outside the confined session root (${root}): ${candidate}`);
					await expect(confinement.realpathEscapes(candidate)).resolves.toBe(true);
				}
				// Beneath the root, a file used as a directory still reports ENOTDIR from the pinned walk.
				await fs.writeFile(path.join(root, "file.txt"), "x");
				await expect(confinement.readFile(path.join(root, "file.txt", "x"))).rejects.toMatchObject({
					code: "ENOTDIR",
				});
			} finally {
				await fs.chmod(path.join(outside, "locked"), 0o755);
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it("opens a file inside the root and rejects a swapped in-root symlink", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-open-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "outside.txt");
		const linked = path.join(root, "link");
		await fs.mkdir(root);
		await fs.writeFile(path.join(root, "visible.txt"), "visible");
		await fs.writeFile(outside, "hidden");
		await fs.symlink(outside, linked);
		const visible = await WorkspaceConfinement.forRoot(root).openFile(path.join(root, "visible.txt"));
		expect(await visible.readFile("utf8")).toBe("visible");
		await visible.close();
		await expect(WorkspaceConfinement.forRoot(root).openFile(linked)).rejects.toThrow(/outside/);
		await expect(WorkspaceConfinement.forRoot(root).readFile(linked)).rejects.toThrow(/outside/);
		expect(await WorkspaceConfinement.forRoot(root).readFile(path.join(root, "visible.txt"))).toEqual(
			Buffer.from("visible"),
		);
		await fs.rm(parent, { recursive: true, force: true });
	});
	it.skipIf(process.platform === "win32")(
		"refuses to read a file with another hard link, which may be outside the root",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-hardlink-read-"));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			const secret = path.join(parent, "secret.txt");
			await fs.writeFile(secret, "OUTSIDE_SECRET\n");
			const linked = path.join(root, "linked.txt");
			await fs.link(secret, linked);
			const confinement = WorkspaceConfinement.forRoot(root);
			try {
				await expect(confinement.readFile(linked)).rejects.toThrow(
					`the file has another hard link, which may lie outside the confined session root: ${linked}`,
				);
				await expect(confinement.openFile(linked)).rejects.toThrow(/another hard link/);
				// Once the outside name is gone the file has one link and reads normally.
				await fs.rm(secret);
				expect(await confinement.readFile(linked)).toEqual(Buffer.from("OUTSIDE_SECRET\n"));
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"replaces an existing in-root file, keeps its mode, and creates a nested new file",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-write-"));
			const root = path.join(parent, "repo");
			const existing = path.join(root, "existing.txt");
			await fs.mkdir(root);
			await fs.writeFile(existing, "before\n");
			await fs.chmod(existing, 0o640);
			try {
				await WorkspaceConfinement.forRoot(root).writeFile(existing, "after\n");
				expect(await fs.readFile(existing, "utf8")).toBe("after\n");
				expect((await fs.stat(existing)).mode & 0o777).toBe(0o640);
				const nested = path.join(root, "a", "b", "new.txt");
				await WorkspaceConfinement.forRoot(root).writeFile(nested, "new\n");
				expect(await fs.readFile(nested, "utf8")).toBe("new\n");
				expect((await fs.readdir(root)).sort()).toEqual(["a", "existing.txt"]);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"writes a file whose name nearly fills NAME_MAX, staging it under a shortened temp name",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-long-name-"));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			// 3-byte characters, so the temp name has to be cut on a character boundary.
			const names = [`${"a".repeat(250)}.txt`, `${"가".repeat(83)}.md`];
			try {
				for (const name of names) {
					const target = path.join(root, name);
					await WorkspaceConfinement.forRoot(root).writeFile(target, "long\n");
					expect(await fs.readFile(target, "utf8")).toBe("long\n");
					await WorkspaceConfinement.forRoot(root).writeFile(target, "longer\n");
					expect(await fs.readFile(target, "utf8")).toBe("longer\n");
				}
				expect((await fs.readdir(root)).sort()).toEqual([...names].sort());
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"unlinks an in-root name that starts with two dots without treating it as a parent",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-dotdot-name-"));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			const names = ["..foo", "...config"];
			try {
				for (const name of names) await fs.writeFile(path.join(root, name), "x");
				for (const name of names) await WorkspaceConfinement.forRoot(root).unlink(path.join(root, name));
				expect(await fs.readdir(root)).toEqual([]);
				await fs.writeFile(path.join(parent, "keep"), "keep");
				await expect(WorkspaceConfinement.forRoot(root).unlink(path.join(root, "..", "keep"))).rejects.toThrow();
				expect(await fs.readFile(path.join(parent, "keep"), "utf8")).toBe("keep");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"follows an in-root symlink whose target stays inside the root",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-inroot-link-"));
			const root = path.join(parent, "repo");
			await fs.mkdir(path.join(root, "real"), { recursive: true });
			await fs.writeFile(path.join(root, "real", "file.txt"), "inside\n");
			await fs.symlink(path.join(root, "real"), path.join(root, "alias"));
			try {
				const read = await WorkspaceConfinement.forRoot(root).readFile(path.join(root, "alias", "file.txt"));
				expect(read.toString()).toBe("inside\n");
				await WorkspaceConfinement.forRoot(root).writeFile(path.join(root, "alias", "file.txt"), "changed\n");
				expect(await fs.readFile(path.join(root, "real", "file.txt"), "utf8")).toBe("changed\n");
				expect((await fs.lstat(path.join(root, "alias"))).isSymbolicLink()).toBe(true);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"refuses a parent that became an outside symlink after the path check",
		async () => {
			// The JS realpath check ran against a real directory; the native walk then
			// meets the swapped symlink. Calling the native helper with the
			// already-checked relative path reproduces that window deterministically.
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-race-"));
			const root = path.join(parent, "repo");
			const outside = path.join(parent, "outside");
			await fs.mkdir(root);
			await fs.mkdir(outside);
			await fs.writeFile(path.join(outside, "secret.txt"), "hidden\n");
			await fs.symlink(outside, path.join(root, "sub"));
			const realRoot = await fs.realpath(root);
			const rootId = await rootIdentity(realRoot);
			try {
				expect(() => confinedOpenRead(realRoot, rootId, "sub/secret.txt")).toThrow(/confine:escape/);
				expect(() =>
					confinedWriteFileAtomic(realRoot, rootId, "sub/secret.txt", Buffer.from("overwritten\n"), true),
				).toThrow(/confine:escape/);
				expect(() => confinedWriteFileAtomic(realRoot, rootId, "sub/new.txt", Buffer.from("new\n"), true)).toThrow(
					/confine:escape/,
				);
				expect(() => confinedUnlink(realRoot, rootId, "sub/secret.txt")).toThrow(/confine:escape/);
				expect(() => confinedMkdirAll(realRoot, rootId, "sub/created")).toThrow(/confine:escape/);
				expect(() => confinedOpenRead(realRoot, rootId, "../outside/secret.txt")).toThrow(/confine:escape/);
				expect(await fs.readFile(path.join(outside, "secret.txt"), "utf8")).toBe("hidden\n");
				expect((await fs.readdir(outside)).sort()).toEqual(["secret.txt"]);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")("refuses a final symlink even when it points inside the root", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-final-link-"));
		const root = path.join(parent, "repo");
		await fs.mkdir(root);
		const realRoot = await fs.realpath(root);
		const rootId = await rootIdentity(realRoot);
		await fs.writeFile(path.join(root, "target.txt"), "inside\n");
		await fs.symlink(path.join(root, "target.txt"), path.join(root, "link.txt"));
		try {
			expect(() => confinedOpenRead(realRoot, rootId, "link.txt")).toThrow(/confine:escape/);
			expect(() => confinedWriteFileAtomic(realRoot, rootId, "link.txt", Buffer.from("x"), false)).toThrow(
				/confine:escape/,
			);
			expect(await fs.readFile(path.join(root, "target.txt"), "utf8")).toBe("inside\n");
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});

	/* Regression tests for review findings */

	it.skipIf(process.platform === "win32")(
		"[P2] Preserves final-symlink semantics when unlinking an in-root symlink",
		async () => {
			// Finding 4: unlinkInsideWorkspace should delete the symlink itself, not the target.
			// If resolved with realpath, deleting a symlink to an in-root target will delete the target instead.
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-unlink-symlink-"));
			const root = path.join(parent, "repo");
			const target = path.join(root, "target.txt");
			const link = path.join(root, "link.txt");
			await fs.mkdir(root);
			await fs.writeFile(target, "target content\n");
			await fs.symlink(target, link);
			try {
				await WorkspaceConfinement.forRoot(root).unlink(link);
				// After deletion, the symlink should be gone but the target should still exist
				const linkExists = await fs
					.lstat(link)
					.then(() => true)
					.catch(e => (e.code === "ENOENT" ? false : Promise.reject(e)));
				const targetExists = await fs
					.lstat(target)
					.then(() => true)
					.catch(e => (e.code === "ENOENT" ? false : Promise.reject(e)));
				expect(linkExists).toBe(false);
				expect(targetExists).toBe(true);
				expect(await fs.readFile(target, "utf8")).toBe("target content\n");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects a root renamed away and replaced by an outside symlink after pinning",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-root-symlink-"));
			const root = path.join(parent, "repo");
			const moved = path.join(parent, "repo-moved");
			const outside = path.join(parent, "outside");
			await fs.mkdir(root);
			await fs.mkdir(outside);
			await fs.writeFile(path.join(outside, "secret.txt"), "secret\n");
			try {
				// The first operation pins the root identity.
				await WorkspaceConfinement.forRoot(root).writeFile(path.join(root, "file1.txt"), "content1\n");
				await fs.rename(root, moved);
				await fs.symlink(outside, root);

				await expect(
					WorkspaceConfinement.forRoot(root).writeFile(path.join(root, "file2.txt"), "content2\n"),
				).rejects.toThrow(/outside the confined session root/);
				await expect(WorkspaceConfinement.forRoot(root).readFile(path.join(root, "secret.txt"))).rejects.toThrow(
					/outside the confined session root/,
				);
				await expect(WorkspaceConfinement.forRoot(root).unlink(path.join(root, "secret.txt"))).rejects.toThrow(
					/outside the confined session root/,
				);
				expect((await fs.readdir(outside)).sort()).toEqual(["secret.txt"]);
				expect(await fs.readFile(path.join(outside, "secret.txt"), "utf8")).toBe("secret\n");
				expect((await fs.readdir(moved)).sort()).toEqual(["file1.txt"]);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects a root replaced by a different directory at the same path after pinning",
		async () => {
			// The replacement passes every pathname check: it is a real directory at
			// the pinned canonical path. Only the native descriptor identity check
			// can tell it apart from the pinned root.
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-root-replaced-"));
			const root = path.join(parent, "repo");
			const moved = path.join(parent, "repo-moved");
			await fs.mkdir(root);
			try {
				await WorkspaceConfinement.forRoot(root).writeFile(path.join(root, "file1.txt"), "content1\n");
				await fs.rename(root, moved);
				await fs.mkdir(root);
				await fs.writeFile(path.join(root, "planted.txt"), "planted\n");

				await expect(
					WorkspaceConfinement.forRoot(root).writeFile(path.join(root, "file2.txt"), "content2\n"),
				).rejects.toThrow(/outside the confined session root/);
				await expect(WorkspaceConfinement.forRoot(root).readFile(path.join(root, "planted.txt"))).rejects.toThrow(
					/outside the confined session root/,
				);
				await expect(WorkspaceConfinement.forRoot(root).mkdir(path.join(root, "made"))).rejects.toThrow(
					/outside the confined session root/,
				);
				expect((await fs.readdir(root)).sort()).toEqual(["planted.txt"]);
				expect((await fs.readdir(moved)).sort()).toEqual(["file1.txt"]);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects a native operation whose root descriptor does not match the pinned identity",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-root-id-"));
			const root = path.join(parent, "repo");
			const other = path.join(parent, "other");
			await fs.mkdir(root);
			await fs.mkdir(other);
			await fs.writeFile(path.join(root, "file.txt"), "inside\n");
			const realRoot = await fs.realpath(root);
			const otherId = await rootIdentity(await fs.realpath(other));
			try {
				expect(() => confinedOpenRead(realRoot, otherId, "file.txt")).toThrow(/confine:escape/);
				expect(() => confinedWriteFileAtomic(realRoot, otherId, "new.txt", Buffer.from("x"), true)).toThrow(
					/confine:escape/,
				);
				expect(() => confinedUnlink(realRoot, otherId, "file.txt")).toThrow(/confine:escape/);
				expect(() => confinedMkdirAll(realRoot, otherId, "made")).toThrow(/confine:escape/);
				expect(() => confinedOpenRead(realRoot, "not-an-identity", "file.txt")).toThrow(/confine:escape/);
				expect((await fs.readdir(root)).sort()).toEqual(["file.txt"]);
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it("does not follow an in-root symlink while a confined edit reads and writes", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-edit-symlink-"));
		const root = path.join(parent, "root");
		const outside = path.join(parent, "outside.txt");
		const linked = path.join(root, "escape.txt");
		await fs.mkdir(root);
		await fs.writeFile(outside, "secret\n");
		await fs.writeFile(path.join(root, "inside.txt"), "inside\n");
		await fs.symlink(outside, linked);
		try {
			await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
				expect(getActiveWorkspaceConfinement()?.root).toBe(root);
				await expect(readFileTextInsideActiveWorkspace(linked)).rejects.toThrow(/outside/);
				await expect(writeFileTextInsideActiveWorkspace(linked, "changed\n")).rejects.toThrow(/outside/);
				expect(await readFileTextInsideActiveWorkspace(path.join(root, "inside.txt"))).toBe("inside\n");
			});
			expect(await fs.readFile(outside, "utf8")).toBe("secret\n");
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform === "win32")(
		"keeps LSP location context, symbol lookup, and text edits inside the root",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-lsp-")));
			const root = path.join(parent, "root");
			const outside = path.join(parent, "secret.ts");
			const linked = path.join(root, "linked.ts");
			const inside = path.join(root, "inside.ts");
			await fs.mkdir(root);
			await fs.writeFile(outside, "const secret = 1;\n");
			await fs.writeFile(inside, "const inside = 1;\n");
			await fs.symlink(outside, linked);
			const edit = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "let" }];
			try {
				await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
					expect(await readLocationContext(linked, 1)).toEqual([]);
					expect(await readLocationContext(outside, 1)).toEqual([]);
					expect(await readLocationContext(inside, 1, 0)).toEqual(["1: const inside = 1;"]);
					await expect(resolveSymbolColumn(linked, 1, "secret")).rejects.toThrow(/outside/);
					await expect(applyTextEdits(linked, edit)).rejects.toThrow(/outside/);
					await applyTextEdits(inside, edit);
				});
				expect(await fs.readFile(outside, "utf8")).toBe("const secret = 1;\n");
				expect(await fs.readFile(inside, "utf8")).toBe("let inside = 1;\n");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("publishes writethrough edits through the confined walk", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-writethrough-"));
		const root = path.join(parent, "root");
		const outside = path.join(parent, "outside");
		await fs.mkdir(root);
		await fs.mkdir(outside);
		await fs.writeFile(path.join(root, "inside.txt"), "before\n");
		await fs.symlink(outside, path.join(root, "linked"));
		try {
			await runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), async () => {
				await writethroughNoop(
					path.join(root, "inside.txt"),
					"after\n",
					undefined,
					Bun.file(path.join(root, "inside.txt")),
				);
				await expect(writethroughNoop(path.join(root, "linked", "new.txt"), "escaped\n")).rejects.toThrow(
					/outside/,
				);
			});
			expect(await fs.readFile(path.join(root, "inside.txt"), "utf8")).toBe("after\n");
			expect(await fs.readdir(outside)).toEqual([]);
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"refuses a missing-target write through path-utils when a parent is swapped for an outside symlink after admission",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-missing-write-race-"));
			const root = path.join(parent, "root");
			const nested = path.join(root, "nested");
			const movedNested = path.join(root, "nested-old");
			const outside = path.join(parent, "outside");
			await fs.mkdir(nested, { recursive: true });
			await fs.mkdir(outside);
			const target = path.join(nested, "new.txt");
			const realRealpath = fs.realpath;
			let swapped = false;
			const spy = vi.spyOn(fs, "realpath").mockImplementation((async (
				input: Parameters<typeof fs.realpath>[0],
				options?: unknown,
			) => {
				const result = await (realRealpath as (path: typeof input, options?: unknown) => Promise<string>)(
					input,
					options,
				);
				if (!swapped && typeof input === "string" && path.resolve(input) === nested) {
					swapped = true;
					await fs.rename(nested, movedNested);
					await fs.symlink(outside, nested);
				}
				return result;
			}) as typeof fs.realpath);
			try {
				await expect(
					runWithWorkspaceConfine(WorkspaceConfinement.forRoot(root), () =>
						writeFileTextInsideActiveWorkspace(target, "escaped\n"),
					),
				).rejects.toThrow(/outside the confined session root/);
				expect(await fs.readdir(outside)).toEqual([]);
				expect(await fs.readdir(movedNested)).toEqual([]);
			} finally {
				spy.mockRestore();
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
});
