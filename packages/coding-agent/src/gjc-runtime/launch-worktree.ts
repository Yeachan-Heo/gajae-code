import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { exactUnlink as exactUnlinkFn, NativeExactFileIdentity } from "@gajae-code/natives";
import { canonicalEnvKey, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { processStartTime } from "../config/file-lock";
import { processIncarnation } from "../sdk/broker/process-incarnation";
import { shortenPath } from "../utils/shorten-path";

interface LaunchWorktreeNativeBindings {
	exactUnlink: typeof exactUnlinkFn;
}

let launchWorktreeNativeBindingsCache: LaunchWorktreeNativeBindings | undefined;

function getLaunchWorktreeNativeBindings(): LaunchWorktreeNativeBindings {
	if (!launchWorktreeNativeBindingsCache) {
		launchWorktreeNativeBindingsCache = require("@gajae-code/natives") as LaunchWorktreeNativeBindings;
	}
	return launchWorktreeNativeBindingsCache;
}

export type GjcLaunchWorktreeMode =
	| { enabled: false }
	| { enabled: true; detached: true; name: null }
	| { enabled: true; detached: false; name: string };

export interface ParsedLaunchWorktreeMode {
	mode: GjcLaunchWorktreeMode;
	remainingArgs: string[];
}

export interface GjcLaunchWorktreePlan {
	enabled: true;
	repoRoot: string;
	worktreePath: string;
	detached: boolean;
	baseRef: string;
	branchName: string | null;
	/** Claim-specific proof persisted before preparation and written into a created worktree. */
	ownershipProof?: string;
}

export interface GjcLaunchWorktreeResult extends GjcLaunchWorktreePlan {
	created: boolean;
	reused: boolean;
	createdBranch: boolean;
	dirty?: boolean;
}
export interface LaunchWorktreeAbortOptions {
	signal?: AbortSignal;
	deadlineAt?: number;
	now?: () => number;
	/**
	 * Neutralize configured smudge/process/clean Git filter drivers during this operation.
	 * Model-triggered preparation opts in; user-started launches keep normal filters.
	 */
	suppressGitFilters?: boolean;
}

interface WorktreeGitPolicy {
	readonly suppressFilters: boolean;
}

const NORMAL_WORKTREE_GIT_POLICY: WorktreeGitPolicy = { suppressFilters: false };
const SUPPRESSED_WORKTREE_GIT_POLICY: WorktreeGitPolicy = { suppressFilters: true };

function worktreeGitPolicy(options?: LaunchWorktreeAbortOptions): WorktreeGitPolicy {
	return options?.suppressGitFilters ? SUPPRESSED_WORKTREE_GIT_POLICY : NORMAL_WORKTREE_GIT_POLICY;
}

export class LaunchWorktreeRefusal extends Error {}

export class WorktreePreparationTimeoutError extends Error {
	readonly code = "worktree_preparation_timeout";
	constructor(message = "Worktree preparation exceeded its deadline before the session host was spawned.") {
		super(message);
		this.name = "WorktreePreparationTimeoutError";
	}
}

export class DependencyPreparationTimeoutError extends Error {
	readonly code = "dependency_preparation_timeout";
	constructor(message = "Dependency preparation exceeded its deadline before the session host was spawned.") {
		super(message);
		this.name = "DependencyPreparationTimeoutError";
	}
}

interface GitWorktreeEntry {
	path: string;
	head: string;
	branchRef: string | null;
	detached: boolean;
}

const BRANCH_IN_USE_PATTERN = /already checked out|already used by worktree|is already checked out/i;

function throwIfAborted(options: LaunchWorktreeAbortOptions | undefined, timeout: Error): void {
	if (options?.signal?.aborted) throw timeout;
	if (options?.deadlineAt !== undefined && (options.now ?? Date.now)() >= options.deadlineAt) throw timeout;
}

function sanitizeWorktreeDiagnostic(value: string): string {
	return value
		.replace(/([?&](?:token|secret|password|key|api[_-]?key)=[^\s&]*)/giu, "[redacted-query]")
		.replace(
			/(^|[^\p{L}\p{N}_-])[\p{L}\p{N}_-]*(?:token|secret|password|api[_-]?key|key|credential|auth)\s*[=:]\s*[^\s,;]+/giu,
			"$1[redacted-secret]",
		)
		.replace(/\b(?:https?|wss?):\/\/[^\s]+/giu, "[redacted-url]")
		.slice(0, 512);
}

async function spawnProcessGroup(
	command: string[],
	cwd: string,
	options: LaunchWorktreeAbortOptions | undefined,
	timeout: Error,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	throwIfAborted(options, timeout);
	const [file, ...args] = command;
	if (!file) throw timeout;
	const proc = Bun.spawn([file, ...args], {
		env: projectSafeSpawnEnv(),
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
		// Windows has no POSIX process-group kill: parent-only proc.kill() is the
		// documented seam. Leftover classify still runs after wait on both OS.
		detached: process.platform !== "win32",
		...(process.platform === "win32" ? { windowsHide: true } : {}),
	});
	const killGroup = (): void => {
		try {
			if (process.platform === "win32") proc.kill();
			else if (proc.pid) process.kill(-proc.pid, "SIGKILL");
			else proc.kill();
		} catch {
			try {
				proc.kill();
			} catch {
				// already gone
			}
		}
	};
	const onAbort = (): void => {
		killGroup();
	};
	options?.signal?.addEventListener("abort", onAbort, { once: true });
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	if (options?.deadlineAt !== undefined) {
		const remaining = options.deadlineAt - (options.now ?? Date.now)();
		if (remaining <= 0) {
			killGroup();
			options?.signal?.removeEventListener("abort", onAbort);
			await proc.exited.catch(() => undefined);
			throw timeout;
		}
		deadlineTimer = setTimeout(() => {
			killGroup();
		}, remaining);
	}
	try {
		const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([
			new Response(proc.stdout).arrayBuffer(),
			new Response(proc.stderr).arrayBuffer(),
			proc.exited,
		]);
		throwIfAborted(options, timeout);
		return {
			stdout: new TextDecoder().decode(stdoutBytes),
			stderr: new TextDecoder().decode(stderrBytes),
			exitCode: exitCode ?? 1,
		};
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		options?.signal?.removeEventListener("abort", onAbort);
	}
}

/** Worktree preparation must never run repository hooks or configured filter commands. */
const GIT_PREPARATION_POLICY_BASE_ARGS = ["-c", "core.hooksPath=", "-c", "core.fsmonitor=false"] as const;

/**
 * A Git configuration policy for worktree preparation. Model-triggered preparation opts into
 * filter suppression because checkout evaluates `.gitattributes` filter drivers from effective
 * Git config in the Broker's OS-user context; user-started launches keep the configured filters.
 */
function worktreeGitPolicyArgs(cwd: string, policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): string[] {
	const args: string[] = [...GIT_PREPARATION_POLICY_BASE_ARGS];
	if (!policy.suppressFilters) return args;
	const result = Bun.spawnSync(
		[
			"git",
			...GIT_PREPARATION_POLICY_BASE_ARGS,
			"config",
			"--includes",
			"--name-only",
			"--get-regexp",
			"^filter\\..*\\.(smudge|process|clean|required)$",
		],
		{
			env: projectSafeSpawnEnv(),
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	if (result.exitCode === 1) return args;
	if (result.exitCode !== 0) {
		const stderr = sanitizeWorktreeDiagnostic(result.stderr.toString().trim());
		throw new Error(stderr || "Unable to inspect Git filter configuration for worktree preparation.");
	}
	const drivers = new Set<string>();
	for (const line of result.stdout.toString().split(/\r?\n/)) {
		const match = /^filter\.(.+)\.(?:smudge|process|clean|required)$/iu.exec(line.trim());
		if (match?.[1]) drivers.add(match[1]);
	}
	for (const driver of drivers) {
		args.push(
			"-c",
			`filter.${driver}.smudge=`,
			"-c",
			`filter.${driver}.process=`,
			"-c",
			`filter.${driver}.clean=`,
			"-c",
			`filter.${driver}.required=false`,
		);
	}
	return args;
}

function runGit(cwd: string, args: string[], policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): string {
	const result = Bun.spawnSync(["git", ...worktreeGitPolicyArgs(cwd, policy), ...args], {
		env: projectSafeSpawnEnv(),
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode === 0) return result.stdout.toString().trim();
	const stderr = sanitizeWorktreeDiagnostic(result.stderr.toString().trim());
	throw new Error(stderr || `git ${args.join(" ")} failed`);
}

function tryRunGit(cwd: string, args: string[], policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): string | null {
	try {
		const result = Bun.spawnSync(["git", ...worktreeGitPolicyArgs(cwd, policy), ...args], {
			env: projectSafeSpawnEnv(),
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		});
		return result.exitCode === 0 ? result.stdout.toString().trim() : null;
	} catch {
		return null;
	}
}

// Keep the directory component comfortably inside the common 255-byte filename
// limit even after sibling lock, owner, and quarantine files add fixed prefixes
// and suffixes (up to ~60 bytes).
const MAX_WORKTREE_SLUG_BYTES = 192;
const WORKTREE_SLUG_DIGEST_CHARS = 8;
const MAX_WORKTREE_SLUG_PREFIX_CHARS = MAX_WORKTREE_SLUG_BYTES - 1 - WORKTREE_SLUG_DIGEST_CHARS;

function sanitizePathToken(value: string): string {
	const readable = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	const prefix = (readable || "default").slice(0, MAX_WORKTREE_SLUG_PREFIX_CHARS).replace(/-+$/g, "") || "default";
	const digest = crypto.createHash("sha256").update(value).digest("hex").slice(0, WORKTREE_SLUG_DIGEST_CHARS);
	return `${prefix}-${digest}`;
}

/**
 * Environment override for the directory that holds a repository's launch worktrees.
 *
 * The bucket is otherwise derived entirely from the repository path, so a machine that
 * already keeps worktrees somewhere else — a dedicated volume, or a pre-existing
 * `<repo>.worktrees` convention — has no way to say so and accumulates a second bucket
 * beside the first.
 */
const WORKTREE_BUCKET_ENV = "GJC_WORKTREE_DIR";
/** Captured when this module loads, before a later `chdir` or dotenv delete. */
const startupWorktreeBucketSnapshot = projectEnvSnapshot();
/**
 * Expands to the repository directory name.
 *
 * A single exported value therefore stays repo-scoped across every checkout, which is
 * what keeps two repositories that share a branch name from resolving to one worktree.
 */
const REPO_NAME_PLACEHOLDER = "{repo}";
const DEFAULT_WORKTREE_BUCKET = `${REPO_NAME_PLACEHOLDER}/.worktrees`;

function expandHomePrefix(value: string, home: string, pathApi: typeof path.posix): string {
	if (value === "~") return home;
	return value.startsWith(`~${pathApi.sep}`) || value.startsWith("~/") ? pathApi.join(home, value.slice(2)) : value;
}

/**
 * Pure core of {@link resolveWorktreeBucket}, exported for tests.
 *
 * Injecting the home directory and path implementation lets tests exercise
 * Windows drive/UNC/separator semantics (`path.win32`) on any host.
 */
export function resolveWorktreeBucketForPath(
	repoRoot: string,
	envValue: string | undefined,
	home: string,
	pathApi: typeof path.posix,
): string {
	const configured = envValue?.trim();
	const template = expandHomePrefix(configured || DEFAULT_WORKTREE_BUCKET, home, pathApi);
	return pathApi.resolve(
		pathApi.dirname(repoRoot),
		// Function replacer so a `$` in the repository directory name is kept verbatim.
		template.replaceAll(REPO_NAME_PLACEHOLDER, () => pathApi.basename(repoRoot)),
	);
}

/**
 * Operator override only. Bun has already copied the project dotenv into the
 * environment, so a value that matches `projectEnvSnapshot` — a static hit or
 * a dynamic declaration — must not select the bucket. An operator value the
 * project does not declare is kept.
 */
function trustedWorktreeBucketEnv(env: NodeJS.ProcessEnv): string | undefined {
	const raw = env[WORKTREE_BUCKET_ENV];
	if (!raw) return undefined;
	const snapshot = startupWorktreeBucketSnapshot;
	const key = canonicalEnvKey(WORKTREE_BUCKET_ENV);
	const declared = snapshot.values[key];
	const trimmed = raw.trim();
	if (declared !== undefined && (snapshot.dynamic.has(key) || declared === raw || declared === trimmed)) {
		return undefined;
	}
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Directory that holds this repository's launch worktrees.
 *
 * A relative override resolves against the repository's parent directory. The default
 * `{repo}/.worktrees` template places managed worktrees inside the repository, while
 * `{repo}.worktrees` adopts an existing sibling bucket. An absolute override is used verbatim.
 * A project dotenv value is ignored; an operator value the project does not declare is kept.
 */
function resolveWorktreeBucket(repoRoot: string): string {
	return resolveWorktreeBucketForPath(repoRoot, trustedWorktreeBucketEnv(process.env), os.homedir(), path);
}

function throwIfBucketRealpathEscapesRepository(repoRoot: string, bucketPath: string): void {
	let realBucket: string;
	try {
		realBucket = fs.realpathSync(bucketPath);
	} catch (error) {
		// A missing bucket is created later. A dangling link is classified by inspectBucketDir.
		if (fileSystemErrorCode(error) === "ENOENT") return;
		throw error;
	}
	const relativeReal = path.relative(fs.realpathSync(repoRoot), realBucket);
	if (relativeReal.startsWith(`..${path.sep}`) || relativeReal === ".." || path.isAbsolute(relativeReal)) {
		throw new Error(
			[
				"worktree_bucket_escapes_repository",
				"The GJC launch worktree bucket resolves outside the repository.",
				`Path: ${formatBucketPath(bucketPath)}`,
				"Safe remediation: replace the path with a real directory inside the repository, or set GJC_WORKTREE_DIR to a directory outside the repository. GJC did not create a worktree.",
			].join("\n"),
		);
	}
}

function ensureRepositoryBucketIgnored(repoRoot: string, bucketPath: string): void {
	const relativeBucket = path.relative(repoRoot, bucketPath);
	// Lexical paths outside the repo are the operator override and stay allowed.
	if (relativeBucket.startsWith(`..${path.sep}`) || relativeBucket === ".." || path.isAbsolute(relativeBucket)) return;
	// git check-ignore accepts a gitignored symlink without looking at its target.
	throwIfBucketRealpathEscapesRepository(repoRoot, bucketPath);
	const ignoreProbe = path.join(relativeBucket, ".gjc-worktree-probe");
	for (const candidate of [relativeBucket, ignoreProbe]) {
		const result = Bun.spawnSync(["git", "check-ignore", "--quiet", "--", candidate], {
			env: projectSafeSpawnEnv(),
			cwd: repoRoot,
			stdout: "ignore",
			stderr: "pipe",
		});
		if (result.exitCode === 0) return;
		if (result.exitCode === 1) continue;
		const stderr = sanitizeWorktreeDiagnostic(result.stderr.toString().trim());
		throw new Error(stderr || `git check-ignore failed (exit ${result.exitCode})`);
	}
	throw new LaunchWorktreeRefusal(
		[
			"worktree_bucket_not_ignored",
			"The GJC launch worktree bucket is inside the repository but is not ignored by Git.",
			`Path: ${formatBucketPath(bucketPath)}`,
			`Safe remediation: add /${relativeBucket.replaceAll(path.sep, "/")} to ${path.join(repoRoot, ".gitignore")}, then relaunch.`,
		].join("\n"),
	);
}

function resolveSourceBranchSlug(repoRoot: string, baseRef: string): string {
	const branch = tryRunGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	if (branch) return sanitizePathToken(branch);
	return `head-${baseRef.slice(0, 12)}`;
}

function branchExists(repoRoot: string, branchName: string): boolean {
	const result = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
		env: projectSafeSpawnEnv(),
		cwd: repoRoot,
		stdout: "ignore",
		stderr: "ignore",
	});
	return result.exitCode === 0;
}

function validateBranchName(repoRoot: string, branchName: string): void {
	const result = Bun.spawnSync(["git", "check-ref-format", "--branch", branchName], {
		env: projectSafeSpawnEnv(),
		cwd: repoRoot,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode === 0) return;
	const stderr = result.stderr.toString().trim();
	throw new Error(stderr || `invalid_worktree_branch:${branchName}`);
}

function listWorktrees(repoRoot: string, policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): GitWorktreeEntry[] {
	const raw = runGit(repoRoot, ["worktree", "list", "--porcelain"], policy);
	if (!raw) return [];
	return raw
		.split(/\n\n+/)
		.map(chunk => chunk.trim())
		.filter(Boolean)
		.flatMap(chunk => {
			const lines = chunk
				.split(/\r?\n/)
				.map(line => line.trim())
				.filter(Boolean);
			const worktreeLine = lines.find(line => line.startsWith("worktree "));
			const headLine = lines.find(line => line.startsWith("HEAD "));
			const branchLine = lines.find(line => line.startsWith("branch "));
			if (!worktreeLine || !headLine) return [];
			return [
				{
					path: path.resolve(worktreeLine.slice("worktree ".length)),
					head: headLine.slice("HEAD ".length).trim(),
					branchRef: branchLine ? branchLine.slice("branch ".length).trim() : null,
					detached: lines.includes("detached") || !branchLine,
				},
			];
		});
}

function comparableWorktreePath(worktreePath: string): string {
	const resolved = path.resolve(worktreePath);
	try {
		return fs.realpathSync(resolved);
	} catch {
		try {
			return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
		} catch {
			return resolved;
		}
	}
}

function findWorktreeByPath(entries: GitWorktreeEntry[], worktreePath: string): GitWorktreeEntry | null {
	const resolved = comparableWorktreePath(worktreePath);
	return entries.find(entry => comparableWorktreePath(entry.path) === resolved) ?? null;
}

function describeWorktreeEntry(entry: GitWorktreeEntry): string {
	return entry.detached ? `detached HEAD ${entry.head}` : (entry.branchRef ?? `HEAD ${entry.head}`);
}

function formatWorktreeTargetMismatch(plan: GjcLaunchWorktreePlan, existing: GitWorktreeEntry): string {
	const expected = plan.detached ? `detached HEAD ${plan.baseRef}` : `branch refs/heads/${plan.branchName ?? ""}`;
	return [
		`worktree_target_mismatch:${plan.worktreePath}`,
		`GJC launch worktree target is already registered for ${describeWorktreeEntry(existing)}, but this launch expects ${expected}.`,
		`Path: ${plan.worktreePath}`,
		"Refusing to delete or reuse the conflicting worktree automatically. Safe remediation: inspect the path, commit/stash any work, then remove or prune the stale worktree with git worktree remove <path> when it is no longer needed, or choose a different --worktree name.",
	].join("\n");
}

function hasBranchInUse(entries: GitWorktreeEntry[], branchName: string, worktreePath: string): boolean {
	const expectedRef = `refs/heads/${branchName}`;
	const resolvedPath = path.resolve(worktreePath);
	return entries.some(entry => entry.branchRef === expectedRef && path.resolve(entry.path) !== resolvedPath);
}

function fileSystemErrorCode(error: unknown): string | null {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: null;
}

function formatBucketPath(bucketPath: string): string {
	return JSON.stringify(shortenPath(bucketPath));
}

function brokenBucketSymlinkError(bucketPath: string): Error {
	return new Error(
		[
			"worktree_bucket_broken_symlink",
			"The GJC launch worktree bucket is a symbolic link whose target cannot be resolved; it may be unmounted or offloaded cold storage.",
			`Path: ${formatBucketPath(bucketPath)}`,
			"Safe remediation: restore or remount the link target, or inspect and remove the dangling link with platform-appropriate filesystem tools, then relaunch. GJC did not delete or replace the entry.",
		].join("\n"),
	);
}

function bucketNotDirectoryError(bucketPath: string, symlinkTarget = false): Error {
	return new Error(
		[
			"worktree_bucket_not_directory",
			symlinkTarget
				? "The GJC launch worktree bucket is a symbolic link whose target is not a directory."
				: "The GJC launch worktree bucket path exists but is not a directory.",
			`Path: ${formatBucketPath(bucketPath)}`,
			"Safe remediation: inspect the obstructing entry and move or remove it with platform-appropriate filesystem tools, then relaunch. GJC did not delete or replace the entry.",
		].join("\n"),
	);
}

function inspectBucketDir(bucketPath: string): "missing" | "usable" {
	let entry: fs.Stats;
	try {
		entry = fs.lstatSync(bucketPath);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return "missing";
		throw new Error(
			[
				"worktree_bucket_inspection_failed",
				`GJC could not inspect the launch worktree bucket${fileSystemErrorCode(error) ? ` (${fileSystemErrorCode(error)})` : ""}.`,
				`Path: ${formatBucketPath(bucketPath)}`,
				"Safe remediation: verify that the bucket parent is accessible, then relaunch. GJC did not modify the entry.",
			].join("\n"),
		);
	}
	if (entry.isDirectory()) return "usable";
	if (!entry.isSymbolicLink()) throw bucketNotDirectoryError(bucketPath);

	let target: fs.Stats;
	try {
		target = fs.statSync(bucketPath);
	} catch (error) {
		const code = fileSystemErrorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") throw brokenBucketSymlinkError(bucketPath);
		throw new Error(
			[
				"worktree_bucket_target_inspection_failed",
				`GJC could not inspect the launch worktree bucket link target${code ? ` (${code})` : ""}.`,
				`Path: ${formatBucketPath(bucketPath)}`,
				"Safe remediation: verify that the link target is accessible, then relaunch. GJC did not modify the link.",
			].join("\n"),
		);
	}
	if (target.isDirectory()) return "usable";
	throw bucketNotDirectoryError(bucketPath, true);
}

function ensureBucketDirUsable(bucketPath: string): void {
	inspectBucketDir(bucketPath);
	try {
		fs.mkdirSync(bucketPath, { recursive: true });
	} catch (error) {
		// The entry can change between lstat/stat and mkdir. Re-inspect so a
		// racing broken link or non-directory is still reported actionably.
		inspectBucketDir(bucketPath);
		const code = fileSystemErrorCode(error);
		throw new Error(
			[
				"worktree_bucket_create_failed",
				`GJC could not create or reuse the launch worktree bucket${code ? ` (${code})` : ""}.`,
				`Path: ${formatBucketPath(bucketPath)}`,
				"Safe remediation: verify parent permissions and bucket accessibility, then relaunch. GJC did not delete or replace any entry.",
			].join("\n"),
		);
	}
	if (inspectBucketDir(bucketPath) === "missing") {
		throw new Error(
			[
				"worktree_bucket_changed_during_preflight",
				"The GJC launch worktree bucket disappeared while launch was preparing it.",
				`Path: ${formatBucketPath(bucketPath)}`,
				"Safe remediation: stabilize the bucket mount or parent directory, then relaunch. GJC did not delete or replace any entry.",
			].join("\n"),
		);
	}
}

function pruneStaleWorktreePath(repoRoot: string, policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): void {
	runGit(repoRoot, ["worktree", "prune"], policy);
}

function readWorktreeEntryFromPath(
	repoRoot: string,
	worktreePath: string,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): GitWorktreeEntry | null {
	if (!fs.existsSync(worktreePath)) return null;
	if (!fs.existsSync(path.join(worktreePath, ".git"))) return null;
	const repoCommonDir = tryRunGit(repoRoot, ["rev-parse", "--git-common-dir"], policy);
	const worktreeCommonDir = tryRunGit(worktreePath, ["rev-parse", "--git-common-dir"], policy);
	if (!repoCommonDir || !worktreeCommonDir) return null;
	if (path.resolve(repoRoot, repoCommonDir) !== path.resolve(worktreePath, worktreeCommonDir)) return null;
	const head = tryRunGit(worktreePath, ["rev-parse", "HEAD"], policy);
	if (!head) return null;
	const branchRef = tryRunGit(worktreePath, ["symbolic-ref", "-q", "HEAD"], policy);
	return { path: path.resolve(worktreePath), head, branchRef, detached: !branchRef };
}

function resolveCanonicalRepoRoot(cwd: string): string {
	const repoRoot = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	const commonDir = tryRunGit(repoRoot, ["rev-parse", "--git-common-dir"]);
	if (!commonDir) return repoRoot;
	const resolvedCommonDir = path.resolve(repoRoot, commonDir);
	if (path.basename(resolvedCommonDir) !== ".git") return repoRoot;
	const ownerRoot = path.dirname(resolvedCommonDir);
	if (tryRunGit(ownerRoot, ["rev-parse", "--is-inside-work-tree"]) !== "true") return repoRoot;
	return ownerRoot;
}

function isWorktreeDirty(worktreePath: string, policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): boolean {
	return runGit(worktreePath, ["status", "--porcelain"], policy).length > 0;
}

/** Porcelain status is clean when the only unique state is commits on this detached HEAD. */
function isCommitAncestor(cwd: string, ancestor: string, descendant: string): boolean {
	const result = Bun.spawnSync(["git", "merge-base", "--is-ancestor", ancestor, descendant], {
		env: projectSafeSpawnEnv(),
		cwd,
		stdout: "ignore",
		stderr: "pipe",
	});
	if (result.exitCode === 0) return true;
	if (result.exitCode === 1) return false;
	const stderr = sanitizeWorktreeDiagnostic(result.stderr.toString().trim());
	throw new Error(stderr || "git merge-base --is-ancestor failed");
}

function formatWorktreeDiverged(worktreePath: string, existingHead: string, baseRef: string): string {
	return [
		`worktree_diverged:${worktreePath}`,
		`GJC refused to move detached launch worktree ${existingHead} onto ${baseRef} because that commit is not an ancestor of the source HEAD.`,
		`Path: ${worktreePath}`,
		"Checking out the source HEAD would drop that commit from this worktree. Safe remediation: create a branch at HEAD so the commit stays reachable (git branch <name>), then retarget or remove the worktree yourself if a later launch should reuse this path. GJC did not change HEAD.",
	].join("\n");
}

function reuseDetachedLaunchHead(
	plan: GjcLaunchWorktreePlan,
	existingHead: string,
	dirty: boolean,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): void {
	if (dirty) throw new Error(`worktree_dirty:${plan.worktreePath}`);
	if (!isCommitAncestor(plan.worktreePath, existingHead, plan.baseRef)) {
		throw new Error(formatWorktreeDiverged(plan.worktreePath, existingHead, plan.baseRef));
	}
	runGit(plan.worktreePath, ["checkout", "--detach", plan.baseRef], policy);
}

function resolveOptionalWorktreeName(args: string[], index: number): { name: string | null; nextIndex: number } {
	const next = args[index + 1];
	if (!next) return { name: null, nextIndex: index };
	if (next === "--" || next.startsWith("-")) return { name: null, nextIndex: index };
	// A bare --worktree is the detached selector. Only consume the following
	// positional token as a branch name when it is a valid ref; otherwise it is
	// the launch prompt and must remain in the forwarded arguments.
	const trimmed = next.trim();
	if (!trimmed || /\s/.test(trimmed)) return { name: null, nextIndex: index };
	const valid =
		Bun.spawnSync(["git", "check-ref-format", "--branch", trimmed], {
			env: projectSafeSpawnEnv(),
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0;
	return valid ? { name: trimmed, nextIndex: index + 1 } : { name: null, nextIndex: index };
}

export function parseLaunchWorktreeMode(args: string[]): ParsedLaunchWorktreeMode {
	let mode: GjcLaunchWorktreeMode = { enabled: false };
	const remainingArgs: string[] = [];

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") {
			remainingArgs.push(...args.slice(index));
			break;
		}
		if (arg === "--worktree" || arg === "-w") {
			const parsed = resolveOptionalWorktreeName(args, index);
			mode = parsed.name
				? { enabled: true, detached: false, name: parsed.name }
				: { enabled: true, detached: true, name: null };
			index = parsed.nextIndex;
			continue;
		}
		if (arg.startsWith("--worktree=")) {
			const name = arg.slice("--worktree=".length).trim();
			mode = name ? { enabled: true, detached: false, name } : { enabled: true, detached: true, name: null };
			continue;
		}
		if (arg.startsWith("-w=") || (arg.startsWith("-w") && arg.length > 2)) {
			const name = arg.startsWith("-w=") ? arg.slice("-w=".length).trim() : arg.slice(2).trim();
			mode = name ? { enabled: true, detached: false, name } : { enabled: true, detached: true, name: null };
			continue;
		}
		remainingArgs.push(arg);
	}

	return { mode, remainingArgs };
}

export function planLaunchWorktree(
	cwd: string,
	mode: GjcLaunchWorktreeMode,
): GjcLaunchWorktreePlan | { enabled: false } {
	if (!mode.enabled) return { enabled: false };
	const repoRoot = resolveCanonicalRepoRoot(cwd);
	const baseRef = runGit(repoRoot, ["rev-parse", "HEAD"]);
	const branchName = mode.detached ? null : mode.name;
	if (branchName) validateBranchName(repoRoot, branchName);
	const worktreeSlug = mode.detached ? resolveSourceBranchSlug(repoRoot, baseRef) : sanitizePathToken(mode.name);
	const worktreePath = path.join(resolveWorktreeBucket(repoRoot), worktreeSlug);
	if (path.resolve(worktreePath) === path.resolve(repoRoot)) throw new Error(`worktree_path_conflict:${worktreePath}`);
	return { enabled: true, repoRoot, worktreePath, detached: mode.detached, baseRef, branchName };
}

/**
 * Config subdirectory a launcher (e.g. paseo, #5570) may seed into the worktree target
 * before handing the path to gjc. `git worktree add` refuses any non-empty target, so
 * this artifact is evacuated and restored around the add rather than treated as a conflict.
 */
const PRE_WORKTREE_GJC_DIR = ".gjc";

/**
 * Assert that `target` resolves to a location contained within `parent`.
 *
 * Both paths are resolved through {@link fs.realpathSync} so a symlink anywhere along the
 * chain cannot smuggle a write outside the worktree bucket. Throws `worktree_path_conflict`
 * when the resolved target escapes the resolved parent.
 */
function assertRealpathContained(target: string, parent: string): void {
	const realParent = fs.realpathSync(parent);
	const realTarget = fs.realpathSync(target);
	if (realTarget === realParent || realTarget.startsWith(realParent + path.sep)) return;
	throw new Error(`worktree_path_conflict:${target}`);
}

/**
 * Whether an existing worktree target can be materialized in place. An empty directory,
 * or one holding nothing but a pre-seeded {@link PRE_WORKTREE_GJC_DIR}, is safe to replace;
 * anything else is a genuine `worktree_path_conflict`. A missing path is trivially usable.
 *
 * A symlinked target is never replaceable: evacuation and overlay writes would follow the
 * link out of the worktree bucket, so it is reported as a conflict instead.
 */
export function isReplaceableWorktreeTarget(worktreePath: string): boolean {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(worktreePath);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return true;
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
	const entries = fs.readdirSync(worktreePath);
	return entries.every(entry => entry === PRE_WORKTREE_GJC_DIR);
}

/**
 * Restore a stashed pre-seeded `.gjc/` into `worktreePath`.
 *
 * `git worktree add` materializes any tracked `.gjc/**` content (e.g. `.gjc/qa/**`) into the
 * fresh worktree before this runs, so a bare rename would collide with EEXIST. When the target
 * already exists, the stashed launcher config is overlaid onto it — stash entries win on name
 * collision, tracked-only entries survive — and the stash is removed. When it does not exist
 * (the untracked case, or a rolled-back add that never checked out), the stash is renamed in.
 */
export function restorePreWorktreeGjc(
	gjcStash: string,
	worktreePath: string,
	options: { preserveStash?: boolean } = {},
): void {
	fs.mkdirSync(worktreePath, { recursive: true });
	const target = path.join(worktreePath, PRE_WORKTREE_GJC_DIR);
	let targetStat: fs.Stats | null;
	try {
		targetStat = fs.lstatSync(target);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") targetStat = null;
		else throw error;
	}
	if (targetStat) {
		// `git worktree add` may have checked out a tracked `.gjc` symlink pointing outside the
		// worktree; a recursive cpSync into it would redirect the overlay off-tree. Reject it and
		// require the resolved destination to stay inside the worktree.
		if (targetStat.isSymbolicLink()) throw new Error(`worktree_path_conflict:${target}`);
		assertRealpathContained(target, worktreePath);
		fs.cpSync(gjcStash, target, { recursive: true, force: true });
		if (!options.preserveStash) fs.rmSync(gjcStash, { recursive: true, force: true });
		return;
	}
	if (options.preserveStash) {
		fs.cpSync(gjcStash, target, { recursive: true });
		return;
	}
	fs.renameSync(gjcStash, target);
}

/**
 * Handle returned by {@link evacuatePreWorktreeTarget}: a hook that restores the pre-seeded
 * `.gjc/` into the freshly created worktree, plus the sibling stash path it was moved to
 * (`null` when there was nothing to preserve). The stash path lets a failed restore report
 * where the pre-seeded config can be recovered by hand.
 */
export interface EvacuationHandle {
	restore: (options?: { preserveStash?: boolean }) => void;
	stashPath: string | null;
}

/** Deterministic sibling stash used to evacuate a pre-seeded `.gjc` before worktree creation. */
export function preWorktreeGjcStashPath(worktreePath: string): string {
	return path.join(path.dirname(worktreePath), `.gjc-pre-wt-${path.basename(worktreePath)}`);
}

/** Whether every stashed `.gjc` entry was restored into the worktree overlay. */
function preWorktreeGjcContentsMatch(stashPath: string, worktreePath: string): boolean {
	const target = path.join(worktreePath, PRE_WORKTREE_GJC_DIR);
	const pending: Array<{ source: string; destination: string }> = [{ source: stashPath, destination: target }];
	try {
		while (pending.length > 0) {
			const { source, destination } = pending.pop()!;
			const sourceStat = fs.lstatSync(source);
			let destinationStat: fs.Stats;
			try {
				destinationStat = fs.lstatSync(destination);
			} catch {
				return false;
			}
			if (sourceStat.isSymbolicLink()) {
				if (!destinationStat.isSymbolicLink()) return false;
				if (fs.readlinkSync(source) !== fs.readlinkSync(destination)) return false;
				continue;
			}
			if (sourceStat.isDirectory()) {
				if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink()) return false;
				for (const entry of fs.readdirSync(source)) {
					pending.push({ source: path.join(source, entry), destination: path.join(destination, entry) });
				}
				continue;
			}
			if (sourceStat.isFile()) {
				if (!destinationStat.isFile() || destinationStat.isSymbolicLink()) return false;
				if (sourceStat.size !== destinationStat.size) return false;
				if (!fs.readFileSync(source).equals(fs.readFileSync(destination))) return false;
				continue;
			}
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

function claimOwnedPreWorktreeStash(plan: GjcLaunchWorktreePlan): string | null {
	if (!plan.ownershipProof) return null;
	const stashPath = preWorktreeGjcStashPath(plan.worktreePath);
	if (!fs.existsSync(stashPath)) return null;
	if (readWorktreeOwnershipSidecar(plan) === plan.ownershipProof) return stashPath;
	if (readWorktreeOwnershipMarker(plan) === plan.ownershipProof) return stashPath;
	return null;
}

function restoreClaimedPreWorktreeOverlay(stashPath: string, plan: GjcLaunchWorktreePlan): void {
	try {
		restorePreWorktreeGjc(stashPath, plan.worktreePath, { preserveStash: true });
		if (!preWorktreeGjcContentsMatch(stashPath, plan.worktreePath)) {
			throw new Error("Restored .gjc overlay did not match the preserved backup.");
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			[
				`worktree_gjc_restore_failed:${plan.worktreePath}`,
				`GJC could not restore the pre-seeded .gjc overlay into the worktree: ${detail}`,
				`The stashed launcher .gjc was preserved at ${stashPath} for manual recovery.`,
			].join("\n"),
		);
	}
}

/**
 * Clear a {@link isReplaceableWorktreeTarget replaceable} target so `git worktree add` can
 * create it, moving any pre-seeded `.gjc/` to a sibling stash. Returns a hook that restores
 * `.gjc/` into the freshly created worktree; a no-op when there was nothing to preserve.
 */
export function evacuatePreWorktreeTarget(worktreePath: string): EvacuationHandle {
	if (!fs.existsSync(worktreePath)) return { restore: () => {}, stashPath: null };
	const gjcSource = path.join(worktreePath, PRE_WORKTREE_GJC_DIR);
	let gjcStat: fs.Stats | null;
	try {
		gjcStat = fs.lstatSync(gjcSource);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") gjcStat = null;
		else throw error;
	}
	if (!gjcStat) {
		fs.rmdirSync(worktreePath);
		return { restore: () => {}, stashPath: null };
	}
	// A symlinked `.gjc` would let the rename below (and the later overlay) escape the worktree
	// bucket. Refuse it as a path conflict rather than following the link off-tree.
	if (gjcStat.isSymbolicLink()) throw new Error(`worktree_path_conflict:${gjcSource}`);
	assertRealpathContained(gjcSource, worktreePath);
	const gjcStash = preWorktreeGjcStashPath(worktreePath);
	// A lingering stash means a prior evacuation was interrupted before its restore ran, or the
	// path holds unrelated user data. Either way it is not ours to destroy: fail closed so the
	// operator can inspect and remove it, rather than overwriting it before the worktree add.
	if (fs.existsSync(gjcStash)) {
		throw new Error(`stash path already occupied: ${gjcStash} — remove it manually before retrying`);
	}
	fs.renameSync(gjcSource, gjcStash);
	fs.rmdirSync(worktreePath);
	return {
		restore: options => restorePreWorktreeGjc(gjcStash, worktreePath, options),
		stashPath: gjcStash,
	};
}

/** Best-effort restore that never masks the failure that triggered it. */
function tryRestore(restore: () => void): void {
	try {
		restore();
	} catch {
		// The original worktree-add failure is the actionable one; leave restore best-effort.
	}
}

function lexicalPathInsideRepository(repoRoot: string, targetPath: string): boolean {
	const relative = path.relative(path.resolve(repoRoot), path.resolve(targetPath));
	return !(relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative));
}

function realpathEscapesRepository(repoRoot: string, targetPath: string): boolean {
	let realTarget: string;
	try {
		realTarget = fs.realpathSync(targetPath);
	} catch (error) {
		// A missing path is not an escape. Anything else is not safe to hand to remove --force.
		if (fileSystemErrorCode(error) === "ENOENT") return false;
		return true;
	}
	const relativeReal = path.relative(fs.realpathSync(repoRoot), realTarget);
	return relativeReal.startsWith(`..${path.sep}`) || relativeReal === ".." || path.isAbsolute(relativeReal);
}

function pruneWorktreeRegistration(repoRoot: string, policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY): void {
	try {
		runGit(repoRoot, ["worktree", "prune"], policy);
	} catch {
		// Best-effort. Callers report their own failure.
	}
}

/**
 * Remove a launch worktree this process just created.
 *
 * `git worktree remove --force` follows a symlink and deletes the referent when a
 * copied `.git` gitdir file passes validation. Unlink that link only when its
 * parent stays inside the repository, or when the path is an explicit external
 * worktree. An in-repo path whose parent resolves outside the repository is
 * left untouched. A real directory is still removed with `--force`.
 */
function removeCreatedWorktree(
	repoRoot: string,
	worktreePath: string,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): boolean {
	let stat: fs.Stats | undefined;
	try {
		stat = fs.lstatSync(worktreePath);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") {
			pruneWorktreeRegistration(repoRoot, policy);
			return true;
		}
		pruneWorktreeRegistration(repoRoot, policy);
		return false;
	}
	// A retargeted in-repo bucket can place this path's parent outside the repository.
	// Do not unlink that outside entry. An explicit external worktree is not this case.
	if (
		lexicalPathInsideRepository(repoRoot, worktreePath) &&
		realpathEscapesRepository(repoRoot, path.dirname(worktreePath))
	) {
		pruneWorktreeRegistration(repoRoot, policy);
		return false;
	}
	if (stat?.isSymbolicLink()) {
		let removed = true;
		try {
			fs.unlinkSync(worktreePath);
		} catch (error) {
			// The link may already be gone.
			removed = fileSystemErrorCode(error) === "ENOENT";
		}
		pruneWorktreeRegistration(repoRoot, policy);
		return removed;
	}
	if (
		stat?.isDirectory() &&
		lexicalPathInsideRepository(repoRoot, worktreePath) &&
		realpathEscapesRepository(repoRoot, worktreePath)
	) {
		pruneWorktreeRegistration(repoRoot, policy);
		return false;
	}
	try {
		runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], policy);
		return true;
	} catch {
		pruneWorktreeRegistration(repoRoot, policy);
		return false;
	}
}

/** Best-effort removal of a worktree GJC just created, used when a later step must roll it back. */
function rollbackCreatedWorktree(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): void {
	removeCreatedWorktree(plan.repoRoot, plan.worktreePath, policy);
}

/**
 * Finalize the pre-seeded `.gjc/` overlay after a successful `git worktree add`, transactionally.
 *
 * `git worktree add` has already registered and materialized the worktree by the time this runs,
 * so a restore/overlay failure cannot simply propagate: the half-prepared worktree would be
 * reused verbatim on the next launch (never restored, stash stranded). On failure this rolls the
 * newly created worktree back so a retry starts clean, preserves the stash for manual recovery,
 * and throws — success is never reported when restoration did not complete.
 */
export function commitPreWorktreeRestore(
	handle: EvacuationHandle,
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): void {
	try {
		handle.restore({ preserveStash: plan.ownershipProof !== undefined });
		if (
			plan.ownershipProof !== undefined &&
			handle.stashPath !== null &&
			!preWorktreeGjcContentsMatch(handle.stashPath, plan.worktreePath)
		) {
			throw new Error("Restored .gjc contents did not match the preserved backup.");
		}
	} catch (error) {
		rollbackCreatedWorktree(plan, policy);
		const detail = error instanceof Error ? error.message : String(error);
		const recovery = handle.stashPath
			? `The stashed launcher .gjc was preserved at ${handle.stashPath} for manual recovery.`
			: "No launcher .gjc stash was created.";
		throw new Error(
			[
				`worktree_gjc_restore_failed:${plan.worktreePath}`,
				`GJC created the worktree but could not restore the pre-seeded .gjc overlay: ${detail}`,
				recovery,
				"The newly created worktree was rolled back; resolve the obstruction and relaunch.",
			].join("\n"),
		);
	}
}

const TARGET_LOCK_VERSION = 1;

type TargetLockRecord = {
	version: typeof TARGET_LOCK_VERSION;
	worktreePath: string;
	pid: number;
	startTime?: string;
	processIncarnation: string | null;
	timestamp: number;
	lockId: string;
};

function isTargetLockRecord(value: unknown): value is TargetLockRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Partial<TargetLockRecord>;
	return (
		record.version === TARGET_LOCK_VERSION &&
		typeof record.worktreePath === "string" &&
		record.worktreePath.length > 0 &&
		typeof record.pid === "number" &&
		Number.isSafeInteger(record.pid) &&
		record.pid > 0 &&
		(record.startTime === undefined || (typeof record.startTime === "string" && record.startTime.length > 0)) &&
		(record.processIncarnation === null ||
			(typeof record.processIncarnation === "string" && record.processIncarnation.length > 0)) &&
		typeof record.timestamp === "number" &&
		Number.isFinite(record.timestamp) &&
		typeof record.lockId === "string" &&
		record.lockId.length > 0
	);
}

type ObservedTargetLock = { record: TargetLockRecord; identity: NativeExactFileIdentity };

function readTargetLock(lockPath: string): ObservedTargetLock | null {
	try {
		const stat = fs.lstatSync(lockPath, { bigint: true });
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096n) return null;
		const parent = fs.lstatSync(path.dirname(lockPath), { bigint: true });
		const bytes = fs.readFileSync(lockPath);
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!isTargetLockRecord(parsed)) return null;
		return {
			record: parsed,
			identity: {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				parentDev: parent.dev,
				parentIno: parent.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
				quarantineName: `.gjc-delete-target-lock-${crypto.randomUUID()}`,
			},
		};
	} catch {
		return null;
	}
}

function targetLockOwnerExited(record: TargetLockRecord): boolean {
	try {
		process.kill(record.pid, 0);
	} catch (error) {
		return fileSystemErrorCode(error) === "ESRCH";
	}
	if (record.processIncarnation !== null) {
		const actual = processIncarnation(record.pid);
		if (actual !== undefined) return actual !== record.processIncarnation;
	}
	if (record.startTime !== undefined) {
		const actual = processStartTime(record.pid);
		if (actual !== null) return actual !== record.startTime;
	}
	return false;
}

function targetLockedError(worktreePath: string, lockPath: string): Error {
	return new Error(
		`worktree_target_locked:${worktreePath} — another launch is preparing this worktree (lock: ${lockPath})`,
	);
}

/**
 * Acquire a per-target filesystem lock so the replaceability check, evacuation, `git worktree
 * add`, and restore run as one critical section. Without it a second launcher racing on the same
 * target could add files between the scan and the evacuation, or move `.gjc` first and strand the
 * partially modified target. The lockfile is published atomically with its owner process identity
 * and only reclaimed when that owner is provably gone; a live or unverifiable holder fails fast
 * with `worktree_target_locked`.
 */
export function acquireTargetLock(worktreePath: string): () => void {
	const worktreeName = path.basename(worktreePath);
	const parentPath = path.dirname(worktreePath);
	let canonicalParent = path.resolve(parentPath);
	try {
		canonicalParent = fs.realpathSync(parentPath);
	} catch {
		// The bucket may not exist yet; keep the lexical parent so callers report their own error.
	}
	const lockPath = path.join(canonicalParent, `.gjc-lock-${worktreeName}`);
	const canonicalWorktreePath = path.join(canonicalParent, worktreeName);
	const ownStartTime = processStartTime(process.pid);
	const record: TargetLockRecord = {
		version: TARGET_LOCK_VERSION,
		worktreePath: canonicalWorktreePath,
		pid: process.pid,
		...(ownStartTime ? { startTime: ownStartTime } : {}),
		processIncarnation: processIncarnation(process.pid) ?? null,
		timestamp: Date.now(),
		lockId: crypto.randomUUID(),
	};
	const tempPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	let acquired = false;
	try {
		fs.writeFileSync(tempPath, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
		for (let attempt = 0; attempt < 2 && !acquired; attempt += 1) {
			try {
				fs.linkSync(tempPath, lockPath);
				acquired = true;
			} catch (error) {
				const code = fileSystemErrorCode(error);
				if (code !== "EEXIST" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
				if (attempt > 0) throw targetLockedError(worktreePath, lockPath);
				const existing = readTargetLock(lockPath);
				if (
					!existing ||
					path.resolve(existing.record.worktreePath) !== canonicalWorktreePath ||
					!targetLockOwnerExited(existing.record)
				) {
					throw targetLockedError(worktreePath, lockPath);
				}
				const removed = getLaunchWorktreeNativeBindings().exactUnlink(lockPath, existing.identity);
				if (!removed.ok) throw targetLockedError(worktreePath, lockPath);
			}
		}
		if (!acquired) throw targetLockedError(worktreePath, lockPath);
	} finally {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// Best-effort cleanup of the publication temp file.
		}
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			const current = readTargetLock(lockPath);
			if (!current || current.record.lockId !== record.lockId) return;
			getLaunchWorktreeNativeBindings().exactUnlink(lockPath, current.identity);
		} catch {
			// Best-effort release; a stranded dead-owner lockfile is reclaimed on the next launch.
		}
	};
}

const WORKTREE_OWNERSHIP_MARKER = "gjc-claim-ownership";
const WORKTREE_DEPENDENCY_MARKER = "gjc-claim-dependencies";
const CLAIM_DEPENDENCY_PATHS = ["node_modules"] as const;
const MAX_CLAIM_DEPENDENCY_PATHS = 4096;
const MAX_CLAIM_DEPENDENCY_PATH_LENGTH = 1024;
const MAX_CLAIM_DEPENDENCY_MARKER_BYTES = 1024 * 1024;

interface WorktreeDependencyMarkerV2 {
	version: 2;
	ownershipProof: string;
	paths: readonly string[];
}

function worktreeAdminDir(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): string | null {
	try {
		const dotGitPath = path.join(plan.worktreePath, ".git");
		const dotGitStat = fs.lstatSync(dotGitPath);
		if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink()) return null;
		const contents = fs.readFileSync(dotGitPath, "utf8");
		const line = contents.split(/\r?\n/).find(value => value.startsWith("gitdir:"));
		if (!line) return null;
		const adminDir = path.resolve(plan.worktreePath, line.slice("gitdir:".length).trim());
		const commonDirRaw = tryRunGit(plan.repoRoot, ["rev-parse", "--git-common-dir"], policy);
		if (!commonDirRaw) return null;
		const commonDir = path.resolve(plan.repoRoot, commonDirRaw);
		const relative = path.relative(commonDir, adminDir);
		if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
			return null;
		const adminStat = fs.lstatSync(adminDir);
		if (!adminStat.isDirectory() || adminStat.isSymbolicLink()) return null;
		return adminDir;
	} catch {
		return null;
	}
}

function writeWorktreeOwnershipMarker(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): void {
	if (!plan.ownershipProof) return;
	const adminDir = worktreeAdminDir(plan, policy);
	if (!adminDir) throw new Error(`worktree_ownership_unverified:${plan.worktreePath}`);
	fs.writeFileSync(path.join(adminDir, WORKTREE_OWNERSHIP_MARKER), plan.ownershipProof, {
		encoding: "utf8",
		flag: "wx",
		mode: 0o600,
	});
}

function isSafeRelativeWorktreePath(value: string): boolean {
	if (
		value.length === 0 ||
		value.length > MAX_CLAIM_DEPENDENCY_PATH_LENGTH ||
		value.includes("\0") ||
		path.isAbsolute(value)
	)
		return false;
	const segments = value.split(/[\\/]/u);
	return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

function worktreeDependencyMarkerPath(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): string | null {
	const adminDir = worktreeAdminDir(plan, policy);
	return adminDir ? path.join(adminDir, WORKTREE_DEPENDENCY_MARKER) : null;
}

function normalizeWorkspacePattern(raw: string): string | null {
	let value = raw.trim().replaceAll("\\", "/");
	while (value.startsWith("./")) value = value.slice(2);
	while (value.endsWith("/")) value = value.slice(0, -1);
	if (!value || value === "." || path.posix.isAbsolute(value) || /^[A-Za-z]:\//u.test(value)) return null;
	const segments = value.split("/");
	if (segments.some(segment => segment.length === 0 || segment === "." || segment === "..")) return null;
	return value;
}

function workspacePatterns(worktreePath: string, manifest: WorkspacePackageManifest | null): string[] {
	const patterns: string[] = [];
	const workspaces = manifest?.workspaces;
	const declared = Array.isArray(workspaces)
		? workspaces
		: workspaces && typeof workspaces === "object"
			? (workspaces as { packages?: unknown }).packages
			: null;
	if (Array.isArray(declared)) {
		for (const pattern of declared) if (typeof pattern === "string") patterns.push(pattern);
	}
	try {
		const yamlPath = path.join(worktreePath, "pnpm-workspace.yaml");
		if (fs.existsSync(yamlPath)) {
			const parsed: unknown = Bun.YAML.parse(fs.readFileSync(yamlPath, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const packages = (parsed as { packages?: unknown }).packages;
				if (Array.isArray(packages)) {
					for (const pattern of packages) if (typeof pattern === "string") patterns.push(pattern);
				}
			}
		}
	} catch {
		// Malformed workspace metadata falls back to the root dependency directory.
	}
	return [...new Set(patterns)];
}

function workspaceDependencyPaths(worktreePath: string, patterns: string[]): string[] {
	const positive: string[] = [];
	const negative = new Set<string>();
	for (const raw of patterns) {
		const trimmed = raw.trim();
		const negated = trimmed.startsWith("!");
		const pattern = normalizeWorkspacePattern(negated ? trimmed.slice(1) : trimmed);
		if (!pattern) continue;
		if (negated) negative.add(pattern);
		else positive.push(pattern);
	}
	const excluded = [...negative].map(pattern => new Bun.Glob(pattern));
	const directories = new Set<string>();
	for (const pattern of positive) {
		let matches: string[];
		try {
			matches = [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: worktreePath, onlyFiles: true })];
		} catch {
			continue;
		}
		for (const match of matches) {
			const normalized = match.replaceAll("\\", "/");
			const directory = path.posix.dirname(normalized);
			if (
				directory === "." ||
				path.posix.isAbsolute(directory) ||
				directory.split("/").includes("node_modules") ||
				excluded.some(glob => glob.match(directory))
			)
				continue;
			directories.add(directory);
		}
	}
	return [...directories].sort().map(directory => `${directory}/node_modules`);
}

function claimDependencyPaths(plan: GjcLaunchWorktreePlan): string[] {
	const paths = new Set<string>(CLAIM_DEPENDENCY_PATHS);
	let manifest: WorkspacePackageManifest | null = null;
	try {
		manifest = readWorkspacePackageManifest(plan.worktreePath);
	} catch {
		manifest = null;
	}
	const patterns = workspacePatterns(plan.worktreePath, manifest);
	if (patterns.length === 0) return [...paths];
	for (const dependencyPath of workspaceDependencyPaths(plan.worktreePath, patterns)) {
		if (isSafeRelativeWorktreePath(dependencyPath)) paths.add(dependencyPath);
	}
	return [...paths];
}

function dependencyPathPreExisted(plan: GjcLaunchWorktreePlan, relative: string): boolean {
	const root = path.resolve(plan.worktreePath);
	const target = path.resolve(root, relative);
	const contained = path.relative(root, target);
	if (!contained || contained.startsWith(`..${path.sep}`) || contained === ".." || path.isAbsolute(contained))
		return true;
	try {
		fs.lstatSync(target);
		return true;
	} catch (error) {
		return fileSystemErrorCode(error) !== "ENOENT";
	}
}

/**
 * Record dependency output this claim is about to create so a later interruption
 * can distinguish claim-created ignored files from unrelated user work.
 */
export function recordClaimDependencyOutput(
	plan: GjcLaunchWorktreePlan,
	options?: { suppressGitFilters?: boolean },
): void {
	if (!plan.ownershipProof) return;
	const policy = worktreeGitPolicy(options);
	const markerPath = worktreeDependencyMarkerPath(plan, policy);
	if (!markerPath) return;
	// Only paths absent before preparation are claim-owned output. A repository may
	// legitimately checkout root or nested node_modules content; pre-existing paths
	// and checkout-materialized tracked files must survive interrupted recovery.
	const paths = claimDependencyPaths(plan).filter(relative => !dependencyPathPreExisted(plan, relative));
	if (paths.length === 0 || paths.length > MAX_CLAIM_DEPENDENCY_PATHS) return;
	const marker: WorktreeDependencyMarkerV2 = {
		version: 2,
		ownershipProof: plan.ownershipProof,
		paths,
	};
	const serialized = JSON.stringify(marker);
	if (Buffer.byteLength(serialized, "utf8") > MAX_CLAIM_DEPENDENCY_MARKER_BYTES) return;
	const tempPath = `${markerPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tempPath, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
		fs.renameSync(tempPath, markerPath);
	} finally {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// Best-effort cleanup of the publication temp file.
		}
	}
}

function readClaimDependencyMarker(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): WorktreeDependencyMarkerV2 | null {
	if (!plan.ownershipProof) return null;
	const markerPath = worktreeDependencyMarkerPath(plan, policy);
	if (!markerPath) return null;
	try {
		const stat = fs.lstatSync(markerPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CLAIM_DEPENDENCY_MARKER_BYTES) return null;
		const parsed: unknown = JSON.parse(fs.readFileSync(markerPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const candidate = parsed as Record<string, unknown>;
		const paths = candidate.paths;
		if (
			candidate.version !== 2 ||
			candidate.ownershipProof !== plan.ownershipProof ||
			!Array.isArray(paths) ||
			paths.length === 0 ||
			paths.length > MAX_CLAIM_DEPENDENCY_PATHS ||
			!paths.every(value => typeof value === "string" && isSafeRelativeWorktreePath(value))
		)
			return null;
		return { version: 2, ownershipProof: plan.ownershipProof, paths: paths as string[] };
	} catch {
		return null;
	}
}

function removeClaimDependencyOutput(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): boolean {
	const marker = readClaimDependencyMarker(plan, policy);
	if (!marker) return true;
	const root = path.resolve(plan.worktreePath);
	for (const relative of marker.paths) {
		const target = path.resolve(root, relative);
		const contained = path.relative(root, target);
		if (!contained || contained.startsWith(`..${path.sep}`) || contained === ".." || path.isAbsolute(contained))
			return false;
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(target);
		} catch (error) {
			if (fileSystemErrorCode(error) === "ENOENT") continue;
			return false;
		}
		try {
			if (stat.isSymbolicLink()) fs.unlinkSync(target);
			else fs.rmSync(target, { recursive: true, force: true });
		} catch {
			return false;
		}
	}
	const markerPath = worktreeDependencyMarkerPath(plan, policy);
	if (markerPath) {
		try {
			fs.rmSync(markerPath, { force: true });
		} catch {
			return false;
		}
	}
	return true;
}

function readWorktreeOwnershipMarker(
	plan: GjcLaunchWorktreePlan,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): string | null {
	const adminDir = worktreeAdminDir(plan, policy);
	if (!adminDir) return null;
	try {
		const markerPath = path.join(adminDir, WORKTREE_OWNERSHIP_MARKER);
		const stat = fs.lstatSync(markerPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256) return null;
		return fs.readFileSync(markerPath, "utf8");
	} catch {
		return null;
	}
}

function worktreeOwnershipSidecarPath(worktreePath: string): string {
	return path.join(path.dirname(worktreePath), `.gjc-owner-${path.basename(worktreePath)}`);
}

function readWorktreeOwnershipSidecar(plan: GjcLaunchWorktreePlan): string | null {
	try {
		const sidecarPath = worktreeOwnershipSidecarPath(plan.worktreePath);
		const stat = fs.lstatSync(sidecarPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256) return null;
		return fs.readFileSync(sidecarPath, "utf8");
	} catch {
		return null;
	}
}

function writeWorktreeOwnershipSidecar(plan: GjcLaunchWorktreePlan): void {
	if (!plan.ownershipProof) return;
	const sidecarPath = worktreeOwnershipSidecarPath(plan.worktreePath);
	const existing = readWorktreeOwnershipSidecar(plan);
	if (existing !== null) {
		if (existing === plan.ownershipProof) return;
		throw new Error(`worktree_path_conflict:${sidecarPath}`);
	}
	fs.writeFileSync(sidecarPath, plan.ownershipProof, { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function removeWorktreeOwnershipSidecar(plan: GjcLaunchWorktreePlan): boolean {
	if (!plan.ownershipProof) return true;
	if (readWorktreeOwnershipSidecar(plan) !== plan.ownershipProof) return true;
	try {
		fs.rmSync(worktreeOwnershipSidecarPath(plan.worktreePath), { force: true });
	} catch {
		return false;
	}
	return readWorktreeOwnershipSidecar(plan) !== plan.ownershipProof;
}

function buildWorktreeAddArgs(plan: GjcLaunchWorktreePlan, branchAlreadyExisted: boolean): string[] {
	const args = ["worktree", "add"];
	if (plan.detached) args.push("--detach", plan.worktreePath, plan.baseRef);
	else if (branchAlreadyExisted) args.push(plan.worktreePath, plan.branchName ?? "");
	else args.push("-b", plan.branchName ?? "", plan.worktreePath, plan.baseRef);
	return args;
}

function classifyWorktreeAddFailure(plan: GjcLaunchWorktreePlan, args: string[], stderr: string): Error {
	if (plan.branchName && BRANCH_IN_USE_PATTERN.test(stderr)) return new Error(`branch_in_use:${plan.branchName}`);
	return new Error(stderr || `worktree_add_failed:${args.join(" ")}`);
}

export function ensureLaunchWorktree(
	plan: GjcLaunchWorktreePlan | { enabled: false },
	options?: LaunchWorktreeAbortOptions,
): GjcLaunchWorktreeResult | { enabled: false } {
	if (options?.signal || options?.deadlineAt !== undefined) {
		throw new Error("ensureLaunchWorktree is synchronous; use ensureLaunchWorktreeCancellable for abortable prep.");
	}
	return ensureLaunchWorktreeSync(plan, options);
}

function ensureLaunchWorktreeSync(
	plan: GjcLaunchWorktreePlan | { enabled: false },
	options?: LaunchWorktreeAbortOptions,
): GjcLaunchWorktreeResult | { enabled: false } {
	if (!plan.enabled) return { enabled: false };
	const policy = worktreeGitPolicy(options);
	const bucketPath = path.dirname(plan.worktreePath);
	inspectBucketDir(bucketPath);
	ensureRepositoryBucketIgnored(plan.repoRoot, bucketPath);
	let allWorktrees = listWorktrees(plan.repoRoot, policy);
	const staleAtPath = findWorktreeByPath(allWorktrees, plan.worktreePath);
	if (staleAtPath && !fs.existsSync(staleAtPath.path)) {
		pruneStaleWorktreePath(plan.repoRoot, policy);
		allWorktrees = listWorktrees(plan.repoRoot, policy);
	}

	const listedAtPath = findWorktreeByPath(allWorktrees, plan.worktreePath);
	const existingAtPath = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath, policy);
	if (listedAtPath && !existingAtPath) {
		if (fs.existsSync(plan.worktreePath)) throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
		throw new Error(
			[
				"worktree_path_unavailable",
				"The requested launch worktree is still registered by Git but its directory is unavailable or locked.",
				`Path: ${formatBucketPath(plan.worktreePath)}`,
				"Safe remediation: inspect the worktree lock and remove or repair it with git worktree remove/prune when it is no longer needed, then relaunch. GJC did not delete or replace the entry.",
			].join("\n"),
		);
	}
	const expectedBranchRef = plan.branchName ? `refs/heads/${plan.branchName}` : null;

	if (existingAtPath) {
		ensureBucketDirUsable(path.dirname(plan.worktreePath));
		const releaseExistingLock = acquireTargetLock(plan.worktreePath);
		try {
			const lockedListed = findWorktreeByPath(listWorktrees(plan.repoRoot, policy), plan.worktreePath);
			const lockedExisting = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath, policy);
			if (!lockedListed || !lockedExisting) throw new Error(`worktree_path_unavailable:${plan.worktreePath}`);
			let dirty = isWorktreeDirty(plan.worktreePath, policy);
			if (plan.detached) {
				if (!lockedExisting.detached) {
					throw new Error(formatWorktreeTargetMismatch(plan, lockedExisting));
				}
				if (lockedExisting.head !== plan.baseRef) {
					reuseDetachedLaunchHead(plan, lockedExisting.head, dirty, policy);
					dirty = false;
				}
			} else if (lockedExisting.branchRef !== expectedBranchRef) {
				throw new Error(formatWorktreeTargetMismatch(plan, lockedExisting));
			}
			const claimStash = claimOwnedPreWorktreeStash(plan);
			if (claimStash) restoreClaimedPreWorktreeOverlay(claimStash, plan);
			return {
				...plan,
				worktreePath: path.resolve(plan.worktreePath),
				created: false,
				reused: true,
				createdBranch: false,
				...(dirty ? { dirty: true } : {}),
			};
		} finally {
			releaseExistingLock();
		}
	}

	if (!isReplaceableWorktreeTarget(plan.worktreePath)) throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
	if (plan.branchName && hasBranchInUse(allWorktrees, plan.branchName, plan.worktreePath)) {
		throw new Error(`branch_in_use:${plan.branchName}`);
	}

	ensureBucketDirUsable(path.dirname(plan.worktreePath));
	const releaseLock = acquireTargetLock(plan.worktreePath);
	try {
		// Re-check under the lock: a concurrent launcher may have populated the target between the
		// scan above and now. From here the check, evacuation, add, and restore are serialized.
		if (!isReplaceableWorktreeTarget(plan.worktreePath)) {
			throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
		}
		if (plan.branchName && hasBranchInUse(listWorktrees(plan.repoRoot, policy), plan.branchName, plan.worktreePath)) {
			throw new Error(`branch_in_use:${plan.branchName}`);
		}
		const branchAlreadyExisted = plan.branchName ? branchExists(plan.repoRoot, plan.branchName) : false;
		const args = buildWorktreeAddArgs(plan, branchAlreadyExisted);
		const stashPath = preWorktreeGjcStashPath(plan.worktreePath);
		const claimStash = claimOwnedPreWorktreeStash(plan);
		if (fs.existsSync(stashPath) && claimStash === null) {
			throw new Error(`stash path already occupied: ${stashPath} — remove it manually before retrying`);
		}
		const sidecarOwnedBefore = readWorktreeOwnershipSidecar(plan) === plan.ownershipProof;
		writeWorktreeOwnershipSidecar(plan);
		let evacuation: EvacuationHandle;
		try {
			evacuation = evacuatePreWorktreeTarget(plan.worktreePath);
		} catch (error) {
			if (!sidecarOwnedBefore) removeWorktreeOwnershipSidecar(plan);
			throw error;
		}
		const restoration: EvacuationHandle =
			evacuation.stashPath === null && claimStash !== null
				? {
						restore: options => restorePreWorktreeGjc(claimStash, plan.worktreePath, options),
						stashPath: claimStash,
					}
				: evacuation;
		try {
			const result = Bun.spawnSync(["git", ...worktreeGitPolicyArgs(plan.repoRoot, policy), ...args], {
				env: projectSafeSpawnEnv(),
				cwd: plan.repoRoot,
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) {
				throw classifyWorktreeAddFailure(plan, args, sanitizeWorktreeDiagnostic(result.stderr.toString().trim()));
			}
		} catch (error) {
			tryRestore(restoration.restore);
			if (!fs.existsSync(stashPath)) removeWorktreeOwnershipSidecar(plan);
			throw error;
		}
		if (plan.ownershipProof) {
			try {
				writeWorktreeOwnershipMarker(plan, policy);
			} catch (error) {
				rollbackCreatedWorktree(plan, policy);
				tryRestore(restoration.restore);
				if (!fs.existsSync(stashPath)) removeWorktreeOwnershipSidecar(plan);
				throw error;
			}
		}
		commitPreWorktreeRestore(restoration, plan, policy);

		return {
			...plan,
			worktreePath: path.resolve(plan.worktreePath),
			created: true,
			reused: false,
			createdBranch: Boolean(plan.branchName && !branchAlreadyExisted),
		};
	} finally {
		releaseLock();
	}
}

export async function ensureLaunchWorktreeCancellable(
	plan: GjcLaunchWorktreePlan | { enabled: false },
	options: LaunchWorktreeAbortOptions = {},
): Promise<GjcLaunchWorktreeResult | { enabled: false }> {
	if (!plan.enabled) return { enabled: false };
	const timeout = new WorktreePreparationTimeoutError();
	throwIfAborted(options, timeout);
	const policy = worktreeGitPolicy(options);
	const bucketPath = path.dirname(plan.worktreePath);
	inspectBucketDir(bucketPath);
	ensureRepositoryBucketIgnored(plan.repoRoot, bucketPath);
	let allWorktrees = listWorktrees(plan.repoRoot, policy);
	const staleAtPath = findWorktreeByPath(allWorktrees, plan.worktreePath);
	if (staleAtPath && !fs.existsSync(staleAtPath.path)) {
		pruneStaleWorktreePath(plan.repoRoot, policy);
		allWorktrees = listWorktrees(plan.repoRoot, policy);
	}
	throwIfAborted(options, timeout);

	const listedAtPath = findWorktreeByPath(allWorktrees, plan.worktreePath);
	const existingAtPath = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath, policy);
	if (listedAtPath && !existingAtPath) {
		if (fs.existsSync(plan.worktreePath)) throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
		throw new Error(
			[
				"worktree_path_unavailable",
				"The requested launch worktree is still registered by Git but its directory is unavailable or locked.",
				`Path: ${formatBucketPath(plan.worktreePath)}`,
				"Safe remediation: inspect the worktree lock and remove or repair it with git worktree remove/prune when it is no longer needed, then relaunch. GJC did not delete or replace the entry.",
			].join("\n"),
		);
	}
	const expectedBranchRef = plan.branchName ? `refs/heads/${plan.branchName}` : null;

	if (existingAtPath) {
		ensureBucketDirUsable(path.dirname(plan.worktreePath));
		const releaseExistingLock = acquireTargetLock(plan.worktreePath);
		try {
			const lockedListed = findWorktreeByPath(listWorktrees(plan.repoRoot, policy), plan.worktreePath);
			const lockedExisting = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath, policy);
			if (!lockedListed || !lockedExisting) throw new Error(`worktree_path_unavailable:${plan.worktreePath}`);
			let dirty = isWorktreeDirty(plan.worktreePath, policy);
			if (plan.detached) {
				if (!lockedExisting.detached) {
					throw new Error(formatWorktreeTargetMismatch(plan, lockedExisting));
				}
				if (lockedExisting.head !== plan.baseRef) {
					reuseDetachedLaunchHead(plan, lockedExisting.head, dirty, policy);
					dirty = false;
				}
			} else if (lockedExisting.branchRef !== expectedBranchRef) {
				throw new Error(formatWorktreeTargetMismatch(plan, lockedExisting));
			}
			const claimStash = claimOwnedPreWorktreeStash(plan);
			if (claimStash) restoreClaimedPreWorktreeOverlay(claimStash, plan);
			return {
				...plan,
				worktreePath: path.resolve(plan.worktreePath),
				created: false,
				reused: true,
				createdBranch: false,
				...(dirty ? { dirty: true } : {}),
			};
		} finally {
			releaseExistingLock();
		}
	}

	if (!isReplaceableWorktreeTarget(plan.worktreePath)) throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
	if (plan.branchName && hasBranchInUse(allWorktrees, plan.branchName, plan.worktreePath)) {
		throw new Error(`branch_in_use:${plan.branchName}`);
	}

	ensureBucketDirUsable(path.dirname(plan.worktreePath));
	throwIfAborted(options, timeout);
	const releaseLock = acquireTargetLock(plan.worktreePath);
	try {
		// Re-check under the lock: a concurrent launcher may have populated the target between the
		// scan above and now. From here the check, evacuation, add, and restore are serialized.
		if (!isReplaceableWorktreeTarget(plan.worktreePath)) {
			throw new Error(`worktree_path_conflict:${plan.worktreePath}`);
		}
		if (plan.branchName && hasBranchInUse(listWorktrees(plan.repoRoot, policy), plan.branchName, plan.worktreePath)) {
			throw new Error(`branch_in_use:${plan.branchName}`);
		}
		const branchAlreadyExisted = plan.branchName ? branchExists(plan.repoRoot, plan.branchName) : false;
		const args = buildWorktreeAddArgs(plan, branchAlreadyExisted);
		const stashPath = preWorktreeGjcStashPath(plan.worktreePath);
		const claimStash = claimOwnedPreWorktreeStash(plan);
		if (fs.existsSync(stashPath) && claimStash === null) {
			throw new Error(`stash path already occupied: ${stashPath} — remove it manually before retrying`);
		}
		const sidecarOwnedBefore = readWorktreeOwnershipSidecar(plan) === plan.ownershipProof;
		writeWorktreeOwnershipSidecar(plan);
		let evacuation: EvacuationHandle;
		try {
			evacuation = evacuatePreWorktreeTarget(plan.worktreePath);
		} catch (error) {
			if (!sidecarOwnedBefore) removeWorktreeOwnershipSidecar(plan);
			throw error;
		}
		const restoration: EvacuationHandle =
			evacuation.stashPath === null && claimStash !== null
				? {
						restore: options => restorePreWorktreeGjc(claimStash, plan.worktreePath, options),
						stashPath: claimStash,
					}
				: evacuation;
		try {
			const result = await spawnProcessGroup(
				["git", ...worktreeGitPolicyArgs(plan.repoRoot, policy), ...args],
				plan.repoRoot,
				options,
				timeout,
			);
			if (result.exitCode !== 0) {
				throw classifyWorktreeAddFailure(plan, args, sanitizeWorktreeDiagnostic(result.stderr.trim()));
			}
		} catch (error) {
			tryRestore(restoration.restore);
			if (!fs.existsSync(stashPath)) removeWorktreeOwnershipSidecar(plan);
			throw error;
		}
		if (plan.ownershipProof) {
			try {
				writeWorktreeOwnershipMarker(plan, policy);
			} catch (error) {
				rollbackCreatedWorktree(plan, policy);
				tryRestore(restoration.restore);
				if (!fs.existsSync(stashPath)) removeWorktreeOwnershipSidecar(plan);
				throw error;
			}
		}
		commitPreWorktreeRestore(restoration, plan, policy);

		return {
			...plan,
			worktreePath: path.resolve(plan.worktreePath),
			created: true,
			reused: false,
			createdBranch: Boolean(plan.branchName && !branchAlreadyExisted),
		};
	} finally {
		releaseLock();
	}
}

interface WorkspacePackageManifest {
	packageManager?: unknown;
	workspaces?: unknown;
}

type WorkspacePackageManager = "bun" | "npm" | "pnpm";

interface ResolvedWorkspacePackageManager {
	name: WorkspacePackageManager;
	version: string | null;
}

function readWorkspacePackageManifest(worktreePath: string): WorkspacePackageManifest | null {
	const manifestPath = path.join(worktreePath, "package.json");
	try {
		return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as WorkspacePackageManifest;
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return null;
		throw error;
	}
}

function isWorkspaceRoot(worktreePath: string, manifest: WorkspacePackageManifest | null): boolean {
	return manifest?.workspaces !== undefined || fs.existsSync(path.join(worktreePath, "pnpm-workspace.yaml"));
}

function declaredPackageManager(
	manifest: WorkspacePackageManifest | null,
): { name: string; version: string | null } | null {
	if (typeof manifest?.packageManager !== "string") return null;
	const separator = manifest.packageManager.indexOf("@");
	const name = (separator < 0 ? manifest.packageManager : manifest.packageManager.slice(0, separator)).trim();
	if (!name) return null;
	const version = separator < 0 ? null : manifest.packageManager.slice(separator + 1).trim() || null;
	return { name, version };
}

function resolveWorkspacePackageManager(
	worktreePath: string,
	manifest: WorkspacePackageManifest | null,
): ResolvedWorkspacePackageManager {
	const declared = declaredPackageManager(manifest);
	if (declared !== null) {
		if (declared.name === "bun" || declared.name === "npm" || declared.name === "pnpm") {
			return { name: declared.name, version: declared.version };
		}
		throw new Error(`worktree_dependency_manager_unsupported:${declared.name}`);
	}

	const lockfileManagers: WorkspacePackageManager[] = [];
	if (fs.existsSync(path.join(worktreePath, "bun.lock")) || fs.existsSync(path.join(worktreePath, "bun.lockb"))) {
		lockfileManagers.push("bun");
	}
	if (fs.existsSync(path.join(worktreePath, "pnpm-lock.yaml"))) lockfileManagers.push("pnpm");
	if (
		fs.existsSync(path.join(worktreePath, "package-lock.json")) ||
		fs.existsSync(path.join(worktreePath, "npm-shrinkwrap.json"))
	) {
		lockfileManagers.push("npm");
	}
	if (lockfileManagers.length === 1) return { name: lockfileManagers[0] as WorkspacePackageManager, version: null };
	if (lockfileManagers.length === 0) throw new Error("worktree_dependency_lockfile_missing");
	throw new Error(`worktree_dependency_manager_ambiguous:${lockfileManagers.join(",")}`);
}

function removeLegacySourceNodeModulesLink(sourceRoot: string, worktreePath: string): void {
	const target = path.join(worktreePath, "node_modules");
	let targetStat: fs.Stats;
	try {
		targetStat = fs.lstatSync(target);
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return;
		throw error;
	}
	if (!targetStat.isSymbolicLink()) return;

	const sourceModules = path.join(sourceRoot, "node_modules");
	const linkTarget = path.resolve(path.dirname(target), fs.readlinkSync(target));
	let linksToSource = linkTarget === path.resolve(sourceModules);
	try {
		linksToSource = linksToSource || fs.realpathSync(target) === fs.realpathSync(sourceModules);
	} catch (error) {
		if (fileSystemErrorCode(error) !== "ENOENT") throw error;
	}
	if (!linksToSource) throw new Error(`worktree_node_modules_not_local:${target}`);
	fs.unlinkSync(target);
}

function isSemverNumericIdentifier(part: string): boolean {
	return /^(?:0|[1-9][0-9]*)$/.test(part);
}

function isSemverBuildMetadata(build: string): boolean {
	return build.length > 0 && /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(build);
}

function isSemverPrerelease(pre: string): boolean {
	if (pre.length === 0) return false;
	return pre.split(".").every(id => /^(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)$/.test(id));
}

/**
 * Corepack `packageManager` versions are an exact semver with an optional leading `v`.
 * `bun x name@version` otherwise treats `npm:`, `file:`, and URLs as a package alias.
 */
function isExactPackageManagerVersion(version: string): boolean {
	let rest = version;
	if (rest.startsWith("v")) rest = rest.slice(1);
	const plus = rest.indexOf("+");
	const release = plus < 0 ? rest : rest.slice(0, plus);
	const build = plus < 0 ? null : rest.slice(plus + 1);
	if (build !== null && !isSemverBuildMetadata(build)) return false;
	const dash = release.indexOf("-");
	const core = dash < 0 ? release : release.slice(0, dash);
	const pre = dash < 0 ? null : release.slice(dash + 1);
	if (pre !== null && !isSemverPrerelease(pre)) return false;
	const parts = core.split(".");
	return parts.length === 3 && parts.every(isSemverNumericIdentifier);
}

function workspaceInstallCommand(manager: ResolvedWorkspacePackageManager): string[] {
	const args = manager.name === "npm" ? ["ci"] : ["install", "--frozen-lockfile"];
	if (manager.name === "bun" || Bun.which(manager.name) !== null) return [manager.name, ...args];
	if (manager.version === null) throw new Error(`worktree_dependency_manager_unavailable:${manager.name}`);
	if (!isExactPackageManagerVersion(manager.version)) {
		throw new Error(`worktree_dependency_manager_version_invalid:${manager.name}`);
	}
	return ["bun", "x", `${manager.name}@${manager.version}`, ...args];
}

function installWorkspaceDependencies(
	sourceRoot: string,
	worktreePath: string,
	manifest: WorkspacePackageManifest | null,
): void {
	removeLegacySourceNodeModulesLink(sourceRoot, worktreePath);
	const manager = resolveWorkspacePackageManager(worktreePath, manifest);
	const command = workspaceInstallCommand(manager);
	let result: Bun.ReadableSyncSubprocess;
	try {
		result = Bun.spawnSync(command, {
			cwd: worktreePath,
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (error) {
		throw new Error(
			`worktree_dependency_install_failed:${manager.name}:${sanitizeWorktreeDiagnostic(String(error))}`,
		);
	}
	if (result.exitCode !== 0) {
		throw new Error(
			`worktree_dependency_install_failed:${manager.name}:${sanitizeWorktreeDiagnostic(result.stderr.toString().trim())}`,
		);
	}
	let installed: fs.Stats;
	try {
		installed = fs.lstatSync(path.join(worktreePath, "node_modules"));
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return;
		throw error;
	}
	if (!installed.isDirectory() || installed.isSymbolicLink()) throw new Error("worktree_dependency_install_not_local");
}

async function installWorkspaceDependenciesCancellable(
	sourceRoot: string,
	worktreePath: string,
	manifest: WorkspacePackageManifest | null,
	options: LaunchWorktreeAbortOptions = {},
): Promise<void> {
	const timeout = new DependencyPreparationTimeoutError();
	throwIfAborted(options, timeout);
	removeLegacySourceNodeModulesLink(sourceRoot, worktreePath);
	const manager = resolveWorkspacePackageManager(worktreePath, manifest);
	const command = workspaceInstallCommand(manager);
	let result: { stdout: string; stderr: string; exitCode: number };
	try {
		result = await spawnProcessGroup(command, worktreePath, options, timeout);
	} catch (error) {
		if (error instanceof DependencyPreparationTimeoutError) throw error;
		throw new Error(
			`worktree_dependency_install_failed:${manager.name}:${sanitizeWorktreeDiagnostic(String(error))}`,
		);
	}
	if (result.exitCode !== 0) {
		throw new Error(
			`worktree_dependency_install_failed:${manager.name}:${sanitizeWorktreeDiagnostic(result.stderr.trim())}`,
		);
	}
	let installed: fs.Stats;
	try {
		installed = fs.lstatSync(path.join(worktreePath, "node_modules"));
	} catch (error) {
		if (fileSystemErrorCode(error) === "ENOENT") return;
		throw error;
	}
	if (!installed.isDirectory() || installed.isSymbolicLink()) throw new Error("worktree_dependency_install_not_local");
}

/** Workspace worktrees must own their complete lockfile-resolved dependency graph (#4620). */
export function ensureReusableNodeModules(sourceRoot: string, worktreePath: string): "symlink" | "present" | "missing" {
	const target = path.join(worktreePath, "node_modules");
	const manifest = readWorkspacePackageManifest(worktreePath);
	if (isWorkspaceRoot(worktreePath, manifest)) {
		installWorkspaceDependencies(sourceRoot, worktreePath, manifest);
		return "present";
	}
	if (fs.existsSync(target)) return "present";
	const source = path.join(sourceRoot, "node_modules");
	if (!fs.existsSync(source)) return "missing";
	fs.symlinkSync(source, target, "junction");
	return "symlink";
}

export async function ensureReusableNodeModulesCancellable(
	sourceRoot: string,
	worktreePath: string,
	options: LaunchWorktreeAbortOptions = {},
): Promise<"symlink" | "present" | "missing"> {
	const timeout = new DependencyPreparationTimeoutError();
	throwIfAborted(options, timeout);
	const target = path.join(worktreePath, "node_modules");
	const manifest = readWorkspacePackageManifest(worktreePath);
	if (isWorkspaceRoot(worktreePath, manifest)) {
		await installWorkspaceDependenciesCancellable(sourceRoot, worktreePath, manifest, options);
		return "present";
	}
	if (fs.existsSync(target)) return "present";
	const source = path.join(sourceRoot, "node_modules");
	if (!fs.existsSync(source)) return "missing";
	fs.symlinkSync(source, target, "junction");
	return "symlink";
}

/** Result of {@link prepareLaunchWorktree}: the effective working directory, remaining args, and resolved worktree plan. */
export interface PreparedLaunchWorktree {
	cwd: string;
	args: string[];
	worktree: GjcLaunchWorktreeResult | { enabled: false };
}

export function prepareLaunchWorktree(cwd: string, args: string[]): PreparedLaunchWorktree {
	const parsed = parseLaunchWorktreeMode(args);
	const planned = planLaunchWorktree(cwd, parsed.mode);
	const ensured = ensureLaunchWorktree(planned);
	if (!ensured.enabled) return { cwd, args: parsed.remainingArgs, worktree: ensured };
	ensureReusableNodeModules(ensured.repoRoot, ensured.worktreePath);
	return { cwd: ensured.worktreePath, args: parsed.remainingArgs, worktree: ensured };
}
export function removeOwnedLaunchWorktree(
	plan: GjcLaunchWorktreePlan,
	receipt: { created: boolean; reused: boolean; createdBranch: boolean },
	options?: { suppressGitFilters?: boolean },
): boolean {
	if (!receipt.created || receipt.reused) return true;
	const policy = worktreeGitPolicy(options);
	const worktreeRemoved = removeCreatedWorktree(plan.repoRoot, plan.worktreePath, policy);
	let branchRemoved = true;
	if (receipt.createdBranch && plan.branchName && branchExists(plan.repoRoot, plan.branchName)) {
		try {
			runGit(plan.repoRoot, ["branch", "-D", plan.branchName], policy);
		} catch {
			// Owned-branch delete is best-effort; collisions keep the pre-existing branch.
		}
		branchRemoved = !branchExists(plan.repoRoot, plan.branchName);
	}
	return worktreeRemoved && branchRemoved;
}

/** Remove the preserved pre-seeded `.gjc` backup and claim sidecar once its claim left prepared. */
export function releasePreparedWorktreeBackup(plan: GjcLaunchWorktreePlan): boolean {
	if (!plan.ownershipProof) return true;
	const owned =
		readWorktreeOwnershipMarker(plan) === plan.ownershipProof ||
		readWorktreeOwnershipSidecar(plan) === plan.ownershipProof;
	if (owned) {
		const stashPath = preWorktreeGjcStashPath(plan.worktreePath);
		try {
			if (!fs.existsSync(stashPath) || preWorktreeGjcContentsMatch(stashPath, plan.worktreePath)) {
				fs.rmSync(stashPath, { recursive: true, force: true });
			}
		} catch {
			return false;
		}
		if (fs.existsSync(stashPath)) return false;
	}
	return removeWorktreeOwnershipSidecar(plan);
}

/** Durable pre-effect ownership facts captured before worktree preparation. */
export interface LaunchWorktreeOwnership {
	readonly existedBefore: boolean;
	readonly branchExistedBefore: boolean;
}

/** Capture whether preparation could reuse an existing worktree or branch. */
export function inspectLaunchWorktreeOwnership(plan: GjcLaunchWorktreePlan): LaunchWorktreeOwnership {
	const listedAtPath = findWorktreeByPath(listWorktrees(plan.repoRoot), plan.worktreePath);
	const existingAtPath = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath);
	return {
		existedBefore: listedAtPath !== null && existingAtPath !== null,
		branchExistedBefore: plan.branchName ? branchExists(plan.repoRoot, plan.branchName) : false,
	};
}

function worktreeHasUserChanges(
	plan: GjcLaunchWorktreePlan,
	ownership: LaunchWorktreeOwnership,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): boolean {
	try {
		if (!ownership.branchExistedBefore && runGit(plan.worktreePath, ["rev-parse", "HEAD"], policy) !== plan.baseRef)
			return true;
		const status = runGit(
			plan.worktreePath,
			["status", "--porcelain=v1", "--untracked-files=all", "--ignored"],
			policy,
		);
		return status.length > 0;
	} catch {
		return true;
	}
}

export type InterruptedLaunchWorktreeResult = "absent" | "removed" | "foreign" | "retained" | "locked";

let interruptedWorktreeCleanupHookForTest: (() => void) | undefined;

/** Test-only hook placed between the clean check and the atomic quarantine rename. */
export function setInterruptedWorktreeCleanupHookForTest(hook?: () => void): void {
	interruptedWorktreeCleanupHookForTest = hook;
}

/**
 * Quarantine the owned worktree atomically before deletion so changes written at the
 * original path after the clean check either travel with the renamed directory (and
 * are re-checked/restored) or land at a fresh path we never delete.
 */
function removeReconciledOwnedWorktree(
	plan: GjcLaunchWorktreePlan,
	ownership: LaunchWorktreeOwnership,
	policy: WorktreeGitPolicy = NORMAL_WORKTREE_GIT_POLICY,
): boolean {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(plan.worktreePath);
	} catch {
		return false;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
	const quarantinePath = path.join(
		path.dirname(plan.worktreePath),
		`.gjc-reconcile-${path.basename(plan.worktreePath)}-${crypto.randomBytes(12).toString("hex")}`,
	);
	try {
		fs.renameSync(plan.worktreePath, quarantinePath);
	} catch {
		return false;
	}
	const restoreQuarantine = (): void => {
		try {
			if (!fs.existsSync(plan.worktreePath)) fs.renameSync(quarantinePath, plan.worktreePath);
		} catch {
			// Preserve the quarantined tree if the target path was reoccupied.
		}
	};
	if (worktreeHasUserChanges({ ...plan, worktreePath: quarantinePath }, ownership, policy)) {
		restoreQuarantine();
		return false;
	}
	if (fs.existsSync(plan.worktreePath)) return false;
	try {
		runGit(plan.repoRoot, ["worktree", "remove", plan.worktreePath], policy);
	} catch {
		restoreQuarantine();
		return false;
	}
	let branchRemoved = true;
	if (plan.branchName && !ownership.branchExistedBefore && branchExists(plan.repoRoot, plan.branchName)) {
		try {
			runGit(plan.repoRoot, ["branch", "-D", plan.branchName], policy);
		} catch {
			// Owned-branch delete is best-effort; collisions keep the pre-existing branch.
		}
		branchRemoved = !branchExists(plan.repoRoot, plan.branchName);
	}
	let quarantineRemoved = true;
	try {
		fs.rmSync(quarantinePath, { recursive: true, force: true });
	} catch {
		quarantineRemoved = false;
	}
	return quarantineRemoved && branchRemoved;
}

/**
 * Reconcile the exact worktree effect an interrupted preparation could leave behind.
 * Only a registered worktree whose ownership marker matches this claim may be removed,
 * and only when it has no user changes and no preserved pre-seeded backup remains.
 */
export function reconcileInterruptedLaunchWorktree(
	plan: GjcLaunchWorktreePlan,
	ownership: LaunchWorktreeOwnership,
	options?: { suppressGitFilters?: boolean },
): InterruptedLaunchWorktreeResult {
	if (ownership.existedBefore) return "absent";
	const policy = worktreeGitPolicy(options);
	const stashPath = preWorktreeGjcStashPath(plan.worktreePath);
	const hasStash = fs.existsSync(stashPath);
	const registeredBefore = findWorktreeByPath(listWorktrees(plan.repoRoot, policy), plan.worktreePath);
	if (!registeredBefore && !fs.existsSync(plan.worktreePath) && !hasStash) return "absent";
	let releaseLock: (() => void) | undefined;
	try {
		releaseLock = acquireTargetLock(plan.worktreePath);
	} catch {
		return "locked";
	}
	try {
		const listedAtPath = findWorktreeByPath(listWorktrees(plan.repoRoot, policy), plan.worktreePath);
		const existingAtPath = readWorktreeEntryFromPath(plan.repoRoot, plan.worktreePath, policy);
		if (!listedAtPath && !existingAtPath) {
			return fs.existsSync(plan.worktreePath) || fs.existsSync(stashPath) ? "retained" : "absent";
		}
		// A surviving stash may be the only copy of the pre-seeded `.gjc` overlay
		// (restore interrupted), so it blocks cleanup before any branch/product
		// classification can declare the worktree foreign and allow its removal.
		if (fs.existsSync(stashPath)) return "retained";
		if (!listedAtPath || !existingAtPath) return "retained";
		const expectedBranchRef = plan.branchName ? `refs/heads/${plan.branchName}` : null;
		if (plan.detached ? !existingAtPath.detached : existingAtPath.branchRef !== expectedBranchRef) return "foreign";
		// Only the exact claim that wrote the ownership token or its pre-add sidecar may clean up.
		if (!plan.ownershipProof) return "foreign";
		if (
			readWorktreeOwnershipMarker(plan, policy) !== plan.ownershipProof &&
			readWorktreeOwnershipSidecar(plan) !== plan.ownershipProof
		)
			return "foreign";
		if (!removeClaimDependencyOutput(plan, policy)) return "retained";
		if (worktreeHasUserChanges(plan, ownership, policy)) return "retained";
		interruptedWorktreeCleanupHookForTest?.();
		const removed = removeReconciledOwnedWorktree(plan, ownership, policy);
		return removed ? "removed" : "retained";
	} finally {
		releaseLock();
	}
}

/** Remove the exact worktree effect an interrupted preparation could leave behind. */
export function removeInterruptedLaunchWorktree(
	plan: GjcLaunchWorktreePlan,
	ownership: LaunchWorktreeOwnership,
): boolean {
	return reconcileInterruptedLaunchWorktree(plan, ownership) === "removed";
}
