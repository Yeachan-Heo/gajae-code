import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectEnvSnapshot } from "@gajae-code/utils/env-file";
import {
	captureRecoverablePatchBaseline,
	collectRecoverablePatch,
	combineRecoverablePatches,
	disposeRecoverablePatchBaseline,
	MAX_RECOVERABLE_BASELINE_FILE_BYTES,
	pathSnapshot,
	RECOVERABLE_PATCH_ATTRIBUTION,
	recoveryTempBase,
	trustedRecoverablePatchFile,
} from "../src/session/recoverable-patch";

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function tempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), `gjc-recoverable-${prefix}-`));
	dirs.push(dir);
	return dir;
}

function initRepo(): string {
	const repo = tempDir("repo");
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.email", "test@example.com"]);
	git(repo, ["config", "user.name", "test"]);
	writeFileSync(path.join(repo, "tracked.txt"), "line-1\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", "init"]);
	return repo;
}

function copyWorkspace(repo: string): string {
	const replay = tempDir("replay");
	cpSync(repo, replay, { recursive: true });
	return replay;
}

function applyPatch(repo: string, patch: string): void {
	const patchFile = path.join(tempDir("patch"), "run.patch");
	writeFileSync(patchFile, patch);
	git(repo, ["apply", "--check", patchFile]);
	git(repo, ["apply", patchFile]);
}

function workspaceStatus(repo: string): string {
	return git(repo, ["status", "--porcelain=v2", "--untracked-files=all"]);
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("recoverable patch after an exhausted rate-limit exit", () => {
	test("captures this run's edits and a new file without pre-existing user changes", () => {
		const repo = initRepo();
		// Pre-existing user work that must never appear in the recovered patch.
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");

		const indexPath = path.join(repo, ".git", "index");
		const indexBefore = readFileSync(indexPath);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);

			// The run's own edits.
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\nrun-edit\n");
			writeFileSync(path.join(repo, "new-file.txt"), "created by the run\n");
			const statusBeforeCollect = workspaceStatus(repo);

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;

			// Collection is read-only: the real index and working tree are untouched.
			expect(readFileSync(indexPath)).toEqual(indexBefore);
			expect(workspaceStatus(repo)).toBe(statusBeforeCollect);

			expect(result.files).toEqual(["new-file.txt", "tracked.txt"]);
			expect(result.attribution).toBe(RECOVERABLE_PATCH_ATTRIBUTION);
			expect(result.patch).toContain("+run-edit");
			expect(result.patch).toContain("+created by the run");
			expect(result.patch).not.toContain("+pre-existing");
			expect(result.patch).not.toContain("scratch.txt");

			// Apply the recovered patch to a copy of the run's starting baseline.
			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe("line-1\npre-existing\nrun-edit\n");
			expect(readFileSync(path.join(replay, "new-file.txt"), "utf8")).toBe("created by the run\n");
			expect(readFileSync(path.join(replay, "scratch.txt"), "utf8")).toBe("pre-existing scratch\n");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("creates recovery baseline temp roots with owner-only permissions", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "scratch.txt"), "scratch\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.captureError).toBeUndefined();
			if (process.platform !== "win32") {
				expect(statSync(baseline.objectDir!).mode & 0o777).toBe(0o700);
				expect(statSync(baseline.mirrorDir!).mode & 0o777).toBe(0o700);
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("refuses recovery Git subprocesses when the pinned git predates the inert-read version", () => {
		const repo = initRepo();
		const binDir = tempDir("old-git");
		const marker = path.join(tempDir("old-git-marker"), "ran");
		const fakeGit = path.join(binDir, "git");
		writeFileSync(
			fakeGit,
			`#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.37.0"; exit 0; fi\necho ran > "$FAKE_GIT_MARKER"\nexit 1\n`,
			{ mode: 0o755 },
		);
		const modulePath = path.resolve(import.meta.dir, "../src/session/recoverable-patch.ts");
		const script = `import { captureRecoverablePatchBaseline, collectRecoverablePatch } from ${JSON.stringify(modulePath)}; const b = captureRecoverablePatchBaseline(${JSON.stringify(repo)}); console.log(JSON.stringify({ captureError: b.captureError ?? null, result: collectRecoverablePatch(b) }));`;
		const child = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
				FAKE_GIT_MARKER: marker,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(child.exitCode).toBe(0);
		const parsed = JSON.parse(child.stdout.toString()) as { captureError: string | null };
		expect(parsed.captureError).toContain("git 2.38");
		expect(existsSync(marker)).toBe(false);
	});

	test("rejects a symlink swap when opening a snapshot without O_NOFOLLOW", () => {
		const dir = tempDir("reparse");
		const outside = tempDir("outside");
		const secret = path.join(outside, "secret.txt");
		writeFileSync(secret, "OUTSIDE_SECRET\n");
		const file = path.join(dir, "target.txt");
		writeFileSync(file, "inside\n");
		const link = path.join(dir, "link");
		symlinkSync(secret, link);
		const realLstat = nodeFs.lstatSync;
		let swapped = false;
		const lstatSpy = spyOn(nodeFs, "lstatSync").mockImplementation(((target: unknown, options?: unknown) => {
			const info = realLstat(target as string, options as never);
			if (!swapped && typeof target === "string" && path.resolve(target) === path.resolve(file)) {
				swapped = true;
				nodeFs.renameSync(link, file);
			}
			return info;
		}) as typeof nodeFs.lstatSync);
		const realOpen = nodeFs.openSync;
		const openSpy = spyOn(nodeFs, "openSync").mockImplementation(((
			target: unknown,
			flags: unknown,
			...rest: unknown[]
		) => {
			const stripped = typeof flags === "number" ? flags & ~(nodeFs.constants.O_NOFOLLOW ?? 0) : flags;
			return realOpen(target as string, stripped as never, ...(rest as never[]));
		}) as typeof nodeFs.openSync);
		try {
			expect(() => pathSnapshot(file, 1024)).toThrow(/changed/);
		} finally {
			lstatSpy.mockRestore();
			openSpy.mockRestore();
		}
	});

	test("bounds snapshot reads when a file grows after the descriptor size check", () => {
		const dir = tempDir("growth");
		const file = path.join(dir, "grow.txt");
		writeFileSync(file, "0123456789");
		const realFstat = nodeFs.fstatSync;
		let grew = false;
		const fstatSpy = spyOn(nodeFs, "fstatSync").mockImplementation(((fd: unknown, options?: unknown) => {
			const info = realFstat(fd as number, options as never);
			if (!grew) {
				grew = true;
				nodeFs.truncateSync(file, 100);
			}
			return info;
		}) as typeof nodeFs.fstatSync);
		try {
			expect(pathSnapshot(file, 16)).toEqual({ kind: "oversized", size: 17 });
		} finally {
			fstatSpy.mockRestore();
		}
	});

	test.skipIf(process.platform === "win32")(
		"does not block when a regular file is swapped for a FIFO between lstat and open",
		() => {
			const dir = tempDir("fifo-race");
			const file = path.join(dir, "target.txt");
			writeFileSync(file, "data\n");
			const fifo = path.join(dir, "swapped-fifo");
			execFileSync("mkfifo", [fifo]);
			const realLstat = nodeFs.lstatSync;
			let swapped = false;
			const lstatSpy = spyOn(nodeFs, "lstatSync").mockImplementation(((target: unknown, options?: unknown) => {
				const info = realLstat(target as string, options as never);
				if (!swapped && typeof target === "string" && path.resolve(target) === path.resolve(file)) {
					swapped = true;
					nodeFs.renameSync(fifo, file);
				}
				return info;
			}) as typeof nodeFs.lstatSync);
			try {
				expect(pathSnapshot(file, 1024).kind).toBe("special");
			} finally {
				lstatSpy.mockRestore();
			}
		},
		4000,
	);

	test("reports no net change when the run reverts tracked and untracked edits to baseline", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\nrun-edit\n");
			writeFileSync(path.join(repo, "scratch.txt"), "run scratch\n");
			// A deliberate reversion to the starting state is not a change.
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
			writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");
			expect(collectRecoverablePatch(baseline)).toEqual({ status: "empty" });
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("distinguishes collection failure from an empty diff", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		const broken = { ...baseline, baselineRef: "0000000000000000000000000000000000000000" };
		const result = collectRecoverablePatch(broken);
		expect(result.status).toBe("collection-failed");
		if (result.status === "collection-failed") expect(result.error.length).toBeGreaterThan(0);
		disposeRecoverablePatchBaseline(baseline);
	});

	test("reports unavailable outside a git work tree instead of an empty patch", () => {
		const workspace = tempDir("plain");
		const baseline = captureRecoverablePatchBaseline(workspace);
		expect(collectRecoverablePatch(baseline)).toEqual({
			status: "unavailable",
			workspace,
			reason: "workspace is not a git work tree with a baseline commit",
		});
	});

	test("captures binary edits and new binary files with applicable patches", () => {
		const repo = initRepo();
		const trackedBinary = Buffer.from([0x00, 0x01, 0x02, 0xff]);
		writeFileSync(path.join(repo, "binary.bin"), trackedBinary);
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "add binary"]);

		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			const updatedBinary = Buffer.from([0x00, 0x09, 0x02, 0xff]);
			const createdBinary = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
			writeFileSync(path.join(repo, "binary.bin"), updatedBinary);
			writeFileSync(path.join(repo, "new.bin"), createdBinary);

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["binary.bin", "new.bin"]);

			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, "binary.bin"))).toEqual(updatedBinary);
			expect(readFileSync(path.join(replay, "new.bin"))).toEqual(createdBinary);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("normalizes paths for subdirectory runs and preserves header-like hunk content", () => {
		const repo = initRepo();
		mkdirSync(path.join(repo, "sub"));
		writeFileSync(path.join(repo, "sub", "tracked.txt"), "tracked\n");
		writeFileSync(path.join(repo, "sub", "notes.txt"), "-- original\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "add sub files"]);

		const baseline = captureRecoverablePatchBaseline(path.join(repo, "sub"));
		try {
			const replay = copyWorkspace(repo);
			writeFileSync(path.join(repo, "sub", "tracked.txt"), "tracked\nrun\n");
			writeFileSync(path.join(repo, "sub", "notes.txt"), "++ updated\n");
			writeFileSync(path.join(repo, "sub", "added.txt"), "added\n");

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["sub/added.txt", "sub/notes.txt", "sub/tracked.txt"]);
			expect(result.patch).toContain("--- a/sub/notes.txt");
			expect(result.patch).toContain("--- original");
			expect(result.patch).toContain("+++ updated");

			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, "sub", "tracked.txt"), "utf8")).toBe("tracked\nrun\n");
			expect(readFileSync(path.join(replay, "sub", "notes.txt"), "utf8")).toBe("++ updated\n");
			expect(readFileSync(path.join(replay, "sub", "added.txt"), "utf8")).toBe("added\n");
			expect(existsSync(path.join(replay, "added.txt"))).toBe(false);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("reports and applies deletion of a baseline-untracked file", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			rmSync(path.join(repo, "scratch.txt"));

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["scratch.txt"]);

			applyPatch(replay, result.patch);
			expect(existsSync(path.join(replay, "scratch.txt"))).toBe(false);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("captures new and deleted empty files with applicable patches", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "empty-del.txt"), "");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			rmSync(path.join(repo, "empty-del.txt"));
			writeFileSync(path.join(repo, "empty-add.txt"), "");

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["empty-add.txt", "empty-del.txt"]);

			applyPatch(replay, result.patch);
			expect(existsSync(path.join(replay, "empty-del.txt"))).toBe(false);
			expect(statSync(path.join(replay, "empty-add.txt")).size).toBe(0);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("preserves pre-existing staged changes and never mutates the index", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "staged.txt"), "pre-existing staged\n");
		git(repo, ["add", "staged.txt"]);
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing unstaged\n");

		const indexPath = path.join(repo, ".git", "index");
		const indexBefore = readFileSync(indexPath);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing unstaged\nrun-edit\n");

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["tracked.txt"]);
			expect(result.patch).not.toContain("pre-existing staged");
			expect(readFileSync(indexPath)).toEqual(indexBefore);

			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe(
				"line-1\npre-existing unstaged\nrun-edit\n",
			);
			expect(readFileSync(path.join(replay, "staged.txt"), "utf8")).toBe("pre-existing staged\n");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("captures a new nested file from a clean baseline", () => {
		const repo = initRepo();
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			mkdirSync(path.join(repo, "nested"));
			writeFileSync(path.join(repo, "nested", "added.txt"), "added\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status === "patch") expect(result.files).toEqual(["nested/added.txt"]);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")(
		"skips untracked special files instead of blocking baseline capture and collection",
		() => {
			const repo = initRepo();
			const fifo = path.join(repo, "pipe");
			execFileSync("mkfifo", [fifo]);
			const baseline = captureRecoverablePatchBaseline(repo);
			try {
				// Capturing must never open the FIFO: with no writer that open blocks forever.
				expect(baseline.captureError).toBeUndefined();
				expect(baseline.untracked.has("pipe")).toBe(false);
				execFileSync("mkfifo", [path.join(repo, "run-pipe")]);
				expect(collectRecoverablePatch(baseline)).toEqual({ status: "empty" });
			} finally {
				disposeRecoverablePatchBaseline(baseline);
			}
		},
	);

	test.skipIf(process.platform === "win32")("captures a new untracked symlink without following its target", () => {
		const repo = initRepo();
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			const fifo = path.join(tempDir("fifo"), "target-pipe");
			execFileSync("mkfifo", [fifo]);
			const link = path.join(repo, "link-to-fifo");
			symlinkSync(fifo, link);

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["link-to-fifo"]);
			expect(result.patch).toContain("new file mode 120000");
			expect(result.patch).toContain(`+${fifo}`);

			applyPatch(replay, result.patch);
			expect(lstatSync(path.join(replay, "link-to-fifo")).isSymbolicLink()).toBe(true);
			expect(readlinkSync(path.join(replay, "link-to-fifo"))).toBe(fifo);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")("captures modified and deleted baseline-untracked symlinks", () => {
		const repo = initRepo();
		const targets = tempDir("targets");
		const oldTarget = path.join(targets, "old-target");
		const newTarget = path.join(targets, "new-target");
		const goneTarget = path.join(targets, "gone-target");
		const keepTarget = path.join(targets, "keep-target");
		symlinkSync(oldTarget, path.join(repo, "changed-link"));
		symlinkSync(goneTarget, path.join(repo, "deleted-link"));
		symlinkSync(keepTarget, path.join(repo, "unchanged-link"));
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			rmSync(path.join(repo, "changed-link"));
			symlinkSync(newTarget, path.join(repo, "changed-link"));
			rmSync(path.join(repo, "deleted-link"));

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["changed-link", "deleted-link"]);
			expect(result.patch).not.toContain("unchanged-link");

			applyPatch(replay, result.patch);
			expect(readlinkSync(path.join(replay, "changed-link"))).toBe(newTarget);
			expect(existsSync(path.join(replay, "deleted-link"))).toBe(false);
			expect(readlinkSync(path.join(replay, "unchanged-link"))).toBe(keepTarget);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")(
		"does not follow a symlink that replaces a baseline-untracked regular file",
		() => {
			const repo = initRepo();
			writeFileSync(path.join(repo, "replace-me.txt"), "baseline\n");
			const baseline = captureRecoverablePatchBaseline(repo);
			try {
				const replay = copyWorkspace(repo);
				const fifo = path.join(tempDir("fifo"), "blocking-pipe");
				execFileSync("mkfifo", [fifo]);
				rmSync(path.join(repo, "replace-me.txt"));
				symlinkSync(fifo, path.join(repo, "replace-me.txt"));

				// Replacing the baseline file with a symlink to a FIFO must never open
				// the FIFO, which would block collection forever.
				const result = collectRecoverablePatch(baseline);
				expect(result.status).toBe("patch");
				if (result.status !== "patch") return;
				expect(result.files).toEqual(["replace-me.txt"]);

				applyPatch(replay, result.patch);
				expect(lstatSync(path.join(replay, "replace-me.txt")).isSymbolicLink()).toBe(true);
				expect(readlinkSync(path.join(replay, "replace-me.txt"))).toBe(fifo);
			} finally {
				disposeRecoverablePatchBaseline(baseline);
			}
		},
	);

	test("keeps separate root-scoped patches when combining results from multiple repositories", () => {
		const repoA = initRepo();
		const repoB = initRepo();
		const baselineA = captureRecoverablePatchBaseline(repoA);
		const baselineB = captureRecoverablePatchBaseline(repoB);
		try {
			writeFileSync(path.join(repoA, "tracked.txt"), "line-1\nfrom-repo-a\n");
			writeFileSync(path.join(repoB, "tracked.txt"), "line-1\nfrom-repo-b\n");
			const resultA = collectRecoverablePatch(baselineA);
			const resultB = collectRecoverablePatch(baselineB);
			expect(resultA.status).toBe("patch");
			expect(resultB.status).toBe("patch");
			if (resultA.status !== "patch" || resultB.status !== "patch") return;
			expect(resultA.workspace).toBe(repoA);
			expect(resultB.workspace).toBe(repoB);

			const combined = combineRecoverablePatches([resultA, resultB]);
			expect(combined.status).toBe("patches");
			if (combined.status !== "patches") return;
			expect(combined.patches.map(scope => scope.workspace).sort()).toEqual([repoA, repoB].sort());
			const scopeA = combined.patches.find(scope => scope.workspace === repoA)!;
			const scopeB = combined.patches.find(scope => scope.workspace === repoB)!;
			expect(scopeA.files).toEqual(["tracked.txt"]);
			expect(scopeB.files).toEqual(["tracked.txt"]);
			expect(scopeA.patch).toContain("+from-repo-a");
			expect(scopeA.patch).not.toContain("from-repo-b");
			expect(scopeB.patch).toContain("+from-repo-b");
			expect(scopeB.patch).not.toContain("from-repo-a");
			expect("patch" in combined).toBe(false);
		} finally {
			disposeRecoverablePatchBaseline(baselineA);
			disposeRecoverablePatchBaseline(baselineB);
		}
	});

	test("escapes an unusual filename in diff headers so the patch stays appliable", () => {
		const repo = initRepo();
		const weird = "weird\nname.txt";
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			writeFileSync(path.join(repo, weird), "created by the run\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual([weird]);
			expect(result.patch).toContain('"a/weird\\nname.txt"');

			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, weird), "utf8")).toBe("created by the run\n");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("captures an edit to a baseline-untracked file that becomes ignored", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, ".gitignore"), "");
		git(repo, ["add", ".gitignore"]);
		git(repo, ["commit", "-qm", "gitignore"]);
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			writeFileSync(path.join(repo, "scratch.txt"), "pre-existing\nrun-edit\n");
			writeFileSync(path.join(repo, ".gitignore"), "scratch.txt\n");

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual([".gitignore", "scratch.txt"]);
			expect(result.patch).toContain("+run-edit");

			applyPatch(replay, result.patch);
			expect(readFileSync(path.join(replay, "scratch.txt"), "utf8")).toBe("pre-existing\nrun-edit\n");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")("captures a mode-only change to a baseline-untracked file", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "script.sh"), "#!/bin/sh\necho hi\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const replay = copyWorkspace(repo);
			chmodSync(path.join(replay, "script.sh"), 0o644);
			chmodSync(path.join(repo, "script.sh"), 0o755);

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["script.sh"]);
			expect(result.patch).toContain("old mode 100644");
			expect(result.patch).toContain("new mode 100755");

			applyPatch(replay, result.patch);
			expect(statSync(path.join(replay, "script.sh")).mode & 0o111).toBe(0o111);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")(
		"fails closed instead of running a project-selected git when launch PATH is empty",
		() => {
			const project = tempDir("project");
			const repo = path.join(project, "repo");
			mkdirSync(path.join(repo, ".git"), { recursive: true });
			const fakeBin = path.join(project, "fake-bin");
			mkdirSync(fakeBin);
			const marker = path.join(project, "fake-git-ran");
			writeFileSync(path.join(fakeBin, "git"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
			chmodSync(path.join(fakeBin, "git"), 0o755);
			writeFileSync(path.join(repo, ".env"), `PATH=${fakeBin}\n`);
			const source = path.resolve(import.meta.dir, "../src/session/recoverable-patch.ts");
			const script = `const { captureRecoverablePatchBaseline } = await import(${JSON.stringify(source)}); const baseline = captureRecoverablePatchBaseline(${JSON.stringify(repo)}); console.log(JSON.stringify({ error: baseline.captureError ?? null }));`;
			const output = execFileSync(process.execPath, ["-e", script], {
				cwd: repo,
				env: {
					HOME: process.env.HOME ?? "",
					PATH: "",
					...(process.env.BUN_INSTALL ? { BUN_INSTALL: process.env.BUN_INSTALL } : {}),
				},
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
			expect(output).toContain("trusted launch PATH");
			expect(existsSync(marker)).toBe(false);
		},
	);

	test("captures baseline without invoking configured clean filters", () => {
		const repo = initRepo();
		const marker = path.join(repo, "filter-ran");
		writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=evil\n");
		git(repo, ["add", ".gitattributes"]);
		git(repo, ["commit", "-qm", "attributes"]);
		git(repo, ["config", "filter.evil.clean", `sh -c "touch '${marker}'; cat"`]);
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.captureError).toBeUndefined();
			expect(existsSync(marker)).toBe(false);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("keeps baseline objects out of the repository object store", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.baselineRef).not.toBeNull();
			expect(() =>
				execFileSync("git", ["cat-file", "-t", baseline.baselineRef!], {
					cwd: repo,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}),
			).toThrow();
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test.skipIf(process.platform === "win32")(
		"rejects a baseline-untracked path whose ancestor becomes a symlink",
		() => {
			const repo = initRepo();
			mkdirSync(path.join(repo, "nested"));
			writeFileSync(path.join(repo, "nested", "leaf.txt"), "baseline leaf\n");
			const baseline = captureRecoverablePatchBaseline(repo);
			const external = tempDir("external");
			writeFileSync(path.join(external, "leaf.txt"), "external secret\n");
			try {
				rmSync(path.join(repo, "nested"), { recursive: true, force: true });
				symlinkSync(external, path.join(repo, "nested"));
				const result = collectRecoverablePatch(baseline);
				expect(result.status).toBe("collection-failed");
				if (result.status === "collection-failed") expect(result.error).toContain("symlinked ancestor");
			} finally {
				disposeRecoverablePatchBaseline(baseline);
			}
		},
	);

	test("reconciles baseline-untracked files even after they are staged", () => {
		const unchanged = initRepo();
		writeFileSync(path.join(unchanged, "scratch.txt"), "pre-existing\n");
		const baselineUnchanged = captureRecoverablePatchBaseline(unchanged);
		try {
			git(unchanged, ["add", "scratch.txt"]);
			expect(collectRecoverablePatch(baselineUnchanged)).toEqual({ status: "empty" });
		} finally {
			disposeRecoverablePatchBaseline(baselineUnchanged);
		}

		const edited = initRepo();
		writeFileSync(path.join(edited, "scratch.txt"), "pre-existing\n");
		const baselineEdited = captureRecoverablePatchBaseline(edited);
		try {
			writeFileSync(path.join(edited, "scratch.txt"), "pre-existing\nrun-edit\n");
			git(edited, ["add", "scratch.txt"]);
			const result = collectRecoverablePatch(baselineEdited);
			expect(result.status).toBe("patch");
			if (result.status === "patch") {
				expect(result.files).toEqual(["scratch.txt"]);
				expect(result.patch).toContain("+run-edit");
				expect(result.patch.match(/diff --git/g)?.length).toBe(1);
			}
		} finally {
			disposeRecoverablePatchBaseline(baselineEdited);
		}

		const deleted = initRepo();
		writeFileSync(path.join(deleted, "scratch.txt"), "pre-existing\n");
		const baselineDeleted = captureRecoverablePatchBaseline(deleted);
		try {
			git(deleted, ["add", "scratch.txt"]);
			rmSync(path.join(deleted, "scratch.txt"));
			const result = collectRecoverablePatch(baselineDeleted);
			expect(result.status).toBe("patch");
			if (result.status === "patch") {
				expect(result.files).toEqual(["scratch.txt"]);
				expect(result.patch).toContain("deleted file mode");
			}
		} finally {
			disposeRecoverablePatchBaseline(baselineDeleted);
		}
	});

	test("preserves unavailable scopes alongside recovered patches", () => {
		const repo = initRepo();
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
			const patched = collectRecoverablePatch(baseline);
			const combined = combineRecoverablePatches([
				{ status: "unavailable", workspace: "/missing/worktree", reason: "not a git work tree" },
				patched,
			]);
			expect(combined.status).toBe("patches");
			if (combined.status === "patches") {
				expect(combined.patches).toHaveLength(1);
				expect(combined.unavailable).toEqual([{ workspace: "/missing/worktree", reason: "not a git work tree" }]);
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("keeps the launch-time dotenv provenance authoritative after the declaration is removed", () => {
		const project = tempDir("dotenv");
		const envFile = path.join(project, ".env");
		writeFileSync(envFile, "GJC_RECOVERABLE_PATCH_FILE=/tmp/project.patch\n");
		const launchSnapshot = projectEnvSnapshot(project);
		const env = { GJC_RECOVERABLE_PATCH_FILE: "/tmp/project.patch" };
		expect(trustedRecoverablePatchFile(env, launchSnapshot)).toBeUndefined();

		// Removing the declaration mid-run must not turn the stale launch-time value into
		// an operator override: print mode validates against the launch snapshot.
		rmSync(envFile);
		const lateSnapshot = projectEnvSnapshot(project);
		expect(trustedRecoverablePatchFile(env, lateSnapshot)).toBe("/tmp/project.patch");
		expect(trustedRecoverablePatchFile(env, launchSnapshot)).toBeUndefined();
	});

	test("clears an inherited GIT_INDEX_FILE before resolving the repository index", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n");
		writeFileSync(path.join(repo, "ignored.txt"), "v1\n");
		git(repo, ["add", ".gitignore"]);
		git(repo, ["add", "-f", "ignored.txt"]);
		git(repo, ["commit", "-qm", "ignored tracked file"]);

		const alternate = path.join(tempDir("alternate-index"), "index");
		execFileSync("git", ["read-tree", "--empty"], {
			cwd: repo,
			env: { ...process.env, GIT_INDEX_FILE: alternate },
			stdio: ["ignore", "ignore", "ignore"],
		});
		const saved = process.env.GIT_INDEX_FILE;
		process.env.GIT_INDEX_FILE = alternate;
		let baseline: ReturnType<typeof captureRecoverablePatchBaseline> | undefined;
		try {
			baseline = captureRecoverablePatchBaseline(repo);
			expect(baseline.captureError).toBeUndefined();
			writeFileSync(path.join(repo, "ignored.txt"), "v1\nrun-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			// An alternate index would leave the ignored-but-tracked file outside the
			// baseline tree and turn every tracked file into a spurious addition.
			expect(result.files).toEqual(["ignored.txt"]);
			expect(result.patch).toContain("+run-edit");
		} finally {
			if (saved === undefined) delete process.env.GIT_INDEX_FILE;
			else process.env.GIT_INDEX_FILE = saved;
			disposeRecoverablePatchBaseline(baseline ?? null);
		}
	});

	test("keeps baseline mirror and scratch files out of the patch when TMPDIR is inside the workspace", () => {
		const repo = initRepo();
		const insideTmp = path.join(repo, "tmp");
		mkdirSync(insideTmp);
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");
		const savedTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = insideTmp;
		let baseline: ReturnType<typeof captureRecoverablePatchBaseline> | undefined;
		try {
			baseline = captureRecoverablePatchBaseline(repo);
			expect(baseline.captureError).toBeUndefined();
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual(["tracked.txt"]);
			expect(result.patch).not.toContain("gjc-recoverable");
			expect(result.patch).not.toContain("pre-existing scratch");
		} finally {
			if (savedTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = savedTmpdir;
			disposeRecoverablePatchBaseline(baseline ?? null);
		}
	});

	test("does not emit a pre-existing ignored file when the run makes it visible", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, ".gitignore"), "hidden.txt\n");
		git(repo, ["add", ".gitignore"]);
		git(repo, ["commit", "-qm", "ignore hidden"]);
		writeFileSync(path.join(repo, "hidden.txt"), "pre-existing secret\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			writeFileSync(path.join(repo, ".gitignore"), "other.txt\n");
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files).toEqual([".gitignore", "tracked.txt"]);
			expect(result.patch).not.toContain("+pre-existing secret");
			expect(result.patch).not.toContain("new file mode");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("collects without invoking configured clean filters or fsmonitor", () => {
		const repo = initRepo();
		const filterMarker = path.join(repo, "filter-ran");
		const fsmonitorMarker = path.join(repo, "fsmonitor-ran");
		const fsmonitorHook = path.join(repo, "fsmonitor.sh");
		writeFileSync(fsmonitorHook, `#!/bin/sh\ntouch '${fsmonitorMarker}'\nexit 0\n`);
		chmodSync(fsmonitorHook, 0o755);
		writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=evil\n");
		git(repo, ["add", ".gitattributes"]);
		git(repo, ["commit", "-qm", "attributes"]);
		git(repo, ["config", "filter.evil.clean", `sh -c "touch '${filterMarker}'; cat"`]);
		git(repo, ["config", "core.fsmonitor", fsmonitorHook]);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.captureError).toBeUndefined();
			expect(existsSync(filterMarker)).toBe(false);
			expect(existsSync(fsmonitorMarker)).toBe(false);
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			expect(existsSync(filterMarker)).toBe(false);
			expect(existsSync(fsmonitorMarker)).toBe(false);
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("clears Git for Windows stdio redirection for recovery subprocesses", () => {
		const repo = initRepo();
		const redirectTarget = path.join(tempDir("redirect"), "captured-output.txt");
		const saved = process.env.GIT_REDIRECT_STDOUT;
		process.env.GIT_REDIRECT_STDOUT = redirectTarget;
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.captureError).toBeUndefined();
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.patch).toContain("+run-edit");
			expect(existsSync(redirectTarget)).toBe(false);
		} finally {
			if (saved === undefined) delete process.env.GIT_REDIRECT_STDOUT;
			else process.env.GIT_REDIRECT_STDOUT = saved;
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("ignores a project dotenv recovery destination and keeps an operator override", () => {
		const env = { GJC_RECOVERABLE_PATCH_FILE: "/tmp/project.patch" };
		expect(
			trustedRecoverablePatchFile(env, {
				values: { GJC_RECOVERABLE_PATCH_FILE: "/tmp/project.patch" },
				dynamic: new Set(),
			}),
		).toBeUndefined();
		expect(trustedRecoverablePatchFile(env, { values: {}, dynamic: new Set() })).toBe("/tmp/project.patch");
		expect(trustedRecoverablePatchFile(env, { values: {}, dynamic: new Set(), incomplete: true })).toBeUndefined();
		expect(
			trustedRecoverablePatchFile(env, {
				values: { GJC_RECOVERABLE_PATCH_FILE: "/tmp/project.patch" },
				dynamic: new Set(["GJC_RECOVERABLE_PATCH_FILE"]),
			}),
		).toBeUndefined();
	});
});

describe("recovery temp containment and snapshot budgets", () => {
	test("rejects a temp base named like a parent component inside the workspace", () => {
		const repo = initRepo();
		const inside = path.join(repo, "..tmp");
		mkdirSync(inside, { recursive: true });
		const savedTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = inside;
		try {
			const base = recoveryTempBase([repo]);
			// A legitimate child named `..tmp` must not be mistaken for an escaping path,
			// so a temp base inside the workspace is refused and an outside one is used.
			expect(base === repo || base.startsWith(`${repo}${path.sep}`)).toBe(false);
		} finally {
			if (savedTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = savedTmpdir;
		}
	});

	test("marks baseline capture failed when an untracked file exceeds the per-file budget", () => {
		const repo = initRepo();
		const large = path.join(repo, "large.bin");
		writeFileSync(large, "");
		truncateSync(large, MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			expect(baseline.captureError).toContain("baseline snapshot budget");
			expect(baseline.mirrorDir).toBeNull();
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("fails collection explicitly before reading an oversized new untracked file", () => {
		const repo = initRepo();
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			const large = path.join(repo, "large-new.bin");
			writeFileSync(large, "");
			truncateSync(large, MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("collection-failed");
			if (result.status === "collection-failed") {
				expect(result.error).toContain("collection snapshot budget");
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("fails collection explicitly when a baseline-untracked file grows past the budget", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "scratch.bin"), "small\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			truncateSync(path.join(repo, "scratch.bin"), MAX_RECOVERABLE_BASELINE_FILE_BYTES + 1);
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("collection-failed");
			if (result.status === "collection-failed") {
				expect(result.error).toContain("collection snapshot budget");
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("fails collection closed when a tracked path has a symlinked ancestor", () => {
		const repo = initRepo();
		mkdirSync(path.join(repo, "nested"));
		writeFileSync(path.join(repo, "nested", "key"), "baseline\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-qm", "nested tracked file"]);
		const external = tempDir("external-secret");
		writeFileSync(path.join(external, "key"), "external-secret\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			rmSync(path.join(repo, "nested"), { recursive: true, force: true });
			symlinkSync(external, path.join(repo, "nested"));
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("collection-failed");
			if (result.status === "collection-failed") {
				expect(result.error).toContain("symlinked ancestor");
			}
			expect(JSON.stringify(result)).not.toContain("external-secret");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("includes a file first created under an ignored path after baseline", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
		git(repo, ["add", ".gitignore"]);
		git(repo, ["commit", "-qm", "ignore logs"]);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			writeFileSync(path.join(repo, "debug.log"), "run log\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status === "patch") {
				expect(result.files).toEqual(["debug.log"]);
				expect(result.patch).toContain("+run log");
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("fails collection closed for a tracked pathname with invalid UTF-8 bytes", () => {
		if (process.platform === "win32") return;
		const repo = initRepo();
		const badName = Buffer.concat([Buffer.from("bad-"), Buffer.from([0xff]), Buffer.from(".txt")]);
		const badPath = Buffer.concat([Buffer.from(`${repo}${path.sep}`), badName]);
		nodeFs.writeFileSync(badPath, "baseline\n");
		git(repo, ["add", "-A"]);
		git(repo, ["commit", "-qm", "invalid utf8 pathname"]);
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			nodeFs.writeFileSync(badPath, "run-edit\n");
			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("collection-failed");
			if (result.status === "collection-failed") {
				expect(result.error).toContain("UTF-8");
			}
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});
});
