import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type * as natives from "@gajae-code/natives";

import { getWorktreeDir, getWorktreesDir, hashPath, logger, Snowflake } from "@gajae-code/utils";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import type { StashEntry, StashRestoreResult, StashUnverified } from "../utils/git";
import * as git from "../utils/git";
import { allocateDisjointIsolationDir, assertIsolationTeardownTarget, removeIsolationDirectory } from "./isolation-dir";

let nativeWorktreeBindings: typeof import("@gajae-code/natives") | undefined;

function nativeWorktree(): typeof import("@gajae-code/natives") {
	if (!nativeWorktreeBindings)
		nativeWorktreeBindings = require("@gajae-code/natives") as typeof import("@gajae-code/natives");
	return nativeWorktreeBindings;
}

type IsoBackendKind = natives.IsoBackendKind;

/** Baseline state for a single git repository. */
export interface RepoBaseline {
	repoRoot: string;
	headCommit: string;
	staged: string;
	unstaged: string;
	untracked: string[];
	untrackedPatch: string;
}

/** Baseline state for the project, including any nested git repos. */
export interface WorktreeBaseline {
	root: RepoBaseline;
	/** Nested git repos (path relative to root.repoRoot). */
	nested: Array<{ relativePath: string; baseline: RepoBaseline }>;
}

export async function getRepoRoot(cwd: string): Promise<string> {
	const repoRoot = await git.repo.root(cwd);
	if (!repoRoot) {
		throw new Error("Git repository not found for isolated task execution.");
	}

	return repoRoot;
}

const GIT_NO_INDEX_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

export function getGitNoIndexNullPath(): string {
	return GIT_NO_INDEX_NULL_PATH;
}

/** Find nested git repositories (non-submodule) under the given root. */
async function discoverNestedRepos(repoRoot: string): Promise<string[]> {
	// Get submodule paths so we can exclude them
	const submodulePaths = new Set(await git.ls.submodules(repoRoot));

	// Find all .git dirs/files that aren't the root or known submodules
	const result: string[] = [];
	async function walk(dir: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			if (!entry.isDirectory()) continue;
			const full = path.join(dir, entry.name);
			const rel = path.relative(repoRoot, full);
			// Check if this directory is itself a git repo
			const gitDir = path.join(full, ".git");
			let hasGit = false;
			try {
				await fs.access(gitDir);
				hasGit = true;
			} catch {}
			if (hasGit && !submodulePaths.has(rel)) {
				result.push(rel);
				// Don't recurse into nested repos — they manage their own tree
				continue;
			}
			await walk(full);
		}
	}
	await walk(repoRoot);
	return result;
}

async function captureUntrackedPatch(repoRoot: string, untracked: readonly string[]): Promise<string> {
	if (untracked.length === 0) return "";
	const nullPath = getGitNoIndexNullPath();
	const untrackedDiffs = await Promise.all(
		untracked.map(async entry => {
			const absolutePath = path.join(repoRoot, entry);
			try {
				const stat = await fs.lstat(absolutePath);
				if (stat.isFile()) {
					const handle = await fs.open(absolutePath, "r");
					await handle.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
				throw error;
			}
			return await git.diff(repoRoot, {
				allowFailure: true,
				binary: true,
				noIndex: { left: nullPath, right: entry },
			});
		}),
	);
	return untrackedDiffs.filter(diff => diff.trim()).join("\n");
}

async function captureRepoBaseline(repoRoot: string): Promise<RepoBaseline> {
	const headCommit = (await git.head.sha(repoRoot)) ?? "";
	const staged = await git.diff(repoRoot, { binary: true, cached: true });
	const unstaged = await git.diff(repoRoot, { binary: true });
	const untracked = await git.ls.untracked(repoRoot);
	const untrackedPatch = await captureUntrackedPatch(repoRoot, untracked);
	return { repoRoot, headCommit, staged, unstaged, untracked, untrackedPatch };
}

async function writeSyntheticTree(repoDir: string, baseTreeish: string, patches: readonly string[]): Promise<string> {
	const tempIndex = path.join(os.tmpdir(), `gjc-task-index-${Snowflake.next()}`);
	try {
		await git.readTree(repoDir, baseTreeish, {
			env: { GIT_INDEX_FILE: tempIndex },
		});
		for (const patch of patches) {
			if (!patch.trim()) continue;
			await git.patch.applyText(repoDir, patch, {
				cached: true,
				env: { GIT_INDEX_FILE: tempIndex },
			});
		}
		return await git.writeTree(repoDir, {
			env: { GIT_INDEX_FILE: tempIndex },
		});
	} finally {
		await fs.rm(tempIndex, { force: true });
	}
}

export async function captureBaseline(repoRoot: string): Promise<WorktreeBaseline> {
	const [root, nestedPaths] = await Promise.all([captureRepoBaseline(repoRoot), discoverNestedRepos(repoRoot)]);
	const nested = await Promise.all(
		nestedPaths.map(async relativePath => ({
			relativePath,
			baseline: await captureRepoBaseline(path.join(repoRoot, relativePath)),
		})),
	);
	return { root, nested };
}

async function captureRepoCurrentTree(repoDir: string): Promise<string> {
	const currentHead = (await git.head.sha(repoDir)) ?? "";
	const currentStaged = await git.diff(repoDir, { binary: true, cached: true });
	const currentUnstaged = await git.diff(repoDir, { binary: true });
	const currentUntracked = await git.ls.untracked(repoDir);
	const currentUntrackedPatch = await captureUntrackedPatch(repoDir, currentUntracked);
	return await writeSyntheticTree(repoDir, currentHead, [currentStaged, currentUnstaged, currentUntrackedPatch]);
}

async function captureRepoDeltaPatch(repoDir: string, rb: RepoBaseline): Promise<string> {
	const baselineTree = await writeSyntheticTree(repoDir, rb.headCommit, [rb.staged, rb.unstaged, rb.untrackedPatch]);
	const currentTree = await captureRepoCurrentTree(repoDir);

	return git.diff.tree(repoDir, baselineTree, currentTree, {
		binary: true,
	});
}

/** Confirm that applying patches to the captured owner baseline exactly matches the current owner worktree. */
export async function verifyRootPatchesApplied(
	repoRoot: string,
	baseline: WorktreeBaseline,
	patches: readonly string[],
): Promise<boolean> {
	const baselineTree = await writeSyntheticTree(repoRoot, baseline.root.headCommit, [
		baseline.root.staged,
		baseline.root.unstaged,
		baseline.root.untrackedPatch,
	]);
	const expectedTree = await writeSyntheticTree(repoRoot, baselineTree, patches);
	const currentTree = await captureRepoCurrentTree(repoRoot);
	return expectedTree === currentTree;
}

export interface NestedRepoPatch {
	relativePath: string;
	patch: string;
}

export interface DeltaPatchResult {
	rootPatch: string;
	nestedPatches: NestedRepoPatch[];
	captureErrors?: string[];
}

export interface RecoveryPatchBundle {
	version: 1;
	rootPatch: string;
	nestedPatches: NestedRepoPatch[];
	captureErrors?: string[];
}

function captureErrorCode(error: unknown): string {
	const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
	return typeof code === "string" && code.length > 0 ? code : "unknown_error";
}

export function serializeRecoveryPatchBundle(delta: DeltaPatchResult): string {
	if (delta.nestedPatches.length === 0 && !delta.captureErrors?.length) return delta.rootPatch;
	return `${JSON.stringify({
		version: 1,
		rootPatch: delta.rootPatch,
		nestedPatches: delta.nestedPatches,
		...(delta.captureErrors?.length ? { captureErrors: delta.captureErrors } : {}),
	} satisfies RecoveryPatchBundle)}\n`;
}

export async function verifyNestedPatchesApplied(
	repoRoot: string,
	baseline: WorktreeBaseline,
	patches: readonly NestedRepoPatch[],
): Promise<boolean> {
	const grouped = new Map<string, string[]>();
	for (const patch of patches) {
		const current = grouped.get(patch.relativePath) ?? [];
		current.push(patch.patch);
		grouped.set(patch.relativePath, current);
	}
	for (const [relativePath, repoPatches] of grouped) {
		const nestedBaseline = baseline.nested.find(entry => entry.relativePath === relativePath)?.baseline;
		if (!nestedBaseline) return false;
		const nestedDir = path.join(repoRoot, relativePath);
		const baselineTree = await writeSyntheticTree(nestedDir, nestedBaseline.headCommit, [
			nestedBaseline.staged,
			nestedBaseline.unstaged,
			nestedBaseline.untrackedPatch,
		]);
		const expectedTree = await writeSyntheticTree(nestedDir, baselineTree, repoPatches);
		if ((await captureRepoCurrentTree(nestedDir)) !== expectedTree) return false;
	}
	return true;
}

export async function captureDeltaPatch(isolationDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult> {
	const rootPatch = await captureRepoDeltaPatch(isolationDir, baseline.root);
	const nestedPatches: NestedRepoPatch[] = [];
	const captureErrors: string[] = [];

	for (const { relativePath, baseline: nb } of baseline.nested) {
		const nestedDir = path.join(isolationDir, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
			const patch = await captureRepoDeltaPatch(nestedDir, nb);
			if (patch.trim()) nestedPatches.push({ relativePath, patch });
		} catch (error) {
			captureErrors.push(`Nested repository capture failed (${relativePath}): ${captureErrorCode(error)}`);
		}
	}

	return { rootPatch, nestedPatches, ...(captureErrors.length ? { captureErrors } : {}) };
}

async function writeSyntheticTreeWithApply(
	repoDir: string,
	baseTreeish: string,
	patches: readonly string[],
): Promise<string> {
	const tempIndex = path.join(os.tmpdir(), `gjc-task-index-${Snowflake.next()}`);
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-patch-"));
	try {
		await git.readTree(repoDir, baseTreeish, { env: { GIT_INDEX_FILE: tempIndex } });
		let patchIndex = 0;
		for (const patch of patches) {
			if (!patch.trim()) continue;
			const patchPath = path.join(tempDir, `patch-${patchIndex++}`);
			await fs.writeFile(patchPath, patch, { mode: 0o600 });
			await git.patch.apply(repoDir, patchPath, { cached: true, env: { GIT_INDEX_FILE: tempIndex } });
		}
		return await git.writeTree(repoDir, { env: { GIT_INDEX_FILE: tempIndex } });
	} finally {
		await fs.rm(tempIndex, { force: true });
		await fs.rm(tempDir, { recursive: true, force: true });
	}
}

async function captureRepoCurrentTreeWithApply(repoDir: string): Promise<string> {
	const currentHead = (await git.head.sha(repoDir)) ?? "";
	const currentStaged = await git.diff(repoDir, { binary: true, cached: true });
	const currentUnstaged = await git.diff(repoDir, { binary: true });
	const currentUntracked = await git.ls.untracked(repoDir);
	const currentUntrackedPatch = await captureUntrackedPatch(repoDir, currentUntracked);
	return await writeSyntheticTreeWithApply(repoDir, currentHead, [
		currentStaged,
		currentUnstaged,
		currentUntrackedPatch,
	]);
}

/** Capture only the index layer so rollback can distinguish staged state from worktree bytes. */
async function captureRepoIndexTreeWithApply(repoDir: string): Promise<string> {
	const currentHead = (await git.head.sha(repoDir)) ?? "";
	const currentStaged = await git.diff(repoDir, { binary: true, cached: true });
	return await writeSyntheticTreeWithApply(repoDir, currentHead, [currentStaged]);
}

async function changedPathsBetween(repoDir: string, baseTree: string, headTree: string): Promise<string[]> {
	if (baseTree === headTree) return [];
	const output = await git.diff.tree(repoDir, baseTree, headTree, {
		nameOnly: true,
		noRenames: true,
		zeroTerminated: true,
	});
	return output.split("\0").filter(Boolean);
}

async function samePathsBetween(
	repoDir: string,
	leftTree: string,
	rightTree: string,
	paths: readonly string[],
): Promise<boolean> {
	if (leftTree === rightTree || paths.length === 0) return true;
	const output = await git.diff.tree(repoDir, leftTree, rightTree, {
		nameOnly: true,
		noRenames: true,
		zeroTerminated: true,
		literalPathspecs: true,
		files: paths,
	});
	return output.trim() === "";
}

/** Preflight every nested delta, then roll back earlier repositories if a later apply fails. */
export class NestedPatchApplyError extends Error {
	readonly appliedRepos: readonly string[];
	readonly rollbackFailures: readonly string[];
	readonly rollbackUnverified: readonly string[];

	constructor(
		message: string,
		details: {
			appliedRepos: readonly string[];
			rollbackFailures: readonly string[];
			rollbackUnverified?: readonly string[];
		},
	) {
		super(message);
		this.name = "NestedPatchApplyError";
		this.appliedRepos = [...details.appliedRepos];
		this.rollbackFailures = [...details.rollbackFailures];
		this.rollbackUnverified = [...(details.rollbackUnverified ?? [])];
	}
}

const BRANCH_CLEANUP_FAILED_REASON = "branch ref cleanup failed";

function safeBranchCleanupReason(error: unknown): string {
	if (error instanceof ToolAbortError) return ToolAbortError.MESSAGE;
	const message = error instanceof Error ? error.message : String(error);
	if (message === "Tool session owner changed") return message;
	return BRANCH_CLEANUP_FAILED_REASON;
}

export async function applyNestedPatches(
	repoRoot: string,
	patches: NestedRepoPatch[],
	assertOwner?: () => void,
	signal?: AbortSignal,
): Promise<void> {
	const byRepo = new Map<string, NestedRepoPatch[]>();
	for (const patch of patches) {
		if (!patch.patch.trim()) continue;
		const group = byRepo.get(patch.relativePath) ?? [];
		group.push(patch);
		byRepo.set(patch.relativePath, group);
	}

	const prepared: Array<{ relativePath: string; nestedDir: string; combinedPatch: string }> = [];
	for (const [relativePath, repoPatches] of [...byRepo.entries()].sort(([left], [right]) =>
		left.localeCompare(right),
	)) {
		const nestedDir = path.join(repoRoot, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
		} catch {
			throw new Error(`Nested repository is unavailable: ${relativePath}`);
		}
		const combinedPatch = git.patch.join(repoPatches.map(entry => entry.patch));
		if (!(await git.patch.canApplyText(nestedDir, combinedPatch))) {
			throw new Error(`Nested repository patch does not apply cleanly: ${relativePath}`);
		}
		prepared.push({ relativePath, nestedDir, combinedPatch });
	}

	interface RollbackEntry {
		relativePath: string;
		nestedDir: string;
		combinedPatch: string;
		beforeTree: string;
		beforeIndexTree: string;
		mode: "applied" | "unverified";
		expectedPostimage?: string;
		touchedPaths?: string[];
	}
	const rollbackEntries: RollbackEntry[] = [];
	try {
		for (const entry of prepared) {
			assertOwner?.();
			throwIfAborted(signal);
			const beforeTree = await captureRepoCurrentTreeWithApply(entry.nestedDir);
			const beforeIndexTree = await captureRepoIndexTreeWithApply(entry.nestedDir);
			try {
				await git.patch.applyText(entry.nestedDir, entry.combinedPatch, {
					assertOwner,
					signal,
				});
			} catch (error) {
				let unverified = false;
				try {
					const afterTree = await captureRepoCurrentTreeWithApply(entry.nestedDir);
					unverified = afterTree !== beforeTree;
					if (unverified) {
						const expectedPostimage = await writeSyntheticTreeWithApply(entry.nestedDir, beforeTree, [
							entry.combinedPatch,
						]);
						const touchedPaths = await changedPathsBetween(entry.nestedDir, beforeTree, expectedPostimage);
						// Holds the write only when patch-touched paths actually changed. A
						// rejected forward apply never proves mutation ownership: a concurrent
						// writer can install the exact postimage (even with same-file edits),
						// so preserve the tree and report rollback unverified instead of reversing.
						unverified =
							touchedPaths.length === 0 ||
							!(await samePathsBetween(entry.nestedDir, beforeTree, afterTree, touchedPaths));
					}
				} catch {
					unverified = true;
				}
				if (unverified) rollbackEntries.push({ ...entry, beforeTree, beforeIndexTree, mode: "unverified" });
				throw error;
			}
			// Record the completed write before observing cancellation so rollback
			// also reverses the repository whose apply just finished.
			rollbackEntries.push({ ...entry, beforeTree, beforeIndexTree, mode: "applied" });
			assertOwner?.();
			throwIfAborted(signal);
		}
	} catch (error) {
		const appliedRepos = rollbackEntries.map(entry => entry.relativePath);
		const rollbackFailures: string[] = [];
		const rollbackUnverified: string[] = [];
		for (const entry of [...rollbackEntries].reverse()) {
			if (entry.mode === "unverified") {
				rollbackUnverified.push(entry.relativePath);
				continue;
			}
			let expectedPostimage: string;
			let touchedPaths: string[];
			let currentTree: string;
			let currentIndexTree: string;
			try {
				expectedPostimage =
					entry.expectedPostimage ??
					(await writeSyntheticTreeWithApply(entry.nestedDir, entry.beforeTree, [entry.combinedPatch]));
				touchedPaths =
					entry.touchedPaths ?? (await changedPathsBetween(entry.nestedDir, entry.beforeTree, expectedPostimage));
				if (touchedPaths.length === 0) {
					rollbackUnverified.push(entry.relativePath);
					continue;
				}
				currentTree = await captureRepoCurrentTreeWithApply(entry.nestedDir);
				if (!(await samePathsBetween(entry.nestedDir, expectedPostimage, currentTree, touchedPaths))) {
					// A concurrent writer changed a patch-touched path after our applied
					// mutation; reversing now could erase their state.
					rollbackUnverified.push(entry.relativePath);
					continue;
				}
				currentIndexTree = await captureRepoIndexTreeWithApply(entry.nestedDir);
				if (currentIndexTree !== entry.beforeIndexTree) {
					// Another process staged work after our worktree-only apply. The
					// composite tree can still match; preserve the staged state.
					rollbackUnverified.push(entry.relativePath);
					continue;
				}
			} catch {
				rollbackUnverified.push(entry.relativePath);
				continue;
			}
			try {
				await git.patch.applyText(entry.nestedDir, entry.combinedPatch, { reverse: true });
			} catch {
				rollbackFailures.push(entry.relativePath);
				continue;
			}
			try {
				const restoredTree = await captureRepoCurrentTreeWithApply(entry.nestedDir);
				const restoredIndexTree = await captureRepoIndexTreeWithApply(entry.nestedDir);
				if (
					restoredIndexTree !== entry.beforeIndexTree ||
					!(await samePathsBetween(entry.nestedDir, entry.beforeTree, restoredTree, touchedPaths))
				) {
					rollbackUnverified.push(entry.relativePath);
				}
			} catch {
				rollbackUnverified.push(entry.relativePath);
			}
		}
		const message = error instanceof Error ? error.message : String(error);
		const rollbackSegments: string[] = [];
		if (rollbackUnverified.length) {
			rollbackSegments.push(`rollback unverified for: ${rollbackUnverified.join(", ")}`);
		}
		if (rollbackFailures.length) {
			rollbackSegments.push(`rollback failed for: ${rollbackFailures.join(", ")}`);
		}
		const rollback = rollbackSegments.length
			? `; ${rollbackSegments.join("; ")}`
			: "; earlier nested patches were rolled back";
		throw new NestedPatchApplyError(`Nested repository patch application failed: ${message}${rollback}`, {
			appliedRepos,
			rollbackFailures: [...rollbackFailures, ...rollbackUnverified],
			rollbackUnverified,
		});
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Unified isolation lifecycle — picks the best backend via the PAL and
// returns the merged-view path together with the resolved kind.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * User-facing isolation mode names exposed by the `task.isolation.mode`
 * setting. Mapped to a backend-kind hint via {@link parseIsolationMode};
 * the PAL's `iso_resolve` then falls back through the kind order
 * whenever the hint isn't available on the current host.
 */
export type TaskIsolationMode =
	| "none"
	| "auto"
	| "apfs"
	| "btrfs"
	| "zfs"
	| "reflink"
	| "overlayfs"
	| "projfs"
	| "block-clone"
	| "rcopy"
	// Legacy values, accepted for back-compat with pre-PAL settings files.
	| "worktree"
	| "fuse-overlay"
	| "fuse-projfs";

/**
 * Translate a {@link TaskIsolationMode} string to an [`IsoBackendKind`]
 * the PAL can act on. `"none"` returns `null` (caller skips isolation
 * entirely); `"auto"` returns `undefined` (no hint — let the resolver
 * pick). Anything else returns the matching kind.
 */
export function parseIsolationMode(mode: TaskIsolationMode): IsoBackendKind | undefined {
	const { IsoBackendKind } = nativeWorktree();
	switch (mode) {
		case "none":
		case "auto":
			return undefined;
		case "apfs":
			return IsoBackendKind.Apfs;
		case "btrfs":
			return IsoBackendKind.Btrfs;
		case "zfs":
			return IsoBackendKind.Zfs;
		case "reflink":
			return IsoBackendKind.LinuxReflink;
		case "overlayfs":
		case "fuse-overlay":
			return IsoBackendKind.Overlayfs;
		case "projfs":
		case "fuse-projfs":
			return IsoBackendKind.Projfs;
		case "block-clone":
			return IsoBackendKind.WindowsBlockClone;
		case "rcopy":
		case "worktree":
			return IsoBackendKind.Rcopy;
	}
}

export interface IsolationHandle {
	/** Merged view materialised by the backend; pass this to the task. */
	mergedDir: string;
	/** Backend the PAL actually used. */
	backend: IsoBackendKind;
	/** True when the resolver downgraded from `preferred` to `backend`. */
	fellBack: boolean;
	/** Optional reason associated with `fellBack`. */
	fallbackReason: string | null;
}

/**
 * Materialise `merged` for a single task. `preferred` is a hint — when
 * its prerequisites are missing the PAL silently falls back, and the
 * caller learns about that through `IsolationHandle.fellBack` +
 * `fallbackReason`.
 */

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export async function ensureIsolation(
	baseCwd: string,
	id: string,
	preferred?: IsoBackendKind,
): Promise<IsolationHandle> {
	const repoRoot = await getRepoRoot(baseCwd);
	// Task ids are allocated inside one session, so `<id>-<repo hash>` is shared
	// by every fresh session's first task. Never remove that canonical directory.
	// Each attempt gets an exclusive sibling and only that sibling is removed.
	const canonicalBaseDir = getWorktreeDir(`${id}-${hashPath(repoRoot)}`);
	const baseDir = await allocateDisjointIsolationDir(canonicalBaseDir);
	const mergedDir = path.join(baseDir, "merged");
	const worktreeRoot = getWorktreesDir();
	const natives = nativeWorktree();

	const resolution = natives.isoResolve(preferred ?? null);
	const candidates = resolution.candidates.length > 0 ? resolution.candidates : [resolution.kind];
	let fallbackReason = resolution.reason ?? null;

	for (const candidate of candidates) {
		await removeIsolationDirectory(mergedDir, worktreeRoot);
		try {
			await natives.isoStart(candidate, repoRoot, mergedDir);
			return {
				mergedDir,
				backend: candidate,
				fellBack: candidate !== resolution.kind || resolution.fellBack,
				fallbackReason,
			};
		} catch (err) {
			await removeIsolationDirectory(mergedDir, worktreeRoot);
			const message = errorMessage(err);
			if (!natives.isoIsUnavailableError(message)) {
				throw err;
			}
			fallbackReason ??= message;
		}
	}

	throw new Error(fallbackReason ?? "No isolation backend is available.");
}

/** Tear down a handle returned by {@link ensureIsolation}. */
export async function cleanupIsolation(handle: IsolationHandle): Promise<void> {
	const worktreeRoot = getWorktreesDir();
	// Native isoStop removes `mergedDir` and follows symlinks. Refuse a
	// symlink that is already present before that call.
	const teardown = await assertIsolationTeardownTarget(handle.mergedDir, worktreeRoot);
	if (teardown === "skip") return;
	const natives = nativeWorktree();
	try {
		try {
			await natives.isoStop(handle.backend, handle.mergedDir);
		} catch (err) {
			logger.warn("isolation backend stop failed during cleanup", {
				backend: handle.backend,
				mergedDir: handle.mergedDir,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	} finally {
		await removeIsolationDirectory(handle.mergedDir, worktreeRoot);
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Branch-mode isolation
// ═══════════════════════════════════════════════════════════════════════════

export interface CommitToBranchResult {
	branchName?: string;
	commitSha?: string;
	nestedPatches: NestedRepoPatch[];
	/** Temporary worktree cleanup failed after the commit/branch effect; the returned coordinates remain valid. */
	cleanupFailure?: string;
}

/**
 * Remove only the exact branch ref this call created. A failed `branch.create`
 * never reaches this cleanup, and Git checks `createdRef` under its ref lock, so
 * a ref moved by another writer preserves both the ref and its commit.
 */
async function retireTaskBranch(
	repoRoot: string,
	branchRef: string,
	expected: string,
	assertOwner?: () => void,
	signal?: AbortSignal,
): Promise<boolean> {
	if ((await git.worktree.list(repoRoot, signal)).some(entry => entry.branch === branchRef)) return false;
	assertOwner?.();
	throwIfAborted(signal);
	if (!(await git.ref.tryDelete(repoRoot, branchRef, expected))) return false;
	// update-ref checks the OID but not linked HEADs. Compensate a checkout
	// that completed during deletion, never overwrite a concurrent publisher.
	try {
		if (!(await git.worktree.list(repoRoot)).some(entry => entry.branch === branchRef)) return true;
	} catch {
		/* Preserve the branch whenever checkout status is uncertain. */
	}
	await git.ref.update(repoRoot, branchRef, expected, "", { noDeref: true });
	return false;
}

/**
 * Remove the temporary branch worktree without discarding an already published
 * branch/commit result. Cleanup failures are returned as a separate diagnostic.
 */
async function cleanupBranchWorktree(repoRoot: string, tmpDir: string): Promise<string | undefined> {
	const failures: string[] = [];
	try {
		if (!(await git.worktree.tryRemove(repoRoot, tmpDir))) {
			failures.push("git worktree remove did not succeed");
		}
	} catch (err) {
		failures.push(`git worktree remove failed: ${errorMessage(err)}`);
	}
	try {
		await fs.rm(tmpDir, { recursive: true, force: true });
	} catch (err) {
		failures.push(`temporary worktree directory removal failed: ${errorMessage(err)}`);
	}
	return failures.length > 0 ? failures.join("; ") : undefined;
}

/**
 * Commit task-only changes to a new branch.
 * Only root repo changes go on the branch. Nested repo patches are returned
 * separately since the parent git can't track files inside gitlinks.
 */
export async function commitToBranch(
	isolationDir: string,
	baseline: WorktreeBaseline,
	taskId: string,
	description: string | undefined,
	commitMessage?: (diff: string) => Promise<string | null>,
	assertOwner?: () => void,
	signal?: AbortSignal,
): Promise<CommitToBranchResult | null> {
	const { rootPatch, nestedPatches } = await captureDeltaPatch(isolationDir, baseline);
	if (!rootPatch.trim() && nestedPatches.length === 0) return null;
	assertOwner?.();
	throwIfAborted(signal);

	const repoRoot = baseline.root.repoRoot;
	const branchName = `gjc/task/${taskId}`;
	const fallbackMessage = description || taskId;

	let commitSha: string | undefined;
	// Only create a branch if the root repo has changes
	if (rootPatch.trim()) {
		// Pin branch creation to the captured baseline HEAD, not the live
		// repository HEAD, so the delta patch applies to the tree it was
		// captured against. The branch is invisible until its final commit exists.
		const createdRef = baseline.root.headCommit.trim();
		if (!createdRef) {
			throw new Error(`Cannot create task branch ${branchName}: baseline HEAD commit is unavailable.`);
		}
		const tmpDir = path.join(os.tmpdir(), `gjc-branch-${Snowflake.next()}`);
		let cleanupFailure: string | undefined;
		try {
			assertOwner?.();
			throwIfAborted(signal);
			await git.worktree.add(repoRoot, tmpDir, createdRef, { detach: true, signal });
			assertOwner?.();
			throwIfAborted(signal);
			try {
				await git.patch.applyText(tmpDir, rootPatch, { assertOwner, signal });
			} catch (err) {
				if (err instanceof git.GitCommandError) {
					const stderr = err.result.stderr.slice(0, 2000);
					logger.error("commitToBranch: git apply failed", {
						taskId,
						exitCode: err.result.exitCode,
						stderr,
						patchSize: rootPatch.length,
						patchHead: rootPatch.slice(0, 500),
					});
					throw new Error(`git apply failed for task ${taskId}: ${stderr}`);
				}
				throw err;
			}
			assertOwner?.();
			throwIfAborted(signal);
			await git.stage.files(tmpDir);
			const msg = (commitMessage && (await commitMessage(rootPatch))) || fallbackMessage;
			assertOwner?.();
			throwIfAborted(signal);
			await git.commit(tmpDir, msg);
			const sha = await git.ref.resolve(tmpDir, "HEAD");
			if (!sha) throw new Error("Task commit unavailable");
			assertOwner?.();
			throwIfAborted(signal);
			await git.branch.create(repoRoot, branchName, sha, signal);
			commitSha = sha;
		} finally {
			cleanupFailure = await cleanupBranchWorktree(repoRoot, tmpDir);
			if (cleanupFailure) {
				logger.warn("commitToBranch: temporary branch worktree cleanup failed", {
					taskId,
					branchName: rootPatch.trim() ? branchName : undefined,
					commitSha,
					cleanupFailure,
				});
			}
		}
		return {
			branchName: rootPatch.trim() ? branchName : undefined,
			commitSha,
			nestedPatches,
			...(cleanupFailure ? { cleanupFailure } : {}),
		};
	}

	return { branchName: undefined, commitSha, nestedPatches };
}

export interface MergeBranchResult {
	merged: string[];
	failed: string[];
	conflict?: string;
	/** Stash entry left on the shared stack for manual recovery. */
	stashPreserved?: { oid: string; message: string };
	/** Failure restoring this call's stashed changes; reported even beside another conflict. */
	restoreConflict?: string;
	/** Actual restore result for this call's stash entry, when one was created. */
	stashRestore?: StashRestoreResult;
	/** Stash push could not be proven or exited abnormally; no cherry-pick ran and this identifies the entry. */
	stashUnverified?: StashUnverified;
}

/**
 * Cherry-pick task branch commits sequentially onto HEAD.
 * Each branch has a single commit that gets replayed cleanly.
 * Stops on first conflict and reports which branches succeeded.
 */
export async function mergeTaskBranches(
	repoRoot: string,
	branches: Array<{ branchName: string; taskId: string; description?: string; commitSha?: string }>,
	assertOwner?: () => void,
	signal?: AbortSignal,
): Promise<MergeBranchResult> {
	const merged: string[] = [];
	const failed: string[] = [];

	// Stash dirty working tree so cherry-pick can operate on a clean HEAD.
	// Without this, cherry-pick refuses to run when uncommitted changes exist.
	assertOwner?.();
	throwIfAborted(signal);
	const pushedStash =
		assertOwner || signal
			? await git.stash.push(repoRoot, "gjc-task-merge", { assertOwner, signal })
			: await git.stash.push(repoRoot, "gjc-task-merge");
	let stashEntry: StashEntry | undefined;
	if (pushedStash) {
		if ("reason" in pushedStash) {
			logger.warn("Stash push could not be verified; blocking task merge before any cherry-pick", {
				marker: pushedStash.marker,
				oid: pushedStash.oid,
				reason: pushedStash.reason,
			});
			const recovery = pushedStash.oid
				? `Recovery marker: ${pushedStash.marker}; stash OID: ${pushedStash.oid}`
				: `Recovery marker: ${pushedStash.marker}`;
			return {
				merged: [],
				failed: branches.map(branch => branch.branchName),
				conflict: `Stash push did not complete cleanly; no task branches were cherry-picked. ${recovery} (${pushedStash.reason}).`,
				stashUnverified: pushedStash,
			};
		}
		stashEntry = pushedStash;
	}

	let conflictResult: MergeBranchResult | undefined;
	let stashPreserved: { oid: string; message: string } | undefined;
	let restoreConflict: string | undefined;
	let stashRestore: StashRestoreResult | undefined;

	try {
		for (const { branchName, commitSha } of branches) {
			try {
				assertOwner?.();
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				conflictResult = {
					merged,
					failed: branches.slice(merged.length).map(branch => branch.branchName),
					conflict:
						merged.length > 0
							? `Ownership lost after partial merge: ${detail}`
							: `Ownership lost before merge: ${detail}`,
				};
				break;
			}
			if (signal?.aborted) {
				conflictResult = {
					merged,
					failed: branches.slice(merged.length).map(branch => branch.branchName),
					conflict: merged.length > 0 ? "Operation aborted after partial merge" : "Operation aborted before merge",
				};
				break;
			}
			try {
				await git.cherryPick(repoRoot, commitSha ?? branchName);
			} catch (err) {
				try {
					await git.cherryPick.abort(repoRoot);
				} catch {
					/* no state to abort */
				}
				const stderr =
					err instanceof git.GitCommandError
						? err.result.stderr.trim()
						: err instanceof Error
							? err.message
							: String(err);
				failed.push(branchName);
				conflictResult = {
					merged,
					failed: [...failed, ...branches.slice(merged.length + failed.length).map(b => b.branchName)],
					conflict: `${branchName}: ${stderr}`,
				};
				break;
			}

			merged.push(branchName);
		}
	} finally {
		if (stashEntry) {
			try {
				const restored = await git.stash.restoreOwned(repoRoot, stashEntry, { index: true });
				stashRestore = restored;
				if (restored.preserved) {
					stashPreserved = restored.preserved;
					if (restored.cleanupFailure) {
						logger.warn("Restored task stash but cleanup did not confirm removal; do not re-apply", {
							stashOid: restored.preserved.oid,
							message: restored.preserved.message,
							cleanupFailure: restored.cleanupFailure,
						});
					} else {
						logger.warn("Preserved task stash after merge; exclusive stack ownership not proven", {
							stashOid: restored.preserved.oid,
							message: restored.preserved.message,
						});
					}
				}
			} catch (err) {
				// Restore conflicts mean the replayed changes clash with the user's
				// uncommitted edits. Report them separately from branch application:
				// cherry-picked commits stay in `merged` and never become `failed`.
				// Only append to an existing partial-merge cancellation/conflict.
				const detail =
					err instanceof git.GitCommandError
						? err.result.stderr.trim() || err.message
						: err instanceof Error
							? err.message
							: String(err);
				restoreConflict = `stash restore: restoration was not confirmed (${detail}). Changes may be partially applied. Inspect \`git status\`, the index, and stash ${stashEntry.oid} before resolving conflicts. Do not blindly re-apply the stash.`;
				stashPreserved = { oid: stashEntry.oid, message: stashEntry.message };
				stashRestore = {
					applied: false,
					dropped: false,
					preserved: { oid: stashEntry.oid, message: stashEntry.message },
				};
				logger.warn("Failed to restore stashed changes after task merge; stash entry preserved", {
					error: detail,
					stashOid: stashEntry?.oid,
				});
				if (conflictResult) {
					conflictResult.conflict = conflictResult.conflict
						? `${conflictResult.conflict}\n${restoreConflict}`
						: restoreConflict;
				}
			}
		}
	}

	const result: MergeBranchResult = conflictResult ?? { merged, failed };
	if (restoreConflict) result.restoreConflict = restoreConflict;
	if (stashPreserved) result.stashPreserved = stashPreserved;
	if (stashRestore) result.stashRestore = stashRestore;
	return result;
}

export interface TaskBranchCleanupResult {
	/** Branch refs removed by this cleanup call. */
	removed: string[];
	/** Branch refs left in place, with the reason cleanup did not remove them. */
	preserved: Array<{ branchName: string; reason: string }>;
}

/**
 * Clean up temporary task branches. A branch is deleted only while its ref
 * still points at the commit this process produced; refs for branches created
 * elsewhere or moved by another writer are preserved for manual recovery.
 * Cancellation or ownership loss stops further deletion and reports only the
 * remaining refs instead of throwing away a completed cleanup report.
 */
export async function cleanupTaskBranches(
	repoRoot: string,
	branches: readonly { branchName: string; commitSha?: string }[],
	assertOwner?: () => void,
	signal?: AbortSignal,
): Promise<TaskBranchCleanupResult> {
	const removed: string[] = [];
	const preserved: Array<{ branchName: string; reason: string }> = [];
	let stopReason: string | undefined;
	for (const { branchName: branch, commitSha: expectedRef } of branches) {
		if (stopReason) {
			preserved.push({ branchName: branch, reason: stopReason });
			continue;
		}
		if (!expectedRef) {
			logger.warn("cleanupTaskBranches: preserving branch without recorded ownership", {
				branch,
				repoRoot,
			});
			preserved.push({ branchName: branch, reason: "commit ownership was not recorded" });
			continue;
		}
		const branchRef = `refs/heads/${branch}`;
		try {
			assertOwner?.();
			throwIfAborted(signal);
			const deleted = await retireTaskBranch(repoRoot, branchRef, expectedRef, assertOwner, signal);
			if (!deleted) {
				logger.warn("cleanupTaskBranches: branch ref moved; preserving for manual recovery", {
					branch,
					expectedRef,
				});
				preserved.push({ branchName: branch, reason: "branch ref moved or is checked out" });
			} else {
				removed.push(branch);
			}
		} catch (err) {
			const rawReason = err instanceof Error ? err.message : String(err);
			const reason = safeBranchCleanupReason(err);
			logger.warn("cleanupTaskBranches: failed to conditionally delete branch ref; preserving", {
				branch,
				expectedRef,
				reason: rawReason,
			});
			preserved.push({ branchName: branch, reason });
			// Stop mutating refs once authority or cancellation has changed; mark
			// every later branch as a remaining ref in the cleanup report.
			try {
				assertOwner?.();
				throwIfAborted(signal);
			} catch (authorityErr) {
				stopReason = safeBranchCleanupReason(authorityErr);
			}
		}
	}
	return { removed, preserved };
}
