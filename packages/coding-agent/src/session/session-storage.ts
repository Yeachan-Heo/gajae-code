import { createHash, randomUUID } from "node:crypto";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as util from "node:util";

import type * as native from "@gajae-code/natives";

let nativeSessionStorageBindings: typeof import("@gajae-code/natives") | undefined;

function nativeSessionStorage(): typeof import("@gajae-code/natives") {
	if (!nativeSessionStorageBindings) {
		nativeSessionStorageBindings = require("@gajae-code/natives") as typeof import("@gajae-code/natives");
	}
	return nativeSessionStorageBindings;
}

function windowsOrdinalCaseFold(value: string): string {
	const folded = nativeSessionStorage().windowsOrdinalCaseFold(value);
	if (folded !== value || os.platform() === "win32") return folded;
	// Unit tests mock process.platform to exercise Windows alias handling on other hosts.
	return value.toUpperCase();
}

import { getTrustedHomeDir, isEnoent, pathIsWithin, toError } from "@gajae-code/utils";
import {
	canonicalDeviceId,
	canonicalFileId,
	identity,
	type ManagedFileSnapshot,
	sameIdentity,
	validateNativeSecurityResult,
} from "../sdk/session-readonly/inspection";
import {
	FileSessionReader,
	type SessionStorageRangeSnapshot,
	type SessionStorageReader,
	type SessionStorageSnapshot,
	type SessionStorageStat,
	statFromNode,
	validateRangeReadBounds,
} from "../sdk/session-readonly/storage";
import { artifactTreeReplayCompatible } from "./internal/artifact-tree-replay";
import { type ExplicitDeletePlan, runExplicitDelete } from "./internal/explicit-delete-journal";
import type { LegacyArtifactGcFence } from "./internal/legacy-artifact-gc-fence";
import type { ManagedGcProtocolScopeInspector } from "./internal/managed-session-scope";
import {
	ensureManagedDirectory,
	type ManagedDirectoryRoot,
	type ManagedSessionSecurityPolicy,
	renameFlagsUnsupported,
	revalidateManagedDirectoryRoot,
	shouldFsyncManagedDirectory,
} from "./internal/managed-session-storage";
import {
	consumeManagedSpillJournalCleanupCapability,
	type ManagedSpillJournalCleanupCapability,
} from "./internal/managed-spill-capability";
import {
	classifyNativePublishOutcome,
	mayCleanCurrentStaging,
	type NativePublishOutcome,
} from "./internal/native-publish-outcome";
import { isDerivedSessionMemoryFile } from "./internal/session-memory-sidecar";
import {
	captureTaskArtifactOwnerDeletionEvidence,
	verifiedWindowsOwnerLocatorRebind,
} from "./internal/task-artifact-owner-access";
import {
	hasSiblingTaskArtifactOwnerTranscript,
	taskArtifactOwnerLocatorFromTranscriptBytes,
} from "./internal/task-artifact-owner-transcript";
import { appendLockBasenames } from "./internal/windows-append-locks";
import { SESSION_STAGING_DIRNAME } from "./session-staging-paths";
import { parseFirstJsonlLine } from "./session-transcript-header";
import {
	EMPTY_PAYLOAD_SHA256,
	normalizeRetainedTreeSnapshot,
	parseTaskArtifactOwnerDeletionEvidence,
	parseTaskArtifactOwnerRetirementOutcome,
	sameArtifactTreeSnapshot,
	sameTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
	type TaskArtifactOwnerRetirementContinuation,
	type TaskArtifactOwnerRetirementOutcome,
	type TaskArtifactOwnerStorageContext,
} from "./task-artifact-owner-codec";
import {
	retireTaskArtifactOwner,
	verifyTaskArtifactOwnerPhysicalRetirement,
	verifyTaskArtifactOwnerRetirementContinuation,
} from "./task-artifact-owner-retirement";

const newlineBuffer = Buffer.from("\n", "utf8");
export function canonicalPathSync(value: string): string {
	try {
		return fs.realpathSync.native(value);
	} catch {
		return path.resolve(value);
	}
}

// The home directory itself is trusted and may be a symlink; only the components
// below it must be real directories, which assertNoReparsePath checks.

function foldedTranscriptName(transcriptPath: string): string {
	const name = path.basename(transcriptPath);
	// Fold Windows aliases first (e.g. Greek final sigma); retain lowercase ASCII lock keys.
	return (process.platform === "win32" ? windowsOrdinalCaseFold(name) : name).toLowerCase();
}

// Use the on-disk parent but cover spelling aliases even before the file exists.
function transcriptLockNames(transcriptPath: string): string[] {
	const resolved = path.resolve(transcriptPath);
	const parent = fs.realpathSync.native(path.dirname(resolved));
	const name = (base: string) =>
		`gjc-${createHash("sha256").update(path.join(parent, base)).digest("hex")}.append-lock`;
	return appendLockBasenames(path.basename(resolved), value => windowsOrdinalCaseFold(value))
		.map(name)
		.sort();
}

/**
 * The lock namespace is reached by pathname under the trusted home, so another principal
 * able to rename entries in that home could swap `.gjc` between the identity checks and the
 * lock operations. Refuse a home that another POSIX user can write: foreign-owned, world-
 * writable without the sticky bit, or group-writable through a group other than the user's
 * primary group. (Windows profile DACLs grant only the user, SYSTEM, and Administrators.)
 */
export function assertAppendLockHomeNotSharedWritable(home: string): void {
	if (process.platform === "win32") return;
	const stat = fs.statSync(home);
	const uid = process.getuid?.();
	const sticky = (stat.mode & 0o1000) !== 0;
	const foreignOwner = uid !== undefined && stat.uid !== uid && stat.uid !== 0;
	const worldWritable = (stat.mode & 0o002) !== 0 && !sticky;
	const groupWritable = (stat.mode & 0o020) !== 0 && !sticky && stat.gid !== process.getgid?.();
	if (foreignOwner || worldWritable || groupWritable) {
		throw new Error(`append_lock_home_shared_writable: ${home}`);
	}
}

export interface DirectoryIdentity {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

/** A prepared `<home>/.gjc/runtime/<name>` lock directory plus the identities of `.gjc`, `runtime` and itself. */
export interface RuntimeLockDirectory {
	readonly path: string;
	readonly directories: readonly DirectoryIdentity[];
	/** The noun error text uses for this namespace's directories, e.g. `append-lock`. */
	readonly label: string;
}

/** A prepared append-lock path plus the identities of `.gjc`, `runtime`, and `append-locks`. */
interface AppendLockTarget {
	readonly lockPaths: readonly string[];
	readonly directories: readonly DirectoryIdentity[];
}

/** A lock namespace name: one lower-case path segment, so it can never leave `runtime`. */
const RUNTIME_LOCK_DIRECTORY_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `append-locks` → `append-lock`: the noun error text uses for a namespace's directories. */
function runtimeLockDirectoryLabel(name: string): string {
	return name.endsWith("s") ? name.slice(0, -1) : name;
}

function realDirectoryIdentity(pathname: string, label = "append-lock"): DirectoryIdentity {
	const stat = fs.lstatSync(pathname, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe ${label} directory: ${pathname}`);
	return { path: pathname, dev: stat.dev, ino: stat.ino };
}

/**
 * Fails closed when any directory of the prepared lock namespace was replaced after setup,
 * so a principal able to rename entries in `.gjc` cannot redirect a writer to a fresh,
 * empty lock directory and enter the critical section beside another writer.
 */
export function assertRuntimeLockDirectoryUnchanged(
	directories: readonly DirectoryIdentity[],
	code = "append_lock_root_changed",
	label = "append-lock",
): void {
	for (const expected of directories) {
		let current: DirectoryIdentity;
		try {
			current = realDirectoryIdentity(expected.path, label);
		} catch (error) {
			throw new Error(`${code}: ${expected.path}`, { cause: error });
		}
		if (current.dev !== expected.dev || current.ino !== expected.ino) {
			throw new Error(`${code}: ${expected.path}`);
		}
	}
}

function assertAppendLockTargetUnchanged(target: AppendLockTarget): void {
	assertRuntimeLockDirectoryUnchanged(target.directories);
}

const VERIFIED_RUNTIME_LOCK_DIRS_MAX_ENTRIES = 256;
const verifiedRuntimeLockDirs = new Map<string, { readonly dev: bigint; readonly ino: bigint }>();

function tryVerifyCachedRuntimeLockDirectory(pathname: string, uid: number): DirectoryIdentity | undefined {
	const cached = verifiedRuntimeLockDirs.get(pathname);
	if (!cached) return undefined;
	try {
		const stat = fs.lstatSync(pathname, { bigint: true });
		if (
			!stat.isSymbolicLink() &&
			stat.isDirectory() &&
			(stat.mode & 0o777n) === 0o700n &&
			Number(stat.uid) === uid &&
			stat.dev === cached.dev &&
			stat.ino === cached.ino
		) {
			// Metadata alone cannot detect every ACL mutation (notably macOS extended
			// ACLs), so re-run native owner-only/ACL verification before trusting the cache.
			const verified = validateNativeSecurityResult(
				nativeSessionStorage().verifyOwnerOnlyPathSecurity(pathname, "directory"),
				"verify",
				"directory",
			);
			if (verified.ok) return { path: pathname, dev: stat.dev, ino: stat.ino };
		}
	} catch {
		// Fall through to full native security verification/repair.
	}
	verifiedRuntimeLockDirs.delete(pathname);
	return undefined;
}

function recordVerifiedRuntimeLockDirectory(identity: DirectoryIdentity): void {
	if (verifiedRuntimeLockDirs.size >= VERIFIED_RUNTIME_LOCK_DIRS_MAX_ENTRIES) {
		verifiedRuntimeLockDirs.clear();
	}
	verifiedRuntimeLockDirs.set(identity.path, { dev: identity.dev, ino: identity.ino });
}

/**
 * Create `<trusted home>/.gjc/runtime/<name>` for kernel or exclusive-file locks, with the
 * checks every lock namespace shares, and capture its directories' identities for
 * {@link assertRuntimeLockDirectoryUnchanged}. Throws (fails closed) on a home other users can
 * write, a reparse component, or a directory whose owner-only mode or ACL does not verify.
 */
export function prepareRuntimeLockDirectory(
	name: string,
	trustedHome: string = getTrustedHomeDir(),
): RuntimeLockDirectory {
	if (!RUNTIME_LOCK_DIRECTORY_NAME.test(name)) throw new TypeError(`Invalid runtime lock directory name: ${name}`);
	const home = canonicalPathSync(trustedHome);
	assertAppendLockHomeNotSharedWritable(home);
	const gjcRoot = path.join(home, ".gjc");
	const appendLockRuntimeRoot = path.join(gjcRoot, "runtime");
	const lockRoot = path.join(appendLockRuntimeRoot, name);
	const label = runtimeLockDirectoryLabel(name);
	const uid = process.platform === "linux" || process.platform === "darwin" ? process.getuid?.() : undefined;
	if (uid !== undefined) {
		const cachedGjcRoot = tryVerifyCachedRuntimeLockDirectory(gjcRoot, uid);
		const cachedRuntimeRoot = cachedGjcRoot
			? tryVerifyCachedRuntimeLockDirectory(appendLockRuntimeRoot, uid)
			: undefined;
		const cachedLockRoot = cachedRuntimeRoot ? tryVerifyCachedRuntimeLockDirectory(lockRoot, uid) : undefined;
		if (cachedGjcRoot && cachedRuntimeRoot && cachedLockRoot) {
			return {
				path: lockRoot,
				directories: [cachedGjcRoot, cachedRuntimeRoot, cachedLockRoot],
				label,
			};
		}
		// Any component that missed or drifted falls back to full native security checks.
		if (!cachedGjcRoot) {
			verifiedRuntimeLockDirs.delete(appendLockRuntimeRoot);
			verifiedRuntimeLockDirs.delete(lockRoot);
		} else if (!cachedRuntimeRoot) {
			verifiedRuntimeLockDirs.delete(lockRoot);
		}
		// No component below the trusted home may be a reparse point, including `.gjc`,
		// which ensureManagedDirectory would otherwise create through recursively.
		assertNoReparsePath(lockRoot);
		if (!cachedGjcRoot) ensureManagedDirectory(gjcRoot, undefined, "default");
		if (!cachedRuntimeRoot) ensureManagedDirectory(appendLockRuntimeRoot, undefined, "default");
		if (!cachedLockRoot) ensureManagedDirectory(lockRoot, undefined, "default");
		const directories = [
			cachedGjcRoot ?? realDirectoryIdentity(gjcRoot, label),
			cachedRuntimeRoot ?? realDirectoryIdentity(appendLockRuntimeRoot, label),
			cachedLockRoot ?? realDirectoryIdentity(lockRoot, label),
		];
		for (const identity of directories) recordVerifiedRuntimeLockDirectory(identity);
		return {
			path: lockRoot,
			directories,
			label,
		};
	}
	// No component below the trusted home may be a reparse point, including `.gjc`,
	// which ensureManagedDirectory would otherwise create through recursively.
	assertNoReparsePath(lockRoot);
	// Owner-only mode (POSIX) or DACL (Windows) is applied and verified for `.gjc` and both
	// lock directories, pre-existing ones included, so no other principal can replace a
	// child of the chain; setup throws before any transcript opens.
	const policy: ManagedSessionSecurityPolicy =
		process.platform === "win32" ? "windows-existing-verify-first" : "default";
	ensureManagedDirectory(gjcRoot, undefined, policy);
	ensureManagedDirectory(appendLockRuntimeRoot, undefined, policy);
	ensureManagedDirectory(lockRoot, undefined, policy);
	return {
		path: lockRoot,
		directories: [gjcRoot, appendLockRuntimeRoot, lockRoot].map(directory => realDirectoryIdentity(directory, label)),
		label,
	};
}

function prepareAppendLockTarget(transcriptPath: string): AppendLockTarget {
	const directory = prepareRuntimeLockDirectory("append-locks");
	return {
		lockPaths: transcriptLockNames(transcriptPath).map(name => path.join(directory.path, name)),
		directories: directory.directories,
	};
}

/**
 * Take the cross-process append lock every serialized writer of `transcriptPath` takes for
 * each write, so a caller can replace the transcript with no append landing in between.
 * Returns undefined when `storage` has no exclusive locks; throws when the wait runs out.
 */
export function acquireTranscriptAppendLockSync(
	storage: SessionStorage,
	transcriptPath: string,
): SessionStorageExclusiveLock | undefined {
	if (!storage.acquireExclusiveLockSync) return undefined;
	return acquirePreparedAppendLock(
		prepareAppendLockTarget(transcriptPath),
		storage.acquireExclusiveLockSync.bind(storage),
	);
}

// Acquisition can fail before a writer receives a handle to close. Keep only
// failed rollbacks so the next acquisition can release this process's own lock.
const pendingAppendLockRollbacks = new Map<string, SessionStorageExclusiveLock>();

function rollbackAppendLock(pathname: string, handle: SessionStorageExclusiveLock): void {
	try {
		handle.releaseSync();
	} catch {
		pendingAppendLockRollbacks.set(pathname, handle);
		handle.releaseSync();
		pendingAppendLockRollbacks.delete(pathname);
	}
}

function acquirePreparedAppendLock(
	target: AppendLockTarget,
	acquire: (pathname: string) => SessionStorageExclusiveLock | undefined,
): SessionStorageExclusiveLock {
	assertAppendLockTargetUnchanged(target);
	const deadline = Date.now() + 5_000;
	const take = (pathname: string): SessionStorageExclusiveLock => {
		const pending = pendingAppendLockRollbacks.get(pathname);
		if (pending) {
			pending.releaseSync();
			pendingAppendLockRollbacks.delete(pathname);
		}
		for (;;) {
			const handle = acquire(pathname);
			if (handle) {
				try {
					assertAppendLockTargetUnchanged(target);
					return handle;
				} catch (error) {
					rollbackAppendLock(pathname, handle);
					throw error;
				}
			}
			if (Date.now() >= deadline) throw new Error("exclusive_lock_acquire_timeout");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
		}
	};
	if (target.lockPaths.length === 1) return take(target.lockPaths[0]!);
	const held = new Map<string, SessionStorageExclusiveLock>();
	function release(rollback: boolean): void {
		const errors: unknown[] = [];
		for (const [pathname, handle] of held) {
			try {
				if (rollback) rollbackAppendLock(pathname, handle);
				else handle.releaseSync();
				held.delete(pathname);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length) throw new AggregateError(errors, "append_lock_release_failed");
	}
	try {
		for (const pathname of target.lockPaths) held.set(pathname, take(pathname));
	} catch (error) {
		release(true);
		throw error;
	}
	return { releaseSync: () => release(false) };
}

export interface SessionStorageExactReplacementExpectation {
	readonly stat: SessionStorageStat;
	readonly sha256: string;
}

/**
 * The exact replacement committed its successor at the canonical path, but a
 * post-publication step (directory durability fsync or retained-cleanup
 * confirmation) failed. Unlike a refusal, the destination already holds the
 * staged successor; callers must reconcile that published state instead of
 * treating it as another writer's change.
 */
export class SessionStorageExactReplacementCommittedError extends Error {
	readonly code: string;
	readonly destinationPath: string;
	readonly successorStat: SessionStorageStat;
	readonly successorSha256: string;
	readonly detachedPath: string | undefined;
	readonly retainedSuccessorPath: string | undefined;
	readonly retainedPlaceholderPath: string | undefined;
	readonly retainedUnknownPath: string | undefined;

	constructor(
		code: string,
		destinationPath: string,
		successorStat: SessionStorageStat,
		successorSha256: string,
		outcome: Pick<
			native.NativeExactUnlinkResult,
			"detachedPath" | "retainedSuccessorPath" | "retainedPlaceholderPath" | "retainedUnknownPath"
		>,
		options?: { cause?: unknown },
	) {
		super(`session_exact_replacement_committed:${code}`, options);
		this.name = "SessionStorageExactReplacementCommittedError";
		this.code = code;
		this.destinationPath = destinationPath;
		this.successorStat = successorStat;
		this.successorSha256 = successorSha256;
		this.detachedPath = outcome.detachedPath ?? undefined;
		this.retainedSuccessorPath = outcome.retainedSuccessorPath ?? undefined;
		this.retainedPlaceholderPath = outcome.retainedPlaceholderPath ?? undefined;
		this.retainedUnknownPath = outcome.retainedUnknownPath ?? undefined;
	}
}
/**
 * The native exact replacement refused at its destination lock before mutating
 * anything: another writer held the destination inode past its bounded wait.
 * This is retryable, not an identity change.
 */
export class SessionStorageExactReplacementBusyError extends Error {
	constructor(readonly destinationPath: string) {
		super("destination_busy");
		this.name = "SessionStorageExactReplacementBusyError";
	}
}
function normalizeBufferedWriterCapacity(value: number | undefined): number {
	const capacity = value ?? SESSION_STORAGE_BUFFERED_WRITER_DEFAULT_BYTES;
	if (
		!Number.isSafeInteger(capacity) ||
		capacity < SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES ||
		capacity > SESSION_STORAGE_BUFFERED_WRITER_MAX_BYTES
	)
		throw new RangeError(
			`Buffered writer capacity must be between ${SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES} and ${SESSION_STORAGE_BUFFERED_WRITER_MAX_BYTES} bytes`,
		);
	return capacity;
}

// =============================================================================
// Certainty-aware writer close contract (ACP fail-closed deletion foundation)
// =============================================================================
/**
 * Four-state writer close lifecycle. Only a successful underlying close confirms
 * `closed`. A failure certified to have happened BEFORE the OS close was dispatched
 * is `close_failed_retryable` (ownership of the numeric fd is still proven, so a
 * later retry/finalizer close is safe). Any exception from an actually dispatched
 * close call is terminal `close_unknown`: the numeric fd cannot be safely retried
 * or finalizer-closed, and the writer blocks strict deletion.
 */
export type SessionStorageWriterCloseState = "open" | "close_failed_retryable" | "close_unknown" | "closed";

/**
 * Thrown by a {@link SessionStorageWriterCloseAdapter} to certify that a close
 * failure occurred BEFORE the real OS close (`fs.closeSync`-equivalent) was ever
 * dispatched. Because no OS close ran, the numeric fd is still owned and a retry
 * is safe. Any other thrown value is treated as a dispatched close failure
 * (`close_unknown`) and forbids retry/finalizer close of that fd.
 */
export class SessionStorageWriterRetryableCloseError extends Error {
	override readonly name = "SessionStorageWriterRetryableCloseError";
	constructor(message?: string, options?: ErrorOptions) {
		super(message ?? "Certified pre-dispatch writer close failure", options);
	}
}

/**
 * Injectable dispatcher for the numeric-fd OS close. The default implementation
 * calls `fs.closeSync(fd)`. Tests inject adapters that throw
 * {@link SessionStorageWriterRetryableCloseError} to certify a pre-dispatch
 * failure, or that call the real close and throw to simulate a dispatched
 * failure (`close_unknown`).
 */
export interface SessionStorageWriterCloseAdapter {
	close(fd: number): void;
}
/** Bounded buffered-writer capacity limits. */
export const SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES = 64 * 1024;
export const SESSION_STORAGE_BUFFERED_WRITER_MAX_BYTES = 512 * 1024;
export const SESSION_STORAGE_BUFFERED_WRITER_DEFAULT_BYTES = 256 * 1024;

/**
 * Counters for a synchronous buffered sidecar writer. `bytesWritten` and
 * `writeCalls` count operations against the backend, not calls accepted into
 * the in-process buffer.
 */
export interface SessionStorageBufferedWriterInstrumentation {
	readonly bytesSubmitted: number;
	readonly bytesWritten: number;
	readonly writeCalls: number;
	readonly flushCalls: number;
	readonly bufferedBytes: number;
}

/** Options for opening a {@link SessionStorageWriter}. */
export interface SessionStorageWriterOpenOptions {
	flags?: "a" | "w";
	onError?: (err: Error) => void;
	/** Injectable OS-close dispatcher; defaults to `fs.closeSync`. */
	closeAdapter?: SessionStorageWriterCloseAdapter;
	/** Opaque authority for default-computed managed destinations only. */
	securityContext?: SessionStorageSecurityContext;
	/** Enable bounded synchronous buffering for disposable sidecar writes. */
	bufferSize?: number;
	/** Existing-only open; verify this publication under the lock before the first append. */
	expectedFirstAppend?: ManagedFileSnapshot["identity"];
	/** Internal lock provider for cross-process append serialization. */
	appendLock?: (path: string) => SessionStorageExclusiveLock | undefined;
}

/**
 * Immutable authority attached only to a computed managed session destination.
 * A caller-supplied pathname never receives this capability, even when it
 * happens to equal the current default session directory.
 */
export interface ManagedSessionSecurityContext {
	readonly kind: "managed";
	readonly agentDir: string;
	/** Logical profile root for process-local caches; distinct from managed pathname authority. */
	readonly profileAgentDir: string;
	readonly sessionsRoot: string;
	readonly sessionDir: string;
	readonly rootAuthority: ManagedDirectoryRoot;
	readonly retainedAuthority?: native.RecoveryFsRoot;
}

const managedSecurityContexts = new WeakSet<ManagedSessionSecurityContext>();

/** @internal Create the only accepted managed writer authority object. */
export function createManagedSessionSecurityContext(input: {
	agentDir: string;
	/** Optional for compatibility with existing authority-only callers. */
	profileAgentDir?: string;
	sessionsRoot: string;
	sessionDir: string;
	rootAuthority: ManagedDirectoryRoot;
	retainedAuthority?: native.RecoveryFsRoot;
}): ManagedSessionSecurityContext {
	const context = Object.freeze({
		kind: "managed" as const,
		...input,
		profileAgentDir: input.profileAgentDir ?? input.agentDir,
	});
	managedSecurityContexts.add(context);
	return context;
}

export type SessionStorageSecurityContext = ManagedSessionSecurityContext | undefined;

export interface SessionStorageWriter {
	writeLine(line: string): Promise<void>;
	/**
	 * Synchronously append a single line. Returns once the bytes are handed to the kernel
	 * (page cache), so the data survives a non-graceful process death (OOM, SIGKILL, etc.)
	 * even though it has not yet been fsynced to the underlying disk.
	 *
	 * `line` MUST already include the trailing newline. Throws synchronously on I/O error.
	 */
	writeLineSync(line: string): void;
	flush(): Promise<void>;
	fsync(): Promise<void>;
	/** Synchronously fsync all prior writes when the backend supports durable sidecar publication. */
	fsyncSync?(): void;
	/** Descriptor-bound identity captured from the still-open writer after fsync. */
	statSync?(): SessionStorageStat;
	/**
	 * The file as this writer's last failed serialized operation left it. Captured while the
	 * cross-process append lock was held, or from the pre-operation descriptor stat when lock
	 * setup itself failed before the transcript was touched.
	 */
	failedWriteStat?(): SessionStorageStat | undefined;
	/**
	 * The transcript descriptor immediately before the failed operation, captured under the
	 * append lock when it was held (or the pre-lock descriptor when setup failed). A repair may
	 * only trust {@link failedWriteStat} as its own bytes when this matches its last known view.
	 */
	failedWriteBaseStat?(): SessionStorageStat | undefined;
	/** Whether the failed operation held the append lock through its write or fsync. */
	failedWriteUnderLock?(): boolean;
	/** Digest of the file as the failed serialized operation left it, when captured under the lock. */
	failedWriteSha256?(): string | undefined;
	/** The transcript descriptor the last serialized operation started from, captured under the lock. */
	lastWriteBaseStat?(): SessionStorageStat | undefined;
	/** The transcript descriptor the last serialized operation ended with, captured before lock release. */
	lastWriteStat?(): SessionStorageStat | undefined;
	close(): Promise<void>;
	/**
	 * Synchronously close the underlying descriptor. The certainty-aware close
	 * state is updated synchronously and any close failure throws before this
	 * returns, so sync callers (atomic rewrite) can observe a close failure
	 * before proceeding to rename. Mirrors {@link close} semantics exactly.
	 */
	closeSync(): void;
	getError(): Error | undefined;
	/** Current certainty-aware close lifecycle state. */
	getCloseState(): SessionStorageWriterCloseState;
	/** Stored error for non-success close states (`close_failed_retryable`/`close_unknown`). */
	getCloseError(): Error | undefined;
}

/** Synchronous byte-oriented writer with bounded buffering for disposable sidecars. */
export interface SessionStorageBufferedWriter extends SessionStorageWriter {
	/** Append already-serialized bytes; the caller's view may be reused on return. */
	writeBytesSync(bytes: Uint8Array): void;
	/** Flush pending bytes to the backend without synchronizing them to stable storage. */
	flushSync(): void;
	/** Flush pending bytes, then synchronize the backend. */
	fsyncSync(): void;
	/** Flush pending bytes, then close the backend descriptor. */
	closeSync(): void;
	/** Snapshot backend-write counters and current pending capacity. */
	getInstrumentation(): SessionStorageBufferedWriterInstrumentation;
}
// =============================================================================
// Staged streaming writer contract (two-pass fork publication, immutable destinations)
// =============================================================================

/** Upper bound for one staged line (excluding the trailing newline). */
export const STAGED_WRITER_LINE_MAX_BYTES = 64 * 1024 * 1024;
/** Upper bound for aggregated different-length patches buffered for the publish-time overlay pass. */
export const STAGED_WRITER_PATCH_LIMIT_BYTES = 8 * 1024 * 1024;
export const STAGED_WRITER_PATCH_MAX_COUNT = 65_536;
export const STAGED_MEMORY_WRITER_MAX_BYTES = 20 * 1024 * 1024;
export const STAGED_MEMORY_WRITER_MAX_LINES = STAGED_WRITER_PATCH_MAX_COUNT + 1;
const STAGED_WRITER_COPY_CHUNK_BYTES = 64 * 1024;

/**
 * Bounded staged streaming writer for one immutable one-shot destination (fork /
 * capture). Lines are streamed to a sibling staging file; {@link publishNoReplace}
 * atomically publishes the staged file only while the destination is still absent,
 * so publication never materializes the whole file in memory. Different-length
 * {@link patchLine} replacements are buffered (bounded) and applied by a second
 * bounded streaming pass at publish time.
 *
 * `publishNoReplace` is reserved for immutable one-shot destinations and must never
 * be used for the mutable `.spill.commit` marker (checked create/replace helpers
 * exist for that path).
 */
export interface StagedStreamingWriter {
	/** Append one complete line; the writer adds the trailing newline. */
	writeLine(bytes: Uint8Array): void;
	/** Move the line cursor to `ordinal` (0-based) so a later patchLine targets it. */
	seekToLine(ordinal: number): void;
	/**
	 * Replace the line at `ordinal` with `bytes`. Same-length replacements are
	 * applied in place; different-length replacements are buffered (bounded) and
	 * applied by the publish-time overlay pass.
	 */
	patchLine(ordinal: number, bytes: Uint8Array): void;
	/** Hand buffered writes to the kernel (the staged descriptor is unbuffered). */
	flush(): void;
	/** Synchronize the staged file. */
	fsync(): void;
	/** Close the staged descriptor; required before {@link publishNoReplace}. */
	closeSync(): void;
	/** Atomically publish the staged file at the destination only while it is absent. */
	publishNoReplace(): void;
	/**
	 * Exact publication evidence pinned by the last successful file-backed
	 * no-replace publish (`dev`, `ino`, `nlink`, `size`, `mtimeNs`, `sha256`).
	 * Absent or `undefined` for in-memory/non-file backends.
	 */
	getPublicationIdentity?(): SessionStorageFileIdentity | undefined;
	/**
	 * Identity of the destination inode confirmed by a committed native
	 * no-replace publish before fallible post-publication verification. It stays
	 * available if a later fsync, digest read-back, or cleanup step throws so the
	 * caller can reconcile or remove only that exact file.
	 */
	getConfirmedPublicationIdentity?(): SessionStorageFileIdentity | undefined;
	/**
	 * Conditionally remove the exact object this writer published, bound to its
	 * writer-proven publication identity and expected digest. Returns true when the
	 * published object is gone (including already absent), false when a replacement
	 * now occupies the destination path. Writers without writer-proven identity or
	 * atomic conditional deletion must omit this method so cleanup fails closed
	 * instead of falling back to path-based unlink.
	 */
	unlinkPublishedExactSync?(expectedSha256: string): boolean;
}

export type StagedPublicationOutcome = "not_published" | "unknown";
const stagedPublicationOutcomes = new WeakMap<Error, StagedPublicationOutcome>();

/** @internal Record whether a failed staged publication could have mutated the destination. */
export function markStagedPublicationFailure(error: unknown, outcome: StagedPublicationOutcome): Error {
	const normalized = toError(error);
	stagedPublicationOutcomes.set(normalized, outcome);
	return normalized;
}

/** @internal Fail-closed classification of a staged publication failure. */
export function stagedPublicationOutcomeOf(error: unknown): StagedPublicationOutcome {
	return error instanceof Error ? (stagedPublicationOutcomes.get(error) ?? "unknown") : "unknown";
}

export interface SessionStorageExclusiveLock {
	releaseSync(): void;
}

type SessionStorageInternalWriterOpenOptions = SessionStorageWriterOpenOptions;

export interface SessionStorage extends SessionStorageReader {
	ensureDirSync(dir: string): void;
	writeTextSync(path: string, content: string): void;
	listFilesSync(dir: string, pattern: string): string[];
	/** List matching files with mtimes without issuing one JavaScript stat call per path. */
	listFilesByMtime?(dir: string, pattern: string): Promise<Array<{ path: string; mtimeMs: number }>>;
	/**
	 * Strict directory scan that never suppresses scan/root errors. Used by strict
	 * authorization inventory; the forgiving {@link listFilesSync} stays display-only.
	 */
	listFilesStrictSync?(dir: string, pattern: string): string[];

	writeText(path: string, content: string): Promise<void>;
	rename(path: string, nextPath: string): Promise<void>;
	renameSync(path: string, nextPath: string): void;
	/** Replace only while the destination still has the expected exact identity and bytes. */
	replaceExactSync?(
		sourcePath: string,
		destinationPath: string,
		expected: SessionStorageExactReplacementExpectation,
	): boolean;
	unlink(path: string): Promise<void>;
	unlinkSync(path: string): void;
	deleteSessionWithArtifacts(sessionPath: string): Promise<void>;
	/**
	 * Verified hard delete bound to exact identity evidence. Removes the verified
	 * artifact directory first, revalidates, and unlinks the transcript last. Returns
	 * typed partial-cleanup evidence for exact-identity retry; never returns success
	 * for a partial deletion. A provider may remove artifacts and transcript in one
	 * call and return `{ kind: "deleted" }`. Replaying the target from a durable
	 * pre-call receipt after an interruption must converge: when both are already
	 * absent, return `{ kind: "deleted" }` or report the absent transcript as a `stat`
	 * verification error; the broker treats absence of both as completion.
	 */
	deleteSessionVerified?(target: VerifiedSessionDeleteTarget): Promise<VerifiedSessionDeleteResult>;
	/**
	 * Capture exact artifact-directory authority before a verified delete detaches it.
	 * Uses the same backend path mapping as deleteSessionVerified; returns absent when
	 * no artifact directory exists and fails closed on a non-directory sibling.
	 */
	captureVerifiedDeleteArtifactsSync?(transcriptPath: string): SessionArtifactsDeletionAuthority;
	/**
	 * Verify that a real-name-removal backend retained only its payload-free
	 * deterministic `.removing` namespace for the authorized artifact identity.
	 */
	verifyVerifiedDeleteArtifactsNamespaceScrubbedSync?(
		plannedArtifactsPath: string,
		identity: SessionStorageFileIdentity,
	): boolean;
	openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter;
	/** Open a bounded synchronous byte-oriented writer for disposable sidecars. */
	openBufferedWriter?(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageBufferedWriter;
	/** Open a staged streaming writer for one immutable one-shot destination (additive). */
	openStagedWriter?(path: string, options?: SessionStorageWriterOpenOptions): StagedStreamingWriter;
	/** Filesystem backends serialize rename with sibling cleanup. Virtual stores have no host pathname. */
	acquireTranscriptPublicationLockSync?(file: string): SessionStorageExclusiveLock;
	/** Acquire an owner-bound exclusive lock; returns undefined while another owner holds it. */
	acquireExclusiveLockSync?(
		path: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	): SessionStorageExclusiveLock | undefined;
}

// =============================================================================
// Verified hard-delete identity + typed partial-cleanup evidence
// =============================================================================

/** Exact authorization evidence for a transcript or artifact path. */
export interface SessionStorageFileIdentity {
	dev: bigint;
	ino: bigint;
	nlink?: bigint;
	size: number;
	mtimeNs: bigint;
	sha256: string;
}

export type SessionArtifactsDeletionAuthority =
	| { kind: "absent" }
	| { kind: "present"; identity: SessionStorageFileIdentity; tree: NativeDirectoryTreeSnapshot };

/** Kind of verification failure surfaced by {@link deleteSessionVerified}. */
export type VerifiedDeleteFailureKind =
	| "containment"
	| "symlink"
	| "stat"
	| "identity"
	| "header"
	| "cwd"
	| "artifacts";

function pathPresentNoFollow(pathname: string, kind: VerifiedDeleteFailureKind = "artifacts"): boolean {
	try {
		fs.lstatSync(pathname);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw new SessionDeleteVerificationError(kind, "durability_failed", { cause: toError(error) });
	}
}

/**
 * Thrown by {@link deleteSessionVerified} when canonical containment, transcript
 * non-symlink/identity, header id/cwd, parent identity, or artifact identity
 * verification fails. These are visible, sanitized failures: they never mutate
 * the transcript or artifacts and grant zero authority.
 */
export class SessionDeleteVerificationError extends Error {
	readonly kind: VerifiedDeleteFailureKind;
	constructor(kind: VerifiedDeleteFailureKind, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SessionDeleteVerificationError";
		this.kind = kind;
	}
}

/**
 * Exact identity evidence a verified hard delete binds to. All fields are captured
 * at authorization time; delete revalidates each one before any mutation. Retry
 * after a partial cleanup supplies the recorded artifact identity via
 * {@link expectedArtifactsIdentity}.
 */
export interface VerifiedSessionDeleteTarget {
	/** Canonical sessions root; the transcript must be contained within it. */
	sessionsRoot: string;
	/** Canonical transcript path (absolute `*.jsonl`). */
	transcriptPath: string;
	/** Expected session id parsed from the header. */
	sessionId: string;
	/** Expected canonical cwd parsed from the header. */
	cwd: string;
	/** Expected transcript file `(dev, ino)` captured at authorization. */
	transcriptIdentity: SessionStorageFileIdentity;
	transcriptParentIdentity?: { dev: bigint; ino: bigint };
	/**
	 * For retry after an `artifacts` `cleanup_pending`: the recorded artifact
	 * directory identity to re-accept. A replacement/different artifact directory
	 * fails closed. Omit on first attempt or to accept recorded absence.
	 */
	expectedArtifactsIdentity?: SessionStorageFileIdentity;
	artifactsAbsentAtAuthorization?: true;
	/** Legacy retention must never adopt a namespace that appeared after planning. */
	legacyArtifactGcFence?: LegacyArtifactGcFence;
	/** Stable native recursive-tree evidence captured before artifact detachment. */
	expectedArtifactsTree?: NativeDirectoryTreeSnapshot;
	/** Identity-bound quarantine path retained when recursive artifact cleanup failed. */
	detachedArtifactsPath?: string;
	/** Receipt-bound retained root was observed actually absent before transcript deletion. */
	detachedArtifactsAbsentAtAuthorization?: true;
	/** Identity-bound quarantine path retained when transcript unlink deferred cleanup. */
	detachedTranscriptPath?: string;
	/** Native-retained publisher successor observed during transcript cleanup. */
	retainedTranscriptSuccessorPath?: string;
	/** Native-retained exchange placeholder observed during transcript cleanup. */
	retainedTranscriptPlaceholderPath?: string;
	/** Native-retained entry whose identity could not be verified. */
	retainedTranscriptUnknownPath?: string;
	/** Trusted managed authority for the path-free persisted task-artifact locator. */
	taskArtifactOwnerStorageContext?: TaskArtifactOwnerStorageContext;
	/** Exact owner-tree evidence captured before deletion and retained across retries. */
	taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
	/** Owning journal persists the full native disposition across delete effects. */
	taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
	/** Native terminal evidence of logical transcript deletion; pathname absence alone is insufficient. */
	taskArtifactOwnerTranscriptDeleted?: true;
	/** Explicitly leave owner retirement to its owning coordinator. */
	deferTaskArtifactOwnerRetirement?: true;
	/** Durable evidence that exact owner retirement completed. */
	taskArtifactOwnerRetired?: true;
	/** Exact native remnant, separate from immutable original authority. */
	taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
	taskArtifactOwnerPayloadRetired?: true;
	taskArtifactOwnerNamespaceRetained?: true;
	/** Native-retained publisher successor observed during cleanup. */
	retainedArtifactsSuccessorPath?: string;
	/** Native-retained exchange placeholder observed during cleanup. */
	retainedArtifactsPlaceholderPath?: string;
	/** Native-retained entry whose identity could not be verified. */
	retainedArtifactsUnknownPath?: string;

	/** Caller-published, no-replace quarantine pathname for the next artifact detach. */
	plannedArtifactsPath?: string;
	/** Caller-published, no-replace quarantine pathname for the next transcript detach. */
	plannedTranscriptPath?: string;
	/** Verified retirement replays the same payload at its planned name, without an exchange placeholder. */
	retainTranscriptProof?: true;
	/** Set only after a durable caller receipt records successful artifact removal. */
	artifactsRemoved?: true;
}

/**
 * Outcome of a verified hard delete. Artifact removal happens first; only after
 * revalidation is the transcript unlinked last. A partial deletion returns
 * `cleanup_pending` with exact evidence for same-connection retry — never
 * `deleted` and never `{}`.
 */
export type VerifiedSessionDeleteResult =
	| {
			kind: "artifacts_removed";
			phase: "artifacts";
			transcriptIdentity: SessionStorageFileIdentity;
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerTranscriptDeleted?: true;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  }
	| {
			kind: "deleted";
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerTranscriptDeleted?: true;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  }
	| {
			kind: "cleanup_pending";
			phase: "artifacts";
			error: Error;
			/** Artifact directory identity at failure time; undefined when absent. */
			artifactsIdentity: SessionStorageFileIdentity | undefined;
			/** Identity-bound quarantine path retained when recursive cleanup failed. */
			detachedArtifactsPath: string;
			artifactsPayloadDurable?: true;
			/** Native snapshot required for an identity-bound recursive retry. */
			artifactsTree: NativeDirectoryTreeSnapshot;
			/** Transcript identity (unchanged) for retry binding. */
			transcriptIdentity: SessionStorageFileIdentity;
			retainedSuccessorPath?: string;
			retainedPlaceholderPath?: string;
			retainedUnknownPath?: string;
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerTranscriptDeleted?: true;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  }
	| {
			kind: "cleanup_pending";
			phase: "task_artifact_owner";
			/** True only after verified artifact completion, never inferred from the failure phase. */
			artifactsRemoved: boolean;
			error: Error;
			transcriptIdentity: SessionStorageFileIdentity;
			taskArtifactOwnerDeletionEvidence: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerTranscriptDeleted?: true;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  }
	| {
			kind: "cleanup_pending";
			phase: "transcript";
			error: Error;
			/** Transcript identity at failure time for retry binding. */
			transcriptIdentity: SessionStorageFileIdentity;
			/** Optional identity-bound transcript quarantine path for restart cleanup. */
			detachedTranscriptPath?: string;
			transcriptPayloadDurable?: true;
			retainedSuccessorPath?: string;
			retainedPlaceholderPath?: string;
			retainedUnknownPath?: string;
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerTranscriptDeleted?: true;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  };

/** Default OS-close dispatcher: a direct `fs.closeSync`. */
const defaultCloseAdapter: SessionStorageWriterCloseAdapter = {
	close(fd: number): void {
		fs.closeSync(fd);
	},
};

type NativeExactUnlinkResult =
	| {
			ok: true;
			detachedPath?: string;
			retainedSuccessorPath?: string;
			retainedPlaceholderPath?: string;
			retainedUnknownPath?: string;
	  }
	| {
			ok: false;
			code: string;
			detachedPath?: string;
			retainedSuccessorPath?: string;
			retainedPlaceholderPath?: string;
			retainedUnknownPath?: string;
	  };
interface NativeExactUnlinkIdentity {
	dev: bigint;
	ino: bigint;
	nlink?: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs?: bigint;
	/** Required for regular-file deletion; directories are identity-bound only. */
	sha256?: string;
	parentDev?: bigint;
	parentIno?: bigint;
	directory?: boolean;
	/** Optional caller-planned no-replace quarantine destination component. */
	quarantineName?: string;
}

type NativeExactUnlink = (path: string, identity: NativeExactUnlinkIdentity) => NativeExactUnlinkResult;

type NativeExactUnlinkDirect = (path: string, identity: NativeExactUnlinkIdentity) => NativeExactUnlinkResult;

function retainedUnlink(pathname: string, identity: NativeExactUnlinkIdentity): NativeExactUnlinkResult {
	return (nativeSessionStorage().exactUnlinkRetained as unknown as NativeExactUnlink)(pathname, identity);
}

function nativeExactUnlink(pathname: string, identity: NativeExactUnlinkIdentity): NativeExactUnlinkResult {
	return (nativeSessionStorage().exactUnlink as unknown as NativeExactUnlink)(pathname, identity);
}

function nativeExactUnlinkDirect(pathname: string, identity: NativeExactUnlinkIdentity): NativeExactUnlinkResult {
	return (nativeSessionStorage().exactUnlinkDirect as unknown as NativeExactUnlinkDirect)(pathname, identity);
}

type NativeDirectoryTreeEntry = {
	relativePath: string;
	kind: string;
	dev: string;
	quarantineDev?: string;
	ino: string;
	nlink: string;
	size: string;
	mtimeNs: string;
	ctimeNs: string;
	sha256?: string;
};
export type NativeDirectoryTreeSnapshot = {
	rootDev: string;
	rootIno: string;
	entries: NativeDirectoryTreeEntry[];
};
/** Derived spill identity, including generation evidence available at capture. */
export interface SessionDerivedFileIdentity extends SessionStorageFileIdentity {
	ctimeNs: bigint;
	birthtimeNs?: bigint;
}
/** One exact derived spill file captured before transcript deletion. */
export interface SessionDerivedFileAuthorization {
	readonly path: string;
	readonly identity: SessionDerivedFileIdentity;
	/** Caller-planned no-replace quarantine destination bound before any mutation. */
	readonly plannedQuarantinePath: string;
}
/** Journaled spill authority bound to the transcript target before retirement. */
export interface SessionDerivedSpillJournalFile extends SessionDerivedFileAuthorization {
	readonly name: string;
}
/** Target identity bound into a durable spill-cleanup tombstone entry. */
export interface SessionDerivedSpillJournalTargetIdentity {
	readonly canonicalPath: string;
	readonly sessionId: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: number;
	readonly mtimeMs: number;
	readonly mtimeNs: bigint;
	readonly sha256: string;
}
/** Durable description of spilt files authorized before transcript deletion. */
export interface SessionDerivedSpillJournal {
	readonly schemaVersion: 1;
	readonly transcriptPath: string;
	readonly targetIdentity: SessionDerivedSpillJournalTargetIdentity;
	readonly parentIdentity: { readonly dev: bigint; readonly ino: bigint };
	readonly spillFiles: readonly SessionDerivedSpillJournalFile[];
}
/** Caller-verified live transcript identity accepted by derived-artifact capture. */
export interface SessionDerivedTranscriptIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly nlink?: bigint;
	readonly size: number;
	readonly mtimeNs?: bigint;
	readonly sha256?: string;
}
export interface SessionDerivedArtifactsAuthorization {
	readonly transcriptPath: string;
	readonly parentIdentity: { readonly dev: bigint; readonly ino: bigint };
	readonly artifacts?: {
		readonly identity: SessionStorageFileIdentity;
		readonly tree: NativeDirectoryTreeSnapshot;
	};
	readonly spillFiles: readonly SessionDerivedFileAuthorization[];
}
/** Per-spill completion receipt for absence that has no remaining filesystem residue. */
export interface SessionDerivedCompletedSpill {
	readonly spillPath: string;
	readonly plannedQuarantinePath: string;
}
/** Native interruption evidence preserved for an explicit retry. */
export interface SessionDerivedSpillCleanupEvidence {
	readonly spillPath?: string;
	readonly plannedQuarantinePath?: string;
	readonly detachedPath?: string;
	readonly retainedSuccessorPath?: string;
	readonly retainedPlaceholderPath?: string;
	readonly retainedUnknownPath?: string;
	readonly completedSpills?: readonly SessionDerivedCompletedSpill[];
	readonly payloadDurable?: true;
}
export type SessionDerivedArtifactsCleanupResult =
	| { readonly kind: "cleaned" }
	| ({
			readonly kind: "pending";
			readonly error: SessionDeleteVerificationError;
	  } & SessionDerivedSpillCleanupEvidence);
type NativeDirectoryTreeResult =
	| { ok: true; snapshot: NativeDirectoryTreeSnapshot }
	| { ok: false; code: string; snapshot?: undefined };
type NativeDirectoryTreeApi = {
	snapshotDirectoryTree(pathname: string): NativeDirectoryTreeResult;
	exactRemoveDirectoryTree(
		pathname: string,
		snapshot: NativeDirectoryTreeSnapshot,
		parentIdentity: { dev: bigint; ino: bigint },
		detachOnly?: boolean,
	): NativeExactUnlinkResult;
};
function nativeDirectoryTreeApi(): NativeDirectoryTreeApi {
	return nativeSessionStorage() as unknown as NativeDirectoryTreeApi;
}

function snapshotDirectoryTree(pathname: string): NativeDirectoryTreeSnapshot {
	const result = nativeDirectoryTreeApi().snapshotDirectoryTree(pathname);
	if (!result.ok || !result.snapshot)
		throw new SessionDeleteVerificationError(
			"artifacts",
			`Native artifact snapshot rejected: ${result.ok ? "missing_snapshot" : result.code}`,
		);
	return result.snapshot;
}
const EMPTY_DERIVED_SHA256 = createHash("sha256").update("").digest("hex");

// Windows directory listings preserve spelling. Ordinal folding keeps UTF-16
// offsets stable when comparing only the reserved prefix of an entry.
function deletionPrefixMatcher(prefix: string): (name: string) => boolean {
	if (process.platform !== "win32") return name => name.startsWith(prefix);
	const fold = windowsOrdinalCaseFold;
	const folded = fold(prefix);
	return name => name.startsWith(prefix) || fold(name.slice(0, prefix.length)) === folded;
}

function spillNamespaceStartsWith(candidate: string, prefix: string, caseInsensitive: boolean): boolean {
	return caseInsensitive ? candidate.toLowerCase().startsWith(prefix.toLowerCase()) : candidate.startsWith(prefix);
}

function derivedPathPresent(pathname: string): boolean {
	try {
		fs.lstatSync(pathname);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw new SessionDeleteVerificationError("stat", "Derived artifact path could not be inspected", {
			cause: toError(error),
		});
	}
}

function isLiveNeighborTranscriptArtifactsDirectory(pathname: string): boolean {
	let candidate: fs.BigIntStats;
	try {
		candidate = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return false;
		throw new SessionDeleteVerificationError("stat", "Derived artifact could not be inspected", {
			cause: toError(error),
		});
	}
	if (candidate.isSymbolicLink() || !candidate.isDirectory()) return false;
	let neighbor: fs.BigIntStats;
	try {
		neighbor = fs.lstatSync(`${pathname}.jsonl`, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return false;
		throw new SessionDeleteVerificationError("stat", "Derived artifact could not be inspected", {
			cause: toError(error),
		});
	}
	return !neighbor.isSymbolicLink() && neighbor.isFile();
}

// Persist the requested owner spelling so journal and cleanup checks remain
// literal. A folded directory entry alone is not file authority on Windows.
function captureSpillAlias(candidate: string, requested: string): SessionDerivedFileIdentity | undefined {
	if (isLiveNeighborTranscriptArtifactsDirectory(candidate)) return undefined;
	const identity = captureRegularFileIdentity(requested);
	if (identity && requested !== candidate) {
		const listed = fs.lstatSync(candidate, { bigint: true });
		if (canonicalDeviceId(listed.dev) !== identity.dev || listed.ino !== identity.ino) return undefined;
	}
	return identity;
}

function spillBirthtime(stat: fs.BigIntStats): bigint | undefined {
	return typeof stat.birthtimeNs === "bigint" && stat.birthtimeNs > 0n ? stat.birthtimeNs : undefined;
}

export function captureRegularFileIdentity(
	pathname: string,
	maxBytes?: bigint,
): SessionDerivedFileIdentity | undefined {
	let pre: fs.BigIntStats;
	try {
		pre = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw new SessionDeleteVerificationError("stat", "Derived artifact could not be inspected", {
			cause: toError(error),
		});
	}
	if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)
		throw new SessionDeleteVerificationError("identity", "Derived artifact is not a single-link regular file");
	let fd: number;
	try {
		fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw new SessionDeleteVerificationError(
			(error as NodeJS.ErrnoException).code === "ELOOP" ? "symlink" : "stat",
			"Derived artifact could not be opened",
			{ cause: toError(error) },
		);
	}
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (maxBytes !== undefined && before.size > maxBytes)
			throw new SessionDeleteVerificationError("identity", "Derived artifact exceeds identity hash budget");
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			canonicalDeviceId(before.dev) !== canonicalDeviceId(pre.dev) ||
			before.ino !== pre.ino ||
			before.size !== pre.size ||
			before.mtimeNs !== pre.mtimeNs ||
			before.ctimeNs !== pre.ctimeNs ||
			spillBirthtime(before) !== spillBirthtime(pre)
		)
			throw new SessionDeleteVerificationError("identity", "Derived artifact changed before identity capture");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(64 * 1024);
		// A concurrent appender must not extend the work beyond the observed file.
		const limit = Number(before.size);
		if (!Number.isSafeInteger(limit))
			throw new SessionDeleteVerificationError("identity", "Unrepresentable artifact size");
		let total = 0;
		while (total < limit) {
			const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, limit - total), null);
			if (read === 0) break;
			hash.update(buffer.subarray(0, read));
			total += read;
		}
		const after = fs.fstatSync(fd, { bigint: true });
		if (
			total !== Number(before.size) ||
			canonicalDeviceId(after.dev) !== canonicalDeviceId(before.dev) ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs ||
			spillBirthtime(after) !== spillBirthtime(before)
		)
			throw new SessionDeleteVerificationError("identity", "Derived artifact changed while hashing");
		const birthtimeNs = spillBirthtime(before);
		return {
			dev: canonicalDeviceId(before.dev),
			ino: before.ino,
			nlink: before.nlink,
			size: Number(before.size),
			mtimeNs: before.mtimeNs,
			ctimeNs: before.ctimeNs,
			...(birthtimeNs !== undefined ? { birthtimeNs } : {}),
			sha256: hash.digest("hex"),
		};
	} finally {
		fs.closeSync(fd);
	}
}

function sameDerivedGeneration(
	left: SessionDerivedFileIdentity,
	right: SessionDerivedFileIdentity,
	detached: boolean,
): boolean {
	return (
		left.birthtimeNs === right.birthtimeNs &&
		(left.ctimeNs === right.ctimeNs || (detached && left.birthtimeNs !== undefined))
	);
}

function sameDerivedFileIdentity(
	left: SessionDerivedFileIdentity,
	right: SessionDerivedFileIdentity,
	detached = false,
): boolean {
	return (
		sameDerivedGeneration(left, right, detached) &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.sha256 === right.sha256
	);
}

function captureLiveTranscriptIdentity(
	pathname: string,
	expected?: SessionDerivedTranscriptIdentity,
): SessionStorageFileIdentity {
	let named: fs.BigIntStats;
	try {
		named = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		throw new SessionDeleteVerificationError("stat", "Transcript is missing or could not be inspected", {
			cause: toError(error),
		});
	}
	if (named.isSymbolicLink()) throw new SessionDeleteVerificationError("symlink", "Transcript path is a symlink");
	if (!named.isFile()) throw new SessionDeleteVerificationError("identity", "Transcript is not a regular file");
	if (named.nlink !== 1n)
		throw new SessionDeleteVerificationError("identity", "Transcript is not a single-link regular file");
	let fd: number;
	try {
		fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new SessionDeleteVerificationError(
			code === "ELOOP" ? "symlink" : "stat",
			"Transcript could not be opened",
			{
				cause: toError(error),
			},
		);
	}
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			before.dev !== named.dev ||
			before.ino !== named.ino ||
			before.size !== named.size ||
			before.mtimeNs !== named.mtimeNs
		)
			throw new SessionDeleteVerificationError("identity", "Transcript changed before identity capture");
		let sha256 = "";
		if (expected?.sha256 !== undefined) {
			const hash = createHash("sha256");
			const buffer = Buffer.allocUnsafe(64 * 1024);
			for (;;) {
				const count = fs.readSync(fd, buffer, 0, buffer.length, null);
				if (count === 0) break;
				hash.update(buffer.subarray(0, count));
			}
			const after = fs.fstatSync(fd, { bigint: true });
			if (
				after.dev !== before.dev ||
				after.ino !== before.ino ||
				after.nlink !== before.nlink ||
				after.size !== before.size ||
				after.mtimeNs !== before.mtimeNs ||
				after.ctimeNs !== before.ctimeNs
			)
				throw new SessionDeleteVerificationError("identity", "Transcript changed while hashing");
			sha256 = hash.digest("hex");
		}
		if (expected) {
			if (
				canonicalDeviceId(expected.dev) !== canonicalDeviceId(before.dev) ||
				expected.ino !== before.ino ||
				expected.size !== Number(before.size) ||
				(expected.nlink !== undefined && expected.nlink !== before.nlink) ||
				(expected.mtimeNs !== undefined && expected.mtimeNs !== before.mtimeNs) ||
				(expected.sha256 !== undefined && expected.sha256 !== sha256)
			)
				throw new SessionDeleteVerificationError("identity", "Transcript identity does not match authorization");
		}
		return {
			dev: before.dev,
			ino: before.ino,
			nlink: before.nlink,
			size: Number(before.size),
			mtimeNs: before.mtimeNs,
			sha256,
		};
	} finally {
		fs.closeSync(fd);
	}
}

function assertLiveTranscriptUnchanged(pathname: string, expected: SessionStorageFileIdentity): void {
	let stat: fs.BigIntStats;
	try {
		stat = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		throw new SessionDeleteVerificationError("stat", "Transcript could not be revalidated", {
			cause: toError(error),
		});
	}
	if (
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		stat.nlink !== expected.nlink ||
		canonicalDeviceId(stat.dev) !== canonicalDeviceId(expected.dev) ||
		stat.ino !== expected.ino ||
		Number(stat.size) !== expected.size ||
		stat.mtimeNs !== expected.mtimeNs
	)
		throw new SessionDeleteVerificationError("identity", "Transcript changed during derived-artifact authorization");
}

const journaledAuthorizations = new WeakSet<SessionDerivedArtifactsAuthorization>();
const issuedDerivedAuthorizations = new WeakSet<SessionDerivedArtifactsAuthorization>();

function sameDerivedSpillTranscriptPath(left: string, right: string): boolean {
	const resolvedLeft = path.resolve(left);
	const resolvedRight = path.resolve(right);
	if (resolvedLeft === resolvedRight) return true;
	return process.platform === "win32" && resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
}

function validateDerivedSpillIdentity(identity: SessionDerivedFileIdentity): void {
	if (
		typeof identity.dev !== "bigint" ||
		typeof identity.ino !== "bigint" ||
		identity.nlink !== 1n ||
		!Number.isSafeInteger(identity.size) ||
		identity.size < 0 ||
		typeof identity.mtimeNs !== "bigint" ||
		typeof identity.ctimeNs !== "bigint" ||
		(identity.birthtimeNs !== undefined && typeof identity.birthtimeNs !== "bigint") ||
		typeof identity.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/u.test(identity.sha256)
	)
		throw new Error("durability_failed");
}

function validateDerivedSpillJournalTarget(journal: SessionDerivedSpillJournal): void {
	const target = journal.targetIdentity;
	if (
		!target ||
		typeof target.canonicalPath !== "string" ||
		typeof target.sessionId !== "string" ||
		target.sessionId.length === 0 ||
		typeof target.dev !== "bigint" ||
		typeof target.ino !== "bigint" ||
		!Number.isSafeInteger(target.size) ||
		target.size < 0 ||
		typeof target.mtimeMs !== "number" ||
		!Number.isFinite(target.mtimeMs) ||
		typeof target.mtimeNs !== "bigint" ||
		typeof target.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/u.test(target.sha256)
	)
		throw new Error("durability_failed");
}

function derivedSpillJournalAuthorization(
	transcriptPath: string,
	journal: SessionDerivedSpillJournal,
): SessionDerivedArtifactsAuthorization {
	if (journal?.schemaVersion !== 1) throw new Error("durability_failed");
	const resolved = path.resolve(transcriptPath);
	if (
		!resolved.endsWith(".jsonl") ||
		!sameDerivedSpillTranscriptPath(journal.transcriptPath, resolved) ||
		path.resolve(journal.transcriptPath) !== journal.transcriptPath
	)
		throw new Error("durability_failed");
	validateDerivedSpillJournalTarget(journal);
	if (!sameDerivedSpillTranscriptPath(journal.targetIdentity.canonicalPath, resolved))
		throw new Error("durability_failed");
	const parent = journal.parentIdentity;
	if (!parent || typeof parent.dev !== "bigint" || typeof parent.ino !== "bigint")
		throw new Error("durability_failed");
	if (!Array.isArray(journal.spillFiles) || journal.spillFiles.length === 0) throw new Error("durability_failed");
	const directory = path.dirname(resolved);
	const caseInsensitiveSpillPaths = process.platform === "win32";
	const allDerivedPaths = new Set<string>([resolved, resolved.slice(0, -6)]);
	const register = (pathname: string): void => {
		if (allDerivedPaths.has(pathname)) throw new Error("durability_failed");
		allDerivedPaths.add(pathname);
	};
	const spillPrefix = `${resolved}.spill.`;
	const spillFiles: SessionDerivedFileAuthorization[] = [];
	for (const spill of journal.spillFiles) {
		if (
			!spill ||
			spill.name !== path.basename(spill.path) ||
			spill.path !== path.resolve(spill.path) ||
			path.dirname(spill.path) !== directory ||
			!spillNamespaceStartsWith(spill.path, spillPrefix, caseInsensitiveSpillPaths) ||
			!isDerivedSessionMemoryFile(spill.path, resolved, { caseInsensitive: caseInsensitiveSpillPaths })
		)
			throw new Error("durability_failed");
		validateDerivedSpillIdentity(spill.identity);
		register(spill.path);
		const planned = spill.plannedQuarantinePath;
		if (
			planned !== path.resolve(planned) ||
			path.dirname(planned) !== directory ||
			!path.basename(planned).startsWith(".gjc-delete-spill-") ||
			planned === spill.path
		)
			throw new Error("durability_failed");
		register(planned);
		register(`${planned}.recovery`);
		register(`${planned}.placeholder`);
		spillFiles.push({ path: spill.path, identity: spill.identity, plannedQuarantinePath: planned });
	}
	return issueDerivedArtifactsAuthorization({
		transcriptPath: resolved,
		parentIdentity: { dev: parent.dev, ino: parent.ino },
		spillFiles,
	});
}

/** Bind an issued pre-deletion capture into the durable tombstone journal shape. */
export function captureSessionDerivedSpillJournal(
	authorization: SessionDerivedArtifactsAuthorization,
	target: {
		readonly path: string;
		readonly sessionId: string;
		readonly identity: {
			readonly canonicalPath: string;
			readonly sessionId: string;
			readonly dev: bigint;
			readonly ino: bigint;
			readonly size: number;
			readonly mtimeMs: number;
			readonly mtimeNs: bigint;
			readonly sha256: string;
		};
	},
): SessionDerivedSpillJournal | undefined {
	if (!issuedDerivedAuthorizations.has(authorization))
		throw new SessionDeleteVerificationError("containment", "Derived spill authorization was not issued by capture");
	const resolved = path.resolve(target.path);
	if (!sameDerivedSpillTranscriptPath(authorization.transcriptPath, resolved))
		throw new SessionDeleteVerificationError(
			"containment",
			"Derived spill authorization is bound to another transcript path",
		);
	if (target.identity.sessionId !== target.sessionId) throw new Error("durability_failed");
	if (authorization.spillFiles.length === 0) return undefined;
	const journal: SessionDerivedSpillJournal = {
		schemaVersion: 1,
		transcriptPath: resolved,
		targetIdentity: {
			canonicalPath: target.identity.canonicalPath,
			sessionId: target.sessionId,
			dev: target.identity.dev,
			ino: target.identity.ino,
			size: target.identity.size,
			mtimeMs: target.identity.mtimeMs,
			mtimeNs: target.identity.mtimeNs,
			sha256: target.identity.sha256,
		},
		parentIdentity: { ...authorization.parentIdentity },
		spillFiles: authorization.spillFiles.map(spill => ({
			name: path.basename(spill.path),
			path: spill.path,
			identity: spill.identity,
			plannedQuarantinePath: spill.plannedQuarantinePath,
		})),
	};
	derivedSpillJournalAuthorization(resolved, journal);
	return journal;
}

function rebindSessionDerivedSpillEvidence(
	authorization: SessionDerivedArtifactsAuthorization,
	priorEvidence?: SessionDerivedSpillCleanupEvidence,
): SessionDerivedSpillCleanupEvidence | undefined {
	if (!priorEvidence || priorEvidence.completedSpills === undefined) return priorEvidence;
	if (!Array.isArray(priorEvidence.completedSpills)) return priorEvidence;
	const rebound: SessionDerivedCompletedSpill[] = [];
	for (const receipt of priorEvidence.completedSpills) {
		if (!receipt || typeof receipt.spillPath !== "string" || typeof receipt.plannedQuarantinePath !== "string")
			return priorEvidence;
		const matched = authorization.spillFiles.find(
			spill => spill.path === receipt.spillPath && spill.plannedQuarantinePath === receipt.plannedQuarantinePath,
		);
		if (!matched) return priorEvidence;
		const proof = Object.freeze({
			spillPath: matched.path,
			plannedQuarantinePath: matched.plannedQuarantinePath,
		});
		completedSpillOwners.set(proof, {
			owner: authorization,
			parent: { ...authorization.parentIdentity },
			identity: { ...matched.identity },
			transcript: authorization.transcriptPath,
		});
		rebound.push(proof);
	}
	return { ...priorEvidence, completedSpills: rebound };
}

/**
 * Resume exact spill cleanup from an internal tombstone-verified journal capability.
 * Raw journals are not accepted here, and the capability is consumed exactly once into
 * a fresh issued authorization bound to the same target-bound file identities.
 */
export async function resumeSessionDerivedSpillCleanup(
	capability: ManagedSpillJournalCleanupCapability,
	priorEvidence?: SessionDerivedSpillCleanupEvidence,
): Promise<SessionDerivedArtifactsCleanupResult> {
	const verified = consumeManagedSpillJournalCleanupCapability(capability);
	if (verified.transcriptPath !== path.resolve(verified.journal.transcriptPath)) throw new Error("durability_failed");
	const authorization = derivedSpillJournalAuthorization(verified.transcriptPath, verified.journal);
	journaledAuthorizations.add(authorization);
	return new FileSessionStorage().deleteSessionDerivedArtifacts(
		verified.transcriptPath,
		authorization,
		rebindSessionDerivedSpillEvidence(authorization, priorEvidence),
	);
}

function issueDerivedArtifactsAuthorization(
	authorization: SessionDerivedArtifactsAuthorization,
): SessionDerivedArtifactsAuthorization {
	Object.freeze(authorization.parentIdentity);
	if (authorization.artifacts) {
		const { identity, tree } = authorization.artifacts;
		Object.freeze(identity);
		for (const entry of tree.entries) Object.freeze(entry);
		Object.freeze(tree.entries);
		Object.freeze(tree);
		Object.freeze(authorization.artifacts);
	}
	for (const spill of authorization.spillFiles) {
		Object.freeze(spill.identity);
		Object.freeze(spill);
	}
	Object.freeze(authorization.spillFiles);
	issuedDerivedAuthorizations.add(authorization);
	return Object.freeze(authorization);
}

type DerivedFileState = "payload" | "scrubbed" | "unknown_empty";

function classifyDerivedFile(
	observed: SessionDerivedFileIdentity | undefined,
	expected: SessionDerivedFileIdentity,
	detached = false,
): DerivedFileState | undefined {
	if (!observed) return undefined;
	// Rename and permission repair can advance ctime. Require stable creation evidence
	// before accepting that change, then pin the observed ctime for native unlink.
	if (sameDerivedFileIdentity(observed, expected, detached)) return "payload";
	if (
		observed.dev === expected.dev &&
		observed.ino === expected.ino &&
		sameDerivedGeneration(observed, expected, detached) &&
		observed.size === 0 &&
		observed.sha256 === EMPTY_DERIVED_SHA256
	)
		return "scrubbed";
	if (observed.size === 0 && observed.sha256 === EMPTY_DERIVED_SHA256) return "unknown_empty";
	throw new SessionDeleteVerificationError("identity", "Derived artifact identity_mismatch");
}

// The original inode and creation time bind a retained name to this plan.
// Recheck the exact current zero-byte generation natively, including named
// streams on Windows, and sync both handles before issuing completion.
function reproveRetainedPayload(
	pathname: string,
	expected: SessionDerivedFileIdentity,
	parent: { dev: bigint; ino: bigint },
): void {
	const observed = captureRegularFileIdentity(pathname);
	if (!observed || expected.birthtimeNs === undefined || classifyDerivedFile(observed, expected, true) !== "scrubbed")
		throw new SessionDeleteVerificationError("identity", "Unverified retained payload generation");
	const result = retainedUnlink(pathname, {
		...observed,
		size: 0n,
		parentDev: parent.dev,
		parentIno: parent.ino,
		quarantineName: path.basename(pathname),
	});
	if (!result.ok) throw exactUnlinkFailure(result);
}

function reproveDerivedScrubbedDurability(
	pathname: string,
	expected: SessionStorageFileIdentity,
	directory: string,
	parentIdentity: { dev: bigint; ino: bigint },
): void {
	const durabilityFailure = (cause: unknown): never => {
		throw new SessionDeleteVerificationError("stat", "Scrubbed derived artifact durability could not be verified", {
			cause: toError(cause),
		});
	};
	let fd: number;
	try {
		fd = fs.openSync(pathname, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		durabilityFailure(error);
		throw error;
	}
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			canonicalDeviceId(before.dev) !== expected.dev ||
			before.ino !== expected.ino ||
			before.size !== 0n
		)
			throw new SessionDeleteVerificationError(
				"identity",
				"Scrubbed derived artifact identity changed before durability verification",
			);
		fs.fsyncSync(fd);
	} catch (error) {
		if (error instanceof SessionDeleteVerificationError) throw error;
		durabilityFailure(error);
	} finally {
		fs.closeSync(fd);
	}
	let after: fs.BigIntStats;
	try {
		after = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		durabilityFailure(error);
		throw error;
	}
	if (
		!after.isFile() ||
		after.isSymbolicLink() ||
		after.nlink !== 1n ||
		canonicalDeviceId(after.dev) !== expected.dev ||
		after.ino !== expected.ino ||
		after.size !== 0n
	)
		throw new SessionDeleteVerificationError(
			"identity",
			"Scrubbed derived artifact changed during durability verification",
		);
	try {
		fsyncVerifiedParentDirectorySync(directory, parentIdentity);
	} catch (error) {
		if (error instanceof SessionDeleteVerificationError) throw error;
		durabilityFailure(error);
	}
}

/**
 * A derived cleanup outcome is terminal only when the payload is gone and no
 * retained cleanup entry (including a native placeholder) still needs an
 * explicit retry. Unlike the transcript contract, retained placeholders are
 * preserved as evidence instead of being treated as successful completion.
 */
function derivedDeletionTerminal(result: NativeExactUnlinkResult): boolean {
	if (result.ok) return true;
	return (
		result.code === "cleanup_pending" &&
		(result as typeof result & { payloadDurable?: boolean }).payloadDurable === true &&
		result.retainedSuccessorPath === undefined &&
		result.retainedUnknownPath === undefined &&
		result.retainedPlaceholderPath === undefined
	);
}

function derivedSpillFailure(result: NativeExactUnlinkResult): SessionDeleteVerificationError {
	if (result.ok) throw new Error("Expected exact unlink failure");
	const kind: VerifiedDeleteFailureKind =
		result.code === "reparse_point" || result.code === "not_regular_file"
			? "symlink"
			: result.code === "identity_mismatch"
				? "identity"
				: "stat";
	return new SessionDeleteVerificationError(kind, `Derived artifact deletion rejected: ${result.code}`);
}

// A path pair identifies a plan, not its outcome. Only a receipt issued by this
// process can prove a residue-free completion; serialized copies fail closed.
const completedSpillOwners = new WeakMap<
	SessionDerivedCompletedSpill,
	{
		owner: SessionDerivedArtifactsAuthorization;
		parent: SessionDerivedArtifactsAuthorization["parentIdentity"];
		identity: SessionDerivedFileIdentity;
		transcript: string;
	}
>();

function copyDerivedCompletedSpills(
	source: readonly SessionDerivedCompletedSpill[] | undefined,
): SessionDerivedCompletedSpill[] | undefined {
	if (!Array.isArray(source)) return undefined;
	return source.filter(
		entry =>
			entry !== null &&
			typeof entry === "object" &&
			typeof entry.spillPath === "string" &&
			typeof entry.plannedQuarantinePath === "string",
	);
}

function cleanDerivedSpillEvidence(source?: SessionDerivedSpillCleanupEvidence): SessionDerivedSpillCleanupEvidence {
	if (!source) return {};
	const completedSpills = copyDerivedCompletedSpills(source.completedSpills);
	return {
		...(source.spillPath !== undefined ? { spillPath: source.spillPath } : {}),
		...(source.plannedQuarantinePath !== undefined ? { plannedQuarantinePath: source.plannedQuarantinePath } : {}),
		...(source.detachedPath !== undefined ? { detachedPath: source.detachedPath } : {}),
		...(source.retainedSuccessorPath !== undefined ? { retainedSuccessorPath: source.retainedSuccessorPath } : {}),
		...(source.retainedPlaceholderPath !== undefined
			? { retainedPlaceholderPath: source.retainedPlaceholderPath }
			: {}),
		...(source.retainedUnknownPath !== undefined ? { retainedUnknownPath: source.retainedUnknownPath } : {}),
		...(completedSpills !== undefined && completedSpills.length > 0 ? { completedSpills } : {}),
		...(source.payloadDurable === true ? { payloadDurable: true as const } : {}),
	};
}

function nativeExactUnlinkEvidence(result: NativeExactUnlinkResult): SessionDerivedSpillCleanupEvidence {
	return {
		...(result.detachedPath ? { detachedPath: result.detachedPath } : {}),
		...(result.retainedSuccessorPath ? { retainedSuccessorPath: result.retainedSuccessorPath } : {}),
		...(result.retainedPlaceholderPath ? { retainedPlaceholderPath: result.retainedPlaceholderPath } : {}),
		...(result.retainedUnknownPath ? { retainedUnknownPath: result.retainedUnknownPath } : {}),
		...((result as typeof result & { payloadDurable?: boolean }).payloadDurable === true
			? { payloadDurable: true as const }
			: {}),
	};
}

export function normalizeRetainedArtifactTree(
	expected: NativeDirectoryTreeSnapshot,
	retained: NativeDirectoryTreeSnapshot,
): NativeDirectoryTreeSnapshot | undefined {
	if (!retained.entries.some(entry => entry.relativePath === "" && entry.kind === "directory")) return undefined;
	return normalizeRetainedTreeSnapshot(expected, retained);
}

function retainedTreeDoesNotExpandAuthority(
	expected: NativeDirectoryTreeSnapshot,
	retained: NativeDirectoryTreeSnapshot,
): boolean {
	return normalizeRetainedArtifactTree(expected, retained) !== undefined;
}

// The tree snapshot has no authority over named directory streams. Do not
// detach such a tree or certify it empty merely because the files were scrubbed.
function assertDirectoryStreamsAbsent(root: string, tree: NativeDirectoryTreeSnapshot): void {
	if (process.platform !== "win32") return;
	for (const entry of tree.entries) {
		if (entry.kind !== "directory") continue;
		const directory = path.join(root, entry.relativePath);
		if (!nativeSessionStorage().windowsPayloadAbsentExpected(directory, BigInt(entry.dev), BigInt(entry.ino), true))
			throw new SessionDeleteVerificationError("artifacts", "Artifact directory streams are not proven empty");
	}
}

function retainedTreeHasNoPayload(root: string, snapshot: NativeDirectoryTreeSnapshot): boolean {
	assertDirectoryStreamsAbsent(root, snapshot);
	return snapshot.entries.every(
		entry =>
			entry.kind === "directory" ||
			(entry.kind === "file" &&
				entry.size === "0" &&
				entry.sha256 === EMPTY_PAYLOAD_SHA256 &&
				(process.platform !== "win32" ||
					nativeSessionStorage().windowsPayloadAbsentExpected(
						path.join(root, entry.relativePath),
						BigInt(entry.dev),
						BigInt(entry.ino),
						false,
					))),
	);
}

function removeDirectoryTreeExact(
	pathname: string,
	snapshot: NativeDirectoryTreeSnapshot,
	parentIdentity: { dev: bigint; ino: bigint },
): NativeExactUnlinkResult {
	return nativeDirectoryTreeApi().exactRemoveDirectoryTree(pathname, snapshot, parentIdentity);
}

const emptyFileSha256 = createHash("sha256").update("").digest("hex");

type NativeFileEntryProbe =
	| { kind: "absent" }
	| { kind: "invalid" }
	| { kind: "file"; stat: fs.BigIntStats }
	| { kind: "other"; stat: fs.BigIntStats };

function probeNativeFileEntry(pathname: string): NativeFileEntryProbe {
	try {
		const stat = fs.lstatSync(pathname, { bigint: true });
		if (stat.isSymbolicLink()) return { kind: "invalid" };
		if (stat.isFile()) return { kind: "file", stat };
		return { kind: "other", stat };
	} catch (error) {
		return isEnoent(error) ? { kind: "absent" } : { kind: "invalid" };
	}
}

/**
 * Complete a verified hard delete whose native exchange crashed after moving the
 * transcript to the persisted planned quarantine path but before returning the
 * detached path to the broker receipt. The canonical path may hold the native
 * exchange placeholder, a possible successor, or nothing. Remove a provable
 * empty placeholder and the ledger-bound quarantined inode, but never consume a
 * non-empty successor; keep that outcome pending for explicit reconciliation.
 *
 * The remaining quarantine inode is detached through the canonical path when it is free
 * (a path already recorded in the receipt), or through a deterministic `.removing`
 * alias of the recorded quarantine while a successor occupies the canonical path. A
 * process loss between that rename and unlink therefore always leaves the authorized
 * inode at a path the next replay can select.
 */
function reconcilePlannedTranscriptQuarantine(input: {
	transcriptPath: string;
	plannedTranscriptPath: string;
	quarantineTranscriptPath: string;
	transcriptIdentity: SessionStorageFileIdentity;
	parentIdentity: { dev: bigint; ino: bigint };
}): VerifiedSessionDeleteResult {
	const { transcriptPath, plannedTranscriptPath, quarantineTranscriptPath, transcriptIdentity, parentIdentity } =
		input;
	const recoveryAlias = `${plannedTranscriptPath}.removing`;
	const pending = (
		message: string,
		retained?: { successor?: string; unknown?: string },
	): VerifiedSessionDeleteResult => ({
		kind: "cleanup_pending",
		phase: "transcript",
		error: new SessionDeleteVerificationError("identity", message),
		transcriptIdentity,
		...(retained?.successor ? { retainedSuccessorPath: retained.successor } : {}),
		...(retained?.unknown ? { retainedUnknownPath: retained.unknown } : {}),
	});
	if (quarantineTranscriptPath !== plannedTranscriptPath && quarantineTranscriptPath !== recoveryAlias)
		return pending("Transcript quarantine path is not a recorded recovery destination.");
	const planned = probeNativeFileEntry(quarantineTranscriptPath);
	if (
		planned.kind !== "file" ||
		planned.stat.dev !== transcriptIdentity.dev ||
		planned.stat.ino !== transcriptIdentity.ino ||
		planned.stat.nlink !== 1n
	)
		return pending("Planned transcript quarantine does not match the authorized transcript identity.");
	const canonical = probeNativeFileEntry(transcriptPath);
	if (
		canonical.kind === "file" &&
		canonical.stat.dev === transcriptIdentity.dev &&
		canonical.stat.ino === transcriptIdentity.ino
	)
		return pending("Transcript pathname still holds the authorized transcript during quarantine reconciliation.");
	let canonicalAvailable = canonical.kind === "absent";
	let retainedSuccessorPath: string | undefined;
	let retainedUnknownPath: string | undefined;
	if (canonical.kind === "file" && canonical.stat.size === 0n && canonical.stat.nlink === 1n) {
		const removedPlaceholder = nativeExactUnlinkDirect(transcriptPath, {
			dev: canonical.stat.dev,
			ino: canonical.stat.ino,
			nlink: canonical.stat.nlink,
			size: 0n,
			mtimeNs: canonical.stat.mtimeNs,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			sha256: emptyFileSha256,
			quarantineName: `.gjc-delete-${randomUUID()}-placeholder`,
		});
		if (removedPlaceholder.ok) {
			canonicalAvailable = true;
		} else {
			const after = probeNativeFileEntry(transcriptPath);
			if (after.kind === "absent") canonicalAvailable = true;
			else if (after.kind === "file") retainedSuccessorPath = transcriptPath;
			else retainedUnknownPath = transcriptPath;
		}
	} else if (canonical.kind === "file") {
		retainedSuccessorPath = transcriptPath;
	} else if (canonical.kind !== "absent") {
		retainedUnknownPath = transcriptPath;
	}
	const destinationPath = canonicalAvailable
		? transcriptPath
		: quarantineTranscriptPath === recoveryAlias
			? plannedTranscriptPath
			: recoveryAlias;
	const plannedIdentity =
		planned.stat.size === 0n
			? {
					dev: transcriptIdentity.dev,
					ino: transcriptIdentity.ino,
					nlink: 1n,
					size: 0n,
					mtimeNs: planned.stat.mtimeNs,
					parentDev: parentIdentity.dev,
					parentIno: parentIdentity.ino,
					sha256: emptyFileSha256,
					quarantineName: path.basename(destinationPath),
				}
			: planned.stat.size === BigInt(transcriptIdentity.size) && planned.stat.mtimeNs === transcriptIdentity.mtimeNs
				? {
						dev: transcriptIdentity.dev,
						ino: transcriptIdentity.ino,
						nlink: transcriptIdentity.nlink ?? 1n,
						size: BigInt(transcriptIdentity.size),
						mtimeNs: transcriptIdentity.mtimeNs,
						parentDev: parentIdentity.dev,
						parentIno: parentIdentity.ino,
						sha256: transcriptIdentity.sha256,
						quarantineName: path.basename(destinationPath),
					}
				: undefined;
	if (!plannedIdentity)
		return pending("Planned transcript quarantine content does not match the authorized transcript identity.", {
			successor: retainedSuccessorPath,
			unknown: retainedUnknownPath,
		});
	const removedPlanned = nativeExactUnlinkDirect(quarantineTranscriptPath, plannedIdentity);
	if (!removedPlanned.ok) {
		if (removedPlanned.code !== "not_found")
			return {
				kind: "cleanup_pending",
				phase: "transcript",
				error: new SessionDeleteVerificationError(
					"identity",
					`Planned transcript quarantine cleanup failed: ${removedPlanned.code}`,
				),
				transcriptIdentity,
				...(retainedSuccessorPath ? { retainedSuccessorPath } : {}),
				...(retainedUnknownPath ? { retainedUnknownPath } : {}),
			};
	}
	if (retainedSuccessorPath || retainedUnknownPath)
		return pending("Original transcript pathname became occupied during exchange-placeholder reconciliation.", {
			successor: retainedSuccessorPath,
			unknown: retainedUnknownPath,
		});
	return { kind: "deleted" };
}

/** Generic Windows removal drops children one by one. Instead park the entire
 * tree and scrub in place, so a crash leaves every authorized identity available
 * for the same replay checks as POSIX. Never infer completion from ENOENT. */
function scrubExplicitWindowsTree(
	root: string,
	current: string,
	tree: NativeDirectoryTreeSnapshot,
	parent: { dev: bigint; ino: bigint },
): void {
	const detached = root.endsWith(".removing") ? root : `${root}.removing`;
	if (current !== detached) {
		const move = nativeDirectoryTreeApi().exactRemoveDirectoryTree(root, tree, parent, true);
		if (!move.ok || move.detachedPath !== detached)
			throw new SessionDeleteVerificationError("artifacts", "Explicit artifact tree detach failed");
	}
	const directories = new Map(
		tree.entries.filter(entry => entry.kind === "directory").map(entry => [entry.relativePath, entry]),
	);
	for (const entry of tree.entries) {
		if (entry.kind === "directory") continue;
		const separator = entry.relativePath.lastIndexOf("/");
		const directory = directories.get(separator < 0 ? "" : entry.relativePath.slice(0, separator));
		if (!directory || entry.kind !== "file" || entry.nlink !== "1" || !entry.sha256)
			throw new SessionDeleteVerificationError("artifacts", "Invalid artifact tree entry");
		const file = path.join(detached, entry.relativePath);
		const result = retainedUnlink(file, {
			dev: BigInt(entry.dev),
			ino: BigInt(entry.ino),
			nlink: 1n,
			size: BigInt(entry.size),
			mtimeNs: BigInt(entry.mtimeNs),
			ctimeNs: fs.lstatSync(file, { bigint: true }).ctimeNs,
			sha256: entry.sha256,
			parentDev: BigInt(directory.dev),
			parentIno: BigInt(directory.ino),
			quarantineName: path.basename(file),
		});
		if (!result.ok) throw exactUnlinkFailure(result);
	}
	const proof = snapshotDirectoryTree(detached);
	if (
		proof.entries.length !== tree.entries.length ||
		!artifactTreeReplayCompatible(proof, tree) ||
		!retainedTreeHasNoPayload(detached, proof)
	)
		throw new SessionDeleteVerificationError("artifacts", "Missing retained artifact tree proof");
}

function exactUnlinkFailure(result: NativeExactUnlinkResult): SessionDeleteVerificationError {
	if (result.ok) throw new Error("Expected exact unlink failure");
	const kind: VerifiedDeleteFailureKind =
		result.code === "reparse_point" || result.code === "not_regular_file"
			? "symlink"
			: result.code === "identity_mismatch"
				? "identity"
				: "stat";
	return new SessionDeleteVerificationError(kind, `Exact transcript deletion rejected: ${result.code}`);
}
/**
 * A transcript-phase exact unlink is terminal when no live bytes survive. The
 * native exchange-placeholder protocol on POSIX always retains a zero-length,
 * descriptor-scrubbed, fsync'd internal recovery entry after scrubbing the
 * detached transcript; `payloadDurable` proves the payload was destroyed before
 * that entry was retained, so a placeholder alone never keeps transcript bytes
 * alive. A retained successor or unknown path is genuine uncertainty and must
 * stay `cleanup_pending`.
 */
function transcriptDeletionTerminal(result: NativeExactUnlinkResult): boolean {
	if (result.ok) return true;
	return (
		result.code === "cleanup_pending" &&
		(result as typeof result & { payloadDurable?: boolean }).payloadDurable === true &&
		result.retainedSuccessorPath === undefined &&
		result.retainedUnknownPath === undefined
	);
}

function isValidManagedSecurityContext(value: SessionStorageSecurityContext): value is ManagedSessionSecurityContext {
	return (
		value?.kind === "managed" &&
		Object.isFrozen(value) &&
		managedSecurityContexts.has(value) &&
		pathIsWithin(value.agentDir, value.sessionsRoot) &&
		pathIsWithin(value.sessionsRoot, value.sessionDir) &&
		pathIsWithin(value.rootAuthority.canonicalPath, value.agentDir)
	);
}

function secureOwnerOnlyFileDescriptor(
	pathname: string,
	fd: number,
	operation: "apply" | "verify",
	securityContext: SessionStorageSecurityContext,
): void {
	if (securityContext && !isValidManagedSecurityContext(securityContext))
		throw new Error("Invalid managed session security context");
	if (securityContext) {
		const rootAuthority = revalidateManagedDirectoryRoot(securityContext.rootAuthority);
		if (!pathIsWithin(rootAuthority.canonicalPath, securityContext.agentDir))
			throw new Error("Invalid managed session security context");
		const root = fs.lstatSync(rootAuthority.canonicalPath, { bigint: true });
		if (
			!root.isDirectory() ||
			root.isSymbolicLink() ||
			canonicalDeviceId(root.dev) !== rootAuthority.dev ||
			canonicalFileId(root.ino) !== rootAuthority.ino
		)
			throw new Error("Managed writer root authority changed");
		if (securityContext.retainedAuthority) {
			const relative = path.relative(securityContext.sessionDir, pathname).split(path.sep).join("/");
			const retained = securityContext.retainedAuthority.stat(relative);
			const opened = fs.fstatSync(fd, { bigint: true });
			if (
				!retained.ok ||
				!retained.identity ||
				retained.identity.dev !== opened.dev.toString() ||
				retained.identity.ino !== opened.ino.toString() ||
				retained.identity.nlink !== opened.nlink.toString()
			)
				throw new Error("Managed writer descriptor escaped retained authority");
		}
	}
	if ((process.platform !== "linux" && process.platform !== "darwin") || !securityContext) {
		const native = nativeSessionStorage();
		if (operation === "apply") {
			const applied = validateNativeSecurityResult(
				native.applyOwnerOnlyPathSecurity(pathname, "file"),
				"apply",
				"file",
			);
			if (!applied.ok) throw new Error(`Owner-only security rejected ${pathname}: ${applied.code}`);
		}
		const verified = validateNativeSecurityResult(
			native.verifyOwnerOnlyPathSecurity(pathname, "file"),
			"verify",
			"file",
		);
		if (!verified.ok) throw new Error(`Owner-only security rejected ${pathname}: ${verified.code}`);
		return;
	}
	if (!pathIsWithin(securityContext.sessionDir, pathname))
		throw new Error(`Managed writer escaped its session directory: ${pathname}`);
	const result = validateNativeSecurityResult(
		operation === "apply"
			? nativeSessionStorage().applyOwnerOnlyFdSecurity(pathname, "file", fd)
			: nativeSessionStorage().verifyOwnerOnlyFdSecurity(pathname, "file", fd),
		operation,
		"file",
	);
	if (!result.ok) throw new Error(`Owner-only security rejected ${pathname}: ${result.code}`);
}

/**
 * Replace an explicit session file. Creation mode `0600` does not install a
 * Windows owner-only DACL, so this applies and verifies the same native path a
 * primary transcript uses when it has no managed security context. POSIX mode
 * stays `0600`.
 */
export function writeExplicitOwnerOnlyTextSync(pathname: string, content: string): void {
	const fd = fs.openSync(
		pathname,
		fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0),
		0o600,
	);
	try {
		secureOwnerOnlyFileDescriptor(pathname, fd, "apply", undefined);
		fs.ftruncateSync(fd, 0);
		const bytes = Buffer.from(content, "utf8");
		let offset = 0;
		while (offset < bytes.byteLength) {
			const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
			if (written === 0) throw new Error("Short write");
			offset += written;
		}
		secureOwnerOnlyFileDescriptor(pathname, fd, "verify", undefined);
	} finally {
		fs.closeSync(fd);
	}
}

/** Reject a symlink/junction/reparse component before a storage path is created or opened. */
export function assertNoReparsePath(pathname: string): void {
	const resolved = path.resolve(pathname);
	const parsed = path.parse(resolved);
	let current = parsed.root;
	for (const part of resolved.slice(parsed.root.length).split(path.sep)) {
		if (!part) continue;
		current = path.join(current, part);
		try {
			if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Unsafe reparse storage path: ${current}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}
// =============================================================================
// Commit-marker checked create/replace (mutable `.spill.commit` publication)
// =============================================================================

function fsyncDirectorySync(pathname: string): void {
	if (!shouldFsyncManagedDirectory()) return;
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Sync the opened directory descriptor only after proving its identity. */
function fsyncVerifiedParentDirectorySync(
	pathname: string,
	expected: { readonly dev: bigint; readonly ino: bigint },
): void {
	if (!shouldFsyncManagedDirectory()) return;
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isDirectory() || canonicalDeviceId(opened.dev) !== expected.dev || opened.ino !== expected.ino)
			throw new SessionDeleteVerificationError("stat", "Exact transcript deletion rejected: parent_mismatch");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Verify the destination already holds the exact staged successor after a native
 * exchange whose post-publication accounting failed. Identity, size, mtime and
 * content digest must all match the staged source captured before the call.
 */
function verifyPublishedExactReplacement(
	destinationPath: string,
	sourceStat: fs.BigIntStats,
	sourceSha256: string,
): SessionStorageStat | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(destinationPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		const before = fs.fstatSync(fd, { bigint: true });
		if (
			!before.isFile() ||
			before.dev !== sourceStat.dev ||
			before.ino !== sourceStat.ino ||
			before.size !== sourceStat.size ||
			before.mtimeNs !== sourceStat.mtimeNs
		)
			return undefined;
		const hash = createHash("sha256");
		const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
		for (;;) {
			const count = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
			if (count === 0) break;
			hash.update(chunk.subarray(0, count));
		}
		const after = fs.fstatSync(fd, { bigint: true });
		if (
			!after.isFile() ||
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			hash.digest("hex") !== sourceSha256
		)
			return undefined;
		const named = fs.lstatSync(destinationPath, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino)
			return undefined;
		return statFromNode(after);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Best-effort identity-checked removal of one of our own staged temp names. */
function unlinkOwnedStagedSync(stagingPath: string, expected: { dev: bigint; ino: bigint }): void {
	let fd: number | undefined;
	try {
		const named = fs.lstatSync(stagingPath, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || named.dev !== expected.dev || named.ino !== expected.ino) return;
		fd = fs.openSync(
			stagingPath,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		);
		const opened = fs.fstatSync(fd, { bigint: true });
		if (
			!opened.isFile() ||
			opened.dev !== named.dev ||
			opened.ino !== named.ino ||
			opened.nlink !== named.nlink ||
			opened.size !== named.size ||
			opened.mtimeNs !== named.mtimeNs ||
			opened.ctimeNs !== named.ctimeNs
		)
			return;
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let offset = 0;
		while (offset < Number(opened.size)) {
			const length = Math.min(buffer.byteLength, Number(opened.size) - offset);
			const count = fs.readSync(fd, buffer, 0, length, offset);
			if (count === 0) return;
			hash.update(buffer.subarray(0, count));
			offset += count;
		}
		const after = fs.fstatSync(fd, { bigint: true });
		if (
			after.dev !== opened.dev ||
			after.ino !== opened.ino ||
			after.nlink !== opened.nlink ||
			after.size !== opened.size ||
			after.mtimeNs !== opened.mtimeNs ||
			after.ctimeNs !== opened.ctimeNs
		)
			return;
		exactRemoveSessionStorageLockPath(stagingPath, after, hash.digest("hex"), after.nlink > 1n);
	} catch {
		// ENOENT means the name was already consumed or removed; cleanup is best-effort.
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function sameDescriptorIdentity(left: SessionStorageStat, right: SessionStorageStat): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

function isDiskFullStorageError(error: unknown): boolean {
	for (let current = error, depth = 0; current instanceof Error && depth < 8; depth++) {
		const code = (current as NodeJS.ErrnoException).code;
		if (code === "ENOSPC" || code === "EDQUOT" || current.message === "no_space") return true;
		current = current.cause;
	}
	return false;
}

/** Hash the named file only while it matches the captured descriptor state. */
function hashExpectedFile(pathname: string, expected: SessionStorageStat): string | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
		const before = statFromNode(fs.fstatSync(fd, { bigint: true }));
		if (!sameDescriptorIdentity(before, expected)) return undefined;
		const hash = createHash("sha256");
		const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
		for (;;) {
			const count = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
			if (count === 0) break;
			hash.update(chunk.subarray(0, count));
		}
		const after = statFromNode(fs.fstatSync(fd, { bigint: true }));
		if (!sameDescriptorIdentity(after, before)) return undefined;
		return hash.digest("hex");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Physically observed commit-marker state; corrupt JSON is still `present`. */
export type SessionCommitMarkerState =
	| { kind: "missing" }
	| { kind: "present"; rawBytesSha256: string; stat: SessionStorageStat };

/** Exact `present` expectation for one checked commit-marker replacement. */
export interface SessionCommitMarkerPresentExpectation {
	/** SHA-256 of the exact raw marker bytes physically on disk (corrupt JSON included). */
	rawBytesSha256: string;
	/** Descriptor snapshot of the marker object expected to be replaced. */
	descriptorIdentity: SessionStorageStat;
}

/** Snapshot one commit marker's physical state without granting write authority. */
export function readSessionCommitMarkerSync(storage: SessionStorage, markerPath: string): SessionCommitMarkerState {
	if (!storage.existsSync(markerPath)) return { kind: "missing" };
	if (!storage.readBytesSync) throw new Error("Commit marker reads require exact-bytes storage");
	const bytes = storage.readBytesSync(markerPath);
	const stat = storage.statSync(markerPath);
	return { kind: "present", rawBytesSha256: createHash("sha256").update(bytes).digest("hex"), stat };
}

/**
 * Checked commit-marker create: publishes only while the marker is still `missing`.
 * Temp + fsync + atomic create-if-absent + directory fsync (file backend); the
 * in-memory backend mirrors the same missing-expectation abort. Leftover temps are
 * removed on any failure. Runs inside the caller's persistence fence.
 */
export function createSessionCommitMarkerCheckedSync(
	storage: SessionStorage,
	markerPath: string,
	bytes: Uint8Array,
	options?: { securityContext?: SessionStorageSecurityContext },
): void {
	if (storage instanceof FileSessionStorage) {
		createFileCommitMarkerCheckedSync(storage, markerPath, bytes, options?.securityContext);
		return;
	}
	if (storage instanceof MemorySessionStorage) {
		if (storage.existsSync(markerPath)) throw new Error("commit_marker_expected_missing");
		storage.writeTextSync(markerPath, Buffer.from(bytes).toString("utf8"));
		return;
	}
	throw new Error("Commit marker checked publication requires a file or memory storage backend");
}

/**
 * Checked commit-marker replace: replaces only on an exact `present` raw/hash +
 * descriptor identity match (corrupt-present included). Temp + fsync + checked
 * atomic rename + directory fsync (file backend); any mismatch aborts with the
 * current marker untouched. The in-memory backend mirrors the same aborts. Runs
 * inside the caller's persistence fence.
 */
export function replaceSessionCommitMarkerCheckedSync(
	storage: SessionStorage,
	markerPath: string,
	bytes: Uint8Array,
	expected: SessionCommitMarkerPresentExpectation,
	options?: { securityContext?: SessionStorageSecurityContext },
): void {
	if (storage instanceof FileSessionStorage) {
		replaceFileCommitMarkerCheckedSync(storage, markerPath, bytes, expected, options?.securityContext);
		return;
	}
	if (storage instanceof MemorySessionStorage) {
		replaceMemoryCommitMarkerCheckedSync(storage, markerPath, bytes, expected);
		return;
	}
	throw new Error("Commit marker checked publication requires a file or memory storage backend");
}

function createFileCommitMarkerCheckedSync(
	_storage: FileSessionStorage,
	markerPath: string,
	bytes: Uint8Array,
	securityContext: SessionStorageSecurityContext,
): void {
	const dir = path.dirname(markerPath);
	assertNoReparsePath(dir);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertNoReparsePath(markerPath);
	const tempPath = path.join(dir, `.${path.basename(markerPath)}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	let stagedIdentity: { dev: bigint; ino: bigint } | undefined;
	let failure: unknown;
	let outcome: NativePublishOutcome | undefined;
	let linkPublished = false;
	try {
		fd = fs.openSync(
			tempPath,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		secureOwnerOnlyFileDescriptor(tempPath, fd, "apply", securityContext);
		const opened = fs.fstatSync(fd, { bigint: true });
		stagedIdentity = { dev: opened.dev, ino: opened.ino };
		let offset = 0;
		while (offset < bytes.byteLength) {
			const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
			if (written === 0) throw new Error("Short write");
			offset += written;
		}
		fs.fsyncSync(fd);
		secureOwnerOnlyFileDescriptor(tempPath, fd, "verify", securityContext);
		const staged = fs.fstatSync(fd, { bigint: true });
		stagedIdentity = { dev: staged.dev, ino: staged.ino };
		fs.closeSync(fd);
		fd = undefined;

		outcome = classifyNativePublishOutcome(nativeSessionStorage().renameNoReplacePath(tempPath, markerPath));
		if (renameFlagsUnsupported(outcome)) {
			outcome = classifyNativePublishOutcome(nativeSessionStorage().linkNoReplacePath(tempPath, markerPath));
			linkPublished = outcome.ok;
		}
		if (!outcome.ok) {
			if (outcome.reason === "destination_exists") throw new Error("commit_marker_expected_missing");
			throw new Error(`commit_marker_create_rejected:${outcome.reason}`);
		}
		const named = fs.lstatSync(markerPath, { bigint: true });
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			named.dev !== stagedIdentity.dev ||
			named.ino !== stagedIdentity.ino
		)
			throw new Error("destination_identity_changed");
		fsyncDirectorySync(dir);
	} catch (error) {
		failure = error;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
		if (stagedIdentity && (outcome === undefined || linkPublished || mayCleanCurrentStaging(outcome))) {
			unlinkOwnedStagedSync(tempPath, stagedIdentity);
		}
	}
	if (failure !== undefined) throw failure;
}

function replaceFileCommitMarkerCheckedSync(
	storage: FileSessionStorage,
	markerPath: string,
	bytes: Uint8Array,
	expected: SessionCommitMarkerPresentExpectation,
	securityContext: SessionStorageSecurityContext,
): void {
	// Expected-state check runs before any mutation (inside the caller's fence).
	const current = readSessionCommitMarkerSync(storage, markerPath);
	if (current.kind !== "present") throw new Error("commit_marker_expected_present");
	if (current.rawBytesSha256 !== expected.rawBytesSha256) throw new Error("commit_marker_raw_hash_mismatch");
	if (!sameDescriptorIdentity(current.stat, expected.descriptorIdentity))
		throw new Error("commit_marker_identity_mismatch");

	const dir = path.dirname(markerPath);
	const parentIdentity = fs.statSync(dir, { bigint: true });
	const tempPath = path.join(dir, `.${path.basename(markerPath)}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	let staged: fs.BigIntStats | undefined;
	let stagedIdentity: { dev: bigint; ino: bigint } | undefined;
	const stagedSha256 = createHash("sha256").update(bytes).digest("hex");
	let failure: unknown;
	try {
		fd = fs.openSync(
			tempPath,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		secureOwnerOnlyFileDescriptor(tempPath, fd, "apply", securityContext);
		const opened = fs.fstatSync(fd, { bigint: true });
		stagedIdentity = { dev: opened.dev, ino: opened.ino };
		let offset = 0;
		while (offset < bytes.byteLength) {
			const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
			if (written === 0) throw new Error("Short write");
			offset += written;
		}
		fs.fsyncSync(fd);
		secureOwnerOnlyFileDescriptor(tempPath, fd, "verify", securityContext);
		staged = fs.fstatSync(fd, { bigint: true });
		fs.closeSync(fd);
		fd = undefined;

		// Checked atomic rename: replaces the destination only while it is still the
		// expected marker object (exact dev/ino/nlink/size/mtimeNs + raw sha256).
		const replaced = nativeSessionStorage().exactReplacePath(
			tempPath,
			markerPath,
			{
				dev: staged.dev,
				ino: staged.ino,
				nlink: staged.nlink,
				parentDev: parentIdentity.dev,
				parentIno: parentIdentity.ino,
				size: BigInt(bytes.byteLength),
				mtimeNs: staged.mtimeNs,
				sha256: stagedSha256,
			},
			{
				dev: expected.descriptorIdentity.dev,
				ino: expected.descriptorIdentity.ino,
				nlink: expected.descriptorIdentity.nlink,
				parentDev: parentIdentity.dev,
				parentIno: parentIdentity.ino,
				size: BigInt(expected.descriptorIdentity.size),
				mtimeNs: expected.descriptorIdentity.mtimeNs,
				sha256: expected.rawBytesSha256,
			},
		);
		if (!replaced.ok) throw new Error(`commit_marker_replace_rejected:${replaced.code ?? "unknown"}`);
		const named = fs.lstatSync(markerPath, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || named.dev !== staged.dev || named.ino !== staged.ino)
			throw new Error("destination_identity_changed");
		fsyncDirectorySync(dir);
	} catch (error) {
		failure = error;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
		if (staged) unlinkOwnedStagedSync(tempPath, { dev: staged.dev, ino: staged.ino });
		else if (stagedIdentity) unlinkOwnedStagedSync(tempPath, stagedIdentity);
	}
	if (failure !== undefined) throw failure;
}

function replaceMemoryCommitMarkerCheckedSync(
	storage: MemorySessionStorage,
	markerPath: string,
	bytes: Uint8Array,
	expected: SessionCommitMarkerPresentExpectation,
): void {
	const current = readSessionCommitMarkerSync(storage, markerPath);
	if (current.kind !== "present") throw new Error("commit_marker_expected_present");
	if (current.rawBytesSha256 !== expected.rawBytesSha256) throw new Error("commit_marker_raw_hash_mismatch");
	if (!sameDescriptorIdentity(current.stat, expected.descriptorIdentity))
		throw new Error("commit_marker_identity_mismatch");
	storage.writeTextSync(markerPath, Buffer.from(bytes).toString("utf8"));
}

// FinalizationRegistry to clean up leaked file descriptors
const writerRegistry = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Ignore - fd may already be closed or invalid
	}
});

class FileSessionStorageWriter implements SessionStorageBufferedWriter {
	#fd: number;
	#path: string;

	#closeState: SessionStorageWriterCloseState = "open";
	#closeError: Error | undefined;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#closeAdapter: SessionStorageWriterCloseAdapter;
	#securityContext: SessionStorageSecurityContext;
	#appendLock: ((path: string) => SessionStorageExclusiveLock | undefined) | undefined;
	#expectedAppend: ManagedFileSnapshot["identity"] | undefined;
	#appendLockTarget: AppendLockTarget | undefined;
	#appendLockHandle: SessionStorageExclusiveLock | undefined;
	#insideAppendOperation = false;
	#descriptorLockHeld = false;
	#failedWriteStat: SessionStorageStat | undefined;
	#failedWriteBaseStat: SessionStorageStat | undefined;
	#failedWriteUnderLock = false;
	#failedWriteSha256: string | undefined;
	#lastWriteBaseStat: SessionStorageStat | undefined;
	#lastWriteStat: SessionStorageStat | undefined;

	#bufferSize: number | undefined;
	#buffer: Buffer | undefined;
	#bufferedBytes = 0;
	#bytesSubmitted = 0;
	#bytesWritten = 0;
	#writeCalls = 0;
	#flushCalls = 0;

	constructor(fpath: string, options?: SessionStorageInternalWriterOpenOptions) {
		this.#onError = options?.onError;
		this.#closeAdapter = options?.closeAdapter ?? defaultCloseAdapter;
		this.#securityContext = options?.securityContext;
		this.#appendLock = options?.appendLock;
		this.#expectedAppend = options?.expectedFirstAppend;
		this.#bufferSize =
			options?.bufferSize === undefined ? undefined : normalizeBufferedWriterCapacity(options.bufferSize);
		this.#buffer = this.#bufferSize === undefined ? undefined : Buffer.allocUnsafe(this.#bufferSize);
		const flags = options?.flags ?? "a";
		if (this.#expectedAppend && (flags !== "a" || !this.#expectedAppend.sha256 || this.#expectedAppend.nlink !== 1n))
			throw new Error("staged_session_write_refused");
		const dir = path.dirname(fpath);
		assertNoReparsePath(dir);
		if (!this.#expectedAppend && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		assertNoReparsePath(dir);
		assertNoReparsePath(fpath);
		// Fallible lock-namespace setup runs before the target is opened or truncated,
		// and only for writers that actually serialize appends.
		this.#appendLockTarget = this.#appendLock ? prepareAppendLockTarget(fpath) : undefined;
		// Never truncate before the descriptor and its terminal pathname have passed native security.
		const openFlags =
			fs.constants.O_WRONLY |
			(this.#expectedAppend ? fs.constants.O_NONBLOCK : fs.constants.O_CREAT) |
			(flags === "a" ? fs.constants.O_APPEND : 0) |
			(fs.constants.O_NOFOLLOW ?? 0);
		const fd = fs.openSync(fpath, openFlags, 0o600);
		try {
			// Even applying permissions would mutate a successor before proving ownership.
			secureOwnerOnlyFileDescriptor(fpath, fd, this.#expectedAppend ? "verify" : "apply", this.#securityContext);
			if (flags === "w") fs.ftruncateSync(fd, 0);
		} catch (error) {
			fs.closeSync(fd);
			throw error;
		}
		this.#fd = fd;
		this.#path = fpath;

		writerRegistry.register(this, this.#fd, this);
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	/** Deterministic error for any non-open state: writes/flush reject without append/reopen. */
	#nonOpenWriteError(): Error {
		switch (this.#closeState) {
			case "closed":
				return new Error("Writer closed");
			case "close_unknown":
				return this.#closeError ?? new Error("Writer close outcome is unknown; descriptor quarantined");
			case "close_failed_retryable":
				return this.#closeError ?? new Error("Writer close failed before dispatch (retryable); writes rejected");
			default:
				return new Error("Writer closed");
		}
	}

	#assertOpen(): void {
		if (this.#closeState !== "open") throw this.#nonOpenWriteError();
		if (this.#error) throw this.#error;
		if (this.#appendLockHandle && !this.#insideAppendOperation) throw new Error("append_lock_release_pending");
	}

	#asBuffer(bytes: Uint8Array): Buffer {
		if (Buffer.isBuffer(bytes)) return bytes;
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	#writeToKernel(bytes: Uint8Array): void {
		const buffer = this.#asBuffer(bytes);
		this.#withAppendLockSync(() => {
			const expected = this.#expectedAppend;
			if (expected) {
				const current = fs.fstatSync(this.#fd, { bigint: true });
				if (
					!sameIdentity(identity(current), expected) ||
					(expected.sha256 && hashExpectedFile(this.#path, statFromNode(current)) !== expected.sha256)
				)
					throw new Error("staged_session_identity_changed");
			}
			let offset = 0;
			while (offset < buffer.byteLength) {
				this.#writeCalls++;
				const written = fs.writeSync(this.#fd, buffer, offset, buffer.byteLength - offset);
				if (written === 0) throw new Error("Short write");
				offset += written;
				this.#bytesWritten += written;
			}
			if (expected) {
				// The issued digest protects the first write. Keep the exact descriptor
				// generation under lock for later appends without rehashing the entire prefix.
				const terminal = fs.fstatSync(this.#fd, { bigint: true });
				const next = identity(terminal);
				if (next.nlink !== 1n || next.size !== expected.size + buffer.byteLength)
					throw new Error("staged_session_identity_changed");
				this.#expectedAppend = next;
				this.#lastWriteStat = statFromNode(terminal);
			}
		});
	}

	/**
	 * Run one serialized operation under the cross-process append lock. A failure captures the
	 * transcript identity as the operation left it: from the descriptor while the lock is still
	 * held after a write or fsync failure, or the pre-operation descriptor stat when lock setup
	 * itself failed before the transcript was touched.
	 */
	#withAppendLockSync<T>(operation: () => T): T {
		if (this.#insideAppendOperation) return operation();
		this.#failedWriteStat = undefined;
		this.#failedWriteBaseStat = undefined;
		this.#failedWriteUnderLock = false;
		this.#failedWriteSha256 = undefined;
		this.#lastWriteBaseStat = undefined;
		this.#lastWriteStat = undefined;
		let preLockStat: SessionStorageStat | undefined;
		try {
			preLockStat = statFromNode(fs.fstatSync(this.#fd, { bigint: true }));
		} catch {
			preLockStat = undefined;
		}
		const appendLock = this.#appendLock;
		const target = appendLock && this.#appendLockTarget ? this.#appendLockTarget : undefined;
		let lockReady = false;
		try {
			// A failed release can leave only part of the lock set held. It is
			// cleanup state for closeSync, never authority for a subsequent write.
			if (this.#appendLockHandle) throw new Error("append_lock_release_pending");
			if (target && appendLock) this.#appendLockHandle = acquirePreparedAppendLock(target, appendLock);
			// A cross-runtime writer may use another lock namespace (for example a
			// different trusted home) or none at all. Native replacement holds an
			// exclusive flock on the destination inode through validation and exchange;
			// take the same inode lock on this writer's descriptor before path validation
			// so an append cannot land on the old inode after exchange.
			this.#acquireDescriptorLockSync();
			// A full-disk repair (or any other atomic replacement) renames a new file into
			// place. Appending through this writer's old descriptor would succeed into a
			// detached inode while the visible transcript misses the record, so verify under
			// the lock that the descriptor still names the transcript path's file.
			this.#assertDescriptorMatchesTranscriptPath();
			// Capture the base under the lock: this is the serialized transcript the operation
			// starts from, not a snapshot another writer may already have moved past.
			let operationBaseStat = preLockStat;
			try {
				operationBaseStat = statFromNode(fs.fstatSync(this.#fd, { bigint: true }));
			} catch {
				// Keep the pre-lock descriptor stat.
			}
			this.#lastWriteBaseStat = operationBaseStat;
			lockReady = true;
			this.#insideAppendOperation = true;
			try {
				const result = operation();
				// Still under the lock: no serialized writer has appended since this operation, so
				// this stat names only this process's own bytes and may become the known view.
				try {
					// A staged append already pinned its terminal generation. A second
					// observation could adopt a non-cooperating writer's later change.
					this.#lastWriteStat ??= statFromNode(fs.fstatSync(this.#fd, { bigint: true }));
				} catch {
					this.#lastWriteStat = undefined;
				}
				return result;
			} catch (error) {
				// Still under the lock: no serialized writer has appended since this operation.
				this.#failedWriteBaseStat = operationBaseStat;
				this.#failedWriteUnderLock = true;
				try {
					this.#failedWriteStat = statFromNode(fs.fstatSync(this.#fd, { bigint: true }));
				} catch {
					this.#failedWriteStat = operationBaseStat;
				}
				if (this.#failedWriteStat && isDiskFullStorageError(error)) {
					this.#failedWriteSha256 = hashExpectedFile(this.#path, this.#failedWriteStat);
				}
				throw error;
			}
		} catch (error) {
			if (!lockReady) {
				// Lock setup failed before the transcript was touched. Report the pre-operation
				// descriptor, but the caller must still tie trust to its own last known view.
				this.#failedWriteBaseStat = preLockStat;
				this.#failedWriteStat = preLockStat;
				this.#failedWriteUnderLock = false;
			}
			throw error;
		} finally {
			this.#insideAppendOperation = false;
			if (this.#appendLockHandle) {
				const appendLockHandle = this.#appendLockHandle;
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						appendLockHandle.releaseSync();
						this.#appendLockHandle = undefined;
						break;
					} catch {
						if (attempt === 1) break;
					}
				}
			}
			this.#releaseDescriptorLockSync();
		}
	}

	#acquireDescriptorLockSync(): void {
		const lock = nativeSessionStorage().flockExclusiveFd;
		if (typeof lock !== "function") return;
		const result = lock(this.#fd, 5_000);
		if (result === "") {
			this.#descriptorLockHeld = true;
			return;
		}
		if (result === "unsupported") return;
		if (result === "busy") throw new Error("transcript_busy");
		throw new Error(`session_transcript_inode_lock_failed:${result}`);
	}

	#releaseDescriptorLockSync(): void {
		if (!this.#descriptorLockHeld) return;
		this.#descriptorLockHeld = false;
		const unlock = nativeSessionStorage().flockUnlockFd;
		if (typeof unlock !== "function") return;
		try {
			unlock(this.#fd);
		} catch {
			// The descriptor's close still releases the advisory lock.
		}
	}

	/** Fail closed when the open descriptor no longer names the current transcript path. */
	#assertDescriptorMatchesTranscriptPath(): void {
		let pathStat: fs.BigIntStats;
		let descriptorStat: fs.BigIntStats;
		try {
			pathStat = fs.lstatSync(this.#path, { bigint: true });
			descriptorStat = fs.fstatSync(this.#fd, { bigint: true });
		} catch (error) {
			throw new Error("session_transcript_descriptor_stale", { cause: error });
		}
		if (!pathStat.isFile() || pathStat.dev !== descriptorStat.dev || pathStat.ino !== descriptorStat.ino) {
			throw new Error("session_transcript_descriptor_stale");
		}
	}

	#flushPending(): void {
		this.#flushCalls++;
		if (!this.#buffer || this.#bufferedBytes === 0) return;
		this.#writeToKernel(this.#buffer.subarray(0, this.#bufferedBytes));
		this.#bufferedBytes = 0;
	}

	#appendBytes(bytes: Uint8Array): void {
		if (bytes.byteLength === 0) return;
		if (!this.#buffer || !this.#bufferSize) {
			this.#writeToKernel(bytes);
			return;
		}
		const source = this.#asBuffer(bytes);
		if (source.byteLength >= this.#bufferSize) {
			this.#flushPending();
			this.#writeToKernel(source);
			return;
		}
		if (this.#bufferedBytes + source.byteLength > this.#bufferSize) this.#flushPending();
		source.copy(this.#buffer, this.#bufferedBytes);
		this.#bufferedBytes += source.byteLength;
		if (this.#bufferedBytes === this.#bufferSize) this.#flushPending();
	}

	writeBytesSync(bytes: Uint8Array): void {
		this.#assertOpen();
		try {
			this.#appendBytes(bytes);
			this.#bytesSubmitted += bytes.byteLength;
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	writeLineSync(line: string): void {
		this.writeBytesSync(Buffer.from(line, "utf-8"));
	}

	async writeLine(line: string): Promise<void> {
		this.writeLineSync(line);
	}

	flushSync(): void {
		this.#assertOpen();
		try {
			this.#flushPending();
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async flush(): Promise<void> {
		this.flushSync();
	}

	fsyncSync(): void {
		this.#assertOpen();
		try {
			if (this.#bufferedBytes > 0) {
				this.#withAppendLockSync(() => {
					this.#flushPending();
					fs.fsyncSync(this.#fd);
					secureOwnerOnlyFileDescriptor(this.#path, this.#fd, "verify", this.#securityContext);
				});
			} else {
				// Bytes are already written to the kernel under the append lock; flush page
				// cache directly without acquiring a second cross-process lock file while still
				// verifying descriptor path identity and owner-only security.
				this.#failedWriteStat = undefined;
				this.#failedWriteBaseStat = undefined;
				this.#failedWriteUnderLock = false;
				this.#failedWriteSha256 = undefined;
				this.#flushPending();
				this.#assertDescriptorMatchesTranscriptPath();
				fs.fsyncSync(this.#fd);
				secureOwnerOnlyFileDescriptor(this.#path, this.#fd, "verify", this.#securityContext);
			}
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	statSync(): SessionStorageStat {
		this.#assertOpen();
		return statFromNode(fs.fstatSync(this.#fd, { bigint: true }));
	}

	failedWriteStat(): SessionStorageStat | undefined {
		return this.#failedWriteStat;
	}

	failedWriteBaseStat(): SessionStorageStat | undefined {
		return this.#failedWriteBaseStat;
	}

	failedWriteUnderLock(): boolean {
		return this.#failedWriteUnderLock;
	}

	failedWriteSha256(): string | undefined {
		return this.#failedWriteSha256;
	}

	lastWriteBaseStat(): SessionStorageStat | undefined {
		return this.#lastWriteBaseStat;
	}

	lastWriteStat(): SessionStorageStat | undefined {
		return this.#lastWriteStat;
	}

	async fsync(): Promise<void> {
		this.fsyncSync();
	}

	closeSync(): void {
		// Repeated close after success is a harmless idempotent no-op.
		if (this.#closeState === "closed") return;
		// Dispatched close already threw: outcome is uncertain. Never dispatch OS close
		// for this numeric fd again; surface the stored non-quiescent error.
		if (this.#closeState === "close_unknown") throw this.#closeError!;
		let flushError: Error | undefined;
		if (!this.#error) {
			try {
				if (this.#bufferedBytes > 0) {
					this.#withAppendLockSync(() => {
						this.#flushPending();
					});
				} else {
					this.#flushPending();
				}
			} catch (err) {
				flushError = this.#recordError(err);
			}
		}
		if (this.#appendLockHandle) {
			try {
				this.#appendLockHandle.releaseSync();
				this.#appendLockHandle = undefined;
			} catch (err) {
				this.#closeState = "close_failed_retryable";
				this.#closeError = toError(err);
				throw this.#closeError;
			}
		}
		// State is "open" or "close_failed_retryable": a close may be dispatched.
		try {
			secureOwnerOnlyFileDescriptor(this.#path, this.#fd, "verify", this.#securityContext);
		} catch (err) {
			// Verification happens before the OS-close dispatch, so descriptor ownership remains proven.
			this.#closeState = "close_failed_retryable";
			this.#closeError = toError(err);
			throw this.#closeError;
		}
		try {
			this.#closeAdapter.close(this.#fd);
		} catch (err) {
			if (err instanceof SessionStorageWriterRetryableCloseError) {
				// Certified pre-dispatch failure: no OS close ran, ownership remains proven.
				// Keep the FinalizationRegistry registration so an abandoned retryable writer
				// can still be finalizer-closed.
				this.#closeState = "close_failed_retryable";
				this.#closeError = toError(err);
				throw this.#closeError;
			}
			// An actual close was dispatched then threw (or the adapter threw after
			// dispatching): ownership/outcome of the numeric fd is uncertain. Quarantine
			// the fd and suppress finalizer close so a reused fd is never closed twice.
			this.#closeState = "close_unknown";
			this.#closeError = toError(err);
			writerRegistry.unregister(this);
			throw this.#closeError;
		}
		// Successful underlying close confirms closed.
		this.#closeState = "closed";
		this.#closeError = undefined;
		this.#bufferedBytes = 0;
		writerRegistry.unregister(this);
		if (flushError) throw flushError;
	}

	async close(): Promise<void> {
		// The synchronous dispatch above has no internal await; delegating keeps the
		// async and sync close contracts observationally identical.
		this.closeSync();
	}

	getError(): Error | undefined {
		return this.#error;
	}

	getCloseState(): SessionStorageWriterCloseState {
		return this.#closeState;
	}

	getCloseError(): Error | undefined {
		return this.#closeError;
	}

	getInstrumentation(): SessionStorageBufferedWriterInstrumentation {
		return {
			bytesSubmitted: this.#bytesSubmitted,
			bytesWritten: this.#bytesWritten,
			writeCalls: this.#writeCalls,
			flushCalls: this.#flushCalls,
			bufferedBytes: this.#bufferedBytes,
		};
	}
}
type PinnedStagedDescriptor = {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly nlink: bigint;
	readonly size: number;
	readonly mtimeNs: bigint;
};

function assertStagedSource(stat: fs.BigIntStats, expected: PinnedStagedDescriptor): void {
	if (
		!stat.isFile() ||
		stat.dev !== expected.dev ||
		stat.ino !== expected.ino ||
		stat.nlink !== 1n ||
		expected.nlink !== 1n ||
		Number(stat.size) !== expected.size ||
		stat.mtimeNs !== expected.mtimeNs
	)
		throw new Error("staged_source_identity_changed");
}

type MaterializedStagedCopy = {
	readonly path: string;
	readonly descriptor: PinnedStagedDescriptor;
	readonly sha256: string;
};

/**
 * File-backend staged streaming writer: streams lines to a sibling staging file and
 * publishes no-replace to the immutable destination. Different-length patchLine
 * replacements are applied by a bounded publish-time second pass (64 KiB chunks),
 * so publication never materializes the whole file in memory.
 */
class FileStagedStreamingWriter implements StagedStreamingWriter {
	#fd: number;
	#stagingPath: string;
	#destinationPath: string;
	#securityContext: SessionStorageSecurityContext;
	#lineCount = 0;
	#pendingPatches = new Map<number, Uint8Array>();
	#pendingPatchBytes = 0;
	#closed = false;
	#published = false;
	#error: Error | undefined;
	#outputHash = createHash("sha256");
	#outputBytes = 0;
	#pinnedDescriptor: PinnedStagedDescriptor | undefined;
	#pinnedSha256: string | undefined;
	#confirmedPublicationIdentity: SessionStorageFileIdentity | undefined;
	#publishedIdentity: SessionStorageFileIdentity | undefined;

	constructor(destinationPath: string, options?: SessionStorageWriterOpenOptions) {
		this.#securityContext = options?.securityContext;
		const dir = path.dirname(destinationPath);
		assertNoReparsePath(dir);
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		assertNoReparsePath(dir);
		this.#destinationPath = destinationPath;
		this.#stagingPath = path.join(dir, `.${path.basename(destinationPath)}.${randomUUID()}.staged`);
		const fd = fs.openSync(
			this.#stagingPath,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		try {
			secureOwnerOnlyFileDescriptor(this.#stagingPath, fd, "apply", this.#securityContext);
		} catch (error) {
			fs.closeSync(fd);
			throw error;
		}
		this.#fd = fd;
		writerRegistry.register(this, this.#fd, this);
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		return error;
	}

	#assertOpen(): void {
		if (this.#closed) throw new Error("Staged writer is closed");
		if (this.#error) throw this.#error;
	}

	writeLine(bytes: Uint8Array): void {
		this.#assertOpen();
		if (bytes.byteLength > STAGED_WRITER_LINE_MAX_BYTES)
			throw new RangeError("Staged line exceeds the bounded maximum");
		try {
			for (const chunk of [bytes, newlineBuffer]) {
				let written = 0;
				while (written < chunk.byteLength) {
					const count = fs.writeSync(this.#fd, chunk, written, chunk.byteLength - written);
					if (count === 0) throw new Error("Short write");
					written += count;
				}
				this.#outputHash.update(chunk);
				this.#outputBytes += chunk.byteLength;
			}
			this.#lineCount++;
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	seekToLine(ordinal: number): void {
		this.#assertOpen();
		this.#findLine(ordinal);
	}

	patchLine(ordinal: number, bytes: Uint8Array): void {
		this.#assertOpen();
		const existing = this.#findLine(ordinal);
		const lineLength = bytes.byteLength + 1;
		const prior = this.#pendingPatches.get(ordinal);
		if (prior) {
			const nextPatchBytes = this.#pendingPatchBytes - prior.byteLength + bytes.byteLength;
			if (nextPatchBytes > STAGED_WRITER_PATCH_LIMIT_BYTES) {
				this.#error = new Error("staged_overlay_capacity_exceeded");
				throw this.#error;
			}
			this.#pendingPatches.set(ordinal, Buffer.from(bytes));
			this.#pendingPatchBytes = nextPatchBytes;
			return;
		}
		if (lineLength === existing.length) {
			try {
				this.#patchInPlace(ordinal, Buffer.from(bytes));
			} catch (err) {
				throw this.#recordError(err);
			}
			return;
		}
		if (
			this.#pendingPatches.size >= STAGED_WRITER_PATCH_MAX_COUNT ||
			this.#pendingPatchBytes + bytes.byteLength > STAGED_WRITER_PATCH_LIMIT_BYTES
		) {
			this.#error = new Error("staged_overlay_capacity_exceeded");
			throw this.#error;
		}
		this.#pendingPatches.set(ordinal, Buffer.from(bytes));
		this.#pendingPatchBytes += bytes.byteLength;
	}

	/** Derive the patched digest only from verified input and the requested edit. */
	#patchInPlace(ordinal: number, patch: Buffer): void {
		const original = createHash("sha256");
		const patched = createHash("sha256");
		// The earlier length probe is not authority for the byte range. Locate the
		// requested line in the very same chunks checked against the writer digest.
		let line = 0;
		let offset = 0;
		const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
		let position = 0;
		while (position < this.#outputBytes) {
			const count = fs.readSync(this.#fd, chunk, 0, Math.min(chunk.length, this.#outputBytes - position), position);
			if (!count) throw new Error("staged_source_content_changed");
			const part = chunk.subarray(0, count);
			original.update(part);
			let cursor = 0;
			while (line <= ordinal) {
				const newline = part.indexOf(0x0a, cursor);
				if (newline === -1) break;
				if (line === ordinal) {
					if (position + newline - offset !== patch.length) throw new Error("staged_source_content_changed");
				} else {
					offset = position + newline + 1;
				}
				line++;
				cursor = newline + 1;
			}
			if (line >= ordinal) {
				const start = Math.max(offset, position);
				const end = Math.min(offset + patch.length, position + count);
				if (end > start) patch.copy(part, start - position, start - offset, end - offset);
			}
			patched.update(part);
			position += count;
		}
		if (line <= ordinal || original.digest("hex") !== this.#outputHash.digest("hex"))
			throw new Error("staged_source_content_changed");
		if (fs.writeSync(this.#fd, patch, 0, patch.length, offset) !== patch.length) throw new Error("Short write");
		this.#outputHash = patched;
	}

	#findLine(ordinal: number): { offset: number; length: number } {
		if (ordinal < 0 || ordinal >= this.#lineCount) throw new RangeError("Line ordinal is not staged");
		const fd = this.#fd;
		const writerIdentity = fs.fstatSync(fd, { bigint: true });
		const readerIdentity = fs.lstatSync(this.#stagingPath, { bigint: true });
		if (writerIdentity.dev !== readerIdentity.dev || writerIdentity.ino !== readerIdentity.ino)
			throw new Error("staged_source_identity_changed");
		const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
		let offset = 0;
		let lineStart = 0;
		let current = 0;
		for (;;) {
			const count = fs.readSync(fd, chunk, 0, chunk.byteLength, offset);
			if (count === 0) break;
			for (let index = 0; index < count; index++) {
				if (chunk[index] !== 0x0a) continue;
				const lineEnd = offset + index + 1;
				if (current === ordinal) return { offset: lineStart, length: lineEnd - lineStart };
				current++;
				lineStart = lineEnd;
			}
			offset += count;
		}
		throw new RangeError("Line ordinal is not staged");
	}

	flush(): void {
		this.#assertOpen();
		// writeSync already handed the bytes to the kernel; nothing is buffered here.
	}

	fsync(): void {
		this.#assertOpen();
		try {
			fs.fsyncSync(this.#fd);
			secureOwnerOnlyFileDescriptor(this.#stagingPath, this.#fd, "verify", this.#securityContext);
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	closeSync(): void {
		if (this.#closed) {
			if (this.#error) throw this.#error;
			return;
		}
		try {
			if (this.#error) throw this.#error;
			secureOwnerOnlyFileDescriptor(this.#stagingPath, this.#fd, "verify", this.#securityContext);
			const stat = fs.fstatSync(this.#fd, { bigint: true });
			if (!stat.isFile()) throw new Error("staged_descriptor_not_regular");
			if (Number(stat.size) !== this.#outputBytes) throw new Error("staged_size_changed");
			this.#pinnedDescriptor = {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs,
			};
			this.#pinnedSha256 = this.#outputHash.digest("hex");
		} catch (err) {
			this.#recordError(err);
		}
		// Once close is dispatched, the OS can recycle the descriptor even on failure.
		this.#closed = true;
		writerRegistry.unregister(this);
		try {
			fs.closeSync(this.#fd);
		} catch (error) {
			this.#error = this.#error ? new AggregateError([this.#error, error], this.#error.message) : toError(error);
		}
		if (this.#error) throw this.#error;
	}

	getPublicationIdentity(): SessionStorageFileIdentity | undefined {
		const identity = this.#publishedIdentity;
		return identity && { ...identity };
	}

	getConfirmedPublicationIdentity(): SessionStorageFileIdentity | undefined {
		const identity = this.#confirmedPublicationIdentity;
		return identity && { ...identity };
	}

	publishNoReplace(): void {
		if (this.#published) throw new Error("Staged writer already published");
		if (!this.#closed) throw new Error("Staged writer must be closed before publication");
		if (this.#error) throw this.#error;
		const dir = path.dirname(this.#destinationPath);
		const pinnedForCleanup = this.#pinnedDescriptor;
		let publicationOutcome: StagedPublicationOutcome = "not_published";
		let materialized: MaterializedStagedCopy | undefined;
		let stagedDescriptor: PinnedStagedDescriptor | undefined;
		let linkPublished = false;
		let evidence: SessionStorageFileIdentity | undefined;
		let failure: Error | undefined;
		try {
			if (!this.#pinnedDescriptor) throw new Error("staged_publish_identity_unavailable");
			let sourceInfo: MaterializedStagedCopy;
			if (this.#pendingPatches.size > 0) {
				materialized = this.#materializePatchedCopy();
				sourceInfo = materialized;
			} else {
				sourceInfo = this.#pinnedSource();
			}
			stagedDescriptor = sourceInfo.descriptor;
			if (this.#hashVerifiedStagedFile(sourceInfo.path, stagedDescriptor) !== sourceInfo.sha256)
				throw new Error("staged_source_content_changed");
			publicationOutcome = "unknown";
			let outcome = classifyNativePublishOutcome(
				nativeSessionStorage().renameNoReplacePath(sourceInfo.path, this.#destinationPath),
			);
			if (renameFlagsUnsupported(outcome)) {
				// Keep publicationOutcome unknown until the link itself returns a verified result.
				outcome = classifyNativePublishOutcome(
					nativeSessionStorage().linkNoReplacePath(sourceInfo.path, this.#destinationPath),
				);
				linkPublished = outcome.ok;
			}
			if (!outcome.ok) {
				if (mayCleanCurrentStaging(outcome)) publicationOutcome = "not_published";
				throw new Error(`staged_publish_rejected:${outcome.reason}`);
			}
			const confirmedEvidence: SessionStorageFileIdentity = {
				...stagedDescriptor,
				sha256: sourceInfo.sha256,
			};
			this.#confirmedPublicationIdentity = confirmedEvidence;
			const named = fs.lstatSync(this.#destinationPath, { bigint: true });
			if (
				!named.isFile() ||
				named.isSymbolicLink() ||
				named.dev !== sourceInfo.descriptor.dev ||
				named.ino !== sourceInfo.descriptor.ino
			)
				throw new Error("destination_identity_changed");
			if (linkPublished) unlinkOwnedStagedSync(sourceInfo.path, sourceInfo.descriptor);
			fsyncDirectorySync(dir);
			if (this.#hashVerifiedStagedFile(this.#destinationPath, stagedDescriptor) !== sourceInfo.sha256)
				throw new Error("destination_content_changed");
			evidence = confirmedEvidence;
		} catch (error) {
			failure = toError(error);
		}
		try {
			// Never remove the publish source after an uncertain native attempt.
			if (materialized) {
				if (stagedDescriptor && publicationOutcome === "not_published")
					unlinkOwnedStagedSync(materialized.path, stagedDescriptor);
				if (pinnedForCleanup) unlinkOwnedStagedSync(this.#stagingPath, pinnedForCleanup);
			} else if (stagedDescriptor && publicationOutcome === "not_published") {
				unlinkOwnedStagedSync(this.#stagingPath, stagedDescriptor);
			}
		} catch (cleanupError) {
			failure = failure ? new AggregateError([failure, cleanupError], failure.message) : toError(cleanupError);
		}
		if (failure || !evidence) {
			this.#error = markStagedPublicationFailure(
				failure ?? new Error("staged_publish_identity_unavailable"),
				publicationOutcome,
			);
			throw this.#error;
		}
		this.#publishedIdentity = evidence;
		this.#published = true;
	}

	retargetPublishedDestinationSync(previousDestinationPath: string, nextDestinationPath: string): boolean {
		if (this.#destinationPath !== previousDestinationPath) return false;
		if (!this.#published && !this.#confirmedPublicationIdentity) return false;
		this.#destinationPath = nextDestinationPath;
		return true;
	}

	unlinkPublishedExactSync(expectedSha256: string): boolean {
		const identity = this.#publishedIdentity ?? this.#confirmedPublicationIdentity;
		if (!identity || identity.sha256 !== expectedSha256) return false;
		let named: fs.BigIntStats;
		try {
			named = fs.lstatSync(this.#destinationPath, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) return true;
			throw toError(error);
		}
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			named.dev !== identity.dev ||
			named.ino !== identity.ino ||
			(identity.nlink !== undefined && named.nlink !== identity.nlink) ||
			Number(named.size) !== identity.size ||
			named.mtimeNs !== identity.mtimeNs
		)
			return false;
		const removed = nativeExactUnlink(this.#destinationPath, {
			dev: identity.dev,
			ino: identity.ino,
			size: BigInt(identity.size),
			mtimeNs: identity.mtimeNs,
			sha256: expectedSha256,
			quarantineName: `.gjc-fork-${process.pid}-${crypto.randomUUID()}`,
		});
		if (removed.ok) return true;
		if (
			removed.code === "cleanup_pending" &&
			(removed.detachedPath ??
				removed.retainedSuccessorPath ??
				removed.retainedPlaceholderPath ??
				removed.retainedUnknownPath) !== undefined
		)
			return true;
		if (
			removed.code === "identity_mismatch" ||
			removed.code === "reparse_point" ||
			removed.code === "not_regular_file"
		)
			return false;
		throw new Error(removed.code ?? "fork_transcript_cleanup_failed");
	}

	#pinnedSource(): MaterializedStagedCopy {
		const descriptor = this.#pinnedDescriptor;
		const sha256 = this.#pinnedSha256;
		if (!descriptor || !sha256) throw new Error("staged_publish_identity_unavailable");
		return { path: this.#stagingPath, descriptor, sha256 };
	}

	#hashVerifiedStagedFile(pathname: string, expected: PinnedStagedDescriptor): string {
		let fd: number | undefined;
		try {
			fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
			const before = fs.fstatSync(fd, { bigint: true });
			assertStagedSource(before, expected);
			const hash = createHash("sha256");
			const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
			let total = 0;
			for (;;) {
				const count = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
				if (count === 0) break;
				total += count;
				hash.update(chunk.subarray(0, count));
			}
			const after = fs.fstatSync(fd, { bigint: true });
			const named = fs.lstatSync(pathname, { bigint: true });
			if (total !== expected.size) throw new Error("staged_source_identity_changed");
			assertStagedSource(after, expected);
			assertStagedSource(named, expected);
			return hash.digest("hex");
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	}

	/** Second bounded streaming pass: materialize staged lines with pending patches applied. */
	#materializePatchedCopy(): MaterializedStagedCopy {
		const dir = path.dirname(this.#stagingPath);
		const copyPath = path.join(dir, `.${path.basename(this.#destinationPath)}.${randomUUID()}.staged-final`);
		let copyFd: number | undefined;
		let sourceFd: number | undefined;
		let copyIdentity: { dev: bigint; ino: bigint } | undefined;
		const sourceHash = createHash("sha256");
		const copyHash = createHash("sha256");
		let copyBytes = 0;
		try {
			copyFd = fs.openSync(
				copyPath,
				fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
				0o600,
			);
			secureOwnerOnlyFileDescriptor(copyPath, copyFd, "apply", this.#securityContext);
			const created = fs.fstatSync(copyFd, { bigint: true });
			copyIdentity = { dev: created.dev, ino: created.ino };
			sourceFd = fs.openSync(
				this.#stagingPath,
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0),
			);
			const sourceStat = fs.fstatSync(sourceFd, { bigint: true });
			const expected = this.#pinnedDescriptor;
			if (!expected) throw new Error("staged_publish_identity_unavailable");
			assertStagedSource(sourceStat, expected);
			let ordinal = 0;
			let carry = Buffer.alloc(0);
			const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
			for (;;) {
				const count = fs.readSync(sourceFd, chunk, 0, chunk.byteLength, null);
				if (count === 0) break;
				sourceHash.update(chunk.subarray(0, count));
				const combined =
					carry.byteLength === 0 ? chunk.subarray(0, count) : Buffer.concat([carry, chunk.subarray(0, count)]);
				let lineStart = 0;
				for (;;) {
					const newline = combined.indexOf(0x0a, lineStart);
					if (newline === -1) break;
					const line = this.#pendingPatches.get(ordinal) ?? combined.subarray(lineStart, newline);
					this.#writeCopyLine(copyFd, line);
					copyHash.update(line);
					copyHash.update(newlineBuffer);
					copyBytes += line.byteLength + newlineBuffer.byteLength;
					ordinal++;
					lineStart = newline + 1;
				}
				carry = Buffer.from(combined.subarray(lineStart));
			}
			if (sourceHash.digest("hex") !== this.#pinnedSha256) throw new Error("staged_source_content_changed");
			if (carry.byteLength > 0) throw new Error("staged_file_malformed_tail");
			assertStagedSource(fs.fstatSync(sourceFd, { bigint: true }), expected);
			assertStagedSource(fs.lstatSync(this.#stagingPath, { bigint: true }), expected);
			fs.fsyncSync(copyFd);
			const copied = fs.fstatSync(copyFd, { bigint: true });
			if (!copied.isFile() || Number(copied.size) !== copyBytes) throw new Error("staged_copy_size_changed");
			return {
				path: copyPath,
				descriptor: {
					dev: copied.dev,
					ino: copied.ino,
					nlink: copied.nlink,
					size: Number(copied.size),
					mtimeNs: copied.mtimeNs,
				},
				sha256: copyHash.digest("hex"),
			};
		} catch (error) {
			if (copyIdentity) unlinkOwnedStagedSync(copyPath, copyIdentity);
			throw this.#recordError(error);
		} finally {
			if (sourceFd !== undefined) fs.closeSync(sourceFd);
			if (copyFd !== undefined) fs.closeSync(copyFd);
		}
	}

	#writeCopyLine(fd: number, line: Uint8Array): void {
		let written = 0;
		while (written < line.byteLength) {
			const count = fs.writeSync(fd, line, written, line.byteLength - written);
			if (count === 0) throw new Error("Short write");
			written += count;
		}
		let nlWritten = 0;
		while (nlWritten < newlineBuffer.byteLength) {
			const count = fs.writeSync(fd, newlineBuffer, nlWritten, newlineBuffer.byteLength - nlWritten);
			if (count === 0) throw new Error("Short write");
			nlWritten += count;
		}
	}
}

type SessionStorageLockOwner = {
	pid: number;
	incarnation?: string;
	token: string;
};

type SessionStorageLockOwnerProbe =
	| { kind: "absent" }
	| { kind: "live"; incarnation?: string }
	| { kind: "unverifiable" };

function probeSessionStorageLockOwner(pid: number): SessionStorageLockOwnerProbe {
	try {
		const owner = nativeSessionStorage().Process.fromPid(pid) as { incarnation?: unknown } | null;
		if (!owner) return { kind: "absent" };
		return {
			kind: "live",
			...(typeof owner.incarnation === "string" && owner.incarnation.length > 0
				? { incarnation: owner.incarnation }
				: {}),
		};
	} catch {
		return { kind: "unverifiable" };
	}
}

function parseSessionStorageLockOwner(bytes: Buffer): SessionStorageLockOwner | undefined {
	const text = bytes.toString("utf8").trim();
	try {
		const value = JSON.parse(text) as Partial<SessionStorageLockOwner>;
		if (
			!Number.isSafeInteger(value.pid) ||
			(value.pid ?? 0) <= 0 ||
			typeof value.token !== "string" ||
			value.token.length === 0 ||
			(value.incarnation !== undefined && (typeof value.incarnation !== "string" || value.incarnation.length === 0))
		)
			return undefined;
		return value as SessionStorageLockOwner;
	} catch {
		const legacy = /^(\d+):(.+)$/.exec(text);
		if (!legacy) return undefined;
		const pid = Number.parseInt(legacy[1]!, 10);
		if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
		return { pid, token: legacy[2]! };
	}
}

const APPEND_LOCK_ENTRY =
	/^gjc-[a-f0-9]{64}\.append-lock(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.owner\.tmp)?$/;

function exactRemoveSessionStorageLockPathResult(
	lockPath: string,
	expected: fs.BigIntStats,
	sha256: string,
	allowHardLink = false,
): native.NativeExactUnlinkResult {
	try {
		const parent = fs.lstatSync(path.dirname(lockPath), { bigint: true });
		if (!parent.isDirectory() || parent.isSymbolicLink()) return { ok: false, code: "parent_mismatch" };
		let reclaimLock = false;
		if (
			process.platform !== "win32" &&
			!allowHardLink &&
			expected.nlink === 1n &&
			APPEND_LOCK_ENTRY.test(path.basename(lockPath))
		) {
			try {
				reclaimLock =
					path.dirname(lockPath) ===
					path.join(canonicalPathSync(getTrustedHomeDir()), ".gjc", "runtime", "append-locks");
			} catch {
				// Home resolution is optional for cleanup, never for deciding lock ownership.
			}
		}
		return nativeSessionStorage().exactUnlink(lockPath, {
			reclaimLock,
			dev: expected.dev,
			ino: expected.ino,
			nlink: expected.nlink,
			parentDev: parent.dev,
			parentIno: parent.ino,
			size: expected.size,
			mtimeNs: expected.mtimeNs,
			sha256,
			quarantineName: `${path.basename(lockPath)}.reap-${randomUUID()}`,
			allowHardLink,
		});
	} catch {
		return { ok: false, code: "native_failure" };
	}
}

function exactRemoveSessionStorageLockPath(
	lockPath: string,
	expected: fs.BigIntStats,
	sha256: string,
	allowHardLink = false,
): boolean {
	const result = exactRemoveSessionStorageLockPathResult(lockPath, expected, sha256, allowHardLink);
	return (
		result.ok ||
		(result.code === "cleanup_pending" &&
			result.payloadDurable === true &&
			!result.retainedSuccessorPath &&
			!result.retainedUnknownPath &&
			(!result.retainedPlaceholderPath || path.resolve(result.retainedPlaceholderPath) !== path.resolve(lockPath)))
	);
}

function exactRemoveOwnedSessionStorageLockPath(
	lockPath: string,
	expected: Pick<fs.BigIntStats, "dev" | "ino">,
): boolean {
	let fd: number | undefined;
	try {
		fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		const current = fs.fstatSync(fd, { bigint: true });
		if (
			!current.isFile() ||
			current.dev !== expected.dev ||
			current.ino !== expected.ino ||
			current.nlink < 1n ||
			current.nlink > 2n ||
			current.size > 4096n
		)
			return false;
		const bytes = Buffer.allocUnsafe(Number(current.size));
		let offset = 0;
		while (offset < bytes.byteLength) {
			const read = fs.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
			if (read === 0) return false;
			offset += read;
		}
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		fs.closeSync(fd);
		fd = undefined;
		return exactRemoveSessionStorageLockPath(lockPath, current, sha256);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function reclaimStaleSessionStorageLockSync(lockPath: string): boolean {
	let fd: number | undefined;
	let expected: fs.BigIntStats | undefined;
	let owner: SessionStorageLockOwner | undefined;
	let sha256: string | undefined;
	try {
		fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		expected = fs.fstatSync(fd, { bigint: true });
		if (
			!expected.isFile() ||
			expected.nlink < 1n ||
			expected.nlink > 2n ||
			expected.size <= 0n ||
			expected.size > 4096n
		)
			return false;
		const bytes = Buffer.allocUnsafe(Number(expected.size));
		let offset = 0;
		while (offset < bytes.byteLength) {
			const read = fs.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
			if (read === 0) return false;
			offset += read;
		}
		owner = parseSessionStorageLockOwner(bytes);
		sha256 = createHash("sha256").update(bytes).digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	if (!owner || !expected || !sha256) return false;
	const probe = probeSessionStorageLockOwner(owner.pid);
	const stale =
		probe.kind === "absent" ||
		(probe.kind === "live" &&
			owner.incarnation !== undefined &&
			probe.incarnation !== undefined &&
			probe.incarnation !== owner.incarnation);
	if (!stale) return false;
	let lockExpected = expected;
	const stagedPath = expected.nlink === 2n ? `${lockPath}.${owner.token}.owner.tmp` : undefined;
	if (stagedPath) {
		try {
			const staged = fs.lstatSync(stagedPath, { bigint: true });
			if (staged.dev !== expected.dev || staged.ino !== expected.ino || staged.isSymbolicLink()) return false;
			unlinkOwnedStagedSync(stagedPath, expected);
			if (fs.existsSync(stagedPath)) return false;
			lockExpected = fs.lstatSync(lockPath, { bigint: true });
			if (
				lockExpected.dev !== expected.dev ||
				lockExpected.ino !== expected.ino ||
				lockExpected.nlink !== 1n ||
				lockExpected.size !== expected.size ||
				lockExpected.mtimeNs !== expected.mtimeNs ||
				lockExpected.isSymbolicLink()
			)
				return false;
		} catch {
			return false;
		}
	}
	return exactRemoveSessionStorageLockPath(lockPath, lockExpected, sha256);
}

export class FileSessionStorage extends FileSessionReader implements SessionStorage {
	#stagedWriters = new Set<WeakRef<FileStagedStreamingWriter>>();

	acquireTranscriptPublicationLockSync(file: string): SessionStorageExclusiveLock {
		const lock = acquireTranscriptAppendLockSync(this, file);
		if (!lock) throw new Error("Transcript publication lock is unavailable");
		return lock;
	}

	acquireExclusiveLockSync(
		lockPath: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	): SessionStorageExclusiveLock | undefined {
		const dir = path.dirname(lockPath);
		this.ensureDirSync(dir);
		for (let attempt = 0; attempt < 2; attempt++) {
			const token = randomUUID();
			const stagedPath = `${lockPath}.${token}.owner.tmp`;
			let fd: number | undefined;
			let stagedIdentity: fs.BigIntStats | undefined;
			let ownerDigest: string | undefined;
			let published = false;
			try {
				fd = fs.openSync(
					stagedPath,
					fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
					0o600,
				);
				secureOwnerOnlyFileDescriptor(stagedPath, fd, "apply", options?.securityContext);
				stagedIdentity = fs.fstatSync(fd, { bigint: true });
				const probe = probeSessionStorageLockOwner(process.pid);
				const owner: SessionStorageLockOwner = {
					pid: process.pid,
					...(probe.kind === "live" && probe.incarnation ? { incarnation: probe.incarnation } : {}),
					token,
				};
				const bytes = Buffer.from(`${JSON.stringify(owner)}\n`, "utf8");
				ownerDigest = createHash("sha256").update(bytes).digest("hex");
				let offset = 0;
				while (offset < bytes.byteLength) {
					const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
					if (written === 0) throw new Error("Short write");
					offset += written;
				}
				fs.fsyncSync(fd);
				secureOwnerOnlyFileDescriptor(stagedPath, fd, "verify", options?.securityContext);
				stagedIdentity = fs.fstatSync(fd, { bigint: true });
				let outcome = classifyNativePublishOutcome(
					nativeSessionStorage().renameNoReplacePath(stagedPath, lockPath),
				);
				let linkPublished = false;
				if (renameFlagsUnsupported(outcome)) {
					outcome = classifyNativePublishOutcome(nativeSessionStorage().linkNoReplacePath(stagedPath, lockPath));
					linkPublished = outcome.ok;
				}
				if (!outcome.ok) {
					fs.closeSync(fd);
					fd = undefined;
					exactRemoveSessionStorageLockPath(stagedPath, stagedIdentity, ownerDigest);
					if (outcome.reason === "destination_exists") {
						if (attempt === 0 && reclaimStaleSessionStorageLockSync(lockPath)) continue;
						return undefined;
					}
					throw new Error(`exclusive_lock_publish_rejected:${outcome.reason}`);
				}
				published = true;
				fs.closeSync(fd);
				fd = undefined;
				if (linkPublished) {
					const stagedNamed = fs.lstatSync(stagedPath, { bigint: true });
					if (
						stagedNamed.dev !== stagedIdentity.dev ||
						stagedNamed.ino !== stagedIdentity.ino ||
						stagedNamed.isSymbolicLink()
					)
						throw new Error("exclusive_lock_staging_identity_changed");
					unlinkOwnedStagedSync(stagedPath, stagedIdentity);
					if (fs.existsSync(stagedPath)) throw new Error("exclusive_lock_staging_cleanup_failed");
				}
				const publishedFd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
				let expected: fs.BigIntStats;
				try {
					secureOwnerOnlyFileDescriptor(lockPath, publishedFd, "verify", options?.securityContext);
					expected = fs.fstatSync(publishedFd, { bigint: true });
					if (
						!expected.isFile() ||
						expected.isSymbolicLink() ||
						expected.dev !== stagedIdentity.dev ||
						expected.ino !== stagedIdentity.ino ||
						expected.nlink !== 1n ||
						expected.size !== BigInt(bytes.byteLength)
					)
						throw new Error("exclusive_lock_identity_changed");
					const installed = Buffer.allocUnsafe(bytes.byteLength);
					let readOffset = 0;
					while (readOffset < installed.byteLength) {
						const read = fs.readSync(
							publishedFd,
							installed,
							readOffset,
							installed.byteLength - readOffset,
							readOffset,
						);
						if (read === 0) throw new Error("exclusive_lock_short_read");
						readOffset += read;
					}
					if (createHash("sha256").update(installed).digest("hex") !== ownerDigest)
						throw new Error("exclusive_lock_content_changed");
				} finally {
					fs.closeSync(publishedFd);
				}
				fsyncDirectorySync(dir);
				let released = false;
				return {
					releaseSync: () => {
						if (released) return;
						const removal = exactRemoveSessionStorageLockPathResult(lockPath, expected, ownerDigest!);
						if (!removal.ok) {
							if (
								removal.code === "cleanup_pending" &&
								removal.payloadDurable === true &&
								!removal.retainedSuccessorPath &&
								!removal.retainedUnknownPath &&
								(!removal.retainedPlaceholderPath ||
									path.resolve(removal.retainedPlaceholderPath) !== path.resolve(lockPath))
							) {
								released = true;
								return;
							}
							try {
								const current = fs.lstatSync(lockPath, { bigint: true });
								if (current.dev === expected.dev && current.ino === expected.ino) {
									// The inode matches, but exactRemove refused — either the
									// content changed (replacement reused the inode) or cleanup
									// genuinely failed on the original. Re-verify the content
									// digest to distinguish: a replacement whose sha256 no longer
									// matches is not ours and must not be unlinked.
									let fd: number | undefined;
									try {
										fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
										const bytes = Buffer.allocUnsafe(Number(current.size));
										let offset = 0;
										while (offset < bytes.byteLength) {
											const read = fs.readSync(fd, bytes, offset, bytes.byteLength - offset, offset);
											if (read === 0) break;
											offset += read;
										}
										const currentDigest = createHash("sha256")
											.update(bytes.subarray(0, offset))
											.digest("hex");
										if (currentDigest === ownerDigest!) throw new Error("exclusive_lock_release_failed");
									} finally {
										if (fd !== undefined) fs.closeSync(fd);
									}
								}
							} catch (error) {
								if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
							}
						}
						released = true;
					},
				};
			} catch (error) {
				if (fd !== undefined) fs.closeSync(fd);
				if (published && stagedIdentity && ownerDigest) {
					try {
						const named = fs.lstatSync(lockPath, { bigint: true });
						if (named.dev === stagedIdentity.dev && named.ino === stagedIdentity.ino)
							exactRemoveSessionStorageLockPath(lockPath, named, ownerDigest);
					} catch {
						// The published name is absent or belongs to another owner.
					}
				}
				if (stagedIdentity && ownerDigest) {
					try {
						const named = fs.lstatSync(stagedPath, { bigint: true });
						if (named.dev === stagedIdentity.dev && named.ino === stagedIdentity.ino)
							exactRemoveOwnedSessionStorageLockPath(stagedPath, stagedIdentity);
					} catch {
						// The staged name was consumed or removed.
					}
				}
				throw error;
			}
		}
		return undefined;
	}
	ensureDirSync(dir: string): void {
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	}

	writeTextSync(fpath: string, content: string): void {
		this.ensureDirSync(path.dirname(fpath));
		// New fork and branch transcripts are created here.
		writeExplicitOwnerOnlyTextSync(fpath, content);
	}

	listFilesSync(dir: string, pattern: string): string[] {
		try {
			return Array.from(new Bun.Glob(pattern).scanSync({ cwd: dir, dot: pattern.startsWith(".") })).map(name =>
				path.join(dir, name),
			);
		} catch {
			return [];
		}
	}
	async listFilesByMtime(dir: string, pattern: string): Promise<Array<{ path: string; mtimeMs: number }>> {
		const nativeBindings = nativeSessionStorage();
		const result = await nativeBindings.glob({
			path: dir,
			pattern,
			fileType: nativeBindings.FileType.File,
			recursive: false,
			hidden: false,
			gitignore: false,
			sortByMtime: true,
		});
		return result.matches.map(match => ({
			path: path.join(dir, match.path),
			mtimeMs: match.mtime ?? 0,
		}));
	}

	listFilesStrictSync(dir: string, pattern: string): string[] {
		// Strict: never suppress scan/root errors. Authorization inventory depends on
		// a complete enumeration; a swallowed error here would grant partial authority.
		return Array.from(new Bun.Glob(pattern).scanSync(dir)).map(name => path.join(dir, name));
	}

	async writeText(path: string, content: string): Promise<void> {
		await Bun.write(path, content, { createPath: true });
	}

	async rename(path: string, nextPath: string): Promise<void> {
		try {
			await fs.promises.rename(path, nextPath);
		} catch (err) {
			throw toError(err);
		}
	}

	renameSync(path: string, nextPath: string): void {
		try {
			fs.renameSync(path, nextPath);
		} catch (err) {
			throw toError(err);
		}
	}

	replaceExactSync(
		sourcePath: string,
		destinationPath: string,
		expected: SessionStorageExactReplacementExpectation,
	): boolean {
		const dir = path.dirname(destinationPath);
		const parent = fs.statSync(dir, { bigint: true });
		let fd: number | undefined;
		try {
			fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
			const before = fs.fstatSync(fd, { bigint: true });
			if (!before.isFile()) return false;
			const hash = createHash("sha256");
			const chunk = Buffer.alloc(STAGED_WRITER_COPY_CHUNK_BYTES);
			for (;;) {
				const count = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
				if (count === 0) break;
				hash.update(chunk.subarray(0, count));
			}
			const after = fs.fstatSync(fd, { bigint: true });
			if (
				before.dev !== after.dev ||
				before.ino !== after.ino ||
				before.nlink !== after.nlink ||
				before.size !== after.size ||
				before.mtimeNs !== after.mtimeNs
			)
				return false;
			fs.closeSync(fd);
			fd = undefined;
			const sourceSha256 = hash.digest("hex");
			const outcome = nativeSessionStorage().exactReplacePath(
				sourcePath,
				destinationPath,
				{
					dev: before.dev,
					ino: before.ino,
					nlink: before.nlink,
					parentDev: parent.dev,
					parentIno: parent.ino,
					size: before.size,
					mtimeNs: before.mtimeNs,
					sha256: sourceSha256,
				},
				{
					dev: expected.stat.dev,
					ino: expected.stat.ino,
					nlink: expected.stat.nlink ?? 1n,
					parentDev: parent.dev,
					parentIno: parent.ino,
					size: BigInt(expected.stat.size),
					mtimeNs: expected.stat.mtimeNs,
					sha256: expected.sha256,
				},
			);
			if (!outcome.ok && outcome.code === "destination_busy")
				throw new SessionStorageExactReplacementBusyError(destinationPath);
			if (outcome.ok) {
				try {
					fsyncDirectorySync(dir);
				} catch (error) {
					const published = verifyPublishedExactReplacement(destinationPath, before, sourceSha256);
					if (!published) throw error;
					throw new SessionStorageExactReplacementCommittedError(
						outcome.code ?? "durability_failed",
						destinationPath,
						published,
						sourceSha256,
						outcome,
						{ cause: error },
					);
				}
				return true;
			}
			const published = verifyPublishedExactReplacement(destinationPath, before, sourceSha256);
			if (!published) return false;
			let durabilityError: unknown;
			try {
				fsyncDirectorySync(dir);
			} catch (error) {
				durabilityError = error;
			}
			// A post-exchange identity mismatch with a detached path means the old
			// destination inode changed (for example an uncoordinated append landed on
			// it); keep that evidence visible instead of treating it as a clean success.
			const detachedPredecessorChanged = outcome.code === "identity_mismatch" && outcome.detachedPath !== undefined;
			if (durabilityError !== undefined || detachedPredecessorChanged)
				throw new SessionStorageExactReplacementCommittedError(
					outcome.code ?? "durability_failed",
					destinationPath,
					published,
					sourceSha256,
					outcome,
					durabilityError === undefined ? undefined : { cause: durabilityError },
				);
			return true;
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	}

	unlink(path: string): Promise<void> {
		return fs.promises.unlink(path);
	}

	unlinkSync(path: string): void {
		fs.unlinkSync(path);
	}

	openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		return new FileSessionStorageWriter(path, options as SessionStorageInternalWriterOpenOptions | undefined);
	}
	openBufferedWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageBufferedWriter {
		return new FileSessionStorageWriter(path, {
			...options,
			bufferSize: options?.bufferSize ?? SESSION_STORAGE_BUFFERED_WRITER_DEFAULT_BYTES,
		}) as SessionStorageBufferedWriter;
	}

	openStagedWriter(path: string, options?: SessionStorageWriterOpenOptions): StagedStreamingWriter {
		for (const ref of this.#stagedWriters) {
			if (ref.deref() === undefined) this.#stagedWriters.delete(ref);
		}
		const writer = new FileStagedStreamingWriter(path, options);
		this.#stagedWriters.add(new WeakRef(writer));
		return writer;
	}

	/**
	 * Rebind staged writers this storage opened when their published directory was
	 * atomically renamed, so exact destination cleanup follows the final path even
	 * when an adapter wrapper hides the writer identity getters.
	 */
	retargetStagedWriterDestinationSync(previousPath: string, nextPath: string): boolean {
		let retargeted = false;
		for (const ref of this.#stagedWriters) {
			const writer = ref.deref();
			if (!writer) {
				this.#stagedWriters.delete(ref);
				continue;
			}
			if (writer.retargetPublishedDestinationSync(previousPath, nextPath)) retargeted = true;
		}
		return retargeted;
	}

	/**
	 * Delete a session and sibling artifacts in an operator-selected explicit directory.
	 * Default managed roots use deleteSessionVerified and never call this path.
	 */
	async deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		try {
			await this.unlink(sessionPath);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		for (const candidate of this.listFilesSync(path.dirname(sessionPath), `${path.basename(sessionPath)}.spill.*`)) {
			if (candidate.startsWith(`${sessionPath}.spill.`) && isDerivedSessionMemoryFile(candidate, sessionPath)) {
				try {
					await this.unlink(candidate);
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
		}
		const artifactsDir = sessionPath.slice(0, -6);
		try {
			await fs.promises.rm(artifactsDir, { recursive: true, force: true });
		} catch (err) {
			const error = toError(err);
			throw new Error(
				`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
				{
					cause: error,
				},
			);
		}
	}
	/** Capture parent, artifact tree and spill identities before any transcript mutation. */
	async captureSessionDerivedArtifacts(
		transcriptPath: string,
		expectedTranscriptIdentity?: SessionDerivedTranscriptIdentity,
	): Promise<SessionDerivedArtifactsAuthorization> {
		const resolved = path.resolve(transcriptPath);
		if (!resolved.endsWith(".jsonl"))
			throw new SessionDeleteVerificationError("containment", "Transcript path is not a .jsonl file");
		const directory = path.dirname(resolved);
		let parentStat: fs.BigIntStats;
		try {
			parentStat = fs.lstatSync(directory, { bigint: true });
		} catch (error) {
			throw new SessionDeleteVerificationError("stat", "Transcript parent could not be inspected", {
				cause: toError(error),
			});
		}
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory())
			throw new SessionDeleteVerificationError("artifacts", "Transcript parent is not a directory");
		const transcriptIdentity = captureLiveTranscriptIdentity(resolved, expectedTranscriptIdentity);
		const artifactsDir = resolved.slice(0, -6);
		let stat: fs.BigIntStats | undefined;
		try {
			stat = fs.lstatSync(artifactsDir, { bigint: true });
		} catch (error) {
			if (!isEnoent(error))
				throw new SessionDeleteVerificationError("artifacts", "Artifact directory could not be inspected", {
					cause: toError(error),
				});
		}
		let artifacts: SessionDerivedArtifactsAuthorization["artifacts"];
		if (stat) {
			if (stat.isSymbolicLink() || !stat.isDirectory())
				throw new SessionDeleteVerificationError("artifacts", "Artifact path exists but is not a directory");
			const artifactDev = canonicalDeviceId(stat.dev);
			const tree = snapshotDirectoryTree(artifactsDir);
			if (tree.rootDev !== artifactDev.toString() || tree.rootIno !== String(stat.ino))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Artifact directory identity changed while snapshotting",
				);
			artifacts = {
				identity: {
					dev: artifactDev,
					ino: stat.ino,
					nlink: stat.nlink,
					size: Number(stat.size),
					mtimeNs: stat.mtimeNs,
					sha256: "",
				},
				tree,
			};
		}
		const transcriptBase = path.basename(resolved);
		const isSpill = deletionPrefixMatcher(`${transcriptBase}.spill.`);
		let listed: string[];
		try {
			// Unlike transcript inventory, capture must see non-files and hidden names.
			// Match literally, even when the transcript name contains glob syntax.
			listed = fs
				.readdirSync(directory)
				.filter(isSpill)
				.map(name => path.join(directory, name));
		} catch (error) {
			throw new SessionDeleteVerificationError("stat", "Derived artifact listing failed", {
				cause: toError(error),
			});
		}
		const reserved = new Set<string>([resolved, artifactsDir]);
		const allocatePlannedQuarantinePath = (): string => {
			for (;;) {
				const candidate = path.join(directory, `.gjc-delete-spill-${randomUUID()}`);
				if (reserved.has(candidate) || derivedPathPresent(candidate)) continue;
				reserved.add(candidate);
				return candidate;
			}
		};
		const spillFiles: SessionDerivedFileAuthorization[] = [];
		for (const candidate of [...listed].sort()) {
			const resolvedCandidate = path.resolve(candidate);
			if (path.dirname(resolvedCandidate) !== directory)
				throw new SessionDeleteVerificationError(
					"containment",
					"Derived artifact listing escaped the transcript parent",
				);
			// Prefer the transcript spelling for a real alias entry, but authorize the
			// listed path directly when the directory only contains that spelling.
			const aliasRequested = resolved + resolvedCandidate.slice(resolved.length);
			const requested =
				aliasRequested !== resolvedCandidate && derivedPathPresent(aliasRequested)
					? aliasRequested
					: resolvedCandidate;
			if (!isDerivedSessionMemoryFile(requested, transcriptBase)) continue;
			// Windows directories can be case-sensitive. A folded match is only a
			// candidate until its transcript spelling names the same live file.
			const ownerPath = resolvedCandidate.slice(0, resolved.length);
			if (ownerPath !== resolved) {
				let owner: fs.BigIntStats;
				try {
					owner = fs.lstatSync(ownerPath, { bigint: true });
				} catch (error) {
					if (isEnoent(error)) continue;
					throw new SessionDeleteVerificationError("stat", "Spill owner could not be inspected", {
						cause: toError(error),
					});
				}
				if (
					!owner.isFile() ||
					canonicalDeviceId(owner.dev) !== canonicalDeviceId(transcriptIdentity.dev) ||
					owner.ino !== transcriptIdentity.ino
				)
					continue;
			}
			const identity = captureSpillAlias(resolvedCandidate, requested);
			if (!identity) continue;
			const plannedQuarantinePath = allocatePlannedQuarantinePath();
			reserved.add(requested);
			spillFiles.push({ path: requested, identity, plannedQuarantinePath });
		}
		let parentAfter: fs.BigIntStats;
		try {
			parentAfter = fs.lstatSync(directory, { bigint: true });
		} catch (error) {
			throw new SessionDeleteVerificationError("stat", "Transcript parent could not be revalidated", {
				cause: toError(error),
			});
		}
		if (
			canonicalDeviceId(parentAfter.dev) !== canonicalDeviceId(parentStat.dev) ||
			parentAfter.ino !== parentStat.ino
		)
			throw new SessionDeleteVerificationError("stat", "Transcript parent changed during authorization");
		assertLiveTranscriptUnchanged(resolved, transcriptIdentity);
		return issueDerivedArtifactsAuthorization({
			transcriptPath: resolved,
			parentIdentity: { dev: canonicalDeviceId(parentStat.dev), ino: parentStat.ino },
			...(artifacts ? { artifacts } : {}),
			spillFiles,
		});
	}

	/**
	 * Remove only derived spill files authorized before transcript deletion, using exact
	 * identities. Every candidate is validated before any mutation. Native interruption
	 * evidence and planned quarantine paths are preserved so an explicit retry can
	 * consume them.
	 */
	async deleteSessionDerivedArtifacts(
		transcriptPath: string,
		authorization: SessionDerivedArtifactsAuthorization,
		priorEvidence?: SessionDerivedSpillCleanupEvidence,
	): Promise<SessionDerivedArtifactsCleanupResult> {
		return this.#cleanupDerivedFiles(transcriptPath, authorization, priorEvidence);
	}

	#cleanupDerivedFiles(
		transcriptPath: string,
		authorization: SessionDerivedArtifactsAuthorization,
		priorEvidence?: SessionDerivedSpillCleanupEvidence,
	): SessionDerivedArtifactsCleanupResult {
		const retained = journaledAuthorizations.has(authorization);
		const resolved = path.resolve(transcriptPath);
		const directory = path.dirname(resolved);
		const caseInsensitiveSpillPaths = process.platform === "win32";
		let activeSpill: SessionDerivedFileAuthorization | undefined;
		let priorEvidenceResolved = priorEvidence === undefined;
		let priorEvidenceSpill: SessionDerivedFileAuthorization | undefined;
		const completedSpillReceipts = new Map<string, SessionDerivedCompletedSpill>();
		const completedSpillReceiptList = (): SessionDerivedCompletedSpill[] => {
			const receipts: SessionDerivedCompletedSpill[] = [];
			for (const spill of authorization.spillFiles) {
				const receipt = completedSpillReceipts.get(spill.path);
				if (receipt) receipts.push(receipt);
			}
			return receipts;
		};
		const recordCompletedSpill = (spill: SessionDerivedFileAuthorization): void => {
			const receipt = Object.freeze({
				spillPath: spill.path,
				plannedQuarantinePath: spill.plannedQuarantinePath,
			});
			completedSpillOwners.set(receipt, {
				owner: authorization,
				parent: { ...authorization.parentIdentity },
				identity: { ...spill.identity },
				transcript: authorization.transcriptPath,
			});
			completedSpillReceipts.set(spill.path, receipt);
		};
		const buildPending = (
			error: SessionDeleteVerificationError,
			spill?: SessionDerivedFileAuthorization,
			nativeEvidence: SessionDerivedSpillCleanupEvidence = {},
		): SessionDerivedArtifactsCleanupResult => {
			const priorClean = cleanDerivedSpillEvidence(priorEvidence);
			const { completedSpills: priorCompleted, ...priorFields } = priorClean;
			// Prior native evidence is independent of the currently active spill: an
			// early containment, parent, or transcript failure must not discard it or
			// rebind it to an unrelated spill.
			const preserveUnresolvedPrior = !priorEvidenceResolved && Object.keys(priorFields).length > 0;
			const sameSpill =
				spill !== undefined && priorEvidenceSpill !== undefined && priorEvidenceSpill.path === spill.path;
			const fields: SessionDerivedSpillCleanupEvidence = preserveUnresolvedPrior
				? priorFields
				: {
						...(sameSpill ? priorFields : {}),
						...(spill ? { spillPath: spill.path, plannedQuarantinePath: spill.plannedQuarantinePath } : {}),
						...nativeEvidence,
					};
			const completedSpills = priorEvidenceResolved ? completedSpillReceiptList() : priorCompleted;
			return {
				kind: "pending",
				error,
				...fields,
				...(completedSpills && completedSpills.length > 0 ? { completedSpills } : {}),
			};
		};
		const assertTranscriptAbsent = (): void => {
			try {
				fs.lstatSync(authorization.transcriptPath);
			} catch (error) {
				if (isEnoent(error)) return;
				throw new SessionDeleteVerificationError("stat", "Transcript path could not be revalidated", {
					cause: toError(error),
				});
			}
			throw new SessionDeleteVerificationError(
				"identity",
				"Transcript path became occupied during derived-artifact cleanup",
			);
		};
		try {
			if (!issuedDerivedAuthorizations.has(authorization))
				throw new SessionDeleteVerificationError(
					"containment",
					"Derived artifact authorization was not issued by capture",
				);
			if (!resolved.endsWith(".jsonl"))
				throw new SessionDeleteVerificationError("containment", "Transcript path is not a .jsonl file");
			if (authorization.transcriptPath !== resolved)
				throw new SessionDeleteVerificationError(
					"containment",
					"Derived artifact authorization is bound to another transcript path",
				);
			let parentStat: fs.BigIntStats;
			try {
				parentStat = fs.lstatSync(directory, { bigint: true });
			} catch (error) {
				throw new SessionDeleteVerificationError("stat", "Exact transcript deletion rejected: parent_mismatch", {
					cause: toError(error),
				});
			}
			if (
				parentStat.isSymbolicLink() ||
				!parentStat.isDirectory() ||
				canonicalDeviceId(parentStat.dev) !== authorization.parentIdentity.dev ||
				parentStat.ino !== authorization.parentIdentity.ino
			)
				throw new SessionDeleteVerificationError("stat", "Exact transcript deletion rejected: parent_mismatch");
			assertTranscriptAbsent();
			const artifactsDir = resolved.slice(0, -6);
			const allDerivedPaths = new Set<string>([resolved, artifactsDir]);
			const registerDerivedPath = (pathname: string): void => {
				if (allDerivedPaths.has(pathname))
					throw new SessionDeleteVerificationError(
						"containment",
						"Derived artifact authorization contains duplicate paths",
					);
				allDerivedPaths.add(pathname);
			};
			const spillPrefix = `${resolved}.spill.`;
			for (const spill of authorization.spillFiles) {
				activeSpill = spill;
				if (
					spill.path !== path.resolve(spill.path) ||
					path.dirname(spill.path) !== directory ||
					!spillNamespaceStartsWith(spill.path, spillPrefix, caseInsensitiveSpillPaths) ||
					!isDerivedSessionMemoryFile(spill.path, resolved, {
						caseInsensitive: caseInsensitiveSpillPaths,
					})
				)
					throw new SessionDeleteVerificationError(
						"containment",
						"Authorized derived spill path is outside the transcript spill namespace",
					);
				registerDerivedPath(spill.path);
				const planned = spill.plannedQuarantinePath;
				if (
					planned !== path.resolve(planned) ||
					path.dirname(planned) !== directory ||
					!path.basename(planned).startsWith(".gjc-delete-spill-") ||
					planned === spill.path
				)
					throw new SessionDeleteVerificationError("containment", "Authorized spill quarantine path is invalid");
				registerDerivedPath(planned);
				registerDerivedPath(`${planned}.recovery`);
				registerDerivedPath(`${planned}.placeholder`);
			}
			type RemovalPlan = {
				path: string;
				identity: SessionDerivedFileIdentity;
				quarantineName: string;
			};
			type SpillPlan = {
				spill: SessionDerivedFileAuthorization;
				payloadRemoval?: RemovalPlan;
			};
			if (priorEvidence) {
				activeSpill = undefined;
				if (priorEvidence.spillPath !== undefined)
					priorEvidenceSpill = authorization.spillFiles.find(spill => spill.path === priorEvidence.spillPath);
				else if (priorEvidence.plannedQuarantinePath !== undefined)
					priorEvidenceSpill = authorization.spillFiles.find(
						spill => spill.plannedQuarantinePath === priorEvidence.plannedQuarantinePath,
					);
				if (
					(priorEvidence.spillPath !== undefined || priorEvidence.plannedQuarantinePath !== undefined) &&
					!priorEvidenceSpill
				)
					throw new SessionDeleteVerificationError(
						"containment",
						"Derived cleanup evidence does not match an authorized spill",
					);
				if (priorEvidenceSpill) {
					activeSpill = priorEvidenceSpill;
					if (
						priorEvidence.plannedQuarantinePath !== undefined &&
						priorEvidence.plannedQuarantinePath !== priorEvidenceSpill.plannedQuarantinePath
					)
						throw new SessionDeleteVerificationError(
							"containment",
							"Derived cleanup evidence quarantine path does not match authorization",
						);
				}
				if (priorEvidence.completedSpills !== undefined) {
					if (!Array.isArray(priorEvidence.completedSpills))
						throw new SessionDeleteVerificationError(
							"containment",
							"Derived cleanup completion receipts are invalid",
						);
					for (const receipt of priorEvidence.completedSpills) {
						if (
							!receipt ||
							typeof receipt.spillPath !== "string" ||
							typeof receipt.plannedQuarantinePath !== "string"
						)
							throw new SessionDeleteVerificationError(
								"containment",
								"Derived cleanup completion receipts are invalid",
							);
						const matched = authorization.spillFiles.find(
							spill =>
								spill.path === receipt.spillPath &&
								spill.plannedQuarantinePath === receipt.plannedQuarantinePath,
						);
						const proof = completedSpillOwners.get(receipt);
						if (
							!matched ||
							proof?.owner !== authorization ||
							proof.transcript !== authorization.transcriptPath ||
							proof.parent.dev !== authorization.parentIdentity.dev ||
							proof.parent.ino !== authorization.parentIdentity.ino ||
							!sameDerivedFileIdentity(proof.identity, matched.identity)
						)
							throw new SessionDeleteVerificationError(
								"containment",
								"Derived completion receipt does not match an authorized spill",
							);
						recordCompletedSpill(matched);
					}
				}
				for (const retainedPath of [priorEvidence.retainedSuccessorPath, priorEvidence.retainedUnknownPath]) {
					if (retainedPath === undefined || !derivedPathPresent(retainedPath)) continue;
					// A failed post-truncate sync can leave the planned generation
					// unclassified. Reprove only that exact, already-empty object.
					if (
						retained &&
						retainedPath !== priorEvidence.retainedSuccessorPath &&
						priorEvidenceSpill?.plannedQuarantinePath === retainedPath
					) {
						reproveRetainedPayload(retainedPath, priorEvidenceSpill.identity, authorization.parentIdentity);
						continue;
					}
					throw new SessionDeleteVerificationError("identity", "Native retained cleanup evidence remains");
				}
				if (
					priorEvidence.detachedPath !== undefined &&
					!allDerivedPaths.has(priorEvidence.detachedPath) &&
					derivedPathPresent(priorEvidence.detachedPath)
				)
					throw new SessionDeleteVerificationError("identity", "Native detached cleanup evidence remains");
				if (
					priorEvidence.retainedPlaceholderPath !== undefined &&
					derivedPathPresent(priorEvidence.retainedPlaceholderPath)
				)
					// A retained placeholder pathname plus its current inode does not prove
					// native creation. Preserve it for explicit resolution instead of
					// granting any deletion authority from the generic name.
					throw new SessionDeleteVerificationError("identity", "Native retained placeholder evidence remains");
				priorEvidenceResolved = true;
			}
			const plans: SpillPlan[] = [];
			for (const spill of authorization.spillFiles) {
				activeSpill = spill;
				const planned = spill.plannedQuarantinePath;
				const recovery = `${planned}.recovery`;
				const placeholderPath = `${planned}.placeholder`;
				const observed0 = captureRegularFileIdentity(spill.path);
				const observed1 = captureRegularFileIdentity(planned);
				const observed2 = captureRegularFileIdentity(recovery);
				const observed3 = captureRegularFileIdentity(placeholderPath);
				const state0 = classifyDerivedFile(observed0, spill.identity);
				const state1 = classifyDerivedFile(observed1, spill.identity, true);
				const state2 = classifyDerivedFile(observed2, spill.identity, true);
				const state3 = classifyDerivedFile(observed3, spill.identity);
				const labeledStates: Array<[string, DerivedFileState | undefined]> = [
					["original", state0],
					["planned quarantine", state1],
					["recovery", state2],
					["placeholder quarantine", state3],
				];
				for (const [label, state] of labeledStates) {
					if (state === "unknown_empty")
						throw new SessionDeleteVerificationError(
							"identity",
							`Derived artifact ${label} empty replacement is not a proven native placeholder`,
						);
				}
				if (state0 === "scrubbed" || state3 === "payload" || state3 === "scrubbed")
					throw new SessionDeleteVerificationError("identity", "Derived artifact identity_mismatch");
				const payloads: Array<{ index: 0 | 1 | 2; path: string; identity: SessionDerivedFileIdentity }> = [];
				if (state0 === "payload" && observed0) payloads.push({ index: 0, path: spill.path, identity: observed0 });
				if (state1 === "payload" && observed1) payloads.push({ index: 1, path: planned, identity: observed1 });
				if (state2 === "payload" && observed2) payloads.push({ index: 2, path: recovery, identity: observed2 });
				if (payloads.length > 1)
					throw new SessionDeleteVerificationError("identity", "Derived artifact identity_mismatch");
				const payload = payloads[0];
				const completedReceipt = completedSpillReceipts.has(spill.path);
				if (completedReceipt && payloads.length > 0)
					throw new SessionDeleteVerificationError("identity", "Completed derived spill path was reoccupied");
				let payloadRemoval: RemovalPlan | undefined;
				if (payload?.index === 0) {
					if (state1 !== undefined || state2 !== undefined || state3 !== undefined)
						throw new SessionDeleteVerificationError(
							"identity",
							"Derived artifact state conflicts with intact authorization",
						);
					payloadRemoval = {
						path: spill.path,
						identity: payload.identity,
						quarantineName: path.basename(planned),
					};
				} else if (payload?.index === 1) {
					if (state0 !== undefined || state2 !== undefined || state3 !== undefined)
						throw new SessionDeleteVerificationError(
							"identity",
							"Derived artifact state conflicts with detached authorization",
						);
					payloadRemoval = {
						path: planned,
						identity: payload.identity,
						quarantineName: path.basename(recovery),
					};
				} else if (payload?.index === 2) {
					if (state0 !== undefined || state1 !== undefined || state3 !== undefined)
						throw new SessionDeleteVerificationError(
							"identity",
							"Derived artifact state conflicts with detached authorization",
						);
					payloadRemoval = {
						path: recovery,
						identity: payload.identity,
						quarantineName: path.basename(planned),
					};
				}
				if (!payload) {
					if (state0 !== undefined || state3 !== undefined)
						throw new SessionDeleteVerificationError("identity", "Derived artifact identity_mismatch");
					if (state1 !== undefined && state2 !== undefined)
						throw new SessionDeleteVerificationError(
							"identity",
							"Derived artifact state conflicts with completion evidence",
						);
					if (state1 === "scrubbed" || state2 === "scrubbed") {
						const scrubbed = state1 === "scrubbed" ? planned : recovery;
						if (retained) reproveRetainedPayload(scrubbed, spill.identity, authorization.parentIdentity);
						else
							reproveDerivedScrubbedDurability(
								scrubbed,
								spill.identity,
								directory,
								authorization.parentIdentity,
							);
						recordCompletedSpill(spill);
					} else if (completedReceipt) {
						// A successful deletion observed in an earlier invocation can leave
						// no filesystem residue on Windows; the per-spill receipt distinguishes
						// that outcome from unexplained absence.
						recordCompletedSpill(spill);
					} else {
						throw new SessionDeleteVerificationError("stat", "Derived artifact completion evidence is missing");
					}
				}
				plans.push({ spill, ...(payloadRemoval ? { payloadRemoval } : {}) });
			}
			for (const plan of plans) {
				activeSpill = plan.spill;
				if (plan.payloadRemoval) {
					const payload = plan.payloadRemoval;
					assertTranscriptAbsent();
					const unlink = retained ? retainedUnlink : nativeExactUnlink;
					const deletion = unlink(payload.path, {
						dev: payload.identity.dev,
						ino: payload.identity.ino,
						nlink: payload.identity.nlink,
						size: BigInt(payload.identity.size),
						mtimeNs: payload.identity.mtimeNs,
						ctimeNs: payload.identity.ctimeNs,
						parentDev: authorization.parentIdentity.dev,
						parentIno: authorization.parentIdentity.ino,
						sha256: payload.identity.sha256,
						quarantineName:
							retained && payload.path !== plan.spill.path
								? path.basename(payload.path)
								: payload.quarantineName,
					});
					if (!derivedDeletionTerminal(deletion))
						return buildPending(derivedSpillFailure(deletion), plan.spill, nativeExactUnlinkEvidence(deletion));
					recordCompletedSpill(plan.spill);
				}
			}
			assertTranscriptAbsent();
			return { kind: "cleaned" };
		} catch (error) {
			const verification =
				error instanceof SessionDeleteVerificationError
					? error
					: new SessionDeleteVerificationError("artifacts", "Derived artifact cleanup failed", {
							cause: toError(error),
						});
			return buildPending(verification, activeSpill);
		}
	}
	/**
	 * Remove a transcript's derived artifacts and spill sidecars without touching the transcript
	 * pathname. When the transcript is absent, a concurrent opener may publish a replacement there;
	 * this leaves that transcript and its holder untouched.
	 */
	async deleteSessionArtifacts(
		sessionPath: string,
		expectedSessionId: string,
		forkIdentity?: SessionStorageFileIdentity,
	): Promise<void> {
		this.#artifactSibling(sessionPath);
		if (!expectedSessionId) throw new SessionDeleteVerificationError("identity", "Missing session id");
		// Serialize with managed publication of a fresh transcript at the same canonical path.
		// The lock is held through every removal and the removals stay synchronous, so no opener
		// can publish between the absence checks and the cleanup effects.
		if (!fs.lstatSync(path.dirname(sessionPath), { throwIfNoEntry: false })) {
			if (forkIdentity) throw new SessionDeleteVerificationError("identity", "Missing fork deletion directory");
			return;
		}
		const lock = acquireTranscriptAppendLockSync(this, sessionPath);
		if (!lock) throw new SessionDeleteVerificationError("artifacts", "Artifact cleanup lock is unavailable");
		try {
			if (fs.lstatSync(sessionPath, { throwIfNoEntry: false })) {
				if (forkIdentity)
					throw new SessionDeleteVerificationError("identity", "Fork transcript changed before cleanup");
				return;
			}
			const parent = this.#directoryIdentity(path.dirname(sessionPath));
			this.#runExplicitDeletion(sessionPath, expectedSessionId, parent, undefined, forkIdentity);
		} finally {
			lock.releaseSync();
		}
	}
	/**
	 * Resume only an already recorded explicit deletion plan for an absent transcript.
	 * A missing plan is accepted only when no residual derived payload remains; the
	 * resume never captures, seals, or retires a new generation.
	 */
	async resumeMissingExplicitSessionDeletion(sessionPath: string, expectedSessionId: string): Promise<void> {
		this.#artifactSibling(sessionPath);
		if (!expectedSessionId) throw new SessionDeleteVerificationError("identity", "Missing session id");
		const directory = path.dirname(sessionPath);
		const directoryStat = fs.lstatSync(directory, { throwIfNoEntry: false });
		if (!directoryStat) {
			this.#assertMissingSessionEmpty(sessionPath, "Explicit session cleanup is pending");
			return;
		}
		const pending = new SessionDeleteVerificationError("artifacts", "Explicit session cleanup is pending");
		if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw pending;
		const lock = acquireTranscriptAppendLockSync(this, sessionPath);
		if (!lock) throw pending;
		try {
			if (fs.lstatSync(sessionPath, { throwIfNoEntry: false }))
				throw new SessionDeleteVerificationError("identity", "Explicit transcript path is occupied");
			const parent = this.#directoryIdentity(directory);
			if (this.#runExplicitDeletion(sessionPath, expectedSessionId, parent, undefined, undefined, true)) return;
			this.#assertMissingSessionPayloadsUnderLock(
				sessionPath,
				directory,
				this.#artifactSibling(sessionPath),
				pending,
			);
		} finally {
			lock.releaseSync();
		}
	}
	/** A staged successor can own artifacts before its final transcript becomes visible. */
	assertUnstagedArtifacts(tree: NativeDirectoryTreeSnapshot | undefined, sessionPath?: string): void {
		if (!tree) return;
		let emptyStaging = false;
		for (const entry of tree.entries) {
			const parts = entry.relativePath.toLowerCase().split(/[\\/]/);
			const staging = parts.indexOf(SESSION_STAGING_DIRNAME);
			if (staging < 0) continue;
			if (staging !== parts.length - 1 || entry.kind !== "directory" || !sessionPath)
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Staged artifact ownership requires explicit cleanup",
				);
			emptyStaging = true;
		}
		if (!emptyStaging || !sessionPath) return;
		// Artifact publication retires its attempt before the transcript moves. A
		// retired empty directory is permanent residue, but a successor can still
		// hold a staged transcript in the parent. Refuse unless every staged
		// transcript is provably bound to another artifact root.
		const stagingDir = path.join(path.dirname(sessionPath), SESSION_STAGING_DIRNAME);
		const stat = fs.lstatSync(stagingDir, { throwIfNoEntry: false });
		if (!stat) return;
		if (!stat.isDirectory())
			throw new SessionDeleteVerificationError("artifacts", "Staged artifact ownership requires explicit cleanup");
		for (const name of fs.readdirSync(stagingDir)) {
			if (!this.#stagedAttemptBelongsToOtherRoot(name, sessionPath))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Staged artifact ownership requires explicit cleanup",
				);
		}
	}
	/** True only when a staged transcript attempt is bound to a sibling artifact root. */
	#stagedAttemptBelongsToOtherRoot(name: string, sessionPath: string): boolean {
		// Callers may choose attempt IDs, so two roots can hold the same name. Only a
		// generated UUID identifies one attempt.
		const match = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jsonl$/.exec(name);
		if (!match) return false;
		const attemptId = match[1]!;
		const parent = path.dirname(sessionPath);
		const ownRootName = path.basename(sessionPath).slice(0, -6);
		const ownAttempt = path.join(parent, ownRootName, SESSION_STAGING_DIRNAME, attemptId);
		if (fs.lstatSync(ownAttempt, { throwIfNoEntry: false })) return false;
		for (const siblingName of fs.readdirSync(parent)) {
			if (siblingName === SESSION_STAGING_DIRNAME || siblingName === ownRootName) continue;
			const sibling = path.join(parent, siblingName);
			const siblingStat = fs.lstatSync(sibling, { throwIfNoEntry: false });
			if (!siblingStat?.isDirectory()) continue;
			const attemptStat = fs.lstatSync(path.join(sibling, SESSION_STAGING_DIRNAME, attemptId), {
				throwIfNoEntry: false,
			});
			if (attemptStat?.isDirectory()) return true;
		}
		return false;
	}
	/** Missing managed names confer no cleanup authority. A catalog-only removal
	 * can finish without a journal only if no payload remains to be removed. */
	assertMissingManagedSessionEmpty(sessionPath: string): void {
		this.#assertMissingSessionEmpty(sessionPath, "Managed session cleanup is pending");
	}
	#assertMissingSessionEmpty(sessionPath: string, message: string): void {
		const root = this.#artifactSibling(sessionPath);
		const directory = path.dirname(sessionPath);
		const pending = new SessionDeleteVerificationError("artifacts", message);
		// There is no append lock identity once the entire project directory has
		// gone. Never interpret a dangling symlink or inaccessible path as absent.
		let ancestor = directory;
		for (;;) {
			const stat = fs.lstatSync(ancestor, { throwIfNoEntry: false });
			if (stat) {
				if (!stat.isDirectory() || stat.isSymbolicLink()) throw pending;
				if (ancestor !== directory) return;
				break;
			}
			const parent = path.dirname(ancestor);
			if (parent === ancestor) throw pending;
			ancestor = parent;
		}
		const lock = acquireTranscriptAppendLockSync(this, sessionPath);
		if (!lock) throw pending;
		try {
			this.#assertMissingSessionPayloadsUnderLock(sessionPath, directory, root, pending);
		} finally {
			lock.releaseSync();
		}
	}
	#assertMissingSessionPayloadsUnderLock(
		sessionPath: string,
		directory: string,
		root: string,
		pending: SessionDeleteVerificationError,
	): void {
		if (derivedPathPresent(sessionPath)) throw pending;
		const isSpill = deletionPrefixMatcher(`${path.basename(sessionPath)}.spill.`);
		const isQuarantine = deletionPrefixMatcher(".gjc-delete-");
		for (const name of fs.readdirSync(directory)) {
			if (isSpill(name)) throw pending;
			if (!isQuarantine(name)) continue;
			const entry = fs.lstatSync(path.join(directory, name), { bigint: true });
			// A zero-length default stream alone says nothing about NTFS named streams.
			if (
				!entry.isFile() ||
				entry.size !== 0n ||
				(process.platform === "win32" &&
					!nativeSessionStorage().windowsPayloadAbsentExpected(
						path.join(directory, name),
						entry.dev,
						entry.ino,
						false,
					))
			)
				throw pending;
		}
		for (const candidate of [root, `${root}.removing`]) {
			if (!derivedPathPresent(candidate)) continue;
			if (!fs.lstatSync(candidate).isDirectory()) throw pending;
			const result = nativeDirectoryTreeApi().snapshotDirectoryTree(candidate);
			if (!result.ok || !result.snapshot) throw pending;
			if (
				result.snapshot.entries.some(
					entry =>
						entry.kind !== "directory" ||
						(process.platform === "win32" &&
							!nativeSessionStorage().windowsPayloadAbsentExpected(
								path.join(candidate, entry.relativePath),
								BigInt(entry.dev),
								BigInt(entry.ino),
								true,
							)),
				)
			)
				throw pending;
		}
	}
	#artifactSibling(sessionPath: string): string {
		const name = path.basename(sessionPath);
		const sibling = name.slice(0, -6);
		if (
			!name.endsWith(".jsonl") ||
			!sibling ||
			path.dirname(sessionPath).toLowerCase().split(path.sep).includes(SESSION_STAGING_DIRNAME) ||
			sibling.toLowerCase() === SESSION_STAGING_DIRNAME ||
			sibling === "." ||
			sibling === ".." ||
			sessionPath !== path.resolve(sessionPath)
		)
			throw new SessionDeleteVerificationError("containment", "Expected an absolute .jsonl transcript path");
		return path.join(path.dirname(sessionPath), sibling);
	}
	// The caller holds the canonical append lock. Never await while the lock is held.
	#runExplicitDeletion(
		sessionPath: string,
		sessionId: string,
		parent: { dev: bigint; ino: bigint },
		live?: { identity: SessionDerivedFileIdentity; authorization: SessionDerivedArtifactsAuthorization },
		forkIdentity?: SessionStorageFileIdentity,
		requireExistingPlan = false,
	): boolean {
		const root = this.#artifactSibling(sessionPath);
		const journal = prepareRuntimeLockDirectory("explicit-deletions");
		// A different home (or a lost private journal) must never recapture
		// replacements. This marker can only deny cleanup, never authorize it.
		const directory = path.dirname(sessionPath);
		const pathMarker = `.gjc-retired-${createHash("sha256").update(foldedTranscriptName(sessionPath)).digest("hex")}`;
		const marker = path.join(directory, `${pathMarker}-${createHash("sha256").update(sessionId).digest("hex")}`);
		const sealRetirement = (): void => {
			assertRuntimeLockDirectoryUnchanged(journal.directories);
			const fd = fs.openSync(marker, "wx", 0o600);
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			fsyncVerifiedParentDirectorySync(directory, parent);
		};
		const capture = (): ExplicitDeletePlan => {
			let tree = live?.authorization.artifacts?.tree;
			const spills: SessionDerivedFileAuthorization[] = [];
			// A live transcript has a separately verified header and file identity. A
			// missing transcript cannot prove a new ID, so any retirement here blocks it.
			// Older path-only markers cannot distinguish IDs and remain fail-closed.
			if (derivedPathPresent(path.join(directory, pathMarker)) || derivedPathPresent(marker))
				throw new SessionDeleteVerificationError("identity", "Missing original deletion plan");
			if (!live) {
				const names = fs.readdirSync(directory);
				if (names.some(deletionPrefixMatcher(`${pathMarker}-`)))
					throw new SessionDeleteVerificationError("identity", "Missing original deletion plan");
				if (derivedPathPresent(root)) tree = snapshotDirectoryTree(root);
				this.assertUnstagedArtifacts(tree, sessionPath);
				const prefix = `${path.basename(sessionPath)}.spill.`;
				const isSpill = deletionPrefixMatcher(prefix);
				for (const name of names) {
					if (!isSpill(name)) continue;
					const candidate = path.join(directory, name);
					const requested = path.join(directory, prefix + name.slice(prefix.length));
					if (!isDerivedSessionMemoryFile(requested, sessionPath)) continue;
					const identity = captureSpillAlias(candidate, requested);
					if (!identity) continue;
					spills.push({
						path: requested,
						identity,
						plannedQuarantinePath: path.join(directory, `.gjc-delete-spill-${randomUUID()}`),
					});
				}
			}
			if (tree) assertDirectoryStreamsAbsent(root, tree);
			// Seal after validating all candidates, but before the private plan
			// can become visible. A seal without a plan grants no deletion rights.
			sealRetirement();
			return {
				version: 1,
				path: sessionPath,
				sessionId,
				parent,
				tree,
				spills: live?.authorization.spillFiles ?? spills,
				...(live
					? { transcript: { identity: live.identity, quarantine: `.gjc-delete-${randomUUID()}.jsonl` } }
					: {}),
			};
		};
		return runExplicitDelete(
			journal.path,
			sessionPath,
			sessionId,
			parent,
			capture,
			(plan, replay, progress) => {
				assertRuntimeLockDirectoryUnchanged(journal.directories);
				if (!derivedPathPresent(marker)) {
					if (requireExistingPlan)
						throw new SessionDeleteVerificationError("identity", "Missing original deletion plan");
					sealRetirement();
				} else fsyncVerifiedParentDirectorySync(directory, parent);
				const transcript = plan.transcript;
				if (live && (!transcript || !sameDerivedFileIdentity(live.identity, transcript.identity)))
					throw new SessionDeleteVerificationError(
						"identity",
						"Explicit transcript changed since deletion was authorized",
					);
				let tree = progress.completed ? undefined : plan.tree;
				let removalRoot = root;
				if (tree) {
					if (replay && !derivedPathPresent(root) && !root.endsWith(".removing")) removalRoot = `${root}.removing`;
					const current = snapshotDirectoryTree(removalRoot);
					if (
						current.entries.length !== tree.entries.length ||
						!artifactTreeReplayCompatible(current, tree) ||
						(removalRoot === root &&
							!(replay && root.endsWith(".removing")) &&
							JSON.stringify(current) !== JSON.stringify(tree))
					)
						throw new SessionDeleteVerificationError(
							"artifacts",
							"Explicit artifact tree changed since deletion was authorized",
						);
					assertDirectoryStreamsAbsent(removalRoot, current);
					tree = current;
				}
				if (transcript) {
					validateDerivedSpillIdentity(transcript.identity);
					if (!/^\.gjc-delete-[a-f0-9-]{36}\.jsonl$/.test(transcript.quarantine))
						throw new Error("Invalid transcript quarantine");
					const detached = path.join(path.dirname(sessionPath), transcript.quarantine);
					const payload = live ? sessionPath : detached;
					const identity = captureRegularFileIdentity(payload);
					if (!identity) throw new SessionDeleteVerificationError("stat", "Transcript deletion evidence missing");
					const state = classifyDerivedFile(identity, transcript.identity, !live);
					if (state === "payload") {
						const result = retainedUnlink(payload, {
							...identity,
							size: BigInt(identity.size),
							parentDev: parent.dev,
							parentIno: parent.ino,
							quarantineName: transcript.quarantine,
						});
						if (!result.ok) throw exactUnlinkFailure(result);
					} else if (!live && state === "scrubbed") reproveRetainedPayload(detached, transcript.identity, parent);
					else throw new SessionDeleteVerificationError("identity", "Unverified transcript deletion evidence");
				}
				if (derivedPathPresent(sessionPath))
					throw new SessionDeleteVerificationError("identity", "Transcript republished during cleanup");
				if (tree && process.platform === "win32") {
					scrubExplicitWindowsTree(root, removalRoot, tree, parent);
				} else if (tree) {
					const removal = removeDirectoryTreeExact(removalRoot, tree, parent);
					if (!removal.ok && !transcriptDeletionTerminal(removal))
						throw new SessionDeleteVerificationError(
							"artifacts",
							`Exact artifact removal rejected: ${removal.code}`,
						);
				}
				if (plan.tree && !progress.completed) progress.complete();
				for (const spill of plan.spills) validateDerivedSpillIdentity(spill.identity);
				const authorization = issueDerivedArtifactsAuthorization({
					transcriptPath: sessionPath,
					parentIdentity: parent,
					spillFiles: plan.spills,
				});
				journaledAuthorizations.add(authorization);
				const result = this.#cleanupDerivedFiles(sessionPath, authorization);
				if (result.kind !== "cleaned") throw result.error;
			},
			!!live,
			forkIdentity,
			requireExistingPlan,
		);
	}

	/**
	 * Delete one transcript only when its header still names `expectedSessionId`, binding both the
	 * header check and the unlink to the exact file identity observed. A replacement transcript and
	 * its artifacts are preserved.
	 */
	async deleteSessionWithArtifactsExact(
		sessionPath: string,
		expectedSessionId: string,
		expectedIdentity?: SessionStorageFileIdentity,
	): Promise<void> {
		this.#artifactSibling(sessionPath);
		let snapshot: SessionStorageSnapshot;
		try {
			snapshot = this.readSnapshotSync(sessionPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT") {
				// The snapshot is absent, but a concurrent opener may already have republished a
				// transcript and derived files; acquire the path lock before rechecking absence.
				await this.deleteSessionArtifacts(sessionPath, expectedSessionId, expectedIdentity);
				return;
			}
			throw new SessionDeleteVerificationError(
				code === "ELOOP" || code === "SYMLINK" ? "symlink" : "stat",
				"Transcript could not be opened or read",
				{ cause: toError(err) },
			);
		}
		const header = parseFirstJsonlLine(snapshot.bytes);
		if (!header) throw new SessionDeleteVerificationError("header", "Transcript header is missing or unreadable");
		if (header.type !== "session" || typeof header.id !== "string")
			throw new SessionDeleteVerificationError("header", "Transcript header is not a valid session header");
		if (header.id !== expectedSessionId)
			throw new SessionDeleteVerificationError("identity", "Transcript header id does not match authorization");
		if (snapshot.stat.nlink === undefined || snapshot.stat.nlink !== 1n)
			throw new SessionDeleteVerificationError(
				"identity",
				"Single-link transcript authority is required for exact deletion",
			);
		const digest = createHash("sha256").update(snapshot.bytes).digest("hex");
		if (
			expectedIdentity &&
			(canonicalDeviceId(snapshot.stat.dev) !== canonicalDeviceId(expectedIdentity.dev) ||
				snapshot.stat.ino !== expectedIdentity.ino ||
				snapshot.stat.size !== expectedIdentity.size ||
				snapshot.stat.mtimeNs !== expectedIdentity.mtimeNs ||
				digest !== expectedIdentity.sha256)
		)
			throw new SessionDeleteVerificationError("identity", "Fork transcript changed before cleanup");
		// Capture before taking the synchronous lock; validate both identities again under it.
		const authorization = await this.captureSessionDerivedArtifacts(sessionPath, {
			dev: snapshot.stat.dev,
			ino: snapshot.stat.ino,
			nlink: snapshot.stat.nlink,
			size: snapshot.stat.size,
			mtimeNs: snapshot.stat.mtimeNs,
			sha256: digest,
		});
		this.assertUnstagedArtifacts(authorization.artifacts?.tree, sessionPath);
		const pathLock = acquireTranscriptAppendLockSync(this, sessionPath);
		if (!pathLock) throw new SessionDeleteVerificationError("artifacts", "Exact deletion lock is unavailable");
		try {
			const parentIdentity = this.#directoryIdentity(path.dirname(sessionPath));
			this.#assertPathMatchesSnapshot(sessionPath, snapshot);
			if (
				authorization.parentIdentity.dev !== parentIdentity.dev ||
				authorization.parentIdentity.ino !== parentIdentity.ino
			)
				throw new SessionDeleteVerificationError("identity", "Parent directory identity changed during deletion");
			const identity = captureRegularFileIdentity(sessionPath);
			if (
				!identity ||
				identity.dev !== canonicalDeviceId(snapshot.stat.dev) ||
				identity.ino !== snapshot.stat.ino ||
				identity.size !== snapshot.stat.size ||
				identity.mtimeNs !== snapshot.stat.mtimeNs ||
				identity.sha256 !== digest ||
				!issuedDerivedAuthorizations.has(authorization)
			)
				throw new SessionDeleteVerificationError("identity", "Transcript changed before journal publication");
			this.#runExplicitDeletion(sessionPath, expectedSessionId, parentIdentity, { identity, authorization });
		} finally {
			pathLock.releaseSync();
		}
	}
	/**
	 * Verified hard delete bound to exact identity evidence. Artifact directory first,
	 * revalidate, transcript last. Partial deletion returns typed cleanup_pending
	 * evidence; identity/symlink/containment/header/cwd mismatch throws.
	 */
	captureVerifiedDeleteArtifactsSync(transcriptPath: string): SessionArtifactsDeletionAuthority {
		const artifactsDir = transcriptPath.endsWith(".jsonl") ? transcriptPath.slice(0, -6) : transcriptPath;
		const identity = this.#optionalDirectoryIdentity(artifactsDir);
		if (!identity) return { kind: "absent" };
		return { kind: "present", identity, tree: snapshotDirectoryTree(artifactsDir) };
	}

	verifyVerifiedDeleteArtifactsNamespaceScrubbedSync(
		plannedArtifactsPath: string,
		identity: SessionStorageFileIdentity,
	): boolean {
		const retainedPath = `${plannedArtifactsPath}.removing`;
		try {
			const retainedIdentity = this.#optionalDirectoryIdentity(retainedPath);
			if (!retainedIdentity || retainedIdentity.dev !== identity.dev || retainedIdentity.ino !== identity.ino)
				return false;
			const tree = snapshotDirectoryTree(retainedPath);
			return (
				tree.rootDev === String(identity.dev) &&
				tree.rootIno === String(identity.ino) &&
				tree.entries.every(
					entry =>
						entry.kind === "directory" ||
						(entry.kind === "file" && entry.size === "0" && entry.sha256 === emptyFileSha256),
				)
			);
		} catch {
			return false;
		}
	}

	async deleteSessionVerified(
		target: VerifiedSessionDeleteTarget,
		inspectProtocol?: ManagedGcProtocolScopeInspector,
		verifyTranscriptDeletionAuthority?: () => void,
		isScrubbedNamespace?: (alias: string) => boolean,
	): Promise<VerifiedSessionDeleteResult> {
		const {
			sessionsRoot,
			transcriptPath,
			sessionId,
			cwd,
			transcriptIdentity,
			transcriptParentIdentity,
			expectedArtifactsIdentity,
			artifactsAbsentAtAuthorization,
			expectedArtifactsTree,
			detachedArtifactsPath,
			detachedArtifactsAbsentAtAuthorization,
			retainedArtifactsSuccessorPath,
			retainedArtifactsPlaceholderPath,
			retainedArtifactsUnknownPath,
			detachedTranscriptPath,
			retainedTranscriptSuccessorPath,
			retainedTranscriptPlaceholderPath,
			retainedTranscriptUnknownPath,
			plannedArtifactsPath,
			plannedTranscriptPath,
			artifactsRemoved,
			taskArtifactOwnerStorageContext,
			taskArtifactOwnerDeletionEvidence: ownerEvidenceValue,
			deferTaskArtifactOwnerRetirement,
			taskArtifactOwnerRetirementOutcome: ownerOutcomeValue,
			taskArtifactOwnerTranscriptDeleted: ownerTranscriptDeletedValue,
			taskArtifactOwnerRetired: ownerRetiredValue,
			taskArtifactOwnerRetirementContinuation: ownerContinuationValue,
			taskArtifactOwnerPayloadRetired: ownerPayloadRetiredValue,
			taskArtifactOwnerNamespaceRetained: ownerNamespaceRetainedValue,
		} = target;
		try {
			assertNoReparsePath(sessionsRoot);
			assertNoReparsePath(transcriptPath);
		} catch (err) {
			throw new SessionDeleteVerificationError("symlink", "Sessions root or transcript path is a symlink", {
				cause: toError(err),
			});
		}
		if (!transcriptPath.endsWith(".jsonl")) {
			throw new SessionDeleteVerificationError("containment", "Transcript path is not a .jsonl file");
		}
		if (!pathIsWithin(sessionsRoot, transcriptPath)) {
			throw new SessionDeleteVerificationError("containment", "Transcript is outside the sessions root");
		}
		if (
			taskArtifactOwnerStorageContext &&
			path.resolve(taskArtifactOwnerStorageContext.sessionsRoot) !== path.resolve(sessionsRoot)
		)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_root_mismatch");
		if (
			(ownerTranscriptDeletedValue !== undefined && ownerTranscriptDeletedValue !== true) ||
			(deferTaskArtifactOwnerRetirement !== undefined && deferTaskArtifactOwnerRetirement !== true)
		)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_flag_invalid");
		if (
			!plannedArtifactsPath ||
			!plannedTranscriptPath ||
			path.dirname(plannedArtifactsPath) !== path.dirname(transcriptPath) ||
			path.dirname(plannedTranscriptPath) !== path.dirname(transcriptPath) ||
			!path.basename(plannedArtifactsPath).startsWith(".gjc-delete-") ||
			!path.basename(plannedTranscriptPath).startsWith(".gjc-delete-") ||
			plannedArtifactsPath === plannedTranscriptPath
		) {
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Verified deletion requires caller-persisted quarantine paths",
			);
		}
		const cleanupTranscriptPath = detachedTranscriptPath ?? transcriptPath;
		const hasDetachedTranscript = detachedTranscriptPath !== undefined;
		if (
			detachedTranscriptPath &&
			(path.dirname(detachedTranscriptPath) !== path.dirname(transcriptPath) ||
				!path.basename(detachedTranscriptPath).startsWith(".gjc-delete-") ||
				detachedTranscriptPath === plannedTranscriptPath)
		) {
			throw new SessionDeleteVerificationError(
				"identity",
				"Detached transcript retry requires a fresh quarantine destination",
			);
		}
		if (hasDetachedTranscript && pathPresentNoFollow(transcriptPath, "identity")) {
			throw new SessionDeleteVerificationError(
				"identity",
				"Original transcript pathname became occupied during detached cleanup replay",
			);
		}
		const artifactRemovalRoot = `${plannedArtifactsPath}.removing`;
		if (detachedArtifactsPath === plannedArtifactsPath) {
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Detached artifact retry requires a fresh quarantine destination",
			);
		}
		const retainedArtifactRoot = (input: string): string =>
			input.endsWith(".removing") ? input : `${input}.removing`;
		const assertRetainedArtifactsCompletionEvidence = (): void => {
			// A completed artifact phase without a retained root carries the original
			// identity/tree only as authorization history; there is no root left to bind.
			if (detachedArtifactsPath === undefined) return;
			if (!expectedArtifactsIdentity || !expectedArtifactsTree) {
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Retained artifact evidence is incomplete after durable artifact-phase completion",
				);
			}
			const retainedIdentity = this.#optionalDirectoryIdentity(detachedArtifactsPath);
			if (!retainedIdentity) {
				// Only a fresh actual ENOENT at this final check can satisfy a path that was
				// already observed absent. If it reappeared, validate it normally below.
				if (detachedArtifactsAbsentAtAuthorization === true) return;
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Retained artifact root identity changed before transcript cleanup",
				);
			}
			if (
				retainedIdentity.dev !== expectedArtifactsIdentity.dev ||
				retainedIdentity.ino !== expectedArtifactsIdentity.ino
			)
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Retained artifact root identity changed before transcript cleanup",
				);
			const retainedTree = snapshotDirectoryTree(detachedArtifactsPath);
			if (!retainedTreeDoesNotExpandAuthority(expectedArtifactsTree, retainedTree))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Partial artifact cleanup expanded retained tree authority",
				);
			if (!retainedTreeHasNoPayload(detachedArtifactsPath, retainedTree))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Retained artifact tree still contains payload before transcript cleanup",
				);
		};

		const parentIdentity = this.#directoryIdentity(path.dirname(transcriptPath));
		const suppliedTranscriptParentIdentity = transcriptParentIdentity
			? {
					dev: canonicalDeviceId(transcriptParentIdentity.dev),
					ino: transcriptParentIdentity.ino,
				}
			: undefined;
		if (
			suppliedTranscriptParentIdentity &&
			(parentIdentity.dev !== suppliedTranscriptParentIdentity.dev ||
				parentIdentity.ino !== suppliedTranscriptParentIdentity.ino)
		)
			throw new SessionDeleteVerificationError(
				"identity",
				"Transcript parent identity does not match authorization",
			);
		const authorizedTranscriptParentIdentity = suppliedTranscriptParentIdentity ?? parentIdentity;
		const hasTaskArtifactOwnerAuthority = [
			ownerEvidenceValue,
			taskArtifactOwnerStorageContext,
			ownerOutcomeValue,
			ownerTranscriptDeletedValue,
			deferTaskArtifactOwnerRetirement,
			ownerRetiredValue,
			ownerContinuationValue,
			ownerPayloadRetiredValue,
			ownerNamespaceRetainedValue,
		].some(value => value !== undefined);
		let retainedTranscriptSideAuthorityActive = false;
		if (!hasDetachedTranscript && artifactsRemoved === true && !hasTaskArtifactOwnerAuthority) {
			retainedTranscriptSideAuthorityActive = [
				retainedTranscriptSuccessorPath,
				retainedTranscriptUnknownPath,
				retainedTranscriptPlaceholderPath,
			].some(candidate => candidate !== undefined && probeNativeFileEntry(candidate).kind !== "absent");
		}
		let exchangeRecoveryActive = false;
		let exchangeRecoveryQuarantinePath: string | undefined;
		if (
			!hasDetachedTranscript &&
			artifactsRemoved === true &&
			plannedTranscriptPath !== undefined &&
			!hasTaskArtifactOwnerAuthority &&
			transcriptIdentity.nlink === 1n
		) {
			const canonicalProbe = probeNativeFileEntry(transcriptPath);
			const canonicalHoldsAuthorizedInode =
				canonicalProbe.kind === "file" &&
				canonicalProbe.stat.dev === transcriptIdentity.dev &&
				canonicalProbe.stat.ino === transcriptIdentity.ino;
			const quarantineHoldsAuthorizedInode = (candidate: string): boolean => {
				const probe = probeNativeFileEntry(candidate);
				return (
					probe.kind === "file" &&
					probe.stat.dev === transcriptIdentity.dev &&
					probe.stat.ino === transcriptIdentity.ino &&
					probe.stat.nlink === 1n
				);
			};
			exchangeRecoveryQuarantinePath = [plannedTranscriptPath, `${plannedTranscriptPath}.removing`].find(
				quarantineHoldsAuthorizedInode,
			);
			exchangeRecoveryActive = !canonicalHoldsAuthorizedInode && exchangeRecoveryQuarantinePath !== undefined;
		}
		let initial: { snapshot: SessionStorageSnapshot } | undefined;
		if (ownerTranscriptDeletedValue === true && pathPresentNoFollow(transcriptPath))
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_transcript_deleted_mismatch");
		if (
			!hasDetachedTranscript &&
			ownerTranscriptDeletedValue !== true &&
			!exchangeRecoveryActive &&
			!retainedTranscriptSideAuthorityActive
		) {
			try {
				initial = this.#verifiedReadAndHeader(transcriptPath, sessionId, cwd);
			} catch (error) {
				const absent =
					error instanceof SessionDeleteVerificationError &&
					error.kind === "stat" &&
					(error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
				if (!absent || !detachedArtifactsPath || artifactsRemoved) throw error;
			}
		}
		const ownerTranscript =
			ownerTranscriptDeletedValue === true
				? undefined
				: (initial ??
					(hasDetachedTranscript && pathPresentNoFollow(cleanupTranscriptPath, "stat")
						? this.#verifiedReadAndHeader(cleanupTranscriptPath, sessionId, cwd)
						: undefined));
		let ownerLocator: TaskArtifactOwnerLocator | undefined;
		try {
			ownerLocator = ownerTranscript
				? taskArtifactOwnerLocatorFromTranscriptBytes(ownerTranscript.snapshot.bytes, sessionId)
				: undefined;
		} catch (error) {
			const failure = toError(error);
			if (failure.message.startsWith("task_artifact_owner_")) throw failure;
			throw new SessionDeleteVerificationError("artifacts", `task_artifact_owner_patch_invalid:${failure.message}`, {
				cause: failure,
			});
		}
		const withTaskArtifactOwnerFailure = <T>(operation: () => T): T => {
			try {
				return operation();
			} catch (error) {
				const failure = toError(error);
				if (failure.message.startsWith("task_artifact_owner_")) throw failure;
				throw new SessionDeleteVerificationError(
					"artifacts",
					`task_artifact_owner_cleanup_failed:${failure.message}`,
					{ cause: failure },
				);
			}
		};
		let ownerEvidence = ownerEvidenceValue
			? withTaskArtifactOwnerFailure(() => parseTaskArtifactOwnerDeletionEvidence(ownerEvidenceValue))
			: undefined;
		if (ownerEvidence && ownerEvidence.sessionId !== sessionId)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_session_mismatch");
		if (ownerLocator && ownerEvidence && !util.isDeepStrictEqual(ownerLocator, ownerEvidence.locator)) {
			const verifiedTransition =
				taskArtifactOwnerStorageContext !== undefined &&
				verifiedWindowsOwnerLocatorRebind(
					taskArtifactOwnerStorageContext,
					sessionId,
					transcriptPath,
					ownerLocator,
					ownerEvidence,
				);
			if (!verifiedTransition)
				throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_locator_mismatch");
		}
		if (ownerLocator && !ownerEvidence && taskArtifactOwnerStorageContext)
			ownerEvidence = withTaskArtifactOwnerFailure(() =>
				captureTaskArtifactOwnerDeletionEvidence(taskArtifactOwnerStorageContext, sessionId, ownerLocator),
			);
		if (ownerLocator && !ownerEvidence)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_locator_missing");
		if (ownerEvidence && ownerTranscript && !ownerLocator)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_evidence_not_in_transcript");
		if (ownerEvidence && !taskArtifactOwnerStorageContext)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_context_missing");
		if (ownerLocator && deferTaskArtifactOwnerRetirement && (!ownerEvidence || !taskArtifactOwnerStorageContext))
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_defer_evidence_missing");
		if (ownerTranscriptDeletedValue === true && !ownerEvidence)
			throw new SessionDeleteVerificationError(
				"artifacts",
				"task_artifact_owner_transcript_deleted_evidence_missing",
			);
		let ownerOutcome =
			ownerOutcomeValue !== undefined && ownerEvidence && taskArtifactOwnerStorageContext
				? withTaskArtifactOwnerFailure(() =>
						parseTaskArtifactOwnerRetirementOutcome(
							taskArtifactOwnerStorageContext,
							ownerEvidence!,
							ownerOutcomeValue,
						),
					)
				: undefined;
		if (ownerOutcomeValue !== undefined && !ownerOutcome)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_retirement_outcome_missing");
		if (
			ownerTranscriptDeletedValue === true &&
			ownerOutcome?.kind !== "completed" &&
			ownerOutcome?.kind !== "payload_retired"
		)
			throw new SessionDeleteVerificationError(
				"artifacts",
				"task_artifact_owner_transcript_deleted_outcome_missing",
			);
		if ((ownerContinuationValue !== undefined) !== (ownerOutcome !== undefined && ownerOutcome.kind !== "completed"))
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_retirement_continuation_mismatch");
		if (
			ownerOutcome &&
			ownerOutcome.kind !== "completed" &&
			!util.isDeepStrictEqual(ownerContinuationValue, ownerOutcome.continuation)
		)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_retirement_continuation_mismatch");
		const ownerContinuationRecord =
			ownerOutcome && ownerOutcome.kind !== "completed" ? ownerOutcome.continuation : undefined;
		let ownerContinuation = ownerContinuationRecord
			? withTaskArtifactOwnerFailure(() =>
					verifyTaskArtifactOwnerRetirementContinuation(
						taskArtifactOwnerStorageContext!,
						ownerEvidence!,
						ownerContinuationRecord,
					),
				)
			: undefined;
		const payloadRetired = ownerOutcome?.kind === "payload_retired";
		if (
			(ownerRetiredValue !== undefined && ownerRetiredValue !== true) ||
			(ownerPayloadRetiredValue !== undefined && ownerPayloadRetiredValue !== true) ||
			(ownerNamespaceRetainedValue !== undefined && ownerNamespaceRetainedValue !== true) ||
			(ownerRetiredValue === true) !== (ownerOutcome?.kind === "completed") ||
			(ownerPayloadRetiredValue === true) !== payloadRetired ||
			(ownerNamespaceRetainedValue === true) !== payloadRetired
		)
			throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_retirement_outcome_mismatch");
		if (ownerRetiredValue === true) {
			if (!ownerEvidence || !taskArtifactOwnerStorageContext || !ownerOutcome)
				throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_retired_evidence_missing");
			withTaskArtifactOwnerFailure(() =>
				verifyTaskArtifactOwnerPhysicalRetirement(taskArtifactOwnerStorageContext, ownerEvidence!, ownerOutcome),
			);
		}
		if (
			ownerEvidence &&
			ownerLocator &&
			taskArtifactOwnerStorageContext &&
			!ownerContinuation &&
			!ownerRetiredValue
		) {
			const current = withTaskArtifactOwnerFailure(() =>
				captureTaskArtifactOwnerDeletionEvidence(taskArtifactOwnerStorageContext, sessionId, ownerLocator),
			);
			if (!current || !sameTaskArtifactOwnerDeletionEvidence(current, ownerEvidence))
				throw new SessionDeleteVerificationError("artifacts", "task_artifact_owner_changed_since_capture");
		}
		let ownerRetired = ownerRetiredValue === true;
		let ownerPayloadRetired = ownerPayloadRetiredValue === true;
		let ownerNamespaceRetained = ownerNamespaceRetainedValue === true;
		let ownerTranscriptDeleted = ownerTranscriptDeletedValue === true;
		const ownerSiblingRefusal = async (): Promise<Error | undefined> => {
			// Deferral changes who retires the owner, not the pre-artifact sibling authority boundary.
			if (!ownerEvidence) return undefined;
			if (!taskArtifactOwnerStorageContext)
				return new SessionDeleteVerificationError("artifacts", "task_artifact_owner_context_missing");
			try {
				if (
					await hasSiblingTaskArtifactOwnerTranscript(
						this,
						transcriptPath,
						ownerEvidence.locator,
						taskArtifactOwnerStorageContext,
						inspectProtocol,
						target.legacyArtifactGcFence,
					)
				)
					return new SessionDeleteVerificationError(
						"artifacts",
						"task_artifact_owner_shared_with_sibling_transcript",
					);
				// The sibling scan can discover a detached artifact tree even if it
				// finds no other transcript. Honor that evidence on every pass.
				const reason = artifactsRemoved
					? target.legacyArtifactGcFence?.recheckRemoved(transcriptPath)
					: target.legacyArtifactGcFence?.reason;
				if (reason) return new SessionDeleteVerificationError("artifacts", reason);
				return undefined;
			} catch (error) {
				return new SessionDeleteVerificationError(
					"artifacts",
					`task_artifact_owner_cleanup_failed:${toError(error).message}`,
					{ cause: toError(error) },
				);
			}
		};
		const retireOwnerIfRequired = async (): Promise<Error | undefined> => {
			const refusal = await ownerSiblingRefusal();
			if (refusal) return refusal;
			if (deferTaskArtifactOwnerRetirement || ownerRetired || !ownerEvidence || !taskArtifactOwnerStorageContext)
				return undefined;
			try {
				ownerOutcome = withTaskArtifactOwnerFailure(() =>
					retireTaskArtifactOwner(taskArtifactOwnerStorageContext, ownerEvidence!, ownerContinuation),
				);
				if (ownerOutcome.kind === "completed") {
					ownerRetired = true;
					ownerContinuation = undefined;
					ownerPayloadRetired = false;
					ownerNamespaceRetained = false;
					return undefined;
				}
				ownerContinuation = ownerOutcome.continuation;
				ownerPayloadRetired = ownerOutcome.kind === "payload_retired";
				ownerNamespaceRetained = ownerOutcome.kind === "payload_retired";
				return new SessionDeleteVerificationError(
					"artifacts",
					ownerOutcome.kind === "uncertain"
						? ownerOutcome.reason
						: "task_artifact_owner_namespace_cleanup_pending",
				);
			} catch (error) {
				return new SessionDeleteVerificationError(
					"artifacts",
					`task_artifact_owner_cleanup_failed:${toError(error).message}`,
					{ cause: toError(error) },
				);
			}
		};
		const ownerResultFields = () => ({
			...(ownerEvidence ? { taskArtifactOwnerDeletionEvidence: ownerEvidence } : {}),
			...(ownerOutcome ? { taskArtifactOwnerRetirementOutcome: ownerOutcome } : {}),
			...(ownerTranscriptDeleted ? { taskArtifactOwnerTranscriptDeleted: true as const } : {}),
			...(ownerRetired ? { taskArtifactOwnerRetired: true as const } : {}),
			...(ownerContinuation ? { taskArtifactOwnerRetirementContinuation: ownerContinuation } : {}),
			...(ownerPayloadRetired ? { taskArtifactOwnerPayloadRetired: true as const } : {}),
			...(ownerNamespaceRetained ? { taskArtifactOwnerNamespaceRetained: true as const } : {}),
		});
		const ownerCleanupPending = (error: Error, completedArtifacts: boolean): VerifiedSessionDeleteResult => ({
			kind: "cleanup_pending",
			phase: "task_artifact_owner",
			artifactsRemoved: completedArtifacts,
			error,
			transcriptIdentity,
			taskArtifactOwnerDeletionEvidence: ownerEvidence!,
			...ownerResultFields(),
		});
		const finishArtifactPhase = async (): Promise<VerifiedSessionDeleteResult> => {
			const ownerError = await retireOwnerIfRequired();
			if (ownerError && ownerEvidence) return ownerCleanupPending(ownerError, true);
			if (ownerTranscriptDeleted) return { kind: "deleted", ...ownerResultFields() };
			return {
				kind: "artifacts_removed",
				phase: "artifacts",
				transcriptIdentity,
				...ownerResultFields(),
			};
		};
		const ownerPreflightError = await ownerSiblingRefusal();
		if (ownerPreflightError && ownerEvidence)
			return ownerCleanupPending(ownerPreflightError, artifactsRemoved === true);
		if (detachedArtifactsPath && !artifactsRemoved) {
			if (
				!expectedArtifactsIdentity ||
				path.dirname(detachedArtifactsPath) !== path.dirname(transcriptPath) ||
				(!path.basename(detachedArtifactsPath).startsWith(".gjc-delete-") &&
					!detachedArtifactsPath.endsWith(".removing"))
			) {
				throw new SessionDeleteVerificationError("artifacts", "Detached artifact cleanup evidence is invalid");
			}
			const detachedIdentity = this.#optionalDirectoryIdentity(detachedArtifactsPath);
			if (
				!detachedIdentity ||
				detachedIdentity.dev !== expectedArtifactsIdentity.dev ||
				detachedIdentity.ino !== expectedArtifactsIdentity.ino
			) {
				throw new SessionDeleteVerificationError("artifacts", "Detached artifact identity changed before retry");
			}
			if (!expectedArtifactsTree)
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Detached artifact cleanup requires a persisted tree snapshot",
				);
			const removal = removeDirectoryTreeExact(
				detachedArtifactsPath,
				expectedArtifactsTree,
				authorizedTranscriptParentIdentity,
			);
			if (!removal.ok) {
				const retainedRoot = removal.detachedPath ?? detachedArtifactsPath;
				if (retainedRoot !== detachedArtifactsPath && retainedRoot !== retainedArtifactRoot(detachedArtifactsPath))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Native artifact removal returned an unauthorized root",
					);
				const retainedTree = snapshotDirectoryTree(retainedRoot);
				if (
					retainedTree.rootDev !== String(expectedArtifactsIdentity.dev) ||
					retainedTree.rootIno !== String(expectedArtifactsIdentity.ino)
				)
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Retained artifact root identity changed during partial cleanup",
					);

				if (!retainedTreeDoesNotExpandAuthority(expectedArtifactsTree, retainedTree))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Partial artifact cleanup expanded retained tree authority",
					);
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error: new SessionDeleteVerificationError(
						"artifacts",
						`Exact detached artifact removal rejected: ${removal.code}`,
					),
					artifactsIdentity: expectedArtifactsIdentity,
					detachedArtifactsPath: retainedRoot,
					artifactsTree: retainedTree,
					...((removal as typeof removal & { payloadDurable?: boolean }).payloadDurable === true
						? { artifactsPayloadDurable: true as const }
						: {}),
					...((removal.retainedSuccessorPath ?? retainedArtifactsSuccessorPath)
						? { retainedSuccessorPath: removal.retainedSuccessorPath ?? retainedArtifactsSuccessorPath }
						: {}),
					...((removal.retainedPlaceholderPath ?? retainedArtifactsPlaceholderPath)
						? { retainedPlaceholderPath: removal.retainedPlaceholderPath ?? retainedArtifactsPlaceholderPath }
						: {}),
					...((removal.retainedUnknownPath ?? retainedArtifactsUnknownPath)
						? { retainedUnknownPath: removal.retainedUnknownPath ?? retainedArtifactsUnknownPath }
						: {}),
					transcriptIdentity,
					...ownerResultFields(),
				};
			}
			return await finishArtifactPhase();
		}
		if (transcriptIdentity.nlink === undefined || transcriptIdentity.nlink !== 1n)
			throw new SessionDeleteVerificationError(
				"identity",
				"Single-link transcript authority is required for exact deletion",
			);
		const initialStat = initial?.snapshot.stat;
		const initialDigest = initial ? createHash("sha256").update(initial.snapshot.bytes).digest("hex") : undefined;
		if (
			initialStat &&
			(initialStat.nlink === undefined ||
				canonicalDeviceId(initialStat.dev) !== canonicalDeviceId(transcriptIdentity.dev) ||
				initialStat.ino !== transcriptIdentity.ino ||
				initialStat.nlink !== transcriptIdentity.nlink ||
				initialStat.size !== transcriptIdentity.size ||
				initialStat.mtimeNs !== transcriptIdentity.mtimeNs ||
				initialDigest !== transcriptIdentity.sha256)
		) {
			throw new SessionDeleteVerificationError("identity", "Transcript identity does not match authorization");
		}

		const artifactsDir = transcriptPath.slice(0, -6);
		const fence = target.legacyArtifactGcFence;
		const refusal = fence?.recheck(transcriptPath);
		if (refusal) throw new SessionDeleteVerificationError("artifacts", refusal);
		const artifactsIdentity = this.#optionalDirectoryIdentity(artifactsDir);
		if (artifactsAbsentAtAuthorization && artifactsIdentity)
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Artifact directory appeared after absence authorization",
			);
		if (artifactsRemoved && artifactsIdentity) {
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Artifact path reappeared after durable artifact-phase completion",
			);
		}
		if (artifactsRemoved) assertRetainedArtifactsCompletionEvidence();
		if (!artifactsIdentity && expectedArtifactsIdentity && !detachedArtifactsPath && !artifactsRemoved) {
			// Absence at the original path alone is not completion: native recursive removal
			// may retain the planned root or its deterministic `.removing` final-stage root.
			const retainedCandidates = [plannedArtifactsPath, artifactRemovalRoot].filter(candidate =>
				pathPresentNoFollow(candidate),
			);
			if (retainedCandidates.length === 0) {
				if (!expectedArtifactsTree)
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Artifact removal cannot be inferred from canonical-path absence without a persisted tree snapshot",
					);
				return await finishArtifactPhase();
			}
			if (!expectedArtifactsTree)
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Authorized artifact removal root remains after restart",
				);
			for (const candidate of retainedCandidates) {
				const retainedIdentity = this.#optionalDirectoryIdentity(candidate);
				if (
					!retainedIdentity ||
					retainedIdentity.dev !== expectedArtifactsIdentity.dev ||
					retainedIdentity.ino !== expectedArtifactsIdentity.ino
				)
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Detached artifact identity changed before restart reconciliation",
					);
				const removal = removeDirectoryTreeExact(
					candidate,
					expectedArtifactsTree,
					authorizedTranscriptParentIdentity,
				);
				if (removal.ok) continue;
				const retainedRoot = removal.detachedPath ?? candidate;
				if (retainedRoot !== candidate && retainedRoot !== retainedArtifactRoot(candidate))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Native artifact removal returned an unauthorized root",
					);
				const retainedTree = snapshotDirectoryTree(retainedRoot);
				if (
					retainedTree.rootDev !== String(expectedArtifactsIdentity.dev) ||
					retainedTree.rootIno !== String(expectedArtifactsIdentity.ino)
				)
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Retained artifact root identity changed during partial cleanup",
					);
				if (!retainedTreeDoesNotExpandAuthority(expectedArtifactsTree, retainedTree))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Partial artifact cleanup expanded retained tree authority",
					);
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error: new SessionDeleteVerificationError(
						"artifacts",
						`Exact detached artifact removal rejected: ${removal.code}`,
					),
					artifactsIdentity: expectedArtifactsIdentity,
					detachedArtifactsPath: retainedRoot,
					artifactsTree: retainedTree,
					...((removal as typeof removal & { payloadDurable?: boolean }).payloadDurable === true
						? { artifactsPayloadDurable: true as const }
						: {}),
					...(removal.retainedSuccessorPath ? { retainedSuccessorPath: removal.retainedSuccessorPath } : {}),
					...(removal.retainedPlaceholderPath ? { retainedPlaceholderPath: removal.retainedPlaceholderPath } : {}),
					...(removal.retainedUnknownPath ? { retainedUnknownPath: removal.retainedUnknownPath } : {}),
					transcriptIdentity,
					...ownerResultFields(),
				};
			}
			return await finishArtifactPhase();
		}

		if (artifactsIdentity && !artifactsRemoved) {
			if (
				expectedArtifactsIdentity &&
				(artifactsIdentity.dev !== expectedArtifactsIdentity.dev ||
					artifactsIdentity.ino !== expectedArtifactsIdentity.ino ||
					artifactsIdentity.size !== expectedArtifactsIdentity.size ||
					artifactsIdentity.mtimeNs !== expectedArtifactsIdentity.mtimeNs ||
					artifactsIdentity.sha256 !== expectedArtifactsIdentity.sha256)
			) {
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Artifact directory identity does not match recorded cleanup evidence",
				);
			}
			const artifactStat = fs.lstatSync(artifactsDir, { bigint: true });
			if (
				artifactStat.isSymbolicLink() ||
				!artifactStat.isDirectory() ||
				canonicalDeviceId(artifactStat.dev) !== artifactsIdentity.dev ||
				artifactStat.ino !== artifactsIdentity.ino
			) {
				throw new SessionDeleteVerificationError("artifacts", "Artifact directory changed before deletion");
			}
			const changed = fence?.checkDirectory(artifactStat);
			if (changed) throw new SessionDeleteVerificationError("artifacts", changed);
			const observedArtifactsTree = snapshotDirectoryTree(artifactsDir);
			if (fence) {
				const root = observedArtifactsTree.entries.find(
					entry => entry.relativePath === "" && entry.kind === "directory",
				);
				if (
					!root ||
					root.dev !== String(artifactsIdentity.dev) ||
					root.ino !== String(canonicalFileId(artifactStat.ino)) ||
					root.ctimeNs !== String(artifactStat.ctimeNs)
				)
					throw new SessionDeleteVerificationError("artifacts", "artifact_directory_changed");
				fence.checkDirectory(fs.lstatSync(artifactsDir, { bigint: true }));
				for (const entry of observedArtifactsTree.entries) {
					fence.observe(entry.relativePath);
					if (entry.kind === "directory" && entry.relativePath !== "")
						fence.observeNestedDirectory(artifactsDir, entry);
				}
				if (fence.reason) throw new SessionDeleteVerificationError("artifacts", fence.reason);
			}
			if (expectedArtifactsTree && !sameArtifactTreeSnapshot(observedArtifactsTree, expectedArtifactsTree))
				throw new SessionDeleteVerificationError("artifacts", "Artifact tree changed before root detach");
			const artifactsTree = expectedArtifactsTree ?? observedArtifactsTree;
			if (target.legacyArtifactGcFence) verifyTranscriptDeletionAuthority?.();
			const detach = nativeExactUnlink(artifactsDir, {
				dev: artifactsIdentity.dev,
				ino: artifactStat.ino,
				nlink: artifactStat.nlink,
				size: artifactStat.size,
				mtimeNs: artifactStat.mtimeNs,
				...(fence ? { ctimeNs: artifactStat.ctimeNs } : {}),
				parentDev: authorizedTranscriptParentIdentity.dev,
				parentIno: authorizedTranscriptParentIdentity.ino,
				directory: true,
				quarantineName: path.basename(plannedArtifactsPath),
			});
			if (!detach.detachedPath) {
				throw new SessionDeleteVerificationError(
					"artifacts",
					`Exact artifact detach rejected: ${detach.ok ? "missing_path" : detach.code}`,
				);
			}
			let detachDurabilityError: SessionDeleteVerificationError | undefined;
			if (!detach.ok && process.platform !== "win32") {
				let descriptor: number | undefined;
				try {
					descriptor = fs.openSync(
						path.dirname(transcriptPath),
						fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
					);
					const durableParent = fs.fstatSync(descriptor, { bigint: true });
					if (
						!durableParent.isDirectory() ||
						durableParent.dev !== parentIdentity.dev ||
						durableParent.ino !== parentIdentity.ino
					)
						throw new Error("parent_changed");
					fs.fsyncSync(descriptor);
				} catch (error) {
					detachDurabilityError = new SessionDeleteVerificationError("artifacts", "durability_failed", {
						cause: toError(error),
					});
				} finally {
					if (descriptor !== undefined) fs.closeSync(descriptor);
				}
			}
			// Syncing the parent does not reconcile unknown names left by an exchange.
			if (
				!detach.ok &&
				(detachDurabilityError ||
					process.platform === "win32" ||
					detach.retainedUnknownPath ||
					detach.retainedPlaceholderPath ||
					detach.retainedSuccessorPath)
			) {
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error:
						detachDurabilityError ??
						new SessionDeleteVerificationError("artifacts", `Exact artifact detach retained: ${detach.code}`),
					artifactsIdentity,
					detachedArtifactsPath: detach.detachedPath,
					artifactsTree,
					...(detach.retainedSuccessorPath ? { retainedSuccessorPath: detach.retainedSuccessorPath } : {}),
					...(detach.retainedPlaceholderPath ? { retainedPlaceholderPath: detach.retainedPlaceholderPath } : {}),
					...(detach.retainedUnknownPath ? { retainedUnknownPath: detach.retainedUnknownPath } : {}),
					transcriptIdentity,
					...ownerResultFields(),
				};
			}
			if (target.legacyArtifactGcFence) verifyTranscriptDeletionAuthority?.();
			const removal = removeDirectoryTreeExact(
				detach.detachedPath,
				artifactsTree,
				authorizedTranscriptParentIdentity,
			);
			if (!removal.ok) {
				const retainedRoot = removal.detachedPath ?? detach.detachedPath;
				if (retainedRoot !== detach.detachedPath && retainedRoot !== retainedArtifactRoot(detach.detachedPath))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Native artifact removal returned an unauthorized root",
					);
				const retainedTree = snapshotDirectoryTree(retainedRoot);
				if (
					retainedTree.rootDev !== String(artifactsIdentity.dev) ||
					retainedTree.rootIno !== String(artifactsIdentity.ino)
				)
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Retained artifact root identity changed during partial cleanup",
					);

				if (!retainedTreeDoesNotExpandAuthority(artifactsTree, retainedTree))
					throw new SessionDeleteVerificationError(
						"artifacts",
						"Partial artifact cleanup expanded retained tree authority",
					);
				return {
					kind: "cleanup_pending",
					phase: "artifacts",
					error: new SessionDeleteVerificationError(
						"artifacts",
						`Exact detached artifact removal rejected: ${removal.code}`,
					),
					artifactsIdentity,
					detachedArtifactsPath: retainedRoot,
					artifactsTree: retainedTree,
					...((removal as typeof removal & { payloadDurable?: boolean }).payloadDurable === true
						? { artifactsPayloadDurable: true as const }
						: {}),
					...((removal.retainedSuccessorPath ?? retainedArtifactsSuccessorPath)
						? { retainedSuccessorPath: removal.retainedSuccessorPath ?? retainedArtifactsSuccessorPath }
						: {}),
					...((removal.retainedPlaceholderPath ?? retainedArtifactsPlaceholderPath)
						? { retainedPlaceholderPath: removal.retainedPlaceholderPath ?? retainedArtifactsPlaceholderPath }
						: {}),
					...((removal.retainedUnknownPath ?? retainedArtifactsUnknownPath)
						? { retainedUnknownPath: removal.retainedUnknownPath ?? retainedArtifactsUnknownPath }
						: {}),
					transcriptIdentity,
					...ownerResultFields(),
				};
			}
			fence?.recordRemoval(transcriptPath, artifactStat);
		}
		if (!artifactsRemoved) {
			if (process.platform !== "win32") {
				let descriptor: number | undefined;
				try {
					descriptor = fs.openSync(
						path.dirname(transcriptPath),
						fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
					);
					const durableParent = fs.fstatSync(descriptor, { bigint: true });
					if (
						!durableParent.isDirectory() ||
						durableParent.dev !== parentIdentity.dev ||
						durableParent.ino !== parentIdentity.ino
					)
						throw new Error("parent_changed");
					fs.fsyncSync(descriptor);
				} catch (error) {
					throw new SessionDeleteVerificationError("artifacts", "durability_failed", { cause: toError(error) });
				} finally {
					if (descriptor !== undefined) fs.closeSync(descriptor);
				}
			}
			return await finishArtifactPhase();
		}
		if (deferTaskArtifactOwnerRetirement && ownerEvidence && !ownerRetired && !ownerPayloadRetired) {
			return {
				kind: "artifacts_removed",
				phase: "artifacts",
				transcriptIdentity,
				...ownerResultFields(),
			};
		}
		const ownerError = await retireOwnerIfRequired();
		if (ownerError && ownerEvidence) return ownerCleanupPending(ownerError, true);
		if (this.#optionalDirectoryIdentity(artifactsDir))
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Artifact path reappeared after durable artifact-phase completion",
			);
		if (
			pathPresentNoFollow(plannedArtifactsPath) ||
			(pathPresentNoFollow(artifactRemovalRoot) &&
				(isScrubbedNamespace
					? !isScrubbedNamespace(artifactRemovalRoot)
					: detachedArtifactsPath !== artifactRemovalRoot))
		)
			throw new SessionDeleteVerificationError(
				"artifacts",
				"Authorized artifact removal root remains after restart",
			);
		assertRetainedArtifactsCompletionEvidence();
		if (verifyTranscriptDeletionAuthority) {
			try {
				verifyTranscriptDeletionAuthority();
			} catch (error) {
				if (error instanceof SessionDeleteVerificationError) throw error;
				throw new SessionDeleteVerificationError("artifacts", "durability_failed", { cause: toError(error) });
			}
		}
		if (ownerTranscriptDeleted) return { kind: "deleted", ...ownerResultFields() };
		if (
			exchangeRecoveryActive &&
			plannedTranscriptPath !== undefined &&
			exchangeRecoveryQuarantinePath !== undefined
		) {
			return reconcilePlannedTranscriptQuarantine({
				transcriptPath,
				plannedTranscriptPath,
				quarantineTranscriptPath: exchangeRecoveryQuarantinePath,
				transcriptIdentity,
				parentIdentity: authorizedTranscriptParentIdentity,
			});
		}
		if (retainedTranscriptSideAuthorityActive)
			return {
				kind: "cleanup_pending",
				phase: "transcript",
				error: new SessionDeleteVerificationError(
					"identity",
					"Retained transcript side authority remains after cleanup reconciliation.",
				),
				transcriptIdentity,
				...(retainedTranscriptSuccessorPath ? { retainedSuccessorPath: retainedTranscriptSuccessorPath } : {}),
				...(retainedTranscriptPlaceholderPath
					? { retainedPlaceholderPath: retainedTranscriptPlaceholderPath }
					: {}),
				...(retainedTranscriptUnknownPath ? { retainedUnknownPath: retainedTranscriptUnknownPath } : {}),
			};
		if (
			!hasDetachedTranscript &&
			artifactsRemoved === true &&
			plannedTranscriptPath !== undefined &&
			!hasTaskArtifactOwnerAuthority
		) {
			const canonicalProbe = probeNativeFileEntry(transcriptPath);
			const plannedProbe = probeNativeFileEntry(plannedTranscriptPath);
			const canonicalHoldsAuthorizedInode =
				canonicalProbe.kind === "file" &&
				canonicalProbe.stat.dev === transcriptIdentity.dev &&
				canonicalProbe.stat.ino === transcriptIdentity.ino;
			const plannedIsStalePlaceholder =
				plannedProbe.kind === "file" &&
				plannedProbe.stat.size === 0n &&
				plannedProbe.stat.nlink === 1n &&
				!(plannedProbe.stat.dev === transcriptIdentity.dev && plannedProbe.stat.ino === transcriptIdentity.ino);
			if (canonicalHoldsAuthorizedInode && plannedIsStalePlaceholder) {
				// A crash between native placeholder creation and the exchange leaves only
				// the empty quarantine placeholder at the planned destination.
				const removedPlaceholder = nativeExactUnlinkDirect(plannedTranscriptPath, {
					dev: plannedProbe.stat.dev,
					ino: plannedProbe.stat.ino,
					nlink: plannedProbe.stat.nlink,
					size: 0n,
					mtimeNs: plannedProbe.stat.mtimeNs,
					parentDev: authorizedTranscriptParentIdentity.dev,
					parentIno: authorizedTranscriptParentIdentity.ino,
					sha256: emptyFileSha256,
					quarantineName: `.gjc-delete-${randomUUID()}-placeholder`,
				});
				if (!removedPlaceholder.ok && removedPlaceholder.code !== "not_found")
					return {
						kind: "cleanup_pending",
						phase: "transcript",
						error: new SessionDeleteVerificationError(
							"identity",
							`Stale transcript quarantine placeholder cleanup failed: ${removedPlaceholder.code}`,
						),
						transcriptIdentity,
					};
			}
		}

		const unlinkTranscript: NativeExactUnlink = (file, identity) => {
			if (!target.retainTranscriptProof) return nativeExactUnlink(file, identity);
			// Rename can advance ctime. Pin the generation observed at the live or
			// detached name; the native call also checks the original inode and digest.
			const { ctimeNs } = fs.lstatSync(file, { bigint: true });
			return retainedUnlink(file, { ...identity, ctimeNs });
		};
		if (hasDetachedTranscript) {
			const deletion = unlinkTranscript(cleanupTranscriptPath, {
				dev: canonicalDeviceId(transcriptIdentity.dev),
				ino: transcriptIdentity.ino,
				nlink: transcriptIdentity.nlink,
				size: BigInt(transcriptIdentity.size),
				mtimeNs: transcriptIdentity.mtimeNs,
				parentDev: authorizedTranscriptParentIdentity.dev,
				parentIno: authorizedTranscriptParentIdentity.ino,
				sha256: transcriptIdentity.sha256,
				quarantineName: path.basename(plannedTranscriptPath),
			});
			if (!deletion.ok) {
				if (transcriptDeletionTerminal(deletion)) {
					if (ownerEvidence) ownerTranscriptDeleted = true;
					return { kind: "deleted", ...ownerResultFields() };
				}
				const error = exactUnlinkFailure(deletion);
				const retainedAuthority =
					deletion.detachedPath ||
					deletion.retainedSuccessorPath ||
					deletion.retainedPlaceholderPath ||
					deletion.retainedUnknownPath;
				if ((error.kind === "identity" || error.kind === "symlink") && !retainedAuthority) throw error;
				return {
					kind: "cleanup_pending",
					phase: "transcript",
					error,
					...((deletion as typeof deletion & { payloadDurable?: boolean }).payloadDurable === true
						? { transcriptPayloadDurable: true as const }
						: {}),
					transcriptIdentity,
					...ownerResultFields(),
					detachedTranscriptPath: deletion.detachedPath ?? detachedTranscriptPath,
					...((deletion.retainedSuccessorPath ?? retainedTranscriptSuccessorPath)
						? { retainedSuccessorPath: deletion.retainedSuccessorPath ?? retainedTranscriptSuccessorPath }
						: {}),
					...((deletion.retainedPlaceholderPath ?? retainedTranscriptPlaceholderPath)
						? { retainedPlaceholderPath: deletion.retainedPlaceholderPath ?? retainedTranscriptPlaceholderPath }
						: {}),
					...((deletion.retainedUnknownPath ?? retainedTranscriptUnknownPath)
						? { retainedUnknownPath: deletion.retainedUnknownPath ?? retainedTranscriptUnknownPath }
						: {}),
				};
			}
			if (ownerEvidence) ownerTranscriptDeleted = true;
			return { kind: "deleted", ...ownerResultFields() };
		}
		if (!initialStat || !initialDigest)
			throw new SessionDeleteVerificationError("stat", "Transcript cleanup state is invalid");
		const revalidate = this.#verifiedReadAndHeader(transcriptPath, sessionId, cwd);
		const revalidateStat = revalidate.snapshot.stat;
		const revalidateDigest = createHash("sha256").update(revalidate.snapshot.bytes).digest("hex");
		if (
			canonicalDeviceId(revalidateStat.dev) !== canonicalDeviceId(initialStat.dev) ||
			revalidateStat.ino !== initialStat.ino ||
			revalidateStat.size !== initialStat.size ||
			revalidateStat.mtimeNs !== initialStat.mtimeNs ||
			revalidateDigest !== initialDigest
		) {
			throw new SessionDeleteVerificationError(
				"identity",
				"Transcript identity changed after artifact removal (replacement detected)",
			);
		}

		const parentIdentityNow = this.#directoryIdentity(path.dirname(transcriptPath));
		if (parentIdentityNow.dev !== parentIdentity.dev || parentIdentityNow.ino !== parentIdentity.ino) {
			throw new SessionDeleteVerificationError("identity", "Parent directory identity changed during deletion");
		}

		this.#assertPathMatchesSnapshot(transcriptPath, revalidate.snapshot);
		if (!Number.isSafeInteger(revalidateStat.size) || revalidateStat.size < 0) {
			throw new SessionDeleteVerificationError("identity", "Transcript size cannot be bound exactly for deletion");
		}
		const deletion = unlinkTranscript(transcriptPath, {
			dev: canonicalDeviceId(initialStat.dev),
			ino: initialStat.ino,
			nlink: initialStat.nlink,
			size: BigInt(initialStat.size),
			mtimeNs: initialStat.mtimeNs,
			parentDev: authorizedTranscriptParentIdentity.dev,
			parentIno: authorizedTranscriptParentIdentity.ino,
			sha256: initialDigest,
			quarantineName: path.basename(plannedTranscriptPath),
		});
		if (!deletion.ok) {
			if (transcriptDeletionTerminal(deletion)) {
				if (ownerEvidence) ownerTranscriptDeleted = true;
				return { kind: "deleted", ...ownerResultFields() };
			}
			const error = exactUnlinkFailure(deletion);
			const retainedAuthority =
				deletion.detachedPath ||
				deletion.retainedSuccessorPath ||
				deletion.retainedPlaceholderPath ||
				deletion.retainedUnknownPath;
			if ((error.kind === "identity" || error.kind === "symlink") && !retainedAuthority) throw error;
			return {
				kind: "cleanup_pending",
				phase: "transcript",
				error,
				...((deletion as typeof deletion & { payloadDurable?: boolean }).payloadDurable === true
					? { transcriptPayloadDurable: true as const }
					: {}),
				transcriptIdentity,
				...ownerResultFields(),
				detachedTranscriptPath: deletion.detachedPath,
				...((deletion.retainedSuccessorPath ?? retainedTranscriptSuccessorPath)
					? { retainedSuccessorPath: deletion.retainedSuccessorPath ?? retainedTranscriptSuccessorPath }
					: {}),
				...((deletion.retainedPlaceholderPath ?? retainedTranscriptPlaceholderPath)
					? { retainedPlaceholderPath: deletion.retainedPlaceholderPath ?? retainedTranscriptPlaceholderPath }
					: {}),
				...((deletion.retainedUnknownPath ?? retainedTranscriptUnknownPath)
					? { retainedUnknownPath: deletion.retainedUnknownPath ?? retainedTranscriptUnknownPath }
					: {}),
			};
		}
		if (ownerEvidence) ownerTranscriptDeleted = true;
		return { kind: "deleted", ...ownerResultFields() };
	}

	#verifiedReadAndHeader(
		transcriptPath: string,
		expectedSessionId: string,
		expectedCwd: string,
	): { snapshot: SessionStorageSnapshot } {
		let snapshot: SessionStorageSnapshot;
		try {
			snapshot = this.readSnapshotSync(transcriptPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ELOOP" || code === "SYMLINK") {
				throw new SessionDeleteVerificationError("symlink", "Transcript path is a symlink");
			}
			throw new SessionDeleteVerificationError("stat", "Transcript could not be opened or read", {
				cause: toError(err),
			});
		}
		if (!snapshot.stat.isFile) {
			throw new SessionDeleteVerificationError("symlink", "Transcript is not a regular file");
		}
		const header = parseFirstJsonlLine(snapshot.bytes);
		if (!header) {
			throw new SessionDeleteVerificationError("header", "Transcript header is missing or unreadable");
		}
		if (header.type !== "session" || typeof header.id !== "string") {
			throw new SessionDeleteVerificationError("header", "Transcript header is not a valid session header");
		}
		if (header.id !== expectedSessionId) {
			throw new SessionDeleteVerificationError("identity", "Transcript header id does not match authorization");
		}
		if (typeof header.cwd !== "string") {
			throw new SessionDeleteVerificationError("cwd", "Transcript header is missing a cwd");
		}
		if (canonicalPathSync(header.cwd) !== canonicalPathSync(expectedCwd)) {
			throw new SessionDeleteVerificationError("cwd", "Transcript header cwd does not match authorization");
		}
		return { snapshot };
	}

	#assertPathMatchesSnapshot(transcriptPath: string, snapshot: SessionStorageSnapshot): void {
		let named: fs.BigIntStats;
		try {
			named = fs.lstatSync(transcriptPath, { bigint: true });
		} catch (err) {
			throw new SessionDeleteVerificationError("stat", "Transcript path could not be revalidated", {
				cause: toError(err),
			});
		}
		if (
			named.isSymbolicLink() ||
			!named.isFile() ||
			canonicalDeviceId(named.dev) !== canonicalDeviceId(snapshot.stat.dev) ||
			named.ino !== snapshot.stat.ino ||
			Number(named.size) !== snapshot.stat.size ||
			named.mtimeNs !== snapshot.stat.mtimeNs
		) {
			throw new SessionDeleteVerificationError("identity", "Transcript path changed before deletion");
		}
	}

	#directoryIdentity(dirPath: string): SessionStorageFileIdentity {
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(dirPath, { bigint: true });
		} catch (err) {
			throw new SessionDeleteVerificationError("stat", "Directory could not be inspected", { cause: toError(err) });
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new SessionDeleteVerificationError("symlink", "Directory is a symlink or not a directory");
		}
		return {
			dev: canonicalDeviceId(stat.dev),
			ino: stat.ino,
			nlink: stat.nlink,
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: "",
		};
	}

	#optionalDirectoryIdentity(dirPath: string): SessionStorageFileIdentity | undefined {
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(dirPath, { bigint: true });
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw new SessionDeleteVerificationError("artifacts", "Artifact directory could not be inspected", {
				cause: toError(err),
			});
		}
		if (stat.isSymbolicLink()) {
			throw new SessionDeleteVerificationError("symlink", "Artifact directory is a symlink");
		}
		if (!stat.isDirectory()) {
			// A non-directory artifact sibling (regular file, socket, device, ...) must
			// not be silently treated as an absent artifacts directory: doing so would
			// let the verified delete report success while a foreign artifact remains.
			// Fail closed before any mutation.
			throw new SessionDeleteVerificationError("artifacts", "Artifact path exists but is not a directory");
		}
		return {
			dev: canonicalDeviceId(stat.dev),
			ino: stat.ino,
			nlink: stat.nlink,
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: "",
		};
	}
}

function matchesPattern(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern === ".*") return name.startsWith(".");
	if (pattern.startsWith("*.")) {
		return name.endsWith(pattern.slice(1));
	}
	return name === pattern;
}
/**
 * In-memory staged streaming writer: mirrors the file-backend contract exactly
 * (line streaming, in-place same-length patchLine, bounded buffered overlay for
 * different-length patches, missing-only no-replace publication) against the
 * backing MemorySessionStorage so parity tests can exercise the full surface
 * without touching the filesystem.
 */
class MemoryStagedStreamingWriter implements StagedStreamingWriter {
	#storage: MemorySessionStorage;
	#path: string;
	#lines: Buffer[] = [];
	#pendingPatches = new Map<number, Uint8Array>();
	#pendingPatchBytes = 0;
	#retainedLineBytes = 0;
	#closed = false;
	#published = false;
	#error: Error | undefined;

	constructor(storage: MemorySessionStorage, path: string) {
		this.#storage = storage;
		this.#path = path;
	}

	#assertOpen(): void {
		if (this.#closed) throw new Error("Staged writer is closed");
		if (this.#error) throw this.#error;
	}

	writeLine(bytes: Uint8Array): void {
		this.#assertOpen();
		if (bytes.byteLength > STAGED_WRITER_LINE_MAX_BYTES)
			throw new RangeError("Staged line exceeds the bounded maximum");
		if (
			this.#lines.length >= STAGED_MEMORY_WRITER_MAX_LINES ||
			this.#retainedLineBytes + bytes.byteLength + 1 > STAGED_MEMORY_WRITER_MAX_BYTES
		)
			throw new Error("staged_memory_capacity_exceeded");
		this.#lines.push(Buffer.from(bytes));
		this.#retainedLineBytes += bytes.byteLength + 1;
	}

	seekToLine(ordinal: number): void {
		this.#assertOpen();
		if (ordinal < 0 || ordinal >= this.#lines.length) throw new RangeError("Line ordinal is not staged");
	}

	patchLine(ordinal: number, bytes: Uint8Array): void {
		this.#assertOpen();
		if (ordinal < 0 || ordinal >= this.#lines.length) throw new RangeError("Line ordinal is not staged");
		const existing = this.#lines[ordinal];
		if (!existing) throw new RangeError("Line ordinal is not staged");
		if (bytes.byteLength === existing.byteLength) {
			this.#lines[ordinal] = Buffer.from(bytes);
			return;
		}
		const prior = this.#pendingPatches.get(ordinal);
		if (prior) {
			const nextPatchBytes = this.#pendingPatchBytes - prior.byteLength + bytes.byteLength;
			if (nextPatchBytes > STAGED_WRITER_PATCH_LIMIT_BYTES) {
				this.#error = new Error("staged_overlay_capacity_exceeded");
				throw this.#error;
			}
			this.#pendingPatches.set(ordinal, Buffer.from(bytes));
			this.#pendingPatchBytes = nextPatchBytes;
			return;
		}
		if (
			this.#pendingPatches.size >= STAGED_WRITER_PATCH_MAX_COUNT ||
			this.#pendingPatchBytes + bytes.byteLength > STAGED_WRITER_PATCH_LIMIT_BYTES
		) {
			this.#error = new Error("staged_overlay_capacity_exceeded");
			throw this.#error;
		}
		this.#pendingPatches.set(ordinal, Buffer.from(bytes));
		this.#pendingPatchBytes += bytes.byteLength;
	}

	flush(): void {
		this.#assertOpen();
	}

	fsync(): void {
		this.#assertOpen();
	}

	closeSync(): void {
		if (this.#closed) return;
		if (this.#error) throw this.#error;
		this.#closed = true;
	}

	publishNoReplace(): void {
		if (this.#published) throw new Error("Staged writer already published");
		if (!this.#closed) throw new Error("Staged writer must be closed before publication");
		if (this.#error) throw this.#error;
		if (this.#storage.existsSync(this.#path))
			throw markStagedPublicationFailure(new Error("destination_conflict"), "not_published");
		const selectedLines = this.#lines.map((line, index) => this.#pendingPatches.get(index) ?? line);
		const totalBytes = selectedLines.reduce((total, line) => total + line.byteLength + 1, 0);
		if (totalBytes > STAGED_MEMORY_WRITER_MAX_BYTES + STAGED_WRITER_PATCH_LIMIT_BYTES)
			throw markStagedPublicationFailure(new Error("staged_memory_capacity_exceeded"), "not_published");
		const content = Buffer.allocUnsafe(totalBytes);
		let offset = 0;
		for (const line of selectedLines) {
			Buffer.from(line).copy(content, offset);
			offset += line.byteLength;
			content[offset++] = 0x0a;
		}
		this.#lines.length = 0;
		this.#pendingPatches.clear();
		try {
			this.#storage.writeBytesOwnedSync(this.#path, content);
		} catch (error) {
			this.#error = markStagedPublicationFailure(error, "unknown");
			throw this.#error;
		}
		this.#published = true;
	}
}

class MemorySessionStorageWriter implements SessionStorageBufferedWriter {
	#storage: MemorySessionStorage;
	#lastWriteBaseStat: SessionStorageStat | undefined;
	#lastWriteStat: SessionStorageStat | undefined;
	#path: string;
	#closeState: SessionStorageWriterCloseState = "open";
	#closeError: Error | undefined;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;

	#closeAdapter: SessionStorageWriterCloseAdapter | undefined;
	#bytes: Buffer;
	#length = 0;
	#bufferSize: number | undefined;
	#buffer: Buffer | undefined;
	#bufferedBytes = 0;
	#bytesSubmitted = 0;
	#bytesWritten = 0;
	#writeCalls = 0;
	#flushCalls = 0;

	constructor(storage: MemorySessionStorage, path: string, options?: SessionStorageWriterOpenOptions) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		this.#closeAdapter = options?.closeAdapter;
		this.#bufferSize =
			options?.bufferSize === undefined ? undefined : normalizeBufferedWriterCapacity(options.bufferSize);
		this.#buffer = this.#bufferSize === undefined ? undefined : Buffer.allocUnsafe(this.#bufferSize);
		const existing =
			options?.flags === "w" || !storage.existsSync(path)
				? Buffer.alloc(0)
				: Buffer.from(storage.readBytesSync(path));
		this.#length = existing.byteLength;
		this.#bytes = Buffer.allocUnsafe(Math.max(existing.byteLength, 4096));
		existing.copy(this.#bytes);
		if (options?.flags === "w") this.#storage.writeBytesOwnedSync(path, this.#bytes.subarray(0, 0));
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	#nonOpenWriteError(): Error {
		switch (this.#closeState) {
			case "closed":
				return new Error("Writer closed");
			case "close_unknown":
				return this.#closeError ?? new Error("Writer close outcome is unknown; descriptor quarantined");
			case "close_failed_retryable":
				return this.#closeError ?? new Error("Writer close failed before dispatch (retryable); writes rejected");
			default:
				return new Error("Writer closed");
		}
	}

	#assertOpen(): void {
		if (this.#closeState !== "open") throw this.#nonOpenWriteError();
		if (this.#error) throw this.#error;
	}

	#asBuffer(bytes: Uint8Array): Buffer {
		if (Buffer.isBuffer(bytes)) return bytes;
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	#appendToBytes(bytes: Uint8Array): void {
		const source = this.#asBuffer(bytes);
		const nextLength = this.#length + source.byteLength;
		if (nextLength > this.#bytes.byteLength) {
			const expanded = Buffer.allocUnsafe(Math.max(nextLength, this.#bytes.byteLength * 2));
			this.#bytes.copy(expanded, 0, 0, this.#length);
			this.#bytes = expanded;
		}
		source.copy(this.#bytes, this.#length);
		this.#length = nextLength;
	}

	// Memory storage retains this view, so expose only visible bytes, never capacity.
	// Appends write after each published prefix; growth switches backing buffers.
	#writeCurrent(bytesWritten: number, length = this.#length): void {
		this.#writeCalls++;
		this.#lastWriteStat = undefined;
		this.#lastWriteBaseStat = undefined;
		this.#storage.writeBytesOwnedSync(this.#path, this.#bytes.subarray(0, length), (base, written) => {
			this.#lastWriteBaseStat = base;
			this.#lastWriteStat = written;
		});
		this.#bytesWritten += bytesWritten;
	}

	lastWriteBaseStat(): SessionStorageStat | undefined {
		return this.#lastWriteBaseStat;
	}

	lastWriteStat(): SessionStorageStat | undefined {
		return this.#lastWriteStat;
	}

	#flushPending(): void {
		this.#flushCalls++;
		if (!this.#buffer || this.#bufferedBytes === 0) return;
		const pendingBytes = this.#bufferedBytes;
		const nextLength = this.#length + pendingBytes;
		if (nextLength > this.#bytes.byteLength) {
			const expanded = Buffer.allocUnsafe(Math.max(nextLength, this.#bytes.byteLength * 2));
			this.#bytes.copy(expanded, 0, 0, this.#length);
			this.#bytes = expanded;
		}
		this.#buffer.copy(this.#bytes, this.#length, 0, pendingBytes);
		this.#writeCurrent(pendingBytes, nextLength);
		this.#length = nextLength;
		this.#bufferedBytes = 0;
	}

	#appendBytes(bytes: Uint8Array): void {
		if (bytes.byteLength === 0) return;
		if (!this.#buffer || !this.#bufferSize) {
			this.#appendToBytes(bytes);
			this.#writeCurrent(bytes.byteLength);
			return;
		}
		const source = this.#asBuffer(bytes);
		if (source.byteLength >= this.#bufferSize) {
			this.#flushPending();
			this.#appendToBytes(source);
			this.#writeCurrent(source.byteLength);
			return;
		}
		if (this.#bufferedBytes + source.byteLength > this.#bufferSize) this.#flushPending();
		source.copy(this.#buffer, this.#bufferedBytes);
		this.#bufferedBytes += source.byteLength;
		if (this.#bufferedBytes === this.#bufferSize) this.#flushPending();
	}

	writeBytesSync(bytes: Uint8Array): void {
		this.#assertOpen();
		try {
			this.#appendBytes(bytes);
			this.#bytesSubmitted += bytes.byteLength;
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	writeLineSync(line: string): void {
		this.writeBytesSync(Buffer.from(line, "utf8"));
	}

	async writeLine(line: string): Promise<void> {
		this.writeLineSync(line);
	}

	flushSync(): void {
		this.#assertOpen();
		try {
			this.#flushPending();
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	async flush(): Promise<void> {
		this.flushSync();
	}

	fsyncSync(): void {
		this.#assertOpen();
		try {
			this.#flushPending();
		} catch (err) {
			throw this.#recordError(err);
		}
	}

	statSync(): SessionStorageStat {
		this.#assertOpen();
		return this.#storage.statSync(this.#path);
	}

	async fsync(): Promise<void> {
		this.fsyncSync();
	}

	closeSync(): void {
		// In-memory close has no numeric fd. When a close adapter is injected it
		// controls the certainty-aware lifecycle (used to exercise retryable /
		// quarantined close paths end-to-end); without one the close always
		// succeeds. The sentinel fd (-1) signals "no real descriptor".
		if (this.#closeState === "closed") return;
		if (this.#closeState === "close_unknown") throw this.#closeError!;

		let flushError: Error | undefined;
		if (!this.#error) {
			try {
				this.#flushPending();
			} catch (err) {
				flushError = this.#recordError(err);
			}
		}
		if (this.#closeAdapter) {
			try {
				this.#closeAdapter.close(-1);
			} catch (err) {
				if (err instanceof SessionStorageWriterRetryableCloseError) {
					this.#closeState = "close_failed_retryable";
					this.#closeError = toError(err);
					throw this.#closeError;
				}
				this.#closeState = "close_unknown";
				this.#closeError = toError(err);
				throw this.#closeError;
			}
		}
		this.#closeState = "closed";
		this.#closeError = undefined;
		this.#bufferedBytes = 0;
		if (flushError) throw flushError;
	}

	async close(): Promise<void> {
		this.closeSync();
	}

	getError(): Error | undefined {
		return this.#error;
	}

	getCloseState(): SessionStorageWriterCloseState {
		return this.#closeState;
	}

	getCloseError(): Error | undefined {
		return this.#closeError;
	}

	getInstrumentation(): SessionStorageBufferedWriterInstrumentation {
		return {
			bytesSubmitted: this.#bytesSubmitted,
			bytesWritten: this.#bytesWritten,
			writeCalls: this.#writeCalls,
			flushCalls: this.#flushCalls,
			bufferedBytes: this.#bufferedBytes,
		};
	}
}

export class MemorySessionStorage implements SessionStorage {
	#files = new Map<string, { content: Buffer; mtimeMs: number; mtimeNs: bigint; ino: bigint }>();
	#nextInode = 1n;
	acquireExclusiveLockSync(
		lockPath: string,
		_options?: { securityContext?: SessionStorageSecurityContext },
	): SessionStorageExclusiveLock | undefined {
		if (this.#files.has(lockPath)) return undefined;
		const ino = this.#nextInode++;
		const mtimeMs = Date.now();
		this.#files.set(lockPath, {
			content: Buffer.from(`${process.pid}:${randomUUID()}\n`, "utf8"),
			mtimeMs,
			mtimeNs: BigInt(mtimeMs) * 1_000_000n,
			ino,
		});
		let released = false;
		return {
			releaseSync: () => {
				if (released) return;
				released = true;
				if (this.#files.get(lockPath)?.ino === ino) this.#files.delete(lockPath);
			},
		};
	}

	#statFor(entry: { content: Buffer; mtimeMs: number; mtimeNs: bigint; ino: bigint }): SessionStorageStat {
		return {
			dev: 0n,
			ino: entry.ino,
			nlink: 1n,
			size: entry.content.byteLength,
			mtimeMs: entry.mtimeMs,
			mtimeNs: entry.mtimeNs,
			ctimeNs: entry.mtimeNs,
			mtime: new Date(entry.mtimeMs),
			isFile: true,
		};
	}

	ensureDirSync(_dir: string): void {
		// No-op for in-memory storage.
	}

	existsSync(path: string): boolean {
		return this.#files.has(path);
	}

	writeBytesOwnedSync(
		path: string,
		content: Buffer,
		record?: (base: SessionStorageStat | undefined, written: SessionStorageStat) => void,
	): void {
		const existing = this.#files.get(path);
		// A same-size write within one clock tick must still invalidate earlier receipts.
		const mtimeMs = Date.now();
		const clock = BigInt(mtimeMs) * 1_000_000n;
		const mtimeNs = existing && existing.mtimeNs >= clock ? existing.mtimeNs + 1n : clock;
		const written = { content, mtimeMs, mtimeNs, ino: existing?.ino ?? this.#nextInode++ };
		this.#files.set(path, written);
		// Issue both stats from the entries participating in this write, not a later lookup.
		record?.(existing && this.#statFor(existing), this.#statFor(written));
	}

	writeTextSync(path: string, content: string): void {
		this.writeBytesOwnedSync(path, Buffer.from(content, "utf-8"));
	}

	readTextSync(path: string): string {
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		return entry.content.toString("utf-8");
	}

	readBytesSync(path: string): Uint8Array {
		return this.readSnapshotSync(path).bytes;
	}

	readSnapshotSync(path: string): SessionStorageSnapshot {
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		return { bytes: Buffer.from(entry.content), stat: this.#statFor(entry) };
	}
	readSnapshotBoundedSync(path: string, maxBytes: number): SessionStorageSnapshot {
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid session snapshot byte bound");
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		if (entry.content.byteLength > maxBytes) throw new Error("snapshot_exceeds_bound");
		return { bytes: Buffer.from(entry.content), stat: this.#statFor(entry) };
	}
	captureVerifiedDeleteArtifactsSync(transcriptPath: string): SessionArtifactsDeletionAuthority {
		const artifactsPath = transcriptPath.endsWith(".jsonl") ? transcriptPath.slice(0, -6) : transcriptPath;
		if (this.#files.has(artifactsPath))
			throw new SessionDeleteVerificationError("artifacts", "Artifact path exists but is not a directory");
		return { kind: "absent" };
	}
	verifyVerifiedDeleteArtifactsNamespaceScrubbedSync(
		plannedArtifactsPath: string,
		_identity: SessionStorageFileIdentity,
	): boolean {
		return [plannedArtifactsPath, `${plannedArtifactsPath}.removing`].every(
			candidate => !this.#files.has(candidate) || this.#files.get(candidate)?.content.byteLength === 0,
		);
	}
	/**
	 * Bounded recorded-length read with descriptor identity validation: mirrors the
	 * file backend's contract (dev/ino/nlink identity, exact `length` bytes present)
	 * against the in-memory file model so parity tests can compare backends.
	 */
	readRangeSync(path: string, start: number, length: number): SessionStorageRangeSnapshot {
		validateRangeReadBounds(start, length);
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		if (entry.content.byteLength < start + length) throw new Error("range_not_present");
		return { bytes: Buffer.from(entry.content.subarray(start, start + length)), stat: this.#statFor(entry) };
	}

	async readRange(path: string, start: number, length: number): Promise<SessionStorageRangeSnapshot> {
		return this.readRangeSync(path, start, length);
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		return this.#statFor(entry);
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const prefix = dir.endsWith("/") ? dir : `${dir}/`;
		const files: string[] = [];
		for (const path of this.#files.keys()) {
			if (!path.startsWith(prefix)) continue;
			const name = path.slice(prefix.length);
			if (name.includes("/") || name.includes("\\")) continue;
			if (!matchesPattern(name, pattern)) continue;
			files.push(path);
		}
		return files;
	}
	listFilesByMtime(dir: string, pattern: string): Promise<Array<{ path: string; mtimeMs: number }>> {
		const files = this.listFilesSync(dir, pattern)
			.map(path => ({ path, mtimeMs: this.statSync(path).mtimeMs }))
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		return Promise.resolve(files);
	}
	listFilesStrictSync(dir: string, pattern: string): string[] {
		// In-memory scan never suppresses; identical to the display scan.
		return this.listFilesSync(dir, pattern);
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	readText(path: string): Promise<string> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		return Promise.resolve(entry.content.toString("utf-8"));
	}

	readTextPrefix(path: string, maxBytes: number): Promise<string> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		return Promise.resolve(entry.content.subarray(0, maxBytes).toString("utf-8"));
	}

	writeText(path: string, content: string): Promise<void> {
		this.writeTextSync(path, content);
		return Promise.resolve();
	}

	rename(path: string, nextPath: string): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
		return Promise.resolve();
	}

	renameSync(path: string, nextPath: string): void {
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
	}

	replaceExactSync(
		sourcePath: string,
		destinationPath: string,
		expected: SessionStorageExactReplacementExpectation,
	): boolean {
		const source = this.#files.get(sourcePath);
		const destination = this.#files.get(destinationPath);
		if (!source || !destination) return false;
		if (!sameDescriptorIdentity(this.#statFor(destination), expected.stat)) return false;
		if (createHash("sha256").update(destination.content).digest("hex") !== expected.sha256) return false;
		this.#files.set(destinationPath, source);
		this.#files.delete(sourcePath);
		return true;
	}

	unlink(path: string): Promise<void> {
		this.#files.delete(path);
		return Promise.resolve();
	}

	unlinkSync(path: string): void {
		this.#files.delete(path);
	}

	deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		this.#files.delete(sessionPath);
		const artifactPrefix = sessionPath.endsWith(".jsonl") ? `${sessionPath.slice(0, -6)}/` : `${sessionPath}/`;
		for (const candidate of [...this.#files.keys()]) {
			if (
				(candidate.startsWith(`${sessionPath}.spill.`) && isDerivedSessionMemoryFile(candidate, sessionPath)) ||
				(candidate.startsWith(artifactPrefix) && isDerivedSessionMemoryFile(candidate))
			)
				this.#files.delete(candidate);
		}
		return Promise.resolve();
	}

	deleteSessionVerified(target: VerifiedSessionDeleteTarget): Promise<VerifiedSessionDeleteResult> {
		const { sessionsRoot, transcriptPath, sessionId, cwd, transcriptIdentity } = target;
		// Canonical containment: same gate as the file backend so the memory backend
		// cannot grant deletion authority outside the sessions root.
		if (!transcriptPath.endsWith(".jsonl")) {
			return Promise.reject(
				new SessionDeleteVerificationError("containment", "Transcript path is not a .jsonl file"),
			);
		}
		if (!pathIsWithin(sessionsRoot, transcriptPath)) {
			return Promise.reject(
				new SessionDeleteVerificationError("containment", "Transcript is outside the sessions root"),
			);
		}
		if (
			[
				target.taskArtifactOwnerStorageContext,
				target.taskArtifactOwnerDeletionEvidence,
				target.taskArtifactOwnerRetirementOutcome,
				target.taskArtifactOwnerTranscriptDeleted,
				target.deferTaskArtifactOwnerRetirement,
				target.taskArtifactOwnerRetired,
				target.taskArtifactOwnerRetirementContinuation,
				target.taskArtifactOwnerPayloadRetired,
				target.taskArtifactOwnerNamespaceRetained,
			].some(value => value !== undefined)
		) {
			return Promise.reject(
				new SessionDeleteVerificationError("artifacts", "task_artifact_owner_memory_backend_unsupported"),
			);
		}
		const entry = this.#files.get(transcriptPath);
		if (!entry) return Promise.resolve({ kind: "deleted" });
		const snapshot = this.readSnapshotSync(transcriptPath);
		if (
			snapshot.stat.dev !== transcriptIdentity.dev ||
			snapshot.stat.ino !== transcriptIdentity.ino ||
			snapshot.stat.nlink !== transcriptIdentity.nlink
		) {
			return Promise.reject(new SessionDeleteVerificationError("identity", "Transcript identity mismatch"));
		}
		const header = parseFirstJsonlLine(snapshot.bytes);
		if (!header) {
			return Promise.reject(
				new SessionDeleteVerificationError("header", "Transcript header is missing or unreadable"),
			);
		}
		// Require the typed session header exactly like the file backend: a memory
		// backend must not accept a non-session artifact as a deletable transcript.
		if (header.type !== "session" || typeof header.id !== "string") {
			return Promise.reject(
				new SessionDeleteVerificationError("header", "Transcript header is not a valid session header"),
			);
		}
		if (header.id !== sessionId) {
			return Promise.reject(new SessionDeleteVerificationError("identity", "Transcript header id mismatch"));
		}
		if (typeof header.cwd !== "string") {
			return Promise.reject(new SessionDeleteVerificationError("cwd", "Transcript header is missing a cwd"));
		}
		if (path.resolve(header.cwd) !== path.resolve(cwd)) {
			return Promise.reject(new SessionDeleteVerificationError("cwd", "Transcript header cwd mismatch"));
		}
		let ownerLocator: TaskArtifactOwnerLocator | undefined;
		try {
			ownerLocator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, sessionId);
		} catch (error) {
			return Promise.reject(
				new SessionDeleteVerificationError("artifacts", "task_artifact_owner_memory_backend_unsupported", {
					cause: toError(error),
				}),
			);
		}
		if (ownerLocator) {
			return Promise.reject(
				new SessionDeleteVerificationError("artifacts", "task_artifact_owner_memory_backend_unsupported"),
			);
		}
		// Compatible artifact semantics: the memory backend models no directories, so
		// a key at the artifact path is a non-directory sibling that must fail closed
		// rather than be silently treated as an absent artifacts directory.
		const artifactsPath = transcriptPath.slice(0, -6);
		if (artifactsPath !== transcriptPath && this.#files.has(artifactsPath)) {
			return Promise.reject(
				new SessionDeleteVerificationError("artifacts", "Artifact path exists but is not a directory"),
			);
		}
		for (const candidate of [...this.#files.keys()]) {
			if (candidate.startsWith(`${transcriptPath}.spill.`) && isDerivedSessionMemoryFile(candidate, transcriptPath))
				this.#files.delete(candidate);
		}
		this.#files.delete(transcriptPath);
		return Promise.resolve({ kind: "deleted" });
	}

	openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		return new MemorySessionStorageWriter(this, path, options);
	}
	openBufferedWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageBufferedWriter {
		return new MemorySessionStorageWriter(this, path, {
			...options,
			bufferSize: options?.bufferSize ?? SESSION_STORAGE_BUFFERED_WRITER_DEFAULT_BYTES,
		}) as SessionStorageBufferedWriter;
	}

	openStagedWriter(path: string): StagedStreamingWriter {
		return new MemoryStagedStreamingWriter(this, path);
	}
}
