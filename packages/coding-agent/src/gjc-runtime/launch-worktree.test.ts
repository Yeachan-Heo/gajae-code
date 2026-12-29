import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EvacuationHandle, GjcLaunchWorktreePlan } from "./launch-worktree";
import {
	acquireTargetLock,
	commitPreWorktreeRestore,
	ensureLaunchWorktree,
	evacuatePreWorktreeTarget,
	isReplaceableWorktreeTarget,
	prepareLaunchWorktree,
	reconcileInterruptedLaunchWorktree,
	recordClaimDependencyOutput,
	removeOwnedLaunchWorktree,
	restorePreWorktreeGjc,
	setInterruptedWorktreeCleanupHookForTest,
} from "./launch-worktree";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
}

function initRepo(prefix: string): string {
	const repo = makeTempDir(prefix);
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.email", "test@example.com"]);
	git(repo, ["config", "user.name", "Test"]);
	fs.writeFileSync(path.join(repo, "README.md"), "seed");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-q", "-m", "init"]);
	return repo;
}

function countRegisteredWorktrees(repo: string): number {
	const raw = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: repo }).stdout.toString();
	return raw.split(/\r?\n/).filter(line => line.startsWith("worktree ")).length;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("isReplaceableWorktreeTarget", () => {
	test("accepts a real directory holding only .gjc", () => {
		const root = makeTempDir("gjc-replaceable-");
		const target = path.join(root, "wt");
		fs.mkdirSync(path.join(target, ".gjc"), { recursive: true });
		expect(isReplaceableWorktreeTarget(target)).toBe(true);
	});

	test("rejects other content", () => {
		const root = makeTempDir("gjc-replaceable-");
		const target = path.join(root, "wt");
		fs.mkdirSync(target, { recursive: true });
		fs.writeFileSync(path.join(target, "file.txt"), "x");
		expect(isReplaceableWorktreeTarget(target)).toBe(false);
	});

	test("rejects a symlinked target even when the resolved dir holds only .gjc", () => {
		const root = makeTempDir("gjc-replaceable-");
		const real = path.join(root, "real");
		fs.mkdirSync(path.join(real, ".gjc"), { recursive: true });
		const link = path.join(root, "link");
		fs.symlinkSync(real, link, "dir");
		expect(isReplaceableWorktreeTarget(link)).toBe(false);
	});
});

describe("evacuatePreWorktreeTarget", () => {
	test("rejects a symlinked .gjc before evacuation", () => {
		const root = makeTempDir("gjc-evacuate-");
		const target = path.join(root, "wt");
		fs.mkdirSync(target, { recursive: true });
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside, { recursive: true });
		fs.symlinkSync(outside, path.join(target, ".gjc"), "dir");

		expect(() => evacuatePreWorktreeTarget(target)).toThrow(/worktree_path_conflict/);
		// The symlink target must be left untouched — evacuation must not follow it.
		expect(fs.existsSync(outside)).toBe(true);
		expect(fs.existsSync(path.join(root, ".gjc-pre-wt-wt"))).toBe(false);
	});
});

describe("restorePreWorktreeGjc", () => {
	test("rejects a symlinked overlay destination", () => {
		const root = makeTempDir("gjc-restore-");
		const worktree = path.join(root, "wt");
		fs.mkdirSync(worktree, { recursive: true });
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside, { recursive: true });
		// A tracked `.gjc` symlink that `git worktree add` would have checked out.
		fs.symlinkSync(outside, path.join(worktree, ".gjc"), "dir");

		const stash = path.join(root, ".gjc-pre-wt-wt");
		fs.mkdirSync(stash, { recursive: true });
		fs.writeFileSync(path.join(stash, "seed.txt"), "seed");

		expect(() => restorePreWorktreeGjc(stash, worktree)).toThrow(/worktree_path_conflict/);
		// The overlay must not have leaked into the symlink target.
		expect(fs.existsSync(path.join(outside, "seed.txt"))).toBe(false);
	});
});

describe("commitPreWorktreeRestore", () => {
	test("rolls back the created worktree, preserves the stash, and refuses to report success", () => {
		const repo = initRepo("gjc-tx-repo-");
		const bucket = makeTempDir("gjc-tx-bucket-");
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		expect(fs.existsSync(path.join(worktreePath, ".git"))).toBe(true);
		expect(countRegisteredWorktrees(repo)).toBe(2);

		// A stash that the (failing) restore left behind for recovery.
		const stashPath = path.join(bucket, ".gjc-pre-wt-wt");
		fs.mkdirSync(stashPath, { recursive: true });
		fs.writeFileSync(path.join(stashPath, "launcher.txt"), "config");

		const plan: GjcLaunchWorktreePlan = {
			enabled: true,
			repoRoot: repo,
			worktreePath,
			detached: true,
			baseRef: "HEAD",
			branchName: null,
		};
		const handle: EvacuationHandle = {
			restore: () => {
				throw new Error("overlay exploded");
			},
			stashPath,
		};

		let message = "";
		try {
			commitPreWorktreeRestore(handle, plan);
			throw new Error("expected commitPreWorktreeRestore to throw");
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toMatch(/worktree_gjc_restore_failed/);
		// Stash location is surfaced for manual recovery.
		expect(message).toContain(stashPath);

		// The worktree was rolled back: its directory is gone and Git no longer registers it.
		expect(fs.existsSync(worktreePath)).toBe(false);
		expect(countRegisteredWorktrees(repo)).toBe(1);
		// The stash survives so the pre-seeded launcher config can be recovered.
		expect(fs.existsSync(path.join(stashPath, "launcher.txt"))).toBe(true);

		// A subsequent retry starts from a clean slate.
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		expect(fs.existsSync(path.join(worktreePath, ".git"))).toBe(true);
	});

	test("removes the stash and reports success when restore completes", () => {
		const repo = initRepo("gjc-tx-repo-");
		const bucket = makeTempDir("gjc-tx-bucket-");
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);

		const stashPath = path.join(bucket, ".gjc-pre-wt-wt");
		fs.mkdirSync(stashPath, { recursive: true });
		fs.writeFileSync(path.join(stashPath, "launcher.txt"), "config");

		const plan: GjcLaunchWorktreePlan = {
			enabled: true,
			repoRoot: repo,
			worktreePath,
			detached: true,
			baseRef: "HEAD",
			branchName: null,
		};
		const handle: EvacuationHandle = {
			restore: () => restorePreWorktreeGjc(stashPath, worktreePath),
			stashPath,
		};

		expect(() => commitPreWorktreeRestore(handle, plan)).not.toThrow();
		// Overlay landed inside the worktree and the stash was consumed.
		expect(fs.existsSync(path.join(worktreePath, ".gjc", "launcher.txt"))).toBe(true);
		expect(fs.existsSync(stashPath)).toBe(false);
		expect(countRegisteredWorktrees(repo)).toBe(2);
	});
});

describe("acquireTargetLock", () => {
	test("a second concurrent acquire fails while the first holds the lock", () => {
		const bucket = makeTempDir("gjc-lock-");
		const worktreePath = path.join(bucket, "wt");
		fs.mkdirSync(path.join(worktreePath, ".gjc"), { recursive: true });

		const release = acquireTargetLock(worktreePath);
		expect(() => acquireTargetLock(worktreePath)).toThrow(/worktree_target_locked/);
		// The contended target is left intact — the loser touched nothing.
		expect(fs.readdirSync(worktreePath)).toEqual([".gjc"]);

		release();
		// After release the lockfile is gone and the lock is reusable.
		expect(fs.existsSync(path.join(bucket, ".gjc-lock-wt"))).toBe(false);
		acquireTargetLock(worktreePath)();
	});

	test("release is idempotent", () => {
		const bucket = makeTempDir("gjc-lock-");
		const worktreePath = path.join(bucket, "wt");
		fs.mkdirSync(worktreePath, { recursive: true });
		const release = acquireTargetLock(worktreePath);
		release();
		expect(() => release()).not.toThrow();
	});

	test("ensureLaunchWorktree refuses a target already locked by another launcher", () => {
		const repo = initRepo("gjc-lock-repo-");
		const bucket = makeTempDir("gjc-lock-bucket-");
		const worktreePath = path.join(bucket, "wt");
		const plan: GjcLaunchWorktreePlan = {
			enabled: true,
			repoRoot: repo,
			worktreePath,
			detached: true,
			baseRef: "HEAD",
			branchName: null,
		};

		const release = acquireTargetLock(worktreePath);
		try {
			expect(() => ensureLaunchWorktree(plan)).toThrow(/worktree_target_locked/);
			// The losing launcher never created the worktree.
			expect(fs.existsSync(worktreePath)).toBe(false);
			expect(countRegisteredWorktrees(repo)).toBe(1);
		} finally {
			release();
		}

		// Once the lock is released the same launch succeeds cleanly.
		const result = ensureLaunchWorktree(plan);
		expect(result.enabled).toBe(true);
		expect(fs.existsSync(path.join(worktreePath, ".git"))).toBe(true);
	});
});

function ownedReceipt(): { created: true; reused: false; createdBranch: false } {
	return { created: true, reused: false, createdBranch: false };
}

function detachedPlan(repoRoot: string, worktreePath: string): GjcLaunchWorktreePlan {
	return {
		enabled: true,
		repoRoot,
		worktreePath,
		detached: true,
		baseRef: "HEAD",
		branchName: null,
	};
}

/** Replace a real worktree directory with a symlink to a directory that copies its `.git` file. */
function swapWorktreeForForgedGitdir(worktreePath: string, forgeDir: string): void {
	const gitFile = fs.readFileSync(path.join(worktreePath, ".git"), "utf8");
	fs.mkdirSync(forgeDir, { recursive: true });
	fs.writeFileSync(path.join(forgeDir, ".git"), gitFile.endsWith("\n") ? gitFile : `${gitFile}\n`);
	fs.writeFileSync(path.join(forgeDir, "needle.txt"), "KEEP-NEEDLE\n");
	fs.rmSync(worktreePath, { recursive: true, force: true });
	fs.symlinkSync(forgeDir, worktreePath, "dir");
}

describe("reconcileInterruptedLaunchWorktree", () => {
	test("preserves a file written after the clean check instead of force-deleting it", () => {
		const repo = initRepo("gjc-reconcile-race-repo-");
		const bucket = makeTempDir("gjc-reconcile-race-bucket-");
		const worktreePath = path.join(bucket, "wt");
		const baseRef = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
		const plan: GjcLaunchWorktreePlan = {
			...detachedPlan(repo, worktreePath),
			baseRef,
			ownershipProof: "reconcile-race-proof",
		};
		try {
			ensureLaunchWorktree(plan);
			let injected = false;
			setInterruptedWorktreeCleanupHookForTest(() => {
				if (injected) return;
				injected = true;
				fs.writeFileSync(path.join(worktreePath, "user-save.txt"), "important\n");
			});
			const result = reconcileInterruptedLaunchWorktree(plan, {
				existedBefore: false,
				branchExistedBefore: false,
			});
			expect(result).toBe("retained");
			expect(fs.readFileSync(path.join(worktreePath, "user-save.txt"), "utf8")).toBe("important\n");
			expect(countRegisteredWorktrees(repo)).toBe(2);
		} finally {
			setInterruptedWorktreeCleanupHookForTest(undefined);
		}
	});

	test("removes nested pnpm workspace dependency output recorded before install", () => {
		const repo = initRepo("gjc-reconcile-pnpm-repo-");
		fs.writeFileSync(path.join(repo, ".gitignore"), "/.worktrees/\nnode_modules/\n");
		fs.writeFileSync(path.join(repo, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		fs.mkdirSync(path.join(repo, "packages", "a"), { recursive: true });
		fs.writeFileSync(path.join(repo, "packages", "a", "package.json"), '{"name":"@scope/a"}\n');
		git(repo, ["add", ".gitignore", "pnpm-workspace.yaml", "packages/a/package.json"]);
		git(repo, ["commit", "-q", "-m", "pnpm workspace"]);
		const bucket = makeTempDir("gjc-reconcile-pnpm-bucket-");
		const worktreePath = path.join(bucket, "wt");
		const baseRef = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
		const plan: GjcLaunchWorktreePlan = {
			...detachedPlan(repo, worktreePath),
			baseRef,
			ownershipProof: "reconcile-pnpm-proof",
		};

		ensureLaunchWorktree(plan);
		recordClaimDependencyOutput(plan);
		const nested = path.join(worktreePath, "packages", "a", "node_modules", "y");
		fs.mkdirSync(nested, { recursive: true });
		fs.writeFileSync(path.join(nested, "i"), "nested dependency\n");

		const result = reconcileInterruptedLaunchWorktree(plan, {
			existedBefore: false,
			branchExistedBefore: false,
		});
		expect(result).toBe("removed");
		expect(fs.existsSync(worktreePath)).toBe(false);
		expect(countRegisteredWorktrees(repo)).toBe(1);
	});

	test("preserves checkout-materialized node_modules during interrupted recovery", () => {
		const repo = initRepo("gjc-reconcile-tracked-node-modules-repo-");
		fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
		fs.writeFileSync(path.join(repo, "node_modules", "tracked.txt"), "tracked dependency\n");
		fs.writeFileSync(path.join(repo, ".gitignore"), "/.worktrees/\nlocal.env\n");
		git(repo, ["add", "-f", ".gitignore", "node_modules/tracked.txt"]);
		git(repo, ["commit", "-q", "-m", "track node_modules"]);
		const bucket = makeTempDir("gjc-reconcile-tracked-bucket-");
		const worktreePath = path.join(bucket, "wt");
		const baseRef = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
		const plan: GjcLaunchWorktreePlan = {
			...detachedPlan(repo, worktreePath),
			baseRef,
			ownershipProof: "reconcile-tracked-node-modules-proof",
		};

		ensureLaunchWorktree(plan);
		recordClaimDependencyOutput(plan);
		fs.writeFileSync(path.join(worktreePath, "local.env"), "USER_DATA=keep\n");

		const result = reconcileInterruptedLaunchWorktree(plan, {
			existedBefore: false,
			branchExistedBefore: false,
		});
		expect(result).toBe("retained");
		expect(fs.readFileSync(path.join(worktreePath, "node_modules", "tracked.txt"), "utf8")).toBe(
			"tracked dependency\n",
		);
	});
});

describe("removeOwnedLaunchWorktree", () => {
	test("still removes a real directory worktree", () => {
		const repo = initRepo("gjc-rm-real-repo-");
		const bucket = makeTempDir("gjc-rm-real-bucket-");
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		fs.writeFileSync(path.join(worktreePath, "needle.txt"), "inside\n");

		removeOwnedLaunchWorktree(detachedPlan(repo, worktreePath), ownedReceipt());

		expect(fs.existsSync(worktreePath)).toBe(false);
		expect(countRegisteredWorktrees(repo)).toBe(1);
	});

	test("still removes a worktree reached through an in-repo directory symlink", () => {
		const repo = initRepo("gjc-rm-inside-link-repo-");
		const inside = path.join(repo, "inside");
		fs.mkdirSync(inside);
		fs.symlinkSync(inside, path.join(repo, ".worktrees"), "dir");
		const worktreePath = path.join(repo, ".worktrees", "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);

		removeOwnedLaunchWorktree(detachedPlan(repo, worktreePath), ownedReceipt());

		expect(fs.existsSync(path.join(inside, "wt"))).toBe(false);
		expect(fs.lstatSync(path.join(repo, ".worktrees")).isSymbolicLink()).toBe(true);
		expect(countRegisteredWorktrees(repo)).toBe(1);
	});

	test("does not delete the referent when the worktree path is a symlink to a forged gitdir", () => {
		const repo = initRepo("gjc-rm-forge-repo-");
		const bucket = makeTempDir("gjc-rm-forge-bucket-");
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		const forge = makeTempDir("gjc-rm-forge-target-");
		swapWorktreeForForgedGitdir(worktreePath, forge);

		removeOwnedLaunchWorktree(detachedPlan(repo, worktreePath), ownedReceipt());

		expect(fs.readFileSync(path.join(forge, "needle.txt"), "utf8")).toBe("KEEP-NEEDLE\n");
		expect(fs.lstatSync(path.join(forge, ".git")).isFile()).toBe(true);
		expect(fs.existsSync(worktreePath)).toBe(false);
	});

	test("still leaves an outside symlink when an in-repo bucket is retargeted", () => {
		const repo = initRepo("gjc-rm-outlink-repo-");
		const bucket = path.join(repo, ".worktrees");
		fs.mkdirSync(bucket);
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		fs.rmSync(bucket, { recursive: true, force: true });
		const outside = makeTempDir("gjc-rm-outlink-outside-");
		const vault = makeTempDir("gjc-rm-outlink-vault-");
		fs.writeFileSync(path.join(vault, "needle.txt"), "KEEP-NEEDLE\n");
		const outsideLink = path.join(outside, "wt");
		fs.symlinkSync(vault, outsideLink, "dir");
		fs.symlinkSync(outside, bucket, "dir");

		removeOwnedLaunchWorktree(detachedPlan(repo, worktreePath), ownedReceipt());

		expect(fs.lstatSync(outsideLink).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(outsideLink)).toBe(vault);
		expect(fs.readFileSync(path.join(vault, "needle.txt"), "utf8")).toBe("KEEP-NEEDLE\n");
		expect(fs.lstatSync(bucket).isSymbolicLink()).toBe(true);
	});

	test("does not delete a directory outside the repo when an in-repo bucket symlink is retargeted", () => {
		const repo = initRepo("gjc-rm-retarget-repo-");
		const bucket = path.join(repo, ".worktrees");
		fs.mkdirSync(bucket);
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		const gitFile = fs.readFileSync(path.join(worktreePath, ".git"), "utf8");
		fs.rmSync(bucket, { recursive: true, force: true });
		const outside = makeTempDir("gjc-rm-retarget-outside-");
		const outsideWt = path.join(outside, "wt");
		fs.mkdirSync(outsideWt);
		fs.writeFileSync(path.join(outsideWt, ".git"), gitFile.endsWith("\n") ? gitFile : `${gitFile}\n`);
		fs.writeFileSync(path.join(outsideWt, "needle.txt"), "KEEP-NEEDLE\n");
		fs.symlinkSync(outside, bucket, "dir");

		removeOwnedLaunchWorktree(detachedPlan(repo, worktreePath), ownedReceipt());

		expect(fs.readFileSync(path.join(outsideWt, "needle.txt"), "utf8")).toBe("KEEP-NEEDLE\n");
		expect(fs.lstatSync(bucket).isSymbolicLink()).toBe(true);
	});
});

describe("commitPreWorktreeRestore symlink rollback", () => {
	test("rolls back a symlinked worktree without deleting the forged referent", () => {
		const repo = initRepo("gjc-rb-forge-repo-");
		const bucket = makeTempDir("gjc-rb-forge-bucket-");
		const worktreePath = path.join(bucket, "wt");
		git(repo, ["worktree", "add", "-q", "--detach", worktreePath, "HEAD"]);
		const forge = makeTempDir("gjc-rb-forge-target-");
		swapWorktreeForForgedGitdir(worktreePath, forge);
		const stashPath = path.join(bucket, ".gjc-pre-wt-wt");
		fs.mkdirSync(stashPath, { recursive: true });
		fs.writeFileSync(path.join(stashPath, "launcher.txt"), "config");

		let message = "";
		try {
			commitPreWorktreeRestore(
				{
					restore: () => {
						throw new Error("overlay exploded");
					},
					stashPath,
				},
				detachedPlan(repo, worktreePath),
			);
			throw new Error("expected commitPreWorktreeRestore to throw");
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}

		expect(message).toMatch(/worktree_gjc_restore_failed/);
		expect(fs.readFileSync(path.join(forge, "needle.txt"), "utf8")).toBe("KEEP-NEEDLE\n");
		expect(fs.existsSync(path.join(stashPath, "launcher.txt"))).toBe(true);
	});
});

describe("prepareLaunchWorktree user-started filters", () => {
	test.skipIf(process.platform === "win32")("keeps configured Git filters for a user-started worktree", () => {
		const repo = initRepo("gjc-user-filter-repo-");
		fs.writeFileSync(path.join(repo, ".gitignore"), "/.worktrees/\n");
		fs.writeFileSync(path.join(repo, ".gitattributes"), "*.dat filter=gjcupper\n");
		fs.writeFileSync(path.join(repo, "a.dat"), "lower\n");
		git(repo, ["add", ".gitignore", ".gitattributes", "a.dat"]);
		git(repo, ["commit", "-q", "-m", "filtered fixture"]);
		git(repo, ["config", "filter.gjcupper.smudge", "tr a-z A-Z"]);
		git(repo, ["config", "filter.gjcupper.clean", "tr A-Z a-z"]);

		const prepared = prepareLaunchWorktree(repo, ["--worktree"]);
		if (!prepared.worktree.enabled) throw new Error("expected an enabled worktree");
		expect(fs.readFileSync(path.join(prepared.cwd, "a.dat"), "utf8")).toBe("LOWER\n");

		const reused = prepareLaunchWorktree(repo, ["--worktree"]);
		if (!reused.worktree.enabled) throw new Error("expected a reused worktree");
		expect(reused.cwd).toBe(prepared.cwd);
		expect(reused.worktree.reused).toBe(true);
		expect(reused.worktree.dirty).toBeUndefined();
	});
});
