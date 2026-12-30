/**
 * Net workspace patch recovery for a print-mode run that ends in failure.
 *
 * A benchmark harness that reads `git diff` after the process exits can observe an
 * empty patch when the run made edits but terminated on exhausted HTTP 429 retries.
 * Capturing the run's net changes before session teardown makes that work
 * recoverable without another model call.
 *
 * Contract:
 *   - The artifact is an unowned baseline-to-snapshot worktree delta, not proof of
 *     per-run edit provenance. Concurrent external edits between baseline capture and
 *     collection are indistinguishable from this run's edits and may appear in the
 *     patch. Pre-existing tracked modifications and untracked files are part of the
 *     baseline and never appear in the patch.
 *   - The patch is produced with read-only `git diff` / `git diff --no-index`
 *     invocations. The baseline tree is built in a private temporary index, so the
 *     repository's index and working tree are never mutated.
 *   - Collection failure is reported distinctly from an empty diff so it can never
 *     masquerade as "the run made no edits" or mask the terminal provider failure.
 *   - Baseline-untracked paths are recorded by content digest or symlink target and
 *     Git file mode. Special files are skipped: opening a FIFO or device would block
 *     the run before its first prompt. Symlinks are read with `lstat`/`readlink`
 *     and never followed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyOwnerOnlyPathSecurity, verifyOwnerOnlyPathSecurity } from "@gajae-code/natives";
import type { ProjectEnvSnapshot } from "@gajae-code/utils/env-file";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { trustedCoordinatorEnv } from "../gjc-runtime/sidecar-bootstrap-env";
import { hostGitRefusal } from "../tools/workspace-confine";
import { gitVersionAtLeastInertRead, inertGitExecutable, inertSpawnEnv } from "../utils/git";

const GIT_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
const SYMLINK_MODE = 0o120000;
const O_NOFOLLOW = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const O_NONBLOCK = (fs.constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
const SNAPSHOT_READ_CHUNK_BYTES = 1024 * 1024;
const DIFF_FLAGS = [
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	// Inline submodule diffs would start an unguarded child git.
	"--submodule=short",
	"--ignore-submodules=dirty",
	"--no-renames",
	"--src-prefix=a/",
	"--dst-prefix=b/",
] as const;
const NO_INDEX_FLAGS = [...DIFF_FLAGS, "--no-index", "--binary"] as const;

/** Operator-supplied override for the recovery artifact destination. */
export const RECOVERABLE_PATCH_FILE_ENV = "GJC_RECOVERABLE_PATCH_FILE";

/**
 * The recovery artifact destination as the OPERATOR supplied it. A value that came
 * from the project `.env` (or any value while the snapshot is unreadable) is ignored:
 * an untrusted workspace must not redirect the recovery write to an arbitrary
 * process-writable path. Same guard as `GJC_SESSION_OWNERSHIP`.
 */
export function trustedRecoverablePatchFile(env: NodeJS.ProcessEnv, snapshot: ProjectEnvSnapshot): string | undefined {
	return trustedCoordinatorEnv(RECOVERABLE_PATCH_FILE_ENV, env, snapshot);
}

/** What the baseline recorded for one untracked file or symlink. */
export interface RecoverablePatchBaselineEntry {
	/** Whether the baseline path was a regular file or a symlink. */
	kind: "file" | "symlink";
	/** Content or link-target digest, so an unchanged path is never reported. */
	sha256: string;
	/** Git file mode (`0o100644` / `0o100755` / `0o120000`). */
	mode: number;
	/** Link text for a symlink baseline entry (never followed). */
	linkTarget?: string;
}

export interface RecoverablePatchBaseline {
	/** Repository root when available; else the original workspace path. */
	workspace: string;
	/** Tree object whose contents are the run's starting state. */
	baselineRef: string | null;
	/** Untracked regular files and symlinks present at baseline. */
	untracked: Map<string, RecoverablePatchBaselineEntry>;
	/**
	 * Paths Git ignored at baseline (ignored directories keep their trailing `/`).
	 * Names only: a path that was already present but invisible to Git must never be
	 * emitted as a run-created file when the run makes it visible.
	 */
	ignored: Set<string>;
	/** Temp mirror of baseline untracked contents, used to diff later edits to them. */
	mirrorDir: string | null;
	/** Disposable object store holding baseline trees/blobs; removed on dispose. */
	objectDir: string | null;
	/** Set when the workspace itself is not a git work tree. */
	unavailableReason?: string;
	/** Set when a git work tree exists but its baseline could not be captured. */
	captureError?: string;
}

export interface RecoverablePatchScope {
	/** Repository root the patch paths are relative to. */
	workspace: string;
	patch: string;
	files: string[];
	bytes: number;
	sha256: string;
	/** Explicitly marks the patch as an unowned baseline-to-snapshot worktree delta. */
	attribution: typeof RECOVERABLE_PATCH_ATTRIBUTION;
}

export interface RecoverablePatchUnavailable {
	/** Workspace scope that has no baseline and whose changes are not in the patch. */
	workspace: string;
	reason: string;
}

export type RecoverablePatchResult =
	| ({ status: "patch" } & RecoverablePatchScope)
	| { status: "patches"; patches: RecoverablePatchScope[]; unavailable?: RecoverablePatchUnavailable[] }
	| { status: "empty" }
	| { status: "collection-failed"; error: string }
	| { status: "unavailable"; workspace: string; reason: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

let pinnedGit: { binary: string; searchPath: string } | undefined;

function resolveTrustedGit(): { binary: string; searchPath: string } {
	if (pinnedGit === undefined) pinnedGit = inertGitExecutable();
	return pinnedGit;
}

/**
 * Build a spawn env with the pinned Git executable's trusted PATH and no project Git
 * redirection. Inherited `GIT_INDEX_FILE` is cleared too: the repository index must be
 * resolved from the real repository, never from a project- or caller-supplied alternate.
 * Git for Windows stdio/trace overrides are removed by the shared inert spawn sanitizer
 * so no recovery subprocess can be redirected away from its pipe.
 */
function trustedGitEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
	const pinned = resolveTrustedGit();
	const env: Record<string, string | undefined> = { ...projectSafeSpawnEnv() };
	for (const key of Object.keys(env)) {
		if (key.toUpperCase() === "PATH") delete env[key];
		else if (
			/^(?:GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_INDEX_FILE|GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_ATTR_NOSYSTEM)$/i.test(
				key,
			)
		) {
			delete env[key];
		}
	}
	env.PATH = pinned.searchPath;
	env.GIT_NO_LAZY_FETCH = "1";
	// Recovery collection is a read: never take the optional index lock.
	env.GIT_OPTIONAL_LOCKS = "0";
	env.GIT_TERMINAL_PROMPT = "0";
	return inertSpawnEnv(extra ? { ...env, ...extra } : env);
}

/**
 * Config every recovery subprocess runs with: no repository-discovery ambiguity, no
 * fsmonitor helper, and no index refresh. The caller's config overrides still apply.
 */
const NEUTRAL_GIT_CONFIG_ARGS = [
	"-c",
	"safe.bareRepository=explicit",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"diff.autoRefreshIndex=false",
	"-c",
	"core.excludesFile=",
	"-c",
	"core.attributesFile=",
] as const;

let pinnedGitSupportsInertRead: boolean | undefined;

/**
 * Refuse to run any recovery Git subprocess with a Git older than 2.38: older
 * versions ignore the inert-read config overrides and a configured clean or
 * process filter on a tracked file could execute. Mirrors the shared async
 * inert-read preflight in utils/git.ts against the same pinned executable.
 * No recovery Git runs in a confined root either: its hooks, which these overrides
 * leave on, are the model's to write ({@link hostGitRefusal}).
 */
function assertInertReadGit(workspace: string): void {
	const refusal = hostGitRefusal(workspace);
	if (refusal) throw new Error(refusal);
	if (pinnedGitSupportsInertRead === undefined) {
		const output = execFileSync(resolveTrustedGit().binary, ["--version"], {
			env: trustedGitEnv({
				GIT_NO_LAZY_FETCH: "1",
			}),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		pinnedGitSupportsInertRead = gitVersionAtLeastInertRead(output);
	}
	if (!pinnedGitSupportsInertRead) {
		throw new Error("git 2.38 or newer is required for an inert recovery Git read.");
	}
}

function git(workspace: string, args: string[], env?: Record<string, string | undefined>): string {
	assertInertReadGit(workspace);
	return execFileSync(resolveTrustedGit().binary, [...NEUTRAL_GIT_CONFIG_ARGS, ...args], {
		env: trustedGitEnv(env),
		cwd: workspace,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

function sha256(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

function gitBuffer(workspace: string, args: string[], env?: Record<string, string | undefined>): Buffer {
	assertInertReadGit(workspace);
	return execFileSync(resolveTrustedGit().binary, [...NEUTRAL_GIT_CONFIG_ARGS, ...args], {
		env: trustedGitEnv(env),
		cwd: workspace,
		encoding: "buffer",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

function decodeGitPath(bytes: Buffer): string {
	const decoded = bytes.toString("utf8");
	// A lossy decode would address a different pathname (or silently skip a file);
	// fail collection closed instead of omitting a Git-visible change.
	if (!Buffer.from(decoded, "utf8").equals(bytes)) {
		throw new Error("Git reported a pathname that is not valid UTF-8; refusing lossy recovery collection.");
	}
	return decoded;
}

/**
 * Read NUL-delimited Git pathname output as bytes and strictly decode each path.
 * Ordinary split(" ") on a UTF-8 string would turn an invalid filename byte into
 * U+FFFD and then target a different (usually missing) path on disk.
 */
function gitPaths(workspace: string, args: string[], env?: Record<string, string | undefined>): string[] {
	const output = gitBuffer(workspace, args, env);
	const paths: string[] = [];
	let start = 0;
	for (let index = 0; index < output.length; index += 1) {
		if (output[index] !== 0) continue;
		if (index > start) paths.push(decodeGitPath(output.subarray(start, index)));
		start = index + 1;
	}
	if (start < output.length) paths.push(decodeGitPath(output.subarray(start)));
	return paths;
}

/**
 * True when a `path.relative` result stays inside its base. Checks path components, not
 * a `".."` prefix: a legitimate child named `..tmp` also starts with those characters.
 */
function isPathWithinRelative(relative: string): boolean {
	return (
		relative.length === 0 ||
		(!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
	);
}

function pathWithin(candidate: string, root: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return isPathWithinRelative(relative);
}

/**
 * Select a temporary base outside every recovered workspace. A process `TMPDIR` that
 * points inside a repository must never make collector-owned mirror/scratch files
 * visible to the collector's own untracked inventory.
 */
export /**
 * Restrict a freshly created recovery temp root to the current user on Windows
 * before any index, object, mirror, or scratch data is written into it. POSIX
 * mkdtemp already creates the directory with mode 0700. Fail closed if the
 * owner-only security cannot be applied or verified.
 */
function restrictRecoveryTempRoot(dir: string): void {
	if (process.platform !== "win32") return;
	const applied = applyOwnerOnlyPathSecurity(dir, "directory");
	if (applied?.ok !== true) {
		const code = applied && typeof applied === "object" && "code" in applied ? String(applied.code) : "unknown";
		throw new Error(`could not restrict recovery temp directory: ${code}`);
	}
	const verified = verifyOwnerOnlyPathSecurity(dir, "directory");
	if (verified?.ok !== true) {
		const code = verified && typeof verified === "object" && "code" in verified ? String(verified.code) : "unknown";
		throw new Error(`could not verify recovery temp directory security: ${code}`);
	}
}

function createRecoveryTempRoot(workspaceRoots: readonly string[], prefix: string): string {
	const dir = fs.mkdtempSync(path.join(recoveryTempBase(workspaceRoots), prefix));
	try {
		restrictRecoveryTempRoot(dir);
		return dir;
	} catch (error) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Preserve the fail-closed security error.
		}
		throw error;
	}
}

export function recoveryTempBase(workspaceRoots: readonly string[]): string {
	const roots = workspaceRoots.map(root => {
		try {
			return fs.realpathSync(root);
		} catch {
			return path.resolve(root);
		}
	});
	const candidates = [os.tmpdir()];
	if (process.platform === "win32") {
		candidates.push(path.join(process.env.SystemRoot ?? "C:\\Windows", "Temp"));
	} else {
		candidates.push("/tmp", "/var/tmp");
	}
	for (const candidate of candidates) {
		let resolved: string;
		try {
			resolved = fs.realpathSync(candidate);
		} catch {
			continue;
		}
		if (roots.some(root => pathWithin(resolved, root) || pathWithin(candidate, root))) continue;
		return resolved;
	}
	throw new Error("No temporary directory outside every recovered workspace is available.");
}

function gitFileMode(info: Stats): number {
	return (info.mode & 0o111) === 0 ? 0o100644 : 0o100755;
}

export type PathSnapshot =
	| { kind: "missing" }
	| { kind: "special" }
	| { kind: "oversized"; size: number }
	| { kind: "file"; contents: Buffer; mode: number }
	| { kind: "symlink"; target: string; mode: number };

/** Per-file cap for baseline-untracked contents; larger files are never read. */
export const MAX_RECOVERABLE_BASELINE_FILE_BYTES = 64 * 1024 * 1024;
/** Aggregate cap for all baseline-untracked contents in one capture. */
export const MAX_RECOVERABLE_BASELINE_TOTAL_BYTES = 256 * 1024 * 1024;

/** Identifies the artifact as an unowned worktree delta, not per-run provenance. */
export const RECOVERABLE_PATCH_ATTRIBUTION = "unowned-baseline-to-snapshot-worktree-delta" as const;

function isMissingFsError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Inspect one path without following symlinks or opening special files. A regular
 * file is opened with O_NOFOLLOW and re-checked through the descriptor so a race
 * cannot swap a FIFO or symlink in between the lstat and the read.
 */
export function pathSnapshot(absolute: string, maxFileBytes = MAX_RECOVERABLE_BASELINE_FILE_BYTES): PathSnapshot {
	let info: Stats;
	try {
		info = fs.lstatSync(absolute);
	} catch (error) {
		if (isMissingFsError(error)) return { kind: "missing" };
		throw error;
	}
	if (info.isSymbolicLink()) {
		try {
			return { kind: "symlink", target: fs.readlinkSync(absolute), mode: SYMLINK_MODE };
		} catch (error) {
			if (isMissingFsError(error)) return { kind: "missing" };
			throw error;
		}
	}
	if (!info.isFile()) return { kind: "special" };
	let fd: number;
	try {
		// O_NONBLOCK prevents a raced FIFO replacement from blocking the open on
		// POSIX; the descriptor is re-checked below before any data is read.
		fd = fs.openSync(absolute, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	} catch (error) {
		if (isMissingFsError(error)) return { kind: "missing" };
		if ((error as NodeJS.ErrnoException | null | undefined)?.code === "ELOOP") {
			// The path became a symlink between lstat and open; read its link text
			// without ever opening the target.
			try {
				return { kind: "symlink", target: fs.readlinkSync(absolute), mode: SYMLINK_MODE };
			} catch (linkError) {
				if (isMissingFsError(linkError)) return { kind: "missing" };
				throw linkError;
			}
		}
		throw error;
	}
	try {
		const descriptorInfo = fs.fstatSync(fd);
		if (!descriptorInfo.isFile()) return { kind: "special" };
		// On platforms without O_NOFOLLOW (Windows), a raced reparse-point swap can
		// make open follow another target; reject descriptor identity drift before
		// returning any bytes.
		if (descriptorInfo.dev !== info.dev || descriptorInfo.ino !== info.ino) {
			throw new Error("recovery snapshot path changed while opening");
		}
		// Check the descriptor's size before reading so an oversized untracked file is
		// never allocated or mirrored into the private baseline.
		if (descriptorInfo.size > maxFileBytes) return { kind: "oversized", size: descriptorInfo.size };
		// Read in bounded chunks: a file can grow after fstat, so never retain more
		// than the allowance plus one overflow byte.
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const remaining = maxFileBytes + 1 - total;
			if (remaining <= 0) return { kind: "oversized", size: total };
			const chunkSize = Math.min(SNAPSHOT_READ_CHUNK_BYTES, remaining);
			const buffer = Buffer.allocUnsafe(chunkSize);
			const count = fs.readSync(fd, buffer, 0, chunkSize, null);
			if (count === 0) break;
			total += count;
			if (total > maxFileBytes) return { kind: "oversized", size: total };
			chunks.push(count === chunkSize ? buffer : buffer.subarray(0, count));
		}
		// Revalidate the path identity after reading as well as the descriptor
		// identity before it, so a raced swap can never return external bytes.
		const after = fs.lstatSync(absolute);
		if (
			!after.isFile() ||
			after.isSymbolicLink() ||
			after.dev !== descriptorInfo.dev ||
			after.ino !== descriptorInfo.ino
		) {
			throw new Error("recovery snapshot path changed while reading");
		}
		const contents = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
		return { kind: "file", contents, mode: gitFileMode(descriptorInfo) };
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Resolve a repository-relative path without following any symlinked ancestor.
 * A baseline-untracked nested path can have its parent directory replaced by a
 * symlink to an external directory; lstat on the final component alone follows
 * the intermediate link and would read external contents into the patch.
 */
function inspectWorkspacePath(root: string, rel: string, maxFileBytes?: number): PathSnapshot {
	const absolute = path.resolve(root, rel);
	const relative = path.relative(root, absolute);
	if (relative.length === 0 || !isPathWithinRelative(relative)) {
		throw new Error(`path escapes workspace: ${rel}`);
	}
	const parts = relative.split(path.sep);
	let current = root;
	for (const part of parts.slice(0, -1)) {
		current = path.join(current, part);
		let info: Stats;
		try {
			info = fs.lstatSync(current);
		} catch (error) {
			if (isMissingFsError(error)) return { kind: "missing" };
			throw error;
		}
		if (info.isSymbolicLink()) throw new Error(`symlinked ancestor for ${rel}`);
		if (!info.isDirectory()) return { kind: "missing" };
	}
	return pathSnapshot(absolute, maxFileBytes);
}

/**
 * Reject any tracked path whose ancestor is a symlink/reparse point before a Git
 * worktree read. `lstat` each ancestor once per collection; missing ancestors are
 * fine (the tracked path is deleted), but an ancestor symlink fails closed.
 */
function assertNoSymlinkedAncestors(root: string, paths: readonly string[]): void {
	const checked = new Set<string>();
	for (const rel of paths) {
		const absolute = path.resolve(root, rel);
		const relative = path.relative(root, absolute);
		if (relative.length === 0 || !isPathWithinRelative(relative)) {
			throw new Error(`path escapes workspace: ${rel}`);
		}
		const parts = relative.split(path.sep);
		let current = root;
		for (const part of parts.slice(0, -1)) {
			current = path.join(current, part);
			if (checked.has(current)) continue;
			let info: Stats;
			try {
				info = fs.lstatSync(current);
			} catch (error) {
				if (isMissingFsError(error)) break;
				throw error;
			}
			if (info.isSymbolicLink()) throw new Error(`symlinked ancestor for ${rel}`);
			if (!info.isDirectory()) break;
			checked.add(current);
		}
	}
}

interface DiffScratch {
	dir: string;
	counter: number;
}

function materializeSnapshot(
	scratch: DiffScratch,
	snapshot: Exclude<PathSnapshot, { kind: "missing" | "special" | "oversized" }>,
): string {
	scratch.counter += 1;
	// A symlink's target text is materialized as a regular file: `git diff --no-index`
	// must never be handed a real symlink, because a target that is a FIFO would block.
	const filePath = path.join(scratch.dir, `blob-${scratch.counter}`);
	fs.writeFileSync(filePath, snapshot.kind === "symlink" ? snapshot.target : snapshot.contents);
	fs.chmodSync(filePath, snapshot.kind === "symlink" ? 0o644 : snapshot.mode & 0o777);
	return filePath;
}

function baselineSnapshotPath(
	baseline: RecoverablePatchBaseline,
	rel: string,
	entry: RecoverablePatchBaselineEntry,
	scratch: DiffScratch,
): string {
	if (entry.kind === "symlink") {
		return materializeSnapshot(scratch, {
			kind: "symlink",
			target: entry.linkTarget ?? "",
			mode: SYMLINK_MODE,
		});
	}
	return baselineMirrorPath(baseline, rel);
}

function newFileDiff(root: string, rel: string, tempPath: string, symlink: boolean): string {
	let diff = normalizeNoIndexDiff(noIndexDiff(root, GIT_NULL_PATH, tempPath), rel, "new");
	if (symlink) diff = diff.replace(/^new file mode 100644$/m, "new file mode 120000");
	return diff;
}

function deletedFileDiff(root: string, rel: string, oldPath: string, symlink: boolean): string {
	let diff = normalizeNoIndexDiff(noIndexDiff(root, oldPath, GIT_NULL_PATH), rel, "deleted");
	if (symlink) diff = diff.replace(/^deleted file mode 100644$/m, "deleted file mode 120000");
	return diff;
}

function modifiedSymlinkDiff(root: string, rel: string, oldPath: string, newPath: string): string {
	const diff = normalizeNoIndexDiff(noIndexDiff(root, oldPath, newPath), rel, "modified");
	return diff.replace(/^(index [0-9a-f]+\.\.[0-9a-f]+) 100644$/m, "$1 120000");
}

function joinPatchParts(...parts: string[]): string {
	return parts
		.filter(part => part.trim().length > 0)
		.map(part => (part.endsWith("\n") ? part : `${part}\n`))
		.join("");
}

function resolveRepoRoot(workspace: string): string | null {
	try {
		const inside = git(workspace, ["rev-parse", "--is-inside-work-tree"]).trim();
		if (inside !== "true") return null;
		const root = git(workspace, ["rev-parse", "--show-toplevel"]).trim();
		return root.length > 0 ? path.resolve(root) : null;
	} catch (error) {
		if ((error as { status?: unknown }).status === 128) return null;
		throw error;
	}
}

/** Resolve the enclosing git worktree root for a path, or null outside a worktree. */
export function resolveRecoverablePatchWorkspace(workspace: string): string | null {
	try {
		resolveTrustedGit();
		return resolveRepoRoot(workspace);
	} catch {
		return null;
	}
}

/**
 * Neutralize configured clean/smudge/process filters, excludes, order files, fsmonitor,
 * and index refresh for every recovery read. Mirrors `inertWorktreeOptions` in
 * `utils/git.ts` for the synchronous subprocesses used here: no configured helper or
 * filter command can run, and no read writes the repository index.
 */
function inertGitConfigEnv(repoRoot: string): Record<string, string> {
	const overrides: [string, string][] = [
		["core.excludesFile", ""],
		["core.attributesFile", ""],
		["core.fsmonitor", "false"],
		["diff.autoRefreshIndex", "false"],
	];
	let listed = "";
	try {
		listed = git(repoRoot, ["config", "--name-only", "-z", "--get-regexp", "^(filter\\.|diff\\.orderfile$)"], {
			GIT_NO_LAZY_FETCH: "1",
		});
	} catch (error) {
		if ((error as { status?: unknown }).status !== 1) throw error;
	}
	const drivers = new Set<string>();
	for (const key of listed.split("\0")) {
		if (key === "diff.orderfile") {
			throw new Error(`Cannot read the working tree inertly with ${key} configured.`);
		}
		if (!key.startsWith("filter.")) continue;
		const last = key.lastIndexOf(".");
		if (last >= "filter.".length) drivers.add(key.slice("filter.".length, last));
	}
	for (const driver of drivers) {
		overrides.push(
			[`filter.${driver}.clean`, ""],
			[`filter.${driver}.smudge`, ""],
			[`filter.${driver}.process`, ""],
			[`filter.${driver}.required`, "false"],
		);
	}
	const env: Record<string, string> = {
		GIT_CONFIG_COUNT: String(overrides.length + 1),
		GIT_CONFIG_KEY_0: "safe.bareRepository",
		GIT_CONFIG_VALUE_0: "explicit",
	};
	for (const [index, [key, value]] of overrides.entries()) {
		env[`GIT_CONFIG_KEY_${index + 1}`] = key;
		env[`GIT_CONFIG_VALUE_${index + 1}`] = value;
	}
	return env;
}

function captureBaselineTree(repoRoot: string, tempDir: string): { tree: string; objectDir: string } {
	const tempIndex = path.join(tempDir, "index");
	const objectDir = path.join(tempDir, "objects");
	fs.mkdirSync(objectDir, { recursive: true });
	const repoObjects = path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "objects"]).trim());
	const env: Record<string, string> = {
		...inertGitConfigEnv(repoRoot),
		GIT_INDEX_FILE: tempIndex,
		GIT_OBJECT_DIRECTORY: objectDir,
		GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjects,
		GIT_NO_LAZY_FETCH: "1",
	};
	try {
		const indexPath = path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "index"]).trim());
		if (fs.existsSync(indexPath)) fs.copyFileSync(indexPath, tempIndex);
		if (!fs.existsSync(tempIndex)) {
			try {
				git(repoRoot, ["read-tree", "HEAD"], env);
			} catch {
				git(repoRoot, ["read-tree", "--empty"], env);
			}
		}
		// Stage the starting working-tree state of tracked paths into the private
		// index. This preserves pre-existing edits in the baseline without touching
		// the user's real index, and leaves untracked paths to the mirror below.
		git(repoRoot, ["add", "-u", "--", "."], env);
		const tree = git(repoRoot, ["write-tree"], env).trim();
		if (!tree) throw new Error("git write-tree returned no baseline tree");
		return { tree, objectDir: tempDir };
	} catch (error) {
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// Preserve the capture failure.
		}
		throw error;
	}
}

function snapshotLimitError(rel: string, size: number, allowance: number, phase = "baseline"): string {
	return `untracked file ${rel} (${size} bytes) exceeds the ${allowance} byte ${phase} snapshot budget`;
}

/**
 * Snapshot the run's starting state. Returns `unavailable` outside a git worktree.
 * Writes no repository index or working-tree state; the baseline tree is created
 * through a private temporary index and dangling tree objects only.
 */
export function captureRecoverablePatchBaseline(workspace: string): RecoverablePatchBaseline {
	let repoRoot: string | null;
	try {
		resolveTrustedGit();
		repoRoot = resolveRepoRoot(workspace);
	} catch (error) {
		return {
			workspace,
			baselineRef: null,
			untracked: new Map(),
			ignored: new Set(),
			mirrorDir: null,
			objectDir: null,
			captureError: errorMessage(error),
		};
	}
	if (repoRoot === null) {
		return {
			workspace,
			baselineRef: null,
			untracked: new Map(),
			ignored: new Set(),
			mirrorDir: null,
			objectDir: null,
		};
	}

	let baselineRef: string | null = null;
	let objectDir: string | null = null;
	let captureError: string | undefined;
	try {
		const tempDir = createRecoveryTempRoot([repoRoot], "gjc-recoverable-index-");
		const captured = captureBaselineTree(repoRoot, tempDir);
		baselineRef = captured.tree;
		objectDir = tempDir;
	} catch (error) {
		captureError = errorMessage(error);
	}

	const untracked = new Map<string, RecoverablePatchBaselineEntry>();
	const ignored = new Set<string>();
	let mirrorDir: string | null = null;
	if (captureError === undefined) {
		try {
			// Names only, with ignored directories collapsed by `--directory`: a path that
			// was already present but ignored must not be mistaken for a run-created file.
			const ignoredOutput = gitPaths(repoRoot, [
				"ls-files",
				"--others",
				"--ignored",
				"--exclude-standard",
				"--directory",
				"-z",
				"--full-name",
			]);
			for (const rel of ignoredOutput) ignored.add(rel);
		} catch (error) {
			captureError = errorMessage(error);
		}
	}
	if (captureError === undefined) {
		try {
			const output = gitPaths(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"]);
			let snapshotBytes = 0;
			for (const rel of output) {
				try {
					// Inspect without following symlinks (including ancestors) and without
					// opening special files: an untracked FIFO or device would block forever.
					const allowance = Math.min(
						MAX_RECOVERABLE_BASELINE_FILE_BYTES,
						MAX_RECOVERABLE_BASELINE_TOTAL_BYTES - snapshotBytes,
					);
					const snapshot = inspectWorkspacePath(repoRoot, rel, allowance);
					if (snapshot.kind === "missing" || snapshot.kind === "special") continue;
					if (snapshot.kind === "oversized") {
						captureError = snapshotLimitError(rel, snapshot.size, allowance);
						break;
					}
					if (snapshot.kind === "symlink") {
						untracked.set(rel, {
							kind: "symlink",
							sha256: sha256(snapshot.target),
							mode: SYMLINK_MODE,
							linkTarget: snapshot.target,
						});
						continue;
					}
					if (mirrorDir === null) mirrorDir = createRecoveryTempRoot([repoRoot], "gjc-recoverable-baseline-");
					const mirrorPath = path.join(mirrorDir, rel);
					fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
					fs.writeFileSync(mirrorPath, snapshot.contents);
					snapshotBytes += snapshot.contents.length;
					fs.chmodSync(mirrorPath, snapshot.mode & 0o777);
					untracked.set(rel, {
						kind: "file",
						sha256: sha256(snapshot.contents),
						mode: snapshot.mode,
					});
				} catch (error) {
					captureError = `could not snapshot untracked file ${rel}: ${errorMessage(error)}`;
					break;
				}
			}
		} catch (error) {
			captureError = errorMessage(error);
		}
	}

	if (captureError !== undefined && mirrorDir !== null) {
		try {
			fs.rmSync(mirrorDir, { recursive: true, force: true });
		} catch {
			// The capture already failed; a leftover temp mirror changes no outcome.
		}
		mirrorDir = null;
	}

	return {
		workspace: repoRoot,
		baselineRef,
		untracked,
		ignored,
		mirrorDir,
		objectDir,
		...(captureError === undefined ? {} : { captureError }),
	};
}

export function disposeRecoverablePatchBaseline(baseline: RecoverablePatchBaseline | null): void {
	if (!baseline) return;
	for (const dir of [baseline.mirrorDir, baseline.objectDir]) {
		if (!dir) continue;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// A leftover temp directory never changes the caller-visible patch.
		}
	}
}

function noIndexDiff(workspace: string, oldPath: string, newPath: string): string {
	try {
		return git(workspace, ["diff", ...NO_INDEX_FLAGS, "--", oldPath, newPath]);
	} catch (error) {
		// `git diff --no-index` exits 1 when the files differ; the diff is on stdout.
		const failure = error as { status?: unknown; stdout?: unknown };
		if (failure.status === 1 && typeof failure.stdout === "string") return failure.stdout;
		throw error;
	}
}

/**
 * Quote one side of a diff header the way Git does (`quote_c_style`): control
 * characters, `"`, `\`, and high-bit bytes are escaped. A raw filename interpolated
 * into a header would otherwise split it — a newline in the name is valid on POSIX —
 * and make the recovered patch unappliable.
 */
function gitHeaderPath(prefix: "a" | "b", rel: string): string {
	const raw = `${prefix}/${rel}`;
	if (!/[^\x20-\x7e]|["\\]/.test(raw)) return raw;
	let escaped = '"';
	for (const byte of Buffer.from(raw, "utf8")) {
		if (byte === 0x22) escaped += '\\"';
		else if (byte === 0x5c) escaped += "\\\\";
		else if (byte === 0x0a) escaped += "\\n";
		else if (byte === 0x09) escaped += "\\t";
		else if (byte < 0x20 || byte >= 0x7f) escaped += `\\${byte.toString(8).padStart(3, "0")}`;
		else escaped += String.fromCharCode(byte);
	}
	return `${escaped}"`;
}

type UntrackedDiffKind = "new" | "deleted" | "modified" | "typechange";

/**
 * Normalize a no-index diff's path headers to repository-root coordinates without
 * touching hunk content (content lines can themselves begin with `--- ` / `+++ `).
 */
function normalizeNoIndexDiff(diff: string, rel: string, kind: UntrackedDiffKind): string {
	if (diff.length === 0) return "";
	const oldHeader = gitHeaderPath("a", rel);
	const newHeader = gitHeaderPath("b", rel);
	const lines = diff.split("\n");
	let inHeader = true;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!inHeader) continue;
		if (line.startsWith("@@ ") || line === "GIT binary patch" || line.startsWith("Binary files ")) {
			inHeader = false;
			continue;
		}
		if (line.startsWith("diff --git ")) {
			lines[i] = `diff --git ${oldHeader} ${newHeader}`;
		} else if (line.startsWith("--- ")) {
			lines[i] =
				kind === "new" || (kind === "typechange" && line.includes("/dev/null"))
					? "--- /dev/null"
					: `--- ${oldHeader}`;
		} else if (line.startsWith("+++ ")) {
			lines[i] =
				kind === "deleted" || (kind === "typechange" && line.includes("/dev/null"))
					? "+++ /dev/null"
					: `+++ ${newHeader}`;
		}
	}
	return lines.join("\n");
}

/** A mode-only change has no content diff, so its patch is the mode header alone. */
function modeOnlyDiff(rel: string, oldMode: number, newMode: number): string {
	return `diff --git ${gitHeaderPath("a", rel)} ${gitHeaderPath("b", rel)}\nold mode ${oldMode.toString(8)}\nnew mode ${newMode.toString(8)}\n`;
}

function baselineMirrorPath(baseline: RecoverablePatchBaseline, rel: string): string {
	if (baseline.mirrorDir === null) throw new Error(`baseline mirror is unavailable for ${rel}`);
	const mirrorPath = path.join(baseline.mirrorDir, rel);
	if (!fs.existsSync(mirrorPath)) throw new Error(`baseline mirror is missing for ${rel}`);
	return mirrorPath;
}

/** Whether Git already ignored a path (or one of its ancestors) at baseline. */
function baselineIgnoredPath(ignored: ReadonlySet<string>, rel: string): boolean {
	if (ignored.has(rel)) return true;
	for (const entry of ignored) {
		if (entry.endsWith("/") && rel.startsWith(entry)) return true;
	}
	return false;
}

function appendPart(parts: string[], files: Set<string>, rel: string, diff: string): void {
	if (diff.trim().length === 0) return;
	parts.push(diff.endsWith("\n") ? diff : `${diff}\n`);
	files.add(rel);
}

/**
 * Collect the run's net patch. Never throws and never mutates the workspace: every
 * git invocation is read-only.
 */
export function collectRecoverablePatch(baseline: RecoverablePatchBaseline): RecoverablePatchResult {
	if (baseline.captureError !== undefined) {
		return { status: "collection-failed", error: baseline.captureError };
	}
	if (baseline.baselineRef === null) {
		return {
			status: "unavailable",
			workspace: baseline.workspace,
			reason: baseline.unavailableReason ?? "workspace is not a git work tree with a baseline commit",
		};
	}
	const scratch: DiffScratch = { dir: "", counter: 0 };
	try {
		const root = baseline.workspace;
		const parts: string[] = [];
		const files = new Set<string>();
		// The collector reads the worktree: clear configured helpers, filters, fsmonitor,
		// order files, and index refresh exactly like the inert worktree-read path.
		const collectionEnv: Record<string, string> = { ...inertGitConfigEnv(root) };
		scratch.dir = createRecoveryTempRoot([root], "gjc-recoverable-diff-");
		if (baseline.objectDir !== null) {
			collectionEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(baseline.objectDir, "objects");
		}
		// Baseline-untracked paths are reconciled against their saved snapshots below,
		// even if the run staged them. Exclude them from the tree-relative diff so an
		// unchanged staged file is neither reported as new nor duplicated.
		const baselineUntrackedExcludes = [...baseline.untracked.keys()].map(rel => `:(exclude,literal)${rel}`);
		const trackedSpec = ["--", ".", ...baselineUntrackedExcludes];

		// Validate every baseline-tracked path before Git reads the worktree. A parent
		// directory replaced by a symlink to an external directory must fail collection
		// closed before `git diff` can include external contents.
		const trackedPaths = gitPaths(root, ["ls-tree", "-r", "-z", "--name-only", baseline.baselineRef], collectionEnv);
		assertNoSymlinkedAncestors(root, trackedPaths);

		const tracked = git(
			root,
			["diff", ...DIFF_FLAGS, "--binary", baseline.baselineRef, ...trackedSpec],
			collectionEnv,
		);
		if (tracked.trim().length > 0) {
			parts.push(tracked.endsWith("\n") ? tracked : `${tracked}\n`);
			const names = gitPaths(
				root,
				["diff", "--name-only", "-z", ...DIFF_FLAGS, baseline.baselineRef, ...trackedSpec],
				collectionEnv,
			);
			for (const name of names) files.add(name);
		}

		const currentUntracked = new Set(
			gitPaths(root, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"], collectionEnv),
		);
		// A file first created after baseline under an ignore rule is absent from both
		// baseline inventories. Include newly appearing ignored paths as run-created
		// candidates; paths already covered by the baseline ignore inventory stay
		// excluded so pre-existing ignored contents are never emitted.
		const runCreatedIgnored = new Set<string>();
		for (const entry of gitPaths(
			root,
			["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--full-name"],
			collectionEnv,
		)) {
			if (baselineIgnoredPath(baseline.ignored, entry)) continue;
			if (entry.endsWith("/")) {
				for (const rel of gitPaths(
					root,
					["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--full-name", "--", entry],
					collectionEnv,
				)) {
					if (!baselineIgnoredPath(baseline.ignored, rel) && !baseline.untracked.has(rel)) {
						runCreatedIgnored.add(rel);
					}
				}
			} else if (!baseline.untracked.has(entry)) {
				runCreatedIgnored.add(entry);
			}
		}
		const candidates = [...new Set([...baseline.untracked.keys(), ...currentUntracked, ...runCreatedIgnored])].sort();
		let collectionBytes = 0;
		for (const rel of candidates) {
			const entry = baseline.untracked.get(rel);
			const present = currentUntracked.has(rel) || runCreatedIgnored.has(rel);
			// Enforce both per-file and aggregate budgets before reading any snapshot so a
			// large or sparse file created after baseline capture cannot exhaust memory.
			const allowance = Math.max(
				0,
				Math.min(MAX_RECOVERABLE_BASELINE_FILE_BYTES, MAX_RECOVERABLE_BASELINE_TOTAL_BYTES - collectionBytes),
			);

			let snapshot: PathSnapshot;
			try {
				snapshot = inspectWorkspacePath(root, rel, allowance);
			} catch (error) {
				throw new Error(`could not inspect ${rel}: ${errorMessage(error)}`);
			}
			if (snapshot.kind === "oversized") {
				throw new Error(snapshotLimitError(rel, snapshot.size, allowance, "collection"));
			}

			if (entry === undefined) {
				if (!present) continue;
				// A path Git already ignored at baseline cannot be proven run-created: emitting
				// its pre-existing contents as a new file would make the net delta unfaithful.
				if (baselineIgnoredPath(baseline.ignored, rel)) continue;
				// Never open or diff a special file: a FIFO created by the run is not diffable.
				if (snapshot.kind === "missing" || snapshot.kind === "special") continue;
				if (snapshot.kind === "file") collectionBytes += snapshot.contents.length;
				const newPath = materializeSnapshot(scratch, snapshot);
				const diff = newFileDiff(root, rel, newPath, snapshot.kind === "symlink");
				appendPart(parts, files, rel, diff);
				continue;
			}

			if (snapshot.kind === "missing") {
				const oldPath = baselineSnapshotPath(baseline, rel, entry, scratch);
				const diff = deletedFileDiff(root, rel, oldPath, entry.kind === "symlink");
				appendPart(parts, files, rel, diff);
				continue;
			}
			// A special file replacing a baseline path (for example a FIFO) is not
			// diffable and must never be opened; skip it like a new special file.
			if (snapshot.kind === "special") continue;
			if (snapshot.kind === "file") collectionBytes += snapshot.contents.length;

			// Present but no longer listed by `ls-files --others`: the path became ignored
			// during the run. It is still this run's change, so compare it with the baseline.
			const sameKind = snapshot.kind === entry.kind;
			if (sameKind && snapshot.kind === "symlink" && snapshot.target === entry.linkTarget) continue;
			if (sameKind && snapshot.kind === "file" && sha256(snapshot.contents) === entry.sha256) {
				if (snapshot.mode !== entry.mode) {
					appendPart(parts, files, rel, modeOnlyDiff(rel, entry.mode, snapshot.mode));
				}
				continue;
			}

			const oldPath = baselineSnapshotPath(baseline, rel, entry, scratch);
			const newPath = materializeSnapshot(scratch, snapshot);
			let diff: string;
			if (entry.kind === "file" && snapshot.kind === "file") {
				diff = normalizeNoIndexDiff(noIndexDiff(root, oldPath, newPath), rel, "modified");
			} else if (entry.kind === "symlink" && snapshot.kind === "symlink") {
				diff = modifiedSymlinkDiff(root, rel, oldPath, newPath);
			} else if (entry.kind === "file" && snapshot.kind === "symlink") {
				diff = joinPatchParts(deletedFileDiff(root, rel, oldPath, false), newFileDiff(root, rel, newPath, true));
			} else {
				diff = joinPatchParts(deletedFileDiff(root, rel, oldPath, true), newFileDiff(root, rel, newPath, false));
			}
			appendPart(parts, files, rel, diff);
		}

		const patch = parts.join("");
		if (patch.length === 0) return { status: "empty" };
		return {
			status: "patch",
			workspace: root,
			patch,
			files: [...files].sort(),
			bytes: Buffer.byteLength(patch),
			sha256: sha256(patch),
			attribution: RECOVERABLE_PATCH_ATTRIBUTION,
		};
	} catch (error) {
		return { status: "collection-failed", error: errorMessage(error) };
	} finally {
		if (scratch.dir.length > 0) {
			try {
				fs.rmSync(scratch.dir, { recursive: true, force: true });
			} catch {
				// Scratch cleanup never changes the collection result.
			}
		}
	}
}

/**
 * Merge the results collected from every workspace the run entered. A collection
 * failure dominates, and an unavailable scope is never reported as "no changes":
 * only a scope that could not capture a baseline can hide the run's edits. Results
 * from multiple repositories stay root-scoped; they are never flattened into one
 * root-relative patch.
 */
export function combineRecoverablePatches(results: RecoverablePatchResult[]): RecoverablePatchResult {
	const failure = results.find(result => result.status === "collection-failed");
	if (failure) return failure;
	const patches = results.filter(
		(result): result is Extract<RecoverablePatchResult, { status: "patch" }> => result.status === "patch",
	);
	const unavailable: RecoverablePatchUnavailable[] = results
		.filter(
			(result): result is Extract<RecoverablePatchResult, { status: "unavailable" }> =>
				result.status === "unavailable",
		)
		.map(result => ({ workspace: result.workspace, reason: result.reason }));
	if (patches.length === 0) {
		const first = unavailable[0];
		return first === undefined ? { status: "empty" } : { status: "unavailable", ...first };
	}
	if (patches.length === 1 && unavailable.length === 0) return patches[0]!;
	return {
		status: "patches",
		patches: patches.map(({ workspace, patch, files, bytes, sha256: digest, attribution }) => ({
			workspace,
			patch,
			files,
			bytes,
			sha256: digest,
			attribution,
		})),
		...(unavailable.length > 0 ? { unavailable } : {}),
	};
}
