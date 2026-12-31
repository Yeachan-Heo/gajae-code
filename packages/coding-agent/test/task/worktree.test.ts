import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@gajae-code/natives";
import * as utils from "@gajae-code/utils";
import { hashPath } from "@gajae-code/utils";
import {
	applyNestedPatches,
	captureBaseline,
	captureDeltaPatch,
	cleanupIsolation,
	cleanupTaskBranches,
	commitToBranch,
	ensureIsolation,
	getGitNoIndexNullPath,
	getRepoRoot,
	mergeTaskBranches,
	NestedPatchApplyError,
	parseIsolationMode,
	serializeRecoveryPatchBundle,
	verifyNestedPatchesApplied,
	verifyRootPatchesApplied,
} from "../../src/task/worktree";
import * as gitUtils from "../../src/utils/git";

const tempDirs: string[] = [];

async function runGit(repo: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], {
		cwd: repo,
		stderr: "pipe",
		stdout: "pipe",
		windowsHide: true,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if ((exitCode ?? 0) !== 0) {
		throw new Error(stderr.trim() || stdout.trim() || `git ${args.join(" ")} failed with exit code ${exitCode ?? 0}`);
	}
	return stdout.trim();
}

async function createGitRepo(): Promise<{ baseBranch: string; repo: string }> {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-worktree-"));
	tempDirs.push(repo);
	await runGit(repo, ["init"]);
	await runGit(repo, ["config", "user.email", "test@example.com"]);
	await runGit(repo, ["config", "user.name", "Test User"]);
	await fs.writeFile(path.join(repo, "merged.txt"), "base version\n");
	await fs.writeFile(path.join(repo, "staged.txt"), "base staged\n");
	await runGit(repo, ["add", "."]);
	await runGit(repo, ["commit", "-m", "initial"]);
	return {
		baseBranch: await runGit(repo, ["branch", "--show-current"]),
		repo,
	};
}

interface SlowGit {
	release(): Promise<void>;
	started: Promise<void>;
}

async function slowMatchingGit(
	match: (command: readonly string[], cwd: string | undefined) => boolean,
): Promise<SlowGit> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-slow-git-"));
	tempDirs.push(dir);
	const releasePath = path.join(dir, "release");
	const scriptPath = path.join(dir, "git");
	const realGit = Bun.which("git") ?? "git";
	await fs.writeFile(
		scriptPath,
		'#!/bin/sh\nwhile [ ! -f "$GJC_SLOW_GIT_RELEASE" ]; do sleep 0.01; done\nexec "$GJC_SLOW_GIT_REAL" "$@"\n',
	);
	await fs.chmod(scriptPath, 0o755);
	const started = Promise.withResolvers<void>();
	const originalSpawn = Bun.spawn.bind(Bun);
	vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
		if (
			Array.isArray(command) &&
			command[0] === "git" &&
			match(command, typeof options?.cwd === "string" ? options.cwd : undefined)
		) {
			started.resolve();
			const env = (options?.env as Record<string, string | undefined> | undefined) ?? process.env;
			return originalSpawn(["/bin/sh", scriptPath, ...command.slice(1)], {
				...options,
				env: { ...env, GJC_SLOW_GIT_RELEASE: releasePath, GJC_SLOW_GIT_REAL: realGit },
			} as never);
		}
		return originalSpawn(command, options as never);
	}) as unknown as typeof Bun.spawn);
	return {
		started: started.promise,
		release: async () => {
			await fs.writeFile(releasePath, "release\n");
		},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("worktree isolation helpers", () => {
	it("returns platform-specific null path for git --no-index diffs", () => {
		const expected = process.platform === "win32" ? "NUL" : "/dev/null";
		expect(getGitNoIndexNullPath()).toBe(expected);
	});

	it("maps every isolation mode to the native backend contract", () => {
		expect(parseIsolationMode("none")).toBeUndefined();
		expect(parseIsolationMode("auto")).toBeUndefined();
		expect(parseIsolationMode("apfs")).toBe(natives.IsoBackendKind.Apfs);
		expect(parseIsolationMode("btrfs")).toBe(natives.IsoBackendKind.Btrfs);
		expect(parseIsolationMode("zfs")).toBe(natives.IsoBackendKind.Zfs);
		expect(parseIsolationMode("reflink")).toBe(natives.IsoBackendKind.LinuxReflink);
		expect(parseIsolationMode("overlayfs")).toBe(natives.IsoBackendKind.Overlayfs);
		expect(parseIsolationMode("fuse-overlay")).toBe(natives.IsoBackendKind.Overlayfs);
		expect(parseIsolationMode("projfs")).toBe(natives.IsoBackendKind.Projfs);
		expect(parseIsolationMode("fuse-projfs")).toBe(natives.IsoBackendKind.Projfs);
		expect(parseIsolationMode("block-clone")).toBe(natives.IsoBackendKind.WindowsBlockClone);
		expect(parseIsolationMode("rcopy")).toBe(natives.IsoBackendKind.Rcopy);
		expect(parseIsolationMode("worktree")).toBe(natives.IsoBackendKind.Rcopy);
	});

	it("retries isoResolve candidates when a backend is path-unavailable", async () => {
		const { repo } = await createGitRepo();
		const wt = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-iso-wt-"));
		tempDirs.push(wt);
		vi.spyOn(utils, "getWorktreesDir").mockReturnValue(wt);
		vi.spyOn(utils, "getWorktreeDir").mockImplementation(segment => path.join(wt, segment));
		const unavailable = new Error("ISO_UNAVAILABLE: btrfs source is not a subvolume");
		const isoResolve = vi.spyOn(natives, "isoResolve").mockReturnValue({
			kind: natives.IsoBackendKind.Btrfs,
			candidates: [natives.IsoBackendKind.Btrfs, natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		const isoStart = vi
			.spyOn(natives, "isoStart")
			.mockRejectedValueOnce(unavailable)
			.mockResolvedValueOnce(undefined);
		vi.spyOn(natives, "isoIsUnavailableError").mockImplementation(message => message.startsWith("ISO_UNAVAILABLE:"));

		const handle = await ensureIsolation(repo, "retry-path-unavailable");

		expect(isoResolve).toHaveBeenCalledWith(null);
		expect(isoStart.mock.calls.map(call => call[0])).toEqual([
			natives.IsoBackendKind.Btrfs,
			natives.IsoBackendKind.Rcopy,
		]);
		expect(handle.backend).toBe(natives.IsoBackendKind.Rcopy);
		expect(handle.fellBack).toBe(true);
		expect(handle.fallbackReason).toBe(unavailable.message);
	});

	it("keeps another session's live isolation tree when the same task id is reused", async () => {
		const { repo } = await createGitRepo();
		const repoRoot = await getRepoRoot(repo);
		const id = "0-T1";
		const wt = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-iso-wt-"));
		tempDirs.push(wt);
		vi.spyOn(utils, "getWorktreesDir").mockReturnValue(wt);
		vi.spyOn(utils, "getWorktreeDir").mockImplementation(segment => path.join(wt, segment));
		const canonical = path.join(wt, `${id}-${hashPath(repoRoot)}`);
		const planted = path.join(canonical, "merged", "in-flight-work.ts");
		const created = new Set<string>([canonical]);
		await fs.mkdir(path.dirname(planted), { recursive: true });
		await fs.writeFile(planted, "session A in-flight work\n");
		vi.spyOn(natives, "isoResolve").mockReturnValue({
			kind: natives.IsoBackendKind.Rcopy,
			candidates: [natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		vi.spyOn(natives, "isoIsUnavailableError").mockReturnValue(false);
		const isoStop = vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);
		vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _lower, merged) => {
			const mergedDir = String(merged);
			await fs.mkdir(mergedDir, { recursive: true });
			await fs.writeFile(path.join(mergedDir, "in-flight-work.ts"), "live\n");
		});

		try {
			const handleA = await ensureIsolation(repo, id);
			const handleB = await ensureIsolation(repo, id);
			created.add(path.dirname(handleA.mergedDir));
			created.add(path.dirname(handleB.mergedDir));

			expect(await fs.readFile(planted, "utf8")).toBe("session A in-flight work\n");
			expect(await fs.readFile(path.join(handleA.mergedDir, "in-flight-work.ts"), "utf8")).toBe("live\n");
			expect(await fs.readFile(path.join(handleB.mergedDir, "in-flight-work.ts"), "utf8")).toBe("live\n");
			expect(path.dirname(handleA.mergedDir)).not.toBe(canonical);
			expect(path.dirname(handleB.mergedDir)).not.toBe(canonical);
			expect(handleA.mergedDir).not.toBe(handleB.mergedDir);

			await cleanupIsolation(handleB);
			expect(isoStop).toHaveBeenCalledWith(natives.IsoBackendKind.Rcopy, handleB.mergedDir);
			expect(await fs.readFile(planted, "utf8")).toBe("session A in-flight work\n");
			expect(await fs.readFile(path.join(handleA.mergedDir, "in-flight-work.ts"), "utf8")).toBe("live\n");
			await expect(fs.stat(handleB.mergedDir)).rejects.toMatchObject({ code: "ENOENT" });

			await cleanupIsolation(handleA);
			expect(await fs.readFile(planted, "utf8")).toBe("session A in-flight work\n");
			await expect(fs.stat(handleA.mergedDir)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await Promise.all([...created].map(dir => fs.rm(dir, { recursive: true, force: true })));
		}
	});

	it.skipIf(process.platform === "win32")(
		"does not stop or remove an isolation tree that is already a symlink (win32 symlink creation is privileged)",
		async () => {
			const { repo } = await createGitRepo();
			const wt = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-iso-wt-"));
			const outside = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-iso-outside-"));
			tempDirs.push(wt, outside);
			vi.spyOn(utils, "getWorktreesDir").mockReturnValue(wt);
			vi.spyOn(utils, "getWorktreeDir").mockImplementation(segment => path.join(wt, segment));
			vi.spyOn(natives, "isoResolve").mockReturnValue({
				kind: natives.IsoBackendKind.Rcopy,
				candidates: [natives.IsoBackendKind.Rcopy],
				fellBack: false,
				reason: undefined,
			});
			vi.spyOn(natives, "isoIsUnavailableError").mockReturnValue(false);
			const isoStop = vi.spyOn(natives, "isoStop").mockResolvedValue(undefined);
			vi.spyOn(natives, "isoStart").mockImplementation(async (_kind, _lower, merged) => {
				await fs.mkdir(String(merged), { recursive: true });
			});

			const parentHandle = await ensureIsolation(repo, "0-T1");
			const parentBase = path.dirname(parentHandle.mergedDir);
			const outsideMerged = path.join(outside, "merged");
			await fs.mkdir(outsideMerged, { recursive: true });
			await fs.writeFile(path.join(outsideMerged, "secret.txt"), "keep\n");
			await fs.rm(parentBase, { recursive: true, force: true });
			await fs.symlink(outside, parentBase);
			await expect(cleanupIsolation(parentHandle)).rejects.toThrow(/symlinked isolation directory/);
			expect(isoStop).not.toHaveBeenCalled();
			expect(await fs.readFile(path.join(outsideMerged, "secret.txt"), "utf8")).toBe("keep\n");

			const mergedHandle = await ensureIsolation(repo, "0-T2");
			const mergedTarget = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-iso-merged-"));
			tempDirs.push(mergedTarget);
			await fs.writeFile(path.join(mergedTarget, "secret.txt"), "keep\n");
			await fs.rm(mergedHandle.mergedDir, { recursive: true, force: true });
			await fs.symlink(mergedTarget, mergedHandle.mergedDir);
			await expect(cleanupIsolation(mergedHandle)).rejects.toThrow(/symlinked isolation merged directory/);
			expect(isoStop).not.toHaveBeenCalled();
			expect(await fs.readFile(path.join(mergedTarget, "secret.txt"), "utf8")).toBe("keep\n");
			expect((await fs.lstat(path.dirname(mergedHandle.mergedDir))).isSymbolicLink()).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"effect capture: restores only the exact task stash and preserves a foreign linked-worktree stash that owns the stack top",
		async () => {
			const { baseBranch, repo } = await createGitRepo();
			const taskBranch = "task/linked-stash-race";
			await runGit(repo, ["checkout", "-b", taskBranch]);
			await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
			await runGit(repo, ["add", "merged.txt"]);
			await runGit(repo, ["commit", "-m", "task change"]);
			await runGit(repo, ["checkout", baseBranch]);
			await fs.writeFile(path.join(repo, "staged.txt"), "user dirty change\n");

			const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-linked-stash-"));
			tempDirs.push(linked);
			await runGit(repo, ["worktree", "add", "--detach", linked, "HEAD"]);

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const realCherryPick = gitUtils.cherryPick;
			const cherryPick = vi.spyOn(gitUtils, "cherryPick").mockImplementation(
				Object.assign(
					async (cwd: string, revision: string, signal?: AbortSignal) => {
						entered.resolve();
						await release.promise;
						await realCherryPick(cwd, revision, signal);
					},
					{ abort: realCherryPick.abort },
				),
			);
			try {
				const merging = mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "linked-race" }]);
				await entered.promise;
				await fs.writeFile(path.join(linked, "foreign.txt"), "foreign stash\n");
				await runGit(linked, ["stash", "push", "--include-untracked", "-m", "foreign-linked-worktree"]);
				const foreignStashOid = await runGit(linked, ["rev-parse", "refs/stash"]);
				release.resolve();
				const result = await merging;
				expect(cherryPick).toHaveBeenCalledTimes(1);

				expect(result.merged).toEqual([taskBranch]);
				expect(result.failed).toEqual([]);
				expect(result.restoreConflict).toBeUndefined();
				const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
				const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
				expect(ourEntries).toHaveLength(1);
				const ourOid = ourEntries[0]!.split(" ")[0]!;
				expect(stashEntries.some(line => line.startsWith(`${foreignStashOid} `))).toBe(true);
				expect(result.stashPreserved?.oid).toBe(ourOid);
				expect(result.stashPreserved?.message).toContain("gjc-task-merge");
				expect(result.stashPreserved?.message).toContain("gjc-stash-owner:");

				expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("task change\n");
				expect(await fs.readFile(path.join(repo, "staged.txt"), "utf8")).toBe("user dirty change\n");
				expect(await fs.readdir(repo)).not.toContain("foreign.txt");
				expect(await runGit(linked, ["status", "--porcelain=v1"])).toBe("");
			} finally {
				release.resolve();
			}
		},
	);

	it("custody proof: reports a stash restore conflict beside a cancelled second cherry-pick and preserves the exact stash entry", async () => {
		const { baseBranch, repo } = await createGitRepo();
		await runGit(repo, ["checkout", "-b", "task/first"]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task branch change\n");
		await fs.writeFile(path.join(repo, "first.txt"), "applied\n");
		await runGit(repo, ["add", "merged.txt", "first.txt"]);
		await runGit(repo, ["commit", "-m", "first task"]);
		await runGit(repo, ["checkout", baseBranch]);
		await runGit(repo, ["checkout", "-b", "task/second"]);
		await fs.writeFile(path.join(repo, "second.txt"), "not applied\n");
		await runGit(repo, ["add", "second.txt"]);
		await runGit(repo, ["commit", "-m", "second task"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local uncommitted\n");

		const stop = new AbortController();
		const result = await mergeTaskBranches(
			repo,
			[
				{ branchName: "task/first", taskId: "first" },
				{ branchName: "task/second", taskId: "second" },
			],
			() => {
				if (fsSync.existsSync(path.join(repo, "first.txt"))) stop.abort();
			},
			stop.signal,
		);

		expect(result.merged).toEqual(["task/first"]);
		expect(result.failed).toEqual(["task/second"]);
		expect(result.conflict).toContain("Operation aborted after partial merge");
		expect(result.conflict).toContain("stash restore");
		expect(result.restoreConflict).toContain("Changes may be partially applied");
		expect(result.restoreConflict).not.toContain("git stash apply");
		expect(result.restoreConflict).toContain("stash restore");
		const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
		const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
		expect(ourEntries).toHaveLength(1);
		const ourOid = ourEntries[0]!.split(" ")[0]!;
		expect(result.stashPreserved?.oid).toBe(ourOid);
		expect(result.stashRestore).toEqual({
			applied: false,
			dropped: false,
			preserved: { oid: ourOid, message: result.stashPreserved!.message },
		});
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toContain("<<<<<<<");
		expect(await fs.readFile(path.join(repo, "first.txt"), "utf8")).toBe("applied\n");
		expect(await fs.readdir(repo)).not.toContain("second.txt");
	});

	it("custody guard: keeps a cherry-picked branch merged when only stash restoration conflicts", async () => {
		const { baseBranch, repo } = await createGitRepo();
		await runGit(repo, ["checkout", "-b", "task/restore-only"]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task branch change\n");
		await fs.writeFile(path.join(repo, "first.txt"), "applied\n");
		await runGit(repo, ["add", "merged.txt", "first.txt"]);
		await runGit(repo, ["commit", "-m", "restore-only task"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local uncommitted\n");

		const result = await mergeTaskBranches(repo, [{ branchName: "task/restore-only", taskId: "restore-only" }]);

		expect(result.merged).toEqual(["task/restore-only"]);
		expect(result.failed).toEqual([]);
		expect(result.conflict).toBeUndefined();
		expect(result.restoreConflict).toContain("stash restore");
		const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
		const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
		expect(ourEntries).toHaveLength(1);
		const ourOid = ourEntries[0]!.split(" ")[0]!;
		expect(result.stashPreserved?.oid).toBe(ourOid);
		expect(await runGit(repo, ["show", "HEAD:first.txt"])).toBe("applied");
		expect(await runGit(repo, ["status", "--porcelain=v1"])).toContain("UU merged.txt");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toContain("<<<<<<<");
	});

	it("does not pop an unrelated pre-existing stash when the working tree is clean", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "preexisting.txt"), "user stash\n");
		await runGit(repo, ["stash", "push", "--include-untracked", "-m", "preexisting-user-stash"]);
		const before = await runGit(repo, ["stash", "list"]);

		const result = await mergeTaskBranches(repo, []);

		expect(result).toEqual({ failed: [], merged: [] });
		expect(await runGit(repo, ["stash", "list"])).toBe(before);
		expect(await runGit(repo, ["status", "--porcelain=v1"])).toBe("");
	});

	it("nested admission preserves a linked checkout racing the conditional delete", async () => {
		const { repo } = await createGitRepo();
		const branchName = "gjc/task/CheckoutDuringDelete";
		await runGit(repo, ["branch", branchName]);
		const commitSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-checkout-race-"));
		tempDirs.push(linked);
		const remove = gitUtils.ref.tryDelete;
		vi.spyOn(gitUtils.ref, "tryDelete").mockImplementationOnce(async (...args) => {
			await runGit(repo, ["worktree", "add", linked, branchName]);
			return remove(...args);
		});
		await cleanupTaskBranches(repo, [{ branchName, commitSha }]);
		expect(await runGit(linked, ["symbolic-ref", "HEAD"])).toBe(`refs/heads/${branchName}`);
		expect(await runGit(linked, ["rev-parse", "--verify", "HEAD"])).toBe(commitSha);
	});

	it("foreign writer checkout protects even the unchanged recovery commit", async () => {
		const { repo } = await createGitRepo();
		const branchName = "gjc/task/CheckedOut";
		await runGit(repo, ["checkout", "-b", branchName]);
		const commitSha = await runGit(repo, ["rev-parse", "HEAD"]);
		await cleanupTaskBranches(repo, [{ branchName, commitSha }]);
		expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(commitSha);
	});

	it("foreign writer cancellation preserves the first applied commit in the merge result", async () => {
		const { repo, baseBranch } = await createGitRepo();
		await runGit(repo, ["checkout", "-b", "first"]);
		await Bun.write(path.join(repo, "first.txt"), "applied\n");
		await runGit(repo, ["add", "first.txt"]);
		await runGit(repo, ["commit", "-m", "first"]);
		await runGit(repo, ["checkout", baseBranch]);
		const stop = new AbortController();
		const result = await mergeTaskBranches(
			repo,
			[
				{ branchName: "first", taskId: "1" },
				{ branchName: "second", taskId: "2" },
			],
			() => {
				if (fsSync.existsSync(path.join(repo, "first.txt"))) stop.abort();
			},
			stop.signal,
		);
		expect(result.merged).toEqual(["first"]);
		expect(result.failed).toEqual(["second"]);
		expect(result.conflict).toContain("aborted");
	});

	it("restores staged changes with index preservation after merging task branches", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/merge-staged";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task branch change\n");
		await runGit(repo, ["add", "merged.txt"]);
		await runGit(repo, ["commit", "-m", "task-change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "staged.txt"), "local staged change\n");
		await runGit(repo, ["add", "staged.txt"]);
		expect(await runGit(repo, ["status", "--porcelain=v1"])).toBe("M  staged.txt");

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "task-1" }]);

		expect(result).toEqual({
			failed: [],
			merged: [taskBranch],
			stashRestore: { applied: true, dropped: true },
		});
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("task branch change\n");
		expect(await runGit(repo, ["status", "--porcelain=v1"])).toBe("M  staged.txt");
		expect(await runGit(repo, ["diff", "--cached", "--", "staged.txt"])).toContain("+local staged change");
		expect(await runGit(repo, ["stash", "list"])).toBe("");
	});

	it("subtracts baseline dirty state even when the task commits it", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "baseline dirty change\n");
		await fs.writeFile(path.join(repo, "preexisting.txt"), "baseline untracked\n");
		const baseline = await captureBaseline(repo);

		await runGit(repo, ["add", "-A"]);
		await runGit(repo, ["commit", "-m", "baseline committed inside isolation"]);
		await fs.writeFile(path.join(repo, "task.txt"), "task output\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task output"]);

		const delta = await captureDeltaPatch(repo, baseline);

		expect(delta.nestedPatches).toEqual([]);
		expect(delta.rootPatch).toContain("task.txt");
		expect(delta.rootPatch).toContain("+task output");
		expect(delta.rootPatch).not.toContain("baseline dirty change");
		expect(delta.rootPatch).not.toContain("preexisting.txt");
	});

	it("verifies the owner worktree exactly matches captured patches", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "child version\n");
		const delta = await captureDeltaPatch(repo, baseline);
		expect(await verifyRootPatchesApplied(repo, baseline, [delta.rootPatch])).toBe(true);

		await fs.writeFile(path.join(repo, "merged.txt"), "owner conflict\n");
		expect(await verifyRootPatchesApplied(repo, baseline, [delta.rootPatch])).toBe(false);
	});

	it("serializes nested-only changes into a durable recovery bundle", () => {
		const bundle = serializeRecoveryPatchBundle({
			rootPatch: "",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch bytes" }],
		});
		const parsed = JSON.parse(bundle) as {
			version: number;
			rootPatch: string;
			nestedPatches: Array<{ relativePath: string; patch: string }>;
		};
		expect(parsed).toEqual({
			version: 1,
			rootPatch: "",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch bytes" }],
		});
	});

	it("fails closed when a captured nested repository is unavailable", async () => {
		const { repo } = await createGitRepo();
		await expect(
			applyNestedPatches(repo, [{ relativePath: "missing-nested", patch: "nested patch bytes" }]),
		).rejects.toThrow("Nested repository is unavailable: missing-nested");
	});

	it("fails closed when a baseline nested repository disappears before capture", async () => {
		const { repo } = await createGitRepo();
		const nested = path.join(repo, "nested");
		await fs.mkdir(nested, { recursive: true });
		await runGit(nested, ["init"]);
		await runGit(nested, ["config", "user.email", "nested@example.com"]);
		await runGit(nested, ["config", "user.name", "Nested"]);
		await fs.writeFile(path.join(nested, "nested.txt"), "nested base\n");
		await runGit(nested, ["add", "nested.txt"]);
		await runGit(nested, ["commit", "-m", "nested base"]);
		const baseline = await captureBaseline(repo);
		expect(baseline.nested.some(entry => entry.relativePath === "nested")).toBe(true);

		await fs.writeFile(path.join(repo, "merged.txt"), "root change survives partial capture\n");
		await fs.rm(path.join(nested, ".git"), { recursive: true, force: true });
		const delta = await captureDeltaPatch(repo, baseline);
		expect(delta.rootPatch).toContain("root change survives partial capture");
		expect(delta.captureErrors?.[0]).toBe("Nested repository capture failed (nested): ENOENT");
		const bundle = JSON.parse(serializeRecoveryPatchBundle(delta)) as { captureErrors?: string[] };
		expect(bundle.captureErrors).toEqual(delta.captureErrors);
		expect(JSON.stringify(bundle)).not.toContain(repo);
	});

	it("applies nested task patches without committing pre-existing owner state", async () => {
		const { repo } = await createGitRepo();
		const nested = path.join(repo, "nested-owner-state");
		await fs.mkdir(nested, { recursive: true });
		await runGit(nested, ["init"]);
		await runGit(nested, ["config", "user.email", "nested@example.com"]);
		await runGit(nested, ["config", "user.name", "Nested"]);
		for (const file of ["task.txt", "staged.txt", "unstaged.txt"]) {
			await fs.writeFile(path.join(nested, file), `${file} base\n`);
		}
		await runGit(nested, ["add", "."]);
		await runGit(nested, ["commit", "-m", "nested base"]);

		await fs.writeFile(path.join(nested, "staged.txt"), "owner staged\n");
		await runGit(nested, ["add", "staged.txt"]);
		await fs.writeFile(path.join(nested, "unstaged.txt"), "owner unstaged\n");
		await fs.writeFile(path.join(nested, "untracked.txt"), "owner untracked\n");
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(nested, "task.txt"), "task change\n");
		const taskPatch = `${await runGit(nested, ["diff", "--binary", "--", "task.txt"])}\n`;
		await runGit(nested, ["checkout", "--", "task.txt"]);
		const headBefore = await runGit(nested, ["rev-parse", "HEAD"]);

		await applyNestedPatches(repo, [{ relativePath: "nested-owner-state", patch: taskPatch }]);
		expect(
			await verifyNestedPatchesApplied(repo, baseline, [{ relativePath: "nested-owner-state", patch: taskPatch }]),
		).toBe(true);

		expect(await runGit(nested, ["rev-parse", "HEAD"])).toBe(headBefore);
		const status = await runGit(nested, ["status", "--porcelain=v1"]);
		expect(status).toContain("M  staged.txt");
		expect(status).toContain(" M task.txt");
		expect(status).toContain(" M unstaged.txt");
		expect(status).toContain("?? untracked.txt");
	});

	it("rolls back earlier nested repositories when a later apply fails", async () => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realApply = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!options.reverse && cwd === nestedDirs[1]) throw new Error("simulated later apply failure");
			await realApply(cwd, patch, options);
		});

		await expect(applyNestedPatches(repo, patches)).rejects.toThrow("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("base-0\n");
		expect(await fs.readFile(path.join(nestedDirs[1]!, "value.txt"), "utf8")).toBe("base-1\n");
	});

	it("rolls back applied nested patches when ownership is lost before the next apply", async () => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realApply = gitUtils.patch.applyText.bind(gitUtils.patch);
		const forwardRepos: string[] = [];
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!options.reverse) forwardRepos.push(cwd);
			await realApply(cwd, patch, options);
		});
		const assertOwner = vi.fn(() => {
			if (forwardRepos.length === 1) throw new Error("Tool session owner changed");
		});

		await expect(applyNestedPatches(repo, patches, assertOwner)).rejects.toThrow("Tool session owner changed");
		expect(assertOwner).toHaveBeenCalledTimes(2);
		expect(forwardRepos).toEqual([nestedDirs[0]!]);
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("base-0\n");
		expect(await fs.readFile(path.join(nestedDirs[1]!, "value.txt"), "utf8")).toBe("base-1\n");
	});

	it("blocks branch creation when commit authority is lost during real commitToBranch capture", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "baseline dirty\n");
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");

		let ownerCurrent = true;
		const assertOwner = () => {
			if (!ownerCurrent) throw new Error("Tool session owner changed");
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realApplyText = gitUtils.patch.applyText.bind(gitUtils.patch);
		let paused = false;
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!paused && options.cached && !options.assertOwner) {
				paused = true;
				entered.resolve();
				await release.promise;
			}
			await realApplyText(cwd, patch, options);
		});
		const branchCreate = vi.spyOn(gitUtils.branch, "create");

		const committing = commitToBranch(repo, baseline, "CaptureAuthority", "description", undefined, assertOwner);
		await entered.promise;
		ownerCurrent = false;
		release.resolve();

		await expect(committing).rejects.toThrow("Tool session owner changed");
		expect(branchCreate).not.toHaveBeenCalled();
		expect(await runGit(repo, ["branch", "--format=%(refname:short)"])).not.toContain("gjc/task/CaptureAuthority");
	});

	it("preserves a pre-existing branch ref when commitToBranch cannot claim commit authority", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/ExistingAuthority";
		await runGit(repo, ["branch", branchName]);
		const before = await runGit(repo, ["rev-parse", branchName]);

		await expect(commitToBranch(repo, baseline, "ExistingAuthority", "description")).rejects.toThrow();

		expect(await runGit(repo, ["rev-parse", branchName])).toBe(before);
	});

	it("blocks the Git commit when commit authority is lost during real commitToBranch message generation", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/MessageOwner";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let ownerCurrent = true;
		const assertOwner = () => {
			if (!ownerCurrent) throw new Error("Tool session owner changed");
		};

		const committing = commitToBranch(
			repo,
			baseline,
			"MessageOwner",
			"description",
			async () => {
				entered.resolve();
				await release.promise;
				return "AI commit";
			},
			assertOwner,
		);
		await entered.promise;
		ownerCurrent = false;
		release.resolve();

		await expect(committing).rejects.toThrow("Tool session owner changed");
		expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(baseSha);
		await expect(runGit(repo, ["rev-parse", "--verify", `refs/heads/${branchName}`])).rejects.toThrow();
		expect(await runGit(repo, ["worktree", "list", "--porcelain"])).not.toContain(branchName);
	});

	it("publishes no branch and blocks the Git commit when commit authority is cancelled during real commitToBranch message generation", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/MessageCancel";
		const controller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();

		const committing = commitToBranch(
			repo,
			baseline,
			"MessageCancel",
			"description",
			async () => {
				entered.resolve();
				await release.promise;
				return "AI commit";
			},
			undefined,
			controller.signal,
		);
		await entered.promise;
		controller.abort();
		release.resolve();

		await expect(committing).rejects.toThrow("Operation aborted");
		expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(baseSha);
		await expect(runGit(repo, ["rev-parse", "--verify", `refs/heads/${branchName}`])).rejects.toThrow();
		expect(await runGit(repo, ["worktree", "list", "--porcelain"])).not.toContain(branchName);
	});

	it("pins the task branch to the captured baseline commit when HEAD has advanced", async () => {
		const { repo } = await createGitRepo();
		const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const baseline = await captureBaseline(repo);
		await runGit(repo, ["commit", "--allow-empty", "-m", "owner advance"]);
		const movedHead = await runGit(repo, ["rev-parse", "HEAD"]);
		expect(movedHead).not.toBe(baseSha);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");

		const result = await commitToBranch(repo, baseline, "PinnedStart", "description");

		expect(result?.branchName).toBe("gjc/task/PinnedStart");
		expect(await runGit(repo, ["rev-parse", "refs/heads/gjc/task/PinnedStart^"])).toBe(baseSha);
		expect(await runGit(repo, ["show", "refs/heads/gjc/task/PinnedStart:merged.txt"])).toBe("task change");
		expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(movedHead);
	});

	it("preserves a branch moved by another task during cancellation cleanup", async () => {
		const { repo } = await createGitRepo();
		const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/CancelRace";
		const branchRef = `refs/heads/${branchName}`;
		const tree = await runGit(repo, ["rev-parse", "HEAD^{tree}"]);
		const otherCommit = await runGit(repo, ["commit-tree", tree, "-p", baseSha, "-m", "other task update"]);
		const controller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();

		const committing = commitToBranch(
			repo,
			baseline,
			"CancelRace",
			"description",
			async () => {
				await runGit(repo, ["update-ref", branchRef, otherCommit]);
				entered.resolve();
				await release.promise;
				return "AI commit";
			},
			undefined,
			controller.signal,
		);
		await entered.promise;
		controller.abort();
		release.resolve();

		await expect(committing).rejects.toThrow("Operation aborted");
		expect(await runGit(repo, ["rev-parse", branchRef])).toBe(otherCommit);
		expect(await runGit(repo, ["cat-file", "-t", otherCommit])).toBe("commit");
		expect(await runGit(repo, ["worktree", "list", "--porcelain"])).not.toContain(branchName);
	});

	it("move settlement never advances a peer checkout created at the same baseline", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await Bun.write(path.join(repo, "merged.txt"), "task change\n");
		const name = "gjc/task/PeerCheckout";
		const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-checkout-publication-"));
		tempDirs.push(linked);
		await expect(
			commitToBranch(repo, baseline, "PeerCheckout", "description", async () => {
				await runGit(repo, ["update-ref", `refs/heads/${name}`, baseline.root.headCommit]);
				await runGit(repo, ["worktree", "add", linked, name]);
				return "task commit";
			}),
		).rejects.toThrow();
		expect(await runGit(linked, ["rev-parse", "HEAD"])).toBe(baseline.root.headCommit);
		expect(await runGit(linked, ["status", "--porcelain"])).toBe("");
	});

	it("branch rollback preserves a concurrent publisher during commit message generation", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await Bun.write(path.join(repo, "merged.txt"), "task change\n");
		const ref = "refs/heads/gjc/task/PublishRace";
		const tree = await runGit(repo, ["rev-parse", "HEAD^{tree}"]);
		const other = await runGit(repo, ["commit-tree", tree, "-p", baseline.root.headCommit, "-m", "other publisher"]);
		await expect(
			commitToBranch(repo, baseline, "PublishRace", "description", async () => {
				await runGit(repo, ["update-ref", ref, other]);
				return "task commit";
			}),
		).rejects.toThrow();
		expect(await runGit(repo, ["rev-parse", ref])).toBe(other);
	});

	it("conditionally deletes an unchanged task branch after commitToBranch", async () => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/CleanupOwned";
		const result = await commitToBranch(repo, baseline, "CleanupOwned", "description");
		expect(result?.branchName).toBe(branchName);

		await cleanupTaskBranches(repo, [{ branchName, commitSha: result?.commitSha }]);

		await expect(runGit(repo, ["rev-parse", "--verify", `refs/heads/${branchName}`])).rejects.toThrow();
	});

	it("preserves a task branch ref moved by another task during cleanupTaskBranches", async () => {
		const { repo } = await createGitRepo();
		const baseSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		const branchName = "gjc/task/CleanupRace";
		const result = await commitToBranch(repo, baseline, "CleanupRace", "description");
		expect(result?.branchName).toBe(branchName);
		const branchRef = `refs/heads/${branchName}`;
		const committedSha = await runGit(repo, ["rev-parse", branchRef]);
		const tree = await runGit(repo, ["rev-parse", "HEAD^{tree}"]);
		const otherCommit = await runGit(repo, ["commit-tree", tree, "-p", baseSha, "-m", "other task update"]);
		await runGit(repo, ["update-ref", branchRef, otherCommit, committedSha]);

		expect(result?.commitSha).toBe(committedSha);
		await cleanupTaskBranches(repo, [{ branchName, commitSha: result?.commitSha }]);

		expect(await runGit(repo, ["rev-parse", branchRef])).toBe(otherCommit);
	});

	it("preserves a task branch that was not created by this process", async () => {
		const { repo } = await createGitRepo();
		const branchName = "gjc/task/Unowned";
		await runGit(repo, ["branch", branchName]);
		const before = await runGit(repo, ["rev-parse", branchName]);

		await cleanupTaskBranches(repo, [{ branchName }]);

		expect(await runGit(repo, ["rev-parse", branchName])).toBe(before);
	});

	it("preserves a same-OID target branch when cleanup encounters a symbolic task ref", async () => {
		const { repo } = await createGitRepo();
		const commitSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const branchName = "gjc/task/SymlinkTarget";
		const targetName = "victim";
		await runGit(repo, ["branch", targetName, commitSha]);
		await runGit(repo, ["symbolic-ref", `refs/heads/${branchName}`, `refs/heads/${targetName}`]);

		await cleanupTaskBranches(repo, [{ branchName, commitSha }]);

		expect(await runGit(repo, ["rev-parse", `refs/heads/${targetName}`])).toBe(commitSha);
	});

	it("does not create a symbolic target when restoring a task ref", async () => {
		const { repo } = await createGitRepo();
		const expected = await runGit(repo, ["rev-parse", "HEAD"]);
		const branchRef = "refs/heads/gjc/task/DanglingSymlink";
		const targetRef = "refs/heads/restored-target";
		await runGit(repo, ["symbolic-ref", branchRef, targetRef]);

		await expect(gitUtils.ref.update(repo, branchRef, expected, "", { noDeref: true })).rejects.toThrow();
		await expect(runGit(repo, ["rev-parse", "--verify", targetRef])).rejects.toThrow();
	});

	it("revalidates commit authority inside real git.patch.applyText after staging before Git executes", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "changed version\n");
		const patchText = `${await runGit(repo, ["diff", "--", "merged.txt"])}\n`;
		await runGit(repo, ["checkout", "--", "merged.txt"]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realApply = gitUtils.patch.apply.bind(gitUtils.patch);
		const apply = vi.spyOn(gitUtils.patch, "apply").mockImplementation(async (cwd, patchPath, options = {}) => {
			entered.resolve();
			await release.promise;
			await realApply(cwd, patchPath, options);
		});
		let ownerCurrent = true;
		const assertOwner = () => {
			if (!ownerCurrent) throw new Error("Tool session owner changed");
		};

		const applying = gitUtils.patch.applyText(repo, patchText, { assertOwner });
		await entered.promise;
		ownerCurrent = false;
		release.resolve();

		await expect(applying).rejects.toThrow("Tool session owner changed");
		expect(apply).toHaveBeenCalledTimes(1);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
	});

	it("revalidates commit authority cancellation inside real git.patch.applyText after staging before Git executes", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "changed version\n");
		const patchText = `${await runGit(repo, ["diff", "--", "merged.txt"])}\n`;
		await runGit(repo, ["checkout", "--", "merged.txt"]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realApply = gitUtils.patch.apply.bind(gitUtils.patch);
		const apply = vi.spyOn(gitUtils.patch, "apply").mockImplementation(async (cwd, patchPath, options = {}) => {
			entered.resolve();
			await release.promise;
			await realApply(cwd, patchPath, options);
		});
		const controller = new AbortController();

		const applying = gitUtils.patch.applyText(repo, patchText, { signal: controller.signal });
		await entered.promise;
		controller.abort();
		release.resolve();

		await expect(applying).rejects.toThrow("Operation aborted");
		expect(apply).toHaveBeenCalledTimes(1);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
	});

	it("phase proof: signals apply effect start only after ownership and cancellation admission", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "changed version\n");
		const patchText = `${await runGit(repo, ["diff", "--", "merged.txt"])}\n`;
		await runGit(repo, ["checkout", "--", "merged.txt"]);
		let starts = 0;

		await expect(
			gitUtils.patch.applyText(repo, patchText, {
				assertOwner: () => {
					throw new Error("Tool session owner changed");
				},
				onEffectStart: () => {
					starts += 1;
				},
			}),
		).rejects.toThrow("Tool session owner changed");
		expect(starts).toBe(0);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");

		const aborted = new AbortController();
		aborted.abort();
		await expect(
			gitUtils.patch.applyText(repo, patchText, {
				signal: aborted.signal,
				onEffectStart: () => {
					starts += 1;
				},
			}),
		).rejects.toThrow("Operation aborted");
		expect(starts).toBe(0);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");

		await gitUtils.patch.applyText(repo, patchText, {
			onEffectStart: () => {
				starts += 1;
			},
		});

		expect(starts).toBe(1);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("changed version\n");
	});

	it.skipIf(process.platform === "win32")(
		"records a completed root patch after cancellation starts the running Git apply",
		async () => {
			const { repo } = await createGitRepo();
			await fs.writeFile(path.join(repo, "merged.txt"), "changed version\n");
			const patchText = `${await runGit(repo, ["diff", "--", "merged.txt"])}\n`;
			await runGit(repo, ["checkout", "--", "merged.txt"]);
			const controller = new AbortController();
			const slow = await slowMatchingGit(
				(command, cwd) => cwd === repo && command.includes("apply") && !command.includes("--check"),
			);

			const applying = gitUtils.patch.applyText(repo, patchText, { signal: controller.signal });
			await slow.started;
			controller.abort();
			await slow.release();

			await expect(applying).resolves.toBeUndefined();
			expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("changed version\n");
		},
	);

	it.skipIf(process.platform === "win32")(
		"records a completed nested patch before cancellation rolls it back",
		async () => {
			const { repo } = await createGitRepo();
			const nested = path.join(repo, "nested");
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), "base\n");
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), "task\n");
			const patch = `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`;
			await runGit(nested, ["checkout", "--", "value.txt"]);
			const controller = new AbortController();
			const slow = await slowMatchingGit(
				(command, cwd) =>
					cwd === nested &&
					command.includes("apply") &&
					!command.includes("--check") &&
					!command.includes("--reverse"),
			);

			const applying = applyNestedPatches(repo, [{ relativePath: "nested", patch }], undefined, controller.signal);
			await slow.started;
			controller.abort();
			await slow.release();

			await expect(applying).rejects.toThrow(/Operation aborted.*earlier nested patches were rolled back/);
			expect(await fs.readFile(path.join(nested, "value.txt"), "utf8")).toBe("base\n");
		},
	);

	it.skipIf(process.platform === "win32")(
		"records the published branch when cancellation starts running branch creation",
		async () => {
			const { repo } = await createGitRepo();
			const baseline = await captureBaseline(repo);
			await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
			const branchName = "gjc/task/PublishCancel";
			const controller = new AbortController();
			const slow = await slowMatchingGit(command => command.includes("branch") && command.includes(branchName));

			const committing = commitToBranch(
				repo,
				baseline,
				"PublishCancel",
				"description",
				undefined,
				undefined,
				controller.signal,
			);
			await slow.started;
			controller.abort();
			await slow.release();

			const result = await committing;
			expect(result?.branchName).toBe(branchName);
			expect(result?.commitSha).toBe(await runGit(repo, ["rev-parse", `refs/heads/${branchName}`]));
			expect(await runGit(repo, ["show", `refs/heads/${branchName}:merged.txt`])).toBe("task change");
		},
	);

	it.each([
		"cancelled",
		"owner-changed",
	] as const)("revalidates commit authority inside real git.stash.push after refs lookup when %s", async mode => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");
		const realResolve = gitUtils.ref.resolve.bind(gitUtils.ref);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		vi.spyOn(gitUtils.ref, "resolve").mockImplementation(async (cwd, refName, signal) => {
			if (!paused && refName === "refs/stash") {
				paused = true;
				entered.resolve();
				await release.promise;
			}
			return await realResolve(cwd, refName, signal);
		});
		const controller = new AbortController();
		let ownerCurrent = true;
		const assertOwner = () => {
			if (!ownerCurrent) throw new Error("Tool session owner changed");
		};

		const pushing = gitUtils.stash.push(repo, "gjc-task-merge", {
			signal: controller.signal,
			assertOwner,
		});
		await entered.promise;
		if (mode === "cancelled") controller.abort();
		else ownerCurrent = false;
		release.resolve();

		await expect(pushing).rejects.toThrow(mode === "cancelled" ? "Operation aborted" : "Tool session owner changed");
		expect(await runGit(repo, ["stash", "list"])).toBe("");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("dirty change\n");
	});

	it("stash evidence proof: returns a recovery marker instead of a false no-op when stash list cannot be read", async () => {
		const { repo } = await createGitRepo();
		expect(await gitUtils.stash.push(repo, "gjc-task-merge")).toBe(false);

		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");
		const realSpawn = Bun.spawn.bind(Bun);
		let failEvidence = true;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				failEvidence &&
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo &&
				((command.includes("stash") && command.includes("list")) ||
					(command.includes("show") && command.includes("--format=%s")))
			) {
				return realSpawn(["git", "rev-parse", "--verify", "refs/gjc-missing-evidence"], options as never);
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const pushed = await gitUtils.stash.push(repo, "gjc-task-merge");
		failEvidence = false;
		expect(pushed).not.toBe(false);
		if (pushed === false || "oid" in pushed) throw new Error("expected unverified stash recovery marker");
		expect(pushed.marker).toMatch(/^gjc-stash-owner:/);
		expect(pushed.message).toContain(pushed.marker);
		const listed = await runGit(repo, ["stash", "list", "--format=%H %s"]);
		expect(listed).toContain(pushed.marker);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
	});

	it("stash evidence proof: confirms the created stash OID by subject when stash list fails", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");
		const realSpawn = Bun.spawn.bind(Bun);
		let failList = true;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				failList &&
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo &&
				command.includes("stash") &&
				command.includes("list")
			) {
				return realSpawn(["git", "rev-parse", "--verify", "refs/gjc-missing-evidence"], options as never);
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const pushed = await gitUtils.stash.push(repo, "gjc-task-merge");
		failList = false;
		if (pushed === false || !("oid" in pushed)) throw new Error("expected confirmed stash OID");
		expect(pushed.oid).toBe(await runGit(repo, ["rev-parse", "refs/stash"]));
		expect(pushed.marker).toMatch(/^gjc-stash-owner:/);
		expect(await runGit(repo, ["stash", "list", "--format=%H %s"])).toContain(pushed.marker);
	});

	it("stash evidence proof: blocks cherry-pick and returns the recovery marker when stash evidence is unreadable", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/blocked-stash-evidence";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "must not apply\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");

		const realSpawn = Bun.spawn.bind(Bun);
		let failEvidence = true;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				failEvidence &&
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo &&
				((command.includes("stash") && command.includes("list")) ||
					(command.includes("show") && command.includes("--format=%s")))
			) {
				return realSpawn(["git", "rev-parse", "--verify", "refs/gjc-missing-evidence"], options as never);
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "blocked" }]);
		failEvidence = false;
		expect(result.merged).toEqual([]);
		expect(result.failed).toEqual([taskBranch]);
		expect(result.stashUnverified?.marker).toMatch(/^gjc-stash-owner:/);
		expect(result.conflict).toContain(result.stashUnverified!.marker);
		const listed = await runGit(repo, ["stash", "list", "--format=%H %s"]);
		expect(listed).toContain(result.stashUnverified!.marker);
		expect(await fs.readdir(repo)).not.toContain("task.txt");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
	});

	it("dispatch evidence: keeps list-proven stash recovery when refs/stash lookup throws after push", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/list-proven-stash";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "applied\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local change\n");

		const realResolve = gitUtils.ref.resolve.bind(gitUtils.ref);
		let stashLookups = 0;
		vi.spyOn(gitUtils.ref, "resolve").mockImplementation(async (cwd, refName, signal) => {
			if (refName === "refs/stash") {
				stashLookups += 1;
				if (stashLookups === 2) throw new Error("refs/stash lookup failed after push");
			}
			return realResolve(cwd, refName, signal);
		});

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "list-proven" }]);

		expect(stashLookups).toBe(2);
		expect(result.merged).toEqual([taskBranch]);
		expect(result.failed).toEqual([]);
		expect(result.stashUnverified).toBeUndefined();
		expect(result.restoreConflict).toBeUndefined();
		expect(result.stashRestore).toEqual({ applied: true, dropped: true });
		expect(await fs.readFile(path.join(repo, "task.txt"), "utf8")).toBe("applied\n");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("local change\n");
		expect(await runGit(repo, ["stash", "list"])).toBe("");
	});

	it("settlement proof: preserves the applied first commit and stash restore conflict when ownership is lost", async () => {
		const { baseBranch, repo } = await createGitRepo();
		await runGit(repo, ["checkout", "-b", "task/first"]);
		await fs.writeFile(path.join(repo, "merged.txt"), "task branch change\n");
		await fs.writeFile(path.join(repo, "first.txt"), "applied\n");
		await runGit(repo, ["add", "merged.txt", "first.txt"]);
		await runGit(repo, ["commit", "-m", "first task"]);
		await runGit(repo, ["checkout", baseBranch]);
		await runGit(repo, ["checkout", "-b", "task/second"]);
		await fs.writeFile(path.join(repo, "second.txt"), "not applied\n");
		await runGit(repo, ["add", "second.txt"]);
		await runGit(repo, ["commit", "-m", "second task"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local uncommitted\n");

		const result = await mergeTaskBranches(
			repo,
			[
				{ branchName: "task/first", taskId: "first" },
				{ branchName: "task/second", taskId: "second" },
			],
			() => {
				if (fsSync.existsSync(path.join(repo, "first.txt"))) {
					throw new Error("Tool session owner changed");
				}
			},
		);

		expect(result.merged).toEqual(["task/first"]);
		expect(result.failed).toEqual(["task/second"]);
		expect(result.conflict).toContain("Tool session owner changed");
		expect(result.conflict).toContain("stash restore");
		expect(result.restoreConflict).toContain("stash restore");
		const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
		const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
		expect(ourEntries).toHaveLength(1);
		const ourOid = ourEntries[0]!.split(" ")[0]!;
		expect(result.stashPreserved?.oid).toBe(ourOid);
		expect(result.stashRestore).toEqual({
			applied: false,
			dropped: false,
			preserved: { oid: ourOid, message: result.stashPreserved!.message },
		});
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toContain("<<<<<<<");
		expect(await fs.readFile(path.join(repo, "first.txt"), "utf8")).toBe("applied\n");
		expect(await fs.readdir(repo)).not.toContain("second.txt");
	});

	it("effect receipt: reports remaining branch refs when cancellation stops cleanup mid-loop", async () => {
		const { repo } = await createGitRepo();
		const commitSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const first = "gjc/task/CleanFirst";
		const second = "gjc/task/CleanSecond";
		await runGit(repo, ["branch", first, commitSha]);
		await runGit(repo, ["branch", second, commitSha]);
		const stop = new AbortController();
		const remove = gitUtils.ref.tryDelete;
		vi.spyOn(gitUtils.ref, "tryDelete").mockImplementation(async (...args) => {
			const deleted = await remove(...args);
			stop.abort();
			return deleted;
		});

		const cleanup = await cleanupTaskBranches(
			repo,
			[
				{ branchName: first, commitSha },
				{ branchName: second, commitSha },
			],
			undefined,
			stop.signal,
		);

		expect(cleanup.removed).toEqual([first]);
		expect(cleanup.preserved).toHaveLength(1);
		expect(cleanup.preserved[0]?.branchName).toBe(second);
		expect(cleanup.preserved[0]?.reason).toContain("Operation aborted");
		await expect(runGit(repo, ["rev-parse", "--verify", `refs/heads/${first}`])).rejects.toThrow();
		expect(await runGit(repo, ["rev-parse", `refs/heads/${second}`])).toBe(commitSha);
	});

	it("phase proof: sanitizes raw branch cleanup diagnostics from returned preserved reasons", async () => {
		const { repo } = await createGitRepo();
		const commitSha = await runGit(repo, ["rev-parse", "HEAD"]);
		const branchName = "gjc/task/CleanupRawDiagnostic";
		await runGit(repo, ["branch", branchName, commitSha]);
		const sentinel = "/tmp/private/repo artifact://SECRET_BRANCH_CLEANUP";
		vi.spyOn(gitUtils.ref, "tryDelete").mockRejectedValue(new Error(`git update-ref failed: ${sentinel}`));

		const cleanup = await cleanupTaskBranches(repo, [{ branchName, commitSha }]);

		expect(cleanup.removed).toEqual([]);
		expect(cleanup.preserved).toEqual([{ branchName, reason: "branch ref cleanup failed" }]);
		expect(JSON.stringify(cleanup)).not.toContain("SECRET_BRANCH_CLEANUP");
		expect(JSON.stringify(cleanup)).not.toContain("/tmp/private/repo");
		expect(JSON.stringify(cleanup)).not.toContain("artifact://");
		expect(await runGit(repo, ["rev-parse", `refs/heads/${branchName}`])).toBe(commitSha);
	});

	it("effect receipt: reports abnormal stash push marker and OID without applying task branches", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/abnormal-stash";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "must not apply\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");
		await fs.writeFile(path.join(repo, "partial.txt"), "untracked original\n");

		const realSpawn = Bun.spawn.bind(Bun);
		let failedPush = false;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				!failedPush &&
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo &&
				command.includes("stash") &&
				command.includes("push")
			) {
				failedPush = true;
				const child = realSpawn(command, options as never);
				return {
					stdout: child.stdout,
					stderr: child.stderr,
					exited: child.exited.then(async () => {
						await fs.writeFile(path.join(repo, "partial.txt"), "leftover after abnormal cleanup\n");
						return 1;
					}),
				};
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "abnormal" }]);

		const unverified = result.stashUnverified;
		if (!unverified?.oid) throw new Error("expected abnormal stash evidence with OID");
		expect(result.merged).toEqual([]);
		expect(result.failed).toEqual([taskBranch]);
		expect(unverified.marker).toMatch(/^gjc-stash-owner:/);
		expect(unverified.oid).toBe(await runGit(repo, ["rev-parse", "refs/stash"]));
		expect(result.conflict).toContain(unverified.marker);
		expect(result.conflict).toContain(unverified.oid);
		const listed = await runGit(repo, ["stash", "list", "--format=%H %s"]);
		expect(listed).toContain(unverified.oid);
		expect(listed).toContain(unverified.marker);
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
		expect(await fs.readFile(path.join(repo, "partial.txt"), "utf8")).toBe("leftover after abnormal cleanup\n");
		await expect(fs.stat(path.join(repo, "task.txt"))).rejects.toThrow();
	});

	it("effect receipt: returns pre-merge cancellation with stash restore failure", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/premerge-cancel";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "must not apply\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local uncommitted\n");

		const stop = new AbortController();
		const realPush = gitUtils.stash.push;
		vi.spyOn(gitUtils.stash, "push").mockImplementation(async (cwd, message, options = {}) => {
			const pushed = await realPush(cwd, message, options);
			await fs.writeFile(path.join(repo, "merged.txt"), "concurrent local edit\n");
			stop.abort();
			return pushed;
		});

		const result = await mergeTaskBranches(
			repo,
			[{ branchName: taskBranch, taskId: "premerge" }],
			undefined,
			stop.signal,
		);

		expect(result.merged).toEqual([]);
		expect(result.failed).toEqual([taskBranch]);
		expect(result.conflict).toContain("Operation aborted before merge");
		expect(result.conflict).toContain("stash restore");
		expect(result.restoreConflict).toContain("stash restore");
		const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
		const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
		expect(ourEntries).toHaveLength(1);
		const ourOid = ourEntries[0]!.split(" ")[0]!;
		expect(result.stashPreserved?.oid).toBe(ourOid);
		await expect(fs.stat(path.join(repo, "task.txt"))).rejects.toThrow();
	});

	it("stash ownership: keeps the marker on the first subject line for multiline messages", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "local change\n");
		const pushed = await gitUtils.stash.push(repo, "gjc-task-merge\n\nsecond line");
		if (!pushed || "reason" in pushed) throw new Error("expected owned stash entry for multiline message");
		expect(pushed.oid).toBe(await runGit(repo, ["rev-parse", "refs/stash"]));
		expect(pushed.message).toContain("gjc-task-merge");
		expect(pushed.message).toContain("second line");
		expect(await runGit(repo, ["show", "-s", "--format=%s", pushed.oid])).toContain(pushed.marker);
		const listed = await runGit(repo, ["stash", "list", "--format=%H %s"]);
		expect(listed).toContain(pushed.oid);
		expect(listed).toContain(pushed.marker);
	});

	it("lease boundary: stash apply success survives ref cleanup failure and reports cleanup failure", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "local change\n");
		const pushed = await gitUtils.stash.push(repo, "gjc-task-merge");
		if (!pushed || "reason" in pushed) throw new Error("expected owned stash entry");
		vi.spyOn(gitUtils.ref, "tryDelete").mockRejectedValueOnce(new Error("stash ref cleanup unreachable"));

		const restored = await gitUtils.stash.restoreOwned(repo, pushed, { index: true });

		expect(restored).toMatchObject({
			applied: true,
			dropped: false,
			preserved: { oid: pushed.oid, message: pushed.message },
			cleanupFailure: expect.stringContaining("stash ref cleanup unreachable"),
		});
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("local change\n");
		expect(await runGit(repo, ["stash", "list", "--format=%H %s"])).toContain(pushed.oid);
	});

	it("lease boundary: stash list failure after apply keeps applied result and reports cleanup failure", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "local change\n");
		const pushed = await gitUtils.stash.push(repo, "gjc-task-merge");
		if (!pushed || "reason" in pushed) throw new Error("expected owned stash entry");
		const realSpawn = Bun.spawn.bind(Bun);
		let failCleanupList = true;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				failCleanupList &&
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo &&
				command.includes("stash") &&
				command.includes("list") &&
				command.includes("-2")
			) {
				failCleanupList = false;
				return realSpawn(["git", "rev-parse", "--verify", "refs/gjc-missing-cleanup-list"], options as never);
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const restored = await gitUtils.stash.restoreOwned(repo, pushed, { index: true });

		expect(restored).toMatchObject({
			applied: true,
			dropped: false,
			preserved: { oid: pushed.oid, message: pushed.message },
			cleanupFailure: expect.stringContaining("stash list failed after apply"),
		});
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("local change\n");
		expect(await runGit(repo, ["stash", "list", "--format=%H %s"])).toContain(pushed.oid);
	});

	it("lease boundary: merge reports applied stash with cleanup warning and never advises re-apply", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/stash-cleanup-lease";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "applied\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "local change\n");
		vi.spyOn(gitUtils.ref, "tryDelete").mockRejectedValueOnce(new Error("stash ref delete failed"));

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "stash-cleanup-lease" }]);

		const stashEntries = (await runGit(repo, ["stash", "list", "--format=%H %s"])).split("\n");
		const ourEntries = stashEntries.filter(line => line.includes("gjc-task-merge"));
		expect(ourEntries).toHaveLength(1);
		const ourOid = ourEntries[0]!.split(" ")[0]!;
		expect(result.merged).toEqual([taskBranch]);
		expect(result.failed).toEqual([]);
		expect(result.conflict).toBeUndefined();
		expect(result.restoreConflict).toBeUndefined();
		expect(result.stashPreserved?.oid).toBe(ourOid);
		expect(result.stashRestore).toMatchObject({
			applied: true,
			dropped: false,
			preserved: { oid: ourOid, message: result.stashPreserved!.message },
			cleanupFailure: expect.stringContaining("stash ref delete failed"),
		});
		expect(JSON.stringify(result)).not.toContain("git stash apply");
		expect(await fs.readFile(path.join(repo, "task.txt"), "utf8")).toBe("applied\n");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("local change\n");
	});

	it("lease boundary: nested rollback failure carries potentially applied repository paths", async () => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realApply = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!options.reverse && cwd === nestedDirs[1]) throw new Error("simulated later apply failure");
			if (options.reverse && cwd === nestedDirs[0]) throw new Error("simulated rollback failure");
			await realApply(cwd, patch, options);
		});
		let error: unknown;
		try {
			await applyNestedPatches(repo, patches);
		} catch (err) {
			error = err;
		}

		expect(error).toBeInstanceOf(NestedPatchApplyError);
		const failure = error as NestedPatchApplyError;
		expect(failure.appliedRepos).toEqual(["nested-a"]);
		expect(failure.rollbackFailures).toEqual(["nested-a"]);
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("task-0\n");
	});

	it.each([
		"reverse_succeeds",
		"reverse_fails",
	] as const)("phase proof: includes the partially written nested repository in rollback after mid-apply failure (%s)", async rollbackMode => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realApply = gitUtils.patch.applyText.bind(gitUtils.patch);
		const reverseCalls: string[] = [];
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!options.reverse && cwd === nestedDirs[1]) {
				options.onEffectStart?.();
				await fs.writeFile(path.join(nestedDirs[1]!, "value.txt"), "partial\n");
				throw new Error("simulated partial apply failure");
			}
			if (options.reverse) {
				reverseCalls.push(cwd);
				if (cwd === nestedDirs[1]) {
					if (rollbackMode === "reverse_fails") throw new Error("simulated rollback failure");
					await fs.writeFile(path.join(nestedDirs[1]!, "value.txt"), "base-1\n");
					return;
				}
			}
			await realApply(cwd, patch, options);
		});
		let error: unknown;
		try {
			await applyNestedPatches(repo, patches);
		} catch (err) {
			error = err;
		}

		expect(error).toBeInstanceOf(NestedPatchApplyError);
		const failure = error as NestedPatchApplyError;
		expect(reverseCalls).toEqual([nestedDirs[0]]);
		expect(failure.appliedRepos).toEqual(["nested-a", "nested-b"]);
		expect(failure.rollbackFailures).toEqual(["nested-b"]);
		expect(failure.rollbackUnverified).toEqual(["nested-b"]);
		expect(failure.message).toContain("rollback unverified for: nested-b");
		expect(failure.message).not.toContain("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("base-0\n");
		expect(await fs.readFile(path.join(nestedDirs[1]!, "value.txt"), "utf8")).toBe("partial\n");
	});

	it("race proof: preserves a concurrent exact postimage when a nested forward apply rejects", async () => {
		const { repo } = await createGitRepo();
		const nested = path.join(repo, "nested-race");
		await fs.mkdir(nested, { recursive: true });
		await runGit(nested, ["init"]);
		await runGit(nested, ["config", "user.email", "nested@example.com"]);
		await runGit(nested, ["config", "user.name", "Nested"]);
		await fs.writeFile(path.join(nested, "value.txt"), "base\n");
		await fs.writeFile(path.join(nested, "other.txt"), "other\n");
		await runGit(nested, ["add", "value.txt", "other.txt"]);
		await runGit(nested, ["commit", "-m", "base"]);
		await fs.writeFile(path.join(nested, "value.txt"), "task\n");
		const patch = `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`;
		await runGit(nested, ["checkout", "--", "value.txt"]);

		const realApplyText = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patchText, options = {}) => {
			if (!options.reverse && cwd === nested) {
				// A concurrent writer installs the exact postimage after preflight, plus
				// unrelated tracked and untracked changes, so the real forward `git apply`
				// rejects because its preimage is gone.
				await fs.writeFile(path.join(nested, "value.txt"), "task\n");
				await fs.writeFile(path.join(nested, "other.txt"), "concurrent\n");
				await fs.writeFile(path.join(nested, "extra.txt"), "extra\n");
			}
			await realApplyText(cwd, patchText, options);
		});

		let error: unknown;
		try {
			await applyNestedPatches(repo, [{ relativePath: "nested-race", patch }]);
		} catch (err) {
			error = err;
		}

		expect(error).toBeInstanceOf(NestedPatchApplyError);
		const failure = error as NestedPatchApplyError;
		expect(failure.appliedRepos).toEqual(["nested-race"]);
		expect(failure.rollbackFailures).toEqual(["nested-race"]);
		expect(failure.rollbackUnverified).toEqual(["nested-race"]);
		expect(failure.message).toContain("rollback unverified for: nested-race");
		expect(failure.message).not.toContain("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nested, "value.txt"), "utf8")).toBe("task\n");
		expect(await fs.readFile(path.join(nested, "other.txt"), "utf8")).toBe("concurrent\n");
		expect(await fs.readFile(path.join(nested, "extra.txt"), "utf8")).toBe("extra\n");
	});

	it("race proof: preserves a concurrent exact postimage with same-file unrelated edits", async () => {
		const { repo } = await createGitRepo();
		const nested = path.join(repo, "nested-same-file");
		await fs.mkdir(nested, { recursive: true });
		await runGit(nested, ["init"]);
		await runGit(nested, ["config", "user.email", "nested@example.com"]);
		await runGit(nested, ["config", "user.name", "Nested"]);
		const base = "line1\nline2\nline3\nline4\nline5\n";
		await fs.writeFile(path.join(nested, "value.txt"), base);
		await runGit(nested, ["add", "value.txt"]);
		await runGit(nested, ["commit", "-m", "base"]);
		await fs.writeFile(path.join(nested, "value.txt"), "task\nline2\nline3\nline4\nline5\n");
		const patch = `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`;
		await runGit(nested, ["checkout", "--", "value.txt"]);

		const realApplyText = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patchText, options = {}) => {
			if (!options.reverse && cwd === nested) {
				// Concurrent writer installs the exact postimage on line 1 and edits
				// line 5, outside the patch hunk, in the same touched file.
				await fs.writeFile(path.join(nested, "value.txt"), "task\nline2\nline3\nline4\nconcurrent\n");
			}
			await realApplyText(cwd, patchText, options);
		});

		let error: unknown;
		try {
			await applyNestedPatches(repo, [{ relativePath: "nested-same-file", patch }]);
		} catch (err) {
			error = err;
		}

		expect(error).toBeInstanceOf(NestedPatchApplyError);
		const failure = error as NestedPatchApplyError;
		expect(failure.rollbackUnverified).toEqual(["nested-same-file"]);
		expect(failure.message).toContain("rollback unverified for: nested-same-file");
		expect(await fs.readFile(path.join(nested, "value.txt"), "utf8")).toBe("task\nline2\nline3\nline4\nconcurrent\n");
	});

	it("race proof: reports rollback unverified when the index stages the postimage after forward apply", async () => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realApplyText = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patchText, options = {}) => {
			if (!options.reverse && cwd === nestedDirs[1]) {
				// A concurrent process stages the already-applied worktree bytes.
				await runGit(nestedDirs[0]!, ["add", "value.txt"]);
				throw new Error("simulated later apply failure");
			}
			await realApplyText(cwd, patchText, options);
		});

		let error: unknown;
		try {
			await applyNestedPatches(repo, patches);
		} catch (err) {
			error = err;
		}

		expect(error).toBeInstanceOf(NestedPatchApplyError);
		const failure = error as NestedPatchApplyError;
		expect(failure.appliedRepos).toEqual(["nested-a"]);
		expect(failure.rollbackUnverified).toEqual(["nested-a"]);
		expect(failure.rollbackFailures).toEqual(["nested-a"]);
		expect(failure.message).toContain("rollback unverified for: nested-a");
		expect(failure.message).not.toContain("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("task-0\n");
		expect(await runGit(nestedDirs[0]!, ["diff", "--cached", "--", "value.txt"])).toContain("+task-0");
		expect(await runGit(nestedDirs[0]!, ["diff", "--", "value.txt"])).toBe("");
	});

	it("race proof: compares bracket patch paths literally during applied rollback", async () => {
		const { repo } = await createGitRepo();
		const nestedA = path.join(repo, "nested-a");
		const nestedB = path.join(repo, "nested-b");
		await fs.mkdir(path.join(nestedA, "app", "[id]"), { recursive: true });
		await fs.mkdir(path.join(nestedA, "app", "i"), { recursive: true });
		await runGit(nestedA, ["init"]);
		await runGit(nestedA, ["config", "user.email", "nested@example.com"]);
		await runGit(nestedA, ["config", "user.name", "Nested"]);
		await fs.writeFile(path.join(nestedA, "app", "[id]", "page.txt"), "base\n");
		await fs.writeFile(path.join(nestedA, "app", "i", "page.txt"), "sibling\n");
		await runGit(nestedA, ["add", "."]);
		await runGit(nestedA, ["commit", "-m", "base"]);
		await fs.writeFile(path.join(nestedA, "app", "[id]", "page.txt"), "task\n");
		const bracketPatch = `${await runGit(nestedA, ["diff", "--binary", "--", ":(literal)app/[id]/page.txt"])}\n`;
		await runGit(nestedA, ["checkout", "--", ":(literal)app/[id]/page.txt"]);

		await fs.mkdir(nestedB, { recursive: true });
		await runGit(nestedB, ["init"]);
		await runGit(nestedB, ["config", "user.email", "nested@example.com"]);
		await runGit(nestedB, ["config", "user.name", "Nested"]);
		await fs.writeFile(path.join(nestedB, "value.txt"), "base\n");
		await runGit(nestedB, ["add", "value.txt"]);
		await runGit(nestedB, ["commit", "-m", "base"]);
		await fs.writeFile(path.join(nestedB, "value.txt"), "task\n");
		const laterPatch = `${await runGit(nestedB, ["diff", "--binary", "--", "value.txt"])}\n`;
		await runGit(nestedB, ["checkout", "--", "value.txt"]);

		const realApplyText = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patchText, options = {}) => {
			if (!options.reverse && cwd === nestedB) {
				// Change only a sibling matched by the unescaped bracket pathspec.
				await fs.writeFile(path.join(nestedA, "app", "i", "page.txt"), "concurrent\n");
				throw new Error("simulated later apply failure");
			}
			await realApplyText(cwd, patchText, options);
		});

		await expect(
			applyNestedPatches(repo, [
				{ relativePath: "nested-a", patch: bracketPatch },
				{ relativePath: "nested-b", patch: laterPatch },
			]),
		).rejects.toThrow("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nestedA, "app", "[id]", "page.txt"), "utf8")).toBe("base\n");
		expect(await fs.readFile(path.join(nestedA, "app", "i", "page.txt"), "utf8")).toBe("concurrent\n");
	});

	it("delivery proof: keeps applied patch when temporary patch cleanup fails", async () => {
		const { repo } = await createGitRepo();
		await fs.writeFile(path.join(repo, "merged.txt"), "task version\n");
		const patchText = `${await runGit(repo, ["diff", "--binary", "--", "merged.txt"])}\n`;
		await runGit(repo, ["checkout", "--", "merged.txt"]);
		const realRm = fsSync.promises.rm;
		vi.spyOn(fsSync.promises, "rm").mockImplementation((async (target, options) => {
			if (String(target).includes("gjc-git-patch-")) {
				throw new Error("simulated temporary patch cleanup failure");
			}
			return await realRm(target, options);
		}) as typeof fsSync.promises.rm);

		await expect(gitUtils.patch.applyText(repo, patchText)).resolves.toBeUndefined();

		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("task version\n");
	});

	it("delivery proof: rolls back nested patch despite temporary patch cleanup failure", async () => {
		const { repo } = await createGitRepo();
		const nestedDirs = [path.join(repo, "nested-a"), path.join(repo, "nested-b")];
		const patches: Array<{ relativePath: string; patch: string }> = [];
		for (const [index, nested] of nestedDirs.entries()) {
			await fs.mkdir(nested, { recursive: true });
			await runGit(nested, ["init"]);
			await runGit(nested, ["config", "user.email", "nested@example.com"]);
			await runGit(nested, ["config", "user.name", "Nested"]);
			await fs.writeFile(path.join(nested, "value.txt"), `base-${index}\n`);
			await runGit(nested, ["add", "value.txt"]);
			await runGit(nested, ["commit", "-m", "base"]);
			await fs.writeFile(path.join(nested, "value.txt"), `task-${index}\n`);
			patches.push({
				relativePath: path.basename(nested),
				patch: `${await runGit(nested, ["diff", "--binary", "--", "value.txt"])}\n`,
			});
			await runGit(nested, ["checkout", "--", "value.txt"]);
		}
		const realRm = fsSync.promises.rm;
		vi.spyOn(fsSync.promises, "rm").mockImplementation((async (target, options) => {
			if (String(target).includes("gjc-git-patch-")) {
				throw new Error("simulated temporary patch cleanup failure");
			}
			return await realRm(target, options);
		}) as typeof fsSync.promises.rm);
		const realApply = gitUtils.patch.applyText.bind(gitUtils.patch);
		vi.spyOn(gitUtils.patch, "applyText").mockImplementation(async (cwd, patch, options = {}) => {
			if (!options.reverse && cwd === nestedDirs[1]) throw new Error("simulated later apply failure");
			await realApply(cwd, patch, options);
		});

		await expect(applyNestedPatches(repo, patches)).rejects.toThrow("earlier nested patches were rolled back");
		expect(await fs.readFile(path.join(nestedDirs[0]!, "value.txt"), "utf8")).toBe("base-0\n");
		expect(await fs.readFile(path.join(nestedDirs[1]!, "value.txt"), "utf8")).toBe("base-1\n");
	});

	it.each([
		"tryRemove",
		"fsRm",
	] as const)("delivery proof: keeps published branch coordinates when temporary worktree cleanup fails via %s", async mode => {
		const { repo } = await createGitRepo();
		const baseline = await captureBaseline(repo);
		await fs.writeFile(path.join(repo, "merged.txt"), "task change\n");
		if (mode === "tryRemove") {
			vi.spyOn(gitUtils.worktree, "tryRemove").mockRejectedValue(
				new Error("simulated branch worktree remove failure"),
			);
		} else {
			const realRm = fs.rm;
			vi.spyOn(fs, "rm").mockImplementation((async (target, options) => {
				if (String(target).includes("gjc-branch-")) {
					throw new Error("simulated branch worktree cleanup failure");
				}
				return await realRm(target, options);
			}) as typeof fs.rm);
		}
		const taskId = mode === "tryRemove" ? "DeliveryCleanupRemove" : "DeliveryCleanupRm";

		const result = await commitToBranch(repo, baseline, taskId, "description");

		expect(result?.branchName).toBe(`gjc/task/${taskId}`);
		expect(result?.commitSha).toBe(await runGit(repo, ["rev-parse", `refs/heads/${result?.branchName}`]));
		expect(result?.cleanupFailure).toContain(
			mode === "tryRemove"
				? "simulated branch worktree remove failure"
				: "simulated branch worktree cleanup failure",
		);
		expect(await runGit(repo, ["show", `${result?.branchName}:merged.txt`])).toBe("task change");
	});

	it("delivery proof: omits unconfirmed stash OID when subject lookup throws", async () => {
		const { baseBranch, repo } = await createGitRepo();
		const taskBranch = "task/unconfirmed-stash-subject";
		await runGit(repo, ["checkout", "-b", taskBranch]);
		await fs.writeFile(path.join(repo, "task.txt"), "must not apply yet\n");
		await runGit(repo, ["add", "task.txt"]);
		await runGit(repo, ["commit", "-m", "task change"]);
		await runGit(repo, ["checkout", baseBranch]);
		await fs.writeFile(path.join(repo, "merged.txt"), "dirty change\n");

		const realSpawn = Bun.spawn.bind(Bun);
		let failList = true;
		let throwSubject = true;
		vi.spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Record<string, unknown>) => {
			if (
				Array.isArray(command) &&
				command[0] === "git" &&
				typeof options?.cwd === "string" &&
				options.cwd === repo
			) {
				if (failList && command.includes("stash") && command.includes("list")) {
					return realSpawn(["git", "rev-parse", "--verify", "refs/gjc-missing-evidence"], options as never);
				}
				if (throwSubject && command.includes("show") && command.includes("--format=%s")) {
					throw new Error("simulated stash subject lookup failure");
				}
			}
			return realSpawn(command, options as never);
		}) as unknown as typeof Bun.spawn);

		const result = await mergeTaskBranches(repo, [{ branchName: taskBranch, taskId: "stash-subject" }]);
		failList = false;
		throwSubject = false;
		expect(result.merged).toEqual([]);
		expect(result.failed).toEqual([taskBranch]);
		expect(result.stashUnverified).toBeDefined();
		expect(result.stashUnverified).not.toHaveProperty("oid");
		expect(result.conflict).toContain(result.stashUnverified!.marker);
		const stashOid = await runGit(repo, ["rev-parse", "refs/stash"]);
		expect(result.conflict).not.toContain(stashOid);
		expect(JSON.stringify(result)).not.toContain(stashOid);
		expect(await runGit(repo, ["stash", "list", "--format=%H %s"])).toContain(result.stashUnverified!.marker);
		expect(await fs.readdir(repo)).not.toContain("task.txt");
		expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("base version\n");
	});
});
