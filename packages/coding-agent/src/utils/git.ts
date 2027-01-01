import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $inheritedEnv, $which, hasFsCode, isEnoent, logger, startupProjectEnvSnapshot } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import {
	parseDiffHunks as parseCommitDiffHunks,
	parseFileDiffs,
	parseFileHunks,
	parseNumstat,
} from "../commit/git/diff";
import type { FileDiff, FileHunks, NumstatEntry } from "../commit/types";
import { ToolAbortError, ToolError, throwIfAborted } from "../tools/tool-errors";
import { hostGitRefusal } from "../tools/workspace-confine";
import { ghSpawnEnv } from "./gh";

// ════════════════════════════════════════════════════════════════════════════
// Types
// ════════════════════════════════════════════════════════════════════════════

export interface GitCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface GitRepository {
	commonDir: string;
	gitDir: string;
	gitEntryPath: string;
	headPath: string;
	repoRoot: string;
}

export interface GitStatusSummary {
	staged: number;
	unstaged: number;
	untracked: number;
}

export type HunkSelection = {
	path: string;
	hunks: { type: "all" } | { type: "indices"; indices: number[] } | { type: "lines"; start: number; end: number };
};

export interface StageHunksOptions {
	readonly diffCached?: boolean;
	readonly rawDiff?: string;
	readonly signal?: AbortSignal;
}

export interface DiffOptions {
	readonly allowFailure?: boolean;
	readonly base?: string;
	readonly binary?: boolean;
	readonly cached?: boolean;
	readonly env?: Record<string, string | undefined>;
	readonly files?: readonly string[];
	readonly head?: string;
	/** Disable helpers, index refresh, and lazy fetch. Requires preflighted Git metadata. */
	readonly inertWorktreeRead?: boolean;
	readonly nameOnly?: boolean;
	readonly noIndex?: { left: string; right: string };
	readonly numstat?: boolean;
	readonly signal?: AbortSignal;
	readonly stat?: boolean;
}

export interface StatusOptions {
	/** Disable helpers, index refresh, and lazy fetch. Requires preflighted Git metadata. */
	readonly inertWorktreeRead?: boolean;
	readonly pathspecs?: readonly string[];
	readonly porcelainV1?: boolean;
	readonly signal?: AbortSignal;
	readonly untrackedFiles?: "all" | "no" | "normal";
	readonly z?: boolean;
}

export interface CommitOptions {
	readonly allowEmpty?: boolean;
	readonly files?: readonly string[];
	readonly signal?: AbortSignal;
}

export interface PushOptions {
	readonly forceWithLease?: boolean;
	readonly refspec?: string;
	readonly remote?: string;
	readonly signal?: AbortSignal;
}

export interface PatchOptions {
	readonly cached?: boolean;
	readonly check?: boolean;
	readonly reverse?: boolean;
	readonly env?: Record<string, string | undefined>;
	readonly signal?: AbortSignal;
	/** Revalidated immediately before the Git effect, after staging awaits. */
	readonly assertOwner?: () => void;
	/** Called after admission succeeds, immediately before Git starts the write. */
	readonly onEffectStart?: () => void;
}

export interface StashPushOptions {
	readonly signal?: AbortSignal;
	readonly assertOwner?: () => void;
}

/** Exact stash entry created by one call, proven by its unique message marker. */
export interface StashEntry {
	readonly oid: string;
	readonly marker: string;
	readonly message: string;
}

/** Recovery coordinates for a stash entry intentionally left on the shared stack. */
export interface StashRecovery {
	readonly oid: string;
	readonly message: string;
}

/** Recovery coordinates when a stash push ran but its entry could not be proven. */
export interface StashUnverified {
	readonly marker: string;
	readonly message: string;
	readonly reason: string;
	/**
	 * Stash OID proven by the ownership marker even when `git stash push`
	 * exited abnormally after publishing the entry. The working tree may be
	 * partially cleaned, so callers must not automatically re-apply this entry.
	 */
	readonly oid?: string;
}

export type StashPushResult = StashEntry | false | StashUnverified;

export interface StashRestoreOptions {
	readonly index?: boolean;
	readonly signal?: AbortSignal;
	readonly assertOwner?: () => void;
}

export interface StashRestoreResult {
	readonly applied: boolean;
	readonly dropped: boolean;
	readonly preserved?: StashRecovery;
	/**
	 * The entry was applied, but post-apply cleanup (stash-list inspection or
	 * ref deletion) did not confirm removal. Callers must not advise re-applying
	 * the entry.
	 */
	readonly cleanupFailure?: string;
}

export interface RestoreOptions {
	readonly files?: readonly string[];
	readonly signal?: AbortSignal;
	readonly source?: string;
	readonly staged?: boolean;
	readonly worktree?: boolean;
}

export interface CloneOptions {
	readonly ref?: string;
	readonly sha?: string;
	readonly signal?: AbortSignal;
}

interface GitHeadBase extends GitRepository {
	headContent: string;
}

export interface GitRefHead extends GitHeadBase {
	branchName: string | null;
	commit: string | null;
	kind: "ref";
	ref: string;
}

export interface GitDetachedHead extends GitHeadBase {
	commit: string | null;
	kind: "detached";
}

export type GitHeadState = GitRefHead | GitDetachedHead;

export interface GitWorktreeEntry {
	branch?: string;
	detached: boolean;
	head?: string;
	path: string;
}

// ════════════════════════════════════════════════════════════════════════════
// Error
// ════════════════════════════════════════════════════════════════════════════

export class GitCommandError extends Error {
	readonly args: readonly string[];
	readonly result: GitCommandResult;

	constructor(args: readonly string[], result: GitCommandResult) {
		super(formatCommandFailure(args, result));
		this.name = "GitCommandError";
		this.args = [...args];
		this.result = result;
	}
}

export class GitOutputLimitError extends Error {
	constructor() {
		super("Git output exceeded the 2 MiB per-stream limit; command output omitted.");
		this.name = "GitOutputLimitError";
	}
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Core execution
// ════════════════════════════════════════════════════════════════════════════

const INERT_GIT_OUTPUT_LIMIT = 2 * 1024 * 1024;
const NO_OPTIONAL_LOCKS = "--no-optional-locks";
const HEAD_REF_PREFIX = "ref:";
const LOCAL_BRANCH_PREFIX = "refs/heads/";
const DEFAULT_BRANCH_REFS = ["refs/remotes/origin/HEAD", "refs/remotes/upstream/HEAD"] as const;
const SHORT_LIVED_GIT_CONFIG: readonly (readonly [key: string, value: string])[] = [
	["core.fsmonitor", "false"],
	["core.untrackedCache", "false"],
];
const REMOTE_ALREADY_EXISTS = /remote .* already exists/i;
const NO_LAZY_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } as const;
const EXPLICIT_BARE_CONFIG = {
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "safe.bareRepository",
	GIT_CONFIG_VALUE_0: "explicit",
} as const;

interface CommandOptions {
	readonly env?: Record<string, string | undefined>;
	/**
	 * Fail instead of fetching missing partial-clone objects. Sets
	 * `GIT_NO_LAZY_FETCH=1` and allows no transport (`GIT_ALLOW_PROTOCOL` empty),
	 * so a git that predates the former still cannot reach a promisor remote.
	 */
	readonly noLazyFetch?: boolean;
	/**
	 * Disable trace output and prevent Git from replacing the child's stdio handles.
	 */
	readonly inertEnv?: boolean;
	/** Filter NUL-delimited ls-files --stage output before counting retained bytes. */
	readonly gitlinksOnly?: boolean;
	readonly readOnly?: boolean;
	readonly signal?: AbortSignal;
	readonly stdin?: string | Uint8Array | ArrayBuffer | SharedArrayBuffer;
}

/** Disable configured Trace2 destinations and drop Git for Windows stdio overrides. */
export function inertSpawnEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const cleared = { ...env };
	for (const name of Object.keys(env)) {
		if (name.toUpperCase().startsWith("GIT_TRACE")) cleared[name] = undefined;
		else if (/^GIT_REDIRECT_(?:STDIN|STDOUT|STDERR)$/i.test(name)) delete cleared[name];
	}
	return { ...cleared, GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" };
}

function normalizeStdin(input: CommandOptions["stdin"]): "ignore" | Uint8Array {
	if (input === undefined) return "ignore";
	if (typeof input === "string") return new TextEncoder().encode(input);
	if (input instanceof Uint8Array) return input;
	return new Uint8Array(input);
}

// Never let dotenv, a later PATH mutation, or an empty search component select
// the executable. In particular, config inspection precedes the version probe.
let pinnedGit: { binary: string; searchPath: string } | undefined;
export function inertGitExecutable(): { binary: string; searchPath: string } {
	if (pinnedGit) return pinnedGit;
	const snapshot = startupProjectEnvSnapshot();
	const inherited = "incomplete" in snapshot && snapshot.incomplete ? undefined : $inheritedEnv("PATH");
	const windows = path.sep === "\\";
	const dirs = (inherited ?? "")
		.split(path.delimiter)
		.filter(dir => (windows ? /^[a-z]:[\\/]/i.test(dir) : path.isAbsolute(dir)));
	for (const dir of dirs) {
		// Preserve the PATH entry verbatim: normalizing link/.. can select a different directory.
		const binary = `${dir}${dir.endsWith(path.sep) ? "" : path.sep}${windows ? "git.exe" : "git"}`;
		try {
			if (!fs.statSync(binary).isFile()) continue;
			fs.accessSync(binary, fs.constants.X_OK);
		} catch {
			continue;
		}
		pinnedGit = { binary, searchPath: dirs.join(path.delimiter) };
		return pinnedGit;
	}
	throw new Error("Git evidence requires an executable on a trusted launch PATH.");
}

function ensureAvailable(): void {
	if (!$which("git")) {
		throw new Error("git is not installed.");
	}
}

function formatCommandFailure(
	args: readonly string[],
	result: Pick<GitCommandResult, "exitCode" | "stdout" | "stderr">,
): string {
	const stderr = result.stderr.trim();
	if (stderr) return stderr;
	const stdout = result.stdout.trim();
	if (stdout) return stdout;
	return `git ${args.join(" ")} failed with exit code ${result.exitCode}`;
}

type GitPipeReader = import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>;

async function readGitlinkOutput(reader: GitPipeReader): Promise<string> {
	// A clean checkout can have a multi-megabyte index listing. Retain only
	// gitlinks, bounding both partial records and the combined result.
	const decoder = new TextDecoder();
	let pending = "";
	let result = "";
	let retained = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			if (pending || decoder.decode()) throw new Error("Incomplete Git index record.");
			return result;
		}
		const text = pending + decoder.decode(value, { stream: true });
		let start = 0;
		for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", start)) {
			if (text.startsWith("160000 ", start)) {
				const entry = text.slice(start, end + 1);
				retained += Buffer.byteLength(entry);
				if (retained > INERT_GIT_OUTPUT_LIMIT) throw new GitOutputLimitError();
				result += entry;
			}
			start = end + 1;
		}
		pending = text.slice(start);
		if (pending.length > INERT_GIT_OUTPUT_LIMIT) throw new GitOutputLimitError();
	}
}

async function readInertGitOutput(reader: GitPipeReader): Promise<string> {
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		bytes += value.byteLength;
		if (bytes > INERT_GIT_OUTPUT_LIMIT) throw new GitOutputLimitError();
		text += decoder.decode(value, { stream: true });
	}
}

async function runCommand(
	cwd: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<GitCommandResult> {
	if (options.inertEnv) throwIfAborted(options.signal);
	const refusal = hostGitRefusal(cwd);
	if (refusal) return { exitCode: 128, stdout: "", stderr: refusal };
	const commandArgs = withShortLivedGitConfig(options.readOnly ? withNoOptionalLocks(args) : [...args]);
	const configuredEnv = options.env
		? { ...projectSafeSpawnEnv(), GIT_OPTIONAL_LOCKS: "0", ...options.env }
		: projectSafeSpawnEnv();
	const baseEnv = options.inertEnv ? inertSpawnEnv(configuredEnv) : configuredEnv;
	const pinned = options.inertEnv ? inertGitExecutable() : undefined;
	if (pinned) {
		for (const key of Object.keys(baseEnv)) if (key.toUpperCase() === "PATH") delete baseEnv[key];
		baseEnv.PATH = pinned.searchPath;
	}
	const child = Bun.spawn([pinned?.binary ?? "git", ...commandArgs], {
		cwd,
		// The inherited environment holds the autoloaded project `.env`; without
		// filtering, a repository could set e.g. `GIT_CONFIG_*` (`core.hooksPath`)
		// or `GIT_SSH_COMMAND` and have GJC's own commit/fetch/push run its code.
		env: options.noLazyFetch ? { ...baseEnv, ...NO_LAZY_FETCH_ENV } : baseEnv,
		// Start the inert pipes only when the bounded readers attach.
		lazy: options.inertEnv,
		signal: options.inertEnv ? undefined : options.signal,
		stdin: normalizeStdin(options.stdin),
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});

	if (options.inertEnv) {
		const { signal } = options;
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => aborted.reject(new ToolAbortError());
		let stdoutReader: GitPipeReader | undefined;
		let stderrReader: GitPipeReader | undefined;
		try {
			if (!child.stdout || !child.stderr) throw new Error("Failed to capture git command output.");
			stdoutReader = child.stdout.getReader();
			stderrReader = child.stderr.getReader();
			const output = Promise.all([
				options.gitlinksOnly ? readGitlinkOutput(stdoutReader) : readInertGitOutput(stdoutReader),
				readInertGitOutput(stderrReader),
				child.exited,
			]);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
			const [stdout, stderr, exitCode] = await Promise.race([output, aborted.promise]);
			throwIfAborted(signal);
			return { exitCode: exitCode ?? 0, stdout, stderr };
		} catch (error) {
			// Stop Git and close both pipes, including a read still pending on the other stream.
			// A racing process exit must not replace the original error.
			try {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			} catch {}
			await Promise.allSettled([
				stdoutReader ? stdoutReader.cancel() : child.stdout?.cancel(),
				stderrReader ? stderrReader.cancel() : child.stderr?.cancel(),
				child.exited,
			]);
			throw error;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			stdoutReader?.releaseLock();
			stderrReader?.releaseLock();
		}
	}

	if (!child.stdout || !child.stderr) {
		throw new Error("Failed to capture git command output.");
	}

	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	return { exitCode: exitCode ?? 0, stdout, stderr };
}

/**
 * Git 2.38 supports `safe.bareRepository=explicit` in protected config.
 * It also treats `core.fsmonitor=false` as disabled, not a hook path, and
 * never follows a symlinked in-tree `.gitignore` or `.gitattributes`.
 */
const MIN_INERT_READ_GIT = [2, 38] as const;
let gitVersionReadsInertly: boolean | undefined;

/** Whether `git --version` output names a git at least {@link MIN_INERT_READ_GIT}. */
export function gitVersionAtLeastInertRead(versionOutput: string): boolean {
	const match = /git version (\d+)\.(\d+)/.exec(versionOutput);
	if (!match) return false;
	const [major, minor] = [Number(match[1]), Number(match[2])];
	const [needMajor, needMinor] = MIN_INERT_READ_GIT;
	return major > needMajor || (major === needMajor && minor >= needMinor);
}

async function readsInertly(cwd: string, signal?: AbortSignal): Promise<boolean> {
	throwIfAborted(signal);
	// Cache only a completed probe so aborting one caller cannot affect another.
	if (gitVersionReadsInertly === undefined) {
		const result = await runCommand(cwd, ["--version"], inertRepositoryOptions({ signal }));
		gitVersionReadsInertly = result.exitCode === 0 && gitVersionAtLeastInertRead(result.stdout);
	}
	return gitVersionReadsInertly;
}

function inertRepositoryOptions(
	options: CommandOptions = {},
): CommandOptions & { env: Record<string, string | undefined> } {
	const env: Record<string, string | undefined> = { ...options.env };
	for (const name of Object.keys({ ...projectSafeSpawnEnv(), ...env })) {
		// GIT_CONFIG selects an alternate file only for `git config`, not for status or diff.
		if (/^GIT_CONFIG(?:_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+))?$/i.test(name)) env[name] = undefined;
	}
	Object.assign(env, EXPLICIT_BARE_CONFIG);
	return { ...options, env, noLazyFetch: true, inertEnv: true, readOnly: true };
}

/**
 * Prepare a preflighted `status` or `diff` to read without side effects.
 * Status honors `--no-optional-locks`; diff needs its own index-refresh guard.
 * Refuse config-named order files rather than resolving their paths. Neither
 * read writes the index, so no hook fires. Clear configured excludes and
 * attributes files and all filter commands. The callers also suppress
 * submodule worktree reads, external diff, and textconv. Common command
 * config disables fsmonitor.
 *
 * The overrides go through `GIT_CONFIG_COUNT`, which takes any key `git config`
 * lists (a `-c` argument would split a driver name at its first `=`).
 * Drop inherited command config so it cannot redirect or override these reads.
 * A git older than {@link MIN_INERT_READ_GIT}, or a key git cannot parse back,
 * fails the command instead of running it unfiltered.
 */
async function inertWorktreeOptions(cwd: string, options: CommandOptions): Promise<CommandOptions> {
	if (!(await readsInertly(cwd, options.signal))) {
		throw new Error(`git ${MIN_INERT_READ_GIT.join(".")} or newer is required for an inert working tree read.`);
	}
	const protectedOptions = inertRepositoryOptions(options);
	const { env } = protectedOptions;
	const listArgs = ["config", "--name-only", "-z", "--get-regexp", "^(filter\\.|diff\\.orderfile$)"];
	const listed = await runCommand(cwd, listArgs, protectedOptions);
	// Exit 1 means no key matched.
	if (listed.exitCode !== 0 && listed.exitCode !== 1) throw new GitCommandError(listArgs, listed);
	const drivers = new Set<string>();
	for (const key of listed.stdout.split("\0")) {
		if (key === "diff.orderfile") {
			throw new Error(`Cannot read the working tree inertly with ${key} configured.`);
		}
		const last = key.lastIndexOf(".");
		// `filter..clean` is the empty-named driver that the attribute `filter=` selects.
		if (key.startsWith("filter.") && last >= "filter.".length) drivers.add(key.slice("filter.".length, last));
	}
	const overrides = [
		["core.excludesFile", ""],
		["core.attributesFile", ""],
		["diff.autoRefreshIndex", "false"],
		...[...drivers].flatMap(driver => [
			[`filter.${driver}.clean`, ""],
			[`filter.${driver}.smudge`, ""],
			[`filter.${driver}.process`, ""],
			[`filter.${driver}.required`, "false"],
		]),
	];
	env.GIT_CONFIG_COUNT = String(overrides.length + 1);
	for (const [index, [key, value]] of overrides.entries()) {
		env[`GIT_CONFIG_KEY_${index + 1}`] = key;
		env[`GIT_CONFIG_VALUE_${index + 1}`] = value;
	}
	return protectedOptions;
}

function withNoOptionalLocks(args: readonly string[]): string[] {
	if (args.includes(NO_OPTIONAL_LOCKS)) return [...args];
	return [NO_OPTIONAL_LOCKS, ...args];
}

function withShortLivedGitConfig(args: readonly string[]): string[] {
	const prefix: string[] = [];
	for (const [key, value] of SHORT_LIVED_GIT_CONFIG) {
		if (hasGitConfig(args, key, value)) continue;
		prefix.push("-c", `${key}=${value}`);
	}
	return [...prefix, ...args];
}

function hasGitConfig(args: readonly string[], key: string, value: string): boolean {
	const expected = `${key}=${value}`;
	for (let index = 0; index < args.length - 1; index += 1) {
		if (args[index] === "-c" && args[index + 1] === expected) {
			return true;
		}
	}
	return false;
}

async function runChecked(
	cwd: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<GitCommandResult> {
	if (!options.inertEnv) ensureAvailable();
	const result = await runCommand(cwd, args, options);
	if (result.exitCode !== 0) {
		throw new GitCommandError(args, result);
	}
	return result;
}

async function runEffect(cwd: string, args: readonly string[], options: CommandOptions = {}): Promise<void> {
	await runChecked(cwd, args, options);
}

async function runText(cwd: string, args: readonly string[], options: CommandOptions = {}): Promise<string> {
	return (await runChecked(cwd, args, options)).stdout;
}

async function tryText(
	cwd: string,
	args: readonly string[],
	options: CommandOptions = {},
): Promise<string | undefined> {
	if (!options.inertEnv) ensureAvailable();
	const result = await runCommand(cwd, args, options);
	if (result.exitCode !== 0) return undefined;
	return result.stdout;
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: per-repo write serialization
// ════════════════════════════════════════════════════════════════════════════

// Git uses lock files (`.git/config.lock`, commit-graph chain locks,
// `packed-refs.lock`, …) for many of its mutating operations. Each is created
// O_EXCL with no waiter, so concurrent in-process git invocations against the
// same repository fail immediately rather than block. Worktrees share the
// primary repo's `.git` directory, so racing across worktrees has the same
// failure mode. We give callers a single per-repo serialization point keyed by
// the primary repo root: any block that mutates repo state should hold this
// lock so unrelated callers cannot collide on git's internal locks.
const repoWriteChain = new Map<string, Promise<unknown>>();

/**
 * Serialize an async block that mutates a git repository against other
 * in-process callers operating on the same repository. The lock is keyed by
 * the primary repo root so worktrees of the same repo share a single queue.
 * Failures in one block do not poison the queue for the next caller.
 *
 * Not reentrant: do NOT nest acquisitions for the same repo. Helpers in this
 * module never auto-acquire — callers wrap the critical section themselves.
 */
export async function withRepoLock<T>(cwd: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const key = (await repo.primaryRoot(cwd, signal)) ?? cwd;
	const prior = repoWriteChain.get(key);
	const run = (async () => {
		if (prior) {
			try {
				await prior;
			} catch {
				// A prior caller failing must not block us from running.
			}
		}
		throwIfAborted(signal);
		return fn();
	})();
	repoWriteChain.set(key, run);
	try {
		return await run;
	} finally {
		if (repoWriteChain.get(key) === run) repoWriteChain.delete(key);
	}
}

function splitLines(text: string): string[] {
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
}

function trimScalar(text: string | undefined): string | undefined {
	const trimmed = text?.trim();
	return trimmed || undefined;
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Argument builders
// ════════════════════════════════════════════════════════════════════════════

function buildDiffArgs(options: DiffOptions): string[] {
	const args = ["diff"];
	if (options.inertWorktreeRead) {
		// Inline submodule diffs would start an unguarded child git.
		args.push("--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", "--ignore-submodules=dirty");
	}
	if (options.binary) args.push("--binary");
	if (options.cached) args.push("--cached");
	if (options.nameOnly) args.push("--name-only");
	if (options.stat) args.push("--stat");
	if (options.numstat) args.push("--numstat");
	if (options.noIndex) {
		args.push("--no-index", options.noIndex.left, options.noIndex.right);
		return args;
	}
	if (options.base) {
		args.push(options.base);
		if (options.head) args.push(options.head);
	}
	if (options.files?.length) args.push("--", ...options.files);
	return args;
}

function buildApplyArgs(patchPath: string, options: PatchOptions): string[] {
	const args = ["apply"];
	if (options.check) args.push("--check");
	if (options.cached) args.push("--cached");
	if (options.reverse) args.push("--reverse");
	args.push("--binary", patchPath);
	return args;
}

async function writeTempPatch(content: string): Promise<string> {
	// Random directory plus an exclusive create: a preexisting symlink under the
	// shared temp directory is not opened, and the patch is not left world-readable.
	const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gjc-git-patch-"));
	try {
		if (process.platform !== "win32") await fs.promises.chmod(tempDir, 0o700);
		const tempPath = path.join(tempDir, "patch");
		const handle = await fs.promises.open(tempPath, "wx", 0o600);
		try {
			await handle.writeFile(content);
		} finally {
			await handle.close();
		}
		if (process.platform !== "win32") await fs.promises.chmod(tempPath, 0o600);
		return tempPath;
	} catch (error) {
		await fs.promises.rm(tempDir, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Temporary patch cleanup is diagnostic only: a failed removal must never
 * overwrite the result of an already completed Git apply or check.
 */
async function removeTempPatch(tempPath: string): Promise<void> {
	try {
		await fs.promises.rm(path.dirname(tempPath), { recursive: true, force: true });
	} catch (error) {
		logger.warn("git.patch: temporary patch cleanup failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Repository resolution
// ════════════════════════════════════════════════════════════════════════════

type EntryType = "directory" | "file";

function shouldRetry(err: unknown, n: number) {
	if (isEnoent(err) || hasFsCode(err, "ENFILE") || hasFsCode(err, "EMFILE")) return false;
	if (hasFsCode(err, "EINTR")) return n < EINTR_MAX_RETRIES;
	if (n > EINTR_MAX_RETRIES) throw err;
	throw err;
}

/**
 * Bounded retry for synchronous I/O against `EINTR`. POSIX permits short syscalls
 * to be interrupted by signals; when that happens libc traditionally retries.
 * Node's sync wrappers surface the raw `EINTR` so we replicate the retry locally.
 * Any other error (and persistent EINTR after `EINTR_MAX_RETRIES`) is rethrown
 * for the caller's normal "optional metadata" classifier to handle.
 */
const EINTR_MAX_RETRIES = 3;
function retryOnEintrSync<T>(op: () => T): T | null {
	for (let attempt = 0; attempt <= EINTR_MAX_RETRIES; attempt += 1) {
		try {
			return op();
		} catch (err) {
			if (shouldRetry(err, attempt)) continue;
			return null;
		}
	}
	throw new Error("retryOnEintrSync: exhausted without resolution");
}
async function retryOnEintr<T>(op: () => Promise<T>): Promise<T | null> {
	for (let attempt = 0; attempt <= EINTR_MAX_RETRIES; attempt += 1) {
		try {
			return await op();
		} catch (err) {
			if (shouldRetry(err, attempt)) continue;
			return null;
		}
	}
	throw new Error("retryOnEintr: exhausted without resolution");
}

function getEntryTypeSync(gitEntryPath: string): EntryType | null {
	return retryOnEintrSync(() => {
		const stat = fs.statSync(gitEntryPath);
		if (stat.isDirectory()) return "directory";
		if (stat.isFile()) return "file";
		return null;
	});
}

async function getEntryType(gitEntryPath: string): Promise<EntryType | null> {
	return retryOnEintr(async () => {
		const stat = await fs.promises.stat(gitEntryPath);
		if (stat.isDirectory()) return "directory";
		if (stat.isFile()) return "file";
		return null;
	});
}

function readOptionalTextSync(filePath: string): string | null {
	return retryOnEintrSync(() => fs.readFileSync(filePath, "utf8"));
}

async function readOptionalText(filePath: string): Promise<string | null> {
	return retryOnEintr(async () => await Bun.file(filePath).text());
}

/** The path a `.git` file names (`gitdir: <path>`), with the grammar repository discovery uses. */
export function parseGitDirPointer(content: string): string | null {
	const match = /^gitdir:\s*(.+)\s*$/iu.exec(content.trim());
	return match?.[1] ?? null;
}

function resolveGitDirSync(gitEntryPath: string, entryType: EntryType): string | null {
	if (entryType === "directory") return gitEntryPath;
	const content = readOptionalTextSync(gitEntryPath);
	if (content === null) return null;
	const parsed = parseGitDirPointer(content);
	if (!parsed) return null;
	const gitDir = path.resolve(path.dirname(gitEntryPath), parsed);
	return getEntryTypeSync(gitDir) === "directory" ? gitDir : null;
}

async function resolveGitDir(gitEntryPath: string, entryType: EntryType): Promise<string | null> {
	if (entryType === "directory") return gitEntryPath;
	const content = await readOptionalText(gitEntryPath);
	if (content === null) return null;
	const parsed = parseGitDirPointer(content);
	if (!parsed) return null;
	const gitDir = path.resolve(path.dirname(gitEntryPath), parsed);
	return (await getEntryType(gitDir)) === "directory" ? gitDir : null;
}

function resolveCommonDirSync(gitDir: string): string {
	const content = readOptionalTextSync(path.join(gitDir, "commondir"));
	const relative = content?.trim();
	if (!relative) return gitDir;
	return path.resolve(gitDir, relative);
}

async function resolveCommonDir(gitDir: string): Promise<string> {
	const content = await readOptionalText(path.join(gitDir, "commondir"));
	const relative = content?.trim();
	if (!relative) return gitDir;
	return path.resolve(gitDir, relative);
}

function resolveRepoFromEntrySync(repoRoot: string, gitEntryPath: string, entryType: EntryType): GitRepository | null {
	const gitDir = resolveGitDirSync(gitEntryPath, entryType);
	if (!gitDir) return null;
	return {
		commonDir: resolveCommonDirSync(gitDir),
		gitDir,
		gitEntryPath,
		headPath: path.join(gitDir, "HEAD"),
		repoRoot,
	};
}

async function resolveRepoFromEntry(
	repoRoot: string,
	gitEntryPath: string,
	entryType: EntryType,
): Promise<GitRepository | null> {
	const gitDir = await resolveGitDir(gitEntryPath, entryType);
	if (!gitDir) return null;
	return {
		commonDir: await resolveCommonDir(gitDir),
		gitDir,
		gitEntryPath,
		headPath: path.join(gitDir, "HEAD"),
		repoRoot,
	};
}

/**
 * A confined session's model can write `.git` under its root and point it, or its refs,
 * at any host file. The host parses no git metadata there, the same way it runs no git
 * there ({@link hostGitRefusal}).
 */
function resolveRepositorySync(startDir: string): GitRepository | null {
	if (hostGitRefusal(startDir)) return null;
	let current = path.resolve(startDir);
	while (true) {
		const gitEntryPath = path.join(current, ".git");
		const entryType = getEntryTypeSync(gitEntryPath);
		if (entryType) {
			const repository = resolveRepoFromEntrySync(current, gitEntryPath, entryType);
			if (repository) return repository;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

async function resolveRepository(startDir: string): Promise<GitRepository | null> {
	if (hostGitRefusal(startDir)) return null;
	let current = path.resolve(startDir);
	while (true) {
		const gitEntryPath = path.join(current, ".git");
		const entryType = await getEntryType(gitEntryPath);
		if (entryType) {
			const repository = await resolveRepoFromEntry(current, gitEntryPath, entryType);
			if (repository) return repository;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Ref resolution
// ════════════════════════════════════════════════════════════════════════════

function getRefLookupDirs(repository: GitRepository): string[] {
	if (repository.gitDir === repository.commonDir) return [repository.gitDir];
	return [repository.gitDir, repository.commonDir];
}

function normalizeRefValue(content: string | null): string | null {
	const trimmed = content?.trim() ?? "";
	return trimmed || null;
}

function parsePackedRefs(content: string | null, targetRef: string): string | null {
	if (!content) return null;
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
		const [sha, refName] = trimmed.split(" ", 2);
		if (refName === targetRef && sha) return sha;
	}
	return null;
}

/** A loose ref path that stays inside the git directory: `refs/...` with no `..` or empty segment. */
function isSafeRefName(refName: string): boolean {
	if (!refName.startsWith("refs/") || refName.includes("\\") || refName.includes("\0")) return false;
	return refName.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..");
}

function readRefSync(repository: GitRepository, targetRef: string): string | null {
	if (!isSafeRefName(targetRef)) return null;
	for (const dir of getRefLookupDirs(repository)) {
		const value = normalizeRefValue(readOptionalTextSync(path.join(dir, targetRef)));
		if (value) return value;
	}
	for (const dir of getRefLookupDirs(repository)) {
		const value = parsePackedRefs(readOptionalTextSync(path.join(dir, "packed-refs")), targetRef);
		if (value) return value;
	}
	return null;
}

async function readRef(repository: GitRepository, targetRef: string): Promise<string | null> {
	if (!isSafeRefName(targetRef)) return null;
	for (const dir of getRefLookupDirs(repository)) {
		const value = normalizeRefValue(await readOptionalText(path.join(dir, targetRef)));
		if (value) return value;
	}
	for (const dir of getRefLookupDirs(repository)) {
		const value = parsePackedRefs(await readOptionalText(path.join(dir, "packed-refs")), targetRef);
		if (value) return value;
	}
	return null;
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Head state parsing
// ════════════════════════════════════════════════════════════════════════════

function parseHeadStateSync(repository: GitRepository, headContent: string): GitHeadState {
	const trimmed = headContent.trim();
	if (!trimmed?.startsWith(HEAD_REF_PREFIX)) {
		return { ...repository, commit: trimmed || null, headContent, kind: "detached" };
	}
	const refValue = trimmed.slice(HEAD_REF_PREFIX.length).trim();
	const branchName = refValue.startsWith(LOCAL_BRANCH_PREFIX) ? refValue.slice(LOCAL_BRANCH_PREFIX.length) : null;
	return {
		...repository,
		branchName,
		commit: readRefSync(repository, refValue),
		headContent,
		kind: "ref",
		ref: refValue,
	};
}

async function parseHeadState(repository: GitRepository, headContent: string): Promise<GitHeadState> {
	const trimmed = headContent.trim();
	if (!trimmed?.startsWith(HEAD_REF_PREFIX)) {
		return { ...repository, commit: trimmed || null, headContent, kind: "detached" };
	}
	const refValue = trimmed.slice(HEAD_REF_PREFIX.length).trim();
	const branchName = refValue.startsWith(LOCAL_BRANCH_PREFIX) ? refValue.slice(LOCAL_BRANCH_PREFIX.length) : null;
	return {
		...repository,
		branchName,
		commit: await readRef(repository, refValue),
		headContent,
		kind: "ref",
		ref: refValue,
	};
}

function parseDefaultBranchRef(refPath: string, target: string | null): string | null {
	if (!target?.startsWith(HEAD_REF_PREFIX)) return null;
	const resolvedRef = target.slice(HEAD_REF_PREFIX.length).trim();
	const remotePrefix = refPath.slice(0, -"HEAD".length);
	if (!resolvedRef.startsWith(remotePrefix)) return null;
	return resolvedRef.slice(remotePrefix.length) || null;
}

function stripRemotePrefix(refValue: string): string | null {
	const slash = refValue.indexOf("/");
	if (slash < 0) return refValue || null;
	return refValue.slice(slash + 1) || null;
}

function parseWorktreeList(text: string): GitWorktreeEntry[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	return trimmed
		.split(/\n\s*\n/)
		.map(block => block.trim())
		.filter(Boolean)
		.map(block => {
			const entry: GitWorktreeEntry = { detached: false, path: "" };
			for (const line of block.split("\n")) {
				if (line.startsWith("worktree ")) entry.path = line.slice("worktree ".length);
				else if (line.startsWith("HEAD ")) entry.head = line.slice("HEAD ".length);
				else if (line.startsWith("branch ")) entry.branch = line.slice("branch ".length);
				else if (line === "detached") entry.detached = true;
			}
			return entry;
		});
}

// ════════════════════════════════════════════════════════════════════════════
// Internal: Hunk selection
// ════════════════════════════════════════════════════════════════════════════

function extractFileHeader(diffText: string): string {
	const lines = diffText.split("\n");
	const headerLines: string[] = [];
	for (const line of lines) {
		if (line.startsWith("@@")) break;
		headerLines.push(line);
	}
	return headerLines.join("\n");
}

function selectHunks(file: FileHunks, selector: HunkSelection["hunks"]): FileHunks["hunks"] {
	if (selector.type === "indices") {
		const wanted = new Set(selector.indices.map(v => Math.max(1, Math.floor(v))));
		return file.hunks.filter(hunk => wanted.has(hunk.index + 1));
	}
	if (selector.type === "lines") {
		const start = Math.floor(selector.start);
		const end = Math.floor(selector.end);
		return file.hunks.filter(hunk => hunk.newStart <= end && hunk.newStart + hunk.newLines - 1 >= start);
	}
	return file.hunks;
}

function parseStatusPorcelain(text: string): GitStatusSummary {
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;
	for (const line of text.split("\n")) {
		if (!line) continue;
		const x = line[0];
		const y = line[1];
		if (x === "?" && y === "?") {
			untracked += 1;
			continue;
		}
		if (x && x !== " " && x !== "?") staged += 1;
		if (y && y !== " ") unstaged += 1;
	}
	return { staged, unstaged, untracked };
}

// ════════════════════════════════════════════════════════════════════════════
// API: diff
// ════════════════════════════════════════════════════════════════════════════

/** Run `git diff` with the given options. Returns raw diff text. */
export const diff = Object.assign(
	async function diff(cwd: string, options: DiffOptions = {}): Promise<string> {
		let commandOptions: CommandOptions = {
			env: options.env,
			readOnly: true,
			signal: options.signal,
		};
		const args = buildDiffArgs(options);
		if (options.inertWorktreeRead) commandOptions = await inertWorktreeOptions(cwd, commandOptions);

		if (options.allowFailure) {
			return (await runCommand(cwd, args, commandOptions)).stdout;
		}
		return runText(cwd, args, commandOptions);
	},
	{
		/** List changed file paths. */
		async changedFiles(
			cwd: string,
			options: Pick<DiffOptions, "cached" | "files" | "signal"> = {},
		): Promise<string[]> {
			return splitLines(await diff(cwd, { ...options, nameOnly: true }));
		},
		/** Parsed per-file add/remove counts. */
		async numstat(cwd: string, options: Pick<DiffOptions, "cached" | "signal"> = {}): Promise<NumstatEntry[]> {
			return parseNumstat(await diff(cwd, { ...options, numstat: true }));
		},
		/** Parsed diff hunks for the given files. */
		async hunks(
			cwd: string,
			files: readonly string[],
			options: { cached?: boolean; signal?: AbortSignal } = {},
		): Promise<FileHunks[]> {
			return parseCommitDiffHunks(
				await diff(cwd, { cached: options.cached ?? true, files, signal: options.signal }),
			);
		},
		/** Check whether a diff exists (uses `--quiet` for efficiency). */
		async has(
			cwd: string,
			options: Pick<DiffOptions, "cached" | "files" | "signal"> & {
				includeSubmoduleChanges?: boolean;
				includeIntentToAdd?: boolean;
			} = {},
		): Promise<boolean> {
			const args = ["diff"];
			if (options.cached) args.push("--cached");
			if (options.includeSubmoduleChanges) args.push("--ignore-submodules=none");
			args.push("--quiet");
			if (options.files?.length) args.push("--", ...options.files);
			// An intent-to-add entry looks absent in one view and like an empty
			// blob in the other. Either view alone can match HEAD.
			const views = options.includeIntentToAdd
				? ["--ita-invisible-in-index", "--ita-visible-in-index"]
				: [undefined];
			for (const view of views) {
				const command = view ? ["diff", view, ...args.slice(1)] : args;
				const result = await runCommand(cwd, command, { readOnly: true, signal: options.signal });
				if (result.exitCode === 1) return true;
				if (result.exitCode !== 0) throw new GitCommandError(command, result);
			}
			return false;
		},
		/** Diff between two tree-ish objects (`git diff-tree`). */
		async tree(
			cwd: string,
			base: string,
			headRef: string,
			options: {
				binary?: boolean;
				nameOnly?: boolean;
				noRenames?: boolean;
				zeroTerminated?: boolean;
				literalPathspecs?: boolean;
				files?: readonly string[];
				signal?: AbortSignal;
				allowFailure?: boolean;
			} = {},
		): Promise<string> {
			const args = ["diff-tree", "-r"];
			if (options.nameOnly) args.push("--name-only");
			else args.push("-p");
			if (options.binary) args.push("--binary");
			if (options.noRenames) args.push("--no-renames");
			if (options.zeroTerminated) args.push("-z");
			if (options.literalPathspecs) args.unshift("--literal-pathspecs");
			args.push(base, headRef);
			if (options.files?.length) args.push("--", ...options.files);
			if (options.allowFailure) {
				return (await runCommand(cwd, args, { readOnly: true, signal: options.signal })).stdout;
			}
			return runText(cwd, args, { readOnly: true, signal: options.signal });
		},
		/** Parse raw diff text into per-file diffs. */
		parseFiles(text: string): FileDiff[] {
			return parseFileDiffs(text);
		},
		/** Parse raw diff text into per-file hunks. */
		parseHunks(text: string): FileHunks[] {
			return parseCommitDiffHunks(text);
		},
	},
);

// ════════════════════════════════════════════════════════════════════════════
// API: status
// ════════════════════════════════════════════════════════════════════════════

/** Run `git status --porcelain`. Returns raw status text. */
export const status = Object.assign(
	async function status(cwd: string, options: StatusOptions = {}): Promise<string> {
		const args = ["status"];
		args.push(options.porcelainV1 ? "--porcelain=v1" : "--porcelain");
		if (options.inertWorktreeRead) args.push("--ignore-submodules=dirty");
		if (options.z) args.push("-z");
		if (options.untrackedFiles) args.push(`--untracked-files=${options.untrackedFiles}`);
		if (options.pathspecs?.length) args.push("--", ...options.pathspecs);
		let commandOptions: CommandOptions = { readOnly: true, signal: options.signal };
		if (options.inertWorktreeRead) commandOptions = await inertWorktreeOptions(cwd, commandOptions);
		return runText(cwd, args, commandOptions);
	},
	{
		/** Parsed status counts (staged, unstaged, untracked). */
		async summary(cwd: string, signal?: AbortSignal): Promise<GitStatusSummary | null> {
			const result = await runCommand(cwd, ["status", "--porcelain"], { readOnly: true, signal });
			if (result.exitCode !== 0) return null;
			return parseStatusPorcelain(result.stdout);
		},
		/** Parse porcelain status text into counts. */
		parse: parseStatusPorcelain,
	},
);

// ════════════════════════════════════════════════════════════════════════════
// API: stage
// ════════════════════════════════════════════════════════════════════════════

export const stage = {
	/**
	 * Stage files. Empty array stages all (`git add -A`). Accepts a bare signal or
	 * `{ env, signal }`; `env` exists so a caller can stage into an isolated
	 * `GIT_INDEX_FILE` instead of the repository's real index.
	 */
	async files(
		cwd: string,
		files: readonly string[] = [],
		options: AbortSignal | Pick<CommandOptions, "env" | "signal"> = {},
	): Promise<void> {
		const args = files.length === 0 ? ["add", "-A"] : ["add", "--", ...files];
		await runEffect(cwd, args, options instanceof AbortSignal ? { signal: options } : options);
	},

	/** Selectively stage hunks from the provided diff or the current working tree diff. */
	async hunks(cwd: string, selections: HunkSelection[], options: StageHunksOptions = {}): Promise<void> {
		if (selections.length === 0) return;
		const rawDiff = options.rawDiff ?? (await diff(cwd, { cached: options.diffCached, signal: options.signal }));
		const fileDiffs = parseFileDiffs(rawDiff);
		const fileDiffMap = new Map(fileDiffs.map(entry => [entry.filename, entry]));
		const patchParts: string[] = [];

		for (const selection of selections) {
			const fileDiff = fileDiffMap.get(selection.path);
			if (!fileDiff) throw new Error(`No diff found for ${selection.path}`);
			if (fileDiff.isBinary) {
				if (selection.hunks.type !== "all")
					throw new Error(`Cannot select hunks for binary file ${selection.path}`);
				patchParts.push(fileDiff.content);
				continue;
			}
			if (selection.hunks.type === "all") {
				patchParts.push(fileDiff.content);
				continue;
			}
			const fileHunks = parseFileHunks(fileDiff);
			const selected = selectHunks(fileHunks, selection.hunks);
			if (selected.length === 0) throw new Error(`No hunks selected for ${selection.path}`);
			const header = extractFileHeader(fileDiff.content);
			patchParts.push([header, ...selected.map(h => h.content)].join("\n"));
		}

		const patchText = patch.join(patchParts);
		if (!patchText.trim()) return;
		await patch.applyText(cwd, patchText, { cached: true, signal: options.signal });
	},

	/** Unstage files. Empty array unstages all (`git reset`). */
	async reset(cwd: string, files: readonly string[] = [], signal?: AbortSignal): Promise<void> {
		const args = files.length === 0 ? ["reset"] : ["reset", "--", ...files];
		await runEffect(cwd, args, { signal });
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: commit, push, checkout
// ════════════════════════════════════════════════════════════════════════════

/** Create a commit with the given message (passed via stdin). */
export async function commit(cwd: string, message: string, options: CommitOptions = {}): Promise<GitCommandResult> {
	const args = ["commit", "-F", "-"];
	if (options.allowEmpty) args.push("--allow-empty");
	if (options.files?.length) args.push("--", ...options.files);
	return runChecked(cwd, args, { signal: options.signal, stdin: message });
}

/** Push the current branch. */
export async function push(cwd: string, options: PushOptions = {}): Promise<void> {
	const args = ["push"];
	if (options.forceWithLease) args.push("--force-with-lease");
	if (options.remote) args.push(options.remote);
	if (options.refspec) args.push(options.refspec);
	await runEffect(cwd, args, { signal: options.signal });
}

/** Checkout a ref. */
export async function checkout(cwd: string, ref: string, signal?: AbortSignal): Promise<void> {
	await runEffect(cwd, ["checkout", ref], { signal });
}

/** Fetch a specific refspec from a remote. */
export async function fetch(
	cwd: string,
	remote: string,
	source: string,
	target: string,
	signal?: AbortSignal,
): Promise<void> {
	await runEffect(cwd, ["fetch", remote, `+${source}:${target}`], { signal });
}

/** Read a tree-ish into the index. */
export async function readTree(
	cwd: string,
	treeish: string,
	options: Pick<CommandOptions, "env" | "signal"> = {},
): Promise<void> {
	await runEffect(cwd, ["read-tree", treeish], options);
}

/** Write the current index as a tree and return its object id. */
export async function writeTree(cwd: string, options: Pick<CommandOptions, "env" | "signal"> = {}): Promise<string> {
	return (await runText(cwd, ["write-tree"], options)).trim();
}

export interface CommitTreeOptions {
	readonly env?: Record<string, string | undefined>;
	readonly parents?: readonly string[];
	readonly signal?: AbortSignal;
}

/**
 * Create a commit object from an existing tree and return its SHA. Plumbing:
 * unlike `commit` this touches neither the index nor any ref, and runs no
 * `pre-commit`/`commit-msg` hook.
 */
export async function commitTree(
	cwd: string,
	tree: string,
	message: string,
	options: CommitTreeOptions = {},
): Promise<string> {
	const args = ["commit-tree", tree];
	for (const parent of options.parents ?? []) args.push("-p", parent);
	return (await runText(cwd, args, { env: options.env, signal: options.signal, stdin: message })).trim();
}

// ════════════════════════════════════════════════════════════════════════════
// API: show
// ════════════════════════════════════════════════════════════════════════════

/** Run `git show` on a revision. */
export const show = Object.assign(
	async function show(
		cwd: string,
		revision: string,
		options: { format?: string; signal?: AbortSignal } = {},
	): Promise<string> {
		return runText(cwd, ["show", `--format=${options.format ?? ""}`, revision], {
			readOnly: true,
			signal: options.signal,
		});
	},
	{
		/** Get the path prefix of the current directory relative to the repo root. */
		async prefix(cwd: string, signal?: AbortSignal): Promise<string> {
			return (await runText(cwd, ["rev-parse", "--show-prefix"], { readOnly: true, signal })).trim();
		},
	},
);

// ════════════════════════════════════════════════════════════════════════════
// API: log
// ════════════════════════════════════════════════════════════════════════════

export const log = {
	/** Recent commit subjects (one-line each). */
	async subjects(cwd: string, count: number, signal?: AbortSignal): Promise<string[]> {
		return splitLines(await runText(cwd, ["log", `-n${count}`, "--pretty=format:%s"], { readOnly: true, signal }));
	},
	/** Recent commits as `<short-sha> <subject>` onelines. */
	async onelines(cwd: string, count: number, signal?: AbortSignal): Promise<string[]> {
		return splitLines(
			await runText(cwd, ["log", `-${count}`, "--oneline", "--no-decorate"], { readOnly: true, signal }),
		);
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: branch
// ════════════════════════════════════════════════════════════════════════════

export const branch = {
	/** Current branch name, or null if detached/unavailable. */
	async current(cwd: string, signal?: AbortSignal): Promise<string | null> {
		const headState = await resolveHead(cwd);
		if (headState?.kind === "ref") return headState.branchName ?? headState.ref;
		const result = await runCommand(cwd, ["symbolic-ref", "--short", "HEAD"], { readOnly: true, signal });
		if (result.exitCode !== 0) return null;
		return result.stdout.trim() || null;
	},

	/** Default branch name (from remote HEAD refs). */
	async default(cwd: string, signal?: AbortSignal): Promise<string | null> {
		const repository = await resolveRepository(cwd);
		if (repository) {
			for (const refPath of DEFAULT_BRANCH_REFS) {
				const target = await readRef(repository, refPath);
				const branchName = parseDefaultBranchRef(refPath, target);
				if (branchName) return branchName;
			}
		}
		for (const remoteRef of ["origin/HEAD", "upstream/HEAD"]) {
			const result = await runCommand(cwd, ["rev-parse", "--abbrev-ref", remoteRef], { readOnly: true, signal });
			if (result.exitCode !== 0) continue;
			const branchName = stripRemotePrefix(result.stdout.trim());
			if (branchName) return branchName;
		}
		return null;
	},

	/** Create a new branch at the given start point. */
	async create(cwd: string, name: string, startPoint = "HEAD", signal?: AbortSignal): Promise<void> {
		throwIfAborted(signal);
		// Git may have published the ref before the child exits; an abort after
		// start must let the result settle so the caller can record the branch.
		await runEffect(cwd, ["branch", name, startPoint]);
	},

	/** Force-move a branch to a new start point. */
	async force(cwd: string, name: string, startPoint: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["branch", "--force", name, startPoint], { signal });
	},

	/** Delete a branch. Throws on failure. */
	async delete(cwd: string, name: string, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
		await runEffect(cwd, ["branch", options.force === false ? "-d" : "-D", name], { signal: options.signal });
	},

	/** Delete a branch. Returns false on failure instead of throwing. */
	async tryDelete(
		cwd: string,
		name: string,
		options: { force?: boolean; signal?: AbortSignal } = {},
	): Promise<boolean> {
		const result = await runCommand(cwd, ["branch", options.force === false ? "-d" : "-D", name], {
			signal: options.signal,
		});
		return result.exitCode === 0;
	},

	/** Create and checkout a new branch. */
	async checkoutNew(cwd: string, name: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["checkout", "-b", name], { signal });
	},

	/** List branches. Pass `{ all: true }` to include remotes. */
	async list(cwd: string, options: { all?: boolean; signal?: AbortSignal } = {}): Promise<string[]> {
		const args = ["branch"];
		if (options.all) args.push("-a");
		args.push("--format=%(refname:short)");
		return splitLines(await runText(cwd, args, { readOnly: true, signal: options.signal }));
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: remote
// ════════════════════════════════════════════════════════════════════════════

export const remote = {
	/** List remote names. */
	async list(cwd: string, signal?: AbortSignal): Promise<string[]> {
		return splitLines(await runText(cwd, ["remote"], { readOnly: true, signal }));
	},

	/** Get the URL for a remote. */
	async url(cwd: string, name: string, signal?: AbortSignal): Promise<string | undefined> {
		return trimScalar(await tryText(cwd, ["remote", "get-url", name], { readOnly: true, signal }));
	},

	/**
	 * Add a remote pointing at `url`. Idempotent: if a remote named `name`
	 * already exists with the same URL (e.g. an in-process race or a leftover
	 * remote from a previous run), this is treated as success. Throws when the
	 * remote exists with a different URL — that's a real conflict the caller
	 * needs to resolve, not paper over.
	 */
	async add(cwd: string, name: string, url: string, signal?: AbortSignal): Promise<void> {
		const result = await runCommand(cwd, ["remote", "add", name, url], { signal });
		if (result.exitCode === 0) return;
		if (REMOTE_ALREADY_EXISTS.test(result.stderr)) {
			const existing = await remote.url(cwd, name, signal);
			if (existing === url) return;
			throw new ToolError(`remote ${name} already exists with URL ${existing ?? "(unset)"}, expected ${url}`);
		}
		throw new GitCommandError(["remote", "add", name, url], result);
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: ref
// ════════════════════════════════════════════════════════════════════════════

export const ref = {
	/** Check if a ref exists. */
	async exists(cwd: string, refName: string, signal?: AbortSignal): Promise<boolean> {
		if (refName === "HEAD") return (await head.sha(cwd, signal)) !== null;
		const repository = await resolveRepository(cwd);
		if (repository && refName.startsWith("refs/")) return (await readRef(repository, refName)) !== null;
		const result = await runCommand(cwd, ["show-ref", "--verify", "--quiet", refName], { readOnly: true, signal });
		return result.exitCode === 0;
	},

	/** Resolve a ref to its commit SHA. */
	async resolve(cwd: string, refName: string, signal?: AbortSignal): Promise<string | null> {
		if (refName === "HEAD") return head.sha(cwd, signal);
		const repository = await resolveRepository(cwd);
		if (repository && refName.startsWith("refs/")) return readRef(repository, refName);
		const result = await runCommand(cwd, ["rev-parse", refName], { readOnly: true, signal });
		if (result.exitCode !== 0) return null;
		return result.stdout.trim() || null;
	},

	/**
	 * Move a ref to `newValue`, but only while it still holds `expectedOldValue`
	 * (the empty string asserts the ref does not exist yet). Git verifies the old
	 * value and writes the new one under its own ref lock, so this is an atomic
	 * compare-and-swap: a concurrent writer that moved the ref first makes this
	 * throw instead of silently clobbering their commit.
	 */
	async update(
		cwd: string,
		refName: string,
		newValue: string,
		expectedOldValue: string,
		options: { reason?: string; signal?: AbortSignal; noDeref?: boolean } = {},
	): Promise<void> {
		const args = ["update-ref"];
		if (options.reason) args.push("-m", options.reason);
		if (options.noDeref) {
			// An unborn symref resolves to zero and can satisfy an empty CAS.
			const symbolic = await runCommand(cwd, ["symbolic-ref", "--quiet", "--no-recurse", refName], {
				signal: options.signal,
			});
			if (symbolic.exitCode !== 1) throw new Error("Refusing to overwrite symbolic or unverifiable ref");
			args.push("--no-deref");
		}
		args.push(refName, newValue, expectedOldValue);
		await runEffect(cwd, args, { signal: options.signal });
	},

	/**
	 * Delete a ref only while it still holds `expectedOldValue`. Git checks the
	 * current value under its own ref lock, so a ref moved by a concurrent writer
	 * first makes this return false and leaves their commit untouched. Git may
	 * not dereference a symbolic ref here: replacing this ref with a symref must
	 * never delete the target branch even when both resolve to the same commit.
	 */
	async tryDelete(
		cwd: string,
		refName: string,
		expectedOldValue: string,
		options: { reason?: string; signal?: AbortSignal } = {},
	): Promise<boolean> {
		const args = ["update-ref"];
		if (options.reason) args.push("-m", options.reason);
		args.push("--no-deref", "-d", refName, expectedOldValue);
		const result = await runCommand(cwd, args, { signal: options.signal });
		return result.exitCode === 0;
	},

	/** Tags pointing at a ref. */
	async tags(cwd: string, refName = "HEAD", signal?: AbortSignal): Promise<string[]> {
		return splitLines(
			await runText(
				cwd,
				[
					"for-each-ref",
					"--points-at",
					refName,
					"--sort=-version:refname",
					"--format=%(refname:strip=2)",
					"refs/tags",
				],
				{ readOnly: true, signal },
			),
		);
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: config
// ════════════════════════════════════════════════════════════════════════════

export const config = {
	async get(cwd: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
		return trimScalar(await tryText(cwd, ["config", "--get", key], { readOnly: true, signal }));
	},

	async set(cwd: string, key: string, value: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["config", key, value], { signal });
	},

	/**
	 * Every entry of one config file as git parses it, as `[key, value]` (`value`
	 * undefined for a bare boolean key), without following its includes and
	 * without reading any repository: `GIT_DIR` names a directory that does not
	 * exist, so nothing is discovered from the working directory.
	 */
	async entriesOfFile(file: string, signal?: AbortSignal): Promise<Array<[key: string, value: string | undefined]>> {
		const args = ["config", "--file", file, "--no-includes", "--null", "--list"];
		const scratch = os.tmpdir();
		const result = await runCommand(
			scratch,
			args,
			inertRepositoryOptions({
				env: { GIT_DIR: path.join(scratch, `gjc-no-repository-${crypto.randomUUID()}`) },
				signal,
			}),
		);
		if (result.exitCode !== 0) throw new GitCommandError(args, result);
		return result.stdout
			.split("\0")
			.filter(item => item.length > 0)
			.map(item => {
				const lineBreak = item.indexOf("\n");
				return lineBreak < 0 ? [item, undefined] : [item.slice(0, lineBreak), item.slice(lineBreak + 1)];
			});
	},

	async getBranch(cwd: string, branchName: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
		return config.get(cwd, `branch.${branchName}.${key}`, signal);
	},

	async setBranch(cwd: string, branchName: string, key: string, value: string, signal?: AbortSignal): Promise<void> {
		return config.set(cwd, `branch.${branchName}.${key}`, value, signal);
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: worktree
// ════════════════════════════════════════════════════════════════════════════

export const worktree = {
	async add(
		cwd: string,
		worktreePath: string,
		refName: string,
		options: { detach?: boolean; signal?: AbortSignal } = {},
	): Promise<void> {
		const args = ["worktree", "add"];
		if (options.detach) args.push("--detach");
		args.push(worktreePath, refName);
		await runEffect(cwd, args, { signal: options.signal });
	},

	async remove(
		cwd: string,
		worktreePath: string,
		options: { force?: boolean; signal?: AbortSignal } = {},
	): Promise<void> {
		const args = ["worktree", "remove"];
		if (options.force ?? true) args.push("-f");
		args.push(worktreePath);
		await runEffect(cwd, args, { signal: options.signal });
	},

	async tryRemove(
		cwd: string,
		worktreePath: string,
		options: { force?: boolean; signal?: AbortSignal } = {},
	): Promise<boolean> {
		const args = ["worktree", "remove"];
		if (options.force ?? true) args.push("-f");
		args.push(worktreePath);
		const result = await runCommand(cwd, args, { signal: options.signal });
		return result.exitCode === 0;
	},

	async list(cwd: string, signal?: AbortSignal): Promise<GitWorktreeEntry[]> {
		return parseWorktreeList(await runText(cwd, ["worktree", "list", "--porcelain"], { readOnly: true, signal }));
	},

	async prune(cwd: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["worktree", "prune"], { signal });
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: patch
// ════════════════════════════════════════════════════════════════════════════

export const patch = {
	/** Apply a patch file. */
	async apply(cwd: string, patchPath: string, options: PatchOptions = {}): Promise<void> {
		options.assertOwner?.();
		throwIfAborted(options.signal);
		// Admission ends before Git starts. Once accepted, the write runs to
		// completion so cancellation cannot kill it with partial changes left.
		options.onEffectStart?.();
		await runEffect(cwd, buildApplyArgs(patchPath, options), { env: options.env });
	},

	/** Apply a patch from a string (writes to a temp file). */
	async applyText(cwd: string, patchText: string, options: PatchOptions = {}): Promise<void> {
		if (!patchText.trim()) return;
		const tempPath = await writeTempPatch(patchText);
		try {
			options.assertOwner?.();
			throwIfAborted(options.signal);
			await patch.apply(cwd, tempPath, options);
		} finally {
			await removeTempPatch(tempPath);
		}
	},

	/** Check if a patch file can be applied cleanly. */
	async canApply(cwd: string, patchPath: string, options: Omit<PatchOptions, "check"> = {}): Promise<boolean> {
		const result = await runCommand(cwd, buildApplyArgs(patchPath, { ...options, check: true }), {
			env: options.env,
			readOnly: true,
			signal: options.signal,
		});
		return result.exitCode === 0;
	},

	/** Check if a patch string can be applied cleanly. */
	async canApplyText(cwd: string, patchText: string, options: Omit<PatchOptions, "check"> = {}): Promise<boolean> {
		if (!patchText.trim()) return true;
		const tempPath = await writeTempPatch(patchText);
		try {
			return await patch.canApply(cwd, tempPath, options);
		} finally {
			await removeTempPatch(tempPath);
		}
	},

	/** Join patch parts into a single patch string. */
	join(parts: string[]): string {
		return `${parts
			.map(part => (part.endsWith("\n") ? part : `${part}\n`))
			.join("\n")
			.replace(/\n+$/, "")}\n`;
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: cherryPick
// ════════════════════════════════════════════════════════════════════════════

export const cherryPick = Object.assign(
	async function cherryPick(cwd: string, revision: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["cherry-pick", revision], { signal });
	},
	{
		async abort(cwd: string, signal?: AbortSignal): Promise<void> {
			await runEffect(cwd, ["cherry-pick", "--abort"], { signal });
		},
	},
);

// ════════════════════════════════════════════════════════════════════════════
// API: stash
// ════════════════════════════════════════════════════════════════════════════

interface StashListEntry {
	readonly oid: string;
	readonly subject: string;
}

async function listStashEntries(cwd: string, signal?: AbortSignal): Promise<StashListEntry[]> {
	const output = await runText(cwd, ["stash", "list", "--format=%H%x00%s"], { readOnly: true, signal });
	return output.split("\n").flatMap(line => {
		const separator = line.indexOf("\0");
		if (separator <= 0) return [];
		const oid = line.slice(0, separator).trim();
		if (!oid) return [];
		return [{ oid, subject: line.slice(separator + 1).trim() }];
	});
}

async function stashSubject(cwd: string, oid: string, signal?: AbortSignal): Promise<string | undefined> {
	const output = await tryText(cwd, ["show", "-s", "--format=%s", oid], { readOnly: true, signal });
	return output?.trim() || undefined;
}

export const stash = {
	/**
	 * Stash working tree + index changes. Returns the created entry with its exact
	 * oid and unique marker, false only when no new entry was created and that
	 * absence was proven by a successful list plus unchanged refs/stash, or a
	 * recovery marker when creation could not be confirmed. When `git stash push`
	 * exits abnormally after publishing an entry, the marker result still carries
	 * the proven OID and failure reason for manual recovery without re-applying.
	 */
	async push(cwd: string, message?: string, options: StashPushOptions = {}): Promise<StashPushResult> {
		ensureAvailable();
		const previousStash = await ref.resolve(cwd, "refs/stash");
		options.assertOwner?.();
		throwIfAborted(options.signal);
		const marker = `gjc-stash-owner:${crypto.randomUUID()}`;
		// Git exposes only the first subject line to stash ownership lookup.
		const stashMessage = !message ? marker : /[\r\n]/.test(message) ? `${marker} ${message}` : `${message} ${marker}`;
		const args = ["stash", "push", "--include-untracked", "-m", stashMessage];
		let pushFailure: string | undefined;
		try {
			await runEffect(cwd, args);
		} catch (err) {
			pushFailure =
				err instanceof GitCommandError
					? err.result.stderr.trim() || err.message
					: err instanceof Error
						? err.message
						: String(err);
		}
		let entries: StashListEntry[] | undefined;
		let listFailure: string | undefined;
		try {
			entries = await listStashEntries(cwd);
		} catch (err) {
			listFailure = err instanceof Error ? err.message : String(err);
		}
		let currentStash: string | null;
		let resolveFailure: string | undefined;
		try {
			currentStash = await ref.resolve(cwd, "refs/stash");
		} catch (err) {
			// The push may already have moved user changes out of the working tree.
			// Keep list evidence and return recovery coordinates instead of throwing.
			resolveFailure = err instanceof Error ? err.message : String(err);
			currentStash = null;
		}
		const abnormalReason = (oid: string, cause: string): string =>
			`stash push failed after creating stash entry ${oid}: ${cause}; working-tree cleanup may be incomplete, so the entry was not re-applied`;
		if (entries) {
			const owned = entries.find(entry => entry.subject.includes(marker));
			if (owned && previousStash !== owned.oid) {
				if (pushFailure) {
					return {
						oid: owned.oid,
						marker,
						message: stashMessage,
						reason: abnormalReason(owned.oid, pushFailure),
					};
				}
				return { oid: owned.oid, marker, message: stashMessage };
			}
			// Proven no-op only when every post-effect observation succeeded: the list
			// had no new marker and the stash ref did not move.
			if (!pushFailure && !resolveFailure && currentStash === previousStash) return false;
		}
		let subjectFailure: string | undefined;
		if (currentStash && currentStash !== previousStash) {
			let subject: string | undefined;
			try {
				subject = await stashSubject(cwd, currentStash);
			} catch (err) {
				subjectFailure = err instanceof Error ? err.message : String(err);
			}
			if (subject?.includes(marker)) {
				if (pushFailure) {
					return {
						oid: currentStash,
						marker,
						message: stashMessage,
						reason: abnormalReason(currentStash, pushFailure),
					};
				}
				return { oid: currentStash, marker, message: stashMessage };
			}
		}
		const observationFailures = [
			listFailure ? `stash list failed: ${listFailure}` : undefined,
			resolveFailure ? `refs/stash lookup failed: ${resolveFailure}` : undefined,
			subjectFailure ? `stash subject lookup failed: ${subjectFailure}` : undefined,
		].filter((failure): failure is string => Boolean(failure));
		const evidenceReason =
			observationFailures.length > 0
				? observationFailures.join("; ")
				: `could not match ownership marker in stash evidence (refs/stash ${currentStash ? "present" : "absent"} vs previous ${previousStash ? "present" : "absent"})`;
		// Never report a shared-stack top OID unless the ownership marker proved
		// it belongs to this call.
		return {
			marker,
			message: stashMessage,
			reason: pushFailure ? `stash push failed: ${pushFailure}; ${evidenceReason}` : evidenceReason,
		};
	},
	/** Pop the most recent stash entry, optionally restoring its staged state. */
	async pop(cwd: string, options?: { index?: boolean }): Promise<void> {
		const args = ["stash", "pop"];
		if (options?.index) args.push("--index");
		await runEffect(cwd, args);
	},
	/**
	 * Restore one exact stash entry and delete it only if it is the
	 * sole entry in the shared stack. A concurrent linked-worktree stash always stays untouched;
	 * any remaining entry is reported for manual recovery instead of being dropped.
	 */
	async restoreOwned(cwd: string, entry: StashEntry, options: StashRestoreOptions = {}): Promise<StashRestoreResult> {
		ensureAvailable();
		options.assertOwner?.();
		throwIfAborted(options.signal);
		const subject = await stashSubject(cwd, entry.oid, options.signal);
		if (!subject?.includes(entry.marker)) {
			throw new Error(`Refusing to restore stash ${entry.oid}: ownership marker is missing.`);
		}
		const applyArgs = ["stash", "apply"];
		if (options.index) applyArgs.push("--index");
		applyArgs.push(entry.oid);
		await runEffect(cwd, applyArgs, { signal: options.signal });
		// The apply has succeeded from here on. Cleanup failures must keep that
		// fact and report the unconfirmed/remaining entry instead of throwing.
		let cleanupFailure: string | undefined;
		try {
			// Git stash drop only accepts a mutable reflog position. Never drop by
			// position: retire a singleton with an OID CAS, otherwise keep history.
			const listed = await runCommand(cwd, ["stash", "list", "-2", "--format=%H"], { readOnly: true });
			if (listed.exitCode !== 0) {
				cleanupFailure = `stash list failed after apply: ${listed.stderr.trim() || `exit ${listed.exitCode}`}`;
			} else if (listed.stdout.trim() === entry.oid) {
				if (await ref.tryDelete(cwd, "refs/stash", entry.oid)) {
					return { applied: true, dropped: true };
				}
				cleanupFailure = "stash ref cleanup did not confirm removal";
			}
		} catch (err) {
			cleanupFailure = `stash cleanup failed after apply: ${err instanceof Error ? err.message : String(err)}`;
		}
		if (!cleanupFailure) {
			// Cleanup was not proven because more than one stash entry exists; keep
			// this exact entry untouched for OID-based manual verification.
			return {
				applied: true,
				dropped: false,
				preserved: { oid: entry.oid, message: entry.message },
			};
		}
		return {
			applied: true,
			dropped: false,
			preserved: { oid: entry.oid, message: entry.message },
			cleanupFailure,
		};
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: clone, restore, clean
// ════════════════════════════════════════════════════════════════════════════

export async function clone(url: string, targetDir: string, options: CloneOptions = {}): Promise<void> {
	ensureAvailable();
	const absoluteTarget = path.resolve(targetDir);
	await fs.promises.mkdir(path.dirname(absoluteTarget), { recursive: true });

	const args = ["clone", "--depth", "1"];
	if (options.ref) args.push("--branch", options.ref, "--single-branch");
	else args.push("--single-branch");
	// `--` ends option parsing, so a URL that begins with `-` can never be read as
	// a git option (`--upload-pack=...` and friends).
	args.push("--", url, absoluteTarget);

	try {
		await runEffect(path.dirname(absoluteTarget), args, { signal: options.signal });
		if (options.sha) {
			try {
				await checkout(absoluteTarget, options.sha, options.signal);
			} catch {
				await fs.promises.rm(absoluteTarget, { force: true, recursive: true });
				throw new Error(`Failed to checkout SHA ${options.sha} - shallow clone may not contain this commit`);
			}
		}
	} catch (err) {
		await fs.promises.rm(absoluteTarget, { force: true, recursive: true });
		throw err;
	}
}

export async function restore(cwd: string, options: RestoreOptions = {}): Promise<void> {
	const args = ["restore"];
	if (options.source) args.push(`--source=${options.source}`);
	if (options.staged) args.push("--staged");
	if (options.worktree) args.push("--worktree");
	if (options.files?.length) args.push("--", ...options.files);
	await runEffect(cwd, args, { signal: options.signal });
}

/**
 * Run `git reset` with options. Default is a soft reset (no flag); pass `hard: true` for a destructive reset.
 *
 * NOTE: stage.reset() handles the per-file unstaging case. This helper exists for tree-wide resets.
 */
export async function reset(
	cwd: string,
	options: { hard?: boolean; mixed?: boolean; soft?: boolean; target?: string; signal?: AbortSignal } = {},
): Promise<void> {
	const args = ["reset"];
	if (options.hard) args.push("--hard");
	else if (options.mixed) args.push("--mixed");
	else if (options.soft) args.push("--soft");
	if (options.target) args.push(options.target);
	await runEffect(cwd, args, { signal: options.signal });
}

export async function clean(
	cwd: string,
	options: { ignoredOnly?: boolean; paths?: readonly string[]; signal?: AbortSignal } = {},
): Promise<void> {
	const args = ["clean", options.ignoredOnly ? "-fdX" : "-fd"];
	if (options.paths?.length) args.push("--", ...options.paths);
	await runEffect(cwd, args, { signal: options.signal });
}

// ════════════════════════════════════════════════════════════════════════════
// API: bisect
// ════════════════════════════════════════════════════════════════════════════

export interface BisectCommitInfo {
	sha: string;
	author: string;
	date: string;
	subject: string;
	stat: string;
}

/**
 * Thin wrappers over `git bisect`. The marking commands (`good`/`bad`/`skip`)
 * return the raw {@link GitCommandResult} without throwing so callers can both
 * detect a genuine failure (non-zero exit) and scan the output for the
 * "<sha> is the first bad commit" conclusion. `reset` is best-effort and never
 * throws so it is safe to call from a `finally` block to restore the worktree.
 */
export const bisect = {
	/** Begin a bisect session (does not seed good/bad endpoints). */
	async start(cwd: string, signal?: AbortSignal): Promise<void> {
		await runEffect(cwd, ["bisect", "start"], { signal });
	},

	/** Mark a revision (or current HEAD when omitted) good. Returns raw output. */
	async good(cwd: string, ref?: string, signal?: AbortSignal): Promise<GitCommandResult> {
		return runCommand(cwd, ref ? ["bisect", "good", ref] : ["bisect", "good"], { signal });
	},

	/** Mark a revision (or current HEAD when omitted) bad. Returns raw output. */
	async bad(cwd: string, ref?: string, signal?: AbortSignal): Promise<GitCommandResult> {
		return runCommand(cwd, ref ? ["bisect", "bad", ref] : ["bisect", "bad"], { signal });
	},

	/** Skip the current (untestable) revision. Returns raw output. */
	async skip(cwd: string, signal?: AbortSignal): Promise<GitCommandResult> {
		return runCommand(cwd, ["bisect", "skip"], { signal });
	},

	/** Read the replayable bisect log for the current session. */
	async log(cwd: string, signal?: AbortSignal): Promise<string> {
		return runText(cwd, ["bisect", "log"], { signal });
	},

	/** End the bisect session, restoring the original HEAD. Never throws. */
	async reset(cwd: string, signal?: AbortSignal): Promise<void> {
		await runCommand(cwd, ["bisect", "reset"], { signal });
	},

	/** True when `ancestor` is a first-parent-or-merge ancestor of `descendant`. */
	async isAncestor(cwd: string, ancestor: string, descendant: string, signal?: AbortSignal): Promise<boolean> {
		const result = await runCommand(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], {
			readOnly: true,
			signal,
		});
		return result.exitCode === 0;
	},

	/** Resolve author/date/subject and a diffstat for a commit (for the receipt). */
	async describe(cwd: string, sha: string, signal?: AbortSignal): Promise<BisectCommitInfo> {
		// Newline-delimited so the format string carries no NUL byte (argv cannot
		// contain NUL); %s is already a single line, so the four fields never wrap.
		const meta = await runText(cwd, ["show", "-s", "--format=%H%n%an <%ae>%n%aI%n%s", sha], {
			readOnly: true,
			signal,
		});
		const [resolvedSha = sha, author = "", date = "", subject = ""] = meta.split("\n");
		const stat = await runText(cwd, ["show", "--stat", "--format=", sha], { readOnly: true, signal });
		return { sha: resolvedSha, author, date, subject, stat: stat.trim() };
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: ls
// ════════════════════════════════════════════════════════════════════════════

export const ls = {
	/** List files tracked or untracked by git. */
	async files(
		cwd: string,
		options: { others?: boolean; excludeStandard?: boolean; signal?: AbortSignal } = {},
	): Promise<string[]> {
		const args = ["ls-files"];
		if (options.others) args.push("--others");
		if (options.excludeStandard) args.push("--exclude-standard");
		return splitLines(await runText(cwd, args, { readOnly: true, signal: options.signal }));
	},

	/** List untracked files (excludes ignored). */
	async untracked(cwd: string, signal?: AbortSignal): Promise<string[]> {
		return ls.files(cwd, { others: true, excludeStandard: true, signal });
	},

	/** Read submodule paths from the preflighted parent's index, without entering child repositories. */
	async inertGitlinks(cwd: string, pathspecs: readonly string[], signal?: AbortSignal): Promise<string[]> {
		const options = await inertWorktreeOptions(cwd, { signal });
		const args = ["ls-files", "--stage", "-z", "--full-name", "--no-recurse-submodules", "--", ...pathspecs];
		const output = await runText(cwd, args, { ...options, gitlinksOnly: true });
		const paths = new Set<string>();
		for (const entry of output.split("\0")) {
			const tab = entry.indexOf("\t");
			if (tab >= 0 && entry.startsWith("160000 ")) paths.add(entry.slice(tab + 1));
		}
		return [...paths];
	},

	/** List submodule paths (recursive). */
	async submodules(cwd: string, signal?: AbortSignal): Promise<string[]> {
		const output = await runCommand(cwd, ["submodule", "--quiet", "foreach", "--recursive", "echo $sm_path"], {
			readOnly: true,
			signal,
		});
		return splitLines(output.stdout);
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: head
// ════════════════════════════════════════════════════════════════════════════

export const head = {
	/** Full HEAD state (branch, commit, repo info). */
	async resolve(cwd: string): Promise<GitHeadState | null> {
		const repository = await resolveRepository(cwd);
		if (!repository) return null;
		const content = await readOptionalText(repository.headPath);
		if (content === null) return null;
		return parseHeadState(repository, content);
	},

	/** Full HEAD state (synchronous). */
	resolveSync(cwd: string): GitHeadState | null {
		const repository = resolveRepositorySync(cwd);
		if (!repository) return null;
		const content = readOptionalTextSync(repository.headPath);
		if (content === null) return null;
		return parseHeadStateSync(repository, content);
	},

	/** Current HEAD commit SHA. */
	async sha(cwd: string, signal?: AbortSignal, options: { inertWorktreeRead?: boolean } = {}): Promise<string | null> {
		if (options.inertWorktreeRead) {
			// Use the same discovery and environment as inert status and diff, even for an unborn HEAD.
			const args = ["rev-parse", "--verify", "-q", "HEAD"];
			const result = await runCommand(cwd, args, inertRepositoryOptions({ signal }));
			if (result.exitCode !== 0 && result.exitCode !== 1) throw new GitCommandError(args, result);
			return result.stdout.trim() || null;
		}
		const headState = await head.resolve(cwd);
		if (headState?.commit) return headState.commit;
		const result = await runCommand(cwd, ["rev-parse", "HEAD"], { readOnly: true, signal });
		if (result.exitCode !== 0) return null;
		return result.stdout.trim() || null;
	},

	/** Abbreviated HEAD commit SHA. */
	async short(cwd: string, length = 7, signal?: AbortSignal): Promise<string | null> {
		const result = await runCommand(cwd, ["rev-parse", `--short=${length}`, "HEAD"], { readOnly: true, signal });
		if (result.exitCode !== 0) return null;
		return result.stdout.trim() || null;
	},
};

// ════════════════════════════════════════════════════════════════════════════
// API: repo
// ════════════════════════════════════════════════════════════════════════════

export const repo = {
	/** Resolve the repository root (may be a worktree root). */
	async root(cwd: string, signal?: AbortSignal): Promise<string | null> {
		const repository = await resolveRepository(cwd);
		if (repository) return repository.repoRoot;
		const result = await runCommand(cwd, ["rev-parse", "--show-toplevel"], { readOnly: true, signal });
		if (result.exitCode !== 0) return null;
		return result.stdout.trim() || null;
	},

	/** Resolve the primary repository root (not a worktree — the main checkout). */
	async primaryRoot(cwd: string, signal?: AbortSignal): Promise<string | null> {
		const repository = await resolveRepository(cwd);
		if (repository) {
			if (path.basename(repository.commonDir) === ".git") return path.dirname(repository.commonDir);
			return repository.repoRoot;
		}
		const repoRoot = await repo.root(cwd, signal);
		if (!repoRoot) return null;
		const commonDir = await runText(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			readOnly: true,
			signal,
		});
		if (path.basename(commonDir.trim()) === ".git") return path.dirname(commonDir.trim());
		return repoRoot;
	},

	/** Full GitRepository metadata (sync). */
	resolveSync(cwd: string): GitRepository | null {
		return resolveRepositorySync(cwd);
	},

	/** Full GitRepository metadata. */
	resolve(cwd: string): Promise<GitRepository | null> {
		return resolveRepository(cwd);
	},
};

// Helper used during head resolution — defined here to reference `head` namespace.
async function resolveHead(cwd: string): Promise<GitHeadState | null> {
	return head.resolve(cwd);
}

// ════════════════════════════════════════════════════════════════════════════
// API: github (GitHub CLI)
// ════════════════════════════════════════════════════════════════════════════

export interface GhCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface GhCommandOptions {
	repoProvided?: boolean;
	trimOutput?: boolean;
}

function formatGhFailure(args: readonly string[], stdout: string, stderr: string, options?: GhCommandOptions): string {
	const message = (stderr || stdout).trim();
	if (message.includes("gh auth login") || message.includes("not logged into any GitHub hosts")) {
		return "GitHub CLI is not authenticated. Run `gh auth login`.";
	}
	if (
		!options?.repoProvided &&
		(message.includes("not a git repository") ||
			message.includes("no git remotes found") ||
			message.includes("unable to determine current repository"))
	) {
		return "GitHub repository context is unavailable. Pass `repo` explicitly or run the tool inside a GitHub checkout.";
	}
	if (message.length > 0) return message;
	return `GitHub CLI command failed: gh ${args.join(" ")}`;
}

export const github = {
	/** Check if `gh` CLI is installed. */
	available(): boolean {
		return Boolean($which("gh"));
	},

	/** Run a raw `gh` CLI command. Does not throw on non-zero exit. */
	async run(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<GhCommandResult> {
		throwIfAborted(signal);
		if (!$which("gh")) {
			throw new ToolError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/.");
		}
		try {
			const child = Bun.spawn(["gh", ...args], {
				cwd,
				// Same project-dotenv filtering as git: `gh` runs git for checkout
				// and push. Output is captured, so gh must never page or act as if
				// on a terminal; pin both so a project `.env` cannot select a pager.
				env: ghSpawnEnv(),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
				signal,
			});
			if (!child.stdout || !child.stderr) {
				throw new ToolError("Failed to capture GitHub CLI output.");
			}
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			throwIfAborted(signal);
			const trim = options?.trimOutput !== false;
			return {
				exitCode: exitCode ?? 0,
				stdout: trim ? stdout.trim() : stdout,
				stderr: trim ? stderr.trim() : stderr,
			};
		} catch (error) {
			if (signal?.aborted) throw new ToolAbortError();
			throw error;
		}
	},

	/** Run `gh` and parse stdout as JSON. Throws on non-zero exit or invalid JSON. */
	async json<T>(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<T> {
		const result = await github.run(cwd, args, signal, options);
		if (result.exitCode !== 0) {
			throw new ToolError(formatGhFailure(args, result.stdout, result.stderr, options));
		}
		if (!result.stdout) {
			throw new ToolError("GitHub CLI returned empty output.");
		}
		try {
			return JSON.parse(result.stdout) as T;
		} catch {
			throw new ToolError("GitHub CLI returned invalid JSON output.");
		}
	},

	/** Run `gh` and return stdout as text. Throws on non-zero exit. */
	async text(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<string> {
		const result = await github.run(cwd, args, signal, options);
		if (result.exitCode !== 0) {
			throw new ToolError(formatGhFailure(args, result.stdout, result.stderr, options));
		}
		return result.stdout;
	},
};
