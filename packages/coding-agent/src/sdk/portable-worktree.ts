/**
 * Public opt-in SDK APIs for portable Git handoff between Mac/Linux clones
 * that share a common base commit.
 *
 * Capture is read-only against the source checkout. Restore verifies the
 * package and its Git objects in quarantine before admitting them, then creates
 * a fresh detached worktree without touching the destination's original
 * checkout or any repository hooks/filters/config-driven helpers.
 */

import * as crypto from "node:crypto";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { TempDir } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";

export const PORTABLE_WORKTREE_FORMAT = "gjc-portable-worktree" as const;
export const PORTABLE_WORKTREE_VERSION = 1 as const;
export const PORTABLE_WORKTREE_DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
export const PORTABLE_WORKTREE_LIMITATIONS: readonly string[] = Object.freeze([
	"Only the selected checkout is captured; other local branches, remote-tracking refs, tags, stashes, reflogs, and other worktrees are not transferred.",
	"History is limited to commits reachable from the original HEAD and not reachable from the supplied common base commit; the destination must already have that base commit and matching object format.",
	"Only explicitly selected non-ignored untracked files are included; other untracked and ignored files, empty directories, and filesystem metadata such as ownership, timestamps, ACLs, xattrs, sparse holes, and hard-link identity are not preserved.",
	"Sparse checkouts and skip-worktree entries are unsupported. File modes are limited to regular executable/non-executable files and direct relative links to included regular files; submodules, unsafe or escaping symlinks, unmerged index entries, and unsupported file types are refused.",
	"Path names must be valid UTF-8; case-insensitive or Unicode-normalizing destination filesystems may still alias distinct Linux paths.",
	"Repository hooks, filters, external diff drivers, fsmonitor helpers, and repository configuration commands are never executed; line-ending conversion and Git LFS smudge are not applied, so committed blob bytes and working-tree bytes are transferred verbatim.",
	"Restore creates a detached linked worktree at the original HEAD commit; it does not recreate or switch branches, modify remotes, or push commits.",
	"Verified objects admitted into the destination object store before worktree creation may remain as inert unreferenced objects if a later restore step fails or rolls back.",
]);
const HEADER_MAGIC = Buffer.from("GJCPWT1\0", "ascii");
const HEADER_BYTES = HEADER_MAGIC.byteLength + 4;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_GIT_LISTING_BYTES = 64 * 1024 * 1024;
const MAX_SYMLINK_BYTES = 4096;
const MAX_TRANSFER_BYTES = 256 * 1024 * 1024;
const ZERO_SHA256 = "0".repeat(64);
const GIT_SAFE_CONFIG_ARGS = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"core.autocrlf=false",
	"-c",
	"core.safecrlf=false",
	"-c",
	"core.attributesFile=",
	"-c",
	"core.excludesFile=",
	"-c",
	"core.sparseCheckout=false",
	"-c",
	"core.splitIndex=false",
	"-c",
	"core.pager=cat",
	"-c",
	"diff.external=",
	"-c",
	"protocol.allow=never",
] as const;

export type PortableWorktreeFileMode = "100644" | "100755" | "120000";
export type PortableWorktreeObjectFormat = "sha1" | "sha256";

export type PortableWorktreeErrorCode =
	| "invalid_options"
	| "aborted"
	| "unsupported_platform"
	| "unsupported_git_version"
	| "git_unavailable"
	| "not_git_repository"
	| "unsupported_object_format"
	| "base_not_found"
	| "head_not_found"
	| "base_not_ancestor"
	| "intent_to_add"
	| "sparse_index"
	| "unmerged_index"
	| "sensitive_path"
	| "unsafe_path"
	| "submodule"
	| "unsafe_symlink"
	| "unsupported_file_type"
	| "untracked_selection_invalid"
	| "oversize"
	| "source_changed"
	| "invalid_package"
	| "digest_mismatch"
	| "expected_digest_mismatch"
	| "missing_base"
	| "object_format_mismatch"
	| "pack_verification_failed"
	| "object_verification_failed"
	| "object_unavailable"
	| "target_exists"
	| "target_inside_checkout"
	| "worktree_create_failed"
	| "restore_verification_failed"
	| "restore_failed"
	| "rollback_failed";

export interface PortableWorktreeErrorDetails {
	readonly path?: string;
	readonly commit?: string;
	readonly reason?: string;
	readonly rollback?: "not_needed" | "removed" | "absent" | "failed";
}

export class PortableWorktreeError extends Error {
	readonly code: PortableWorktreeErrorCode;
	readonly details: PortableWorktreeErrorDetails;

	constructor(code: PortableWorktreeErrorCode, message: string, details: PortableWorktreeErrorDetails = {}) {
		super(message);
		this.name = "PortableWorktreeError";
		this.code = code;
		this.details = details;
	}
}

export interface PortableWorktreeHistoryPack {
	readonly offset: number;
	readonly sizeBytes: number;
	readonly sha256: string;
}

export interface PortableWorktreeStagedEntry {
	readonly path: string;
	readonly change: "added" | "modified" | "mode" | "deleted";
	readonly mode: PortableWorktreeFileMode | null;
	readonly gitOid: string | null;
	readonly sizeBytes: number | null;
	readonly offset: number | null;
	readonly sha256: string | null;
}

export interface PortableWorktreeUnstagedEntry {
	readonly path: string;
	readonly change: "modified" | "mode" | "deleted" | "typechange";
	readonly kind: "file" | "symlink" | null;
	readonly mode: PortableWorktreeFileMode | null;
	readonly sizeBytes: number | null;
	readonly offset: number | null;
	readonly sha256: string | null;
}

export interface PortableWorktreeUntrackedEntry {
	readonly path: string;
	readonly kind: "file" | "symlink";
	readonly mode: PortableWorktreeFileMode;
	readonly sizeBytes: number;
	readonly offset: number;
	readonly sha256: string;
}

export interface PortableWorktreeScope {
	readonly commits: readonly string[];
	readonly staged: readonly PortableWorktreeStagedEntry[];
	readonly unstaged: readonly PortableWorktreeUnstagedEntry[];
	readonly untracked: readonly PortableWorktreeUntrackedEntry[];
	readonly paths: readonly string[];
}

export interface PortableWorktreeManifest {
	readonly format: typeof PORTABLE_WORKTREE_FORMAT;
	readonly version: typeof PORTABLE_WORKTREE_VERSION;
	readonly baseCommit: string;
	readonly headCommit: string;
	readonly headRef: string | null;
	readonly objectFormat: PortableWorktreeObjectFormat;
	readonly historyPack: PortableWorktreeHistoryPack | null;
	readonly scope: PortableWorktreeScope;
	readonly sizeBytes: number;
	readonly bodySizeBytes: number;
	readonly sha256: string;
	readonly limitations: readonly string[];
}

export interface CapturePortableWorktreeOptions {
	/** Path inside the source checkout (repository root or a subdirectory). */
	readonly cwd: string;
	/** Common base commit-ish present in both source and destination clones; must be an ancestor of HEAD. */
	readonly base: string;
	/** Explicit repository-relative non-ignored untracked files to include. */
	readonly untracked?: readonly string[];
	/** Total serialized package byte limit. Defaults to 32 MiB. */
	readonly maxBytes?: number;
	readonly signal?: AbortSignal;
}

export interface CapturedPortableWorktree {
	/** Complete self-contained package bytes (header + manifest + body). */
	readonly bytes: Uint8Array;
	readonly manifest: PortableWorktreeManifest;
	/** SHA-256 digest equal to `manifest.sha256`; pass to restore after review. */
	readonly digest: string;
}

export interface RestorePortableWorktreeOptions {
	/** Path inside the destination clone/worktree (repository root or a subdirectory). */
	readonly cwd: string;
	/** New worktree directory path; must not exist and must be outside every checkout. */
	readonly worktreePath: string;
	readonly bytes: Uint8Array;
	/** Reviewed manifest digest; rejected when it differs from the package digest. */
	readonly expectedDigest: string;
	/** Total package byte limit. Defaults to 32 MiB. */
	readonly maxBytes?: number;
	readonly signal?: AbortSignal;
}

export interface RestoredPortableWorktree {
	readonly worktreePath: string;
	readonly baseCommit: string;
	readonly headCommit: string;
	readonly digest: string;
	readonly manifest: PortableWorktreeManifest;
	readonly limitations: readonly string[];
}

interface GitTarget {
	readonly cwd: string;
	readonly gitDir?: string;
}

interface GitRunOptions {
	readonly stdin?: string | Uint8Array;
	readonly maxStdoutBytes?: number;
	readonly signal?: AbortSignal;
}

interface GitRunResult {
	readonly stdout: Uint8Array;
	readonly stderr: string;
	readonly exitCode: number;
}

interface TreeEntry {
	readonly path: string;
	readonly mode: PortableWorktreeFileMode;
	readonly oid: string;
}

interface IndexEntry extends TreeEntry {}

interface StagedDraft {
	path: string;
	change: PortableWorktreeStagedEntry["change"];
	mode: PortableWorktreeFileMode | null;
	gitOid: string | null;
	content: Uint8Array | null;
}

interface UnstagedDraft {
	path: string;
	change: PortableWorktreeUnstagedEntry["change"];
	kind: "file" | "symlink" | null;
	mode: PortableWorktreeFileMode | null;
	content: Uint8Array | null;
}

interface UntrackedDraft {
	path: string;
	kind: "file" | "symlink";
	mode: PortableWorktreeFileMode;
	content: Uint8Array;
}

interface ParsedPackage {
	readonly manifest: PortableWorktreeManifest;
	readonly body: Uint8Array;
	readonly historyPackBytes: Uint8Array | null;
	readonly stagedContent: Map<string, Uint8Array>;
	readonly unstagedContent: Map<string, Uint8Array>;
	readonly untrackedContent: Map<string, Uint8Array>;
}

type WorktreeInspection =
	| { readonly kind: "missing" }
	| { readonly kind: "file"; readonly fullPath: string; readonly size: number; readonly executable: boolean }
	| { readonly kind: "symlink"; readonly fullPath: string; readonly target: string };

type DesiredSource =
	| { readonly type: "blob"; readonly oid: string }
	| { readonly type: "content"; readonly content: Uint8Array; readonly sha256: string };

interface DesiredEntry {
	readonly path: string;
	readonly kind: "file" | "symlink";
	readonly mode: PortableWorktreeFileMode;
	readonly source: DesiredSource;
}

let gitVersionProbe: Promise<void> | undefined;

function abortError(): PortableWorktreeError {
	return new PortableWorktreeError("aborted", "Portable worktree operation was aborted.");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw abortError();
}

function invalidOptions(message: string, details: PortableWorktreeErrorDetails = {}): PortableWorktreeError {
	return new PortableWorktreeError("invalid_options", message, details);
}

function invalidPackage(message: string, details: PortableWorktreeErrorDetails = {}): PortableWorktreeError {
	return new PortableWorktreeError("invalid_package", message, details);
}

function validateMaxBytes(value: number | undefined): number {
	if (value === undefined) return PORTABLE_WORKTREE_DEFAULT_MAX_BYTES;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw invalidOptions("maxBytes must be a positive safe integer.");
	}
	if (value > MAX_TRANSFER_BYTES) {
		throw invalidOptions(`maxBytes must not exceed ${MAX_TRANSFER_BYTES} bytes.`);
	}
	return value;
}

function assertSupportedPlatform(): void {
	if (process.platform !== "darwin" && process.platform !== "linux") {
		throw new PortableWorktreeError(
			"unsupported_platform",
			"Portable worktree handoff supports macOS and Linux only.",
		);
	}
}

function compareCodePoints(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUniquePaths(values: readonly string[]): string[] {
	return [...new Set(values)].sort(compareCodePoints);
}

function sha256Hex(value: Uint8Array | string): string {
	const hash = crypto.createHash("sha256");
	if (typeof value === "string") hash.update(value, "utf8");
	else hash.update(value);
	return hash.digest("hex");
}

function constantTimeEqualHex(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	const leftBytes = Buffer.from(left, "utf8");
	const rightBytes = Buffer.from(right, "utf8");
	return leftBytes.byteLength === rightBytes.byteLength && crypto.timingSafeEqual(leftBytes, rightBytes);
}

function isLowerHex(value: string, length: number): boolean {
	return value.length === length && /^[0-9a-f]+$/.test(value);
}

function oidLength(format: PortableWorktreeObjectFormat): number {
	return format === "sha256" ? 64 : 40;
}

function validateOid(value: string, format: PortableWorktreeObjectFormat, label: string): void {
	if (!isLowerHex(value, oidLength(format))) {
		throw invalidPackage(`${label} is not a valid ${format} object id.`);
	}
}

function sanitizedGitEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...projectSafeSpawnEnv() };
	for (const name of Object.keys(env)) {
		if (
			/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|INDEX_FILE|CONFIG(?:_|$)|NAMESPACE|PREFIX|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|NO_REPLACE_OBJECTS|REPLACE_REF_BASE|ATTR_NOSYSTEM|EXTERNAL_DIFF|DIFF_OPTS|PAGER|SSH|ASKPASS|PROXY_COMMAND|TEMPLATE_DIR|TERMINAL_PROMPT|ALLOW_PROTOCOL|NO_LAZY_FETCH|OPTIONAL_LOCKS|TRACE.*)$/i.test(
				name,
			)
		) {
			delete env[name];
		}
	}
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_ATTR_NOSYSTEM = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_ALLOW_PROTOCOL = "";
	env.GIT_NO_LAZY_FETCH = "1";
	env.GIT_OPTIONAL_LOCKS = "0";
	env.LC_ALL = "C";
	return env;
}

function gitArgv(target: GitTarget, args: readonly string[]): string[] {
	const argv = ["git", ...GIT_SAFE_CONFIG_ARGS];
	if (target.gitDir) argv.push(`--git-dir=${target.gitDir}`);
	argv.push(...args);
	return argv;
}

async function readStreamBytesBounded(
	stream: ReadableStream<Uint8Array> | undefined,
	limit: number,
	onExceed?: () => void,
): Promise<Uint8Array> {
	if (!stream) throw new PortableWorktreeError("restore_failed", "Git command did not provide a readable stream.");
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > limit) {
				onExceed?.();
				try {
					await reader.cancel();
				} catch {
					// The process is being killed; cancellation can race with exit.
				}
				throw new PortableWorktreeError("oversize", `Git output exceeded the ${limit} byte limit.`);
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Reader release is best-effort after cancellation.
		}
	}
	return Buffer.concat(chunks);
}

async function readStreamTextBounded(stream: ReadableStream<Uint8Array> | undefined, limit: number): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > limit) {
				const kept = Buffer.concat(chunks);
				return new TextDecoder().decode(kept.subarray(0, Math.max(0, limit)));
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Reader release is best-effort.
		}
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

async function runGit(target: GitTarget, args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
	throwIfAborted(options.signal);
	const proc = (() => {
		try {
			return Bun.spawn(gitArgv(target, args), {
				cwd: target.cwd,
				env: sanitizedGitEnv(),
				stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new PortableWorktreeError("git_unavailable", `Failed to start Git: ${message}`);
		}
	})();
	const onAbort = (): void => {
		try {
			proc.kill();
		} catch {
			// The process may already have exited.
		}
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const stdoutPromise = readStreamBytesBounded(proc.stdout, options.maxStdoutBytes ?? MAX_GIT_LISTING_BYTES, () => {
			try {
				proc.kill();
			} catch {
				// The process may already have exited.
			}
		});
		const stderrPromise = readStreamTextBounded(proc.stderr, 1024 * 1024);
		const exitedPromise = proc.exited;
		const [stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, exitedPromise]);
		throwIfAborted(options.signal);
		return { stdout, stderr, exitCode: exitCode ?? 1 };
	} catch (error) {
		try {
			if (proc.exitCode === null) proc.kill();
		} catch {
			// The process may already have exited.
		}
		await proc.exited.catch(() => undefined);
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
	}
}

function sanitizeGitFailure(stderr: string): string {
	const trimmed = stderr.trim().replace(/\s+/g, " ");
	return trimmed.length > 512 ? `${trimmed.slice(0, 512)}...` : trimmed;
}

function gitFailure(code: PortableWorktreeErrorCode, action: string, result: GitRunResult): PortableWorktreeError {
	const detail = sanitizeGitFailure(result.stderr);
	return new PortableWorktreeError(
		code,
		`${action} failed${detail ? `: ${detail}` : ` (git exited ${result.exitCode})`}`,
	);
}

function decodeUtf8Strict(bytes: Uint8Array, code: PortableWorktreeErrorCode, what: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new PortableWorktreeError(code, `${what} is not valid UTF-8.`);
	}
}

function decodeGitPaths(bytes: Uint8Array): string[] {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new PortableWorktreeError("unsafe_path", "Git returned a non-UTF-8 path, which is unsupported.");
	}
	if (text.length === 0) return [];
	const records = text.split("\0");
	if (records.length > 0 && records[records.length - 1] === "") records.pop();
	return records;
}

function validateRelativePath(value: string): string[] {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
		throw new PortableWorktreeError("unsafe_path", "Path must be a non-empty UTF-8 relative path.");
	}
	if (value.startsWith("/") || value.endsWith("/")) {
		throw new PortableWorktreeError("unsafe_path", `Path must be relative and must not end in '/': ${value}`);
	}
	const segments = value.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			throw new PortableWorktreeError("unsafe_path", `Path contains an unsafe segment: ${value}`, { path: value });
		}
		if (segment.includes("\0")) {
			throw new PortableWorktreeError("unsafe_path", `Path contains a NUL byte: ${value}`, { path: value });
		}
	}
	return segments;
}

function sensitivePathReason(segments: readonly string[]): string | null {
	const lowerSegments = segments.map(segment => segment.toLowerCase());
	const directories = lowerSegments.slice(0, -1);
	for (const directory of directories) {
		if (
			directory === ".ssh" ||
			directory === ".gnupg" ||
			directory === ".aws" ||
			directory === ".azure" ||
			directory === ".kube" ||
			directory === ".docker" ||
			directory === "secrets" ||
			directory === ".secrets" ||
			directory === "credentials"
		) {
			return `sensitive directory '${directory}'`;
		}
	}
	const basename = lowerSegments[lowerSegments.length - 1] ?? "";
	if (basename === ".env") return "dotenv file";
	if (basename.endsWith(".env")) return "dotenv file";
	if (basename.startsWith(".env.")) {
		const suffix = basename.slice(".env.".length);
		const allowedExamples = new Set(["example", "sample", "template", "dist"]);
		if (!allowedExamples.has(suffix)) return "dotenv file";
	}
	const exactSensitive = new Set([
		"credentials",
		"credentials.json",
		"auth.json",
		"auth.yml",
		"auth.yaml",
		".netrc",
		"_netrc",
		".git-credentials",
		".npmrc",
		".pypirc",
		".pgpass",
		".htpasswd",
		"htpasswd",
		".my.cnf",
		".kdbx",
		"known_hosts",
	]);
	if (exactSensitive.has(basename) || basename.startsWith("id_rsa") || basename.startsWith("id_dsa"))
		return "credential file";
	if (
		basename.startsWith("id_ecdsa") ||
		basename.startsWith("id_ed25519") ||
		basename.startsWith("service-account") ||
		basename.startsWith("service_account")
	) {
		return "credential file";
	}
	const sensitiveExtensions = [
		".pem",
		".key",
		".p12",
		".pfx",
		".jks",
		".keystore",
		".ppk",
		".kdbx",
		".mobileprovision",
		".secret",
		".secrets",
	];
	for (const extension of sensitiveExtensions) {
		if (basename.endsWith(extension)) return "credential file";
	}
	return null;
}

function validatePortablePath(value: string): string[] {
	const segments = validateRelativePath(value);
	const lowerSegments = segments.map(segment => segment.toLowerCase());
	if (lowerSegments.includes(".git")) {
		throw new PortableWorktreeError("unsafe_path", `Path enters Git metadata: ${value}`, { path: value });
	}
	if (lowerSegments[lowerSegments.length - 1] === ".gitmodules") {
		throw new PortableWorktreeError("submodule", `Submodule metadata path is refused: ${value}`, { path: value });
	}
	const reason = sensitivePathReason(segments);
	if (reason) {
		throw new PortableWorktreeError("sensitive_path", `Sensitive path is refused (${reason}): ${value}`, {
			path: value,
			reason,
		});
	}
	return segments;
}

function requireDirectFile(link: string, target: string, files: ReadonlySet<string>): void {
	validateSymlinkTarget(link, target);
	if (!files.has(path.posix.join(path.posix.dirname(link), target)))
		throw new PortableWorktreeError("unsafe_symlink", "Link must point directly to a transferred regular file.", {
			path: link,
		});
}

function validateSymlinkTarget(linkPath: string, target: string): void {
	if (!target || target.includes("\0") || target.startsWith("/")) {
		throw new PortableWorktreeError("unsafe_symlink", `Unsafe symlink target at ${linkPath}.`, { path: linkPath });
	}
	const segments = validateRelativePath(linkPath);
	const resolved = segments.slice(0, -1);
	let traversed = false;
	for (const part of target.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (resolved.length === 0 || traversed) {
				throw new PortableWorktreeError("unsafe_symlink", `Symlink escapes the worktree: ${linkPath}`, {
					path: linkPath,
				});
			}
			resolved.pop();
			continue;
		}
		if (part.toLowerCase() === ".git") {
			throw new PortableWorktreeError("unsafe_symlink", `Symlink enters Git metadata: ${linkPath}`, {
				path: linkPath,
			});
		}
		traversed = true;
		resolved.push(part);
	}
	if (resolved.length === 0) {
		throw new PortableWorktreeError("unsafe_symlink", `Symlink resolves to the worktree root: ${linkPath}`, {
			path: linkPath,
		});
	}
	const resolvedPath = resolved.join("/");
	const reason = sensitivePathReason(resolved);
	if (reason) {
		throw new PortableWorktreeError(
			"unsafe_symlink",
			`Symlink resolves to a sensitive path (${reason}): ${linkPath}`,
			{
				path: linkPath,
			},
		);
	}
	if (resolved.some(segment => segment.toLowerCase() === ".gitmodules")) {
		throw new PortableWorktreeError("unsafe_symlink", `Symlink resolves to submodule metadata: ${linkPath}`, {
			path: linkPath,
		});
	}
	if (resolvedPath.length === 0) {
		throw new PortableWorktreeError("unsafe_symlink", `Symlink resolves outside the worktree: ${linkPath}`, {
			path: linkPath,
		});
	}
}

function isMissingError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT";
}

function isExistingError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "EEXIST";
}

async function requireSupportedGit(cwd: string): Promise<void> {
	assertSupportedPlatform();
	if (!gitVersionProbe) {
		gitVersionProbe = (async () => {
			const result = await runGit({ cwd }, ["--version"], { maxStdoutBytes: 64 * 1024 });
			if (result.exitCode !== 0) throw gitFailure("unsupported_git_version", "git --version", result);
			const output = new TextDecoder().decode(result.stdout);
			const match = /git version (\d+)\.(\d+)/.exec(output);
			if (!match)
				throw new PortableWorktreeError("unsupported_git_version", "Could not parse the installed Git version.");
			const major = Number(match[1]);
			const minor = Number(match[2]);
			if (major < 2 || (major === 2 && minor < 38)) {
				throw new PortableWorktreeError(
					"unsupported_git_version",
					`Git 2.38 or newer is required; found ${major}.${minor}.`,
				);
			}
		})();
	}
	try {
		await gitVersionProbe;
	} catch (error) {
		gitVersionProbe = undefined;
		throw error;
	}
}

async function resolveRepoRoot(cwd: string, signal?: AbortSignal): Promise<string> {
	if (typeof cwd !== "string" || cwd.length === 0) throw invalidOptions("cwd must be a non-empty path.");
	let stat: Stats;
	try {
		stat = await fs.stat(cwd);
	} catch {
		throw new PortableWorktreeError("not_git_repository", `Path does not exist: ${cwd}`);
	}
	if (!stat.isDirectory()) throw new PortableWorktreeError("not_git_repository", `Path is not a directory: ${cwd}`);
	const result = await runGit({ cwd }, ["rev-parse", "--show-toplevel"], { signal, maxStdoutBytes: 64 * 1024 });
	if (result.exitCode !== 0) {
		throw new PortableWorktreeError("not_git_repository", `Not a Git working tree: ${cwd}`);
	}
	const raw = decodeUtf8Strict(result.stdout, "unsafe_path", "Repository root").replace(/\r?\n$/, "");
	if (!raw) throw new PortableWorktreeError("not_git_repository", `Not a Git working tree: ${cwd}`);
	try {
		return await fs.realpath(raw);
	} catch {
		throw new PortableWorktreeError("not_git_repository", `Repository root is inaccessible: ${cwd}`);
	}
}

async function readObjectFormat(target: GitTarget, signal?: AbortSignal): Promise<PortableWorktreeObjectFormat> {
	const result = await runGit(target, ["rev-parse", "--show-object-format"], { signal, maxStdoutBytes: 1024 });
	if (result.exitCode !== 0) {
		throw new PortableWorktreeError("unsupported_object_format", "Could not determine the repository object format.");
	}
	const value = new TextDecoder().decode(result.stdout).trim();
	if (value !== "sha1" && value !== "sha256") {
		throw new PortableWorktreeError(
			"unsupported_object_format",
			`Unsupported Git object format: ${value || "unknown"}`,
		);
	}
	return value;
}

async function resolveCommit(
	target: GitTarget,
	ref: string,
	code: "base_not_found" | "head_not_found",
	signal?: AbortSignal,
): Promise<string> {
	const result = await runGit(target, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
		signal,
		maxStdoutBytes: 1024,
	});
	if (result.exitCode !== 0) throw new PortableWorktreeError(code, `Could not resolve commit: ${ref}`);
	const oid = new TextDecoder().decode(result.stdout).trim();
	if (!/^[0-9a-f]{40,64}$/.test(oid)) throw new PortableWorktreeError(code, `Unexpected commit id for: ${ref}`);
	return oid;
}

async function assertAncestor(
	target: GitTarget,
	ancestor: string,
	descendant: string,
	signal?: AbortSignal,
): Promise<void> {
	const result = await runGit(target, ["merge-base", "--is-ancestor", ancestor, descendant], {
		signal,
		maxStdoutBytes: 1024,
	});
	if (result.exitCode === 0) return;
	if (result.exitCode === 1) {
		throw new PortableWorktreeError("base_not_ancestor", "The supplied base commit is not an ancestor of HEAD.");
	}
	throw gitFailure("base_not_ancestor", "git merge-base --is-ancestor", result);
}

async function readHeadRef(target: GitTarget, signal?: AbortSignal): Promise<string | null> {
	const result = await runGit(target, ["symbolic-ref", "-q", "HEAD"], { signal, maxStdoutBytes: 4096 });
	if (result.exitCode === 1) return null;
	if (result.exitCode !== 0) throw gitFailure("not_git_repository", "git symbolic-ref", result);
	const ref = new TextDecoder().decode(result.stdout).trim();
	if (!ref.startsWith("refs/") || /[\0-\x1f\x7f]/.test(ref) || ref.length > 1024) {
		throw new PortableWorktreeError("not_git_repository", "Unexpected symbolic HEAD reference.");
	}
	return ref;
}

async function readCommitList(
	target: GitTarget,
	baseCommit: string,
	headCommit: string,
	signal?: AbortSignal,
): Promise<string[]> {
	if (baseCommit === headCommit) return [];
	const result = await runGit(target, ["rev-list", `${baseCommit}..${headCommit}`], {
		signal,
		maxStdoutBytes: MAX_GIT_LISTING_BYTES,
	});
	if (result.exitCode !== 0) throw gitFailure("base_not_ancestor", "git rev-list", result);
	const commits = new TextDecoder()
		.decode(result.stdout)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0);
	if (!commits.includes(headCommit)) {
		throw new PortableWorktreeError("restore_failed", "The commit range did not include HEAD.");
	}
	return commits.sort(compareCodePoints);
}

function parseLsTreeOutput(bytes: Uint8Array, format: PortableWorktreeObjectFormat): TreeEntry[] {
	const records = decodeGitPaths(bytes);
	const entries = new Map<string, TreeEntry>();
	for (const record of records) {
		const tab = record.indexOf("\t");
		if (tab < 0) throw new PortableWorktreeError("restore_failed", "Malformed git ls-tree output.");
		const header = record.slice(0, tab).split(" ");
		const pathValue = record.slice(tab + 1);
		if (header.length !== 3) throw new PortableWorktreeError("restore_failed", "Malformed git ls-tree header.");
		const [mode, type, oid] = header;
		validatePortablePath(pathValue);
		if (mode === "160000") {
			throw new PortableWorktreeError("submodule", `Submodule gitlink is refused: ${pathValue}`, {
				path: pathValue,
			});
		}
		if (type !== "blob" || (mode !== "100644" && mode !== "100755" && mode !== "120000")) {
			throw new PortableWorktreeError("unsupported_file_type", `Unsupported Git tree entry: ${pathValue}`, {
				path: pathValue,
			});
		}
		if (!isLowerHex(oid, oidLength(format))) {
			throw new PortableWorktreeError("restore_failed", `Unexpected object id in tree entry: ${pathValue}`);
		}
		entries.set(pathValue, { path: pathValue, mode, oid });
	}
	return [...entries.values()].sort((left, right) => compareCodePoints(left.path, right.path));
}

function parseLsFilesOutput(bytes: Uint8Array, format: PortableWorktreeObjectFormat): IndexEntry[] {
	const records = decodeGitPaths(bytes);
	const entries = new Map<string, IndexEntry>();
	for (const record of records) {
		const tab = record.indexOf("\t");
		if (tab < 0) throw new PortableWorktreeError("restore_failed", "Malformed git ls-files output.");
		if (record.startsWith("S "))
			throw new PortableWorktreeError("sparse_index", "Skip-worktree entries cannot be transferred.");
		const header = record.slice(2, tab).split(" ");
		const pathValue = record.slice(tab + 1);
		if (header.length !== 3) throw new PortableWorktreeError("restore_failed", "Malformed git ls-files header.");
		const [mode, oid, stage] = header;
		validatePortablePath(pathValue);
		if (stage !== "0") {
			throw new PortableWorktreeError("unmerged_index", `Unmerged index entry is refused: ${pathValue}`, {
				path: pathValue,
			});
		}
		if (mode === "160000") {
			throw new PortableWorktreeError("submodule", `Submodule gitlink is refused: ${pathValue}`, {
				path: pathValue,
			});
		}
		if (mode !== "100644" && mode !== "100755" && mode !== "120000") {
			throw new PortableWorktreeError("unsupported_file_type", `Unsupported Git index entry: ${pathValue}`, {
				path: pathValue,
			});
		}
		if (!isLowerHex(oid, oidLength(format))) {
			throw new PortableWorktreeError("restore_failed", `Unexpected object id in index entry: ${pathValue}`);
		}
		entries.set(pathValue, { path: pathValue, mode, oid });
	}
	return [...entries.values()].sort((left, right) => compareCodePoints(left.path, right.path));
}

async function listTree(
	target: GitTarget,
	commit: string,
	format: PortableWorktreeObjectFormat,
	signal?: AbortSignal,
): Promise<TreeEntry[]> {
	const result = await runGit(target, ["ls-tree", "-r", "-z", commit], {
		signal,
		maxStdoutBytes: MAX_GIT_LISTING_BYTES,
	});
	if (result.exitCode !== 0) throw gitFailure("object_unavailable", "git ls-tree", result);
	return parseLsTreeOutput(result.stdout, format);
}

async function listIndex(
	target: GitTarget,
	format: PortableWorktreeObjectFormat,
	signal?: AbortSignal,
): Promise<IndexEntry[]> {
	const result = await runGit(target, ["ls-files", "-t", "--stage", "-z", "--full-name"], {
		signal,
		maxStdoutBytes: MAX_GIT_LISTING_BYTES,
	});
	if (result.exitCode !== 0) throw gitFailure("restore_failed", "git ls-files", result);
	const entries = parseLsFilesOutput(result.stdout, format);
	// Stage zero alone cannot distinguish an intentional empty file from git add -N.
	// Compare Git's two index-only views; neither invokes a working-tree filter.
	const empty = gitBlobOid(format, new Uint8Array());
	if (entries.some(entry => entry.oid === empty)) {
		const view = async (flag: string) => {
			const diff = await runGit(
				target,
				["diff", "--cached", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", flag, "HEAD", "--"],
				{ signal, maxStdoutBytes: MAX_GIT_LISTING_BYTES },
			);
			if (diff.exitCode !== 0) throw gitFailure("restore_failed", "git diff --cached", diff);
			return Buffer.from(diff.stdout);
		};
		if (!(await view("--ita-visible-in-index")).equals(await view("--ita-invisible-in-index")))
			throw new PortableWorktreeError("intent_to_add", "Stage or unstage intent-to-add entries before transfer.");
	}
	return entries;
}

async function readGitBlob(
	target: GitTarget,
	oid: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	if (!isLowerHex(oid, 40) && !isLowerHex(oid, 64)) {
		throw new PortableWorktreeError("invalid_package", `Invalid blob object id: ${oid}`);
	}
	const result = await runGit(target, ["cat-file", "blob", oid], { signal, maxStdoutBytes: maxBytes });
	if (result.exitCode !== 0) {
		throw gitFailure("object_unavailable", `git cat-file blob ${oid}`, result);
	}
	return result.stdout;
}

async function validateTreeSymlinks(
	target: GitTarget,
	entries: readonly TreeEntry[],
	signal?: AbortSignal,
): Promise<void> {
	const cache = new Map<string, string>();
	for (const entry of entries) {
		if (entry.mode !== "120000") continue;
		let targetText = cache.get(entry.oid);
		if (targetText === undefined) {
			const blob = await readGitBlob(target, entry.oid, MAX_SYMLINK_BYTES + 1, signal);
			if (blob.byteLength > MAX_SYMLINK_BYTES) {
				throw new PortableWorktreeError("unsafe_symlink", `Symlink target is too long: ${entry.path}`, {
					path: entry.path,
				});
			}
			targetText = decodeUtf8Strict(blob, "unsafe_symlink", `Symlink target at ${entry.path}`);
			cache.set(entry.oid, targetText);
		}
		validateSymlinkTarget(entry.path, targetText);
	}
}

async function inspectHistoryTrees(
	target: GitTarget,
	commits: readonly string[],
	headCommit: string,
	format: PortableWorktreeObjectFormat,
	signal?: AbortSignal,
): Promise<void> {
	const scan = new Set<string>(commits.length > 0 ? commits : [headCommit]);
	scan.add(headCommit);
	for (const commit of scan) {
		const entries = await listTree(target, commit, format, signal);
		await validateTreeSymlinks(target, entries, signal);
	}
}

function gitBlobOid(format: PortableWorktreeObjectFormat, bytes: Uint8Array): string {
	const hash = crypto.createHash(format);
	hash.update(`blob ${bytes.byteLength}\0`, "utf8");
	hash.update(bytes);
	return hash.digest("hex");
}

async function hashFileAsGitBlob(
	fullPath: string,
	format: PortableWorktreeObjectFormat,
	expectedSize: number,
): Promise<{ size: number; oid: string }> {
	const hash = crypto.createHash(format);
	hash.update(`blob ${expectedSize}\0`, "utf8");
	const stream = Bun.file(fullPath).stream();
	const reader = stream.getReader();
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > expectedSize) {
				throw new PortableWorktreeError("source_changed", `File changed while hashing: ${fullPath}`);
			}
			hash.update(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Reader release is best-effort.
		}
	}
	if (total !== expectedSize) {
		throw new PortableWorktreeError("source_changed", `File changed while hashing: ${fullPath}`);
	}
	return { size: total, oid: hash.digest("hex") };
}

async function hashFileSha256(fullPath: string, expectedSize: number): Promise<string> {
	const hash = crypto.createHash("sha256");
	const stream = Bun.file(fullPath).stream();
	const reader = stream.getReader();
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > expectedSize) {
				throw new PortableWorktreeError("restore_verification_failed", `Restored file changed: ${fullPath}`);
			}
			hash.update(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Reader release is best-effort.
		}
	}
	if (total !== expectedSize) {
		throw new PortableWorktreeError("restore_verification_failed", `Restored file size mismatch: ${fullPath}`);
	}
	return hash.digest("hex");
}

async function readWorktreeFileBounded(fullPath: string, size: number, maxBytes: number): Promise<Uint8Array> {
	if (size > maxBytes) {
		throw new PortableWorktreeError("oversize", `File exceeds the transfer limit: ${fullPath}`);
	}
	const chunks: Uint8Array[] = [];
	const stream = Bun.file(fullPath).stream();
	const reader = stream.getReader();
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > size || total > maxBytes) {
				throw new PortableWorktreeError("source_changed", `File changed while reading: ${fullPath}`);
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Reader release is best-effort.
		}
	}
	if (total !== size) {
		throw new PortableWorktreeError("source_changed", `File changed while reading: ${fullPath}`);
	}
	return Buffer.concat(chunks);
}

async function inspectWorktreePath(rootReal: string, relativePath: string): Promise<WorktreeInspection> {
	const segments = validatePortablePath(relativePath);
	let current = rootReal;
	for (let index = 0; index < segments.length - 1; index += 1) {
		const next = path.join(current, segments[index] ?? "");
		let stat: Stats;
		try {
			stat = await fs.lstat(next);
		} catch (error) {
			if (isMissingError(error)) return { kind: "missing" };
			throw error;
		}
		if (stat.isSymbolicLink()) {
			throw new PortableWorktreeError("unsafe_symlink", `Path traverses a symlink: ${relativePath}`, {
				path: relativePath,
			});
		}
		if (!stat.isDirectory()) return { kind: "missing" };
		current = next;
	}
	const fullPath = path.join(current, segments[segments.length - 1] ?? "");
	let stat: Stats;
	try {
		stat = await fs.lstat(fullPath);
	} catch (error) {
		if (isMissingError(error)) return { kind: "missing" };
		throw error;
	}
	if (stat.isSymbolicLink()) {
		const target = await fs.readlink(fullPath);
		return { kind: "symlink", fullPath, target };
	}
	if (stat.isFile()) {
		return { kind: "file", fullPath, size: stat.size, executable: (stat.mode & 0o111) !== 0 };
	}
	throw new PortableWorktreeError("unsupported_file_type", `Unsupported filesystem entry: ${relativePath}`, {
		path: relativePath,
	});
}

async function readUntrackedSelection(
	target: GitTarget,
	rootReal: string,
	selected: readonly string[],
	indexMap: ReadonlyMap<string, IndexEntry>,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<{ drafts: UntrackedDraft[]; contentBytes: number }> {
	const unique = new Set(selected);
	if (unique.size !== selected.length) throw invalidOptions("untracked must not contain duplicate paths.");
	const drafts: UntrackedDraft[] = [];
	let contentBytes = 0;
	const sorted = sortedUniquePaths(selected);
	for (const relativePath of sorted) {
		validatePortablePath(relativePath);
		if (indexMap.has(relativePath)) {
			throw new PortableWorktreeError("untracked_selection_invalid", `Selected path is tracked: ${relativePath}`, {
				path: relativePath,
				reason: "tracked",
			});
		}
		const inspected = await inspectWorktreePath(rootReal, relativePath);
		if (inspected.kind === "missing") {
			throw new PortableWorktreeError(
				"untracked_selection_invalid",
				`Selected untracked path does not exist: ${relativePath}`,
				{ path: relativePath, reason: "missing" },
			);
		}
		if (inspected.kind === "file" || inspected.kind === "symlink") {
			const listed = await runGit(
				target,
				["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", relativePath],
				{ signal, maxStdoutBytes: 64 * 1024 },
			);
			if (listed.exitCode !== 0) throw gitFailure("untracked_selection_invalid", "git ls-files --others", listed);
			const found = decodeGitPaths(listed.stdout);
			if (found.length !== 1 || found[0] !== relativePath) {
				throw new PortableWorktreeError(
					"untracked_selection_invalid",
					`Selected path is not an untracked non-ignored file: ${relativePath}`,
					{ path: relativePath, reason: "ignored_or_invalid" },
				);
			}
		}
		if (inspected.kind === "symlink") {
			validateSymlinkTarget(relativePath, inspected.target);
			const content = new TextEncoder().encode(inspected.target);
			contentBytes += content.byteLength;
			if (contentBytes > maxBytes)
				throw new PortableWorktreeError("oversize", "Selected content exceeds the transfer limit.");
			drafts.push({ path: relativePath, kind: "symlink", mode: "120000", content });
			continue;
		}
		const remaining = maxBytes - contentBytes;
		const content = await readWorktreeFileBounded(inspected.fullPath, inspected.size, remaining);
		contentBytes += content.byteLength;
		drafts.push({
			path: relativePath,
			kind: "file",
			mode: inspected.executable ? "100755" : "100644",
			content,
		});
	}
	return { drafts, contentBytes };
}

async function validateIndexSymlinks(
	target: GitTarget,
	indexMap: ReadonlyMap<string, IndexEntry>,
	signal?: AbortSignal,
): Promise<void> {
	for (const entry of indexMap.values()) {
		if (entry.mode !== "120000") continue;
		const blob = await readGitBlob(target, entry.oid, MAX_SYMLINK_BYTES + 1, signal);
		if (blob.byteLength > MAX_SYMLINK_BYTES) {
			throw new PortableWorktreeError("unsafe_symlink", `Symlink target is too long: ${entry.path}`, {
				path: entry.path,
			});
		}
		const targetText = decodeUtf8Strict(blob, "unsafe_symlink", `Symlink target at ${entry.path}`);
		validateSymlinkTarget(entry.path, targetText);
	}
}

async function createHistoryPack(
	target: GitTarget,
	baseCommit: string,
	headCommit: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const objectsResult = await runGit(
		target,
		["rev-list", "--objects", "--no-object-names", `${baseCommit}..${headCommit}`],
		{ signal, maxStdoutBytes: MAX_GIT_LISTING_BYTES },
	);
	if (objectsResult.exitCode !== 0) throw gitFailure("object_unavailable", "git rev-list --objects", objectsResult);
	const objectIds = new TextDecoder()
		.decode(objectsResult.stdout)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0);
	if (objectIds.length === 0) {
		throw new PortableWorktreeError("object_unavailable", "No Git objects were found for the captured commit range.");
	}
	const input = `${objectIds.join("\n")}\n`;
	const packResult = await runGit(target, ["pack-objects", "--stdout"], {
		stdin: input,
		signal,
		maxStdoutBytes: Math.max(1, maxBytes),
	});
	if (packResult.exitCode !== 0) throw gitFailure("pack_verification_failed", "git pack-objects", packResult);
	const packBytes = packResult.stdout;
	if (packBytes.byteLength < 12 || Buffer.from(packBytes.subarray(0, 4)).toString("ascii") !== "PACK") {
		throw new PortableWorktreeError("pack_verification_failed", "Captured history pack is malformed.");
	}
	return packBytes;
}

function normalizeStagedEntry(value: unknown): PortableWorktreeStagedEntry {
	const record = expectRecord(value, "staged entry");
	expectExactKeys(record, ["path", "change", "mode", "gitOid", "sizeBytes", "offset", "sha256"], "staged entry");
	const pathValue = expectString(record.path, "staged path");
	validatePortablePath(pathValue);
	const change = expectEnum(record.change, ["added", "modified", "mode", "deleted"] as const, "staged change");
	if (change === "deleted") {
		if (
			record.mode !== null ||
			record.gitOid !== null ||
			record.sizeBytes !== null ||
			record.offset !== null ||
			record.sha256 !== null
		) {
			throw invalidPackage("Deleted staged entry must not include content metadata.", { path: pathValue });
		}
		return { path: pathValue, change, mode: null, gitOid: null, sizeBytes: null, offset: null, sha256: null };
	}
	if (record.mode !== "100644" && record.mode !== "100755" && record.mode !== "120000") {
		throw invalidPackage(`Invalid staged mode for ${pathValue}.`, { path: pathValue });
	}
	const mode = record.mode;
	const gitOid = expectString(record.gitOid, "staged gitOid");
	const hasContent = change === "added" || change === "modified";
	let sizeBytes: number | null = null;
	let offset: number | null = null;
	let sha: string | null = null;
	if (hasContent) {
		sizeBytes = expectNonNegativeInteger(record.sizeBytes, "staged sizeBytes");
		offset = expectNonNegativeInteger(record.offset, "staged offset");
		sha = expectHexDigest(record.sha256, "staged sha256");
	} else if (record.sizeBytes !== null || record.offset !== null || record.sha256 !== null) {
		throw invalidPackage("Mode-only staged entry must not include content metadata.", { path: pathValue });
	}
	return { path: pathValue, change, mode, gitOid, sizeBytes, offset, sha256: sha };
}

function normalizeUnstagedEntry(value: unknown): PortableWorktreeUnstagedEntry {
	const record = expectRecord(value, "unstaged entry");
	expectExactKeys(record, ["path", "change", "kind", "mode", "sizeBytes", "offset", "sha256"], "unstaged entry");
	const pathValue = expectString(record.path, "unstaged path");
	validatePortablePath(pathValue);
	const change = expectEnum(record.change, ["modified", "mode", "deleted", "typechange"] as const, "unstaged change");
	if (change === "deleted") {
		if (
			record.kind !== null ||
			record.mode !== null ||
			record.sizeBytes !== null ||
			record.offset !== null ||
			record.sha256 !== null
		) {
			throw invalidPackage("Deleted unstaged entry must not include content metadata.", { path: pathValue });
		}
		return { path: pathValue, change, kind: null, mode: null, sizeBytes: null, offset: null, sha256: null };
	}
	const kind = expectEnum(record.kind, ["file", "symlink"] as const, "unstaged kind");
	if (record.mode !== "100644" && record.mode !== "100755" && record.mode !== "120000") {
		throw invalidPackage(`Invalid unstaged mode for ${pathValue}.`, { path: pathValue });
	}
	const mode = record.mode;
	if (kind === "symlink" && mode !== "120000") throw invalidPackage("Symlink entry must use mode 120000.");
	if (kind === "file" && mode === "120000") throw invalidPackage("File entry must use a regular file mode.");
	if (change === "mode") {
		if (kind !== "file") throw invalidPackage("Mode-only change must be a regular file.", { path: pathValue });
		if (record.sizeBytes !== null || record.offset !== null || record.sha256 !== null) {
			throw invalidPackage("Mode-only unstaged entry must not include content metadata.", { path: pathValue });
		}
		return { path: pathValue, change, kind, mode, sizeBytes: null, offset: null, sha256: null };
	}
	const sizeBytes = expectNonNegativeInteger(record.sizeBytes, "unstaged sizeBytes");
	const offset = expectNonNegativeInteger(record.offset, "unstaged offset");
	const sha = expectHexDigest(record.sha256, "unstaged sha256");
	return { path: pathValue, change, kind, mode, sizeBytes, offset, sha256: sha };
}

function normalizeUntrackedEntry(value: unknown): PortableWorktreeUntrackedEntry {
	const record = expectRecord(value, "untracked entry");
	expectExactKeys(record, ["path", "kind", "mode", "sizeBytes", "offset", "sha256"], "untracked entry");
	const pathValue = expectString(record.path, "untracked path");
	validatePortablePath(pathValue);
	const kind = expectEnum(record.kind, ["file", "symlink"] as const, "untracked kind");
	if (record.mode !== "100644" && record.mode !== "100755" && record.mode !== "120000") {
		throw invalidPackage(`Invalid untracked mode for ${pathValue}.`, { path: pathValue });
	}
	const mode = record.mode;
	if (kind === "symlink" && mode !== "120000") throw invalidPackage("Symlink entry must use mode 120000.");
	if (kind === "file" && mode === "120000") throw invalidPackage("File entry must use a regular file mode.");
	const sizeBytes = expectNonNegativeInteger(record.sizeBytes, "untracked sizeBytes");
	const offset = expectNonNegativeInteger(record.offset, "untracked offset");
	const sha = expectHexDigest(record.sha256, "untracked sha256");
	return { path: pathValue, kind, mode, sizeBytes, offset, sha256: sha };
}

function expectRecord(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw invalidPackage(`${what} must be an object.`);
	}
	return value as Record<string, unknown>;
}

function expectExactKeys(record: Record<string, unknown>, expected: readonly string[], what: string): void {
	const keys = Object.keys(record);
	if (keys.length !== expected.length || expected.some(key => !Object.hasOwn(record, key))) {
		throw invalidPackage(`${what} has unexpected or missing fields.`);
	}
}

function expectString(value: unknown, what: string): string {
	if (typeof value !== "string") throw invalidPackage(`${what} must be a string.`);
	return value;
}

function expectNonNegativeInteger(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw invalidPackage(`${what} must be a non-negative safe integer.`);
	}
	return value;
}

function expectHexDigest(value: unknown, what: string): string {
	if (typeof value !== "string" || !isLowerHex(value, 64)) {
		throw invalidPackage(`${what} must be a lowercase 64-character SHA-256 digest.`);
	}
	return value;
}

function expectEnum<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
	if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
		throw invalidPackage(`${what} is invalid.`);
	}
	return value as T;
}

function canonicalStagedEntry(entry: PortableWorktreeStagedEntry): PortableWorktreeStagedEntry {
	return {
		path: entry.path,
		change: entry.change,
		mode: entry.mode,
		gitOid: entry.gitOid,
		sizeBytes: entry.sizeBytes,
		offset: entry.offset,
		sha256: entry.sha256,
	};
}

function canonicalUnstagedEntry(entry: PortableWorktreeUnstagedEntry): PortableWorktreeUnstagedEntry {
	return {
		path: entry.path,
		change: entry.change,
		kind: entry.kind,
		mode: entry.mode,
		sizeBytes: entry.sizeBytes,
		offset: entry.offset,
		sha256: entry.sha256,
	};
}

function canonicalUntrackedEntry(entry: PortableWorktreeUntrackedEntry): PortableWorktreeUntrackedEntry {
	return {
		path: entry.path,
		kind: entry.kind,
		mode: entry.mode,
		sizeBytes: entry.sizeBytes,
		offset: entry.offset,
		sha256: entry.sha256,
	};
}

function canonicalManifestWithoutDigest(manifest: Omit<PortableWorktreeManifest, "sha256">): string {
	return JSON.stringify({
		format: manifest.format,
		version: manifest.version,
		baseCommit: manifest.baseCommit,
		headCommit: manifest.headCommit,
		headRef: manifest.headRef,
		objectFormat: manifest.objectFormat,
		historyPack: manifest.historyPack
			? {
					offset: manifest.historyPack.offset,
					sizeBytes: manifest.historyPack.sizeBytes,
					sha256: manifest.historyPack.sha256,
				}
			: null,
		scope: {
			commits: manifest.scope.commits,
			staged: manifest.scope.staged.map(canonicalStagedEntry),
			unstaged: manifest.scope.unstaged.map(canonicalUnstagedEntry),
			untracked: manifest.scope.untracked.map(canonicalUntrackedEntry),
			paths: manifest.scope.paths,
		},
		sizeBytes: manifest.sizeBytes,
		bodySizeBytes: manifest.bodySizeBytes,
		limitations: manifest.limitations,
	});
}

function computePackageDigest(manifest: PortableWorktreeManifest, body: Uint8Array): string {
	const hash = crypto.createHash("sha256");
	hash.update(canonicalManifestWithoutDigest(manifest), "utf8");
	hash.update("\0", "utf8");
	hash.update(body);
	return hash.digest("hex");
}

function makeManifest(
	fields: Omit<PortableWorktreeManifest, "sizeBytes" | "sha256">,
	sizeBytes: number,
	sha256: string,
): PortableWorktreeManifest {
	return {
		format: fields.format,
		version: fields.version,
		baseCommit: fields.baseCommit,
		headCommit: fields.headCommit,
		headRef: fields.headRef,
		objectFormat: fields.objectFormat,
		historyPack: fields.historyPack,
		scope: fields.scope,
		sizeBytes,
		bodySizeBytes: fields.bodySizeBytes,
		sha256,
		limitations: fields.limitations,
	};
}

function serializePackage(
	fields: Omit<PortableWorktreeManifest, "sizeBytes" | "sha256">,
	body: Uint8Array,
): CapturedPortableWorktree {
	let sizeBytes = 0;
	for (let attempt = 0; attempt < 16; attempt += 1) {
		const probe = makeManifest(fields, sizeBytes, ZERO_SHA256);
		const probeJson = JSON.stringify(probe);
		const total = HEADER_BYTES + Buffer.byteLength(probeJson, "utf8") + body.byteLength;
		if (total === sizeBytes) break;
		sizeBytes = total;
		if (attempt === 15)
			throw new PortableWorktreeError("restore_failed", "Could not stabilize package size metadata.");
	}
	const manifest = makeManifest(fields, sizeBytes, ZERO_SHA256);
	const digest = computePackageDigest(manifest, body);
	const finalManifest = makeManifest(fields, sizeBytes, digest);
	const manifestBytes = Buffer.from(JSON.stringify(finalManifest), "utf8");
	if (manifestBytes.byteLength > MAX_MANIFEST_BYTES)
		throw new PortableWorktreeError("oversize", "Manifest exceeds 1 MiB.");
	const header = Buffer.alloc(HEADER_MAGIC.byteLength + 4);
	HEADER_MAGIC.copy(header, 0);
	header.writeUInt32BE(manifestBytes.byteLength, HEADER_MAGIC.byteLength);
	const bytes = Buffer.concat([header, manifestBytes, body]);
	if (bytes.byteLength !== finalManifest.sizeBytes) {
		throw new PortableWorktreeError("restore_failed", "Serialized package size did not match manifest metadata.");
	}
	return { bytes, manifest: finalManifest, digest: finalManifest.sha256 };
}

export async function capturePortableWorktree(
	options: CapturePortableWorktreeOptions,
): Promise<CapturedPortableWorktree> {
	if (typeof options !== "object" || options === null) throw invalidOptions("Options object is required.");
	assertSupportedPlatform();
	throwIfAborted(options.signal);
	if (typeof options.base !== "string" || options.base.trim().length === 0) {
		throw invalidOptions("base must be a non-empty commit-ish string.");
	}
	if (options.untracked !== undefined && !Array.isArray(options.untracked)) {
		throw invalidOptions("untracked must be an array of repository-relative paths.");
	}
	const untrackedSelection = options.untracked ?? [];
	for (const entry of untrackedSelection) {
		if (typeof entry !== "string") throw invalidOptions("untracked entries must be strings.");
	}
	const maxBytes = validateMaxBytes(options.maxBytes);
	if (typeof options.cwd !== "string" || options.cwd.length === 0) throw invalidOptions("cwd is required.");
	await requireSupportedGit(options.cwd);
	throwIfAborted(options.signal);

	const repoRoot = await resolveRepoRoot(options.cwd, options.signal);
	const sourceTarget: GitTarget = { cwd: repoRoot };
	const format = await readObjectFormat(sourceTarget, options.signal);
	const baseCommit = await resolveCommit(sourceTarget, options.base, "base_not_found", options.signal);
	const headCommit = await resolveCommit(sourceTarget, "HEAD", "head_not_found", options.signal);
	if (!isLowerHex(baseCommit, oidLength(format)) || !isLowerHex(headCommit, oidLength(format))) {
		throw new PortableWorktreeError(
			"unsupported_object_format",
			"Resolved commit ids do not match the repository object format.",
		);
	}
	await assertAncestor(sourceTarget, baseCommit, headCommit, options.signal);
	const headRef = await readHeadRef(sourceTarget, options.signal);
	const commitList = await readCommitList(sourceTarget, baseCommit, headCommit, options.signal);

	await inspectHistoryTrees(sourceTarget, commitList, headCommit, format, options.signal);
	const headTreeEntries = await listTree(sourceTarget, headCommit, format, options.signal);
	const headMap = new Map(headTreeEntries.map(entry => [entry.path, entry] as const));
	const indexEntries = await listIndex(sourceTarget, format, options.signal);
	const indexMap = new Map(indexEntries.map(entry => [entry.path, entry] as const));
	await validateIndexSymlinks(sourceTarget, indexMap, options.signal);

	let contentBytes = 0;
	const reserveContent = (byteLength: number): void => {
		contentBytes += byteLength;
		if (contentBytes > maxBytes) {
			throw new PortableWorktreeError("oversize", "Captured working-tree content exceeds the transfer limit.");
		}
	};

	const stagedDrafts: StagedDraft[] = [];
	const allTrackedPaths = sortedUniquePaths([...headMap.keys(), ...indexMap.keys()]);
	for (const relativePath of allTrackedPaths) {
		const headEntry = headMap.get(relativePath);
		const indexEntry = indexMap.get(relativePath);
		if (indexEntry && !headEntry) {
			const remaining = Math.max(1, maxBytes - contentBytes);
			const content = await readGitBlob(sourceTarget, indexEntry.oid, remaining, options.signal);
			reserveContent(content.byteLength);
			if (indexEntry.mode === "120000") {
				const targetText = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${relativePath}`);
				validateSymlinkTarget(relativePath, targetText);
			}
			stagedDrafts.push({
				path: relativePath,
				change: "added",
				mode: indexEntry.mode,
				gitOid: indexEntry.oid,
				content,
			});
			continue;
		}
		if (!indexEntry && headEntry) {
			stagedDrafts.push({ path: relativePath, change: "deleted", mode: null, gitOid: null, content: null });
			continue;
		}
		if (!indexEntry || !headEntry) continue;
		if (indexEntry.oid !== headEntry.oid) {
			const remaining = Math.max(1, maxBytes - contentBytes);
			const content = await readGitBlob(sourceTarget, indexEntry.oid, remaining, options.signal);
			reserveContent(content.byteLength);
			if (indexEntry.mode === "120000") {
				const targetText = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${relativePath}`);
				validateSymlinkTarget(relativePath, targetText);
			}
			stagedDrafts.push({
				path: relativePath,
				change: "modified",
				mode: indexEntry.mode,
				gitOid: indexEntry.oid,
				content,
			});
		} else if (indexEntry.mode !== headEntry.mode) {
			if (indexEntry.mode === "120000") {
				const targetBytes = await readGitBlob(sourceTarget, indexEntry.oid, MAX_SYMLINK_BYTES + 1, options.signal);
				if (targetBytes.byteLength > MAX_SYMLINK_BYTES) {
					throw new PortableWorktreeError("unsafe_symlink", `Symlink target is too long: ${relativePath}`, {
						path: relativePath,
					});
				}
				const targetText = decodeUtf8Strict(targetBytes, "unsafe_symlink", `Symlink target at ${relativePath}`);
				validateSymlinkTarget(relativePath, targetText);
			}
			stagedDrafts.push({
				path: relativePath,
				change: "mode",
				mode: indexEntry.mode,
				gitOid: indexEntry.oid,
				content: null,
			});
		}
	}

	const regularFiles = new Set<string>();
	const workingLinks = new Map<string, string>();
	const unstagedDrafts: UnstagedDraft[] = [];
	for (const indexEntry of indexEntries) {
		const inspected = await inspectWorktreePath(repoRoot, indexEntry.path);
		if (inspected.kind === "file") regularFiles.add(indexEntry.path);
		if (inspected.kind === "missing") {
			unstagedDrafts.push({ path: indexEntry.path, change: "deleted", kind: null, mode: null, content: null });
			continue;
		}
		if (inspected.kind === "symlink") {
			workingLinks.set(indexEntry.path, inspected.target);
			validateSymlinkTarget(indexEntry.path, inspected.target);
			const targetBytes = new TextEncoder().encode(inspected.target);
			const targetOid = gitBlobOid(format, targetBytes);
			if (indexEntry.mode === "120000" && targetOid === indexEntry.oid) continue;
			reserveContent(targetBytes.byteLength);
			unstagedDrafts.push({
				path: indexEntry.path,
				change: indexEntry.mode === "120000" ? "modified" : "typechange",
				kind: "symlink",
				mode: "120000",
				content: targetBytes,
			});
			continue;
		}
		const workMode: PortableWorktreeFileMode = inspected.executable ? "100755" : "100644";
		const hashed = await hashFileAsGitBlob(inspected.fullPath, format, inspected.size);
		if (indexEntry.mode === "120000") {
			const remaining = Math.max(1, maxBytes - contentBytes);
			const content = await readWorktreeFileBounded(inspected.fullPath, inspected.size, remaining);
			reserveContent(content.byteLength);
			unstagedDrafts.push({
				path: indexEntry.path,
				change: "typechange",
				kind: "file",
				mode: workMode,
				content,
			});
			continue;
		}
		if (hashed.oid !== indexEntry.oid) {
			const remaining = Math.max(1, maxBytes - contentBytes);
			const content = await readWorktreeFileBounded(inspected.fullPath, inspected.size, remaining);
			reserveContent(content.byteLength);
			unstagedDrafts.push({
				path: indexEntry.path,
				change: "modified",
				kind: "file",
				mode: workMode,
				content,
			});
		} else if (workMode !== indexEntry.mode) {
			unstagedDrafts.push({
				path: indexEntry.path,
				change: "mode",
				kind: "file",
				mode: workMode,
				content: null,
			});
		}
	}

	const untrackedResult = await readUntrackedSelection(
		sourceTarget,
		repoRoot,
		untrackedSelection,
		indexMap,
		maxBytes - contentBytes,
		options.signal,
	);
	contentBytes += untrackedResult.contentBytes;
	const untrackedDrafts = untrackedResult.drafts.sort((left, right) => compareCodePoints(left.path, right.path));

	for (const entry of untrackedDrafts) {
		if (entry.kind === "file") regularFiles.add(entry.path);
		else workingLinks.set(entry.path, decodeUtf8Strict(entry.content, "unsafe_symlink", entry.path));
	}
	for (const [link, target] of workingLinks) requireDirectFile(link, target, regularFiles);
	let packBytes: Uint8Array = new Uint8Array(0);
	let historyPack: PortableWorktreeHistoryPack | null = null;
	if (commitList.length > 0) {
		const packBudget = maxBytes - contentBytes;
		if (packBudget <= 0) throw new PortableWorktreeError("oversize", "Commit history exceeds the transfer limit.");
		packBytes = await createHistoryPack(sourceTarget, baseCommit, headCommit, packBudget, options.signal);
		historyPack = { offset: 0, sizeBytes: packBytes.byteLength, sha256: sha256Hex(packBytes) };
	}

	const bodyChunks: Uint8Array[] = [];
	if (packBytes.byteLength > 0) bodyChunks.push(packBytes);
	let bodyOffset = packBytes.byteLength;
	const stagedContentByPath = new Map<string, Uint8Array>();
	const stagedEntries: PortableWorktreeStagedEntry[] = [];
	for (const draft of stagedDrafts.sort((left, right) => compareCodePoints(left.path, right.path))) {
		let sizeBytes: number | null = null;
		let offset: number | null = null;
		let sha256: string | null = null;
		if (draft.content) {
			sizeBytes = draft.content.byteLength;
			offset = bodyOffset;
			sha256 = sha256Hex(draft.content);
			bodyChunks.push(draft.content);
			stagedContentByPath.set(draft.path, draft.content);
			bodyOffset += draft.content.byteLength;
		}
		stagedEntries.push({
			path: draft.path,
			change: draft.change,
			mode: draft.mode,
			gitOid: draft.gitOid,
			sizeBytes,
			offset,
			sha256,
		});
	}
	const unstagedEntries: PortableWorktreeUnstagedEntry[] = [];
	for (const draft of unstagedDrafts.sort((left, right) => compareCodePoints(left.path, right.path))) {
		let sizeBytes: number | null = null;
		let offset: number | null = null;
		let sha256: string | null = null;
		if (draft.content) {
			sizeBytes = draft.content.byteLength;
			offset = bodyOffset;
			sha256 = sha256Hex(draft.content);
			bodyChunks.push(draft.content);
			bodyOffset += draft.content.byteLength;
		}
		unstagedEntries.push({
			path: draft.path,
			change: draft.change,
			kind: draft.kind,
			mode: draft.mode,
			sizeBytes,
			offset,
			sha256,
		});
	}
	const untrackedEntries: PortableWorktreeUntrackedEntry[] = [];
	for (const draft of untrackedDrafts) {
		const sizeBytes = draft.content.byteLength;
		const offset = bodyOffset;
		const sha256 = sha256Hex(draft.content);
		bodyChunks.push(draft.content);
		bodyOffset += sizeBytes;
		untrackedEntries.push({ path: draft.path, kind: draft.kind, mode: draft.mode, sizeBytes, offset, sha256 });
	}
	const body = Buffer.concat(bodyChunks);
	if (body.byteLength !== bodyOffset) {
		throw new PortableWorktreeError("restore_failed", "Internal body layout mismatch.");
	}
	if (body.byteLength > maxBytes) {
		throw new PortableWorktreeError("oversize", "Captured package exceeds the transfer limit.");
	}

	const scopePaths = sortedUniquePaths([
		...stagedEntries.map(entry => entry.path),
		...unstagedEntries.map(entry => entry.path),
		...untrackedEntries.map(entry => entry.path),
	]);
	const fields: Omit<PortableWorktreeManifest, "sizeBytes" | "sha256"> = {
		format: PORTABLE_WORKTREE_FORMAT,
		version: PORTABLE_WORKTREE_VERSION,
		baseCommit,
		headCommit,
		headRef,
		objectFormat: format,
		historyPack,
		scope: {
			commits: commitList,
			staged: stagedEntries,
			unstaged: unstagedEntries,
			untracked: untrackedEntries,
			paths: scopePaths,
		},
		bodySizeBytes: body.byteLength,
		limitations: [...PORTABLE_WORKTREE_LIMITATIONS],
	};
	const result = serializePackage(fields, body);
	if (result.bytes.byteLength > maxBytes) {
		throw new PortableWorktreeError(
			"oversize",
			`Serialized package is ${result.bytes.byteLength} bytes, exceeding the ${maxBytes} byte limit.`,
		);
	}

	// Fail closed if HEAD, base, or the index changed during capture.
	const finalHead = await resolveCommit(sourceTarget, "HEAD", "head_not_found", options.signal);
	const finalBase = await resolveCommit(sourceTarget, options.base, "base_not_found", options.signal);
	const finalIndexEntries = await listIndex(sourceTarget, format, options.signal);
	if (
		finalHead !== headCommit ||
		finalBase !== baseCommit ||
		finalIndexEntries.length !== indexEntries.length ||
		finalIndexEntries.some((entry, position) => {
			const original = indexEntries[position];
			return !original || original.path !== entry.path || original.mode !== entry.mode || original.oid !== entry.oid;
		})
	) {
		throw new PortableWorktreeError("source_changed", "Source HEAD, base, or index changed while capturing.");
	}
	return result;
}

function parsePortableWorktreePackage(bytes: Uint8Array, maxBytes: number): ParsedPackage {
	if (!(bytes instanceof Uint8Array)) throw invalidOptions("bytes must be a Uint8Array.");
	if (bytes.byteLength > maxBytes) {
		throw new PortableWorktreeError(
			"oversize",
			`Package is ${bytes.byteLength} bytes, exceeding the ${maxBytes} byte limit.`,
		);
	}
	if (bytes.byteLength < HEADER_BYTES) throw invalidPackage("Package is shorter than the header.");
	if (!Buffer.from(bytes.subarray(0, HEADER_MAGIC.byteLength)).equals(HEADER_MAGIC)) {
		throw invalidPackage("Package magic is not recognized.");
	}
	const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
		HEADER_MAGIC.byteLength,
		false,
	);
	if (manifestLength === 0 || manifestLength > MAX_MANIFEST_BYTES) {
		throw invalidPackage("Manifest length is invalid.");
	}
	const manifestStart = HEADER_BYTES;
	const bodyStart = manifestStart + manifestLength;
	if (bodyStart > bytes.byteLength) throw invalidPackage("Manifest length exceeds the package length.");
	const manifestBytes = bytes.subarray(manifestStart, bodyStart);
	const body = bytes.subarray(bodyStart);
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
	} catch {
		throw invalidPackage("Manifest is not valid UTF-8 JSON.");
	}
	const manifest = normalizeManifest(raw, body.byteLength, bytes.byteLength);
	const computedDigest = computePackageDigest(manifest, body);
	if (!constantTimeEqualHex(computedDigest, manifest.sha256)) {
		throw new PortableWorktreeError("digest_mismatch", "Package digest does not match its manifest and body.");
	}

	const stagedContent = new Map<string, Uint8Array>();
	const unstagedContent = new Map<string, Uint8Array>();
	const untrackedContent = new Map<string, Uint8Array>();
	let cursor = 0;
	let historyPackBytes: Uint8Array | null = null;
	if (manifest.historyPack) {
		if (manifest.historyPack.offset !== 0 || manifest.historyPack.sizeBytes > body.byteLength) {
			throw invalidPackage("History pack bounds are invalid.");
		}
		historyPackBytes = body.subarray(0, manifest.historyPack.sizeBytes);
		if (sha256Hex(historyPackBytes) !== manifest.historyPack.sha256) {
			throw invalidPackage("History pack digest does not match the manifest.");
		}
		cursor = manifest.historyPack.sizeBytes;
	}
	for (const entry of manifest.scope.staged) {
		if (entry.sizeBytes === null || entry.offset === null || entry.sha256 === null) continue;
		const content = sliceBodyEntry(body, entry.offset, entry.sizeBytes, entry.sha256, entry.path);
		if (entry.offset !== cursor)
			throw invalidPackage("Staged content offsets are not contiguous.", { path: entry.path });
		if (entry.change === "added" || entry.change === "modified") {
			const oid = gitBlobOid(manifest.objectFormat, content);
			if (oid !== entry.gitOid) {
				throw invalidPackage("Staged blob object id does not match its content.", { path: entry.path });
			}
			stagedContent.set(entry.path, content);
		}
		cursor += entry.sizeBytes;
	}
	for (const entry of manifest.scope.unstaged) {
		if (entry.sizeBytes === null || entry.offset === null || entry.sha256 === null) continue;
		if (entry.offset !== cursor)
			throw invalidPackage("Unstaged content offsets are not contiguous.", { path: entry.path });
		const content = sliceBodyEntry(body, entry.offset, entry.sizeBytes, entry.sha256, entry.path);
		if (entry.kind === "symlink") {
			const target = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${entry.path}`);
			validateSymlinkTarget(entry.path, target);
		}
		unstagedContent.set(entry.path, content);
		cursor += entry.sizeBytes;
	}
	for (const entry of manifest.scope.untracked) {
		if (entry.offset !== cursor)
			throw invalidPackage("Untracked content offsets are not contiguous.", { path: entry.path });
		const content = sliceBodyEntry(body, entry.offset, entry.sizeBytes, entry.sha256, entry.path);
		if (entry.kind === "symlink") {
			const target = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${entry.path}`);
			validateSymlinkTarget(entry.path, target);
		}
		untrackedContent.set(entry.path, content);
		cursor += entry.sizeBytes;
	}
	if (cursor !== body.byteLength) {
		throw invalidPackage("Package body has unreferenced or truncated bytes.");
	}
	return { manifest, body, historyPackBytes, stagedContent, unstagedContent, untrackedContent };
}

function sliceBodyEntry(
	body: Uint8Array,
	offset: number,
	sizeBytes: number,
	expectedSha: string,
	entryPath: string,
): Uint8Array {
	if (offset > body.byteLength || sizeBytes > body.byteLength - offset) {
		throw invalidPackage("Entry content range is outside the package body.", { path: entryPath });
	}
	const content = body.subarray(offset, offset + sizeBytes);
	if (sha256Hex(content) !== expectedSha) {
		throw invalidPackage("Entry content digest does not match the manifest.", { path: entryPath });
	}
	return content;
}

function normalizeManifest(raw: unknown, bodySizeBytes: number, packageSizeBytes: number): PortableWorktreeManifest {
	const record = expectRecord(raw, "manifest");
	expectExactKeys(
		record,
		[
			"format",
			"version",
			"baseCommit",
			"headCommit",
			"headRef",
			"objectFormat",
			"historyPack",
			"scope",
			"sizeBytes",
			"bodySizeBytes",
			"sha256",
			"limitations",
		],
		"manifest",
	);
	if (record.format !== PORTABLE_WORKTREE_FORMAT) throw invalidPackage("Unsupported package format.");
	if (record.version !== PORTABLE_WORKTREE_VERSION) throw invalidPackage("Unsupported package version.");
	const objectFormat = expectEnum(record.objectFormat, ["sha1", "sha256"] as const, "objectFormat");
	const baseCommit = expectString(record.baseCommit, "baseCommit");
	const headCommit = expectString(record.headCommit, "headCommit");
	validateOid(baseCommit, objectFormat, "baseCommit");
	validateOid(headCommit, objectFormat, "headCommit");
	if (record.headRef !== null) {
		const headRef = expectString(record.headRef, "headRef");
		if (!headRef.startsWith("refs/") || /[\0-\x1f\x7f]/.test(headRef) || headRef.length > 1024) {
			throw invalidPackage("headRef is invalid.");
		}
	}
	const sizeBytes = expectNonNegativeInteger(record.sizeBytes, "sizeBytes");
	const bodyBytes = expectNonNegativeInteger(record.bodySizeBytes, "bodySizeBytes");
	if (sizeBytes !== packageSizeBytes) throw invalidPackage("Manifest sizeBytes does not match the package length.");
	if (bodyBytes !== bodySizeBytes) throw invalidPackage("Manifest bodySizeBytes does not match the body length.");
	const sha256 = expectHexDigest(record.sha256, "sha256");
	const rawLimitations = record.limitations;
	if (!Array.isArray(rawLimitations) || rawLimitations.length !== PORTABLE_WORKTREE_LIMITATIONS.length) {
		throw invalidPackage("limitations must match this package version.");
	}
	for (let index = 0; index < PORTABLE_WORKTREE_LIMITATIONS.length; index += 1) {
		if (rawLimitations[index] !== PORTABLE_WORKTREE_LIMITATIONS[index]) {
			throw invalidPackage("limitations must match this package version.");
		}
	}

	const scopeRecord = expectRecord(record.scope, "scope");
	expectExactKeys(scopeRecord, ["commits", "staged", "unstaged", "untracked", "paths"], "scope");
	const rawCommits = scopeRecord.commits;
	const rawStaged = scopeRecord.staged;
	const rawUnstaged = scopeRecord.unstaged;
	const rawUntracked = scopeRecord.untracked;
	const rawPaths = scopeRecord.paths;
	if (
		!Array.isArray(rawCommits) ||
		!Array.isArray(rawStaged) ||
		!Array.isArray(rawUnstaged) ||
		!Array.isArray(rawUntracked) ||
		!Array.isArray(rawPaths)
	) {
		throw invalidPackage("scope lists are invalid.");
	}
	const commits = rawCommits.map(commit => expectString(commit, "scope commit"));
	for (const commit of commits) validateOid(commit, objectFormat, "scope commit");
	for (let index = 1; index < commits.length; index += 1) {
		const previous = commits[index - 1] ?? "";
		const current = commits[index] ?? "";
		if (compareCodePoints(previous, current) >= 0) throw invalidPackage("scope commits must be unique and sorted.");
	}
	if (headCommit === baseCommit) {
		if (commits.length !== 0) throw invalidPackage("Equal base and head commits must not list commits.");
	} else {
		if (commits.length === 0 || !commits.includes(headCommit)) {
			throw invalidPackage("scope commits must include headCommit when it differs from baseCommit.");
		}
	}

	const staged = rawStaged.map(normalizeStagedEntry);
	for (const entry of staged) if (entry.gitOid !== null) validateOid(entry.gitOid, objectFormat, "staged gitOid");
	const unstaged = rawUnstaged.map(normalizeUnstagedEntry);
	const untracked = rawUntracked.map(normalizeUntrackedEntry);
	for (const list of [staged, unstaged, untracked]) {
		for (let index = 1; index < list.length; index += 1) {
			const previous = list[index - 1]?.path ?? "";
			const current = list[index]?.path ?? "";
			if (compareCodePoints(previous, current) >= 0)
				throw invalidPackage("scope entries must be sorted and unique.");
		}
	}
	const paths = rawPaths.map(value => expectString(value, "scope path"));
	for (const value of paths) validatePortablePath(value);
	const expectedPaths = sortedUniquePaths([
		...staged.map(entry => entry.path),
		...unstaged.map(entry => entry.path),
		...untracked.map(entry => entry.path),
	]);
	if (paths.length !== expectedPaths.length || paths.some((value, index) => value !== expectedPaths[index])) {
		throw invalidPackage("scope.paths does not match the listed changed paths.");
	}
	const stagedByPath = new Map(staged.map(entry => [entry.path, entry] as const));
	for (const entry of untracked) {
		if (unstaged.some(unstagedEntry => unstagedEntry.path === entry.path)) {
			throw invalidPackage("Untracked path also appears as unstaged.", { path: entry.path });
		}
		const stagedEntry = stagedByPath.get(entry.path);
		if (stagedEntry && stagedEntry.change !== "deleted") {
			throw invalidPackage("Untracked path also appears as a non-deleted staged entry.", { path: entry.path });
		}
	}

	let historyPack: PortableWorktreeHistoryPack | null = null;
	if (record.historyPack !== null) {
		const packRecord = expectRecord(record.historyPack, "historyPack");
		expectExactKeys(packRecord, ["offset", "sizeBytes", "sha256"], "historyPack");
		const offset = expectNonNegativeInteger(packRecord.offset, "historyPack offset");
		if (offset !== 0) throw invalidPackage("historyPack offset must be 0.");
		const packSize = expectNonNegativeInteger(packRecord.sizeBytes, "historyPack sizeBytes");
		const packSha = expectHexDigest(packRecord.sha256, "historyPack sha256");
		if (packSize === 0 || packSize > bodySizeBytes) throw invalidPackage("historyPack size is invalid.");
		historyPack = { offset, sizeBytes: packSize, sha256: packSha };
	}
	if (commits.length > 0 !== (historyPack !== null)) {
		throw invalidPackage("historyPack presence must match the captured commit scope.");
	}

	return makeManifest(
		{
			format: PORTABLE_WORKTREE_FORMAT,
			version: PORTABLE_WORKTREE_VERSION,
			baseCommit,
			headCommit,
			headRef: record.headRef as string | null,
			objectFormat,
			historyPack,
			scope: { commits, staged, unstaged, untracked, paths },
			bodySizeBytes: bodyBytes,
			limitations: [...PORTABLE_WORKTREE_LIMITATIONS],
		},
		sizeBytes,
		sha256,
	);
}

async function resolveDestinationObjectsDir(
	target: GitTarget,
	signal?: AbortSignal,
): Promise<{ commonDir: string; objectsDir: string }> {
	const result = await runGit(target, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		signal,
		maxStdoutBytes: 4096,
	});
	if (result.exitCode !== 0)
		throw new PortableWorktreeError("not_git_repository", "Could not resolve the Git common directory.");
	const raw = decodeUtf8Strict(result.stdout, "unsafe_path", "Git common directory").replace(/\r?\n$/, "");
	if (!path.isAbsolute(raw))
		throw new PortableWorktreeError("not_git_repository", "Git common directory was not absolute.");
	let commonDir: string;
	try {
		commonDir = await fs.realpath(raw);
	} catch {
		throw new PortableWorktreeError("not_git_repository", "Git common directory is inaccessible.");
	}
	const objectsDir = path.join(commonDir, "objects");
	try {
		const stat = await fs.stat(objectsDir);
		if (!stat.isDirectory()) throw new Error("not a directory");
		return { commonDir, objectsDir: await fs.realpath(objectsDir) };
	} catch {
		throw new PortableWorktreeError("not_git_repository", "Git object directory is inaccessible.");
	}
}

async function listWorktreePaths(target: GitTarget, signal?: AbortSignal): Promise<string[]> {
	const result = await runGit(target, ["worktree", "list", "--porcelain"], { signal, maxStdoutBytes: 1024 * 1024 });
	if (result.exitCode !== 0) throw gitFailure("not_git_repository", "git worktree list", result);
	const output = new TextDecoder().decode(result.stdout);
	const paths: string[] = [];
	for (const line of output.split(/\r?\n/)) {
		if (!line.startsWith("worktree ")) continue;
		const raw = line.slice("worktree ".length);
		if (!raw) continue;
		try {
			paths.push(await fs.realpath(raw));
		} catch {
			// A stale registered worktree path still has a lexical location to avoid.
			paths.push(path.resolve(raw));
		}
	}
	return paths;
}

function isPathInside(child: string, parent: string): boolean {
	const relative = path.relative(parent, child);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function resolveFreshWorktreeTarget(
	destinationRoot: string,
	commonDir: string,
	target: GitTarget,
	inputPath: string,
	signal?: AbortSignal,
): Promise<string> {
	if (typeof inputPath !== "string" || inputPath.length === 0) throw invalidOptions("worktreePath is required.");
	const resolved = path.resolve(inputPath);
	const parent = path.dirname(resolved);
	const baseName = path.basename(resolved);
	if (!baseName || baseName === "." || baseName === "..") throw invalidOptions("worktreePath must name a directory.");
	let parentStat: Stats;
	try {
		parentStat = await fs.stat(parent);
	} catch {
		throw invalidOptions(`worktreePath parent does not exist: ${parent}`);
	}
	if (!parentStat.isDirectory()) throw invalidOptions(`worktreePath parent is not a directory: ${parent}`);
	const realParent = await fs.realpath(parent);
	const canonicalTarget = path.join(realParent, baseName);
	const destinationReal = await fs.realpath(destinationRoot);
	if (canonicalTarget === destinationReal || isPathInside(canonicalTarget, destinationReal)) {
		throw new PortableWorktreeError(
			"target_inside_checkout",
			"worktreePath must be outside the destination checkout.",
		);
	}
	if (canonicalTarget === commonDir || isPathInside(canonicalTarget, commonDir)) {
		throw new PortableWorktreeError("target_inside_checkout", "worktreePath must not be inside the Git directory.");
	}
	for (const existing of await listWorktreePaths(target, signal)) {
		if (canonicalTarget === existing || isPathInside(canonicalTarget, existing)) {
			throw new PortableWorktreeError(
				"target_inside_checkout",
				"worktreePath must be outside every existing worktree.",
			);
		}
	}
	try {
		await fs.lstat(canonicalTarget);
		throw new PortableWorktreeError(
			"target_exists",
			"worktreePath already exists; restore never overwrites a path.",
			{
				path: canonicalTarget,
			},
		);
	} catch (error) {
		if (error instanceof PortableWorktreeError) throw error;
		if (!isMissingError(error)) throw error;
	}
	return canonicalTarget;
}

async function writeQuarantineRepo(
	qgitDir: string,
	format: PortableWorktreeObjectFormat,
	objectsDir: string,
): Promise<void> {
	if (objectsDir.includes("\n") || objectsDir.includes("\r")) {
		throw new PortableWorktreeError(
			"unsafe_path",
			"Destination object directory contains a newline and cannot be used for alternates.",
		);
	}
	await fs.mkdir(path.join(qgitDir, "objects", "pack"), { recursive: true });
	await fs.mkdir(path.join(qgitDir, "objects", "info"), { recursive: true });
	await fs.mkdir(path.join(qgitDir, "refs"), { recursive: true });
	await Bun.write(path.join(qgitDir, "HEAD"), "ref: refs/heads/main\n");
	await Bun.write(
		path.join(qgitDir, "config"),
		format === "sha256"
			? "[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
			: "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n",
	);
	await Bun.write(path.join(qgitDir, "objects", "info", "alternates"), `${objectsDir}\n`);
}

async function findQuarantinePack(qgitDir: string): Promise<{ packPath: string; idxPath: string; basename: string }> {
	const packDir = path.join(qgitDir, "objects", "pack");
	const files = await fs.readdir(packDir);
	const packs = files.filter(name => name.endsWith(".pack"));
	if (packs.length !== 1)
		throw new PortableWorktreeError("pack_verification_failed", "Quarantine did not contain exactly one pack.");
	const packName = packs[0] ?? "";
	const idxName = `${packName.slice(0, -".pack".length)}.idx`;
	if (!files.includes(idxName))
		throw new PortableWorktreeError("pack_verification_failed", "Quarantine pack index is missing.");
	return {
		packPath: path.join(packDir, packName),
		idxPath: path.join(packDir, idxName),
		basename: packName.slice(0, -".pack".length),
	};
}

function parseVerifyPackOids(bytes: Uint8Array, format: PortableWorktreeObjectFormat): string[] {
	const text = new TextDecoder().decode(bytes);
	const oids = new Set<string>();
	const expectedLength = oidLength(format);
	for (const line of text.split(/\r?\n/)) {
		const match = /^([0-9a-f]+)\s+(?:blob|tree|commit|tag)\s+\d+\s/.exec(line);
		if (!match) continue;
		const oid = match[1] ?? "";
		if (oid.length !== expectedLength)
			throw new PortableWorktreeError("pack_verification_failed", "verify-pack returned an invalid object id.");
		oids.add(oid);
	}
	return [...oids];
}

function setEquals(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	const rightSet = new Set(right);
	return left.every(value => rightSet.has(value));
}

async function verifyQuarantinedPack(
	qgitDir: string,
	quarantineTarget: GitTarget,
	manifest: PortableWorktreeManifest,
	packResult: GitRunResult,
	signal?: AbortSignal,
): Promise<{ packPath: string; idxPath: string; basename: string }> {
	if (packResult.exitCode !== 0) throw gitFailure("pack_verification_failed", "git index-pack --strict", packResult);
	const pack = await findQuarantinePack(qgitDir);
	const format = manifest.objectFormat;
	const commitsResult = await runGit(
		quarantineTarget,
		["rev-list", `${manifest.baseCommit}..${manifest.headCommit}`],
		{
			signal,
			maxStdoutBytes: MAX_GIT_LISTING_BYTES,
		},
	);
	if (commitsResult.exitCode !== 0) throw gitFailure("pack_verification_failed", "git rev-list", commitsResult);
	const actualCommits = new TextDecoder()
		.decode(commitsResult.stdout)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.sort(compareCodePoints);
	if (!setEquals(actualCommits, manifest.scope.commits)) {
		throw new PortableWorktreeError(
			"pack_verification_failed",
			"Quarantined commit history does not match the reviewed scope.",
		);
	}
	const objectsResult = await runGit(
		quarantineTarget,
		["rev-list", "--objects", "--no-object-names", `${manifest.baseCommit}..${manifest.headCommit}`],
		{ signal, maxStdoutBytes: MAX_GIT_LISTING_BYTES },
	);
	if (objectsResult.exitCode !== 0)
		throw gitFailure("pack_verification_failed", "git rev-list --objects", objectsResult);
	const expectedObjects = new TextDecoder()
		.decode(objectsResult.stdout)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0);
	const verifyResult = await runGit(quarantineTarget, ["verify-pack", "-v", pack.idxPath], {
		signal,
		maxStdoutBytes: MAX_GIT_LISTING_BYTES,
	});
	if (verifyResult.exitCode !== 0) throw gitFailure("pack_verification_failed", "git verify-pack", verifyResult);
	const packObjects = parseVerifyPackOids(verifyResult.stdout, format);
	if (!setEquals(packObjects, expectedObjects)) {
		throw new PortableWorktreeError(
			"pack_verification_failed",
			"Quarantined pack contains extra or missing objects.",
		);
	}
	const ancestorResult = await runGit(
		quarantineTarget,
		["merge-base", "--is-ancestor", manifest.baseCommit, manifest.headCommit],
		{
			signal,
			maxStdoutBytes: 1024,
		},
	);
	if (ancestorResult.exitCode !== 0) {
		throw new PortableWorktreeError(
			"pack_verification_failed",
			"Base commit is not an ancestor of the captured HEAD.",
		);
	}
	return pack;
}

async function runIndexPack(
	quarantineTarget: GitTarget,
	packBytes: Uint8Array,
	signal?: AbortSignal,
): Promise<GitRunResult> {
	return runGit(quarantineTarget, ["index-pack", "--strict", "--stdin"], {
		stdin: packBytes,
		signal,
		maxStdoutBytes: 4096,
	});
}

async function validateStagedModeSymlinks(
	quarantineTarget: GitTarget,
	manifest: PortableWorktreeManifest,
	parsed: ParsedPackage,
	signal?: AbortSignal,
): Promise<void> {
	for (const entry of manifest.scope.staged) {
		if (entry.mode !== "120000") continue;
		const content = parsed.stagedContent.get(entry.path);
		if (content) {
			const target = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${entry.path}`);
			validateSymlinkTarget(entry.path, target);
			continue;
		}
		if (!entry.gitOid) throw invalidPackage("Staged symlink entry is missing its object id.", { path: entry.path });
		const blob = await readGitBlob(quarantineTarget, entry.gitOid, MAX_SYMLINK_BYTES + 1, signal);
		if (blob.byteLength > MAX_SYMLINK_BYTES) {
			throw new PortableWorktreeError("unsafe_symlink", `Symlink target is too long: ${entry.path}`, {
				path: entry.path,
			});
		}
		const target = decodeUtf8Strict(blob, "unsafe_symlink", `Symlink target at ${entry.path}`);
		validateSymlinkTarget(entry.path, target);
	}
}

async function copyFileIfAbsent(
	sourcePath: string,
	destinationPath: string,
	signal?: AbortSignal,
): Promise<string | null> {
	try {
		const existing = await fs.stat(destinationPath);
		const sourceStat = await fs.stat(sourcePath);
		if (!existing.isFile() || existing.size !== sourceStat.size) {
			throw new PortableWorktreeError(
				"object_verification_failed",
				"Existing destination pack file has unexpected metadata.",
			);
		}
		const existingBytes = new Uint8Array(await Bun.file(destinationPath).arrayBuffer());
		const sourceBytes = new Uint8Array(await Bun.file(sourcePath).arrayBuffer());
		if (sha256Hex(existingBytes) !== sha256Hex(sourceBytes)) {
			throw new PortableWorktreeError(
				"object_verification_failed",
				"Existing destination pack file content differs.",
			);
		}
		return null;
	} catch (error) {
		if (error instanceof PortableWorktreeError) throw error;
		if (!isMissingError(error)) throw error;
	}
	throwIfAborted(signal);
	const suffix = crypto.randomBytes(8).toString("hex");
	const tempPath = path.join(path.dirname(destinationPath), `.gjc-portable-${suffix}.tmp`);
	await Bun.write(tempPath, Bun.file(sourcePath));
	try {
		await fs.lstat(destinationPath).then(
			() => {
				throw new PortableWorktreeError(
					"object_verification_failed",
					"Destination pack appeared during admission.",
				);
			},
			error => {
				if (!isMissingError(error)) throw error;
			},
		);
		await fs.link(tempPath, destinationPath);
		await fs.unlink(tempPath);
	} catch (error) {
		await fs.rm(tempPath, { force: true }).catch(() => undefined);
		throw error;
	}
	return destinationPath;
}

async function admitPack(
	objectsDir: string,
	pack: { packPath: string; idxPath: string; basename: string },
	signal?: AbortSignal,
): Promise<void> {
	// Shared objects may become reachable immediately. Never unlink them on rollback.
	const dir = path.join(objectsDir, "pack");
	await fs.mkdir(dir, { recursive: true });
	await copyFileIfAbsent(pack.packPath, path.join(dir, `${pack.basename}.pack`), signal);
	await copyFileIfAbsent(pack.idxPath, path.join(dir, `${pack.basename}.idx`), signal);
}

async function admitStagedBlobs(
	destinationTarget: GitTarget,
	manifest: PortableWorktreeManifest,
	parsed: ParsedPackage,
	signal?: AbortSignal,
): Promise<void> {
	for (const entry of manifest.scope.staged) {
		if (entry.change === "deleted" || !entry.mode || !entry.gitOid) continue;
		const content = parsed.stagedContent.get(entry.path);
		if (entry.change === "mode") {
			if (content)
				throw invalidPackage("Mode-only staged entry unexpectedly carried content.", { path: entry.path });
			const exists = await runGit(destinationTarget, ["cat-file", "-e", `${entry.gitOid}^{blob}`], {
				signal,
				maxStdoutBytes: 1024,
			});
			if (exists.exitCode !== 0) {
				throw new PortableWorktreeError("object_unavailable", `Staged blob object is missing: ${entry.gitOid}`, {
					path: entry.path,
				});
			}
			continue;
		}
		if (!content) throw invalidPackage("Staged content is missing.", { path: entry.path });
		const existingOid = gitBlobOid(manifest.objectFormat, content);
		if (existingOid !== entry.gitOid) throw invalidPackage("Staged blob object id mismatch.", { path: entry.path });
		const exists = await runGit(destinationTarget, ["cat-file", "-e", `${entry.gitOid}^{blob}`], {
			signal,
			maxStdoutBytes: 1024,
		});
		if (exists.exitCode === 0) continue;

		const written = await runGit(destinationTarget, ["hash-object", "-w", "--no-filters", "--stdin"], {
			stdin: content,
			signal,
			maxStdoutBytes: 1024,
		});
		if (written.exitCode !== 0) throw gitFailure("object_verification_failed", "git hash-object", written);
		const writtenOid = new TextDecoder().decode(written.stdout).trim();
		if (writtenOid !== entry.gitOid) {
			throw new PortableWorktreeError("object_verification_failed", "Admitted staged blob object id mismatch.", {
				path: entry.path,
			});
		}
	}
}

async function applyStagedIndex(
	worktreeTarget: GitTarget,
	headTree: ReadonlyMap<string, TreeEntry>,
	manifest: PortableWorktreeManifest,
	signal?: AbortSignal,
): Promise<{ expectedMap: Map<string, IndexEntry>; actualMap: Map<string, IndexEntry> }> {
	const expectedIndex = new Map<string, IndexEntry>();
	for (const [entryPath, entry] of headTree) {
		expectedIndex.set(entryPath, { path: entryPath, mode: entry.mode, oid: entry.oid });
	}
	for (const entry of manifest.scope.staged) {
		const existsInHead = expectedIndex.has(entry.path);
		if (entry.change === "added" && existsInHead) {
			throw invalidPackage("Staged added path already exists in HEAD.", { path: entry.path });
		}
		if (entry.change !== "added" && !existsInHead) {
			throw invalidPackage("Staged changed/deleted path is absent from HEAD.", { path: entry.path });
		}
		if (entry.change === "deleted") {
			expectedIndex.delete(entry.path);
			continue;
		}
		if (!entry.mode || !entry.gitOid)
			throw invalidPackage("Staged entry is missing mode or object id.", { path: entry.path });
		expectedIndex.set(entry.path, { path: entry.path, mode: entry.mode, oid: entry.gitOid });
	}
	const readTree = await runGit(worktreeTarget, ["read-tree", manifest.headCommit], { signal, maxStdoutBytes: 1024 });
	if (readTree.exitCode !== 0) throw gitFailure("restore_verification_failed", "git read-tree", readTree);
	for (const entry of manifest.scope.staged) {
		if (entry.change === "deleted") {
			const removed = await runGit(worktreeTarget, ["update-index", "--force-remove", "--", entry.path], {
				signal,
				maxStdoutBytes: 1024,
			});
			if (removed.exitCode !== 0)
				throw gitFailure("restore_verification_failed", "git update-index --force-remove", removed);
			continue;
		}
		if (!entry.mode || !entry.gitOid)
			throw invalidPackage("Staged entry is missing mode or object id.", { path: entry.path });
		const updated = await runGit(
			worktreeTarget,
			["update-index", "--add", "--cacheinfo", entry.mode, entry.gitOid, entry.path],
			{ signal, maxStdoutBytes: 1024 },
		);
		if (updated.exitCode !== 0)
			throw gitFailure("restore_verification_failed", "git update-index --cacheinfo", updated);
	}
	const actualEntries = await listIndex(worktreeTarget, manifest.objectFormat, signal);
	const actualMap = new Map(actualEntries.map(entry => [entry.path, entry] as const));
	return { expectedMap: expectedIndex, actualMap };
}

async function buildDesiredEntries(
	indexMap: ReadonlyMap<string, IndexEntry>,
	manifest: PortableWorktreeManifest,
	parsed: ParsedPackage,
): Promise<Map<string, DesiredEntry>> {
	const desired = new Map<string, DesiredEntry>();
	for (const [entryPath, entry] of indexMap) {
		desired.set(entryPath, {
			path: entryPath,
			kind: entry.mode === "120000" ? "symlink" : "file",
			mode: entry.mode,
			source: { type: "blob", oid: entry.oid },
		});
	}
	for (const entry of manifest.scope.unstaged) {
		const existing = desired.get(entry.path);
		if (!existing)
			throw invalidPackage("Unstaged path is absent from the reconstructed index.", { path: entry.path });
		if (entry.change === "deleted") {
			desired.delete(entry.path);
			continue;
		}
		if (entry.change === "mode") {
			if (existing.kind !== "file" || existing.source.type !== "blob" || !entry.mode) {
				throw invalidPackage("Unstaged mode change is invalid.", { path: entry.path });
			}
			desired.set(entry.path, { ...existing, mode: entry.mode });
			continue;
		}
		const content = parsed.unstagedContent.get(entry.path);
		if (!content || !entry.kind || !entry.mode || !entry.sha256) {
			throw invalidPackage("Unstaged content is missing.", { path: entry.path });
		}
		desired.set(entry.path, {
			path: entry.path,
			kind: entry.kind,
			mode: entry.mode,
			source: { type: "content", content, sha256: entry.sha256 },
		});
	}
	for (const entry of manifest.scope.untracked) {
		if (desired.has(entry.path)) {
			throw invalidPackage("Untracked path collides with a tracked path.", { path: entry.path });
		}
		const content = parsed.untrackedContent.get(entry.path);
		if (!content) throw invalidPackage("Untracked content is missing.", { path: entry.path });
		desired.set(entry.path, {
			path: entry.path,
			kind: entry.kind,
			mode: entry.mode,
			source: { type: "content", content, sha256: entry.sha256 },
		});
	}
	const paths = [...desired.keys()].sort(compareCodePoints);
	for (const entryPath of paths) {
		const segments = entryPath.split("/");
		let prefix = "";
		for (let index = 0; index < segments.length - 1; index += 1) {
			prefix = prefix ? `${prefix}/${segments[index]}` : (segments[index] ?? "");
			if (desired.has(prefix)) {
				throw invalidPackage("Desired paths contain a file/directory collision.", { path: entryPath });
			}
		}
	}
	return desired;
}

async function prepareParentDirectories(rootReal: string, relativePath: string): Promise<void> {
	const segments = relativePath.split("/");
	let current = rootReal;
	for (let index = 0; index < segments.length - 1; index += 1) {
		const next = path.join(current, segments[index] ?? "");
		try {
			const stat = await fs.lstat(next);
			if (stat.isSymbolicLink()) {
				throw new PortableWorktreeError("unsafe_symlink", `Restore would traverse a symlink: ${relativePath}`, {
					path: relativePath,
				});
			}
			if (!stat.isDirectory()) {
				throw new PortableWorktreeError(
					"restore_verification_failed",
					`Restore parent is not a directory: ${relativePath}`,
					{
						path: relativePath,
					},
				);
			}
		} catch (error) {
			if (error instanceof PortableWorktreeError) throw error;
			if (!isMissingError(error)) throw error;
			try {
				await fs.mkdir(next);
			} catch (mkdirError) {
				if (!isExistingError(mkdirError)) throw mkdirError;
			}
		}
		current = next;
	}
}

function fullWorktreePath(rootReal: string, relativePath: string): string {
	return path.join(rootReal, ...relativePath.split("/"));
}

async function createSymlinkEntry(rootReal: string, entryPath: string, target: string): Promise<void> {
	validateSymlinkTarget(entryPath, target);
	await prepareParentDirectories(rootReal, entryPath);
	const full = fullWorktreePath(rootReal, entryPath);
	await fs.symlink(target, full);
}

class StreamByteReader {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#buffered: Uint8Array = new Uint8Array(0);
	#ended = false;

	constructor(stream: ReadableStream<Uint8Array>) {
		this.#reader = stream.getReader();
	}

	async #readMore(): Promise<void> {
		if (this.#ended)
			throw new PortableWorktreeError("object_verification_failed", "Unexpected end of git cat-file output.");
		const { done, value } = await this.#reader.read();
		if (done) {
			this.#ended = true;
			throw new PortableWorktreeError("object_verification_failed", "Unexpected end of git cat-file output.");
		}
		if (!value || value.byteLength === 0) return;
		if (this.#buffered.byteLength === 0) this.#buffered = value;
		else this.#buffered = Buffer.concat([this.#buffered, value]);
	}

	async #ensureBuffered(): Promise<void> {
		while (this.#buffered.byteLength === 0) await this.#readMore();
	}

	async readLine(): Promise<string> {
		for (;;) {
			await this.#ensureBuffered();
			const newline = this.#buffered.indexOf(10);
			if (newline >= 0) {
				const line = this.#buffered.subarray(0, newline);
				this.#buffered = this.#buffered.subarray(newline + 1);
				return decodeUtf8Strict(line, "object_verification_failed", "git cat-file header");
			}
			if (this.#buffered.byteLength > 4096) {
				throw new PortableWorktreeError("object_verification_failed", "git cat-file header is too long.");
			}
			await this.#readMore();
		}
	}

	async readExact(size: number, onChunk?: (chunk: Uint8Array) => Promise<void>): Promise<Uint8Array> {
		let remaining = size;
		const chunks: Uint8Array[] = [];
		while (remaining > 0) {
			await this.#ensureBuffered();
			const take = Math.min(remaining, this.#buffered.byteLength);
			const chunk = this.#buffered.subarray(0, take);
			this.#buffered = this.#buffered.subarray(take);
			if (onChunk) await onChunk(chunk);
			else chunks.push(chunk.slice());
			remaining -= take;
		}
		if (onChunk) return new Uint8Array(0);
		return Buffer.concat(chunks);
	}

	async expectByte(expected: number): Promise<void> {
		await this.#ensureBuffered();
		const actual = this.#buffered[0];
		if (actual !== expected) {
			throw new PortableWorktreeError("object_verification_failed", "Unexpected byte in git cat-file output.");
		}
		this.#buffered = this.#buffered.subarray(1);
	}

	release(): void {
		try {
			this.#reader.releaseLock();
		} catch {
			// Reader release is best-effort.
		}
	}
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
	let offset = 0;
	while (offset < chunk.byteLength) {
		const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
		if (bytesWritten <= 0) throw new PortableWorktreeError("restore_failed", "Could not write restored file.");
		offset += bytesWritten;
	}
}

async function materializeBlobEntries(
	worktreeTarget: GitTarget,
	rootReal: string,
	entries: readonly DesiredEntry[],
	signal?: AbortSignal,
): Promise<void> {
	if (entries.length === 0) return;
	const oidInput = `${entries.map(entry => (entry.source.type === "blob" ? entry.source.oid : "")).join("\n")}\n`;
	const proc = Bun.spawn(gitArgv(worktreeTarget, ["cat-file", "--batch"]), {
		cwd: worktreeTarget.cwd,
		env: sanitizedGitEnv(),
		stdin: Buffer.from(oidInput),
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const onAbort = (): void => {
		try {
			proc.kill();
		} catch {
			// Process may already have exited.
		}
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	if (!proc.stdout || !proc.stderr)
		throw new PortableWorktreeError("restore_failed", "Git cat-file did not expose output pipes.");
	const stderrPromise = readStreamTextBounded(proc.stderr, 1024 * 1024);
	const reader = new StreamByteReader(proc.stdout);
	try {
		for (const entry of entries) {
			if (entry.source.type !== "blob")
				throw new PortableWorktreeError("restore_failed", "Expected blob-backed entry.");
			const header = await reader.readLine();
			const match = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header);
			if (!match) {
				throw new PortableWorktreeError("object_verification_failed", `Git object is unavailable: ${entry.path}`, {
					path: entry.path,
				});
			}
			const oid = match[1] ?? "";
			const size = Number(match[2]);
			if (oid !== entry.source.oid || !Number.isSafeInteger(size) || size < 0) {
				throw new PortableWorktreeError(
					"object_verification_failed",
					`Unexpected git cat-file header for ${entry.path}.`,
					{
						path: entry.path,
					},
				);
			}
			if (entry.kind === "symlink") {
				if (size > MAX_SYMLINK_BYTES) {
					throw new PortableWorktreeError("unsafe_symlink", `Symlink target is too long: ${entry.path}`, {
						path: entry.path,
					});
				}
				const targetBytes = await reader.readExact(size);
				await reader.expectByte(10);
				const target = decodeUtf8Strict(targetBytes, "unsafe_symlink", `Symlink target at ${entry.path}`);
				await createSymlinkEntry(rootReal, entry.path, target);
				continue;
			}
			await prepareParentDirectories(rootReal, entry.path);
			const full = fullWorktreePath(rootReal, entry.path);
			const handle = await fs.open(full, "wx", 0o600);
			try {
				await reader.readExact(size, async chunk => {
					await writeAll(handle, chunk);
				});
				await reader.expectByte(10);
			} finally {
				await handle.close();
			}
			await fs.chmod(full, entry.mode === "100755" ? 0o755 : 0o644);
		}
		const exitCode = await proc.exited;
		const stderr = await stderrPromise;
		throwIfAborted(signal);
		if (exitCode !== 0) {
			throw new PortableWorktreeError(
				"object_verification_failed",
				`git cat-file failed${stderr.trim() ? `: ${sanitizeGitFailure(stderr)}` : ""}`,
			);
		}
	} catch (error) {
		try {
			if (proc.exitCode === null) proc.kill();
		} catch {
			// Process may already have exited.
		}
		await proc.exited.catch(() => undefined);
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		reader.release();
	}
}

async function materializeRawEntries(rootReal: string, entries: readonly DesiredEntry[]): Promise<void> {
	for (const entry of entries) {
		if (entry.source.type !== "content")
			throw new PortableWorktreeError("restore_failed", "Expected body-backed entry.");
		const content = entry.source.content;
		if (entry.kind === "symlink") {
			const target = decodeUtf8Strict(content, "unsafe_symlink", `Symlink target at ${entry.path}`);
			await createSymlinkEntry(rootReal, entry.path, target);
			continue;
		}
		await prepareParentDirectories(rootReal, entry.path);
		const full = fullWorktreePath(rootReal, entry.path);
		const handle = await fs.open(full, "wx", 0o600);
		try {
			await writeAll(handle, content);
		} finally {
			await handle.close();
		}
		await fs.chmod(full, entry.mode === "100755" ? 0o755 : 0o644);
	}
}

async function verifyRestoredWorktree(
	worktreeTarget: GitTarget,
	rootReal: string,
	manifest: PortableWorktreeManifest,
	expectedIndex: ReadonlyMap<string, IndexEntry>,
	actualIndex: ReadonlyMap<string, IndexEntry>,
	desired: ReadonlyMap<string, DesiredEntry>,
	signal?: AbortSignal,
): Promise<void> {
	if (actualIndex.size !== expectedIndex.size) {
		throw new PortableWorktreeError(
			"restore_verification_failed",
			"Restored index entry count does not match the reviewed scope.",
		);
	}
	for (const [entryPath, expected] of expectedIndex) {
		const actual = actualIndex.get(entryPath);
		if (!actual || actual.mode !== expected.mode || actual.oid !== expected.oid) {
			throw new PortableWorktreeError("restore_verification_failed", `Restored index differs at ${entryPath}.`, {
				path: entryPath,
			});
		}
	}
	const head = await resolveCommit(worktreeTarget, "HEAD", "head_not_found", signal);
	if (head !== manifest.headCommit) {
		throw new PortableWorktreeError(
			"restore_verification_failed",
			"Restored worktree HEAD does not match the manifest.",
		);
	}
	const desiredPaths = [...desired.keys()].sort(compareCodePoints);
	for (const entryPath of desiredPaths) {
		const entry = desired.get(entryPath);
		if (!entry) continue;
		const inspected = await inspectWorktreePath(rootReal, entryPath);
		if (inspected.kind === "missing") {
			throw new PortableWorktreeError("restore_verification_failed", `Restored path is missing: ${entryPath}`, {
				path: entryPath,
			});
		}
		if (entry.kind === "symlink") {
			if (inspected.kind !== "symlink") {
				throw new PortableWorktreeError(
					"restore_verification_failed",
					`Restored symlink is missing: ${entryPath}`,
					{
						path: entryPath,
					},
				);
			}
			const expectedTarget =
				entry.source.type === "content"
					? decodeUtf8Strict(entry.source.content, "unsafe_symlink", `Symlink target at ${entryPath}`)
					: undefined;
			if (expectedTarget !== undefined && inspected.target !== expectedTarget) {
				throw new PortableWorktreeError(
					"restore_verification_failed",
					`Restored symlink target differs: ${entryPath}`,
					{
						path: entryPath,
					},
				);
			}
			continue;
		}
		if (inspected.kind !== "file") {
			throw new PortableWorktreeError("restore_verification_failed", `Restored file has wrong type: ${entryPath}`, {
				path: entryPath,
			});
		}
		const expectedExecutable = entry.mode === "100755";
		if (inspected.executable !== expectedExecutable) {
			throw new PortableWorktreeError(
				"restore_verification_failed",
				`Restored executable bit differs: ${entryPath}`,
				{
					path: entryPath,
				},
			);
		}
		if (entry.source.type === "blob") {
			const hashed = await hashFileAsGitBlob(inspected.fullPath, manifest.objectFormat, inspected.size);
			if (hashed.oid !== entry.source.oid) {
				throw new PortableWorktreeError(
					"restore_verification_failed",
					`Restored blob content differs: ${entryPath}`,
					{
						path: entryPath,
					},
				);
			}
		} else {
			const digest = await hashFileSha256(inspected.fullPath, inspected.size);
			if (digest !== entry.source.sha256) {
				throw new PortableWorktreeError("restore_verification_failed", `Restored content differs: ${entryPath}`, {
					path: entryPath,
				});
			}
		}
	}
	for (const entry of manifest.scope.unstaged) {
		if (entry.change !== "deleted" || desired.has(entry.path)) continue;
		const inspected = await inspectWorktreePath(rootReal, entry.path);
		if (inspected.kind !== "missing") {
			throw new PortableWorktreeError(
				"restore_verification_failed",
				`Unstaged deletion was not restored: ${entry.path}`,
				{
					path: entry.path,
				},
			);
		}
	}
}

async function rollbackCreatedWorktree(
	worktreePath: string,
	target: GitTarget,
	commonDir: string,
): Promise<"absent" | "failed"> {
	// A path alone cannot authorize deletion, even after successful registration.
	// A partial checkout may already contain unrelated changes. Keep it for reconciliation.
	// Report "absent" only when the path and all Git worktree admin references are proven gone.
	try {
		await fs.lstat(worktreePath);
		return "failed";
	} catch (error) {
		if (!isMissingError(error)) return "failed";
	}
	try {
		for (const existing of await listWorktreePaths(target)) {
			if (existing === worktreePath) return "failed";
		}
	} catch {
		return "failed";
	}
	const adminRoot = path.join(commonDir, "worktrees");
	let entries: string[];
	try {
		entries = await fs.readdir(adminRoot);
	} catch (error) {
		return isMissingError(error) ? "absent" : "failed";
	}
	const expectedGitDir = path.resolve(worktreePath, ".git");
	for (const entry of entries) {
		let linkedGitDir: string;
		try {
			linkedGitDir = (await fs.readFile(path.join(adminRoot, entry, "gitdir"), "utf8")).trim();
		} catch {
			return "failed";
		}
		if (!path.isAbsolute(linkedGitDir) || path.resolve(linkedGitDir) === expectedGitDir) return "failed";
	}
	return "absent";
}

export async function restorePortableWorktree(
	options: RestorePortableWorktreeOptions,
): Promise<RestoredPortableWorktree> {
	if (typeof options !== "object" || options === null) throw invalidOptions("Options object is required.");
	assertSupportedPlatform();
	throwIfAborted(options.signal);
	if (typeof options.cwd !== "string" || options.cwd.length === 0) throw invalidOptions("cwd is required.");
	if (typeof options.worktreePath !== "string" || options.worktreePath.length === 0) {
		throw invalidOptions("worktreePath is required.");
	}
	if (!(options.bytes instanceof Uint8Array)) throw invalidOptions("bytes must be a Uint8Array.");
	const maxBytes = validateMaxBytes(options.maxBytes);
	const expectedDigest = options.expectedDigest;
	if (typeof expectedDigest !== "string" || !isLowerHex(expectedDigest, 64))
		throw invalidOptions("Reviewed SHA-256 digest required.");
	await requireSupportedGit(options.cwd);
	throwIfAborted(options.signal);

	if (options.bytes.byteLength > maxBytes)
		throw new PortableWorktreeError("oversize", "Package exceeds transfer limit.");
	const parsed = parsePortableWorktreePackage(new Uint8Array(options.bytes), maxBytes);
	const manifest = parsed.manifest;
	if (!constantTimeEqualHex(expectedDigest, manifest.sha256)) {
		throw new PortableWorktreeError("expected_digest_mismatch", "Package digest does not match the reviewed digest.");
	}

	const destinationRoot = await resolveRepoRoot(options.cwd, options.signal);
	const destinationTarget: GitTarget = { cwd: destinationRoot };
	const destinationFormat = await readObjectFormat(destinationTarget, options.signal);
	if (destinationFormat !== manifest.objectFormat) {
		throw new PortableWorktreeError(
			"object_format_mismatch",
			`Destination uses ${destinationFormat}, but package uses ${manifest.objectFormat}.`,
		);
	}
	const baseExists = await runGit(destinationTarget, ["cat-file", "-e", `${manifest.baseCommit}^{commit}`], {
		signal: options.signal,
		maxStdoutBytes: 1024,
	});
	if (baseExists.exitCode !== 0) {
		throw new PortableWorktreeError("missing_base", "Destination clone does not contain the common base commit.", {
			commit: manifest.baseCommit,
		});
	}
	const { commonDir, objectsDir } = await resolveDestinationObjectsDir(destinationTarget, options.signal);
	const targetPath = await resolveFreshWorktreeTarget(
		destinationRoot,
		commonDir,
		destinationTarget,
		options.worktreePath,
		options.signal,
	);

	const temp = await TempDir.create("@gjc-portable-worktree-restore-");

	let attemptedWorktreePath: string | null = null;
	let rollbackStatus: PortableWorktreeErrorDetails["rollback"] = "not_needed";
	try {
		const qgitDir = path.join(temp.path(), "quarantine.git");
		await writeQuarantineRepo(qgitDir, manifest.objectFormat, objectsDir);
		const quarantineTarget: GitTarget = { cwd: temp.path(), gitDir: qgitDir };
		let packInfo: { packPath: string; idxPath: string; basename: string } | null = null;

		if (manifest.historyPack && parsed.historyPackBytes) {
			const packResult = await runIndexPack(quarantineTarget, parsed.historyPackBytes, options.signal);
			packInfo = await verifyQuarantinedPack(qgitDir, quarantineTarget, manifest, packResult, options.signal);
		} else if (manifest.scope.commits.length > 0 || manifest.headCommit !== manifest.baseCommit) {
			throw invalidPackage("Commit scope requires a history pack.");
		}

		const scanCommits = manifest.scope.commits.length > 0 ? manifest.scope.commits : [manifest.headCommit];
		await inspectHistoryTrees(
			quarantineTarget,
			scanCommits,
			manifest.headCommit,
			manifest.objectFormat,
			options.signal,
		);
		if (!manifest.historyPack) {
			const headExists = await runGit(quarantineTarget, ["cat-file", "-e", `${manifest.headCommit}^{commit}`], {
				signal: options.signal,
				maxStdoutBytes: 1024,
			});
			if (headExists.exitCode !== 0) {
				throw new PortableWorktreeError("missing_base", "Destination does not contain the captured HEAD commit.");
			}
			const ancestor = await runGit(
				quarantineTarget,
				["merge-base", "--is-ancestor", manifest.baseCommit, manifest.headCommit],
				{ signal: options.signal, maxStdoutBytes: 1024 },
			);
			if (ancestor.exitCode !== 0) {
				throw invalidPackage("Base commit is not an ancestor of captured HEAD.");
			}
		}
		const headTreeEntries = await listTree(
			quarantineTarget,
			manifest.headCommit,
			manifest.objectFormat,
			options.signal,
		);
		const headTreeMap = new Map(headTreeEntries.map(entry => [entry.path, entry] as const));
		for (const entry of manifest.scope.staged) {
			if (entry.change !== "mode") continue;
			const original = headTreeMap.get(entry.path);
			if (!original || original.oid !== entry.gitOid || original.mode === entry.mode)
				throw invalidPackage("A staged mode change must preserve the HEAD blob and change its mode.", {
					path: entry.path,
				});
		}
		await validateStagedModeSymlinks(quarantineTarget, manifest, parsed, options.signal);

		if (packInfo) {
			await admitPack(objectsDir, packInfo, options.signal);
		}
		await admitStagedBlobs(destinationTarget, manifest, parsed, options.signal);
		const admittedHead = await runGit(destinationTarget, ["cat-file", "-e", `${manifest.headCommit}^{commit}`], {
			signal: options.signal,
			maxStdoutBytes: 1024,
		});
		if (admittedHead.exitCode !== 0) {
			throw new PortableWorktreeError(
				"object_verification_failed",
				"Captured HEAD commit is unavailable after admission.",
			);
		}

		attemptedWorktreePath = targetPath;
		const addResult = await runGit(
			destinationTarget,
			["worktree", "add", "--detach", "--no-checkout", "--", targetPath, manifest.headCommit],
			{ signal: options.signal, maxStdoutBytes: 1024 * 1024 },
		);
		if (addResult.exitCode !== 0) {
			throw gitFailure("worktree_create_failed", "git worktree add", addResult);
		}

		const rootReal = await fs.realpath(targetPath);
		const worktreeTarget: GitTarget = { cwd: rootReal };

		const applied = await applyStagedIndex(worktreeTarget, headTreeMap, manifest, options.signal);
		const { expectedMap: expectedIndex, actualMap: actualIndex } = applied;
		const desired = await buildDesiredEntries(actualIndex, manifest, parsed);

		const regularFiles = new Set([...desired.values()].filter(e => e.kind === "file").map(e => e.path));
		for (const entry of desired.values()) {
			if (entry.kind !== "symlink") continue;
			const bytes =
				entry.source.type === "blob"
					? await readGitBlob(worktreeTarget, entry.source.oid, MAX_SYMLINK_BYTES, options.signal)
					: entry.source.content;
			requireDirectFile(entry.path, decodeUtf8Strict(bytes, "unsafe_symlink", entry.path), regularFiles);
		}
		const blobEntries: DesiredEntry[] = [];
		const rawEntries: DesiredEntry[] = [];
		for (const entryPath of [...desired.keys()].sort(compareCodePoints)) {
			const entry = desired.get(entryPath);
			if (!entry) continue;
			if (entry.source.type === "blob") blobEntries.push(entry);
			else rawEntries.push(entry);
		}
		await materializeBlobEntries(worktreeTarget, rootReal, blobEntries, options.signal);
		await materializeRawEntries(rootReal, rawEntries);
		await verifyRestoredWorktree(
			worktreeTarget,
			rootReal,
			manifest,
			expectedIndex,
			actualIndex,
			desired,
			options.signal,
		);

		rollbackStatus = "not_needed";
		return {
			worktreePath: rootReal,
			baseCommit: manifest.baseCommit,
			headCommit: manifest.headCommit,
			digest: manifest.sha256,
			manifest,
			limitations: [...PORTABLE_WORKTREE_LIMITATIONS],
		};
	} catch (error) {
		let rollbackFailed = false;
		if (attemptedWorktreePath) {
			const rolled = await rollbackCreatedWorktree(attemptedWorktreePath, destinationTarget, commonDir);
			rollbackStatus = rolled;
			if (rolled === "failed") rollbackFailed = true;
		}

		if (rollbackFailed) {
			const message = error instanceof Error ? error.message : String(error);
			throw new PortableWorktreeError("rollback_failed", `Restore failed and rollback was incomplete: ${message}`, {
				path: attemptedWorktreePath ?? undefined,
				rollback: "failed",
			});
		}
		if (error instanceof PortableWorktreeError) {
			if (error.code === "rollback_failed") throw error;
			throw new PortableWorktreeError(error.code, error.message, { ...error.details, rollback: rollbackStatus });
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new PortableWorktreeError("restore_failed", message, { rollback: rollbackStatus });
	} finally {
		await temp.remove().catch(() => undefined);
	}
}
