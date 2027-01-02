import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import type { RecoveryFsRoot } from "@gajae-code/natives";
import {
	type ArtifactManifestEntry,
	admitCleanupReceiptReplayRead,
	artifactManifest,
	artifactTreeSnapshot,
	bindingFor,
	bindManagedCandidateDigest,
	CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
	type CleanupReceiptReplayBudget,
	canonicalizeTrustedPath,
	chargeCleanupReceiptReplayWork,
	cleanupAuthorityMatches,
	cleanupReceiptReplayCapacity,
	type DetachedArtifactRoot,
	identityFor,
	inspectCandidate,
	isBinding,
	isRetiredIn,
	type ListedManagedCandidate,
	legacyStableOperationName,
	listManagedCandidates,
	MANAGED_INTERNAL_DIRECTORY,
	MANAGED_RECEIPTS_DIRECTORY,
	MANAGED_SESSION_BINDING_FILE,
	MANAGED_SESSION_IDENTITY_VERSION,
	MANAGED_SESSION_LAYOUT_VERSION,
	MANAGED_TOMBSTONES_DIRECTORY,
	type ManagedCandidate,
	type ManagedScope,
	type ManagedScopeErrorCode,
	type ManagedScopeInput,
	type ManagedScopeResolution,
	ManagedSessionScopeTestHooks,
	type ManagedVerifiedDeleteTestEvent,
	managedInternalDirectory,
	managedScopeConfiguration,
	receiptMatches,
	receiptMatchStatus,
	receiptPathFor,
	recordVerifiedWindowsSerialRenumbering,
	resolveManagedScope,
	resolveManagedScopeInternal,
	retiredTargetKeys,
	type SourceArtifactCleanup,
	sameArtifactTree,
	scopeDigest,
	stableOperationName,
	validateBindingRaw,
	validateExistingBinding,
	verifiedWindowsSerialRenumberingsForScope,
	verifiedWindowsSerialTransition,
	verifyExistingManagedScopeDirectory,
	withContentDigest,
} from "../../sdk/session-readonly/scope";

type NativeManagedScope = Pick<
	typeof import("@gajae-code/natives"),
	| "applyOwnerOnlyPathSecurity"
	| "canonicalExistingDirectoryIdentity"
	| "exactRestore"
	| "exactUnlink"
	| "exactUnlinkRetained"
	| "snapshotDirectoryTree"
	| "snapshotEmptyDirectory"
	| "verifyOwnerOnlyPathSecurity"
	| "verifyOwnerOnlyPathSecurityExpected"
>;

function nativeScope(): NativeManagedScope {
	return require("@gajae-code/natives") as NativeManagedScope;
}

import { hasFsCode, logger, pathIsWithin } from "@gajae-code/utils";
import {
	canonicalDeviceId,
	canonicalFileId,
	canonicalPersistedDeviceId,
	captureManagedDirectoryIdentity,
	captureManagedFileNoFollow,
	captureManagedFileNoFollowBounded,
	isRefsFileSystem,
	MANAGED_ARTIFACT_MAX_FILES,
	MANAGED_ARTIFACT_MAX_TOTAL_BYTES,
	MANAGED_SESSION_READ_RANGE_MAX_BYTES,
	type ManagedDirectoryIdentity,
	type ManagedFileSnapshot,
	matchManagedDirectoryIdentity,
	normalizeWindowsFileId,
	validateManagedArtifactTree,
	validateManagedDirectoryIdentity,
	validateNativeSecurityResult,
	windowsVolumeGuidForDirectory,
	windowsVolumeGuidFromCanonicalPath,
} from "../../sdk/session-readonly/inspection";
import type { ResumeSessionIdentity, SessionStorageSnapshot } from "../../sdk/session-readonly/storage";
import {
	FileSessionStorage,
	type NativeDirectoryTreeSnapshot,
	prepareRuntimeLockDirectory,
	SessionDeleteVerificationError,
	type SessionDerivedArtifactsAuthorization,
	type SessionDerivedSpillCleanupEvidence,
	type SessionDerivedSpillJournal,
	type SessionStorageFileIdentity,
	type VerifiedSessionDeleteResult,
	type VerifiedSessionDeleteTarget,
} from "../session-storage";
import { parseFirstJsonlLine } from "../session-transcript-header";
import {
	parseTaskArtifactOwnerDeletionEvidence,
	parseTaskArtifactOwnerRetirementOutcome,
	rebindTaskArtifactOwnerDeletionEvidence,
	sameTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerRetirementOutcome,
	type TaskArtifactOwnerStorageContext,
} from "../task-artifact-owner-codec";
import { verifyTaskArtifactOwnerPhysicalRetirement } from "../task-artifact-owner-retirement";
import { artifactTreePayloadAbsent, artifactTreeReplayCompatible } from "./artifact-tree-replay";
import {
	captureGcArtifactPlan,
	gcReservationKey,
	inspectDisplacedGcTrees,
	LegacyArtifactGcFence,
	RetirementPrefixBudget,
} from "./legacy-artifact-gc-fence";
import {
	continuationExtendsPrevious,
	type ManagedGcArtifactPlan,
	type ManagedGcSessionRetirementReceipt,
	type ManagedGcSessionRetirementState,
	type ManagedGcSessionRetirementTarget,
	managedGcRetirementIdentityRecord,
	managedGcRetirementIdentityValue,
	parseManagedGcRetirementReceipt,
	rebindManagedGcArtifactPlanDevice,
	sameIdentity,
} from "./managed-gc-retirement-codec";
import {
	hasLiveManagedTranscriptOwner,
	managedSessionDeleteBarrierKey,
	tryAcquireManagedSessionDeleteBarrier,
} from "./managed-session-delete-barrier";
import {
	acquireManagedLock,
	assertManagedDirectoryRoot,
	copyManagedFileNoReplace,
	ensureManagedDirectory,
	fsyncManagedArtifactTree,
	isManagedLockQuarantineName,
	isPinnedLockStagingName,
	MANAGED_ARTIFACT_COPY_BATCH_SIZE,
	type ManagedDirectoryRoot,
	ManagedPublishError,
	ManagedSessionDescendantStore,
	type ManagedSessionSecurityPolicy,
	type ManagedStorageLock,
	managedDirectoryRoot,
	managedSecurityFailureClassification,
	parseManagedLockRecord,
	prepareManagedDirectoryRoot,
	publishManagedFileNoReplace,
	publishManagedTombstone,
	reapScrubbedProtocolRemnantsSync,
	repairPinnedLockStagingHardLinksSync,
	retainManagedDirectoryAuthority,
	revalidateManagedDirectoryRoot,
	SCRUBBED_REMNANT_MIN_AGE_MS,
} from "./managed-session-storage";
import { MANAGED_SESSION_TRANSACTION_LOCK_PREFIX } from "./managed-session-transaction";
import {
	bindManagedSpillJournal,
	cleanupManagedSpillJournal,
	managedSpillCleanupEvidence,
	managedSpillJournalDigest,
	parseManagedSpillCleanupEvidence,
	parseManagedSpillJournal,
} from "./managed-spill-cleanup";
import {
	hasUnsupportedLegacyOwnerTarget as hasUnsupportedLegacyOwnerTargetInternal,
	type ManagedGcOwnerCleanupAuthority,
	type ManagedGcOwnerDeleteFields,
	type ManagedGcOwnerProgress,
	managedGcOwnerDeleteFields as managedGcOwnerDeleteFieldsInternal,
	managedGcOwnerProgressBeforeDelete as managedGcOwnerProgressBeforeDeleteInternal,
	persistManagedGcOwnerTranscriptDeletion,
	persistManagedGcStorageOwnerDisposition as persistManagedGcStorageOwnerDispositionInternal,
	prepareManagedGcOwnerTargets as prepareManagedGcOwnerTargetsInternal,
	publishManagedGcArtifactsRemoved as publishManagedGcArtifactsRemovedInternal,
	retireManagedGcOwnerAfterArtifacts as retireManagedGcOwnerAfterArtifactsInternal,
	taskArtifactOwnerTranscriptResult as taskArtifactOwnerTranscriptResultInternal,
} from "./managed-task-owner-cleanup";
import { attemptSessionClaim, claimRefusal, resolveSessionOwnership } from "./session-claim-set";
import {
	captureTaskArtifactOwnerDeletionEvidence,
	verifiedLegacyWindowsOwnerEvidenceRebind,
} from "./task-artifact-owner-access";
import { taskArtifactOwnerLocatorFromTranscriptBytes } from "./task-artifact-owner-transcript";

export { artifactTreePayloadAbsent, artifactTreeReplayCompatible } from "./artifact-tree-replay";

export interface ManagedGcProtocolPathIdentity {
	readonly path: string;
	readonly dev: string;
	readonly ino: string;
}

export interface ManagedGcProtocolFileSnapshot {
	readonly name: string;
	readonly dev: string;
	readonly ino: string;
	readonly nlink: string;
	readonly size: number;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly mode: number;
	readonly sha256: string;
}

export type ManagedGcProtocolRole = "locks" | "receipts" | "tombstones";

export interface ManagedGcProtocolDirectorySnapshot {
	readonly role: ManagedGcProtocolRole;
	readonly path: string;
	readonly dev: string;
	readonly ino: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly mode: number;
	readonly files: readonly ManagedGcProtocolFileSnapshot[];
}

/** Read-only protocol data; never a deletion capability. */
export interface ManagedGcProtocolScopeSnapshot {
	readonly configuredRoot: ManagedGcProtocolPathIdentity;
	readonly profile: ManagedGcProtocolPathIdentity;
	readonly sessionsRoot: ManagedGcProtocolPathIdentity;
	readonly scope: ManagedGcProtocolPathIdentity;
	readonly binding: ManagedGcProtocolFileSnapshot;
	readonly protocol: ManagedGcProtocolPathIdentity;
	readonly protocolMtimeNs: string;
	readonly protocolCtimeNs: string;
	readonly protocolMode: number;
	readonly directories: readonly ManagedGcProtocolDirectorySnapshot[];
}

export interface ManagedGcProtocolScopeInput {
	readonly scopePath: string;
	readonly scopeIdentity: ManagedGcProtocolPathIdentity;
	readonly bindingIdentity: ManagedGcProtocolFileSnapshot;
	readonly protocolIdentity: ManagedGcProtocolScopeSnapshot["protocol"] & {
		readonly mtimeNs: string;
		readonly ctimeNs: string;
		readonly mode: number;
	};
}

export type ManagedGcProtocolScopeInspector = (
	inputs: readonly ManagedGcProtocolScopeInput[],
) => Promise<readonly ManagedGcProtocolScopeSnapshot[]>;

/**
 * Opaque managed writer authority captured by a trusted destination. The open
 * transaction must use this authority rather than reacquiring its root from a
 * pathname after resume inspection.
 */
export interface ManagedCandidateWriteAuthority {
	readonly rootAuthority: ManagedDirectoryRoot;
	readonly retainedAuthority?: RecoveryFsRoot;
	readonly retainedDirectory?: string;
}

const managedRoots = new WeakMap<ManagedScope, ReturnType<typeof prepareManagedDirectoryRoot>>();

const managedDirectoryIdentities = new WeakMap<ManagedScope, ManagedDirectoryIdentity>();
const managedDirectoryAuthorities = new WeakMap<ManagedScope, RecoveryFsRoot | undefined>();
const boundManagedWriteAuthorities = new WeakMap<ManagedScope, ManagedCandidateWriteAuthority>();
const readManagedGcScopeIdentities = new WeakMap<
	ManagedScope,
	{
		readonly configuredRoot: { readonly path: string; readonly identity: ManagedDirectoryIdentity };
		readonly profile: { readonly path: string; readonly identity: ManagedDirectoryIdentity };
		readonly sessions: { readonly path: string; readonly identity: ManagedDirectoryIdentity };
	}
>();

function bindManagedWriteAuthority(scope: ManagedScope, authority: ManagedCandidateWriteAuthority): void {
	if (
		authority.retainedAuthority &&
		authority.retainedDirectory !== undefined &&
		path.resolve(authority.retainedDirectory) === path.resolve(scope.directoryPath)
	) {
		new ManagedSessionDescendantStore(authority.rootAuthority, scope.directoryPath, {
			authority: authority.retainedAuthority,
			authorityBaseDir: scope.directoryPath,
		}).assertBound();
	} else {
		assertManagedDirectoryRoot(authority.rootAuthority);
	}
	managedRoots.set(scope, authority.rootAuthority);
	boundManagedWriteAuthorities.set(scope, authority);
}

export function managedScopePlatform(scope: ManagedScope): NodeJS.Platform {
	if (ManagedSessionScopeTestHooks.platform !== undefined) return ManagedSessionScopeTestHooks.platform;
	return scope.platform === "win32" || process.platform === "win32" ? "win32" : process.platform;
}

function captureScopeManagedDirectoryIdentity(
	scope: ManagedScope,
	pathname: string,
	stat: fs.BigIntStats,
): ManagedDirectoryIdentity {
	return captureManagedDirectoryIdentity(
		pathname,
		stat,
		managedScopePlatform(scope),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
}

/**
 * Revalidate a managed directory against its captured identity.
 *
 * A same-inode directory on a different `dev` is the shape a remount, drive-letter
 * change or volume-serial change leaves behind (#6750). On Windows the stable
 * Volume GUID path identifies the volume independently of its serial; accept the
 * serial renumbering only when that volume identity still matches. POSIX and any
 * volume-identity mismatch stay refused.
 */
function revalidateManagedDirectoryIdentity(
	scope: ManagedScope,
	pathname: string,
	current: fs.BigIntStats,
	expected: ManagedDirectoryIdentity,
): ManagedDirectoryIdentity {
	const platform = managedScopePlatform(scope);
	const validation = validateManagedDirectoryIdentity(
		pathname,
		current,
		expected,
		platform,
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (validation.match === "same") return expected;
	if (validation.match === "volume_renumbered") {
		if (
			platform === "win32" &&
			validation.identity.volumeGuid !== undefined &&
			path.resolve(pathname) === path.resolve(scope.directoryPath)
		) {
			recordVerifiedWindowsSerialRenumbering(scope, {
				volumeGuid: validation.identity.volumeGuid,
				previousDev: expected.dev,
				currentDev: validation.identity.dev,
			});
		}
		return validation.identity;
	}
	if (validation.match === "volume_changed") throw new Error("volume_identity_changed");
	throw new Error("Managed session directory changed");
}

/** A prepared scope is a retained authority boundary, not a path that may be re-adopted. */
function assertRetainedManagedDirectoryIdentity(scope: ManagedScope): void {
	const expected = managedDirectoryIdentities.get(scope);
	if (!expected) return;
	const current = fs.lstatSync(scope.directoryPath, { bigint: true });
	const refreshed = revalidateManagedDirectoryIdentity(scope, scope.directoryPath, current, expected);
	if (refreshed !== expected) managedDirectoryIdentities.set(scope, refreshed);
}

export function managedDirectoryAuthorityForScope(scope: ManagedScope): RecoveryFsRoot | undefined {
	if (!managedDirectoryAuthorities.has(scope)) throw new Error("Managed session directory authority was not prepared");
	return managedDirectoryAuthorities.get(scope);
}

export function managedDirectoryIdentityForScope(scope: ManagedScope): ManagedDirectoryIdentity {
	const identity = managedDirectoryIdentities.get(scope);
	if (!identity) throw new Error("Managed session directory identity was not prepared");
	return identity;
}

function configuredRootPath(scope: ManagedScope): string {
	let candidate = pathIsWithin(scope.agentDir, scope.sessionsRoot) ? scope.agentDir : path.dirname(scope.sessionsRoot);
	const suffix: string[] = [];
	for (;;) {
		try {
			const stat = fs.lstatSync(candidate);
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe configured root: ${candidate}`);
			const canonical = fs.realpathSync.native(candidate);
			return suffix.length === 0 ? canonical : path.join(canonical, ...suffix);
		} catch (error) {
			if (!hasFsCode(error, "ENOENT")) throw error;
			const parent = path.dirname(candidate);
			if (parent === candidate) throw new Error("Configured managed root is unavailable.");
			suffix.unshift(path.basename(candidate));
			candidate = parent;
		}
	}
}

function scopeRoot(scope: ManagedScope, policy: ManagedSessionSecurityPolicy = "default") {
	const bound = boundManagedWriteAuthorities.get(scope);
	if (bound) {
		bindManagedWriteAuthority(scope, bound);
		return bound.rootAuthority;
	}
	const retained = managedRoots.get(scope);
	if (retained) {
		const refreshed = revalidateManagedDirectoryRoot(retained);
		if (refreshed !== retained) managedRoots.set(scope, refreshed);
		return refreshed;
	}
	const root = prepareManagedDirectoryRoot(configuredRootPath(scope), policy);
	managedRoots.set(scope, root);
	return root;
}

export function managedRootForScope(scope: ManagedScope) {
	return scopeRoot(scope);
}

export type ManagedMigrationPolicy = "copy-retain" | "disabled";

/**
 * Fixed, path-free identity tokens thrown as plain errors by the managed
 * storage guards (`assertManagedPathIdentity`). They carry no pathname, so
 * propagating them keeps startup redaction intact while telling the operator
 * which invariant actually failed instead of a blanket `binding_invalid`.
 */
const managedScopeIdentityFailureCodes = new Set([
	"identity_mismatch",
	"volume_identity_changed",
	"reparse_point",
	"not_directory",
	"not_file",
]);

/**
 * Fixed, path-free tokens from the replacement-cleanup receipt preflight that
 * runs before every no-replace publish. A stale receipt the preflight refuses
 * (for example one whose filename encodes a device number that changed after a
 * reboot, #6820) blocks an otherwise healthy binding publish; reporting it as
 * `binding_invalid` sends operators to the binding instead of the receipt.
 */
const managedScopeReceiptFailureCodes = new Set(["managed_replace_cleanup_receipt_invalid"]);

/**
 * Fixed, path-free errno tokens. A managed scope that fails to prepare because
 * another process holds the object (AV scanners, indexers, cloud-sync agents)
 * is operationally distinct from a corrupted binding, and only the errno
 * distinguishes them. Node places the pathname in `.message`/`.path`, never in
 * `.code`, so the token alone is safe to surface.
 */
const managedScopeErrnoFailureCodes = new Set([
	"EACCES",
	"EPERM",
	"EBUSY",
	"EROFS",
	"ENOSPC",
	"EMFILE",
	"ENFILE",
	"ELOOP",
	"ENOTDIR",
]);

const managedScopeFailureCodes = new Set<ManagedScopeErrorCode>([
	"atomic_unavailable",
	"invalid_request",
	"permission_denied",
	"durability_failed",
	"durability_not_provable",
	"migration_busy",
	"managed_gc_journal_capacity_exceeded",
	"capacity_exceeded",
]);

function isManagedGcJournalCapacityError(error: unknown): boolean {
	return error instanceof Error && error.message === "managed_gc_journal_capacity_exceeded";
}

/**
 * A scope whose directory outgrew a scan budget. The binding is untouched and
 * canonical; only the surrounding entry count is over budget, so this must not
 * be reported as binding corruption.
 */
function isManagedScopeCapacityMessage(message: string): boolean {
	return message === "artifact_capacity_exceeded" || message === "managed_replace_cleanup_receipt_limit_exceeded";
}

/**
 * Recover the path-free classification for a failure that carries no security
 * classification of its own.
 *
 * `managedScopeFailureCodes` deliberately stays out of this: those tokens are
 * already reported through `code`, and the `code`/`classification` split is
 * pinned behaviour. This only rescues the identity and errno failures that
 * otherwise reach the operator as an undifferentiated `binding_invalid`.
 */
function managedScopeResidualClassification(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	if (managedScopeIdentityFailureCodes.has(error.message)) return error.message;
	if (managedScopeReceiptFailureCodes.has(error.message)) return error.message;
	const errno = (error as NodeJS.ErrnoException).code;
	return errno !== undefined && managedScopeErrnoFailureCodes.has(errno) ? errno : undefined;
}

/**
 * Preserve a recognized native/publication failure as its own error code.
 *
 * Collapsing every unrecognized message into `binding_invalid` misreports
 * unrelated failures — a `content_too_large` tree snapshot, for example — as a
 * corrupt binding, which sends operators to delete a healthy binding file.
 */
function managedScopeErrorCode(message: string): ManagedScopeErrorCode {
	if (message === "content_too_large" || isManagedScopeCapacityMessage(message)) return "capacity_exceeded";
	return managedScopeFailureCodes.has(message as ManagedScopeErrorCode)
		? (message as ManagedScopeErrorCode)
		: "binding_invalid";
}

function managedScopeFailureCause(error: unknown): { readonly classification: string } {
	const security = managedSecurityFailureClassification(error);
	if (security) return { classification: security };
	const residual = managedScopeResidualClassification(error);
	if (residual) return { classification: residual };
	return {
		classification: managedScopeErrorCode(error instanceof Error ? error.message : ""),
	};
}

function managedScopeFailureMessage(error: unknown, fallback: string): string {
	const classification = managedSecurityFailureClassification(error);
	if (classification) return classification;
	if (!(error instanceof Error)) return fallback;
	if (error.message === "content_too_large" || isManagedScopeCapacityMessage(error.message)) return error.message;
	if (managedScopeFailureCodes.has(error.message as ManagedScopeErrorCode)) return error.message;
	return managedScopeResidualClassification(error) ?? fallback;
}

export type ManagedOpenFailure =
	| "migration_busy"
	| "binding_conflict"
	| "binding_invalid"
	| "destination_conflict"
	| "source_changed"
	| "unsafe_artifacts"
	| "artifact_capacity_exceeded"
	| "managed_gc_journal_capacity_exceeded"
	| "durability_failed"
	| "atomic_unavailable"
	| "permission_denied"
	| "invalid_request"
	| "durability_not_provable"
	| "migration_retired"
	| "session_live"
	| "legacy_migration_disabled"
	| "managed_storage_unsupported";

export interface ManagedOpenRecovery {
	readonly code: "unverified_windows_serial_rebind";
	readonly message: string;
	readonly receiptPath: string;
}

export type ManagedOpenCandidateResult =
	| {
			kind: "opened";
			path: string;
			candidate: ManagedCandidate;
			migrated: boolean;
			recovery?: ManagedOpenRecovery;
	  }
	| { kind: "error"; code: ManagedOpenFailure; message: string };

export type ManagedDeleteCandidateResult =
	| { kind: "deleted"; tombstonePath: string }
	| { kind: "already_deleted"; tombstonePath: string }
	| {
			kind: "cleanup_pending";
			tombstonePath: string;
			phase: "artifacts" | "transcript";
			message: string;
			/** True only after a verified transcript unlink, never from tombstone publication. */
			transcriptUnlinked: boolean;
	  }
	| { kind: "error"; code: ManagedOpenFailure; message: string };

export interface TranscriptDeleteIdentity extends SessionStorageFileIdentity {
	/** Digest of the authorized sidecar tree, or null for explicit absence. */
	readonly artifacts: string | null;
}

export interface VerifiedManagedDeleteExpectation {
	readonly path: string;
	readonly sessionId: string;
	readonly identity: TranscriptDeleteIdentity;
	readonly assertNoLiveOwner?: () => void;
	readonly spillAuthorization?: SessionDerivedArtifactsAuthorization;
}

function matchesVerifiedManagedDelete(
	candidate: ManagedCandidate,
	expected: VerifiedManagedDeleteExpectation,
): boolean {
	return (
		path.resolve(candidate.path) === path.resolve(expected.path) &&
		path.resolve(candidate.identity.canonicalPath) === path.resolve(expected.path) &&
		candidate.sessionId === expected.sessionId &&
		candidate.identity.dev === expected.identity.dev &&
		candidate.identity.ino === expected.identity.ino &&
		candidate.identity.size === expected.identity.size &&
		candidate.identity.mtimeNs === expected.identity.mtimeNs &&
		candidate.identity.sha256 === expected.identity.sha256 &&
		candidate.identity.nlink === 1n &&
		(expected.identity.nlink === undefined || expected.identity.nlink === 1n)
	);
}

/**
 * Compare a persisted tombstone target with the single target prepared under the
 * operation lock. The tombstone parser does not restore `nlink`; the live file's
 * single-link requirement is verified against the actual file instead.
 */
function matchesVerifiedManagedDeleteRecord(recorded: RetiredTarget, prepared: RetiredTarget): boolean {
	return (
		path.resolve(recorded.path) === path.resolve(prepared.path) &&
		path.resolve(recorded.identity.canonicalPath) === path.resolve(prepared.identity.canonicalPath) &&
		recorded.sessionId === prepared.sessionId &&
		recorded.cwd === prepared.cwd &&
		recorded.provenance === prepared.provenance &&
		recorded.identity.sessionId === prepared.identity.sessionId &&
		recorded.identity.dev === prepared.identity.dev &&
		recorded.identity.ino === prepared.identity.ino &&
		recorded.identity.size === prepared.identity.size &&
		recorded.identity.mtimeNs === prepared.identity.mtimeNs &&
		recorded.identity.sha256 === prepared.identity.sha256 &&
		recorded.artifactsAbsentAtAuthorization === prepared.artifactsAbsentAtAuthorization &&
		deepSame(recorded.expectedArtifactsIdentity, prepared.expectedArtifactsIdentity) &&
		deepSame(recorded.expectedArtifactsTree, prepared.expectedArtifactsTree) &&
		deepSame(recorded.spillCleanup, prepared.spillCleanup) &&
		deepSame(recorded.spillRetry, prepared.spillRetry) &&
		sameDeletionEvidence(recorded.taskArtifactOwnerDeletionEvidence, prepared.taskArtifactOwnerDeletionEvidence)
	);
}

function cleanupReceiptOperationKeys(name: string): readonly [string, string] | undefined {
	const match = /^([a-f0-9]{64})\.([a-f0-9]{64})\.cleanup-/u.exec(name);
	return match ? [match[1]!, match[2]!] : undefined;
}

/** Refuse paired, retired, or partially recovered state before this request can authorize it. */
function assertFreshVerifiedManagedDelete(
	scope: ManagedScope,
	candidate: ManagedCandidate,
	tombstone: string,
	published?: { pending?: string },
): void {
	const allowed = published ? path.resolve(tombstone) : undefined;
	if (!allowed && fs.existsSync(tombstone)) throw new Error("source_changed");
	const directory = path.dirname(tombstone);
	const operation = stableOperationName(candidate);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		names = [];
	}
	for (const name of names) {
		const pathname = path.join(directory, name);
		if (allowed && (path.resolve(pathname) === allowed || pathname === published?.pending)) continue;
		if (name.includes(".cleanup-")) {
			const keys = cleanupReceiptOperationKeys(name);
			if (keys ? keys[0] === operation || keys[1] === operation : name.includes(operation))
				throw new Error("source_changed");
			continue;
		}
		if (!name.endsWith(".json")) continue;
		const targets = retiredTargets(scope, pathname);
		if (
			targets?.some(
				target => sameCandidate(target, candidate) || path.resolve(target.path) === path.resolve(candidate.path),
			)
		)
			throw new Error("source_changed");
	}
	let parentNames: string[];
	try {
		parentNames = fs.readdirSync(path.dirname(candidate.path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		parentNames = [];
	}
	if (parentNames.some(name => name.startsWith(`.gjc-delete-${operation}-`))) throw new Error("source_changed");
}

async function deleteSessionVerifiedWithFence(
	flow: ManagedVerifiedDeleteTestEvent["flow"],
	stage: ManagedVerifiedDeleteTestEvent["stage"],
	lock: ManagedStorageLock,
	target: VerifiedSessionDeleteTarget,
	scope: ManagedScope,
	retiredTarget: RetiredTarget,
	verifyAuthority?: () => void,
	isScrubbedNamespace?: (alias: string) => boolean,
	verifyTranscriptDeletionAuthority?: () => void,
): Promise<VerifiedSessionDeleteResult> {
	lock.assertOwned();
	verifyAuthority?.();
	const hook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
	if (hook) await hook({ flow, stage });
	lock.assertOwned();
	verifyAuthority?.();
	const ownerFields = await managedGcOwnerDeleteFields(scope, retiredTarget, lock);
	assertOwnerTranscriptLocator(target, ownerFields.taskArtifactOwnerDeletionEvidence, scope);
	lock.assertOwned();
	verifyAuthority?.();
	return new FileSessionStorage().deleteSessionVerified(
		{
			...target,
			...ownerFields,
			...(retiredTarget.verifiedDeletion === true ? { retainTranscriptProof: true as const } : {}),
		},
		managedGcProtocolInspectorForLock(scope, lock),
		verifyTranscriptDeletionAuthority ?? verifyAuthority,
		isScrubbedNamespace,
	);
}

/**
 * The persistence-transaction lock directory for one managed session.
 *
 * Pass the managed session directory that holds the transcripts
 * (`ManagedScope.directoryPath`, equivalently the storage session directory): not
 * the sessions root above it and not a transcript path. The result is
 * `<session directory>/.gjc-managed-session-internal/locks`, the directory GC
 * inventories, and it may not exist yet.
 *
 * The exclusion token is (this directory, logical session id), so two opens that
 * derive different directories stop excluding each other without any error. That is
 * why this is derived here instead of from a caller's cwd. Canonicalization collapses
 * aliased spellings of the deepest existing ancestor, but it falls back to a lexical
 * path when directory identity is unavailable, so the returned string is not by
 * itself proof that two spellings collapsed.
 */
export function managedSessionTransactionLocksDirectory(sessionDirectory: string): string {
	return path.join(canonicalizeTrustedPath(sessionDirectory), MANAGED_INTERNAL_DIRECTORY, MANAGED_LOCKS_DIRECTORY);
}

/** Resolve a scope for a synchronous write without mutating an existing ACL mismatch. */
export function resolveManagedScopeForWrite(input: ManagedScopeInput): ManagedScopeResolution {
	return resolveManagedScopeInternal(input, true);
}

/** Resolve only an existing, authenticated v2 scope; this path never initializes or repairs storage. */
export function resolveManagedGcScopeForRead(input: ManagedScopeInput): ManagedScopeResolution {
	const resolved = resolveManagedScope(input);
	if (resolved.kind === "error") return resolved;
	const scope = resolved.scope;
	try {
		const rootPath = configuredRootPath(scope);
		if (
			path.resolve(scope.agentDir) !== scope.agentDir ||
			path.resolve(scope.sessionsRoot) !== scope.sessionsRoot ||
			path.dirname(scope.directoryPath) !== scope.sessionsRoot ||
			scope.directoryName !== `v2-${scopeDigest(scope.platform, scope.canonicalCwd)}`
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		const platform = managedScopePlatform(scope);
		const captureDirectory = (pathname: string) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("managed_gc_scope_authority_mismatch");
			const security = validateNativeSecurityResult(
				verifyExistingManagedScopeDirectory(pathname),
				"verify",
				"directory",
			);
			if (!security.ok) throw new Error("managed_gc_scope_authority_mismatch");
			return { path: pathname, identity: captureScopeManagedDirectoryIdentity(scope, pathname, stat) };
		};
		const configuredRoot = captureDirectory(rootPath);
		const profile = captureDirectory(scope.agentDir);
		const sessions = captureDirectory(scope.sessionsRoot);
		const scopeDirectory = captureDirectory(scope.directoryPath);
		const rootAuthority = managedDirectoryRoot(rootPath);
		if (
			rootAuthority.canonicalPath !== rootPath ||
			rootAuthority.dev !== configuredRoot.identity.dev ||
			rootAuthority.ino !== configuredRoot.identity.ino ||
			(rootAuthority.fileId !== configuredRoot.identity.fileId &&
				(rootAuthority.fileId !== undefined || configuredRoot.identity.fileId !== undefined))
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		const bindingPath = path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
		const binding = captureManagedFileNoFollow(bindingPath);
		if (validateBindingRaw(scope, binding.bytes.toString("utf8")))
			throw new Error("managed_gc_scope_authority_mismatch");
		const revalidate = <T extends { path: string; identity: ManagedDirectoryIdentity }>(expected: T): T => {
			const current = fs.lstatSync(expected.path, { bigint: true });
			const validation = validateManagedDirectoryIdentity(
				expected.path,
				current,
				expected.identity,
				platform,
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
			);
			if (validation.match === "same") return expected;
			if (validation.match === "volume_renumbered") return { ...expected, identity: validation.identity };
			throw new Error("managed_gc_scope_authority_mismatch");
		};
		const verifiedConfiguredRoot = revalidate(configuredRoot);
		const verifiedProfile = revalidate(profile);
		const verifiedSessions = revalidate(sessions);
		const verifiedScopeDirectory = revalidate(scopeDirectory);
		managedRoots.set(scope, rootAuthority);
		managedDirectoryIdentities.set(scope, verifiedScopeDirectory.identity);
		managedDirectoryAuthorities.set(scope, undefined);
		readManagedGcScopeIdentities.set(scope, {
			configuredRoot: verifiedConfiguredRoot,
			profile: verifiedProfile,
			sessions: verifiedSessions,
		});
		return resolved;
	} catch (error) {
		return {
			kind: "error",
			code: "binding_invalid",
			message: "The existing managed GC read authority could not be verified.",
			cause: { classification: managedScopeResidualClassification(error) ?? "managed_gc_scope_authority_mismatch" },
		};
	}
}

function fsyncManagedParent(pathname: string): void {
	if (process.platform === "win32") return;
	let parent = path.dirname(pathname);
	for (;;) {
		let descriptor: number;
		try {
			descriptor = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
		} catch (error) {
			if (hasFsCode(error, "ENOENT") && path.dirname(parent) !== parent) {
				parent = path.dirname(parent);
				continue;
			}
			throw new Error("durability_failed", { cause: error });
		}
		try {
			fs.fsyncSync(descriptor);
		} catch (error) {
			throw new Error("durability_failed", { cause: error });
		} finally {
			fs.closeSync(descriptor);
		}
		return;
	}
}

export function canonicalBindingOpenFlags(platform: NodeJS.Platform = process.platform): number {
	return (platform === "win32" ? fs.constants.O_RDWR : fs.constants.O_RDONLY) | fs.constants.O_NOFOLLOW;
}

export function fsyncCanonicalBinding(
	bindingPath: string,
	expected: string,
	platform: NodeJS.Platform = process.platform,
): void {
	let captured: ManagedFileSnapshot;
	try {
		captured = captureManagedFileNoFollow(bindingPath);
	} catch {
		throw new Error("binding_invalid");
	}
	if (captured.bytes.toString("utf8") !== expected) throw new Error("binding_invalid");
	let descriptor: number | undefined;
	try {
		// Bun on Windows rejects fsync on a read-only file descriptor with EPERM.
		// The managed binding is owner-writable, so reopen it read/write only for the durability fence.
		descriptor = fs.openSync(bindingPath, canonicalBindingOpenFlags());
		const before = fs.fstatSync(descriptor, { bigint: true });
		if (
			canonicalDeviceId(before.dev, platform) !== captured.identity.dev ||
			canonicalFileId(before.ino) !== captured.identity.ino ||
			before.size !== BigInt(captured.identity.size) ||
			before.mtimeNs !== captured.identity.mtimeNs
		)
			throw new Error("binding_invalid");
		fs.fsyncSync(descriptor);
		const after = fs.fstatSync(descriptor, { bigint: true });
		if (
			canonicalDeviceId(after.dev, platform) !== captured.identity.dev ||
			canonicalFileId(after.ino) !== captured.identity.ino ||
			after.size !== BigInt(captured.identity.size) ||
			after.mtimeNs !== captured.identity.mtimeNs
		)
			throw new Error("binding_invalid");
	} catch (error) {
		if (error instanceof Error && error.message === "binding_invalid") throw error;
		throw new Error("durability_failed", { cause: error });
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
	fsyncManagedParent(bindingPath);
	let recaptured: ManagedFileSnapshot;
	try {
		recaptured = captureManagedFileNoFollow(bindingPath);
	} catch {
		throw new Error("binding_invalid");
	}
	if (
		recaptured.bytes.toString("utf8") !== expected ||
		recaptured.identity.dev !== captured.identity.dev ||
		recaptured.identity.ino !== captured.identity.ino ||
		recaptured.identity.size !== captured.identity.size ||
		recaptured.identity.mtimeNs !== captured.identity.mtimeNs
	)
		throw new Error("binding_invalid");
}

export async function ensureManagedScope(
	scope: ManagedScope,
	policy: ManagedSessionSecurityPolicy = "default",
): Promise<ManagedScopeResolution> {
	try {
		assertRetainedManagedDirectoryIdentity(scope);
		const root = scopeRoot(scope, policy);
		ensureManagedDirectory(scope.sessionsRoot, root, policy);
		ensureManagedDirectory(scope.directoryPath, root, policy);
		const bindingPath = path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
		const binding = `${JSON.stringify(bindingFor(scope))}\n`;
		let bindingCollision = false;
		try {
			await publishManagedFileNoReplace(bindingPath, new TextEncoder().encode(binding), undefined, root, policy);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "destination_conflict") throw error;
			bindingCollision = true;
		}
		const validated = validateExistingBinding(scope);
		if (validated) return validated;
		if (bindingCollision) fsyncCanonicalBinding(bindingPath, binding, managedScopePlatform(scope));

		const preparedDirectory = fs.lstatSync(scope.directoryPath, { bigint: true });
		if (!preparedDirectory.isDirectory() || preparedDirectory.isSymbolicLink()) throw new Error("reparse_point");
		managedDirectoryIdentities.set(
			scope,
			captureScopeManagedDirectoryIdentity(scope, scope.directoryPath, preparedDirectory),
		);
		if (!managedDirectoryAuthorities.has(scope)) {
			const authority = boundManagedWriteAuthorities.get(scope);
			const retainedAuthority =
				authority?.retainedAuthority &&
				authority.retainedDirectory !== undefined &&
				path.resolve(authority.retainedDirectory) === path.resolve(scope.directoryPath)
					? authority.retainedAuthority
					: retainManagedDirectoryAuthority(root, scope.directoryPath, managedDirectoryIdentityForScope(scope));
			assertRetainedManagedDirectoryIdentity(scope);
			managedDirectoryAuthorities.set(scope, retainedAuthority);
		}
		return { kind: "resolved", scope };
	} catch (error) {
		const publication = error instanceof ManagedPublishError ? error : undefined;
		const message =
			publication?.classification ??
			managedScopeFailureMessage(error, "The managed scope could not be initialized.");
		const code = managedScopeErrorCode(message);
		return {
			kind: "error",
			code,
			message,
			cause: publication
				? { classification: publication.classification, diagnostic: publication.diagnostic }
				: managedScopeFailureCause(error),
		};
	}
}

/**
 * Re-apply owner-only security to every descendant of a managed scope directory.
 *
 * A managed scope can accumulate group/other-readable descendants when a
 * different code path writes into it without the secured managed-storage
 * helpers — notably the resident-cache `EphemeralBlobStore` created on the
 * explicit session path. The managed-tree snapshot fails closed on the first
 * such descendant (`mode_mismatch`), which would otherwise abort launch with an
 * uncaught exception. Re-securing the tree in place lets a drifted scope
 * recover on the next launch instead of trapping the user behind a fatal error.
 */
/** Re-secure owner-only modes under a managed directory (exported for legacy-local migration). */
export function resecureOwnerOnlyManagedTree(directory: string): void {
	reapplyOwnerOnlyManagedTree(directory);
}

function reapplyOwnerOnlyManagedTree(directory: string): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const child = path.join(directory, entry.name);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(child);
		} catch {
			continue;
		}
		if (stat.isSymbolicLink()) continue;
		if (stat.isDirectory()) {
			reapplyOwnerOnlyManagedTree(child);
			assertOwnerOnlyApplied(child, "directory");
		} else if (stat.isFile()) {
			assertOwnerOnlyApplied(child, "file");
		}
	}
	assertOwnerOnlyApplied(directory, "directory");
}

/** Apply and verify owner-only mode/ACL; throw mode_mismatch (or native code) on failure. */
function assertOwnerOnlyApplied(pathname: string, kind: "directory" | "file"): void {
	const native = nativeScope();
	const applied = native.applyOwnerOnlyPathSecurity(pathname, kind);
	if (!applied || typeof applied !== "object" || (applied as { ok?: unknown }).ok !== true) {
		const code =
			applied && typeof applied === "object" && typeof (applied as { code?: unknown }).code === "string"
				? (applied as { code: string }).code
				: "mode_mismatch";
		throw new Error(code);
	}
	const verified = native.verifyOwnerOnlyPathSecurity(pathname, kind);
	if (!verified || typeof verified !== "object" || (verified as { ok?: unknown }).ok !== true) {
		const code =
			verified && typeof verified === "object" && typeof (verified as { code?: unknown }).code === "string"
				? (verified as { code: string }).code
				: "mode_mismatch";
		throw new Error(code);
	}
}

/**
 * Bound the synchronous mode-only self-heal walk so `session/new` latency stays
 * independent of the on-disk size of a scope's `v2-<cwd>` tree. A heavily used
 * scope holds every past session's transcripts plus resident-cache blobs, and an
 * unbounded `lstat` walk on every prepare made `session/new` take ~16s on a 12 GB
 * `~/.gjc` (#5565). This is a defense-in-depth mode self-heal, not the primary
 * owner-only-on-write guarantee, so the *synchronous* detection is budgeted:
 * truncating it never blocks launch. Detection walks entries in `readdir` order
 * (freshest writes land near the top on most filesystems), so the common drift
 * source is caught in-budget. Anything past the budget is NOT assumed
 * owner-only — a bounded, streaming background self-heal
 * (`runDeferredOwnerOnlySelfHeal`) finishes the tail off the critical path.
 *
 * The owner-only *guarantee* for managed content is not this walk: it is enforced
 * per-write by the secured storage helpers (see `openManagedStore`). This walk is
 * best-effort repair of drift introduced by non-managed writers. Because the tail
 * repair is asynchronous, a truncated scan does not itself prove the tail is
 * owner-only; the contract it upholds is that the tail is eventually repaired and
 * that a *provable* failure of that repair — an unrepairable path
 * (`pendingDeferredOwnerOnlyRepairFailures`) or an aborted traversal
 * (`deferredOwnerOnlySelfHealTraversalFailures`) — fails the next prepare closed
 * rather than reporting success over an uninspected or still-drifted tail.
 */
export const OWNER_ONLY_SELF_HEAL_MAX_ENTRIES = 8192;
export const OWNER_ONLY_SELF_HEAL_MAX_DURATION_MS = 500;

interface OwnerOnlySelfHealBudget {
	deadline: number;
	remaining: number;
}

/** A managed directory queued for enumeration, tagged with the identity that classified it. */
interface OwnerOnlyDirRef {
	pathname: string;
	dev: bigint;
	ino: bigint;
}

type OwnerOnlyClassification = { kind: "descend"; dev: bigint; ino: bigint } | { kind: "leaf" } | { kind: "skip" };

/**
 * Classify a managed descendant, recording group/other-readable drift. For a
 * directory it also returns the (dev, ino) identity from the same `lstat`, so a
 * later no-follow re-open can prove the directory was not replaced out from under
 * the walk before it is enumerated (see `opendirIfUnchanged`).
 */
function classifyOwnerOnlyEntry(pathname: string, drifted: string[]): OwnerOnlyClassification {
	let stat: fs.BigIntStats;
	try {
		stat = fs.lstatSync(pathname, { bigint: true });
	} catch {
		return { kind: "skip" };
	}
	if (stat.isSymbolicLink()) return { kind: "skip" };
	if ((stat.mode & 0o077n) !== 0n) drifted.push(pathname);
	return stat.isDirectory() ? { kind: "descend", dev: stat.dev, ino: stat.ino } : { kind: "leaf" };
}

/**
 * Open a queued managed directory for enumeration only if it is still the exact
 * directory the walk classified. A managed scope is same-user writable, so a
 * concurrent process can replace a queued directory with a symlink (or a
 * different directory) between the classifying `lstat` and this open — and both
 * walks pop/yield across that window.
 *
 * A bare `lstat(path)` check followed by `opendirSync(path)` is a check-then-use
 * race: `opendirSync` *follows* a symlink final component, so a pathname swapped
 * to a symlink after the check enumerates outside the retained scope. Instead,
 * bind the identity to the descriptor we actually open: `O_NOFOLLOW` refuses a
 * symlinked final component outright, `O_DIRECTORY` refuses a non-directory, and
 * the `fstat` on that descriptor (not on a pathname that may already have been
 * swapped) proves it is the exact directory the walk classified before any entry
 * is read. Returns `null` on any mismatch or error; the caller skips that
 * subtree. Windows lacks `O_NOFOLLOW`/`O_DIRECTORY` and reaches this walk only
 * under the fail-closed verify-first policy, so it keeps the pathname check.
 */
function opendirIfUnchanged(ref: OwnerOnlyDirRef): fs.Dir | null {
	if (process.platform === "win32") return opendirIfUnchangedByPath(ref);
	// Prove the opened descriptor's identity no-follow, so a symlink or
	// different-directory swap of the pathname cannot be opened or enumerated.
	let fd: number;
	try {
		fd = fs.openSync(ref.pathname, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
	} catch {
		return null;
	}
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== ref.dev || stat.ino !== ref.ino) return null;
	} catch {
		return null;
	} finally {
		fs.closeSync(fd);
	}
	// The descriptor proved identity a moment ago; open the enumeration stream and
	// re-verify no-follow that the pathname still resolves to that same inode, so a
	// swap in the narrow reopen gap is caught before any entry is enumerated. Entry
	// names are always rejoined to `ref.pathname` (never a stream-resolved path) by
	// the caller, so even a transient swap cannot escape the classified directory.
	let dir: fs.Dir;
	try {
		dir = fs.opendirSync(ref.pathname);
	} catch {
		return null;
	}
	try {
		const recheck = fs.lstatSync(ref.pathname, { bigint: true });
		if (recheck.isSymbolicLink() || !recheck.isDirectory() || recheck.dev !== ref.dev || recheck.ino !== ref.ino) {
			dir.closeSync();
			return null;
		}
	} catch {
		dir.closeSync();
		return null;
	}
	return dir;
}

/** Windows check-then-open fallback (no `O_NOFOLLOW`/`O_DIRECTORY`); reached only under fail-closed verify-first. */
function opendirIfUnchangedByPath(ref: OwnerOnlyDirRef): fs.Dir | null {
	let stat: fs.BigIntStats;
	try {
		stat = fs.lstatSync(ref.pathname, { bigint: true });
	} catch {
		return null;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== ref.dev || stat.ino !== ref.ino) return null;
	try {
		return fs.opendirSync(ref.pathname);
	} catch {
		return null;
	}
}

/**
 * Bounded, streaming mode-only walk for managed-scope prepare self-heal.
 *
 * Enumerates every directory with a streaming `opendir` iterator instead of
 * `readdirSync`, so a single flat directory with millions of children never
 * materializes at once (bounded synchronous latency and memory). Collects the
 * group/other-readable descendants seen within the entry/time budget rather than
 * throwing on the first, so the caller can repair exactly those paths.
 *
 * Avoids snapshotManagedTree("") which races concurrent session writers (#3906).
 *
 * `complete` is `false` when the budget was exhausted before the walk finished:
 * an empty `drifted` then means "none found within budget", not a proven
 * owner-only tree, and the caller must schedule the deferred tail repair.
 */
function collectOwnerOnlyModeDrift(
	root: string,
	budget: OwnerOnlySelfHealBudget,
): { drifted: string[]; complete: boolean } {
	const drifted: string[] = [];
	const rootClass = classifyOwnerOnlyEntry(root, drifted);
	if (rootClass.kind !== "descend") return { drifted, complete: true };
	// Explicit DFS stack of directory refs; only one directory iterator is open at
	// a time and it is closed before the next is opened. Each ref carries the
	// identity captured when the directory was classified so `opendirIfUnchanged`
	// can refuse to follow a concurrent replacement.
	const stack: OwnerOnlyDirRef[] = [{ pathname: root, dev: rootClass.dev, ino: rootClass.ino }];
	while (stack.length > 0) {
		const ref = stack.pop() as OwnerOnlyDirRef;
		const dir = opendirIfUnchanged(ref);
		// A null open means this queued directory was replaced, became a symlink, or
		// grew inaccessible between classification and open: its subtree was never
		// enumerated, so this scan did NOT cover the tree. Report incomplete — rather
		// than skipping it as if clean — so the caller schedules the deferred tail
		// walk and the descendants under `ref` stay unverified until a walk actually
		// reaches them.
		if (dir === null) return { drifted, complete: false };
		try {
			let entry = dir.readSync();
			while (entry !== null) {
				if (budget.remaining <= 0 || Date.now() >= budget.deadline) return { drifted, complete: false };
				budget.remaining -= 1;
				const child = path.join(ref.pathname, entry.name);
				const childClass = classifyOwnerOnlyEntry(child, drifted);
				if (childClass.kind === "descend")
					stack.push({ pathname: child, dev: childClass.dev, ino: childClass.ino });
				entry = dir.readSync();
			}
		} finally {
			dir.closeSync();
		}
	}
	return { drifted, complete: true };
}

/** Re-secure owner-only mode on a single drifted managed path (throws on failure). */
function resecureOwnerOnlyPath(pathname: string): void {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(pathname);
	} catch {
		return;
	}
	if (stat.isSymbolicLink()) return;
	assertOwnerOnlyApplied(pathname, stat.isDirectory() ? "directory" : "file");
}

/**
 * Best-effort variant for the background walk: a concurrent writer must not crash
 * it, but a genuine repair failure must not be silently dropped either. For a
 * descendant past the synchronous budget, this deferred tail is the ONLY
 * enforcement step, so a failed repair is recorded in `failures` — the next
 * prepare observes it, retries, and fails closed rather than reporting success
 * over a descendant that is still group/other-readable.
 */
function resecureOwnerOnlyPathQuietly(pathname: string, failures: string[]): void {
	try {
		resecureOwnerOnlyPath(pathname);
	} catch (error) {
		failures.push(pathname);
		logger.debug("Deferred managed-scope owner-only repair failed; will retry on next prepare", {
			pathname,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Entries inspected between event-loop yields in the deferred background walk. */
const OWNER_ONLY_DEFERRED_SELF_HEAL_SLICE = OWNER_ONLY_SELF_HEAL_MAX_ENTRIES;

/**
 * Finish the owner-only self-heal that the budgeted synchronous walk truncated.
 *
 * Walks the *entire* scope tree — again with streaming `opendir` enumeration so a
 * flat high-fan-out directory stays bounded — repairing each drifted descendant
 * as it is found, and yields to the event loop every slice so it never blocks
 * `session/new` or the ACP server the way the original unbounded walk did.
 */
async function runDeferredOwnerOnlySelfHeal(root: string, failures: string[]): Promise<void> {
	// Yield before touching the tree so scheduling never runs a walk slice on the
	// `session/new` tick — the whole tail repair stays off the critical path.
	await new Promise<void>(resolve => setImmediate(resolve));
	const rootDrift: string[] = [];
	const rootClass = classifyOwnerOnlyEntry(root, rootDrift);
	for (const pathname of rootDrift) resecureOwnerOnlyPathQuietly(pathname, failures);
	if (rootClass.kind !== "descend") return;
	const stack: OwnerOnlyDirRef[] = [{ pathname: root, dev: rootClass.dev, ino: rootClass.ino }];
	let sliceRemaining = OWNER_ONLY_DEFERRED_SELF_HEAL_SLICE;
	while (stack.length > 0) {
		const ref = stack.pop() as OwnerOnlyDirRef;
		const dir = opendirIfUnchanged(ref);
		// A null open leaves this directory's descendants unvisited, so the tail this
		// walk exists to enforce was not fully traversed. Throw — like a `Dir.readSync`
		// failure below — so the scheduler's `.catch` records a traversal failure
		// (`traversed = false`) instead of the walk finishing as if the tree were
		// fully covered.
		if (dir === null)
			throw Object.assign(
				new Error("opendir_null: directory identity changed or became inaccessible during traversal"),
				{ code: "ENOENT" },
			);
		try {
			let entry = dir.readSync();
			while (entry !== null) {
				const child = path.join(ref.pathname, entry.name);
				const childDrift: string[] = [];
				const childClass = classifyOwnerOnlyEntry(child, childDrift);
				for (const pathname of childDrift) resecureOwnerOnlyPathQuietly(pathname, failures);
				if (childClass.kind === "descend")
					stack.push({ pathname: child, dev: childClass.dev, ino: childClass.ino });
				if (--sliceRemaining <= 0) {
					await new Promise<void>(resolve => setImmediate(resolve));
					sliceRemaining = OWNER_ONLY_DEFERRED_SELF_HEAL_SLICE;
				}
				entry = dir.readSync();
			}
		} finally {
			dir.closeSync();
		}
	}
}

/** In-flight deferred self-heals, keyed by resolved scope directory to dedupe. */
const pendingDeferredOwnerOnlySelfHeals = new Map<string, Promise<void>>();

/**
 * Scopes whose most recent deferred self-heal left at least one descendant it
 * could not re-secure (resolved scope directory → the still-drifted paths). This
 * deferred tail is the sole enforcement for descendants past the synchronous
 * budget, so a failure here must not be discarded: the next prepare for the scope
 * retries these paths and fails closed if they still cannot be made owner-only.
 */
const pendingDeferredOwnerOnlyRepairFailures = new Map<string, string[]>();

/**
 * Scopes whose most recent deferred self-heal aborted on a *traversal*-level
 * filesystem failure — a `Dir.readSync`/iterator or close error, as opposed to
 * one path's repair, which `resecureOwnerOnlyPathQuietly` records separately. The
 * walk then stopped mid-tree, so the tail past the synchronous budget was never
 * inspected and the traversal must not be recorded as having completed. The scope
 * stays marked here until a later walk reaches the end of the tree (or a
 * synchronous scan covers it in full), which also keeps a partial walk from
 * clearing repair failures it never got far enough to re-examine.
 */
const deferredOwnerOnlySelfHealTraversalFailures = new Set<string>();

/**
 * Schedule (at most one per scope) a background self-heal of the tail the budget
 * skipped.
 *
 * Scheduling is deliberately NOT suppressed by a time-based cooldown on the last
 * completed walk. This is only reached when the synchronous scan truncated, and a
 * truncated scan is fresh evidence that the tail is unverified *now*: a managed
 * scope is same-user writable, so a new group/other-readable descendant can land
 * past the scan prefix moments after a walk completes. Suppressing on elapsed
 * time alone would let that prepare return success over a tree nobody inspected,
 * and there is no cheap unchanged-tree signal at the scan boundary that could
 * prove otherwise — verifying the tail *is* the walk. The in-flight dedupe above
 * still bounds this to one concurrent traversal per scope.
 */
function scheduleDeferredOwnerOnlySelfHeal(directory: string): void {
	const key = path.resolve(directory);
	if (pendingDeferredOwnerOnlySelfHeals.has(key)) return;
	const failures: string[] = [];
	let traversed = true;
	const task = runDeferredOwnerOnlySelfHeal(directory, failures).catch(error => {
		// The walk stopped mid-tree, so the tail it exists to enforce was never
		// inspected. Recording this as a completed traversal would both discard that
		// fact and let the empty `failures` list clear repair failures the aborted
		// walk never reached.
		traversed = false;
		logger.debug("Deferred managed-scope owner-only self-heal failed", {
			directory,
			error: error instanceof Error ? error.message : String(error),
		});
	});
	pendingDeferredOwnerOnlySelfHeals.set(key, task);
	void task.finally(() => {
		// Preserve an unrepairable tail so the next prepare fails closed; clear any
		// prior failure only once a walk has actually traversed the whole scope.
		if (failures.length > 0) pendingDeferredOwnerOnlyRepairFailures.set(key, failures);
		else if (traversed) pendingDeferredOwnerOnlyRepairFailures.delete(key);
		if (traversed) deferredOwnerOnlySelfHealTraversalFailures.delete(key);
		else deferredOwnerOnlySelfHealTraversalFailures.add(key);
		if (pendingDeferredOwnerOnlySelfHeals.get(key) === task) pendingDeferredOwnerOnlySelfHeals.delete(key);
	});
}

/** Number of scopes with an in-flight deferred owner-only self-heal (test/shutdown observability). */
export function pendingDeferredOwnerOnlySelfHealCount(): number {
	return pendingDeferredOwnerOnlySelfHeals.size;
}

/** Number of scopes with a recorded deferred owner-only repair failure (test/shutdown observability). */
export function pendingDeferredOwnerOnlyRepairFailureCount(): number {
	return pendingDeferredOwnerOnlyRepairFailures.size;
}

/** Number of scopes whose deferred walk aborted before traversing the tree (test/shutdown observability). */
export function pendingDeferredOwnerOnlyTraversalFailureCount(): number {
	return deferredOwnerOnlySelfHealTraversalFailures.size;
}

/** Await every in-flight deferred owner-only self-heal (deterministic teardown/shutdown). */
export async function drainDeferredOwnerOnlySelfHeals(): Promise<void> {
	while (pendingDeferredOwnerOnlySelfHeals.size > 0) {
		await Promise.all([...pendingDeferredOwnerOnlySelfHeals.values()]);
	}
}

/**
 * Detect and repair owner-only mode drift under a prepared managed scope.
 *
 * Repair is targeted: only the specific descendants found group/other-readable
 * within the budget are re-secured — never the whole scope — so one early
 * readable blob cannot trigger an unbounded re-secure plus another full walk.
 * When the budget truncates the scan, a bounded background self-heal finishes the
 * remaining tail so a drifted file beyond the scan prefix is still repaired
 * rather than silently accepted as owner-only.
 */
export function selfHealOwnerOnlyModeDrift(directory: string, policy: ManagedSessionSecurityPolicy): void {
	const key = path.resolve(directory);
	// A prior deferred repair that could not restore owner-only mode is the only
	// enforcement for its descendants. Retry it before this writer proceeds and
	// fail closed if it still cannot be secured, so a discarded background repair
	// never surfaces as an apparently successful prepare (the base implementation
	// likewise failed closed rather than accepting a group/other-readable tree).
	const priorFailures = pendingDeferredOwnerOnlyRepairFailures.get(key);
	if (priorFailures !== undefined) {
		const stillDrifted: string[] = [];
		let firstError: unknown;
		for (const pathname of priorFailures) {
			try {
				resecureOwnerOnlyPath(pathname);
			} catch (error) {
				stillDrifted.push(pathname);
				firstError ??= error;
			}
		}
		if (stillDrifted.length > 0) {
			pendingDeferredOwnerOnlyRepairFailures.set(key, stillDrifted);
			throw firstError instanceof Error ? firstError : new Error("mode_mismatch");
		}
		pendingDeferredOwnerOnlyRepairFailures.delete(key);
	}
	// A prior deferred walk that aborted mid-traversal left the tail past the
	// synchronous budget uninspected — unverified state, not a proven owner-only
	// tree. Consult it alongside the repair-failure record above: if this prepare's
	// own synchronous scan also cannot reach the end of the tree (below), reporting
	// success would accept that uninspected tail. The marker is cleared only by a
	// walk — synchronous or deferred — that actually traverses to the end.
	const priorTraversalFailure = deferredOwnerOnlySelfHealTraversalFailures.has(key);
	const budget: OwnerOnlySelfHealBudget = {
		deadline: Date.now() + OWNER_ONLY_SELF_HEAL_MAX_DURATION_MS,
		remaining: OWNER_ONLY_SELF_HEAL_MAX_ENTRIES,
	};
	const startedAt = Date.now();
	const { drifted, complete } = collectOwnerOnlyModeDrift(directory, budget);
	// A verify-first policy demands proof before trust: it must not self-heal, and
	// an incomplete scan cannot furnish that proof — fail closed on either.
	const failClosed = process.platform === "win32" && policy === "windows-existing-verify-first";
	if (drifted.length > 0) {
		if (failClosed) throw new Error("mode_mismatch");
		for (const pathname of drifted) resecureOwnerOnlyPath(pathname);
	}
	if (!complete) {
		if (failClosed) throw new Error("mode_mismatch");
		scheduleDeferredOwnerOnlySelfHeal(directory);
		logger.debug("Managed scope owner-only self-heal walk truncated; deferred repair scheduled", {
			directory,
			elapsedMs: Date.now() - startedAt,
			maxDurationMs: OWNER_ONLY_SELF_HEAL_MAX_DURATION_MS,
			maxEntries: OWNER_ONLY_SELF_HEAL_MAX_ENTRIES,
		});
		// The tail is still unverified: a prior deferred walk aborted before reaching
		// it and this synchronous scan truncated short of it too. Fail closed rather
		// than report success over an uninspected tail; the deferred walk scheduled
		// just above will clear the traversal-failure marker once it completes, so a
		// later prepare recovers on its own.
		if (priorTraversalFailure) throw new Error("mode_mismatch");
		return;
	}
	// This scan reached the end of the tree, so the tail an earlier aborted deferred
	// walk left uninspected has now been inspected and repaired synchronously.
	deferredOwnerOnlySelfHealTraversalFailures.delete(key);
}

/**
 * True when a managed setup error reflects a fixable owner-only *mode* drift
 * (group/other permission bits) rather than an ownership or identity change.
 * Only mode drift can be self-healed by re-applying owner-only permissions.
 */
export function isRecoverableOwnerOnlyModeDrift(error: unknown): boolean {
	const message = error instanceof Error ? error.message : "";
	return message === "mode_mismatch" || message.endsWith(": mode_mismatch");
}

type ManagedScopePrepareStage =
	| "retained_identity"
	| "root_authority"
	| "sessions_root"
	| "scope_directory"
	| "scope_identity"
	| "retained_authority"
	| "store"
	| "binding_publish"
	| "binding_read"
	| "binding_validate"
	| "scope_revalidate"
	| "internal_directory"
	| "locks_directory"
	| "receipts_directory"
	| "tombstones_directory";

/** Synchronously create and validate the v2 binding before a default session writer exists. */
export function prepareManagedSessionScopeForWriteSync(
	scope: ManagedScope,
	policy: ManagedSessionSecurityPolicy = "default",
	authority?: ManagedCandidateWriteAuthority,
): ManagedScopeResolution {
	let stage: ManagedScopePrepareStage = "retained_identity";
	try {
		assertRetainedManagedDirectoryIdentity(scope);
		stage = "root_authority";
		const root = authority?.rootAuthority ?? scopeRoot(scope, policy);
		if (authority) bindManagedWriteAuthority(scope, authority);
		stage = "sessions_root";
		ensureManagedDirectory(scope.sessionsRoot, root, policy);
		stage = "scope_directory";
		ensureManagedDirectory(scope.directoryPath, root, policy);
		stage = "scope_identity";
		const preparedDirectory = fs.lstatSync(scope.directoryPath, { bigint: true });
		if (!preparedDirectory.isDirectory() || preparedDirectory.isSymbolicLink())
			throw new Error("Managed session directory changed");
		const preparedIdentity = captureScopeManagedDirectoryIdentity(scope, scope.directoryPath, preparedDirectory);
		stage = "retained_authority";
		const retainedAuthority =
			authority?.retainedAuthority &&
			authority.retainedDirectory !== undefined &&
			path.resolve(authority.retainedDirectory) === path.resolve(scope.directoryPath)
				? authority.retainedAuthority
				: retainManagedDirectoryAuthority(root, scope.directoryPath, preparedIdentity);
		const buildStore = () =>
			new ManagedSessionDescendantStore(
				root,
				scope.directoryPath,
				retainedAuthority ? { authority: retainedAuthority, authorityBaseDir: scope.directoryPath } : undefined,
				policy,
			);
		stage = "store";
		// This must precede the first managed-store mutation: binding publication
		// reconciles receipts with the normal 50k fail-closed bound, while an older
		// macOS scope can contain only proven, terminal zero-byte remnants above it.
		reapScrubbedProtocolRemnantsSync(scope.directoryPath);
		let store: ManagedSessionDescendantStore;
		const openManagedStore = (): ManagedSessionDescendantStore => {
			const next = buildStore();
			// #3951 root-store identity binding no longer walks the managed tree on
			// construct, so mode drift no longer surfaces as mode_mismatch there.
			// Detect and repair group/other-readable descendants with a bounded,
			// streaming mode-only walk — do NOT call snapshotManagedTree("") here:
			// that reintroduces concurrent-writer identity_mismatch races (#3906)
			// that break SessionManager.moveTo / move.
			//
			// This walk is bounded best-effort defense-in-depth, NOT the owner-only
			// guarantee itself: every managed write below goes through the secured
			// storage helpers (`ensureManagedDirectory`, `store.publish*`), which
			// apply and verify owner-only mode on each object they create, so managed
			// writes are owner-only at the write boundary regardless of the walk. The
			// walk only heals drift left by non-managed writers (e.g. the resident
			// cache) into the scope. A completed synchronous scan holds this prepare
			// until the whole tree is inspected; a truncated scan hands the tail to a
			// bounded background self-heal, and a *provable* failure of that deferred
			// enforcement (an unrepairable path or an aborted traversal) fails the
			// next prepare closed rather than silently accepting a drifted tail.
			if (retainedAuthority) selfHealOwnerOnlyModeDrift(scope.directoryPath, policy);
			return next;
		};
		store = openManagedStore();
		const binding = new TextEncoder().encode(`${JSON.stringify(bindingFor(scope))}\n`);
		stage = "binding_publish";
		try {
			store.publishNoReplaceSync(MANAGED_SESSION_BINDING_FILE, binding);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "destination_conflict") throw error;
		}
		stage = "binding_read";
		const capturedBinding = store.readExpected(MANAGED_SESSION_BINDING_FILE);
		if (!capturedBinding) throw new Error("Managed scope binding is unavailable");
		stage = "binding_validate";
		const validated = validateBindingRaw(scope, capturedBinding.bytes.toString("utf8"));
		managedDirectoryAuthorities.set(scope, retainedAuthority);
		stage = "scope_revalidate";
		const directoryStat = fs.lstatSync(scope.directoryPath, { bigint: true });
		const revalidatedIdentity = revalidateManagedDirectoryIdentity(
			scope,
			scope.directoryPath,
			directoryStat,
			preparedIdentity,
		);
		managedDirectoryIdentities.set(scope, revalidatedIdentity);
		if (validated) {
			if (validated.kind !== "error") throw new Error("Unexpected managed scope binding result");
			return {
				...validated,
				cause: { classification: validated.code, diagnostic: "prepare:binding_validate" },
			};
		}
		const internal = managedInternalDirectory(scope);
		stage = "internal_directory";
		ensureManagedDirectory(internal, root, policy);
		stage = "locks_directory";
		ensureManagedDirectory(path.join(internal, MANAGED_LOCKS_DIRECTORY), root, policy);
		stage = "receipts_directory";
		ensureManagedDirectory(path.join(internal, MANAGED_RECEIPTS_DIRECTORY), root, policy);
		stage = "tombstones_directory";
		ensureManagedDirectory(path.join(internal, MANAGED_TOMBSTONES_DIRECTORY), root, policy);
		reapScrubbedProtocolRemnantsSync(scope.directoryPath);
		reapScrubbedProtocolRemnantsSync(
			path.join(internal, MANAGED_LOCKS_DIRECTORY),
			SCRUBBED_REMNANT_MIN_AGE_MS,
			isManagedGcLockRoleName,
		);
		return { kind: "resolved", scope };
	} catch (error) {
		const publication = error instanceof ManagedPublishError ? error : undefined;
		const message =
			publication?.classification ?? managedScopeFailureMessage(error, "Managed write protocol setup failed.");
		const code = managedScopeErrorCode(message);

		return {
			kind: "error",
			code,
			message,
			cause: publication
				? { classification: publication.classification, diagnostic: publication.diagnostic }
				: { ...managedScopeFailureCause(error), diagnostic: `prepare:${stage}` },
		};
	}
}

const MANAGED_LOCKS_DIRECTORY = "locks";

function expectedFailure(error: unknown): ManagedOpenFailure {
	const message = error instanceof Error ? error.message : "";
	return message === "migration_busy" ||
		message === "binding_conflict" ||
		message === "binding_invalid" ||
		message === "destination_conflict" ||
		message === "source_changed" ||
		message === "unsafe_artifacts" ||
		message === "artifact_capacity_exceeded" ||
		message === "managed_gc_journal_capacity_exceeded" ||
		message === "durability_failed" ||
		message === "atomic_unavailable" ||
		message === "permission_denied" ||
		message === "invalid_request" ||
		message === "durability_not_provable" ||
		message === "migration_retired" ||
		message === "session_live"
		? message
		: "managed_storage_unsupported";
}

function sameCandidate(left: ManagedCandidate, right: ManagedCandidate): boolean {
	return (
		left.path === right.path &&
		left.identity.dev === right.identity.dev &&
		left.identity.ino === right.identity.ino &&
		left.identity.size === right.identity.size &&
		left.identity.mtimeNs === right.identity.mtimeNs &&
		left.identity.sha256 === right.identity.sha256
	);
}

function matchesExpectedResumeIdentity(candidate: ManagedCandidate, expected: ResumeSessionIdentity): boolean {
	return (
		path.resolve(candidate.identity.canonicalPath) === path.resolve(expected.canonicalPath) &&
		candidate.identity.sessionId === expected.sessionId &&
		candidate.identity.dev === expected.dev &&
		candidate.identity.ino === expected.ino &&
		candidate.identity.size === expected.size &&
		candidate.identity.mtimeMs === expected.mtimeMs &&
		candidate.identity.mtimeNs === expected.mtimeNs &&
		candidate.identity.sha256 === expected.sha256
	);
}

function revalidatePickerConsent(
	scope: ManagedScope,
	candidate: ManagedCandidate,
	expectedIdentity: ResumeSessionIdentity,
): ManagedCandidate {
	const current = validateCandidateForScope(scope, candidate);
	if (!current || !matchesExpectedResumeIdentity(current, expectedIdentity)) throw new Error("source_changed");
	return current;
}

function preparedReceiptMatches(
	receiptPath: string,
	scope: ManagedScope,
	source: ManagedCandidate,
	destination: { path: string; sessionId: string; cwd: string },
	artifactPlan: DetachedArtifactRoot | undefined,
): boolean {
	try {
		const record = JSON.parse(captureManagedFileNoFollow(receiptPath).bytes.toString("utf8")) as Record<
			string,
			unknown
		>;
		const recordedSource = record.source as Record<string, unknown> | undefined;
		const recordedDestination = record.destination as Record<string, unknown> | undefined;
		const quarantine = record.sourceArtifactQuarantine as Record<string, unknown> | undefined;
		const identity = quarantine?.identity as Record<string, unknown> | undefined;
		return (
			record.schemaVersion === 2 &&
			record.state === "prepared" &&
			record.policy === "copy-retain" &&
			record.scope === scopeDigest(scope.platform, scope.canonicalCwd) &&
			Array.isArray(record.artifactManifest) &&
			record.artifactManifest.length === 0 &&
			recordedSource?.path === source.path &&
			recordedSource.sessionId === source.sessionId &&
			recordedSource.sha256 === source.identity.sha256 &&
			(recordedSource.identity as Record<string, unknown> | undefined)?.dev === String(source.identity.dev) &&
			(recordedSource.identity as Record<string, unknown> | undefined)?.ino === String(source.identity.ino) &&
			(recordedSource.identity as Record<string, unknown> | undefined)?.size === source.identity.size &&
			(recordedSource.identity as Record<string, unknown> | undefined)?.mtimeNs ===
				String(source.identity.mtimeNs) &&
			recordedDestination?.path === destination.path &&
			recordedDestination.sessionId === destination.sessionId &&
			recordedDestination.header instanceof Object &&
			(recordedDestination.header as Record<string, unknown>).id === destination.sessionId &&
			(recordedDestination.header as Record<string, unknown>).cwd === destination.cwd &&
			(artifactPlan
				? quarantine?.path === artifactPlan.originalPath &&
					quarantine.detachedPath === artifactPlan.detachedPath &&
					identity?.dev === String(artifactPlan.identity.dev) &&
					identity.ino === String(artifactPlan.identity.ino) &&
					identity.size === String(artifactPlan.identity.size) &&
					identity.mtimeNs === String(artifactPlan.identity.mtimeNs) &&
					JSON.stringify(artifactTreeSnapshot(quarantine.tree)) === JSON.stringify(artifactPlan.tree)
				: quarantine === undefined)
		);
	} catch {
		return false;
	}
}

type RetiredTarget = ManagedCandidate & {
	readonly verifiedDeletion?: true;
	readonly taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
	/** Windows volume GUID captured when retirement was authorized. */
	readonly volumeGuid?: string;
	/** Full ReFS/NTFS directory file identifier captured with the volume GUID. */
	readonly directoryFileId?: string;
	/** Persisted device id before an accepted same-volume serial renumbering. */
	readonly persistedDev?: bigint;
	readonly artifactsAbsentAtAuthorization?: true;
	readonly expectedArtifactsIdentity?: SessionStorageFileIdentity;
	readonly expectedArtifactsTree?: NativeDirectoryTreeSnapshot;
	readonly spillCleanup?: SessionDerivedSpillJournal;
	readonly spillRetry?: ManagedRetryPointer;
};

function targetDeviceIdMatches(value: unknown, target: RetiredTarget, platform: NodeJS.Platform): boolean {
	return (
		persistedDeviceIdMatches(value, target.identity.dev, platform) ||
		(target.persistedDev !== undefined && persistedDeviceIdMatches(value, target.persistedDev, platform))
	);
}

function targetDeviceIdBigIntMatches(value: bigint, target: RetiredTarget): boolean {
	const platform = ManagedSessionScopeTestHooks.platform ?? process.platform;
	const canonical = (input: bigint): bigint => {
		try {
			return canonicalPersistedDeviceId(input, platform);
		} catch {
			return input;
		}
	};
	const parsed = canonical(value);
	return (
		parsed === canonical(target.identity.dev) ||
		(target.persistedDev !== undefined && parsed === canonical(target.persistedDev))
	);
}

function reconcilePersistedTargetDevice(value: bigint, target: RetiredTarget): bigint {
	return target.persistedDev !== undefined &&
		target.persistedDev !== target.identity.dev &&
		value === target.persistedDev
		? target.identity.dev
		: value;
}

function reconcilePersistedTargetDeviceString(value: string, target: RetiredTarget, platform: NodeJS.Platform): string {
	let parsed: bigint;
	try {
		parsed = canonicalPersistedDeviceId(BigInt(value), platform);
	} catch {
		return value;
	}
	return reconcilePersistedTargetDevice(parsed, target).toString();
}

export function rebindArtifactTreeDevices(
	tree: NativeDirectoryTreeSnapshot,
	persistedDev: bigint,
	liveDev: bigint,
	platform: NodeJS.Platform = process.platform,
): NativeDirectoryTreeSnapshot {
	const persisted = canonicalPersistedDeviceId(persistedDev, platform);
	const live = canonicalPersistedDeviceId(liveDev, platform);
	if (persisted === live) return tree;
	const liveString = live.toString();
	const rebindValue = (value: string): string => {
		let parsed: bigint;
		try {
			parsed = canonicalPersistedDeviceId(BigInt(value), platform);
		} catch {
			return value;
		}
		return parsed === persisted ? liveString : value;
	};
	return {
		...tree,
		rootDev: rebindValue(tree.rootDev),
		entries: tree.entries.map(entry => {
			const dev = rebindValue(entry.dev);
			return dev === entry.dev ? entry : { ...entry, dev, quarantineDev: entry.quarantineDev ?? entry.dev };
		}),
	};
}

function reconcileArtifactTreeTargetDevices(
	tree: NativeDirectoryTreeSnapshot | undefined,
	target: RetiredTarget,
	platform: NodeJS.Platform,
): NativeDirectoryTreeSnapshot | undefined {
	if (!tree || target.persistedDev === undefined || target.persistedDev === target.identity.dev) return tree;
	return rebindArtifactTreeDevices(tree, target.persistedDev, target.identity.dev, platform);
}

const MANAGED_GC_RETIREMENT_PREFIX = "gc-retirement-";

/**
 * Lock names GC inventory accepts in the managed locks directory.
 *
 * GC inventories every file under `locks/` and refuses names it cannot classify,
 * so any new lock role must be registered here or GC aborts for the whole scope.
 * The transaction lease name comes from the owning module so the two cannot drift.
 */
export function isManagedGcLockRoleName(name: string): boolean {
	if (/^(?:[a-f0-9]{64}|gc-retirement-[a-f0-9]{64})\.lock$/u.test(name)) return true;
	// Built by slicing rather than by interpolating into a RegExp: this runs once per
	// lock file inside the inventory loop, and an escaped prefix can never widen the set.
	const suffix = ".lock";
	if (!name.endsWith(suffix)) return false;
	const stem = name.slice(0, -suffix.length);
	if (!stem.startsWith(MANAGED_SESSION_TRANSACTION_LOCK_PREFIX)) return false;
	return /^[a-f0-9]{64}$/u.test(stem.slice(MANAGED_SESSION_TRANSACTION_LOCK_PREFIX.length));
}

const MANAGED_GC_RETIREMENT_RECEIPTS = `${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_RECEIPTS_DIRECTORY}`;
const MANAGED_GC_RETIREMENT_LOCKS = `${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_LOCKS_DIRECTORY}`;
// History capacity is shared by every transcript in one scope, so publishers must share one lease.
const MANAGED_GC_RETIREMENT_SCOPE_LOCK_NAME = `${MANAGED_GC_RETIREMENT_PREFIX}${createHash("sha256")
	.update("managed-gc-retirement-scope-lock-v1", "utf8")
	.digest("hex")}`;
interface ManagedGcTrustedScope {
	readonly root: ManagedDirectoryRoot;
	readonly retainedAuthority: RecoveryFsRoot | undefined;
	readonly identity: { readonly dev: bigint; readonly ino: bigint };
	readonly policy: ManagedSessionSecurityPolicy;
	readonly ownerContext: TaskArtifactOwnerStorageContext;
}
function managedGcTrustedScope(scope: ManagedScope): ManagedGcTrustedScope {
	const root = managedRoots.get(scope);
	const configuration = managedScopeConfiguration(scope);
	if (!root || !managedDirectoryIdentities.has(scope) || !configuration || !managedDirectoryAuthorities.has(scope))
		throw new Error("managed_gc_scope_authority_unavailable");
	if (
		scope.agentDir !== configuration.agentDir ||
		scope.sessionsRoot !== configuration.sessionsRoot ||
		scope.canonicalCwd !== configuration.canonicalCwd ||
		scope.directoryName !== configuration.directoryName ||
		scope.directoryPath !== configuration.directoryPath ||
		scope.platform !== configuration.platform ||
		scope.apiVersion !== 1 ||
		scope.layoutVersion !== MANAGED_SESSION_LAYOUT_VERSION ||
		scope.identityVersion !== MANAGED_SESSION_IDENTITY_VERSION
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	const policy: ManagedSessionSecurityPolicy =
		scope.platform === "win32" ? "windows-existing-verify-first" : "default";
	assertManagedDirectoryRoot(root);
	managedDirectoryIdentityForScope(scope);
	assertRetainedManagedDirectoryIdentity(scope);
	const identity = managedDirectoryIdentityForScope(scope);
	const readIdentities = readManagedGcScopeIdentities.get(scope);
	if (readIdentities) {
		for (const expected of [readIdentities.configuredRoot, readIdentities.profile, readIdentities.sessions]) {
			const current = fs.lstatSync(expected.path, { bigint: true });
			const match = matchManagedDirectoryIdentity(
				expected.path,
				current,
				expected.identity,
				managedScopePlatform(scope),
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
			);
			if (match !== "same" && match !== "volume_renumbered") throw new Error("managed_gc_scope_authority_mismatch");
		}
		for (const pathname of [
			readIdentities.configuredRoot.path,
			readIdentities.profile.path,
			readIdentities.sessions.path,
		]) {
			const verified = validateNativeSecurityResult(
				verifyExistingManagedScopeDirectory(pathname),
				"verify",
				"directory",
			);
			if (!verified.ok) throw new Error("managed_gc_scope_authority_mismatch");
		}
	}
	return {
		root,
		retainedAuthority: managedDirectoryAuthorities.get(scope),
		identity,
		policy,
		ownerContext: Object.freeze({
			rootAuthority: root,
			sessionsRoot: scope.sessionsRoot,
			securityPolicy: policy,
			profileAgentDir: scope.agentDir,
		}),
	};
}
/** Build owner-storage authority only from a previously prepared trusted managed scope. */
export function taskArtifactOwnerStorageContextForScope(scope: ManagedScope): TaskArtifactOwnerStorageContext {
	return managedGcTrustedScope(scope).ownerContext;
}

function managedGcOwnerCleanupAuthority(scope: ManagedScope, lock: ManagedStorageLock): ManagedGcOwnerCleanupAuthority {
	return {
		agentDir: scope.agentDir,
		sessionsRoot: scope.sessionsRoot,
		directoryPath: scope.directoryPath,
		storageContext: taskArtifactOwnerStorageContextForScope(scope),
		inspectProtocol: managedGcProtocolInspectorForLock(scope, lock),
		assertOwned: () => lock.assertOwned(),
		assertRemovalFence: (fence, transcriptPath) => {
			lock.assertOwned();
			assertManagedGcRemovalAbsent(scope, fence, transcriptPath);
			lock.assertOwned();
		},
		bindTarget: transcriptPath => bindManagedGcSessionRetirementTarget(scope, transcriptPath),
		readReceipt: async transcriptPath => {
			lock.assertOwned();
			const receipt = await readManagedGcSessionRetirementReceipt(scope, transcriptPath, false);
			lock.assertOwned();
			return receipt;
		},
		publishReceipt: async (receipt, removal) => {
			lock.assertOwned();
			const published = await publishRetirementState(scope, receipt, "managed-delete", removal);
			lock.assertOwned();
			return published;
		},
		findCompletedRetirement: async (evidence, exceptTranscriptPath) => {
			lock.assertOwned();
			const receipts = await discoverManagedGcSessionRetirementReceipts({
				agentDir: scope.agentDir,
				sessionsRoot: scope.sessionsRoot,
			});
			lock.assertOwned();
			const match = receipts.find(
				({ scope: source, receipt }) =>
					source.agentDir === scope.agentDir &&
					source.sessionsRoot === scope.sessionsRoot &&
					source.directoryPath !== scope.directoryPath &&
					receipt.transcriptPath !== exceptTranscriptPath &&
					receipt.state === "owner_retired" &&
					receipt.taskArtifactOwnerRetirementOutcome?.kind === "completed" &&
					sameDeletionEvidence(receipt.taskArtifactOwnerDeletionEvidence, evidence),
			);
			return match
				? {
						scope: {
							agentDir: match.scope.agentDir,
							sessionsRoot: match.scope.sessionsRoot,
							directoryPath: match.scope.directoryPath,
						},
						receipt: match.receipt,
					}
				: undefined;
		},
	};
}

function hasUnsupportedLegacyOwnerTarget(scope: ManagedScope, target: RetiredTarget): boolean {
	return hasUnsupportedLegacyOwnerTargetInternal(scope.directoryPath, target);
}

async function prepareManagedGcOwnerTargets(
	scope: ManagedScope,
	targets: readonly RetiredTarget[],
	lock: ManagedStorageLock,
	freshApproval = false,
): Promise<RetiredTarget[]> {
	return prepareManagedGcOwnerTargetsInternal(managedGcOwnerCleanupAuthority(scope, lock), targets, freshApproval);
}

async function managedGcOwnerDeleteFields(
	scope: ManagedScope,
	target: RetiredTarget,
	lock: ManagedStorageLock,
): Promise<ManagedGcOwnerDeleteFields> {
	return managedGcOwnerDeleteFieldsInternal(managedGcOwnerCleanupAuthority(scope, lock), target);
}

interface PreparedManagedGcRemoval {
	readonly fence: LegacyArtifactGcFence;
	readonly plan?: ManagedGcArtifactPlan;
	readonly state?: ManagedGcSessionRetirementReceipt["state"];
}

function managedGcObserveScopeForFence(
	scope: ManagedScope,
	fence: LegacyArtifactGcFence,
	transcriptPath: string,
	allowedNames?: ReadonlySet<string>,
): void {
	let directory: fs.Dir;
	try {
		directory = fs.opendirSync(scope.directoryPath);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) throw new Error("artifact_quarantine_unattributed");
		throw error;
	}
	let observed = 0;
	try {
		for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
			if (++observed > MANAGED_ARTIFACT_MAX_FILES) managedGcJournalCapacity();
			if (allowedNames?.has(entry.name)) continue;
			fence.observeScope([entry.name], transcriptPath);
			if (fence.reason) throw new Error(fence.reason);
		}
	} finally {
		directory.closeSync();
	}
}

function managedGcRemovalAbsentRefusal(fence: LegacyArtifactGcFence, transcriptPath: string): string | undefined {
	return fence.recheckRemoved(transcriptPath);
}

function assertManagedGcPreparedPreamble(
	scope: ManagedScope,
	prepared: PreparedManagedGcRemoval,
	transcriptPath: string,
	allowedNames?: ReadonlySet<string>,
): void {
	managedGcObserveScopeForFence(scope, prepared.fence, transcriptPath, allowedNames);
	// v2 plans (including directory:null) authorize an exact root. v1 has no
	// attribution, so scope names above are the only bounded quarantine check.
	if (prepared.plan) {
		const refusal = prepared.fence.recheck(transcriptPath);
		if (refusal) throw new Error(refusal);
		if (
			prepared.state === "prepared" &&
			prepared.plan.directory &&
			!fs.lstatSync(transcriptPath.slice(0, -".jsonl".length), { throwIfNoEntry: false })
		)
			throw new Error("artifact_removal_effect_unknown");
	}
}

function assertManagedGcRemovalAbsent(scope: ManagedScope, fence: LegacyArtifactGcFence, transcriptPath: string): void {
	managedGcObserveScopeForFence(scope, fence, transcriptPath);
	const refusal = managedGcRemovalAbsentRefusal(fence, transcriptPath);
	if (refusal) throw new Error(refusal);
}

function managedGcPreparedArtifactEffectVerifier(
	scope: ManagedScope,
	prepared: PreparedManagedGcRemoval,
	transcriptPath: string,
	allowedNames: ReadonlySet<string>,
	plannedArtifactsPath: string,
): () => void {
	const artifactRoot = transcriptPath.slice(0, -6);
	return () => {
		const root = fs.lstatSync(artifactRoot, { bigint: true, throwIfNoEntry: false });
		if (root) {
			managedGcObserveScopeForFence(scope, prepared.fence, transcriptPath, allowedNames);
			if (prepared.plan) {
				const refusal = prepared.fence.recheck(transcriptPath);
				if (refusal) throw new Error(refusal);
			} else if (prepared.fence.reason) {
				throw new Error(prepared.fence.reason);
			}
			return;
		}
		const detached = [plannedArtifactsPath, `${plannedArtifactsPath}.removing`].some(pathname =>
			fs.lstatSync(pathname, { throwIfNoEntry: false }),
		);
		if (detached) {
			managedGcObserveScopeForFence(scope, prepared.fence, transcriptPath, allowedNames);
			if (prepared.fence.reason) throw new Error(prepared.fence.reason);
			return;
		}
		const plannedDirectory = prepared.plan?.directory;
		if (plannedDirectory && !prepared.fence.removedPlan(transcriptPath, plannedDirectory))
			throw new Error("artifact_removal_effect_unknown");
		assertManagedGcRemovalAbsent(scope, prepared.fence, transcriptPath);
	};
}

function managedGcPendingArtifactNames(
	scope: ManagedScope,
	receipts: readonly (CleanupReceipt | undefined)[],
	retainedProof?: { readonly path: string },
): ReadonlySet<string> {
	const names = new Set<string>();
	const add = (pathname: string | undefined): void => {
		if (!pathname || path.dirname(pathname) !== scope.directoryPath) return;
		const base = path.basename(pathname);
		const stem = base.endsWith(".removing") ? base.slice(0, -".removing".length) : base;
		names.add(stem);
		names.add(`${stem}.removing`);
	};
	for (const receipt of receipts) {
		if (!receipt) continue;
		add(receipt.plannedArtifactsPath);
		add(receipt.detachedArtifactsPath);
		add(receipt.retainedArtifactsSuccessorPath);
		add(receipt.retainedArtifactsPlaceholderPath);
		add(receipt.retainedArtifactsUnknownPath);
	}
	add(retainedProof?.path);
	return names;
}

function assertManagedGcArtifactsRemovedState(
	scope: ManagedScope,
	transcriptPath: string,
	prepared: ManagedGcSessionRetirementReceipt,
	removal: LegacyArtifactGcFence | undefined,
	currentState: ManagedGcSessionRetirementState,
): void {
	const fence = removal ?? new LegacyArtifactGcFence();
	fence.beginPreparedReplay(prepared.artifactPlan, currentState !== "prepared");
	const planned = prepared.artifactPlan?.directory;
	if (planned && currentState === "prepared" && !removal?.removedPlan(transcriptPath, planned)) {
		inspectDisplacedGcTrees(
			scope.sessionsRoot,
			new Map([[gcReservationKey(planned.dev, planned.ino), path.relative(scope.sessionsRoot, transcriptPath)]]),
			() => {
				throw new Error("artifact_quarantine_retained");
			},
		);
		throw new Error("artifact_removal_effect_unknown");
	}
	assertManagedGcRemovalAbsent(scope, fence, transcriptPath);
}

async function managedGcReadPreparedRemoval(
	scope: ManagedScope,
	transcriptPath: string,
): Promise<
	{ readonly prepared: ManagedGcSessionRetirementReceipt; readonly state: ManagedGcSessionRetirementState } | undefined
> {
	return withManagedGcRetirementJournal(
		scope,
		transcriptPath,
		async (trusted, store, lock) => {
			const read = readManagedGcSessionRetirementReceiptUnlocked(scope, transcriptPath, trusted, store, {
				kind: "leased-journal",
				lock,
			});
			return read.prepared && read.receipt ? { prepared: read.prepared, state: read.receipt.state } : undefined;
		},
		{ createRoles: false },
	);
}

async function managedGcPreparedRemovalFence(
	scope: ManagedScope,
	target: RetiredTarget,
): Promise<PreparedManagedGcRemoval | undefined> {
	if (!target.taskArtifactOwnerDeletionEvidence) return undefined;
	const read = await managedGcReadPreparedRemoval(scope, target.path);
	if (!read) return undefined;
	const fence = new LegacyArtifactGcFence();
	fence.beginPreparedReplay(read.prepared.artifactPlan, read.state !== "prepared");
	return { fence, plan: read.prepared.artifactPlan, state: read.state };
}

async function publishManagedGcArtifactsRemoved(
	scope: ManagedScope,
	target: RetiredTarget,
	lock: ManagedStorageLock,
	removal?: LegacyArtifactGcFence,
): Promise<ManagedGcSessionRetirementReceipt | undefined> {
	return publishManagedGcArtifactsRemovedInternal(managedGcOwnerCleanupAuthority(scope, lock), target, removal);
}

async function retireManagedGcOwnerAfterArtifacts(
	scope: ManagedScope,
	target: RetiredTarget,
	tombstoneTargets: readonly RetiredTarget[],
	lock: ManagedStorageLock,
	removal?: LegacyArtifactGcFence,
): Promise<ManagedGcOwnerProgress> {
	return retireManagedGcOwnerAfterArtifactsInternal(
		managedGcOwnerCleanupAuthority(scope, lock),
		target,
		tombstoneTargets,
		removal,
	);
}

async function persistManagedGcStorageOwnerDisposition(
	scope: ManagedScope,
	target: RetiredTarget,
	deletion: Extract<VerifiedSessionDeleteResult, { kind: "cleanup_pending"; phase: "task_artifact_owner" }>,
	lock: ManagedStorageLock,
	removal?: LegacyArtifactGcFence,
): Promise<ManagedGcOwnerProgress> {
	return persistManagedGcStorageOwnerDispositionInternal(
		managedGcOwnerCleanupAuthority(scope, lock),
		target,
		deletion,
		removal,
	);
}

async function managedGcOwnerProgressBeforeDelete(
	scope: ManagedScope,
	target: RetiredTarget,
	tombstoneTargets: readonly RetiredTarget[],
	artifactsRemoved: boolean,
	lock: ManagedStorageLock,
	removal?: LegacyArtifactGcFence,
): Promise<ManagedGcOwnerProgress> {
	return managedGcOwnerProgressBeforeDeleteInternal(
		managedGcOwnerCleanupAuthority(scope, lock),
		target,
		tombstoneTargets,
		artifactsRemoved,
		removal,
	);
}

async function taskArtifactOwnerTranscriptResult(
	scope: ManagedScope,
	target: RetiredTarget,
	lock: ManagedStorageLock,
): Promise<"none" | "retired" | "payload_retired"> {
	return taskArtifactOwnerTranscriptResultInternal(managedGcOwnerCleanupAuthority(scope, lock), target);
}
function managedGcScopeStore(scope: ManagedScope, trusted: ManagedGcTrustedScope): ManagedSessionDescendantStore {
	return new ManagedSessionDescendantStore(
		trusted.root,
		scope.directoryPath,
		trusted.retainedAuthority
			? { authority: trusted.retainedAuthority, authorityBaseDir: scope.directoryPath }
			: undefined,
		trusted.policy,
		scope.agentDir,
		{
			canonicalPath: scope.directoryPath,
			dev: canonicalDeviceId(trusted.identity.dev, managedScopePlatform(scope)),
			ino: canonicalFileId(trusted.identity.ino),
		},
	);
}
function managedGcScopeReader(scope: ManagedScope, trusted: ManagedGcTrustedScope): ManagedSessionDescendantStore {
	return new ManagedSessionDescendantStore(
		trusted.root,
		scope.directoryPath,
		undefined,
		trusted.policy,
		scope.agentDir,
		{
			canonicalPath: scope.directoryPath,
			dev: canonicalDeviceId(trusted.identity.dev, managedScopePlatform(scope)),
			ino: canonicalFileId(trusted.identity.ino),
		},
		"read-only",
	);
}

function managedGcWithClosedReader<T>(store: ManagedSessionDescendantStore, operation: () => T): T {
	let result: T | undefined;
	let operationError: unknown;
	let hasOperationError = false;
	try {
		result = operation();
	} catch (error) {
		operationError = error;
		hasOperationError = true;
	}
	let closeError: unknown;
	let hasCloseError = false;
	try {
		store.close();
	} catch (error) {
		closeError = error;
		hasCloseError = true;
	}
	if (hasOperationError) throw operationError;
	if (hasCloseError) throw closeError;
	return result as T;
}

function managedGcRetirementTranscriptKey(transcriptPath: string): string {
	return createHash("sha256").update(path.resolve(transcriptPath), "utf8").digest("hex");
}
function managedGcRetirementReceiptRelativePath(
	transcriptPath: string,
	state: ManagedGcSessionRetirementState,
	attempt?: number,
): string {
	if (state === "owner_pending" && (!Number.isSafeInteger(attempt) || attempt === undefined || attempt < 1))
		throw new Error("task_artifact_owner_continuation_attempt_invalid");
	const suffix = state === "owner_pending" ? `${state}-${String(attempt).padStart(8, "0")}` : state;
	return `${MANAGED_GC_RETIREMENT_RECEIPTS}/${MANAGED_GC_RETIREMENT_PREFIX}${managedGcRetirementTranscriptKey(transcriptPath)}-${suffix}.json`;
}

const MANAGED_GC_RECEIPT_MAX_BYTES = MANAGED_SESSION_READ_RANGE_MAX_BYTES;

export interface ManagedGcScopeRoleIdentity {
	readonly dev: string;
	readonly ino: string;
}

/** Physical role identities and placement authenticated by one discovery pass. */
export interface ManagedGcScopeRolePin {
	readonly directoryPath: string;
	readonly internalDirectory: ManagedGcScopeRoleIdentity;
	readonly locksDirectory: ManagedGcScopeRoleIdentity | undefined;
	readonly receiptsDirectory: ManagedGcScopeRoleIdentity | undefined;
}

interface ManagedGcDirectoryEvidence {
	readonly dev: string;
	readonly ino: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly mode: string;
}

interface ManagedGcDirectoryInventory {
	readonly evidence: ManagedGcDirectoryEvidence;
	readonly entryCount: number;
	readonly physicalEntryCount: number;
	readonly entries: readonly fs.Dirent[];
}

const MANAGED_GC_INVENTORY_MAX_WORK_UNITS = MANAGED_ARTIFACT_MAX_FILES * 2;

type ManagedGcInventoryOperation =
	| { readonly kind: "inspection"; workUnits: number; observedEntries: number }
	| { readonly kind: "leased-journal"; readonly lock: ManagedStorageLock };

function newManagedGcInspectionOperation(): ManagedGcInventoryOperation {
	return { kind: "inspection", workUnits: 0, observedEntries: 0 };
}

function managedGcReserveInventoryWork(operation: ManagedGcInventoryOperation, amount = 1): void {
	if (!Number.isSafeInteger(amount) || amount < 0) managedGcJournalCapacity();
	if (operation.kind === "leased-journal") {
		operation.lock.assertOwned();
		return;
	}
	if (!Number.isSafeInteger(operation.workUnits) || operation.workUnits > MANAGED_GC_INVENTORY_MAX_WORK_UNITS - amount)
		managedGcJournalCapacity();
	operation.workUnits += amount;
}

function managedGcComponentInputAllowance(pathname: string): number {
	if (typeof pathname !== "string") managedGcJournalCapacity();
	const allowance = pathname.length + 1;
	if (!Number.isSafeInteger(allowance)) managedGcJournalCapacity();
	return allowance;
}

function managedGcReserveScopeComponentInputs(operation: ManagedGcInventoryOperation, scope: ManagedScope): void {
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(scope.canonicalCwd));
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(scope.agentDir));
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(scope.sessionsRoot));
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(scope.directoryPath));
}

function managedGcAdmitInventoryEntry(operation: ManagedGcInventoryOperation): void {
	if (operation.kind === "inspection" && operation.observedEntries >= MANAGED_ARTIFACT_MAX_FILES)
		managedGcJournalCapacity();
	managedGcReserveInventoryWork(operation);
	if (operation.kind === "inspection") operation.observedEntries++;
}

interface ManagedGcReceiptHistory {
	readonly entryCount: number;
	readonly encodedBytes: number;
	readonly directoryEntryCount: number;
	readonly directoryEvidence: ManagedGcDirectoryEvidence;
	readonly directoryInventory: ManagedGcDirectoryInventory;
}

interface ManagedGcDiscoveryScopeFence {
	readonly scope: ManagedScope;
	readonly scopeIdentity: { readonly dev: string; readonly ino: string };
	readonly binding: ManagedFileSnapshot;
	readonly internalDirectoryIdentity: ManagedGcScopeRoleIdentity;
	readonly locksDirectoryIdentity: ManagedGcScopeRoleIdentity | undefined;
	readonly receiptInventory: ManagedGcDirectoryInventory | undefined;
	readonly openReader: () => ManagedSessionDescendantStore;
}

function managedGcOptionalRoleIdentity(
	store: ManagedSessionDescendantStore,
	relativePath: string,
): ManagedGcScopeRoleIdentity | undefined {
	try {
		const identity = store.captureDirectoryIdentity(relativePath);
		return { dev: identity.dev, ino: identity.ino };
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

function managedGcSameRoleIdentity(
	left: ManagedGcScopeRoleIdentity | undefined,
	right: ManagedGcScopeRoleIdentity | undefined,
): boolean {
	if (!left || !right) return left === right;
	return left.dev === right.dev && left.ino === right.ino;
}

function managedGcSameScopeRolePin(left: ManagedGcScopeRolePin, right: ManagedGcScopeRolePin): boolean {
	return (
		left.directoryPath === right.directoryPath &&
		managedGcSameRoleIdentity(left.internalDirectory, right.internalDirectory) &&
		managedGcSameRoleIdentity(left.locksDirectory, right.locksDirectory) &&
		managedGcSameRoleIdentity(left.receiptsDirectory, right.receiptsDirectory)
	);
}

function managedGcScopeRolePinFromFence(fence: ManagedGcDiscoveryScopeFence): ManagedGcScopeRolePin {
	const receipts = fence.receiptInventory?.evidence;
	return {
		directoryPath: fence.scope.directoryPath,
		internalDirectory: {
			dev: fence.internalDirectoryIdentity.dev,
			ino: fence.internalDirectoryIdentity.ino,
		},
		locksDirectory: fence.locksDirectoryIdentity
			? { dev: fence.locksDirectoryIdentity.dev, ino: fence.locksDirectoryIdentity.ino }
			: undefined,
		receiptsDirectory: receipts ? { dev: receipts.dev, ino: receipts.ino } : undefined,
	};
}

interface MutableManagedGcReceiptHistory {
	encodedBytes: number;
	readonly admittedFiles: Set<string>;
}

function managedGcJournalCapacity(): never {
	throw new Error("managed_gc_journal_capacity_exceeded");
}

function managedGcDirectoryEvidence(stat: fs.BigIntStats): ManagedGcDirectoryEvidence {
	return {
		dev: canonicalDeviceId(stat.dev, ManagedSessionScopeTestHooks.platform ?? process.platform).toString(),
		ino: canonicalFileId(stat.ino).toString(),
		mtimeNs: stat.mtimeNs.toString(),
		ctimeNs: stat.ctimeNs.toString(),
		mode: stat.mode.toString(),
	};
}

function managedGcSameDirectoryEvidence(left: ManagedGcDirectoryEvidence, right: ManagedGcDirectoryEvidence): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs &&
		left.mode === right.mode
	);
}

/** Count the selected family before retaining a bounded inventory, preserving unrelated role entries. */
function managedGcStreamDirectoryInventory(
	pathname: string,
	countEntry: (entry: fs.Dirent) => boolean,
	retain: (entry: fs.Dirent) => boolean,
	operation: ManagedGcInventoryOperation,
	verificationBaseline?: ManagedGcDirectoryInventory,
): ManagedGcDirectoryInventory {
	managedGcReserveInventoryWork(operation);
	const beforeStat = fs.lstatSync(pathname, { bigint: true });
	if (!beforeStat.isDirectory() || beforeStat.isSymbolicLink()) throw new Error("managed_gc_scope_authority_mismatch");
	const before = managedGcDirectoryEvidence(beforeStat);
	if (verificationBaseline && !managedGcSameDirectoryEvidence(before, verificationBaseline.evidence))
		throw new Error("managed_gc_scope_authority_mismatch");
	const scan = (collect: boolean): { count: number; physicalEntryCount: number; entries: fs.Dirent[] } => {
		managedGcReserveInventoryWork(operation);
		const entries: fs.Dirent[] = [];
		let count = 0;
		let physicalEntryCount = 0;
		let retained = 0;
		// Reserve open/close plus conservative processing for the dot entries Node suppresses.
		managedGcReserveInventoryWork(operation, 4);
		let directory: fs.Dir | undefined;
		let primaryError: unknown;
		let hasPrimaryError = false;
		try {
			directory = fs.opendirSync(pathname, { bufferSize: 1 });
			for (;;) {
				managedGcReserveInventoryWork(operation);
				const entry = directory.readSync();
				if (!entry) break;
				managedGcAdmitInventoryEntry(operation);
				if (!Number.isSafeInteger(physicalEntryCount + 1)) managedGcJournalCapacity();
				physicalEntryCount++;
				if (countEntry(entry) && ++count > MANAGED_ARTIFACT_MAX_FILES) managedGcJournalCapacity();
				if (!retain(entry)) continue;
				if (++retained > MANAGED_ARTIFACT_MAX_FILES) managedGcJournalCapacity();
				if (collect) {
					managedGcReserveInventoryWork(operation);
					entries.push(entry);
				}
			}
		} catch (error) {
			primaryError = error;
			hasPrimaryError = true;
		}
		let closeError: unknown;
		if (directory) {
			try {
				directory.closeSync();
			} catch (error) {
				closeError = error;
			}
		}
		if (hasPrimaryError) throw primaryError;
		if (closeError !== undefined) throw closeError;
		managedGcReserveInventoryWork(operation);
		return { count, physicalEntryCount, entries };
	};
	const counted = verificationBaseline
		? { count: verificationBaseline.entryCount, physicalEntryCount: verificationBaseline.physicalEntryCount }
		: scan(false);
	managedGcReserveInventoryWork(operation);
	const afterCount = fs.lstatSync(pathname, { bigint: true });
	if (
		!afterCount.isDirectory() ||
		afterCount.isSymbolicLink() ||
		!managedGcSameDirectoryEvidence(before, managedGcDirectoryEvidence(afterCount))
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	const collected = scan(true);
	managedGcReserveInventoryWork(operation);
	const afterCollect = fs.lstatSync(pathname, { bigint: true });
	if (
		collected.count !== counted.count ||
		collected.physicalEntryCount !== counted.physicalEntryCount ||
		!afterCollect.isDirectory() ||
		afterCollect.isSymbolicLink() ||
		!managedGcSameDirectoryEvidence(before, managedGcDirectoryEvidence(afterCollect))
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	managedGcReserveInventoryWork(operation, collected.entries.length);
	collected.entries.sort((left, right) => left.name.localeCompare(right.name));
	return {
		evidence: before,
		entryCount: counted.count,
		physicalEntryCount: counted.physicalEntryCount,
		entries: collected.entries,
	};
}

function managedGcReceiptDirectoryInventory(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
	verificationBaseline?: ManagedGcDirectoryInventory,
): ManagedGcDirectoryInventory {
	const relativePath = MANAGED_GC_RETIREMENT_RECEIPTS;
	managedGcReserveInventoryWork(
		operation,
		managedGcComponentInputAllowance(scope.directoryPath) + relativePath.length,
	);
	const pathname = path.join(scope.directoryPath, relativePath);
	const before = store.captureDirectoryIdentity(relativePath);
	const inventory = managedGcStreamDirectoryInventory(
		pathname,
		entry => entry.name.startsWith(MANAGED_GC_RETIREMENT_PREFIX),
		entry => entry.name.startsWith(MANAGED_GC_RETIREMENT_PREFIX),
		operation,
		verificationBaseline,
	);
	managedGcReserveInventoryWork(operation);
	const after = store.captureDirectoryIdentity(relativePath);
	if (
		before.dev !== after.dev ||
		before.ino !== after.ino ||
		before.dev !== inventory.evidence.dev ||
		before.ino !== inventory.evidence.ino
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	managedGcReserveInventoryWork(operation);
	store.assertBound();
	return inventory;
}

function managedGcReceiptCapacity(): never {
	throw new Error("managed_gc_receipt_capacity_exceeded");
}

function managedGcJsonStringByteLength(value: string, add: (amount: number) => void): void {
	add(2);
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit === 0x22 || unit === 0x5c) add(2);
		else if (unit < 0x20)
			add(unit === 0x08 || unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d ? 2 : 6);
		else if (unit >= 0xd800 && unit <= 0xdbff) {
			const low = value.charCodeAt(index + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				add(4);
				index++;
			} else add(6);
		} else if (unit >= 0xdc00 && unit <= 0xdfff) add(6);
		else if (unit <= 0x7f) add(1);
		else if (unit <= 0x7ff) add(2);
		else add(3);
	}
}

/** Measure the canonical JSON encoding before JSON.stringify or Buffer allocation. */
function managedGcJsonByteLength(value: unknown): number {
	let bytes = 0;
	const active = new Set<object>();
	const add = (amount: number): void => {
		if (!Number.isSafeInteger(amount) || amount < 0 || amount > MANAGED_GC_RECEIPT_MAX_BYTES - bytes)
			managedGcReceiptCapacity();
		bytes += amount;
	};
	const visit = (item: unknown, depth: number, inArray = false): void => {
		if (depth > 32) throw new Error("task_artifact_owner_continuation_corrupt");
		if (item === null) {
			add(4);
			return;
		}
		if (typeof item === "string") {
			managedGcJsonStringByteLength(item, add);
			return;
		}
		if (typeof item === "bigint") {
			managedGcJsonStringByteLength(item.toString(), add);
			return;
		}
		if (typeof item === "boolean") {
			add(item ? 4 : 5);
			return;
		}
		if (typeof item === "number") {
			add(Number.isFinite(item) ? (Object.is(item, -0) ? 1 : String(item).length) : 4);
			return;
		}
		if (typeof item === "undefined" || typeof item === "function" || typeof item === "symbol") {
			if (inArray) add(4);
			return;
		}
		if (typeof item !== "object") managedGcReceiptCapacity();
		if (active.has(item)) throw new Error("task_artifact_owner_continuation_corrupt");
		active.add(item);
		const array = Array.isArray(item);
		if (array) {
			const values = item as unknown[];
			if (values.length > MANAGED_GC_RECEIPT_MAX_BYTES) managedGcReceiptCapacity();
			add(2);
			let emitted = false;
			for (let index = 0; index < values.length; index++) {
				if (emitted) add(1);
				emitted = true;
				visit(values[index], depth + 1, true);
			}
		} else {
			add(2);
			let emitted = false;
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue;
				const child = (item as Record<string, unknown>)[key];
				if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
				if (emitted) add(1);
				emitted = true;
				managedGcJsonStringByteLength(key, add);
				add(1);
				visit(child, depth + 1);
			}
		}
		active.delete(item);
	};
	visit(value, 0);
	add(1);
	return bytes;
}

function validateManagedGcTranscriptPath(scope: ManagedScope, transcriptPath: string): string {
	if (
		typeof transcriptPath !== "string" ||
		!path.isAbsolute(transcriptPath) ||
		path.resolve(transcriptPath) !== transcriptPath ||
		path.dirname(transcriptPath) !== scope.directoryPath ||
		path.extname(transcriptPath) !== ".jsonl" ||
		!pathIsWithin(scope.sessionsRoot, transcriptPath)
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	return transcriptPath;
}
function managedGcTargetFromSnapshot(
	scope: ManagedScope,
	transcriptPath: string,
	snapshot: SessionStorageSnapshot,
): ManagedGcSessionRetirementTarget {
	if (
		!snapshot.stat.isFile ||
		snapshot.stat.nlink !== 1n ||
		snapshot.stat.size !== snapshot.bytes.byteLength ||
		!Number.isSafeInteger(snapshot.stat.size) ||
		snapshot.stat.size < 0
	)
		throw new Error("task_artifact_owner_continuation_identity_invalid");
	const header = parseFirstJsonlLine(snapshot.bytes);
	if (
		header?.type !== "session" ||
		typeof header.id !== "string" ||
		header.id.length === 0 ||
		typeof header.cwd !== "string" ||
		header.cwd.length === 0
	)
		throw new Error("task_artifact_owner_transcript_header_invalid");
	const cwdIdentity = identityFor(header.cwd);
	if (!cwdIdentity.ok || cwdIdentity.platform !== scope.platform || cwdIdentity.canonicalPath !== scope.canonicalCwd)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	const locator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, header.id);
	if (!locator) throw new Error("task_artifact_owner_locator_missing");
	return Object.freeze({
		transcriptPath,
		sessionId: header.id,
		cwd: header.cwd,
		transcriptIdentity: {
			dev: canonicalDeviceId(snapshot.stat.dev, managedScopePlatform(scope)),
			ino: canonicalFileId(snapshot.stat.ino),
			nlink: snapshot.stat.nlink,
			size: snapshot.stat.size,
			mtimeNs: snapshot.stat.mtimeNs,
			sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
		},
		taskArtifactOwnerLocator: locator,
	});
}
/** Bind the first transcript header through FileSessionStorage's descriptor-bound, no-follow snapshot. */
export function bindManagedGcSessionRetirementTarget(
	scope: ManagedScope,
	transcriptPathValue: string,
): ManagedGcSessionRetirementTarget {
	const trusted = managedGcTrustedScope(scope);
	const transcriptPath = validateManagedGcTranscriptPath(scope, transcriptPathValue);
	const store = managedGcScopeReader(scope, trusted);
	try {
		store.verifyRootSecurity();
		store.assertBound();
		const snapshot = new FileSessionStorage().readSnapshotSync(transcriptPath);
		store.assertBound();
		return managedGcTargetFromSnapshot(scope, transcriptPath, snapshot);
	} finally {
		store.close();
	}
}
function sameManagedGcTarget(left: ManagedGcSessionRetirementTarget, right: ManagedGcSessionRetirementTarget): boolean {
	return (
		left.transcriptPath === right.transcriptPath &&
		left.sessionId === right.sessionId &&
		left.cwd === right.cwd &&
		sameIdentity(left.transcriptIdentity, right.transcriptIdentity) &&
		util.isDeepStrictEqual(left.taskArtifactOwnerLocator, right.taskArtifactOwnerLocator)
	);
}

function sameWindowsOwnerLocatorRebind(
	scope: ManagedScope,
	transcriptPath: string,
	left: ManagedGcSessionRetirementReceipt["taskArtifactOwnerLocator"],
	right: ManagedGcSessionRetirementReceipt["taskArtifactOwnerLocator"],
	evidenceVolumeGuid: string | undefined,
): boolean {
	if (managedScopePlatform(scope) !== "win32") return false;
	if (
		left.schemaVersion !== right.schemaVersion ||
		left.ownerId !== right.ownerId ||
		left.directoryIno !== right.directoryIno ||
		left.directoryDev === right.directoryDev
	)
		return false;
	const scopeIdentity = managedDirectoryIdentityForScope(scope);
	if (scopeIdentity.volumeGuid === undefined) return false;
	const transcriptDirectory = path.dirname(transcriptPath);
	let directoryStat: fs.BigIntStats;
	try {
		directoryStat = fs.lstatSync(transcriptDirectory, { bigint: true });
	} catch {
		return false;
	}
	if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return false;
	const directoryIdentity = captureManagedDirectoryIdentity(
		transcriptDirectory,
		directoryStat,
		managedScopePlatform(scope),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (directoryIdentity.volumeGuid !== scopeIdentity.volumeGuid) return false;
	if (scopeIdentity.fileId !== undefined) {
		if (directoryIdentity.fileId !== scopeIdentity.fileId) return false;
	} else if (isRefsFileSystem(directoryIdentity.fileSystem)) return false;
	const normalizedEvidence =
		evidenceVolumeGuid === undefined ? undefined : windowsVolumeGuidFromCanonicalPath(evidenceVolumeGuid);
	if (normalizedEvidence !== scopeIdentity.volumeGuid) return false;
	let evidenceDev: bigint;
	try {
		evidenceDev = canonicalPersistedDeviceId(BigInt(right.directoryDev), managedScopePlatform(scope));
	} catch {
		return false;
	}
	return directoryIdentity.dev === evidenceDev;
}
function rebindWindowsOwnerEvidence(
	ownerContext: TaskArtifactOwnerStorageContext,
	sessionId: string,
	persistedEvidence: TaskArtifactOwnerDeletionEvidence,
	persistedDevice: bigint,
	liveDevice: bigint,
	verifiedVolumeGuid: string,
	platform: NodeJS.Platform,
): TaskArtifactOwnerDeletionEvidence {
	if (persistedEvidence.volumeGuid === undefined) {
		const legacy = verifiedLegacyWindowsOwnerEvidenceRebind(
			ownerContext,
			sessionId,
			persistedEvidence,
			persistedDevice,
			liveDevice,
			verifiedVolumeGuid,
		);
		if (!legacy) throw new Error("task_artifact_owner_evidence_volume_mismatch");
		return legacy;
	}
	return rebindTaskArtifactOwnerDeletionEvidence(
		persistedEvidence,
		persistedDevice,
		liveDevice,
		platform,
		verifiedVolumeGuid,
	);
}

function rebindWindowsRetirementTarget(
	scope: ManagedScope,
	target: ManagedGcSessionRetirementReceipt,
	ownerContext: TaskArtifactOwnerStorageContext,
	allowRestoredContent = false,
): ManagedGcSessionRetirementReceipt {
	if (managedScopePlatform(scope) !== "win32") return target;
	let live: ManagedGcSessionRetirementTarget;
	try {
		live = bindManagedGcSessionRetirementTarget(scope, target.transcriptPath);
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) throw error;
		const persistedEvidence = target.taskArtifactOwnerDeletionEvidence;
		const persistedVolumeGuid =
			persistedEvidence.volumeGuid === undefined
				? undefined
				: windowsVolumeGuidFromCanonicalPath(persistedEvidence.volumeGuid);
		const scopeIdentity = managedDirectoryIdentityForScope(scope);
		if (scopeIdentity.volumeGuid === undefined) return target;
		if (persistedVolumeGuid !== undefined && scopeIdentity.volumeGuid !== persistedVolumeGuid) return target;
		const transcriptDirectory = path.dirname(target.transcriptPath);
		let directoryStat: fs.BigIntStats;
		try {
			directoryStat = fs.lstatSync(transcriptDirectory, { bigint: true });
		} catch {
			return target;
		}
		if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return target;
		const directoryIdentity = captureManagedDirectoryIdentity(
			transcriptDirectory,
			directoryStat,
			managedScopePlatform(scope),
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
		);
		if (directoryIdentity.volumeGuid !== scopeIdentity.volumeGuid) return target;
		if (scopeIdentity.fileId !== undefined) {
			if (directoryIdentity.fileId !== scopeIdentity.fileId) return target;
		} else if (isRefsFileSystem(directoryIdentity.fileSystem)) return target;
		const platform = managedScopePlatform(scope);
		let persistedDevice: bigint;
		try {
			persistedDevice = canonicalPersistedDeviceId(BigInt(persistedEvidence.locator.directoryDev), platform);
		} catch {
			return target;
		}
		const liveDevice = canonicalPersistedDeviceId(directoryIdentity.dev, platform);
		if (persistedDevice === liveDevice) return target;
		let evidence: TaskArtifactOwnerDeletionEvidence;
		try {
			evidence = rebindWindowsOwnerEvidence(
				ownerContext,
				target.sessionId,
				persistedEvidence,
				persistedDevice,
				liveDevice,
				scopeIdentity.volumeGuid,
				platform,
			);
		} catch {
			throw new Error("task_artifact_owner_continuation_evidence_mismatch");
		}
		if (!util.isDeepStrictEqual(target.taskArtifactOwnerLocator, persistedEvidence.locator)) return target;
		const artifactPlan = rebindManagedGcArtifactPlanDevice(
			target.artifactPlan,
			persistedDevice,
			liveDevice,
			platform,
		);
		return {
			...target,
			...(artifactPlan === undefined ? {} : { artifactPlan }),
			transcriptIdentity: { ...target.transcriptIdentity, dev: liveDevice },
			taskArtifactOwnerLocator: evidence.locator,
			taskArtifactOwnerDeletionEvidence: evidence,
		};
	}
	if (sameManagedGcTarget(live, target)) return target;
	if (live.transcriptPath !== target.transcriptPath || live.sessionId !== target.sessionId || live.cwd !== target.cwd)
		throw new Error("task_artifact_owner_continuation_transcript_replaced");
	const scopeIdentity = managedDirectoryIdentityForScope(scope);
	const transcriptVolumeGuid = windowsVolumeGuidForDirectory(
		path.dirname(target.transcriptPath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (
		scopeIdentity.volumeGuid === undefined ||
		transcriptVolumeGuid === undefined ||
		transcriptVolumeGuid !== scopeIdentity.volumeGuid
	)
		throw new Error("task_artifact_owner_continuation_transcript_replaced");
	const platform = managedScopePlatform(scope);
	const persistedEvidence = target.taskArtifactOwnerDeletionEvidence;
	const persistedDevice = canonicalPersistedDeviceId(BigInt(persistedEvidence.locator.directoryDev), platform);
	const liveDevice = canonicalPersistedDeviceId(live.transcriptIdentity.dev, platform);
	if (allowRestoredContent) {
		const normalizedTarget =
			persistedDevice === liveDevice
				? target
				: { ...target, transcriptIdentity: { ...target.transcriptIdentity, dev: liveDevice } };
		if (sameManagedGcTranscriptContent(live, normalizedTarget)) {
			let evidence = persistedEvidence;
			if (persistedDevice !== liveDevice) {
				try {
					evidence = rebindWindowsOwnerEvidence(
						ownerContext,
						target.sessionId,
						persistedEvidence,
						persistedDevice,
						liveDevice,
						scopeIdentity.volumeGuid,
						platform,
					);
				} catch {
					throw new Error("task_artifact_owner_continuation_evidence_mismatch");
				}
			}
			const artifactPlan =
				persistedDevice === liveDevice
					? target.artifactPlan
					: rebindManagedGcArtifactPlanDevice(target.artifactPlan, persistedDevice, liveDevice, platform);
			return {
				...target,
				...(artifactPlan === undefined ? {} : { artifactPlan }),
				transcriptIdentity: normalizedTarget.transcriptIdentity,
				taskArtifactOwnerLocator: evidence.locator,
				taskArtifactOwnerDeletionEvidence: evidence,
			};
		}
	}
	if (
		live.transcriptIdentity.ino !== target.transcriptIdentity.ino ||
		live.transcriptIdentity.nlink !== target.transcriptIdentity.nlink ||
		live.transcriptIdentity.size !== target.transcriptIdentity.size ||
		live.transcriptIdentity.mtimeNs !== target.transcriptIdentity.mtimeNs ||
		live.transcriptIdentity.sha256 !== target.transcriptIdentity.sha256
	)
		throw new Error("task_artifact_owner_continuation_transcript_replaced");
	let evidence = persistedEvidence;
	if (persistedDevice !== liveDevice) {
		try {
			evidence = rebindWindowsOwnerEvidence(
				ownerContext,
				target.sessionId,
				persistedEvidence,
				persistedDevice,
				liveDevice,
				scopeIdentity.volumeGuid,
				managedScopePlatform(scope),
			);
		} catch {
			throw new Error("task_artifact_owner_continuation_evidence_mismatch");
		}
	}
	if (
		!util.isDeepStrictEqual(live.taskArtifactOwnerLocator, persistedEvidence.locator) &&
		!util.isDeepStrictEqual(live.taskArtifactOwnerLocator, evidence.locator) &&
		!sameWindowsOwnerLocatorRebind(
			scope,
			target.transcriptPath,
			live.taskArtifactOwnerLocator,
			evidence.locator,
			evidence.volumeGuid,
		)
	)
		throw new Error("task_artifact_owner_continuation_transcript_replaced");
	const artifactPlan =
		persistedDevice === liveDevice
			? target.artifactPlan
			: rebindManagedGcArtifactPlanDevice(target.artifactPlan, persistedDevice, liveDevice, platform);
	return {
		...target,
		...(artifactPlan === undefined ? {} : { artifactPlan }),
		transcriptIdentity: live.transcriptIdentity,
		taskArtifactOwnerLocator: evidence.locator,
		taskArtifactOwnerDeletionEvidence: evidence,
	};
}

function sameManagedGcTargetWithWindowsLocatorRebind(
	scope: ManagedScope,
	live: ManagedGcSessionRetirementTarget,
	receipt: ManagedGcSessionRetirementReceipt,
): boolean {
	if (managedScopePlatform(scope) !== "win32") return false;
	if (
		live.transcriptPath !== receipt.transcriptPath ||
		live.sessionId !== receipt.sessionId ||
		live.cwd !== receipt.cwd ||
		!sameIdentity(live.transcriptIdentity, receipt.transcriptIdentity)
	)
		return false;
	return sameWindowsOwnerLocatorRebind(
		scope,
		receipt.transcriptPath,
		live.taskArtifactOwnerLocator,
		receipt.taskArtifactOwnerLocator,
		receipt.taskArtifactOwnerDeletionEvidence.volumeGuid,
	);
}

/** Match one live transcript target against a verified GC continuation receipt. */
export function managedGcReceiptTargetMatches(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	live: ManagedGcSessionRetirementTarget,
): boolean {
	return sameManagedGcTarget(live, receipt) || sameManagedGcTargetWithWindowsLocatorRebind(scope, live, receipt);
}

function sameManagedGcTranscriptContent(
	left: ManagedGcSessionRetirementTarget,
	right: ManagedGcSessionRetirementTarget,
): boolean {
	return (
		left.transcriptPath === right.transcriptPath &&
		left.sessionId === right.sessionId &&
		left.cwd === right.cwd &&
		left.transcriptIdentity.dev === right.transcriptIdentity.dev &&
		left.transcriptIdentity.nlink === right.transcriptIdentity.nlink &&
		left.transcriptIdentity.size === right.transcriptIdentity.size &&
		left.transcriptIdentity.sha256 === right.transcriptIdentity.sha256 &&
		util.isDeepStrictEqual(left.taskArtifactOwnerLocator, right.taskArtifactOwnerLocator)
	);
}

function sameManagedGcTranscriptContentWithWindowsLocatorRebind(
	scope: ManagedScope,
	left: ManagedGcSessionRetirementTarget,
	right: ManagedGcSessionRetirementReceipt,
): boolean {
	if (
		left.transcriptPath !== right.transcriptPath ||
		left.sessionId !== right.sessionId ||
		left.cwd !== right.cwd ||
		left.transcriptIdentity.dev !== right.transcriptIdentity.dev ||
		left.transcriptIdentity.nlink !== right.transcriptIdentity.nlink ||
		left.transcriptIdentity.size !== right.transcriptIdentity.size ||
		left.transcriptIdentity.sha256 !== right.transcriptIdentity.sha256
	)
		return false;
	return sameWindowsOwnerLocatorRebind(
		scope,
		right.transcriptPath,
		left.taskArtifactOwnerLocator,
		right.taskArtifactOwnerLocator,
		right.taskArtifactOwnerDeletionEvidence.volumeGuid,
	);
}

function assertManagedGcTranscriptUnchangedOrAbsent(
	scope: ManagedScope,
	target: ManagedGcSessionRetirementReceipt,
	allowAbsent: boolean,
	allowRestoredContent = false,
): void {
	try {
		const current = bindManagedGcSessionRetirementTarget(scope, target.transcriptPath);
		const restoredContentMatch =
			allowRestoredContent &&
			(sameManagedGcTranscriptContent(current, target) ||
				sameManagedGcTranscriptContentWithWindowsLocatorRebind(scope, current, target));
		if (
			!sameManagedGcTarget(current, target) &&
			!sameManagedGcTargetWithWindowsLocatorRebind(scope, current, target) &&
			!restoredContentMatch
		)
			throw new Error("task_artifact_owner_continuation_transcript_replaced");
	} catch (error) {
		if (allowAbsent && hasFsCode(error, "ENOENT")) return;
		throw error;
	}
}
function managedGcReceiptRecord(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	attempt?: number,
): Record<string, unknown> {
	const state = receipt.state;
	if (receipt.artifactPlan !== undefined && state !== "prepared")
		throw new Error("task_artifact_owner_continuation_state_mismatch");
	const common = {
		schemaVersion: receipt.artifactPlan === undefined ? 1 : 2,
		...(receipt.artifactPlan === undefined ? {} : { artifactPlan: receipt.artifactPlan }),
		state,
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		transcriptPath: receipt.transcriptPath,
		sessionId: receipt.sessionId,
		cwd: receipt.cwd,
		transcriptIdentity: managedGcRetirementIdentityRecord(receipt.transcriptIdentity),
		taskArtifactOwnerDeletionEvidence: receipt.taskArtifactOwnerDeletionEvidence,
	};
	const hasOutcomeFields =
		receipt.ownerRetirementAttempt !== undefined ||
		receipt.taskArtifactOwnerRetirementOutcome !== undefined ||
		receipt.taskArtifactOwnerRetirementContinuation !== undefined ||
		receipt.taskArtifactOwnerPayloadRetired !== undefined ||
		receipt.taskArtifactOwnerNamespaceRetained !== undefined ||
		receipt.taskArtifactOwnerRetired !== undefined;
	if (state === "prepared" || state === "artifacts_removed") {
		if (
			hasOutcomeFields ||
			(state === "prepared" && receipt.artifactsRemoved !== undefined) ||
			(state === "artifacts_removed" && receipt.artifactsRemoved !== undefined && receipt.artifactsRemoved !== true)
		)
			throw new Error("task_artifact_owner_continuation_state_mismatch");
		return state === "prepared" ? common : { ...common, artifactsRemoved: true };
	}
	if (state === "owner_pending") {
		const outcome = receipt.taskArtifactOwnerRetirementOutcome;
		if (
			!outcome ||
			outcome.kind === "completed" ||
			(receipt.artifactsRemoved !== undefined && receipt.artifactsRemoved !== true) ||
			receipt.taskArtifactOwnerRetired !== undefined ||
			(attempt !== undefined &&
				receipt.ownerRetirementAttempt !== undefined &&
				receipt.ownerRetirementAttempt !== attempt) ||
			(receipt.taskArtifactOwnerRetirementContinuation !== undefined &&
				!util.isDeepStrictEqual(receipt.taskArtifactOwnerRetirementContinuation, outcome.continuation)) ||
			(receipt.taskArtifactOwnerPayloadRetired !== undefined &&
				receipt.taskArtifactOwnerPayloadRetired !== (outcome.kind === "payload_retired")) ||
			(receipt.taskArtifactOwnerNamespaceRetained !== undefined &&
				receipt.taskArtifactOwnerNamespaceRetained !== (outcome.kind === "payload_retired"))
		)
			throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		if (!Number.isSafeInteger(attempt) || attempt === undefined || attempt < 1)
			throw new Error("task_artifact_owner_continuation_attempt_invalid");
		return {
			...common,
			ownerRetirementAttempt: attempt,
			artifactsRemoved: true,
			taskArtifactOwnerRetirementOutcome: outcome,
			taskArtifactOwnerRetirementContinuation: outcome.continuation,
			...(outcome.kind === "payload_retired"
				? { taskArtifactOwnerPayloadRetired: true, taskArtifactOwnerNamespaceRetained: true }
				: {}),
		};
	}
	if (
		(receipt.artifactsRemoved !== undefined && receipt.artifactsRemoved !== true) ||
		hasOutcomeFieldsExceptOutcome(receipt) ||
		(receipt.taskArtifactOwnerRetired !== undefined && receipt.taskArtifactOwnerRetired !== true) ||
		receipt.taskArtifactOwnerRetirementOutcome?.kind !== "completed"
	)
		throw new Error("task_artifact_owner_continuation_outcome_mismatch");
	return {
		...common,
		artifactsRemoved: true,
		taskArtifactOwnerRetired: true,
		taskArtifactOwnerRetirementOutcome: receipt.taskArtifactOwnerRetirementOutcome,
	};
}

function hasOutcomeFieldsExceptOutcome(receipt: ManagedGcSessionRetirementReceipt): boolean {
	return (
		receipt.ownerRetirementAttempt !== undefined ||
		receipt.taskArtifactOwnerRetirementContinuation !== undefined ||
		receipt.taskArtifactOwnerPayloadRetired !== undefined ||
		receipt.taskArtifactOwnerNamespaceRetained !== undefined
	);
}
function readManagedGcReceiptSnapshot(
	store: ManagedSessionDescendantStore,
	relativePath: string,
	history?: MutableManagedGcReceiptHistory,
): ManagedFileSnapshot | null {
	try {
		return store.readExpectedBounded(relativePath, MANAGED_GC_RECEIPT_MAX_BYTES, (size, descriptor) => {
			if (descriptor.nlink !== 1n || descriptor.size !== size) throw new Error("source_changed");
			if (history) managedGcAdmitHistoryBytes(history, descriptor.size, relativePath);
		});
	} catch (error) {
		if (error instanceof Error && error.message === "artifact_capacity_exceeded") managedGcJournalCapacity();
		throw error;
	}
}

function managedGcAdmitHistoryBytes(history: MutableManagedGcReceiptHistory, size: number, relativePath: string): void {
	if (history.admittedFiles.has(relativePath)) return;
	if (history.admittedFiles.size >= MANAGED_ARTIFACT_MAX_FILES) managedGcJournalCapacity();
	if (size > MANAGED_ARTIFACT_MAX_TOTAL_BYTES - history.encodedBytes) managedGcJournalCapacity();
	history.encodedBytes += size;
	history.admittedFiles.add(relativePath);
}

function parseManagedGcReceiptFile(
	store: ManagedSessionDescendantStore,
	relativePath: string,
	scope: ManagedScope,
	ownerContext: TaskArtifactOwnerStorageContext,
	target: ManagedGcSessionRetirementTarget,
	history?: MutableManagedGcReceiptHistory,
	scopeIdentityOverride?: ManagedDirectoryIdentity,
): ManagedGcSessionRetirementReceipt | undefined {
	const snapshot = readManagedGcReceiptSnapshot(store, relativePath, history);
	if (!snapshot) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(snapshot.bytes.toString("utf8"));
	} catch {
		throw new Error("task_artifact_owner_continuation_corrupt");
	}
	const scopeIdentity = scopeIdentityOverride ?? managedDirectoryIdentityForScope(scope);
	const transcriptVolumeGuid = windowsVolumeGuidForDirectory(
		path.dirname(target.transcriptPath),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	const platform = managedScopePlatform(scope);
	const verifiedVolumeGuid =
		platform === "win32" &&
		scopeIdentity.volumeGuid !== undefined &&
		transcriptVolumeGuid === scopeIdentity.volumeGuid
			? scopeIdentity.volumeGuid
			: undefined;
	return parseManagedGcRetirementReceipt(
		value,
		scopeDigest(scope.platform, scope.canonicalCwd),
		ownerContext,
		target,
		platform,
		{
			scopeVolumeGuid: scopeIdentity.volumeGuid,
			transcriptVolumeGuid,
			...(verifiedVolumeGuid === undefined
				? {}
				: {
						rebindLegacyEvidence: (evidence, oldDevice, newDevice) =>
							verifiedLegacyWindowsOwnerEvidenceRebind(
								ownerContext,
								target.sessionId,
								evidence,
								oldDevice,
								newDevice,
								verifiedVolumeGuid,
							),
					}),
		},
	);
}
function targetFromPreparedRecord(value: unknown, transcriptPath: string): ManagedGcSessionRetirementTarget {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("task_artifact_owner_continuation_corrupt");
	const record = value as Record<string, unknown>;
	if (
		record.state !== "prepared" ||
		record.transcriptPath !== transcriptPath ||
		typeof record.sessionId !== "string" ||
		typeof record.cwd !== "string"
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	const evidence = parseTaskArtifactOwnerDeletionEvidence(record.taskArtifactOwnerDeletionEvidence);
	return {
		transcriptPath,
		sessionId: record.sessionId,
		cwd: record.cwd,
		transcriptIdentity: managedGcRetirementIdentityValue(record.transcriptIdentity),
		taskArtifactOwnerLocator: evidence.locator,
	};
}
function deepSame(left: unknown, right: unknown): boolean {
	return util.isDeepStrictEqual(left, right);
}
function sameDeletionEvidence(
	left: TaskArtifactOwnerDeletionEvidence | undefined,
	right: TaskArtifactOwnerDeletionEvidence | undefined,
): boolean {
	if (left === undefined || right === undefined) return left === right;
	return sameTaskArtifactOwnerDeletionEvidence(left, right);
}
function sameRetirementOutcome(
	left: TaskArtifactOwnerRetirementOutcome | undefined,
	right: TaskArtifactOwnerRetirementOutcome | undefined,
): boolean {
	if (left === undefined || right === undefined) return left === right;
	if (left.kind !== right.kind || !sameDeletionEvidence(left.evidence, right.evidence)) return false;
	const { evidence: _leftEvidence, ...leftRest } = left;
	const { evidence: _rightEvidence, ...rightRest } = right;
	return deepSame(leftRest, rightRest);
}
function readManagedGcPreparedAuthority(
	scope: ManagedScope,
	transcriptPath: string,
	ownerContext: TaskArtifactOwnerStorageContext,
	store: ManagedSessionDescendantStore,
	history?: MutableManagedGcReceiptHistory,
	bootstrap?: {
		readonly snapshot: ManagedFileSnapshot;
		readonly value: unknown;
		readonly history: MutableManagedGcReceiptHistory;
	},
	allowRestoredContent = false,
): ManagedGcSessionRetirementReceipt | undefined {
	const snapshot =
		bootstrap?.snapshot ??
		readManagedGcReceiptSnapshot(store, managedGcRetirementReceiptRelativePath(transcriptPath, "prepared"), history);
	if (!snapshot) return undefined;
	let value: unknown;
	if (bootstrap) {
		value = bootstrap.value;
		if (history && history !== bootstrap.history)
			managedGcAdmitHistoryBytes(
				history,
				snapshot.identity.size,
				managedGcRetirementReceiptRelativePath(transcriptPath, "prepared"),
			);
	} else {
		try {
			value = JSON.parse(snapshot.bytes.toString("utf8"));
		} catch {
			throw new Error("task_artifact_owner_continuation_corrupt");
		}
	}
	const target = targetFromPreparedRecord(value, transcriptPath);
	const prepared = parseManagedGcRetirementReceipt(
		value,
		scopeDigest(scope.platform, scope.canonicalCwd),
		ownerContext,
		target,
		managedScopePlatform(scope),
	);
	if (prepared.state !== "prepared") throw new Error("task_artifact_owner_continuation_state_missing");
	return rebindWindowsRetirementTarget(scope, prepared, ownerContext, allowRestoredContent);
}
function assertSameManagedGcImmutableAuthority(
	prepared: ManagedGcSessionRetirementReceipt,
	next: ManagedGcSessionRetirementReceipt,
): void {
	if (
		!sameManagedGcTarget(prepared, next) ||
		(next.state === "prepared" && !deepSame(prepared.artifactPlan, next.artifactPlan)) ||
		!sameDeletionEvidence(prepared.taskArtifactOwnerDeletionEvidence, next.taskArtifactOwnerDeletionEvidence)
	)
		throw new Error("task_artifact_owner_continuation_evidence_mismatch");
}
function readManagedGcSessionRetirementReceiptUnlocked(
	scope: ManagedScope,
	transcriptPathValue: string,
	trusted: Pick<ManagedGcTrustedScope, "ownerContext">,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
	inventory?: ManagedGcDirectoryInventory,
	targetNames?: readonly string[],
	preparedBootstrap?: {
		readonly snapshot: ManagedFileSnapshot;
		readonly value: unknown;
		readonly history: MutableManagedGcReceiptHistory;
	},
	allowRestoredContent = false,
): {
	readonly receipt: ManagedGcSessionRetirementReceipt | undefined;
	readonly prepared: ManagedGcSessionRetirementReceipt | undefined;
	readonly history: ManagedGcReceiptHistory;
} {
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(transcriptPathValue));
	const transcriptPath = validateManagedGcTranscriptPath(scope, transcriptPathValue);
	managedGcReserveInventoryWork(operation);
	store.assertBound();
	const receiptInventory = inventory ?? managedGcReceiptDirectoryInventory(scope, store, operation);
	const names = targetNames ?? managedGcReceiptNames(scope, transcriptPath, store, operation, receiptInventory);
	if (names.length > MANAGED_ARTIFACT_MAX_FILES) managedGcJournalCapacity();
	const prefix = `${MANAGED_GC_RETIREMENT_PREFIX}${managedGcRetirementTranscriptKey(transcriptPath)}-`;
	const pendingPrefix = `${prefix}owner_pending-`;
	const historyBytes = preparedBootstrap?.history ?? { encodedBytes: 0, admittedFiles: new Set<string>() };
	const history = (): ManagedGcReceiptHistory => ({
		entryCount: names.length,
		encodedBytes: historyBytes.encodedBytes,
		directoryEntryCount: receiptInventory.entryCount,
		directoryEvidence: receiptInventory.evidence,
		directoryInventory: receiptInventory,
	});
	const preparedName = `${prefix}prepared.json`;
	if (!names.includes(preparedName)) {
		if (names.length > 0) throw new Error("task_artifact_owner_continuation_state_missing");
		if (!inventory) {
			const after = managedGcReceiptDirectoryInventory(scope, store, operation);
			if (!managedGcSameReceiptDirectoryInventory(receiptInventory, after))
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
		}
		return { receipt: undefined, prepared: undefined, history: history() };
	}
	const prepared = readManagedGcPreparedAuthority(
		scope,
		transcriptPath,
		trusted.ownerContext,
		store,
		historyBytes,
		preparedBootstrap,
		allowRestoredContent,
	);
	if (!prepared) {
		throw new Error("task_artifact_owner_continuation_state_missing");
	}
	const target = prepared;
	assertManagedGcTranscriptUnchangedOrAbsent(scope, target, true, allowRestoredContent);
	managedGcReserveInventoryWork(operation, names.length);
	const nameSet = new Set(names);
	if (!nameSet.has(preparedName)) throw new Error("task_artifact_owner_continuation_state_missing");
	const readState = (state: ManagedGcSessionRetirementState, attempt?: number) =>
		parseManagedGcReceiptFile(
			store,
			managedGcRetirementReceiptRelativePath(transcriptPath, state, attempt),
			scope,
			trusted.ownerContext,
			target,
			historyBytes,
		);
	const artifactsName = path.posix.basename(
		managedGcRetirementReceiptRelativePath(transcriptPath, "artifacts_removed"),
	);
	const retiredName = path.posix.basename(managedGcRetirementReceiptRelativePath(transcriptPath, "owner_retired"));
	const artifactsRemoved = nameSet.has(artifactsName) ? readState("artifacts_removed") : undefined;
	const ownerRetired = nameSet.has(retiredName) ? readState("owner_retired") : undefined;
	if (
		(nameSet.has(artifactsName) && artifactsRemoved?.state !== "artifacts_removed") ||
		(nameSet.has(retiredName) && ownerRetired?.state !== "owner_retired")
	)
		throw new Error("task_artifact_owner_continuation_state_missing");
	managedGcReserveInventoryWork(operation, names.length);
	const attempts = names
		.filter(name => name.startsWith(pendingPrefix))
		.map(name => {
			const suffix = name.slice(pendingPrefix.length);
			if (!/^[0-9]{8,}\.json$/u.test(suffix)) throw new Error("task_artifact_owner_continuation_corrupt");
			const attempt = Number(suffix.slice(0, -5));
			if (!Number.isSafeInteger(attempt) || attempt < 1 || `${String(attempt).padStart(8, "0")}.json` !== suffix)
				throw new Error("task_artifact_owner_continuation_corrupt");
			return attempt;
		})
		.sort((left, right) => left - right);
	let previousPending: ManagedGcSessionRetirementReceipt | undefined;
	let latestPending: ManagedGcSessionRetirementReceipt | undefined;
	for (let index = 0; index < attempts.length; index++) {
		const attempt = attempts[index]!;
		const pending = readState("owner_pending", attempt);
		if (
			attempt !== index + 1 ||
			!pending ||
			pending.state !== "owner_pending" ||
			pending.ownerRetirementAttempt !== attempt
		)
			throw new Error("task_artifact_owner_continuation_state_missing");
		assertSameManagedGcImmutableAuthority(prepared, pending);
		if (previousPending) {
			const previous = previousPending.taskArtifactOwnerRetirementOutcome;
			const next = pending.taskArtifactOwnerRetirementOutcome;
			if (
				!previous ||
				previous.kind === "completed" ||
				!next ||
				next.kind === "completed" ||
				!continuationExtendsPrevious(previous.continuation, next.continuation)
			)
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
		}
		previousPending = pending;
		latestPending = pending;
	}
	if ((attempts.length || ownerRetired) && !artifactsRemoved)
		throw new Error("task_artifact_owner_continuation_state_missing");
	if (artifactsRemoved) assertSameManagedGcImmutableAuthority(prepared, artifactsRemoved);
	if (ownerRetired) assertSameManagedGcImmutableAuthority(prepared, ownerRetired);
	if (ownerRetired) {
		const outcome = ownerRetired.taskArtifactOwnerRetirementOutcome;
		if (outcome?.kind !== "completed") throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		verifyTaskArtifactOwnerPhysicalRetirement(
			trusted.ownerContext,
			ownerRetired.taskArtifactOwnerDeletionEvidence,
			outcome,
		);
	}
	if (!inventory) {
		const after = managedGcReceiptDirectoryInventory(scope, store, operation);
		if (!managedGcSameReceiptDirectoryInventory(receiptInventory, after))
			throw new Error("task_artifact_owner_continuation_authority_mismatch");
	}
	return { receipt: ownerRetired ?? latestPending ?? artifactsRemoved ?? prepared, prepared, history: history() };
}

function managedGcReceiptNames(
	scope: ManagedScope,
	transcriptPath: string,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
	inventory?: ManagedGcDirectoryInventory,
): string[] {
	const prefix = `${MANAGED_GC_RETIREMENT_PREFIX}${managedGcRetirementTranscriptKey(transcriptPath)}-`;
	const directoryInventory = inventory ?? managedGcReceiptDirectoryInventory(scope, store, operation);
	managedGcReserveInventoryWork(operation, directoryInventory.entries.length);
	const matching = directoryInventory.entries.filter(entry => entry.name.startsWith(prefix));
	if (matching.some(entry => !entry.isFile() || entry.isSymbolicLink()))
		throw new Error("task_artifact_owner_continuation_corrupt");
	managedGcReserveInventoryWork(operation, matching.length);
	const names = matching.map(entry => entry.name);
	const pendingPrefix = `${prefix}owner_pending-`;
	for (const name of names) {
		if (
			name !== `${prefix}prepared.json` &&
			name !== `${prefix}artifacts_removed.json` &&
			name !== `${prefix}owner_retired.json` &&
			!name.startsWith(pendingPrefix)
		)
			throw new Error("task_artifact_owner_continuation_corrupt");
	}
	return names;
}

function managedGcSameReceiptDirectoryInventory(
	left: ManagedGcDirectoryInventory,
	right: ManagedGcDirectoryInventory,
): boolean {
	return (
		left.entryCount === right.entryCount &&
		left.physicalEntryCount === right.physicalEntryCount &&
		managedGcSameDirectoryEvidence(left.evidence, right.evidence) &&
		left.entries.length === right.entries.length &&
		left.entries.every(
			(entry, index) =>
				entry.name === right.entries[index]?.name &&
				entry.isDirectory() === right.entries[index]?.isDirectory() &&
				entry.isFile() === right.entries[index]?.isFile() &&
				entry.isSymbolicLink() === right.entries[index]?.isSymbolicLink() &&
				entry.isBlockDevice() === right.entries[index]?.isBlockDevice() &&
				entry.isCharacterDevice() === right.entries[index]?.isCharacterDevice() &&
				entry.isFIFO() === right.entries[index]?.isFIFO() &&
				entry.isSocket() === right.entries[index]?.isSocket(),
		)
	);
}

function managedGcOptionalReceiptDirectoryInventory(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
): ManagedGcDirectoryInventory | undefined {
	try {
		managedGcReserveInventoryWork(operation);
		store.captureDirectoryIdentity(MANAGED_GC_RETIREMENT_RECEIPTS);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;
		throw error;
	}
	return managedGcReceiptDirectoryInventory(scope, store, operation);
}

const MANAGED_GC_MISPLACEMENT_ROLES = [
	MANAGED_GC_RETIREMENT_LOCKS,
	`${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_TOMBSTONES_DIRECTORY}`,
] as const;

function isMisplacedGcReceiptRoleName(relative: string, name: string): boolean {
	if (!name.toLowerCase().startsWith(MANAGED_GC_RETIREMENT_PREFIX)) return false;
	return !(relative === MANAGED_GC_RETIREMENT_LOCKS && isManagedGcLockRoleName(name));
}

function managedGcRoleDirectoryEvidenceKey(scope: ManagedScope, relative: string): string {
	try {
		const stat = fs.lstatSync(path.join(scope.directoryPath, relative), { bigint: true });
		return `${canonicalDeviceId(stat.dev, managedScopePlatform(scope))}:${canonicalFileId(stat.ino)}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return "absent";
		throw error;
	}
}

/** Stable generation for the roles that can hide a displaced receipt. */
function managedGcReceiptPlacementGeneration(scope: ManagedScope): string {
	return MANAGED_GC_MISPLACEMENT_ROLES.map(relative => managedGcRoleDirectoryEvidenceKey(scope, relative)).join("|");
}

// A swap before discovery preserves the three names while hiding a journal.
// Other roles can withhold deletion but never supply replay authority.
function assertGcReceiptPlacement(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
): void {
	for (const relative of MANAGED_GC_MISPLACEMENT_ROLES) {
		managedGcReserveInventoryWork(operation);
		if (!managedGcOptionalRoleIdentity(store, relative)) continue;
		managedGcStreamDirectoryInventory(
			path.join(scope.directoryPath, relative),
			entry => {
				if (isMisplacedGcReceiptRoleName(relative, entry.name))
					throw new Error("managed_gc_scope_authority_mismatch");
				return false;
			},
			() => false,
			operation,
		);
	}
}

function managedGcDiscoveryScopeFence(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	scopeIdentity: { readonly dev: string; readonly ino: string },
	binding: ManagedFileSnapshot,
	openReader: () => ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
): ManagedGcDiscoveryScopeFence {
	managedGcReserveInventoryWork(operation);
	const internalDirectoryIdentity = store.captureDirectoryIdentity(MANAGED_INTERNAL_DIRECTORY);
	managedGcReserveInventoryWork(operation);
	const locksDirectoryIdentity = managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_LOCKS);
	managedGcReserveInventoryWork(operation);
	return {
		scope,
		scopeIdentity,
		binding,
		internalDirectoryIdentity,
		locksDirectoryIdentity,
		receiptInventory: managedGcOptionalReceiptDirectoryInventory(scope, store, operation),
		openReader,
	};
}

function managedGcAssertDiscoveryScopeFence(
	fence: ManagedGcDiscoveryScopeFence,
	operation: ManagedGcInventoryOperation,
	generationOnly = false,
): void {
	managedGcReserveInventoryWork(operation);
	const store = fence.openReader();
	let primaryError: unknown;
	let hasPrimaryError = false;
	try {
		managedGcReserveInventoryWork(operation);
		store.verifyRootSecurity();
		managedGcReserveInventoryWork(operation);
		const currentScope = fs.lstatSync(fence.scope.directoryPath, { bigint: true });
		if (
			!currentScope.isDirectory() ||
			currentScope.isSymbolicLink() ||
			canonicalDeviceId(currentScope.dev, managedScopePlatform(fence.scope)).toString() !==
				fence.scopeIdentity.dev ||
			canonicalFileId(currentScope.ino).toString() !== fence.scopeIdentity.ino
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation);
		const currentBinding = store.readExpected(MANAGED_SESSION_BINDING_FILE);
		if (
			!currentBinding ||
			!util.isDeepStrictEqual(currentBinding.identity, fence.binding.identity) ||
			!currentBinding.bytes.equals(fence.binding.bytes)
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation);
		const internalDirectoryIdentity = store.captureDirectoryIdentity(MANAGED_INTERNAL_DIRECTORY);
		if (
			internalDirectoryIdentity.dev !== fence.internalDirectoryIdentity.dev ||
			internalDirectoryIdentity.ino !== fence.internalDirectoryIdentity.ino
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation);
		const currentLocks = managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_LOCKS);
		if (!managedGcSameRoleIdentity(fence.locksDirectoryIdentity, currentLocks))
			throw new Error("managed_gc_scope_authority_mismatch");
		if (generationOnly) {
			// Discovery authenticated the complete name inventory. A historical
			// scope has no GC records; only a role or name mutation can add one.
			const role = managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_RECEIPTS);
			const expected = fence.receiptInventory?.evidence;
			if (
				!managedGcSameRoleIdentity(expected, role) ||
				(expected &&
					!managedGcSameDirectoryEvidence(
						expected,
						managedGcDirectoryEvidence(
							fs.lstatSync(path.join(fence.scope.directoryPath, MANAGED_GC_RETIREMENT_RECEIPTS), {
								bigint: true,
							}),
						),
					))
			)
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
		} else {
			const currentReceipts = managedGcOptionalReceiptDirectoryInventory(fence.scope, store, operation);
			if (
				(fence.receiptInventory === undefined) !== (currentReceipts === undefined) ||
				(fence.receiptInventory !== undefined &&
					currentReceipts !== undefined &&
					!managedGcSameReceiptDirectoryInventory(fence.receiptInventory, currentReceipts))
			)
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
		}
		managedGcReserveInventoryWork(operation);
		store.assertBound();
	} catch (error) {
		primaryError = error;
		hasPrimaryError = true;
	}
	let closeError: unknown;
	try {
		store.close();
	} catch (error) {
		closeError = error;
	}
	if (hasPrimaryError) throw primaryError;
	if (closeError !== undefined) throw closeError;
}

function assertManagedGcReceiptHistoryDirectoryUnchanged(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	history: ManagedGcReceiptHistory,
	operation: ManagedGcInventoryOperation,
): void {
	const current = managedGcReceiptDirectoryInventory(scope, store, operation);
	if (
		!managedGcSameReceiptDirectoryInventory(history.directoryInventory, current) ||
		current.entryCount !== history.directoryEntryCount ||
		!managedGcSameDirectoryEvidence(current.evidence, history.directoryEvidence)
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
}

async function withManagedGcRetirementJournal<T>(
	scope: ManagedScope,
	transcriptPath: string,
	operation: (
		trusted: ManagedGcTrustedScope,
		store: ManagedSessionDescendantStore,
		lock: ManagedStorageLock,
	) => Promise<T> | T,
	options: { readonly createRoles?: boolean; readonly journal?: ManagedGcArtifactJournal } = {},
): Promise<T> {
	const trusted = managedGcTrustedScope(scope);
	validateManagedGcTranscriptPath(scope, transcriptPath);
	const store = managedGcScopeStore(scope, trusted);
	const createRoles = options.createRoles !== false;
	let lock: ManagedStorageLock | undefined;
	let operationError: unknown;
	let result: T | undefined;
	let operationCompleted = false;
	let hasOperationError = false;
	try {
		store.verifyRootSecurity();
		const journal = options.journal ?? (createRoles ? undefined : new ManagedGcArtifactJournal());
		const lockDirectoryPin = journal?.assertRoles(scope, store);
		if (createRoles) {
			store.ensureDirectory(MANAGED_GC_RETIREMENT_RECEIPTS);
			store.ensureDirectory(MANAGED_GC_RETIREMENT_LOCKS);
		}
		lock = await acquireManagedLock(
			path.join(scope.directoryPath, MANAGED_GC_RETIREMENT_LOCKS),
			MANAGED_GC_RETIREMENT_SCOPE_LOCK_NAME,
			trusted.root,
			trusted.policy,
			{ ensureDirectory: createRoles, lockDirectoryPin },
		);
		lock.assertOwned();
		store.assertBound();
		journal?.assertRoles(scope, store);
		result = await operation(trusted, store, lock);
		operationCompleted = true;
	} catch (error) {
		operationError = error;
		hasOperationError = true;
	}
	let releaseError: unknown;
	let hasReleaseError = false;
	if (lock) {
		try {
			await lock.release();
		} catch (error) {
			releaseError = error;
			hasReleaseError = true;
		}
	}
	let closeError: unknown;
	let hasCloseError = false;
	try {
		store.close();
	} catch (error) {
		closeError = error;
		hasCloseError = true;
	}
	if (hasOperationError && (hasReleaseError || hasCloseError))
		throw new AggregateError(
			[operationError, ...(hasReleaseError ? [releaseError] : []), ...(hasCloseError ? [closeError] : [])],
			"managed_gc_retirement_operation_and_cleanup_failed",
		);
	if (hasOperationError) throw operationError;
	if (hasReleaseError) throw releaseError;
	if (hasCloseError) throw closeError;
	if (!operationCompleted) throw new Error("managed_gc_retirement_result_missing");
	return result as T;
}

function groupManagedGcReceipts(
	inventory: ManagedGcDirectoryInventory,
	operation: ManagedGcInventoryOperation,
): Map<string, string[]> {
	managedGcReserveInventoryWork(operation, inventory.physicalEntryCount);
	const groups = new Map<string, string[]>();
	for (const item of inventory.entries) {
		if (!item.name.startsWith(MANAGED_GC_RETIREMENT_PREFIX)) continue;
		const match =
			/^gc-retirement-([a-f0-9]{64})-(?:prepared|artifacts_removed|owner_retired|owner_pending-[0-9]{8,})\.json$/u.exec(
				item.name,
			);
		if (!item.isFile() || item.isSymbolicLink() || !match)
			throw new Error("task_artifact_owner_continuation_corrupt");
		managedGcReserveInventoryWork(operation, 2);
		const key = match[1]!;
		let group = groups.get(key);
		if (!group) {
			managedGcReserveInventoryWork(operation);
			group = [];
			groups.set(key, group);
		}
		group.push(item.name);
	}
	for (const [key, group] of groups) {
		if (!group.includes(`${MANAGED_GC_RETIREMENT_PREFIX}${key}-prepared.json`))
			throw new Error("task_artifact_owner_continuation_state_missing");
	}
	return groups;
}

function readManagedGcPreparedHeader(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	operation: ManagedGcInventoryOperation,
	name: string,
	history: MutableManagedGcReceiptHistory,
): { transcriptPath: string; snapshot: ManagedFileSnapshot; value: unknown; history: MutableManagedGcReceiptHistory } {
	const relative = `${MANAGED_GC_RETIREMENT_RECEIPTS}/${name}`;
	const snapshot = readManagedGcReceiptSnapshot(store, relative, history);
	if (!snapshot) throw new Error("task_artifact_owner_continuation_state_missing");
	let value: unknown;
	try {
		value = JSON.parse(snapshot.bytes.toString("utf8"));
	} catch {
		throw new Error("task_artifact_owner_continuation_corrupt");
	}
	const transcriptPath =
		value && typeof value === "object" ? (value as Record<string, unknown>).transcriptPath : undefined;
	if (typeof transcriptPath !== "string") throw new Error("task_artifact_owner_continuation_authority_mismatch");
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(transcriptPath));
	validateManagedGcTranscriptPath(scope, transcriptPath);
	if (managedGcRetirementReceiptRelativePath(transcriptPath, "prepared") !== relative)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	return { transcriptPath, snapshot, value, history };
}

/** Per disk-GC pass. Receipt keys hash the spelling, not the filesystem identity.
 * Index immutable prepared records once per stable journal, including aliases.
 * No index entry confers authority to replay or delete a session. */
export class ManagedGcArtifactJournal {
	constructor(readonly prefixBudget = new RetirementPrefixBudget()) {}
	// One budget per disk collection, not per candidate or per lock. Even
	// repeated invalidations by other writers cannot force unbounded rescans.
	readonly #unverified = new Set<string>();
	readonly #aliasReservations = new Set<string>();
	readonly #rolePins = new Map<string, ManagedGcScopeRolePin>();
	readonly #receiptPlacement = new Map<string, Map<string, { readonly key: string; readonly clean: boolean }>>();
	readonly #lookupBudgets = new Map<string, number>();
	#remainingLookups = MANAGED_GC_INVENTORY_MAX_WORK_UNITS;
	#reserveLookups(count: number): void {
		if (count > this.#remainingLookups) {
			this.#remainingLookups = 0;
			managedGcJournalCapacity();
		}
		this.#remainingLookups -= count;
	}

	/** Bind the role identities authenticated by one discovery pass for this scope. */
	pinScopeRole(pin: ManagedGcScopeRolePin): void {
		const normalized: ManagedGcScopeRolePin = {
			directoryPath: pin.directoryPath,
			internalDirectory: { dev: pin.internalDirectory.dev, ino: pin.internalDirectory.ino },
			locksDirectory: pin.locksDirectory ? { dev: pin.locksDirectory.dev, ino: pin.locksDirectory.ino } : undefined,
			receiptsDirectory: pin.receiptsDirectory
				? { dev: pin.receiptsDirectory.dev, ino: pin.receiptsDirectory.ino }
				: undefined,
		};
		const existing = this.#rolePins.get(normalized.directoryPath);
		if (existing && !managedGcSameScopeRolePin(existing, normalized))
			throw new Error("managed_gc_scope_authority_mismatch");
		this.#rolePins.set(normalized.directoryPath, normalized);
	}

	#captureScopeRolePin(scope: ManagedScope, store: ManagedSessionDescendantStore): ManagedGcScopeRolePin | undefined {
		const internalDirectory = managedGcOptionalRoleIdentity(store, MANAGED_INTERNAL_DIRECTORY);
		if (!internalDirectory) return undefined;
		return {
			directoryPath: scope.directoryPath,
			internalDirectory,
			locksDirectory: managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_LOCKS),
			receiptsDirectory: managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_RECEIPTS),
		};
	}

	#scopeRoleMatchesPin(scope: ManagedScope, store: ManagedSessionDescendantStore): boolean {
		const captured = this.#captureScopeRolePin(scope, store);
		if (!captured) return false;
		const pinned = this.#rolePins.get(scope.directoryPath);
		if (!pinned) {
			this.#rolePins.set(scope.directoryPath, captured);
			return captured.locksDirectory !== undefined && captured.receiptsDirectory !== undefined;
		}
		return (
			pinned.locksDirectory !== undefined &&
			pinned.receiptsDirectory !== undefined &&
			managedGcSameScopeRolePin(pinned, captured)
		);
	}

	assertRoles(scope: ManagedScope, store?: ManagedSessionDescendantStore): ManagedGcScopeRoleIdentity {
		if (!store) {
			const reader = managedGcScopeReader(scope, managedGcTrustedScope(scope));
			return managedGcWithClosedReader(reader, () => this.assertRoles(scope, reader));
		}
		store.assertBound();
		if (!this.#scopeRoleMatchesPin(scope, store)) throw new Error("managed_gc_scope_authority_mismatch");
		if (!this.#receiptPlacementClean(scope, store)) throw new Error("managed_gc_scope_authority_mismatch");
		store.assertBound();
		const locks = this.#rolePins.get(scope.directoryPath)?.locksDirectory;
		if (!locks) throw new Error("managed_gc_scope_authority_mismatch");
		return locks;
	}
	#receiptPlacementClean(scope: ManagedScope, store: ManagedSessionDescendantStore): boolean {
		const cachedForScope =
			this.#receiptPlacement.get(scope.directoryPath) ??
			new Map<string, { readonly key: string; readonly clean: boolean }>();
		this.#receiptPlacement.set(scope.directoryPath, cachedForScope);
		for (const relative of MANAGED_GC_MISPLACEMENT_ROLES) {
			let key: string;
			try {
				key = managedGcRoleDirectoryEvidenceKey(scope, relative);
			} catch {
				return false;
			}
			const cached = cachedForScope.get(relative);
			if (cached?.key === key) {
				if (!cached.clean) return false;
				continue;
			}
			const budgetKey = `${scope.directoryPath}|${relative}`;
			let budget = this.#lookupBudgets.get(budgetKey) ?? MANAGED_GC_INVENTORY_MAX_WORK_UNITS;
			const reserve = (count: number): void => {
				if (count > budget) {
					budget = 0;
					this.#lookupBudgets.set(budgetKey, 0);
					managedGcJournalCapacity();
				}
				budget -= count;
				this.#lookupBudgets.set(budgetKey, budget);
			};
			try {
				store.assertBound();
				const operation = newManagedGcInspectionOperation();
				if (managedGcOptionalRoleIdentity(store, relative)) {
					reserve(8);
					managedGcStreamDirectoryInventory(
						path.join(scope.directoryPath, relative),
						entry => {
							// Charge both passes while reading, not after an over-budget scan.
							reserve(1);
							if (isMisplacedGcReceiptRoleName(relative, entry.name))
								throw new Error("managed_gc_scope_authority_mismatch");
							return false;
						},
						() => false,
						operation,
					);
				}
				store.assertBound();
				if (key !== managedGcRoleDirectoryEvidenceKey(scope, relative)) {
					cachedForScope.set(relative, { key, clean: false });
					return false;
				}
				cachedForScope.set(relative, { key, clean: true });
			} catch {
				cachedForScope.set(relative, { key, clean: false });
				return false;
			}
		}
		return true;
	}
	readonly #scopes = new Map<
		string,
		{
			evidence: ManagedGcDirectoryEvidence;
			parent: ManagedGcDirectoryEvidence;
			paths: Map<string, string | undefined>;
			liveAliases: Set<string>;
			identities: Set<string>;
			prefixes: Map<string, ManagedGcSessionRetirementTarget["transcriptIdentity"]>;
		}
	>();

	#protected(
		scope: ManagedScope,
		transcriptPath: string,
		store: ManagedSessionDescendantStore,
		operation = newManagedGcInspectionOperation(),
	): boolean {
		validateManagedGcTranscriptPath(scope, transcriptPath);
		store.verifyRootSecurity();
		store.assertBound();
		if (!this.#scopeRoleMatchesPin(scope, store)) return true;
		if (!this.#receiptPlacementClean(scope, store)) return true;
		if (readManagedGcReceiptSnapshot(store, managedGcRetirementReceiptRelativePath(transcriptPath, "prepared")))
			return true;
		const directory = path.join(scope.directoryPath, MANAGED_GC_RETIREMENT_RECEIPTS);
		const evidence = managedGcDirectoryEvidence(fs.lstatSync(directory, { bigint: true }));
		const parent = managedGcDirectoryEvidence(fs.lstatSync(scope.directoryPath, { bigint: true }));
		// A failed rebuild stays unavailable for this pass. Do not retry an
		// incomplete or over-budget scan for every candidate in the scope.
		if (this.#unverified.has(directory)) return true;
		let index = this.#scopes.get(directory);
		if (
			!index ||
			!managedGcSameDirectoryEvidence(index.evidence, evidence) ||
			index.parent.dev !== parent.dev ||
			index.parent.ino !== parent.ino
		) {
			if (!this.#remainingLookups) return true;
			this.#unverified.add(directory);
			const inventory = managedGcReceiptDirectoryInventory(scope, store, operation);
			const history: MutableManagedGcReceiptHistory = { encodedBytes: 0, admittedFiles: new Set() };
			const identities = new Set<string>();
			const prefixes = new Map<string, ManagedGcSessionRetirementTarget["transcriptIdentity"]>();
			const context = taskArtifactOwnerStorageContextForScope(scope);
			const digest = scopeDigest(scope.platform, scope.canonicalCwd);
			const paths = new Map<string, string | undefined>();
			this.#reserveLookups(inventory.physicalEntryCount);
			for (const [key, names] of groupManagedGcReceipts(inventory, operation)) {
				const name = `${MANAGED_GC_RETIREMENT_PREFIX}${key}-prepared.json`;
				const header = readManagedGcPreparedHeader(scope, store, operation, name, history);
				const target = targetFromPreparedRecord(header.value, header.transcriptPath);
				const identity = target.transcriptIdentity;
				const prepared = parseManagedGcRetirementReceipt(header.value, digest, context, target);
				const sibling = prepared.artifactPlan?.directory;
				const directoryKey = sibling ? `directory:${sibling.dev}:${sibling.ino}` : undefined;
				// Only a prepared journal still protects an artifact tree that may have
				// moved. Later states record proven artifact removal, so the freed
				// directory inode must not protect an unrelated reused directory.
				const artifactsName = `${MANAGED_GC_RETIREMENT_PREFIX}${key}-artifacts_removed.json`;
				let artifactsRemoved = false;
				if (directoryKey && names.includes(artifactsName)) {
					const parsed = parseManagedGcReceiptFile(
						store,
						`${MANAGED_GC_RETIREMENT_RECEIPTS}/${artifactsName}`,
						scope,
						context,
						target,
						history,
					);
					if (!parsed || parsed.state !== "artifacts_removed")
						throw new Error("task_artifact_owner_continuation_state_missing");
					assertSameManagedGcImmutableAuthority(prepared, parsed);
					artifactsRemoved = true;
				}
				const retired =
					directoryKey &&
					names.some(name => name.endsWith("-owner_retired.json")) &&
					readManagedGcSessionRetirementReceiptUnlocked(
						scope,
						header.transcriptPath,
						{ ownerContext: context },
						store,
						operation,
						inventory,
						names,
						header,
						true,
					).receipt?.state === "owner_retired";
				if (directoryKey && !artifactsRemoved && !retired) identities.add(directoryKey);
				paths.set(header.transcriptPath, undefined);
				const file = `${identity.dev}:${identity.ino}`;
				// Multiple recorded generations are ambiguous: withhold rather
				// than hashing one large transcript against every historical prefix.
				if (prefixes.has(file) || (!prepared.artifactPlan && names.length === 1)) identities.add(file);
				else prefixes.set(file, identity);
			}
			const after = managedGcReceiptDirectoryInventory(scope, store, operation, inventory);
			if (!managedGcSameReceiptDirectoryInventory(inventory, after))
				throw new Error("managed_gc_scope_authority_mismatch");
			if (
				!managedGcSameDirectoryEvidence(
					parent,
					managedGcDirectoryEvidence(fs.lstatSync(scope.directoryPath, { bigint: true })),
				)
			)
				throw new Error("managed_gc_scope_authority_mismatch");
			index = { evidence: inventory.evidence, parent, paths, liveAliases: new Set(), identities, prefixes };
			this.#reserveLookups(index.paths.size);
			this.#refreshAliases(index, scope, parent);
			this.#scopes.set(directory, index);
			this.#unverified.delete(directory);
		} else {
			// Reserve the possible parent change caused by the preceding deletion
			// in both modes. A locked second check need not reserve twice unless
			// the parent actually changed between the two checks.
			const changed = !managedGcSameDirectoryEvidence(index.parent, parent);
			if (changed || !this.#aliasReservations.has(transcriptPath)) this.#reserveLookups(index.paths.size);
			if (changed) {
				this.#unverified.add(directory);
				this.#refreshAliases(index, scope, parent);
				this.#unverified.delete(directory);
			}
		}
		this.#aliasReservations.add(transcriptPath);
		const current = fs.lstatSync(transcriptPath, { bigint: true });
		const sibling = fs.lstatSync(transcriptPath.slice(0, -".jsonl".length), { bigint: true, throwIfNoEntry: false });
		store.assertBound();
		if (
			sibling &&
			(index.identities.has(`directory:${sibling.dev}:${sibling.ino}`) ||
				index.liveAliases.has(`directory:${sibling.dev}:${sibling.ino}`))
		)
			return true;
		const file = `${current.dev}:${current.ino}`;
		if (index.identities.has(file) || index.liveAliases.has(file)) return true;
		const prefix = index.prefixes.get(file);
		if (!prefix) return false;
		// Read only possible aliases. A rename plus touch changes mtime, but
		// unlike inode reuse it leaves the journaled content intact.
		const matched = this.prefixBudget.matches(transcriptPath, prefix, current.dev, current.ino);
		store.assertBound();
		return matched;
	}

	#refreshAliases(
		index: { paths: Map<string, string | undefined>; liveAliases: Set<string>; parent: ManagedGcDirectoryEvidence },
		scope: ManagedScope,
		parent: ManagedGcDirectoryEvidence,
	): void {
		// Parent mutations can change live aliases, not the immutable journal.
		const aliases = new Set<string>();
		for (const [pathname, retiredRoot] of index.paths) {
			const live = fs.lstatSync(pathname, { bigint: true, throwIfNoEntry: false });
			if (!live) continue;
			aliases.add(`${live.dev}:${live.ino}`);
			if (retiredRoot) aliases.add(retiredRoot);
		}
		if (
			!managedGcSameDirectoryEvidence(
				parent,
				managedGcDirectoryEvidence(fs.lstatSync(scope.directoryPath, { bigint: true })),
			)
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		index.liveAliases = aliases;
		index.parent = parent;
	}

	static isProtectedForPublication(
		scope: ManagedScope,
		transcriptPath: string,
		store: ManagedSessionDescendantStore,
		lock: ManagedStorageLock,
		journal = new ManagedGcArtifactJournal(),
	): boolean {
		return journal.#protected(scope, transcriptPath, store, { kind: "leased-journal", lock });
	}

	isProtected(scope: ManagedScope, transcriptPath: string): boolean {
		const store = managedGcScopeReader(scope, managedGcTrustedScope(scope));
		return managedGcWithClosedReader(store, () => this.#protected(scope, transcriptPath, store));
	}

	async sweepUnjournaledGcArtifacts(
		scope: ManagedScope,
		transcriptPath: string,
		sweep: (assertOwned: () => void) => Promise<void>,
	): Promise<boolean> {
		let entered = false;
		try {
			return await withManagedGcRetirementJournal(
				scope,
				transcriptPath,
				async (_trusted, store, lock) => {
					if (this.#protected(scope, transcriptPath, store)) return false;
					entered = true;
					await sweep(() => {
						lock.assertOwned();
						this.assertRoles(scope, store);
					});
					return true;
				},
				{ createRoles: false, journal: this },
			);
		} catch (error) {
			if (!entered && error instanceof Error && error.message === "managed_gc_scope_authority_mismatch")
				return false;
			throw error;
		}
	}
}

/** Read the prepared authority first, then strictly validate every later receipt against it. */
export async function readManagedGcSessionRetirementReceipt(
	scope: ManagedScope,
	transcriptPath: string,
	allowRestoredContent = true,
): Promise<ManagedGcSessionRetirementReceipt | undefined> {
	const result = await withManagedGcRetirementJournal(
		scope,
		transcriptPath,
		(trusted, store, lock) =>
			readManagedGcSessionRetirementReceiptUnlocked(
				scope,
				transcriptPath,
				trusted,
				store,
				{
					kind: "leased-journal",
					lock,
				},
				undefined,
				undefined,
				undefined,
				allowRestoredContent,
			),
		{ createRoles: false },
	);
	return result.receipt;
}

/** Read an authenticated journal without creating lock/receipt directories or repairing security state. */
export async function readManagedGcSessionRetirementReceiptReadOnly(
	scope: ManagedScope,
	transcriptPath: string,
	replayFence?: LegacyArtifactGcFence,
): Promise<ManagedGcSessionRetirementReceipt | undefined> {
	const operation = newManagedGcInspectionOperation();
	managedGcReserveScopeComponentInputs(operation, scope);
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(transcriptPath));
	const trusted = managedGcTrustedScope(scope);
	validateManagedGcTranscriptPath(scope, transcriptPath);
	managedGcReserveInventoryWork(operation, 2);
	const store = managedGcScopeReader(scope, trusted);
	let receipt: ManagedGcSessionRetirementReceipt | undefined;
	let primaryError: unknown;
	let hasPrimaryError = false;
	try {
		managedGcReserveInventoryWork(operation);
		store.verifyRootSecurity();
		managedGcReserveInventoryWork(operation);
		store.assertBound();
		let receiptDirectoryPresent = true;
		try {
			managedGcReserveInventoryWork(operation);
			store.captureDirectoryIdentity(MANAGED_GC_RETIREMENT_RECEIPTS);
		} catch (error) {
			if (!hasFsCode(error, "ENOENT")) throw error;
			receiptDirectoryPresent = false;
		}
		if (receiptDirectoryPresent) {
			const inventory = managedGcReceiptDirectoryInventory(scope, store, operation);
			const read = readManagedGcSessionRetirementReceiptUnlocked(
				scope,
				transcriptPath,
				trusted,
				store,
				operation,
				inventory,
				undefined,
				undefined,
				true,
			);
			receipt = read.receipt;
			// The detach plan is immutable and lives only in the first record.
			if (read.prepared)
				replayFence?.beginPreparedReplay(read.prepared.artifactPlan, read.receipt?.state !== "prepared");
			const after = managedGcReceiptDirectoryInventory(scope, store, operation, inventory);
			if (!managedGcSameReceiptDirectoryInventory(inventory, after))
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
		}
	} catch (error) {
		primaryError = error;
		hasPrimaryError = true;
	}
	let closeError: unknown;
	try {
		store.close();
	} catch (error) {
		closeError = error;
	}
	if (hasPrimaryError) throw primaryError;
	if (closeError !== undefined) throw closeError;
	return receipt;
}

function hasManagedGcRetirementJournalWithoutWorkspace(
	scope: ManagedScope,
	operation: ManagedGcInventoryOperation,
	onInventory?: (fence: ManagedGcDiscoveryScopeFence, hasJournal: boolean) => void,
	reservations?: Map<string, string>,
	protectedTranscripts?: ManagedGcSessionRetirementReceipt[],
): boolean {
	managedGcReserveScopeComponentInputs(operation, scope);
	if (
		path.resolve(scope.canonicalCwd) !== scope.canonicalCwd ||
		scope.platform !== (process.platform === "win32" ? "win32" : "posix") ||
		scope.directoryName !== `v2-${scopeDigest(scope.platform, scope.canonicalCwd)}`
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	managedGcReserveInventoryWork(operation);
	const identity = fs.lstatSync(scope.directoryPath, { bigint: true });
	if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error("managed_gc_scope_authority_mismatch");
	const rootPath = configuredRootPath(scope);
	managedGcReserveInventoryWork(operation);
	const rootIdentity = fs.lstatSync(rootPath, { bigint: true });
	const assertRoot = (): void => {
		managedGcReserveInventoryWork(operation);
		const security = validateNativeSecurityResult(
			verifyExistingManagedScopeDirectory(rootPath),
			"verify",
			"directory",
		);
		managedGcReserveInventoryWork(operation);
		const current = fs.lstatSync(rootPath, { bigint: true });
		if (
			!security.ok ||
			!current.isDirectory() ||
			current.isSymbolicLink() ||
			current.dev !== rootIdentity.dev ||
			current.ino !== rootIdentity.ino
		)
			throw new Error("managed_gc_scope_authority_mismatch");
	};
	assertRoot();
	managedGcReserveInventoryWork(operation);
	const rootAuthority = managedDirectoryRoot(rootPath);
	const rootPlatform = managedScopePlatform(scope);
	if (
		rootAuthority.dev !== canonicalDeviceId(rootIdentity.dev, rootPlatform) ||
		rootAuthority.ino !== canonicalFileId(rootIdentity.ino)
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	managedGcReserveInventoryWork(operation, 2);
	const store = new ManagedSessionDescendantStore(
		rootAuthority,
		scope.directoryPath,
		undefined,
		scope.platform === "win32" ? "windows-existing-verify-first" : "default",
		scope.agentDir,
		{
			canonicalPath: scope.directoryPath,
			dev: canonicalDeviceId(identity.dev, rootPlatform),
			ino: canonicalFileId(identity.ino),
		},
		"read-only",
	);
	let result: boolean | undefined;
	let primaryError: unknown;
	let hasPrimaryError = false;
	try {
		managedGcReserveInventoryWork(operation);
		store.verifyRootSecurity();
		managedGcReserveInventoryWork(operation);
		const binding = store.readExpected(MANAGED_SESSION_BINDING_FILE);
		if (!binding || validateBindingRaw(scope, binding.bytes.toString("utf8")))
			throw new Error("managed_gc_scope_authority_mismatch");
		const readNames = (): ManagedGcDirectoryInventory | undefined => {
			try {
				return managedGcReceiptDirectoryInventory(scope, store, operation);
			} catch (error) {
				if (hasFsCode(error, "ENOENT")) return undefined;
				throw error;
			}
		};
		const before = readNames();
		managedGcReserveInventoryWork(operation);
		const placementBefore = managedGcReceiptPlacementGeneration(scope);
		assertGcReceiptPlacement(scope, store, operation);
		const currentBinding = store.readExpected(MANAGED_SESSION_BINDING_FILE);
		const after = readNames();
		if (
			!currentBinding ||
			!util.isDeepStrictEqual(binding.identity, currentBinding.identity) ||
			!binding.bytes.equals(currentBinding.bytes) ||
			(before === undefined) !== (after === undefined) ||
			(before !== undefined && after !== undefined && !managedGcSameReceiptDirectoryInventory(before, after)) ||
			placementBefore !== managedGcReceiptPlacementGeneration(scope)
		)
			throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation);
		store.verifyRootSecurity();
		assertRoot();
		const hasJournal = before?.entries.some(entry => entry.name.startsWith(MANAGED_GC_RETIREMENT_PREFIX)) ?? false;
		if (before && hasJournal && reservations) {
			// Missing workspace: read only the immutable reservation. Never
			// install a managed scope or return replay authority from this path.
			const history: MutableManagedGcReceiptHistory = { encodedBytes: 0, admittedFiles: new Set() };
			const context = {
				rootAuthority,
				sessionsRoot: scope.sessionsRoot,
				securityPolicy:
					scope.platform === "win32" ? ("windows-existing-verify-first" as const) : ("default" as const),
				profileAgentDir: scope.agentDir,
			};
			const scopeIdentity = captureManagedDirectoryIdentity(
				scope.directoryPath,
				identity,
				rootPlatform,
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
			);
			for (const [key, names] of groupManagedGcReceipts(before, operation)) {
				const header = readManagedGcPreparedHeader(
					scope,
					store,
					operation,
					`${MANAGED_GC_RETIREMENT_PREFIX}${key}-prepared.json`,
					history,
				);
				const target = targetFromPreparedRecord(header.value, header.transcriptPath);
				const digest = scopeDigest(scope.platform, scope.canonicalCwd);
				const prepared = parseManagedGcRetirementReceipt(
					header.value,
					digest,
					context,
					target,
					managedScopePlatform(scope),
				);
				protectedTranscripts?.push(prepared);
				const readStateFile = (name: string, state: ManagedGcSessionRetirementState) => {
					const parsed = parseManagedGcReceiptFile(
						store,
						`${MANAGED_GC_RETIREMENT_RECEIPTS}/${name}`,
						scope,
						context,
						target,
						history,
						scopeIdentity,
					);
					if (!parsed || parsed.state !== state) throw new Error("task_artifact_owner_continuation_state_missing");
					assertSameManagedGcImmutableAuthority(prepared, parsed);
					return parsed;
				};
				const artifactsName = `${MANAGED_GC_RETIREMENT_PREFIX}${key}-artifacts_removed.json`;
				const artifactsRemovedReceipt = names.includes(artifactsName)
					? readStateFile(artifactsName, "artifacts_removed")
					: undefined;
				const retiredName = `${MANAGED_GC_RETIREMENT_PREFIX}${key}-owner_retired.json`;
				const ownerRetiredReceipt = names.includes(retiredName)
					? readStateFile(retiredName, "owner_retired")
					: undefined;
				if (
					(names.some(name => name.includes("-owner_pending-")) || ownerRetiredReceipt) &&
					!artifactsRemovedReceipt
				)
					throw new Error("task_artifact_owner_continuation_state_missing");
				if (ownerRetiredReceipt && !fs.lstatSync(header.transcriptPath, { throwIfNoEntry: false })) continue;
				// Only a prepared journal still protects an artifact tree that may
				// have moved. Every later state records proven artifact removal, so
				// its inode is free to be reused by an unrelated directory.
				if (!artifactsRemovedReceipt) rememberReservation(reservations, scope, prepared);
			}
			const finalNames = readNames();
			if (
				!finalNames ||
				!managedGcSameReceiptDirectoryInventory(before, finalNames) ||
				placementBefore !== managedGcReceiptPlacementGeneration(scope)
			)
				throw new Error("managed_gc_scope_authority_mismatch");
		}
		if (onInventory) {
			managedGcReserveInventoryWork(operation);
			const internalDirectoryIdentity = store.captureDirectoryIdentity(MANAGED_INTERNAL_DIRECTORY);
			managedGcReserveInventoryWork(operation);
			const locksDirectoryIdentity = managedGcOptionalRoleIdentity(store, MANAGED_GC_RETIREMENT_LOCKS);
			const policy: ManagedSessionSecurityPolicy =
				scope.platform === "win32" ? "windows-existing-verify-first" : "default";
			managedGcReserveInventoryWork(operation, 2);
			onInventory(
				{
					scope,
					scopeIdentity: managedGcDirectoryEvidence(identity),
					binding,
					internalDirectoryIdentity,
					locksDirectoryIdentity,
					receiptInventory: before,
					openReader: () => {
						managedGcReserveInventoryWork(operation, 2);
						return new ManagedSessionDescendantStore(
							rootAuthority,
							scope.directoryPath,
							undefined,
							policy,
							scope.agentDir,
							{
								canonicalPath: scope.directoryPath,
								dev: canonicalDeviceId(identity.dev, managedScopePlatform(scope)),
								ino: canonicalFileId(identity.ino),
							},
							"read-only",
						);
					},
				},
				hasJournal,
			);
		}
		result = hasJournal;
	} catch (error) {
		primaryError = error;
		hasPrimaryError = true;
	}
	let closeError: unknown;
	try {
		store.close();
	} catch (error) {
		closeError = error;
	}
	if (hasPrimaryError) throw primaryError;
	if (closeError !== undefined) throw closeError;
	return result as boolean;
}

/** Discover complete owner journals under authenticated existing v2 scopes without initializing storage. */
function rememberReservation(
	index: Map<string, string>,
	scope: ManagedScope,
	prepared: ManagedGcSessionRetirementReceipt,
): void {
	const dir = prepared.artifactPlan?.directory;
	if (!dir) return;
	const key = gcReservationKey(dir.dev, dir.ino);
	const source = path.relative(scope.sessionsRoot, prepared.transcriptPath);
	if (index.has(key) && index.get(key) !== source) throw new Error("retirement_journal_protected");
	index.set(key, source);
}

export async function discoverManagedGcSessionRetirementReceipts(input: {
	agentDir: string;
	sessionsRoot: string;
	historicalChecks?: Map<string, () => void>;
	canonicalWorkspaces?: Map<string, string>;
	onReservations?: (
		index: ReadonlyMap<string, string>,
		protectedTranscripts: readonly ManagedGcSessionRetirementReceipt[],
	) => void;
	/** Pass each pin to ManagedGcArtifactJournal.pinScopeRole before sweep or ordinary retirement. */
	onScopeRolePins?: (pins: readonly ManagedGcScopeRolePin[]) => void;
}): Promise<readonly { readonly scope: ManagedScope; readonly receipt: ManagedGcSessionRetirementReceipt }[]> {
	const operation = newManagedGcInspectionOperation();
	return discoverManagedGcSessionRetirementReceiptsWithOperation(input, operation);
}

async function discoverManagedGcSessionRetirementReceiptsWithOperation(
	input: {
		agentDir: string;
		sessionsRoot: string;
		historicalChecks?: Map<string, () => void>;
		canonicalWorkspaces?: Map<string, string>;
		onReservations?: (
			index: ReadonlyMap<string, string>,
			protectedTranscripts: readonly ManagedGcSessionRetirementReceipt[],
		) => void;
		onScopeRolePins?: (pins: readonly ManagedGcScopeRolePin[]) => void;
	},
	operation: ManagedGcInventoryOperation,
): Promise<readonly { readonly scope: ManagedScope; readonly receipt: ManagedGcSessionRetirementReceipt }[]> {
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(input.agentDir));
	const reservations = new Map<string, string>();
	const protectedTranscripts: ManagedGcSessionRetirementReceipt[] = [];
	let unavailableJournal = false;
	const agentDir = canonicalizeTrustedPath(input.agentDir);
	managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(input.sessionsRoot));
	const sessionsRoot = canonicalizeTrustedPath(input.sessionsRoot);
	managedGcReserveInventoryWork(operation);
	const profileStat = fs.lstatSync(agentDir, { bigint: true });
	managedGcReserveInventoryWork(operation);
	const rootStat = fs.lstatSync(sessionsRoot, { bigint: true });
	for (const [pathname, stat] of [
		[agentDir, profileStat],
		[sessionsRoot, rootStat],
	] as const) {
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation);
		const verified = validateNativeSecurityResult(
			verifyExistingManagedScopeDirectory(pathname),
			"verify",
			"directory",
		);
		if (!verified.ok) throw new Error("managed_gc_scope_authority_mismatch");
	}
	const inventoryBefore = {
		dev: rootStat.dev,
		ino: rootStat.ino,
		profileDev: profileStat.dev,
		profileIno: profileStat.ino,
	};
	managedGcReserveInventoryWork(operation);
	const rootInventory = managedGcStreamDirectoryInventory(
		sessionsRoot,
		entry => /^v2-[a-z2-7]{52}$/u.test(entry.name),
		entry => /^v2-[a-z2-7]{52}$/u.test(entry.name),
		operation,
	);
	const rootEvidence = managedGcDirectoryEvidence(rootStat);
	if (rootInventory.evidence.dev !== rootEvidence.dev || rootInventory.evidence.ino !== rootEvidence.ino)
		throw new Error("managed_gc_scope_authority_mismatch");
	const entries = rootInventory.entries;
	managedGcReserveInventoryWork(operation, entries.length);
	const result: Array<{ readonly scope: ManagedScope; readonly receipt: ManagedGcSessionRetirementReceipt }> = [];
	managedGcReserveInventoryWork(operation, entries.length);
	const scopeFences: ManagedGcDiscoveryScopeFence[] = [];
	// Fail closed for the whole root: a partial inventory cannot prove live sibling absence.
	for (const entry of entries) {
		if (!/^v2-[a-z2-7]{52}$/u.test(entry.name)) continue;
		if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation, 2);
		const scopePath = path.join(sessionsRoot, entry.name);
		const bindingPath = path.join(scopePath, MANAGED_SESSION_BINDING_FILE);
		managedGcReserveInventoryWork(operation);
		const bindingBytes = captureManagedFileNoFollow(bindingPath).bytes;
		let bindingValue: unknown;
		try {
			bindingValue = JSON.parse(bindingBytes.toString("utf8"));
		} catch {
			throw new Error("managed_gc_scope_authority_mismatch");
		}
		if (!isBinding(bindingValue) || bindingValue.identityDigest !== entry.name.slice(3))
			throw new Error("managed_gc_scope_authority_mismatch");
		managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(bindingValue.canonicalPath));
		const resolved = resolveManagedGcScopeForRead({ cwd: bindingValue.canonicalPath, agentDir, sessionsRoot });
		if (resolved.kind === "error" && resolved.code === "cwd_missing") {
			const storedScope: ManagedScope = {
				apiVersion: 1,
				layoutVersion: MANAGED_SESSION_LAYOUT_VERSION,
				identityVersion: MANAGED_SESSION_IDENTITY_VERSION,
				agentDir,
				sessionsRoot,
				canonicalCwd: bindingValue.canonicalPath,
				legacyLexicalCwd: bindingValue.canonicalPath,
				directoryName: entry.name,
				directoryPath: scopePath,
				platform: bindingValue.platform,
			};
			const hasJournal = hasManagedGcRetirementJournalWithoutWorkspace(
				storedScope,
				operation,
				(fence, journal) => {
					managedGcReserveInventoryWork(operation);
					scopeFences.push(fence);
					if (journal) return;
					input.historicalChecks?.set(entry.name, () => {
						const current = resolveManagedGcScopeForRead({
							cwd: storedScope.canonicalCwd,
							agentDir,
							sessionsRoot,
						});
						if (current.kind !== "error" || current.code !== "cwd_missing")
							throw new Error("retirement_journal_protected");
						managedGcAssertDiscoveryScopeFence(fence, operation, true);
					});
				},
				input.onReservations ? reservations : undefined,
				protectedTranscripts,
			);
			unavailableJournal ||= hasJournal;
			continue;
		}
		if (resolved.kind !== "resolved" || resolved.scope.directoryPath !== scopePath)
			throw new Error("managed_gc_scope_authority_mismatch");
		const scope = resolved.scope;
		input.canonicalWorkspaces?.set(entry.name, scope.canonicalCwd);
		managedGcReserveScopeComponentInputs(operation, scope);
		const trusted = managedGcTrustedScope(scope);
		managedGcReserveInventoryWork(operation, 2);
		const store = managedGcScopeReader(scope, trusted);
		const hasReceiptDirectory = managedGcWithClosedReader(store, () => {
			managedGcReserveInventoryWork(operation);
			const binding = store.readExpected(MANAGED_SESSION_BINDING_FILE);
			if (
				!binding ||
				validateBindingRaw(scope, binding.bytes.toString("utf8")) ||
				!binding.bytes.equals(bindingBytes)
			)
				throw new Error("managed_gc_scope_authority_mismatch");
			const scopeFence = managedGcDiscoveryScopeFence(
				scope,
				store,
				{ dev: trusted.identity.dev.toString(), ino: trusted.identity.ino.toString() },
				binding,
				() => {
					managedGcReserveInventoryWork(operation, 2);
					return managedGcScopeReader(scope, trusted);
				},
				operation,
			);
			// Disk collection consumes these pins. The protocol inspector already
			// inventories and validates every role under this same operation budget.
			if (input.onScopeRolePins) {
				const placementBefore = managedGcReceiptPlacementGeneration(scope);
				assertGcReceiptPlacement(scope, store, operation);
				const currentReceipts = managedGcOptionalReceiptDirectoryInventory(scope, store, operation);
				if (
					(scopeFence.receiptInventory === undefined) !== (currentReceipts === undefined) ||
					(scopeFence.receiptInventory !== undefined &&
						currentReceipts !== undefined &&
						!managedGcSameReceiptDirectoryInventory(scopeFence.receiptInventory, currentReceipts)) ||
					placementBefore !== managedGcReceiptPlacementGeneration(scope)
				)
					throw new Error("managed_gc_scope_authority_mismatch");
			}
			managedGcReserveInventoryWork(operation);
			scopeFences.push(scopeFence);
			const receiptInventory = scopeFence.receiptInventory;
			if (!receiptInventory) return false;
			for (const [key, group] of groupManagedGcReceipts(receiptInventory, operation)) {
				const preparedName = `${MANAGED_GC_RETIREMENT_PREFIX}${key}-prepared.json`;
				managedGcReserveInventoryWork(operation);
				const bootstrapHistory: MutableManagedGcReceiptHistory = {
					encodedBytes: 0,
					admittedFiles: new Set<string>(),
				};
				const header = readManagedGcPreparedHeader(scope, store, operation, preparedName, bootstrapHistory);
				const read = readManagedGcSessionRetirementReceiptUnlocked(
					scope,
					header.transcriptPath,
					trusted,
					store,
					operation,
					receiptInventory,
					group,
					header,
					true,
				);
				const receipt = read.receipt;
				if (!receipt) throw new Error("task_artifact_owner_continuation_state_missing");
				managedGcReserveInventoryWork(operation);
				if (input.onReservations) protectedTranscripts.push(receipt);
				// Only a prepared journal still protects an artifact tree that may have
				// moved. Every later state records proven artifact removal, so its
				// inode is free to be reused by an unrelated directory.
				if (input.onReservations && read.prepared && receipt.state === "prepared")
					rememberReservation(reservations, scope, read.prepared);
				result.push({ scope, receipt });
			}
			const latestInventory = managedGcReceiptDirectoryInventory(scope, store, operation);
			if (!managedGcSameReceiptDirectoryInventory(receiptInventory, latestInventory))
				throw new Error("task_artifact_owner_continuation_authority_mismatch");
			return true;
		});
		if (!hasReceiptDirectory) continue;
	}
	for (const fence of scopeFences) managedGcAssertDiscoveryScopeFence(fence, operation);
	const rootInventoryAfter = managedGcStreamDirectoryInventory(
		sessionsRoot,
		entry => /^v2-[a-z2-7]{52}$/u.test(entry.name),
		entry => /^v2-[a-z2-7]{52}$/u.test(entry.name),
		operation,
	);
	if (!managedGcSameReceiptDirectoryInventory(rootInventory, rootInventoryAfter))
		throw new Error("managed_gc_scope_authority_mismatch");
	managedGcReserveInventoryWork(operation);
	const rootAfter = fs.lstatSync(sessionsRoot, { bigint: true });
	managedGcReserveInventoryWork(operation);
	const profileAfter = fs.lstatSync(agentDir, { bigint: true });
	if (
		!rootAfter.isDirectory() ||
		rootAfter.isSymbolicLink() ||
		rootAfter.dev !== inventoryBefore.dev ||
		rootAfter.ino !== inventoryBefore.ino ||
		!profileAfter.isDirectory() ||
		profileAfter.isSymbolicLink() ||
		profileAfter.dev !== inventoryBefore.profileDev ||
		profileAfter.ino !== inventoryBefore.profileIno
	)
		throw new Error("managed_gc_scope_authority_mismatch");
	managedGcReserveInventoryWork(operation, result.length);
	input.onScopeRolePins?.(scopeFences.map(managedGcScopeRolePinFromFence));
	input.onReservations?.(reservations, protectedTranscripts);
	if (unavailableJournal) throw new Error("managed_gc_scope_authority_mismatch");
	return result.sort((left, right) => left.receipt.transcriptPath.localeCompare(right.receipt.transcriptPath));
}

export const MANAGED_GC_PROTOCOL_ROLES: readonly ManagedGcProtocolRole[] = [
	MANAGED_LOCKS_DIRECTORY,
	MANAGED_RECEIPTS_DIRECTORY,
	MANAGED_TOMBSTONES_DIRECTORY,
];
const MANAGED_GC_PROTOCOL_MAX_ENTRIES = MANAGED_ARTIFACT_MAX_FILES;
const MANAGED_GC_LOCK_PROTOCOL_MAX_BYTES = 4096;

function managedGcLockProtocolBoundedRead(
	name: string,
): { readonly maxBytes: number; readonly capacityError: string } | undefined {
	if (isPinnedLockStagingName(name))
		return { maxBytes: MANAGED_GC_LOCK_PROTOCOL_MAX_BYTES, capacityError: "managed_gc_protocol_lock_role_invalid" };
	if (isManagedLockQuarantineName(name))
		return { maxBytes: 0, capacityError: "managed_gc_protocol_lock_quarantine_invalid" };
	if (isManagedGcLockRoleName(name))
		return { maxBytes: MANAGED_GC_LOCK_PROTOCOL_MAX_BYTES, capacityError: "managed_gc_protocol_lock_invalid" };
	return undefined;
}

function managedGcProtocolDirectoryStat(pathname: string): fs.BigIntStats {
	const stat = fs.lstatSync(pathname, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("managed_gc_protocol_directory_invalid");
	const security = validateNativeSecurityResult(verifyExistingManagedScopeDirectory(pathname), "verify", "directory");
	if (!security.ok) throw new Error("managed_gc_protocol_directory_invalid");
	return stat;
}

function managedGcProtocolDirectorySnapshot(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	role: ManagedGcProtocolRole | typeof MANAGED_INTERNAL_DIRECTORY,
	operation: ManagedGcInventoryOperation,
): { readonly path: string; readonly stat: fs.BigIntStats; readonly names: readonly string[] } {
	const relativePath = role === MANAGED_INTERNAL_DIRECTORY ? role : `${MANAGED_INTERNAL_DIRECTORY}/${role}`;
	managedGcReserveInventoryWork(
		operation,
		managedGcComponentInputAllowance(scope.directoryPath) + relativePath.length,
	);
	const pathname = path.join(scope.directoryPath, relativePath);
	managedGcReserveInventoryWork(operation);
	const before = managedGcProtocolDirectoryStat(pathname);
	managedGcReserveInventoryWork(operation);
	const retained = store.captureDirectoryIdentity(relativePath);
	if (
		retained.dev !== canonicalDeviceId(before.dev, managedScopePlatform(scope)).toString() ||
		retained.ino !== canonicalFileId(before.ino).toString()
	)
		throw new Error("managed_gc_protocol_directory_identity_mismatch");
	const inventory = managedGcStreamDirectoryInventory(
		pathname,
		entry => role === MANAGED_RECEIPTS_DIRECTORY && entry.name.startsWith(MANAGED_GC_RETIREMENT_PREFIX),
		() => true,
		operation,
	);
	managedGcReserveInventoryWork(operation, inventory.entries.length);
	const names = inventory.entries.map(entry => entry.name);
	managedGcReserveInventoryWork(operation);
	const after = managedGcProtocolDirectoryStat(pathname);
	if (
		after.dev !== before.dev ||
		after.ino !== before.ino ||
		after.mtimeNs !== before.mtimeNs ||
		after.ctimeNs !== before.ctimeNs ||
		after.mode !== before.mode ||
		!managedGcSameDirectoryEvidence(inventory.evidence, managedGcDirectoryEvidence(before))
	)
		throw new Error("managed_gc_protocol_directory_changed");
	managedGcReserveInventoryWork(operation);
	store.assertBound();
	return { path: pathname, stat: before, names };
}

function managedGcProtocolFileSnapshot(
	scope: ManagedScope,
	store: ManagedSessionDescendantStore,
	relativePath: string,
	receiptHistories?: Map<string, MutableManagedGcReceiptHistory>,
): {
	readonly snapshot: ManagedFileSnapshot;
	readonly identity: ManagedGcProtocolFileSnapshot;
} {
	store.assertBound();
	const locksPrefix = `${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_LOCKS_DIRECTORY}/`;
	const lockBoundedRead = relativePath.startsWith(locksPrefix)
		? managedGcLockProtocolBoundedRead(relativePath.slice(locksPrefix.length))
		: undefined;
	if (relativePath.startsWith(locksPrefix) && !lockBoundedRead)
		throw new Error("managed_gc_protocol_lock_role_invalid");
	const pathname = path.join(scope.directoryPath, relativePath);
	const before = fs.lstatSync(pathname, { bigint: true });
	if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n)
		throw new Error("managed_gc_protocol_file_invalid");
	const native = nativeScope();
	const security = validateNativeSecurityResult(
		process.platform === "win32"
			? native.verifyOwnerOnlyPathSecurityExpected(
					pathname,
					"file",
					canonicalDeviceId(before.dev),
					canonicalFileId(before.ino),
				)
			: native.verifyOwnerOnlyPathSecurity(pathname, "file"),
		"verify",
		"file",
	);
	if (!security.ok) throw new Error("managed_gc_protocol_file_invalid");
	if (lockBoundedRead && before.size > BigInt(lockBoundedRead.maxBytes))
		throw new Error(lockBoundedRead.capacityError);
	let snapshot: ManagedFileSnapshot | null;
	if (isManagedGcRetirementReceiptPath(relativePath)) {
		let history: MutableManagedGcReceiptHistory | undefined;
		if (receiptHistories) {
			const match =
				/^gc-retirement-([a-f0-9]{64})-(?:prepared|artifacts_removed|owner_retired|owner_pending-[0-9]{8,})\.json$/u.exec(
					path.posix.basename(relativePath),
				);
			if (!match) throw new Error("task_artifact_owner_continuation_corrupt");
			history = receiptHistories.get(match[1]!);
			if (!history) {
				history = { encodedBytes: 0, admittedFiles: new Set<string>() };
				receiptHistories.set(match[1]!, history);
			}
		}
		snapshot = readManagedGcReceiptSnapshot(store, relativePath, history);
	} else if (isManagedGcCleanupReceiptPath(relativePath)) {
		try {
			snapshot = store.readExpectedBounded(relativePath, CLEANUP_RECEIPT_REPLAY_MAX_BYTES);
		} catch (error) {
			if (error instanceof Error && error.message === "artifact_capacity_exceeded") cleanupReceiptReplayCapacity();
			throw error;
		}
	} else if (lockBoundedRead) {
		try {
			snapshot = store.readExpectedBounded(relativePath, lockBoundedRead.maxBytes);
		} catch (error) {
			if (error instanceof Error && error.message === "artifact_capacity_exceeded")
				throw new Error(lockBoundedRead.capacityError);
			throw error;
		}
	} else {
		snapshot = store.readExpected(relativePath);
	}
	if (!snapshot) throw new Error("managed_gc_protocol_file_missing");
	const after = fs.lstatSync(pathname, { bigint: true });
	if (
		!after.isFile() ||
		after.isSymbolicLink() ||
		before.dev !== after.dev ||
		before.ino !== after.ino ||
		before.nlink !== after.nlink ||
		before.size !== after.size ||
		before.mtimeNs !== after.mtimeNs ||
		before.ctimeNs !== after.ctimeNs ||
		before.mode !== after.mode ||
		snapshot.identity.dev !== canonicalDeviceId(before.dev, managedScopePlatform(scope)) ||
		snapshot.identity.ino !== canonicalFileId(before.ino) ||
		snapshot.identity.nlink !== before.nlink ||
		snapshot.identity.size !== Number(before.size) ||
		snapshot.identity.mtimeNs !== before.mtimeNs ||
		snapshot.identity.ctimeNs !== before.ctimeNs
	)
		throw new Error("managed_gc_protocol_file_changed");
	store.assertBound();
	return {
		snapshot,
		identity: {
			name: path.basename(pathname),
			dev: snapshot.identity.dev.toString(),
			ino: snapshot.identity.ino.toString(),
			nlink: snapshot.identity.nlink.toString(),
			size: snapshot.identity.size,
			mtimeNs: snapshot.identity.mtimeNs.toString(),
			ctimeNs: snapshot.identity.ctimeNs.toString(),
			mode: Number(before.mode & 0o777n),
			sha256: snapshot.identity.sha256,
		},
	};
}

function isManagedGcPendingCleanupReceiptPath(relativePath: string): boolean {
	const prefix = `${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_TOMBSTONES_DIRECTORY}/`;
	if (!relativePath.startsWith(prefix)) return false;
	return /\.cleanup-pending-[1-9][0-9]*\.json$/u.test(relativePath.slice(prefix.length));
}

function isManagedGcCleanupReceiptPath(relativePath: string): boolean {
	const prefix = `${MANAGED_INTERNAL_DIRECTORY}/${MANAGED_TOMBSTONES_DIRECTORY}/`;
	if (!relativePath.startsWith(prefix)) return false;
	const match =
		/^[a-f0-9]{64}\.[a-f0-9]{64}\.cleanup-(pending|artifacts_removed|completed)-([1-9][0-9]*)\.json$/u.exec(
			relativePath.slice(prefix.length),
		);
	if (!match) return false;
	const attempt = Number(match[2]);
	return Number.isSafeInteger(attempt) && String(attempt) === match[2] && (match[1] !== "completed" || attempt === 1);
}

function isManagedGcRetirementReceiptPath(relativePath: string): boolean {
	return relativePath.startsWith(`${MANAGED_GC_RETIREMENT_RECEIPTS}/${MANAGED_GC_RETIREMENT_PREFIX}`);
}

function isManagedGcCleanupLikeName(name: string): boolean {
	return name.includes(".cleanup-") && name.endsWith(".json");
}

function managedGcProtocolRecord(
	bytes: Uint8Array,
	role: ManagedGcProtocolRole,
	name: string,
): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		// A role-specific parser below supplies the bounded protocol location.
	}
	throw new Error(`managed_gc_protocol_record_invalid:${role}/${name}`);
}

function managedGcProtocolFileIdentityMatches(
	left: ManagedGcProtocolFileSnapshot,
	right: ManagedGcProtocolFileSnapshot,
): boolean {
	return (
		left.name === right.name &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs &&
		left.mode === right.mode &&
		left.sha256 === right.sha256
	);
}

function managedGcProtocolPathIdentity(pathname: string): ManagedGcProtocolPathIdentity {
	const stat = managedGcProtocolDirectoryStat(pathname);
	return { path: pathname, dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function validateManagedGcProtocolMigrationReceipt(
	scope: ManagedScope,
	pathname: string,
	name: string,
	bytes: Uint8Array,
): void {
	const match = /^([a-f0-9]{64})(?:\.(prepared|detached|published))?\.json$/u.exec(name);
	if (!match || match[2] !== undefined) throw new Error("managed_gc_protocol_migration_incomplete");
	const record = managedGcProtocolRecord(bytes, MANAGED_RECEIPTS_DIRECTORY, name);
	if (record.state !== "committed") throw new Error("managed_gc_protocol_migration_incomplete");
	const source = record.source as { path?: unknown } | undefined;
	const destination = record.destination as { path?: unknown } | undefined;
	if (typeof source?.path !== "string" || typeof destination?.path !== "string")
		throw new Error("managed_gc_protocol_migration_invalid");
	const legacy = inspectCandidate(source.path, "legacy");
	const managed = inspectCandidate(destination.path, "v2");
	if ("code" in legacy || "code" in managed || !receiptMatches(pathname, legacy, managed, scope))
		throw new Error("managed_gc_protocol_migration_authority_mismatch");
}

function validateManagedGcProtocolTombstoneFile(
	scope: ManagedScope,
	pathname: string,
	name: string,
	bytes: Uint8Array,
	journals: readonly { readonly scope: ManagedScope; readonly receipt: ManagedGcSessionRetirementReceipt }[],
): void {
	if (/^[a-f0-9]{64}\.json$/u.test(name)) {
		const targets = retiredTargets(scope, pathname);
		if (!targets || targets.length === 0) throw new Error("managed_gc_protocol_tombstone_invalid");
		return;
	}
	const match =
		/^([a-f0-9]{64})\.([a-f0-9]{64})\.cleanup-(pending|artifacts_removed|completed)-([1-9][0-9]*)\.json$/u.exec(name);
	if (!match || (match[3] === "completed" && match[4] !== "1"))
		throw new Error("managed_gc_protocol_tombstone_role_invalid");
	const tombstone = path.join(path.dirname(pathname), `${match[1]}.json`);
	const targets = retiredTargets(scope, tombstone);
	if (!targets) throw new Error("managed_gc_protocol_tombstone_authority_missing");
	const target = targets.find(candidate => cleanupOperationNames(candidate).some(operation => operation === match[2]));
	if (!target) throw new Error("managed_gc_protocol_tombstone_target_missing");
	const attempt = Number(match[4]);
	if (match[3] === "pending") {
		const pending = pendingCleanupReceipt(scope, tombstone, target);
		if (!pending || pending.attempt < attempt) throw new Error("managed_gc_protocol_tombstone_history_invalid");
		return;
	}
	if (match[3] === "artifacts_removed") {
		if (!cleanupArtifactsRemovedEvidence(scope, tombstone, target, attempt))
			throw new Error("managed_gc_protocol_tombstone_artifacts_invalid");
		return;
	}
	const ownerReceipt = target.taskArtifactOwnerDeletionEvidence
		? journals.find(
				item => item.scope.directoryPath === scope.directoryPath && item.receipt.transcriptPath === target.path,
			)?.receipt
		: undefined;
	if (target.taskArtifactOwnerDeletionEvidence && !ownerReceipt)
		throw new Error("task_artifact_owner_continuation_state_missing");
	const record = managedGcProtocolRecord(bytes, MANAGED_TOMBSTONES_DIRECTORY, name);
	if (!cleanupCompletedRecordMatches(scope, tombstone, target, ownerReceipt, record))
		throw new Error("managed_gc_protocol_tombstone_completion_invalid");
}

/** Inspect under a live operation lease; returned snapshots never authorize effects. */
export function managedGcProtocolInspectorForLock(
	scope: ManagedScope,
	lock: ManagedStorageLock,
): ManagedGcProtocolScopeInspector {
	const inspect = managedGcProtocolScopeInspectorWithOperation(scope);
	return async inputs => {
		const operation = newManagedGcInspectionOperation();
		managedGcReserveScopeComponentInputs(operation, scope);
		managedGcReserveInventoryWork(operation);
		lock.assertOwned();
		managedGcTrustedScope(scope);
		const snapshots = await inspect(inputs, operation);
		lock.assertOwned();
		managedGcReserveScopeComponentInputs(operation, scope);
		managedGcTrustedScope(scope);
		return snapshots;
	};
}

/** Bind a read-only protocol inventory to an already prepared scope's root/profile/session identities. */
export function managedGcProtocolScopeInspectorForScope(scope: ManagedScope): ManagedGcProtocolScopeInspector {
	const inspect = managedGcProtocolScopeInspectorWithOperation(scope);
	return async inputs => {
		const operation = newManagedGcInspectionOperation();
		return inspect(inputs, operation);
	};
}

function managedGcProtocolScopeInspectorWithOperation(
	scope: ManagedScope,
): (
	inputs: readonly ManagedGcProtocolScopeInput[],
	operation: ManagedGcInventoryOperation,
) => Promise<readonly ManagedGcProtocolScopeSnapshot[]> {
	const trusted = managedGcTrustedScope(scope);
	const configuredRoot = managedGcProtocolPathIdentity(trusted.root.canonicalPath);
	const profile = managedGcProtocolPathIdentity(scope.agentDir);
	const sessionsRoot = managedGcProtocolPathIdentity(scope.sessionsRoot);
	const protocol = managedGcProtocolPathIdentity(path.join(scope.directoryPath, MANAGED_INTERNAL_DIRECTORY));
	const authorityIdentities = [configuredRoot, profile, sessionsRoot, protocol] as const;
	const assertAuthority = (operation: ManagedGcInventoryOperation): void => {
		managedGcReserveScopeComponentInputs(operation, scope);
		managedGcReserveInventoryWork(operation);
		managedGcTrustedScope(scope);
		for (const expected of authorityIdentities) {
			managedGcReserveInventoryWork(operation);
			const current = managedGcProtocolPathIdentity(expected.path);
			if (current.dev !== expected.dev || current.ino !== expected.ino)
				throw new Error("managed_gc_protocol_root_identity_mismatch");
		}
	};
	return async (inputs: readonly ManagedGcProtocolScopeInput[], operation: ManagedGcInventoryOperation) => {
		if (inputs.length > MANAGED_GC_PROTOCOL_MAX_ENTRIES) throw new Error("managed_gc_protocol_scope_limit_exceeded");
		managedGcReserveInventoryWork(operation, inputs.length);
		assertAuthority(operation);
		const journals = await discoverManagedGcSessionRetirementReceiptsWithOperation(
			{ agentDir: scope.agentDir, sessionsRoot: scope.sessionsRoot },
			operation,
		);
		assertAuthority(operation);
		managedGcReserveInventoryWork(operation);
		managedGcReserveInventoryWork(operation);
		const snapshots: ManagedGcProtocolScopeSnapshot[] = [];
		let totalFiles = 0;
		for (const input of inputs) {
			if (typeof input.scopePath !== "string" || typeof input.protocolIdentity?.path !== "string")
				throw new Error("managed_gc_protocol_scope_path_mismatch");
			managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(input.scopePath));
			managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(input.protocolIdentity.path));
			if (
				path.resolve(input.scopePath) !== input.scopePath ||
				path.dirname(input.scopePath) !== scope.sessionsRoot ||
				!/^v2-[a-z2-7]{52}$/u.test(path.basename(input.scopePath)) ||
				input.scopeIdentity.path !== input.scopePath ||
				input.protocolIdentity.path !== path.join(input.scopePath, MANAGED_INTERNAL_DIRECTORY)
			)
				throw new Error("managed_gc_protocol_scope_path_mismatch");
			managedGcReserveInventoryWork(operation, 3);
			const bindingPath = path.join(input.scopePath, MANAGED_SESSION_BINDING_FILE);
			const binding = captureManagedFileNoFollow(bindingPath);
			managedGcReserveInventoryWork(operation);
			const bindingStat = fs.lstatSync(bindingPath, { bigint: true });
			const bindingIdentity: ManagedGcProtocolFileSnapshot = {
				name: MANAGED_SESSION_BINDING_FILE,
				dev: binding.identity.dev.toString(),
				ino: binding.identity.ino.toString(),
				nlink: binding.identity.nlink.toString(),
				size: binding.identity.size,
				mtimeNs: binding.identity.mtimeNs.toString(),
				ctimeNs: binding.identity.ctimeNs.toString(),
				mode: Number(bindingStat.mode & 0o777n),
				sha256: binding.identity.sha256,
			};
			if (!managedGcProtocolFileIdentityMatches(bindingIdentity, input.bindingIdentity))
				throw new Error("managed_gc_protocol_binding_identity_mismatch");
			const bindingValue: unknown = JSON.parse(binding.bytes.toString("utf8"));
			if (!isBinding(bindingValue)) throw new Error("managed_gc_scope_authority_mismatch");
			managedGcReserveInventoryWork(operation, managedGcComponentInputAllowance(bindingValue.canonicalPath));
			const resolved = resolveManagedGcScopeForRead({
				cwd: bindingValue.canonicalPath,
				agentDir: scope.agentDir,
				sessionsRoot: scope.sessionsRoot,
			});
			let candidateScope: ManagedScope;
			let candidateTrusted: ManagedGcTrustedScope | undefined;
			if (resolved.kind === "error" && resolved.code === "cwd_missing") {
				candidateScope = {
					apiVersion: 1,
					layoutVersion: MANAGED_SESSION_LAYOUT_VERSION,
					identityVersion: MANAGED_SESSION_IDENTITY_VERSION,
					agentDir: scope.agentDir,
					sessionsRoot: scope.sessionsRoot,
					canonicalCwd: bindingValue.canonicalPath,
					legacyLexicalCwd: bindingValue.canonicalPath,
					directoryName: path.basename(input.scopePath),
					directoryPath: input.scopePath,
					platform: bindingValue.platform,
				};
				if (hasManagedGcRetirementJournalWithoutWorkspace(candidateScope, operation))
					throw new Error("managed_gc_protocol_scope_unrecognized");
			} else if (resolved.kind === "resolved" && resolved.scope.directoryPath === input.scopePath) {
				candidateScope = resolved.scope;
				managedGcReserveScopeComponentInputs(operation, candidateScope);
				candidateTrusted = managedGcTrustedScope(candidateScope);
			} else {
				throw new Error("managed_gc_protocol_scope_unrecognized");
			}
			if (
				configuredRootPath(candidateScope) !== trusted.root.canonicalPath ||
				(candidateTrusted &&
					(candidateTrusted.root.canonicalPath !== trusted.root.canonicalPath ||
						candidateTrusted.root.dev !== trusted.root.dev ||
						candidateTrusted.root.ino !== trusted.root.ino)) ||
				candidateScope.agentDir !== scope.agentDir ||
				candidateScope.sessionsRoot !== scope.sessionsRoot
			)
				throw new Error("managed_gc_protocol_root_mismatch");
			managedGcReserveInventoryWork(operation);
			const scopeIdentity = managedGcProtocolPathIdentity(candidateScope.directoryPath);
			if (scopeIdentity.dev !== input.scopeIdentity.dev || scopeIdentity.ino !== input.scopeIdentity.ino)
				throw new Error("managed_gc_protocol_scope_identity_mismatch");
			managedGcReserveInventoryWork(operation, 2);
			const store = candidateTrusted
				? managedGcScopeReader(candidateScope, candidateTrusted)
				: new ManagedSessionDescendantStore(
						trusted.root,
						candidateScope.directoryPath,
						undefined,
						trusted.policy,
						candidateScope.agentDir,
						{
							canonicalPath: candidateScope.directoryPath,
							dev: BigInt(scopeIdentity.dev),
							ino: BigInt(scopeIdentity.ino),
						},
						"read-only",
					);
			managedGcWithClosedReader(store, () => {
				managedGcReserveInventoryWork(operation);
				store.verifyRootSecurity();
				const checkedBinding = managedGcProtocolFileSnapshot(candidateScope, store, MANAGED_SESSION_BINDING_FILE);
				if (!managedGcProtocolFileIdentityMatches(checkedBinding.identity, input.bindingIdentity))
					throw new Error("managed_gc_protocol_binding_identity_mismatch");
				const protocolDirectory = managedGcProtocolDirectorySnapshot(
					candidateScope,
					store,
					MANAGED_INTERNAL_DIRECTORY,
					operation,
				);
				if (
					protocolDirectory.path !== input.protocolIdentity.path ||
					protocolDirectory.stat.dev.toString() !== input.protocolIdentity.dev ||
					protocolDirectory.stat.ino.toString() !== input.protocolIdentity.ino ||
					protocolDirectory.stat.mtimeNs.toString() !== input.protocolIdentity.mtimeNs ||
					protocolDirectory.stat.ctimeNs.toString() !== input.protocolIdentity.ctimeNs ||
					Number(protocolDirectory.stat.mode & 0o777n) !== input.protocolIdentity.mode ||
					protocolDirectory.names.length !== MANAGED_GC_PROTOCOL_ROLES.length ||
					MANAGED_GC_PROTOCOL_ROLES.some(role => !protocolDirectory.names.includes(role))
				)
					throw new Error("managed_gc_protocol_roles_invalid");
				managedGcReserveInventoryWork(operation, 2);
				const directories: ManagedGcProtocolDirectorySnapshot[] = [];
				const receiptHistories = new Map<string, MutableManagedGcReceiptHistory>();
				for (const role of MANAGED_GC_PROTOCOL_ROLES) {
					let directory = managedGcProtocolDirectorySnapshot(candidateScope, store, role, operation);
					if (role === MANAGED_LOCKS_DIRECTORY) {
						const repaired = repairPinnedLockStagingHardLinksSync(directory.path, isManagedGcLockRoleName, {
							names: directory.names,
							reserve: amount => managedGcReserveInventoryWork(operation, amount),
						});
						if (repaired.failures > 0) throw new Error("managed_gc_protocol_lock_repair_failed");
						if (repaired.repaired > 0)
							directory = managedGcProtocolDirectorySnapshot(candidateScope, store, role, operation);
					}
					managedGcReserveInventoryWork(operation, directory.names.length);
					const files: ManagedGcProtocolFileSnapshot[] = [];
					for (const name of directory.names) {
						if (!name || path.basename(name) !== name || name.includes(".jsonl"))
							throw new Error(`managed_gc_protocol_entry_invalid:${role}/${name}`);
						const relative = `${MANAGED_INTERNAL_DIRECTORY}/${role}/${name}`;
						const cleanupLike = role === MANAGED_TOMBSTONES_DIRECTORY && isManagedGcCleanupLikeName(name);
						if (cleanupLike && !isManagedGcCleanupReceiptPath(relative))
							throw new Error("managed_gc_protocol_tombstone_role_invalid");
						const pendingCleanup =
							role === MANAGED_TOMBSTONES_DIRECTORY && isManagedGcPendingCleanupReceiptPath(relative);
						let captured: ReturnType<typeof managedGcProtocolFileSnapshot>;
						try {
							if (pendingCleanup)
								validateManagedGcProtocolTombstoneFile(
									candidateScope,
									path.join(directory.path, name),
									name,
									new Uint8Array(),
									journals,
								);
							captured = managedGcProtocolFileSnapshot(candidateScope, store, relative, receiptHistories);
							if (role === MANAGED_LOCKS_DIRECTORY) {
								if (isPinnedLockStagingName(name)) {
									// An interrupted private pinned-lock publication is an inert
									// staging remnant, never a lock role. The snapshot already proved
									// a single-link owner-only regular file.
									if (captured.identity.size > 4096) throw new Error("managed_gc_protocol_lock_role_invalid");
								} else if (isManagedLockQuarantineName(name)) {
									if (
										captured.snapshot.bytes.byteLength !== 0 ||
										captured.identity.size !== 0 ||
										captured.identity.sha256 !== createHash("sha256").digest("hex")
									)
										throw new Error("managed_gc_protocol_lock_quarantine_invalid");
								} else {
									if (!isManagedGcLockRoleName(name)) throw new Error("managed_gc_protocol_lock_role_invalid");
									if (!parseManagedLockRecord(captured.snapshot.bytes))
										throw new Error("managed_gc_protocol_lock_invalid");
								}
							} else if (role === MANAGED_RECEIPTS_DIRECTORY) {
								if (
									/^gc-retirement-[a-f0-9]{64}-(?:prepared|artifacts_removed|owner_retired|owner_pending-[0-9]{8,})\.json$/u.test(
										name,
									)
								) {
									const key = name.slice(
										MANAGED_GC_RETIREMENT_PREFIX.length,
										MANAGED_GC_RETIREMENT_PREFIX.length + 64,
									);
									if (
										!journals.some(
											item =>
												item.scope.directoryPath === candidateScope.directoryPath &&
												managedGcRetirementTranscriptKey(item.receipt.transcriptPath) === key,
										)
									)
										throw new Error("task_artifact_owner_continuation_state_missing");
								} else {
									validateManagedGcProtocolMigrationReceipt(
										candidateScope,
										path.join(directory.path, name),
										name,
										captured.snapshot.bytes,
									);
								}
							} else {
								if (!pendingCleanup)
									validateManagedGcProtocolTombstoneFile(
										candidateScope,
										path.join(directory.path, name),
										name,
										captured.snapshot.bytes,
										journals,
									);
							}
						} catch (error) {
							if (isManagedGcJournalCapacityError(error)) throw error;
							const detail = error instanceof Error ? error.message : "unknown";
							throw new Error(`${detail} [${role}/${name}]`);
						}
						managedGcReserveInventoryWork(operation);
						files.push(captured.identity);
						totalFiles++;
						if (totalFiles > MANAGED_GC_PROTOCOL_MAX_ENTRIES)
							throw new Error("managed_gc_protocol_entry_limit_exceeded");
					}
					const finalDirectory = managedGcProtocolDirectorySnapshot(candidateScope, store, role, operation);
					if (
						finalDirectory.stat.dev !== directory.stat.dev ||
						finalDirectory.stat.ino !== directory.stat.ino ||
						finalDirectory.stat.mtimeNs !== directory.stat.mtimeNs ||
						finalDirectory.stat.ctimeNs !== directory.stat.ctimeNs ||
						finalDirectory.stat.mode !== directory.stat.mode ||
						finalDirectory.names.length !== directory.names.length ||
						finalDirectory.names.some((name, index) => name !== directory.names[index])
					)
						throw new Error("managed_gc_protocol_directory_changed");
					managedGcReserveInventoryWork(operation);
					directories.push({
						role,
						path: directory.path,
						dev: directory.stat.dev.toString(),
						ino: directory.stat.ino.toString(),
						mtimeNs: directory.stat.mtimeNs.toString(),
						ctimeNs: directory.stat.ctimeNs.toString(),
						mode: Number(directory.stat.mode & 0o777n),
						files,
					});
				}
				const finalProtocol = managedGcProtocolDirectorySnapshot(
					candidateScope,
					store,
					MANAGED_INTERNAL_DIRECTORY,
					operation,
				);
				if (
					finalProtocol.stat.dev !== protocolDirectory.stat.dev ||
					finalProtocol.stat.ino !== protocolDirectory.stat.ino ||
					finalProtocol.stat.mtimeNs !== protocolDirectory.stat.mtimeNs ||
					finalProtocol.stat.ctimeNs !== protocolDirectory.stat.ctimeNs ||
					finalProtocol.stat.mode !== protocolDirectory.stat.mode ||
					finalProtocol.names.length !== protocolDirectory.names.length ||
					finalProtocol.names.some((name, index) => name !== protocolDirectory.names[index])
				)
					throw new Error("managed_gc_protocol_tree_changed");
				managedGcReserveInventoryWork(operation);
				const comparisonReceiptHistories = new Map<string, MutableManagedGcReceiptHistory>();
				for (const directory of directories) {
					const relative = `${MANAGED_INTERNAL_DIRECTORY}/${directory.role}`;
					const currentDirectory = managedGcProtocolDirectorySnapshot(
						candidateScope,
						store,
						directory.role,
						operation,
					);
					const names = currentDirectory.names;
					if (
						currentDirectory.stat.dev !== BigInt(directory.dev) ||
						currentDirectory.stat.ino !== BigInt(directory.ino) ||
						currentDirectory.stat.mtimeNs !== BigInt(directory.mtimeNs) ||
						currentDirectory.stat.ctimeNs !== BigInt(directory.ctimeNs) ||
						names.length !== directory.files.length ||
						names.some((name, index) => name !== directory.files[index]?.name)
					)
						throw new Error("managed_gc_protocol_directory_changed");
					for (const expected of directory.files) {
						const actual = managedGcProtocolFileSnapshot(
							candidateScope,
							store,
							`${relative}/${expected.name}`,
							comparisonReceiptHistories,
						);
						if (!managedGcProtocolFileIdentityMatches(actual.identity, expected))
							throw new Error("managed_gc_protocol_file_changed");
					}
					managedGcReserveInventoryWork(operation);
					const current = managedGcProtocolDirectoryStat(directory.path);
					if (
						current.dev.toString() !== directory.dev ||
						current.ino.toString() !== directory.ino ||
						current.mtimeNs.toString() !== directory.mtimeNs ||
						current.ctimeNs.toString() !== directory.ctimeNs ||
						Number(current.mode & 0o777n) !== directory.mode
					)
						throw new Error("managed_gc_protocol_directory_changed");
				}
				const finalBinding = managedGcProtocolFileSnapshot(candidateScope, store, MANAGED_SESSION_BINDING_FILE);
				if (!managedGcProtocolFileIdentityMatches(finalBinding.identity, input.bindingIdentity))
					throw new Error("managed_gc_protocol_binding_changed");
				managedGcReserveInventoryWork(operation);
				snapshots.push({
					configuredRoot,
					profile,
					sessionsRoot,
					scope: scopeIdentity,
					binding: bindingIdentity,
					protocol: {
						path: protocolDirectory.path,
						dev: protocolDirectory.stat.dev.toString(),
						ino: protocolDirectory.stat.ino.toString(),
					},
					protocolMtimeNs: protocolDirectory.stat.mtimeNs.toString(),
					protocolCtimeNs: protocolDirectory.stat.ctimeNs.toString(),
					protocolMode: Number(protocolDirectory.stat.mode & 0o777n),
					directories,
				});
			});
		}
		const latestJournals = await discoverManagedGcSessionRetirementReceiptsWithOperation(
			{ agentDir: scope.agentDir, sessionsRoot: scope.sessionsRoot },
			operation,
		);
		if (!deepSame(latestJournals, journals)) throw new Error("managed_gc_protocol_journal_changed");
		assertAuthority(operation);
		return snapshots;
	};
}

function managedGcReceiptForPublication(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	ownerContext: TaskArtifactOwnerStorageContext,
	attempt?: number,
	history?: ManagedGcReceiptHistory,
): {
	readonly target: ManagedGcSessionRetirementTarget;
	readonly record: Record<string, unknown>;
	readonly parsed: ManagedGcSessionRetirementReceipt;
} {
	validateManagedGcTranscriptPath(scope, receipt.transcriptPath);
	if (
		history &&
		(history.entryCount >= MANAGED_ARTIFACT_MAX_FILES || history.directoryEntryCount >= MANAGED_ARTIFACT_MAX_FILES)
	)
		managedGcJournalCapacity();
	const candidateRecord = managedGcReceiptRecord(scope, receipt, attempt);
	const candidateByteLength = managedGcJsonByteLength(candidateRecord);
	if (history && candidateByteLength > MANAGED_ARTIFACT_MAX_TOTAL_BYTES - history.encodedBytes)
		managedGcJournalCapacity();
	const parsed = parseManagedGcRetirementReceipt(
		candidateRecord,
		scopeDigest(scope.platform, scope.canonicalCwd),
		ownerContext,
		receipt,
		managedScopePlatform(scope),
	);
	const record = managedGcReceiptRecord(scope, parsed, attempt);
	const encodedByteLength = managedGcJsonByteLength(record);
	if (encodedByteLength !== candidateByteLength) throw new Error("managed_gc_receipt_encoding_mismatch");
	return { target: receipt, record, parsed };
}

function publishManagedGcReceiptNoReplace(
	store: ManagedSessionDescendantStore,
	lock: ManagedStorageLock,
	relativePath: string,
	record: Record<string, unknown>,
): void {
	lock.assertOwned();
	store.assertBound();
	const expectedByteLength = managedGcJsonByteLength(record);
	const serializedJson = JSON.stringify(record, (_key, value: unknown) =>
		typeof value === "bigint" ? value.toString() : value,
	);
	const serialized = `${serializedJson}\n`;
	const actualByteLength = Buffer.byteLength(serialized, "utf8");
	if (actualByteLength > MANAGED_GC_RECEIPT_MAX_BYTES) managedGcReceiptCapacity();
	if (actualByteLength !== expectedByteLength) throw new Error("managed_gc_receipt_encoding_mismatch");
	const bytes = Buffer.from(serialized, "utf8");
	try {
		store.publishNoReplaceSync(relativePath, bytes);
	} catch (error) {
		if (!(error instanceof Error) || error.message !== "destination_conflict") throw error;
		const existing = readManagedGcReceiptSnapshot(store, relativePath);
		if (!existing?.bytes.equals(bytes)) throw error;
	}
	lock.assertOwned();
	const persisted = readManagedGcReceiptSnapshot(store, relativePath);
	if (!persisted?.bytes.equals(bytes)) throw new Error("durability_failed");
	store.assertBound();
}

/** Atomically publish one journal state under the managed scope lock; no GC effects are activated here. */
export async function publishManagedGcSessionRetirementReceipt(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	removal?: LegacyArtifactGcFence,
	journal?: ManagedGcArtifactJournal,
): Promise<ManagedGcSessionRetirementReceipt> {
	return publishRetirementState(scope, receipt, "disk-gc", removal, journal);
}

async function publishRetirementState(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	producer: "disk-gc" | "managed-delete",
	removal?: LegacyArtifactGcFence,
	journal?: ManagedGcArtifactJournal,
): Promise<ManagedGcSessionRetirementReceipt> {
	validateManagedGcTranscriptPath(scope, receipt.transcriptPath);
	return withManagedGcRetirementJournal(
		scope,
		receipt.transcriptPath,
		(trusted, store, lock) => {
			const operation: ManagedGcInventoryOperation = { kind: "leased-journal", lock };
			const currentRead = readManagedGcSessionRetirementReceiptUnlocked(
				scope,
				receipt.transcriptPath,
				trusted,
				store,
				operation,
			);
			const current = currentRead.receipt;
			const target = receipt;
			let attempt: number | undefined;
			if (!current) {
				if (receipt.state !== "prepared") throw new Error("task_artifact_owner_continuation_state_order_invalid");
				assertManagedGcTranscriptUnchangedOrAbsent(scope, target, false);
				// A differently spelled transcript can share this inode but hash to
				// another journal. Never publish two detach plans for one target.
				if (ManagedGcArtifactJournal.isProtectedForPublication(scope, receipt.transcriptPath, store, lock, journal))
					throw new Error("retirement_journal_protected");
				// A sweep may have won the journal lock after the caller captured its plan.
				if (
					receipt.artifactPlan &&
					!deepSame(
						receipt.artifactPlan,
						captureGcArtifactPlan(receipt.transcriptPath, receipt.artifactPlan.quarantineName),
					)
				)
					throw new Error("artifact_directory_changed");
				const capturedEvidence = captureTaskArtifactOwnerDeletionEvidence(
					trusted.ownerContext,
					target.sessionId,
					target.taskArtifactOwnerLocator,
				);
				if (
					!capturedEvidence ||
					!sameTaskArtifactOwnerDeletionEvidence(
						capturedEvidence,
						parseTaskArtifactOwnerDeletionEvidence(receipt.taskArtifactOwnerDeletionEvidence),
					)
				)
					throw new Error("task_artifact_owner_continuation_evidence_mismatch");
			} else {
				const prepared = currentRead.prepared;
				if (!prepared) throw new Error("task_artifact_owner_continuation_state_missing");
				assertSameManagedGcImmutableAuthority(prepared, receipt);
				assertManagedGcTranscriptUnchangedOrAbsent(scope, prepared, true);
				if (receipt.state !== "prepared")
					assertManagedGcArtifactsRemovedState(scope, receipt.transcriptPath, prepared, removal, current.state);
				if (receipt.state === "prepared") {
					managedGcReceiptForPublication(scope, receipt, trusted.ownerContext);
					return current;
				}
				if (receipt.state === "artifacts_removed" && current.state !== "prepared") {
					managedGcReceiptForPublication(scope, receipt, trusted.ownerContext);
					return current;
				}
				if (receipt.state === "owner_pending") {
					if (current.state !== "artifacts_removed" && current.state !== "owner_pending")
						throw new Error("task_artifact_owner_continuation_state_order_invalid");
					attempt = current.state === "owner_pending" ? (current.ownerRetirementAttempt ?? 0) + 1 : 1;
					if (current.state === "owner_pending") {
						const previous = current.taskArtifactOwnerRetirementOutcome;
						const next = receipt.taskArtifactOwnerRetirementOutcome;
						if (
							!previous ||
							previous.kind === "completed" ||
							!next ||
							next.kind === "completed" ||
							!continuationExtendsPrevious(previous.continuation, next.continuation)
						)
							throw new Error("task_artifact_owner_continuation_authority_mismatch");
					}
				} else if (receipt.state === "owner_retired") {
					if (current.state === "owner_retired") {
						const existing = current.taskArtifactOwnerRetirementOutcome;
						const candidate = managedGcReceiptForPublication(scope, receipt, trusted.ownerContext).parsed;
						if (!sameRetirementOutcome(existing, candidate.taskArtifactOwnerRetirementOutcome))
							throw new Error("task_artifact_owner_continuation_outcome_mismatch");
						return current;
					}
					if (current.state !== "artifacts_removed" && current.state !== "owner_pending")
						throw new Error("task_artifact_owner_continuation_state_order_invalid");
				} else if (receipt.state !== "artifacts_removed") {
					throw new Error("task_artifact_owner_continuation_state_order_invalid");
				}
			}
			assertManagedGcReceiptHistoryDirectoryUnchanged(scope, store, currentRead.history, operation);
			const { record, parsed } = managedGcReceiptForPublication(
				scope,
				receipt,
				trusted.ownerContext,
				attempt,
				currentRead.history,
			);
			if (receipt.state === "owner_retired") {
				const outcome = parsed.taskArtifactOwnerRetirementOutcome;
				if (outcome?.kind !== "completed") throw new Error("task_artifact_owner_continuation_outcome_mismatch");
				verifyTaskArtifactOwnerPhysicalRetirement(
					trusted.ownerContext,
					parsed.taskArtifactOwnerDeletionEvidence,
					outcome,
				);
			}
			const relativePath = managedGcRetirementReceiptRelativePath(receipt.transcriptPath, receipt.state, attempt);
			journal?.assertRoles(scope, store);
			publishManagedGcReceiptNoReplace(store, lock, relativePath, record);
			const persistedRead = readManagedGcSessionRetirementReceiptUnlocked(
				scope,
				receipt.transcriptPath,
				trusted,
				store,
				operation,
			);
			const persisted = persistedRead.receipt;
			if (!persisted) throw new Error("durability_failed");
			const expectedState = receipt.state;
			if (
				persisted.state !== expectedState ||
				(expectedState === "owner_pending" && persisted.ownerRetirementAttempt !== attempt) ||
				!sameDeletionEvidence(persisted.taskArtifactOwnerDeletionEvidence, parsed.taskArtifactOwnerDeletionEvidence)
			)
				throw new Error("durability_failed");
			return persisted;
		},
		{ createRoles: producer !== "disk-gc" || !journal, journal },
	);
}
function retiredTargets(scope: ManagedScope, pathname: string): readonly RetiredTarget[] | undefined {
	let value: unknown;
	try {
		value = JSON.parse(captureManagedFileNoFollow(pathname).bytes.toString("utf8"));
		const targets = parseRetiredTargetRecord(scope, value);
		if (!targets) assertLegacyOwnerFreeRecord(value);
		return targets;
	} catch (error) {
		assertLegacyOwnerFreeRecord(value);
		if (isOwnerBoundaryFailure(error)) throw error;
		if (error instanceof SyntaxError) throw new Error("durability_failed", { cause: error });
		if (error instanceof Error && error.message === "durability_failed") throw error;
		return undefined;
	}
}

const OWNER_CONSUMER_UNAVAILABLE = "task_artifact_owner_legacy_scope_unsupported";
// The stable listing reader requires v2. Its cleanup reader additionally checks
// provenance, so a verified target can be hidden without granting it new cleanup rights.
const RETIRED_TOMBSTONE_SCHEMA_VERSION = 2;
const VERIFIED_TOMBSTONE_SCHEMA_VERSION = 3;
const CLEANUP_RECEIPT_SCHEMA_VERSION = 3;
const LEGACY_CLEANUP_RECEIPT_SCHEMA_VERSION = 2;

function isOwnerBoundaryFailure(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("task_artifact_owner_");
}

function hasOwnerClaims(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		Object.keys(record).some(key => key.startsWith("taskArtifactOwner")) ||
		(record.target !== undefined && hasOwnerClaims(record.target)) ||
		(Array.isArray(record.targets) && record.targets.some(hasOwnerClaims))
	);
}

function assertLegacyOwnerFreeRecord(value: unknown): void {
	if (hasOwnerClaims(value)) throw new Error(OWNER_CONSUMER_UNAVAILABLE);
}

function assertOwnerTranscriptLocator(
	target: Pick<
		VerifiedSessionDeleteTarget,
		"transcriptPath" | "sessionId" | "transcriptIdentity" | "detachedTranscriptPath"
	>,
	evidence?: TaskArtifactOwnerDeletionEvidence,
	scope?: ManagedScope,
): void {
	const pathname = target.detachedTranscriptPath ?? target.transcriptPath;
	let snapshot: SessionStorageSnapshot;
	try {
		snapshot = new FileSessionStorage().readSnapshotSync(pathname);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (snapshot.bytes.byteLength === 0 && snapshot.stat.size === 0 && snapshot.stat.nlink === 1n) {
		// A native exchange placeholder carries no transcript bytes and grants no owner evidence.
		if (evidence) throw new Error("task_artifact_owner_locator_missing");
		return;
	}
	// Descriptor-bound owner classification is data, not authorization; storage retains its exact identity fence.
	const locator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, target.sessionId);
	if ((locator && !evidence) || (evidence && !locator)) throw new Error("task_artifact_owner_locator_missing");
	if (locator && !deepSame(locator, evidence?.locator)) {
		const verifiedTransition =
			scope !== undefined &&
			evidence !== undefined &&
			sameWindowsOwnerLocatorRebind(scope, pathname, locator, evidence.locator, evidence.volumeGuid);
		if (!verifiedTransition) throw new Error("task_artifact_owner_continuation_evidence_mismatch");
	}
}

function parseRetiredTargetRecord(scope: ManagedScope, value: unknown): readonly RetiredTarget[] | undefined {
	if (!value || typeof value !== "object") return undefined;
	if (Object.keys(value).some(key => key.startsWith("taskArtifactOwner"))) throw new Error(OWNER_CONSUMER_UNAVAILABLE);
	const record = value as { schemaVersion?: unknown; state?: unknown; scope?: unknown; targets?: unknown };
	if (
		record.state === "retired" &&
		typeof record.schemaVersion === "number" &&
		record.schemaVersion > VERIFIED_TOMBSTONE_SCHEMA_VERSION
	)
		throw new Error("durability_failed");
	const schemaVersion = record.schemaVersion;
	if (
		(schemaVersion !== RETIRED_TOMBSTONE_SCHEMA_VERSION && schemaVersion !== VERIFIED_TOMBSTONE_SCHEMA_VERSION) ||
		record.state !== "retired" ||
		record.scope !== scopeDigest(scope.platform, scope.canonicalCwd) ||
		!Array.isArray(record.targets)
	)
		return undefined;
	const targets: RetiredTarget[] = [];
	for (const target of record.targets) {
		if (!target || typeof target !== "object" || Array.isArray(target)) return undefined;
		const item = target as Record<string, unknown>;
		if (
			Object.keys(item).some(
				key => key.startsWith("taskArtifactOwner") && key !== "taskArtifactOwnerDeletionEvidence",
			)
		)
			throw new Error(OWNER_CONSUMER_UNAVAILABLE);
		const verified = item.provenance === "verified-v2" || item.provenance === "verified-legacy";
		const hasSpillCleanup = Object.hasOwn(item, "spillCleanup");
		if (verified && record.targets.length !== 1) throw new Error("durability_failed");
		if (schemaVersion === VERIFIED_TOMBSTONE_SCHEMA_VERSION) {
			if (verified !== hasSpillCleanup) throw new Error("durability_failed");
		} else if (hasSpillCleanup) {
			throw new Error("durability_failed");
		}
		if (
			schemaVersion === RETIRED_TOMBSTONE_SCHEMA_VERSION &&
			!verified &&
			(Object.hasOwn(item, "artifactsAbsentAtAuthorization") ||
				item.expectedArtifactsIdentity !== undefined ||
				item.expectedArtifactsTree !== undefined)
		)
			throw new Error("durability_failed");
		const identity = item.identity;
		if (!identity || typeof identity !== "object" || Array.isArray(identity)) return undefined;
		const fields = identity as Record<string, unknown>;
		if (
			typeof item.path !== "string" ||
			typeof item.sessionId !== "string" ||
			typeof item.cwd !== "string" ||
			!pathIsWithin(scope.sessionsRoot, item.path) ||
			(!verified && item.provenance !== undefined && item.provenance !== "v2" && item.provenance !== "legacy") ||
			typeof fields.canonicalPath !== "string" ||
			typeof fields.dev !== "string" ||
			typeof fields.ino !== "string" ||
			typeof fields.size !== "number" ||
			typeof fields.mtimeMs !== "number" ||
			typeof fields.mtimeNs !== "string" ||
			typeof fields.sha256 !== "string"
		)
			return undefined;
		const source =
			item.provenance === "verified-v2" ? "v2" : item.provenance === "verified-legacy" ? "legacy" : item.provenance;
		const provenance =
			source === "v2" || source === "legacy"
				? source
				: path.dirname(item.path) === scope.directoryPath
					? "v2"
					: "legacy";
		let volumeGuid: string | undefined;
		if (item.volumeGuid !== undefined) {
			if (typeof item.volumeGuid !== "string") return undefined;
			const normalized = windowsVolumeGuidFromCanonicalPath(item.volumeGuid);
			if (normalized === undefined || normalized.length !== item.volumeGuid.length) return undefined;
			volumeGuid = normalized;
		}
		let directoryFileId: string | undefined;
		if (item.directoryFileId !== undefined) {
			if (typeof item.directoryFileId !== "string") return undefined;
			const normalized = normalizeWindowsFileId(item.directoryFileId);
			if (normalized === undefined || normalized.length !== item.directoryFileId.length) return undefined;
			directoryFileId = normalized;
		}
		if (directoryFileId !== undefined && volumeGuid === undefined) return undefined;
		const persistedDev = canonicalPersistedDeviceId(BigInt(fields.dev), managedScopePlatform(scope));
		let taskArtifactOwnerDeletionEvidence: TaskArtifactOwnerDeletionEvidence | undefined;
		if (Object.hasOwn(item, "taskArtifactOwnerDeletionEvidence")) {
			try {
				taskArtifactOwnerDeletionEvidence = parseTaskArtifactOwnerDeletionEvidence(
					item.taskArtifactOwnerDeletionEvidence,
				);
				if (taskArtifactOwnerDeletionEvidence.sessionId !== item.sessionId)
					throw new Error("owner_session_mismatch");
			} catch (cause) {
				throw new Error("task_artifact_owner_legacy_scope_unsupported", { cause });
			}
		}
		let artifactsAbsentAtAuthorization: true | undefined;
		if (Object.hasOwn(item, "artifactsAbsentAtAuthorization")) {
			if (item.artifactsAbsentAtAuthorization !== true) return undefined;
			artifactsAbsentAtAuthorization = true;
		}
		let expectedArtifactsIdentity: SessionStorageFileIdentity | undefined;
		if (item.expectedArtifactsIdentity !== undefined) {
			const value = item.expectedArtifactsIdentity;
			if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
			const artifacts = value as Record<string, unknown>;
			if (
				typeof artifacts.dev !== "string" ||
				typeof artifacts.ino !== "string" ||
				typeof artifacts.size !== "number" ||
				typeof artifacts.mtimeNs !== "string" ||
				typeof artifacts.sha256 !== "string"
			)
				return undefined;
			expectedArtifactsIdentity = {
				dev: canonicalPersistedDeviceId(BigInt(artifacts.dev), managedScopePlatform(scope)),
				ino: BigInt(artifacts.ino),
				size: artifacts.size,
				mtimeNs: BigInt(artifacts.mtimeNs),
				sha256: artifacts.sha256,
			};
		}
		const expectedArtifactsTree =
			item.expectedArtifactsTree === undefined ? undefined : artifactTreeSnapshot(item.expectedArtifactsTree);
		if (item.expectedArtifactsTree !== undefined && !expectedArtifactsTree) return undefined;
		if ((expectedArtifactsIdentity !== undefined) !== (expectedArtifactsTree !== undefined)) return undefined;
		if (artifactsAbsentAtAuthorization && (expectedArtifactsIdentity || expectedArtifactsTree)) return undefined;
		if (verified && !artifactsAbsentAtAuthorization && !expectedArtifactsIdentity)
			throw new Error("durability_failed");
		const parsedDev = BigInt(fields.dev);
		const parsedIno = BigInt(fields.ino);
		const parsedMtimeNs = BigInt(fields.mtimeNs);
		const spillCleanup = hasSpillCleanup
			? parseManagedSpillJournal(item.spillCleanup, {
					path: item.path,
					sessionId: item.sessionId,
					identity: {
						canonicalPath: fields.canonicalPath,
						sessionId: item.sessionId,
						dev: parsedDev,
						ino: parsedIno,
						size: fields.size,
						mtimeMs: fields.mtimeMs,
						mtimeNs: parsedMtimeNs,
						sha256: fields.sha256,
					},
				})
			: undefined;
		let spillRetry: ManagedRetryPointer | undefined;
		if (item.spillRetry !== undefined) {
			if (!verified || !validManagedRetryPointer(item.spillRetry)) return undefined;
			spillRetry = item.spillRetry;
		}
		const reboundTarget = rebindRetiredTargetWindowsIdentity(scope, {
			...(verified ? { verifiedDeletion: true as const } : {}),
			...(taskArtifactOwnerDeletionEvidence ? { taskArtifactOwnerDeletionEvidence } : {}),
			...(volumeGuid === undefined ? {} : { volumeGuid }),
			...(directoryFileId === undefined ? {} : { directoryFileId }),
			persistedDev,
			...(artifactsAbsentAtAuthorization ? { artifactsAbsentAtAuthorization: true as const } : {}),
			...(expectedArtifactsIdentity ? { expectedArtifactsIdentity } : {}),
			...(expectedArtifactsTree ? { expectedArtifactsTree } : {}),
			...(spillCleanup ? { spillCleanup } : {}),
			...(spillRetry ? { spillRetry } : {}),
			path: item.path,
			sessionId: item.sessionId,
			cwd: item.cwd,
			provenance,
			migrationState: provenance === "v2" ? "native_v2" : "legacy_unmigrated",
			identity: {
				canonicalPath: fields.canonicalPath,
				dev: persistedDev,
				ino: parsedIno,
				size: fields.size,
				mtimeMs: fields.mtimeMs,
				mtimeNs: parsedMtimeNs,
				sha256: fields.sha256,
				sessionId: item.sessionId,
			},
		});
		if (!reboundTarget) return undefined;
		let retiredTarget = reboundTarget;
		if (
			retiredTarget.taskArtifactOwnerDeletionEvidence &&
			retiredTarget.volumeGuid !== undefined &&
			retiredTarget.identity.dev !== persistedDev
		) {
			try {
				retiredTarget = {
					...retiredTarget,
					taskArtifactOwnerDeletionEvidence: rebindTaskArtifactOwnerDeletionEvidence(
						retiredTarget.taskArtifactOwnerDeletionEvidence,
						persistedDev,
						retiredTarget.identity.dev,
						managedScopePlatform(scope),
						retiredTarget.volumeGuid,
					),
				};
			} catch (cause) {
				throw new Error("task_artifact_owner_legacy_scope_unsupported", { cause });
			}
		}
		targets.push(retiredTarget);
	}
	return targets;
}

/**
 * Append-only cleanup state machine:
 * `pending(N)` durably authorizes only its planned quarantine names before detach;
 * a returned partial result appends `pending(N + 1)` with the observed detached
 * identity/path. Restart accepts only a contiguous, target-bound sequence.
 */
type RetainedArtifactsRootReceipt = {
	path: string;
	identity: SessionStorageFileIdentity;
	tree: NativeDirectoryTreeSnapshot;
};

function retainedArtifactsRootReceipt(
	receipt: CleanupReceipt,
	platform: NodeJS.Platform = process.platform,
): RetainedArtifactsRootReceipt | undefined {
	const pathname = receipt.detachedArtifactsPath ?? deterministicRemovalRoot(receipt.plannedArtifactsPath);
	if (!fs.existsSync(pathname)) return undefined;
	if (!isQuarantinePath(receipt.target, pathname) || !receipt.expectedArtifactsIdentity)
		throw new Error("durability_failed");
	const identity = artifactIdentityAt(pathname, platform);
	if (
		!identity ||
		identity.dev !== receipt.expectedArtifactsIdentity.dev ||
		identity.ino !== receipt.expectedArtifactsIdentity.ino
	)
		throw new Error("durability_failed");
	const tree = snapshotArtifactTree(pathname);
	if (!artifactTreePayloadAbsent(tree)) throw new Error("durability_failed");
	return { path: pathname, identity, tree };
}

function retainedArtifactsRootProof(record: Record<string, unknown>): RetainedArtifactsRootReceipt | undefined {
	if (record.retainedArtifactsRoot === undefined) return undefined;
	if (!record.retainedArtifactsRoot || typeof record.retainedArtifactsRoot !== "object")
		throw new Error("durability_failed");
	const retained = record.retainedArtifactsRoot as Record<string, unknown>;
	const identity = retained.identity;
	const tree = artifactTreeSnapshot(retained.tree);
	const expectedRetainedPath =
		typeof record.detachedArtifactsPath === "string"
			? record.detachedArtifactsPath
			: typeof record.plannedArtifactsPath === "string"
				? deterministicRemovalRoot(record.plannedArtifactsPath)
				: undefined;
	if (
		!expectedRetainedPath ||
		retained.path !== expectedRetainedPath ||
		record.artifactsPayloadDurable !== true ||
		!identity ||
		typeof identity !== "object" ||
		Array.isArray(identity) ||
		!tree ||
		!artifactTreePayloadAbsent(tree)
	)
		throw new Error("durability_failed");
	const artifactIdentity = identity as Record<string, unknown>;
	if (
		typeof artifactIdentity.dev !== "string" ||
		typeof artifactIdentity.ino !== "string" ||
		typeof artifactIdentity.size !== "number" ||
		typeof artifactIdentity.mtimeNs !== "string" ||
		typeof artifactIdentity.sha256 !== "string"
	)
		throw new Error("durability_failed");
	let parsedIdentity: SessionStorageFileIdentity;
	try {
		parsedIdentity = {
			dev: BigInt(artifactIdentity.dev),
			ino: BigInt(artifactIdentity.ino),
			size: artifactIdentity.size,
			mtimeNs: BigInt(artifactIdentity.mtimeNs),
			sha256: artifactIdentity.sha256,
		};
	} catch {
		throw new Error("durability_failed");
	}
	return { path: retained.path as string, identity: parsedIdentity, tree };
}

function retainedArtifactsRootMatches(
	record: Record<string, unknown>,
	target: RetiredTarget,
	platform: NodeJS.Platform,
): boolean {
	const proof = retainedArtifactsRootProof(record);
	if (!proof) return true;
	if (!fs.existsSync(proof.path)) return true;
	const observed = artifactIdentityAt(proof.path, platform);
	if (
		!observed ||
		observed.dev !== BigInt(reconcilePersistedTargetDeviceString(proof.identity.dev.toString(), target, platform)) ||
		observed.ino !== proof.identity.ino ||
		!artifactTreePayloadAbsent(snapshotArtifactTree(proof.path))
	)
		throw new Error("durability_failed");
	return true;
}

type CleanupReceipt = {
	attempt: number;
	target: RetiredTarget;
	taskArtifactOwnerTranscriptDeleted?: true;
	expectedArtifactsIdentity?: SessionStorageFileIdentity;
	expectedArtifactsTree?: NativeDirectoryTreeSnapshot;
	artifactsAbsentAtAuthorization?: true;
	artifactsPayloadDurable?: true;
	artifactsRemovedAttempt?: number;
	detachedArtifactsPath?: string;
	detachedTranscriptPath?: string;
	transcriptPayloadDurable?: true;
	retainedArtifactsSuccessorPath?: string;
	retainedArtifactsPlaceholderPath?: string;
	retainedArtifactsUnknownPath?: string;
	retainedTranscriptSuccessorPath?: string;
	retainedTranscriptPlaceholderPath?: string;
	retainedTranscriptUnknownPath?: string;
	spillCleanup?: SessionDerivedSpillCleanupEvidence;

	plannedArtifactsPath: string;
	plannedTranscriptPath: string;
};

function cleanupOperationName(target: RetiredTarget): string {
	if (target.persistedDev === undefined || target.persistedDev === target.identity.dev)
		return stableOperationName(target);
	return stableOperationName({ ...target, identity: { ...target.identity, dev: target.persistedDev } });
}

function cleanupOperationNames(target: RetiredTarget): readonly string[] {
	const names = new Set<string>([cleanupOperationName(target), stableOperationName(target)]);
	for (const dev of [target.persistedDev, target.identity.dev]) {
		if (dev === undefined) continue;
		const legacy = legacyStableOperationName({ ...target, identity: { ...target.identity, dev } });
		if (legacy !== undefined) names.add(legacy);
	}
	return [...names];
}

function cleanupReceiptPaths(
	tombstone: string,
	target: RetiredTarget,
	state: "pending" | "artifacts_removed" | "completed",
	attempt: number,
): readonly string[] {
	const base = path.basename(tombstone, ".json");
	return cleanupOperationNames(target).map(operation =>
		path.join(path.dirname(tombstone), `${base}.${operation}.cleanup-${state}-${attempt}.json`),
	);
}

function cleanupReceiptPath(
	tombstone: string,
	target: RetiredTarget,
	state: "pending" | "artifacts_removed" | "completed",
	attempt: number,
): string {
	return cleanupReceiptPaths(tombstone, target, state, attempt)[0]!;
}

function existingCleanupReceiptPath(
	tombstone: string,
	target: RetiredTarget,
	state: "pending" | "artifacts_removed" | "completed",
	attempt: number,
): string {
	const candidates = cleanupReceiptPaths(tombstone, target, state, attempt);
	return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0]!;
}

function anchorCleanupReceiptIdentity(
	identity: SessionStorageFileIdentity,
	target: RetiredTarget,
): SessionStorageFileIdentity {
	const dev = target.persistedDev;
	if (dev === undefined || dev === target.identity.dev || identity.dev !== target.identity.dev) return identity;
	return { ...identity, dev };
}

function anchorCleanupReceiptTree(
	tree: NativeDirectoryTreeSnapshot,
	target: RetiredTarget,
	platform: NodeJS.Platform,
): NativeDirectoryTreeSnapshot {
	const dev = target.persistedDev;
	if (dev === undefined || dev === target.identity.dev) return tree;
	return rebindArtifactTreeDevices(tree, target.identity.dev, dev, platform);
}

function anchorCleanupReceiptTaskArtifactOwnerEvidence(
	evidence: TaskArtifactOwnerDeletionEvidence,
	target: RetiredTarget,
	platform: NodeJS.Platform,
): TaskArtifactOwnerDeletionEvidence {
	const persistedDev = target.persistedDev;
	if (platform !== "win32" || persistedDev === undefined || persistedDev === target.identity.dev) return evidence;
	if (target.volumeGuid === undefined) throw new Error("durability_failed");
	let evidenceDev: bigint;
	try {
		evidenceDev = canonicalPersistedDeviceId(BigInt(evidence.locator.directoryDev), platform);
	} catch (cause) {
		throw new Error("durability_failed", { cause });
	}
	const persisted = canonicalPersistedDeviceId(persistedDev, platform);
	if (evidenceDev === persisted) return evidence;
	const live = canonicalPersistedDeviceId(target.identity.dev, platform);
	if (evidenceDev !== live) throw new Error("durability_failed");
	try {
		return rebindTaskArtifactOwnerDeletionEvidence(evidence, live, persisted, platform, target.volumeGuid);
	} catch (cause) {
		throw new Error("durability_failed", { cause });
	}
}

function cleanupReceipt(scope: ManagedScope, tombstone: string, receipt: CleanupReceipt): Record<string, unknown> {
	const platform = managedScopePlatform(scope);
	return {
		schemaVersion: CLEANUP_RECEIPT_SCHEMA_VERSION,
		state: "cleanup_pending",
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		tombstone,
		attempt: receipt.attempt,
		target: {
			path: receipt.target.path,
			sessionId: receipt.target.sessionId,
			cwd: receipt.target.cwd,
			identity: anchorCleanupReceiptIdentity(receipt.target.identity, receipt.target),
		},
		...(receipt.taskArtifactOwnerTranscriptDeleted ? { taskArtifactOwnerTranscriptDeleted: true } : {}),
		...(receipt.expectedArtifactsIdentity
			? {
					expectedArtifactsIdentity: anchorCleanupReceiptIdentity(
						receipt.expectedArtifactsIdentity,
						receipt.target,
					),
				}
			: {}),
		...(receipt.expectedArtifactsTree
			? {
					expectedArtifactsTree: anchorCleanupReceiptTree(receipt.expectedArtifactsTree, receipt.target, platform),
				}
			: {}),
		...(receipt.artifactsAbsentAtAuthorization === true ? { artifactsAbsentAtAuthorization: true } : {}),
		...(receipt.artifactsPayloadDurable === true ? { artifactsPayloadDurable: true } : {}),
		...(receipt.artifactsRemovedAttempt !== undefined
			? { artifactsRemovedAttempt: receipt.artifactsRemovedAttempt }
			: {}),
		...(receipt.detachedArtifactsPath ? { detachedArtifactsPath: receipt.detachedArtifactsPath } : {}),
		...(receipt.detachedTranscriptPath ? { detachedTranscriptPath: receipt.detachedTranscriptPath } : {}),
		...(receipt.transcriptPayloadDurable === true ? { transcriptPayloadDurable: true } : {}),
		...(receipt.retainedArtifactsSuccessorPath
			? { retainedArtifactsSuccessorPath: receipt.retainedArtifactsSuccessorPath }
			: {}),
		...(receipt.retainedArtifactsPlaceholderPath
			? { retainedArtifactsPlaceholderPath: receipt.retainedArtifactsPlaceholderPath }
			: {}),
		...(receipt.retainedArtifactsUnknownPath
			? { retainedArtifactsUnknownPath: receipt.retainedArtifactsUnknownPath }
			: {}),
		...(receipt.retainedTranscriptSuccessorPath
			? { retainedTranscriptSuccessorPath: receipt.retainedTranscriptSuccessorPath }
			: {}),
		...(receipt.retainedTranscriptPlaceholderPath
			? { retainedTranscriptPlaceholderPath: receipt.retainedTranscriptPlaceholderPath }
			: {}),
		...(receipt.retainedTranscriptUnknownPath
			? { retainedTranscriptUnknownPath: receipt.retainedTranscriptUnknownPath }
			: {}),
		...(receipt.spillCleanup !== undefined ? { spillCleanup: receipt.spillCleanup } : {}),
		plannedArtifactsPath: receipt.plannedArtifactsPath,
		plannedTranscriptPath: receipt.plannedTranscriptPath,
	};
}

function persistedDeviceIdMatches(value: unknown, expected: bigint, platform: NodeJS.Platform): boolean {
	if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)$/u.test(value)) return false;
	try {
		return canonicalPersistedDeviceId(BigInt(value), platform) === expected;
	} catch {
		return false;
	}
}

function rebindRetiredTargetWindowsIdentity(scope: ManagedScope, target: RetiredTarget): RetiredTarget | undefined {
	if (managedScopePlatform(scope) !== "win32") return target;
	const scopeIdentity = managedDirectoryIdentityForScope(scope);
	if (target.volumeGuid === undefined) {
		try {
			const transcriptDirectory = path.dirname(target.path);
			const directoryStat = fs.lstatSync(transcriptDirectory, { bigint: true });
			if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return target;
			const directoryIdentity = captureManagedDirectoryIdentity(
				transcriptDirectory,
				directoryStat,
				managedScopePlatform(scope),
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
			);
			return isRefsFileSystem(directoryIdentity.fileSystem) && target.directoryFileId === undefined
				? undefined
				: target;
		} catch {
			return target;
		}
	}
	if (scopeIdentity.volumeGuid === undefined || scopeIdentity.volumeGuid !== target.volumeGuid) return undefined;
	const transcriptDirectory = path.dirname(target.path);
	let directoryStat: fs.BigIntStats;
	try {
		directoryStat = fs.lstatSync(transcriptDirectory, { bigint: true });
	} catch {
		return target;
	}
	if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return target;
	const directoryIdentity = captureManagedDirectoryIdentity(
		transcriptDirectory,
		directoryStat,
		managedScopePlatform(scope),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (directoryIdentity.volumeGuid !== target.volumeGuid) return undefined;
	if (target.directoryFileId !== undefined) {
		if (directoryIdentity.fileId !== target.directoryFileId) return undefined;
	} else if (isRefsFileSystem(directoryIdentity.fileSystem)) return undefined;
	let observedDev: bigint;
	try {
		const observed = captureManagedFileNoFollow(target.path);
		if (
			observed.identity.ino !== target.identity.ino ||
			observed.identity.size !== target.identity.size ||
			observed.identity.mtimeNs !== target.identity.mtimeNs ||
			observed.identity.sha256 !== target.identity.sha256
		)
			return target;
		observedDev = observed.identity.dev;
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) return target;
		observedDev = directoryIdentity.dev;
	}
	if (observedDev === target.identity.dev) return target;
	const platform = managedScopePlatform(scope);
	const rebound: RetiredTarget = { ...target, identity: { ...target.identity, dev: observedDev } };
	const expectedArtifactsIdentity =
		target.expectedArtifactsIdentity === undefined
			? undefined
			: {
					...target.expectedArtifactsIdentity,
					dev: reconcilePersistedTargetDevice(target.expectedArtifactsIdentity.dev, rebound),
				};
	const expectedArtifactsTree = reconcileArtifactTreeTargetDevices(target.expectedArtifactsTree, rebound, platform);
	return {
		...rebound,
		...(expectedArtifactsIdentity === undefined ? {} : { expectedArtifactsIdentity }),
		...(expectedArtifactsTree === undefined ? {} : { expectedArtifactsTree }),
	};
}

type CleanupArtifactsRemovedEvidence = { retainedArtifactsRootPath?: string };

function cleanupArtifactsRemovedRecordMatches(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	record: Record<string, unknown>,
	attempt: number,
): boolean {
	const recorded = record.target as Record<string, unknown> | undefined;
	const identity = recorded?.identity as Record<string, unknown> | undefined;
	const schemaVersion = record.schemaVersion;
	if (typeof schemaVersion === "number" && schemaVersion > CLEANUP_RECEIPT_SCHEMA_VERSION)
		throw new Error("durability_failed");
	if (
		(schemaVersion !== LEGACY_CLEANUP_RECEIPT_SCHEMA_VERSION && schemaVersion !== CLEANUP_RECEIPT_SCHEMA_VERSION) ||
		(schemaVersion === LEGACY_CLEANUP_RECEIPT_SCHEMA_VERSION &&
			Object.hasOwn(record, "artifactsAbsentAtAuthorization")) ||
		(Object.hasOwn(record, "artifactsAbsentAtAuthorization") && record.artifactsAbsentAtAuthorization !== true) ||
		(record.artifactsAbsentAtAuthorization === true &&
			(record.expectedArtifactsIdentity !== undefined ||
				record.expectedArtifactsTree !== undefined ||
				record.retainedArtifactsRoot !== undefined)) ||
		(target.artifactsAbsentAtAuthorization === true && record.artifactsAbsentAtAuthorization !== true) ||
		(target.expectedArtifactsIdentity !== undefined && record.artifactsAbsentAtAuthorization === true) ||
		record.state !== "artifacts_removed" ||
		record.scope !== scopeDigest(scope.platform, scope.canonicalCwd) ||
		record.tombstone !== tombstone ||
		record.attempt !== attempt ||
		recorded?.path !== target.path ||
		recorded.sessionId !== target.sessionId ||
		recorded.cwd !== target.cwd ||
		identity?.canonicalPath !== target.identity.canonicalPath ||
		!targetDeviceIdMatches(identity?.dev, target, managedScopePlatform(scope)) ||
		identity.ino !== String(target.identity.ino) ||
		identity.size !== target.identity.size ||
		identity.mtimeNs !== String(target.identity.mtimeNs) ||
		identity.sha256 !== target.identity.sha256 ||
		!isQuarantinePath(target, record.plannedArtifactsPath) ||
		(record.detachedArtifactsPath !== undefined && !isQuarantinePath(target, record.detachedArtifactsPath))
	)
		return false;
	if (target.expectedArtifactsIdentity && record.retainedArtifactsRoot !== undefined) {
		const rawProof = retainedArtifactsRootProof(record);
		const proof = rawProof
			? reconcileRetainedArtifactsRootProof(rawProof, target, managedScopePlatform(scope))
			: undefined;
		if (
			!proof ||
			proof.identity.dev !== target.expectedArtifactsIdentity.dev ||
			proof.identity.ino !== target.expectedArtifactsIdentity.ino ||
			!target.expectedArtifactsTree ||
			!artifactTreeReplayCompatible(proof.tree, target.expectedArtifactsTree)
		)
			throw new Error("durability_failed");
	}
	return true;
}

function readCleanupArtifactsRemovedRecord(
	tombstone: string,
	target: RetiredTarget,
	attempt: number,
	budget: CleanupReceiptReplayBudget = {
		workUnits: 0,
		directoryEntries: 0,
		receiptReads: 0,
		readBytes: 0,
	},
): Record<string, unknown> | undefined {
	const receiptPath = existingCleanupReceiptPath(tombstone, target, "artifacts_removed", attempt);
	if (!fs.existsSync(receiptPath)) return undefined;
	admitCleanupReceiptReplayEntry(budget);
	let snapshot: ManagedFileSnapshot;
	try {
		snapshot = captureManagedFileNoFollowBounded(receiptPath, CLEANUP_RECEIPT_REPLAY_MAX_BYTES, size =>
			admitCleanupReceiptReplayRead(budget, size),
		);
	} catch (error) {
		if (error instanceof Error && error.message === "artifact_capacity_exceeded") cleanupReceiptReplayCapacity();
		throw error;
	}
	const value: unknown = JSON.parse(snapshot.bytes.toString("utf8"));
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function cleanupArtifactsRemovedEvidence(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	attempt: number,
): CleanupArtifactsRemovedEvidence | undefined {
	try {
		const record = readCleanupArtifactsRemovedRecord(tombstone, target, attempt);
		if (!record || !cleanupArtifactsRemovedRecordMatches(scope, tombstone, target, record, attempt)) return undefined;
		if (!retainedArtifactsRootMatches(record, target, managedScopePlatform(scope))) return undefined;
		const retained = record.retainedArtifactsRoot as Record<string, unknown> | undefined;
		return { retainedArtifactsRootPath: typeof retained?.path === "string" ? retained.path : undefined };
	} catch (error) {
		if ((error as Error).message === "durability_failed") throw error;
		if (isManagedGcJournalCapacityError(error))
			throw new SessionDeleteVerificationError("artifacts", (error as Error).message, { cause: error });
		return undefined;
	}
}

function cleanupArtifactsRemovedReceipt(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	attempt: number,
): RetainedArtifactsRootReceipt | undefined {
	const record = readCleanupArtifactsRemovedRecord(tombstone, target, attempt);
	if (
		!record ||
		!cleanupArtifactsRemovedRecordMatches(scope, tombstone, target, record, attempt) ||
		!retainedArtifactsRootMatches(record, target, managedScopePlatform(scope))
	)
		return undefined;
	const retained = record.retainedArtifactsRoot as Record<string, unknown> | undefined;
	const identity = retained?.identity;
	const tree = artifactTreeSnapshot(retained?.tree);
	if (
		!retained ||
		typeof retained.path !== "string" ||
		!identity ||
		typeof identity !== "object" ||
		Array.isArray(identity) ||
		!tree
	)
		return undefined;
	const typed = identity as Record<string, unknown>;
	if (
		typeof typed.dev !== "string" ||
		typeof typed.ino !== "string" ||
		typeof typed.size !== "number" ||
		typeof typed.mtimeNs !== "string" ||
		typeof typed.sha256 !== "string"
	)
		return undefined;
	return {
		path: retained.path,
		identity: {
			dev: reconcilePersistedTargetDevice(
				canonicalPersistedDeviceId(BigInt(typed.dev), managedScopePlatform(scope)),
				target,
			),
			ino: BigInt(typed.ino),
			size: typed.size,
			mtimeNs: BigInt(typed.mtimeNs),
			sha256: typed.sha256,
		},
		tree: reconcileArtifactTreeTargetDevices(tree, target, managedScopePlatform(scope)) ?? tree,
	};
}

function cleanupArtifactsRemoved(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	attempt: number,
): boolean {
	return cleanupArtifactsRemovedEvidence(scope, tombstone, target, attempt) !== undefined;
}

/**
 * A receipt-bound retained root keeps its historical path until final deletion.
 * Only an actual ENOENT at this observation becomes separate absence evidence;
 * storage still inspects the retained path immediately before transcript
 * deletion and rejects a late reappearance or any other lookup failure.
 */
function retainedArtifactsAbsentEvidence(proof: RetainedArtifactsRootReceipt | undefined): true | undefined {
	return proof && !managedPathPresentNoFollow(proof.path) ? true : undefined;
}

/**
 * Accept a retained `.removing` root only when the durable artifacts-removed
 * receipt already proves its identity, authorized tree, and empty payload.
 */
function receiptBoundScrubbedArtifactsVerifier(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	attempt: number,
): (alias: string) => boolean {
	const budget: CleanupReceiptReplayBudget = { workUnits: 0, directoryEntries: 0, receiptReads: 0, readBytes: 0 };
	return alias => scrubbedArtifactRootMatchesReceipt(scope, tombstone, target, alias, [attempt], budget);
}

function reconcileRetainedArtifactsRootProof(
	proof: RetainedArtifactsRootReceipt,
	target: RetiredTarget,
	platform: NodeJS.Platform,
): RetainedArtifactsRootReceipt {
	const dev = reconcilePersistedTargetDevice(canonicalPersistedDeviceId(proof.identity.dev, platform), target);
	const tree = reconcileArtifactTreeTargetDevices(proof.tree, target, platform) ?? proof.tree;
	return dev === proof.identity.dev && tree === proof.tree
		? proof
		: { ...proof, identity: { ...proof.identity, dev }, tree };
}

function scrubbedArtifactRootMatchesReceipt(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	alias: string,
	attempts: readonly number[],
	budget: CleanupReceiptReplayBudget,
): boolean {
	for (const attempt of attempts) {
		try {
			const record = readCleanupArtifactsRemovedRecord(tombstone, target, attempt, budget);
			if (!record || !cleanupArtifactsRemovedRecordMatches(scope, tombstone, target, record, attempt)) continue;
			const rawProof = retainedArtifactsRootProof(record);
			if (!rawProof || rawProof.path !== alias) continue;
			const proof = reconcileRetainedArtifactsRootProof(rawProof, target, managedScopePlatform(scope));
			if (scrubbedArtifactsProofMatches(alias, proof, managedScopePlatform(scope))) return true;
		} catch (error) {
			if (isManagedGcJournalCapacityError(error))
				throw new SessionDeleteVerificationError("artifacts", (error as Error).message, { cause: error });
			// A malformed or unreadable receipt never proves scrubbed-root safety.
		}
	}
	return false;
}

function artifactRemovalAlias(pathname: string): string {
	return pathname.endsWith(".removing") ? pathname : deterministicRemovalRoot(pathname);
}

function verifiedCleanupArtifactsRemovedPlan(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	record: Record<string, unknown>,
	attempt: number,
): { plannedArtifactsPath: string; proof?: RetainedArtifactsRootReceipt } {
	if (!cleanupArtifactsRemovedRecordMatches(scope, tombstone, target, record, attempt))
		throw new Error("durability_failed");
	const rawProof = retainedArtifactsRootProof(record);
	const proof = rawProof
		? reconcileRetainedArtifactsRootProof(rawProof, target, managedScopePlatform(scope))
		: undefined;
	return {
		plannedArtifactsPath: record.plannedArtifactsPath as string,
		...(proof ? { proof } : {}),
	};
}

function scrubbedArtifactsProofMatches(
	alias: string,
	proof: RetainedArtifactsRootReceipt,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (proof.path !== alias) return false;
	try {
		const observed = artifactIdentityAt(alias, platform);
		if (!observed || observed.dev !== proof.identity.dev || observed.ino !== proof.identity.ino) return false;
		const tree = snapshotArtifactTree(alias);
		return artifactTreePayloadAbsent(tree) && artifactTreeReplayCompatible(tree, proof.tree);
	} catch {
		return false;
	}
}

/**
 * Re-read every historical cleanup receipt for this target immediately before
 * transcript unlink. A rebuilt retry plan can rotate `plannedArtifactsPath`;
 * an older planned root or its deterministic `.removing` alias is still a
 * payload-removal fence. An occupied alias is accepted only when an
 * artifacts-removed receipt independently proves that exact scrubbed root.
 */
function verifyHistoricalArtifactPlansAbsent(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	artifactsRemovedAttempt?: number,
): void {
	const aliases = new Set<string>();
	// Retain only receipt locators, not historical trees or unrecognized JSON fields.
	const proofs = new Map<string, { entry: CleanupReceiptReplayEntry; digest: string }>();
	const removedAttempts = new Set<number>();
	const plannedPaths = new Set<string>();
	const addAliases = (pathname: string | undefined): void => {
		if (pathname === undefined) return;
		aliases.add(pathname);
		aliases.add(artifactRemovalAlias(pathname));
	};
	let latestPending: CleanupReceipt | undefined;
	try {
		const listing = listCleanupReceiptReplayEntries(tombstone, target, ["pending", "artifacts_removed"]);
		for (const { entry, digest, state, attempt, record } of replayCleanupReceiptEntries(listing)) {
			if (state === "pending") {
				latestPending = parseCleanupReceiptRecord(
					scope,
					tombstone,
					target,
					record,
					attempt,
					latestPending,
					plannedPaths,
				);
				addAliases(latestPending.plannedArtifactsPath);
				addAliases(latestPending.detachedArtifactsPath);
				continue;
			}
			const plan = verifiedCleanupArtifactsRemovedPlan(scope, tombstone, target, record, attempt);
			addAliases(plan.plannedArtifactsPath);
			if (isQuarantinePath(target, record.detachedArtifactsPath)) addAliases(record.detachedArtifactsPath);
			if (plan.proof) {
				addAliases(plan.proof.path);
				proofs.set(plan.proof.path, { entry, digest });
			}
			removedAttempts.add(attempt);
		}
		if (artifactsRemovedAttempt !== undefined && !removedAttempts.has(artifactsRemovedAttempt))
			throw new Error("durability_failed");
		for (const alias of aliases) {
			if (!managedPathPresentNoFollow(alias)) continue;
			const locator = proofs.get(alias);
			// Re-read only occupied aliases under the same cumulative replay budget.
			const current = locator && replayCleanupReceiptEntries({ ...listing, entries: [locator.entry] }).next();
			const rawProof =
				locator && current && !current.done && current.value.digest === locator.digest
					? retainedArtifactsRootProof(current.value.record)
					: undefined;
			const proof = rawProof
				? reconcileRetainedArtifactsRootProof(rawProof, target, managedScopePlatform(scope))
				: undefined;
			if (!proof || !scrubbedArtifactsProofMatches(alias, proof, managedScopePlatform(scope)))
				throw new SessionDeleteVerificationError(
					"artifacts",
					"Authorized artifact removal root remains after restart",
				);
		}
	} catch (error) {
		if (isManagedGcJournalCapacityError(error))
			throw new SessionDeleteVerificationError("artifacts", (error as Error).message, { cause: error });
		throw error;
	}
}

function cleanupArtifactsRemovedVerifier(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	artifactsRemovedAttempt: number,
): () => void {
	return () => {
		if (!cleanupArtifactsRemoved(scope, tombstone, target, artifactsRemovedAttempt))
			throw new Error("durability_failed");
	};
}

function transcriptDeletionAuthorityVerifier(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	artifactsRemovedAttempt?: number,
): () => void {
	return () => {
		verifyHistoricalArtifactPlansAbsent(scope, tombstone, target, artifactsRemovedAttempt);
	};
}

async function publishCleanupArtifactsRemoved(
	scope: ManagedScope,
	tombstone: string,
	receipt: CleanupReceipt,
	lock: ManagedStorageLock,
): Promise<void> {
	const retainedArtifactsRoot = retainedArtifactsRootReceipt(receipt, managedScopePlatform(scope));
	const persistedRetainedArtifactsRoot = retainedArtifactsRoot
		? {
				...retainedArtifactsRoot,
				identity: anchorCleanupReceiptIdentity(retainedArtifactsRoot.identity, receipt.target),
				tree: anchorCleanupReceiptTree(retainedArtifactsRoot.tree, receipt.target, managedScopePlatform(scope)),
			}
		: undefined;
	await publishManagedTombstone(
		cleanupReceiptPath(tombstone, receipt.target, "artifacts_removed", receipt.attempt),
		{
			...cleanupReceipt(scope, tombstone, receipt),
			state: "artifacts_removed",
			...(persistedRetainedArtifactsRoot ? { retainedArtifactsRoot: persistedRetainedArtifactsRoot } : {}),
		},
		lock.assertOwned,
	).catch(error => {
		if ((error as Error).message !== "destination_conflict") throw error;
	});
	if (!cleanupArtifactsRemoved(scope, tombstone, receipt.target, receipt.attempt))
		throw new Error("durability_failed");
}

function isQuarantinePath(target: RetiredTarget, pathname: unknown): pathname is string {
	return (
		typeof pathname === "string" &&
		path.dirname(pathname) === path.dirname(target.path) &&
		path.basename(pathname).startsWith(".gjc-delete-")
	);
}

function isRetainedNativePath(target: RetiredTarget, pathname: unknown): pathname is string {
	return (
		typeof pathname === "string" &&
		path.dirname(pathname) === path.dirname(target.path) &&
		path.basename(pathname).startsWith(".gjc-")
	);
}

function deterministicRemovalRoot(plannedRoot: string): string {
	return `${plannedRoot}.removing`;
}

function isAuthorizedArtifactRoot(target: RetiredTarget, plannedRoot: string, pathname: unknown): pathname is string {
	return (
		isQuarantinePath(target, pathname) &&
		(pathname === plannedRoot || pathname === deterministicRemovalRoot(plannedRoot))
	);
}

function assertAuthorizedCleanupPending(
	target: RetiredTarget,
	active: CleanupReceipt,
	deletion: Extract<VerifiedSessionDeleteResult, { kind: "cleanup_pending" }>,
): void {
	if (
		(deletion.phase === "artifacts" &&
			!isAuthorizedArtifactRoot(
				target,
				active.detachedArtifactsPath ?? active.plannedArtifactsPath,
				deletion.detachedArtifactsPath,
			)) ||
		(deletion.phase === "transcript" && deletion.detachedTranscriptPath !== active.plannedTranscriptPath)
	)
		throw new Error("durability_failed");
}

function transcriptRootMatchesTarget(pathname: string, target: RetiredTarget): boolean {
	try {
		const observed = captureManagedFileNoFollow(pathname);
		const digest = createHash("sha256").update(observed.bytes).digest("hex");
		return (
			observed.identity.dev === target.identity.dev &&
			observed.identity.ino === target.identity.ino &&
			observed.identity.size === target.identity.size &&
			observed.identity.mtimeNs === target.identity.mtimeNs &&
			digest === target.identity.sha256
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new Error("durability_failed");
	}
}

function reconcileScrubbedTranscriptPlaceholder(pathname: string): boolean {
	try {
		const stat = fs.lstatSync(pathname);
		return !stat.isSymbolicLink() && stat.isFile() && stat.size === 0 && stat.nlink === 1;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function managedPathPresentNoFollow(pathname: string): boolean {
	try {
		fs.lstatSync(pathname);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new Error("durability_failed");
	}
}

function isScrubbedTranscriptPlaceholder(pathname: string): boolean {
	try {
		const stat = fs.lstatSync(pathname);
		if (stat.isSymbolicLink()) return false;
		return (
			(stat.isFile() && stat.size === 0 && stat.nlink === 1) ||
			(stat.isDirectory() && fs.readdirSync(pathname).length === 0)
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new Error("durability_failed");
	}
}

function cleanupRootsAbsent(
	tombstone: string,
	target: RetiredTarget,
	pending: CleanupReceipt,
	allowedRetainedArtifactsRoot?: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	// An earlier probe may have observed a live transcript that was moved
	// before the root checks. Absence is never a verified destruction receipt.
	if (
		target.verifiedDeletion &&
		pending.transcriptPayloadDurable !== true &&
		pending.taskArtifactOwnerTranscriptDeleted !== true
	)
		return false;
	const base = path.basename(tombstone, ".json");
	const prefixes = cleanupOperationNames(target).map(operation => `${base}.${operation}.cleanup-pending-`);
	const activeTranscriptRoots = new Set(
		[pending.plannedTranscriptPath, pending.detachedTranscriptPath].filter((pathname): pathname is string =>
			isQuarantinePath(target, pathname),
		),
	);
	const roots = new Set<string>([
		target.path,
		target.path.slice(0, -6),
		pending.plannedArtifactsPath,
		deterministicRemovalRoot(pending.plannedArtifactsPath),
		...(pending.detachedArtifactsPath ? [pending.detachedArtifactsPath] : []),
		...[
			pending.retainedArtifactsSuccessorPath,
			pending.retainedArtifactsPlaceholderPath,
			pending.retainedArtifactsUnknownPath,
			pending.retainedTranscriptSuccessorPath,
			pending.retainedTranscriptPlaceholderPath,
			pending.retainedTranscriptUnknownPath,
		].filter((pathname): pathname is string => isRetainedNativePath(target, pathname)),
	]);
	for (const name of fs.readdirSync(path.dirname(tombstone))) {
		if (!name.endsWith(".json") || !prefixes.some(prefix => name.startsWith(prefix))) continue;
		const record = JSON.parse(
			captureManagedFileNoFollow(path.join(path.dirname(tombstone), name)).bytes.toString("utf8"),
		) as {
			plannedArtifactsPath?: unknown;
			detachedArtifactsPath?: unknown;
			plannedTranscriptPath?: unknown;
			detachedTranscriptPath?: unknown;
			retainedArtifactsSuccessorPath?: unknown;
			retainedArtifactsPlaceholderPath?: unknown;
			retainedArtifactsUnknownPath?: unknown;
			retainedTranscriptSuccessorPath?: unknown;
			retainedTranscriptPlaceholderPath?: unknown;
			retainedTranscriptUnknownPath?: unknown;
			transcriptPayloadDurable?: unknown;
		};
		if (isQuarantinePath(target, record.plannedArtifactsPath)) {
			roots.add(record.plannedArtifactsPath);
			roots.add(deterministicRemovalRoot(record.plannedArtifactsPath));
		}
		if (isQuarantinePath(target, record.detachedArtifactsPath)) roots.add(record.detachedArtifactsPath);
		const historicalTranscriptDurable = record.transcriptPayloadDurable === true;
		for (const pathname of [record.plannedTranscriptPath, record.detachedTranscriptPath]) {
			if (!isQuarantinePath(target, pathname) || activeTranscriptRoots.has(pathname)) continue;
			if (historicalTranscriptDurable || pending.transcriptPayloadDurable === true) {
				if (!reconcileScrubbedTranscriptPlaceholder(pathname)) return false;
				roots.delete(pathname);
			} else roots.add(pathname);
		}
		for (const pathname of [record.retainedArtifactsSuccessorPath, record.retainedArtifactsUnknownPath]) {
			if (isRetainedNativePath(target, pathname)) roots.add(pathname);
		}
		if (isRetainedNativePath(target, record.retainedArtifactsPlaceholderPath)) {
			if (!reconcileScrubbedTranscriptPlaceholder(record.retainedArtifactsPlaceholderPath))
				roots.add(record.retainedArtifactsPlaceholderPath);
		}
		if (isRetainedNativePath(target, record.retainedTranscriptSuccessorPath))
			roots.add(record.retainedTranscriptSuccessorPath);
		if (
			isRetainedNativePath(target, record.retainedTranscriptUnknownPath) &&
			!resolvedRetainedTranscriptUnknown(target, pending, record.retainedTranscriptUnknownPath)
		)
			roots.add(record.retainedTranscriptUnknownPath);
		if (isRetainedNativePath(target, record.retainedTranscriptPlaceholderPath)) {
			if (historicalTranscriptDurable || pending.transcriptPayloadDurable === true) {
				if (!reconcileScrubbedTranscriptPlaceholder(record.retainedTranscriptPlaceholderPath)) return false;
				roots.delete(record.retainedTranscriptPlaceholderPath);
			} else roots.add(record.retainedTranscriptPlaceholderPath);
		}
	}
	for (const blocker of [pending.retainedArtifactsSuccessorPath, pending.retainedArtifactsUnknownPath]) {
		if (!blocker) continue;
		try {
			fs.lstatSync(blocker);
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	if (pending.retainedArtifactsPlaceholderPath) {
		if (!reconcileScrubbedTranscriptPlaceholder(pending.retainedArtifactsPlaceholderPath)) return false;
		roots.delete(pending.retainedArtifactsPlaceholderPath);
	}
	if (pending.transcriptPayloadDurable === true) {
		for (const blocker of [pending.retainedTranscriptSuccessorPath, pending.retainedTranscriptUnknownPath]) {
			if (!blocker) continue;
			try {
				fs.lstatSync(blocker);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		for (const placeholder of [
			target.path,
			pending.plannedTranscriptPath,
			pending.detachedTranscriptPath,
			pending.retainedTranscriptPlaceholderPath,
		].filter((pathname): pathname is string => typeof pathname === "string")) {
			if (!reconcileScrubbedTranscriptPlaceholder(placeholder)) return false;
			roots.delete(placeholder);
			activeTranscriptRoots.delete(placeholder);
		}
	}
	if (allowedRetainedArtifactsRoot) {
		if (
			pending.detachedArtifactsPath !== allowedRetainedArtifactsRoot ||
			!retainedArtifactPayloadAbsent(allowedRetainedArtifactsRoot)
		)
			return false;
		assertRetainedArtifactsAuthority(pending, platform);
		roots.delete(allowedRetainedArtifactsRoot);
	}
	for (const pathname of roots) {
		try {
			fs.lstatSync(pathname);
			throw new Error("durability_failed");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
	}
	for (const pathname of activeTranscriptRoots) {
		try {
			fs.lstatSync(pathname);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (!transcriptRootMatchesTarget(pathname, target)) throw new Error("durability_failed");
		return false;
	}
	if (allowedRetainedArtifactsRoot) {
		assertRetainedArtifactsAuthority(pending, platform);
		if (!retainedArtifactPayloadAbsent(allowedRetainedArtifactsRoot)) return false;
	}
	return true;
}

function sameArtifactRootIdentity(left: SessionStorageFileIdentity, right: SessionStorageFileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function assertRetainedArtifactsAuthority(pending: CleanupReceipt, platform: NodeJS.Platform = process.platform): void {
	if (!pending.detachedArtifactsPath) return;
	if (!pending.expectedArtifactsIdentity || !pending.expectedArtifactsTree) throw new Error("durability_failed");
	try {
		fs.lstatSync(pending.detachedArtifactsPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error("durability_failed");
	}
	const observed = artifactIdentityAt(pending.detachedArtifactsPath, platform);
	const observedTree = snapshotArtifactTree(pending.detachedArtifactsPath);
	if (
		!observed ||
		(pending.artifactsPayloadDurable === true
			? observed.dev !== pending.expectedArtifactsIdentity.dev ||
				observed.ino !== pending.expectedArtifactsIdentity.ino ||
				!artifactTreePayloadAbsent(observedTree)
			: !sameArtifactRootIdentity(observed, pending.expectedArtifactsIdentity) ||
				!artifactTreeReplayCompatible(observedTree, pending.expectedArtifactsTree))
	)
		throw new Error("binding_invalid");
}

// Before spillRetry, POSIX exact_unlink left the original inode scrubbed at the
// planned name. The inode must already have existed when retirement was issued:
// a post-retirement reuse of dev/ino is not evidence. Only sync the empty file;
// never truncate, unlink or infer any spill authority from this legacy state.
function resyncLegacyQuarantine(tombstone: string, target: RetiredTarget, pending: CleanupReceipt): void {
	const pathname = pending.plannedTranscriptPath;
	if (
		process.platform === "win32" ||
		target.spillRetry ||
		target.spillCleanup ||
		pending.retainedTranscriptUnknownPath ||
		pending.retainedTranscriptSuccessorPath ||
		!isPlannedTranscriptQuarantine(target, pathname, pending.attempt) ||
		fs.realpathSync.native(pathname) !== pathname
	)
		throw new Error("durability_failed");
	const retired = fs.lstatSync(tombstone, { bigint: true });
	const verify = (): fs.BigIntStats => {
		const stat = fs.lstatSync(pathname, { bigint: true });
		if (
			!stat.isFile() ||
			stat.nlink !== 1n ||
			stat.size !== 0n ||
			stat.dev !== target.identity.dev ||
			stat.ino !== target.identity.ino ||
			stat.birthtimeNs <= 0n ||
			stat.birthtimeNs >= retired.birthtimeNs ||
			stat.mtimeNs < retired.birthtimeNs ||
			managedPathPresentNoFollow(target.path)
		)
			throw new Error("durability_failed");
		return stat;
	};
	const before = verify();
	fsyncCanonicalBinding(pathname, "");
	const after = verify();
	if (before.birthtimeNs !== after.birthtimeNs || before.ctimeNs !== after.ctimeNs)
		throw new Error("durability_failed");
}

function probePlannedCleanupDetach(
	tombstone: string,
	target: RetiredTarget,
	pending: CleanupReceipt,
	platform: NodeJS.Platform = process.platform,
): CleanupReceipt {
	assertRetainedArtifactsAuthority(pending, platform);
	pending = resyncRetainedTranscriptUnknown(target, pending);

	let detachedArtifactsPath = pending.detachedArtifactsPath;
	let detachedTranscriptPath = pending.detachedTranscriptPath;
	const detachedCandidates = new Set<string>([
		pending.plannedArtifactsPath,
		deterministicRemovalRoot(pending.plannedArtifactsPath),
		...(pending.detachedArtifactsPath ? [deterministicRemovalRoot(pending.detachedArtifactsPath)] : []),
	]);
	for (const pathname of detachedCandidates) {
		if (!fs.existsSync(pathname)) continue;
		if (!pending.expectedArtifactsIdentity || !pending.expectedArtifactsTree) throw new Error("durability_failed");
		const observed = artifactIdentityAt(pathname, platform);
		const observedTree = snapshotArtifactTree(pathname);
		if (
			!observed ||
			(pending.artifactsPayloadDurable === true
				? observed.dev !== pending.expectedArtifactsIdentity.dev ||
					observed.ino !== pending.expectedArtifactsIdentity.ino ||
					!artifactTreePayloadAbsent(observedTree)
				: !sameArtifactRootIdentity(observed, pending.expectedArtifactsIdentity) ||
					!artifactTreeReplayCompatible(observedTree, pending.expectedArtifactsTree))
		)
			throw new Error("durability_failed");
		if (detachedArtifactsPath && detachedArtifactsPath !== pathname && fs.existsSync(detachedArtifactsPath))
			throw new Error("durability_failed");
		detachedArtifactsPath = pathname;
	}
	if (pending.transcriptPayloadDurable === true) {
		for (const blocker of [pending.retainedTranscriptSuccessorPath, pending.retainedTranscriptUnknownPath]) {
			if (!blocker) continue;
			try {
				fs.lstatSync(blocker);
				throw new Error("durability_failed");
			} catch (error) {
				if ((error as Error).message === "durability_failed") throw error;
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("durability_failed");
			}
		}
		for (const placeholder of [
			target.path,
			pending.plannedTranscriptPath,
			pending.detachedTranscriptPath,
			pending.retainedTranscriptPlaceholderPath,
		].filter((pathname): pathname is string => typeof pathname === "string"))
			if (!reconcileScrubbedTranscriptPlaceholder(placeholder)) throw new Error("durability_failed");
		return { ...pending, detachedArtifactsPath, detachedTranscriptPath: undefined };
	}
	const retainedBlockers = [pending.retainedTranscriptSuccessorPath, pending.retainedTranscriptUnknownPath].filter(
		(pathname): pathname is string => typeof pathname === "string" && managedPathPresentNoFollow(pathname),
	);
	if (retainedBlockers.length > 0) throw new Error("durability_failed");
	const transcriptCandidates = [
		target.path,
		pending.plannedTranscriptPath,
		pending.detachedTranscriptPath,
		pending.retainedTranscriptPlaceholderPath,
	].filter(
		(pathname, index, values): pathname is string =>
			typeof pathname === "string" && managedPathPresentNoFollow(pathname) && values.indexOf(pathname) === index,
	);
	if (target.verifiedDeletion && transcriptCandidates.length === 0 && !pending.taskArtifactOwnerTranscriptDeleted)
		throw new Error("durability_failed");
	const boundCandidates = transcriptCandidates.filter(pathname => transcriptRootMatchesTarget(pathname, target));
	if (boundCandidates.length > 1) throw new Error("durability_failed");
	if (boundCandidates.length === 1) {
		const bound = boundCandidates[0]!;
		for (const pathname of [target.path, pending.plannedTranscriptPath]) {
			if (typeof pathname !== "string" || pathname === bound || !transcriptCandidates.includes(pathname)) continue;
			if (isScrubbedTranscriptPlaceholder(pathname)) throw new Error("durability_failed");
		}
		detachedTranscriptPath = bound === target.path ? undefined : bound;
	} else if (transcriptCandidates.length > 0) {
		if (!transcriptCandidates.every(isScrubbedTranscriptPlaceholder)) throw new Error("durability_failed");
		// An empty exchange placeholder alone proves nothing about the payload.
		// For an SDK operation, reprove the original generation and all streams
		// at its planned quarantine name before certifying an interrupted scrub.
		if (target.verifiedDeletion) {
			const [quarantine] = transcriptCandidates;
			// Windows can report the previous attempt's detached name if the final flush failed.
			if (
				transcriptCandidates.length !== 1 ||
				!quarantine ||
				(quarantine !== pending.plannedTranscriptPath && quarantine !== pending.detachedTranscriptPath)
			)
				throw new Error("durability_failed");
			if (!target.spillRetry && !target.spillCleanup && !spillRetryPointer(target.path, target.sessionId)) {
				if (quarantine !== pending.plannedTranscriptPath) throw new Error("durability_failed");
				resyncLegacyQuarantine(tombstone, target, pending);
			} else {
				resyncScrubbedTranscript(target, pending, quarantine);
			}
		}
		for (const pathname of transcriptCandidates)
			if (!reconcileScrubbedTranscriptPlaceholder(pathname)) throw new Error("durability_failed");
		return {
			...pending,
			detachedArtifactsPath,
			detachedTranscriptPath: undefined,
			transcriptPayloadDurable: true,
		};
	}
	return { ...pending, detachedArtifactsPath, detachedTranscriptPath };
}

function managedRetainedTranscriptProof(target: RetiredTarget): ManagedRetryPointer {
	const pointer = spillRetryPointer(target.path, target.sessionId);
	if (pointer && target.spillRetry && !deepSame(pointer, target.spillRetry)) {
		// A stale runtime pointer from an earlier generation (for example after a
		// same-id append in another HOME) must not mask the durable retirement proof.
		if (pointer.operation === target.spillRetry.operation) throw new Error("durability_failed");
	}
	const proof = target.spillRetry ?? pointer;
	if (!proof || !cleanupOperationNames(target).includes(proof.operation)) throw new Error("durability_failed");
	const journal = target.spillCleanup;
	if (journal) {
		if (
			journal.parentIdentity.dev !== BigInt(proof.parentDev) ||
			journal.parentIdentity.ino !== BigInt(proof.parentIno) ||
			journal.targetIdentity.canonicalPath !== target.identity.canonicalPath ||
			journal.targetIdentity.sessionId !== target.sessionId ||
			!targetDeviceIdBigIntMatches(journal.targetIdentity.dev, target) ||
			journal.targetIdentity.ino !== target.identity.ino ||
			journal.targetIdentity.size !== target.identity.size ||
			journal.targetIdentity.mtimeNs !== target.identity.mtimeNs ||
			journal.targetIdentity.sha256 !== target.identity.sha256
		)
			throw new Error("durability_failed");
	}
	return proof;
}

function isPlannedTranscriptQuarantine(
	target: RetiredTarget,
	pathname: unknown,
	maxAttempt?: number,
): pathname is string {
	if (!isQuarantinePath(target, pathname)) return false;
	const basename = path.basename(pathname);
	const prefix = cleanupOperationNames(target)
		.map(operation => `.gjc-delete-${operation}-transcript-`)
		.find(candidate => basename.startsWith(candidate));
	if (!prefix) return false;
	const suffix = basename.slice(prefix.length);
	if (!/^[1-9][0-9]*$/u.test(suffix)) return false;
	if (maxAttempt === undefined) return true;
	const attempt = Number(suffix);
	return Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= maxAttempt;
}

function scrubbedRetainedTranscriptMatches(
	target: RetiredTarget,
	pathname: string,
	proof: ManagedRetryPointer,
): fs.BigIntStats | undefined {
	let stat: fs.BigIntStats;
	try {
		stat = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error("durability_failed");
	}
	if (
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.size !== 0n ||
		!targetDeviceIdBigIntMatches(stat.dev, target) ||
		stat.ino !== target.identity.ino ||
		stat.birthtimeNs <= 0n ||
		String(stat.birthtimeNs) !== proof.birth
	)
		return undefined;
	const parent = fs.lstatSync(path.dirname(pathname), { bigint: true });
	if (
		parent.isSymbolicLink() ||
		!parent.isDirectory() ||
		!targetDeviceIdBigIntMatches(BigInt(proof.parentDev), target) ||
		parent.ino !== BigInt(proof.parentIno)
	)
		return undefined;
	return stat;
}

function resyncScrubbedTranscript(target: RetiredTarget, pending: CleanupReceipt, unknown: string): void {
	if (!target.verifiedDeletion || !isPlannedTranscriptQuarantine(target, unknown, pending.attempt))
		throw new Error("durability_failed");
	const proof = managedRetainedTranscriptProof(target);
	const stat = scrubbedRetainedTranscriptMatches(target, unknown, proof);
	if (!stat) throw new Error("durability_failed");
	const observed = nativeScope().exactUnlinkRetained(unknown, {
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		size: 0n,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		sha256: createHash("sha256").update("").digest("hex"),
		parentDev: BigInt(proof.parentDev),
		parentIno: BigInt(proof.parentIno),
		quarantineName: path.basename(unknown),
	});
	if (!observed.ok || !observed.payloadDurable) throw new Error("durability_failed");
}

function resyncRetainedTranscriptUnknown(target: RetiredTarget, pending: CleanupReceipt): CleanupReceipt {
	const unknown = pending.retainedTranscriptUnknownPath;
	if (!unknown || !managedPathPresentNoFollow(unknown)) return pending;
	resyncScrubbedTranscript(target, pending, unknown);
	return {
		...pending,
		retainedTranscriptUnknownPath: undefined,
		detachedTranscriptPath: undefined,
		transcriptPayloadDurable: true,
	};
}

function resolvedRetainedTranscriptUnknown(target: RetiredTarget, pending: CleanupReceipt, pathname: unknown): boolean {
	if (
		!target.verifiedDeletion ||
		pending.transcriptPayloadDurable !== true ||
		!isPlannedTranscriptQuarantine(target, pathname, pending.attempt) ||
		!managedPathPresentNoFollow(pathname)
	)
		return false;
	return !!scrubbedRetainedTranscriptMatches(target, pathname, managedRetainedTranscriptProof(target));
}

function artifactIdentityAt(
	pathname: string,
	platform: NodeJS.Platform = process.platform,
): SessionStorageFileIdentity | undefined {
	try {
		const stat = fs.lstatSync(pathname, { bigint: true });
		if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
		return {
			dev: canonicalDeviceId(stat.dev, platform),
			ino: canonicalFileId(stat.ino),
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: "",
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function admitCleanupReceiptReplayEntry(budget: CleanupReceiptReplayBudget): void {
	if (budget.directoryEntries >= MANAGED_ARTIFACT_MAX_FILES) cleanupReceiptReplayCapacity();
	chargeCleanupReceiptReplayWork(budget);
	budget.directoryEntries++;
}

type CleanupReceiptReplayState = "pending" | "artifacts_removed";

type CleanupReceiptReplayEntry = {
	readonly name: string;
	readonly state: CleanupReceiptReplayState;
	readonly attempt: number;
};

interface CleanupReceiptReplayRecord {
	readonly entry: CleanupReceiptReplayEntry;
	readonly digest: string;
	readonly state: CleanupReceiptReplayState;
	readonly attempt: number;
	readonly record: Record<string, unknown>;
}

interface CleanupReceiptReplayListing {
	readonly directoryPath: string;
	readonly entries: readonly CleanupReceiptReplayEntry[];
	readonly budget: CleanupReceiptReplayBudget;
}

function listCleanupReceiptReplayEntries(
	tombstone: string,
	target: RetiredTarget,
	states: readonly CleanupReceiptReplayState[],
): CleanupReceiptReplayListing {
	const budget: CleanupReceiptReplayBudget = { workUnits: 0, directoryEntries: 0, receiptReads: 0, readBytes: 0 };
	const directoryPath = path.dirname(tombstone);
	const basePrefixes = cleanupOperationNames(target).map(
		operation => `${path.basename(tombstone, ".json")}.${operation}.cleanup-`,
	);
	const prefixes = states.flatMap(state =>
		basePrefixes.map(basePrefix => ({ state, prefix: `${basePrefix}${state}-` })),
	);
	const entries: CleanupReceiptReplayEntry[] = [];
	const directory = fs.opendirSync(directoryPath);
	try {
		for (;;) {
			const entry = directory.readSync();
			if (!entry) break;
			admitCleanupReceiptReplayEntry(budget);
			if (!entry.name.endsWith(".json")) continue;
			const matched = prefixes.find(candidate => entry.name.startsWith(candidate.prefix));
			if (!matched) continue;
			const suffix = entry.name.slice(matched.prefix.length, -".json".length);
			if (!/^[1-9][0-9]*$/u.test(suffix)) throw new Error("durability_failed");
			const attempt = Number(suffix);
			if (!Number.isSafeInteger(attempt) || String(attempt) !== suffix) throw new Error("durability_failed");
			if (entries.length >= MANAGED_ARTIFACT_MAX_FILES) cleanupReceiptReplayCapacity();
			entries.push({ name: entry.name, state: matched.state, attempt });
		}
	} finally {
		directory.closeSync();
	}
	entries.sort((left, right) =>
		left.state === right.state ? left.attempt - right.attempt : left.state === "pending" ? -1 : 1,
	);
	return { directoryPath, entries, budget };
}

function* replayCleanupReceiptEntries(listing: CleanupReceiptReplayListing): Generator<CleanupReceiptReplayRecord> {
	for (const entry of listing.entries) {
		const { name, state, attempt } = entry;
		let snapshot: ManagedFileSnapshot;
		try {
			snapshot = captureManagedFileNoFollowBounded(
				path.join(listing.directoryPath, name),
				CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
				size => admitCleanupReceiptReplayRead(listing.budget, size),
			);
		} catch (error) {
			if (error instanceof Error && error.message === "artifact_capacity_exceeded") cleanupReceiptReplayCapacity();
			throw error;
		}
		const value: unknown = JSON.parse(snapshot.bytes.toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("durability_failed");
		yield { entry, digest: snapshot.identity.sha256, state, attempt, record: value as Record<string, unknown> };
	}
}

function pendingCleanupReceipt(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
): CleanupReceipt | undefined {
	try {
		let latest: CleanupReceipt | undefined;
		const plannedPaths = new Set<string>();
		const listing = listCleanupReceiptReplayEntries(tombstone, target, ["pending"]);
		for (const { attempt, record } of replayCleanupReceiptEntries(listing)) {
			latest = parseCleanupReceiptRecord(scope, tombstone, target, record, attempt, latest, plannedPaths);
		}
		return latest;
	} catch (error) {
		if (
			(error as Error).message === "durability_failed" ||
			(error as Error).message === "managed_gc_journal_capacity_exceeded" ||
			isOwnerBoundaryFailure(error)
		)
			throw error;
		return undefined;
	}
}

function parseCleanupReceiptRecord(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	record: Record<string, unknown>,
	filenameAttempt: number,
	latest: CleanupReceipt | undefined,
	plannedPaths: Set<string>,
): CleanupReceipt {
	if (
		Object.keys(record).some(
			key => key.startsWith("taskArtifactOwner") && key !== "taskArtifactOwnerTranscriptDeleted",
		)
	)
		throw new Error(OWNER_CONSUMER_UNAVAILABLE);
	if (typeof record.schemaVersion === "number" && record.schemaVersion > CLEANUP_RECEIPT_SCHEMA_VERSION)
		throw new Error("durability_failed");
	const schemaVersion = record.schemaVersion;
	const attempt = record.attempt;
	const recorded = record.target as Record<string, unknown> | undefined;
	const identity = recorded?.identity as Record<string, unknown> | undefined;
	if (
		(schemaVersion !== LEGACY_CLEANUP_RECEIPT_SCHEMA_VERSION && schemaVersion !== CLEANUP_RECEIPT_SCHEMA_VERSION) ||
		(schemaVersion === LEGACY_CLEANUP_RECEIPT_SCHEMA_VERSION &&
			(Object.hasOwn(record, "artifactsAbsentAtAuthorization") || Object.hasOwn(record, "spillCleanup"))) ||
		record.state !== "cleanup_pending" ||
		record.scope !== scopeDigest(scope.platform, scope.canonicalCwd) ||
		record.tombstone !== tombstone ||
		typeof attempt !== "number" ||
		!Number.isSafeInteger(attempt) ||
		attempt !== filenameAttempt ||
		attempt !== (latest?.attempt ?? 0) + 1 ||
		recorded?.path !== target.path ||
		recorded.sessionId !== target.sessionId ||
		recorded.cwd !== target.cwd ||
		!targetDeviceIdMatches(identity?.dev, target, managedScopePlatform(scope)) ||
		identity?.ino !== String(target.identity.ino) ||
		identity?.size !== target.identity.size ||
		identity?.mtimeNs !== String(target.identity.mtimeNs) ||
		identity?.sha256 !== target.identity.sha256 ||
		!isQuarantinePath(target, record.plannedArtifactsPath) ||
		!isQuarantinePath(target, record.plannedTranscriptPath) ||
		record.plannedArtifactsPath === record.plannedTranscriptPath ||
		plannedPaths.has(record.plannedArtifactsPath as string) ||
		plannedPaths.has(record.plannedTranscriptPath as string) ||
		(record.detachedArtifactsPath !== undefined && !isQuarantinePath(target, record.detachedArtifactsPath)) ||
		(record.detachedTranscriptPath !== undefined && !isQuarantinePath(target, record.detachedTranscriptPath)) ||
		(record.retainedArtifactsSuccessorPath !== undefined &&
			!isRetainedNativePath(target, record.retainedArtifactsSuccessorPath)) ||
		(record.retainedArtifactsPlaceholderPath !== undefined &&
			!isRetainedNativePath(target, record.retainedArtifactsPlaceholderPath)) ||
		(record.retainedArtifactsUnknownPath !== undefined &&
			!isRetainedNativePath(target, record.retainedArtifactsUnknownPath)) ||
		(record.retainedTranscriptSuccessorPath !== undefined &&
			!isRetainedNativePath(target, record.retainedTranscriptSuccessorPath)) ||
		(record.retainedTranscriptPlaceholderPath !== undefined &&
			!isRetainedNativePath(target, record.retainedTranscriptPlaceholderPath)) ||
		(record.retainedTranscriptUnknownPath !== undefined &&
			!isRetainedNativePath(target, record.retainedTranscriptUnknownPath)) ||
		(record.artifactsAbsentAtAuthorization !== undefined && record.artifactsAbsentAtAuthorization !== true) ||
		(record.artifactsPayloadDurable !== undefined && record.artifactsPayloadDurable !== true) ||
		(record.artifactsRemovedAttempt !== undefined &&
			(typeof record.artifactsRemovedAttempt !== "number" ||
				!Number.isSafeInteger(record.artifactsRemovedAttempt) ||
				record.artifactsRemovedAttempt < 1 ||
				record.artifactsRemovedAttempt > (attempt as number))) ||
		(record.transcriptPayloadDurable !== undefined && record.transcriptPayloadDurable !== true) ||
		(record.taskArtifactOwnerTranscriptDeleted !== undefined &&
			(record.taskArtifactOwnerTranscriptDeleted !== true || !target.taskArtifactOwnerDeletionEvidence))
	)
		throw new Error("durability_failed");
	const artifact = record.expectedArtifactsIdentity as Record<string, unknown> | undefined;
	const expectedArtifactsIdentity = artifact
		? typeof artifact.dev === "string" &&
			typeof artifact.ino === "string" &&
			typeof artifact.size === "number" &&
			typeof artifact.mtimeNs === "string" &&
			typeof artifact.sha256 === "string"
			? {
					dev: reconcilePersistedTargetDevice(
						canonicalPersistedDeviceId(BigInt(artifact.dev), managedScopePlatform(scope)),
						target,
					),
					ino: BigInt(artifact.ino),
					size: artifact.size,
					mtimeNs: BigInt(artifact.mtimeNs),
					sha256: artifact.sha256,
				}
			: undefined
		: undefined;
	if (artifact && !expectedArtifactsIdentity) throw new Error("durability_failed");
	const parsedExpectedArtifactsTree =
		record.expectedArtifactsTree === undefined ? undefined : artifactTreeSnapshot(record.expectedArtifactsTree);
	if (record.expectedArtifactsTree !== undefined && !parsedExpectedArtifactsTree) throw new Error("durability_failed");
	const expectedArtifactsTree = reconcileArtifactTreeTargetDevices(
		parsedExpectedArtifactsTree,
		target,
		managedScopePlatform(scope),
	);
	const artifactsAbsentAtAuthorization = record.artifactsAbsentAtAuthorization === true ? (true as const) : undefined;
	if (artifactsAbsentAtAuthorization && (expectedArtifactsIdentity || expectedArtifactsTree))
		throw new Error("durability_failed");
	const targetHasArtifactAuthorization =
		target.artifactsAbsentAtAuthorization === true ||
		target.expectedArtifactsIdentity !== undefined ||
		target.expectedArtifactsTree !== undefined;
	if (
		targetHasArtifactAuthorization &&
		(artifactsAbsentAtAuthorization === true) !== (target.artifactsAbsentAtAuthorization === true)
	)
		throw new Error("durability_failed");
	if (target.expectedArtifactsIdentity !== undefined || target.expectedArtifactsTree !== undefined) {
		if (
			!expectedArtifactsIdentity ||
			!expectedArtifactsTree ||
			!target.expectedArtifactsIdentity ||
			!target.expectedArtifactsTree ||
			!deepSame(expectedArtifactsIdentity, target.expectedArtifactsIdentity) ||
			!artifactTreeReplayCompatible(expectedArtifactsTree, target.expectedArtifactsTree)
		)
			throw new Error("durability_failed");
	}

	if (record.spillCleanup !== undefined && !target.spillCleanup) throw new Error("durability_failed");
	const spillCleanup = target.spillCleanup
		? parseManagedSpillCleanupEvidence(record.spillCleanup, target.spillCleanup)
		: undefined;
	if (latest?.spillCleanup !== undefined) {
		if (!spillCleanup) throw new Error("durability_failed");
		const currentCompleted = spillCleanup.completedSpills ?? [];
		for (const receipt of latest.spillCleanup.completedSpills ?? []) {
			if (
				!currentCompleted.some(
					candidate =>
						candidate.spillPath === receipt.spillPath &&
						candidate.plannedQuarantinePath === receipt.plannedQuarantinePath,
				)
			)
				throw new Error("durability_failed");
		}
	}
	if (
		latest &&
		((record.detachedArtifactsPath !== undefined &&
			![...plannedPaths].some(planned => isAuthorizedArtifactRoot(target, planned, record.detachedArtifactsPath))) ||
			(record.detachedTranscriptPath !== undefined && !plannedPaths.has(record.detachedTranscriptPath)) ||
			(artifactsAbsentAtAuthorization === true) !== (latest.artifactsAbsentAtAuthorization === true))
	)
		throw new Error("durability_failed");
	plannedPaths.add(record.plannedArtifactsPath as string);
	plannedPaths.add(record.plannedTranscriptPath as string);
	return {
		taskArtifactOwnerTranscriptDeleted: record.taskArtifactOwnerTranscriptDeleted === true ? true : undefined,
		attempt,
		target,
		expectedArtifactsIdentity,
		expectedArtifactsTree,
		artifactsAbsentAtAuthorization,
		artifactsPayloadDurable: record.artifactsPayloadDurable === true ? true : undefined,
		artifactsRemovedAttempt: record.artifactsRemovedAttempt as number | undefined,
		detachedArtifactsPath: record.detachedArtifactsPath as string | undefined,
		detachedTranscriptPath: record.detachedTranscriptPath as string | undefined,
		transcriptPayloadDurable: record.transcriptPayloadDurable === true ? true : undefined,
		retainedArtifactsSuccessorPath: record.retainedArtifactsSuccessorPath as string | undefined,
		retainedArtifactsPlaceholderPath: record.retainedArtifactsPlaceholderPath as string | undefined,
		retainedArtifactsUnknownPath: record.retainedArtifactsUnknownPath as string | undefined,
		retainedTranscriptSuccessorPath: record.retainedTranscriptSuccessorPath as string | undefined,
		retainedTranscriptPlaceholderPath: record.retainedTranscriptPlaceholderPath as string | undefined,
		retainedTranscriptUnknownPath: record.retainedTranscriptUnknownPath as string | undefined,
		...(spillCleanup !== undefined ? { spillCleanup } : {}),
		plannedArtifactsPath: record.plannedArtifactsPath as string,
		plannedTranscriptPath: record.plannedTranscriptPath as string,
	};
}

function artifactIdentityForCleanup(
	target: { path: string },
	platform: NodeJS.Platform = process.platform,
): SessionStorageFileIdentity | undefined {
	try {
		const stat = fs.lstatSync(target.path.slice(0, -6), { bigint: true });
		if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe_artifacts");
		return {
			dev: canonicalDeviceId(stat.dev, platform),
			ino: canonicalFileId(stat.ino),
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: "",
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function captureArtifactPolicy(target: { path: string }, platform: NodeJS.Platform = process.platform) {
	const expectedArtifactsIdentity = artifactIdentityForCleanup(target, platform);
	if (!expectedArtifactsIdentity) return { approval: null, policy: { artifactsAbsentAtAuthorization: true as const } };
	const expectedArtifactsTree = snapshotArtifactTree(target.path.slice(0, -6));
	if (!deepSame(expectedArtifactsIdentity, artifactIdentityForCleanup(target, platform)))
		throw new Error("source_changed");
	const approval = transcriptArtifactApproval(expectedArtifactsIdentity, expectedArtifactsTree);
	return { approval, policy: { expectedArtifactsIdentity, expectedArtifactsTree } };
}

/** Bind an already inspected tree without rereading the directory by name. */
export function transcriptArtifactApproval(
	identity: SessionStorageFileIdentity,
	tree: NativeDirectoryTreeSnapshot,
): string {
	const { dev, ino, size, mtimeNs } = identity;
	return createHash("sha256")
		.update(JSON.stringify([dev.toString(), ino.toString(), size, mtimeNs.toString(), tree]))
		.digest("hex");
}

/** Keep names and contents out of the caller's portable approval. */
export function captureTranscriptArtifactApproval(
	file: string,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!/\.jsonl$/i.test(file)) throw new Error("source_changed");
	return captureArtifactPolicy({ path: file }, platform).approval;
}

/** Publish the very snapshot checked against the request, never a later observation. */
function verifiedDeleteArtifactPolicy(
	target: RetiredTarget,
	identity: TranscriptDeleteIdentity,
	platform: NodeJS.Platform = process.platform,
) {
	const { approval, policy } = captureArtifactPolicy(target, platform);
	if (approval !== identity.artifacts) throw new Error("source_changed");
	return policy;
}

function snapshotArtifactTree(pathname: string): NativeDirectoryTreeSnapshot {
	validateManagedArtifactTree(pathname);
	const result = nativeScope().snapshotDirectoryTree(pathname);
	if (!result.ok || !result.snapshot) throw new Error(result.ok ? "unsafe_artifacts" : result.code);
	return result.snapshot;
}

function retainedArtifactPayloadAbsent(pathname: string): boolean {
	try {
		return artifactTreePayloadAbsent(snapshotArtifactTree(pathname));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

function nextCleanupReceipt(
	target: RetiredTarget,
	pending: CleanupReceipt | undefined,
	recordArtifactAbsence = false,
	platform: NodeJS.Platform = process.platform,
): CleanupReceipt {
	const attempt = (pending?.attempt ?? 0) + 1;
	const directory = path.dirname(target.path);
	const operation = cleanupOperationName(target);
	const tombstoneAbsence = pending === undefined && target.artifactsAbsentAtAuthorization === true;
	const preservedAbsence = pending?.artifactsAbsentAtAuthorization === true || tombstoneAbsence;
	const persistedIdentity =
		pending?.expectedArtifactsIdentity ?? (pending === undefined ? target.expectedArtifactsIdentity : undefined);
	const persistedTree =
		pending?.expectedArtifactsTree ?? (pending === undefined ? target.expectedArtifactsTree : undefined);
	const expectedArtifactsIdentity = preservedAbsence
		? undefined
		: (persistedIdentity ?? artifactIdentityForCleanup(target, platform));
	const expectedArtifactsTree = preservedAbsence
		? undefined
		: (persistedTree ?? (expectedArtifactsIdentity ? snapshotArtifactTree(target.path.slice(0, -6)) : undefined));
	if (persistedIdentity && !persistedTree) throw new Error("durability_failed");
	if (pending?.expectedArtifactsIdentity && !expectedArtifactsTree) throw new Error("durability_failed");
	const artifactsAbsentAtAuthorization = preservedAbsence
		? (true as const)
		: pending === undefined && recordArtifactAbsence && !expectedArtifactsIdentity
			? (true as const)
			: undefined;
	if (artifactsAbsentAtAuthorization && (expectedArtifactsIdentity || expectedArtifactsTree))
		throw new Error("durability_failed");
	return {
		attempt,
		target,
		taskArtifactOwnerTranscriptDeleted: pending?.taskArtifactOwnerTranscriptDeleted,
		expectedArtifactsIdentity,
		expectedArtifactsTree,
		artifactsAbsentAtAuthorization,
		artifactsPayloadDurable: pending?.artifactsPayloadDurable,
		artifactsRemovedAttempt: pending?.artifactsRemovedAttempt,
		detachedArtifactsPath: pending?.detachedArtifactsPath,
		retainedArtifactsSuccessorPath: pending?.retainedArtifactsSuccessorPath,
		retainedArtifactsPlaceholderPath: pending?.retainedArtifactsPlaceholderPath,
		retainedArtifactsUnknownPath: pending?.retainedArtifactsUnknownPath,
		detachedTranscriptPath: pending?.detachedTranscriptPath,
		transcriptPayloadDurable: pending?.transcriptPayloadDurable,
		retainedTranscriptSuccessorPath: pending?.retainedTranscriptSuccessorPath,
		retainedTranscriptPlaceholderPath: pending?.retainedTranscriptPlaceholderPath,
		retainedTranscriptUnknownPath: pending?.retainedTranscriptUnknownPath,
		...(pending?.spillCleanup !== undefined ? { spillCleanup: pending.spillCleanup } : {}),
		plannedArtifactsPath: path.join(directory, `.gjc-delete-${operation}-artifacts-${attempt}`),
		plannedTranscriptPath: path.join(directory, `.gjc-delete-${operation}-transcript-${attempt}`),
	};
}

function requiresFreshCleanupPlan(pending: CleanupReceipt): boolean {
	return (
		(pending.detachedArtifactsPath !== undefined && pending.detachedArtifactsPath === pending.plannedArtifactsPath) ||
		(pending.detachedTranscriptPath !== undefined && pending.detachedTranscriptPath === pending.plannedTranscriptPath)
	);
}

/** Evidence-carrier for a verified `cleanup_pending` deletion, bound to the active plan. */
function cleanupPendingEvidence(
	retry: CleanupReceipt,
	active: CleanupReceipt,
	deletion: Extract<VerifiedSessionDeleteResult, { kind: "cleanup_pending" }>,
): CleanupReceipt {
	return {
		...retry,
		taskArtifactOwnerTranscriptDeleted:
			deletion.taskArtifactOwnerTranscriptDeleted ?? active.taskArtifactOwnerTranscriptDeleted,
		expectedArtifactsIdentity:
			deletion.phase === "artifacts" ? deletion.artifactsIdentity : active.expectedArtifactsIdentity,
		expectedArtifactsTree: deletion.phase === "artifacts" ? deletion.artifactsTree : active.expectedArtifactsTree,
		artifactsPayloadDurable:
			deletion.phase === "artifacts"
				? deletion.artifactsPayloadDurable
					? true
					: undefined
				: active.artifactsPayloadDurable,
		detachedArtifactsPath:
			deletion.phase === "artifacts" ? deletion.detachedArtifactsPath : active.detachedArtifactsPath,
		detachedTranscriptPath:
			deletion.phase === "transcript" ? deletion.detachedTranscriptPath : active.detachedTranscriptPath,
		transcriptPayloadDurable:
			deletion.phase === "transcript"
				? deletion.transcriptPayloadDurable
					? true
					: undefined
				: active.transcriptPayloadDurable,
		retainedArtifactsSuccessorPath:
			deletion.phase === "artifacts" ? deletion.retainedSuccessorPath : active.retainedArtifactsSuccessorPath,
		retainedArtifactsPlaceholderPath:
			deletion.phase === "artifacts" ? deletion.retainedPlaceholderPath : active.retainedArtifactsPlaceholderPath,
		retainedArtifactsUnknownPath:
			deletion.phase === "artifacts" ? deletion.retainedUnknownPath : active.retainedArtifactsUnknownPath,
		retainedTranscriptSuccessorPath:
			deletion.phase === "transcript" ? deletion.retainedSuccessorPath : active.retainedTranscriptSuccessorPath,
		retainedTranscriptPlaceholderPath:
			deletion.phase === "transcript" ? deletion.retainedPlaceholderPath : active.retainedTranscriptPlaceholderPath,
		retainedTranscriptUnknownPath:
			deletion.phase === "transcript" ? deletion.retainedUnknownPath : active.retainedTranscriptUnknownPath,
	};
}

async function continueDetachedArtifactCleanup(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	pendingEvidence: CleanupReceipt,
	fallbackDetachedTranscriptPath: string | undefined,
	lock: ManagedStorageLock,
	flow: ManagedVerifiedDeleteTestEvent["flow"],
	removal?: LegacyArtifactGcFence,
): Promise<{ deletion: VerifiedSessionDeleteResult; pendingEvidence: CleanupReceipt }> {
	const deletion = await deleteSessionVerifiedWithFence(
		flow,
		"artifact-finalization",
		lock,
		{
			sessionsRoot: scope.sessionsRoot,
			transcriptPath: target.path,
			sessionId: target.sessionId,
			cwd: target.cwd,
			transcriptIdentity: {
				...target.identity,
				nlink: fs.lstatSync(
					pendingEvidence.detachedTranscriptPath ?? fallbackDetachedTranscriptPath ?? target.path,
					{ bigint: true },
				).nlink,
			},
			transcriptParentIdentity: (() => {
				const parent = fs.lstatSync(path.dirname(target.path), { bigint: true });
				return { dev: canonicalDeviceId(parent.dev, managedScopePlatform(scope)), ino: parent.ino };
			})(),
			expectedArtifactsIdentity: pendingEvidence.expectedArtifactsIdentity,
			expectedArtifactsTree: pendingEvidence.expectedArtifactsTree,
			...(pendingEvidence.artifactsAbsentAtAuthorization ? { artifactsAbsentAtAuthorization: true as const } : {}),
			detachedArtifactsPath: pendingEvidence.detachedArtifactsPath,
			retainedArtifactsSuccessorPath: pendingEvidence.retainedArtifactsSuccessorPath,
			retainedArtifactsPlaceholderPath: pendingEvidence.retainedArtifactsPlaceholderPath,
			retainedArtifactsUnknownPath: pendingEvidence.retainedArtifactsUnknownPath,
			detachedTranscriptPath: pendingEvidence.detachedTranscriptPath ?? fallbackDetachedTranscriptPath,
			retainedTranscriptSuccessorPath: pendingEvidence.retainedTranscriptSuccessorPath,
			retainedTranscriptPlaceholderPath: pendingEvidence.retainedTranscriptPlaceholderPath,
			retainedTranscriptUnknownPath: pendingEvidence.retainedTranscriptUnknownPath,
			plannedArtifactsPath: pendingEvidence.plannedArtifactsPath,
			plannedTranscriptPath: pendingEvidence.plannedTranscriptPath,
			...(removal ? { legacyArtifactGcFence: removal } : {}),
		},
		scope,
		target,
		undefined,
		undefined,
		removal
			? managedGcPreparedArtifactEffectVerifier(
					scope,
					{ fence: removal },
					target.path,
					managedGcPendingArtifactNames(
						scope,
						[pendingEvidence],
						pendingEvidence.detachedArtifactsPath ? { path: pendingEvidence.detachedArtifactsPath } : undefined,
					),
					pendingEvidence.detachedArtifactsPath ?? pendingEvidence.plannedArtifactsPath,
				)
			: undefined,
	);
	if (deletion.kind === "cleanup_pending" && deletion.phase === "task_artifact_owner") {
		await persistManagedGcStorageOwnerDisposition(scope, target, deletion, lock, removal);
		const retry = nextCleanupReceipt(target, pendingEvidence, false, managedScopePlatform(scope));
		const pending = cleanupPendingEvidence(retry, pendingEvidence, deletion);
		await publishCleanupPending(scope, tombstone, pending, lock);
		return { deletion, pendingEvidence: pending };
	}
	if (deletion.kind === "cleanup_pending") {
		if (
			deletion.phase !== "artifacts" ||
			!isAuthorizedArtifactRoot(
				target,
				pendingEvidence.detachedArtifactsPath ?? pendingEvidence.plannedArtifactsPath,
				deletion.detachedArtifactsPath,
			)
		)
			throw new Error("durability_failed");
		const followup = nextCleanupReceipt(target, pendingEvidence, false, managedScopePlatform(scope));
		pendingEvidence = cleanupPendingEvidence(followup, pendingEvidence, deletion);
		await publishCleanupPending(scope, tombstone, pendingEvidence, lock);
	} else if (deletion.kind !== "artifacts_removed") {
		throw new Error("durability_failed");
	}
	return { deletion, pendingEvidence };
}

async function publishCleanupPending(
	scope: ManagedScope,
	tombstone: string,
	receipt: CleanupReceipt,
	lock: ManagedStorageLock,
	fresh = false,
): Promise<void> {
	try {
		await publishManagedTombstone(
			cleanupReceiptPath(tombstone, receipt.target, "pending", receipt.attempt),
			cleanupReceipt(scope, tombstone, receipt),
			lock.assertOwned,
		);
	} catch (error) {
		if ((error as Error).message !== "destination_conflict") throw error;
		if (fresh) throw new Error("source_changed");
	}
	const persisted = pendingCleanupReceipt(scope, tombstone, receipt.target);
	if (!persisted || persisted.attempt !== receipt.attempt) throw new Error("durability_failed");
	if (fresh && !deepSame(cleanupReceipt(scope, tombstone, persisted), cleanupReceipt(scope, tombstone, receipt)))
		throw new Error("source_changed");
}

async function persistManagedOwnerTranscriptDeletion(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	fallback: CleanupReceipt,
	lock: ManagedStorageLock,
	deletion: Extract<VerifiedSessionDeleteResult, { kind: "deleted" }>,
): Promise<void> {
	return persistManagedGcOwnerTranscriptDeletion({
		target,
		fallback,
		deletion,
		readLatest: () => {
			const latest = pendingCleanupReceipt(scope, tombstone, target);
			if (!latest) return undefined;
			return latest.artifactsRemovedAttempt === undefined && fallback.artifactsRemovedAttempt !== undefined
				? { ...latest, artifactsRemovedAttempt: fallback.artifactsRemovedAttempt }
				: latest;
		},
		nextReceipt: latest => nextCleanupReceipt(target, latest, false, managedScopePlatform(scope)),
		publishPending: receipt => publishCleanupPending(scope, tombstone, receipt, lock),
	});
}

async function cleanupCompleted(scope: ManagedScope, tombstone: string, target: RetiredTarget): Promise<boolean> {
	try {
		const ownerReceipt = target.taskArtifactOwnerDeletionEvidence
			? await readManagedGcSessionRetirementReceipt(scope, target.path, false)
			: undefined;
		if (
			target.taskArtifactOwnerDeletionEvidence &&
			(ownerReceipt?.state !== "owner_retired" ||
				!sameDeletionEvidence(
					ownerReceipt.taskArtifactOwnerDeletionEvidence,
					target.taskArtifactOwnerDeletionEvidence,
				))
		)
			return false;
		const value: unknown = JSON.parse(
			captureManagedFileNoFollow(existingCleanupReceiptPath(tombstone, target, "completed", 1)).bytes.toString(
				"utf8",
			),
		);
		return cleanupCompletedRecordMatches(scope, tombstone, target, ownerReceipt, value);
	} catch (error) {
		if (isOwnerBoundaryFailure(error) || isManagedGcJournalCapacityError(error)) throw error;
		return false;
	}
}

function cleanupCompletedRecordMatches(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	ownerReceipt: ManagedGcSessionRetirementReceipt | undefined,
	value: unknown,
): boolean {
	if (
		target.taskArtifactOwnerDeletionEvidence &&
		(ownerReceipt?.state !== "owner_retired" ||
			!sameDeletionEvidence(
				ownerReceipt.taskArtifactOwnerDeletionEvidence,
				target.taskArtifactOwnerDeletionEvidence,
			))
	)
		return false;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const recorded = record.target as Record<string, unknown> | undefined;
	const identity = recorded?.identity as Record<string, unknown> | undefined;
	const baseKeys = ownerReceipt
		? [
				"schemaVersion",
				"state",
				"scope",
				"tombstone",
				"attempt",
				"target",
				"taskArtifactOwnerDeletionEvidence",
				"taskArtifactOwnerRetirementOutcome",
				"taskArtifactOwnerRetired",
				"taskArtifactOwnerTranscriptDeleted",
			]
		: ["schemaVersion", "state", "scope", "tombstone", "attempt", "target"];
	const expectedKeys = target.spillCleanup ? [...baseKeys, "spillCleanup"] : baseKeys;
	if (Object.keys(record).length !== expectedKeys.length || !expectedKeys.every(key => key in record)) return false;
	if (target.spillCleanup) {
		const completion = record.spillCleanup as Record<string, unknown> | undefined;
		if (
			!completion ||
			typeof completion !== "object" ||
			Array.isArray(completion) ||
			Object.keys(completion).length !== 2 ||
			!Object.hasOwn(completion, "schemaVersion") ||
			!Object.hasOwn(completion, "bindingDigest") ||
			completion.schemaVersion !== 1 ||
			completion.bindingDigest !== managedSpillJournalDigest(target.spillCleanup)
		)
			return false;
	}
	if (ownerReceipt) {
		const pending = pendingCleanupReceipt(scope, tombstone, target);
		if (record.taskArtifactOwnerTranscriptDeleted !== true || !pending?.taskArtifactOwnerTranscriptDeleted)
			return false;
		const context = taskArtifactOwnerStorageContextForScope(scope);
		const persistedEvidence = parseTaskArtifactOwnerDeletionEvidence(record.taskArtifactOwnerDeletionEvidence);
		const outcome = parseTaskArtifactOwnerRetirementOutcome(
			context,
			persistedEvidence,
			record.taskArtifactOwnerRetirementOutcome,
		);
		const ownerEvidence = ownerReceipt.taskArtifactOwnerDeletionEvidence;
		const ownerOutcome = ownerReceipt.taskArtifactOwnerRetirementOutcome;
		const reconciled =
			sameDeletionEvidence(persistedEvidence, ownerEvidence) && sameRetirementOutcome(outcome, ownerOutcome);
		if (reconciled) {
			if (record.taskArtifactOwnerRetired !== true || outcome.kind !== "completed") return false;
		} else {
			const platform = managedScopePlatform(scope);
			if (
				record.taskArtifactOwnerRetired !== true ||
				outcome.kind !== "completed" ||
				platform !== "win32" ||
				ownerEvidence.volumeGuid === undefined ||
				target.persistedDev === undefined ||
				target.persistedDev === target.identity.dev ||
				target.volumeGuid !== ownerEvidence.volumeGuid
			)
				return false;
			try {
				const reboundEvidence = rebindTaskArtifactOwnerDeletionEvidence(
					persistedEvidence,
					canonicalPersistedDeviceId(target.persistedDev, platform),
					canonicalPersistedDeviceId(target.identity.dev, platform),
					platform,
					ownerEvidence.volumeGuid,
				);
				const reboundOutcome = { ...outcome, evidence: reboundEvidence };
				if (
					!sameDeletionEvidence(reboundEvidence, ownerEvidence) ||
					!sameRetirementOutcome(reboundOutcome, ownerOutcome)
				)
					return false;
			} catch {
				return false;
			}
		}
	}
	return (
		record.schemaVersion === 1 &&
		record.state === "cleanup_completed" &&
		record.scope === scopeDigest(scope.platform, scope.canonicalCwd) &&
		record.tombstone === tombstone &&
		record.attempt === 1 &&
		recorded?.path === target.path &&
		recorded.sessionId === target.sessionId &&
		recorded.cwd === target.cwd &&
		targetDeviceIdMatches(identity?.dev, target, managedScopePlatform(scope)) &&
		identity?.ino === String(target.identity.ino) &&
		identity?.size === target.identity.size &&
		identity?.mtimeNs === String(target.identity.mtimeNs) &&
		identity?.sha256 === target.identity.sha256
	);
}

type CleanupCompletionResult = { readonly completed: true } | { readonly completed: false; readonly message: string };

export function reconcileSpillJournalTargetDevices(
	journal: SessionDerivedSpillJournal,
	target: {
		readonly persistedDev?: bigint;
		readonly identity: { readonly dev: bigint };
	},
	platform: NodeJS.Platform,
): SessionDerivedSpillJournal {
	// Pre-upgrade journals can retain legacy signed or sign-extended Windows
	// device encodings even when the volume serial itself did not change.
	let persisted: bigint | undefined;
	let live: bigint | undefined;
	if (target.persistedDev !== undefined) {
		try {
			persisted = canonicalPersistedDeviceId(target.persistedDev, platform);
			live = canonicalPersistedDeviceId(target.identity.dev, platform);
		} catch {
			persisted = undefined;
			live = undefined;
		}
	}
	const rebind = (value: bigint): bigint => {
		let canonical: bigint;
		try {
			canonical = canonicalPersistedDeviceId(value, platform);
		} catch {
			return value;
		}
		return persisted !== undefined && live !== undefined && persisted !== live && canonical === persisted
			? live
			: canonical;
	};
	return {
		...journal,
		targetIdentity: { ...journal.targetIdentity, dev: rebind(journal.targetIdentity.dev) },
		parentIdentity: { ...journal.parentIdentity, dev: rebind(journal.parentIdentity.dev) },
		spillFiles: journal.spillFiles.map(spill => ({
			...spill,
			identity: { ...spill.identity, dev: rebind(spill.identity.dev) },
		})),
	};
}

async function publishCleanupCompleted(
	scope: ManagedScope,
	tombstone: string,
	target: RetiredTarget,
	lock: ManagedStorageLock,
): Promise<CleanupCompletionResult> {
	const ownerReceipt = target.taskArtifactOwnerDeletionEvidence
		? await readManagedGcSessionRetirementReceipt(scope, target.path, false)
		: undefined;
	if (
		target.taskArtifactOwnerDeletionEvidence &&
		(ownerReceipt?.state !== "owner_retired" ||
			!sameDeletionEvidence(
				ownerReceipt.taskArtifactOwnerDeletionEvidence,
				target.taskArtifactOwnerDeletionEvidence,
			))
	)
		throw new Error("durability_failed");
	const pending = pendingCleanupReceipt(scope, tombstone, target);
	const ownerOutcome = ownerReceipt?.taskArtifactOwnerRetirementOutcome;
	if (ownerReceipt && (ownerOutcome?.kind !== "completed" || !pending?.taskArtifactOwnerTranscriptDeleted))
		throw new Error("durability_failed");
	const anchoredOwnerEvidence =
		ownerReceipt && ownerOutcome?.kind === "completed"
			? anchorCleanupReceiptTaskArtifactOwnerEvidence(
					ownerReceipt.taskArtifactOwnerDeletionEvidence,
					target,
					managedScopePlatform(scope),
				)
			: undefined;
	const anchoredOwnerOutcome =
		anchoredOwnerEvidence && ownerOutcome?.kind === "completed"
			? { ...ownerOutcome, evidence: anchoredOwnerEvidence }
			: undefined;
	let spillCompletion: { readonly schemaVersion: 1; readonly bindingDigest: string } | undefined;
	if (target.spillCleanup) {
		if (!pending) throw new Error("durability_failed");
		const spillJournal = reconcileSpillJournalTargetDevices(target.spillCleanup, target, managedScopePlatform(scope));
		const cleanup = await cleanupManagedSpillJournal(target.path, spillJournal, pending.spillCleanup);
		if (cleanup.kind === "pending") {
			const evidence = managedSpillCleanupEvidence(cleanup);
			if (pending.spillCleanup === undefined || !deepSame(pending.spillCleanup, evidence)) {
				const artifactsRemovedAttempt =
					pending.artifactsRemovedAttempt ??
					(cleanupArtifactsRemoved(scope, tombstone, target, pending.attempt) ? pending.attempt : undefined);
				// Keep any exact detach observed after a crash bound to the new
				// attempt before rotating the planned quarantine names.
				const retry = nextCleanupReceipt(
					target,
					probePlannedCleanupDetach(tombstone, target, pending, managedScopePlatform(scope)),
					false,
					managedScopePlatform(scope),
				);
				await publishCleanupPending(
					scope,
					tombstone,
					{
						...retry,
						...(artifactsRemovedAttempt !== undefined ? { artifactsRemovedAttempt } : {}),
						spillCleanup: evidence,
					},
					lock,
				);
			}
			return { completed: false, message: cleanup.error.message };
		}
		spillCompletion = {
			schemaVersion: 1,
			bindingDigest: managedSpillJournalDigest(target.spillCleanup),
		};
	}
	try {
		await publishManagedTombstone(
			cleanupReceiptPath(tombstone, target, "completed", 1),
			{
				schemaVersion: 1,
				state: "cleanup_completed",
				scope: scopeDigest(scope.platform, scope.canonicalCwd),
				tombstone,
				attempt: 1,
				target: {
					path: target.path,
					sessionId: target.sessionId,
					cwd: target.cwd,
					identity: anchorCleanupReceiptIdentity(target.identity, target),
				},
				...(anchoredOwnerEvidence && anchoredOwnerOutcome
					? {
							taskArtifactOwnerDeletionEvidence: anchoredOwnerEvidence,
							taskArtifactOwnerRetirementOutcome: anchoredOwnerOutcome,
							taskArtifactOwnerRetired: true,
							taskArtifactOwnerTranscriptDeleted: true,
						}
					: {}),
				...(spillCompletion ? { spillCleanup: spillCompletion } : {}),
			},
			lock.assertOwned,
		);
	} catch (error) {
		if ((error as Error).message !== "destination_conflict") throw error;
	}
	if (!(await cleanupCompleted(scope, tombstone, target))) throw new Error("durability_failed");
	return { completed: true };
}

function tombstonePathContaining(scope: ManagedScope, candidate: ManagedCandidate): string | undefined {
	const directory = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
	try {
		for (const name of fs.readdirSync(directory)) {
			const pathname = path.join(directory, name);
			if (retiredTargets(scope, pathname)?.some(target => sameCandidate(target, candidate))) return pathname;
		}
	} catch (error) {
		if (isOwnerBoundaryFailure(error) || (error as Error).message === "durability_failed") throw error;
		return undefined;
	}
	return undefined;
}

function isRetired(scope: ManagedScope, candidate: ManagedCandidate): boolean {
	return isRetiredIn(retiredTargetKeys(scope), candidate);
}

function artifactManifestFromSnapshot(snapshot: NativeDirectoryTreeSnapshot): readonly ArtifactManifestEntry[] {
	return snapshot.entries
		.map(entry => {
			if (entry.kind === "directory") return { kind: "directory" as const, path: entry.relativePath };
			const size = Number(entry.size);
			if (
				entry.kind !== "file" ||
				!Number.isSafeInteger(size) ||
				size < 0 ||
				typeof entry.sha256 !== "string" ||
				!/^[a-f0-9]{64}$/.test(entry.sha256)
			)
				throw new Error("unsafe_artifacts");
			return { kind: "file" as const, path: entry.relativePath, size, sha256: entry.sha256 };
		})
		.sort((left, right) => left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind));
}

function manifestMatches(
	transcriptPath: string,
	manifest: readonly ArtifactManifestEntry[],
	rootOverride?: string,
): boolean {
	try {
		const actual = artifactManifest(transcriptPath, rootOverride);
		return (
			actual.length === manifest.length &&
			actual.every((entry, index) => {
				const expected = manifest[index];
				return entry.kind === "directory"
					? expected?.kind === "directory" && entry.path === expected.path
					: expected?.kind === "file" &&
							entry.path === expected.path &&
							entry.sha256 === expected.sha256 &&
							entry.size === expected.size;
			})
		);
	} catch {
		return false;
	}
}

function planArtifactRootForMigration(sourceTranscript: string, operation: string): DetachedArtifactRoot | undefined {
	const originalPath = sourceTranscript.slice(0, -6);
	let stat: fs.BigIntStats;
	try {
		stat = fs.lstatSync(originalPath, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_artifacts");
	const tree = snapshotArtifactTree(originalPath);
	const root = tree.entries.find(entry => entry.relativePath === "" && entry.kind === "directory");
	if (!root) throw new Error("unsafe_artifacts");
	const parent = fs.lstatSync(path.dirname(originalPath), { bigint: true });
	return {
		originalPath,
		detachedPath: path.join(path.dirname(originalPath), `.gjc-migrate-${operation}-artifacts`),
		identity: {
			dev: stat.dev,
			ino: stat.ino,
			size: process.platform === "win32" ? BigInt(root.size) : stat.size,
			mtimeNs: process.platform === "win32" ? BigInt(root.mtimeNs) : stat.mtimeNs,
			parentDev: parent.dev,
			parentIno: parent.ino,
		},
		tree,
	};
}

function sameDirectoryObject(leftPath: string, rightPath: string): boolean {
	try {
		const left = fs.lstatSync(leftPath, { bigint: true });
		const right = fs.lstatSync(rightPath, { bigint: true });
		return (
			left.isDirectory() &&
			right.isDirectory() &&
			!left.isSymbolicLink() &&
			!right.isSymbolicLink() &&
			left.dev === right.dev &&
			left.ino === right.ino
		);
	} catch {
		return false;
	}
}

export function matchesMigrationArtifactRoot(
	pathname: string,
	identity: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint },
	expectedTree: NativeDirectoryTreeSnapshot,
	platform: NodeJS.Platform = process.platform,
): boolean {
	try {
		const stat = fs.lstatSync(pathname, { bigint: true });
		if (
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			canonicalPersistedDeviceId(stat.dev, platform) !== canonicalPersistedDeviceId(identity.dev, platform) ||
			stat.ino !== identity.ino
		)
			return false;
		const observed = nativeScope().snapshotDirectoryTree(pathname);
		const expectedRoot = expectedTree.entries.find(entry => entry.relativePath === "" && entry.kind === "directory");
		const observedRoot = observed.snapshot?.entries.find(
			entry => entry.relativePath === "" && entry.kind === "directory",
		);
		if (
			!observed.ok ||
			!observed.snapshot ||
			!expectedRoot ||
			!observedRoot ||
			(platform === "win32" &&
				(canonicalPersistedDeviceId(BigInt(observedRoot.dev), platform) !==
					canonicalPersistedDeviceId(identity.dev, platform) ||
					observedRoot.ino !== identity.ino.toString() ||
					BigInt(observedRoot.size) !== identity.size ||
					BigInt(observedRoot.mtimeNs) !== identity.mtimeNs)) ||
			(platform !== "win32" && (stat.size !== identity.size || stat.mtimeNs !== identity.mtimeNs))
		)
			return false;
		return sameArtifactTree(expectedTree, observed.snapshot, { platform, phase: "migration" });
	} catch {
		return false;
	}
}

function matchesDetachedArtifactRoot(pathname: string, plan: DetachedArtifactRoot): boolean {
	return (
		matchesMigrationArtifactRoot(pathname, plan.identity, plan.tree) &&
		sameDirectoryObject(path.dirname(pathname), path.dirname(plan.detachedPath))
	);
}

export function detachArtifactRootForMigration(
	plan: DetachedArtifactRoot,
	platform: NodeJS.Platform = process.platform,
):
	| { detached: DetachedArtifactRoot; detachOutcome: "clean" }
	| { detached: DetachedArtifactRoot; detachOutcome: "cleanup_pending"; cleanup: SourceArtifactCleanup } {
	const result = nativeScope().exactUnlink(plan.originalPath, {
		...plan.identity,
		directory: true,
		detachOnly: true,
		quarantineName: path.basename(plan.detachedPath),
	});
	const cleanSuccess =
		result.ok && !result.retainedSuccessorPath && !result.retainedPlaceholderPath && !result.retainedUnknownPath;
	const cleanupPending =
		!result.ok &&
		result.code === "cleanup_pending" &&
		!!result.detachedPath &&
		!!result.retainedPlaceholderPath &&
		!result.retainedSuccessorPath &&
		!result.retainedUnknownPath;
	if (
		(!cleanSuccess && !cleanupPending) ||
		!result.detachedPath ||
		!matchesDetachedArtifactRoot(result.detachedPath, plan)
	)
		throw new Error("durability_failed");

	const detachedPath =
		process.platform === "win32" ? fs.realpathSync.native(result.detachedPath) : result.detachedPath;
	if (!matchesDetachedArtifactRoot(detachedPath, plan)) throw new Error("durability_failed");
	const detached = { ...plan, detachedPath };
	if (!cleanupPending) return { detached, detachOutcome: "clean" };
	const placeholder = result.retainedPlaceholderPath!;
	const stat = fs.lstatSync(placeholder, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink() || path.dirname(placeholder) !== path.dirname(plan.originalPath))
		throw new Error("durability_failed");
	const snapshot = nativeScope().snapshotEmptyDirectory(placeholder);
	if (!snapshot.ok || !snapshot.snapshot) throw new Error("durability_failed");
	// Windows directory size/mtime authority is the native tree root, never Bun's
	// zero-valued directory lstat. Capturing Bun values here would guarantee a
	// mismatch against the native-authoritative check below.
	const placeholderRoot = snapshot.snapshot.entries.find(
		entry => entry.relativePath === "" && entry.kind === "directory",
	);
	if (!placeholderRoot) throw new Error("durability_failed");
	const parent = fs.lstatSync(path.dirname(placeholder), { bigint: true });
	const cleanup: SourceArtifactCleanup = {
		state: "cleanup_pending",
		role: "exchange_placeholder",
		retainedPath: placeholder,
		identity: {
			dev: stat.dev,
			ino: stat.ino,
			size: platform === "win32" ? BigInt(placeholderRoot.size) : stat.size,
			mtimeNs: platform === "win32" ? BigInt(placeholderRoot.mtimeNs) : stat.mtimeNs,
			parentDev: parent.dev,
			parentIno: parent.ino,
		},
		tree: snapshot.snapshot,
	};
	if (!cleanupAuthorityMatches(cleanup, path.dirname(plan.originalPath), platform))
		throw new Error("durability_failed");
	return { detached, detachOutcome: "cleanup_pending", cleanup };
}

interface MigrationReceiptRebinding {
	readonly persistedDev: bigint;
	readonly liveDev: bigint;
}

interface ResolvedMigrationReceipt {
	readonly path: string;
	readonly rebinding?: MigrationReceiptRebinding;
	readonly unresolvedSerialRebind?: MigrationReceiptRebinding;
}

interface MigrationReceiptSourceRecord {
	readonly schemaVersion: unknown;
	readonly state: unknown;
	readonly policy: unknown;
	readonly scope: unknown;
	readonly sourceVolumeGuid?: unknown;
	readonly sourceArtifactQuarantine?: { readonly detachedPath?: unknown };
	readonly source: {
		readonly path?: unknown;
		readonly sessionId?: unknown;
		readonly sha256?: unknown;
		readonly identity?: {
			readonly dev?: unknown;
			readonly ino?: unknown;
			readonly size?: unknown;
			readonly mtimeNs?: unknown;
		};
	};
}

function parseMigrationReceiptSource(pathname: string): MigrationReceiptSourceRecord | undefined {
	try {
		const value: unknown = JSON.parse(captureManagedFileNoFollow(pathname).bytes.toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const record = value as Record<string, unknown>;
		const source = record.source;
		if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
		return record as unknown as MigrationReceiptSourceRecord;
	} catch {
		return undefined;
	}
}

function matchesMigrationReceiptSourceExceptDevice(
	scope: ManagedScope,
	source: ManagedCandidate,
	record: MigrationReceiptSourceRecord,
): boolean {
	const recorded = record.source.identity;
	return (
		record.schemaVersion === 2 &&
		record.policy === "copy-retain" &&
		record.scope === scopeDigest(scope.platform, scope.canonicalCwd) &&
		(record.state === "prepared" || record.state === "artifact_detached") &&
		record.source.path === source.path &&
		record.source.sessionId === source.sessionId &&
		record.source.sha256 === source.identity.sha256 &&
		typeof recorded?.ino === "string" &&
		recorded.ino === String(source.identity.ino) &&
		recorded.size === source.identity.size &&
		typeof recorded.mtimeNs === "string" &&
		recorded.mtimeNs === String(source.identity.mtimeNs)
	);
}

function canonicalMigrationReceiptDevice(value: unknown, platform: NodeJS.Platform): bigint | undefined {
	if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)$/u.test(value)) return undefined;
	try {
		return canonicalPersistedDeviceId(BigInt(value), platform);
	} catch {
		return undefined;
	}
}

type WindowsSerialRebindingVerification = "verified" | "unverified_cold_start" | "refused";

function verifyWindowsSerialRebinding(
	scope: ManagedScope,
	source: ManagedCandidate,
	persistedDev: bigint,
	platform: NodeJS.Platform,
	persistedVolumeGuid?: string,
): WindowsSerialRebindingVerification {
	if (platform !== "win32") return "refused";
	const scopeIdentity = managedDirectoryIdentities.get(scope);
	if (scopeIdentity?.volumeGuid === undefined) return "refused";
	const liveDev = canonicalPersistedDeviceId(source.identity.dev, platform);
	if (canonicalPersistedDeviceId(scopeIdentity.dev, platform) !== liveDev) return "refused";
	const transcriptVolumeGuid = windowsVolumeGuidForDirectory(
		path.dirname(source.path),
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
	);
	if (transcriptVolumeGuid !== scopeIdentity.volumeGuid) return "refused";
	if (persistedVolumeGuid !== undefined)
		return persistedVolumeGuid === scopeIdentity.volumeGuid ? "verified" : "refused";
	return verifiedWindowsSerialTransition(
		scope,
		platform,
		scopeIdentity.volumeGuid,
		canonicalPersistedDeviceId(persistedDev, platform).toString(),
		liveDev.toString(),
	)
		? "verified"
		: "unverified_cold_start";
}

function parseMigrationReceiptVolumeGuid(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = windowsVolumeGuidFromCanonicalPath(value);
	return normalized !== undefined && normalized.length === value.length ? normalized : undefined;
}

function discoverReboundMigrationReceipt(
	scope: ManagedScope,
	source: ManagedCandidate,
	platform: NodeJS.Platform,
): ResolvedMigrationReceipt | undefined {
	const directory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;
		throw new Error("durability_failed", { cause: error });
	}
	const matches: Array<{
		pathname: string;
		state: "prepared" | "detached";
		persistedDev: bigint;
		persistedVolumeGuid?: string;
	}> = [];
	for (const name of names) {
		const nameMatch = /^[a-f0-9]{64}\.(prepared|detached)\.json$/u.exec(name);
		if (!nameMatch) continue;
		const pathname = path.join(directory, name);
		const record = parseMigrationReceiptSource(pathname);
		const expectedState = nameMatch[1] === "detached" ? "artifact_detached" : "prepared";
		if (!record || record.state !== expectedState) continue;
		if (!matchesMigrationReceiptSourceExceptDevice(scope, source, record)) continue;
		const persistedDev = canonicalMigrationReceiptDevice(record.source.identity?.dev, platform);
		if (persistedDev === undefined) continue;
		if (persistedDev === canonicalPersistedDeviceId(source.identity.dev, platform)) continue;
		const persistedVolumeGuid =
			record.sourceVolumeGuid === undefined ? undefined : parseMigrationReceiptVolumeGuid(record.sourceVolumeGuid);
		if (record.sourceVolumeGuid !== undefined && persistedVolumeGuid === undefined)
			throw new Error("durability_failed");
		matches.push({
			pathname,
			state: nameMatch[1] as "prepared" | "detached",
			persistedDev,
			...(persistedVolumeGuid === undefined ? {} : { persistedVolumeGuid }),
		});
	}
	if (matches.length === 0) return undefined;
	const persistedDevices = new Set(matches.map(match => match.persistedDev.toString()));
	if (persistedDevices.size !== 1) throw new Error("durability_failed");
	const persistedVolumeGuids = new Set(matches.map(match => match.persistedVolumeGuid ?? ""));
	if (persistedVolumeGuids.size !== 1) throw new Error("durability_failed");
	const persistedDev = matches[0]!.persistedDev;
	const verification = verifyWindowsSerialRebinding(
		scope,
		source,
		persistedDev,
		platform,
		matches[0]!.persistedVolumeGuid,
	);
	if (verification === "refused") throw new Error("durability_failed");
	const preferred =
		matches.find(match => match.state === "detached") ?? matches.find(match => match.state === "prepared");
	if (!preferred) throw new Error("durability_failed");
	const rebinding = {
		persistedDev,
		liveDev: canonicalPersistedDeviceId(source.identity.dev, platform),
	};
	return {
		path: preferred.pathname,
		...(verification === "verified" ? { rebinding } : { unresolvedSerialRebind: rebinding }),
	};
}

function candidateOperationHashes(
	scope: ManagedScope,
	source: ManagedCandidate,
	platform: NodeJS.Platform,
): readonly string[] {
	const hashes = new Set<string>();
	const addForDev = (dev: bigint): void => {
		const candidate: ManagedCandidate = { ...source, identity: { ...source.identity, dev } };
		const receipt = receiptPathFor(scope, candidate, "detached");
		hashes.add(path.basename(receipt, ".detached.json"));
		const legacy = legacyStableOperationName(candidate);
		if (legacy !== undefined) hashes.add(legacy);
	};
	addForDev(source.identity.dev);
	const legacy = legacyStableOperationName(source);
	if (legacy !== undefined) hashes.add(legacy);
	const liveDev = canonicalPersistedDeviceId(source.identity.dev, platform);
	const transitions = verifiedWindowsSerialRenumberingsForScope(scope);
	const reachable = new Set<bigint>([liveDev]);
	const pending = [liveDev];
	while (pending.length > 0) {
		const current = pending.shift()!;
		for (const transition of transitions) {
			if (canonicalPersistedDeviceId(transition.currentDev, platform) !== current) continue;
			const previous = canonicalPersistedDeviceId(transition.previousDev, platform);
			if (reachable.has(previous)) continue;
			reachable.add(previous);
			addForDev(previous);
			pending.push(previous);
		}
	}
	return [...hashes];
}

function hasUnaccountedDetachedMigrationRoot(
	scope: ManagedScope,
	source: ManagedCandidate,
	platform: NodeJS.Platform,
): boolean {
	const candidateHashes = new Set(candidateOperationHashes(scope, source, platform));
	const stagedHashes = new Set<string>();
	const receiptsDirectory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	try {
		for (const name of fs.readdirSync(receiptsDirectory)) {
			const match = /^([a-f0-9]{64})\.(?:prepared|detached|published)\.json$/u.exec(name);
			if (match) stagedHashes.add(match[1]!);
		}
	} catch {
		/* an unreadable receipts directory is handled by the receipt lookup */
	}
	try {
		return fs.readdirSync(path.dirname(source.path), { withFileTypes: true }).some(entry => {
			if (!entry.isDirectory()) return false;
			const match = /^\.gjc-migrate-([a-f0-9]{64})-artifacts$/u.exec(entry.name);
			if (match === null) return false;
			return candidateHashes.has(match[1]!) || !stagedHashes.has(match[1]!);
		});
	} catch {
		return false;
	}
}

function resolveMigrationReceipt(scope: ManagedScope, source: ManagedCandidate): ResolvedMigrationReceipt | undefined {
	const candidates = [receiptPathFor(scope, source, "detached"), receiptPathFor(scope, source, "prepared")];
	const legacyOperation = legacyStableOperationName(source);
	if (legacyOperation !== undefined)
		candidates.push(
			receiptPathFor(scope, source, "detached", legacyOperation),
			receiptPathFor(scope, source, "prepared", legacyOperation),
		);
	const existing = candidates.find(candidate => fs.existsSync(candidate));
	if (existing) return { path: existing };
	const platform = managedScopePlatform(scope);
	const discovered = discoverReboundMigrationReceipt(scope, source, platform);
	if (discovered) return discovered;
	if (hasUnaccountedDetachedMigrationRoot(scope, source, platform)) throw new Error("durability_failed");
	return undefined;
}

function reconcileReboundDevice(
	value: bigint,
	rebinding: MigrationReceiptRebinding | undefined,
	platform: NodeJS.Platform,
): bigint {
	if (rebinding === undefined) return value;
	return canonicalPersistedDeviceId(value, platform) === rebinding.persistedDev ? rebinding.liveDev : value;
}

function reconcileReboundTreeDevices(
	tree: NativeDirectoryTreeSnapshot,
	rebinding: MigrationReceiptRebinding | undefined,
	platform: NodeJS.Platform,
): NativeDirectoryTreeSnapshot {
	if (rebinding === undefined) return tree;
	return rebindArtifactTreeDevices(tree, rebinding.persistedDev, rebinding.liveDev, platform);
}

function retireSupersededMigrationReceipts(
	scope: ManagedScope,
	source: ManagedCandidate,
	lock: ManagedStorageLock,
	settledDetachedPath?: string,
): void {
	const receiptsDirectory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let names: string[];
	try {
		names = fs.readdirSync(receiptsDirectory);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return;
		throw error;
	}
	let fsyncPath: string | undefined;
	for (const name of names) {
		if (!/^[a-f0-9]{64}\.(prepared|detached|published)\.json$/u.test(name)) continue;
		const pathname = path.join(receiptsDirectory, name);
		const record = parseMigrationReceiptSource(pathname);
		if (
			!record ||
			record.source.path !== source.path ||
			record.source.sessionId !== source.sessionId ||
			record.source.sha256 !== source.identity.sha256
		)
			continue;
		const detachedPath = record.sourceArtifactQuarantine?.detachedPath;
		if (typeof detachedPath === "string" && detachedPath !== settledDetachedPath && fs.existsSync(detachedPath))
			continue;
		lock.assertOwned();
		try {
			fs.unlinkSync(pathname);
			fsyncPath ??= pathname;
		} catch (error) {
			if (!hasFsCode(error, "ENOENT")) throw error;
		}
	}
	if (fsyncPath !== undefined) fsyncManagedParent(fsyncPath);
}

export function restorePreparedArtifactRoot(
	scope: ManagedScope,
	source: ManagedCandidate,
	lock?: ManagedStorageLock,
	options?: { readonly deferUnverifiedWindowsSerialRebind?: boolean },
): ManagedOpenRecovery | undefined {
	const resolved = resolveMigrationReceipt(scope, source);
	if (!resolved) return undefined;
	if (resolved.unresolvedSerialRebind) {
		if (!options?.deferUnverifiedWindowsSerialRebind) throw new Error("durability_failed");
		return {
			code: "unverified_windows_serial_rebind",
			receiptPath: resolved.path,
			message:
				"The legacy artifact migration receipt could not be rebound after a Windows volume-serial change; the transcript opened without restoring the quarantined artifacts, which remain unresolved with the receipt for recovery.",
		};
	}
	const receipt = resolved.path;
	const platform = managedScopePlatform(scope);
	const rebinding = resolved.rebinding;
	let record: {
		sourceArtifactQuarantine?: {
			path?: unknown;
			detachedPath?: unknown;
			identity?: Record<string, unknown>;
			tree?: unknown;
			role?: unknown;
		};
		sourceArtifactCleanup?: {
			state?: unknown;
			role?: unknown;
			retainedPath?: unknown;
			identity?: Record<string, unknown>;
			tree?: unknown;
		};
		detachOutcome?: unknown;
	};
	try {
		record = JSON.parse(captureManagedFileNoFollow(receipt).bytes.toString("utf8")) as typeof record;
	} catch {
		if (!fs.existsSync(receipt)) return;
		throw new Error("durability_failed");
	}
	const quarantine = record.sourceArtifactQuarantine;
	if (!quarantine) {
		if (lock) retireSupersededMigrationReceipts(scope, source, lock);
		return;
	}
	const identity = quarantine.identity;
	if (
		quarantine.path !== source.path.slice(0, -6) ||
		typeof quarantine.detachedPath !== "string" ||
		path.dirname(quarantine.detachedPath) !== path.dirname(source.path) ||
		!path.basename(quarantine.detachedPath).startsWith(".gjc-migrate-") ||
		!artifactTreeSnapshot(quarantine.tree) ||
		!identity ||
		typeof identity.dev !== "string" ||
		typeof identity.ino !== "string" ||
		typeof identity.size !== "string" ||
		typeof identity.mtimeNs !== "string" ||
		typeof identity.parentDev !== "string" ||
		typeof identity.parentIno !== "string"
	)
		throw new Error("durability_failed");
	const artifactIdentity = {
		dev: reconcileReboundDevice(BigInt(identity.dev), rebinding, platform),
		ino: BigInt(identity.ino),
		size: BigInt(identity.size),
		mtimeNs: BigInt(identity.mtimeNs),
		parentDev: reconcileReboundDevice(BigInt(identity.parentDev), rebinding, platform),
		parentIno: BigInt(identity.parentIno),
	};
	const expectedTree = reconcileReboundTreeDevices(artifactTreeSnapshot(quarantine.tree)!, rebinding, platform);
	const assertPreparedTree = (pathname: string): void => {
		if (
			!matchesMigrationArtifactRoot(
				pathname,
				{
					...artifactIdentity,
				},
				expectedTree,
				platform,
			)
		)
			throw new Error("durability_failed");
	};
	if (receipt.endsWith(".detached.json")) {
		if (quarantine.role !== "detached_artifact_root") throw new Error("durability_failed");
		if (record.detachOutcome === "clean") {
			if (record.sourceArtifactCleanup !== undefined) throw new Error("durability_failed");
			const originalExists = fs.existsSync(quarantine.path);
			const detachedExists = fs.existsSync(quarantine.detachedPath);
			if (originalExists) {
				if (detachedExists) throw new Error("durability_failed");
				assertPreparedTree(quarantine.path);
				if (lock) {
					fsyncManagedParent(quarantine.path);
					retireSupersededMigrationReceipts(scope, source, lock);
				}
				return;
			}
		} else if (record.detachOutcome === "cleanup_pending") {
			const cleanup = record.sourceArtifactCleanup;
			if (!cleanup) throw new Error("durability_failed");
			const cleanupIdentity = cleanup.identity;
			const rawCleanupTree = artifactTreeSnapshot(cleanup.tree);
			const cleanupTree = rawCleanupTree
				? reconcileReboundTreeDevices(rawCleanupTree, rebinding, platform)
				: undefined;
			if (
				cleanup.state !== "cleanup_pending" ||
				cleanup.role !== "exchange_placeholder" ||
				typeof cleanup.retainedPath !== "string" ||
				!cleanupIdentity ||
				typeof cleanupIdentity.dev !== "string" ||
				typeof cleanupIdentity.ino !== "string" ||
				typeof cleanupIdentity.size !== "string" ||
				typeof cleanupIdentity.mtimeNs !== "string" ||
				typeof cleanupIdentity.parentDev !== "string" ||
				typeof cleanupIdentity.parentIno !== "string" ||
				!cleanupTree ||
				!cleanupAuthorityMatches(
					{
						state: "cleanup_pending",
						role: "exchange_placeholder",
						retainedPath: cleanup.retainedPath,
						identity: {
							dev: reconcileReboundDevice(BigInt(cleanupIdentity.dev), rebinding, platform),
							ino: BigInt(cleanupIdentity.ino),
							size: BigInt(cleanupIdentity.size),
							mtimeNs: BigInt(cleanupIdentity.mtimeNs),
							parentDev: reconcileReboundDevice(BigInt(cleanupIdentity.parentDev), rebinding, platform),
							parentIno: BigInt(cleanupIdentity.parentIno),
						},
						tree: cleanupTree,
					},
					path.dirname(source.path),
					platform,
				)
			)
				throw new Error("durability_failed");
		} else {
			throw new Error("durability_failed");
		}
	}

	if (fs.existsSync(quarantine.path)) {
		if (
			matchesMigrationArtifactRoot(
				quarantine.path,
				{
					...artifactIdentity,
				},
				expectedTree,
				platform,
			)
		) {
			assertPreparedTree(quarantine.path);
			if (lock && !fs.existsSync(quarantine.detachedPath)) {
				fsyncManagedParent(quarantine.path);
				retireSupersededMigrationReceipts(scope, source, lock);
			}
		}
		// A changed source pathname is independent retained authority. Do not replace
		// it with the detached original; retain both roots for recovery.
		return;
	}
	assertPreparedTree(quarantine.detachedPath);
	const result = nativeScope().exactRestore(quarantine.detachedPath, quarantine.path, {
		...artifactIdentity,
		directory: true,
	});
	if (!result.ok && result.code !== "cleanup_pending") throw new Error("durability_failed");
	if (result.ok && lock) {
		fsyncManagedParent(quarantine.path);
		retireSupersededMigrationReceipts(scope, source, lock, quarantine.detachedPath);
	}
}

function restoreDetachedArtifactRoot(detached: DetachedArtifactRoot, cleanup?: SourceArtifactCleanup): void {
	if (cleanup && !cleanupAuthorityMatches(cleanup, path.dirname(detached.originalPath)))
		throw new Error("durability_failed");
	const result = nativeScope().exactRestore(detached.detachedPath, detached.originalPath, {
		...detached.identity,
		directory: true,
	});
	if (!result.ok && result.code !== "cleanup_pending") throw new Error("durability_failed");
}

async function copyArtifacts(
	scope: ManagedScope,
	sourceTranscript: string,
	destinationTranscript: string,
	manifest: readonly ArtifactManifestEntry[],
	lock: ManagedStorageLock,
	expectedCandidate: ManagedCandidate,
	expectedIdentity: ResumeSessionIdentity,
	sourceRootOverride?: string,
): Promise<void> {
	const root = scopeRoot(scope);
	if (manifest.length === 0) return;
	const sourceRoot = sourceRootOverride ?? sourceTranscript.slice(0, -6);
	if (!manifestMatches(sourceTranscript, manifest, sourceRoot)) throw new Error("source_changed");
	const destinationRoot = destinationTranscript.slice(0, -6);
	for (let start = 0; start < manifest.length; start += MANAGED_ARTIFACT_COPY_BATCH_SIZE) {
		const batch = manifest.slice(start, start + MANAGED_ARTIFACT_COPY_BATCH_SIZE);
		revalidatePickerConsent(scope, expectedCandidate, expectedIdentity);
		lock.assertOwned();
		for (const entry of batch) {
			const source = path.join(sourceRoot, entry.path);
			const destination = path.join(destinationRoot, entry.path);
			if (entry.kind === "directory") {
				if (entry.path === "") {
					ensureManagedDirectory(destinationRoot, root);
				} else {
					ensureManagedDirectory(destination, root);
				}
				continue;
			}
			const snapshot = captureManagedFileNoFollow(source);
			if (
				snapshot.bytes.byteLength !== entry.size ||
				createHash("sha256").update(snapshot.bytes).digest("hex") !== entry.sha256
			)
				throw new Error("source_changed");
			try {
				await copyManagedFileNoReplace(source, destination, snapshot, root);
			} catch (error) {
				if ((error as Error).message !== "destination_conflict") throw error;
			}
			lock.assertOwned();
			const copied = captureManagedFileNoFollow(destination);
			if (
				copied.bytes.byteLength !== entry.size ||
				createHash("sha256").update(copied.bytes).digest("hex") !== entry.sha256
			)
				throw new Error("durability_failed");
		}
		if (start + batch.length < manifest.length) await new Promise<void>(resolve => setTimeout(resolve, 0));
	}
	if (!manifestMatches(sourceTranscript, manifest, sourceRoot) || !manifestMatches(destinationTranscript, manifest))
		throw new Error("durability_failed");
}

function migrationReceipt(
	scope: ManagedScope,
	lock: ManagedStorageLock,
	state: "prepared" | "artifact_detached" | "published" | "committed",
	source: ManagedCandidate,
	destination: ManagedCandidate | { path: string; sessionId: string; cwd: string },
	manifest: readonly ArtifactManifestEntry[],
	sourceArtifactQuarantine?: {
		path: string;
		detachedPath: string;
		identity: DetachedArtifactRoot["identity"];
		tree: NativeDirectoryTreeSnapshot;
		role?: "detached_artifact_root";
	},
	sourceArtifactCleanup?: SourceArtifactCleanup,
	detachOutcome?: "clean" | "cleanup_pending",
): Uint8Array {
	lock.assertOwned();
	const destinationRecord =
		"identity" in destination
			? {
					path: destination.path,
					sessionId: destination.sessionId,
					header: { id: destination.sessionId, cwd: destination.cwd },
					identity: destination.identity,
					sha256: destination.identity.sha256,
				}
			: {
					path: destination.path,
					sessionId: destination.sessionId,
					header: { id: destination.sessionId, cwd: destination.cwd },
				};
	const sourceVolumeGuid =
		managedScopePlatform(scope) === "win32"
			? windowsVolumeGuidForDirectory(
					path.dirname(source.path),
					ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
				)
			: undefined;
	return new TextEncoder().encode(
		`${JSON.stringify({ schemaVersion: 2, state, policy: "copy-retain", attemptId: lock.attemptId, scope: scopeDigest(scope.platform, scope.canonicalCwd), source: { path: source.path, sessionId: source.sessionId, header: { id: source.sessionId, cwd: source.cwd }, identity: source.identity, sha256: source.identity.sha256 }, ...(sourceVolumeGuid === undefined ? {} : { sourceVolumeGuid }), destination: destinationRecord, artifactManifest: manifest, ...(sourceArtifactQuarantine ? { sourceArtifactQuarantine } : {}), ...(sourceArtifactCleanup ? { sourceArtifactCleanup } : {}), ...(detachOutcome ? { detachOutcome } : {}) }, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))}\n`,
	);
}

function detachedReceiptMatches(receipt: string, expected: Uint8Array): boolean {
	try {
		return captureManagedFileNoFollow(receipt).bytes.equals(expected);
	} catch {
		return false;
	}
}

async function removeStagedReceipts(scope: ManagedScope, candidate: ManagedCandidate): Promise<void> {
	const authority = boundManagedWriteAuthorities.get(scope);
	const rootAuthority = authority?.rootAuthority ?? scopeRoot(scope);
	const store = authority?.retainedAuthority
		? new ManagedSessionDescendantStore(rootAuthority, scope.directoryPath, {
				authority: authority.retainedAuthority,
				authorityBaseDir: scope.directoryPath,
			})
		: new ManagedSessionDescendantStore(rootAuthority, scope.directoryPath);
	const names = new Set<string>();
	const addNames = (operation: string | undefined): void => {
		if (operation === undefined) return;
		for (const state of ["prepared", "detached", "published"] as const) names.add(`${operation}.${state}.json`);
	};
	addNames(stableOperationName(candidate));
	addNames(legacyStableOperationName(candidate));
	const receiptsDirectory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	try {
		for (const name of fs.readdirSync(receiptsDirectory)) {
			if (names.has(name) || !/^[a-f0-9]{64}\.(prepared|detached|published)\.json$/u.test(name)) continue;
			const record = parseMigrationReceiptSource(path.join(receiptsDirectory, name));
			if (
				!record ||
				record.source.path !== candidate.path ||
				record.source.sessionId !== candidate.sessionId ||
				record.source.sha256 !== candidate.identity.sha256
			)
				continue;
			const detachedPath = record.sourceArtifactQuarantine?.detachedPath;
			// A quarantined artifact root that still exists is unresolved recovery
			// evidence. Keep the receipt that names it across unrelated migrations.
			if (typeof detachedPath === "string" && fs.existsSync(detachedPath)) continue;
			names.add(name);
		}
	} catch (error) {
		if (!hasFsCode(error, "ENOENT")) throw error;
	}
	for (const name of names) {
		const pathname = path.join(receiptsDirectory, name);
		try {
			const snapshot = captureManagedFileNoFollow(pathname);
			store.removeExpected(path.relative(scope.directoryPath, pathname), snapshot);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

async function releaseManagedFences(
	destinationFence: ManagedStorageLock | undefined,
	lock: ManagedStorageLock | undefined,
): Promise<void> {
	let releaseError: unknown;
	if (destinationFence) {
		try {
			await ManagedSessionScopeTestHooks.beforeManagedLockRelease?.({
				path: destinationFence.path,
				attemptId: destinationFence.attemptId,
			});
		} catch (error) {
			releaseError = error;
		}
		try {
			await destinationFence.release();
		} catch (error) {
			releaseError ??= error;
		}
	}
	if (lock) {
		try {
			await ManagedSessionScopeTestHooks.beforeManagedLockRelease?.({ path: lock.path, attemptId: lock.attemptId });
		} catch (error) {
			releaseError ??= error;
		}
		try {
			await lock.release();
		} catch (error) {
			releaseError ??= error;
		}
	}
	if (releaseError !== undefined) throw releaseError;
}

/** Serialize migration publication/commit against verified deletion of the same destination path. */
function migrationDestinationFenceName(scope: ManagedScope, destinationPath: string): string {
	const resolved = path.resolve(destinationPath);
	return createHash("sha256")
		.update("migration-destination\0")
		.update(scope.platform === "win32" ? resolved.toLowerCase() : resolved)
		.digest("hex");
}

/** Verified deletion skips migration recovery and must protect both endpoints. */
function pendingMigrationForDelete(scope: ManagedScope, candidate: ManagedCandidate, verified: boolean): boolean {
	const directory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return false;
		throw error;
	}
	const samePath = (left: string, right: string): boolean => {
		const resolvedLeft = path.resolve(left);
		const resolvedRight = path.resolve(right);
		return (
			resolvedLeft === resolvedRight ||
			(scope.platform === "win32" && resolvedLeft.toLowerCase() === resolvedRight.toLowerCase())
		);
	};
	type Endpoint = {
		path?: unknown;
		sha256?: unknown;
		sessionId?: unknown;
		header?: { id?: unknown; cwd?: unknown };
		identity?: { dev?: unknown; ino?: unknown };
	};
	// A migration endpoint can be renamed even after commit. Compare the
	// persisted file identity without following paths from receipt data.
	const platform = managedScopePlatform(scope);
	const candidateDev = canonicalPersistedDeviceId(candidate.identity.dev, platform);
	const sameFile = (endpoint: Endpoint): boolean => {
		if (
			!verified ||
			typeof endpoint.identity?.dev !== "string" ||
			endpoint.identity.ino !== String(candidate.identity.ino)
		)
			return false;
		try {
			return canonicalPersistedDeviceId(BigInt(endpoint.identity.dev), platform) === candidateDev;
		} catch {
			return false;
		}
	};
	const expectedScope = scopeDigest(scope.platform, scope.canonicalCwd);
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		let value: unknown;
		try {
			value = JSON.parse(captureManagedFileNoFollow(path.join(directory, name)).bytes.toString("utf8"));
		} catch (error) {
			// A missing proof is not evidence of an independent transcript.
			if (verified && /^[a-f0-9]{64}(?:\.(?:prepared|detached|published))?\.json$/.test(name))
				throw new Error("migration_busy", { cause: error });
			continue;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const record = value as {
			schemaVersion?: unknown;
			state?: unknown;
			policy?: unknown;
			scope?: unknown;
			source?: Endpoint;
			destination?: Endpoint;
		};
		if (
			record.schemaVersion !== 2 ||
			record.policy !== "copy-retain" ||
			record.scope !== expectedScope ||
			typeof record.source?.path !== "string" ||
			typeof record.destination?.path !== "string" ||
			record.source.sessionId !== candidate.sessionId ||
			record.destination.sessionId !== candidate.sessionId ||
			record.source.header?.id !== candidate.sessionId ||
			record.destination.header?.id !== candidate.sessionId ||
			record.source.header?.cwd !== candidate.cwd ||
			record.destination.header?.cwd !== candidate.cwd
		)
			continue;
		if (record.state === "committed") {
			// A reused pathname or identical bytes alone do not identify a committed endpoint.
			if (sameFile(record.source) || sameFile(record.destination)) return true;
			continue;
		}
		if (record.state !== "prepared" && record.state !== "artifact_detached" && record.state !== "published") continue;
		const source = samePath(record.source.path, candidate.path) || sameFile(record.source);
		// Before publication the destination has no recorded inode. A v2 copy
		// with the same scope, session and source bytes may already exist.
		const possibleCopy =
			verified &&
			!record.destination.identity &&
			candidate.provenance === "v2" &&
			record.source.sha256 === candidate.identity.sha256;
		const destination =
			samePath(record.destination.path, candidate.path) || sameFile(record.destination) || possibleCopy;
		if (source ? verified : destination) return true;
	}
	return false;
}

interface ManagedReceiptPair {
	readonly paired?: ManagedCandidate;
	readonly unresolved: boolean;
}

function receiptPair(scope: ManagedScope, candidate: ManagedCandidate): ManagedReceiptPair {
	const directory = path.join(managedInternalDirectory(scope), MANAGED_RECEIPTS_DIRECTORY);
	let unresolved = false;
	try {
		for (const name of fs.readdirSync(directory)) {
			try {
				const pathname = path.join(directory, name);
				const value: unknown = JSON.parse(captureManagedFileNoFollow(pathname).bytes.toString("utf8"));
				if (!value || typeof value !== "object") continue;
				const record = value as { source?: { path?: unknown }; destination?: { path?: unknown } };
				const otherPath =
					record.source?.path === candidate.path
						? record.destination?.path
						: record.destination?.path === candidate.path
							? record.source?.path
							: undefined;
				if (typeof otherPath !== "string") continue;
				const other = inspectCandidate(otherPath, candidate.provenance === "v2" ? "legacy" : "v2");
				if ("code" in other) continue;
				const status = receiptMatchStatus(
					pathname,
					candidate.provenance === "legacy" ? candidate : other,
					candidate.provenance === "v2" ? candidate : other,
					scope,
				);
				if (status === "matched") return { paired: other, unresolved };
				if (status === "unresolved_windows_serial_rebind") unresolved = true;
			} catch {
				// Native cleanup residues, symlinks, and malformed files grant no authority;
				// continue to the deterministic committed receipt instead of aborting the scan.
			}
		}
	} catch {
		/* a missing receipts directory grants no shadow authority */
	}
	return { unresolved };
}

function validateCandidateForScope(scope: ManagedScope, candidate: ManagedCandidate): ManagedCandidate | undefined {
	scopeRoot(scope);
	const inspected = inspectCandidate(candidate.path, candidate.provenance);
	if ("code" in inspected || !sameCandidate(inspected, candidate)) return undefined;
	const identity = identityFor(inspected.cwd);
	if (!identity.ok || identity.platform !== scope.platform || identity.canonicalPath !== scope.canonicalCwd)
		return undefined;
	return inspected;
}

// Only a verified deletion can install a pointer. A pathname supplied by an
// embedder (or a sibling file beside it) cannot select a scope for recovery.
interface ManagedRetryPointer {
	cwd: string;
	operation: string;
	birth: string;
	parentDev: string;
	parentIno: string;
}
function validManagedRetryPointer(value: unknown): value is ManagedRetryPointer {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.cwd === "string" &&
		path.isAbsolute(record.cwd) &&
		typeof record.operation === "string" &&
		/^[a-f0-9]{64}$/.test(record.operation) &&
		[record.birth, record.parentDev, record.parentIno].every(v => typeof v === "string" && /^\d+$/.test(v))
	);
}
function spillRetryPointer(
	file: string,
	sessionId: string,
	record?: ManagedRetryPointer,
): ManagedRetryPointer | undefined {
	const directory = prepareRuntimeLockDirectory("managed-spill-retries");
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory.path), directory.path);
	try {
		const name = createHash("sha256")
			.update(JSON.stringify([path.resolve(file), sessionId]))
			.digest("hex");
		const previous = store.readExpected(name);
		if (!previous) {
			if (record) {
				if (!validManagedRetryPointer(record)) throw new Error("durability_failed");
				store.publishNoReplaceSync(name, Buffer.from(JSON.stringify(record)));
			}
			return record;
		}
		const value: unknown = JSON.parse(Buffer.from(previous.bytes).toString("utf8"));
		if (!validManagedRetryPointer(value)) throw new Error("durability_failed");
		if (record && !deepSame(record, value)) {
			if (!validManagedRetryPointer(record)) throw new Error("durability_failed");
			// A crash after pointer publication but before tombstone publication
			// leaves no retirement proof. Only a still-live, current transcript
			// with no published tombstone may replace that stale pointer.
			const previousTombstone = path.join(
				path.dirname(file),
				MANAGED_INTERNAL_DIRECTORY,
				MANAGED_TOMBSTONES_DIRECTORY,
				`${value.operation}.json`,
			);
			if (fs.lstatSync(previousTombstone, { throwIfNoEntry: false })) throw new Error("durability_failed");
			try {
				const stat = fs.lstatSync(file, { bigint: true });
				const parent = fs.lstatSync(path.dirname(file), { bigint: true });
				if (
					!stat.isFile() ||
					stat.isSymbolicLink() ||
					stat.nlink !== 1n ||
					!parent.isDirectory() ||
					String(parent.dev) !== record.parentDev ||
					String(parent.ino) !== record.parentIno ||
					String(stat.birthtimeNs) !== record.birth
				)
					throw new Error("durability_failed");
			} catch (error) {
				if ((error as Error).message === "durability_failed") throw error;
				throw new Error("durability_failed");
			}
			store.replaceExpected(name, Buffer.from(JSON.stringify(record)), previous);
			return record;
		}
		return value;
	} finally {
		store.close();
	}
}

function matchesManagedRetryExpectedIdentity(target: RetiredTarget, expected: SessionStorageFileIdentity): boolean {
	return (
		target.identity.dev === expected.dev &&
		target.identity.ino === expected.ino &&
		target.identity.size === expected.size &&
		target.identity.mtimeNs === expected.mtimeNs &&
		target.identity.sha256 === expected.sha256 &&
		(expected.nlink === undefined || target.identity.nlink === undefined || target.identity.nlink === expected.nlink)
	);
}

type ManagedRetryTombstoneMatch = {
	scope: ManagedScope;
	name: string;
	target: RetiredTarget;
};

function managedRetryTombstoneDirectory(directory: string): string | undefined {
	const internalDirectory = path.join(directory, MANAGED_INTERNAL_DIRECTORY);
	const tombstonesDirectory = path.join(internalDirectory, MANAGED_TOMBSTONES_DIRECTORY);
	try {
		for (const pathname of [directory, internalDirectory, tombstonesDirectory]) {
			const stat = fs.lstatSync(pathname);
			if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
		}
		return tombstonesDirectory;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function scanManagedRetryTombstonesInDirectory(
	directory: string,
	file: string,
	sessionId: string,
	sessionsRoot: string,
	agentDir: string,
	expectedIdentity?: SessionStorageFileIdentity,
): ManagedRetryTombstoneMatch | undefined {
	const tombstonesDirectory = managedRetryTombstoneDirectory(directory);
	if (!tombstonesDirectory) return undefined;
	let names: string[];
	try {
		names = fs.readdirSync(tombstonesDirectory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let found: ManagedRetryTombstoneMatch | undefined;
	for (const name of names) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		const tombstone = path.join(tombstonesDirectory, name);
		let record: unknown;
		try {
			record = JSON.parse(Buffer.from(captureManagedFileNoFollow(tombstone).bytes).toString("utf8"));
		} catch {
			continue;
		}
		const targets = (record as { targets?: unknown } | null)?.targets;
		if (!Array.isArray(targets)) continue;
		const candidate = targets.find(
			(target): target is { path: string; sessionId: string; cwd: string } =>
				!!target &&
				typeof target === "object" &&
				!Array.isArray(target) &&
				typeof (target as { path?: unknown }).path === "string" &&
				path.resolve((target as { path: string }).path) === path.resolve(file) &&
				(target as { sessionId?: unknown }).sessionId === sessionId &&
				typeof (target as { cwd?: unknown }).cwd === "string" &&
				path.isAbsolute((target as { cwd: string }).cwd),
		);
		if (!candidate) continue;
		const resolved = resolveManagedGcScopeForRead({ cwd: candidate.cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved" || path.resolve(resolved.scope.directoryPath) !== path.resolve(directory))
			continue;
		const retired = retiredTargets(resolved.scope, tombstone);
		const target = retired?.[0];
		if (
			retired?.length !== 1 ||
			!target?.verifiedDeletion ||
			target.sessionId !== sessionId ||
			path.resolve(file) !== target.path ||
			!cleanupOperationNames(target).includes(name.slice(0, -5))
		)
			continue;
		if (expectedIdentity && !matchesManagedRetryExpectedIdentity(target, expectedIdentity)) continue;
		if (found) throw new Error("durability_failed");
		found = { scope: resolved.scope, name, target };
	}
	return found;
}

function managedRetryScopeDirectories(sessionsRoot: string): readonly string[] {
	let root: fs.Stats;
	try {
		root = fs.lstatSync(sessionsRoot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!root.isDirectory() || root.isSymbolicLink()) return [];
	const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
	const directories: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink() || !/^v2-[a-z2-7]{52}$/u.test(entry.name)) continue;
		const directory = path.join(sessionsRoot, entry.name);
		if (managedRetryTombstoneDirectory(directory)) directories.push(directory);
	}
	return directories;
}

function findPendingManagedRetryTombstone(
	file: string,
	sessionId: string,
	sessionsRoot: string,
	agentDir: string,
	expectedIdentity?: SessionStorageFileIdentity,
): ManagedRetryTombstoneMatch | undefined {
	let found: ManagedRetryTombstoneMatch | undefined;
	// Only legacy transcripts can have their tombstone in a sibling v2 scope.
	const parent = path.dirname(path.resolve(file));
	const directories = /^v2-[a-z2-7]{52}$/u.test(path.basename(parent))
		? [parent]
		: managedRetryScopeDirectories(sessionsRoot);
	for (const directory of directories) {
		const scan = scanManagedRetryTombstonesInDirectory(
			directory,
			file,
			sessionId,
			sessionsRoot,
			agentDir,
			expectedIdentity,
		);
		if (!scan) continue;
		if (found) throw new Error("durability_failed");
		found = scan;
	}
	return found;
}

function findPendingManagedRetryTombstoneInScope(
	scope: ManagedScope,
	file: string,
	sessionId: string,
	expectedIdentity?: SessionStorageFileIdentity,
): ManagedRetryTombstoneMatch | undefined {
	return scanManagedRetryTombstonesInDirectory(
		scope.directoryPath,
		file,
		sessionId,
		scope.sessionsRoot,
		path.dirname(scope.sessionsRoot),
		expectedIdentity,
	);
}

export async function resumeManagedSpillDeletion(
	file: string,
	sessionId: string,
	expectedIdentity?: SessionStorageFileIdentity,
): Promise<boolean> {
	const pointer = spillRetryPointer(file, sessionId);
	const sessionsRoot = path.resolve(file, "../..");
	const agentDir = path.dirname(sessionsRoot);
	let scope: ManagedScope;
	let name: string;
	let target: RetiredTarget;
	if (!pointer) {
		const pending = findPendingManagedRetryTombstone(file, sessionId, sessionsRoot, agentDir, expectedIdentity);
		// Another session's tombstone cannot certify that a missing path has no residual payload.
		if (!pending) return false;
		({ scope, name, target } = pending);
	} else {
		const resolved = resolveManagedGcScopeForRead({ cwd: pointer.cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		scope = resolved.scope;
		const pointerName = `${pointer.operation}.json`;
		const pointerTombstone = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY, pointerName);
		if (!fs.lstatSync(pointerTombstone, { throwIfNoEntry: false })) {
			const fallback = findPendingManagedRetryTombstoneInScope(scope, file, sessionId, expectedIdentity);
			if (!fallback) {
				// The pointer is installed before publishing retirement. No mutation was
				// authorized if publication never happened and the transcript is still live.
				if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
				throw new Error("durability_failed");
			}
			scope = fallback.scope;
			name = fallback.name;
			target = fallback.target;
		} else {
			name = pointerName;
			const targets = retiredTargets(scope, pointerTombstone);
			if (targets?.length !== 1) throw new Error("durability_failed");
			target = targets[0];
			if (
				!target.verifiedDeletion ||
				target.sessionId !== sessionId ||
				path.resolve(file) !== target.path ||
				!cleanupOperationNames(target).includes(pointer.operation)
			)
				throw new Error("durability_failed");
			if (expectedIdentity && !matchesManagedRetryExpectedIdentity(target, expectedIdentity)) return false;
		}
	}
	const tombstone = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY, name);
	if (!(await cleanupCompleted(scope, tombstone, target))) {
		await reconcileTombstones(scope, undefined, { name, target });
		if (!(await cleanupCompleted(scope, tombstone, target)))
			throw new SessionDeleteVerificationError("artifacts", "Managed session cleanup is pending");
	}
	if (fs.lstatSync(file, { throwIfNoEntry: false }))
		throw new SessionDeleteVerificationError("identity", "Managed transcript path is occupied after retirement");
	// A schema-2 legacy completion predates the spill journal and retry pointer, so
	// its receipt only proves transcript/artifact retirement. Current retry pointers
	// and journaled retries still preserve successor spills and replay idempotently.
	if (target.verifiedDeletion === true && target.spillCleanup === undefined && target.spillRetry === undefined)
		new FileSessionStorage().assertMissingManagedSessionEmpty(file);
	return true;
}

/** Resume tombstoned cleanup under its original operation lease without restoring retired candidates. */
export async function reconcileManagedTombstones(
	scope: ManagedScope,
	expectedCandidate?: ManagedCandidate,
): Promise<void> {
	return reconcileTombstones(scope, expectedCandidate);
}

async function reconcileTombstones(
	scope: ManagedScope,
	expectedCandidate?: ManagedCandidate,
	retry?: { name: string; target: RetiredTarget },
): Promise<void> {
	const directory = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
	// Ensure scope authority is prepared before any operations that might access the GC protocol
	const prepared = await ensureManagedScope(
		scope,
		scope.platform === "win32" ? "windows-existing-verify-first" : "default",
	);
	if (prepared.kind === "error") throw new Error(prepared.message);
	const ownership = resolveSessionOwnership();
	tombstones: for (const name of retry ? [retry.name] : fs.readdirSync(directory)) {
		const tombstone = path.join(directory, name);
		const discoveredTargets = retiredTargets(scope, tombstone);
		if (retry && !deepSame(discoveredTargets, [retry.target])) throw new Error("source_changed");
		if (!discoveredTargets || discoveredTargets.some(target => hasUnsupportedLegacyOwnerTarget(scope, target)))
			continue;
		const nonCompletedTargets: RetiredTarget[] = [];
		for (const target of discoveredTargets) {
			if (!(await cleanupCompleted(scope, tombstone, target))) nonCompletedTargets.push(target);
		}
		if (nonCompletedTargets.length === 0) continue;
		if (nonCompletedTargets.some(target => hasLiveManagedTranscriptOwner(target.sessionId, target.path))) continue;
		const activeBarrierKeys = new Set(nonCompletedTargets.map(target => managedSessionDeleteBarrierKey(target.path)));
		const sessionIds = new Set(nonCompletedTargets.map(target => target.sessionId));
		let lock: ManagedStorageLock | undefined;
		const releases: Array<() => void> = [];
		try {
			for (const id of sessionIds) {
				const attempt = await attemptSessionClaim(ownership, id);
				if (attempt.status === "claimed") releases.push(() => attempt.claim.release());
				if (claimRefusal(ownership, id, attempt)) continue tombstones;
			}
			for (const key of activeBarrierKeys) {
				const release = tryAcquireManagedSessionDeleteBarrier(key);
				if (!release) continue tombstones;
				releases.push(release);
			}
			lock = await acquireManagedOperationLocks(
				path.join(managedInternalDirectory(scope), MANAGED_LOCKS_DIRECTORY),
				[
					path.basename(tombstone, ".json"),
					...discoveredTargets.flatMap(target => [stableOperationName(target), legacyStableOperationName(target)]),
				],
				scopeRoot(scope),
			);
			const discoveredLockedTargets = retiredTargets(scope, tombstone);
			if (retry && !deepSame(discoveredLockedTargets, [retry.target])) throw new Error("source_changed");
			if (
				!discoveredLockedTargets ||
				discoveredLockedTargets.some(target => hasUnsupportedLegacyOwnerTarget(scope, target))
			)
				continue;
			if (discoveredLockedTargets.some(target => hasLiveManagedTranscriptOwner(target.sessionId, target.path)))
				continue;
			const lockedTargets = await prepareManagedGcOwnerTargets(scope, discoveredLockedTargets, lock);
			if (
				await Promise.all(lockedTargets.map(target => cleanupCompleted(scope, tombstone, target))).then(values =>
					values.every(Boolean),
				)
			)
				continue;
			for (const target of lockedTargets) {
				lock.assertOwned();
				if (await cleanupCompleted(scope, tombstone, target)) continue;
				if (
					!sessionIds.has(target.sessionId) ||
					!activeBarrierKeys.has(managedSessionDeleteBarrierKey(target.path))
				)
					continue;
				if (hasLiveManagedTranscriptOwner(target.sessionId, target.path)) continue;
				try {
					const pending = pendingCleanupReceipt(scope, tombstone, target);
					const observedPending = pending
						? probePlannedCleanupDetach(tombstone, target, pending, managedScopePlatform(scope))
						: undefined;
					try {
						fs.lstatSync(target.path);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") {
							if (
								target.verifiedDeletion &&
								observedPending?.transcriptPayloadDurable !== true &&
								observedPending?.taskArtifactOwnerTranscriptDeleted !== true &&
								!observedPending?.detachedTranscriptPath
							)
								throw new Error("durability_failed");
							const replayReceipt =
								observedPending ?? nextCleanupReceipt(target, pending, false, managedScopePlatform(scope));
							const artifactsEvidence = cleanupArtifactsRemovedEvidence(
								scope,
								tombstone,
								target,
								pending?.artifactsRemovedAttempt ??
									replayReceipt.artifactsRemovedAttempt ??
									pending?.attempt ??
									replayReceipt.attempt,
							);
							if (
								artifactsEvidence &&
								cleanupRootsAbsent(
									tombstone,
									target,
									replayReceipt,
									artifactsEvidence.retainedArtifactsRootPath,
									managedScopePlatform(scope),
								) &&
								(!target.taskArtifactOwnerDeletionEvidence ||
									pending?.taskArtifactOwnerTranscriptDeleted === true)
							) {
								// A conflicting legacy completion record is not fresh completion authority.
								if (
									!target.taskArtifactOwnerDeletionEvidence &&
									fs.existsSync(existingCleanupReceiptPath(tombstone, target, "completed", 1))
								)
									continue;
								const orphanRemoval = await managedGcPreparedRemovalFence(scope, target);
								if (orphanRemoval) assertManagedGcRemovalAbsent(scope, orphanRemoval.fence, target.path);
								const ownerProgress = await retireManagedGcOwnerAfterArtifacts(
									scope,
									target,
									lockedTargets,
									lock,
									orphanRemoval?.fence,
								);
								if (ownerProgress.state === "pending" || ownerProgress.state === "payload_retired") continue;
								fsyncManagedParent(target.path);
								const completion = await publishCleanupCompleted(scope, tombstone, target, lock);
								if (!completion.completed) throw new Error("durability_failed");
								continue;
							}
							if (!observedPending) continue;
							if (!observedPending.detachedTranscriptPath) continue;
						} else throw error;
					}
					const verified = observedPending ? target : validateCandidateForScope(scope, target);
					if (!verified || !sameCandidate(verified, target)) throw new Error("source_changed");
					const discoveredDetach =
						!!observedPending &&
						(observedPending.detachedArtifactsPath !== pending?.detachedArtifactsPath ||
							observedPending.detachedTranscriptPath !== pending?.detachedTranscriptPath);
					let active =
						discoveredDetach || (observedPending && requiresFreshCleanupPlan(observedPending))
							? nextCleanupReceipt(target, observedPending, false, managedScopePlatform(scope))
							: (observedPending ?? nextCleanupReceipt(target, undefined, false, managedScopePlatform(scope)));
					const initialArtifactsRemovedAttempt =
						pending?.artifactsRemovedAttempt ??
						active.artifactsRemovedAttempt ??
						pending?.attempt ??
						active.attempt;
					const initialArtifactsRemoved = cleanupArtifactsRemoved(
						scope,
						tombstone,
						target,
						initialArtifactsRemovedAttempt,
					);
					const initialRetainedProof = initialArtifactsRemoved
						? cleanupArtifactsRemovedReceipt(scope, tombstone, target, initialArtifactsRemovedAttempt)
						: undefined;
					// A new pending attempt must still reference the attempt that proved removal.
					if (initialArtifactsRemoved)
						active = { ...active, artifactsRemovedAttempt: initialArtifactsRemovedAttempt };
					const initialRetainedAbsent = retainedArtifactsAbsentEvidence(initialRetainedProof);
					if (
						initialRetainedProof &&
						active.detachedArtifactsPath !== undefined &&
						active.detachedArtifactsPath !== initialRetainedProof.path
					)
						throw new Error("durability_failed");
					if (initialRetainedProof)
						active = {
							...active,
							expectedArtifactsIdentity: target.expectedArtifactsIdentity ?? initialRetainedProof.identity,
							expectedArtifactsTree: initialRetainedProof.tree,
							detachedArtifactsPath: initialRetainedProof.path,
							artifactsPayloadDurable: true,
						};
					const preparedRemoval = await managedGcPreparedRemovalFence(scope, target);
					const managedArtifactsRemoved = cleanupArtifactsRemoved(
						scope,
						tombstone,
						target,
						pending?.artifactsRemovedAttempt ??
							active.artifactsRemovedAttempt ??
							pending?.attempt ??
							active.attempt,
					);
					const artifactsPhaseComplete =
						managedArtifactsRemoved ||
						(preparedRemoval?.state !== undefined && preparedRemoval.state !== "prepared");
					if (preparedRemoval) {
						if (artifactsPhaseComplete) assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
						else
							assertManagedGcPreparedPreamble(
								scope,
								preparedRemoval,
								target.path,
								managedGcPendingArtifactNames(scope, [active, observedPending], initialRetainedProof),
							);
					}
					if (!observedPending || discoveredDetach || requiresFreshCleanupPlan(observedPending))
						await publishCleanupPending(scope, tombstone, active, lock);
					const initialTarget = observedPending?.detachedTranscriptPath
						? target
						: validateCandidateForScope(scope, target);
					if (!initialTarget) throw new Error("source_changed");
					let ownerProgress = await managedGcOwnerProgressBeforeDelete(
						scope,
						target,
						lockedTargets,
						managedArtifactsRemoved,
						lock,
						preparedRemoval?.fence,
					);
					if (ownerProgress.state === "pending") continue;
					let deletion = await deleteSessionVerifiedWithFence(
						"reconcile",
						"initial",
						lock,
						{
							sessionsRoot: scope.sessionsRoot,
							transcriptPath: target.path,
							sessionId: target.sessionId,
							cwd: target.cwd,
							transcriptIdentity: {
								...initialTarget.identity,
								nlink: fs.lstatSync(observedPending?.detachedTranscriptPath ?? target.path, { bigint: true })
									.nlink,
							},
							expectedArtifactsIdentity: initialRetainedProof?.identity ?? active.expectedArtifactsIdentity,
							expectedArtifactsTree: initialRetainedProof?.tree ?? active.expectedArtifactsTree,
							detachedArtifactsPath: initialRetainedProof
								? initialRetainedProof.path
								: (active.detachedArtifactsPath ??
									observedPending?.detachedArtifactsPath ??
									(fs.existsSync(active.plannedArtifactsPath) ? active.plannedArtifactsPath : undefined)),
							...(initialRetainedAbsent ? { detachedArtifactsAbsentAtAuthorization: true as const } : {}),
							...(active.artifactsAbsentAtAuthorization
								? { artifactsAbsentAtAuthorization: true as const }
								: {}),
							detachedTranscriptPath:
								active.detachedTranscriptPath ??
								observedPending?.detachedTranscriptPath ??
								(pending && fs.existsSync(pending.plannedTranscriptPath)
									? pending.plannedTranscriptPath
									: undefined) ??
								(fs.existsSync(active.plannedTranscriptPath) ? active.plannedTranscriptPath : undefined),
							retainedArtifactsSuccessorPath: active.retainedArtifactsSuccessorPath,
							retainedArtifactsPlaceholderPath: active.retainedArtifactsPlaceholderPath,
							retainedArtifactsUnknownPath: active.retainedArtifactsUnknownPath,
							retainedTranscriptSuccessorPath: active.retainedTranscriptSuccessorPath,
							retainedTranscriptPlaceholderPath: active.retainedTranscriptPlaceholderPath,
							retainedTranscriptUnknownPath: active.retainedTranscriptUnknownPath,
							plannedArtifactsPath: active.plannedArtifactsPath,
							plannedTranscriptPath: active.plannedTranscriptPath,
							...(preparedRemoval ? { legacyArtifactGcFence: preparedRemoval.fence } : {}),
							...(initialArtifactsRemoved ? { artifactsRemoved: true as const } : {}),
						},
						scope,
						target,
						undefined,
						initialArtifactsRemoved
							? receiptBoundScrubbedArtifactsVerifier(scope, tombstone, target, initialArtifactsRemovedAttempt)
							: undefined,
						initialArtifactsRemoved
							? preparedRemoval
								? () => {
										transcriptDeletionAuthorityVerifier(
											scope,
											tombstone,
											target,
											initialArtifactsRemovedAttempt,
										)();
										assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
									}
								: transcriptDeletionAuthorityVerifier(scope, tombstone, target, initialArtifactsRemovedAttempt)
							: preparedRemoval
								? managedGcPreparedArtifactEffectVerifier(
										scope,
										preparedRemoval,
										target.path,
										managedGcPendingArtifactNames(scope, [active, observedPending], initialRetainedProof),
										active.plannedArtifactsPath,
									)
								: undefined,
					);
					if (deletion.kind === "artifacts_removed") {
						await publishManagedGcArtifactsRemoved(scope, target, lock, preparedRemoval?.fence);
						await publishCleanupArtifactsRemoved(scope, tombstone, active, lock);
						ownerProgress = await retireManagedGcOwnerAfterArtifacts(
							scope,
							target,
							lockedTargets,
							lock,
							preparedRemoval?.fence,
						);
						if (ownerProgress.state === "pending") continue;
						const retainedProof = cleanupArtifactsRemovedReceipt(scope, tombstone, target, active.attempt);
						active = {
							...active,
							artifactsRemovedAttempt: active.attempt,
							...(retainedProof ? { detachedArtifactsPath: retainedProof.path } : {}),
						};
						const retainedArtifactsAbsent = retainedArtifactsAbsentEvidence(retainedProof);
						const detachedRefreshPath = observedPending?.detachedTranscriptPath ?? active.detachedTranscriptPath;
						const refreshedTarget = detachedRefreshPath ? target : validateCandidateForScope(scope, target);
						if (!refreshedTarget) throw new Error("source_changed");
						deletion = await deleteSessionVerifiedWithFence(
							"reconcile",
							"transcript-after-artifacts-removed",
							lock,
							{
								sessionsRoot: scope.sessionsRoot,
								transcriptPath: target.path,
								sessionId: target.sessionId,
								cwd: target.cwd,
								transcriptIdentity: {
									...refreshedTarget.identity,
									nlink: fs.lstatSync(detachedRefreshPath ?? target.path, { bigint: true }).nlink,
								},
								plannedArtifactsPath: active.plannedArtifactsPath,
								plannedTranscriptPath: active.plannedTranscriptPath,
								...(active.artifactsAbsentAtAuthorization
									? { artifactsAbsentAtAuthorization: true as const }
									: {}),
								detachedTranscriptPath:
									active.detachedTranscriptPath ?? observedPending?.detachedTranscriptPath,
								...(retainedProof
									? {
											expectedArtifactsIdentity: retainedProof.identity,
											expectedArtifactsTree: retainedProof.tree,
											detachedArtifactsPath: retainedProof.path,
											...(retainedArtifactsAbsent
												? { detachedArtifactsAbsentAtAuthorization: true as const }
												: {}),
										}
									: {}),
								retainedArtifactsSuccessorPath: active.retainedArtifactsSuccessorPath,
								retainedArtifactsPlaceholderPath: active.retainedArtifactsPlaceholderPath,
								retainedArtifactsUnknownPath: active.retainedArtifactsUnknownPath,
								retainedTranscriptSuccessorPath: active.retainedTranscriptSuccessorPath,
								retainedTranscriptPlaceholderPath: active.retainedTranscriptPlaceholderPath,
								retainedTranscriptUnknownPath: active.retainedTranscriptUnknownPath,
								...(preparedRemoval ? { legacyArtifactGcFence: preparedRemoval.fence } : {}),
								artifactsRemoved: true,
							},
							scope,
							target,
							retainedProof
								? cleanupArtifactsRemovedVerifier(
										scope,
										tombstone,
										target,
										active.artifactsRemovedAttempt ?? active.attempt,
									)
								: undefined,
							retainedProof
								? receiptBoundScrubbedArtifactsVerifier(
										scope,
										tombstone,
										target,
										active.artifactsRemovedAttempt ?? active.attempt,
									)
								: undefined,
							preparedRemoval
								? () => {
										transcriptDeletionAuthorityVerifier(
											scope,
											tombstone,
											target,
											active.artifactsRemovedAttempt ?? active.attempt,
										)();
										assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
									}
								: transcriptDeletionAuthorityVerifier(
										scope,
										tombstone,
										target,
										active.artifactsRemovedAttempt ?? active.attempt,
									),
						);
					}
					if (deletion.kind === "cleanup_pending") {
						if (deletion.phase === "task_artifact_owner") {
							ownerProgress = await persistManagedGcStorageOwnerDisposition(
								scope,
								target,
								deletion,
								lock,
								preparedRemoval?.fence,
							);
							continue;
						}
						assertAuthorizedCleanupPending(target, active, deletion);
						const retry = nextCleanupReceipt(target, active, false, managedScopePlatform(scope));
						let pendingEvidence = cleanupPendingEvidence(retry, active, deletion);
						await publishCleanupPending(scope, tombstone, pendingEvidence, lock);
						if (deletion.phase === "artifacts") {
							if (
								deletion.detachedArtifactsPath === active.plannedArtifactsPath &&
								!retainedArtifactPayloadAbsent(deletion.detachedArtifactsPath)
							) {
								({ deletion, pendingEvidence } = await continueDetachedArtifactCleanup(
									scope,
									tombstone,
									target,
									pendingEvidence,
									observedPending?.detachedTranscriptPath,
									lock,
									"reconcile",
									preparedRemoval?.fence,
								));
							}
							if (
								deletion.kind === "cleanup_pending" &&
								deletion.phase === "artifacts" &&
								(deletion.artifactsPayloadDurable !== true ||
									!retainedArtifactPayloadAbsent(deletion.detachedArtifactsPath))
							)
								continue;
							await publishManagedGcArtifactsRemoved(scope, target, lock, preparedRemoval?.fence);
							await publishCleanupArtifactsRemoved(scope, tombstone, pendingEvidence, lock);
							ownerProgress = await retireManagedGcOwnerAfterArtifacts(
								scope,
								target,
								lockedTargets,
								lock,
								preparedRemoval?.fence,
							);
							if (ownerProgress.state === "pending") continue;
							const retainedProof = cleanupArtifactsRemovedReceipt(
								scope,
								tombstone,
								target,
								pendingEvidence.attempt,
							);
							if (!retainedProof) throw new Error("durability_failed");
							pendingEvidence = {
								...pendingEvidence,
								artifactsRemovedAttempt: pendingEvidence.attempt,
								detachedArtifactsPath: retainedProof.path,
							};
							const retainedArtifactsAbsent = retainedArtifactsAbsentEvidence(retainedProof);
							deletion = await deleteSessionVerifiedWithFence(
								"reconcile",
								"transcript-after-artifacts-removed",
								lock,
								{
									sessionsRoot: scope.sessionsRoot,
									transcriptPath: target.path,
									sessionId: target.sessionId,
									cwd: target.cwd,
									transcriptIdentity: {
										...target.identity,
										nlink: fs.lstatSync(
											pendingEvidence.detachedTranscriptPath ??
												observedPending?.detachedTranscriptPath ??
												target.path,
											{ bigint: true },
										).nlink,
									},
									plannedArtifactsPath: pendingEvidence.plannedArtifactsPath,
									plannedTranscriptPath: pendingEvidence.plannedTranscriptPath,
									...(pendingEvidence.artifactsAbsentAtAuthorization
										? { artifactsAbsentAtAuthorization: true as const }
										: {}),
									detachedTranscriptPath:
										pendingEvidence.detachedTranscriptPath ?? observedPending?.detachedTranscriptPath,
									expectedArtifactsIdentity: retainedProof.identity,
									expectedArtifactsTree: retainedProof.tree,
									detachedArtifactsPath: retainedProof.path,
									...(retainedArtifactsAbsent
										? { detachedArtifactsAbsentAtAuthorization: true as const }
										: {}),
									retainedArtifactsSuccessorPath: pendingEvidence.retainedArtifactsSuccessorPath,
									retainedArtifactsPlaceholderPath: pendingEvidence.retainedArtifactsPlaceholderPath,
									retainedArtifactsUnknownPath: pendingEvidence.retainedArtifactsUnknownPath,
									retainedTranscriptSuccessorPath: pendingEvidence.retainedTranscriptSuccessorPath,
									retainedTranscriptPlaceholderPath: pendingEvidence.retainedTranscriptPlaceholderPath,
									retainedTranscriptUnknownPath: pendingEvidence.retainedTranscriptUnknownPath,
									...(preparedRemoval ? { legacyArtifactGcFence: preparedRemoval.fence } : {}),
									artifactsRemoved: true,
								},
								scope,
								target,
								cleanupArtifactsRemovedVerifier(
									scope,
									tombstone,
									target,
									pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
								),
								receiptBoundScrubbedArtifactsVerifier(
									scope,
									tombstone,
									target,
									pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
								),
								preparedRemoval
									? () => {
											transcriptDeletionAuthorityVerifier(
												scope,
												tombstone,
												target,
												pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
											)();
											assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
										}
									: transcriptDeletionAuthorityVerifier(
											scope,
											tombstone,
											target,
											pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
										),
							);
							if (deletion.kind === "cleanup_pending" && deletion.phase === "task_artifact_owner") {
								ownerProgress = await persistManagedGcStorageOwnerDisposition(
									scope,
									target,
									deletion,
									lock,
									preparedRemoval?.fence,
								);
								continue;
							}
							if (deletion.kind === "cleanup_pending") {
								if (
									deletion.phase !== "transcript" ||
									(deletion.detachedTranscriptPath !== pendingEvidence.plannedTranscriptPath &&
										deletion.transcriptPayloadDurable !== true)
								)
									throw new Error("durability_failed");
								const followup = nextCleanupReceipt(
									target,
									pendingEvidence,
									false,
									managedScopePlatform(scope),
								);
								pendingEvidence = cleanupPendingEvidence(followup, pendingEvidence, deletion);
								await publishCleanupPending(scope, tombstone, pendingEvidence, lock);
							}
							if (deletion.kind === "deleted" && fs.existsSync(pendingEvidence.plannedTranscriptPath)) {
								if (!reconcileScrubbedTranscriptPlaceholder(pendingEvidence.plannedTranscriptPath))
									throw new Error("durability_failed");
							}
						}
						if (
							deletion.kind === "cleanup_pending" &&
							(deletion.phase !== "transcript" ||
								deletion.transcriptPayloadDurable !== true ||
								!cleanupRootsAbsent(
									tombstone,
									target,
									pendingEvidence,
									pendingEvidence.artifactsPayloadDurable === true &&
										pendingEvidence.detachedArtifactsPath &&
										retainedArtifactPayloadAbsent(pendingEvidence.detachedArtifactsPath)
										? pendingEvidence.detachedArtifactsPath
										: undefined,
									managedScopePlatform(scope),
								))
						)
							continue;
					}
					if (deletion.kind === "deleted")
						await persistManagedOwnerTranscriptDeletion(scope, tombstone, target, active, lock, deletion);
					const ownerDisposition = await taskArtifactOwnerTranscriptResult(scope, target, lock);
					if (
						(ownerDisposition !== "none" && ownerDisposition !== "retired") ||
						(target.taskArtifactOwnerDeletionEvidence &&
							!pendingCleanupReceipt(scope, tombstone, target)?.taskArtifactOwnerTranscriptDeleted)
					)
						continue;
					fsyncManagedParent(target.path);
					const completion = await publishCleanupCompleted(scope, tombstone, target, lock);
					if (!completion.completed) throw new Error("durability_failed");
				} catch (error) {
					if (isManagedGcJournalCapacityError(error)) throw error;
					if (
						!expectedCandidate ||
						target.sessionId === expectedCandidate.sessionId ||
						managedSessionDeleteBarrierKey(target.path) === managedSessionDeleteBarrierKey(expectedCandidate.path)
					)
						throw error;
					// Distinct barrier keys can still resolve to one file on a case-insensitive volume.
					const current = fs.lstatSync(target.path, { bigint: true, throwIfNoEntry: false });
					if (
						current &&
						current.dev === expectedCandidate.identity.dev &&
						current.ino === expectedCandidate.identity.ino
					)
						throw error;
					logger.warn("Tombstone reconciliation failed for one target; will retry on a future scope open", {
						tombstone,
						sessionId: target.sessionId,
						error: String(error),
					});
				}
			}
		} finally {
			try {
				if (lock) await lock.release();
			} finally {
				for (const release of releases.reverse()) release();
			}
		}
	}
}

/** Create the v2 binding and private write protocol directories before managed writes. */
export async function prepareManagedSessionScopeForWrite(
	scope: ManagedScope,
	policy: ManagedSessionSecurityPolicy = "default",
	authority?: ManagedCandidateWriteAuthority,
	expectedCandidate?: ManagedCandidate,
	expectedIdentity?: ResumeSessionIdentity,
	options?: { readonly skipScopeRecovery: true },
): Promise<ManagedScopeResolution> {
	if (expectedCandidate && expectedIdentity) revalidatePickerConsent(scope, expectedCandidate, expectedIdentity);
	if (authority) bindManagedWriteAuthority(scope, authority);
	const prepared = await ensureManagedScope(scope, policy);
	if (prepared.kind === "error") return prepared;
	try {
		const internal = managedInternalDirectory(scope);
		const root = scopeRoot(scope);
		ensureManagedDirectory(internal, root, policy);
		ensureManagedDirectory(path.join(internal, MANAGED_LOCKS_DIRECTORY), root, policy);
		ensureManagedDirectory(path.join(internal, MANAGED_RECEIPTS_DIRECTORY), root, policy);
		ensureManagedDirectory(path.join(internal, MANAGED_TOMBSTONES_DIRECTORY), root, policy);
		if (!options?.skipScopeRecovery) {
			await reconcileManagedTombstones(scope, expectedCandidate);
			reapScrubbedProtocolRemnantsSync(scope.directoryPath);
		}
		reapScrubbedProtocolRemnantsSync(
			path.join(internal, MANAGED_LOCKS_DIRECTORY),
			SCRUBBED_REMNANT_MIN_AGE_MS,
			isManagedGcLockRoleName,
		);
		return { kind: "resolved", scope };
	} catch (error) {
		const publication = error instanceof ManagedPublishError ? error : undefined;
		const message =
			publication?.classification ?? managedScopeFailureMessage(error, "Managed write protocol setup failed.");
		const code = managedScopeErrorCode(message);
		return {
			kind: "error",
			code,
			message,
			cause: publication
				? { classification: publication.classification, diagnostic: publication.diagnostic }
				: managedScopeFailureCause(error),
		};
	}
}

async function acquireManagedOperationLocks(
	locksDirectory: string,
	names: readonly (string | undefined)[],
	root: ManagedDirectoryRoot,
): Promise<ManagedStorageLock> {
	const unique = [...new Set(names.filter((name): name is string => name !== undefined))].sort();
	if (unique.length === 0) throw new Error("invalid_request");
	if (unique.length === 1) return acquireManagedLock(locksDirectory, unique[0]!, root);
	const locks: ManagedStorageLock[] = [];
	try {
		for (const name of unique) locks.push(await acquireManagedLock(locksDirectory, name, root));
	} catch (error) {
		for (const lock of [...locks].reverse()) {
			try {
				await lock.release();
			} catch {
				// Preserve the acquisition failure while releasing already-held locks.
			}
		}
		throw error;
	}
	return {
		path: locks[0]!.path,
		attemptId: locks.map(lock => lock.attemptId).join("+"),
		assertOwned: () => {
			for (const lock of locks) lock.assertOwned();
		},
		release: async () => {
			let firstError: unknown;
			for (const lock of [...locks].reverse()) {
				try {
					await lock.release();
				} catch (error) {
					firstError ??= error;
				}
			}
			if (firstError !== undefined) throw firstError;
		},
	};
}

async function openManagedCandidateForWriteInternal(
	scope: ManagedScope,
	candidate: ManagedCandidate,
	expectedIdentityOrMigrationPolicy: ResumeSessionIdentity | ManagedMigrationPolicy = "copy-retain",
	migrationPolicy: ManagedMigrationPolicy = typeof expectedIdentityOrMigrationPolicy === "string"
		? expectedIdentityOrMigrationPolicy
		: "copy-retain",
	authority?: ManagedCandidateWriteAuthority,
): Promise<ManagedOpenCandidateResult> {
	const expectedIdentity =
		typeof expectedIdentityOrMigrationPolicy === "string" ? candidate.identity : expectedIdentityOrMigrationPolicy;
	if (migrationPolicy === "disabled" && candidate.provenance === "legacy")
		return {
			kind: "error",
			code: "legacy_migration_disabled",
			message: "Legacy session migration is disabled for this workspace.",
		};
	let prepared: ManagedScopeResolution;
	let current: ManagedCandidate;
	try {
		prepared = await prepareManagedSessionScopeForWrite(
			scope,
			scope.platform === "win32" ? "windows-existing-verify-first" : "default",
			authority,
			candidate,
			expectedIdentity,
		);
		if (prepared.kind === "error")
			return {
				kind: "error",
				code: expectedFailure(new Error(prepared.code)),

				message: prepared.message,
			};
		current = revalidatePickerConsent(scope, candidate, expectedIdentity);
	} catch (error) {
		return {
			kind: "error",
			code: expectedFailure(error),
			message: error instanceof Error ? error.message : "Managed migration failed.",
		};
	}
	if (isRetired(scope, current))
		return { kind: "error", code: "migration_retired", message: "The managed session has been retired." };
	if (current.provenance === "v2") return { kind: "opened", path: current.path, candidate: current, migrated: false };

	const operation = stableOperationName(current);
	const internal = managedInternalDirectory(scope);
	let lock: ManagedStorageLock | undefined;
	let destinationFence: ManagedStorageLock | undefined;
	let detachedArtifacts: DetachedArtifactRoot | undefined;
	let sourceArtifactCleanup: SourceArtifactCleanup | undefined;
	let openRecovery: ManagedOpenRecovery | undefined;

	try {
		revalidatePickerConsent(scope, current, expectedIdentity);
		lock = await acquireManagedOperationLocks(
			path.join(internal, MANAGED_LOCKS_DIRECTORY),
			[operation, legacyStableOperationName(current)],
			scopeRoot(scope),
		);
		const heldLock = lock;

		const afterLock = revalidatePickerConsent(scope, current, expectedIdentity);
		const destination = path.join(scope.directoryPath, path.basename(afterLock.path));
		const heldFence = await acquireManagedLock(
			path.join(internal, MANAGED_LOCKS_DIRECTORY),
			migrationDestinationFenceName(scope, destination),
			scopeRoot(scope),
		);
		destinationFence = heldFence;
		revalidatePickerConsent(scope, afterLock, expectedIdentity);

		const listing = listManagedCandidates(scope);
		if (listing.kind === "error") return { kind: "error", code: "binding_invalid", message: listing.message };
		const sameId = listing.owned.filter(item => item.provenance === "v2" && item.sessionId === afterLock.sessionId);
		const existing = sameId.find(item => path.resolve(item.path) === path.resolve(destination));
		if (sameId.some(item => item !== existing))
			return {
				kind: "error",
				code: "destination_conflict",
				message: "A distinct v2 transcript already owns this session id.",
			};

		scopeRoot(scope);
		revalidatePickerConsent(scope, afterLock, expectedIdentity);
		openRecovery = restorePreparedArtifactRoot(scope, afterLock, heldLock, {
			deferUnverifiedWindowsSerialRebind: true,
		});
		scopeRoot(scope);

		let sourceSnapshot = captureManagedFileNoFollow(afterLock.path);
		if (
			sourceSnapshot.identity.dev !== afterLock.identity.dev ||
			sourceSnapshot.identity.ino !== afterLock.identity.ino ||
			sourceSnapshot.identity.size !== afterLock.identity.size ||
			sourceSnapshot.identity.mtimeNs !== afterLock.identity.mtimeNs ||
			sourceSnapshot.identity.sha256 !== afterLock.identity.sha256 ||
			sourceSnapshot.bytes.byteLength !== afterLock.identity.size
		)
			throw new Error("source_changed");
		let manifest: readonly ArtifactManifestEntry[] = [];
		const artifactPlan = planArtifactRootForMigration(afterLock.path, operation);
		const intendedDestination = { path: destination, sessionId: afterLock.sessionId, cwd: afterLock.cwd };
		const assertPublicationConsent = (): void => {
			heldLock.assertOwned();
			heldFence.assertOwned();
			revalidatePickerConsent(scope, afterLock, expectedIdentity);
		};
		if (existing && bindManagedCandidateDigest(existing)?.identity.sha256 !== afterLock.identity.sha256) {
			return {
				kind: "error",
				code: "destination_conflict",
				message: "A different v2 transcript already occupies the migration destination.",
			};
		}
		if (!existing && fs.existsSync(destination)) {
			return {
				kind: "error",
				code: "destination_conflict",
				message: "The migration destination already exists without validated ownership.",
			};
		}

		const preparedReceipt = receiptPathFor(scope, afterLock, "prepared");
		try {
			revalidatePickerConsent(scope, afterLock, expectedIdentity);
			lock.assertOwned();
			heldFence.assertOwned();
			await publishManagedFileNoReplace(
				preparedReceipt,
				migrationReceipt(
					scope,
					lock,
					"prepared",
					afterLock,
					intendedDestination,
					manifest,
					artifactPlan
						? {
								path: artifactPlan.originalPath,
								detachedPath: artifactPlan.detachedPath,
								identity: artifactPlan.identity,
								tree: artifactPlan.tree,
							}
						: undefined,
				),
				assertPublicationConsent,
				scopeRoot(scope),
			);
			assertPublicationConsent();
		} catch (error) {
			if ((error as Error).message !== "destination_conflict") {
				await removeStagedReceipts(scope, afterLock);
				throw error;
			}
		}

		revalidatePickerConsent(scope, afterLock, expectedIdentity);
		lock.assertOwned();
		heldFence.assertOwned();
		if (!preparedReceiptMatches(preparedReceipt, scope, afterLock, intendedDestination, artifactPlan))
			throw new Error("durability_failed");
		if (artifactPlan && fs.existsSync(artifactPlan.detachedPath)) throw new Error("destination_conflict");

		revalidatePickerConsent(scope, afterLock, expectedIdentity);

		scopeRoot(scope);

		if (artifactPlan) {
			heldFence.assertOwned();
			const detached = detachArtifactRootForMigration(artifactPlan);
			detachedArtifacts = detached.detached;
			sourceArtifactCleanup = detached.detachOutcome === "cleanup_pending" ? detached.cleanup : undefined;
			const detachedReceipt = receiptPathFor(scope, afterLock, "detached");
			const detachedRecord = migrationReceipt(
				scope,
				lock,
				"artifact_detached",
				afterLock,
				intendedDestination,
				[],
				{
					path: detachedArtifacts.originalPath,
					detachedPath: detachedArtifacts.detachedPath,
					identity: detachedArtifacts.identity,
					tree: detachedArtifacts.tree,
					role: "detached_artifact_root",
				},
				sourceArtifactCleanup,
				detached.detachOutcome,
			);
			try {
				await publishManagedFileNoReplace(
					detachedReceipt,
					detachedRecord,
					assertPublicationConsent,
					scopeRoot(scope),
				);
			} catch (error) {
				if ((error as Error).message !== "destination_conflict") throw error;
			}
			if (!detachedReceiptMatches(detachedReceipt, detachedRecord)) throw new Error("durability_failed");
		}
		manifest = detachedArtifacts ? artifactManifestFromSnapshot(detachedArtifacts.tree) : [];
		heldFence.assertOwned();
		await copyArtifacts(
			scope,
			afterLock.path,
			destination,
			manifest,
			lock,
			afterLock,
			expectedIdentity,
			detachedArtifacts?.detachedPath,
		);

		if (!existing) {
			revalidatePickerConsent(scope, afterLock, expectedIdentity);
			lock.assertOwned();
			heldFence.assertOwned();
			sourceSnapshot = captureManagedFileNoFollow(afterLock.path);
			if (
				sourceSnapshot.identity.dev !== afterLock.identity.dev ||
				sourceSnapshot.identity.ino !== afterLock.identity.ino ||
				sourceSnapshot.identity.size !== afterLock.identity.size ||
				sourceSnapshot.identity.mtimeNs !== afterLock.identity.mtimeNs ||
				sourceSnapshot.identity.sha256 !== afterLock.identity.sha256 ||
				sourceSnapshot.bytes.byteLength !== afterLock.identity.size
			)
				throw new Error("source_changed");
		}

		if (!existing) {
			try {
				revalidatePickerConsent(scope, afterLock, expectedIdentity);
				lock.assertOwned();
				heldFence.assertOwned();
				await copyManagedFileNoReplace(afterLock.path, destination, sourceSnapshot, scopeRoot(scope));
				heldFence.assertOwned();
			} catch (error) {
				if ((error as Error).message !== "destination_conflict") throw error;
			}
		}

		// Artifact files, directories, and the transcript must be durable before a receipt can grant shadow authority.
		scopeRoot(scope);
		if (manifest.length > 0) fsyncManagedArtifactTree(destination.slice(0, -6));
		lock.assertOwned();
		heldFence.assertOwned();
		const migrated = inspectCandidate(destination, "v2");
		if (
			"code" in migrated ||
			migrated.sessionId !== afterLock.sessionId ||
			migrated.cwd !== afterLock.cwd ||
			migrated.identity.sha256 !== afterLock.identity.sha256 ||
			!manifestMatches(destination, manifest)
		)
			throw new Error("durability_failed");

		if (detachedArtifacts) {
			revalidatePickerConsent(scope, afterLock, expectedIdentity);
			scopeRoot(scope);
			restoreDetachedArtifactRoot(detachedArtifacts, sourceArtifactCleanup);
			detachedArtifacts = undefined;
		}

		lock.assertOwned();
		heldFence.assertOwned();
		await ManagedSessionScopeTestHooks.afterMigrationDestinationPublished?.({
			sourcePath: afterLock.path,
			destinationPath: migrated.path,
		});
		lock.assertOwned();
		heldFence.assertOwned();
		const latest = validateCandidateForScope(scope, afterLock);
		if (!latest || !sameCandidate(latest, afterLock) || !manifestMatches(afterLock.path, manifest))
			return {
				kind: "error",
				code: "source_changed",
				message: "The legacy candidate or its artifacts changed before migration commit.",
			};

		for (const state of ["published", "committed"] as const) {
			const receipt = receiptPathFor(scope, afterLock, state);
			try {
				revalidatePickerConsent(scope, afterLock, expectedIdentity);
				lock.assertOwned();
				heldFence.assertOwned();
				await publishManagedFileNoReplace(
					receipt,
					migrationReceipt(
						scope,
						lock,
						state,
						afterLock,
						migrated,
						manifest,
						artifactPlan
							? {
									path: artifactPlan.originalPath,
									detachedPath: artifactPlan.detachedPath,
									identity: artifactPlan.identity,
									tree: artifactPlan.tree,
									role: "detached_artifact_root",
								}
							: undefined,
						sourceArtifactCleanup,
					),
					assertPublicationConsent,
					scopeRoot(scope),
				);
			} catch (error) {
				if ((error as Error).message !== "destination_conflict") throw error;
			}
		}

		const receipt = receiptPathFor(scope, afterLock);
		lock.assertOwned();
		heldFence.assertOwned();
		if (!receiptMatches(receipt, afterLock, migrated, scope))
			return {
				kind: "error",
				code: "durability_failed",
				message: "The migration receipt does not bind the copied v2 transcript and artifacts.",
			};

		revalidatePickerConsent(scope, afterLock, expectedIdentity);
		await ManagedSessionScopeTestHooks.afterMigrationCommitted?.({
			sourcePath: afterLock.path,
			destinationPath: migrated.path,
		});
		heldFence.assertOwned();
		lock.assertOwned();
		scopeRoot(scope);
		await removeStagedReceipts(scope, afterLock);
		return {
			kind: "opened",
			path: migrated.path,
			candidate: { ...migrated, migrationState: "migrated_v2" },
			migrated: true,
			...(openRecovery ? { recovery: openRecovery } : {}),
		};
	} catch (error) {
		try {
			if (detachedArtifacts) restoreDetachedArtifactRoot(detachedArtifacts, sourceArtifactCleanup);
		} catch {
			return {
				kind: "error",
				code: "durability_failed",
				message: "The detached legacy artifacts could not be restored without replacing a collision.",
			};
		}
		const code = expectedFailure(error);
		return {
			kind: "error",
			code,
			message:
				code === "artifact_capacity_exceeded"
					? `Legacy session artifacts exceed the migration capacity (${MANAGED_ARTIFACT_MAX_FILES.toLocaleString()} files or ${MANAGED_ARTIFACT_MAX_TOTAL_BYTES / 1024 / 1024} MiB).`
					: error instanceof Error
						? error.message
						: "Managed migration failed.",
		};
	} finally {
		await releaseManagedFences(destinationFence, lock);
	}
}

/**
 * Open a validated candidate for mutation. Legacy transcripts are copied exactly once
 * into v2 and retained at their original location; no transcript data is merged.
 */
export async function openManagedCandidateForWrite(
	scope: ManagedScope,
	candidate: ListedManagedCandidate,
	expectedIdentityOrMigrationPolicy: ResumeSessionIdentity | ManagedMigrationPolicy = "copy-retain",
	migrationPolicy: ManagedMigrationPolicy = typeof expectedIdentityOrMigrationPolicy === "string"
		? expectedIdentityOrMigrationPolicy
		: "copy-retain",
	authority?: ManagedCandidateWriteAuthority,
): Promise<ManagedOpenCandidateResult> {
	const bound = withContentDigest(candidate);
	if (!bound)
		return { kind: "error", code: "source_changed", message: "The managed candidate changed after it was listed." };
	try {
		return await openManagedCandidateForWriteInternal(
			scope,
			bound,
			expectedIdentityOrMigrationPolicy,
			migrationPolicy,
			authority,
		);
	} catch (error) {
		const code = expectedFailure(error);
		if (code === "migration_busy")
			return { kind: "error", code, message: error instanceof Error ? error.message : "migration_busy" };
		throw error;
	}
}

async function deleteManagedSessionCandidateInternal(
	scope: ManagedScope,
	candidate: ManagedCandidate,
	expected?: VerifiedManagedDeleteExpectation,
): Promise<ManagedDeleteCandidateResult> {
	try {
		if (hasUnsupportedLegacyOwnerTargetInternal(scope.directoryPath, candidate)) {
			const tombstonePath = path.join(
				managedInternalDirectory(scope),
				MANAGED_TOMBSTONES_DIRECTORY,
				`${stableOperationName(candidate)}.json`,
			);
			return {
				kind: "cleanup_pending",
				tombstonePath,
				phase: "artifacts",
				message: "task_artifact_owner_legacy_scope_unsupported",
				transcriptUnlinked: false,
			};
		}
	} catch (error) {
		const code = expectedFailure(error);
		return { kind: "error", code, message: error instanceof Error ? error.message : "Managed deletion failed." };
	}
	const prepared = await prepareManagedSessionScopeForWrite(
		scope,
		"default",
		undefined,
		expected ? undefined : candidate,
		undefined,
		expected ? { skipScopeRecovery: true } : undefined,
	);
	if (prepared.kind === "error")
		return {
			kind: "error",
			code: expectedFailure(new Error(prepared.code)),
			message: prepared.message,
		};
	let current = validateCandidateForScope(scope, candidate);
	const pairing = current ? receiptPair(scope, current) : undefined;
	if (pairing?.unresolved)
		return {
			kind: "error",
			code: "durability_not_provable",
			message:
				"The legacy migration receipt could not be paired across a Windows volume-serial change; both transcript copies remain unresolved.",
		};
	let paired = pairing?.paired;
	if (paired)
		assertOwnerTranscriptLocator({
			transcriptPath: paired.path,
			sessionId: paired.sessionId,
			transcriptIdentity: paired.identity,
		});
	const logical = expected
		? (current ?? candidate)
		: paired?.provenance === "legacy"
			? paired
			: (current ?? candidate);
	const existingTombstone = tombstonePathContaining(scope, candidate);
	const tombstone =
		existingTombstone ??
		path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY, `${stableOperationName(logical)}.json`);
	if (!current && !existingTombstone)
		return { kind: "error", code: "source_changed", message: "The managed candidate changed before deletion." };
	const operation = path.basename(tombstone, ".json");
	let lock: ManagedStorageLock | undefined;
	let destinationFence: ManagedStorageLock | undefined;
	let transcriptUnlinked = false;
	let spillRetry: ManagedRetryPointer | undefined;
	const cleanupPending = (phase: "artifacts" | "transcript", message: string): ManagedDeleteCandidateResult => ({
		kind: "cleanup_pending",
		tombstonePath: tombstone,
		phase,
		message,
		transcriptUnlinked,
	});
	const finish = async (result: ManagedDeleteCandidateResult): Promise<ManagedDeleteCandidateResult> => {
		try {
			await releaseManagedFences(destinationFence, lock);
		} catch (error) {
			// Only verified callers can consume the committed-unlink result. Ordinary
			// callers rely on the outer migration_busy mapping for a lost lock.
			if (!transcriptUnlinked || expected === undefined) throw error;
			return cleanupPending(
				"transcript",
				error instanceof Error ? error.message : "Managed deletion release failed.",
			);
		}
		return result;
	};
	try {
		lock = await acquireManagedOperationLocks(
			path.join(managedInternalDirectory(scope), MANAGED_LOCKS_DIRECTORY),
			[
				operation,
				stableOperationName(logical),
				legacyStableOperationName(logical),
				...(current ? [stableOperationName(current), legacyStableOperationName(current)] : []),
			],
			scopeRoot(scope),
		);
		destinationFence = await acquireManagedLock(
			path.join(managedInternalDirectory(scope), MANAGED_LOCKS_DIRECTORY),
			migrationDestinationFenceName(scope, candidate.path),
			scopeRoot(scope),
			"default",
			{ waitMs: 0 },
		);
		let targets = retiredTargets(scope, tombstone);
		if (expected) {
			expected.assertNoLiveOwner?.();
			if (targets !== undefined) throw new Error("source_changed");
			const lockedCurrent = validateCandidateForScope(scope, candidate);
			if (!lockedCurrent || !matchesVerifiedManagedDelete(lockedCurrent, expected))
				throw new Error("source_changed");
			current = lockedCurrent;
			paired = undefined;
			const lockedPairing = receiptPair(scope, current);
			if (lockedPairing.paired !== undefined) throw new Error("source_changed");
			if (lockedPairing.unresolved) throw new Error("durability_not_provable");
			assertFreshVerifiedManagedDelete(scope, current, tombstone);
		}
		if (current && pendingMigrationForDelete(scope, current, expected !== undefined))
			throw new Error("migration_busy");
		const initialTargets = targets ?? (current ? [current, ...(paired ? [paired] : [])] : []);
		if (initialTargets.some(target => hasUnsupportedLegacyOwnerTarget(scope, target)))
			return finish(cleanupPending("artifacts", "task_artifact_owner_legacy_scope_unsupported"));
		if (!targets) {
			if (!current) throw new Error("source_changed");
			const preparedTargets = await prepareManagedGcOwnerTargets(
				scope,
				[current, ...(paired ? [paired] : [])],
				lock,
				expected !== undefined,
			);
			lock.assertOwned();
			if (expected && (preparedTargets.length !== 1 || !matchesVerifiedManagedDelete(preparedTargets[0]!, expected)))
				throw new Error("source_changed");
			expected?.assertNoLiveOwner?.();
			const spillCleanup = expected?.spillAuthorization
				? bindManagedSpillJournal(expected.spillAuthorization, preparedTargets[0]!)
				: undefined;
			if (expected) {
				const file = preparedTargets[0]!.path;
				const parent = fs.lstatSync(path.dirname(file), { bigint: true });
				if (!parent.isDirectory()) throw new Error("source_changed");
				const generation = fs.lstatSync(file, { bigint: true });
				if (
					!generation.isFile() ||
					generation.nlink !== 1n ||
					generation.dev !== expected.identity.dev ||
					generation.ino !== expected.identity.ino
				)
					throw new Error("source_changed");
				const retry = {
					cwd: scope.canonicalCwd,
					operation,
					birth: String(generation.birthtimeNs),
					parentDev: String(parent.dev),
					parentIno: String(parent.ino),
				};
				spillRetry = spillRetryPointer(file, expected.sessionId, retry) ?? retry;
			}
			const publishedTargets: RetiredTarget[] = expected
				? [
						{
							...preparedTargets[0]!,
							...verifiedDeleteArtifactPolicy(
								preparedTargets[0]!,
								expected.identity,
								managedScopePlatform(scope),
							),
							...(spillCleanup ? { spillCleanup } : {}),
							...(spillRetry ? { spillRetry } : {}),
						},
					]
				: preparedTargets;
			try {
				await publishManagedTombstone(
					tombstone,
					{
						schemaVersion: spillCleanup ? VERIFIED_TOMBSTONE_SCHEMA_VERSION : RETIRED_TOMBSTONE_SCHEMA_VERSION,
						state: "retired",
						scope: scopeDigest(scope.platform, scope.canonicalCwd),
						targets: publishedTargets.map(target => {
							const directoryPath = path.dirname(target.path);
							const directoryIdentity =
								managedScopePlatform(scope) === "win32"
									? captureManagedDirectoryIdentity(
											directoryPath,
											fs.lstatSync(directoryPath, { bigint: true }),
											"win32",
											ManagedSessionScopeTestHooks.resolveDirectoryIdentity,
										)
									: undefined;
							const volumeGuid = directoryIdentity?.volumeGuid;
							const directoryFileId = directoryIdentity?.fileId;
							return {
								path: target.path,
								sessionId: target.sessionId,
								cwd: target.cwd,
								provenance: expected ? `verified-${target.provenance}` : target.provenance,
								...(volumeGuid === undefined ? {} : { volumeGuid }),
								...(directoryFileId === undefined ? {} : { directoryFileId }),
								identity: target.identity,
								...(target.artifactsAbsentAtAuthorization
									? { artifactsAbsentAtAuthorization: true as const }
									: {}),
								...(target.expectedArtifactsIdentity
									? { expectedArtifactsIdentity: target.expectedArtifactsIdentity }
									: {}),
								...(target.expectedArtifactsTree
									? { expectedArtifactsTree: target.expectedArtifactsTree }
									: {}),
								...(target.taskArtifactOwnerDeletionEvidence
									? { taskArtifactOwnerDeletionEvidence: target.taskArtifactOwnerDeletionEvidence }
									: {}),
								...(target.spillCleanup ? { spillCleanup: target.spillCleanup } : {}),
								...(target.spillRetry ? { spillRetry: target.spillRetry } : {}),
							};
						}),
					},
					lock.assertOwned,
				);
			} catch (error) {
				if ((error as Error).message !== "destination_conflict") throw error;
				if (expected) throw new Error("source_changed");
			}
			const persistedTargets = retiredTargets(scope, tombstone);
			if (!persistedTargets) throw new Error("durability_failed");
			if (expected) {
				if (
					preparedTargets.length !== 1 ||
					persistedTargets.length !== 1 ||
					!matchesVerifiedManagedDeleteRecord(persistedTargets[0]!, publishedTargets[0]!)
				)
					throw new Error("source_changed");
				const lockedPairing = receiptPair(scope, current);
				if (lockedPairing.paired !== undefined) throw new Error("source_changed");
				if (lockedPairing.unresolved) throw new Error("durability_not_provable");
				const diskCurrent = validateCandidateForScope(scope, current);
				if (!diskCurrent || !matchesVerifiedManagedDelete(diskCurrent, expected)) throw new Error("source_changed");
				assertFreshVerifiedManagedDelete(scope, diskCurrent, tombstone, {});
				current = diskCurrent;
				paired = undefined;
			}
			targets = persistedTargets;
		}
		// A fresh approval already prepared the owner before publication. Only the
		// ordinary recovery path can reconstruct owner state from a retired record.
		if (!expected) targets = await prepareManagedGcOwnerTargets(scope, targets, lock);
		let deletedAny = false;
		for (const target of targets) {
			lock.assertOwned();
			const pending = expected ? undefined : pendingCleanupReceipt(scope, tombstone, target);
			const observedPending = pending
				? probePlannedCleanupDetach(tombstone, target, pending, managedScopePlatform(scope))
				: undefined;
			try {
				fs.lstatSync(target.path);
			} catch (error) {
				if (expected) throw new Error("source_changed");
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					if (!observedPending && target.taskArtifactOwnerDeletionEvidence) {
						if (!pending?.taskArtifactOwnerTranscriptDeleted)
							return finish(cleanupPending("artifacts", "task_artifact_owner_transcript_deletion_unverified"));
						const artifactsEvidence = cleanupArtifactsRemovedEvidence(
							scope,
							tombstone,
							target,
							pending.artifactsRemovedAttempt ?? pending.attempt,
						);
						if (
							!artifactsEvidence ||
							!cleanupRootsAbsent(
								tombstone,
								target,
								pending,
								artifactsEvidence.retainedArtifactsRootPath,
								managedScopePlatform(scope),
							)
						)
							return finish(cleanupPending("artifacts", "task_artifact_owner_retirement_pending"));
						const orphanRemoval = await managedGcPreparedRemovalFence(scope, target);
						if (orphanRemoval) assertManagedGcRemovalAbsent(scope, orphanRemoval.fence, target.path);
						const ownerProgress = await retireManagedGcOwnerAfterArtifacts(
							scope,
							target,
							targets,
							lock,
							orphanRemoval?.fence,
						);
						if (ownerProgress.state === "pending" || ownerProgress.state === "payload_retired")
							return finish(
								cleanupPending("artifacts", ownerProgress.message ?? "task_artifact_owner_retirement_pending"),
							);
						fsyncManagedParent(target.path);
						const completion = await publishCleanupCompleted(scope, tombstone, target, lock);
						if (!completion.completed) return finish(cleanupPending("transcript", completion.message));
						continue;
					}
					if (!observedPending) continue;
					const artifactsEvidence = cleanupArtifactsRemovedEvidence(
						scope,
						tombstone,
						target,
						observedPending.artifactsRemovedAttempt ?? observedPending.attempt,
					);
					if (
						artifactsEvidence &&
						cleanupRootsAbsent(
							tombstone,
							target,
							observedPending,
							artifactsEvidence.retainedArtifactsRootPath,
							managedScopePlatform(scope),
						) &&
						(!target.taskArtifactOwnerDeletionEvidence || pending?.taskArtifactOwnerTranscriptDeleted === true)
					) {
						const orphanRemoval = await managedGcPreparedRemovalFence(scope, target);
						if (orphanRemoval) assertManagedGcRemovalAbsent(scope, orphanRemoval.fence, target.path);
						const ownerProgress = await retireManagedGcOwnerAfterArtifacts(
							scope,
							target,
							targets,
							lock,
							orphanRemoval?.fence,
						);
						if (ownerProgress.state === "pending" || ownerProgress.state === "payload_retired")
							return finish(
								cleanupPending("artifacts", ownerProgress.message ?? "task_artifact_owner_retirement_pending"),
							);
						fsyncManagedParent(target.path);
						const completion = await publishCleanupCompleted(scope, tombstone, target, lock);
						if (!completion.completed) return finish(cleanupPending("transcript", completion.message));
						continue;
					}
					if (target.taskArtifactOwnerDeletionEvidence && !observedPending.detachedTranscriptPath)
						return finish(cleanupPending("artifacts", "task_artifact_owner_transcript_deletion_unverified"));
				} else throw error;
			}
			if (!expected && (await cleanupCompleted(scope, tombstone, target))) continue;
			deletedAny = true;
			const verified = observedPending ? target : validateCandidateForScope(scope, target);
			if (!verified || !sameCandidate(verified, target)) throw new Error("source_changed");
			const verifiedPair = expected ? receiptPair(scope, verified) : undefined;
			if (
				expected &&
				(observedPending ||
					!matchesVerifiedManagedDelete(verified, expected) ||
					verifiedPair?.paired !== undefined ||
					verifiedPair?.unresolved)
			)
				throw new Error(
					verifiedPair?.unresolved && verifiedPair.paired === undefined
						? "durability_not_provable"
						: "source_changed",
				);
			const discoveredDetach =
				!!observedPending &&
				(observedPending.detachedArtifactsPath !== pending?.detachedArtifactsPath ||
					observedPending.detachedTranscriptPath !== pending?.detachedTranscriptPath);
			let active =
				discoveredDetach || (observedPending && requiresFreshCleanupPlan(observedPending))
					? nextCleanupReceipt(target, observedPending, false, managedScopePlatform(scope))
					: (observedPending ?? nextCleanupReceipt(target, undefined, false, managedScopePlatform(scope)));
			const initialArtifactsRemovedAttempt =
				pending?.artifactsRemovedAttempt ?? active.artifactsRemovedAttempt ?? pending?.attempt ?? active.attempt;
			const initialArtifactsRemoved =
				!expected && cleanupArtifactsRemoved(scope, tombstone, target, initialArtifactsRemovedAttempt);
			const initialRetainedProof = initialArtifactsRemoved
				? cleanupArtifactsRemovedReceipt(scope, tombstone, target, initialArtifactsRemovedAttempt)
				: undefined;
			// A new pending attempt must still reference the attempt that proved removal.
			if (initialArtifactsRemoved) active = { ...active, artifactsRemovedAttempt: initialArtifactsRemovedAttempt };
			const initialRetainedAbsent = retainedArtifactsAbsentEvidence(initialRetainedProof);
			if (
				initialRetainedProof &&
				active.detachedArtifactsPath !== undefined &&
				active.detachedArtifactsPath !== initialRetainedProof.path
			)
				throw new Error("durability_failed");
			if (initialRetainedProof)
				active = {
					...active,
					expectedArtifactsIdentity: target.expectedArtifactsIdentity ?? initialRetainedProof.identity,
					expectedArtifactsTree: initialRetainedProof.tree,
					detachedArtifactsPath: initialRetainedProof.path,
					artifactsPayloadDurable: true,
				};
			const preparedRemoval = await managedGcPreparedRemovalFence(scope, target);
			const managedArtifactsRemoved =
				!expected &&
				cleanupArtifactsRemoved(
					scope,
					tombstone,
					target,
					pending?.artifactsRemovedAttempt ?? active.artifactsRemovedAttempt ?? pending?.attempt ?? active.attempt,
				);
			const artifactsPhaseComplete =
				managedArtifactsRemoved || (preparedRemoval?.state !== undefined && preparedRemoval.state !== "prepared");
			if (preparedRemoval) {
				if (artifactsPhaseComplete) assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
				else
					assertManagedGcPreparedPreamble(
						scope,
						preparedRemoval,
						target.path,
						managedGcPendingArtifactNames(scope, [active, observedPending], initialRetainedProof),
					);
			}
			if (!observedPending || discoveredDetach || requiresFreshCleanupPlan(observedPending))
				await publishCleanupPending(scope, tombstone, active, lock, expected !== undefined);
			const initialTarget = observedPending?.detachedTranscriptPath
				? target
				: validateCandidateForScope(scope, target);
			if (!initialTarget) throw new Error("source_changed");
			if (expected) {
				if (!matchesVerifiedManagedDelete(initialTarget, expected)) throw new Error("source_changed");
				assertFreshVerifiedManagedDelete(scope, initialTarget, tombstone, {
					pending: cleanupReceiptPath(tombstone, target, "pending", active.attempt),
				});
			}
			let ownerProgress = await managedGcOwnerProgressBeforeDelete(
				scope,
				target,
				targets,
				managedArtifactsRemoved,
				lock,
				preparedRemoval?.fence,
			);
			if (ownerProgress.state === "pending")
				return finish(
					cleanupPending("artifacts", ownerProgress.message ?? "task_artifact_owner_retirement_pending"),
				);
			let deletion = await deleteSessionVerifiedWithFence(
				"direct",
				"initial",
				lock,
				{
					sessionsRoot: scope.sessionsRoot,
					transcriptPath: target.path,
					sessionId: target.sessionId,
					cwd: target.cwd,
					transcriptIdentity: {
						...initialTarget.identity,
						nlink: fs.lstatSync(observedPending?.detachedTranscriptPath ?? target.path, { bigint: true }).nlink,
					},
					transcriptParentIdentity: (() => {
						const parent = fs.lstatSync(path.dirname(target.path), { bigint: true });
						return { dev: canonicalDeviceId(parent.dev, managedScopePlatform(scope)), ino: parent.ino };
					})(),
					expectedArtifactsIdentity: initialRetainedProof?.identity ?? active.expectedArtifactsIdentity,
					expectedArtifactsTree: initialRetainedProof?.tree ?? active.expectedArtifactsTree,
					detachedArtifactsPath: initialRetainedProof
						? initialRetainedProof.path
						: (active.detachedArtifactsPath ?? observedPending?.detachedArtifactsPath),
					...(initialRetainedAbsent ? { detachedArtifactsAbsentAtAuthorization: true as const } : {}),
					...(active.artifactsAbsentAtAuthorization ? { artifactsAbsentAtAuthorization: true as const } : {}),
					detachedTranscriptPath:
						active.detachedTranscriptPath ??
						observedPending?.detachedTranscriptPath ??
						(pending && fs.existsSync(pending.plannedTranscriptPath) ? pending.plannedTranscriptPath : undefined),
					retainedArtifactsSuccessorPath: active.retainedArtifactsSuccessorPath,
					retainedArtifactsPlaceholderPath: active.retainedArtifactsPlaceholderPath,
					retainedArtifactsUnknownPath: active.retainedArtifactsUnknownPath,
					retainedTranscriptSuccessorPath: active.retainedTranscriptSuccessorPath,
					retainedTranscriptPlaceholderPath: active.retainedTranscriptPlaceholderPath,
					retainedTranscriptUnknownPath: active.retainedTranscriptUnknownPath,
					plannedArtifactsPath: active.plannedArtifactsPath,
					plannedTranscriptPath: active.plannedTranscriptPath,
					...(preparedRemoval ? { legacyArtifactGcFence: preparedRemoval.fence } : {}),
					...(initialArtifactsRemoved ? { artifactsRemoved: true as const } : {}),
				},
				scope,
				target,
				undefined,
				initialArtifactsRemoved
					? receiptBoundScrubbedArtifactsVerifier(scope, tombstone, target, initialArtifactsRemovedAttempt)
					: undefined,
				initialArtifactsRemoved
					? preparedRemoval
						? () => {
								transcriptDeletionAuthorityVerifier(scope, tombstone, target, initialArtifactsRemovedAttempt)();
								assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
							}
						: transcriptDeletionAuthorityVerifier(scope, tombstone, target, initialArtifactsRemovedAttempt)
					: preparedRemoval
						? managedGcPreparedArtifactEffectVerifier(
								scope,
								preparedRemoval,
								target.path,
								managedGcPendingArtifactNames(scope, [active, observedPending], initialRetainedProof),
								active.plannedArtifactsPath,
							)
						: undefined,
			);
			if (deletion.kind === "deleted") transcriptUnlinked = true;
			if (deletion.kind === "artifacts_removed") {
				await publishManagedGcArtifactsRemoved(scope, target, lock, preparedRemoval?.fence);
				await publishCleanupArtifactsRemoved(scope, tombstone, active, lock);
				ownerProgress = await retireManagedGcOwnerAfterArtifacts(
					scope,
					target,
					targets,
					lock,
					preparedRemoval?.fence,
				);
				if (ownerProgress.state === "pending")
					return finish(
						cleanupPending("artifacts", ownerProgress.message ?? "task_artifact_owner_retirement_pending"),
					);
				const retainedProof = cleanupArtifactsRemovedReceipt(scope, tombstone, target, active.attempt);
				active = {
					...active,
					artifactsRemovedAttempt: active.attempt,
					...(retainedProof ? { detachedArtifactsPath: retainedProof.path } : {}),
				};
				const retainedArtifactsAbsent = retainedArtifactsAbsentEvidence(retainedProof);
				const detachedTranscriptPath = active.detachedTranscriptPath ?? observedPending?.detachedTranscriptPath;
				const refreshedTarget = detachedTranscriptPath ? target : validateCandidateForScope(scope, target);
				if (!refreshedTarget) throw new Error("source_changed");
				if (expected && !detachedTranscriptPath && !matchesVerifiedManagedDelete(refreshedTarget, expected))
					throw new Error("source_changed");
				deletion = await deleteSessionVerifiedWithFence(
					"direct",
					"transcript-after-artifacts-removed",
					lock,
					{
						sessionsRoot: scope.sessionsRoot,
						transcriptPath: target.path,
						sessionId: target.sessionId,
						cwd: target.cwd,
						transcriptIdentity: {
							...refreshedTarget.identity,
							nlink: fs.lstatSync(detachedTranscriptPath ?? target.path, { bigint: true }).nlink,
						},
						plannedArtifactsPath: active.plannedArtifactsPath,
						plannedTranscriptPath: active.plannedTranscriptPath,
						...(active.artifactsAbsentAtAuthorization ? { artifactsAbsentAtAuthorization: true as const } : {}),
						detachedTranscriptPath: active.detachedTranscriptPath ?? observedPending?.detachedTranscriptPath,
						...(retainedProof
							? {
									expectedArtifactsIdentity: retainedProof.identity,
									expectedArtifactsTree: retainedProof.tree,
									detachedArtifactsPath: retainedProof.path,
									...(retainedArtifactsAbsent
										? { detachedArtifactsAbsentAtAuthorization: true as const }
										: {}),
								}
							: {}),
						retainedArtifactsSuccessorPath: active.retainedArtifactsSuccessorPath,
						retainedArtifactsPlaceholderPath: active.retainedArtifactsPlaceholderPath,
						retainedArtifactsUnknownPath: active.retainedArtifactsUnknownPath,
						retainedTranscriptSuccessorPath: active.retainedTranscriptSuccessorPath,
						retainedTranscriptPlaceholderPath: active.retainedTranscriptPlaceholderPath,
						retainedTranscriptUnknownPath: active.retainedTranscriptUnknownPath,
						...(preparedRemoval ? { legacyArtifactGcFence: preparedRemoval.fence } : {}),
						artifactsRemoved: true,
					},
					scope,
					target,
					retainedProof
						? cleanupArtifactsRemovedVerifier(
								scope,
								tombstone,
								target,
								active.artifactsRemovedAttempt ?? active.attempt,
							)
						: undefined,
					retainedProof
						? receiptBoundScrubbedArtifactsVerifier(
								scope,
								tombstone,
								target,
								active.artifactsRemovedAttempt ?? active.attempt,
							)
						: undefined,
					preparedRemoval
						? () => {
								transcriptDeletionAuthorityVerifier(
									scope,
									tombstone,
									target,
									active.artifactsRemovedAttempt ?? active.attempt,
								)();
								assertManagedGcRemovalAbsent(scope, preparedRemoval.fence, target.path);
							}
						: transcriptDeletionAuthorityVerifier(
								scope,
								tombstone,
								target,
								active.artifactsRemovedAttempt ?? active.attempt,
							),
				);
				if (deletion.kind === "deleted") transcriptUnlinked = true;
			}
			if (deletion.kind === "cleanup_pending") {
				if (deletion.phase === "task_artifact_owner") {
					ownerProgress = await persistManagedGcStorageOwnerDisposition(
						scope,
						target,
						deletion,
						lock,
						preparedRemoval?.fence,
					);
					return finish(cleanupPending("artifacts", ownerProgress.message ?? deletion.error.message));
				}
				assertAuthorizedCleanupPending(target, active, deletion);
				const retry = nextCleanupReceipt(target, active, false, managedScopePlatform(scope));
				let pendingEvidence = cleanupPendingEvidence(retry, active, deletion);
				await publishCleanupPending(scope, tombstone, pendingEvidence, lock);
				if (deletion.phase === "artifacts") {
					if (
						(deletion.artifactsPayloadDurable === true &&
							retainedArtifactPayloadAbsent(deletion.detachedArtifactsPath)) ||
						(deletion.detachedArtifactsPath === active.plannedArtifactsPath &&
							!retainedArtifactPayloadAbsent(deletion.detachedArtifactsPath))
					) {
						({ deletion, pendingEvidence } = await continueDetachedArtifactCleanup(
							scope,
							tombstone,
							target,
							pendingEvidence,
							observedPending?.detachedTranscriptPath,
							lock,
							"direct",
							preparedRemoval?.fence,
						));
						if (deletion.kind === "deleted") transcriptUnlinked = true;
					}
					if (
						deletion.kind === "cleanup_pending" &&
						deletion.phase === "artifacts" &&
						(deletion.artifactsPayloadDurable !== true ||
							!retainedArtifactPayloadAbsent(deletion.detachedArtifactsPath))
					)
						return finish(
							cleanupPending(
								deletion.phase,
								"Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
							),
						);
					await publishManagedGcArtifactsRemoved(scope, target, lock, preparedRemoval?.fence);
					await publishCleanupArtifactsRemoved(scope, tombstone, pendingEvidence, lock);
					ownerProgress = await retireManagedGcOwnerAfterArtifacts(
						scope,
						target,
						targets,
						lock,
						preparedRemoval?.fence,
					);
					if (ownerProgress.state === "pending")
						return finish(
							cleanupPending("artifacts", ownerProgress.message ?? "task_artifact_owner_retirement_pending"),
						);
					const retainedProof = cleanupArtifactsRemovedReceipt(scope, tombstone, target, pendingEvidence.attempt);
					if (!retainedProof) throw new Error("durability_failed");
					pendingEvidence = {
						...pendingEvidence,
						artifactsRemovedAttempt: pendingEvidence.attempt,
						detachedArtifactsPath: retainedProof.path,
					};
					const retainedArtifactsAbsent = retainedArtifactsAbsentEvidence(retainedProof);
					deletion = await deleteSessionVerifiedWithFence(
						"direct",
						"transcript-after-artifacts-removed",
						lock,
						{
							sessionsRoot: scope.sessionsRoot,
							transcriptPath: target.path,
							sessionId: target.sessionId,
							cwd: target.cwd,
							transcriptIdentity: {
								...target.identity,
								nlink: fs.lstatSync(
									pendingEvidence.detachedTranscriptPath ??
										observedPending?.detachedTranscriptPath ??
										target.path,
									{ bigint: true },
								).nlink,
							},
							plannedArtifactsPath: pendingEvidence.plannedArtifactsPath,
							plannedTranscriptPath: pendingEvidence.plannedTranscriptPath,
							...(pendingEvidence.artifactsAbsentAtAuthorization
								? { artifactsAbsentAtAuthorization: true as const }
								: {}),
							detachedTranscriptPath:
								pendingEvidence.detachedTranscriptPath ?? observedPending?.detachedTranscriptPath,
							expectedArtifactsIdentity: retainedProof.identity,
							expectedArtifactsTree: retainedProof.tree,
							detachedArtifactsPath: retainedProof.path,
							...(retainedArtifactsAbsent ? { detachedArtifactsAbsentAtAuthorization: true as const } : {}),
							retainedArtifactsSuccessorPath: pendingEvidence.retainedArtifactsSuccessorPath,
							retainedArtifactsPlaceholderPath: pendingEvidence.retainedArtifactsPlaceholderPath,
							retainedArtifactsUnknownPath: pendingEvidence.retainedArtifactsUnknownPath,
							retainedTranscriptSuccessorPath: pendingEvidence.retainedTranscriptSuccessorPath,
							retainedTranscriptPlaceholderPath: pendingEvidence.retainedTranscriptPlaceholderPath,
							retainedTranscriptUnknownPath: pendingEvidence.retainedTranscriptUnknownPath,
							artifactsRemoved: true,
						},
						scope,
						target,
						cleanupArtifactsRemovedVerifier(
							scope,
							tombstone,
							target,
							pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
						),
						receiptBoundScrubbedArtifactsVerifier(
							scope,
							tombstone,
							target,
							pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
						),
						transcriptDeletionAuthorityVerifier(
							scope,
							tombstone,
							target,
							pendingEvidence.artifactsRemovedAttempt ?? pendingEvidence.attempt,
						),
					);
					if (deletion.kind === "deleted") transcriptUnlinked = true;
					if (deletion.kind === "cleanup_pending" && deletion.phase === "task_artifact_owner") {
						ownerProgress = await persistManagedGcStorageOwnerDisposition(
							scope,
							target,
							deletion,
							lock,
							preparedRemoval?.fence,
						);
						return finish(cleanupPending("artifacts", ownerProgress.message ?? deletion.error.message));
					}
					if (deletion.kind === "cleanup_pending") {
						if (
							deletion.phase !== "transcript" ||
							(deletion.detachedTranscriptPath !== pendingEvidence.plannedTranscriptPath &&
								deletion.transcriptPayloadDurable !== true)
						)
							throw new Error("durability_failed");
						const followup = nextCleanupReceipt(target, pendingEvidence, false, managedScopePlatform(scope));
						pendingEvidence = cleanupPendingEvidence(followup, pendingEvidence, deletion);
						await publishCleanupPending(scope, tombstone, pendingEvidence, lock);
					}
				}
				if (
					deletion.kind === "cleanup_pending" &&
					(deletion.phase !== "transcript" ||
						deletion.transcriptPayloadDurable !== true ||
						!cleanupRootsAbsent(
							tombstone,
							target,
							pendingEvidence,
							pendingEvidence.artifactsPayloadDurable === true &&
								pendingEvidence.detachedArtifactsPath &&
								retainedArtifactPayloadAbsent(pendingEvidence.detachedArtifactsPath)
								? pendingEvidence.detachedArtifactsPath
								: undefined,
							managedScopePlatform(scope),
						))
				)
					return finish(
						cleanupPending(
							ownerProgress.state === "payload_retired" ? "artifacts" : deletion.phase,
							ownerProgress.state === "payload_retired"
								? "task_artifact_owner_namespace_cleanup_pending"
								: deletion.error.message,
						),
					);
				// A retained transcript quarantine proves canonical absence and remains
				// identity-bound in the durable pending receipt.
			}
			if (deletion.kind === "deleted")
				await persistManagedOwnerTranscriptDeletion(scope, tombstone, target, active, lock, deletion);
			const ownerDisposition = await taskArtifactOwnerTranscriptResult(scope, target, lock);
			if (ownerDisposition === "payload_retired")
				return finish(cleanupPending("artifacts", "task_artifact_owner_namespace_cleanup_pending"));
			if (target.taskArtifactOwnerDeletionEvidence && ownerDisposition !== "retired")
				return finish(cleanupPending("artifacts", "task_artifact_owner_retirement_pending"));
			if (
				target.taskArtifactOwnerDeletionEvidence &&
				!pendingCleanupReceipt(scope, tombstone, target)?.taskArtifactOwnerTranscriptDeleted
			)
				return finish(cleanupPending("transcript", "task_artifact_owner_transcript_deletion_unverified"));
			fsyncManagedParent(target.path);
			const completion = await publishCleanupCompleted(scope, tombstone, target, lock);
			if (!completion.completed) return finish(cleanupPending("transcript", completion.message));
		}
		return finish({ kind: deletedAny ? "deleted" : "already_deleted", tombstonePath: tombstone });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Managed deletion failed.";
		if (transcriptUnlinked) return finish(cleanupPending("transcript", message));
		const code = expectedFailure(error);
		return finish({ kind: "error", code, message });
	}
}

/** Tombstone a verified managed candidate before exact-identity deletion. */
export async function deleteManagedSessionCandidate(
	scope: ManagedScope,
	candidate: ListedManagedCandidate,
	expected?: VerifiedManagedDeleteExpectation,
): Promise<ManagedDeleteCandidateResult> {
	const bound = withContentDigest(candidate);
	if (!bound)
		return { kind: "error", code: "source_changed", message: "The managed candidate changed before deletion." };
	try {
		return await deleteManagedSessionCandidateInternal(scope, bound, expected);
	} catch (error) {
		const code = expectedFailure(error);
		if (code === "migration_busy")
			return { kind: "error", code, message: error instanceof Error ? error.message : "migration_busy" };
		throw error;
	}
}
