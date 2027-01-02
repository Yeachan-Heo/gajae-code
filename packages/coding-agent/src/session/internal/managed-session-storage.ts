import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	NativeDirectoryTreeSnapshot,
	NativeExactFileIdentity,
	NativeExactUnlinkResult,
	NativeOwnerOnlySecurityResult,
	RecoveryFsFile,
	RecoveryFsIdentity,
	RecoveryFsResult,
	RecoveryFsRetainedCleanupResult,
	RecoveryFsRoot,
} from "@gajae-code/natives";
import { isEnoent, logger } from "@gajae-code/utils";
import { isProcessIncarnation, observeProcessIncarnation } from "../../sdk/broker/process-incarnation";
import {
	canonicalDeviceId,
	canonicalFileId,
	canonicalPersistedDeviceId,
	captureManagedDirectoryIdentity,
	captureManagedFileNoFollow,
	captureManagedFileNoFollowBounded,
	captureManagedFileNoFollowLimit,
	captureManagedFilePrefixNoFollow,
	type DirectoryIdentityResolver,
	I64_ABS_MIN,
	identity,
	isRefsFileSystem,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
	MANAGED_ARTIFACT_MAX_FILES,
	MANAGED_SESSION_READ_RANGE_MAX_BYTES,
	type ManagedFileIdentity,
	type ManagedFileSnapshot,
	sameIdentity,
	U64_MAX,
	validateManagedArtifactTree,
	validateManagedDirectoryIdentity,
	validateNativeSecurityResult,
} from "../../sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../../sdk/session-readonly/scope";
import type { SessionStorageRangeSnapshot, SessionStorageStat } from "../../sdk/session-readonly/storage";
import {
	classifyNativePublishOutcome,
	formatNativePublishDiagnostic,
	mayCleanCurrentStaging,
	type NativePublishOutcome,
} from "./native-publish-outcome";

type NativeManagedSessionStorage = Pick<
	typeof import("@gajae-code/natives"),
	| "applyOwnerOnlyFdSecurity"
	| "applyOwnerOnlyPathSecurity"
	| "createPinnedLockFile"
	| "exactRemoveDirectoryTree"
	| "exactReplaceOwnerOnlyPath"
	| "exactReplacePath"
	| "exactUnlink"
	| "exactUnlinkDirect"
	| "exactUnlinkOpenFile"
	| "publishLinkedFileNoReplace"
	| "openRecoveryFsRootExpected"
	| "publishLinkedFileNoReplaceAsync"
	| "recoverTranscriptRetirements"
	| "renameNoReplacePath"
	| "renameNoReplacePathAsync"
	| "repairOwnerOnlyPathSecurityExpected"
	| "retireTranscript"
	| "snapshotDirectoryTree"
	| "verifyOwnerOnlyFdSecurity"
	| "verifyOwnerOnlyPathSecurity"
	| "verifyOwnerOnlyPathSecurityExpected"
>;

function nativeSessionStorage(): NativeManagedSessionStorage {
	return require("@gajae-code/natives") as NativeManagedSessionStorage;
}

export function managedStoragePlatform(): NodeJS.Platform {
	return ManagedSessionScopeTestHooks.platform ?? process.platform;
}

function managedStorageIdentityResolver(): DirectoryIdentityResolver | undefined {
	return ManagedSessionScopeTestHooks.resolveDirectoryIdentity as DirectoryIdentityResolver | undefined;
}

let activeExactReplaceTransientRetryLimit: number | undefined;

/**
 * Bound the pre-mutation Windows destination-open retries inside the synchronous
 * `operation` (a number of retries after the first open attempt). Retry paths use this
 * so each reattempt fails fast and yields to the event loop instead of repeating the
 * multi-second native lock wait. The override is restored on every exit.
 */
export function withExactReplaceTransientRetryLimit<T>(retryLimit: number, operation: () => T): T {
	if (!Number.isSafeInteger(retryLimit) || retryLimit < 0)
		throw new Error("invalid_exact_replace_transient_retry_limit");
	const previous = activeExactReplaceTransientRetryLimit;
	activeExactReplaceTransientRetryLimit = retryLimit;
	try {
		return operation();
	} finally {
		activeExactReplaceTransientRetryLimit = previous;
	}
}

/** Current transient retry bound, for tests asserting the sync context is restored. */
export function exactReplaceTransientRetryLimitForTests(): number | undefined {
	return activeExactReplaceTransientRetryLimit;
}

const REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES = 64 * 1024;
const PREPARED_RECEIPT_PREFIX = ".gjc-replace-receipt-prepared-";
const REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT = MANAGED_ARTIFACT_MAX_FILES;
const KNOWN_REMNANT_LIMIT = REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT * 2;
const KNOWN_REMNANT_SLOT_LIMIT = REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT;
const KNOWN_REMNANT_DEFERRED_PARENT_LIMIT = 64;
const UNINDEXED_HARD_LINK_ATTEMPT_LIMIT = 128;
export const MANAGED_ARTIFACT_COPY_BATCH_SIZE = 256;
const LOCK_LEASE_MS = 60_000;
const LOCK_HEARTBEAT_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

/**
 * Operator text for a fence rejection during startup, before this process ran anything
 * in the session: the resume itself did not happen, so there is nothing to recover.
 */
export const RESUME_REJECTED_OPERATOR_MESSAGE =
	"Session was resumed by another process; this resume did not run. Retry, or resume a different session.";

/** A pre-mutation append fence rejection: no bytes from this append were written. */
export class ManagedAppendIdentityMismatchError extends Error {
	readonly code = "managed_append_identity_mismatch";
	readonly relativePath: string;
	readonly operatorMessage =
		"Another process changed this session's transcript, so this process stopped saving to it. To continue, reopen the session with /resume (or gjc --resume), or fork it with gjc --fork.";

	constructor(relativePath: string) {
		super("managed_append_identity_mismatch");
		this.name = "ManagedAppendIdentityMismatchError";
		this.relativePath = relativePath;
	}
}

const noticedManagedAppendIdentityMismatches = new WeakSet<object>();

/** Marks a mismatch already surfaced through the session persistence notice. */
export function markManagedAppendIdentityMismatchNoticed(error: unknown): void {
	if (error && typeof error === "object") noticedManagedAppendIdentityMismatches.add(error);
}

/** Whether a mismatch already produced an interactive persistence notice. */
export function isManagedAppendIdentityMismatchNoticed(error: unknown): boolean {
	return !!error && typeof error === "object" && noticedManagedAppendIdentityMismatches.has(error);
}

export class UnreceiptedPublicationError extends Error {
	constructor(
		readonly filename: string,
		readonly mutationState: "committed" | "unknown",
		cause: unknown,
	) {
		super(`Publication of ${filename}: ${mutationState} without a receipt; reconciliation required`, { cause });
		this.name = "UnreceiptedPublicationError";
	}
}

export class ManagedPublishError extends Error {
	readonly classification:
		| "destination_conflict"
		| "atomic_unavailable"
		| "invalid_request"
		| "durability_not_provable"
		| "identity_mismatch"
		| "permission_denied"
		| "io_error"
		| "durability_failed";
	readonly diagnostic: string;
	readonly stagingCleanupSafe: boolean;

	constructor(classification: ManagedPublishError["classification"], outcome: NativePublishOutcome) {
		super(classification);
		this.name = "ManagedPublishError";
		this.classification = classification;
		this.diagnostic = formatNativePublishDiagnostic(outcome);
		this.stagingCleanupSafe = mayCleanCurrentStaging(outcome);
	}
}
export type ManagedReplaceFailureStage = "replacement" | "receipt_cleanup";

export class ManagedReplaceError extends Error {
	readonly code: string;
	readonly cleanupReceiptPath: string;
	/** Which operation failed: the bounded replacement itself, or cleanup of its receipt after publication. */
	readonly stage: ManagedReplaceFailureStage;
	readonly detachedPath: string | undefined;
	readonly retainedSuccessorPath: string | undefined;
	readonly retainedPlaceholderPath: string | undefined;
	readonly retainedUnknownPath: string | undefined;
	/** Path-free Windows NTSTATUS of the underlying pre-mutation failure, when
	 * the native layer preserved one (e.g. `0xC0000043` for a sharing violation). */
	readonly windowsErrorCode: string | undefined;
	/** ACL failure detail: offending principal (account name or SID string).
	 * Present only when code is "acl_present" on Windows exact-replace pre-mutation failures. */
	readonly aclFailurePrincipal: string | undefined;
	/** ACL failure detail: whether the offending ACE is inherited from a parent directory.
	 * Present only when code is "acl_present" on Windows exact-replace pre-mutation failures. */
	readonly aclFailureInherited: boolean | undefined;
	readonly replacementCause: unknown;

	constructor(
		result: NativeExactUnlinkResult,
		cleanupReceiptPath: string,
		stage: ManagedReplaceFailureStage,
		replacementCause?: unknown,
	) {
		const code = result.code ?? "unknown";
		super(`managed_replace_failed:${code}`, replacementCause === undefined ? undefined : { cause: replacementCause });
		this.name = "ManagedReplaceError";
		this.code = code;
		this.cleanupReceiptPath = cleanupReceiptPath;
		this.stage = stage;
		this.detachedPath = result.detachedPath;
		this.retainedSuccessorPath = result.retainedSuccessorPath;
		this.retainedPlaceholderPath = result.retainedPlaceholderPath;
		this.retainedUnknownPath = result.retainedUnknownPath;
		this.windowsErrorCode = result.windowsErrorCode;
		this.aclFailurePrincipal = result.aclFailurePrincipal;
		this.aclFailureInherited = result.aclFailureInherited;
		this.replacementCause = replacementCause;
	}
}

export class ManagedCommittedMutationError extends Error {
	constructor(
		readonly operation: "replace" | "append",
		cause: unknown,
	) {
		super(`managed_${operation}_committed_outcome_uncertain`, { cause });
		this.name = "ManagedCommittedMutationError";
	}
}

/**
 * Codes the native append returns only before it writes: nothing reached the transcript, so they
 * are plain refusals, not an uncertain committed append. `identity_mismatch` is the identity
 * fence's refusal (a change found after the write is `identity_changed_after_write`), and
 * `transcript_busy` a bounded wait for another writer that ran out.
 */
/**
 * A managed append a full device or quota cut short. Part of the record may be on disk,
 * written by this append under the transcript lock; `identity` is the file as it left
 * it, so the caller's repair rewrite can expect its own bytes and still refuse any
 * other writer's change.
 */
export class ManagedAppendNoSpaceError extends Error {
	constructor(
		readonly identity: ManagedFileIdentity,
		options?: { cause?: unknown },
	) {
		super("no_space", options);
		this.name = "ManagedAppendNoSpaceError";
	}
}

/**
 * The native append hit a full device without a validated predecessor identity (an
 * unserialized NFS write). It may have partially mutated the file, but no safe repair
 * fence can be captured; the session must surface repair as unavailable instead of
 * arming a rewrite against its stale expected identity.
 */
export class ManagedAppendRepairUnavailableError extends Error {
	constructor(options?: { cause?: unknown }) {
		super("managed_append_no_space_repair_unavailable", options);
		this.name = "ManagedAppendRepairUnavailableError";
	}
}

/** The native append's failure as an error; a cut-short append keeps the file it left. */
function nativeAppendFailure(result: RecoveryFsResult): Error {
	if (result.code === "no_space") {
		if (result.identity)
			return new ManagedCommittedMutationError(
				"append",
				new ManagedAppendNoSpaceError(managedFileIdentityFromNative(result.identity)),
			);
		return new ManagedCommittedMutationError("append", new ManagedAppendRepairUnavailableError());
	}
	return managedAppendFailure(result.code);
}

const MANAGED_APPEND_PRE_WRITE_CODES = new Set([
	"content_too_large",
	"too_large",
	"header_patch_write_failed",
	"identity_mismatch",
	"transcript_busy",
]);

function managedAppendFailure(code: string | undefined): Error {
	const error = new Error(code ?? "managed_append_failed");
	return code !== undefined && MANAGED_APPEND_PRE_WRITE_CODES.has(code)
		? error
		: new ManagedCommittedMutationError("append", error);
}

function publishFailure(outcome: NativePublishOutcome): ManagedPublishError {
	const classification =
		outcome.reason === "destination_exists"
			? "destination_conflict"
			: outcome.reason === "access_denied" || outcome.reason === "permission_denied"
				? "permission_denied"
				: outcome.reason === "atomic_unavailable"
					? "atomic_unavailable"
					: outcome.reason === "invalid_request"
						? "invalid_request"
						: outcome.reason === "durability_not_provable"
							? "durability_not_provable"
							: outcome.reason === "identity_violation"
								? "identity_mismatch"
								: outcome.reason === "io_failure"
									? "io_error"
									: "durability_failed";
	return new ManagedPublishError(classification, outcome);
}

function exactUnlinkCompleted(result: NativeExactUnlinkResult): boolean {
	return (
		result.ok ||
		(result.code === "cleanup_pending" &&
			result.payloadDurable === true &&
			result.detachedPath !== undefined &&
			result.retainedSuccessorPath === undefined &&
			result.retainedUnknownPath === undefined)
	);
}

export type ManagedTreeRemovalOutcome =
	| { route: "exact"; result: NativeExactUnlinkResult }
	| { route: "retained"; result: RecoveryFsRetainedCleanupResult };

/** Evidence of an attempted removal, not permission to replay or reclaim retained paths. */
export class ManagedTreeRemovalError extends Error {
	constructor(
		readonly targetPath: string,
		readonly expected: NativeDirectoryTreeSnapshot,
		readonly phase: "native_threw" | "native_returned" | "post_effect_authority_check",
		readonly outcome: ManagedTreeRemovalOutcome | undefined,
		readonly authorityCheckFailure?: unknown,
		cause?: unknown,
	) {
		super(
			phase === "post_effect_authority_check"
				? "managed_remove_authority_uncertain"
				: (outcome?.result.code ?? "managed_remove_failed"),
			cause === undefined ? undefined : { cause },
		);
		this.name = "ManagedTreeRemovalError";
	}
}

// Mirrors native directory_tree_transition_name, including bounded-component and replay names.
function managedTreeDetachedPath(targetPath: string): string {
	const basename = path.basename(targetPath);
	if (basename.endsWith(".removing")) return targetPath;
	const detachedName =
		Buffer.byteLength(`${basename}.removing`) <= 255
			? `${basename}.removing`
			: `.gjc-lock-${createHash("sha256").update(basename).digest("hex")}.removing`;
	return path.join(path.dirname(targetPath), detachedName);
}

/** Only direct native durable retirement is certified; retained recoveryPath is evidence only. */
export function classifyManagedTreePayloadRetirement(error: unknown):
	| {
			kind: "payload_retired";
			detachedPath: string;
			retainedPlaceholderPath: string | undefined;
			evidence: ManagedTreeRemovalError;
	  }
	| undefined {
	if (!(error instanceof ManagedTreeRemovalError) || error.phase !== "native_returned") return undefined;
	if (error.outcome?.route !== "exact") return undefined;
	const result = error.outcome.result;
	if (
		result.ok ||
		!exactUnlinkCompleted(result) ||
		result.detachedPath === undefined ||
		result.detachedPath !== managedTreeDetachedPath(error.targetPath)
	)
		return undefined;
	return {
		kind: "payload_retired",
		detachedPath: result.detachedPath,
		retainedPlaceholderPath: result.retainedPlaceholderPath,
		evidence: error,
	};
}

/** Test-only observation seam after the native effect and before binding verification. */
export const ManagedTreeRemovalTestHooks: {
	afterNativeRemoval?: (targetPath: string, outcome: ManagedTreeRemovalOutcome) => void;
} = {};

/** Test-only seam to run the path-backed (non-retained-authority) implementation on any platform. */
export const ManagedSessionStorageTestHooks: {
	forcePathBacked?: boolean;
	afterReplaceStep?: (
		step:
			| "staging"
			| "prepared-receipt"
			| "marker-before-receipt"
			| "receipt-pending"
			| "pending-work"
			| "cleanup-receipt"
			| "replaced"
			| "receipt-retired"
			| "pending-work-retired",
		destination: string,
	) => void;
} = {};

class ReplacementReceiptCaptureDeferredError extends Error {
	constructor(
		readonly receiptPath: string,
		cause: Error,
	) {
		super("managed_replace_receipt_capture_deferred", { cause });
		this.name = "ReplacementReceiptCaptureDeferredError";
	}
}

/**
 * A refused replacement's staging copy could not be reclaimed. Unlike other deferred receipt
 * cleanup, this must block the next mutation: continuing into another replacement would stage a
 * fresh transcript-sized copy while the previous one and its receipt are still present.
 */
export class RefusedReplacementCleanupPendingError extends Error {
	constructor() {
		super("managed_replace_receipt_cleanup_pending:io_error");
		this.name = "RefusedReplacementCleanupPendingError";
	}
}

function isRetryableReplacementReceiptCleanupError(error: unknown): boolean {
	return (
		error instanceof ReplacementReceiptCaptureDeferredError ||
		(error instanceof Error &&
			(error.message === "managed_replace_receipt_cleanup_pending:io_error" ||
				error.message === "managed_replace_receipt_cleanup_pending:access_denied"))
	);
}

/**
 * A receipt retirement slot is named only from the receipt and predecessor
 * identities, so every process sharing a managed scope — the publisher retiring
 * its own receipt and each peer reconciler that listed it — claims the same
 * slot. Native exact-unlink reports `quarantine_collision` from its no-replace
 * claim before any rename, so a collision that carries no detached or retained
 * path proves only that a peer owns the retirement right now: this process
 * changed nothing, the receipt stays where a later reconciliation finds it, and
 * the unrelated mutation that triggered the scan must not fail.
 */
function isPeerOwnedReceiptRetirement(result: NativeExactUnlinkResult): boolean {
	return (
		!result.ok &&
		result.code === "quarantine_collision" &&
		result.detachedPath === undefined &&
		result.retainedSuccessorPath === undefined &&
		result.retainedPlaceholderPath === undefined &&
		result.retainedUnknownPath === undefined
	);
}

/** A same-filesystem rename updates the moved root's ctime but no other tree identity. */
function sameDirectoryTreeSnapshotAfterRename(
	left: NativeDirectoryTreeSnapshot,
	right: NativeDirectoryTreeSnapshot,
): boolean {
	return (
		left.rootDev === right.rootDev &&
		left.rootIno === right.rootIno &&
		left.entries.length === right.entries.length &&
		left.entries.every((entry, index) => {
			const other = right.entries[index];
			return (
				other !== undefined &&
				entry.relativePath === other.relativePath &&
				entry.kind === other.kind &&
				entry.dev === other.dev &&
				entry.ino === other.ino &&
				entry.nlink === other.nlink &&
				entry.size === other.size &&
				entry.mtimeNs === other.mtimeNs &&
				(entry.relativePath === "" || entry.ctimeNs === other.ctimeNs) &&
				entry.sha256 === other.sha256
			);
		})
	);
}

/** A managed move outcome that reports whether the mutation is known not to have committed. */
export class ManagedTreeMoveOutcomeError extends Error {
	constructor(
		message: string,
		readonly stagingCleanupSafe: boolean,
	) {
		super(message);
	}
}

/** Cleanup is safe only when the native move reports that it did not commit. */
export function mayCleanManagedTreeStaging(error: unknown): boolean {
	return !(error instanceof ManagedTreeMoveOutcomeError) || error.stagingCleanupSafe;
}

/**
 * A filesystem that implements no `renameat2` rename flag at all rejects the no-replace publish
 * before mutating anything: NFS answers `EINVAL` (`invalid_request`) and kernels older than 3.15
 * answer `ENOSYS` (`atomic_unavailable`). Only those two pre-mutation outcomes authorize the
 * `linkat` stand-in; every other failure describes a publish that was actually attempted, and
 * retrying it under a different primitive could publish twice.
 */
export function renameFlagsUnsupported(outcome: NativePublishOutcome): boolean {
	return (
		!outcome.ok &&
		mayCleanCurrentStaging(outcome) &&
		(outcome.reason === "atomic_unavailable" || outcome.reason === "invalid_request")
	);
}

export type ManagedSessionSecurityPolicy = "default" | "windows-existing-verify-first";

export type ManagedStorageFailure =
	| "migration_busy"
	| "binding_conflict"
	| "binding_invalid"
	| "destination_conflict"
	| "source_changed"
	| "unsafe_artifacts"
	| "artifact_capacity_exceeded"
	| "durability_failed"
	| "atomic_unavailable"
	| "durability_not_provable"
	| "migration_retired"
	| "managed_storage_unsupported";

export interface ManagedStorageLock {
	path: string;
	attemptId: string;
	assertOwned(): void;
	release(): Promise<void>;
}

/**
 * Post-operation evidence for one managed append. `descriptor` is the
 * `SessionStorageStat`-shaped snapshot of the retained/successor object captured
 * AFTER the append has been synchronized (never a pathname `statSync`); `identity`
 * carries the same fields as the object identity. The SessionManager feeds
 * `descriptor` directly into the commit-marker snapshot.
 */
export interface ManagedAppendReceipt {
	descriptor: SessionStorageStat;
	identity: ManagedFileIdentity;
}

function sameManagedIdentity(left: ManagedFileIdentity, right: ManagedFileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

export interface ManagedBoundedAppendExpectation {
	readonly dev: string;
	readonly ino: string;
	readonly nlink: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly sha256: string;
}

function managedFileIdentityFromNative(identity: RecoveryFsIdentity): ManagedFileIdentity {
	return {
		dev: canonicalDeviceId(BigInt(identity.dev)),
		ino: canonicalFileId(BigInt(identity.ino)),
		nlink: BigInt(identity.nlink),
		size: Number(identity.size),
		mtimeNs: BigInt(identity.mtimeNs),
		ctimeNs: BigInt(identity.ctimeNs),
		...(identity.sha256 ? { sha256: identity.sha256 } : {}),
	};
}

function managedAppendReceiptFromIdentity(identity: ManagedFileIdentity): ManagedAppendReceipt {
	return {
		identity,
		descriptor: {
			dev: identity.dev,
			ino: identity.ino,
			nlink: identity.nlink,
			size: identity.size,
			mtimeMs: Number(identity.mtimeNs) / 1_000_000,
			mtimeNs: identity.mtimeNs,
			ctimeNs: identity.ctimeNs,
			mtime: new Date(Number(identity.mtimeNs) / 1_000_000),
			isFile: true,
		},
	};
}

type SerializedReplacementIdentity = {
	dev: string;
	ino: string;
	nlink: string;
	size: string;
	mtimeNs: string;
	ctimeNs: string;
	sha256: string;
};

type ReplacementCleanupReceipt = {
	version: 3;
	staging: string;
	destination: string;
	successor: SerializedReplacementIdentity;
	predecessor: SerializedReplacementIdentity;
	publisher?: ReplacementReceiptPublisher;
};

type ReplacementReceiptPublisher = {
	attemptId: string;
	ownerId: string;
	pid: number;
	incarnation: string;
	host: string;
};

// A process can contain multiple JS isolates. Only this exact owner may infer
// that an absent local attempt has settled; another isolate's empty set is not
// evidence that its sibling has finished publishing.
const replacementPublisherOwnerId = randomUUID();
const activeReplacementAttempts = new Set<string>();
// Attempts this isolate saw refused at the destination lock, before the exact replacement renamed
// anything, whose staging copy could not be removed and whose receipt was kept: the only copies
// reconciliation may reclaim, as nothing else proves a copy was never published and its writer is
// done with it. Keyed by attempt id; an empty map after a restart leaves any residue to the old
// receipt handling.
const refusedReplacementCopies = new Map<string, { staging: string; successor: ManagedFileSnapshot["identity"] }>();

/** The attempts whose refused copies this isolate still records, for tests. */
export function refusedReplacementCopyAttemptsForTests(): string[] {
	return [...refusedReplacementCopies.keys()];
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Exact quarantine names used when native exact-unlink leaves a scrubbed lock inode. */
export function isManagedLockQuarantineName(name: string): boolean {
	const prefix = ".gjc-lock-";
	const suffix = ".stale";
	return (
		name.startsWith(prefix) && name.endsWith(suffix) && UUID_PATTERN.test(name.slice(prefix.length, -suffix.length))
	);
}

const PINNED_LOCK_STAGING_NAME = /^\.gjc-pinned-lock-stage-[0-9a-f]{1,16}-[0-9a-f]{1,16}-[0-9a-f]{1,32}$/u;

/** Private staging names used by native pinned-lock publication before its no-replace rename. */
export function isPinnedLockStagingName(name: string): boolean {
	return PINNED_LOCK_STAGING_NAME.test(name);
}

function replacementReceiptPublisher(bytes: Uint8Array): ReplacementReceiptPublisher | undefined {
	let record: Record<string, unknown> | undefined;
	try {
		record = asRecord(JSON.parse(Buffer.from(bytes).toString("utf8")));
	} catch {
		return undefined;
	}
	if (!record || !Object.hasOwn(record, "publisher")) return undefined;
	const publisher = asRecord(record.publisher);
	if (
		!publisher ||
		typeof publisher.attemptId !== "string" ||
		!UUID_PATTERN.test(publisher.attemptId) ||
		typeof publisher.ownerId !== "string" ||
		!UUID_PATTERN.test(publisher.ownerId) ||
		!Number.isSafeInteger(publisher.pid) ||
		Number(publisher.pid) <= 0 ||
		Number(publisher.pid) > 0x7fff_ffff ||
		!isProcessIncarnation(publisher.incarnation) ||
		typeof publisher.host !== "string" ||
		!publisher.host ||
		typeof record.destination !== "string" ||
		typeof record.staging !== "string" ||
		path.resolve(record.staging) !==
			path.join(
				path.dirname(path.resolve(record.destination)),
				`.${path.basename(record.destination)}.${publisher.attemptId}.replacement`,
			)
	)
		throw new Error("managed_replace_cleanup_receipt_invalid");
	return publisher as ReplacementReceiptPublisher;
}

/** Unknown/remote/stopped owners retain their receipt; elapsed time is not death proof. */
function replacementReceiptIsOwned(bytes: Uint8Array): boolean {
	const publisher = replacementReceiptPublisher(bytes);
	if (!publisher) return false;
	if (publisher.host !== os.hostname()) return true;
	if (publisher.pid === process.pid && publisher.ownerId === replacementPublisherOwnerId)
		return activeReplacementAttempts.has(publisher.attemptId);
	const observed = observeProcessIncarnation(publisher.pid);
	if (observed.status === "absent") return false;
	return observed.status !== "present" || observed.incarnation === publisher.incarnation;
}

/**
 * Prepared receipts carry their publisher once written. Incomplete or malformed
 * evidence names no owner, so it is retained: a paused live writer must never
 * lose its prepared file, and one bad file must never fail a save or pass.
 */
function preparedReceiptRemovalIsRetained(bytes: Uint8Array): boolean {
	const parsed = parseReplacementCleanupReceipt(bytes);
	if (!parsed?.publisher) return true;
	try {
		return replacementReceiptIsOwned(bytes);
	} catch {
		return true;
	}
}

function pendingWorkMarkerReceiptIdentity(markerPath: string): PendingWorkReceiptIdentity | undefined {
	const match = PENDING_WORK_MARKER_NAME.exec(path.basename(markerPath));
	const identity = match?.[1]?.split("-");
	if (identity?.length !== 2 || !identity[0] || !identity[1]) return undefined;
	return { dev: BigInt(`0x${identity[0]}`), ino: BigInt(`0x${identity[1]}`) };
}

/** Only positive local process-incarnation evidence proves a mismatched receipt's publisher is stale. */
function replacementReceiptPublisherIsVerifiedDead(bytes: Uint8Array): boolean {
	const publisher = replacementReceiptPublisher(bytes);
	if (!publisher || publisher.host !== os.hostname()) return false;
	if (publisher.pid === process.pid && publisher.ownerId === replacementPublisherOwnerId) return false;
	const observed = observeProcessIncarnation(publisher.pid);
	return (
		observed.status === "absent" || (observed.status === "present" && observed.incarnation !== publisher.incarnation)
	);
}

type LegacyReplacementCleanupIdentity = {
	dev: bigint;
	ino: bigint;
	nlink: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	sha256: string;
};

function parseCanonicalU64(value: unknown): bigint | undefined {
	if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 20) return undefined;
	const parsed = BigInt(value);
	return parsed <= U64_MAX ? parsed : undefined;
}

function parseFileId(value: unknown): bigint | undefined {
	const canonical = parseCanonicalU64(value);
	if (canonical !== undefined) return canonical;
	if (typeof value !== "string" || !/^-[1-9][0-9]*$/.test(value) || value.length > 20) return undefined;
	const parsed = BigInt(value);
	return parsed >= -I64_ABS_MIN ? canonicalFileId(parsed) : undefined;
}

function parseFileIdHex(value: string): bigint | undefined {
	if (/^(0|[1-9a-f][0-9a-f]*)$/.test(value) && value.length <= 16) return BigInt(`0x${value}`);
	if (!/^-[1-9a-f][0-9a-f]*$/.test(value) || value.length > 17) return undefined;
	const magnitude = BigInt(`0x${value.slice(1)}`);
	return magnitude <= I64_ABS_MIN ? canonicalFileId(-magnitude) : undefined;
}

/** Decode a persisted device id, including base-version sign-extended Windows serials. */
function parsePersistedDeviceId(value: unknown): bigint | undefined {
	const parsed = parseFileId(value);
	if (parsed === undefined) return undefined;
	try {
		return canonicalPersistedDeviceId(parsed, managedStoragePlatform());
	} catch {
		return undefined;
	}
}

function parsePersistedDeviceIdHex(value: string): bigint | undefined {
	const parsed = parseFileIdHex(value);
	if (parsed === undefined) return undefined;
	try {
		return canonicalPersistedDeviceId(parsed, managedStoragePlatform());
	} catch {
		return undefined;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function legacyReplacementCleanupReceiptBinding(
	name: string,
): { dev: bigint; ino: bigint; encodedDev: string; encodedIno: string } | undefined {
	const match = /^\.gjc-replace-cleanup-(-?(?:0|[1-9a-f][0-9a-f]*))-(-?(?:0|[1-9a-f][0-9a-f]*))\.json$/.exec(name);
	if (!match?.[1] || !match[2]) return undefined;
	const dev = parsePersistedDeviceIdHex(match[1]);
	const ino = parseFileIdHex(match[2]);
	return dev !== undefined && ino !== undefined ? { dev, ino, encodedDev: match[1], encodedIno: match[2] } : undefined;
}

function parseLegacyReplacementCleanupIdentity(value: unknown): LegacyReplacementCleanupIdentity | undefined {
	const identity = asRecord(value);
	if (!identity) return undefined;
	const dev = parsePersistedDeviceId(identity.dev);
	const ino = parseFileId(identity.ino);
	const nlink = parseCanonicalU64(identity.nlink);
	const size = parseCanonicalU64(identity.size);
	const mtimeNs = parseCanonicalU64(identity.mtimeNs);
	const ctimeNs = parseCanonicalU64(identity.ctimeNs);
	const sha256 = identity.sha256;
	if (
		dev === undefined ||
		ino === undefined ||
		nlink === undefined ||
		size === undefined ||
		mtimeNs === undefined ||
		ctimeNs === undefined ||
		typeof sha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(sha256)
	)
		return undefined;
	return { dev, ino, nlink, size, mtimeNs, ctimeNs, sha256 };
}

function parseLegacyReplacementCleanupReceipt(
	bytes: Uint8Array,
): { predecessor: string; successor: string; identity: LegacyReplacementCleanupIdentity } | undefined {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
	} catch {
		return undefined;
	}
	const receipt = asRecord(value);
	if (receipt?.version !== 1 || typeof receipt.predecessor !== "string" || typeof receipt.successor !== "string")
		return undefined;
	const identity = parseLegacyReplacementCleanupIdentity(receipt.identity);
	return identity ? { predecessor: receipt.predecessor, successor: receipt.successor, identity } : undefined;
}

type ReplacementReceiptBinding = {
	predecessor: { dev: bigint; ino: bigint };
	receipt: { dev: bigint; ino: bigint };
};

function replacementCleanupReceiptBinding(name: string): ReplacementReceiptBinding | undefined {
	const match =
		/^\.gjc-replace-(?:cleanup|receipt-pending)-(-?(?:0|[1-9a-f][0-9a-f]*))-(-?(?:0|[1-9a-f][0-9a-f]*))-receipt-(-?(?:0|[1-9a-f][0-9a-f]*))-(-?(?:0|[1-9a-f][0-9a-f]*))\.json$/.exec(
			name,
		);
	if (!match?.[1] || !match[2] || !match[3] || !match[4]) return undefined;
	const predecessor = { dev: parsePersistedDeviceIdHex(match[1]), ino: parseFileIdHex(match[2]) };
	const receipt = { dev: parsePersistedDeviceIdHex(match[3]), ino: parseFileIdHex(match[4]) };
	return predecessor.dev !== undefined &&
		predecessor.ino !== undefined &&
		receipt.dev !== undefined &&
		receipt.ino !== undefined
		? { predecessor: { dev: predecessor.dev, ino: predecessor.ino }, receipt: { dev: receipt.dev, ino: receipt.ino } }
		: undefined;
}

function parseReplacementIdentity(value: unknown): ManagedFileSnapshot["identity"] | undefined {
	const identity = asRecord(value);
	if (!identity) return undefined;
	const dev = parsePersistedDeviceId(identity.dev);
	const ino = parseFileId(identity.ino);
	const nlink = parseCanonicalU64(identity.nlink);
	const size = parseCanonicalU64(identity.size);
	const mtimeNs = parseCanonicalU64(identity.mtimeNs);
	const ctimeNs = parseCanonicalU64(identity.ctimeNs);
	const sha256 = identity.sha256;
	if (
		dev === undefined ||
		ino === undefined ||
		nlink === undefined ||
		size === undefined ||
		size > BigInt(Number.MAX_SAFE_INTEGER) ||
		mtimeNs === undefined ||
		ctimeNs === undefined ||
		typeof sha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(sha256)
	)
		return undefined;
	return {
		dev,
		ino,
		nlink,
		size: Number(size),
		mtimeNs,
		ctimeNs,
		sha256,
	};
}

function parseReplacementCleanupReceipt(bytes: Uint8Array): ReplacementCleanupReceipt | undefined {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
	} catch {
		return undefined;
	}
	const receipt = asRecord(value);
	if (
		receipt?.version !== 3 ||
		typeof receipt.staging !== "string" ||
		typeof receipt.destination !== "string" ||
		!parseReplacementIdentity(receipt.successor) ||
		!parseReplacementIdentity(receipt.predecessor)
	)
		return undefined;
	return receipt as ReplacementCleanupReceipt;
}

function serializeReplacementIdentity(identity: ManagedFileSnapshot["identity"]): SerializedReplacementIdentity {
	return {
		dev: canonicalDeviceId(identity.dev).toString(),
		ino: canonicalFileId(identity.ino).toString(),
		nlink: identity.nlink.toString(),
		size: String(identity.size),
		mtimeNs: identity.mtimeNs.toString(),
		ctimeNs: identity.ctimeNs.toString(),
		sha256: identity.sha256,
	};
}

function replacementReceiptPath(
	baseDir: string,
	predecessor: { dev: bigint; ino: bigint },
	receipt: { dev: bigint; ino: bigint },
	phase: "cleanup" | "receipt-pending" = "cleanup",
): string {
	return path.join(
		baseDir,
		`.gjc-replace-${phase}-${canonicalDeviceId(predecessor.dev).toString(16)}-${canonicalFileId(predecessor.ino).toString(16)}-receipt-${canonicalDeviceId(receipt.dev).toString(16)}-${canonicalFileId(receipt.ino).toString(16)}.json`,
	);
}

const PENDING_WORK_ROOT_NAME = ".gjc-pending-work";
const PENDING_WORK_MARKER_MAX_BYTES = 4 * 1024;
const PENDING_WORK_MARKER_NAME = /^\.marker-([0-9a-f]{1,16}-[0-9a-f]{1,16})\.json$/;
const PENDING_WORK_KEY_DIR_NAME = /^[0-9a-f]{64}$/;
const PENDING_WORK_TEMP_NAME = /^\.tmp-[1-9][0-9]*-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PENDING_WORK_ORPHAN_SWEEP_ROOTS = 64;
const PENDING_WORK_ORPHAN_SWEEP_ENTRIES = 512;
const PENDING_WORK_PARENT_COMPONENT_LENGTH_LIMIT = 1024;

type RegisteredPendingWorkMarker = {
	readonly keyDir: string;
	readonly markerPath: string;
	readonly markerIdentity: PendingWorkReceiptIdentity;
};

interface PendingWorkMarkerNames {
	readonly pendingName?: string;
	readonly cleanupName?: string;
	readonly parentComponents?: readonly string[];
	readonly preparedName?: string;
}

type PendingWorkReceiptIdentity = { readonly dev: bigint; readonly ino: bigint };

type PendingReceiptReconcileResult = {
	readonly predecessor: PendingWorkReceiptIdentity;
	readonly receiptIdentity: PendingWorkReceiptIdentity;
};

type PendingWorkMarkerAuthority = {
	readonly canonicalPath: string;
};

type LoadedPendingWorkMarker = {
	readonly markerPath: string;
	readonly keyDir: string;
	readonly parentPath: string;
	readonly marker: PendingWorkMarkerNames;
	readonly identity: ManagedFileSnapshot["identity"];
};

function pendingWorkInvalid(): Error {
	return new Error("managed_replace_cleanup_receipt_invalid");
}

function lstatMaybeSync(pathname: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(pathname);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function lstatBigIntMaybeSync(pathname: string): fs.BigIntStats | undefined {
	try {
		return fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function pendingWorkMarkerAuthorityUnsafe(authority: ManagedDirectoryRoot, baseDir: string): boolean {
	if (authority.canonicalPath === baseDir) return true;
	if (lstatMaybeSync(path.join(authority.canonicalPath, ".gjc-managed-session-internal")) !== undefined) return true;
	return false;
}

/** Choose one out-of-tree marker authority shared by a configured root and its nested destinations. */
function selectPendingWorkRoot(
	root: ManagedDirectoryRoot,
	profileAgentDir: string | undefined,
	baseDir: string,
): ManagedDirectoryRoot | undefined {
	const candidates: ManagedDirectoryRoot[] = [];
	if (profileAgentDir) {
		try {
			candidates.push(
				path.resolve(profileAgentDir) === root.canonicalPath ? root : managedDirectoryRoot(profileAgentDir),
			);
		} catch {
			// A missing profile directory leaves only the supplied store root candidate.
		}
	}
	candidates.push(root);
	for (const candidate of candidates) {
		try {
			if (relativeWithinManagedRoot(candidate.canonicalPath, baseDir).length === 0) continue;
			if (pendingWorkMarkerAuthorityUnsafe(candidate, baseDir)) continue;
			if (!pendingWorkMarkerParentRepresentable(candidate, baseDir)) continue;
			return candidate;
		} catch {
			// Candidates that do not contain the bound parent cannot key this parent safely.
		}
	}
	return undefined;
}

function pendingWorkReceiptKey(receipt: PendingWorkReceiptIdentity): string {
	return `${canonicalDeviceId(receipt.dev, managedStoragePlatform()).toString(16)}-${canonicalFileId(receipt.ino).toString(16)}`;
}

function pendingWorkRootPath(root: PendingWorkMarkerAuthority): string {
	return path.join(root.canonicalPath, PENDING_WORK_ROOT_NAME);
}

function isHardLinkEvidenceError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return (
		error.message === "source_changed" ||
		error.message === "hard_link" ||
		code === "source_changed" ||
		code === "hard_link"
	);
}

function matchesReplacementSuccessor(named: fs.BigIntStats, successor: ManagedFileSnapshot["identity"]): boolean {
	return (
		named.isFile() &&
		!named.isSymbolicLink() &&
		canonicalDeviceId(named.dev, managedStoragePlatform()) === successor.dev &&
		canonicalFileId(named.ino) === successor.ino &&
		named.size === BigInt(successor.size) &&
		named.mtimeNs === successor.mtimeNs
	);
}

function pendingWorkParentKeyForComponents(components: readonly string[]): string {
	return createHash("sha256")
		.update(`pending-work-v1\0${JSON.stringify(components)}`)
		.digest("hex");
}

function pendingWorkParentKey(root: PendingWorkMarkerAuthority, parent: string): string {
	return pendingWorkParentKeyForComponents(relativeWithinManagedRoot(root.canonicalPath, parent));
}

function pendingWorkParentPath(root: PendingWorkMarkerAuthority, components: readonly string[]): string {
	const validated = validatePendingWorkParentComponents(components);
	const resolved = path.resolve(root.canonicalPath, ...validated);
	const relative = relativeWithinManagedRoot(root.canonicalPath, resolved);
	if (relative.length !== validated.length || relative.some((part, index) => part !== validated[index]))
		throw pendingWorkInvalid();
	return resolved;
}

function pendingWorkKeyDir(root: PendingWorkMarkerAuthority, parent: string): string {
	return path.join(pendingWorkRootPath(root), pendingWorkParentKey(root, parent));
}

function isSafePendingReceiptBasename(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 255 &&
		!value.includes("/") &&
		!value.includes("\\") &&
		value === path.basename(value) &&
		value !== "." &&
		value !== ".." &&
		value.startsWith(".gjc-replace-receipt-pending-") &&
		value.endsWith(".json")
	);
}

function isSafeCleanupReceiptBasename(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 255 &&
		!value.includes("/") &&
		!value.includes("\\") &&
		value === path.basename(value) &&
		value.startsWith(".gjc-replace-cleanup-") &&
		replacementCleanupReceiptBinding(value) !== undefined
	);
}

function validPendingWorkParentComponents(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const components: string[] = [];
	let length = 0;
	for (const component of value) {
		if (
			typeof component !== "string" ||
			component.length === 0 ||
			component === "." ||
			component === ".." ||
			component.includes("\0") ||
			component.includes("/") ||
			(managedStoragePlatform() === "win32" && component.includes("\\"))
		)
			return undefined;
		if (Buffer.from(component, "utf8").toString("utf8") !== component) return undefined;
		try {
			if (JSON.parse(JSON.stringify(component)) !== component) return undefined;
		} catch {
			return undefined;
		}
		length += component.length + (components.length === 0 ? 0 : 1);
		if (length > PENDING_WORK_PARENT_COMPONENT_LENGTH_LIMIT) return undefined;
		components.push(component);
	}
	return components;
}

function validatePendingWorkParentComponents(value: unknown): readonly string[] {
	const components = validPendingWorkParentComponents(value);
	if (!components) throw pendingWorkInvalid();
	return components;
}

function pendingWorkMarkerPathLimit(): number {
	const platform = managedStoragePlatform();
	if (platform === "win32") return 32766;
	if (platform === "darwin") return 1023;
	return 4095;
}

function pendingWorkMarkerPathLength(value: string): number {
	return managedStoragePlatform() === "win32" ? value.length : Buffer.byteLength(value, "utf8");
}

function pendingWorkMarkerParentRepresentableForComponents(
	rootPath: string,
	parent: string,
	components: readonly string[],
): boolean {
	const markerRoot = path.join(rootPath, PENDING_WORK_ROOT_NAME);
	const keyDir = path.join(markerRoot, pendingWorkParentKeyForComponents(components));
	const maxMarkerName = `.marker-${U64_MAX.toString(16)}-${U64_MAX.toString(16)}.json`;
	const maxTempName = `.tmp-${"9".repeat(10)}-00000000-0000-0000-0000-000000000000`;
	const worstPath =
		path.join(keyDir, maxMarkerName).length >= path.join(keyDir, maxTempName).length
			? path.join(keyDir, maxMarkerName)
			: path.join(keyDir, maxTempName);
	if (pendingWorkMarkerPathLength(worstPath) > pendingWorkMarkerPathLimit()) return false;
	const maxPendingName = `.gjc-replace-receipt-pending-${U64_MAX.toString(16)}-${U64_MAX.toString(16)}-receipt-${U64_MAX.toString(16)}-${U64_MAX.toString(16)}.json`;
	const maxCleanupName = `.gjc-replace-cleanup-${U64_MAX.toString(16)}-${U64_MAX.toString(16)}-receipt-${U64_MAX.toString(16)}-${U64_MAX.toString(16)}.json`;
	const maxPreparedName = `.gjc-replace-receipt-prepared-00000000-0000-0000-0000-000000000000.json`;
	if (
		pendingWorkMarkerPathLength(path.join(parent, maxPendingName)) > pendingWorkMarkerPathLimit() ||
		pendingWorkMarkerPathLength(path.join(parent, maxCleanupName)) > pendingWorkMarkerPathLimit()
	)
		return false;
	const serialized = serializePendingWorkMarker({
		pendingName: maxPendingName,
		cleanupName: maxCleanupName,
		preparedName: maxPreparedName,
		parentComponents: components,
	});
	return serialized.byteLength <= PENDING_WORK_MARKER_MAX_BYTES;
}

function pendingWorkMarkerParentRepresentable(root: ManagedDirectoryRoot, parent: string): boolean {
	let components: readonly string[] | undefined;
	try {
		components = validPendingWorkParentComponents(managedRelativePath(root, parent));
	} catch {
		return false;
	}
	if (!components) return false;
	return pendingWorkMarkerParentRepresentableForComponents(root.canonicalPath, parent, components);
}

function pendingWorkAncestorComponents(rootPath: string, parentPath: string): readonly string[] | undefined {
	const relative = path.relative(rootPath, parentPath);
	if (!relative || path.isAbsolute(relative)) return undefined;
	const components = relative.split(path.sep);
	if (components.includes("..")) return undefined;
	return validPendingWorkParentComponents(components);
}

function pendingWorkDirectorySecure(pathname: string, named: fs.BigIntStats): boolean {
	if (!named.isDirectory() || named.isSymbolicLink()) return false;
	try {
		const verified = validateNativeSecurityResult(
			nativeSessionStorage().verifyOwnerOnlyPathSecurity(pathname, "directory"),
			"verify",
			"directory",
		);
		return verified.ok;
	} catch {
		return false;
	}
}

function isSafePreparedReceiptBasename(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 255 &&
		!value.includes("/") &&
		!value.includes("\\") &&
		value === path.basename(value) &&
		value !== "." &&
		value !== ".." &&
		value.startsWith(PREPARED_RECEIPT_PREFIX) &&
		value.endsWith(".json")
	);
}

function validatePendingWorkMarkerNames(names: PendingWorkMarkerNames): PendingWorkMarkerNames {
	const parentComponents = validatePendingWorkParentComponents(names.parentComponents);
	if (names.pendingName !== undefined && !isSafePendingReceiptBasename(names.pendingName)) throw pendingWorkInvalid();
	if (names.cleanupName !== undefined && !isSafeCleanupReceiptBasename(names.cleanupName)) throw pendingWorkInvalid();
	if (names.preparedName !== undefined && !isSafePreparedReceiptBasename(names.preparedName))
		throw pendingWorkInvalid();
	if (names.pendingName === undefined && names.cleanupName === undefined) throw pendingWorkInvalid();
	if (names.pendingName !== undefined && names.cleanupName !== undefined) {
		const pendingBinding = replacementCleanupReceiptBinding(names.pendingName);
		const cleanupBinding = replacementCleanupReceiptBinding(names.cleanupName);
		if (pendingBinding && cleanupBinding) {
			if (
				pendingBinding.predecessor.dev !== cleanupBinding.predecessor.dev ||
				pendingBinding.predecessor.ino !== cleanupBinding.predecessor.ino ||
				pendingBinding.receipt.dev !== cleanupBinding.receipt.dev ||
				pendingBinding.receipt.ino !== cleanupBinding.receipt.ino
			)
				throw pendingWorkInvalid();
		}
	}
	return {
		...(names.pendingName === undefined ? {} : { pendingName: names.pendingName }),
		...(names.cleanupName === undefined ? {} : { cleanupName: names.cleanupName }),
		...(names.preparedName === undefined ? {} : { preparedName: names.preparedName }),
		parentComponents,
	};
}

function serializePendingWorkMarker(names: PendingWorkMarkerNames): Buffer {
	return Buffer.from(
		JSON.stringify({
			version: 1,
			...(names.pendingName === undefined ? {} : { pendingName: names.pendingName }),
			...(names.cleanupName === undefined ? {} : { cleanupName: names.cleanupName }),
			...(names.preparedName === undefined ? {} : { preparedName: names.preparedName }),
			...(names.parentComponents === undefined ? {} : { parentComponents: names.parentComponents }),
		}),
	);
}

function parsePendingWorkMarker(bytes: Uint8Array): PendingWorkMarkerNames {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(bytes).toString("utf8"));
	} catch {
		throw pendingWorkInvalid();
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw pendingWorkInvalid();
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (
		record.version !== 1 ||
		keys.some(
			key =>
				key !== "version" &&
				key !== "pendingName" &&
				key !== "cleanupName" &&
				key !== "preparedName" &&
				key !== "parentComponents",
		)
	)
		throw pendingWorkInvalid();
	return validatePendingWorkMarkerNames({
		...(record.pendingName === undefined ? {} : { pendingName: record.pendingName as string }),
		...(record.cleanupName === undefined ? {} : { cleanupName: record.cleanupName as string }),
		...(record.preparedName === undefined ? {} : { preparedName: record.preparedName as string }),
		...(record.parentComponents === undefined ? {} : { parentComponents: record.parentComponents as string[] }),
	});
}

function capturePendingWorkMarker(pathname: string): ManagedFileSnapshot | undefined {
	try {
		return captureManagedFileNoFollowBounded(pathname, PENDING_WORK_MARKER_MAX_BYTES);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		if (error instanceof Error && error.message === "source_changed") {
			if (!lstatMaybeSync(pathname)) return undefined;
		}
		throw error;
	}
}

function capturePendingWorkMarkerStrict(pathname: string): ManagedFileSnapshot | undefined {
	try {
		return capturePendingWorkMarker(pathname);
	} catch {
		throw pendingWorkInvalid();
	}
}

function samePendingWorkMarkerNames(left: PendingWorkMarkerNames, right: PendingWorkMarkerNames): boolean {
	const leftComponents = left.parentComponents;
	const rightComponents = right.parentComponents;
	return (
		left.pendingName === right.pendingName &&
		left.cleanupName === right.cleanupName &&
		left.preparedName === right.preparedName &&
		((leftComponents === undefined && rightComponents === undefined) ||
			(leftComponents !== undefined &&
				rightComponents !== undefined &&
				leftComponents.length === rightComponents.length &&
				leftComponents.every((component, index) => component === rightComponents[index])))
	);
}

function pendingWorkReferencedStat(pathname: string): fs.BigIntStats | undefined {
	try {
		return lstatBigIntMaybeSync(pathname);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return undefined;
		throw error;
	}
}

function pendingWorkPathExists(baseDir: string, name: string): boolean {
	return pendingWorkReferencedStat(path.join(baseDir, name)) !== undefined;
}

function ensurePendingWorkKeyDirectory(
	root: ManagedDirectoryRoot,
	parent: string,
	policy: ManagedSessionSecurityPolicy,
): { readonly markerRoot: string; readonly keyDir: string } {
	const markerRoot = pendingWorkRootPath(root);
	const rootStat = lstatMaybeSync(markerRoot);
	if (rootStat) {
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw pendingWorkInvalid();
	} else {
		ensureManagedDirectory(markerRoot, root, policy);
		fsyncDirectory(root.canonicalPath);
	}
	const keyDir = pendingWorkKeyDir(root, parent);
	const keyStat = lstatMaybeSync(keyDir);
	if (keyStat) {
		if (!keyStat.isDirectory() || keyStat.isSymbolicLink()) throw pendingWorkInvalid();
	} else {
		ensureManagedDirectory(keyDir, root, policy);
		fsyncDirectory(markerRoot);
	}
	return { markerRoot, keyDir };
}

function registerPendingWorkMarker(input: {
	readonly root: ManagedDirectoryRoot;
	readonly parent: string;
	readonly policy: ManagedSessionSecurityPolicy;
	readonly pendingName?: string;
	readonly cleanupName?: string;
	readonly preparedName?: string;
	readonly receiptIdentity: PendingWorkReceiptIdentity;
}): RegisteredPendingWorkMarker {
	const names = validatePendingWorkMarkerNames({
		...(input.pendingName === undefined ? {} : { pendingName: input.pendingName }),
		...(input.cleanupName === undefined ? {} : { cleanupName: input.cleanupName }),
		...(input.preparedName === undefined ? {} : { preparedName: input.preparedName }),
		parentComponents: managedRelativePath(input.root, input.parent),
	});
	const receiptKey = pendingWorkReceiptKey(input.receiptIdentity);
	const markerName = `.marker-${receiptKey}.json`;
	let lastError: unknown;
	for (let attempt = 0; attempt < 8; attempt++) {
		try {
			const markerRoot = pendingWorkRootPath(input.root);
			const rootStat = lstatMaybeSync(markerRoot);
			if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) throw pendingWorkInvalid();
			const keyDir = pendingWorkKeyDir(input.root, input.parent);
			if (rootStat) {
				const keyStat = lstatMaybeSync(keyDir);
				if (keyStat && (!keyStat.isDirectory() || keyStat.isSymbolicLink())) throw pendingWorkInvalid();
			}
			const markerPath = path.join(keyDir, markerName);
			const existing = capturePendingWorkMarkerStrict(markerPath);
			if (existing) {
				const parsed = parsePendingWorkMarker(existing.bytes);
				if (samePendingWorkMarkerNames(parsed, names))
					return { keyDir, markerPath, markerIdentity: existing.identity };
				const pendingExists = parsed.pendingName ? pendingWorkPathExists(input.parent, parsed.pendingName) : false;
				const cleanupExists = parsed.cleanupName ? pendingWorkPathExists(input.parent, parsed.cleanupName) : false;
				if (pendingExists || cleanupExists) throw pendingWorkInvalid();
				if (!removeOwnEntry(markerPath, existing.identity, "pending-work marker")) throw pendingWorkInvalid();
			}
			const ensured = ensurePendingWorkKeyDirectory(input.root, input.parent, input.policy);
			const location = ensured.keyDir;
			const finalPath = path.join(location, markerName);
			const bytes = serializePendingWorkMarker(names);
			const digest = createHash("sha256").update(bytes).digest("hex");
			const tempPath = path.join(location, `.tmp-${process.pid}-${randomUUID()}`);
			const fd = fs.openSync(
				tempPath,
				fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
				0o600,
			);
			let staged: ManagedFileSnapshot["identity"];
			try {
				secureFileDescriptor(tempPath, fd, "apply");
				let offset = 0;
				while (offset < bytes.byteLength) offset += fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
				fs.fsyncSync(fd);
				secureFileDescriptor(tempPath, fd, "verify");
				staged = identity(fs.fstatSync(fd, { bigint: true }), digest);
			} finally {
				fs.closeSync(fd);
			}
			let outcome = classifyNativePublishOutcome(nativeSessionStorage().renameNoReplacePath(tempPath, finalPath));
			if (!outcome.ok && renameFlagsUnsupported(outcome)) {
				const tempStat = fs.lstatSync(tempPath, { bigint: true });
				const expected = linkedPublicationExpectation(managedDirectoryRoot(location), tempStat, digest);
				outcome = classifyNativePublishOutcome(
					nativeSessionStorage().publishLinkedFileNoReplace(tempPath, finalPath, expected),
				);
				if (outcome.ok) removeOwnEntry(tempPath, staged, "pending-work marker staging");
			}
			if (outcome.ok) {
				fsyncDirectory(location);
				return { keyDir: location, markerPath: finalPath, markerIdentity: staged };
			}
			if (outcome.reason === "destination_exists") {
				removeOwnEntry(tempPath, staged, "pending-work marker staging");
				const peer = capturePendingWorkMarker(finalPath);
				if (peer && samePendingWorkMarkerNames(parsePendingWorkMarker(peer.bytes), names)) {
					fsyncDirectory(location);
					return { keyDir: location, markerPath: finalPath, markerIdentity: peer.identity };
				}
				throw pendingWorkInvalid();
			}
			removeOwnEntry(tempPath, staged, "pending-work marker staging");
			throw publishFailure(outcome);
		} catch (error) {
			lastError = error;
			if (isEnoent(error) && attempt < 7) continue;
			throw error;
		}
	}
	throw lastError instanceof Error ? lastError : pendingWorkInvalid();
}

function unregisterPendingWorkMarker(
	markerPath: string,
	keyDir: string,
	expected?: { readonly dev: bigint; readonly ino: bigint },
): void {
	try {
		const snapshot = expected ? undefined : capturePendingWorkMarker(markerPath);
		if (snapshot === undefined && !expected) {
			fs.rmdirSync(keyDir);
			return;
		}
		const target = expected ?? snapshot!.identity;
		if (!removeOwnEntry(markerPath, target, "pending-work marker")) return;
		fs.rmdirSync(keyDir);
	} catch (error) {
		if (
			isEnoent(error) ||
			(error as NodeJS.ErrnoException).code === "ENOTEMPTY" ||
			(error as NodeJS.ErrnoException).code === "EEXIST"
		)
			return;
		logger.warn("Managed pending-work marker cleanup failed", { markerPath, error: String(error) });
	}
}

function replacementReceiptRetirementName(
	receipt: { dev: bigint; ino: bigint },
	predecessor: { dev: bigint; ino: bigint },
): string {
	return `.gjc-receipt-remove-${canonicalDeviceId(receipt.dev).toString(16)}-${canonicalFileId(receipt.ino).toString(16)}-${canonicalDeviceId(predecessor.dev).toString(16)}-${canonicalFileId(predecessor.ino).toString(16)}`;
}

/** Base-version slot spelling for a persisted device id (sign-extended Windows i32 as u64). */
function legacyPersistedDeviceId(dev: bigint): bigint {
	if (managedStoragePlatform() === "win32" && dev >= 1n << 31n && dev < 1n << 32n)
		return BigInt.asUintN(64, BigInt.asIntN(32, dev));
	return canonicalFileId(dev);
}

function replacementReceiptRetirementNames(
	receipt: { dev: bigint; ino: bigint },
	predecessor: { dev: bigint; ino: bigint },
): string[] {
	const canonical = replacementReceiptRetirementName(receipt, predecessor);
	const legacy = `.gjc-receipt-remove-${legacyPersistedDeviceId(receipt.dev).toString(16)}-${canonicalFileId(receipt.ino).toString(16)}-${legacyPersistedDeviceId(predecessor.dev).toString(16)}-${canonicalFileId(predecessor.ino).toString(16)}`;
	return legacy === canonical ? [canonical] : [canonical, legacy];
}

function replacementReceiptPlaceholderRetirementName(
	placeholder: { dev: bigint; ino: bigint },
	predecessor: { dev: bigint; ino: bigint },
	receipt: { dev: bigint; ino: bigint },
): string {
	return `.gjc-receipt-placeholder-remove-${canonicalDeviceId(placeholder.dev).toString(16)}-${canonicalFileId(placeholder.ino).toString(16)}-${canonicalDeviceId(predecessor.dev).toString(16)}-${canonicalFileId(predecessor.ino).toString(16)}-${canonicalDeviceId(receipt.dev).toString(16)}-${canonicalFileId(receipt.ino).toString(16)}`;
}

/**
 * Terminal write-protocol remnant names. The POSIX exact-unlink fallback cannot
 * descriptor-unlink, so it detaches, scrubs, and retains zero-length quarantine
 * entries and exchange placeholders instead of removing them (`cleanup_pending`
 * with a durable payload). Linux completes deletion through the retained
 * directory authority, but macOS has no retained authority, so every managed
 * replacement leaks its scrubbed remnants and scope directories grow without
 * bound (tens of thousands of dirents per workspace), degrading every
 * per-mutation receipt scan and widening quarantine-collision windows.
 */
const SCRUBBED_REMNANT_PREFIXES = [
	".gjc-exact-unlink-placeholder-",
	".gjc-exact-replace-destination-",
	".gjc-receipt-remove-",
	".gjc-receipt-placeholder-remove-",
	".gjc-replace-retry-",
	PREPARED_RECEIPT_PREFIX,
] as const;
const EMPTY_FILE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * Replacement staging is named `.<destination-basename>.<uuid>.replacement` and
 * is published by exchanging it with the destination, so the staging NAME
 * survives publication while pointing at the retired predecessor. On a POSIX
 * exchange that leaves the successor inode reachable under two names until the
 * staging name is unlinked, and a crash between exchange and unlink strands it.
 *
 * A stranded staging name that still resolves to the LIVE transcript inode is
 * not evidence of anything: every managed capture opens no-follow and rejects
 * `nlink > 1` (`captureManagedFileNoFollowLimit`, `inspectManagedFileNoFollow`),
 * so the extra name makes the transcript permanently unlistable and unopenable
 * — `--resume <id>` reports "Session not found." and `--continue` reports
 * "Could not inspect managed session: read-failed", while the bytes are intact
 * and resume by explicit path still works. Reaping the surplus NAME (never the
 * inode) restores both paths without touching transcript content.
 */
const REPLACEMENT_STAGING_NAME =
	/^\.(?<destination>.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.replacement$/;
const REAPER_QUARANTINE_NAME =
	/^\.gjc-remnant-reap-(?<destination>[0-9a-f]+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRemnantReapCandidateName(name: string): boolean {
	return (
		SCRUBBED_REMNANT_PREFIXES.some(prefix => name.startsWith(prefix)) ||
		REPLACEMENT_STAGING_NAME.test(name) ||
		REAPER_QUARANTINE_NAME.test(name)
	);
}

function isColdReapPrelistName(name: string): boolean {
	return (
		isRemnantReapCandidateName(name) ||
		name.startsWith(".gjc-replace-receipt-pending-") ||
		name.startsWith(".gjc-replace-cleanup-")
	);
}

function isPendingWorkCleanupReceiptName(name: string): boolean {
	return name.startsWith(".gjc-replace-cleanup-") && replacementCleanupReceiptBinding(name) !== undefined;
}

function reportNativeRemnantNames(
	parent: string,
	onRemnantNames: ((names: readonly string[]) => void) | undefined,
	result: NativeExactUnlinkResult | undefined,
): void {
	if (!onRemnantNames || !result) return;
	const parentPath = path.resolve(parent);
	const names: string[] = [];
	for (const candidate of [
		result.detachedPath,
		result.retainedSuccessorPath,
		result.retainedPlaceholderPath,
		result.retainedUnknownPath,
	]) {
		if (!candidate || path.dirname(path.resolve(candidate)) !== parentPath) continue;
		const name = path.basename(candidate);
		if (isRemnantReapCandidateName(name) || isPendingWorkCleanupReceiptName(name)) names.push(name);
	}
	if (names.length > 0) onRemnantNames(names);
}

/** In-flight protocol steps complete in milliseconds; anything older is abandoned. */
export const SCRUBBED_REMNANT_MIN_AGE_MS = 15 * 60 * 1000;

export interface ScrubbedProtocolRemnantReapResult {
	readonly reaped: number;
	readonly failures: number;
}

function reportScrubbedProtocolRemnantReap(reaped: number, failures: number): ScrubbedProtocolRemnantReapResult {
	if (failures > 0)
		logger.warn("Managed session remnant reaping completed with failures", {
			failureCount: failures,
			reapedCount: reaped,
		});
	return { reaped, failures };
}

type ReplacementAliasObservation = {
	destination: string;
	staging: fs.BigIntStats;
};

function replacementStagingDestination(name: string): string | undefined {
	return REPLACEMENT_STAGING_NAME.exec(name)?.groups?.destination;
}

function remnantReapDestination(name: string): string | undefined {
	const encoded = REAPER_QUARANTINE_NAME.exec(name)?.groups?.destination;
	if (!encoded || encoded.length % 2 !== 0) return undefined;
	const destination = Buffer.from(encoded, "hex").toString("utf8");
	return destination &&
		Buffer.from(destination).toString("hex") === encoded &&
		path.basename(destination) === destination
		? destination
		: undefined;
}

function remnantReapQuarantineName(pathname: string): string {
	const basename = path.basename(pathname);
	const destination = replacementStagingDestination(basename) ?? remnantReapDestination(basename) ?? basename;
	return `.gjc-remnant-reap-${Buffer.from(destination).toString("hex")}-${randomUUID()}`;
}

/**
 * The name reclaiming a refused copy parks it under while unlinking: derived from the attempt id and a
 * short digest of the destination basename, so every pass finds the same name, and bounded whatever
 * the basename's length (any valid transcript name keeps it far under NAME_MAX).
 */
function refusedCopyQuarantineName(destinationBasename: string, attempt: string): string {
	const digest = createHash("sha256").update(destinationBasename).digest("hex").slice(0, 16);
	return `.gjc-refused-copy-${attempt}-${digest}`;
}

// Before exchange, the slot holds a disposable reservation. After exchange,
// the detached receipt in that same slot authenticates the canonical placeholder.
function pendingReceiptSlots(names: string[]): Map<string, ReplacementReceiptBinding["receipt"]> {
	const slots = new Map<string, ReplacementReceiptBinding["receipt"]>();
	for (const name of names) {
		if (!name.startsWith(".gjc-replace-cleanup-")) continue;
		const binding = replacementCleanupReceiptBinding(name);
		if (binding) {
			for (const slot of replacementReceiptRetirementNames(binding.receipt, binding.predecessor))
				slots.set(slot, binding.receipt);
		}
	}
	return slots;
}

function isRegularReaperFile(stat: fs.BigIntStats): boolean {
	return stat.isFile() && !stat.isSymbolicLink();
}

function sameReaperFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

/**
 * True when `name` is replacement staging whose inode is ALSO reachable under
 * its own published destination in the same directory. Publication exchanged
 * the two names, so the surplus staging name aliases the live successor and
 * pins its `nlink` above one; reaping the staging name restores the
 * single-link invariant every managed capture requires.
 *
 * Two distinct names resolving to one inode already prove `nlink > 1`, so
 * identity equality is the whole test — the staging name always carries a
 * leading dot the destination does not, and can never be its own destination.
 *
 * A staging name that does NOT alias its destination is left untouched: it is
 * either an unpublished attempt or a retired predecessor, and both are
 * recovery evidence owned by receipt reconciliation.
 */
function aliasesPublishedDestinationSync(
	directory: string,
	name: string,
	destination: string,
): ReplacementAliasObservation | undefined {
	try {
		const staging = fs.lstatSync(path.join(directory, name), { bigint: true });
		if (!isRegularReaperFile(staging) || staging.nlink < 2n) return undefined;
		const published = fs.lstatSync(path.join(directory, destination), { bigint: true });
		if (!isRegularReaperFile(published) || published.dev !== staging.dev || published.ino !== staging.ino)
			return undefined;
		return { destination, staging };
	} catch {
		return undefined;
	}
}

function stagingAliasesPublishedDestinationSync(
	directory: string,
	name: string,
): ReplacementAliasObservation | undefined {
	const destination = replacementStagingDestination(name);
	return destination ? aliasesPublishedDestinationSync(directory, name, destination) : undefined;
}

function remnantReapAliasesPublishedDestinationSync(
	directory: string,
	name: string,
): ReplacementAliasObservation | undefined {
	const destination = remnantReapDestination(name);
	return destination ? aliasesPublishedDestinationSync(directory, name, destination) : undefined;
}

async function aliasesPublishedDestination(
	directory: string,
	name: string,
	destination: string,
): Promise<ReplacementAliasObservation | undefined> {
	try {
		const staging = await fsp.lstat(path.join(directory, name), { bigint: true });
		if (!isRegularReaperFile(staging) || staging.nlink < 2n) return undefined;
		const published = await fsp.lstat(path.join(directory, destination), { bigint: true });
		if (!isRegularReaperFile(published) || published.dev !== staging.dev || published.ino !== staging.ino)
			return undefined;
		return { destination, staging };
	} catch {
		return undefined;
	}
}

async function stagingAliasesPublishedDestination(
	directory: string,
	name: string,
): Promise<ReplacementAliasObservation | undefined> {
	const destination = replacementStagingDestination(name);
	return destination ? aliasesPublishedDestination(directory, name, destination) : undefined;
}

async function remnantReapAliasesPublishedDestination(
	directory: string,
	name: string,
): Promise<ReplacementAliasObservation | undefined> {
	const destination = remnantReapDestination(name);
	return destination ? aliasesPublishedDestination(directory, name, destination) : undefined;
}

function hashReaperFileSync(pathname: string, expected: fs.BigIntStats): string | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(
			pathname,
			fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
		);
		const opened = fs.fstatSync(descriptor, { bigint: true });
		if (!isRegularReaperFile(opened) || !sameReaperFileIdentity(opened, expected)) return undefined;
		const digest = createHash("sha256");
		const chunk = Buffer.alloc(64 * 1024);
		for (;;) {
			const count = fs.readSync(descriptor, chunk, 0, chunk.byteLength, null);
			if (count === 0) break;
			digest.update(chunk.subarray(0, count));
		}
		const after = fs.fstatSync(descriptor, { bigint: true });
		return isRegularReaperFile(after) && sameReaperFileIdentity(after, expected) ? digest.digest("hex") : undefined;
	} catch (error) {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		throw error;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

async function hashReaperFile(pathname: string, expected: fs.BigIntStats): Promise<string | undefined> {
	let handle: fsp.FileHandle | undefined;
	try {
		handle = await fsp.open(
			pathname,
			fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
		);
		const opened = await handle.stat({ bigint: true });
		if (!isRegularReaperFile(opened) || !sameReaperFileIdentity(opened, expected)) return undefined;
		const digest = createHash("sha256");
		const chunk = Buffer.alloc(64 * 1024);
		let offset = 0;
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
			if (bytesRead === 0) break;
			digest.update(chunk.subarray(0, bytesRead));
			offset += bytesRead;
		}
		const after = await handle.stat({ bigint: true });
		return isRegularReaperFile(after) && sameReaperFileIdentity(after, expected) ? digest.digest("hex") : undefined;
	} catch (error) {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		throw error;
	} finally {
		await handle?.close();
	}
}

interface ReaperParentIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

function exactReaperUnlinkSync(
	pathname: string,
	stat: fs.BigIntStats,
	sha256: string,
	allowHardLink: boolean,
	parentIdentity: ReaperParentIdentity,
	quarantineName = remnantReapQuarantineName(pathname),
): NativeExactUnlinkResult {
	const platform = managedStoragePlatform();
	const identity: NativeExactFileIdentity = {
		dev: canonicalDeviceId(stat.dev, platform),
		ino: canonicalFileId(stat.ino),
		nlink: stat.nlink,
		parentDev: canonicalDeviceId(parentIdentity.dev, platform),
		parentIno: canonicalFileId(parentIdentity.ino),
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		sha256,
		quarantineName,
		...(allowHardLink ? { allowHardLink: true, requireHardLink: true } : {}),
		directUnlinkFallback: true,
	};
	return nativeSessionStorage().exactUnlinkDirect(pathname, identity);
}

function readPreparedReceiptReaperSync(pathname: string, expected: fs.BigIntStats): Buffer | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(
			pathname,
			fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
		);
		const opened = fs.fstatSync(descriptor, { bigint: true });
		if (
			!isRegularReaperFile(opened) ||
			!sameReaperFileIdentity(opened, expected) ||
			opened.size > BigInt(REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES)
		)
			return undefined;
		const bytes = Buffer.alloc(Number(opened.size));
		let offset = 0;
		while (offset < bytes.byteLength) {
			const count = fs.readSync(descriptor, bytes, offset, bytes.byteLength - offset, offset);
			if (count === 0) break;
			offset += count;
		}
		if (offset !== bytes.byteLength) return undefined;
		const after = fs.fstatSync(descriptor, { bigint: true });
		return isRegularReaperFile(after) && sameReaperFileIdentity(after, expected) ? bytes : undefined;
	} catch (error) {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		throw error;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

function reapPreparedReceiptStagingSync(
	directory: string,
	receiptPath: string,
	expected: fs.BigIntStats,
	parentIdentity: ReaperParentIdentity,
): boolean {
	const bytes = readPreparedReceiptReaperSync(receiptPath, expected);
	if (!bytes) return false;
	if (preparedReceiptRemovalIsRetained(bytes)) return false;
	const parsed = parseReplacementCleanupReceipt(bytes);
	const successor = parsed ? parseReplacementIdentity(parsed.successor) : undefined;
	if (!parsed || !successor) return false;
	const destination = path.resolve(parsed.destination);
	const staging = path.resolve(parsed.staging);
	if (
		path.dirname(destination) !== directory ||
		path.dirname(staging) !== directory ||
		replacementStagingDestination(path.basename(staging)) !== path.basename(destination)
	)
		return false;
	const stagingStat = lstatBigIntMaybeSync(staging);
	if (!stagingStat) {
		const destinationStat = lstatBigIntMaybeSync(destination);
		if (destinationStat && matchesReplacementSuccessor(destinationStat, successor) && destinationStat.nlink > 1n)
			return false;
		return true;
	}
	if (!stagingStat.isFile() || stagingStat.isSymbolicLink()) return false;
	if (!matchesReplacementSuccessor(stagingStat, successor)) return false;
	const destinationStat = lstatBigIntMaybeSync(destination);
	if (!destinationStat?.isFile() || destinationStat.isSymbolicLink()) return false;
	let allowHardLink: boolean;
	if (destinationStat.dev === stagingStat.dev && destinationStat.ino === stagingStat.ino) {
		if (stagingStat.nlink <= 1n) return false;
		allowHardLink = true;
	} else if (stagingStat.nlink === 1n) {
		allowHardLink = false;
	} else return false;
	const removed = exactReaperUnlinkSync(staging, stagingStat, successor.sha256, allowHardLink, parentIdentity);
	return removed.ok || removed.code === "not_found";
}

function isBenignReaperRace(result: NativeExactUnlinkResult): boolean {
	return (
		result.code === "not_found" ||
		result.code === "identity_mismatch" ||
		result.code === "reparse_point" ||
		result.code === "not_regular_file"
	);
}

function readBoundedReaperFileSync(
	pathname: string,
	expected: fs.BigIntStats,
	maxBytes: number,
): { readonly bytes: Buffer; readonly sha256: string } | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(
			pathname,
			fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
		);
		const opened = fs.fstatSync(descriptor, { bigint: true });
		if (
			!isRegularReaperFile(opened) ||
			!sameReaperFileIdentity(opened, expected) ||
			opened.size < 0n ||
			opened.size > BigInt(maxBytes)
		)
			return undefined;
		const bytes = Buffer.alloc(Number(opened.size));
		let offset = 0;
		while (offset < bytes.byteLength) {
			const count = fs.readSync(descriptor, bytes, offset, bytes.byteLength - offset, offset);
			if (count === 0) return undefined;
			offset += count;
		}
		const after = fs.fstatSync(descriptor, { bigint: true });
		if (!isRegularReaperFile(after) || !sameReaperFileIdentity(after, expected)) return undefined;
		return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
	} catch (error) {
		if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		throw error;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

export interface PinnedLockStagingRepairResult {
	readonly repaired: number;
	readonly failures: number;
}

/**
 * A filesystem without atomic no-replace rename can publish a pinned lock by
 * hard-linking its private staging inode at the `.lock` name. A crash before
 * the staging name is unlinked leaves two aliases (nlink 2). Reap only the
 * surplus staging name (or the quarantine alias left by an interrupted earlier
 * repair) after proving exactly one valid lock role aliases the same inode and
 * the record is a complete managed lock record. Repair quarantines encode the
 * published lock role name so any crash between native detach and unlink stays
 * recoverable by the next repair pass.
 */
export interface PinnedLockStagingRepairOptions {
	readonly names?: readonly string[];
	readonly reserve?: (amount: number) => void;
	readonly minAgeMs?: number;
}

export function repairPinnedLockStagingHardLinksSync(
	directory: string,
	isLockRoleName: (name: string) => boolean,
	options: PinnedLockStagingRepairOptions = {},
): PinnedLockStagingRepairResult {
	const { reserve } = options;
	const inertQuarantineCutoff = Date.now() - (options.minAgeMs ?? SCRUBBED_REMNANT_MIN_AGE_MS);
	const stagingNames: string[] = [];
	const quarantineCandidates: { readonly name: string; readonly destination: string }[] = [];
	const inertQuarantineCandidates: { readonly name: string; readonly terminal: boolean }[] = [];
	const lockRoleNames: string[] = [];
	const classify = (name: string): void => {
		if (isPinnedLockStagingName(name)) {
			stagingNames.push(name);
		} else if (isLockRoleName(name)) {
			lockRoleNames.push(name);
		} else {
			const destination = remnantReapDestination(name);
			if (!destination) return;
			if (isLockRoleName(destination)) quarantineCandidates.push({ name, destination });
			else if (isPinnedLockStagingName(destination)) inertQuarantineCandidates.push({ name, terminal: false });
			else if (SCRUBBED_REMNANT_PREFIXES.some(prefix => destination.startsWith(prefix)))
				inertQuarantineCandidates.push({ name, terminal: true });
		}
	};
	if (options.names) {
		for (const name of options.names) classify(name);
	} else {
		reserve?.(4);
		let handle: fs.Dir;
		try {
			handle = fs.opendirSync(directory, { bufferSize: 1 });
		} catch (error) {
			if (isEnoent(error)) return { repaired: 0, failures: 0 };
			throw error;
		}
		try {
			for (;;) {
				reserve?.(1);
				const entry = handle.readSync();
				if (!entry) break;
				classify(entry.name);
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		} finally {
			handle.closeSync();
		}
	}
	if (stagingNames.length === 0 && quarantineCandidates.length === 0 && inertQuarantineCandidates.length === 0)
		return { repaired: 0, failures: 0 };

	type RepairCandidate = {
		readonly pathname: string;
		readonly stat: fs.BigIntStats;
		readonly destination?: string;
	};
	const candidates: RepairCandidate[] = [];
	const observeCandidate = (name: string, destination?: string): void => {
		reserve?.(1);
		const pathname = path.join(directory, name);
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(pathname, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		if (!isRegularReaperFile(stat) || stat.nlink !== 2n || stat.size > 4096n) return;
		candidates.push({ pathname, stat, ...(destination ? { destination } : {}) });
	};
	for (const name of stagingNames) observeCandidate(name);
	type InertLockQuarantineCandidate = {
		readonly pathname: string;
		readonly stat: fs.BigIntStats;
		readonly destination: string;
	};
	const lockQuarantineInertCandidates: InertLockQuarantineCandidate[] = [];
	for (const candidate of quarantineCandidates) {
		reserve?.(1);
		const pathname = path.join(directory, candidate.name);
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(pathname, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!isRegularReaperFile(stat) || stat.size > 4096n) continue;
		if (stat.nlink === 2n) candidates.push({ pathname, stat, destination: candidate.destination });
		else if (stat.nlink === 1n)
			lockQuarantineInertCandidates.push({ pathname, stat, destination: candidate.destination });
	}
	type InertQuarantineCandidate = {
		readonly pathname: string;
		readonly stat: fs.BigIntStats;
		readonly terminal: boolean;
	};
	const inertCandidates: InertQuarantineCandidate[] = [];
	for (const candidate of inertQuarantineCandidates) {
		reserve?.(1);
		const pathname = path.join(directory, candidate.name);
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(pathname, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!isRegularReaperFile(stat) || stat.nlink !== 1n) continue;
		if (stat.mtimeMs > inertQuarantineCutoff) continue;
		if (candidate.terminal && stat.size !== 0n) continue;
		if (!candidate.terminal && stat.size > 4096n) continue;
		inertCandidates.push({ pathname, stat, terminal: candidate.terminal });
	}
	if (candidates.length === 0 && inertCandidates.length === 0 && lockQuarantineInertCandidates.length === 0)
		return { repaired: 0, failures: 0 };

	let repaired = 0;
	let failures = 0;
	let parentIdentity: ReaperParentIdentity | undefined;
	const ensureParentIdentity = (): ReaperParentIdentity | undefined => {
		if (parentIdentity) return parentIdentity;
		reserve?.(1);
		let parent: fs.BigIntStats;
		try {
			parent = fs.lstatSync(directory, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
		if (!parent.isDirectory() || parent.isSymbolicLink()) {
			failures += 1;
			return undefined;
		}
		parentIdentity = { dev: parent.dev, ino: parent.ino };
		return parentIdentity;
	};

	const lockAliases = new Map<string, { matches: number; name?: string; pathname?: string }>();
	for (const name of candidates.length > 0 ? lockRoleNames : []) {
		reserve?.(1);
		const pathname = path.join(directory, name);
		let named: fs.BigIntStats;
		try {
			named = fs.lstatSync(pathname, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (!isRegularReaperFile(named) || named.nlink !== 2n) continue;
		const key = `${named.dev.toString()}:${named.ino.toString()}`;
		const existing = lockAliases.get(key);
		if (!existing) {
			lockAliases.set(key, { matches: 1, name, pathname });
		} else {
			existing.matches += 1;
			existing.name = undefined;
			existing.pathname = undefined;
		}
	}

	for (const candidate of candidates) {
		reserve?.(1);
		const key = `${candidate.stat.dev.toString()}:${candidate.stat.ino.toString()}`;
		const alias = lockAliases.get(key);
		if (!alias) continue;
		const { matches, name: aliasName, pathname: aliasPathname } = alias;
		if (matches !== 1) continue;
		if (!aliasName || !aliasPathname) continue;
		if (candidate.destination !== undefined && aliasName !== candidate.destination) continue;
		const candidateRecord = readBoundedReaperFileSync(candidate.pathname, candidate.stat, 4096);
		if (!candidateRecord || !parseManagedLockRecord(candidateRecord.bytes)) continue;
		let published: fs.BigIntStats;
		try {
			published = fs.lstatSync(aliasPathname, { bigint: true });
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (
			!isRegularReaperFile(published) ||
			published.dev !== candidate.stat.dev ||
			published.ino !== candidate.stat.ino ||
			published.nlink !== 2n
		)
			continue;
		const parent = ensureParentIdentity();
		if (!parent) continue;
		const removed = exactReaperUnlinkSync(
			candidate.pathname,
			candidate.stat,
			candidateRecord.sha256,
			true,
			parent,
			remnantReapQuarantineName(aliasPathname),
		);
		if (removed.ok) repaired += 1;
		else if (!isBenignReaperRace(removed)) failures += 1;
	}
	for (const candidate of inertCandidates) {
		reserve?.(1);
		const parent = ensureParentIdentity();
		if (!parent) continue;
		const sha256 = candidate.terminal ? EMPTY_FILE_SHA256 : hashReaperFileSync(candidate.pathname, candidate.stat);
		if (!sha256) continue;
		const removed = exactReaperUnlinkSync(candidate.pathname, candidate.stat, sha256, false, parent);
		if (removed.ok) repaired += 1;
		else if (!isBenignReaperRace(removed)) failures += 1;
	}
	for (const candidate of lockQuarantineInertCandidates) {
		reserve?.(1);
		if (candidate.stat.mtimeMs > inertQuarantineCutoff) continue;
		reserve?.(1);
		const destinationPath = path.join(directory, candidate.destination);
		let destinationStat: fs.BigIntStats | undefined;
		try {
			destinationStat = fs.lstatSync(destinationPath, { bigint: true });
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (destinationStat && destinationStat.dev === candidate.stat.dev && destinationStat.ino === candidate.stat.ino)
			continue;
		const parent = ensureParentIdentity();
		if (!parent) continue;
		const sha256 = hashReaperFileSync(candidate.pathname, candidate.stat);
		if (!sha256) continue;
		const removed = exactReaperUnlinkSync(candidate.pathname, candidate.stat, sha256, false, parent);
		if (removed.ok) repaired += 1;
		else if (!isBenignReaperRace(removed)) failures += 1;
	}
	return { repaired, failures };
}

/**
 * directory. Only zero-length, single-link, non-symlink regular files whose
 * names carry a terminal remnant prefix and whose timestamps are older than
 * the age gate are removed: a zero-length single-link entry is exactly what
 * the scrub proof leaves behind, and non-zero entries (displaced predecessors
 * or detached receipts retained as evidence) are never touched. A proven
 * concurrent disappearance (ENOENT) is benign; all other I/O failures are
 * returned and logged once without aborting scope preparation.
 *
 * Stranded replacement staging that aliases its own published destination is
 * reaped by the same pass. That entry is neither zero-length nor single-link,
 * so the terminal-remnant filters above can never reach it, yet leaving it in
 * place bricks resume for the session it aliases.
 */
export function reapScrubbedProtocolRemnantsSync(
	directory: string,
	minAgeMs: number = SCRUBBED_REMNANT_MIN_AGE_MS,
	lockRoleName?: (name: string) => boolean,
): ScrubbedProtocolRemnantReapResult {
	let repairResult: PinnedLockStagingRepairResult = { repaired: 0, failures: 0 };
	if (lockRoleName) {
		try {
			repairResult = repairPinnedLockStagingHardLinksSync(directory, lockRoleName, { minAgeMs });
		} catch {
			repairResult = { repaired: 0, failures: 1 };
		}
	}
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch (error) {
		return reportScrubbedProtocolRemnantReap(
			repairResult.repaired,
			repairResult.failures + (isEnoent(error) ? 0 : 1),
		);
	}
	const protectedSlots = pendingReceiptSlots(names);
	const cutoff = Date.now() - minAgeMs;
	let reaped = repairResult.repaired;
	let failures = repairResult.failures;
	// Immutable expected identity only; native reopens and revalidates the parent per unlink.
	let parentIdentity: ReaperParentIdentity | undefined;
	for (const name of names) {
		const preparedReceiptCandidate = name.startsWith(PREPARED_RECEIPT_PREFIX);
		const terminalRemnant =
			!preparedReceiptCandidate && SCRUBBED_REMNANT_PREFIXES.some(prefix => name.startsWith(prefix));
		const pinnedStagingCandidate = !terminalRemnant && lockRoleName !== undefined && isPinnedLockStagingName(name);
		const replacementCandidate = !terminalRemnant && !pinnedStagingCandidate && REPLACEMENT_STAGING_NAME.test(name);
		const quarantineCandidate = !terminalRemnant && !pinnedStagingCandidate && REAPER_QUARANTINE_NAME.test(name);
		if (
			!terminalRemnant &&
			!pinnedStagingCandidate &&
			!replacementCandidate &&
			!quarantineCandidate &&
			!preparedReceiptCandidate
		)
			continue;
		const alias =
			terminalRemnant || preparedReceiptCandidate
				? undefined
				: pinnedStagingCandidate
					? undefined
					: replacementCandidate
						? stagingAliasesPublishedDestinationSync(directory, name)
						: remnantReapAliasesPublishedDestinationSync(directory, name);
		const quarantineInertDestination = quarantineCandidate ? remnantReapDestination(name) : undefined;
		const quarantineInertTerminal =
			quarantineInertDestination !== undefined &&
			SCRUBBED_REMNANT_PREFIXES.some(prefix => quarantineInertDestination.startsWith(prefix));
		const quarantineInertPinned =
			quarantineInertDestination !== undefined &&
			lockRoleName !== undefined &&
			isPinnedLockStagingName(quarantineInertDestination);
		const quarantineInertLockRole =
			quarantineInertDestination !== undefined && (lockRoleName?.(quarantineInertDestination) ?? false);
		const singleLinkQuarantine =
			!alias && (quarantineInertTerminal || quarantineInertPinned || quarantineInertLockRole);
		if (!terminalRemnant && !pinnedStagingCandidate && !alias && !singleLinkQuarantine && !preparedReceiptCandidate)
			continue;
		const pathname = path.join(directory, name);
		try {
			// The alias probe already stat'ed the staging entry; reuse that exact
			// observation rather than re-stating the pathname, which would only add
			// another window. Identity is enforced at removal by the native
			// primitive, not by how many times the name is looked up.
			const named =
				terminalRemnant || pinnedStagingCandidate || singleLinkQuarantine || preparedReceiptCandidate
					? fs.lstatSync(pathname, { bigint: true })
					: alias?.staging;
			if (!named || !isRegularReaperFile(named)) continue;
			if (terminalRemnant && (named.nlink !== 1n || named.size !== 0n)) continue;
			if (preparedReceiptCandidate && (named.nlink !== 1n || named.size > REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES))
				continue;
			if (pinnedStagingCandidate && (named.nlink !== 1n || named.size > 4096n)) continue;
			if (singleLinkQuarantine && named.nlink !== 1n) continue;
			if (singleLinkQuarantine && quarantineInertTerminal && named.size !== 0n) continue;
			if (singleLinkQuarantine && quarantineInertPinned && named.size > 4096n) continue;
			if (singleLinkQuarantine && quarantineInertLockRole) {
				if (named.size > 4096n) continue;
				const destination = quarantineInertDestination;
				if (!destination) continue;
				let destinationNamesInode = false;
				try {
					const destinationStat = fs.lstatSync(path.join(directory, destination), { bigint: true });
					destinationNamesInode = destinationStat.dev === named.dev && destinationStat.ino === named.ino;
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
				if (destinationNamesInode) continue;
			}
			if (named.mtimeMs > cutoff) continue;
			const bound = protectedSlots.get(name);
			if (
				bound &&
				canonicalDeviceId(named.dev, managedStoragePlatform()) === bound.dev &&
				canonicalFileId(named.ino) === bound.ino
			)
				continue;
			const sha256 = terminalRemnant ? EMPTY_FILE_SHA256 : hashReaperFileSync(pathname, named);
			if (!sha256) continue;
			if (!parentIdentity) {
				const parent = fs.lstatSync(path.dirname(pathname), { bigint: true });
				if (!parent.isDirectory() || parent.isSymbolicLink()) {
					failures += 1;
					continue;
				}
				parentIdentity = { dev: parent.dev, ino: parent.ino };
			}
			if (preparedReceiptCandidate) {
				if (!reapPreparedReceiptStagingSync(directory, pathname, named, parentIdentity)) continue;
				const current = readPreparedReceiptReaperSync(pathname, named);
				if (!current || preparedReceiptRemovalIsRetained(current)) continue;
			}
			const removed = exactReaperUnlinkSync(
				pathname,
				named,
				sha256,
				!terminalRemnant && !pinnedStagingCandidate && !singleLinkQuarantine && !preparedReceiptCandidate,
				parentIdentity,
			);
			if (removed.ok) reaped += 1;
			else {
				let parentKindMismatch = false;
				if (removed.code === "reparse_point") {
					try {
						const parent = fs.lstatSync(path.dirname(pathname), { bigint: true });
						parentKindMismatch = !parent.isDirectory() || parent.isSymbolicLink();
					} catch (error) {
						// Preserve lookup-error accounting without changing or retrying the native result.
						if (!isEnoent(error)) failures += 1;
					}
				}
				if (parentKindMismatch || !isBenignReaperRace(removed)) failures += 1;
			}
		} catch (error) {
			if (!isEnoent(error)) failures += 1;
		}
	}
	return reportScrubbedProtocolRemnantReap(reaped, failures);
}

/** Number of candidate remnants inspected between event-loop yields. */
const SCRUBBED_REMNANT_REAP_BATCH_SIZE = 256;

/**
 * Async twin of {@link reapScrubbedProtocolRemnantsSync} with the same safety
 * filters (terminal remnant prefix, zero-length, single-link, non-symlink,
 * older than the age gate, plus stranded staging that aliases its own
 * published destination), yielding between bounded batches. Long-lived
 * processes reap per-session descendant directories through this path so a
 * legacy oversized directory cannot starve timers or sibling subagents while
 * it is being drained (issue #4394).
 */
export async function reapScrubbedProtocolRemnants(
	directory: string,
	minAgeMs: number = SCRUBBED_REMNANT_MIN_AGE_MS,
	expectedParent?: ReaperParentIdentity,
	lockRoleName?: (name: string) => boolean,
	prelistedNames?: readonly string[],
): Promise<ScrubbedProtocolRemnantReapResult> {
	let repairResult: PinnedLockStagingRepairResult = { repaired: 0, failures: 0 };
	if (lockRoleName) {
		try {
			repairResult = repairPinnedLockStagingHardLinksSync(directory, lockRoleName, { minAgeMs });
		} catch {
			repairResult = { repaired: 0, failures: 1 };
		}
	}
	let names: string[];
	if (prelistedNames) {
		names = [...prelistedNames];
	} else {
		try {
			names = await fsp.readdir(directory);
		} catch (error) {
			return reportScrubbedProtocolRemnantReap(
				repairResult.repaired,
				repairResult.failures + (isEnoent(error) ? 0 : 1),
			);
		}
	}
	const protectedSlots = pendingReceiptSlots(names);
	const cutoff = Date.now() - minAgeMs;
	let reaped = repairResult.repaired;
	let failures = repairResult.failures;
	let scanned = 0;
	let parentIdentity: ReaperParentIdentity | undefined;
	for (const name of names) {
		const preparedReceiptCandidate = name.startsWith(PREPARED_RECEIPT_PREFIX);
		const terminalRemnant =
			!preparedReceiptCandidate && SCRUBBED_REMNANT_PREFIXES.some(prefix => name.startsWith(prefix));
		const pinnedStagingCandidate = !terminalRemnant && lockRoleName !== undefined && isPinnedLockStagingName(name);
		const replacementCandidate = !terminalRemnant && !pinnedStagingCandidate && REPLACEMENT_STAGING_NAME.test(name);
		const quarantineCandidate = !terminalRemnant && !pinnedStagingCandidate && REAPER_QUARANTINE_NAME.test(name);
		if (
			!terminalRemnant &&
			!pinnedStagingCandidate &&
			!replacementCandidate &&
			!quarantineCandidate &&
			!preparedReceiptCandidate
		)
			continue;
		if (++scanned % SCRUBBED_REMNANT_REAP_BATCH_SIZE === 0) await Bun.sleep(0);
		const alias =
			terminalRemnant || preparedReceiptCandidate
				? undefined
				: pinnedStagingCandidate
					? undefined
					: replacementCandidate
						? await stagingAliasesPublishedDestination(directory, name)
						: await remnantReapAliasesPublishedDestination(directory, name);
		const quarantineInertDestination = quarantineCandidate ? remnantReapDestination(name) : undefined;
		const quarantineInertTerminal =
			quarantineInertDestination !== undefined &&
			SCRUBBED_REMNANT_PREFIXES.some(prefix => quarantineInertDestination.startsWith(prefix));
		const quarantineInertPinned =
			quarantineInertDestination !== undefined &&
			lockRoleName !== undefined &&
			isPinnedLockStagingName(quarantineInertDestination);
		const quarantineInertLockRole =
			quarantineInertDestination !== undefined && (lockRoleName?.(quarantineInertDestination) ?? false);
		const singleLinkQuarantine =
			!alias && (quarantineInertTerminal || quarantineInertPinned || quarantineInertLockRole);
		if (!terminalRemnant && !pinnedStagingCandidate && !alias && !singleLinkQuarantine && !preparedReceiptCandidate)
			continue;
		const pathname = path.join(directory, name);
		try {
			// Same reuse as the sync twin: one probe observation, one identity-bound
			// removal.
			const named =
				terminalRemnant || pinnedStagingCandidate || singleLinkQuarantine || preparedReceiptCandidate
					? await fsp.lstat(pathname, { bigint: true })
					: alias?.staging;
			if (!named || !isRegularReaperFile(named)) continue;
			if (terminalRemnant && (named.nlink !== 1n || named.size !== 0n)) continue;
			if (preparedReceiptCandidate && (named.nlink !== 1n || named.size > REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES))
				continue;
			if (pinnedStagingCandidate && (named.nlink !== 1n || named.size > 4096n)) continue;
			if (singleLinkQuarantine && named.nlink !== 1n) continue;
			if (singleLinkQuarantine && quarantineInertTerminal && named.size !== 0n) continue;
			if (singleLinkQuarantine && quarantineInertPinned && named.size > 4096n) continue;
			if (singleLinkQuarantine && quarantineInertLockRole) {
				if (named.size > 4096n) continue;
				const destination = quarantineInertDestination;
				if (!destination) continue;
				let destinationNamesInode = false;
				try {
					const destinationStat = await fsp.lstat(path.join(directory, destination), { bigint: true });
					destinationNamesInode = destinationStat.dev === named.dev && destinationStat.ino === named.ino;
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
				if (destinationNamesInode) continue;
			}
			if (named.mtimeMs > cutoff) continue;
			const bound = protectedSlots.get(name);
			if (
				bound &&
				canonicalDeviceId(named.dev, managedStoragePlatform()) === bound.dev &&
				canonicalFileId(named.ino) === bound.ino
			)
				continue;
			const sha256 = terminalRemnant ? EMPTY_FILE_SHA256 : await hashReaperFile(pathname, named);
			if (!sha256) continue;
			if (!parentIdentity) {
				const parent = await fsp.lstat(path.dirname(pathname), { bigint: true });
				const parentDev = canonicalDeviceId(parent.dev, managedStoragePlatform());
				const parentIno = canonicalFileId(parent.ino);
				// A scheduled pass belongs to the original store, not a replacement
				// installed while enumeration or the candidate probes were pending.
				if (expectedParent && (parentDev !== expectedParent.dev || parentIno !== expectedParent.ino)) break;
				if (!parent.isDirectory() || parent.isSymbolicLink()) {
					failures += 1;
					continue;
				}
				parentIdentity = { dev: parentDev, ino: parentIno };
			}
			if (preparedReceiptCandidate) {
				if (!reapPreparedReceiptStagingSync(directory, pathname, named, parentIdentity)) continue;
				const current = readPreparedReceiptReaperSync(pathname, named);
				if (!current || preparedReceiptRemovalIsRetained(current)) continue;
			}
			const removed = await exactReaperUnlinkSync(
				pathname,
				named,
				sha256,
				!terminalRemnant && !pinnedStagingCandidate && !singleLinkQuarantine && !preparedReceiptCandidate,
				parentIdentity,
			);
			if (removed.ok) reaped += 1;
			else {
				let parentKindMismatch = false;
				if (removed.code === "reparse_point") {
					try {
						const parent = await fsp.lstat(path.dirname(pathname), { bigint: true });
						parentKindMismatch = !parent.isDirectory() || parent.isSymbolicLink();
					} catch (error) {
						// Preserve lookup-error accounting without changing or retrying the native result.
						if (!isEnoent(error)) failures += 1;
					}
				}
				if (parentKindMismatch || !isBenignReaperRace(removed)) failures += 1;
			}
		} catch (error) {
			if (!isEnoent(error)) failures += 1;
		}
	}
	return reportScrubbedProtocolRemnantReap(reaped, failures);
}

type NativeSecurity = NativeOwnerOnlySecurityResult;
type RetainedManagedReplacer = {
	replaceManaged(
		relativePath: string,
		bytes: Uint8Array,
		expectedDev: string,
		expectedIno: string,
		expectedSize: string,
		expectedMtimeNs: string,
		expectedCtimeNs: string,
		expectedSha256: string,
	): { ok: boolean; code?: string };
	removeManaged(
		relativePath: string,
		expectedDev: string,
		expectedIno: string,
		expectedSize: string,
		expectedMtimeNs: string,
		expectedCtimeNs: string,
		expectedSha256: string,
	): { ok: boolean; code?: string };
};
export type LockRecord = {
	attemptId: string;
	pid: number;
	bootId?: string;
	processStartId: string;
	createdAt: number;
	heartbeatAt: number;
	leaseExpiresAt: number;
	released?: boolean;
};

export interface ManagedLockRetirementTestEvent {
	readonly path: string;
	readonly attemptId: string;
}

export interface ManagedLockReleaseTestEvent {
	readonly path: string;
	readonly fd: number;
}

/** Test-only seams around managed lock contention, retirement and release verification. */
export const ManagedLockTestHooks: {
	beforeContentionWait?: (lockPath: string) => void;
	beforeObservedRetirement?: (event: ManagedLockRetirementTestEvent) => void;
	afterObservedRetirement?: (event: ManagedLockRetirementTestEvent) => void;
	beforeReleaseDescriptorVerification?: (event: ManagedLockReleaseTestEvent) => void;
	afterReleaseDurable?: (lockPath: string) => void;
} = {};

/** Captured configured-root authority for managed paths only. */
export interface ManagedDirectoryRoot {
	readonly canonicalPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	/** Full Windows file identifier (`FILE_ID_INFO.FileId`) as lowercase hex, when available. */
	readonly fileId?: string;
	readonly fileSystem?: string;
	readonly volumeGuid?: string;
}

/**
 * Establish the first managed directory beneath a potentially shared ancestor.
 * The ancestor is used only to create the managed chain; every component from
 * `configuredRoot` downward is independently type, symlink, owner, mode, and
 * ACL checked. This deliberately does not impose owner-only policy on `/tmp`.
 */
export function prepareManagedDirectoryRoot(
	configuredRoot: string,
	policy: ManagedSessionSecurityPolicy = "default",
): ManagedDirectoryRoot {
	const target = path.resolve(configuredRoot);
	const missing: string[] = [];
	let existing = target;
	for (;;) {
		try {
			assertSafeDirectory(existing);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = path.dirname(existing);
			if (parent === existing) throw new Error(`Managed root is unavailable: ${configuredRoot}`);
			missing.unshift(path.basename(existing));
			existing = parent;
		}
	}
	let current = canonicalRealpathSync(existing);
	for (const component of missing) {
		current = path.join(current, component);
		const created = ensureDirectoryComponent(current);
		secureManagedDirectory(current, created, policy);
	}
	if (missing.length === 0) secureManagedDirectory(current, false, policy);
	return managedDirectoryRoot(current);
}
export function managedDirectoryRoot(configuredRoot: string): ManagedDirectoryRoot {
	const canonicalPath = canonicalRealpathSync(configuredRoot);
	const stat = fs.lstatSync(canonicalPath, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe managed root: ${configuredRoot}`);
	return managedDirectoryRootFromStat(canonicalPath, stat);
}

/** Bind a prechecked directory stat to its full native identity, including Windows ReFS identifiers. */
export function managedDirectoryRootFromStat(canonicalPath: string, stat: fs.BigIntStats): ManagedDirectoryRoot {
	const identity = captureManagedDirectoryIdentity(
		canonicalPath,
		stat,
		managedStoragePlatform(),
		managedStorageIdentityResolver(),
	);
	return Object.freeze({
		canonicalPath,
		dev: identity.dev,
		ino: identity.ino,
		...(identity.fileId === undefined ? {} : { fileId: identity.fileId }),
		...(identity.fileSystem === undefined ? {} : { fileSystem: identity.fileSystem }),
		...(identity.volumeGuid === undefined ? {} : { volumeGuid: identity.volumeGuid }),
	});
}

export function retainManagedDirectoryAuthority(
	root: ManagedDirectoryRoot,
	directory: string,
	expected?: { dev: bigint; ino: bigint },
): RecoveryFsRoot | undefined {
	assertManagedDirectoryRoot(root);
	const resolved = canonicalizeManagedPathWithinRoot(root.canonicalPath, directory);
	const relative = managedRelativePath(root, resolved).join("/");
	if (process.platform !== "linux" || ManagedSessionStorageTestHooks.forcePathBacked) return undefined;
	const named = fs.lstatSync(resolved, { bigint: true });
	if (!named.isDirectory() || named.isSymbolicLink()) throw new Error("Managed directory authority is unavailable");
	if (expected && (canonicalDeviceId(named.dev) !== expected.dev || canonicalFileId(named.ino) !== expected.ino))
		throw new Error("Managed directory identity changed before retention");
	const rootAuthority = nativeSessionStorage().openRecoveryFsRootExpected(
		root.canonicalPath,
		root.dev.toString(),
		root.ino.toString(),
		true,
	);
	try {
		const retainedRoot = rootAuthority.identity();
		if (
			!retainedRoot.ok ||
			!retainedRoot.identity ||
			retainedRoot.identity.dev !== root.dev.toString() ||
			retainedRoot.identity.ino !== root.ino.toString()
		)
			throw new Error("Managed root authority changed");
		const rootRecovery = rootAuthority.recoveryReaperMetrics();
		const rootRecoveryUnhealthy = !rootRecovery.ok || Boolean(rootRecovery.code);
		if (rootRecoveryUnhealthy)
			logger.warn("Managed recovery sidecar reaping", {
				ok: rootRecovery.ok,
				code: rootRecovery.code,
				reapedCount: rootRecovery.totalReapedFiles,
				reapedBytes: rootRecovery.totalReapedBytes,
				failureCount: rootRecovery.totalFailures,
				scanLimited: rootRecovery.scanLimited,
			});
		const authority = rootAuthority.retainManagedDirectory(
			relative,
			canonicalDeviceId(named.dev).toString(),
			canonicalFileId(named.ino).toString(),
		);
		const recovery = authority.recoveryReaperMetrics();
		if (
			!rootRecoveryUnhealthy &&
			(!recovery.ok ||
				recovery.code ||
				recovery.totalReapedFiles !== "0" ||
				recovery.totalFailures !== "0" ||
				recovery.scanLimited)
		)
			logger.warn("Managed recovery sidecar reaping", {
				ok: recovery.ok,
				code: recovery.code,
				reapedCount: recovery.totalReapedFiles,
				reapedBytes: recovery.totalReapedBytes,
				failureCount: recovery.totalFailures,
				scanLimited: recovery.scanLimited,
			});
		return authority;
	} finally {
		rootAuthority.close();
	}
}

function ensureDirectoryComponent(pathname: string): boolean {
	let created = false;
	try {
		fs.mkdirSync(pathname, { mode: 0o700 });
		created = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	assertSafeDirectory(pathname);
	return created;
}

export function revalidateManagedDirectoryRoot(root: ManagedDirectoryRoot): ManagedDirectoryRoot {
	const named = fs.lstatSync(root.canonicalPath, { bigint: true });
	const validation = validateManagedDirectoryIdentity(
		root.canonicalPath,
		named,
		root,
		managedStoragePlatform(),
		managedStorageIdentityResolver(),
	);
	if (validation.match === "same") return root;
	if (validation.match === "volume_renumbered") {
		return Object.freeze({
			canonicalPath: root.canonicalPath,
			dev: validation.identity.dev,
			ino: validation.identity.ino,
			...(validation.identity.fileId === undefined ? {} : { fileId: validation.identity.fileId }),
			...(validation.identity.fileSystem === undefined ? {} : { fileSystem: validation.identity.fileSystem }),
			...(validation.identity.volumeGuid === undefined ? {} : { volumeGuid: validation.identity.volumeGuid }),
		});
	}
	throw new Error(`Managed root authority changed: ${root.canonicalPath}`);
}

export function assertManagedDirectoryRoot(root: ManagedDirectoryRoot): void {
	revalidateManagedDirectoryRoot(root);
}

/** Verify the configured root without rewriting its ownership, mode, or ACLs. */
function ensureManagedRoot(root: ManagedDirectoryRoot): void {
	assertManagedDirectoryRoot(root);
}

/** Resolve aliases above a managed root without following descendant symlinks. */
function canonicalRealpathSync(pathname: string, depth = 0): string {
	if (process.platform === "win32") return fs.realpathSync.native(pathname);
	const resolved = path.resolve(pathname);
	if (!resolved.includes("\\")) return fs.realpathSync.native(pathname);
	if (depth > 40) throw new Error(`Managed path realpath depth exceeded: ${pathname}`);
	// Older Bun releases normalize POSIX backslashes inside realpath even
	// though lstat accepts them as literal filename bytes.
	const parsed = path.parse(resolved);
	let current = parsed.root;
	for (const component of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
		const next = path.join(current, component);
		const named = fs.lstatSync(next);
		if (named.isSymbolicLink()) {
			current = canonicalRealpathSync(path.resolve(current, fs.readlinkSync(next)), depth + 1);
		} else {
			current = next;
		}
	}
	return current;
}

/** Resolve aliases above a managed root without following descendant symlinks. */
function canonicalizeManagedPathWithinRoot(rootPath: string, pathname: string): string {
	const canonicalRootPath = path.resolve(rootPath);
	const namedRoot = fs.lstatSync(canonicalRootPath, { bigint: true });
	if (!namedRoot.isDirectory() || namedRoot.isSymbolicLink())
		throw new Error(`Managed root authority changed: ${canonicalRootPath}`);
	const matchesRootIdentity = (candidate: string): boolean => {
		try {
			const named = fs.lstatSync(candidate, { bigint: true });
			return named.dev === namedRoot.dev && named.ino === namedRoot.ino;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return false;
			throw error;
		}
	};
	const resolvedPath = path.resolve(pathname);
	const filesystemRoot = path.parse(resolvedPath).root;
	const components = path.relative(filesystemRoot, resolvedPath).split(path.sep).filter(Boolean);
	let currentPath = filesystemRoot;
	let reachedManagedRoot = currentPath === canonicalRootPath;
	if (reachedManagedRoot) currentPath = canonicalRootPath;

	for (let index = 0; index < components.length; index++) {
		const component = components[index]!;
		const nextPath = path.join(currentPath, component);
		if (!reachedManagedRoot) {
			if (nextPath === canonicalRootPath) {
				reachedManagedRoot = true;
				currentPath = canonicalRootPath;
				continue;
			}
			let canonicalPrefix: string;
			try {
				canonicalPrefix = canonicalRealpathSync(nextPath);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR")
					throw new Error(`Managed path escapes configured root: ${pathname}`, { cause: error });
				throw error;
			}
			// Case-insensitive volumes can resolve a differently cased ancestor to the
			// configured root while the literal-backslash walker preserves its lexical
			// spelling. Root identity proves that ancestor is the root; a sibling with a
			// distinct inode on a case-sensitive volume remains outside the root.
			if (canonicalPrefix === canonicalRootPath || matchesRootIdentity(canonicalPrefix)) {
				reachedManagedRoot = true;
				currentPath = canonicalRootPath;
				continue;
			}
			currentPath = nextPath;
			continue;
		}

		let named: fs.Stats;
		try {
			named = fs.lstatSync(nextPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return path.join(currentPath, ...components.slice(index));
			throw error;
		}
		if (named.isSymbolicLink()) throw new Error(`Managed path contains symlink: ${nextPath}`);
		if (index < components.length - 1 && !named.isDirectory())
			throw new Error(`Managed path component is not a directory: ${nextPath}`);
		currentPath = nextPath;
	}

	if (!reachedManagedRoot) throw new Error(`Managed path escapes configured root: ${pathname}`);
	return currentPath;
}

function relativeWithinManagedRoot(rootPath: string, pathname: string): readonly string[] {
	const canonicalPath = canonicalizeManagedPathWithinRoot(rootPath, pathname);
	const relative = path.relative(rootPath, canonicalPath);
	if (process.platform === "win32") {
		const canonicalRoot = path.win32.normalize(rootPath);
		const canonicalCandidate = path.win32.normalize(canonicalPath);
		const rootPrefix = canonicalRoot.endsWith(path.win32.sep) ? canonicalRoot : `${canonicalRoot}${path.win32.sep}`;
		if (canonicalCandidate !== canonicalRoot && !canonicalCandidate.startsWith(rootPrefix))
			throw new Error(`Managed path escapes configured root: ${pathname}`);
	}
	if (relative === "") return [];
	if (path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
		throw new Error(`Managed path escapes configured root: ${pathname}`);
	return relative.split(path.sep);
}

function managedRelativePath(root: ManagedDirectoryRoot, pathname: string): readonly string[] {
	return relativeWithinManagedRoot(root.canonicalPath, pathname);
}

const PROCESS_START_ID = randomUUID();

class ManagedSecurityError extends Error {
	readonly #classification: string;

	constructor(pathname: string, result: NativeSecurity) {
		const classification = result.ok ? "unexpected_security_state" : result.code;
		super(
			result.ok
				? `Unexpected security state for ${pathname}`
				: `Owner-only security rejected ${pathname}: ${classification}`,
		);
		this.name = "ManagedSecurityError";
		this.#classification = classification;
	}

	getClassification(): string {
		return this.#classification;
	}
}

export function managedSecurityFailureClassification(error: unknown): string | undefined {
	return error instanceof ManagedSecurityError ? error.getClassification() : undefined;
}

function securityError(pathname: string, result: NativeSecurity): Error {
	return new ManagedSecurityError(pathname, result);
}

function secure(pathname: string, kind: "directory" | "file"): void {
	const native = nativeSessionStorage();
	const applied = validateNativeSecurityResult(native.applyOwnerOnlyPathSecurity(pathname, kind), "apply", kind);
	if (!applied.ok) throw securityError(pathname, applied);
	const verified = validateNativeSecurityResult(native.verifyOwnerOnlyPathSecurity(pathname, kind), "verify", kind);
	if (!verified.ok) throw securityError(pathname, verified);
}

function windowsExistingVerifyFirst(policy: ManagedSessionSecurityPolicy): boolean {
	return process.platform === "win32" && policy === "windows-existing-verify-first";
}

function assertManagedPathIdentity(pathname: string, kind: "directory" | "file", expected: fs.BigIntStats): void {
	const current = fs.lstatSync(pathname, { bigint: true });
	if (current.isSymbolicLink()) throw new Error("reparse_point");
	const expectedKind = kind === "directory" ? current.isDirectory() : current.isFile();
	if (!expectedKind) throw new Error(kind === "directory" ? "not_directory" : "not_file");
	if (current.dev !== expected.dev || current.ino !== expected.ino) throw new Error("identity_mismatch");
}

function verifyExistingManagedPathSecurity(
	pathname: string,
	kind: "directory" | "file",
	expected: fs.BigIntStats,
): void {
	const verified = validateNativeSecurityResult(
		nativeSessionStorage().verifyOwnerOnlyPathSecurityExpected(
			pathname,
			kind,
			canonicalDeviceId(expected.dev),
			canonicalFileId(expected.ino),
		),
		"verify",
		kind,
	);
	assertManagedPathIdentity(pathname, kind, expected);
	if (!verified.ok) throw securityError(pathname, verified);
}

function secureExistingManagedDirectory(pathname: string, kind: "directory" | "file"): void {
	const named = fs.lstatSync(pathname, { bigint: true });
	const safeKind = kind === "directory" ? named.isDirectory() : named.isFile();
	if (!safeKind || named.isSymbolicLink()) throw new Error(`Unsafe managed ${kind}: ${pathname}`);
	const verified = validateNativeSecurityResult(
		nativeSessionStorage().verifyOwnerOnlyPathSecurityExpected(
			pathname,
			kind,
			canonicalDeviceId(named.dev),
			canonicalFileId(named.ino),
		),
		"verify",
		kind,
	);
	assertManagedPathIdentity(pathname, kind, named);
	if (verified.ok) return;
	// owner_mismatch: directory owner is not the current user. Repair attempts ownership transfer.
	// If the user lacks SeTakeOwnershipPrivilege (non-elevated), the repair will fail with
	// io_error, which is caught as a security error with clear context below.
	if (verified.code !== "acl_verify_failed" && verified.code !== "owner_mismatch") {
		throw securityError(pathname, verified);
	}
	const repaired = validateNativeSecurityResult(
		nativeSessionStorage().repairOwnerOnlyPathSecurityExpected(
			pathname,
			kind,
			canonicalDeviceId(named.dev),
			canonicalFileId(named.ino),
		),
		"verify",
		kind,
	);
	if (!repaired.ok) {
		// If initial verification was owner_mismatch and repair failed (typically io_error
		// when the user lacks SeTakeOwnershipPrivilege), provide clear context.
		if (verified.code === "owner_mismatch" && repaired.code === "io_error") {
			throw new Error(
				`${kind} owner mismatch: unable to take ownership (need administrator privileges or file ownership): ${pathname}`,
			);
		}
		throw securityError(pathname, repaired);
	}
	assertManagedPathIdentity(pathname, kind, named);
}

function secureManagedDirectory(pathname: string, created: boolean, policy: ManagedSessionSecurityPolicy): void {
	if (!created && windowsExistingVerifyFirst(policy)) {
		secureExistingManagedDirectory(pathname, "directory");
		return;
	}
	secure(pathname, "directory");
}

/** Exact, identity-bound read access retained for the lifetime of one managed stream. */
export interface ManagedSessionReadLease {
	readRange(start: number, length: number): Uint8Array;
	close(): void;
}

/** Internal retained-root capability for one managed descendant subtree. */
export class ManagedSessionDescendantStore {
	readonly #root: ManagedDirectoryRoot;
	readonly #baseDir: string;
	readonly #policy: ManagedSessionSecurityPolicy;
	readonly #access: "read-only" | "read-write";
	readonly #authority: RecoveryFsRoot | undefined;
	readonly #directRecoveryRoot: boolean;
	#ownsAuthority = false;
	#closed = false;
	#immutableArtifactBucket = false;
	#namespaceCounter = false;
	#reconcilingReplacementCleanup = false;
	#replacementCleanupReconciled = new Set<string>();
	#remnantReapInFlight = false;
	#remnantReapTimer: NodeJS.Timeout | undefined;
	#knownRemnants = new Map<string, { dueAt: number; parentPath: string; parentIdentity: ReaperParentIdentity }>();
	#knownRemnantPendingSlots = new Map<string, { parentPath: string; parentIdentity: ReaperParentIdentity }>();
	#deferredRemnantBatches = new Map<
		string,
		{ parentPath: string; parentIdentity: ReaperParentIdentity; names: Set<string> }
	>();
	#deferredRemnantNameCount = 0;
	#unindexedHardLinkAttempts = new Map<string, string>();
	#deadPublisherColdPassMarkers = new Set<string>();
	#deadPublisherColdPassRetry = false;
	readonly #authorityBaseDir: string;
	/** Logical profile root inherited by nested managed session destinations. */
	readonly #profileAgentDir: string;
	readonly #pendingWorkRoot: ManagedDirectoryRoot | undefined;
	#subtreeRoot: ManagedDirectoryRoot;
	readonly #verifiedSerialRebindings: Array<{ previousDev: bigint; currentDev: bigint }> = [];

	constructor(
		root: ManagedDirectoryRoot,
		baseDir: string,
		retained?: { authority: RecoveryFsRoot; authorityBaseDir: string },
		policy?: ManagedSessionSecurityPolicy,
		profileAgentDir?: string,
		expectedSubtreeRoot?: ManagedDirectoryRoot,
		access: "read-only" | "read-write" = "read-write",
	) {
		if (access !== "read-only" && access !== "read-write") throw new Error("managed_store_access_invalid");
		if (access === "read-only" && retained) throw new Error("managed_read_store_cannot_borrow_authority");
		if (access === "read-only" && !expectedSubtreeRoot)
			throw new Error("managed_read_store_requires_existing_identity");
		assertManagedDirectoryRoot(root);
		let canonicalBaseDir: string;
		try {
			canonicalBaseDir = canonicalizeManagedPathWithinRoot(root.canonicalPath, baseDir);
		} catch (error) {
			// If canonicalization fails with a symlink error on a retained path,
			// the binding has changed: the path no longer resolves to the original inode.
			if (retained && error instanceof Error && error.message.startsWith("Managed path contains symlink:")) {
				throw new Error("Managed descendant root binding changed");
			}
			throw error;
		}
		let canonicalAuthorityBaseDir: string;
		if (retained) {
			try {
				canonicalAuthorityBaseDir = canonicalizeManagedPathWithinRoot(
					root.canonicalPath,
					retained.authorityBaseDir,
				);
			} catch (error) {
				// If canonicalization fails with a symlink error on a retained path,
				// the binding has changed: the path no longer resolves to the original inode.
				if (error instanceof Error && error.message.startsWith("Managed path contains symlink:")) {
					throw new Error("Managed descendant root binding changed");
				}
				throw error;
			}
		} else {
			canonicalAuthorityBaseDir = canonicalBaseDir;
		}
		managedRelativePath(root, canonicalBaseDir);

		this.#root = root;
		this.#baseDir = canonicalBaseDir;
		this.#policy = policy ?? "default";
		this.#access = access;
		this.#profileAgentDir = profileAgentDir ?? root.canonicalPath;
		this.#pendingWorkRoot = selectPendingWorkRoot(root, this.#profileAgentDir, this.#baseDir);
		this.#authorityBaseDir = canonicalAuthorityBaseDir;
		this.#directRecoveryRoot = !retained;
		if (retained) {
			const relative = relativeWithinManagedRoot(canonicalAuthorityBaseDir, this.#baseDir).join("/");
			// For the root case (authorityBaseDir === baseDir, relative === ""), the
			// stable identity() result carries the exact root dev/inode without
			// snapshotting the entire live session tree. snapshotManagedTree("")
			// walks every mutable descendant, so concurrent writers (other GJC
			// processes appending jsonl/resident-cache/recovery data) make the
			// snapshot return identity_mismatch (#3906). Mirrors #assertBound(),
			// which already uses identity() for this same case. Nested descendants
			// (relative !== "") still snapshot their subtree as before.
			if (relative === "") {
				const rootIdentity = retained.authority.identity();
				if (!rootIdentity.ok || !rootIdentity.identity)
					throw new Error(rootIdentity.code ?? "Managed subtree identity unavailable");
				this.#subtreeRoot = Object.freeze({
					canonicalPath: this.#baseDir,
					dev: canonicalDeviceId(BigInt(rootIdentity.identity.dev)),
					ino: canonicalFileId(BigInt(rootIdentity.identity.ino)),
				});
			} else {
				const captured = retained.authority.snapshotManagedTree(relative);
				if (!captured.ok || !captured.snapshot)
					throw new Error(captured.code ?? "Managed subtree identity unavailable");
				this.#subtreeRoot = Object.freeze({
					canonicalPath: this.#baseDir,
					dev: canonicalFileId(BigInt(captured.snapshot.rootDev)),
					ino: canonicalFileId(BigInt(captured.snapshot.rootIno)),
				});
			}
			this.#authority = retained.authority;
			if (
				expectedSubtreeRoot &&
				(expectedSubtreeRoot.canonicalPath !== this.#baseDir ||
					expectedSubtreeRoot.dev !== this.#subtreeRoot.dev ||
					expectedSubtreeRoot.ino !== this.#subtreeRoot.ino)
			)
				throw new Error("Managed subtree authority changed during establishment");
			this.#assertBound();

			return;
		}
		assertManagedDirectoryRoot(root);
		if (expectedSubtreeRoot) {
			if (expectedSubtreeRoot.canonicalPath !== this.#baseDir)
				throw new Error("Managed subtree authority path mismatch");
			assertManagedDirectoryRoot(expectedSubtreeRoot);
			const verified = validateNativeSecurityResult(
				process.platform === "win32"
					? nativeSessionStorage().verifyOwnerOnlyPathSecurityExpected(
							this.#baseDir,
							"directory",
							expectedSubtreeRoot.dev,
							expectedSubtreeRoot.ino,
						)
					: nativeSessionStorage().verifyOwnerOnlyPathSecurity(this.#baseDir, "directory"),
				"verify",
				"directory",
			);
			if (!verified.ok) throw securityError(this.#baseDir, verified);
			assertManagedDirectoryRoot(expectedSubtreeRoot);
		} else {
			ensureManagedDirectory(this.#baseDir, root, this.#policy);
		}
		const subtreeStat = fs.lstatSync(this.#baseDir, { bigint: true });
		const subtreePlatform = managedStoragePlatform();
		if (
			this.#baseDir === root.canonicalPath &&
			(canonicalDeviceId(subtreeStat.dev, subtreePlatform) !== root.dev ||
				canonicalFileId(subtreeStat.ino) !== root.ino)
		)
			throw new Error("Managed root authority changed");
		if (
			expectedSubtreeRoot &&
			(canonicalDeviceId(subtreeStat.dev, subtreePlatform) !== expectedSubtreeRoot.dev ||
				canonicalFileId(subtreeStat.ino) !== expectedSubtreeRoot.ino)
		)
			throw new Error("Managed subtree authority changed during establishment");
		const subtreeIdentity = captureManagedDirectoryIdentity(
			this.#baseDir,
			subtreeStat,
			subtreePlatform,
			managedStorageIdentityResolver(),
		);
		const capturedStatDev = canonicalDeviceId(subtreeStat.dev, subtreePlatform);
		const capturedStatIno = canonicalFileId(subtreeStat.ino);
		if (
			subtreeIdentity.dev !== capturedStatDev ||
			subtreeIdentity.ino !== capturedStatIno ||
			(expectedSubtreeRoot &&
				(subtreeIdentity.dev !== expectedSubtreeRoot.dev ||
					subtreeIdentity.ino !== expectedSubtreeRoot.ino ||
					(expectedSubtreeRoot.volumeGuid !== undefined &&
						subtreeIdentity.volumeGuid !== expectedSubtreeRoot.volumeGuid) ||
					(expectedSubtreeRoot.fileId !== undefined && subtreeIdentity.fileId !== expectedSubtreeRoot.fileId) ||
					(expectedSubtreeRoot.fileId === undefined &&
						isRefsFileSystem(subtreeIdentity.fileSystem) &&
						subtreePlatform === "win32")))
		)
			throw new Error("Managed subtree authority changed during establishment");
		this.#subtreeRoot = Object.freeze({
			canonicalPath: this.#baseDir,
			dev: subtreeIdentity.dev,
			ino: subtreeIdentity.ino,
			...(subtreeIdentity.fileId === undefined ? {} : { fileId: subtreeIdentity.fileId }),
			...(subtreeIdentity.fileSystem === undefined ? {} : { fileSystem: subtreeIdentity.fileSystem }),
			...(subtreeIdentity.volumeGuid === undefined ? {} : { volumeGuid: subtreeIdentity.volumeGuid }),
		});
		if (process.platform === "linux" && access === "read-write" && !ManagedSessionStorageTestHooks.forcePathBacked) {
			// Opening a writable root can reap recovery files. Do not adopt a
			// fresh lstat after validating the caller's subtree identity.
			// ensureManagedDirectory secures descendants and expectedSubtreeRoot was
			// verified owner-only above, but a configured root itself (an explicit
			// --session-dir, which gjc creates 0755) keeps its own mode, so only its
			// identity is checked there.
			const configuredRootOnly = this.#baseDir === root.canonicalPath && !expectedSubtreeRoot;
			this.#authority = nativeSessionStorage().openRecoveryFsRootExpected(
				this.#baseDir,
				this.#subtreeRoot.dev.toString(),
				this.#subtreeRoot.ino.toString(),
				!configuredRootOnly,
			);
			this.#ownsAuthority = true;
		}
	}

	/** Map a device ID through verified same-volume Windows serial rebindings this store accepted. */
	reconcileVerifiedSerialDevice(dev: bigint): bigint {
		let current = dev;
		for (const rebinding of this.#verifiedSerialRebindings) {
			if (rebinding.previousDev === current) current = rebinding.currentDev;
		}
		return current;
	}

	get dir(): string {
		return this.#baseDir;
	}

	get rootAuthority(): ManagedDirectoryRoot {
		return this.#root;
	}

	get subtreeRootAuthority(): ManagedDirectoryRoot {
		return this.#subtreeRoot;
	}

	get securityPolicy(): ManagedSessionSecurityPolicy {
		return this.#policy;
	}

	get profileAgentDir(): string {
		return this.#profileAgentDir;
	}

	deriveSubtree(relativePath: string): ManagedSessionDescendantStore {
		const child = this.ensureDirectory(relativePath);
		const resolved = this.#resolve(relativePath);
		if (!this.#authority)
			return new ManagedSessionDescendantStore(this.#root, resolved, undefined, this.#policy, this.#profileAgentDir);
		return this.retainExistingSubtree(relativePath, child);
	}

	/** Inspect every existing prefix, even on a miss. Never open a recovery domain for lookup. */
	inspectArtifactBucket(relativePath: string): ManagedDirectoryRoot | null {
		if (!/^\+0\.shards(?:\/[0-9a-f]{2}){6}$/.test(relativePath)) throw new Error("unsafe_artifacts");
		this.verifyRootSecurity();
		let current = this.#subtreeRoot;
		for (const component of relativePath.split("/")) {
			const canonicalPath = path.join(current.canonicalPath, component);
			const named = fs.lstatSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
			if (!named) {
				assertManagedDirectoryRoot(current);
				this.#assertBound();
				return null;
			}
			if (named.isSymbolicLink()) throw new Error(`Managed path contains symlink: ${canonicalPath}`);
			if (!named.isDirectory() || canonicalDeviceId(named.dev, managedStoragePlatform()) !== this.#subtreeRoot.dev)
				throw new Error("unsafe_artifacts");
			const fd = fs.openSync(
				canonicalPath,
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY,
			);
			try {
				const opened = fs.fstatSync(fd, { bigint: true });
				if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error("artifact_bucket_changed");
				const security = validateNativeSecurityResult(
					nativeSessionStorage().verifyOwnerOnlyFdSecurity(canonicalPath, "directory", fd),
					"verify",
					"directory",
				);
				if (!security.ok) throw securityError(canonicalPath, security);
				assertManagedDirectoryRoot(current);
				current = {
					canonicalPath,
					dev: canonicalDeviceId(named.dev, managedStoragePlatform()),
					ino: canonicalFileId(named.ino),
				};
				assertManagedDirectoryRoot(current);
			} finally {
				fs.closeSync(fd);
			}
		}
		this.#assertBound();
		return current;
	}

	/** Dedicated immutable buckets have no replacement protocol. Never adopt or reap peer receipts here. */
	openArtifactBucketForPublication(relativePath: string): ManagedSessionDescendantStore {
		this.#assertWritable();
		if (!this.#authority) throw new Error("managed_subtree_authority_unavailable");
		let root = this.inspectArtifactBucket(relativePath);
		if (!root) {
			const created = this.#authority.ensureManagedDirectory(this.#relative(this.#resolve(relativePath)));
			if (!created.ok || !created.identity) throw new Error(created.code ?? "managed_directory_create_failed");
			root = this.inspectArtifactBucket(relativePath);
			if (!root || String(root.dev) !== created.identity.dev || String(root.ino) !== created.identity.ino)
				throw new Error("artifact_bucket_changed");
		}
		const bucket = this.retainExistingSubtree(relativePath, root);
		bucket.#immutableArtifactBucket = true;
		return bucket;
	}

	/** Only for a validated issuance binding. The control subtree was issued with
	 * next-id alone and its atomic exchanges stage in the owner's recovery area. */
	retainArtifactNamespaceCounter(control: ManagedDirectoryRoot): ManagedSessionDescendantStore {
		this.assertArtifactNamespaceOwner();
		const counter = this.retainExistingSubtree("artifacts-v2/control", control);
		counter.#namespaceCounter = true;
		return counter;
	}

	/** Borrow the same recovery domain and pin an existing child without creating or repairing it. */
	retainExistingSubtree(relativePath: string, child: ManagedDirectoryRoot): ManagedSessionDescendantStore {
		this.#assertWritable();
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority || child.canonicalPath !== resolved)
			throw new Error("managed_subtree_authority_unavailable");
		const retainedChild = this.#authority.retainManagedDirectory(
			this.#relative(resolved),
			child.dev.toString(),
			child.ino.toString(),
		);
		try {
			const derived = new ManagedSessionDescendantStore(
				this.#root,
				resolved,
				{
					authority: retainedChild,
					authorityBaseDir: resolved,
				},
				this.#policy,
				this.#profileAgentDir,
			);
			derived.#ownsAuthority = true;
			return derived;
		} catch (error) {
			retainedChild.close();
			throw error;
		}
	}

	retainAuthority(): RecoveryFsRoot | undefined {
		this.#assertWritable();
		if (!this.#authority) return undefined;
		return this.#authority.retainManagedDirectory(
			"",
			this.#subtreeRoot.dev.toString(),
			this.#subtreeRoot.ino.toString(),
		);
	}

	/**
	 * Release an authority this store opened itself. Retained authorities are owned by
	 * the security context that supplied them and are never closed here. Idempotent.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#remnantReapTimer) {
			clearTimeout(this.#remnantReapTimer);
			this.#remnantReapTimer = undefined;
		}
		this.#knownRemnants.clear();
		this.#knownRemnantPendingSlots.clear();
		this.#deferredRemnantBatches.clear();
		this.#deferredRemnantNameCount = 0;
		this.#unindexedHardLinkAttempts.clear();
		this.#deadPublisherColdPassMarkers.clear();
		this.#deadPublisherColdPassRetry = false;
		if (this.#access === "read-write") {
			try {
				this.#sweepOrphanPendingWorkMarkers();
			} catch {
				// Closing never fails on best-effort marker hygiene.
			}
		}
		if (!this.#ownsAuthority || !this.#authority) return;
		this.#authority.close();
	}

	assertBound(): void {
		this.#assertBound();
	}

	/** Run the fail-closed mutation preflight for a raw path write outside the store's writers. */
	assertMutationPreflight(): void {
		this.#beforeMutation();
		this.#assertBound();
	}

	verifyRootSecurity(): void {
		this.#assertBound();
		if (this.#authority) {
			if (this.#authorityBaseDir === this.#baseDir) {
				const verified = this.#authority.verifyOwnerOnlyDirectory();
				if (!verified.ok) throw new Error(verified.code ?? "acl_verify_failed");
			} else {
				this.#assertBound();
				return;
			}
		} else {
			const named = fs.lstatSync(this.#baseDir, { bigint: true });
			if (!named.isDirectory() || named.isSymbolicLink())
				throw new Error(`Unsafe managed directory: ${this.#baseDir}`);
			if (windowsExistingVerifyFirst(this.#policy))
				verifyExistingManagedPathSecurity(this.#baseDir, "directory", named);
			else {
				const verified = validateNativeSecurityResult(
					nativeSessionStorage().verifyOwnerOnlyPathSecurity(this.#baseDir, "directory"),
					"verify",
					"directory",
				);
				if (!verified.ok) throw securityError(this.#baseDir, verified);
			}
		}
		this.#assertBound();
	}

	/** Capture a directory identity through this store's retained managed root without repairing it. */
	captureDirectoryIdentity(relativePath: string): {
		dev: string;
		ino: string;
		fileId?: string;
		fileSystem?: string;
	} {
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (this.#access === "read-only" || !this.#authority) this.#assertPathBackedDirectoryChain(resolved);
		const named = fs.lstatSync(resolved, { bigint: true });
		if (!named.isDirectory() || named.isSymbolicLink()) throw new Error("managed_directory_identity_unavailable");
		const dev = canonicalDeviceId(named.dev);
		const ino = canonicalFileId(named.ino);
		if (dev !== this.#subtreeRoot.dev) throw new Error("managed_directory_identity_unavailable");
		if (this.#authority) {
			const retainedRelative = this.#relative(resolved);
			if (retainedRelative === "") {
				if (dev !== this.#subtreeRoot.dev || ino !== this.#subtreeRoot.ino)
					throw new Error("Managed descendant root binding changed");
			} else {
				const retained = this.#authority.retainManagedDirectory(retainedRelative, dev.toString(), ino.toString());
				try {
					const identity = retained.identity();
					if (
						!identity.ok ||
						!identity.identity ||
						identity.identity.dev !== dev.toString() ||
						identity.identity.ino !== ino.toString()
					)
						throw new Error(identity.code ?? "managed_directory_identity_unavailable");
				} finally {
					retained.close();
				}
			}
		}
		const after = fs.lstatSync(resolved, { bigint: true });
		if (
			!after.isDirectory() ||
			after.isSymbolicLink() ||
			canonicalDeviceId(after.dev) !== dev ||
			canonicalFileId(after.ino) !== ino
		)
			throw new Error("managed_directory_identity_changed");
		const full =
			managedStoragePlatform() === "win32"
				? captureManagedDirectoryIdentity(resolved, named, "win32", managedStorageIdentityResolver())
				: undefined;
		this.#assertBound();
		return {
			dev: dev.toString(),
			ino: ino.toString(),
			...(full?.fileId === undefined ? {} : { fileId: full.fileId }),
			...(full?.fileSystem === undefined ? {} : { fileSystem: full.fileSystem }),
		};
	}

	#assertBound(): void {
		if (!this.#authority) {
			const platform = managedStoragePlatform();
			const named = fs.lstatSync(this.#baseDir, { bigint: true });
			const numericMatch =
				named.isDirectory() &&
				!named.isSymbolicLink() &&
				canonicalDeviceId(named.dev, platform) === this.#subtreeRoot.dev &&
				canonicalFileId(named.ino) === this.#subtreeRoot.ino;
			if (
				!numericMatch ||
				(platform === "win32" &&
					(this.#subtreeRoot.volumeGuid !== undefined || this.#subtreeRoot.fileId !== undefined))
			) {
				if (!named.isDirectory() || named.isSymbolicLink())
					throw new Error("Managed descendant root binding changed");
				const validation = validateManagedDirectoryIdentity(
					this.#baseDir,
					named,
					{
						dev: this.#subtreeRoot.dev,
						ino: this.#subtreeRoot.ino,
						...(this.#subtreeRoot.fileId === undefined ? {} : { fileId: this.#subtreeRoot.fileId }),
						...(this.#subtreeRoot.fileSystem === undefined ? {} : { fileSystem: this.#subtreeRoot.fileSystem }),
						...(this.#subtreeRoot.volumeGuid === undefined ? {} : { volumeGuid: this.#subtreeRoot.volumeGuid }),
					},
					platform,
					managedStorageIdentityResolver(),
				);
				if (validation.match === "same") return;
				if (validation.match !== "volume_renumbered") throw new Error("Managed descendant root binding changed");
				const previousDev = this.#subtreeRoot.dev;
				const volumeGuid = validation.identity.volumeGuid ?? this.#subtreeRoot.volumeGuid;
				const fileId = validation.identity.fileId ?? this.#subtreeRoot.fileId;
				const fileSystem = validation.identity.fileSystem ?? this.#subtreeRoot.fileSystem;
				this.#subtreeRoot = Object.freeze({
					canonicalPath: this.#subtreeRoot.canonicalPath,
					dev: validation.identity.dev,
					ino: validation.identity.ino,
					...(fileId === undefined ? {} : { fileId }),
					...(fileSystem === undefined ? {} : { fileSystem }),
					...(volumeGuid === undefined ? {} : { volumeGuid }),
				});
				this.#verifiedSerialRebindings.push({ previousDev, currentDev: validation.identity.dev });
			}
			return;
		}
		const named = fs.lstatSync(this.#baseDir, { bigint: true });
		const retained =
			this.#authorityBaseDir === this.#baseDir
				? this.#authority.identity()
				: (() => {
						const relative = path.relative(this.#authorityBaseDir, this.#baseDir).split(path.sep).join("/");
						const captured = this.#authority?.snapshotManagedTree(relative);
						return captured?.ok && captured.snapshot
							? { ok: true, identity: { dev: captured.snapshot.rootDev, ino: captured.snapshot.rootIno } }
							: { ok: false, identity: undefined };
					})();
		if (
			!retained.ok ||
			!retained.identity ||
			!named.isDirectory() ||
			named.isSymbolicLink() ||
			retained.identity.dev !== canonicalDeviceId(named.dev).toString() ||
			retained.identity.dev !== this.#subtreeRoot.dev.toString() ||
			retained.identity.ino !== this.#subtreeRoot.ino.toString() ||
			retained.identity.ino !== canonicalFileId(named.ino).toString()
		) {
			throw new Error("Managed descendant root binding changed");
		}
	}

	// During exact-unlink the receipt moves into its identity-bound slot, then
	// is scrubbed there. An unrelated empty file is not evidence of retirement.
	#observedReceiptRetirement(
		binding: ReplacementReceiptBinding,
		admitted: ManagedFileIdentity,
		read: ManagedFileSnapshot | undefined,
		placeholderRemoved: boolean,
		named: fs.BigIntStats | undefined,
		parentPath: string = this.#baseDir,
	): boolean {
		const platform = managedStoragePlatform();
		const admittedDev = canonicalPersistedDeviceId(admitted.dev, platform);
		if (admittedDev !== binding.receipt.dev || admitted.nlink !== 1n) return false;
		if (admitted.ino !== binding.receipt.ino && !placeholderRemoved) return false;
		if (
			named &&
			(!named.isFile() ||
				named.nlink !== 1n ||
				named.size !== 0n ||
				canonicalPersistedDeviceId(named.dev, platform) !== admittedDev)
		)
			return false;

		for (const slotName of replacementReceiptRetirementNames(binding.receipt, binding.predecessor)) {
			const slot = path.join(parentPath, slotName);
			let matched = false;
			try {
				const detached = captureManagedFileNoFollowBounded(
					slot,
					REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES,
					(_size, descriptor) => {
						matched =
							canonicalPersistedDeviceId(descriptor.dev, platform) === binding.receipt.dev &&
							descriptor.ino === binding.receipt.ino;
					},
				);
				return (
					matched &&
					(detached.identity.size === 0 || (!!read && sameReplacementIdentity(read.identity, detached.identity)))
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				// A concurrent scrub can itself interrupt the read of the slot.
				if (!matched || !(error instanceof Error && error.message === "source_changed")) return false;
				const scrubbed = fs.lstatSync(slot, { bigint: true, throwIfNoEntry: false });
				return (
					!!scrubbed?.isFile() &&
					scrubbed.nlink === 1n &&
					scrubbed.size === 0n &&
					canonicalPersistedDeviceId(scrubbed.dev, platform) === binding.receipt.dev &&
					canonicalFileId(scrubbed.ino) === binding.receipt.ino
				);
			}
		}
		return false;
	}

	#captureReplacementCleanupReceipt(
		operation: "canonical_receipt" | "detached_placeholder_receipt",
		pathname: string,
		binding: ReplacementReceiptBinding,
		maxBytes?: number,
	): ManagedFileSnapshot {
		const expected = binding.receipt;
		const parentPath = path.dirname(pathname);
		let admitted: ManagedFileIdentity | undefined;
		let read: ManagedFileSnapshot | undefined;
		let placeholderRemoved = false;
		try {
			return captureManagedFileNoFollowLimit(
				pathname,
				maxBytes,
				false,
				(_size, descriptor) => {
					admitted = descriptor;
				},
				(candidate, restat) => {
					read = candidate;
					const { dev, ino, size, nlink } = candidate.identity;
					if (operation !== "canonical_receipt" || ino === expected.ino || size !== 0 || nlink !== 1n) return;
					// Native removal first parks its own placeholder at this name.
					// Recheck the still-open descriptor if it has already been unlinked.
					const parked = fs.lstatSync(
						path.join(parentPath, `.gjc-exact-unlink-placeholder-${dev.toString(16)}-${ino.toString(16)}`),
						{ bigint: true, throwIfNoEntry: false },
					);
					const current = restat();
					placeholderRemoved =
						current.size === 0 &&
						(current.nlink === 0n ||
							(current.nlink === 1n && !!parked?.isFile() && sameIdentity(current, identity(parked))));
				},
			);
		} catch (error) {
			// Disappearance is already handled by the caller, without a fatal log.
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw error;
			const platform = managedStoragePlatform();
			const changed = error instanceof Error && error.message === "source_changed";
			const mayDefer =
				changed &&
				admitted !== undefined &&
				canonicalPersistedDeviceId(admitted.dev, platform) === expected.dev &&
				admitted.ino === expected.ino &&
				admitted.nlink === 1n;
			let rootFailure: unknown;
			try {
				this.#assertBound();
			} catch (failure) {
				rootFailure = failure;
			}
			let named: fs.BigIntStats | undefined;
			let observationFailure: unknown;
			if (!rootFailure) {
				try {
					named = fs.lstatSync(pathname, { bigint: true });
				} catch (failure) {
					observationFailure = failure;
				}
			}
			const disappeared = (observationFailure as NodeJS.ErrnoException)?.code === "ENOENT";
			if (
				changed &&
				!rootFailure &&
				operation === "canonical_receipt" &&
				(named || disappeared) &&
				admitted &&
				this.#observedReceiptRetirement(
					binding,
					admitted,
					read,
					disappeared && placeholderRemoved,
					named,
					parentPath,
				)
			) {
				throw new ReplacementReceiptCaptureDeferredError(pathname, error);
			}
			if (
				mayDefer &&
				!rootFailure &&
				(disappeared ||
					(named?.isFile() &&
						!named.isSymbolicLink() &&
						canonicalPersistedDeviceId(named.dev, managedStoragePlatform()) === expected.dev &&
						canonicalFileId(named.ino) === expected.ino &&
						named.nlink === 1n))
			) {
				// Leave peer retirement untouched for a later scan. The caller still
				// performs every root and target-append check before its mutation.
				throw new ReplacementReceiptCaptureDeferredError(pathname, error);
			}
			const failure = mayDefer ? (rootFailure ?? observationFailure ?? error) : error;
			const metadata = (descriptor: ManagedFileIdentity | undefined) =>
				descriptor
					? {
							dev: descriptor.dev.toString(),
							ino: descriptor.ino.toString(),
							nlink: descriptor.nlink.toString(),
							size: String(descriptor.size),
							mtimeNs: descriptor.mtimeNs.toString(),
							ctimeNs: descriptor.ctimeNs.toString(),
						}
					: null;
			const message = (value: unknown) => (value instanceof Error ? value.message : String(value)).slice(0, 512);
			logger.error("Managed replacement receipt capture failed", {
				operation,
				receiptPath: pathname,
				expectedReceipt: { dev: expected.dev.toString(), ino: expected.ino.toString() },
				descriptorBeforeCapture: metadata(admitted),
				descriptorAtFailure: null,
				pathnameAfterFailure: {
					evidence: "post_failure_lstat_not_descriptor_at_failure",
					kind: rootFailure ? "root_unbound" : named ? "observed" : disappeared ? "missing" : "unavailable",
					identity: named ? metadata(identity(named)) : null,
					isRegularFile: named?.isFile() ?? null,
					isSymbolicLink: named?.isSymbolicLink() ?? null,
					error: rootFailure || observationFailure ? message(rootFailure ?? observationFailure) : null,
				},
				captureError: message(error),
				refusalError: message(failure),
			});
			throw failure;
		}
	}

	#recoverReplacementCleanupPlaceholder(
		receiptPath: string,
		binding: ReplacementReceiptBinding,
		placeholder: ManagedFileSnapshot,
	): boolean {
		const parentPath = path.dirname(receiptPath);
		const parentIdentity = this.#replacementParentIdentity(parentPath);
		if (placeholder.bytes.byteLength !== 0) return false;
		let detachedReceipt: ManagedFileSnapshot | undefined;
		for (const slotName of replacementReceiptRetirementNames(binding.receipt, binding.predecessor)) {
			const detachedReceiptPath = path.join(parentPath, slotName);
			let captured: ManagedFileSnapshot;
			try {
				captured = this.#captureReplacementCleanupReceipt(
					"detached_placeholder_receipt",
					detachedReceiptPath,
					binding,
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			if (
				canonicalPersistedDeviceId(captured.identity.dev, managedStoragePlatform()) !== binding.receipt.dev ||
				captured.identity.ino !== binding.receipt.ino
			)
				return false;
			detachedReceipt = captured;
			break;
		}
		if (!detachedReceipt) return false;
		// A peer can still be between exchange, scrub and placeholder removal.
		// Once scrubbed, use the existing remnant grace period for the empty pair.
		if (
			replacementReceiptIsOwned(detachedReceipt.bytes) ||
			(detachedReceipt.identity.size === 0 &&
				Number(detachedReceipt.identity.mtimeNs / 1_000_000n) > Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS)
		)
			return true;

		const quarantineName = replacementReceiptPlaceholderRetirementName(
			placeholder.identity,
			binding.predecessor,
			binding.receipt,
		);
		const removed = nativeSessionStorage().exactUnlink(receiptPath, {
			dev: placeholder.identity.dev,
			ino: placeholder.identity.ino,
			nlink: placeholder.identity.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: BigInt(placeholder.identity.size),
			mtimeNs: placeholder.identity.mtimeNs,
			sha256: placeholder.identity.sha256,
			quarantineName,
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), removed);
		if (isPeerOwnedReceiptRetirement(removed)) return true;
		if (
			(!exactUnlinkCompleted(removed) && removed.code !== "not_found") ||
			removed.retainedSuccessorPath !== undefined ||
			removed.retainedUnknownPath !== undefined
		)
			throw new Error(`managed_replace_receipt_cleanup_pending:${removed.code ?? "unknown"}`);
		fsyncDirectory(parentPath);
		return true;
	}

	#recoverRenumberedReplacementCleanupReceipt(
		receiptPath: string,
		binding: ReplacementReceiptBinding,
		receipt: ManagedFileSnapshot,
	): boolean {
		const parentPath = path.dirname(receiptPath);
		const parentIdentity = this.#replacementParentIdentity(parentPath);
		const parsed = parseReplacementCleanupReceipt(receipt.bytes);
		const predecessor = parsed ? parseReplacementIdentity(parsed.predecessor) : undefined;
		if (
			canonicalPersistedDeviceId(receipt.identity.dev, managedStoragePlatform()) === binding.receipt.dev ||
			receipt.identity.ino !== binding.receipt.ino ||
			!parsed ||
			!predecessor ||
			predecessor.dev !== binding.predecessor.dev ||
			predecessor.ino !== binding.predecessor.ino ||
			!replacementReceiptPublisherIsVerifiedDead(receipt.bytes)
		)
			return false;

		// The filename's device is the only identity component allowed to drift.
		// The no-follow snapshot supplies the exact current size and digest, and
		// detachOnly preserves those bytes under a non-canonical quarantine name.
		const quarantineName = replacementReceiptRetirementName(receipt.identity, binding.predecessor);
		const detached = nativeSessionStorage().exactUnlink(receiptPath, {
			dev: receipt.identity.dev,
			ino: receipt.identity.ino,
			nlink: receipt.identity.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: BigInt(receipt.identity.size),
			mtimeNs: receipt.identity.mtimeNs,
			sha256: receipt.identity.sha256,
			detachOnly: true,
			quarantineName,
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), detached);
		if (isPeerOwnedReceiptRetirement(detached)) return true;
		if (
			!detached.ok &&
			detached.code === "not_found" &&
			detached.retainedSuccessorPath === undefined &&
			detached.retainedUnknownPath === undefined
		)
			return true;
		if (
			(!detached.ok && detached.code !== "cleanup_pending") ||
			detached.detachedPath !== path.join(parentPath, quarantineName) ||
			detached.retainedSuccessorPath ||
			detached.retainedUnknownPath
		)
			throw new Error(`managed_replace_receipt_cleanup_pending:${detached.code ?? "unknown"}`);
		fsyncDirectory(parentPath);
		return true;
	}

	/**
	 * A receipt this isolate kept for a replacement it saw refused at the destination lock, before the
	 * exact replacement renamed anything, because the staging copy could not be removed. That refusal
	 * is the only proof accepted that a copy was never published and that its writer is done with it,
	 * so only those copies are reclaimed. Any other receipt (another process's, an older or dead
	 * publisher's, or this process's own after a restart) keeps the old handling, and its files are not
	 * touched. The copy is at the staging name or at the quarantine name derived from it, holding
	 * exactly the successor recorded at the refusal with a single link. It is removed through the
	 * native exact unlink, and the removal synced, before the caller retires the receipt. Names holding
	 * no file or another inode, or the recorded inode with a second link, are left alone and the
	 * receipt retired as before. The recorded single-link inode with any other size, mtime or digest,
	 * or a removal that does not finish, keeps the canonical receipt for a later pass (a retryable
	 * cleanup error).
	 */
	#reclaimRefusedReplacementStaging(
		bytes: Uint8Array,
		parentPath: string,
		parentIdentity: ReaperParentIdentity,
	): void {
		const parsed = parseReplacementCleanupReceipt(bytes);
		const successor = parsed ? parseReplacementIdentity(parsed.successor) : undefined;
		if (!parsed || !successor) return;
		const staging = path.resolve(parsed.staging);
		const stagingName = path.basename(staging);
		const stagingPrefix = `.${path.basename(path.resolve(parsed.destination))}.`;
		if (!stagingName.startsWith(stagingPrefix) || !stagingName.endsWith(".replacement")) return;
		const attempt = stagingName.slice(stagingPrefix.length, -".replacement".length);
		const refused = refusedReplacementCopies.get(attempt);
		if (!refused) return;
		if (
			refused.staging !== staging ||
			path.dirname(staging) !== parentPath ||
			path.dirname(path.resolve(parsed.destination)) !== parentPath ||
			!sameReplacementIdentity(refused.successor, successor)
		) {
			// The caller retires this receipt and no later pass can match the entry: drop it, or it stays
			// for the life of the process.
			refusedReplacementCopies.delete(attempt);
			return;
		}
		const pending = new RefusedReplacementCleanupPendingError();
		// The exact unlink only ever moves the copy between the staging name and this quarantine name:
		// when it can neither finish the unlink nor restore the name, the copy stays at the other one,
		// where the next pass finds it.
		const quarantine = path.join(
			parentPath,
			refusedCopyQuarantineName(path.basename(path.resolve(parsed.destination)), attempt),
		);
		let held: { path: string; nlink: bigint } | undefined;
		for (const candidate of [staging, quarantine]) {
			let named: ManagedFileSnapshot["identity"];
			try {
				named = identity(fs.lstatSync(candidate, { bigint: true }));
			} catch (error) {
				if (isEnoent(error)) continue;
				throw pending;
			}
			if (named.dev === successor.dev && named.ino === successor.ino) {
				held = { path: candidate, nlink: named.nlink };
				break;
			}
		}
		// Neither name holds the recorded inode: the copy is gone, or another file sits there, which is
		// not this receipt's copy and is left alone. Nor is a second link to the recorded inode, which
		// this process did not make.
		if (held?.nlink !== 1n) {
			refusedReplacementCopies.delete(attempt);
			return;
		}
		let staged: ManagedFileSnapshot["identity"];
		try {
			staged = captureManagedFileIdentityStreamingNoFollow(held.path);
		} catch {
			throw pending;
		}
		if (staged.nlink !== 1n || !sameReplacementIdentity(staged, successor)) throw pending;
		const removed = nativeSessionStorage().exactUnlinkDirect(held.path, {
			dev: staged.dev,
			ino: staged.ino,
			nlink: staged.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: BigInt(staged.size),
			mtimeNs: staged.mtimeNs,
			sha256: staged.sha256,
			quarantineName: path.basename(held.path === staging ? quarantine : staging),
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), removed);
		// Anything short of a finished unlink keeps the receipt, a vanished name included: the next pass
		// retires it only once neither name holds the copy.
		if (!removed.ok) throw pending;
		try {
			fsyncDirectory(parentPath);
		} catch {
			throw pending;
		}
		refusedReplacementCopies.delete(attempt);
	}

	/**
	 * A dead publisher's receipt is the authority for removing its staging copy:
	 * either the live successor's surplus staging alias after an interrupted
	 * exchange, or an unpublished single-link successor copy that does not alias
	 * the destination (whether the destination still matches the recorded
	 * predecessor or another writer has since replaced it). Any uncertain state
	 * is left untouched and a failed removal keeps the receipt for a later
	 * reconciliation.
	 */
	#repairReplacementReceiptStaging(
		bytes: Uint8Array,
		receiptPath: string,
		parentDir: string = this.#baseDir,
		parentIdentity: ReaperParentIdentity = this.#subtreeRoot,
		retainedCheck?: () => boolean,
	): void {
		const parsed = parseReplacementCleanupReceipt(bytes);
		const successor = parsed ? parseReplacementIdentity(parsed.successor) : undefined;
		const predecessor = parsed ? parseReplacementIdentity(parsed.predecessor) : undefined;
		if (!parsed || !successor || !predecessor) return;
		const destination = path.resolve(parsed.destination);
		const staging = path.resolve(parsed.staging);
		if (
			path.dirname(destination) !== parentDir ||
			path.dirname(staging) !== parentDir ||
			replacementStagingDestination(path.basename(staging)) !== path.basename(destination)
		)
			return;
		const stagingStat = lstatBigIntMaybeSync(staging);
		if (!stagingStat) {
			const destinationStat = lstatBigIntMaybeSync(destination);
			if (destinationStat && matchesReplacementSuccessor(destinationStat, successor) && destinationStat.nlink > 1n) {
				throw new ReplacementReceiptCaptureDeferredError(
					receiptPath,
					new Error("managed_replace_staging_missing_hard_link"),
				);
			}
			return;
		}
		if (!stagingStat.isFile() || stagingStat.isSymbolicLink()) return;
		if (!matchesReplacementSuccessor(stagingStat, successor)) return;
		const destinationStat = lstatBigIntMaybeSync(destination);
		if (!destinationStat?.isFile() || destinationStat.isSymbolicLink()) return;
		let allowHardLink: boolean;
		if (destinationStat.dev === stagingStat.dev && destinationStat.ino === stagingStat.ino) {
			if (stagingStat.nlink <= 1n) return;
			allowHardLink = true;
		} else if (stagingStat.nlink === 1n) {
			allowHardLink = false;
		} else return;
		if (retainedCheck?.())
			throw new ReplacementReceiptCaptureDeferredError(
				receiptPath,
				new Error("managed_replace_prepared_receipt_owned"),
			);
		const removed = exactReaperUnlinkSync(staging, stagingStat, successor.sha256, allowHardLink, parentIdentity);
		reportNativeRemnantNames(parentDir, names => this.#noteCreatedRemnantNames(names, parentDir), removed);
		if (removed.ok) {
			try {
				fsyncDirectory(parentDir);
			} catch (error) {
				throw new ReplacementReceiptCaptureDeferredError(
					receiptPath,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
			return;
		}
		const uncertain =
			removed.code === "cleanup_pending" ||
			removed.detachedPath !== undefined ||
			removed.retainedSuccessorPath !== undefined ||
			removed.retainedPlaceholderPath !== undefined ||
			removed.retainedUnknownPath !== undefined;
		if (uncertain) {
			throw new ReplacementReceiptCaptureDeferredError(
				receiptPath,
				new Error(removed.code ?? "managed_replace_cleanup_receipt_invalid"),
			);
		}
		if (removed.code === "not_found") return;
		const current = lstatBigIntMaybeSync(staging);
		if (!current || current.dev !== stagingStat.dev || current.ino !== stagingStat.ino) return;
		throw new ReplacementReceiptCaptureDeferredError(
			receiptPath,
			new Error(removed.code ?? "managed_replace_cleanup_receipt_invalid"),
		);
	}

	#detachReplacementCleanupReceipt(receiptPath: string): void {
		const parentPath = path.dirname(receiptPath);
		const parentIdentity = this.#replacementParentIdentity(parentPath);
		const binding = replacementCleanupReceiptBinding(path.basename(receiptPath));
		if (!binding) throw new Error("managed_replace_cleanup_receipt_invalid");
		let receipt: ManagedFileSnapshot;
		try {
			receipt = this.#captureReplacementCleanupReceipt(
				"canonical_receipt",
				receiptPath,
				binding,
				REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (
			canonicalPersistedDeviceId(receipt.identity.dev, managedStoragePlatform()) !== binding.receipt.dev ||
			receipt.identity.ino !== binding.receipt.ino
		) {
			if (this.#recoverRenumberedReplacementCleanupReceipt(receiptPath, binding, receipt)) return;
			if (this.#recoverReplacementCleanupPlaceholder(receiptPath, binding, receipt)) return;
			throw new Error("managed_replace_cleanup_receipt_invalid");
		}
		if (replacementReceiptIsOwned(receipt.bytes)) return;
		// A stale writer can reach reconciliation before another reader repairs
		// the interrupted exchange. Do not retire the evidence it will need.
		const counter = path.join(parentPath, "next-id");
		if (parseReplacementCleanupReceipt(receipt.bytes)?.destination === counter) {
			const current = fs.lstatSync(counter, { bigint: true, throwIfNoEntry: false });
			if (current && current.nlink > 1n) return;
		}
		this.#reclaimRefusedReplacementStaging(receipt.bytes, parentPath, parentIdentity);
		this.#repairReplacementReceiptStaging(receipt.bytes, receiptPath, parentPath, parentIdentity);
		const predecessor = binding.predecessor;
		const quarantineName = replacementReceiptRetirementName(receipt.identity, predecessor);
		const detached = nativeSessionStorage().exactUnlink(receiptPath, {
			dev: receipt.identity.dev,
			ino: receipt.identity.ino,
			nlink: receipt.identity.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: BigInt(receipt.identity.size),
			mtimeNs: receipt.identity.mtimeNs,
			sha256: receipt.identity.sha256,
			detachOnly: true,
			quarantineName,
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), detached);
		if (isPeerOwnedReceiptRetirement(detached)) return;
		if (
			!detached.ok &&
			detached.code === "not_found" &&
			detached.retainedSuccessorPath === undefined &&
			detached.retainedUnknownPath === undefined
		)
			return;
		if (
			(!detached.ok && detached.code !== "cleanup_pending") ||
			detached.detachedPath !== path.join(parentPath, quarantineName) ||
			detached.retainedSuccessorPath ||
			detached.retainedUnknownPath
		)
			throw new Error(`managed_replace_receipt_cleanup_pending:${detached.code ?? "unknown"}`);
		fsyncDirectory(parentPath);
	}

	#reconcileLegacyReplacementCleanupReceipt(receiptPath: string, name: string): void {
		const parentPath = path.dirname(receiptPath);
		const parentIdentity = this.#replacementParentIdentity(parentPath);
		const binding = legacyReplacementCleanupReceiptBinding(name);
		if (!binding) throw new Error("managed_replace_cleanup_receipt_invalid");
		let receipt: ManagedFileSnapshot;
		try {
			receipt = captureManagedFilePrefixNoFollow(receiptPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const parsed = parseLegacyReplacementCleanupReceipt(receipt.bytes);
		const expectedPredecessor = path.join(
			parentPath,
			`.gjc-exact-replace-destination-${binding.encodedDev}-${binding.encodedIno}`,
		);
		if (
			!parsed ||
			parsed.identity.dev !== binding.dev ||
			parsed.identity.ino !== binding.ino ||
			path.resolve(parsed.predecessor) !== expectedPredecessor ||
			path.dirname(path.resolve(parsed.successor)) !== parentPath
		)
			throw new Error("managed_replace_cleanup_receipt_invalid");

		const retired = nativeSessionStorage().exactUnlink(expectedPredecessor, {
			dev: parsed.identity.dev,
			ino: parsed.identity.ino,
			nlink: parsed.identity.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: parsed.identity.size,
			mtimeNs: parsed.identity.mtimeNs,
			sha256: parsed.identity.sha256,
			quarantineName: `.gjc-replace-retry-${parsed.identity.dev.toString(16)}-${parsed.identity.ino.toString(16)}`,
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), retired);
		if (!exactUnlinkCompleted(retired) && retired.code !== "not_found")
			throw new Error(`managed_replace_cleanup_pending:${retired.code ?? "unknown"}`);

		let currentReceipt: ManagedFileSnapshot;
		try {
			currentReceipt = captureManagedFilePrefixNoFollow(receiptPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				fsyncDirectory(parentPath);
				return;
			}
			throw error;
		}
		if (
			!sameIdentity(currentReceipt.identity, receipt.identity) ||
			currentReceipt.identity.sha256 !== receipt.identity.sha256
		)
			throw new Error("managed_replace_cleanup_receipt_invalid");
		const removed = nativeSessionStorage().exactUnlink(receiptPath, {
			dev: currentReceipt.identity.dev,
			ino: currentReceipt.identity.ino,
			nlink: currentReceipt.identity.nlink,
			parentDev: parentIdentity.dev,
			parentIno: parentIdentity.ino,
			size: BigInt(currentReceipt.identity.size),
			mtimeNs: currentReceipt.identity.mtimeNs,
			sha256: currentReceipt.identity.sha256,
			quarantineName: `.gjc-receipt-remove-${currentReceipt.identity.dev.toString(16)}-${currentReceipt.identity.ino.toString(16)}`,
		});
		reportNativeRemnantNames(parentPath, names => this.#noteCreatedRemnantNames(names, parentPath), removed);
		if (!exactUnlinkCompleted(removed) && removed.code !== "not_found")
			throw new Error(`managed_replace_receipt_cleanup_pending:${removed.code ?? "unknown"}`);
		fsyncDirectory(parentPath);
	}

	#reconcilePendingReplacementReceipt(receiptPath: string): PendingReceiptReconcileResult | undefined {
		const parentPath = path.dirname(receiptPath);
		const binding = replacementCleanupReceiptBinding(path.basename(receiptPath));
		let admitted: ManagedFileIdentity | undefined;
		let pending: ManagedFileSnapshot | undefined;
		let changed: Error | undefined;
		try {
			pending = captureManagedFileNoFollowLimit(
				receiptPath,
				REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES,
				false,
				(_size, descriptor) => {
					admitted = descriptor;
				},
				candidate => {
					pending = candidate;
				},
			);
		} catch (error) {
			if (isEnoent(error)) return undefined;
			if (!(error instanceof Error && error.message === "source_changed") || admitted?.nlink !== 1n) throw error;
			this.#assertBound();
			if (fs.lstatSync(receiptPath, { throwIfNoEntry: false })) throw error;
			if (!pending) {
				// EOF before the first read leaves no record to parse. Old random
				// pending names cannot authenticate a retirement in this case.
				if (!binding) throw error;
				const canonical = replacementReceiptPath(parentPath, binding.predecessor, binding.receipt);
				const named = fs.lstatSync(canonical, { bigint: true, throwIfNoEntry: false });
				if (!this.#observedReceiptRetirement(binding, admitted, undefined, false, named, parentPath)) throw error;
				return undefined;
			}
			changed = error;
		}
		const parsed = parseReplacementCleanupReceipt(pending.bytes);
		const predecessor = parsed ? parseReplacementIdentity(parsed.predecessor) : undefined;
		if (
			!parsed ||
			!predecessor ||
			(binding &&
				(binding.receipt.ino !== pending.identity.ino ||
					binding.predecessor.dev !== predecessor.dev ||
					binding.predecessor.ino !== predecessor.ino)) ||
			path.dirname(path.resolve(parsed.staging)) !== parentPath ||
			path.dirname(path.resolve(parsed.destination)) !== parentPath
		)
			throw changed ?? new Error("managed_replace_cleanup_receipt_invalid");
		const reconciliation: PendingReceiptReconcileResult = {
			predecessor: { dev: predecessor.dev, ino: predecessor.ino },
			receiptIdentity: { dev: pending.identity.dev, ino: pending.identity.ino },
		};
		if (
			binding &&
			binding.receipt.dev !== canonicalPersistedDeviceId(pending.identity.dev, managedStoragePlatform())
		) {
			if (
				!changed &&
				pending.bytes.length === pending.identity.size &&
				this.#recoverRenumberedReplacementCleanupReceipt(receiptPath, binding, pending)
			)
				return reconciliation;
			throw changed ?? new Error("managed_replace_cleanup_receipt_invalid");
		}
		const destination = replacementReceiptPath(parentPath, predecessor, pending.identity);
		if (changed) {
			// Never publish from a failed read. Account for the complete receipt
			// at its canonical name or in its exact retirement slot.
			if (pending.bytes.length !== pending.identity.size || !replacementReceiptPublisher(pending.bytes))
				throw changed;
			let promoted: ManagedFileSnapshot | undefined;
			try {
				promoted = captureManagedFileNoFollowBounded(destination, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
			} catch (error) {
				if (!isEnoent(error) && !(error instanceof Error && error.message === "source_changed")) throw changed;
			}
			if (promoted && sameReplacementIdentity(promoted.identity, pending.identity)) return reconciliation;
			const named = fs.lstatSync(destination, { bigint: true, throwIfNoEntry: false });
			if (
				(promoted && promoted.identity.size !== 0) ||
				!this.#observedReceiptRetirement(
					{ predecessor, receipt: pending.identity },
					pending.identity,
					pending,
					false,
					named,
					parentPath,
				)
			)
				throw changed;
			return reconciliation;
		}
		if (replacementReceiptIsOwned(pending.bytes)) return reconciliation;
		const outcome = classifyNativePublishOutcome(
			nativeSessionStorage().renameNoReplacePath(receiptPath, destination),
		);
		if (outcome.ok) {
			fsyncDirectory(parentPath);
			return reconciliation;
		}
		if (
			outcome.reason === "destination_exists" ||
			outcome.reason === "invalid_request" ||
			(outcome.reason === "identity_violation" && outcome.mutationState === "not_committed")
		) {
			const captureIfPresent = (pathname: string): ManagedFileSnapshot | undefined => {
				try {
					return captureManagedFilePrefixNoFollow(pathname, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
					throw error;
				}
			};
			const currentPending = captureIfPresent(receiptPath);
			const existing = captureIfPresent(destination);
			if (!currentPending && existing) {
				if (
					!sameReplacementIdentity(existing.identity, pending.identity) ||
					existing.identity.sha256 !== pending.identity.sha256
				)
					throw new Error("managed_replace_cleanup_receipt_invalid");
				fsyncDirectory(parentPath);
				return reconciliation;
			}
			if (currentPending && !existing) throw publishFailure(outcome);
			// Two names cannot both authoritatively represent the one receipt identity
			// encoded in the canonical filename. A byte-identical copy has a different
			// filesystem identity and would make the canonical receipt fail its next
			// reconciliation, while a hard link violates the single-link capture fence.
			throw new Error("managed_replace_cleanup_receipt_invalid");
		}
		throw publishFailure(outcome);
	}

	#preparedPendingReceiptIsRetained(parentPath: string, markerPath: string, marker: PendingWorkMarkerNames): boolean {
		if (!marker.preparedName) return false;
		const expected = pendingWorkMarkerReceiptIdentity(markerPath);
		if (!expected) return false;
		const preparedPath = path.join(parentPath, marker.preparedName);
		const named = pendingWorkReferencedStat(preparedPath);
		if (!named) return false;
		if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n) return true;
		if (
			canonicalDeviceId(named.dev, managedStoragePlatform()) !== expected.dev ||
			canonicalFileId(named.ino) !== expected.ino
		)
			return false;
		let prepared: ManagedFileSnapshot;
		try {
			prepared = captureManagedFilePrefixNoFollow(preparedPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			if (isEnoent(error)) return false;
			return true;
		}
		if (
			canonicalDeviceId(prepared.identity.dev, managedStoragePlatform()) !== expected.dev ||
			canonicalFileId(prepared.identity.ino) !== expected.ino
		)
			return true;
		return preparedReceiptRemovalIsRetained(prepared.bytes);
	}

	#removePreparedPendingReceipt(parentPath: string, markerPath: string, marker: PendingWorkMarkerNames): boolean {
		if (!marker.preparedName) return true;
		const preparedPath = path.join(parentPath, marker.preparedName);
		const named = pendingWorkReferencedStat(preparedPath);
		if (!named) return true;
		if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n) return false;
		const expected = pendingWorkMarkerReceiptIdentity(markerPath);
		if (!expected) return false;
		const expectedDev = expected.dev;
		const expectedIno = expected.ino;
		if (
			canonicalDeviceId(named.dev, managedStoragePlatform()) !== expectedDev ||
			canonicalFileId(named.ino) !== expectedIno
		)
			return true;
		let prepared: ManagedFileSnapshot;
		try {
			prepared = captureManagedFilePrefixNoFollow(preparedPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			if (isEnoent(error)) return true;
			throw error;
		}
		if (
			canonicalDeviceId(prepared.identity.dev, managedStoragePlatform()) !== expectedDev ||
			canonicalFileId(prepared.identity.ino) !== expectedIno
		)
			return false;
		if (preparedReceiptRemovalIsRetained(prepared.bytes)) return false;
		let parentIdentity: ReaperParentIdentity;
		if (parentPath === this.#baseDir) {
			parentIdentity = this.#subtreeRoot;
		} else {
			const parentStat = lstatBigIntMaybeSync(parentPath);
			if (!parentStat?.isDirectory() || parentStat.isSymbolicLink()) return false;
			parentIdentity = { dev: parentStat.dev, ino: parentStat.ino };
		}
		try {
			this.#repairReplacementReceiptStaging(prepared.bytes, preparedPath, parentPath, parentIdentity, () => {
				let current: ManagedFileSnapshot;
				try {
					current = captureManagedFilePrefixNoFollow(preparedPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
				} catch {
					return true;
				}
				if (
					canonicalDeviceId(current.identity.dev, managedStoragePlatform()) !== expectedDev ||
					canonicalFileId(current.identity.ino) !== expectedIno
				)
					return true;
				return preparedReceiptRemovalIsRetained(current.bytes);
			});
		} catch (error) {
			if (isRetryableReplacementReceiptCleanupError(error)) return false;
			throw error;
		}
		let current: ManagedFileSnapshot;
		try {
			current = captureManagedFilePrefixNoFollow(preparedPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			if (isEnoent(error)) return true;
			return false;
		}
		if (
			canonicalDeviceId(current.identity.dev, managedStoragePlatform()) !== expectedDev ||
			canonicalFileId(current.identity.ino) !== expectedIno
		)
			return false;
		if (preparedReceiptRemovalIsRetained(current.bytes)) return false;
		return removeOwnEntry(
			preparedPath,
			{ dev: canonicalDeviceId(current.identity.dev), ino: canonicalFileId(current.identity.ino) },
			"orphaned pending-work prepared receipt",
		);
	}

	#removeOrphanPendingWorkMarker(
		parentPath: string,
		markerPath: string,
		identity: { readonly dev: bigint; readonly ino: bigint },
		marker: PendingWorkMarkerNames,
	): boolean {
		if (!this.#removePreparedPendingReceipt(parentPath, markerPath, marker)) return false;
		if (
			(marker.pendingName && pendingWorkPathExists(parentPath, marker.pendingName)) ||
			(marker.cleanupName && pendingWorkPathExists(parentPath, marker.cleanupName))
		)
			return false;
		if (this.#preparedPendingReceiptIsRetained(parentPath, markerPath, marker)) return false;
		return removeOwnEntry(markerPath, identity, "orphaned pending-work marker");
	}

	#isRetainedReservedPendingWorkMarker(
		parentPath: string,
		markerPath: string,
		marker: PendingWorkMarkerNames,
		snapshot: ManagedFileSnapshot,
	): boolean {
		if (!marker.preparedName || !pendingWorkPathExists(parentPath, marker.preparedName)) return false;
		if (Number(snapshot.identity.mtimeNs / 1_000_000n) > Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS) return true;
		return this.#preparedPendingReceiptIsRetained(parentPath, markerPath, marker);
	}

	#pendingWorkMarkerStagingIsRetained(
		markerAuthority: PendingWorkMarkerAuthority,
		keyDir: string,
		tempPath: string,
	): boolean {
		let bytes: Uint8Array;
		try {
			bytes = captureManagedFileNoFollowBounded(tempPath, PENDING_WORK_MARKER_MAX_BYTES).bytes;
		} catch {
			return true;
		}
		let marker: PendingWorkMarkerNames;
		try {
			marker = parsePendingWorkMarker(bytes);
		} catch {
			return true;
		}
		if (!marker.parentComponents) return true;
		let parentPath: string;
		try {
			parentPath = pendingWorkParentPath(markerAuthority, marker.parentComponents);
		} catch {
			return true;
		}
		if (path.resolve(pendingWorkKeyDir(markerAuthority, parentPath)) !== path.resolve(keyDir)) return true;
		if (
			(marker.pendingName && pendingWorkPathExists(parentPath, marker.pendingName)) ||
			(marker.cleanupName && pendingWorkPathExists(parentPath, marker.cleanupName))
		)
			return true;
		if (!marker.preparedName) return false;
		const preparedPath = path.join(parentPath, marker.preparedName);
		let prepared: ManagedFileSnapshot;
		try {
			prepared = captureManagedFilePrefixNoFollow(preparedPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
		} catch (error) {
			return !isEnoent(error);
		}
		return preparedReceiptRemovalIsRetained(prepared.bytes);
	}

	#sweepOrphanPendingWorkMarkers(): void {
		if (this.#access !== "read-write") return;
		const markerAuthority = this.#pendingWorkRoot;
		if (!markerAuthority) return;
		const markerRoot = pendingWorkRootPath(markerAuthority);
		const rootStat = lstatMaybeSync(markerRoot);
		if (!rootStat) return;
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;
		let directory: fs.Dir;
		try {
			directory = fs.opendirSync(markerRoot);
		} catch {
			return;
		}
		try {
			let inspected = 0;
			for (; inspected < PENDING_WORK_ORPHAN_SWEEP_ROOTS; ) {
				let entry: fs.Dirent | null;
				try {
					entry = directory.readSync();
				} catch {
					return;
				}
				if (!entry) return;
				inspected++;
				if (!PENDING_WORK_KEY_DIR_NAME.test(entry.name)) continue;
				this.#sweepOrphanPendingWorkKeyDir(markerAuthority, path.join(markerRoot, entry.name));
			}
		} finally {
			try {
				directory.closeSync();
			} catch {
				// Best-effort orphan sweep never blocks a mutation or close.
			}
		}
	}

	#sweepOrphanPendingWorkKeyDir(markerAuthority: ManagedDirectoryRoot, keyDir: string): void {
		const keyStat = lstatBigIntMaybeSync(keyDir);
		if (!keyStat) return;
		if (!keyStat.isDirectory() || keyStat.isSymbolicLink()) return;
		let directory: fs.Dir;
		try {
			directory = fs.opendirSync(keyDir);
		} catch {
			return;
		}
		let complete = false;
		let keep = false;
		try {
			let inspected = 0;
			for (;;) {
				if (inspected >= PENDING_WORK_ORPHAN_SWEEP_ENTRIES) {
					keep = true;
					return;
				}
				const entry = directory.readSync();
				if (!entry) break;
				inspected++;
				if (PENDING_WORK_TEMP_NAME.test(entry.name)) {
					const tempPath = path.join(keyDir, entry.name);
					const named = lstatBigIntMaybeSync(tempPath);
					if (!named) continue;
					if (!named.isFile() || named.isSymbolicLink()) {
						keep = true;
						continue;
					}
					if (
						Number(named.mtimeNs / 1_000_000n) > Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS ||
						this.#pendingWorkMarkerStagingIsRetained(markerAuthority, keyDir, tempPath)
					) {
						keep = true;
						continue;
					}
					removeOwnEntry(
						tempPath,
						{ dev: canonicalDeviceId(named.dev), ino: canonicalFileId(named.ino) },
						"orphaned pending-work marker staging",
					);
					if (lstatBigIntMaybeSync(tempPath)) keep = true;
					continue;
				}
				if (!PENDING_WORK_MARKER_NAME.test(entry.name)) {
					keep = true;
					continue;
				}
				const markerPath = path.join(keyDir, entry.name);
				let snapshot: ManagedFileSnapshot | undefined;
				try {
					snapshot = capturePendingWorkMarkerStrict(markerPath);
				} catch {
					keep = true;
					continue;
				}
				if (!snapshot) continue;
				let marker: PendingWorkMarkerNames;
				try {
					marker = parsePendingWorkMarker(snapshot.bytes);
				} catch {
					keep = true;
					continue;
				}
				if (!marker.parentComponents) {
					keep = true;
					continue;
				}
				let parentPath: string;
				try {
					parentPath = pendingWorkParentPath(markerAuthority, marker.parentComponents);
				} catch {
					keep = true;
					continue;
				}
				const parentStat = lstatMaybeSync(parentPath);
				if (parentStat && (!parentStat.isDirectory() || parentStat.isSymbolicLink())) {
					keep = true;
					continue;
				}
				const pendingExists =
					parentStat && marker.pendingName ? pendingWorkPathExists(parentPath, marker.pendingName) : false;
				const cleanupExists =
					parentStat && marker.cleanupName ? pendingWorkPathExists(parentPath, marker.cleanupName) : false;
				if (pendingExists || cleanupExists) {
					keep = true;
					continue;
				}
				if (parentStat && this.#isRetainedReservedPendingWorkMarker(parentPath, markerPath, marker, snapshot)) {
					keep = true;
					continue;
				}
				if (!this.#removeOrphanPendingWorkMarker(parentPath, markerPath, snapshot.identity, marker)) {
					keep = true;
					continue;
				}
				if (lstatBigIntMaybeSync(markerPath)) keep = true;
			}
			complete = true;
		} catch {
			keep = true;
		} finally {
			try {
				directory.closeSync();
			} catch {
				// Best-effort orphan sweep never blocks a mutation or close.
			}
		}
		if (!complete || keep) return;
		try {
			fs.rmdirSync(keyDir);
		} catch (error) {
			if (
				!isEnoent(error) &&
				(error as NodeJS.ErrnoException).code !== "ENOTEMPTY" &&
				(error as NodeJS.ErrnoException).code !== "EEXIST"
			)
				logger.warn("Managed orphan pending-work key directory cleanup failed", { keyDir, error: String(error) });
		}
	}

	#loadPendingWorkMarkers(parentPath: string = this.#baseDir): {
		readonly entries: LoadedPendingWorkMarker[];
		readonly keyDirs: readonly string[];
	} {
		if (parentPath !== this.#baseDir && !this.#nestedParentContained(parentPath)) {
			return { entries: [], keyDirs: [] };
		}
		if (!this.#pendingWorkRoot) return { entries: [], keyDirs: [] };
		const resolvedParent = path.resolve(parentPath);
		const ownRootPath = path.resolve(this.#pendingWorkRoot.canonicalPath);
		const entries: LoadedPendingWorkMarker[] = [];
		const keyDirs: string[] = [];
		let occupied = 0;
		// Another configured root can reach the same physical parent, and every marker
		// root is an ancestor of that parent. Look up one fixed key path per ancestor
		// without listing the parent. Security failures in an ancestor that is not this
		// store's own root are ignored so a shared parent cannot block saves.
		let ancestor = path.dirname(resolvedParent);
		for (;;) {
			const rootPath = path.resolve(ancestor);
			const own = rootPath === ownRootPath;
			const components = pendingWorkAncestorComponents(rootPath, resolvedParent);
			if (components) {
				const markerRoot = path.join(rootPath, PENDING_WORK_ROOT_NAME);
				let rootStat: fs.BigIntStats | undefined;
				try {
					rootStat = lstatBigIntMaybeSync(markerRoot);
				} catch (error) {
					if (own && (error as NodeJS.ErrnoException).code !== "ENAMETOOLONG") throw error;
				}
				if (rootStat && !pendingWorkMarkerParentRepresentableForComponents(rootPath, resolvedParent, components))
					rootStat = undefined;
				if (rootStat) {
					if (!pendingWorkDirectorySecure(markerRoot, rootStat)) {
						if (own) throw pendingWorkInvalid();
					} else {
						const keyDir = path.join(markerRoot, pendingWorkParentKeyForComponents(components));
						let keyStat: fs.BigIntStats | undefined;
						try {
							keyStat = lstatBigIntMaybeSync(keyDir);
						} catch (error) {
							if (own && (error as NodeJS.ErrnoException).code !== "ENAMETOOLONG") throw error;
						}
						if (keyStat) {
							if (!pendingWorkDirectorySecure(keyDir, keyStat)) {
								if (own) throw pendingWorkInvalid();
							} else {
								keyDirs.push(keyDir);
								const authority: PendingWorkMarkerAuthority = { canonicalPath: rootPath };
								let directory: fs.Dir | undefined;
								try {
									directory = fs.opendirSync(keyDir);
								} catch (error) {
									if (!isEnoent(error) && own) throw error;
								}
								if (directory) {
									try {
										for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
											const name = entry.name;
											if (PENDING_WORK_TEMP_NAME.test(name)) {
												const tempPath = path.join(keyDir, name);
												const named = lstatBigIntMaybeSync(tempPath);
												if (!named) continue;
												if (!named.isFile() || named.isSymbolicLink()) throw pendingWorkInvalid();
												if (
													Number(named.mtimeNs / 1_000_000n) <= Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS &&
													!this.#pendingWorkMarkerStagingIsRetained(authority, keyDir, tempPath)
												) {
													removeOwnEntry(
														tempPath,
														{
															dev: canonicalDeviceId(named.dev),
															ino: canonicalFileId(named.ino),
														},
														"pending-work marker staging",
													);
													if (!lstatBigIntMaybeSync(tempPath)) continue;
												}
												occupied++;
												if (occupied > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
													throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
												continue;
											}
											if (!PENDING_WORK_MARKER_NAME.test(name)) throw pendingWorkInvalid();
											const markerPath = path.join(keyDir, name);
											const snapshot = capturePendingWorkMarkerStrict(markerPath);
											if (!snapshot) continue;
											const marker = parsePendingWorkMarker(snapshot.bytes);
											let markerParentPath: string;
											try {
												markerParentPath = pendingWorkParentPath(
													authority,
													validatePendingWorkParentComponents(marker.parentComponents),
												);
											} catch {
												throw pendingWorkInvalid();
											}
											if (path.resolve(markerParentPath) !== resolvedParent) throw pendingWorkInvalid();
											const pendingExists = marker.pendingName
												? pendingWorkPathExists(markerParentPath, marker.pendingName)
												: false;
											const cleanupExists = marker.cleanupName
												? pendingWorkPathExists(markerParentPath, marker.cleanupName)
												: false;
											if (!pendingExists && !cleanupExists) {
												if (
													this.#isRetainedReservedPendingWorkMarker(
														markerParentPath,
														markerPath,
														marker,
														snapshot,
													)
												) {
													occupied++;
													if (occupied > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
														throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
													continue;
												}
												if (
													!this.#removeOrphanPendingWorkMarker(
														markerParentPath,
														markerPath,
														snapshot.identity,
														marker,
													)
												) {
													occupied++;
													if (occupied > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
														throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
												}
												continue;
											}
											occupied++;
											if (occupied > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
												throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
											entries.push({
												markerPath,
												keyDir,
												parentPath: markerParentPath,
												marker,
												identity: snapshot.identity,
											});
										}
									} finally {
										directory.closeSync();
									}
								}
							}
						}
					}
				}
			}
			const next = path.dirname(ancestor);
			if (next === ancestor) break;
			ancestor = next;
		}
		return { entries, keyDirs };
	}

	#removeEmptyPendingWorkKeyDir(keyDir: string): void {
		try {
			fs.rmdirSync(keyDir);
		} catch (error) {
			if (
				isEnoent(error) ||
				(error as NodeJS.ErrnoException).code === "ENOTEMPTY" ||
				(error as NodeJS.ErrnoException).code === "EEXIST"
			)
				return;
			logger.warn("Managed pending-work key directory cleanup failed", { keyDir, error: String(error) });
		}
	}

	#processLoadedPendingWorkMarker(entry: LoadedPendingWorkMarker): void {
		const marker = entry.marker;
		const parentPath = entry.parentPath;
		const pendingPath = marker.pendingName ? path.join(parentPath, marker.pendingName) : undefined;
		const cleanupPath = marker.cleanupName ? path.join(parentPath, marker.cleanupName) : undefined;
		const pendingExists = () => (marker.pendingName ? pendingWorkPathExists(parentPath, marker.pendingName) : false);
		const cleanupExists = () => (marker.cleanupName ? pendingWorkPathExists(parentPath, marker.cleanupName) : false);
		const detachCleanup = () => {
			if (!cleanupPath) return;
			try {
				this.#detachReplacementCleanupReceipt(cleanupPath);
			} catch (error) {
				if (error instanceof RefusedReplacementCleanupPendingError) throw error;
				if (!isRetryableReplacementReceiptCleanupError(error)) throw error;
			}
		};
		if (pendingExists() && pendingPath) {
			this.#reconcilePendingReplacementReceipt(pendingPath);
			if (!pendingExists()) detachCleanup();
			if (!pendingExists() && !cleanupExists())
				unregisterPendingWorkMarker(entry.markerPath, entry.keyDir, entry.identity);
			return;
		}
		if (cleanupExists() && cleanupPath) {
			detachCleanup();
			if (!pendingExists() && !cleanupExists())
				unregisterPendingWorkMarker(entry.markerPath, entry.keyDir, entry.identity);
			return;
		}
		if (!pendingExists() && !cleanupExists()) {
			if (!this.#removePreparedPendingReceipt(parentPath, entry.markerPath, marker)) return;
			unregisterPendingWorkMarker(entry.markerPath, entry.keyDir, entry.identity);
		}
	}

	#registerExistingCleanupReceiptMarker(
		name: string,
		bestEffort: boolean,
		parentPath: string = this.#baseDir,
	): boolean {
		const receiptPath = path.join(parentPath, name);
		try {
			const named = lstatBigIntMaybeSync(receiptPath);
			if (!named) return false;
			if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n) return false;
			const markerAuthority = this.#pendingWorkRoot;
			if (!markerAuthority) return false;
			registerPendingWorkMarker({
				root: markerAuthority,
				parent: parentPath,
				policy: this.#policy,
				cleanupName: name,
				receiptIdentity: { dev: canonicalDeviceId(named.dev), ino: canonicalFileId(named.ino) },
			});
			return true;
		} catch (error) {
			if (bestEffort) {
				logger.warn("Managed cleanup receipt marker registration failed", { error: String(error) });
				return false;
			}
			throw error;
		}
	}

	#reconcileRootReplacementReceipt(
		name: string,
		markerAuthority?: ManagedDirectoryRoot,
		parentPath: string = this.#baseDir,
	): void {
		if (name.startsWith(".gjc-replace-receipt-pending-")) {
			const result = this.#reconcilePendingReplacementReceipt(path.join(parentPath, name));
			if (!result || !markerAuthority) return;
			const pendingExists = pendingWorkPathExists(parentPath, name);
			const cleanupName = path.basename(
				replacementReceiptPath(parentPath, result.predecessor, result.receiptIdentity),
			);
			if (!pendingExists && !pendingWorkPathExists(parentPath, cleanupName)) return;
			registerPendingWorkMarker({
				root: markerAuthority,
				parent: parentPath,
				policy: this.#policy,
				pendingName: name,
				cleanupName,
				receiptIdentity: result.receiptIdentity,
			});
			return;
		}
		if (replacementCleanupReceiptBinding(name)) {
			try {
				this.#detachReplacementCleanupReceipt(path.join(parentPath, name));
			} catch (error) {
				if (error instanceof RefusedReplacementCleanupPendingError) {
					if (markerAuthority) this.#registerExistingCleanupReceiptMarker(name, true, parentPath);
					throw error;
				}
				if (!isRetryableReplacementReceiptCleanupError(error)) throw error;
			}
			if (markerAuthority) this.#registerExistingCleanupReceiptMarker(name, false, parentPath);
			return;
		}
		if (legacyReplacementCleanupReceiptBinding(name)) {
			this.#reconcileLegacyReplacementCleanupReceipt(path.join(parentPath, name), name);
			return;
		}
		throw new Error("managed_replace_cleanup_receipt_invalid");
	}

	#coldMigrateReplacementCleanupReceipts(parentPath: string = this.#baseDir): void {
		if (parentPath !== this.#baseDir && !this.#nestedParentContained(parentPath)) return;
		const markerAuthority = this.#pendingWorkRootFor(parentPath);
		const receiptNames: string[] = [];
		const reapCandidates: string[] = [];
		const pendingSlotNames: string[] = [];
		let examined = 0;
		const directory = fs.opendirSync(parentPath);
		try {
			// The limit bounds receipt reconciliation work, so it counts receipts —
			// not every dirent in the directory. Counting all entries conflated
			// "this scope has too many receipts to reconcile" with "this directory
			// has many files"; inert siblings must not abort a healthy scope.
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				const name = entry.name;
				if (isRemnantReapCandidateName(name)) {
					if (reapCandidates.length < REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT * 2) reapCandidates.push(name);
				} else if (
					isColdReapPrelistName(name) &&
					pendingSlotNames.length < REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT
				) {
					pendingSlotNames.push(name);
				}
				if (!name.startsWith(".gjc-replace-receipt-pending-") && !name.startsWith(".gjc-replace-cleanup-"))
					continue;
				examined++;
				if (examined <= REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT) receiptNames.push(name);
			}
		} finally {
			directory.closeSync();
		}
		// Schedule the remnant reaper before throwing the receipt-limit error. The
		// reaper is the only thing that can bring a saturated scope back under the
		// bound, so scheduling after the throw left recovery unreachable exactly when
		// it was needed: a scope over the limit failed every mutation forever and
		// could never reclaim the inert remnants blocking eviction. Reaping is
		// asynchronous and never fails the triggering mutation.
		if (reapCandidates.length > 0) {
			const names = [...reapCandidates, ...pendingSlotNames];
			const trackingParent = this.#remnantTrackingParent(parentPath);
			if (trackingParent) {
				this.#noteColdRemnantNames(reapCandidates, pendingSlotNames, parentPath);
				this.#scheduleRemnantReap(parentPath, trackingParent.parentIdentity, names);
			}
		}
		if (examined > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
			throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
		if (!markerAuthority) {
			for (const name of receiptNames) this.#reconcileRootReplacementReceipt(name, undefined, parentPath);
			return;
		}
		try {
			this.#sweepOrphanPendingWorkMarkers();
		} catch {
			// The orphan sweep is a best-effort hygiene pass and never blocks reconciliation.
		}
		const snapshot = this.#loadPendingWorkMarkers(parentPath);
		const covered = new Set<string>();
		for (const entry of snapshot.entries) {
			if (entry.marker.pendingName) covered.add(entry.marker.pendingName);
			if (entry.marker.cleanupName) covered.add(entry.marker.cleanupName);
		}
		for (const name of receiptNames) {
			if (covered.has(name)) continue;
			this.#reconcileRootReplacementReceipt(name, markerAuthority, parentPath);
		}
		this.#replacementCleanupReconciled.add(parentPath);
		for (const entry of snapshot.entries) this.#processLoadedPendingWorkMarker(entry);
		const processedMarkers = new Set(snapshot.entries.map(entry => entry.markerPath));
		const refreshed = this.#loadPendingWorkMarkers(parentPath);
		for (const entry of refreshed.entries) {
			if (!processedMarkers.has(entry.markerPath)) this.#processLoadedPendingWorkMarker(entry);
		}
		for (const keyDir of new Set([...refreshed.keyDirs, ...snapshot.keyDirs]))
			this.#removeEmptyPendingWorkKeyDir(keyDir);
	}

	#reconcileReplacementCleanupReceipts(parentPath: string = this.#baseDir): void {
		if (this.#reconcilingReplacementCleanup) return;
		const containedParent = this.#nestedParentContained(parentPath) ? parentPath : this.#baseDir;
		this.#reconcilingReplacementCleanup = true;
		try {
			parentPath = containedParent;
			const markerAuthority = this.#pendingWorkRootFor(parentPath);
			if (!this.#pendingWorkRoot) {
				// Markerless root==base stores (including picker-style stores where markers
				// cannot live safely) retain their existing per-mutation cold reconciliation.
				this.#coldMigrateReplacementCleanupReceipts(this.#baseDir);
				if (parentPath !== this.#baseDir) this.#coldMigrateReplacementCleanupReceipts(parentPath);
				return;
			}
			if (!this.#replacementCleanupReconciled.has(this.#baseDir)) {
				this.#coldMigrateReplacementCleanupReceipts(this.#baseDir);
				if (parentPath === this.#baseDir) return;
			}
			if (!markerAuthority) {
				// A nested parent whose marker representation would exceed the bounds uses
				// markerless reconciliation on each mutation just like a markerless store.
				if (parentPath !== this.#baseDir) this.#coldMigrateReplacementCleanupReceipts(parentPath);
				return;
			}
			if (!this.#replacementCleanupReconciled.has(parentPath)) {
				this.#coldMigrateReplacementCleanupReceipts(parentPath);
				return;
			}
			const snapshot = this.#loadPendingWorkMarkers(parentPath);
			const coldPassAfterDeadPublisherRecovery = this.#deadPublisherColdPassRetry;
			const deadPublisherKeys: string[] = [];
			for (const entry of snapshot.entries) {
				const key = this.#claimDeadPublisherMarkerRecovery(entry);
				if (key !== undefined) deadPublisherKeys.push(key);
				this.#processLoadedPendingWorkMarker(entry);
			}
			for (const keyDir of snapshot.keyDirs) this.#removeEmptyPendingWorkKeyDir(keyDir);
			if (coldPassAfterDeadPublisherRecovery || deadPublisherKeys.length > 0) {
				this.#deadPublisherColdPassRetry = true;
				this.#coldMigrateReplacementCleanupReceipts(parentPath);
				this.#deadPublisherColdPassRetry = false;
				for (const key of deadPublisherKeys) this.#rememberDeadPublisherColdPassKey(key);
			}
		} finally {
			this.#reconcilingReplacementCleanup = false;
		}
	}

	#assertWritable(): void {
		if (this.#access === "read-only") throw new Error("managed_store_read_only");
	}

	#replacementParentIdentity(parentPath: string): ReaperParentIdentity {
		if (parentPath === this.#baseDir) return { dev: this.#subtreeRoot.dev, ino: this.#subtreeRoot.ino };
		if (!this.#nestedParentContained(parentPath)) throw new Error("managed_replace_cleanup_receipt_invalid");
		const named = lstatBigIntMaybeSync(parentPath);
		if (!named?.isDirectory() || named.isSymbolicLink()) throw new Error("managed_replace_cleanup_receipt_invalid");
		return {
			dev: canonicalDeviceId(named.dev, managedStoragePlatform()),
			ino: canonicalFileId(named.ino),
		};
	}

	#nestedParentContained(parentPath: string): boolean {
		if (parentPath === this.#baseDir) return true;
		try {
			relativeWithinManagedRoot(this.#baseDir, parentPath);
			return true;
		} catch {
			return false;
		}
	}

	#pendingWorkRootFor(parentPath: string): ManagedDirectoryRoot | undefined {
		const markerAuthority = this.#pendingWorkRoot;
		if (!markerAuthority || !this.#nestedParentContained(parentPath)) return undefined;
		try {
			return pendingWorkMarkerParentRepresentable(markerAuthority, parentPath) ? markerAuthority : undefined;
		} catch {
			return undefined;
		}
	}

	hasRetainedAuthority(): boolean {
		return this.#authority !== undefined;
	}

	#beforeMutation(relativePath?: string): void {
		this.#assertWritable();
		this.#assertBound();
		const targetPath = relativePath === undefined ? undefined : this.#resolve(relativePath);
		const parentPath =
			targetPath === undefined || targetPath === this.#baseDir ? this.#baseDir : path.dirname(targetPath);
		const parentStat = parentPath === this.#baseDir ? undefined : lstatMaybeSync(parentPath);
		const reconciliationParent =
			parentPath === this.#baseDir ||
			(parentStat?.isDirectory() && !parentStat.isSymbolicLink() && this.#nestedParentContained(parentPath))
				? parentPath
				: this.#baseDir;
		this.#reconcileReplacementCleanupReceipts(reconciliationParent);
		this.#assertBound();
	}

	#markPendingWorkRegistrationFailed(): void {
		// Marker registration now precedes receipt publication; failure removes staged
		// files without publishing a receipt, so no cold root pass is needed later.
	}

	#withUnindexedHardLinkRecovery<T>(relativePath: string, operation: () => T): T {
		try {
			return operation();
		} catch (error) {
			if (!this.#recoverUnexplainedHardLink(relativePath, error)) throw error;
			return operation();
		}
	}

	async #withUnindexedHardLinkRecoveryAsync<T>(relativePath: string, operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			if (!this.#recoverUnexplainedHardLink(relativePath, error)) throw error;
			return await operation();
		}
	}

	#hardLinkAttemptKey(named: fs.BigIntStats): string {
		return `${canonicalDeviceId(named.dev)}\0${canonicalFileId(named.ino)}\0${named.ctimeNs}`;
	}

	#findExplainingPendingWorkMarker(
		targetResolved: string,
	): { readonly entry: LoadedPendingWorkMarker; readonly keyDir: string | undefined } | undefined {
		const parentPath = path.dirname(targetResolved);
		if (!this.#pendingWorkRootFor(parentPath)) return undefined;
		const snapshot = this.#loadPendingWorkMarkers(parentPath);
		for (const entry of snapshot.entries) {
			if (!entry.marker.cleanupName) continue;
			const receiptPath = path.join(entry.parentPath, entry.marker.cleanupName);
			let receipt: ManagedFileSnapshot;
			try {
				receipt = captureManagedFileNoFollowBounded(receiptPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			const parsed = parseReplacementCleanupReceipt(receipt.bytes);
			const successor = parsed ? parseReplacementIdentity(parsed.successor) : undefined;
			if (!parsed || !successor || path.resolve(parsed.destination) !== targetResolved) continue;
			const staging = path.resolve(parsed.staging);
			if (
				path.dirname(staging) !== entry.parentPath ||
				replacementStagingDestination(path.basename(staging)) !== path.basename(targetResolved)
			)
				continue;
			const targetStat = lstatBigIntMaybeSync(targetResolved);
			const stagingStat = lstatBigIntMaybeSync(staging);
			if (
				!targetStat?.isFile() ||
				targetStat.isSymbolicLink() ||
				targetStat.nlink <= 1n ||
				!matchesReplacementSuccessor(targetStat, successor) ||
				!stagingStat?.isFile() ||
				stagingStat.isSymbolicLink() ||
				stagingStat.dev !== targetStat.dev ||
				stagingStat.ino !== targetStat.ino
			)
				continue;
			return { entry, keyDir: entry.keyDir };
		}
		return undefined;
	}

	#forceColdReconcileReplacementCleanupReceipts(parentPath: string = this.#baseDir): boolean {
		if (this.#reconcilingReplacementCleanup) return false;
		if (parentPath !== this.#baseDir && !this.#nestedParentContained(parentPath)) return false;
		this.#reconcilingReplacementCleanup = true;
		try {
			this.#coldMigrateReplacementCleanupReceipts(parentPath);
			return true;
		} finally {
			this.#reconcilingReplacementCleanup = false;
		}
	}

	#rememberDeadPublisherColdPassKey(key: string): void {
		if (this.#deadPublisherColdPassMarkers.has(key)) return;
		if (this.#deadPublisherColdPassMarkers.size >= PENDING_WORK_ORPHAN_SWEEP_ENTRIES) {
			const oldest = this.#deadPublisherColdPassMarkers.values().next().value;
			if (oldest !== undefined) this.#deadPublisherColdPassMarkers.delete(oldest);
		}
		this.#deadPublisherColdPassMarkers.add(key);
	}

	#claimDeadPublisherMarkerRecovery(entry: LoadedPendingWorkMarker): string | undefined {
		const marker = entry.marker;
		let verifiedDead = false;
		for (const name of [marker.pendingName, marker.cleanupName]) {
			if (!name) continue;
			try {
				const receipt = captureManagedFilePrefixNoFollow(
					path.join(entry.parentPath, name),
					REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES,
				);
				if (replacementReceiptPublisherIsVerifiedDead(receipt.bytes)) {
					verifiedDead = true;
					break;
				}
			} catch {
				// Marker reconciliation reports malformed or moving receipts; dead-publisher
				// detection only needs a readable snapshot.
			}
		}
		if (!verifiedDead) return undefined;
		const key = `${entry.markerPath}\0${marker.pendingName ?? ""}\0${marker.cleanupName ?? ""}`;
		return this.#deadPublisherColdPassMarkers.has(key) ? undefined : key;
	}

	#recoverUnexplainedHardLink(relativePath: string, error: unknown): boolean {
		if (this.#access !== "read-write" || !isHardLinkEvidenceError(error)) return false;
		const resolved = this.#resolve(relativePath);
		const named = lstatBigIntMaybeSync(resolved);
		if (!named?.isFile() || named.isSymbolicLink() || named.nlink <= 1n) return false;
		const key = this.#hardLinkAttemptKey(named);
		this.#assertBound();
		const parentPath = path.dirname(resolved);
		const explaining = this.#findExplainingPendingWorkMarker(resolved);
		if (!explaining) {
			if (this.#unindexedHardLinkAttempts.get(resolved) === key) return false;
			this.#forceColdReconcileReplacementCleanupReceipts(parentPath);
			const after = lstatBigIntMaybeSync(resolved);
			if (after?.isFile() && after.nlink > 1n) {
				if (this.#unindexedHardLinkAttempts.size >= UNINDEXED_HARD_LINK_ATTEMPT_LIMIT) {
					const oldest = this.#unindexedHardLinkAttempts.keys().next().value;
					if (oldest !== undefined) this.#unindexedHardLinkAttempts.delete(oldest);
				}
				this.#unindexedHardLinkAttempts.set(resolved, this.#hardLinkAttemptKey(after));
			} else {
				this.#unindexedHardLinkAttempts.delete(resolved);
			}
			this.#assertBound();
			return true;
		}
		const deadPublisherKey = this.#claimDeadPublisherMarkerRecovery(explaining.entry);
		this.#processLoadedPendingWorkMarker(explaining.entry);
		if (explaining.keyDir) this.#removeEmptyPendingWorkKeyDir(explaining.keyDir);
		if (deadPublisherKey !== undefined) {
			this.#deadPublisherColdPassRetry = true;
			if (this.#forceColdReconcileReplacementCleanupReceipts(explaining.entry.parentPath)) {
				this.#deadPublisherColdPassRetry = false;
				this.#rememberDeadPublisherColdPassKey(deadPublisherKey);
			}
		}
		this.#unindexedHardLinkAttempts.delete(resolved);
		this.#assertBound();
		return true;
	}

	#remnantTrackingParent(
		parentPath: string,
	): { parentPath: string; parentIdentity: ReaperParentIdentity } | undefined {
		if (parentPath === this.#baseDir) {
			return { parentPath, parentIdentity: this.#subtreeRoot };
		}
		if (!this.#nestedParentContained(parentPath)) return undefined;
		try {
			return { parentPath, parentIdentity: this.#replacementParentIdentity(parentPath) };
		} catch {
			return undefined;
		}
	}

	#remnantTrackingKey(parentPath: string, name: string): string {
		return `${parentPath}\u0000${name}`;
	}

	#armRemnantReapTimer(): void {
		if (this.#closed || this.#remnantReapTimer || this.#knownRemnants.size === 0) return;
		let nextDue = Number.POSITIVE_INFINITY;
		for (const entry of this.#knownRemnants.values()) if (entry.dueAt < nextDue) nextDue = entry.dueAt;
		if (!Number.isFinite(nextDue)) return;
		this.#remnantReapTimer = setTimeout(
			() => {
				this.#remnantReapTimer = undefined;
				this.#flushKnownRemnants();
			},
			Math.max(0, nextDue - Date.now()),
		);
		this.#remnantReapTimer.unref?.();
	}

	#flushKnownRemnants(): void {
		if (this.#closed) return;
		const batches = new Map<string, { parentPath: string; parentIdentity: ReaperParentIdentity; names: string[] }>();
		const now = Date.now();
		for (const [key, entry] of this.#knownRemnants) {
			if (entry.dueAt > now) continue;
			this.#knownRemnants.delete(key);
			const existing = batches.get(entry.parentPath);
			const name = key.slice(entry.parentPath.length + 1);
			if (existing) existing.names.push(name);
			else batches.set(entry.parentPath, { ...entry, names: [name] });
		}
		if (batches.size > 0) {
			for (const [key, slot] of this.#knownRemnantPendingSlots) {
				const batch = batches.get(slot.parentPath);
				if (!batch) continue;
				const name = key.slice(slot.parentPath.length + 1);
				if (!batch.names.includes(name)) batch.names.push(name);
			}
		}
		for (const batch of batches.values())
			this.#scheduleRemnantReap(batch.parentPath, batch.parentIdentity, batch.names);
		if (this.#knownRemnants.size === 0) this.#knownRemnantPendingSlots.clear();
		this.#armRemnantReapTimer();
	}

	#noteCreatedRemnantNames(names: readonly string[], parentPath: string = this.#baseDir): void {
		if (this.#closed) return;
		const parent = this.#remnantTrackingParent(parentPath);
		if (!parent) return;
		const dueAt = Date.now() + SCRUBBED_REMNANT_MIN_AGE_MS + 1_000;
		const cleanupSlots: string[] = [];
		for (const name of names) {
			if (name !== path.basename(name)) continue;
			if (isPendingWorkCleanupReceiptName(name)) {
				const key = this.#remnantTrackingKey(parent.parentPath, name);
				if (this.#knownRemnantPendingSlots.has(key) || cleanupSlots.includes(key)) continue;
				cleanupSlots.push(key);
				continue;
			}
			if (!isRemnantReapCandidateName(name)) continue;
			const key = this.#remnantTrackingKey(parent.parentPath, name);
			if (this.#knownRemnants.has(key)) continue;
			if (this.#knownRemnants.size >= KNOWN_REMNANT_LIMIT) break;
			this.#knownRemnants.set(key, {
				dueAt,
				parentPath: parent.parentPath,
				parentIdentity: parent.parentIdentity,
			});
		}
		if (this.#knownRemnants.size === 0) {
			this.#armRemnantReapTimer();
			return;
		}
		for (const key of cleanupSlots) {
			if (this.#knownRemnantPendingSlots.size >= KNOWN_REMNANT_SLOT_LIMIT) break;
			this.#knownRemnantPendingSlots.set(key, parent);
		}
		this.#armRemnantReapTimer();
	}

	#noteColdRemnantNames(
		candidates: readonly string[],
		pendingSlotNames: readonly string[],
		parentPath: string = this.#baseDir,
	): void {
		if (this.#closed || candidates.length === 0) return;
		const parent = this.#remnantTrackingParent(parentPath);
		if (!parent) return;
		const dueAt = Date.now() + SCRUBBED_REMNANT_MIN_AGE_MS + 1_000;
		const newSlots = new Set<string>();
		for (const name of pendingSlotNames) {
			if (name !== path.basename(name)) continue;
			const key = this.#remnantTrackingKey(parent.parentPath, name);
			if (this.#knownRemnantPendingSlots.has(key) || newSlots.has(key)) continue;
			if (this.#knownRemnantPendingSlots.size + newSlots.size >= KNOWN_REMNANT_SLOT_LIMIT) return;
			newSlots.add(key);
		}
		for (const key of newSlots) this.#knownRemnantPendingSlots.set(key, parent);
		for (const name of candidates) {
			if (!isRemnantReapCandidateName(name) || name !== path.basename(name)) continue;
			const key = this.#remnantTrackingKey(parent.parentPath, name);
			if (this.#knownRemnants.has(key)) continue;
			if (this.#knownRemnants.size >= KNOWN_REMNANT_LIMIT) break;
			this.#knownRemnants.set(key, { dueAt, ...parent });
		}
		this.#armRemnantReapTimer();
	}

	#enqueueDeferredRemnantBatch(
		parentPath: string,
		parentIdentity: ReaperParentIdentity,
		names: readonly string[],
	): void {
		const key = `${parentPath}\u0000${parentIdentity.dev}\u0000${parentIdentity.ino}`;
		let batch = this.#deferredRemnantBatches.get(key);
		if (!batch) {
			if (this.#deferredRemnantBatches.size >= KNOWN_REMNANT_DEFERRED_PARENT_LIMIT) return;
			batch = { parentPath, parentIdentity, names: new Set<string>() };
			this.#deferredRemnantBatches.set(key, batch);
		}
		for (const name of names) {
			if (batch.names.has(name)) continue;
			if (this.#deferredRemnantNameCount >= KNOWN_REMNANT_LIMIT) return;
			batch.names.add(name);
			this.#deferredRemnantNameCount++;
		}
	}

	#takeDeferredRemnantBatch():
		| { parentPath: string; parentIdentity: ReaperParentIdentity; names: string[] }
		| undefined {
		const first = this.#deferredRemnantBatches.entries().next().value;
		if (!first) return undefined;
		const [key, batch] = first;
		this.#deferredRemnantBatches.delete(key);
		this.#deferredRemnantNameCount -= batch.names.size;
		return { parentPath: batch.parentPath, parentIdentity: batch.parentIdentity, names: [...batch.names] };
	}

	#scheduleRemnantReap(parentPath: string, parentIdentity: ReaperParentIdentity, names: readonly string[]): void {
		if (this.#closed || names.length === 0) return;
		if (this.#remnantReapInFlight) {
			this.#enqueueDeferredRemnantBatch(parentPath, parentIdentity, names);
			return;
		}
		this.#remnantReapInFlight = true;
		void reapScrubbedProtocolRemnants(parentPath, SCRUBBED_REMNANT_MIN_AGE_MS, parentIdentity, undefined, names)
			.catch((error: unknown) => {
				logger.warn("Managed session remnant reaping failed", { error: String(error) });
			})
			.finally(() => {
				this.#remnantReapInFlight = false;
				if (this.#closed) return;
				const deferred = this.#takeDeferredRemnantBatch();
				if (deferred) {
					this.#scheduleRemnantReap(deferred.parentPath, deferred.parentIdentity, deferred.names);
				} else {
					this.#armRemnantReapTimer();
				}
			});
	}
	ensureDirectory(relativePath = ""): ManagedDirectoryRoot {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		if (this.#authority) {
			const relative = this.#relative(this.#resolve(relativePath));
			if (relative === "") return this.#subtreeRoot;
			const ensured = this.#authority.ensureManagedDirectory(relative);
			if (!ensured.ok || !ensured.identity) throw new Error(ensured.code ?? "managed_directory_create_failed");
			this.#assertBound();
			return Object.freeze({
				canonicalPath: this.#resolve(relativePath),
				dev: canonicalDeviceId(BigInt(ensured.identity.dev)),
				ino: canonicalFileId(BigInt(ensured.identity.ino)),
			});
		}
		ensureManagedDirectory(this.#resolve(relativePath), this.#root, this.#policy);
		const named = fs.lstatSync(this.#resolve(relativePath), { bigint: true });
		return Object.freeze({
			canonicalPath: this.#resolve(relativePath),
			dev: canonicalDeviceId(named.dev),
			ino: canonicalFileId(named.ino),
		});
	}

	async publishNoReplace(
		relativePath: string,
		bytes: Uint8Array,
		onPublished?: (identity: ManagedFileSnapshot["identity"]) => void,
	): Promise<void> {
		this.#beforeMutation(relativePath);
		const resolved = this.#resolve(relativePath);
		if (this.#authority) {
			this.#assertBound();
			const published = this.#publishRetainedNoReplace(
				this.#relative(resolved),
				bytes,
				onPublished ? "capture" : undefined,
			);
			if (published) onPublished?.(published);
			this.#assertBound();
			return;
		}
		await publishManagedFileNoReplace(
			resolved,
			bytes,
			() => this.#assertBound(),
			this.#root,
			this.#policy,
			onPublished,
		);
		this.#assertBound();
	}

	publishNoReplaceSync(
		relativePath: string,
		bytes: Uint8Array,
		modeOrOnPublished?: "artifact-id-control" | ((identity: ManagedFileSnapshot["identity"]) => void),
		onPublicationAttempt?: () => void,
	): void {
		this.#beforeMutation(relativePath);
		const resolved = this.#resolve(relativePath);
		const onPublished = typeof modeOrOnPublished === "function" ? modeOrOnPublished : undefined;
		const mode: "artifact-id-control" | "capture" | undefined =
			typeof modeOrOnPublished === "function" ? "capture" : modeOrOnPublished;
		this.#assertBound();
		if (this.#authority) {
			const published = this.#publishRetainedNoReplace(this.#relative(resolved), bytes, mode, onPublicationAttempt);
			onPublished?.(published);
		} else {
			const published = publishManagedFileOrReceiptSync(
				resolved,
				bytes,
				this.#root,
				this.#policy,
				this.#subtreeRoot,
				onPublicationAttempt,
			);
			onPublished?.(published);
		}
		this.#assertBound();
	}
	/**
	 * Atomically publishes an already-written managed staging file without
	 * materializing its contents. The staging file and destination must be
	 * descendants of this retained store.
	 */
	publishStagedFileNoReplace(
		sourceRelativePath: string,
		destinationRelativePath: string,
		expected: { bytes: number; sha256: string },
	): void {
		this.#beforeMutation(destinationRelativePath);
		this.#assertBound();
		const source = this.#resolve(sourceRelativePath);
		const destination = this.#resolve(destinationRelativePath);
		const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		let sourceIdentity: ManagedFileSnapshot["identity"] | undefined;
		try {
			const descriptorStat = fs.fstatSync(fd, { bigint: true });
			const before = identity(descriptorStat);
			const named = identity(fs.lstatSync(source, { bigint: true }));
			if (
				!descriptorStat.isFile() ||
				before.nlink !== 1n ||
				!sameIdentity(before, named) ||
				before.size !== expected.bytes
			)
				throw new Error("managed_publish_identity_mismatch");
			const digest = createHash("sha256");
			const chunk = Buffer.allocUnsafe(1024 * 1024);
			let offset = 0;
			for (;;) {
				const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
				if (bytesRead === 0) break;
				digest.update(chunk.subarray(0, bytesRead));
				offset += bytesRead;
			}
			if (digest.digest("hex") !== expected.sha256) throw new Error("managed_publish_identity_mismatch");
			fs.fsyncSync(fd);
			const after = identity(fs.fstatSync(fd, { bigint: true }));
			const namedAfter = identity(fs.lstatSync(source, { bigint: true }));
			if (!sameIdentity(before, after) || !sameIdentity(after, namedAfter))
				throw new Error("managed_publish_identity_mismatch");
			sourceIdentity = after;
		} finally {
			fs.closeSync(fd);
		}
		if (!sourceIdentity) throw new Error("managed_publish_identity_unavailable");
		const relativeSource = this.#relative(source);
		const relativeDestination = this.#relative(destination);
		const published = this.#authority
			? this.#authority.renameManagedFileNoReplace(
					relativeSource,
					relativeDestination,
					sourceIdentity.dev.toString(),
					sourceIdentity.ino.toString(),
					sourceIdentity.size.toString(),
					sourceIdentity.mtimeNs.toString(),
					sourceIdentity.ctimeNs.toString(),
					expected.sha256,
				)
			: nativeSessionStorage().renameNoReplacePath(source, destination);
		const outcome = classifyNativePublishOutcome(published, this.#authority ? "retained_file" : "direct_rename");
		if (!outcome.ok) throw publishFailure(outcome);
		if (!this.#authority) fsyncDirectory(this.#baseDir);
		this.#assertBound();
	}

	async replace(relativePath: string, bytes: Uint8Array, assertOwner?: () => void): Promise<void> {
		return this.#withUnindexedHardLinkRecoveryAsync(relativePath, () =>
			this.#replaceImpl(relativePath, bytes, assertOwner),
		);
	}

	async #replaceImpl(relativePath: string, bytes: Uint8Array, assertOwner?: () => void): Promise<void> {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			const assertBeforeCommit = () => {
				assertOwner?.();
				this.#assertBound();
			};
			try {
				const expected = captureManagedFileNoFollow(resolved);
				replaceManagedFileSync(
					resolved,
					bytes,
					this.#subtreeRoot,
					this.#policy,
					assertBeforeCommit,
					expected.identity,
					undefined,
					{
						pendingWorkRoot: this.#pendingWorkRoot,
						onRemnantNames: names => this.#noteCreatedRemnantNames(names, path.dirname(resolved)),
						onPendingWorkRegistrationFailed: () => this.#markPendingWorkRegistrationFailed(),
					},
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await publishManagedFileNoReplace(resolved, bytes, assertBeforeCommit, this.#subtreeRoot, this.#policy);
			}
			this.#assertBound();
			return;
		}
		const relative = this.#relative(resolved);
		this.#replaceRetained(relative, bytes, assertOwner);
		this.#assertBound();
	}

	replaceExpectedIdentitySync(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedFileIdentity,
		mode?: "staged",
	): ManagedFileIdentity {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#replaceExpectedIdentitySyncImpl(relativePath, bytes, expected, mode),
		);
	}

	#replaceExpectedIdentitySyncImpl(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedFileIdentity,
		mode?: "staged",
	): ManagedFileIdentity {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			const current = captureManagedFileIdentityStreamingNoFollow(resolved);
			if (!sameManagedIdentity(current, expected)) throw new Error("managed_replace_identity_mismatch");
			if (mode && expected.sha256 !== current.sha256) throw new Error("managed_replace_identity_mismatch");
			const written = replaceManagedFileSync(
				resolved,
				bytes,
				this.#subtreeRoot,
				this.#policy,
				undefined,
				current,
				mode,
				{
					pendingWorkRoot: this.#pendingWorkRoot,
					onRemnantNames: names => this.#noteCreatedRemnantNames(names, path.dirname(resolved)),
					onPendingWorkRegistrationFailed: () => this.#markPendingWorkRegistrationFailed(),
				},
			);
			this.#assertBound();
			return written;
		}
		const relative = this.#relative(resolved);
		const observed = this.#authority.stat(relative);
		if (!observed.ok || !observed.identity) {
			const rawCode =
				typeof (observed as { code?: unknown })?.code === "string" ? (observed as { code: string }).code : "";
			// Authority reports "not_found" for missing, non-authority uses ENOENT.
			// Normalize to ENOENT so callers' isEnoent() recovers via create.
			const err = new Error(rawCode || "managed_replace_missing") as NodeJS.ErrnoException;
			err.code = rawCode === "not_found" ? "ENOENT" : rawCode || "managed_replace_missing";
			throw err;
		}
		const current = managedFileIdentityFromNative(observed.identity);
		if (!sameManagedIdentity(current, expected)) throw new Error("managed_replace_identity_mismatch");
		const expectedSha256 =
			typeof observed.identity.sha256 === "string" && /^[0-9a-f]{64}$/i.test(observed.identity.sha256)
				? observed.identity.sha256.toLowerCase()
				: this.readExpected(relativePath)?.identity.sha256;
		if (!expectedSha256) throw new Error("managed_replace_identity_unavailable");
		if (mode && expected.sha256 !== expectedSha256) throw new Error("managed_replace_identity_mismatch");
		const replaced = this.#authority.replaceManaged(
			relative,
			bytes,
			observed.identity.dev,
			observed.identity.ino,
			observed.identity.size,
			observed.identity.mtimeNs,
			observed.identity.ctimeNs,
			expectedSha256,
		);
		if (!replaced.ok) throw new Error(replaced.code ?? "managed_replace_failed");
		this.#assertBound();
		if (!replaced.identity) throw new Error("managed_replace_identity_unavailable");
		return managedFileIdentityFromNative(replaced.identity);
	}

	replaceExpected(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedFileSnapshot,
		control?: "artifact-id-control" | "witnessed-reservation",
	): void {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#replaceExpectedImpl(relativePath, bytes, expected, control),
		);
	}

	#replaceExpectedImpl(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedFileSnapshot,
		control?: "artifact-id-control" | "witnessed-reservation",
	): void {
		if (control === "witnessed-reservation") {
			// The caller has verified the issued pair or active host. Dedicated Linux
			// owners stage exchanges in native recovery, never via path-based receipts.
			this.assertArtifactNamespaceOwner();
			const prior = expected.bytes;
			const role = prior.toString("latin1", 0, 4);
			const next = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			if (
				prior.length !== 44 ||
				expected.identity.size !== 44 ||
				next.length !== 44 ||
				!(
					(relativePath === "artifact-checkpoint" && role === "AHC1") ||
					(relativePath === "artifact-work" && role === "AWP1") ||
					(relativePath === "next-id" && (role === "AID3" || role === "AIW3"))
				) ||
				next.toString("latin1", 0, 4) !== role ||
				next.readBigUInt64BE(4) <= prior.readBigUInt64BE(4) ||
				next.readBigUInt64BE(4) > BigInt(Number.MAX_SAFE_INTEGER) + 1n ||
				createHash("sha256").update(prior).digest("hex") !== expected.identity.sha256
			)
				throw new Error("invalid_artifact_reservation_exchange");
		} else if (
			this.#namespaceCounter &&
			this.#authority &&
			control === "artifact-id-control" &&
			relativePath === "next-id"
		) {
			// Like prepareArtifactCounterRead, do not interpret path-backed receipts
			// here. The native exchange locks and verifies the exact predecessor;
			// neither its staging nor displaced evidence lives in this directory.
			this.assertArtifactCounterSupported();
		} else {
			this.#beforeMutation(relativePath);
		}
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			if (control === "witnessed-reservation") throw new Error("artifact_namespace_requires_retained_owner");
			const current = control
				? captureManagedFileNoFollowBounded(resolved, expected.identity.size)
				: captureManagedFileNoFollow(resolved);
			if (!sameIdentity(current.identity, expected.identity) || current.identity.sha256 !== expected.identity.sha256)
				throw new Error("managed_replace_identity_mismatch");
			replaceManagedFileSync(
				resolved,
				bytes,
				this.#subtreeRoot,
				this.#policy,
				undefined,
				expected.identity,
				control,
				{
					pendingWorkRoot: this.#pendingWorkRoot,
					onRemnantNames: names => this.#noteCreatedRemnantNames(names, path.dirname(resolved)),
					onPendingWorkRegistrationFailed: () => this.#markPendingWorkRegistrationFailed(),
				},
			);
			return;
		}
		const replace = control ? this.#authority.replaceManagedAtomicOwnerOnly : this.#authority.replaceManaged;
		const replaced = replace.call(
			this.#authority,
			this.#relative(resolved),
			bytes,
			expected.identity.dev.toString(),
			expected.identity.ino.toString(),
			String(expected.identity.size),
			expected.identity.mtimeNs.toString(),
			expected.identity.ctimeNs.toString(),
			expected.identity.sha256,
		);
		if (control && !replaced.ok) {
			if (replaced.code === "atomic_unavailable") throw new Error("artifact_id_control_atomic_replace_unavailable");
			if (replaced.code === "identity_mismatch") throw new Error("managed_replace_identity_mismatch");
		}
		if (!replaced.ok) throw new Error(replaced.code ?? "managed_replace_failed");
		this.#assertBound();
	}

	replaceSync(relativePath: string, bytes: Uint8Array): void {
		return this.#withUnindexedHardLinkRecovery(relativePath, () => this.#replaceSyncImpl(relativePath, bytes));
	}

	#replaceSyncImpl(relativePath: string, bytes: Uint8Array): void {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			try {
				const expected = captureManagedFileNoFollow(resolved);
				replaceManagedFileSync(
					resolved,
					bytes,
					this.#subtreeRoot,
					this.#policy,
					undefined,
					expected.identity,
					undefined,
					{
						pendingWorkRoot: this.#pendingWorkRoot,
						onRemnantNames: names => this.#noteCreatedRemnantNames(names, path.dirname(resolved)),
						onPendingWorkRegistrationFailed: () => this.#markPendingWorkRegistrationFailed(),
					},
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				publishManagedFileNoReplaceSync(resolved, bytes, this.#subtreeRoot, this.#policy);
			}
			this.#assertBound();
			return;
		}
		this.#replaceRetained(this.#relative(resolved), bytes);
		this.#assertBound();
	}

	captureBoundedAppendExpectation(relativePath: string): ManagedBoundedAppendExpectation | undefined {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#captureBoundedAppendExpectationImpl(relativePath),
		);
	}

	#captureBoundedAppendExpectationImpl(relativePath: string): ManagedBoundedAppendExpectation | undefined {
		this.#assertBound();
		let identity: ManagedFileSnapshot["identity"];
		try {
			identity = captureManagedFileIdentityStreamingNoFollow(this.#resolve(relativePath));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return {
			dev: identity.dev.toString(),
			ino: identity.ino.toString(),
			nlink: identity.nlink.toString(),
			size: identity.size.toString(),
			mtimeNs: identity.mtimeNs.toString(),
			ctimeNs: identity.ctimeNs.toString(),
			sha256: identity.sha256,
		};
	}

	appendExpectedSync(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedBoundedAppendExpectation,
		mode?: "staged",
	): ManagedAppendReceipt {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#appendExpectedSyncImpl(relativePath, bytes, expected, mode),
		);
	}

	#appendExpectedSyncImpl(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedBoundedAppendExpectation,
		mode?: "staged",
	): ManagedAppendReceipt {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		let appendExpectation = expected;
		if (!this.#authority) {
			const current = captureManagedFileIdentityStreamingNoFollow(this.#resolve(relativePath));
			const identityMatches =
				current.dev.toString() === expected.dev &&
				current.ino.toString() === expected.ino &&
				current.nlink.toString() === expected.nlink &&
				current.size.toString() === expected.size &&
				(!mode ||
					(current.mtimeNs.toString() === expected.mtimeNs && current.ctimeNs.toString() === expected.ctimeNs)) &&
				current.sha256 === expected.sha256;
			if (!identityMatches) {
				throw new ManagedAppendIdentityMismatchError(relativePath);
			}
			// Carry the checked predecessor through both the streaming copy and the
			// atomic replacement. Recapturing it could adopt a same-byte successor.
			const appended = appendManagedFileStreamingSync(
				this.#resolve(relativePath),
				bytes,
				this.#subtreeRoot,
				this.#policy,
				current,
				mode,
				this.#pendingWorkRoot,
				names => this.#noteCreatedRemnantNames(names, path.dirname(this.#resolve(relativePath))),
				() => this.#markPendingWorkRegistrationFailed(),
			);
			this.#assertBound();
			return managedAppendReceiptFromIdentity(appended);
		}
		const current = this.captureBoundedAppendExpectation(relativePath);
		if (!current) throw new ManagedAppendIdentityMismatchError(relativePath);
		if (
			current.dev !== expected.dev ||
			current.ino !== expected.ino ||
			current.nlink !== expected.nlink ||
			current.size !== expected.size ||
			current.sha256 !== expected.sha256
		)
			throw new ManagedAppendIdentityMismatchError(relativePath);
		const descriptorMatches =
			current.dev === expected.dev &&
			current.ino === expected.ino &&
			current.nlink === expected.nlink &&
			current.size === expected.size &&
			current.mtimeNs === expected.mtimeNs &&
			current.ctimeNs === expected.ctimeNs &&
			current.sha256 === expected.sha256;
		if (!descriptorMatches) {
			if (mode) throw new ManagedAppendIdentityMismatchError(relativePath);
			appendExpectation = current;
		}
		const relative = this.#relative(this.#resolve(relativePath));
		const appended = this.#authority.appendManaged(
			relative,
			bytes,
			appendExpectation.dev,
			appendExpectation.ino,
			appendExpectation.size,
			appendExpectation.mtimeNs,
			appendExpectation.ctimeNs,
			appendExpectation.sha256,
		);
		if (!appended.ok) throw nativeAppendFailure(appended);
		if (!appended.identity)
			throw new ManagedCommittedMutationError("append", new Error("managed_append_identity_unavailable"));
		this.#assertBound();
		return managedAppendReceiptFromIdentity(managedFileIdentityFromNative(appended.identity));
	}

	appendExpectedIdentitySync(
		relativePath: string,
		bytes: Uint8Array,
		expected: ManagedFileIdentity,
		mode?: "staged",
	): ManagedAppendReceipt {
		const bounded = this.captureBoundedAppendExpectation(relativePath);
		if (!bounded) throw new ManagedAppendIdentityMismatchError(relativePath);
		const descriptorMatches =
			bounded.dev === expected.dev.toString() &&
			bounded.ino === expected.ino.toString() &&
			bounded.nlink === expected.nlink.toString() &&
			bounded.size === String(expected.size) &&
			bounded.mtimeNs === expected.mtimeNs.toString() &&
			bounded.ctimeNs === expected.ctimeNs.toString();
		if (mode && (!descriptorMatches || bounded.sha256 !== expected.sha256))
			throw new ManagedAppendIdentityMismatchError(relativePath);
		if (!descriptorMatches) {
			// Metadata-only drift is safe only when the same unlinked file object and
			// byte-exact predecessor are independently proven. Never accept a changed
			// object, length, link count, or digest as a benign touch.
			if (
				!expected.sha256 ||
				bounded.dev !== expected.dev.toString() ||
				bounded.ino !== expected.ino.toString() ||
				bounded.nlink !== expected.nlink.toString() ||
				bounded.size !== String(expected.size) ||
				bounded.sha256 !== expected.sha256
			)
				throw new ManagedAppendIdentityMismatchError(relativePath);
		}
		return this.appendExpectedSync(relativePath, bytes, bounded, mode);
	}

	appendSync(relativePath: string, bytes: Uint8Array): ManagedAppendReceipt {
		return this.#withUnindexedHardLinkRecovery(relativePath, () => this.#appendSyncImpl(relativePath, bytes));
	}

	#appendSyncImpl(relativePath: string, bytes: Uint8Array): ManagedAppendReceipt {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (this.#authority) {
			const relative = this.#relative(resolved);
			const observed = this.#authority.stat(relative);
			if (!observed.ok || !observed.identity) {
				const rawCode =
					typeof (observed as { code?: unknown })?.code === "string" ? (observed as { code: string }).code : "";
				const err = new Error(rawCode || "managed_append_missing") as NodeJS.ErrnoException;
				err.code = rawCode === "not_found" ? "ENOENT" : rawCode || "managed_append_missing";
				throw err;
			}
			const nativeSha256 = observed.identity.sha256;
			const expectedSha256 =
				typeof nativeSha256 === "string" && /^[0-9a-f]{64}$/i.test(nativeSha256)
					? nativeSha256.toLowerCase()
					: this.readExpected(relativePath)?.identity.sha256;
			if (!expectedSha256) throw new Error("managed_append_missing");
			const appended = this.#authority.appendManaged(
				relative,
				bytes,
				observed.identity.dev,
				observed.identity.ino,
				observed.identity.size,
				observed.identity.mtimeNs,
				observed.identity.ctimeNs,
				expectedSha256,
			);
			if (!appended.ok) throw nativeAppendFailure(appended);
			if (!appended.identity)
				throw new ManagedCommittedMutationError("append", new Error("managed_append_identity_unavailable"));
			const receipt = managedAppendReceiptFromIdentity(managedFileIdentityFromNative(appended.identity));
			this.#assertBound();
			return receipt;
		}
		// Darwin has no retained native root authority. Copy the predecessor through a
		// fixed 64 KiB buffer into an exact-replacement staging file, append the new
		// record bytes, and publish through the existing cleanup-receipt protocol.
		// The transcript-linear disk pass is unavoidable; resident memory is bounded.
		const successor = appendManagedFileStreamingSync(
			resolved,
			bytes,
			this.#subtreeRoot,
			this.#policy,
			undefined,
			undefined,
			this.#pendingWorkRoot,
			names => this.#noteCreatedRemnantNames(names, path.dirname(resolved)),
			() => this.#markPendingWorkRegistrationFailed(),
		);
		const receipt = managedAppendReceiptFromIdentity(successor);
		this.#assertBound();
		return receipt;
	}

	#assertPathBackedReadRelative(relativePath: string): void {
		if (!this.#authority && relativePath.split(/[\\/]/).length > 1)
			throw new Error("managed_nested_path_unsupported");
	}

	/**
	 * Without retained root authority a nested read resolves through intermediate
	 * directories that `O_NOFOLLOW` does not cover, so each component between the
	 * bound base directory and the target is verified as a real same-device
	 * directory before the capture opens the leaf.
	 */
	#assertPathBackedDirectoryChain(resolved: string): void {
		if (this.#authority) return;
		const relative = path.relative(this.#baseDir, resolved);
		const components = relative.split(path.sep);
		let current = this.#baseDir;
		for (const component of components.slice(0, -1)) {
			current = path.join(current, component);
			const stat = fs.lstatSync(current, { bigint: true });
			if (!stat.isDirectory() || stat.isSymbolicLink() || canonicalDeviceId(stat.dev) !== this.#subtreeRoot.dev)
				throw new Error("Managed descendant path escapes retained store");
		}
	}

	#relative(resolved: string): string {
		return path.relative(this.#authorityBaseDir, resolved).split(path.sep).join("/");
	}

	/** Reject a stale addon before reserving a range, not after consuming the IDs. */
	assertImmutableArtifactPublicationSupported(): void {
		if (typeof this.#authority?.publishImmutableArtifact !== "function")
			throw new Error("artifact_anonymous_publication_unavailable");
	}

	/** Immutable group records need both an atomic visibility point and the terminal leaf identity. */
	publishImmutableArtifact(leaf: string, bytes: Uint8Array): ManagedFileIdentity {
		if (
			!this.#immutableArtifactBucket ||
			typeof leaf !== "string" ||
			!/^(?:0|[1-9]\d*)\.(?:intent|body|ref|commit)$/.test(leaf)
		)
			throw new Error("unsafe_artifacts");
		this.#assertWritable();
		this.verifyRootSecurity();
		// An interrupted named staging write would leave unbounded private files
		// across buckets. Never fall back when anonymous publication is unavailable.
		if (!this.#authority || typeof this.#authority.publishImmutableArtifact !== "function")
			throw new Error("artifact_anonymous_publication_unavailable");
		const digest = createHash("sha256").update(bytes).digest("hex");
		const result = this.#authority.publishImmutableArtifact(leaf, bytes);
		if (!result.ok) throw new Error(result.code ?? "artifact_immutable_publication_failed");
		if (
			!result.identity ||
			result.identity.sha256 !== digest ||
			result.identity.nlink !== "1" ||
			result.identity.size !== String(bytes.byteLength)
		)
			throw new Error("managed_publish_identity_mismatch");
		this.#assertBound();
		return managedFileIdentityFromNative(result.identity);
	}

	#publishRetainedNoReplace(
		relative: string,
		bytes: Uint8Array,
		mode?: "capture" | "artifact-id-control",
		onPublicationAttempt?: () => void,
		assertBeforeCommit?: () => void,
	): ManagedFileSnapshot["identity"] {
		if (!this.#authority) throw new Error("Managed descendant authority is unavailable");
		const capturePublished = mode === "capture";
		// Retained control has no durable receipt for recovering a second name
		// if a publisher dies between linkat and unlinkat. Never create that pair.
		const rename =
			mode === "artifact-id-control"
				? this.#authority.renameManagedFileAtomicNoReplace
				: this.#authority.renameManagedFileNoReplace;
		if (mode === "artifact-id-control" && typeof rename !== "function")
			throw new Error("artifact_id_control_atomic_publish_unavailable");
		const separator = relative.lastIndexOf("/");
		const parent = separator < 0 ? "" : relative.slice(0, separator);
		const temporaryName = `.gjc-publish-${process.pid}-${randomUUID()}`;
		const temporary = parent ? `${parent}/${temporaryName}` : temporaryName;
		const created = this.#authority.createManaged(temporary, bytes);
		if (!created.ok) throw new Error(created.code ?? "managed_publish_failed");
		if (!created.identity) throw new Error("managed_publish_identity_unavailable");
		let captured: RecoveryFsResult | undefined;
		let outcome: NativePublishOutcome | undefined;
		let renameAttempted = false;
		let commitFenceFailed = false;
		try {
			captured = this.#authority.readManaged(temporary);
			if (!captured.ok || !captured.identity || !captured.data)
				throw new Error(captured.code ?? "managed_publish_identity_unavailable");
			const expectedDigest = createHash("sha256").update(bytes).digest("hex");
			const digest = captured.identity.sha256 ?? createHash("sha256").update(captured.data).digest("hex");
			if (
				captured.identity.dev !== created.identity.dev ||
				captured.identity.ino !== created.identity.ino ||
				captured.identity.size !== created.identity.size ||
				captured.identity.mtimeNs !== created.identity.mtimeNs ||
				captured.identity.ctimeNs !== created.identity.ctimeNs ||
				digest !== expectedDigest
			)
				throw new Error("managed_publish_identity_mismatch");
			const synced = this.#authority.fsyncExpected(
				temporary,
				false,
				captured.identity.dev,
				captured.identity.ino,
				captured.identity.size,
				captured.identity.mtimeNs,
				digest,
			);
			if (!synced.ok) throw new Error(synced.code ?? "managed_publish_fsync_failed");
			onPublicationAttempt?.();
			try {
				assertBeforeCommit?.();
			} catch (error) {
				commitFenceFailed = true;
				throw error;
			}
			renameAttempted = true;
			const published = rename.call(
				this.#authority,
				temporary,
				relative,
				captured.identity.dev,
				captured.identity.ino,
				captured.identity.size,
				captured.identity.mtimeNs,
				captured.identity.ctimeNs,
				digest,
			);
			outcome = classifyNativePublishOutcome(published, "retained_file");
			if (!outcome.ok) throw publishFailure(outcome);
			const source = managedFileIdentityFromNative(captured.identity);
			return capturePublished
				? publicationIdentity(outcome, source, expectedDigest)
				: { ...source, sha256: expectedDigest };
		} catch (error) {
			// Even a known refusal must not send a control candidate through
			// removeManaged: its quarantine can fall back to linkat on this mount.
			if (mode === "artifact-id-control") throw error;
			// A committed or unknown native outcome is evidence, not authorization to
			// probe or remove the destination. Only a validated pre-mutation result
			// may clean this operation's still-named staging object.
			if (capturePublished && renameAttempted && outcome?.mutationState !== "not_committed")
				throw new UnreceiptedPublicationError(path.basename(relative), outcome?.mutationState ?? "unknown", error);
			if (
				captured?.ok &&
				captured.identity &&
				captured.data &&
				(commitFenceFailed || (outcome && mayCleanCurrentStaging(outcome)))
			) {
				const original = captured.identity;
				const removed = this.#authority.removeManaged(
					temporary,
					original.dev,
					original.ino,
					original.size,
					original.mtimeNs,
					original.ctimeNs,
					original.sha256 ?? createHash("sha256").update(captured.data).digest("hex"),
				);
				if (!removed.ok && removed.code !== "cleanup_pending")
					throw new AggregateError(
						[error, new Error(removed.code ?? "managed_publish_reconcile_failed")],
						"managed_publish_reconcile_failed",
					);
			}
			throw error;
		}
	}

	#replaceRetained(relative: string, bytes: Uint8Array, assertBeforeCommit?: () => void): void {
		if (!this.#authority) throw new Error("Managed descendant authority is unavailable");
		this.#assertBound();
		const existing = this.#authority.readManaged(relative);
		if (!existing.ok) {
			if (existing.code !== "not_found") throw new Error(existing.code ?? "managed_replace_failed");
			this.#publishRetainedNoReplace(relative, bytes, undefined, undefined, assertBeforeCommit);
			return;
		}
		if (!existing.identity || !existing.data) throw new Error("Managed descendant identity is unavailable");
		assertBeforeCommit?.();
		const replaced = (this.#authority as RecoveryFsRoot & RetainedManagedReplacer).replaceManaged(
			relative,
			bytes,
			existing.identity.dev,
			existing.identity.ino,
			existing.identity.size,
			existing.identity.mtimeNs,
			existing.identity.ctimeNs,
			existing.identity.sha256 ?? createHash("sha256").update(existing.data).digest("hex"),
		);
		if (!replaced.ok) throw new Error(replaced.code ?? "managed_replace_failed");
	}

	/** Capture descriptor identity without copying file bytes when retained authority is available. */
	descriptorExpected(relativePath: string): SessionStorageStat | null {
		return this.#withUnindexedHardLinkRecovery(relativePath, () => this.#descriptorExpectedImpl(relativePath));
	}

	#descriptorExpectedImpl(relativePath: string): SessionStorageStat | null {
		this.#assertPathBackedReadRelative(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			const rootBefore = fs.lstatSync(this.#baseDir, { bigint: true });
			if (
				!rootBefore.isDirectory() ||
				rootBefore.isSymbolicLink() ||
				canonicalDeviceId(rootBefore.dev) !== this.#subtreeRoot.dev ||
				canonicalFileId(rootBefore.ino) !== this.#subtreeRoot.ino
			)
				throw new Error("Managed descendant root binding changed");
			let fd: number;
			try {
				fd = fs.openSync(
					resolved,
					fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
			let descriptor: SessionStorageStat;
			try {
				const opened = fs.fstatSync(fd, { bigint: true });
				const named = fs.lstatSync(resolved, { bigint: true });
				if (
					!opened.isFile() ||
					opened.nlink > 1n ||
					!named.isFile() ||
					named.isSymbolicLink() ||
					named.dev !== opened.dev ||
					named.ino !== opened.ino ||
					named.nlink !== opened.nlink
				)
					throw new Error("source_changed");
				const rootAfter = fs.lstatSync(this.#baseDir, { bigint: true });
				if (
					!rootAfter.isDirectory() ||
					rootAfter.isSymbolicLink() ||
					rootAfter.dev !== rootBefore.dev ||
					rootAfter.ino !== rootBefore.ino
				)
					throw new Error("Managed descendant root binding changed");
				this.#assertBound();
				descriptor = managedAppendReceiptFromIdentity({
					dev: canonicalDeviceId(opened.dev),
					ino: canonicalFileId(opened.ino),
					nlink: opened.nlink,
					size: Number(opened.size),
					mtimeNs: opened.mtimeNs,
					ctimeNs: opened.ctimeNs,
				}).descriptor;
			} catch (error) {
				try {
					fs.closeSync(fd);
				} catch {}
				throw error;
			}
			fs.closeSync(fd);
			return descriptor;
		}
		const stat = this.#authority.stat(this.#relative(resolved));
		if (!stat.ok) {
			if (stat.code === "not_found") return null;
			throw new Error(stat.code ?? "managed_stat_failed");
		}
		if (!stat.identity) throw new Error("managed_stat_identity_unavailable");
		return managedAppendReceiptFromIdentity(managedFileIdentityFromNative(stat.identity)).descriptor;
	}

	/** Bind one direct artifact leaf without granting authority over unrelated siblings. */
	captureArtifactDescriptor(relativePath: string): SessionStorageStat | null {
		return this.#withUnindexedHardLinkRecovery(relativePath, () => this.#captureArtifactDescriptorImpl(relativePath));
	}

	#captureArtifactDescriptorImpl(relativePath: string): SessionStorageStat | null {
		if (!relativePath || relativePath === "." || /[\\/]/.test(relativePath)) throw new Error("unsafe_artifacts");
		this.verifyRootSecurity();
		const resolved = this.#resolve(relativePath);
		const named = fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false });
		if (!named) {
			// Only initial leaf absence is a miss. Root loss and subsequent races are refusals.
			this.#assertBound();
			return null;
		}
		if (!named.isFile() || named.isSymbolicLink()) throw new Error("source_changed");
		const expected = {
			dev: canonicalDeviceId(named.dev),
			ino: canonicalFileId(named.ino),
			nlink: named.nlink,
			size: Number(named.size),
			mtimeNs: named.mtimeNs,
			ctimeNs: named.ctimeNs,
		};
		return this.#readRangeExpectedSync(relativePath, 0, 0, expected, true).stat;
	}

	/**
	 * Read one bounded range through a no-follow descriptor while binding the
	 * opened file to retained authority (when available) and the managed root
	 * before and after the read. This avoids whole-transcript capture for cold
	 * managed-session indexing without weakening pathname authority.
	 */
	readRangeExpectedSync(
		relativePath: string,
		start: number,
		length: number,
		expectedDescriptor?: Pick<SessionStorageStat, "dev" | "ino" | "nlink" | "size" | "mtimeNs" | "ctimeNs">,
	): SessionStorageRangeSnapshot {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#readRangeExpectedSync(relativePath, start, length, expectedDescriptor, false),
		);
	}

	#readRangeExpectedSync(
		relativePath: string,
		start: number,
		length: number,
		expectedDescriptor:
			| Pick<SessionStorageStat, "dev" | "ino" | "nlink" | "size" | "mtimeNs" | "ctimeNs">
			| undefined,
		verifyArtifact: boolean,
	): SessionStorageRangeSnapshot {
		if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0)
			throw new RangeError("Invalid managed range read");
		if (start > Number.MAX_SAFE_INTEGER - length) throw new RangeError("Managed range read start overflows");
		if (length > MANAGED_SESSION_READ_RANGE_MAX_BYTES)
			throw new RangeError("Managed range read exceeds the bounded maximum");
		this.#assertPathBackedReadRelative(relativePath);
		this.#assertBound();
		const rootBefore = fs.lstatSync(this.#baseDir, { bigint: true });
		if (
			!rootBefore.isDirectory() ||
			rootBefore.isSymbolicLink() ||
			canonicalDeviceId(rootBefore.dev) !== this.#subtreeRoot.dev ||
			canonicalFileId(rootBefore.ino) !== this.#subtreeRoot.ino
		)
			throw new Error("Managed descendant root binding changed");
		const resolved = this.#resolve(relativePath);
		const relative = this.#relative(resolved);
		const retained = this.#authority?.stat(relative);
		if (retained && !retained.ok) {
			if (retained.code === "not_found")
				throw Object.assign(new Error("Managed file not found"), { code: "ENOENT" });
			throw new Error(retained.code ?? "managed_stat_failed");
		}
		if (retained && !retained.identity) throw new Error("managed_stat_identity_unavailable");
		const fd = fs.openSync(
			resolved,
			fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
		);
		let snapshot: SessionStorageRangeSnapshot;
		try {
			const before = fs.fstatSync(fd, { bigint: true });
			if (!before.isFile() || before.nlink > 1n) throw new Error("source_changed");
			if (retained?.identity) {
				const expected = retained.identity;
				if (
					canonicalDeviceId(before.dev).toString() !== expected.dev ||
					canonicalFileId(before.ino).toString() !== expected.ino ||
					before.nlink.toString() !== expected.nlink ||
					before.size.toString() !== expected.size ||
					before.mtimeNs.toString() !== expected.mtimeNs ||
					before.ctimeNs.toString() !== expected.ctimeNs
				)
					throw new Error("source_changed");
			}
			if (
				expectedDescriptor &&
				(canonicalDeviceId(before.dev) !== expectedDescriptor.dev ||
					canonicalFileId(before.ino) !== expectedDescriptor.ino ||
					before.nlink !== (expectedDescriptor.nlink ?? before.nlink) ||
					Number(before.size) !== expectedDescriptor.size ||
					before.mtimeNs !== expectedDescriptor.mtimeNs ||
					before.ctimeNs !== expectedDescriptor.ctimeNs)
			)
				throw new Error("managed_range_generation_mismatch");
			if (verifyArtifact) {
				if (before.nlink !== 1n || !sameFileIdentity(before, fs.lstatSync(resolved, { bigint: true })))
					throw new Error("source_changed");
				if (process.platform === "win32") verifyExistingManagedPathSecurity(resolved, "file", before);
				else {
					const verified = validateNativeSecurityResult(
						nativeSessionStorage().verifyOwnerOnlyFdSecurity(resolved, "file", fd),
						"verify",
						"file",
					);
					if (!verified.ok) throw securityError(resolved, verified);
				}
			}
			if (Number(before.size) < start + length) throw new Error("range_not_present");
			const bytes = Buffer.alloc(length);
			let offset = 0;
			while (offset < length) {
				const count = fs.readSync(fd, bytes, offset, length - offset, start + offset);
				if (count === 0) throw new Error("range_not_present");
				offset += count;
			}
			const after = fs.fstatSync(fd, { bigint: true });
			const named = fs.lstatSync(resolved, { bigint: true });
			if (
				after.dev !== before.dev ||
				after.ino !== before.ino ||
				after.nlink !== before.nlink ||
				after.size !== before.size ||
				after.mtimeNs !== before.mtimeNs ||
				after.ctimeNs !== before.ctimeNs ||
				!named.isFile() ||
				named.isSymbolicLink() ||
				named.dev !== before.dev ||
				named.ino !== before.ino ||
				named.nlink !== before.nlink ||
				named.size !== before.size ||
				named.mtimeNs !== before.mtimeNs ||
				named.ctimeNs !== before.ctimeNs
			)
				throw new Error("source_changed");
			const rootAfter = fs.lstatSync(this.#baseDir, { bigint: true });
			if (
				!rootAfter.isDirectory() ||
				rootAfter.isSymbolicLink() ||
				rootAfter.dev !== rootBefore.dev ||
				rootAfter.ino !== rootBefore.ino
			)
				throw new Error("Managed descendant root binding changed");
			this.#assertBound();
			snapshot = {
				bytes,
				stat: {
					dev: canonicalDeviceId(after.dev),
					ino: canonicalFileId(after.ino),
					nlink: after.nlink,
					size: Number(after.size),
					mtimeNs: after.mtimeNs,
					ctimeNs: after.ctimeNs,
					mtimeMs: Number(after.mtimeNs) / 1_000_000,
					mtime: new Date(Number(after.mtimeNs) / 1_000_000),
					isFile: true,
				},
			};
		} catch (error) {
			try {
				fs.closeSync(fd);
			} catch {}
			throw error;
		}
		fs.closeSync(fd);
		return snapshot;
	}

	/** Open an identity-bound stream lease; Darwin uses exact bounded range reads per chunk. */
	openReadLease(
		relativePath: string,
		expectedDescriptor: Pick<SessionStorageStat, "dev" | "ino" | "nlink" | "size" | "mtimeNs" | "ctimeNs">,
	): ManagedSessionReadLease {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#openReadLease(relativePath, expectedDescriptor),
		);
	}

	#openReadLease(
		relativePath: string,
		expectedDescriptor: Pick<SessionStorageStat, "dev" | "ino" | "nlink" | "size" | "mtimeNs" | "ctimeNs">,
	): ManagedSessionReadLease {
		if (!Number.isSafeInteger(expectedDescriptor.size) || expectedDescriptor.size < 0)
			throw new RangeError("Invalid managed read identity size");
		this.#assertPathBackedReadRelative(relativePath);
		this.#assertBound();
		if (!this.#authority) {
			this.readRangeExpectedSync(relativePath, 0, 0, expectedDescriptor);
			let closed = false;
			return {
				readRange: (start, length) => {
					if (closed) throw new Error("closed");
					if (start + length > expectedDescriptor.size) throw new Error("range_not_present");
					return this.readRangeExpectedSync(relativePath, start, length, expectedDescriptor).bytes;
				},
				close: () => {
					if (closed) return;
					closed = true;
					this.readRangeExpectedSync(relativePath, 0, 0, expectedDescriptor);
				},
			};
		}

		const relative = this.#relative(this.#resolve(relativePath));
		const authority = this.#authority;
		const matchesExpected = (identity: RecoveryFsIdentity | undefined): boolean => {
			if (!identity) return false;
			const actual = managedFileIdentityFromNative(identity);
			return (
				actual.dev === expectedDescriptor.dev &&
				actual.ino === expectedDescriptor.ino &&
				(expectedDescriptor.nlink === undefined || actual.nlink === expectedDescriptor.nlink) &&
				actual.size === expectedDescriptor.size &&
				actual.mtimeNs === expectedDescriptor.mtimeNs &&
				actual.ctimeNs === expectedDescriptor.ctimeNs
			);
		};
		const assertCurrentBinding = (): void => {
			this.#assertBound();
			const named = authority.stat(relative);
			if (!named.ok || !matchesExpected(named.identity)) throw new Error("source_changed");
			this.#assertBound();
		};

		let file: RecoveryFsFile | undefined;
		try {
			file = authority.openFile(relative);
			const opened = file.identity();
			if (!opened.ok || !matchesExpected(opened.identity)) throw new Error("source_changed");
			assertCurrentBinding();
		} catch (error) {
			try {
				file?.close();
			} catch {
				// Preserve the identity/open failure; closing is still attempted.
			}
			throw error;
		}

		let closed = false;
		return {
			readRange: (start, length) => {
				if (closed) throw new Error("closed");
				if (
					!Number.isSafeInteger(start) ||
					start < 0 ||
					!Number.isSafeInteger(length) ||
					length < 0 ||
					start > Number.MAX_SAFE_INTEGER - length
				)
					throw new RangeError("Invalid managed range read");
				if (length > 1024 * 1024) throw new RangeError("Managed read chunk exceeds the bounded maximum");
				if (start + length > expectedDescriptor.size) throw new Error("range_not_present");
				assertCurrentBinding();
				const before = file!.identity();
				if (!before.ok || !matchesExpected(before.identity)) throw new Error("source_changed");
				const chunk = file!.readChunk(start, length);
				if (!chunk.ok || !chunk.data || !chunk.identity) throw new Error(chunk.code ?? "managed_read_failed");
				if (!matchesExpected(chunk.identity)) throw new Error("source_changed");
				if (chunk.data.byteLength !== length) throw new Error("range_not_present");
				const after = file!.identity();
				if (!after.ok || !matchesExpected(after.identity)) throw new Error("source_changed");
				assertCurrentBinding();
				return chunk.data;
			},
			close: () => {
				if (closed) return;
				closed = true;
				let failure: unknown;
				try {
					assertCurrentBinding();
				} catch (error) {
					failure = error;
				}
				let result: RecoveryFsResult | undefined;
				try {
					result = file!.close();
				} catch (error) {
					failure ??= error;
				}
				if (failure === undefined && (!result?.ok || !matchesExpected(result.identity)))
					failure = new Error(result?.code ?? "source_changed");
				if (failure === undefined) {
					try {
						assertCurrentBinding();
					} catch (error) {
						failure = error;
					}
				}
				if (failure !== undefined) throw failure;
			},
		};
	}

	/** Read an exact managed file without exposing its pathname as authority. */
	readExpected(relativePath: string): ManagedFileSnapshot | null {
		return this.#withUnindexedHardLinkRecovery(relativePath, () => this.#readExpectedImpl(relativePath));
	}

	#readExpectedImpl(relativePath: string): ManagedFileSnapshot | null {
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		const relative = this.#relative(resolved);
		if (!this.#authority) {
			try {
				this.#assertPathBackedDirectoryChain(resolved);
				const captured = captureManagedFileNoFollow(resolved);
				this.#assertBound();
				return captured;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		}
		const read = this.#authority.readManaged(relative);
		if (!read.ok) {
			if (read.code === "not_found") return null;
			throw new Error(read.code ?? "managed_read_failed");
		}
		if (!read.data || !read.identity) throw new Error("Managed descendant identity is unavailable");
		return {
			bytes: Buffer.from(read.data),
			identity: {
				dev: canonicalDeviceId(BigInt(read.identity.dev)),
				ino: canonicalFileId(BigInt(read.identity.ino)),
				nlink: BigInt(read.identity.nlink),
				size: Number(read.identity.size),
				mtimeNs: BigInt(read.identity.mtimeNs),
				ctimeNs: BigInt(read.identity.ctimeNs),
				sha256: read.identity.sha256 ?? createHash("sha256").update(read.data).digest("hex"),
			},
		};
	}

	/** Derived handles share the ancestor's recovery area even when they own their directory fd. */
	assertArtifactNamespaceOwner(): void {
		this.assertArtifactCounterSupported();
		if (!this.#authority || !this.#directRecoveryRoot) throw new Error("artifact_namespace_requires_retained_owner");
	}

	/** Require a dedicated counter root and an implementation that never falls back to an unlocked rename. */
	assertArtifactCounterSupported(): void {
		this.#assertWritable();
		this.verifyRootSecurity();
		if (
			(process.platform !== "darwin" && process.platform !== "linux") ||
			(this.#authority &&
				(this.#authorityBaseDir !== this.#baseDir ||
					typeof this.#authority.replaceManagedAtomicOwnerOnly !== "function"))
		) {
			throw new Error("artifact_id_control_atomic_replace_unavailable");
		}
	}

	#inspectArtifactCounterReceipt(
		name: string,
		destination: string,
		named: fs.BigIntStats,
		recordBytes: number,
		ignoreMissing: boolean,
	): boolean {
		const binding = replacementCleanupReceiptBinding(name);
		if (!binding) return false;
		let receipt: ManagedFileSnapshot;
		try {
			receipt = captureManagedFileNoFollowBounded(
				path.join(this.#baseDir, name),
				REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES,
			);
		} catch (error) {
			if (ignoreMissing && isEnoent(error)) return false;
			throw error;
		}
		if (
			canonicalPersistedDeviceId(receipt.identity.dev, managedStoragePlatform()) !== binding.receipt.dev ||
			receipt.identity.ino !== binding.receipt.ino
		)
			return false;
		const parsed = parseReplacementCleanupReceipt(receipt.bytes);
		if (!parsed || parsed.destination !== destination || !replacementReceiptPublisherIsVerifiedDead(receipt.bytes))
			return false;
		const publisher = replacementReceiptPublisher(receipt.bytes);
		if (!publisher || parsed.staging !== path.join(this.#baseDir, `.next-id.${publisher.attemptId}.replacement`))
			return false;
		const predecessor = parseReplacementIdentity(parsed.predecessor);
		const successor = parseReplacementIdentity(parsed.successor);
		if (
			!predecessor ||
			predecessor.dev !== binding.predecessor.dev ||
			predecessor.ino !== binding.predecessor.ino ||
			!successor ||
			successor.nlink !== 1n ||
			successor.dev !== canonicalDeviceId(named.dev, managedStoragePlatform()) ||
			successor.ino !== canonicalFileId(named.ino) ||
			successor.size !== recordBytes ||
			successor.mtimeNs !== named.mtimeNs
		)
			return false;
		const fd = fs.openSync(destination, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			if (!sameIdentity(identity(fs.fstatSync(fd, { bigint: true })), identity(named)))
				throw new Error("artifact_id_control_changed");
			secureFileDescriptor(destination, fd, "verify");
			// exactUnlinkDirect renames before unlink. Alternate two receipt-bound
			// private names so interruption at either step is itself recoverable.
			const first = `.gjc-counter-recovery-${publisher.attemptId}-0`;
			const second = `.gjc-counter-recovery-${publisher.attemptId}-1`;
			const alias = [path.basename(parsed.staging), first, second].find(name => {
				const observed = aliasesPublishedDestinationSync(this.#baseDir, name, "next-id");
				return observed && sameIdentity(identity(observed.staging), identity(named));
			});
			if (!alias) throw new Error("artifact_id_control_changed");
			this.verifyRootSecurity();
			const result = exactReaperUnlinkSync(
				path.join(this.#baseDir, alias),
				named,
				successor.sha256,
				true,
				this.#subtreeRoot,
				alias === first ? second : first,
			);
			reportNativeRemnantNames(this.#baseDir, names => this.#noteCreatedRemnantNames(names), result);
			if (!result.ok) throw new Error(result.code ?? "artifact_id_control_changed");
			fsyncDirectory(this.#baseDir);
			this.#assertBound();
			return true;
		} finally {
			fs.closeSync(fd);
		}
	}

	#prepareArtifactCounterReadFromMarkers(destination: string, named: fs.BigIntStats, recordBytes: number): boolean {
		const markerAuthority = this.#pendingWorkRoot;
		if (!markerAuthority) return false;
		const markerRoot = pendingWorkRootPath(markerAuthority);
		const rootStat = lstatMaybeSync(markerRoot);
		if (!rootStat) return false;
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw pendingWorkInvalid();
		const keyDir = pendingWorkKeyDir(markerAuthority, this.#baseDir);
		const keyStat = lstatMaybeSync(keyDir);
		if (!keyStat) return false;
		if (!keyStat.isDirectory() || keyStat.isSymbolicLink()) throw pendingWorkInvalid();
		let directory: fs.Dir;
		try {
			directory = fs.opendirSync(keyDir);
		} catch (error) {
			if (isEnoent(error)) return false;
			throw error;
		}
		try {
			let inspected = 0;
			let examined = 0;
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				if (++inspected > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
					throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
				if (!PENDING_WORK_MARKER_NAME.test(entry.name)) continue;
				let snapshot: ManagedFileSnapshot | undefined;
				try {
					snapshot = capturePendingWorkMarkerStrict(path.join(keyDir, entry.name));
				} catch {
					continue;
				}
				if (!snapshot) continue;
				let marker: PendingWorkMarkerNames;
				try {
					marker = parsePendingWorkMarker(snapshot.bytes);
				} catch {
					continue;
				}
				if (!marker.cleanupName) continue;
				if (++examined > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
					throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
				if (this.#inspectArtifactCounterReceipt(marker.cleanupName, destination, named, recordBytes, true))
					return true;
			}
		} finally {
			directory.closeSync();
		}
		return false;
	}

	/**
	 * An interrupted POSIX exchange can leave the published counter linked to
	 * its staging name. A normal single-link read cannot reach reconciliation.
	 * Only a bound receipt from a dead publisher authorizes removing that alias.
	 */
	prepareArtifactCounterRead(recordBytes: number): void {
		this.assertArtifactCounterSupported();
		// Retained atomic exchange never creates an alias of the live counter. Do not
		// interpret path-backed cleanup receipts under retained authority.
		if (this.#authority) return;
		const destination = this.#resolve("next-id");
		const named = fs.lstatSync(destination, { bigint: true, throwIfNoEntry: false });
		if (!named?.isFile() || named.nlink !== 2n || named.size !== BigInt(recordBytes)) return;
		if (this.#prepareArtifactCounterReadFromMarkers(destination, named, recordBytes)) return;
		const directory = fs.opendirSync(this.#baseDir);
		try {
			let examined = 0;
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				if (!entry.name.startsWith(".gjc-replace-cleanup-")) continue;
				if (++examined > REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT)
					throw new Error("managed_replace_cleanup_receipt_limit_exceeded");
				if (this.#inspectArtifactCounterReceipt(entry.name, destination, named, recordBytes, false)) return;
			}
		} finally {
			directory.closeSync();
		}
	}

	/** Read one complete managed file through retained authority after descriptor-size admission. */
	readExpectedBounded(
		relativePath: string,
		maxBytes: number,
		admitSize?: (size: number, descriptor: ManagedFileIdentity) => void,
	): ManagedFileSnapshot | null {
		return this.#withUnindexedHardLinkRecovery(relativePath, () =>
			this.#readExpectedBoundedImpl(relativePath, maxBytes, admitSize),
		);
	}

	#readExpectedBoundedImpl(
		relativePath: string,
		maxBytes: number,
		admitSize?: (size: number, descriptor: ManagedFileIdentity) => void,
	): ManagedFileSnapshot | null {
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid_capture_limit");
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (!this.#authority) {
			try {
				this.#assertPathBackedDirectoryChain(resolved);
				const captured = captureManagedFileNoFollowBounded(resolved, maxBytes, admitSize);
				this.#assertBound();
				return captured;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		}
		let descriptor: SessionStorageRangeSnapshot;
		try {
			descriptor = this.readRangeExpectedSync(this.#relative(resolved), 0, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		const { stat } = descriptor;
		if (stat.nlink !== 1n) throw new Error("source_changed");
		if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error("source_changed");
		if (stat.size > maxBytes) throw new Error("artifact_capacity_exceeded");
		const lease = this.openReadLease(this.#relative(resolved), stat);
		let failed = false;
		let failure: unknown;
		let snapshot: ManagedFileSnapshot | undefined;
		try {
			admitSize?.(stat.size, {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
			});
			const bytes = Buffer.alloc(stat.size);
			for (let offset = 0; offset < bytes.byteLength; ) {
				const length = Math.min(1024 * 1024, bytes.byteLength - offset);
				bytes.set(lease.readRange(offset, length), offset);
				offset += length;
			}
			snapshot = {
				bytes,
				identity: {
					dev: stat.dev,
					ino: stat.ino,
					nlink: stat.nlink,
					size: stat.size,
					mtimeNs: stat.mtimeNs,
					ctimeNs: stat.ctimeNs,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
			};
		} catch (error) {
			failed = true;
			failure = error;
		}
		try {
			lease.close();
		} catch (error) {
			if (!failed) {
				failed = true;
				failure = error;
			}
		}
		if (failed) throw failure;
		if (!snapshot) throw new Error("Managed descendant snapshot is unavailable");
		return snapshot;
	}

	/** Remove an exact captured file without reopening its pathname as authority. */
	removeExpected(relativePath: string, expected: ManagedFileSnapshot, kind?: "staged-transcript"): void {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		if (!this.#authority) {
			removePublishedFileExpected(
				this.#resolve(relativePath),
				expected.identity,
				kind === "staged-transcript" ? this.#profileAgentDir : undefined,
			);
			this.#assertBound();
			return;
		}
		const removed = (this.#authority as RecoveryFsRoot & RetainedManagedReplacer).removeManaged(
			this.#relative(this.#resolve(relativePath)),
			expected.identity.dev.toString(),
			expected.identity.ino.toString(),
			expected.identity.size.toString(),
			expected.identity.mtimeNs.toString(),
			expected.identity.ctimeNs.toString(),
			expected.identity.sha256,
		);
		if (!removed.ok && !(removed.code === "cleanup_pending" && removed.recoveryPath !== undefined))
			throw new Error(removed.code ?? "managed_remove_failed");
		this.#assertBound();
	}

	/** Remove one exact file without allocating its contents. */
	removeIfExistsDescriptor(relativePath: string): boolean {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		let named: fs.BigIntStats;
		try {
			named = fs.lstatSync(resolved, { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		if (!named.isFile() || named.isSymbolicLink()) throw new Error("managed_remove_failed");
		let identity: ManagedFileSnapshot["identity"];
		try {
			identity = captureManagedFileIdentityStreamingNoFollow(resolved);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		this.#assertBound();
		this.removeExpected(relativePath, { bytes: Buffer.alloc(0), identity });
		return true;
	}
	/** Read and remove one managed descendant through retained authority. */
	async consume(relativePath: string): Promise<Uint8Array | null> {
		return this.#withUnindexedHardLinkRecoveryAsync(relativePath, () => this.#consumeImpl(relativePath));
	}

	async #consumeImpl(relativePath: string): Promise<Uint8Array | null> {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		if (this.#authority) {
			const relative = this.#relative(resolved);
			const existing = this.#authority.readManaged(relative);
			if (!existing.ok) {
				if (existing.code === "not_found") return null;
				throw new Error(existing.code ?? "managed_read_failed");
			}
			if (!existing.identity || !existing.data) throw new Error("Managed descendant identity is unavailable");
			const removed = (this.#authority as RecoveryFsRoot & RetainedManagedReplacer).removeManaged(
				relative,
				existing.identity.dev,
				existing.identity.ino,
				existing.identity.size,
				existing.identity.mtimeNs,
				existing.identity.ctimeNs,
				existing.identity.sha256 ?? createHash("sha256").update(existing.data).digest("hex"),
			);
			if (!removed.ok && !(removed.code === "cleanup_pending" && removed.recoveryPath !== undefined))
				throw new Error(removed.code ?? "managed_consume_failed");
			this.#assertBound();
			return existing.data;
		}
		let snapshot: ManagedFileSnapshot;
		try {
			snapshot = captureManagedFileNoFollow(resolved);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		await unlinkManagedFileVerified(resolved, snapshot.identity);
		this.#assertBound();
		return snapshot.bytes;
	}

	/** Remove one managed descendant through retained authority when it exists. */
	async remove(relativePath: string): Promise<void> {
		this.#beforeMutation(relativePath);
		await this.consume(relativePath);
	}

	/** Capture a complete descendant tree through this retained root. */
	captureTree(relativePath: string): NativeDirectoryTreeSnapshot {
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		try {
			fs.lstatSync(resolved);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("not_found");
			throw error;
		}
		validateManagedArtifactTree(resolved);
		const relative = this.#relative(this.#resolve(relativePath));
		if (this.#authority) {
			const captured = this.#authority.snapshotManagedTree(relative);
			if (!captured.ok || !captured.snapshot)
				throw new Error(
					captured.code === "not_found" ? "artifact_source_changed" : (captured.code ?? "unsafe_artifacts"),
				);
			return captured.snapshot;
		}
		const captured = nativeSessionStorage().snapshotDirectoryTree(this.#resolve(relativePath));
		if (!captured.ok || !captured.snapshot)
			throw new Error(
				captured.code === "not_found" ? "artifact_source_changed" : (captured.code ?? "unsafe_artifacts"),
			);
		return captured.snapshot;
	}

	/** Copy an exact captured tree into an absent managed destination. */
	async importTree(
		sourceRelativePath: string,
		destinationRelativePath: string,
		snapshot: NativeDirectoryTreeSnapshot,
	): Promise<void> {
		this.#beforeMutation(destinationRelativePath);
		const actual = this.captureTree(sourceRelativePath);
		if (JSON.stringify(actual) !== JSON.stringify(snapshot)) throw new Error("artifact_source_changed");
		this.ensureDirectory(destinationRelativePath);
		for (const entry of snapshot.entries) {
			if (entry.relativePath === "") continue;
			const target = path.posix.join(destinationRelativePath.replaceAll(path.sep, "/"), entry.relativePath);
			if (entry.kind === "directory") this.ensureDirectory(target);
			else {
				if (!this.#authority) throw new Error("managed_storage_unsupported");
				const read = this.#authority.readManaged(
					this.#relative(
						this.#resolve(path.posix.join(sourceRelativePath.replaceAll(path.sep, "/"), entry.relativePath)),
					),
				);
				if (
					!read.ok ||
					!read.data ||
					!read.identity ||
					read.identity.dev !== entry.dev ||
					read.identity.ino !== entry.ino ||
					read.identity.size !== entry.size ||
					read.identity.mtimeNs !== entry.mtimeNs ||
					createHash("sha256").update(read.data).digest("hex") !== entry.sha256
				)
					throw new Error("artifact_source_changed");
				await this.publishNoReplace(target, read.data);
			}
		}
		const imported = this.captureTree(destinationRelativePath);
		const comparable = (tree: NativeDirectoryTreeSnapshot) =>
			tree.entries.map(entry => ({
				relativePath: entry.relativePath,
				kind: entry.kind,
				size: entry.size,
				sha256: entry.sha256,
			}));
		if (JSON.stringify(comparable(imported)) !== JSON.stringify(comparable(snapshot)))
			throw new Error("artifact_destination_mismatch");
		this.fsyncTree();
	}

	/** Attempt issuance must not use the general tree mover's replaceable directory placeholder. */
	async moveTreeAtomicNoReplaceAsync(
		sourceRelativePath: string,
		destinationRelativePath: string,
		expected: NativeDirectoryTreeSnapshot,
	): Promise<NativeDirectoryTreeSnapshot> {
		this.#beforeMutation(destinationRelativePath);
		this.#assertBound();
		const source = this.#resolve(sourceRelativePath);
		const destination = this.#resolve(destinationRelativePath);
		const authority = this.#authority;
		if (authority && typeof authority.renameManagedTreeAtomicNoReplace !== "function") {
			throw new ManagedTreeMoveOutcomeError("artifact_staging_requires_atomic_directory_rename", true);
		}
		const moved = authority
			? authority.renameManagedTreeAtomicNoReplace(this.#relative(source), this.#relative(destination), expected)
			: await nativeSessionStorage().renameNoReplacePathAsync(source, destination);
		const outcome = classifyNativePublishOutcome(moved, authority ? "retained_tree" : "direct_rename");
		if (renameFlagsUnsupported(outcome) && outcome.code === outcome.reason) {
			throw new ManagedTreeMoveOutcomeError("artifact_staging_requires_atomic_directory_rename", true);
		}
		return this.#finishTreeMove(destinationRelativePath, expected, outcome);
	}

	moveTreeNoReplace(
		sourceRelativePath: string,
		destinationRelativePath: string,
		expected: NativeDirectoryTreeSnapshot,
	): NativeDirectoryTreeSnapshot {
		this.#beforeMutation(destinationRelativePath);
		this.#assertBound();
		const moved = this.#authority
			? this.#authority.renameManagedTreeNoReplace(
					this.#relative(this.#resolve(sourceRelativePath)),
					this.#relative(this.#resolve(destinationRelativePath)),
					expected,
				)
			: nativeSessionStorage().renameNoReplacePath(
					this.#resolve(sourceRelativePath),
					this.#resolve(destinationRelativePath),
				);
		const outcome = classifyNativePublishOutcome(moved, this.#authority ? "retained_tree" : "direct_rename");
		return this.#finishTreeMove(destinationRelativePath, expected, outcome);
	}

	#finishTreeMove(
		destinationRelativePath: string,
		expected: NativeDirectoryTreeSnapshot,
		outcome: NativePublishOutcome,
	): NativeDirectoryTreeSnapshot {
		if (!outcome.ok)
			throw new ManagedTreeMoveOutcomeError(publishFailure(outcome).message, mayCleanCurrentStaging(outcome));
		const movedSnapshot = this.#authority
			? this.#authority.snapshotManagedTree(this.#relative(this.#resolve(destinationRelativePath)))
			: nativeSessionStorage().snapshotDirectoryTree(this.#resolve(destinationRelativePath));
		if (
			!movedSnapshot.ok ||
			!movedSnapshot.snapshot ||
			!sameDirectoryTreeSnapshotAfterRename(movedSnapshot.snapshot, expected)
		)
			throw new ManagedTreeMoveOutcomeError("artifact_destination_mismatch", false);
		if (!this.#authority) fsyncDirectory(this.#baseDir);

		this.#assertBound();
		return movedSnapshot.snapshot;
	}

	/** Move one exact managed regular file to an absent destination through retained authority. */
	moveFileNoReplace(
		sourceRelativePath: string,
		destinationRelativePath: string,
		expected: ManagedFileSnapshot,
		options?: {
			/** Subtree store bound to the source's directory; keeps the verification read basename-scoped when this store lacks retained authority. */
			sourceStore: ManagedSessionDescendantStore;
			sourceStoreRelativePath: string;
		},
	): Promise<ManagedFileSnapshot> {
		this.#assertWritable();
		this.#assertBound();
		const sourceResolved = this.#resolve(sourceRelativePath);
		const destinationResolved = this.#resolve(destinationRelativePath);
		if (
			options &&
			path.resolve(options.sourceStore.#resolve(options.sourceStoreRelativePath)) !== path.resolve(sourceResolved)
		)
			throw new ManagedTreeMoveOutcomeError("artifact_source_changed", false);
		const source = options
			? options.sourceStore.readExpected(options.sourceStoreRelativePath)
			: this.readExpected(sourceRelativePath);
		if (
			!source ||
			!sameIdentity(source.identity, expected.identity) ||
			source.identity.sha256 !== expected.identity.sha256 ||
			!source.bytes.equals(expected.bytes)
		)
			throw new ManagedTreeMoveOutcomeError("artifact_source_changed", false);

		return this.#moveVerifiedFile(sourceResolved, destinationResolved, destinationRelativePath, expected);
	}

	async #moveVerifiedFile(
		sourceResolved: string,
		destinationResolved: string,
		destinationRelativePath: string,
		expected: ManagedFileSnapshot,
	): Promise<ManagedFileSnapshot> {
		const moved = this.#authority
			? await this.#authority.renameManagedFileNoReplaceAsync(
					this.#relative(sourceResolved),
					this.#relative(destinationResolved),
					expected.identity.dev.toString(),
					expected.identity.ino.toString(),
					expected.identity.size.toString(),
					expected.identity.mtimeNs.toString(),
					expected.identity.ctimeNs.toString(),
					expected.identity.sha256,
				)
			: await nativeSessionStorage().renameNoReplacePathAsync(sourceResolved, destinationResolved, true, {
					...expected.identity,
					size: BigInt(expected.identity.size),
				});
		const outcome = classifyNativePublishOutcome(moved, this.#authority ? "retained_file" : "direct_rename");
		if (!outcome.ok)
			throw new ManagedTreeMoveOutcomeError(publishFailure(outcome).message, mayCleanCurrentStaging(outcome));

		const terminal = publicationIdentity(outcome, expected.identity, expected.identity.sha256);
		const movedSnapshot = this.readExpected(destinationRelativePath);
		if (
			!movedSnapshot ||
			!sameIdentity(movedSnapshot.identity, terminal) ||
			movedSnapshot.identity.sha256 !== expected.identity.sha256 ||
			!movedSnapshot.bytes.equals(expected.bytes)
		)
			throw new ManagedTreeMoveOutcomeError("artifact_destination_mismatch", false);
		if (!this.#authority) {
			try {
				fsyncDirectory(path.dirname(sourceResolved));
				if (path.dirname(sourceResolved) !== path.dirname(destinationResolved))
					fsyncDirectory(path.dirname(destinationResolved));
			} catch {
				throw new ManagedTreeMoveOutcomeError("managed_publish_fsync_failed", false);
			}
		}
		this.#assertBound();
		return { identity: terminal, bytes: expected.bytes };
	}

	removeTreeExpected(relativePath: string, expected: NativeDirectoryTreeSnapshot): void {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const targetPath = this.#resolve(relativePath);
		let outcome: ManagedTreeRemovalOutcome;
		try {
			outcome = this.#authority
				? { route: "retained", result: this.#authority.removeManagedTree(this.#relative(targetPath), expected) }
				: { route: "exact", result: nativeSessionStorage().exactRemoveDirectoryTree(targetPath, expected) };
		} catch (cause) {
			throw new ManagedTreeRemovalError(targetPath, expected, "native_threw", undefined, undefined, cause);
		}
		try {
			ManagedTreeRemovalTestHooks.afterNativeRemoval?.(targetPath, outcome);
			this.#assertBound();
		} catch (cause) {
			throw new ManagedTreeRemovalError(targetPath, expected, "post_effect_authority_check", outcome, cause, cause);
		}
		if (!outcome.result.ok) throw new ManagedTreeRemovalError(targetPath, expected, "native_returned", outcome);
	}

	/** Remove one exact managed tree through the parent-identity-bound native protocol. */
	removeTreeExpectedWithParentIdentity(
		relativePath: string,
		expected: NativeDirectoryTreeSnapshot,
		parentIdentity: { dev: bigint; ino: bigint },
	): NativeExactUnlinkResult {
		this.#beforeMutation(relativePath);
		this.#assertBound();
		const resolved = this.#resolve(relativePath);
		const parentPath = path.dirname(resolved);
		const parentRelative = path.relative(this.#baseDir, parentPath);
		if (path.isAbsolute(parentRelative) || parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`))
			throw new Error("managed_remove_parent_outside_store");
		const currentParent = this.captureDirectoryIdentity(parentRelative);
		if (
			currentParent.dev !== canonicalDeviceId(parentIdentity.dev).toString() ||
			currentParent.ino !== canonicalFileId(parentIdentity.ino).toString()
		)
			throw new Error("managed_remove_parent_identity_mismatch");
		let removed: NativeExactUnlinkResult;
		try {
			removed = nativeSessionStorage().exactRemoveDirectoryTree(resolved, expected, {
				dev: BigInt(currentParent.dev),
				ino: BigInt(currentParent.ino),
			});
		} catch (cause) {
			throw new ManagedTreeRemovalError(resolved, expected, "native_threw", undefined, undefined, cause);
		}
		const outcome: ManagedTreeRemovalOutcome = { route: "exact", result: removed };
		try {
			ManagedTreeRemovalTestHooks.afterNativeRemoval?.(resolved, outcome);
			this.#assertBound();
		} catch (cause) {
			throw new ManagedTreeRemovalError(resolved, expected, "post_effect_authority_check", outcome, cause, cause);
		}
		return removed;
	}

	fsyncTree(): NativeDirectoryTreeSnapshot {
		this.#beforeMutation();
		this.#assertBound();
		if (!this.#authority) return fsyncManagedArtifactTree(this.#baseDir);
		const baseRelative = this.#relative(this.#baseDir);
		const before = this.#authority.snapshotManagedTree(baseRelative);
		if (!before.ok || !before.snapshot) throw new Error(before.code ?? "unsafe_artifacts");
		const entries = [...before.snapshot.entries].sort((left, right) => {
			const leftDirectory = left.kind === "directory";
			const rightDirectory = right.kind === "directory";
			if (leftDirectory !== rightDirectory) return leftDirectory ? 1 : -1;
			return right.relativePath.split("/").length - left.relativePath.split("/").length;
		});
		for (const entry of entries) {
			const retainedPath = entry.relativePath ? path.posix.join(baseRelative, entry.relativePath) : baseRelative;
			const synced = this.#authority.fsyncExpected(
				retainedPath,
				entry.kind === "directory",
				entry.dev,
				entry.ino,
				entry.size,
				entry.mtimeNs,
				entry.sha256,
			);
			if (!synced.ok) throw new Error(synced.code ?? "fsync_failed");
		}
		const after = this.#authority.snapshotManagedTree(baseRelative);
		if (!after.ok || !after.snapshot || JSON.stringify(after.snapshot) !== JSON.stringify(before.snapshot)) {
			throw new Error("artifact_tree_changed_during_fsync");
		}
		this.#assertBound();
		return after.snapshot;
	}

	#resolve(relativePath: string): string {
		if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
			throw new Error("Managed descendant path escapes retained store");
		}
		const resolved = path.resolve(this.#baseDir, relativePath);
		if (resolved !== this.#baseDir && !resolved.startsWith(`${this.#baseDir}${path.sep}`)) {
			throw new Error("Managed descendant path escapes retained store");
		}
		assertManagedDirectoryRoot(this.#root);
		return resolved;
	}
}

function secureFileDescriptor(
	pathname: string,
	fd: number,
	operation: "apply" | "verify",
	allowLinuxIdentityFallback = false,
): void {
	if (process.platform !== "linux" && process.platform !== "darwin") {
		if (operation === "apply") secure(pathname, "file");
		else {
			const verified = validateNativeSecurityResult(
				nativeSessionStorage().verifyOwnerOnlyPathSecurity(pathname, "file"),
				"verify",
				"file",
			);
			if (!verified.ok) throw securityError(pathname, verified);
		}
		return;
	}
	const result = validateNativeSecurityResult(
		operation === "apply"
			? nativeSessionStorage().applyOwnerOnlyFdSecurity(pathname, "file", fd)
			: nativeSessionStorage().verifyOwnerOnlyFdSecurity(pathname, "file", fd),
		operation,
		"file",
	);
	if (
		result.ok ||
		operation !== "verify" ||
		!allowLinuxIdentityFallback ||
		process.platform !== "linux" ||
		result.code !== "identity_mismatch"
	) {
		if (!result.ok) throw securityError(pathname, result);
		return;
	}

	// Some Linux filesystems can report a transient descriptor/path identity mismatch
	// after a long-lived descriptor has survived repeated metadata updates. Only the
	// lock-release path opts into this recovery, and only after both the descriptor
	// and pathname identities agree before and after a native pathname verification.
	const identityFailure: NativeSecurity = { ok: false, code: "identity_mismatch" };
	const before = fs.fstatSync(fd, { bigint: true });
	const named = fs.lstatSync(pathname, { bigint: true });
	if (!named.isFile() || named.isSymbolicLink() || !sameFileIdentity(before, named))
		throw securityError(pathname, identityFailure);
	const verified = validateNativeSecurityResult(
		nativeSessionStorage().verifyOwnerOnlyPathSecurity(pathname, "file"),
		"verify",
		"file",
	);
	if (!verified.ok) throw securityError(pathname, verified);
	const after = fs.fstatSync(fd, { bigint: true });
	const current = fs.lstatSync(pathname, { bigint: true });
	if (!current.isFile() || current.isSymbolicLink() || !sameFileIdentity(after, current))
		throw securityError(pathname, identityFailure);
}

function assertSafeDirectory(pathname: string): void {
	const stat = fs.lstatSync(pathname);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe managed directory: ${pathname}`);
}

export function shouldFsyncManagedDirectory(platform: NodeJS.Platform = process.platform): boolean {
	return platform !== "win32";
}

function fsyncDirectory(pathname: string): void {
	if (!shouldFsyncManagedDirectory()) return;
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Async twin of {@link fsyncDirectory} for the off-loop publication path. */
async function fsyncDirectoryAsync(pathname: string): Promise<void> {
	if (!shouldFsyncManagedDirectory()) return;
	const handle = await fsp.open(pathname, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

function bootId(): string | undefined {
	try {
		return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	} catch {
		return undefined;
	}
}

function sameReplacementIdentity(
	left: ManagedFileSnapshot["identity"],
	right: ManagedFileSnapshot["identity"],
): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.sha256 === right.sha256
	);
}

export function parseManagedLockRecord(bytes: Uint8Array): LockRecord | undefined {
	try {
		const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
		if (!value || typeof value !== "object") return undefined;
		const record = value as Partial<LockRecord>;
		return typeof record.attemptId === "string" &&
			typeof record.pid === "number" &&
			typeof record.processStartId === "string" &&
			typeof record.leaseExpiresAt === "number" &&
			typeof record.heartbeatAt === "number" &&
			typeof record.createdAt === "number" &&
			(record.released === undefined || typeof record.released === "boolean")
			? (record as LockRecord)
			: undefined;
	} catch {
		return undefined;
	}
}

function parseLock(pathname: string): LockRecord | undefined {
	try {
		const stat = fs.lstatSync(pathname);
		if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
		return parseManagedLockRecord(fs.readFileSync(pathname));
	} catch {
		return undefined;
	}
}

function captureLock(pathname: string): { record: LockRecord; snapshot: ManagedFileSnapshot } | undefined {
	try {
		const snapshot = captureManagedFileNoFollow(pathname);
		const record = parseManagedLockRecord(snapshot.bytes);
		return record ? { record, snapshot } : undefined;
	} catch {
		return undefined;
	}
}

function ownerDefinitelyGone(record: LockRecord): boolean {
	if (record.bootId && bootId() && record.bootId !== bootId()) return true;
	try {
		process.kill(record.pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function writeLockDescriptor(fd: number, record: LockRecord): void {
	const encoded = Buffer.from(`${JSON.stringify(record)}\n`);
	let offset = 0;
	while (offset < encoded.byteLength) {
		const written = fs.writeSync(fd, encoded, offset, encoded.byteLength - offset, offset);
		if (written <= 0) throw new Error("durability_failed");
		offset += written;
	}
	fs.ftruncateSync(fd, encoded.byteLength);
	fs.fsyncSync(fd);
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function openVerifiedLockReleaseDescriptor(pathname: string, expected: fs.BigIntStats): number {
	const identityFailure: NativeSecurity = { ok: false, code: "identity_mismatch" };
	const namedBefore = fs.lstatSync(pathname, { bigint: true });
	if (!namedBefore.isFile() || namedBefore.isSymbolicLink() || !sameFileIdentity(expected, namedBefore))
		throw securityError(pathname, identityFailure);

	const replacementFd = fs.openSync(
		pathname,
		fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
	try {
		const openedBefore = fs.fstatSync(replacementFd, { bigint: true });
		if (!sameFileIdentity(expected, openedBefore) || !sameFileIdentity(namedBefore, openedBefore))
			throw securityError(pathname, identityFailure);
		secureFileDescriptor(pathname, replacementFd, "verify");
		const openedAfter = fs.fstatSync(replacementFd, { bigint: true });
		const namedAfter = fs.lstatSync(pathname, { bigint: true });
		if (
			!namedAfter.isFile() ||
			namedAfter.isSymbolicLink() ||
			!sameFileIdentity(expected, openedAfter) ||
			!sameFileIdentity(openedAfter, namedAfter)
		)
			throw securityError(pathname, identityFailure);
		return replacementFd;
	} catch (error) {
		fs.closeSync(replacementFd);
		throw error;
	}
}

/** Create a managed directory and fail closed unless its owner-only mode/ACL verifies. */
export function ensureManagedDirectory(
	pathname: string,
	root?: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
): void {
	if (!root) {
		let existed = false;
		try {
			const named = fs.lstatSync(pathname);
			existed = true;
			if (!named.isDirectory() || named.isSymbolicLink()) throw new Error(`Unsafe managed directory: ${pathname}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		fs.mkdirSync(pathname, { recursive: true, mode: 0o700 });
		assertSafeDirectory(pathname);
		if (existed && windowsExistingVerifyFirst(policy)) secureExistingManagedDirectory(pathname, "directory");
		else secure(pathname, "directory");
		return;
	}
	ensureManagedRoot(root);
	const components = managedRelativePath(root, pathname);
	if (components.length === 0) {
		if (windowsExistingVerifyFirst(policy)) secureExistingManagedDirectory(root.canonicalPath, "directory");
		return;
	}
	let current = root.canonicalPath;
	if (windowsExistingVerifyFirst(policy)) secureExistingManagedDirectory(current, "directory");
	else secure(current, "directory");
	for (const component of components) {
		// Re-inspect the captured root or already-secured descendant before every
		// descent; a replaced component cannot grant authority to the next one.
		if (current === root.canonicalPath) assertManagedDirectoryRoot(root);
		else assertSafeDirectory(current);
		current = path.join(current, component);
		const created = ensureDirectoryComponent(current);
		secureManagedDirectory(current, created, policy);
	}
}

function captureManagedFileIdentityStreamingNoFollow(
	pathname: string,
	expectedSize?: number,
): ManagedFileSnapshot["identity"] {
	const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink > 1) throw new Error("source_changed");
		if (expectedSize !== undefined && before.size !== BigInt(expectedSize)) throw new Error("source_changed");
		const hash = createHash("sha256");
		let remaining = expectedSize ?? Infinity;
		const chunk = Buffer.alloc(Math.min(64 * 1024, remaining + 1));
		for (;;) {
			const count = fs.readSync(fd, chunk, 0, Math.min(chunk.byteLength, remaining + 1), null);
			if (count === 0) break;
			if (count > remaining) throw new Error("source_changed");
			remaining -= count;
			hash.update(chunk.subarray(0, count));
		}
		if (expectedSize !== undefined && remaining !== 0) throw new Error("source_changed");
		const after = fs.fstatSync(fd, { bigint: true });
		if (!sameIdentity(identity(before), identity(after))) throw new Error("source_changed");
		const named = fs.lstatSync(pathname, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || !sameIdentity(identity(before), identity(named)))
			throw new Error("source_changed");
		return identity(before, hash.digest("hex"));
	} finally {
		fs.closeSync(fd);
	}
}

/** Only the terminal native generation can authorize a later rollback. */
export function publicationIdentity(
	outcome: NativePublishOutcome,
	staged: ManagedFileIdentity,
	digest: string,
): ManagedFileSnapshot["identity"] {
	const terminal = outcome.identity;
	if (terminal?.nlink !== "1") throw new Error("managed_publish_identity_unavailable");
	const final = managedFileIdentityFromNative({ ...terminal, nlink: terminal.nlink });
	if (
		final.dev !== staged.dev ||
		final.ino !== staged.ino ||
		final.size !== staged.size ||
		final.mtimeNs !== staged.mtimeNs ||
		(final.sha256 !== undefined && final.sha256 !== digest)
	)
		throw new Error("managed_publish_identity_mismatch");
	return { ...final, sha256: digest };
}
// Only a profile-issued intent can authorize cleanup after a process dies. Never
// infer ownership from a session-local quarantine name, even inside .staging.
function transcriptJournal(profile: string, create: boolean): string | undefined {
	if (process.platform !== "linux" && process.platform !== "darwin") return;
	const directory = path.join(profile, "transcript-retirements");
	if (!create && !fs.lstatSync(directory, { throwIfNoEntry: false })) return;
	if (create) {
		const missing: string[] = [];
		let probe = path.resolve(profile);
		while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
			missing.push(probe);
			const parent = path.dirname(probe);
			if (parent === probe) break;
			probe = parent;
		}
		fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
		// Persist every newly created profile directory entry before trusting the
		// journal directory created inside it.
		for (const created of missing.reverse()) fsyncDirectory(path.dirname(created));
	}
	const root = managedDirectoryRoot(profile);
	const journal = path.join(root.canonicalPath, "transcript-retirements");
	if (create) {
		ensureDirectoryComponent(journal);
		fsyncDirectory(root.canonicalPath);
	} else assertSafeDirectory(journal);
	assertManagedDirectoryRoot(root);
	return journal;
}

export function recoverStagedTranscriptRetirements(profile: string, parent: string): void {
	let journal: string | undefined;
	try {
		journal = transcriptJournal(profile, false);
	} catch (error) {
		// A conflicting profile entry is not an intent and must not block a
		// retained session. Actual withdrawal still requires a secure journal.
		logger.warn("Cannot inspect staged transcript retirements", {
			code: (error as NodeJS.ErrnoException).code ?? "unsafe_transcript_journal",
		});
		return;
	}
	if (!journal) return;
	try {
		fs.lstatSync(parent);
	} catch (error) {
		if (isEnoent(error)) return;
		logger.warn("Cannot inspect staged transcript retirement parent", {
			code: (error as NodeJS.ErrnoException).code ?? "unsafe_transcript_parent",
		});
		return;
	}
	const result = nativeSessionStorage().recoverTranscriptRetirements(parent, journal);
	// An incomplete intent cannot authorize any deletion. Preserve it, but don't
	// let an interrupted write disable unrelated attempts in the same parent.
	if (!result.ok) logger.warn("Staged transcript retirement remains pending", { code: result.code });
}

export function removePublishedFileExpected(
	pathname: string,
	expected: ManagedFileSnapshot["identity"],
	transcriptProfile?: string,
): void {
	const parent = fs.statSync(path.dirname(pathname), { bigint: true });
	const named = fs.lstatSync(pathname, { bigint: true });
	if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || !sameIdentity(identity(named), expected))
		throw new Error("source_changed");
	// Both native removal paths check the digest; do not rehash the whole file here.
	const request: NativeExactFileIdentity = {
		retirePublication: true,
		dev: expected.dev,
		ino: expected.ino,
		nlink: expected.nlink,
		size: BigInt(expected.size),
		mtimeNs: expected.mtimeNs,
		ctimeNs: expected.ctimeNs,
		sha256: expected.sha256,
		parentDev: canonicalDeviceId(parent.dev),
		parentIno: canonicalFileId(parent.ino),
		quarantineName: `.gjc-remove-${process.pid}-${randomUUID()}`,
	};
	const journal = transcriptProfile === undefined ? undefined : transcriptJournal(transcriptProfile, true);
	const removed = journal
		? nativeSessionStorage().retireTranscript(pathname, request, journal)
		: nativeSessionStorage().exactUnlink(pathname, request);
	if (
		!removed.ok &&
		!(
			removed.code === "cleanup_pending" &&
			(removed.detachedPath ??
				removed.retainedSuccessorPath ??
				removed.retainedPlaceholderPath ??
				removed.retainedUnknownPath) !== undefined
		)
	)
		throw new Error(removed.code ?? "managed_remove_failed");
}

function linkedPublicationExpectation(
	parent: ManagedDirectoryRoot,
	staged: fs.BigIntStats,
	sha256: string,
): NativeExactFileIdentity {
	return {
		dev: canonicalFileId(staged.dev),
		ino: canonicalFileId(staged.ino),
		nlink: staged.nlink,
		size: staged.size,
		mtimeNs: staged.mtimeNs,
		ctimeNs: staged.ctimeNs,
		parentDev: parent.dev,
		parentIno: parent.ino,
		sha256,
		quarantineName: `.gjc-remove-${process.pid}-${randomUUID()}`,
	};
}

/** Atomically publishes bytes without replacing an existing destination. */
export async function publishManagedFileNoReplace(
	destination: string,
	bytes: Uint8Array,
	assertOwned?: () => void,
	root?: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
	onPublished?: (identity: ManagedFileSnapshot["identity"]) => void,
): Promise<void> {
	if (bytes.byteLength > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("content_too_large");
	const parent = path.dirname(destination);
	ensureManagedDirectory(parent, root, policy);
	const staging = path.join(parent, `.${path.basename(destination)}.${randomUUID()}.staging`);
	const receiptParent = managedDirectoryRoot(parent);
	let expectedDigest = onPublished ? createHash("sha256").update(bytes).digest("hex") : undefined;
	let handle: fsp.FileHandle | undefined;
	let stagingIdentity: fs.BigIntStats | undefined;
	let failure: unknown;
	let outcome: NativePublishOutcome | undefined;
	let renameAttempted = false;
	let receiptDelivered = false;

	try {
		assertOwned?.();
		// The whole staging + publication chain is awaited off the resident event
		// loop: FileHandle operations run on the libuv pool and the no-replace
		// namespace publication crosses the async native boundary. A rename that
		// stalls in the kernel — e.g. into an oversized APFS directory namespace,
		// issue #4394 — blocks one pool thread instead of freezing the process:
		// await timeouts, sibling subagents, and watchdogs keep running, and a
		// hung publication degrades to one unresolved receipt.
		handle = await fsp.open(
			staging,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
			0o600,
		);
		try {
			assertOwned?.();
			assertManagedDirectoryRoot(receiptParent);
		} catch (error) {
			const cleanup = nativeSessionStorage().exactUnlinkOpenFile(
				staging,
				handle.fd,
				`.gjc-remove-${process.pid}-${randomUUID()}`,
			);
			if (!cleanup.ok && cleanup.code !== "not_found")
				throw new AggregateError([error, cleanup], "Staging root changed and empty file cleanup failed");
			throw error;
		}
		secureFileDescriptor(staging, handle.fd, "apply");
		let offset = 0;
		while (offset < bytes.byteLength) {
			const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
			if (bytesWritten <= 0) throw new Error("managed_publish_failed");
			offset += bytesWritten;
		}
		await handle.sync();
		secureFileDescriptor(staging, handle.fd, "verify");
		stagingIdentity = await handle.stat({ bigint: true });
		if (onPublished && process.platform === "win32") {
			// FILE_SHARE_READ excludes the writer. POSIX keeps its descriptor for security verification.
			await handle.close();
			handle = undefined;
		}
		assertOwned?.();
		if (root) assertManagedDirectoryRoot(root);
		assertManagedDirectoryRoot(receiptParent);

		renameAttempted = true;
		outcome = classifyNativePublishOutcome(
			await nativeSessionStorage().renameNoReplacePathAsync(
				staging,
				destination,
				!!onPublished,
				expectedDigest ? { ...identity(stagingIdentity, expectedDigest), size: stagingIdentity.size } : undefined,
			),
		);
		if (renameFlagsUnsupported(outcome)) {
			expectedDigest ??= createHash("sha256").update(bytes).digest("hex");
			// not_found also maps to invalid_request, but is not an unsupported flag.
			if (outcome.code !== outcome.reason) throw publishFailure(outcome);
			// NFS can retain a silly-rename alias if any staging fd is still open.
			// Only native code sees the terminal ctime after removing that alias.
			if (handle) {
				await handle.close();
				handle = undefined;
			}
			assertOwned?.();
			if (root) assertManagedDirectoryRoot(root);
			assertManagedDirectoryRoot(receiptParent);
			// A rejected second call must never inherit the first call's non-commit proof.
			outcome = undefined;
			outcome = classifyNativePublishOutcome(
				await nativeSessionStorage().publishLinkedFileNoReplaceAsync(
					staging,
					destination,
					linkedPublicationExpectation(receiptParent, stagingIdentity, expectedDigest),
				),
			);
			if (outcome.ok && (outcome.primitive !== "linkat_noreplace" || outcome.identity?.sha256 !== expectedDigest))
				throw new Error("managed_publish_identity_unavailable");
		}

		if (!outcome.ok) throw publishFailure(outcome);

		// Record only the native terminal generation, before even the name recheck can fail.
		const receipt = expectedDigest
			? publicationIdentity(outcome, identity(stagingIdentity), expectedDigest)
			: undefined;
		if (receipt && onPublished) {
			onPublished(receipt);
			receiptDelivered = true;
		}
		const named = await fsp.lstat(destination, { bigint: true });
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			named.dev !== stagingIdentity.dev ||
			named.ino !== stagingIdentity.ino
		) {
			throw new Error("destination_identity_changed");
		}
		if (receipt && !sameIdentity(receipt, identity(named))) throw new Error("managed_publish_identity_mismatch");
		if (handle) {
			secureFileDescriptor(destination, handle.fd, "verify");
			await handle.close();
			handle = undefined;
		} else if (onPublished && process.platform === "win32") {
			verifyExistingManagedPathSecurity(destination, "file", stagingIdentity);
		}
		assertManagedDirectoryRoot(receiptParent);
		await fsyncDirectoryAsync(parent);
	} catch (error) {
		failure =
			onPublished && renameAttempted && !receiptDelivered && outcome?.mutationState !== "not_committed"
				? new UnreceiptedPublicationError(path.basename(destination), outcome?.mutationState ?? "unknown", error)
				: error;
	} finally {
		if (handle !== undefined) {
			try {
				await handle.close();
			} catch (error) {
				failure ??= error;
			}
		}

		if (stagingIdentity && (!renameAttempted || (outcome && mayCleanCurrentStaging(outcome)))) {
			try {
				assertManagedDirectoryRoot(receiptParent);
				expectedDigest ??= createHash("sha256").update(bytes).digest("hex");
				removePublishedFileExpected(staging, identity(stagingIdentity, expectedDigest));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure ??= error;
			}
		}
	}
	if (failure !== undefined) throw failure;
}

export function publishManagedFileNoReplaceSync(
	destination: string,
	bytes: Uint8Array,
	root?: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
): ManagedFileSnapshot["identity"] {
	return publishManagedFileOrReceiptSync(destination, bytes, root, policy);
}

function publishManagedFileOrReceiptSync(
	target: string | { parent: string; predecessor: ManagedFileIdentity },
	bytes: Uint8Array,
	root: ManagedDirectoryRoot | undefined,
	policy: ManagedSessionSecurityPolicy,
	subtree?: ManagedDirectoryRoot,
	onPublicationAttempt?: () => void,
	beforePublish?: (staged: {
		readonly staging: string;
		readonly preparedName: string;
		readonly destination: string;
		readonly identity: ManagedFileSnapshot["identity"];
	}) => void,
): ManagedFileSnapshot["identity"] {
	if (bytes.byteLength > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("content_too_large");
	const parent = typeof target === "string" ? path.dirname(target) : target.parent;
	ensureManagedDirectory(parent, root, policy);
	const basename = typeof target === "string" ? path.basename(target) : ".gjc-replace-receipt-pending";
	const staging =
		typeof target === "string"
			? path.join(parent, `.${basename}.${randomUUID()}.staging`)
			: path.join(parent, `${PREPARED_RECEIPT_PREFIX}${randomUUID()}.json`);
	let fd: number | undefined;
	const receiptParent = managedDirectoryRoot(parent);
	let publishedIdentity: ManagedFileSnapshot["identity"] | undefined;
	let failure: unknown;
	let outcome: NativePublishOutcome | undefined;

	try {
		fd = fs.openSync(
			staging,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
			0o600,
		);
		if (root) {
			try {
				assertManagedDirectoryRoot(root);
				if (subtree) assertManagedDirectoryRoot(subtree);
			} catch (error) {
				// An exchange before open can put our empty staging name in the
				// successor. Only the open descriptor can authorize its removal.
				const cleanup = nativeSessionStorage().exactUnlinkOpenFile(
					staging,
					fd,
					`.gjc-remove-${process.pid}-${randomUUID()}`,
				);
				if (!cleanup.ok && cleanup.code !== "not_found")
					throw new AggregateError([error, cleanup], "Staging root changed and empty file cleanup failed");
				throw error;
			}
		}
		secureFileDescriptor(staging, fd, "apply");
		let offset = 0;
		while (offset < bytes.byteLength) offset += fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
		fs.fsyncSync(fd);
		secureFileDescriptor(staging, fd, "verify");
		const staged = fs.fstatSync(fd, { bigint: true });
		publishedIdentity = identity(staged, createHash("sha256").update(bytes).digest("hex"));

		// A reader can lose the entire payload to a concurrent scrub before its
		// first read. Bind both identities as soon as the pending name is visible.
		const destination =
			typeof target === "string"
				? target
				: replacementReceiptPath(parent, target.predecessor, publishedIdentity, "receipt-pending");
		if (root) assertManagedDirectoryRoot(root);
		if (subtree) assertManagedDirectoryRoot(subtree);
		beforePublish?.({
			staging,
			preparedName: path.basename(staging),
			destination,
			identity: publishedIdentity,
		});
		if (root) assertManagedDirectoryRoot(root);
		if (subtree) assertManagedDirectoryRoot(subtree);
		onPublicationAttempt?.();
		outcome = classifyNativePublishOutcome(nativeSessionStorage().renameNoReplacePath(staging, destination));
		if (renameFlagsUnsupported(outcome)) {
			if (root) assertManagedDirectoryRoot(root);
			if (subtree) assertManagedDirectoryRoot(subtree);
			if (outcome.code !== outcome.reason) throw publishFailure(outcome);
			assertManagedDirectoryRoot(receiptParent);
			fs.closeSync(fd);
			fd = undefined;
			const expected = linkedPublicationExpectation(receiptParent, staged, publishedIdentity.sha256);
			outcome = undefined;
			outcome = classifyNativePublishOutcome(
				nativeSessionStorage().publishLinkedFileNoReplace(staging, destination, expected),
			);
			if (outcome.ok) {
				if (outcome.primitive !== "linkat_noreplace" || outcome.identity?.sha256 !== publishedIdentity.sha256)
					throw new Error("managed_publish_identity_unavailable");
				publishedIdentity = publicationIdentity(outcome, publishedIdentity, publishedIdentity.sha256);
			}
		}
		if (!outcome.ok) throw publishFailure(outcome);

		const named = fs.lstatSync(destination, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || named.dev !== staged.dev || named.ino !== staged.ino) {
			throw new Error("destination_identity_changed");
		}
		const verifiedIdentity = identity(named, publishedIdentity.sha256);
		if (fd !== undefined) {
			secureFileDescriptor(destination, fd, "verify");
			fs.closeSync(fd);
			fd = undefined;
		} else if (!sameIdentity(publishedIdentity, verifiedIdentity))
			throw new Error("managed_publish_identity_mismatch");
		publishedIdentity = verifiedIdentity;
		assertManagedDirectoryRoot(receiptParent);
		fsyncDirectory(parent);
	} catch (error) {
		failure = error;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	if (failure !== undefined && outcome === undefined && publishedIdentity) {
		removeOwnEntry(staging, publishedIdentity, "prepared receipt staging");
	}
	if (publishedIdentity && outcome && mayCleanCurrentStaging(outcome)) {
		try {
			assertManagedDirectoryRoot(receiptParent);
			removePublishedFileExpected(staging, publishedIdentity);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure ??= error;
		}
	}
	// A rejected rename still proves non-publication if revalidating the
	// parent failed before link fallback. The outcome is cleared at link handoff.
	if (
		failure !== undefined &&
		onPublicationAttempt &&
		outcome &&
		renameFlagsUnsupported(outcome) &&
		!(failure instanceof ManagedPublishError)
	) {
		const refusal = publishFailure(outcome);
		refusal.cause = failure;
		throw refusal;
	}
	if (failure !== undefined) throw failure;
	if (!publishedIdentity) throw new Error("managed_publish_identity_unavailable");
	return publishedIdentity;
}

/**
 * What the native exact replacement answers only from opening and locking its destination, which it
 * does before any identity check or rename: `destination_busy` (the lock stayed held past its wait)
 * and `lock_failed` (the open failed for any reason but a symlink, such as ENOENT or EACCES, or
 * `flock` failed). Both are failures before any mutation. On Windows, `sharing_violation` with no
 * detached or retained path is the same refusal: the destination open, retried while another holder
 * denies delete sharing, or the source open, both before the first rename; every failure after a
 * rename carries the path it left behind. Callers only take these codes without such paths.
 */
const REFUSED_AT_DESTINATION_LOCK = new Set(["destination_busy", "lock_failed", "sharing_violation"]);

/**
 * Unlink `file` if it is still the entry `expected` names. True once that entry is gone from the
 * name; false when it stays (a failed unlink, logged) or the name now holds another entry.
 */
function removeOwnEntry(file: string, expected: { dev: bigint; ino: bigint }, label: string): boolean {
	try {
		const named = fs.lstatSync(file, { bigint: true });
		const same = (a: bigint, b: bigint) => canonicalFileId(a) === canonicalFileId(b);
		if (!same(named.dev, expected.dev) || !same(named.ino, expected.ino)) return false;
		fs.unlinkSync(file);
		return true;
	} catch (error) {
		if (isEnoent(error)) return true;
		logger.warn(`Refused managed replacement kept its ${label}`, { error: String(error) });
		return false;
	}
}

function isDiskFullManagedError(error: unknown): boolean {
	for (let current = error, depth = 0; current instanceof Error && depth < 8; depth++) {
		const code = (current as NodeJS.ErrnoException).code;
		if (code === "ENOSPC" || code === "EDQUOT" || current.message === "no_space") return true;
		current = current.cause;
	}
	return false;
}

/**
 * A committed path-backed append or replacement failed after publication (for
 * example a full parent directory during the durability fsync). If the canonical
 * file still proves the exact staged successor, propagate that identity so the
 * repair rewrite fences on the committed bytes; otherwise fail closed because no
 * trustworthy successor identity can be reported.
 */
function committedManagedMutationFailure(
	operation: "replace" | "append",
	error: unknown,
	destination: string,
	expectedSuccessor: ManagedFileSnapshot["identity"] | undefined,
): Error {
	if (!isDiskFullManagedError(error)) return new ManagedCommittedMutationError(operation, error);
	let successor: ManagedFileSnapshot["identity"] | undefined;
	try {
		if (expectedSuccessor) {
			successor = captureManagedFileIdentityStreamingNoFollow(destination, expectedSuccessor.size);
		}
	} catch {
		// Fall through to the fail-closed unavailable outcome.
	}
	if (expectedSuccessor && successor && sameReplacementIdentity(successor, expectedSuccessor)) {
		return new ManagedCommittedMutationError(operation, new ManagedAppendNoSpaceError(successor, { cause: error }));
	}
	return new ManagedCommittedMutationError(operation, new ManagedAppendRepairUnavailableError({ cause: error }));
}

/** Replace one managed regular file while retaining the secured staging fd through publication. */
function replaceManagedFileGeneratedSync(
	destination: string,
	writeContent: (fd: number) => { size: number; sha256: string },
	root: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
	assertFence?: () => void,
	expectedDestination?: ManagedFileSnapshot["identity"],
	acceptCommittedCleanupFailure = false,
	operation: "replace" | "append" = "replace",
	control?: "artifact-id-control" | "staged",
	pendingWorkRoot?: ManagedDirectoryRoot,
	onRemnantNames?: (names: readonly string[]) => void,
	onPendingWorkRegistrationFailed?: () => void,
): ManagedFileSnapshot["identity"] {
	const parent = path.dirname(destination);
	pendingWorkRoot =
		pendingWorkRoot && pendingWorkMarkerParentRepresentable(pendingWorkRoot, parent) ? pendingWorkRoot : undefined;
	ensureManagedDirectory(parent, root, policy);
	const attemptId = randomUUID();
	const staging = path.join(parent, `.${path.basename(destination)}.${attemptId}.replacement`);
	const publisherObservation = expectedDestination ? observeProcessIncarnation(process.pid) : undefined;
	if (expectedDestination && publisherObservation?.status !== "present")
		throw new Error("managed_replace_publisher_identity_unavailable");
	const publisher: ReplacementReceiptPublisher | undefined =
		publisherObservation?.status === "present"
			? {
					attemptId,
					ownerId: replacementPublisherOwnerId,
					pid: process.pid,
					incarnation: publisherObservation.incarnation,
					host: os.hostname(),
				}
			: undefined;
	let fd: number | undefined;
	let stagedIdentity: { dev: bigint; ino: bigint } | undefined;
	let preserveStaging = false;
	let receiptCleanup:
		| {
				path: string;
				parentDev: bigint;
				parentIno: bigint;
				identity: ManagedFileSnapshot["identity"];
				predecessor: ManagedFileSnapshot["identity"];
		  }
		| undefined;
	let failure: unknown;
	let publishedIdentity: ManagedFileSnapshot["identity"] | undefined;
	let publicationDurable = false;
	let publicationCommitted = false;
	let expectedSuccessor: ManagedFileSnapshot["identity"] | undefined;
	let terminal: ManagedFileIdentity | undefined;
	// The exact replacement refused at its destination lock, its first step: nothing was checked or
	// renamed, so no recovery needs this attempt's staging copy or receipt. Every other uncommitted
	// outcome keeps them, as its state is not known.
	let refusedAtLock = false;
	let pendingWorkMarker:
		| {
				readonly keyDir: string;
				readonly markerPath: string;
				readonly markerIdentity: PendingWorkReceiptIdentity;
				readonly pendingPath: string;
				readonly cleanupPath: string;
		  }
		| undefined;
	let receiptRetirementDurable = false;
	activeReplacementAttempts.add(attemptId);
	try {
		fd = fs.openSync(
			staging,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
			0o600,
		);
		secureFileDescriptor(staging, fd, "apply");
		const initiallyStaged = fs.fstatSync(fd, { bigint: true });
		stagedIdentity = { dev: initiallyStaged.dev, ino: initiallyStaged.ino };
		const generated = writeContent(fd);
		fs.fsyncSync(fd);
		secureFileDescriptor(staging, fd, "verify");
		const staged = fs.fstatSync(fd, { bigint: true });
		stagedIdentity = { dev: staged.dev, ino: staged.ino };
		expectedSuccessor = identity(staged, generated.sha256);
		ManagedSessionStorageTestHooks.afterReplaceStep?.("staging", destination);
		if (process.platform === "win32" && expectedDestination) {
			fs.closeSync(fd);
			fd = undefined;
		}
		assertManagedDirectoryRoot(root);
		assertFence?.();
		if (expectedDestination) {
			const parentIdentity = fs.lstatSync(parent, { bigint: true });
			if (Number(staged.size) !== generated.size) throw new Error("managed_replace_generated_size_changed");
			const successor = expectedSuccessor;
			let receiptStagingPath: string | undefined;
			let receiptPath: string | undefined;
			const publishedReceiptIdentity = publishManagedFileOrReceiptSync(
				{ parent, predecessor: expectedDestination },
				Buffer.from(
					JSON.stringify({
						version: 3,
						staging,
						destination,
						successor: serializeReplacementIdentity(successor),
						predecessor: serializeReplacementIdentity(expectedDestination),
						publisher,
					} satisfies ReplacementCleanupReceipt),
				),
				root,
				policy,
				undefined,
				undefined,
				pendingWorkRoot
					? stagedReceipt => {
							ManagedSessionStorageTestHooks.afterReplaceStep?.("prepared-receipt", destination);
							const stagedCleanupPath = replacementReceiptPath(
								parent,
								expectedDestination,
								stagedReceipt.identity,
							);
							receiptStagingPath = stagedReceipt.destination;
							receiptPath = stagedCleanupPath;
							let marker: RegisteredPendingWorkMarker;
							try {
								marker = registerPendingWorkMarker({
									root: pendingWorkRoot,
									parent,
									policy,
									pendingName: path.basename(stagedReceipt.destination),
									cleanupName: path.basename(stagedCleanupPath),
									preparedName: stagedReceipt.preparedName,
									receiptIdentity: { dev: stagedReceipt.identity.dev, ino: stagedReceipt.identity.ino },
								});
							} catch (error) {
								onPendingWorkRegistrationFailed?.();
								throw error;
							}
							pendingWorkMarker = {
								keyDir: marker.keyDir,
								markerPath: marker.markerPath,
								markerIdentity: marker.markerIdentity,
								pendingPath: stagedReceipt.destination,
								cleanupPath: stagedCleanupPath,
							};
							ManagedSessionStorageTestHooks.afterReplaceStep?.("marker-before-receipt", destination);
						}
					: undefined,
			);
			preserveStaging = true;
			receiptStagingPath ??= replacementReceiptPath(
				parent,
				expectedDestination,
				publishedReceiptIdentity,
				"receipt-pending",
			);
			receiptPath ??= replacementReceiptPath(parent, expectedDestination, publishedReceiptIdentity);
			ManagedSessionStorageTestHooks.afterReplaceStep?.("receipt-pending", destination);
			if (pendingWorkRoot) ManagedSessionStorageTestHooks.afterReplaceStep?.("pending-work", destination);
			const receiptPublish = classifyNativePublishOutcome(
				nativeSessionStorage().renameNoReplacePath(receiptStagingPath, receiptPath),
			);
			if (!receiptPublish.ok) throw publishFailure(receiptPublish);
			const namedReceipt = captureManagedFilePrefixNoFollow(receiptPath, REPLACEMENT_CLEANUP_RECEIPT_MAX_BYTES);
			if (
				namedReceipt.identity.dev !== publishedReceiptIdentity.dev ||
				namedReceipt.identity.ino !== publishedReceiptIdentity.ino
			)
				throw new Error("managed_replace_cleanup_receipt_identity_changed");
			fsyncDirectory(parent);
			receiptCleanup = {
				path: receiptPath,
				parentDev: canonicalDeviceId(parentIdentity.dev),
				parentIno: canonicalFileId(parentIdentity.ino),
				identity: { ...publishedReceiptIdentity, ctimeNs: namedReceipt.identity.ctimeNs },
				predecessor: expectedDestination,
			};
			ManagedSessionStorageTestHooks.afterReplaceStep?.("cleanup-receipt", destination);
			// Transient Windows sharing violations (a concurrent holder denying delete
			// sharing on the destination, issue #4330) are retried at the narrow
			// pre-mutation syscall boundary inside the native `exactReplacePath`: the
			// destination open is retried a bounded number of times while nothing has
			// been renamed or unlinked, and only `sharing_violation`/`io_error` with no
			// detached/retained paths can ever reach this throw from that open. This
			// TypeScript layer deliberately never retries: once `exactReplacePath`
			// returns, any failure that carries a detached/retained path is
			// post-mutation evidence and must surface unchanged for receipt recovery.
			const native = nativeSessionStorage();
			// Windows exact replacement checks ChangeTime on the retained handle. Unix
			// needs the owner-only variant to recheck ctime immediately before exchange.
			const ownerOnly = control === "artifact-id-control" || (control === "staged" && process.platform !== "win32");
			const successorIdentity = {
				dev: successor.dev,
				ino: successor.ino,
				nlink: successor.nlink,
				parentDev: canonicalDeviceId(parentIdentity.dev),
				parentIno: canonicalFileId(parentIdentity.ino),
				size: BigInt(successor.size),
				mtimeNs: successor.mtimeNs,
				sha256: successor.sha256,
			};
			const predecessorIdentity = {
				dev: expectedDestination.dev,
				ino: expectedDestination.ino,
				nlink: expectedDestination.nlink,
				parentDev: canonicalDeviceId(parentIdentity.dev),
				parentIno: canonicalFileId(parentIdentity.ino),
				size: BigInt(expectedDestination.size),
				mtimeNs: expectedDestination.mtimeNs,
				...(control && { ctimeNs: expectedDestination.ctimeNs }),
				sha256: expectedDestination.sha256,
			};
			// Bounded transcript retries keep the native wait out of the event loop; the
			// default (undefined) keeps the full pre-mutation transient retry budget.
			const transientRetryLimit = activeExactReplaceTransientRetryLimit;
			const replaced = ownerOnly
				? native.exactReplaceOwnerOnlyPath(staging, destination, successorIdentity, predecessorIdentity)
				: transientRetryLimit === undefined
					? native.exactReplacePath(staging, destination, successorIdentity, predecessorIdentity)
					: native.exactReplacePath(
							staging,
							destination,
							successorIdentity,
							predecessorIdentity,
							transientRetryLimit,
						);
			reportNativeRemnantNames(parent, onRemnantNames, replaced);
			if (!replaced.ok) {
				publicationCommitted =
					replaced.code === "cleanup_pending" ||
					replaced.code === "durability_failed" ||
					Boolean(
						replaced.detachedPath ??
							replaced.retainedSuccessorPath ??
							replaced.retainedPlaceholderPath ??
							replaced.retainedUnknownPath,
					);
				refusedAtLock = !publicationCommitted && REFUSED_AT_DESTINATION_LOCK.has(replaced.code ?? "");
				throw new ManagedReplaceError(replaced, receiptCleanup.path, "replacement");
			}
			publicationCommitted = true;
			if (control === "staged") {
				if (!replaced.identity) throw new Error("managed_replace_identity_unavailable");
				terminal = managedFileIdentityFromNative(replaced.identity);
			}
			fsyncDirectory(parent);
		} else {
			fs.renameSync(staging, destination);
			publicationCommitted = true;
		}
		assertManagedDirectoryRoot(root);
		const named = fs.lstatSync(destination, { bigint: true });
		if (!named.isFile() || named.isSymbolicLink() || named.dev !== staged.dev || named.ino !== staged.ino) {
			throw new Error("destination_identity_changed");
		}
		if (!expectedSuccessor) throw new Error("managed_replace_identity_unavailable");
		if (fd !== undefined) {
			secureFileDescriptor(destination, fd, "verify");
			fs.closeSync(fd);
			fd = undefined;
		}
		fsyncDirectory(parent);
		const verifiedIdentity = captureManagedFileIdentityStreamingNoFollow(destination, expectedSuccessor.size);
		if (
			!sameReplacementIdentity(verifiedIdentity, expectedSuccessor) ||
			(terminal && !sameManagedIdentity(verifiedIdentity, terminal))
		)
			throw new Error("destination_identity_changed");
		publishedIdentity = verifiedIdentity;
		publicationDurable = true;
		ManagedSessionStorageTestHooks.afterReplaceStep?.("replaced", destination);
		if (receiptCleanup) {
			try {
				const removed = nativeSessionStorage().exactUnlink(receiptCleanup.path, {
					dev: receiptCleanup.identity.dev,
					ino: receiptCleanup.identity.ino,
					nlink: receiptCleanup.identity.nlink,
					parentDev: receiptCleanup.parentDev,
					parentIno: receiptCleanup.parentIno,
					size: BigInt(receiptCleanup.identity.size),
					mtimeNs: receiptCleanup.identity.mtimeNs,
					sha256: receiptCleanup.identity.sha256,
					// Staging has no receipt reaper. Retire the exact receipt privately
					// instead of leaving a scrubbed exchange placeholder there.
					...(control === "staged" && { retirePublication: true, ctimeNs: receiptCleanup.identity.ctimeNs }),
					quarantineName: replacementReceiptRetirementName(receiptCleanup.identity, receiptCleanup.predecessor),
				});
				reportNativeRemnantNames(parent, onRemnantNames, removed);
				if (!exactUnlinkCompleted(removed) && removed.code !== "not_found")
					throw new ManagedReplaceError(removed, receiptCleanup.path, "receipt_cleanup");
				try {
					fsyncDirectory(parent);
					receiptRetirementDurable = true;
				} catch (error) {
					throw new ManagedReplaceError(
						{ ...removed, ok: false, code: "durability_failed" },
						receiptCleanup.path,
						"receipt_cleanup",
						error,
					);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				receiptRetirementDurable = true;
			}
			if (receiptRetirementDurable)
				ManagedSessionStorageTestHooks.afterReplaceStep?.("receipt-retired", destination);
		}
	} catch (error) {
		failure =
			publicationCommitted && !publishedIdentity
				? committedManagedMutationFailure(operation, error, destination, expectedSuccessor)
				: error;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch (error) {
				if (publicationCommitted && !publishedIdentity) {
					const cause =
						failure === undefined
							? error
							: new AggregateError([failure, error], "Managed replacement and descriptor close both failed.");
					failure = new ManagedCommittedMutationError(operation, cause);
				} else {
					failure =
						failure === undefined
							? error
							: new AggregateError([failure, error], "Managed replacement and descriptor close both failed.");
				}
			}
		}
		// Each retry under contention would otherwise strand another transcript-sized copy. The refusal
		// stays the thrown error, so a busy write stays retryable.
		if (refusedAtLock) {
			// The receipt is what recovery finds a staging copy by: it goes only once the copy's removal
			// is on disk, so an unlink that fails or a crash in between leaves a copy recovery still sees.
			let stagingGone = !stagedIdentity || removeOwnEntry(staging, stagedIdentity, "staging copy");
			try {
				fsyncDirectory(parent);
			} catch (error) {
				stagingGone = false;
				logger.warn("Refused managed replacement cleanup was not synced", { error: String(error) });
			}
			if (
				stagingGone &&
				receiptCleanup &&
				removeOwnEntry(receiptCleanup.path, receiptCleanup.identity, "cleanup receipt")
			) {
				try {
					fsyncDirectory(parent);
					receiptRetirementDurable = true;
				} catch (error) {
					logger.warn("Refused managed replacement cleanup was not synced", { error: String(error) });
				}
			} else if (!stagingGone && receiptCleanup && expectedSuccessor) {
				// A copy left behind with its receipt is one this process knows was never exchanged: the
				// next reconciliation here may reclaim it.
				refusedReplacementCopies.set(attemptId, { staging, successor: expectedSuccessor });
			}
		} else if (stagedIdentity && !preserveStaging) {
			try {
				const named = fs.lstatSync(staging, { bigint: true });
				if (named.dev === stagedIdentity.dev && named.ino === stagedIdentity.ino) fs.unlinkSync(staging);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					failure =
						failure === undefined
							? error
							: new AggregateError([failure, error], "Managed replacement and staging cleanup both failed.");
				}
			}
		}
		if (pendingWorkMarker && (!receiptCleanup || receiptRetirementDurable)) {
			try {
				const pendingStillExists = lstatMaybeSync(pendingWorkMarker.pendingPath) !== undefined;
				const cleanupStillExists = lstatMaybeSync(pendingWorkMarker.cleanupPath) !== undefined;
				if (!pendingStillExists && !cleanupStillExists) {
					unregisterPendingWorkMarker(
						pendingWorkMarker.markerPath,
						pendingWorkMarker.keyDir,
						pendingWorkMarker.markerIdentity,
					);
					ManagedSessionStorageTestHooks.afterReplaceStep?.("pending-work-retired", destination);
				}
			} catch (error) {
				logger.warn("Managed pending-work marker retirement failed", { destination, error: String(error) });
			}
		}
		activeReplacementAttempts.delete(attemptId);
	}
	if (failure !== undefined && !(acceptCommittedCleanupFailure && publicationDurable && publishedIdentity))
		throw failure;
	if (!publishedIdentity) throw new Error("managed_replace_identity_unavailable");
	return publishedIdentity;
}

export function replaceManagedFileSync(
	destination: string,
	bytes: Uint8Array,
	root: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
	assertFence?: () => void,
	expectedDestination?: ManagedFileSnapshot["identity"],
	control?: "artifact-id-control" | "staged",
	options: {
		readonly pendingWorkRoot?: ManagedDirectoryRoot;
		readonly onRemnantNames?: (names: readonly string[]) => void;
		readonly onPendingWorkRegistrationFailed?: () => void;
	} = {},
): ManagedFileSnapshot["identity"] {
	if (bytes.byteLength > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("content_too_large");
	return replaceManagedFileGeneratedSync(
		destination,
		fd => {
			const hash = createHash("sha256");
			let offset = 0;
			while (offset < bytes.byteLength) {
				const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
				if (written === 0) throw new Error("managed_replace_short_write");
				hash.update(bytes.subarray(offset, offset + written));
				offset += written;
			}
			return { size: offset, sha256: hash.digest("hex") };
		},
		root,
		policy,
		assertFence,
		expectedDestination,
		false,
		"replace",
		control,
		options.pendingWorkRoot,
		options.onRemnantNames,
		options.onPendingWorkRegistrationFailed,
	);
}

function appendManagedFileStreamingSync(
	destination: string,
	appendedBytes: Uint8Array,
	root: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy,
	predecessor = captureManagedFileIdentityStreamingNoFollow(destination),
	mode?: "staged",
	pendingWorkRoot?: ManagedDirectoryRoot,
	onRemnantNames?: (names: readonly string[]) => void,
	onPendingWorkRegistrationFailed?: () => void,
): ManagedFileSnapshot["identity"] {
	if (predecessor.size > MANAGED_ARTIFACT_MAX_FILE_BYTES - appendedBytes.byteLength)
		throw new Error("content_too_large");
	return replaceManagedFileGeneratedSync(
		destination,
		stagingFd => {
			const sourceFd = fs.openSync(
				destination,
				fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
			);
			try {
				const before = fs.fstatSync(sourceFd, { bigint: true });
				if (!sameReplacementIdentity(identity(before, predecessor.sha256), predecessor))
					throw new Error("managed_replace_identity_mismatch");
				const hash = createHash("sha256");
				const chunk = Buffer.alloc(64 * 1024);
				let total = 0;
				for (;;) {
					const count = fs.readSync(sourceFd, chunk, 0, chunk.byteLength, null);
					if (count === 0) break;
					let written = 0;
					while (written < count) {
						const amount = fs.writeSync(stagingFd, chunk, written, count - written);
						if (amount === 0) throw new Error("managed_replace_short_write");
						written += amount;
					}
					hash.update(chunk.subarray(0, count));
					total += count;
				}
				const after = fs.fstatSync(sourceFd, { bigint: true });
				const named = fs.lstatSync(destination, { bigint: true });
				if (
					!sameReplacementIdentity(identity(after, predecessor.sha256), predecessor) ||
					!sameReplacementIdentity(identity(named, predecessor.sha256), predecessor)
				)
					throw new Error("managed_replace_identity_mismatch");
				if (hash.copy().digest("hex") !== predecessor.sha256) throw new Error("managed_replace_identity_mismatch");
				if (total > MANAGED_ARTIFACT_MAX_FILE_BYTES - appendedBytes.byteLength)
					throw new Error("content_too_large");
				let appended = 0;
				while (appended < appendedBytes.byteLength) {
					const amount = fs.writeSync(stagingFd, appendedBytes, appended, appendedBytes.byteLength - appended);
					if (amount === 0) throw new Error("managed_replace_short_write");
					hash.update(appendedBytes.subarray(appended, appended + amount));
					appended += amount;
				}
				return { size: total + appended, sha256: hash.digest("hex") };
			} finally {
				fs.closeSync(sourceFd);
			}
		},
		root,
		policy,
		undefined,
		predecessor,
		true,
		"append",
		mode,
		pendingWorkRoot,
		onRemnantNames,
		onPendingWorkRegistrationFailed,
	);
}

/** Copy the exact bytes captured from one no-follow source descriptor. */
export async function copyManagedFileNoReplace(
	source: string,
	destination: string,
	snapshot = captureManagedFileNoFollow(source),
	root?: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
): Promise<void> {
	const named = captureManagedFileNoFollow(source);
	if (!sameIdentity(snapshot.identity, named.identity) || !snapshot.bytes.equals(named.bytes))
		throw new Error("source_changed");
	await publishManagedFileNoReplace(destination, snapshot.bytes, undefined, root, policy);
	const destinationSnapshot = captureManagedFileNoFollow(destination);
	if (!destinationSnapshot.bytes.equals(snapshot.bytes)) throw new Error("durability_failed");
}

interface ManagedLockDirectoryPin {
	readonly dev: string;
	readonly ino: string;
}

function openPublishedLease(lockPath: string, pin: ManagedLockDirectoryPin, record: LockRecord): number {
	const created = nativeSessionStorage().createPinnedLockFile(
		lockPath,
		pin.dev,
		pin.ino,
		Buffer.from(`${JSON.stringify(record)}\n`),
	);
	if (created === "exists") throw Object.assign(new Error("lock already exists"), { code: "EEXIST" });
	const named = fs.lstatSync(lockPath, { bigint: true });
	if (
		`${canonicalDeviceId(named.dev, managedStoragePlatform())}:${canonicalFileId(named.ino)}` !== created ||
		named.nlink !== 1n
	)
		throw new Error("managed_lock_identity_changed");
	return openVerifiedLockReleaseDescriptor(lockPath, named);
}

/** Acquire a lease lock with bounded wait, heartbeats, conservative stale reclaim, and fencing. */
export async function acquireManagedLock(
	locksDirectory: string,
	name: string,
	root?: ManagedDirectoryRoot,
	policy: ManagedSessionSecurityPolicy = "default",
	options: { waitMs?: number; ensureDirectory?: boolean; lockDirectoryPin?: ManagedLockDirectoryPin } = {},
): Promise<ManagedStorageLock> {
	const pin = options.lockDirectoryPin;
	const assertDirectory = () => {
		if (!pin) return;
		const named = fs.lstatSync(locksDirectory, { bigint: true });
		if (
			!named.isDirectory() ||
			canonicalDeviceId(named.dev, managedStoragePlatform()).toString() !== pin.dev ||
			canonicalFileId(named.ino).toString() !== pin.ino
		)
			throw new Error("managed_lock_directory_invalid");
	};
	if (options.ensureDirectory === false) {
		if (!pin || path.basename(name) !== name) throw new Error("managed_lock_directory_invalid");
		assertDirectory();
	} else {
		ensureManagedDirectory(locksDirectory, root, policy);
	}
	const lockPath = path.join(locksDirectory, `${name}.lock`);
	const waitMs = options.waitMs ?? LOCK_WAIT_MS;
	if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("invalid_lock_wait");
	const deadline = Date.now() + waitMs;
	// Only the first reclaim gets a free retry. See the reclaim branch below.
	let reclaimedRetrySpent = false;
	while (true) {
		const attemptId = randomUUID();
		const now = Date.now();
		const record: LockRecord = {
			attemptId,
			pid: process.pid,
			bootId: bootId(),
			processStartId: PROCESS_START_ID,
			createdAt: now,
			heartbeatAt: now,
			leaseExpiresAt: now + LOCK_LEASE_MS,
		};
		try {
			const fd = pin
				? openPublishedLease(lockPath, pin, record)
				: fs.openSync(
						lockPath,
						fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
						0o600,
					);
			try {
				if (!pin) {
					secureFileDescriptor(lockPath, fd, "apply");
					writeLockDescriptor(fd, record);
				}
				assertDirectory();
				fsyncDirectory(locksDirectory);
			} catch (error) {
				fs.closeSync(fd);
				throw error;
			}
			const lockIdentity = fs.fstatSync(fd, { bigint: true });
			let released = false;
			let descriptorClosed = false;
			const closeDescriptor = (): void => {
				if (descriptorClosed) return;
				try {
					const current = fs.fstatSync(fd, { bigint: true });
					if (sameFileIdentity(lockIdentity, current)) fs.closeSync(fd);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
				} finally {
					descriptorClosed = true;
				}
			};
			const assertOwnedWithDescriptor = (ownedFd: number): void => {
				assertDirectory();
				const current = parseLock(lockPath);
				let named: fs.BigIntStats;
				let opened: fs.BigIntStats;
				try {
					named = fs.lstatSync(lockPath, { bigint: true });
					opened = fs.fstatSync(ownedFd, { bigint: true });
				} catch {
					throw new Error("migration_busy");
				}
				if (
					released ||
					descriptorClosed ||
					!current ||
					current.released === true ||
					!sameFileIdentity(lockIdentity, named) ||
					!named.isFile() ||
					named.isSymbolicLink() ||
					!sameFileIdentity(lockIdentity, opened) ||
					current.attemptId !== attemptId
				)
					throw new Error("migration_busy");
				const now = Date.now();
				if (current.leaseExpiresAt < now + LOCK_HEARTBEAT_MS) {
					writeLockDescriptor(ownedFd, {
						...record,
						heartbeatAt: now,
						leaseExpiresAt: now + LOCK_LEASE_MS,
					});
				}
			};
			const assertOwned = (): void => assertOwnedWithDescriptor(fd);
			const heartbeat = setInterval(() => {
				try {
					assertOwned();
				} catch {
					/* fencing rejects later publication */
				}
			}, LOCK_HEARTBEAT_MS);
			return {
				path: lockPath,
				attemptId,
				assertOwned,
				async release(): Promise<void> {
					if (released) return;
					clearInterval(heartbeat);
					let releaseFd = fd;
					let replacementFd: number | undefined;
					try {
						// A named successor means ownership was already lost. Do not let
						// Linux descriptor recovery mask that condition as a security error.
						let named: fs.BigIntStats;
						try {
							named = fs.lstatSync(lockPath, { bigint: true });
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("migration_busy");
							throw error;
						}
						if (!named.isFile() || named.isSymbolicLink() || !sameFileIdentity(lockIdentity, named))
							throw new Error("migration_busy");
						// Check the descriptor before native security verification: native failures
						// do not preserve Node's EBADF code for a closed retained descriptor.
						ManagedLockTestHooks.beforeReleaseDescriptorVerification?.({ path: lockPath, fd });
						try {
							const opened = fs.fstatSync(fd, { bigint: true });
							if (!sameFileIdentity(lockIdentity, opened))
								throw securityError(lockPath, { ok: false, code: "identity_mismatch" });
							secureFileDescriptor(lockPath, fd, "verify", true);
						} catch (error) {
							const descriptorUnavailable = (error as NodeJS.ErrnoException).code === "EBADF";
							if (
								process.platform !== "linux" ||
								(!descriptorUnavailable && managedSecurityFailureClassification(error) !== "identity_mismatch")
							)
								throw error;
							try {
								replacementFd = openVerifiedLockReleaseDescriptor(lockPath, lockIdentity);
							} catch (replacementError) {
								if (managedSecurityFailureClassification(replacementError) === "identity_mismatch")
									throw new Error("migration_busy");
								throw replacementError;
							}
							releaseFd = replacementFd;
						}
						assertOwnedWithDescriptor(releaseFd);
						const now = Date.now();
						// A released record is the only live-process reclaim authority. Expiry alone
						// never authorizes stealing from a holder whose process is still present.
						writeLockDescriptor(releaseFd, {
							...record,
							released: true,
							heartbeatAt: now,
							leaseExpiresAt: now,
						});
						if (replacementFd !== undefined) {
							const opened = fs.fstatSync(replacementFd, { bigint: true });
							const named = fs.lstatSync(lockPath, { bigint: true });
							if (!sameFileIdentity(lockIdentity, opened) || !sameFileIdentity(opened, named))
								throw securityError(lockPath, { ok: false, code: "identity_mismatch" });
						}
						fsyncDirectory(locksDirectory);
						ManagedLockTestHooks.afterReleaseDurable?.(lockPath);
					} finally {
						released = true;
						try {
							if (replacementFd !== undefined) fs.closeSync(replacementFd);
						} finally {
							closeDescriptor();
						}
					}
				},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const lockLeaf = path.basename(lockPath);
			try {
				repairPinnedLockStagingHardLinksSync(locksDirectory, name => name === lockLeaf);
			} catch {
				/* retry owner observation without repair */
			}
			const observed = captureLock(lockPath);
			const owner = observed?.record;
			const reclaimable =
				owner?.released === true ||
				(owner !== undefined && owner.leaseExpiresAt < Date.now() && ownerDefinitelyGone(owner));
			let reclaimed = false;
			if (observed && owner && reclaimable) {
				try {
					ManagedLockTestHooks.beforeObservedRetirement?.({ path: lockPath, attemptId: owner.attemptId });
					assertDirectory();
					const removed = nativeSessionStorage().exactUnlink(lockPath, {
						...(pin ? { parentDev: BigInt(pin.dev), parentIno: BigInt(pin.ino) } : {}),
						dev: observed.snapshot.identity.dev,
						ino: observed.snapshot.identity.ino,
						size: BigInt(observed.snapshot.identity.size),
						mtimeNs: observed.snapshot.identity.mtimeNs,
						sha256: observed.snapshot.identity.sha256,
						quarantineName: `.gjc-lock-${randomUUID()}.stale`,
					});
					if (removed.ok || removed.code === "cleanup_pending") {
						fsyncDirectory(locksDirectory);
						reclaimed = true;
						ManagedLockTestHooks.afterObservedRetirement?.({ path: lockPath, attemptId: owner.attemptId });
					}
				} catch {
					/* retry owner observation */
				}
			}
			// A lease this call just proved free is not contention, so the first reclaim is
			// retried immediately: without it a fail-fast caller (waitMs: 0) would report
			// busy for every session whose previous lease was released normally.
			//
			// Exactly one reclaim is free. Another process can keep releasing a fresh lease
			// under the same name, and every one of those is reclaimable, so an unconditional
			// retry would let that turnover skip the deadline and backoff indefinitely: this
			// loop never yields, so the caller would never get its busy outcome. After the
			// first, contention rules apply again.
			//
			// The free retry is evaluated before the deadline check, so a first reclaim that
			// arrives after the deadline still gets it. That can overrun the budget by one
			// attempt, which is bounded because it happens at most once per call.
			if (reclaimed && !reclaimedRetrySpent) {
				reclaimedRetrySpent = true;
				continue;
			}
			if (Date.now() >= deadline) throw new Error("migration_busy");
			ManagedLockTestHooks.beforeContentionWait?.(lockPath);
			await new Promise<void>(resolve => setTimeout(resolve, 50));
		}
	}
}

/** Flush a copied managed artifact tree, including empty directories, before publishing its receipt. */
export function fsyncManagedArtifactTree(root: string): NativeDirectoryTreeSnapshot {
	const before = nativeSessionStorage().snapshotDirectoryTree(root);
	if (!before.ok || !before.snapshot) throw new Error(before.code ?? "unsafe_artifacts");
	const visit = (pathname: string): void => {
		const stat = fs.lstatSync(pathname);
		if (stat.isSymbolicLink()) throw new Error("unsafe_artifacts");
		if (stat.isFile()) {
			const fd = fs.openSync(
				pathname,
				(process.platform === "win32" ? fs.constants.O_WRONLY : fs.constants.O_RDONLY) | fs.constants.O_NOFOLLOW,
			);
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			return;
		}
		if (!stat.isDirectory()) throw new Error("unsafe_artifacts");
		for (const entry of fs.readdirSync(pathname, { withFileTypes: true })) visit(path.join(pathname, entry.name));
		fsyncDirectory(pathname);
	};
	validateManagedArtifactTree(root);
	visit(root);
	const after = nativeSessionStorage().snapshotDirectoryTree(root);
	if (!after.ok || !after.snapshot || JSON.stringify(after.snapshot) !== JSON.stringify(before.snapshot)) {
		throw new Error("artifact_tree_changed_during_fsync");
	}
	return after.snapshot;
}

export async function publishManagedTombstone(
	destination: string,
	record: Record<string, unknown>,
	assertOwned?: () => void,
): Promise<void> {
	await publishManagedFileNoReplace(
		destination,
		new TextEncoder().encode(
			`${JSON.stringify(record, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))}\n`,
		),
		assertOwned,
	);
}

export async function unlinkManagedFileVerified(
	pathname: string,
	expected: ManagedFileSnapshot["identity"],
): Promise<void> {
	const snapshot = captureManagedFileNoFollow(pathname);
	if (!sameIdentity(snapshot.identity, expected)) throw new Error("source_changed");
	await fsp.unlink(pathname);
	fsyncDirectory(path.dirname(pathname));
}
