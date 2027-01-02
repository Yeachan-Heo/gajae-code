import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import {
	exactRemoveDirectoryTree,
	type NativeBrokerRestartIntent,
	type NativeDirectoryTreeSnapshot,
	snapshotDirectoryTree,
} from "@gajae-code/natives";
import { logger, resolveEquivalentPath, resolveExistingEquivalentPath } from "@gajae-code/utils";
import packageJson from "../../../package.json" with { type: "json" };
import { FileLockAcquireError, withFileLock } from "../../config/file-lock";
import type { ModelProfileErrorDetails } from "../../config/model-profile-contract";
import {
	type GjcLaunchWorktreePlan,
	inspectLaunchWorktreeOwnership,
	planLaunchWorktree,
	reconcileInterruptedLaunchWorktree,
	releasePreparedWorktreeBackup,
} from "../../gjc-runtime/launch-worktree";
import { type LaunchWorktreeReservation, reserveLaunchWorktree } from "../../gjc-runtime/launch-worktree-reservation";
import { readExistingStateForMutation, withWorkflowStateLock } from "../../gjc-runtime/state-writer";
import {
	ensureHostSessionStorageIdentity,
	hostSessionStorageBindingsMatch,
	loadHostSessionStorage,
	resolveConfiguredHostSessionStorageModule,
	resolveCurrentHostSessionStorageIdentity,
} from "../../session/host-session-storage";
import { SessionManager } from "../../session/session-manager";
import type { SessionOwnerHolderSummary } from "../../session/session-ownership";
import type {
	TaskArtifactOwnerDeletionEvidence,
	TaskArtifactOwnerRetirementContinuation,
} from "../../session/task-artifact-owner-codec";
import { lifecycleFingerprint, lifecycleRequestIdentity, SdkClient, SdkClientError } from "../client";
import {
	BROKER_RUNTIME_ABORT_CAPABILITY_FIELD,
	BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD,
	BROKER_RUNTIME_REVISE_CAPABILITY_FIELD,
} from "../host/control/runtime-gate";
import { createDefaultSdkHostModelResolver, type SdkHostModelResolver } from "../host/model-pin";
import {
	INHERITED_CONTEXT_INSTALL_V2,
	INHERITED_PROJECT_PLUGIN_POLICY,
	type InheritedContext,
	inheritedContextForVersion,
	inheritedContextFrame,
	inheritedContextGrantsProcessExecution,
	inheritedLaunchPolicy,
	SCOPED_SEED_ABORT_OPERATION,
	scopedSeedAbortInput,
} from "../inherited-context";
import { normalizeSdkRevisionInput, type SdkRevisionInput } from "../protocol/revision-contracts";
import {
	EXPECTED_SDK_RUN_TOKEN_PATTERN,
	TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY,
} from "../protocol/terminal-abort-contract";
import { getSecureLocalAuthority } from "../secure-local-authority";
import { canonicalServiceRootDigest } from "../service-artifact-paths";
import {
	type DirectoryMigrationPolicy,
	listManagedSessionCandidates,
	resolveManagedSessionScope,
} from "../session-directory";
import { isCanonicalSessionId } from "../session-id";
import {
	SESSION_LIST_SAVED_SESSION_OMISSION_DETAIL_CODES,
	type SessionListSavedSessionOmission,
	type SessionListSavedSessionOmissionDetailCode,
	type SessionListSavedSessionRecap,
	sessionListSavedSessionRecap,
} from "../session-list";
import {
	cloneSpawnRelation,
	SPAWN_RELATION_VERSION,
	type SpawnRelationV1,
	spawnRelationId,
} from "../subsession-relation";
import {
	type BrokerExitMode,
	type BrokerExitReason,
	type BrokerExitRecord,
	type BrokerFenceReason,
	type BrokerStopRequest,
	writeBrokerExitRecord,
} from "./broker-exit";
import { canonicalJson } from "./canonical-json";
import {
	BROKER_HEARTBEAT_TTL_MS,
	type BrokerDiscovery,
	type BrokerPublicationObservation,
	brokerDiscoveryPath,
	brokerProcessIncarnation,
	heartbeatBrokerDiscoveryRetained,
	isPidAlive,
	newBrokerToken,
	publishBrokerDiscovery,
	type RedactedBrokerDiscovery,
	type RetainedBrokerDiscovery,
	readBrokerDiscovery,
	readBrokerRestartIntent,
	redactBrokerDiscovery,
	rollbackBrokerDiscoveryIfCurrent,
	writeAcpParentBootstrap,
} from "./discovery";
import {
	endpointIncarnation,
	matchesIndexedEndpointFile,
	matchesSpawnPin,
	readEndpointFile,
	type SpawnHostRegistration,
} from "./endpoint-authority";
import {
	deriveIdempotencyIdentity,
	deriveLegacyIdentity,
	deriveLegacyTargetIdentity,
	deriveScopedIdempotencyIdentity,
	getBrokerIdentityKey,
	MAX_SPAWN_IDEMPOTENCY_KEY_LENGTH,
} from "./identity";
import { UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL } from "./launch-environment-provenance";
import {
	brokerHostSessionStorageModule,
	canonicalDeleteLocatorPath,
	executeLifecycle,
	hasSessionLifecycleFailureEvidence,
	hasSessionLifecycleReadiness,
	hasSessionLifecycleStartupCommit,
	type LifecycleFailureArtifact,
	markLifecycleRequestReceived,
	prepareBrokerLaunchWorktree,
	prepareSpawnChildHostLaunchWithHostStorageProbe,
	processIncarnationForBroker,
	readSessionLifecycleFailure,
	resolveHostStoredSavedSession,
	supportsEphemeralSessions,
	validateBrokerModelPresetSync,
	writeEffectMarker,
} from "./lifecycle";
import {
	type LifecycleDurableEffectsReceipt,
	LifecycleLedger,
	type LifecycleLedgerEntry,
	type LifecycleStartupFailureReceipt,
	type LifecycleState,
	type TerminalReadBack,
} from "./lifecycle-ledger";
import { brokerLockHostIdentity } from "./lock-host-identity";
import { type BrokerLockRefusalCode, BrokerLockRefusedError } from "./lock-refusal";
import {
	cancelManagedTasks,
	createManagedDomainBinding,
	currentManagedRevision,
	defineManagedTaskGraph,
	inspectManagedAttemptByNativeIdentity,
	loadManagedDomainBinding,
	loadManagedEnrollmentRecord,
	lookupManagedAttemptByNativeIdentity,
	type ManagedAttemptRef,
	type ManagedDomainBinding,
	type ManagedEnrollmentRecord,
	type ManagedTaskAttempt,
	managedAttemptRefMatches,
	managedIdentity,
	managedNativeVector,
	managedTaskDomainPath,
	markManagedEnrollmentEstablished,
	markManagedEnrollmentPending,
	markManagedEnrollmentPublishing,
	observeOrAdmitManagedTask,
	recordManagedEnrollment,
	recordManagedNativeObservation,
	restoreManagedAttemptRefs,
	reviseManagedTaskGraph,
	transactManagedTaskDomain,
	validateManagedTaskDomain,
	withManagedNativeEffectAuthorized,
} from "./managed-task-dag";
import { reconcileRunningManagedVerification, verifyManagedTaskAttempt } from "./managed-task-verification";
import { createMasterCapabilityVerifier, readEndpoint } from "./master-capability";
import { UnsupportedProjectPluginPolicyError, verifyParentCapability } from "./parent-capability";
import { type BrokerConnectionIdentity, type ParentConnectionLease, ParentConnections } from "./parent-connections";
import {
	isProcessIncarnation,
	observeProcess,
	observeProcessIncarnation,
	type ProcessIncarnationObservation,
} from "./process-incarnation";
import {
	armPublicationLivenessWatchdog,
	disarmPublicationLivenessWatchdog,
	notePublicationLivenessLoop,
	notePublicationLivenessProven,
	publicationLivenessWatchdogLost,
	syncPublicationLivenessGrace,
} from "./publication-liveness-watchdog";
import { sdkInternalRuntimeImage } from "./runtime";
import {
	canonicalSessionCwd,
	type IndexedSession,
	isSessionAuthorityEligible,
	SessionExitReceiptAmbiguousError,
	type SessionExitReceiptFilter,
	SessionIndex,
	type SessionList,
	sessionIndexStartupLockOptions,
	sessionWorktreeRoot,
} from "./session-index";
import {
	type ResolvedScopeV1,
	resolveScopeRequest,
	ScopeRequestValidationError,
	scopeMatchesLocator,
	scopeRequestV1,
} from "./session-scope";
import {
	type MasterCapabilityVerifier,
	type SeedDeliveryV2,
	SpawnAuthorityStore,
	type SpawnAuthorityV1,
	type SpawnClaimDecision,
	type SpawnClaimV2,
	type SpawnLaunchRecovery,
	type SpawnLifecycleOwner,
	type SpawnOwnerRecord,
	type SpawnRelationRecord,
	type SpawnSubstrateFailure,
	type SpawnSubstrateProof,
	type SpawnSubstrateProvider,
	type SpawnWorktreeIntentV1,
} from "./spawn-authority";
import { createSpawnSubstrateProvider } from "./spawn-substrate";
import { SESSION_INDEX_EVENT_VERSION } from "./state-version";
import type { BrokerTaskArtifactOwnerRetirementDisposition } from "./task-artifact-owner-validation";
import { BrokerTransport } from "./transport";
import { worktreeOccupant } from "./worktree-occupancy";

export interface BrokerSettings {
	agentDir: string;
	packageGeneration?: string;
	/** Whether the launcher verified the embedded launch environment's project provenance. */
	embeddedLaunchEnvVerified?: boolean;
	/** Published runtime image; tests inject one to model a vanished executable. */
	runtime?: string;
	port?: number;
	heartbeatTtlMs?: number;
	/** Broker-owned migration policy. Client lifecycle frames cannot select it. */
	resolveDirectoryMigration?: (_cwd: string) => Promise<DirectoryMigrationPolicy>;
	/** Exact managed-substrate authority. Tests inject an in-memory provider. */
	spawnSubstrateProvider?: SpawnSubstrateProvider;
	/** Ordered Q26 host control seam; production uses exact endpoint attachments. */
	spawnPromptLayer?: SpawnPromptLayer;
	/** Live-only, host-mediated capability verifier. It retains no request input. */
	masterCapabilityVerifier?: MasterCapabilityVerifier;
	/** Grace before an orphaned spawn child closes; schema-bounded in production. */
	masterOrphanGraceMs?: number;
	/**
	 * How long a headless spawn host that acknowledged an endpoint `session.close`
	 * may take to exit before the substrate close escalates. Defaults to the host's
	 * own postmortem cleanup deadline.
	 */
	spawnHostCloseGraceMs?: number;
	/**
	 * Grace before a broker nobody is left to use exits on its own. The clock only
	 * runs while the index proves no live session host and no open spawn authority,
	 * so a broker whose client died without closing exits instead of holding its
	 * port, its publication, and its lock for the life of the machine.
	 */
	abandonedGraceMs?: number;
	/**
	 * Whether this broker may end itself once nobody is left to use it. Only the
	 * detached autostart entry point enables this: an operator-supervised
	 * `gjc sdk broker run` service owns its own lifetime, and its supervisor reads an
	 * owned-root completion as a clean exit, so self-reaping would quietly retire a
	 * service that was meant to keep serving.
	 */
	reapWhenAbandoned?: boolean;
	/** Host model resolver override for lifecycle tests and embedders. */
	resolveModelPin?: SdkHostModelResolver;
	/**
	 * Exact restart request this process instance is the authorized successor
	 * for. Set only by the real `broker-internal` entry point from its own
	 * `GJC_BROKER_RESTART_REQUEST` environment read — never inferred here from
	 * `process.env` directly, so the value this broker publishes is exactly the
	 * value its launcher decided, with no cast/assumed tag in between.
	 */
	restartRequestId?: string;
	/** Cancel bootstrap before retained publication when the owning CLI receives a signal. */
	startupAbortSignal?: AbortSignal;
	/** Monotonic checkpoint deadline, leaving time for retained publication. */
	startupCheckpointDeadline?: number;
	/** Called synchronously when retained publication establishes broker readiness. */
	onStartupReady?: () => void;
	/** Test-only delay after session checkpoint to verify unpublished discovery ownership. */
	startupPrePublicationDelayMs?: number;
	/** Test-only notification at the cached-discovery, pre-publication boundary. */
	startupPrePublicationTestHook?: () => Promise<void>;
	/** Test-only delay hook after discovery rename and before retained publication authority. */
	startupAfterDiscoveryWriteTestHook?: () => Promise<void>;
	/** Test-only delay after publication to exercise signal handoff ordering. */
	startupPostPublicationDelayMs?: number;
}

type ResolvedBrokerSettings = {
	agentDir: string;
	packageGeneration: string;
	embeddedLaunchEnvVerified: boolean;
	runtime?: string;
	port: number;
	heartbeatTtlMs: number;
	resolveDirectoryMigration: (_cwd: string) => Promise<DirectoryMigrationPolicy>;
	masterCapabilityVerifier?: MasterCapabilityVerifier;
	spawnSubstrateProvider?: SpawnSubstrateProvider;
	spawnPromptLayer?: SpawnPromptLayer;
	masterOrphanGraceMs: number;
	spawnHostCloseGraceMs: number;
	abandonedGraceMs: number;
	reapWhenAbandoned: boolean;
	restartRequestId?: string;
};
export function resolveBrokerPackageGeneration(): string {
	const v = (packageJson as { version?: unknown }).version;
	return typeof v === "string" && v.length > 0 ? v : "unknown";
}

function modelResolutionCwd(input: Record<string, unknown>): string | undefined {
	const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
	if (!cwd) return undefined;
	const target = input.target;
	if (!target || typeof target !== "object" || Array.isArray(target)) return cwd;
	const worktree = (target as Record<string, unknown>).worktree;
	if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) return cwd;
	if ((worktree as Record<string, unknown>).enabled !== true) return cwd;
	const name = (worktree as Record<string, unknown>).name;
	const planned =
		typeof name === "string" && name.length > 0
			? planLaunchWorktree(cwd, { enabled: true, detached: false, name })
			: planLaunchWorktree(cwd, { enabled: true, detached: true, name: null });
	return planned.enabled ? path.resolve(planned.worktreePath) : cwd;
}

export type BrokerErrorCode =
	| "idempotency_conflict"
	| "legacy_lifecycle_ambiguous"
	| "terminal_uncertain"
	| "broker_restarting"
	| "unavailable"
	| "endpoint_stale"
	| "resource_gone"
	| "invalid_input"
	| "spawn_failed"
	| "ready_then_exited"
	| "endpoint_unreadable"
	| "startup_admission_timeout"
	| "startup_admission_refused"
	| "readiness_timeout"
	| "worktree_preparation_timeout"
	| "dependency_preparation_timeout"
	| "worktree_in_use"
	| "incarnation_unavailable"
	| "close_refused"
	| "busy"
	| "not_found"
	| "live_session"
	| "cleanup_pending"
	| (string & {});

export type BrokerCleanupIdentity = {
	dev: string;
	ino: string;
	nlink?: string;
	size: number;
	mtimeNs: string;
	sha256: string;
};

/** Exact retry evidence; detached paths are managed-receipt references, never caller authority. */
export type BrokerLifecycleCleanupFile = {
	/** Original lifecycle-owned path, retained only for exact identity validation. */
	path: string;
	identity: BrokerCleanupIdentity;
	/** Monotonic append-only cleanup attempt. */
	attempt?: number;
	/** Immutable no-replace quarantine destination persisted before native detach. */
	plannedPath: string;
	/** Native-returned detached path, persisted after a failed post-detach cleanup. */
	detachedPath?: string;
	/** Append-only terminal proof for this exact artifact; completed entries are never retried. */
	completed?: true;
};

/** Durable root-tree authority for broker artifact cleanup. */
export type BrokerArtifactTree = {
	identity: BrokerCleanupIdentity;
	snapshot: NativeDirectoryTreeSnapshot;
	plannedPath: string;
	detachedPath?: string;
	completed?: true;
};

export type BrokerCleanupEvidence = {
	phase: "artifacts" | "transcript" | "metadata" | "lifecycle";
	cleanupReceiptVersion?: 1;
	/** Delete cleanup replayed through the configured host session store instead of managed files. */
	hostStorage?: true;
	/** Trusted module specifier of the host store that owns this receipt; replay refuses any other provider. */
	hostStorageModule?: string;
	/** Effective-store identity persisted with the receipt; replay refuses a different backend behind the module. */
	hostStorageIdentity?: string;
	/** Ledger-bound deletion target; never reconstructed from a retry request. */
	sessionsRoot?: string;
	transcriptPath?: string;
	cwd?: string;
	metadataRoot?: string;
	sessionId?: string;
	artifactsIdentity?: BrokerCleanupIdentity;
	transcriptIdentity?: BrokerCleanupIdentity;
	transcriptParentIdentity?: { dev: string; ino: string };
	/** Identity-bound lifecycle metadataker retained when exact cleanup is deferred. */
	metadataIdentity?: BrokerCleanupIdentity;
	metadataPath?: string;
	/** Monotonic append-only cleanup attempt. */
	metadataAttempt?: number;
	/** No-replace quarantine destination persisted before lifecycle metadata detach. */
	plannedMetadataPath?: string;
	/** Native-returned metadata quarantine path retained until identity-bound reconciliation succeeds. */
	detachedMetadataPath?: string;
	/** Append-only terminal proof for lifecycle metadata cleanup. */
	metadataCompleted?: true;
	detachedArtifactsPath?: string;
	retainedArtifactsSuccessorPath?: string;
	retainedArtifactsPlaceholderPath?: string;
	retainedArtifactsUnknownPath?: string;
	retainedArtifactsSideAuthority?: "none" | "retained";
	detachedTranscriptPath?: string;
	retainedTranscriptSuccessorPath?: string;
	retainedTranscriptPlaceholderPath?: string;
	retainedTranscriptUnknownPath?: string;
	/** Immutable task-artifact owner authority captured before the first deletion effect. */
	taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
	/** Latest exact native remnant; it never replaces the original deletion evidence. */
	taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
	/** Strict owner-only wire disposition, decoded only with its separately stored evidence. */
	taskArtifactOwnerRetirementOutcome?: BrokerTaskArtifactOwnerRetirementDisposition;
	taskArtifactOwnerPayloadRetired?: true;
	taskArtifactOwnerNamespaceRetained?: true;
	taskArtifactOwnerRetired?: true;
	/** Durable fact that transcript retirement completed while the owner namespace remains. */
	taskArtifactOwnerTranscriptDeleted?: true;
	/** Stable artifacts-phase owner refusal diagnostic. */
	taskArtifactOwnerCleanupError?: string;
	/** Durable proof that artifact cleanup completed before transcript mutation. */
	artifactsRemoved?: boolean;
	artifactsAbsentAtAuthorization?: true;
	/** Preauthorized no-replace artifact quarantine path persisted before detach. */
	plannedArtifactsPath?: string;
	/** Identity-bound artifact tree authority persisted before broker detach and replayed exactly. */
	artifactTree?: BrokerArtifactTree;
	/** Preauthorized no-replace transcript quarantine path persisted before detach. */
	plannedTranscriptPath?: string;
	/** Fully identity-bound startup-failure cleanup plan, persisted before any detach. */
	lifecycleFiles?: BrokerLifecycleCleanupFile[];
	lifecycleParentIdentity?: { dev: string; ino: string };
	/** Delete metadata receipts authorize only the canonicalker/ready sibling pair. */
	lifecycleDeleteMetadata?: true;
};
export type BrokerResponse =
	| { ok: true; result?: unknown; indexSeq?: number }
	| {
			ok: false;
			error: {
				code: BrokerErrorCode;
				message: string;
				details?: ModelProfileErrorDetails | SpawnSubstrateFailure | Record<string, unknown>;
				/** `live_session` from `session.resume` or `session.delete`: the process that holds the session (single-owner). */
				holder?: SessionOwnerHolderSummary;
				endpoint?: "unavailable";
				cleanup?: BrokerCleanupEvidence;
			};
			indexSeq?: number;
			durableEffects?: LifecycleDurableEffectsReceipt;
			startupFailure?: LifecycleStartupFailureReceipt;
	  };
type VerifiedManagedOwner =
	| {
			kind: "verified";
			ownerSessionId: string;
			attestationEpoch: string;
			controlRoot: string;
			enrollmentId: string;
			worktrees: string[];
			aliases?: string[];
	  }
	| { kind: "denied"; response: BrokerResponse };
const error = (code: BrokerErrorCode, message: string): BrokerResponse => ({ ok: false, error: { code, message } });
const spawnFailureError = (failure: SpawnSubstrateFailure): BrokerResponse => ({
	ok: false,
	error: {
		code: "spawn_failed",
		message: `session.spawn substrate could not be safely established: ${failure.message}`,
		details: failure,
	},
});

function isCleanupPending(response: BrokerResponse): boolean {
	if (response.ok) return false;
	const error = (response as { error?: unknown }).error;
	if (typeof error !== "object" || error === null) return false;
	const value = error as { code?: unknown; cleanup?: unknown };
	return value.code === "cleanup_pending" && value.cleanup !== undefined;
}

function cleanupFromResponse(response: unknown): BrokerCleanupEvidence | undefined {
	if (!isBrokerResponse(response) || response.ok) return undefined;
	const error = (response as { error?: unknown }).error;
	if (typeof error !== "object" || error === null) return undefined;
	const cleanup = (error as { cleanup?: unknown }).cleanup;
	return cleanup && typeof cleanup === "object" ? (cleanup as BrokerCleanupEvidence) : undefined;
}
function pendingCleanupSessionId(response: BrokerResponse): string | undefined {
	if (response.ok) return undefined;
	const error = (response as { error?: unknown }).error;
	if (typeof error !== "object" || error === null) return undefined;
	const value = error as { code?: unknown; cleanup?: { sessionId?: unknown } };
	if (value.code !== "cleanup_pending") return undefined;
	return typeof value.cleanup?.sessionId === "string" ? value.cleanup.sessionId : undefined;
}

const LIFECYCLE_OPERATIONS = new Set([
	"session.release_idle",
	"session.create",
	"session.fork",
	"session.resume",
	"session.close",
	"session.delete",
	"session.reconcile_uncertain",
]);

function publicLifecycleLookupInput(
	input: Record<string, unknown>,
): { operation: "session.create"; target: Record<string, unknown> } | BrokerResponse {
	if (input.operation !== "session.create")
		return error("invalid_input", "session.lookup only supports operation session.create");
	const target = objectRecord(input.target);
	if (!target) return error("invalid_input", "session.lookup target must be an object");
	return { operation: "session.create", target };
}
/**
 * A `session.delete` refusal that leaves its key retryable, when the caller has also seen that the
 * attempt left the ledger row as it found it (every delete effect is preceded by an `effect_started`
 * transition). Before that transition the delete path emits these codes only for a live or held
 * session (`live_session`) and a claim that could not be checked (`unavailable`); its other
 * `unavailable` refusals follow an effect. A fresh request keeps its `accepted` binding. A cleanup
 * replay keeps its pending or uncertain receipt, which resumes once the holder is gone.
 */
function isRetryableDeleteRefusal(operation: string, response: BrokerResponse): boolean {
	return (
		operation === "session.delete" &&
		!response.ok &&
		(response.error.code === "live_session" || response.error.code === "unavailable")
	);
}
function lifecycleResponseState(response: BrokerResponse): LifecycleState {
	if (response.ok) return "terminal_ok";
	if (isCleanupPending(response)) return "effect_started";
	const error = (response as { error?: unknown }).error;
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "terminal_uncertain"
		? "terminal_uncertain"
		: "terminal_error";
}

export type InputNormalization = { input: Record<string, unknown> } | BrokerResponse;

type SessionListCursor = {
	sessions: IndexedSession[];
	indexSeq: number;
	warnings: string[];
	limit: number;
	offset: number;
	expiresAt: number;
	cwd?: string;
	scope?: ResolvedScopeV1;
	observedAt?: string;
};

const SESSION_LIST_DEFAULT_LIMIT = 100;
const SESSION_LIST_MAX_LIMIT = 100;
const SESSION_LIST_CURSOR_TTL_MS = 15 * 60 * 1_000;
const SESSION_LIST_MAX_CURSORS = 32;
type SpawnInFlight = {
	completion: Promise<BrokerResponse>;
	resolve: (response: BrokerResponse) => void;
	claimId?: string;
	phase?: SpawnClaimV2["state"];
	managedRequestHash?: string;
};

export type SpawnPromptDispatch =
	| { kind: "accepted"; commandId: string; turnId: string; acceptedAt: number }
	| { kind: "pre_send_rejected" }
	| { kind: "uncertain" };

export type SpawnQ26Reconciliation = {
	status: "admitted" | "accepted" | "in_flight" | "terminal_ok" | "failed" | "unknown";
	clientRef?: string;
	commandId?: string;
	turnId?: string;
	acceptedAt?: number;
};

/**
 * Exact registration a spawn waits for, bounded by `deadlineAt`: the original
 * semantic readiness deadline, or a later one for the single post-deadline
 * recheck after the host published readiness.
 */
export interface SpawnRegistrationRequest {
	childId: string;
	cwd: string;
	stateRoot: string;
	/** Resolved SDK host (not the managed supervisor); registration must match it exactly. */
	owner: SpawnLifecycleOwner;
	effectMarker: string;
	deadlineAt: number;
	/**
	 * Set only for the post-deadline recheck. The host already registered and
	 * published readiness, so the outcome can be decided before `deadlineAt`: the
	 * wait ends as soon as `decided()` resolves true (a readable failure receipt,
	 * or an owner that provably exited), including while waiting for the index lock.
	 * A completed read showing the host's recorded row no longer matches stops the
	 * index reads, and the refusal then waits for `decided()` or the bound, because
	 * a rolling-back host unregisters before its failure receipt is readable.
	 * Polled every {@link SPAWN_LATE_RECHECK_PROBE_MS}.
	 */
	recheck?: { decided: () => Promise<boolean> };
}

/**
 * Why a spawn admission saw no matching registration:
 * - `absent`: a completed index read near the deadline held no endpoint row for
 *   the child, and no later attempt failed or was abandoned;
 * - `mismatch`: an endpoint row for the child exists but fails the exact
 *   identity, authority, or liveness predicate;
 * - `inconclusive`: absence is unproven: no read completed near the deadline,
 *   or a later attempt could not read the index in time (queue or lock wait, or
 *   a read error);
 * - `unconfirmed`: (flow driver only) a matching registration was observed after
 *   the deadline, but readiness was not confirmed and no startup failure appeared.
 */
export type SpawnRegistrationMiss = "absent" | "mismatch" | "inconclusive" | "unconfirmed";

export type SpawnRegistrationResult =
	| { ok: true; registration: SpawnHostRegistration & { lifecycleRequestId: string } }
	| { ok: false; reason?: SpawnRegistrationMiss };

/** Q26-only host control seam. It never receives or returns durable request material. */
export interface SpawnPromptLayer {
	/**
	 * May be called a second time, once, with a later deadline after a
	 * non-mismatch miss when the host published readiness; must be idempotent.
	 */
	awaitRegistration(input: SpawnRegistrationRequest): Promise<SpawnRegistrationResult>;
	dispatch(input: {
		sessionId: string;
		task: string;
		clientRef: string;
		/** Endpoint identity proven at registration; implementations must not talk to another endpoint. */
		pinned: SpawnHostRegistration;
		signal?: AbortSignal;
	}): Promise<SpawnPromptDispatch>;
	reconcile(input: {
		sessionId: string;
		clientRef: string;
		pinned: SpawnHostRegistration;
	}): Promise<SpawnQ26Reconciliation>;
	/**
	 * Ask the exact pinned host to close itself through its authenticated endpoint.
	 * `accepted` means the host acknowledged `session.close`; anything else leaves the
	 * close to the substrate provider. Production uses the endpoint attachment.
	 */
	close?(input: { sessionId: string; pinned: SpawnHostRegistration }): Promise<"accepted" | "unavailable">;
}

type SpawnAdmissionInput = {
	parent?: { connection: BrokerConnectionIdentity; lease: ParentConnectionLease; context: InheritedContext };
	task: string;
	masterCapability: string;
	ownerSessionId: string;
	attestationEpoch: string;
	cwd: string;
	modelId?: string;
	modelPreset?: string;
	managedAttempt?: ManagedAttemptRef;
	managedBinding?: ManagedDomainBinding;
	managedNativeVector?: string;
	label?: string;
	spawningToolCallId?: string;
	worktreePlan?: GjcLaunchWorktreePlan;
	worktreeName?: string;
	worktreeReceipt?: { created: boolean; reused: boolean; branch?: string };
};

function parentWorktreePlan(
	input: Record<string, unknown>,
	cwd: string,
): { plan: GjcLaunchWorktreePlan; name?: string } | undefined | BrokerResponse {
	const value = input.worktree;
	if (value === undefined || value === false) return undefined;
	let name: string | undefined;
	if (value === true) {
		// anonymous detached worktree
	} else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		if (!Object.keys(record).every(key => key === "name"))
			return error("invalid_input", "worktree accepts only { name? }.");
		if (record.name !== undefined) {
			if (typeof record.name !== "string" || record.name.trim().length === 0 || record.name.length > 256)
				return error("invalid_input", "worktree.name must be a nonempty name of at most 256 characters.");
			name = record.name.trim();
		}
	} else {
		return error("invalid_input", "worktree must be a boolean or { name? }.");
	}
	try {
		const planned = planLaunchWorktree(
			cwd,
			name === undefined ? { enabled: true, detached: true, name: null } : { enabled: true, detached: false, name },
		);
		if (!planned.enabled) return error("invalid_input", "Lifecycle worktree target is invalid.");
		return { plan: planned, ...(name === undefined ? {} : { name }) };
	} catch (caught) {
		return error(
			"invalid_input",
			`Unable to plan lifecycle worktree: ${caught instanceof Error ? caught.message : String(caught)}`,
		);
	}
}

function claimWorktreeIntent(plan: GjcLaunchWorktreePlan): SpawnWorktreeIntentV1 {
	const ownership = inspectLaunchWorktreeOwnership(plan);
	return {
		version: 1,
		repoRoot: path.resolve(plan.repoRoot),
		worktreePath: path.resolve(plan.worktreePath),
		detached: plan.detached,
		baseRef: plan.baseRef,
		...(plan.branchName ? { branchName: plan.branchName } : {}),
		existedBefore: ownership.existedBefore,
		branchExistedBefore: ownership.branchExistedBefore,
		ownershipProof: randomBytes(24).toString("base64url"),
	};
}

function worktreePlanFromIntent(intent: SpawnWorktreeIntentV1): GjcLaunchWorktreePlan {
	return {
		enabled: true,
		repoRoot: intent.repoRoot,
		worktreePath: intent.worktreePath,
		detached: intent.detached,
		baseRef: intent.baseRef,
		branchName: intent.branchName ?? null,
		...(intent.ownershipProof === undefined ? {} : { ownershipProof: intent.ownershipProof }),
	};
}

/**
 * Clean up the exact worktree effect an interrupted prepared claim could own.
 * Returns false when cleanup is blocked or the worktree still holds user work;
 * the prepared claim must stay unresolved in that case.
 */
function reconcilePreparedWorktree(claim: SpawnClaimV2): boolean {
	const intent = claim.worktree;
	if (!intent) return true;
	const result = reconcileInterruptedLaunchWorktree(
		worktreePlanFromIntent(intent),
		{
			existedBefore: intent.existedBefore,
			branchExistedBefore: intent.branchExistedBefore,
		},
		{ suppressGitFilters: true },
	);
	// A foreign branch proves the worktree changed outside this claim; it does not prove
	// the preserved backup was restored, so retain the prepared claim rather than releasing it.
	return result === "absent" || result === "removed";
}

function parseSpawnInput(
	input: Record<string, unknown>,
	idempotencyKey: string | undefined,
): SpawnAdmissionInput | BrokerResponse {
	if (!idempotencyKey || idempotencyKey.length > MAX_SPAWN_IDEMPOTENCY_KEY_LENGTH)
		return error("invalid_input", "idempotencyKey is required for session.spawn");
	const allowed = new Set([
		"task",
		"prompt",
		"masterCapability",
		"ownerSessionId",
		"attestationEpoch",
		"cwd",
		"modelId",
		"modelPreset",
	]);
	if (Object.keys(input).some(key => !allowed.has(key)))
		return error("invalid_input", "session.spawn input is invalid");
	const task = input.task ?? input.prompt;
	if (
		typeof task !== "string" ||
		task.length === 0 ||
		task.length > 1_000_000 ||
		(input.task !== undefined && input.prompt !== undefined && input.task !== input.prompt)
	)
		return error("invalid_input", "session.spawn task is invalid");
	if (
		typeof input.masterCapability !== "string" ||
		input.masterCapability.length === 0 ||
		input.masterCapability.length > 16_384
	)
		return error("invalid_input", "session.spawn capability is invalid");
	if (
		typeof input.ownerSessionId !== "string" ||
		!isCanonicalSessionId(input.ownerSessionId) ||
		typeof input.attestationEpoch !== "string" ||
		input.attestationEpoch.length === 0 ||
		input.attestationEpoch.length > 512 ||
		typeof input.cwd !== "string" ||
		input.cwd.length === 0 ||
		(input.modelId !== undefined && (typeof input.modelId !== "string" || input.modelId.trim().length === 0)) ||
		(input.modelPreset !== undefined && (typeof input.modelPreset !== "string" || input.modelPreset.length === 0))
	)
		return error("invalid_input", "session.spawn input is invalid");
	return {
		task,
		masterCapability: input.masterCapability,
		ownerSessionId: input.ownerSessionId,
		attestationEpoch: input.attestationEpoch,
		cwd: path.resolve(input.cwd),
		...(typeof input.modelId === "string" ? { modelId: input.modelId.trim() } : {}),
		...(typeof input.modelPreset === "string" ? { modelPreset: input.modelPreset } : {}),
	};
}

function spawnBindingMac(
	key: string,
	admission: Pick<SpawnAdmissionInput, "ownerSessionId" | "attestationEpoch" | "cwd">,
	modelId: string | null,
	modelPreset: string | null,
): string {
	return createHmac("sha256", Buffer.from(key, "hex"))
		.update(
			canonicalJson({
				version: 1,
				operation: "session.spawn",
				ownerSessionId: admission.ownerSessionId,
				attestationEpoch: admission.attestationEpoch,
				cwd: admission.cwd,
				modelId,
				modelPreset,
			}),
		)
		.digest("hex");
}

function sessionListLimit(input: Record<string, unknown>): number | BrokerResponse {
	const limit = input.limit;
	if (limit === undefined) return SESSION_LIST_DEFAULT_LIMIT;
	if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_LIST_MAX_LIMIT)
		return error("invalid_input", `limit must be a safe integer from 1 to ${SESSION_LIST_MAX_LIMIT}`);
	return limit;
}

function savedSessionOmissionDetailCode(code: string): SessionListSavedSessionOmissionDetailCode | undefined {
	return SESSION_LIST_SAVED_SESSION_OMISSION_DETAIL_CODES.find(candidate => candidate === code);
}

function isBrokerResponse(value: unknown): value is BrokerResponse {
	return typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean";
}

const SPAWN_HOST_REGISTRATION_POLL_MS = 50;
/**
 * Bound for the single post-deadline registration observation after the host
 * published readiness. The largest observed overrun past the semantic deadline
 * was about 8.7 s (macOS, the global session index lock held by another
 * process), so 20 s covers it with more than 2x margin. No tighter bound exists
 * in the code: the lock itself retries for up to 60 s, which is far too long
 * to hold a spawn. 20 s stays well inside the budgets around it: a refused
 * spawn still answers around 28 s after the claim plus release, far below the
 * master CLI's 120 s spawn timeout, and the host applies no cutoff once its
 * startup committed. The recheck ends early on a readable failure receipt or an
 * owner that provably exited (OS-confirmed absence or a changed incarnation). A
 * decisive mismatch row stops the index reads but still waits for one of those
 * or the bound, since a rolling-back host unregisters before its receipt is
 * readable. An owner the OS cannot query or whose incarnation cannot be read,
 * or a row that fails only the read-time liveness check, keeps it open until it
 * is decided or the bound passes.
 */
const SPAWN_LATE_REGISTRATION_RECHECK_MS = 20_000;
/**
 * How often the recheck asks whether its outcome is already decided. The early
 * end only needs to beat the 20 s bound, and the OS observation is a
 * synchronous native call, so it runs coarser than the index poll.
 */
const SPAWN_LATE_RECHECK_PROBE_MS = 250;
const SPAWN_PROMPT_EXCHANGE_TIMEOUT_MS = 10_000;
const SPAWN_HOST_CLOSE_EXCHANGE_TIMEOUT_MS = 2_000;
/** Mirrors the host postmortem's default `GJC_CLEANUP_DEADLINE_MS`. */
const SPAWN_HOST_CLOSE_GRACE_MS = 5_000;
const MASTER_ORPHAN_GRACE_DEFAULT_MS = 120_000;
const BROKER_ABANDONED_GRACE_DEFAULT_MS = 120_000;
const MANAGED_CLOSE_WAIT_MS = 10_000;

function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
	const settled = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => settled.resolve(false), timeoutMs);
	void promise.then(
		() => {
			clearTimeout(timer);
			settled.resolve(true);
		},
		() => {
			clearTimeout(timer);
			settled.resolve(true);
		},
	);
	return settled.promise;
}

/** The five legs every usable pin must carry; a partial pin is missing authority. */
type CompleteSpawnPinAuthority = SpawnAuthorityV1 & {
	endpointGeneration: number;
	endpointPid: number;
	endpointIncarnation: string;
	endpointCwd: string;
	endpointStateRoot: string;
};

/**
 * A pin is COMPLETE or it is missing authority. The fields are optional in the
 * schema so older rows still reopen, but a partially populated pin carries
 * strictly weaker evidence than the exchange assumes: generation plus pid is
 * collidable across workspaces, so a partial pin must never be usable.
 */
function isCompleteSpawnPin(authority: SpawnAuthorityV1): authority is CompleteSpawnPinAuthority {
	return (
		authority.endpointGeneration !== undefined &&
		authority.endpointPid !== undefined &&
		authority.endpointIncarnation !== undefined &&
		authority.endpointCwd !== undefined &&
		authority.endpointStateRoot !== undefined
	);
}

/**
 * Rebuilds the proven child-endpoint pin from durable authority. Returns
 * undefined for a pre-pin or partially pinned row, which recovery must treat as
 * missing authority.
 */
function spawnPinFromAuthority(authority: SpawnAuthorityV1): SpawnHostRegistration | undefined {
	// A pin is COMPLETE or it is missing authority. The fields are optional in the
	// schema so older rows still reopen, but a partially populated pin carries
	// strictly weaker evidence than the exchange assumes: generation plus pid is
	// collidable across workspaces, so a partial pin must never be usable.
	if (!isCompleteSpawnPin(authority)) return undefined;
	return {
		sessionId: authority.childId,
		endpointGeneration: authority.endpointGeneration,
		pid: authority.endpointPid,
		processIncarnation: authority.endpointIncarnation,
		cwd: authority.endpointCwd,
		stateRoot: authority.endpointStateRoot,
	};
}

/**
 * The spawning master to show on a listed row, or undefined. Spawn authority is
 * keyed by session id, so the row's state root must also resolve to a canonical
 * root the child's host registered in: an ambiguous row cannot say which root it
 * describes, and a row from another root (the same id opened or resumed
 * elsewhere) is not the spawned host. Either carries no spawning master rather
 * than a wrong one. The recorded roots were resolved at registration; they are
 * never re-resolved here, because a symlinked root retargeted since then would
 * name a different directory.
 */
function spawnOwnerForRow(
	session: IndexedSession,
	owners: ReadonlyMap<string, SpawnOwnerRecord> | undefined,
): string | undefined {
	if (!isSessionAuthorityEligible(session)) return undefined;
	const owner = owners?.get(session.sessionId);
	if (owner === undefined || owner.stateRoots.size === 0) return undefined;
	return owner.stateRoots.has(resolveEquivalentPath(session.locator.stateRoot)) ? owner.ownerSessionId : undefined;
}

/**
 * The durable spawn relation to show on a listed row, or undefined. Relation
 * evidence is keyed by child session id, so the row must be unambiguous and its
 * canonical state root must match a root the child's host registered in; a row
 * from another root that reused the same id is not the spawned child.
 */
function spawnRelationForRow(
	session: IndexedSession,
	relations: ReadonlyMap<string, SpawnRelationRecord> | undefined,
): SpawnRelationV1 | undefined {
	if (!isSessionAuthorityEligible(session)) return undefined;
	const record = relations?.get(session.sessionId);
	if (record === undefined || record.stateRoots.size === 0) return undefined;
	return record.stateRoots.has(resolveEquivalentPath(session.locator.stateRoot)) ? record.relation : undefined;
}

/** Exact admission predicate for the child host row published after launch. */
export function spawnRegistrationMatches(
	candidate: IndexedSession,
	expected: { childId: string; cwd: string; stateRoot: string; owner: SpawnLifecycleOwner; effectMarker: string },
): boolean {
	return (
		candidate.sessionId === expected.childId &&
		// The registered row must be the resolved SDK host for this exact
		// lifecycle request, never the supervisor or a same-id stranger.
		candidate.pid === expected.owner.pid &&
		(candidate.hostIncarnation ?? candidate.processIncarnation) === expected.owner.incarnation &&
		candidate.lifecycleRequestId === expected.effectMarker &&
		candidate.endpointGeneration > 0 &&
		candidate.live &&
		!candidate.terminal &&
		!candidate.terminalUncertain &&
		// The child publishes a realpath-canonicalized locator while the launch
		// spec carries the caller's lexical spelling. Compare path identity so a
		// symlinked workspace (macOS /var vs /private/var) cannot strand a valid
		// registration behind different spellings.
		resolveEquivalentPath(candidate.locator.cwd) === resolveEquivalentPath(expected.cwd) &&
		resolveEquivalentPath(candidate.locator.stateRoot) === resolveEquivalentPath(expected.stateRoot)
	);
}

/**
 * One locked index read for the exact child host registration, scoped to the
 * awaited child so it probes only that child's rows. Throws when the read could
 * not start before `readStartDeadlineAt` or failed.
 */
async function readSpawnHostRegistration(
	index: SessionIndex,
	input: SpawnRegistrationRequest,
	readStartDeadlineAt: number,
	signal: AbortSignal | undefined,
): Promise<
	| { kind: "match"; registration: SpawnHostRegistration & { lifecycleRequestId: string } }
	| { kind: "mismatch"; decisive: boolean }
	| { kind: "absent" }
> {
	await index.refresh({ readStartDeadlineAt, signal });
	// The launch locator is authority: a same-id row registered by an
	// unrelated workspace must never be adopted as this spawn's child.
	const rows = index.listSessionIdentities(undefined, new Set([input.childId]));
	const row = rows.find(candidate => spawnRegistrationMatches(candidate, input));
	const incarnation = row?.hostIncarnation ?? row?.processIncarnation;
	// An incarnation-less row is incomplete endpoint evidence; a partial pin
	// previously just failed later at dispatch, so failing at registration keeps one boundary.
	if (row && incarnation !== undefined) {
		return {
			kind: "match",
			registration: {
				sessionId: row.sessionId,
				endpointGeneration: row.endpointGeneration,
				pid: row.pid,
				processIncarnation: incarnation,
				lifecycleRequestId: input.effectMarker,
				cwd: row.locator.cwd,
				stateRoot: row.locator.stateRoot,
			},
		};
	}
	if (!rows.some(candidate => candidate.sessionId === input.childId && candidate.endpointGeneration > 0))
		return { kind: "absent" };
	// Row content is append-only, but `live` is projected at read time from an
	// OS probe that can fail transiently, and from cross-root ambiguity that can
	// resolve when the other root terminates. A row that fails only on `live`
	// may match on the next read; any other mismatch (terminal, another pid,
	// incarnation, request or locator) cannot.
	return {
		kind: "mismatch",
		decisive: !rows.some(
			candidate => !candidate.live && spawnRegistrationMatches({ ...candidate, live: true }, input),
		),
	};
}

/**
 * Whether the spawned host's owner process provably exited: the OS confirms
 * the pid is absent, or it now names a process with another incarnation.
 * Every inconclusive observation (an unavailable addon, or a pid that cannot be
 * opened or queried, which `Process.fromPid` reports as `null` on Windows) is
 * not proof of exit.
 */
export function spawnOwnerProvablyExited(
	pid: number,
	expectedIncarnation: string,
	observe: (pid: number) => ProcessIncarnationObservation = observeProcessIncarnation,
): boolean {
	const observed = observe(pid);
	if (observed.status === "absent") return true;
	if (observed.status === "unknown") return false;
	return observed.incarnation !== expectedIncarnation;
}

/** Resolve when `decided` settles or `deadlineAt` passes, without leaving a timer behind. */
async function waitUntilDecidedOrDeadline(decided: Promise<void>, deadlineAt: number): Promise<void> {
	const remaining = deadlineAt - Date.now();
	if (remaining <= 0) return;
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([decided, new Promise<void>(resolve => (timer = setTimeout(resolve, remaining)))]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Poll the session index for the exact child host registration.
 *
 * Each read must begin before `deadlineAt`; waiting in the index queue or on the
 * machine-global lock never runs past it. A read that began in time is evaluated
 * even when it completes after the deadline: discarding it would reject a host
 * that registered in time only because the observer was slow. Admission still
 * requires the full predicate against that read, including current liveness and
 * incarnation, never just an early publication timestamp.
 *
 * A recheck (`input.recheck`) ends when its `decided()` probe turns true, so a
 * host that rolled back or died is refused without waiting out the recheck
 * bound. A decisive mismatch row stops the index reads, and the refusal then
 * waits only for that probe (or the bound), because a rolling-back host
 * unregisters before its failure receipt becomes readable.
 */
export async function awaitSpawnHostRegistration(
	index: SessionIndex,
	input: SpawnRegistrationRequest,
): Promise<SpawnRegistrationResult> {
	const deadline = input.deadlineAt;
	const recheck = input.recheck;
	// A child row seen once stays a mismatch: the index is append-only. Absence
	// is time-dependent, so it is reported only when a completed read near the
	// deadline saw no row and no later attempt failed or was abandoned;
	// otherwise the observation is inconclusive.
	let mismatchSeen = false;
	let absentCompletedAt: number | undefined;
	let failedSinceAbsent = false;
	const miss = (): SpawnRegistrationMiss => {
		if (mismatchSeen) return "mismatch";
		if (
			absentCompletedAt !== undefined &&
			!failedSinceAbsent &&
			absentCompletedAt >= deadline - 2 * SPAWN_HOST_REGISTRATION_POLL_MS
		)
			return "absent";
		return "inconclusive";
	};
	// The probe runs beside the reads so it can also cut short a wait for the
	// index lock held by another process; it never interrupts a read in progress.
	const stop = new AbortController();
	const decided = Promise.withResolvers<void>();
	if (recheck)
		void (async () => {
			while (!stop.signal.aborted) {
				let done = false;
				try {
					done = await recheck.decided();
				} catch {
					// An unreadable probe proves nothing; keep waiting within the bound.
				}
				if (done && !stop.signal.aborted) {
					stop.abort(new Error("Spawn registration recheck outcome decided"));
					decided.resolve();
					return;
				}
				await Promise.race([Bun.sleep(SPAWN_LATE_RECHECK_PROBE_MS), decided.promise]);
			}
		})();
	const ended = (): boolean => Date.now() >= deadline || stop.signal.aborted;
	try {
		for (;;) {
			if (!Number.isSafeInteger(deadline) || ended()) return { ok: false, reason: miss() };
			try {
				const read = await readSpawnHostRegistration(index, input, deadline, recheck ? stop.signal : undefined);
				if (read.kind === "match") return { ok: true, registration: read.registration };
				if (read.kind === "mismatch") {
					mismatchSeen = true;
					// The host appended its row before it published readiness, so a row
					// whose recorded content no longer matches cannot match on a later poll.
					// Stop reading the index, but a host rolling back unregisters before it
					// writes its failure receipt: wait (within the bound) for the probe to
					// see that receipt or the owner exit, so the refusal reports the
					// receipt rather than a timeout.
					if (recheck && read.decisive) {
						await waitUntilDecidedOrDeadline(decided.promise, deadline);
						return { ok: false, reason: "mismatch" };
					}
				} else {
					absentCompletedAt = Date.now();
					failedSinceAbsent = false;
				}
			} catch {
				// A queue or lock wait that reached the deadline or was cut short, or a transient read failure.
				failedSinceAbsent = true;
			}
			if (ended()) return { ok: false, reason: miss() };
			await Promise.race([
				Bun.sleep(Math.min(SPAWN_HOST_REGISTRATION_POLL_MS, deadline - Date.now())),
				decided.promise,
			]);
		}
	} finally {
		stop.abort();
		decided.resolve();
	}
}

/**
 * Host-side verdict for a registration the broker observed only after the
 * semantic deadline. Past the deadline the readiness marker alone proves
 * nothing: it becomes visible before the host's last cutoff check, and a host
 * that loses that check revokes it and writes its failure receipt, possibly
 * much later. Admission therefore needs the host's startup commit, which the
 * host writes only after startup can no longer roll back, together with the
 * owner and readiness markers naming this launch and the owner still being the
 * same live process. A readable failure receipt always wins; a receipt that is
 * present but unreadable or still being promoted is unknown evidence and
 * blocks admission until it resolves or the wait ends.
 *
 * The commit is irreversible, so one observation suffices even when the broker
 * observes it seconds late. `waitDeadlineAt` (termination start) bounds waiting
 * for a verdict that has not appeared; at least one read is always taken. A
 * host that never writes a commit (one that predates it, or whose write
 * failed) stays unconfirmed: the late path fails closed.
 */
async function awaitLateSpawnHostVerdict(
	stateRoot: string,
	childId: string,
	marker: { pid: number; incarnation: string; effectMarker: string },
	waitDeadlineAt: number,
	readIncarnation: (pid: number) => string | undefined,
): Promise<{ kind: "ready" } | { kind: "failed"; failure: LifecycleFailureArtifact } | { kind: "unconfirmed" }> {
	for (;;) {
		const committed =
			hasSessionLifecycleStartupCommit(stateRoot, childId, marker) &&
			(await hasSessionLifecycleReadiness(stateRoot, childId, marker)) &&
			readIncarnation(marker.pid) === marker.incarnation;
		// Read the failure last, so a receipt written after the reads above wins.
		const failure = await readSessionLifecycleFailure(stateRoot, childId, marker);
		if (failure) return { kind: "failed", failure };
		if (committed && !hasSessionLifecycleFailureEvidence(stateRoot, childId, marker)) return { kind: "ready" };
		const remaining = waitDeadlineAt - Date.now();
		if (remaining <= 0) return { kind: "unconfirmed" };
		await Bun.sleep(Math.min(SPAWN_HOST_REGISTRATION_POLL_MS, remaining));
	}
}

function spawnRegistrationMissMessage(reason: SpawnRegistrationMiss | undefined): string {
	switch (reason) {
		case "absent":
			return "session.spawn child host did not register before the bounded admission deadline (no registration row was observed near the deadline)";
		case "mismatch":
			return "session.spawn child host registration did not match the launched host identity, authority, or liveness";
		case "unconfirmed":
			return "session.spawn child host registered but did not confirm readiness before the bounded admission deadline";
		case "inconclusive":
			return "session.spawn child host registration could not be observed before the bounded admission deadline (the session index could not be read in time)";
		default:
			return "session.spawn child host did not register before the bounded admission deadline";
	}
}

/** Rebuilds the provider proof from durable authority facts only. */
function spawnProofFromAuthority(authority: SpawnAuthorityV1): SpawnSubstrateProof {
	return {
		substrateKind: authority.substrateKind,
		providerIdentity: authority.providerIdentity,
		...(authority.nativeSessionId === undefined ? {} : { nativeSessionId: authority.nativeSessionId }),
		...(authority.pid === undefined ? {} : { pid: authority.pid }),
		...(authority.processIncarnation === undefined ? {} : { processIncarnation: authority.processIncarnation }),
		...(authority.ownerGeneration === undefined ? {} : { ownerGeneration: authority.ownerGeneration }),
		...(authority.stateFileProof === undefined ? {} : { stateFileProof: authority.stateFileProof }),
	};
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function safeSpawnOpaque(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function q26FromResponse(value: unknown): SpawnQ26Reconciliation {
	const outer = objectRecord(value);
	const result = objectRecord(outer?.result) ?? outer;
	const rawStatus = result?.status;
	const status =
		rawStatus === "admitted" ||
		rawStatus === "accepted" ||
		rawStatus === "in_flight" ||
		rawStatus === "terminal_ok" ||
		rawStatus === "failed"
			? rawStatus
			: "unknown";
	return {
		status,
		...(safeSpawnOpaque(result?.clientRef) ? { clientRef: result.clientRef } : {}),
		...(safeSpawnOpaque(result?.commandId) ? { commandId: result.commandId } : {}),
		...(safeSpawnOpaque(result?.turnId) ? { turnId: result.turnId } : {}),
		...(typeof result?.acceptedAt === "number" && Number.isSafeInteger(result.acceptedAt) && result.acceptedAt >= 0
			? { acceptedAt: result.acceptedAt }
			: {}),
	};
}

function promptAcceptanceFromResponse(
	value: unknown,
	clientRef: string,
): { commandId: string; turnId: string } | undefined {
	const outer = objectRecord(value);
	const result = objectRecord(outer?.result) ?? outer;
	if (
		result?.accepted !== true ||
		!safeSpawnOpaque(result.commandId) ||
		!safeSpawnOpaque(result.turnId) ||
		(result.clientRef !== undefined && result.clientRef !== clientRef)
	)
		return undefined;
	return { commandId: result.commandId, turnId: result.turnId };
}
function normalizeAliasedString(
	input: Record<string, unknown>,
	canonical: string,
	aliases: readonly string[],
	normalize = (value: string) => value,
): { value: string | undefined; error?: string } {
	const supplied = [canonical, ...aliases].filter(name => input[name] !== undefined).map(name => input[name]);
	if (supplied.length === 0) return { value: undefined };
	if (supplied.some(value => typeof value !== "string" || value.length === 0))
		return { value: undefined, error: `${canonical} must be a non-empty string` };
	const values = supplied.map(value => normalize(value as string));
	if (values.some(value => value !== values[0])) return { value: undefined, error: `${canonical} aliases conflict` };
	return { value: values[0] };
}

const BROKER_TASK_ARTIFACT_OWNER_CLEANUP_FIELDS = [
	"taskArtifactOwnerDeletionEvidence",
	"taskArtifactOwnerRetirementContinuation",
	"taskArtifactOwnerRetirementOutcome",
	"taskArtifactOwnerPayloadRetired",
	"taskArtifactOwnerNamespaceRetained",
	"taskArtifactOwnerRetired",
	"taskArtifactOwnerTranscriptDeleted",
	"taskArtifactOwnerCleanupError",
] as const;

export function normalizeBrokerInput(operation: string, input: Record<string, unknown>): InputNormalization {
	if (input.parentSurface !== undefined)
		return error("invalid_input", "parentSurface is broker-issued and cannot be selected by clients.");
	if (input.acpParentCapability !== undefined)
		return error("invalid_input", "acpParentCapability is broker-issued and cannot be selected by clients.");
	if (operation === "session.revise") {
		const request = brokerSessionRevisionRequest(input);
		return isBrokerResponse(request) ? request : { input: { ...request } };
	}
	if (operation !== "session.revise" && input.body !== undefined)
		return error("invalid_input", "body is supported only by session.revise, not lifecycle history operations.");
	const normalized: Record<string, unknown> = { ...input };
	if (
		input.sourceEntryId !== undefined &&
		(operation !== "session.fork" ||
			(input.sourceEntryId !== null &&
				(typeof input.sourceEntryId !== "string" ||
					input.sourceEntryId.length === 0 ||
					input.sourceEntryId.length > 128 ||
					/[\u0000-\u001f\u007f]/u.test(input.sourceEntryId))))
	)
		return error("invalid_input", "sourceEntryId must select a bounded fork entry or null for the root.");
	const session = normalizeAliasedString(input, "sessionId", ["id"]);
	if (session.error) return error("invalid_input", session.error);
	if (session.value !== undefined) {
		if (!isCanonicalSessionId(session.value))
			return error("invalid_input", "sessionId must be a canonical safe identifier");
		normalized.sessionId = session.value;
		delete normalized.id;
	}
	const source = normalizeAliasedString(input, "sourceSessionId", ["sourceId"]);
	if (source.error) return error("invalid_input", source.error);
	if (source.value !== undefined) {
		if (!isCanonicalSessionId(source.value))
			return error("invalid_input", "sourceSessionId must be a canonical safe identifier");
		normalized.sourceSessionId = source.value;
		delete normalized.sourceId;
	}
	if (input.directoryMigration !== undefined)
		return error("invalid_input", "directoryMigration is broker-managed and cannot be selected by clients.");

	if (operation === "session.list") {
		const resolved = input.resolveSessionId;
		if (resolved !== undefined && (typeof resolved !== "string" || !isCanonicalSessionId(resolved)))
			return error("invalid_input", "resolveSessionId must be a canonical safe identifier");
		const cwd = input.cwd;
		if (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0))
			return error("invalid_input", "cwd must be a non-empty string");
		if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length === 0))
			return error("invalid_input", "cursor must be a non-empty opaque string");
		if (input.cursor !== undefined && resolved !== undefined)
			return error("invalid_input", "cursor cannot be combined with resolveSessionId");
		if (input.scope !== undefined && (cwd !== undefined || resolved !== undefined))
			return error("invalid_input", "scope cannot be combined with cwd or resolveSessionId");
		const limit = sessionListLimit(input);
		if (isBrokerResponse(limit)) return limit;
		if (input.scope !== undefined && !scopeRequestV1(input.scope) && input.cursor === undefined)
			return error("invalid_input", "scope must be a valid ScopeRequestV1");
		return { input: normalized };
	}
	if (
		operation !== "session.create" &&
		operation !== "session.fork" &&
		operation !== "session.resume" &&
		operation !== "session.close" &&
		operation !== "session.release_idle" &&
		operation !== "session.delete" &&
		operation !== "session.reconcile_uncertain"
	)
		return { input: normalized };

	const target =
		typeof input.target === "object" && input.target !== null && !Array.isArray(input.target)
			? (input.target as Record<string, unknown>)
			: undefined;
	const normalizeLifecycleDirectory = operation === "session.delete" ? canonicalDeleteLocatorPath : path.resolve;
	const cwd = normalizeAliasedString(
		{ cwd: input.cwd, path: input.path, targetPath: target?.path },
		"cwd",
		["path", "targetPath"],
		normalizeLifecycleDirectory,
	);
	if (cwd.error) return error("invalid_input", cwd.error);
	if (cwd.value !== undefined) {
		normalized.cwd = cwd.value;
		delete normalized.path;
	}
	const stateRoot = normalizeAliasedString(
		{ stateRoot: input.stateRoot, targetStateRoot: target?.stateRoot },
		"stateRoot",
		["targetStateRoot"],
		normalizeLifecycleDirectory,
	);
	if (stateRoot.error) return error("invalid_input", stateRoot.error);
	if (stateRoot.value !== undefined && (!cwd.value || stateRoot.value !== path.join(cwd.value, ".gjc", "state")))
		return error("invalid_input", "stateRoot must be the default .gjc/state for cwd.");
	if (cwd.value !== undefined) normalized.stateRoot = path.join(cwd.value, ".gjc", "state");
	else if (stateRoot.value !== undefined) return error("invalid_input", "stateRoot requires cwd.");

	if (operation === "session.delete") {
		const hasOwnerField = (value: unknown): boolean =>
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			BROKER_TASK_ARTIFACT_OWNER_CLEANUP_FIELDS.some(key => Object.hasOwn(value, key));
		if (hasOwnerField(input) || hasOwnerField(target) || hasOwnerField(input.cleanup))
			return error(
				"invalid_input",
				"Task-artifact owner cleanup state is broker-managed and cannot be supplied by clients.",
			);
	}
	if (target) {
		const normalizedTarget = { ...target };
		delete normalizedTarget.path;
		delete normalizedTarget.stateRoot;
		if (Object.keys(normalizedTarget).length > 0) normalized.target = normalizedTarget;
		else delete normalized.target;
	}
	if (operation === "session.delete") {
		const sessionPath = normalizeAliasedString(input, "sessionPath", [], canonicalDeleteLocatorPath);
		if (sessionPath.error) return error("invalid_input", sessionPath.error);
		if (sessionPath.value !== undefined) normalized.sessionPath = sessionPath.value;
	}
	return { input: normalized };
}
type TerminalPersistenceVerification =
	| { kind: "unverified" }
	| { kind: "verified" }
	| { kind: "uncertain"; mismatches: readonly string[] };

function verifyTerminalPersistence(
	readBack: TerminalReadBack,
	storedResponse: BrokerResponse,
	durableEffects: LifecycleDurableEffectsReceipt | undefined,
	startupFailure: LifecycleStartupFailureReceipt | undefined,
): TerminalPersistenceVerification {
	// An absent read-back is a verification failure, not evidence that the
	// operation itself is ambiguous. The terminal transition was already synced
	// before this read, so preserve its settled outcome and let a later reader
	// reconcile the durable row.
	if (readBack.kind === "absent") return { kind: "unverified" };
	// A *rejected* row is the opposite: the ledger holds something for this request
	// and refused it. That is damaged durable state, which previously fenced the
	// session and must keep fencing it — treating it as "not yet written" would let
	// a corrupt row clear the fence it exists to raise.
	if (readBack.kind === "rejected") return { kind: "uncertain", mismatches: [`readBack:${readBack.reason}`] };
	const persisted = readBack.entry;
	const optionalReceiptJson = (value: unknown): string | undefined =>
		value === undefined || value === null ? undefined : canonicalJson(value);
	// The field name is always present; only the two compared receipt renderings are
	// optional. Naming that shape keeps the mismatch list a plain string list.
	const comparisons: readonly (readonly [string, string | undefined, string | undefined])[] = [
		["response", canonicalJson(persisted.response), canonicalJson(storedResponse)],
		["durableEffects", optionalReceiptJson(persisted.durableEffects), optionalReceiptJson(durableEffects)],
		["startupFailure", optionalReceiptJson(persisted.startupFailure), optionalReceiptJson(startupFailure)],
	];
	const mismatches = comparisons.filter(([, actual, expected]) => actual !== expected).map(([field]) => field);
	return mismatches.length === 0 ? { kind: "verified" } : { kind: "uncertain", mismatches };
}

function credentialFreeLifecycleResponse(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(credentialFreeLifecycleResponse);
	if (value === null || typeof value !== "object") return value;
	const output: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
		if (
			key === BROKER_RUNTIME_ABORT_CAPABILITY_FIELD ||
			key === BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD ||
			key === BROKER_RUNTIME_REVISE_CAPABILITY_FIELD ||
			key === "token" ||
			key === "url" ||
			(key === "endpoint" && nested !== null && typeof nested === "object")
		)
			continue;
		output[key] = credentialFreeLifecycleResponse(nested);
	}
	return output;
}

type LifecycleReplayEndpoint = {
	endpoint: Record<string, unknown>;
	endpointGeneration: number;
	endpointIncarnation: string;
	pid: number;
	endpointMtimeMs: number;
};

type EndpointAuthority = { endpointGeneration?: number; endpointIncarnation?: string };
function expectedEndpointAuthority(input: Record<string, unknown>): EndpointAuthority | BrokerResponse {
	const endpointGeneration = input.endpointGeneration;
	const endpointIncarnation = input.endpointIncarnation;
	if (
		endpointGeneration !== undefined &&
		(typeof endpointGeneration !== "number" || !Number.isSafeInteger(endpointGeneration) || endpointGeneration <= 0)
	)
		return error("invalid_input", "endpointGeneration must be a positive safe integer");
	if (
		endpointIncarnation !== undefined &&
		(typeof endpointIncarnation !== "string" || !/^[a-f0-9]{64}$/.test(endpointIncarnation))
	)
		return error("invalid_input", "endpointIncarnation must be a SHA-256 hash");
	if (endpointIncarnation !== undefined && endpointGeneration === undefined)
		return error("invalid_input", "endpointIncarnation requires endpointGeneration");
	return { endpointGeneration, endpointIncarnation };
}
function matchesEndpointAuthority(record: IndexedSession, authority: EndpointAuthority): boolean {
	return (
		(authority.endpointGeneration === undefined || authority.endpointGeneration === record.endpointGeneration) &&
		(authority.endpointIncarnation === undefined ||
			authority.endpointIncarnation === endpointIncarnation(record, record.sessionId))
	);
}
function sameEndpointRecord(expected: IndexedSession, current: IndexedSession): boolean {
	return (
		current.live &&
		isSessionAuthorityEligible(current) &&
		current.endpointGeneration === expected.endpointGeneration &&
		current.pid === expected.pid &&
		current.endpointMtimeMs === expected.endpointMtimeMs &&
		(expected.endpointFileId === undefined || current.endpointFileId === expected.endpointFileId) &&
		(expected.processIncarnation === undefined || current.processIncarnation === expected.processIncarnation) &&
		(expected.hostIncarnation === undefined || current.hostIncarnation === expected.hostIncarnation) &&
		path.resolve(current.locator.cwd) === path.resolve(expected.locator.cwd) &&
		path.resolve(current.locator.stateRoot) === path.resolve(expected.locator.stateRoot)
	);
}

const BROKER_SESSION_CONTROL_FIELDS = new Set(["sessionId", "operation", "input", "confirm"]);
const BROKER_SESSION_CONTROL_ABORT_FIELDS = new Set([
	"mode",
	"scope",
	"operator",
	"expectedSdkRunToken",
	"expectedTurnId",
	"expectedHoldGeneration",
]);
const BROKER_SESSION_CONTROL_TIMEOUT_MS = 10_000;
function brokerSessionRevisionRequest(input: Record<string, unknown>): SdkRevisionInput | BrokerResponse {
	return (
		normalizeSdkRevisionInput(input) ??
		error("invalid_input", "session.revise requires bounded edit content or an exact revision selection.")
	);
}

type BrokerSessionControlRequest = {
	sessionId: string;
	abortInput: {
		mode: "terminal";
		scope: "turn" | "owned";
		operator: true;
		expectedSdkRunToken?: string;
		expectedTurnId?: string;
		expectedHoldGeneration?: number;
	};
};

type BrokerSessionControlAuthority = {
	record: IndexedSession;
	/** Value the session runtime's operator-abort gate expects; see `sessionAbortCapability`. */
	abortCapability: string;
	endpoint: Record<string, unknown>;
	endpointIdentity: {
		dev: bigint;
		ino: bigint;
		size: bigint;
		mtimeNs: bigint;
		ctimeNs: bigint;
	};
};

function brokerSessionControlRequest(input: unknown): BrokerSessionControlRequest | BrokerResponse {
	const frame = objectRecord(input);
	if (!frame) return error("invalid_input", "session.control input must be an object");
	for (const key of Object.keys(frame))
		if (!BROKER_SESSION_CONTROL_FIELDS.has(key))
			return error("invalid_input", `Unknown session.control field: ${key}`);
	if (typeof frame.sessionId !== "string" || !isCanonicalSessionId(frame.sessionId))
		return error("invalid_input", "sessionId must be a canonical safe identifier");
	if (frame.operation !== "turn.abort") return error("invalid_input", "session.control only supports turn.abort");
	if (frame.confirm !== true) return error("invalid_input", "session.control requires confirm:true");
	const abortInput = objectRecord(frame.input);
	if (!abortInput) return error("invalid_input", "session.control input must be an object");
	for (const key of Object.keys(abortInput))
		if (!BROKER_SESSION_CONTROL_ABORT_FIELDS.has(key))
			return error("invalid_input", `Unknown turn.abort terminal field: ${key}`);
	if (abortInput.mode !== "terminal") return error("invalid_input", 'turn.abort mode must be "terminal"');
	const scope = abortInput.scope === undefined ? "turn" : abortInput.scope;
	if (scope !== "turn" && scope !== "owned")
		return error("invalid_input", 'turn.abort scope must be "turn" or "owned"');
	if (abortInput.operator !== true) return error("invalid_input", "session.control requires operator:true");
	if (
		abortInput.expectedSdkRunToken !== undefined &&
		(typeof abortInput.expectedSdkRunToken !== "string" ||
			!EXPECTED_SDK_RUN_TOKEN_PATTERN.test(abortInput.expectedSdkRunToken))
	)
		return error("invalid_input", "expectedSdkRunToken must be a commandId:turnId pair");
	const expectedTurnId = abortInput.expectedTurnId;
	if (
		expectedTurnId !== undefined &&
		(typeof expectedTurnId !== "string" || expectedTurnId.length === 0 || expectedTurnId.length > 512)
	)
		return error("invalid_input", "turn.abort expectedTurnId must be a nonempty string of at most 512 characters");
	const expectedHoldGeneration = abortInput.expectedHoldGeneration;
	if (
		expectedHoldGeneration !== undefined &&
		(typeof expectedHoldGeneration !== "number" ||
			!Number.isSafeInteger(expectedHoldGeneration) ||
			expectedHoldGeneration < 0)
	)
		return error("invalid_input", "turn.abort expectedHoldGeneration must be a non-negative safe integer");
	return {
		sessionId: frame.sessionId,
		abortInput: {
			mode: "terminal",
			scope,
			operator: true,
			...(typeof abortInput.expectedSdkRunToken === "string"
				? { expectedSdkRunToken: abortInput.expectedSdkRunToken }
				: {}),
			...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
			...(expectedHoldGeneration !== undefined ? { expectedHoldGeneration } : {}),
		},
	};
}

function brokerControlResponse(value: unknown): BrokerResponse {
	const response = objectRecord(value);
	if (!response || typeof response.ok !== "boolean")
		return error("unavailable", "session endpoint returned an invalid control response");
	if (response.ok)
		return response.result === undefined
			? { ok: true }
			: { ok: true, result: credentialFreeLifecycleResponse(response.result) };
	const failure = objectRecord(response.error);
	const code = typeof failure?.code === "string" ? failure.code : "unavailable";
	const message = typeof failure?.message === "string" ? failure.message : "session endpoint control failed";
	return { ok: false, error: { code, message } };
}

/**
 * The operator-abort marker the session's runtime expects from the Broker.
 *
 * A Broker-launched host expects its lifecycle request id. A TUI or direct CLI host
 * has none and expects the marker it published in its own endpoint registration.
 * Either way the value is read only from broker-owned index state; a session that
 * published neither cannot be reached by the operator route.
 */
function sessionAbortCapability(record: IndexedSession): string | undefined {
	const capability = record.lifecycleRequestId ?? record.abortCapability;
	return typeof capability === "string" &&
		capability.length > 0 &&
		capability.length <= 128 &&
		/^[A-Za-z0-9._-]+$/u.test(capability)
		? capability
		: undefined;
}

function sameSessionControlAuthority(
	left: BrokerSessionControlAuthority,
	right: BrokerSessionControlAuthority,
): boolean {
	return (
		sameEndpointRecord(left.record, right.record) &&
		left.record.processIncarnation === right.record.processIncarnation &&
		left.record.hostIncarnation === right.record.hostIncarnation &&
		left.record.lifecycleRequestId === right.record.lifecycleRequestId &&
		left.abortCapability === right.abortCapability &&
		endpointIncarnation(left.record, left.record.sessionId) ===
			endpointIncarnation(right.record, right.record.sessionId) &&
		left.endpoint.sessionId === right.endpoint.sessionId &&
		left.endpoint.pid === right.endpoint.pid &&
		left.endpoint.url === right.endpoint.url &&
		left.endpoint.token === right.endpoint.token &&
		left.endpointIdentity.dev === right.endpointIdentity.dev &&
		left.endpointIdentity.ino === right.endpointIdentity.ino &&
		left.endpointIdentity.size === right.endpointIdentity.size &&
		left.endpointIdentity.mtimeNs === right.endpointIdentity.mtimeNs &&
		left.endpointIdentity.ctimeNs === right.endpointIdentity.ctimeNs
	);
}

const SESSION_TARGETED_LIFECYCLE_OPERATIONS: ReadonlySet<string> = new Set([
	"session.release_idle",
	"session.close",
	"session.resume",
	"session.delete",
	"session.reconcile_uncertain",
]);

function lifecycleTarget(operation: string, input: Record<string, unknown>): unknown {
	const target = input.target as Record<string, unknown> | undefined;
	const string = (...values: unknown[]): string | undefined =>
		values.find((value): value is string => typeof value === "string" && value.length > 0);
	const explicitRoot = string(input.stateRoot, target?.stateRoot);
	const root =
		explicitRoot ??
		(() => {
			const cwd = string(input.cwd, input.path, target?.path);
			return cwd ? path.join(cwd, ".gjc", "state") : undefined;
		})();
	const id = string(input.sessionId, input.id);
	switch (operation) {
		case "session.create":
			return { root, worktree: lifecycleWorktreeTarget(input) };
		case "session.fork":
			return {
				root,
				worktree: lifecycleWorktreeTarget(input),
				sourceSessionId: string(input.sourceSessionId, input.sourceId),
				sourceSessionPath: string(input.sourceSessionPath, input.sourcePath, input.sessionPath),
				...(input.sourceEntryId === undefined ? {} : { sourceEntryId: input.sourceEntryId }),
			};
		case "session.resume":
		case "session.delete":
		case "session.reconcile_uncertain":
			return { sessionId: id };
		case "session.close":
		case "session.release_idle":
			return { sessionId: id, ...closeTargetAuthority(input) };
		default:
			return { operation, root, sessionId: id };
	}
}

function parseSessionExitReceiptFilter(
	input: Record<string, unknown>,
	requireIdentity: boolean,
): SessionExitReceiptFilter | BrokerResponse {
	const sessionId = input.sessionId;
	if (typeof sessionId !== "string" || !isCanonicalSessionId(sessionId))
		return error("invalid_input", "sessionId must be a canonical safe identifier");
	const filter: SessionExitReceiptFilter = { sessionId };
	const optionalString = (
		field: "receiptId" | "hostIncarnation" | "processIncarnation" | "endpointIncarnation" | "stateRoot",
	): string | undefined => {
		const value = input[field];
		if (value === undefined) return undefined;
		if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value))
			throw new Error(`${field} must be a non-empty bounded string`);
		return value;
	};
	try {
		const receiptId = optionalString("receiptId");
		if (receiptId !== undefined) filter.receiptId = receiptId;
		const hostIncarnation = optionalString("hostIncarnation");
		if (hostIncarnation !== undefined) filter.hostIncarnation = hostIncarnation;
		const processIncarnation = optionalString("processIncarnation");
		if (processIncarnation !== undefined) filter.processIncarnation = processIncarnation;
		const endpointIncarnation = optionalString("endpointIncarnation");
		if (endpointIncarnation !== undefined) filter.endpointIncarnation = endpointIncarnation;
		const stateRoot = optionalString("stateRoot");
		if (stateRoot !== undefined) filter.stateRoot = stateRoot;
	} catch (failure) {
		return error("invalid_input", failure instanceof Error ? failure.message : "invalid receipt filter");
	}
	if (input.endpointGeneration !== undefined) {
		if (
			typeof input.endpointGeneration !== "number" ||
			!Number.isSafeInteger(input.endpointGeneration) ||
			input.endpointGeneration < 0
		)
			return error("invalid_input", "endpointGeneration must be a non-negative safe integer");
		filter.endpointGeneration = input.endpointGeneration;
	}
	if (input.pid !== undefined) {
		if (typeof input.pid !== "number" || !Number.isSafeInteger(input.pid) || input.pid <= 0)
			return error("invalid_input", "pid must be a positive safe integer");
		filter.pid = input.pid;
	}
	if (
		requireIdentity &&
		filter.receiptId === undefined &&
		filter.endpointGeneration === undefined &&
		filter.hostIncarnation === undefined &&
		filter.processIncarnation === undefined &&
		filter.endpointIncarnation === undefined &&
		filter.stateRoot === undefined &&
		filter.pid === undefined
	)
		return error(
			"invalid_input",
			"Acknowledging an exit receipt requires receiptId or an exact session identity field",
		);
	return filter;
}

function closeTargetAuthority(input: Record<string, unknown>): {
	endpointGeneration?: number;
	endpointIncarnation?: string;
} {
	if (
		typeof input.endpointGeneration !== "number" ||
		!Number.isSafeInteger(input.endpointGeneration) ||
		input.endpointGeneration <= 0 ||
		typeof input.endpointIncarnation !== "string" ||
		!/^[a-f0-9]{64}$/u.test(input.endpointIncarnation)
	)
		return {};
	return { endpointGeneration: input.endpointGeneration, endpointIncarnation: input.endpointIncarnation };
}

/**
 * A lifecycle request without a worktree remains serialized by its state root.
 * Worktree launches instead serialize on the source repository plus the
 * deterministic worktree selector, so concurrent requests cannot both observe
 * an empty session index and then prepare the same checkout.
 */
function lifecycleWorktreeTarget(input: Record<string, unknown>): { name: string | null } | undefined {
	const worktree = input.worktree;
	if (worktree === undefined || worktree === false) return undefined;
	if (worktree === true) return { name: null };
	if (typeof worktree !== "object" || worktree === null || Array.isArray(worktree)) return undefined;
	const name = (worktree as Record<string, unknown>).name;
	return typeof name === "string" && name.length > 0 ? { name } : { name: null };
}

/** Test seam for lifecycle serialization identity. */
export function lifecycleTargetForTest(operation: string, input: Record<string, unknown>): unknown {
	return lifecycleTarget(operation, input);
}

const BROKER_LOCK_RECORD = "owner.json";
const BROKER_LOCK_STARTUP_WAIT_MS = 1_000;
const BROKER_LOCK_RETRY_MS = 10;

type BrokerLockSnapshot = {
	ownerId?: string;
	pid: number;
	incarnation?: string;
	ownerHostId?: string;
	identity: string;
	lockIdentity: string;
};

function isBrokerLockOwnerAlive(
	snapshot: Pick<BrokerLockSnapshot, "pid" | "incarnation" | "ownerHostId">,
	currentHostId: string | undefined,
	pidAlive: (pid: number) => boolean = isPidAlive,
	readProcessIncarnation: (pid: number) => string | undefined = brokerProcessIncarnation,
): boolean {
	if (snapshot.pid <= 0) return false;
	// Local PID evidence is meaningful only when the owner record identifies this host.
	// Foreign and legacy host-unqualified owners are never reclaimed from this process table.
	if (snapshot.ownerHostId === undefined || snapshot.ownerHostId !== currentHostId) return true;
	if (!pidAlive(snapshot.pid)) return false;
	// A live PID is retained unless its recorded incarnation proves reuse.
	if (!snapshot.incarnation) return true;
	const incarnation = readProcessIncarnation(snapshot.pid);
	return !incarnation || incarnation === snapshot.incarnation;
}

/** Tombstone prefix used by {@link Broker.reclaimStaleLock} when a dead owner's lock is renamed aside. */
export const BROKER_LOCK_TOMBSTONE_PREFIX = ".broker.lock.stale-";

/**
 * Recovery directories left beside the lock by manual and older automated broker
 * restarts. Nothing writes them today, but installs that ever recovered by hand
 * still carry them, so the reaper owns them alongside its own tombstones.
 */
export const BROKER_LOCK_BACKUP_PREFIXES = ["broker-restart-backup-", "broker-stale-backup-"] as const;

/**
 * Age bound before a reclaimed lock artifact may be removed. Generous enough
 * that a broker still settling after a reclaim can never have its own successor
 * state deleted underneath it.
 */
export const BROKER_LOCK_ARTIFACT_GRACE_MS = 24 * 60 * 60 * 1_000;

/** Why a candidate lock artifact survived a reap pass. */
export type BrokerLockArtifactRetentionReason =
	| "within-grace"
	| "owner-alive"
	| "owner-record-unreadable"
	| "owner-record-missing"
	| "not-a-directory"
	| "removal-failed";

export interface BrokerLockArtifactRetention {
	path: string;
	reason: BrokerLockArtifactRetentionReason;
}

export interface BrokerLockArtifactReapResult {
	removed: string[];
	retained: BrokerLockArtifactRetention[];
}

function isBrokerLockArtifactName(name: string): boolean {
	return (
		name.startsWith(BROKER_LOCK_TOMBSTONE_PREFIX) ||
		BROKER_LOCK_BACKUP_PREFIXES.some(prefix => name.startsWith(prefix))
	);
}

/**
 * Decide whether one candidate directory is provably abandoned.
 *
 * Fail-closed by construction: every branch that cannot prove abandonment
 * returns a retention reason. A tombstone with an owner record is abandoned
 * only when its PID is dead or validated incarnation evidence proves PID reuse;
 * missing or unavailable evidence remains retained. A missing record is
 * abandoned only when the aged tombstone is empty; non-empty tombstones remain
 * retained as ambiguous evidence. Backup directories carry no owner contract,
 * so an absent record there is not ambiguity and age alone governs.
 */
async function classifyBrokerLockArtifact(
	directory: string,
	name: string,
	now: number,
	graceMs: number,
	pidAlive: (pid: number) => boolean,
	readProcessIncarnation: (pid: number) => string | undefined,
	currentHostId: string | undefined,
): Promise<BrokerLockArtifactRetentionReason | "abandoned"> {
	const target = path.join(directory, name);
	// lstat, never stat: a symlink pointing at live state must never be followed
	// into a recursive removal.
	const stat = await fs.lstat(target);
	if (!stat.isDirectory()) return "not-a-directory";
	if (!Number.isFinite(stat.mtimeMs) || now - stat.mtimeMs < graceMs) return "within-grace";
	let raw: string;
	try {
		raw = await fs.readFile(path.join(target, BROKER_LOCK_RECORD), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") return "owner-record-unreadable";
		if (!name.startsWith(BROKER_LOCK_TOMBSTONE_PREFIX)) return "abandoned";
		try {
			const entries = await fs.readdir(target);
			return entries.length === 0 ? "abandoned" : "owner-record-missing";
		} catch (readError) {
			if ((readError as NodeJS.ErrnoException).code === "ENOENT") throw readError;
			return "owner-record-unreadable";
		}
	}
	let owner: { pid?: unknown; incarnation?: unknown; ownerHostId?: unknown };
	try {
		owner = JSON.parse(raw) as { pid?: unknown; incarnation?: unknown; ownerHostId?: unknown };
	} catch {
		return "owner-record-unreadable";
	}
	if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0)
		return "owner-record-unreadable";
	return isBrokerLockOwnerAlive(
		{
			pid: owner.pid,
			incarnation: isProcessIncarnation(owner.incarnation) ? owner.incarnation : undefined,
			ownerHostId: typeof owner.ownerHostId === "string" ? owner.ownerHostId : undefined,
		},
		currentHostId,
		pidAlive,
		readProcessIncarnation,
	)
		? "owner-alive"
		: "abandoned";
}

/**
 * Remove reclaimed broker lock tombstones and legacy restart backups older than
 * the grace window.
 *
 * `#reclaimStaleLock` renames a dead owner's lock to a tombstone named by a hash
 * of the lock's dev+ino, so a machine accrues one directory per dead owner and
 * nothing ever removed them (54 on the install in #3963). Reaping is
 * best-effort and fail-closed: anything live, unreadable, permission-denied, or
 * otherwise ambiguous is kept. Retained paths are logged at debug level and
 * summarized in one warning per reap pass.
 */
export async function reapStaleBrokerLockArtifacts(input: {
	agentDir: string;
	now?: number;
	graceMs?: number;
	pidAlive?: (pid: number) => boolean;
	processIncarnation?: (pid: number) => string | undefined;
}): Promise<BrokerLockArtifactReapResult> {
	const directory = path.join(input.agentDir, "sdk");
	const now = input.now ?? Date.now();
	const graceMs = input.graceMs ?? BROKER_LOCK_ARTIFACT_GRACE_MS;
	const pidAlive = input.pidAlive ?? isPidAlive;
	const readProcessIncarnation = input.processIncarnation ?? brokerProcessIncarnation;
	// Without this host's identity no host-qualified owner can be matched, so all of them are retained.
	const currentHostId = await brokerLockHostIdentity(input.agentDir).then(
		identity => identity.ownerHostId,
		() => undefined,
	);
	const removed: string[] = [];
	const retained: BrokerLockArtifactRetention[] = [];
	const retainedByReason = new Map<BrokerLockArtifactRetentionReason, number>();
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { removed, retained };
		throw error;
	}
	for (const name of names) {
		if (!isBrokerLockArtifactName(name)) continue;
		const target = path.join(directory, name);
		let verdict: BrokerLockArtifactRetentionReason | "abandoned";
		try {
			verdict = await classifyBrokerLockArtifact(
				directory,
				name,
				now,
				graceMs,
				pidAlive,
				readProcessIncarnation,
				currentHostId,
			);
		} catch (error) {
			// A vanished candidate needs no decision; anything else is ambiguous.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			verdict = "owner-record-unreadable";
		}
		if (verdict !== "abandoned") {
			retained.push({ path: target, reason: verdict });
			if (verdict !== "within-grace") {
				logger.debug(`sdk broker: retained stale lock artifact ${name} (${verdict})`);
				retainedByReason.set(verdict, (retainedByReason.get(verdict) ?? 0) + 1);
			}
			continue;
		}
		try {
			await fs.rm(target, { recursive: true });
			removed.push(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			retained.push({ path: target, reason: "removal-failed" });
			logger.debug(`sdk broker: retained stale lock artifact ${name} (removal-failed)`);
			retainedByReason.set("removal-failed", (retainedByReason.get("removal-failed") ?? 0) + 1);
		}
	}
	if (retainedByReason.size > 0) {
		const details = [...retainedByReason.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([reason, count]) => `${reason}: ${count}`)
			.join(", ");
		const retainedCount = [...retainedByReason.values()].reduce((total, count) => total + count, 0);
		logger.warn(`sdk broker: retained ${retainedCount} stale lock artifact(s) (${details})`);
	}
	if (removed.length > 0) logger.info(`sdk broker: reaped ${removed.length} stale lock artifact(s)`);
	return { removed, retained };
}

const BROKER_PUBLICATION_CADENCE_MS = 5_000;
const BROKER_PUBLICATION_GRACE_MS = 15_000;
// A broker that cannot observe its own publication is not provably the root, but
// ambiguity is also not proof of replacement, so it must not be treated as a
// `lost-root` immediately. It must still be bounded: an indefinitely ambiguous
// broker stops heartbeating, so peers discover it as stale and spawn replacements
// while it keeps its port and memory forever. Ambiguity therefore accrues against
// its own deadline, generous enough to absorb transient filesystem faults and far
// longer than the loss grace.
const BROKER_AMBIGUITY_GRACE_MS = 120_000;
// Both deadlines above are armed by a fence, and a fence is only reachable from an
// observation that returned or an error that was thrown. Every step of the
// publication tick is IO that can do neither: the session-index lock, the retained
// heartbeat write, the host checkpoint. A tick whose awaits never settle therefore
// fences nothing, and the process stays alive holding its port and its lock while
// its published heartbeat ages past the TTL peers read it with -- and peers refuse
// to reclaim a lock whose owner pid is alive, so the deadlock is permanent (#4704).
// Liveness is proven by publishing, not by being scheduled, so this deadline runs
// from the last *successful* publication and is the only bound that survives a
// stalled tick. The interval that evaluates it shares the JS thread with the
// tick's fsync/rename, so a syscall that never returns also suppresses the
// check. An off-thread watchdog enforces the same deadline in that case. Startup
// rejects when that watchdog cannot be armed, so the broker is not left published
// without it. The test runner and `GJC_BROKER_LIVENESS_HARD_EXIT=0` opt out.
const BROKER_LIVENESS_GRACE_MS = 60_000;
// The floor must still be a multiple of the peer-visible TTL: with a longer TTL
// configured, a fixed floor would terminate a broker whose published heartbeat is
// still fresh to every reader.
const BROKER_LIVENESS_TTL_MULTIPLIER = 4;
const BROKER_SETTLEMENT_MS = 2_000;
const BROKER_EXIT_RECORD_WRITE_TIMEOUT_MS = 1_000;
const BROKER_SIGNAL_EXIT_RECORD_WRITE_TIMEOUT_MS = 2_000;

export interface StartupAdmissionTiming {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface BrokerRestartOwnerIdentity {
	ownerId: string;
	generation: string;
	pid: number;
	incarnation: string;
}
export interface BrokerRestartPrepareOptions extends BrokerRestartOwnerIdentity {
	requestId: string;
	deadlineAt: number;
	drain?: boolean;
}
export interface BrokerRestartPrepareResult {
	lease: string;
	occupancyEpoch: number;
	expiresAt: number;
	requestId: string;
	owner: BrokerRestartOwnerIdentity;
}
export interface BrokerRestartCommitOptions extends BrokerRestartPrepareOptions {
	lease: string;
	occupancyEpoch: number;
}
export type BrokerRestartResult =
	| { ok: true; result: BrokerRestartPrepareResult | { committed: true } | { cancelled: true } }
	| { ok: false; error: { code: string; message: string } };

export type StartupAdmissionResult<T> =
	| { status: "completed"; admittedAt: number; value: T }
	| { status: "admission_timeout"; reason: "admission_timeout" }
	| { status: "admission_refused"; reason: "admission_refused" };

interface StartupAdmissionWaiter {
	state: "waiting" | "admitted" | "timed_out" | "refused";
	admissionEpoch?: number;
	ready: PromiseWithResolvers<void>;
}

// Host startup is CPU/IO bursty, so scale with the machine without allowing a full-core launch stampede.
export function sdkHostStartupConcurrency(availableParallelism = os.availableParallelism()): number {
	if (!Number.isSafeInteger(availableParallelism) || availableParallelism < 1)
		throw new Error("SDK host startup parallelism must be a positive safe integer.");
	return Math.max(1, Math.floor(Math.sqrt(availableParallelism)));
}

export class StartupAdmissionQueue {
	#inFlight = 0;
	#closed = false;
	#epoch = 0;
	#waiters: StartupAdmissionWaiter[] = [];

	constructor(readonly limit: number) {
		if (!Number.isSafeInteger(limit) || limit < 1)
			throw new Error("SDK host startup concurrency must be a positive safe integer.");
	}

	async run<T>(
		queueWaitMs: number,
		timing: StartupAdmissionTiming,
		task: (admittedAt: number) => Promise<T>,
	): Promise<StartupAdmissionResult<T>> {
		if (!Number.isSafeInteger(queueWaitMs) || queueWaitMs < 1)
			throw new Error("SDK host startup queue wait must be a positive safe integer.");
		if (this.#closed) return { status: "admission_refused", reason: "admission_refused" };
		if (this.#inFlight < this.limit) return this.#runAdmitted(timing, task);

		const ready = Promise.withResolvers<void>();
		const waiter: StartupAdmissionWaiter = { state: "waiting", ready };
		this.#waiters.push(waiter);
		const cutoff = new AbortController();
		let outcome: "admitted" | "timed_out" | "refused";
		try {
			outcome = await Promise.race([
				ready.promise.then(() => (waiter.state === "refused" ? ("refused" as const) : ("admitted" as const))),
				timing.sleep(queueWaitMs, cutoff.signal).then(() => {
					if (waiter.state === "admitted") return "admitted" as const;
					if (waiter.state === "refused") return "refused" as const;
					if (waiter.state === "timed_out") return "timed_out" as const;
					waiter.state = "timed_out";
					const index = this.#waiters.indexOf(waiter);
					if (index >= 0) this.#waiters.splice(index, 1);
					return "timed_out" as const;
				}),
			]);
		} finally {
			cutoff.abort();
		}
		if (outcome === "timed_out") return { status: "admission_timeout", reason: "admission_timeout" };
		if (outcome === "refused") return { status: "admission_refused", reason: "admission_refused" };
		return this.#runGranted(waiter.admissionEpoch!, timing, task);
	}

	async #runAdmitted<T>(
		timing: StartupAdmissionTiming,
		task: (admittedAt: number) => Promise<T>,
	): Promise<StartupAdmissionResult<T>> {
		const admissionEpoch = this.#epoch;
		this.#inFlight += 1;
		return this.#runGranted(admissionEpoch, timing, task);
	}

	async #runGranted<T>(
		admissionEpoch: number,
		timing: StartupAdmissionTiming,
		task: (admittedAt: number) => Promise<T>,
	): Promise<StartupAdmissionResult<T>> {
		try {
			const admittedAt = timing.now();
			if (this.#closed || admissionEpoch !== this.#epoch)
				return { status: "admission_refused", reason: "admission_refused" };
			return { status: "completed", admittedAt, value: await task(admittedAt) };
		} finally {
			this.#inFlight -= 1;
			this.#grantNext();
		}
	}

	#grantNext(): void {
		if (this.#closed) return;
		while (this.#inFlight < this.limit) {
			const waiter = this.#waiters.shift();
			if (!waiter) return;
			if (waiter.state !== "waiting") continue;
			waiter.state = "admitted";
			waiter.admissionEpoch = this.#epoch;
			this.#inFlight += 1;
			waiter.ready.resolve();
		}
	}

	/**
	 * Refuse every queued startup and every later one. A broker that can no longer
	 * prove it owns the published root must not spawn children through slots that
	 * free up while it is fenced. The epoch also invalidates a waiter that was
	 * granted but has not crossed the task execution boundary yet.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#epoch += 1;
		for (const waiter of this.#waiters.splice(0)) {
			if (waiter.state !== "waiting") continue;
			waiter.state = "refused";
			waiter.ready.resolve();
		}
	}

	/** Accept later startups after fresh publication ownership has been proven. */
	reopen(): void {
		this.#closed = false;
		this.#grantNext();
	}
}
type BrokerPublicationState =
	| "healthy-owned"
	| "suspect-unpublished"
	| "observation-ambiguous"
	| "heartbeat-ambiguous"
	| "stopping";

const ambiguityGraceOverridesForTest = new WeakMap<Broker, number>();
const publicationObservationOverridesForTest = new WeakMap<Broker, BrokerPublicationObservation>();
const lockArtifactGraceOverridesForTest = new WeakMap<Broker, number>();
const brokerLockReclaimHooksForTest = new WeakMap<
	Broker,
	{ beforeQuarantine?: () => Promise<void>; onContended?: () => void }
>();
const livenessGraceOverridesForTest = new WeakMap<Broker, number>();
const abandonedGraceOverridesForTest = new WeakMap<Broker, number>();
const heartbeatStallOverridesForTest = new WeakMap<Broker, PromiseWithResolvers<void>>();
const heartbeatMainThreadBlockMsForTest = new WeakMap<Broker, number>();
const managedCloseWaitOverridesForTest = new WeakMap<Broker, number>();

/** Called only after startup has acquired retained publication authority. */
export async function clearStartupRestartIntent(
	agentDir: string,
	publication: Pick<RetainedBrokerDiscovery, "clearForeignRestartIntent">,
	restartRequestId?: string,
): Promise<void> {
	try {
		const intent = await readBrokerRestartIntent(agentDir);
		if (
			intent &&
			(intent.expiresAt <= Date.now() ||
				(intent.phase === "committed" && restartRequestId !== undefined && intent.requestId === restartRequestId))
		)
			await publication.clearForeignRestartIntent(intent.identity);
	} catch {
		// Best effort: cleanup failure must not fail an otherwise successful startup.
	}
}

export class Broker {
	readonly settings: ResolvedBrokerSettings;
	readonly index: SessionIndex;
	readonly ledger: LifecycleLedger;
	/** Internal transport/admission boundary; never exposed through Router attachments. */
	readonly parentConnections = new ParentConnections({
		onChildLeaseRevoked: (lifecycleIdentity, lease) => this.#handleParentChildLeaseRevoked(lifecycleIdentity, lease),
	});
	readonly #parentSeedAbortListeners = new Map<string, () => void>();
	readonly #parentCloses = new Map<string, Promise<"closed" | "uncertain" | "retained">>();
	/**
	 * Synchronously set before a spawn close awaits proof verification, so child
	 * turn/steer authorization rejects while the authority is still "active".
	 */
	readonly #closingSpawnAuthorities = new Set<string>();
	readonly #parentSpawnPending = new WeakMap<BrokerConnectionIdentity, Map<string, Set<Promise<void>>>>();
	readonly #parentTurns = new Map<string, Map<string, string>>();
	readonly #parentTurnCancellations = new Map<string, Promise<BrokerResponse>>();
	readonly #acpParentCapabilityKey = randomBytes(32);
	readonly #acpParentBootstrap = randomBytes(32).toString("base64url");
	discovery: BrokerDiscovery | null = null;
	#lock: string;
	#owner = randomBytes(12).toString("hex");
	#ownedLockIdentity: string | undefined;
	#ownedLockIncarnation: string | undefined;
	/** Public publication-incarnation id, fixed at startup; never the endpoint generation. */
	#diagnosticGeneration = randomBytes(16).toString("hex");
	/** Trusted build snapshot captured at startup; unknown buildId stays null. */
	#startupBuild: { packageVersion: string; buildId: string | null } = {
		packageVersion: packageJson.version,
		buildId:
			typeof process.env.GJC_BUILD_ID === "string" && process.env.GJC_BUILD_ID.length > 0
				? process.env.GJC_BUILD_ID
				: null,
	};
	#sessionListCursors = new Map<string, SessionListCursor>();
	#chains = new Map<string, Promise<void>>();
	#spawnInFlight = new Map<string, SpawnInFlight>();
	#spawnWorktreeReservations = new Map<string, LaunchWorktreeReservation>();
	#spawnTasks = new WeakMap<SpawnInFlight, string>();
	#managedAttempts = new Map<string, ManagedAttemptRef>();
	#managedFailedRoots = new Set<string>();
	#managedEnrollmentFailed = false;
	#spawnAuthority: SpawnAuthorityStore | null = null;
	#spawnPromptLayer: SpawnPromptLayer;
	#spawnHostClose: NonNullable<SpawnPromptLayer["close"]>;
	#spawnReapInFlight = false;
	#admitted = new Set<Promise<void>>();
	#startupAdmissions = new StartupAdmissionQueue(sdkHostStartupConcurrency());
	#publication: RetainedBrokerDiscovery | null = null;
	#publicationState: BrokerPublicationState = "healthy-owned";
	#fenceReason: BrokerFenceReason | null = null;
	#lossAt: bigint | null = null;
	#ambiguousAt: bigint | null = null;
	#publishedAt: bigint | null = null;
	#startedAt: bigint | null = null;
	#watchInFlight = false;
	#abandonedAt: number | null = null;
	#abandonedReapInFlight = false;
	#checkpointInFlight = false;
	#stopping = false;
	#transport: BrokerTransport | null = null;
	#heartbeatTimer: NodeJS.Timeout | null = null;
	/** This generation armed the watchdog. A later worker loss must end the broker. */
	#publicationWatchdogArmed = false;
	#startupAbortSignal: AbortSignal | undefined;
	#startupCheckpointDeadline: number | undefined;
	#onStartupReady: (() => void) | undefined;
	#startupPrePublicationDelayMs: number;
	#startupPrePublicationTestHook: (() => Promise<void>) | undefined;
	#startupAfterDiscoveryWriteTestHook: (() => Promise<void>) | undefined;
	#startupPostPublicationDelayMs: number;
	#completionTask: Promise<void> | null = null;
	#terminalExit: { mode: BrokerExitMode; reason: BrokerExitReason } | null = null;
	#completion!: Promise<void>;
	#resolveCompletion!: () => void;
	#rejectCompletion!: (error: unknown) => void;
	#resolveModelPin: SdkHostModelResolver;
	#ownsResolveModelPin: boolean;
	#restart:
		| {
				options: BrokerRestartPrepareOptions;
				lease: string;
				occupancyEpoch: number;
				expiresAt: number;
				timer: NodeJS.Timeout;
		  }
		| undefined;
	constructor(settings: BrokerSettings) {
		this.settings = {
			agentDir: settings.agentDir,
			packageGeneration: settings.packageGeneration ?? resolveBrokerPackageGeneration(),
			embeddedLaunchEnvVerified: settings.embeddedLaunchEnvVerified !== false,
			runtime: settings.runtime,
			port: settings.port ?? 0,
			heartbeatTtlMs: settings.heartbeatTtlMs ?? BROKER_HEARTBEAT_TTL_MS,
			resolveDirectoryMigration: settings.resolveDirectoryMigration ?? (async () => "copy-retain"),
			masterCapabilityVerifier: settings.masterCapabilityVerifier,
			spawnSubstrateProvider: settings.spawnSubstrateProvider,
			spawnPromptLayer: settings.spawnPromptLayer,
			masterOrphanGraceMs: settings.masterOrphanGraceMs ?? MASTER_ORPHAN_GRACE_DEFAULT_MS,
			spawnHostCloseGraceMs: settings.spawnHostCloseGraceMs ?? SPAWN_HOST_CLOSE_GRACE_MS,
			abandonedGraceMs: settings.abandonedGraceMs ?? BROKER_ABANDONED_GRACE_DEFAULT_MS,
			reapWhenAbandoned: settings.reapWhenAbandoned === true,
			...(settings.restartRequestId === undefined ? {} : { restartRequestId: settings.restartRequestId }),
		};
		this.index = new SessionIndex(settings.agentDir);
		this.ledger = new LifecycleLedger(settings.agentDir);
		this.#ownsResolveModelPin = settings.resolveModelPin === undefined;
		this.#resolveModelPin = settings.resolveModelPin ?? createDefaultSdkHostModelResolver(this.settings.agentDir);
		this.#startupAbortSignal = settings.startupAbortSignal;
		this.#startupCheckpointDeadline = settings.startupCheckpointDeadline;
		this.#onStartupReady = settings.onStartupReady;
		this.#startupPrePublicationDelayMs =
			Number.isSafeInteger(settings.startupPrePublicationDelayMs) &&
			(settings.startupPrePublicationDelayMs ?? 0) > 0 &&
			(settings.startupPrePublicationDelayMs ?? 0) <= 10_000
				? (settings.startupPrePublicationDelayMs as number)
				: 0;
		this.#startupPrePublicationTestHook = settings.startupPrePublicationTestHook;
		this.#startupAfterDiscoveryWriteTestHook = settings.startupAfterDiscoveryWriteTestHook;
		this.#startupPostPublicationDelayMs =
			Number.isSafeInteger(settings.startupPostPublicationDelayMs) &&
			(settings.startupPostPublicationDelayMs ?? 0) > 0 &&
			(settings.startupPostPublicationDelayMs ?? 0) <= 10_000
				? (settings.startupPostPublicationDelayMs as number)
				: 0;
		if (!this.settings.masterCapabilityVerifier)
			this.settings.masterCapabilityVerifier = createMasterCapabilityVerifier(this.index);
		this.#spawnPromptLayer = settings.spawnPromptLayer ?? {
			awaitRegistration: async input => await awaitSpawnHostRegistration(this.index, input),
			dispatch: async input => await this.#dispatchSpawnPrompt(input),
			reconcile: async input => await this.#reconcileSpawnPrompt(input),
		};
		const injectedClose = settings.spawnPromptLayer?.close;
		this.#spawnHostClose = injectedClose
			? async input => await injectedClose.call(settings.spawnPromptLayer, input)
			: async input => await this.#requestSpawnHostClose(input);
		this.#lock = path.join(settings.agentDir, "sdk", "broker.lock");
		const completion = Promise.withResolvers<void>();
		this.#completion = completion.promise;
		this.#resolveCompletion = completion.resolve;
		this.#rejectCompletion = completion.reject;
	}
	/** Host capability validation is live-only; no request material is retained. */
	async verifyMasterCapability(
		ownerSessionId: string,
		rawCapability: string,
		attestationEpoch: string,
	): Promise<{ allowed: boolean }> {
		const verifier = this.settings.masterCapabilityVerifier;
		return verifier
			? await verifier.verifyMasterCapability(ownerSessionId, rawCapability, attestationEpoch)
			: { allowed: false };
	}
	#beginParentSpawnPending(connection: BrokerConnectionIdentity | undefined, idempotencyKey: string): () => void {
		if (!connection) return () => {};
		const entry = Promise.withResolvers<void>();
		const existing = this.#parentSpawnPending.get(connection);
		const byKey = existing ?? new Map<string, Set<Promise<void>>>();
		if (!existing) this.#parentSpawnPending.set(connection, byKey);
		const current = byKey.get(idempotencyKey);
		const pending = current ?? new Set<Promise<void>>();
		if (!current) byKey.set(idempotencyKey, pending);
		pending.add(entry.promise);
		let finished = false;
		return () => {
			if (finished) return;
			finished = true;
			pending.delete(entry.promise);
			if (pending.size === 0) byKey.delete(idempotencyKey);
			entry.resolve();
		};
	}

	async #awaitParentSpawnPending(
		connection: BrokerConnectionIdentity | undefined,
		idempotencyKey: string,
	): Promise<void> {
		if (!connection) return;
		for (;;) {
			const pending = this.#parentSpawnPending.get(connection)?.get(idempotencyKey);
			if (!pending || pending.size === 0) return;
			await Promise.all([...pending]);
		}
	}

	async #handleParentSpawn(
		input: Record<string, unknown>,
		idempotencyKey: string | undefined,
		connection: BrokerConnectionIdentity | undefined,
	): Promise<BrokerResponse> {
		if (
			!idempotencyKey ||
			idempotencyKey.length > MAX_SPAWN_IDEMPOTENCY_KEY_LENGTH ||
			Object.keys(input).some(key => !["task", "cwd", "worktree", "label", "toolCallId"].includes(key)) ||
			typeof input.task !== "string" ||
			input.task.length === 0 ||
			input.task.length > 1_000_000 ||
			typeof input.cwd !== "string" ||
			!path.isAbsolute(input.cwd) ||
			(input.label !== undefined &&
				(typeof input.label !== "string" || input.label.trim().length === 0 || input.label.length > 256)) ||
			(input.toolCallId !== undefined &&
				(typeof input.toolCallId !== "string" ||
					input.toolCallId.length === 0 ||
					input.toolCallId.length > 256 ||
					/[\r\n\t]/.test(input.toolCallId)))
		)
			return error(
				"invalid_input",
				"subsession.spawn requires a task, absolute cwd and idempotency key; authority is connection-owned.",
			);
		const finishPending = this.#beginParentSpawnPending(connection, idempotencyKey);
		try {
			return await this.#handleParentSpawnAuthorized(input, idempotencyKey, connection);
		} finally {
			finishPending();
		}
	}

	async #handleParentSpawnAuthorized(
		input: Record<string, unknown>,
		idempotencyKey: string,
		connection: BrokerConnectionIdentity | undefined,
	): Promise<BrokerResponse> {
		const task = input.task as string;
		const cwd = input.cwd as string;
		let parent: SpawnAdmissionInput["parent"];
		try {
			const authorized = await this.parentConnections.authorize(connection, cwd);
			if (
				!authorized.host.context ||
				path.resolve(authorized.host.context.agentDir) !== path.resolve(this.settings.agentDir)
			)
				return error("not_owned", "Parent and child must use the same persisted authentication profile.");
			parent = { connection: connection!, lease: authorized.lease, context: authorized.host.context };
		} catch (cause) {
			if (cause instanceof UnsupportedProjectPluginPolicyError) return error("unavailable", cause.message);
			return error(
				"not_owned",
				"Parent connection or inherited context was denied. Re-enroll a live parent using persisted auth login without runtime keys, selectors or client-backed tools.",
			);
		}
		const lifecycleIdentity = await deriveIdempotencyIdentity(
			this.settings.agentDir,
			"subsession.spawn",
			`${parent.lease.host.ownerSessionId}:${idempotencyKey}`,
		);
		const worktree = parentWorktreePlan(input, cwd);
		if (worktree !== undefined && "ok" in worktree) return worktree;
		if (worktree?.plan && (parent.context.readOnly || parent.context.plan))
			return error(
				"spawn_failed",
				"Worktree preparation is disabled while the parent session is read-only or in plan mode.",
			);
		if (worktree?.plan && !inheritedContextGrantsProcessExecution(parent.context))
			return error("spawn_failed", "Worktree preparation requires parent process-execution authority.");
		const effectiveCwd = worktree?.plan ? path.resolve(worktree.plan.worktreePath) : cwd;
		if (worktree?.plan && !this.#spawnAuthority?.claim(lifecycleIdentity)) {
			const occupant = worktreeOccupant(this.index.listSessions().sessions, worktree.plan.worktreePath);
			if (occupant)
				return error(
					"worktree_in_use",
					`The requested worktree is already held by session ${occupant}. Choose another worktree name or stop that session.`,
				);
		}
		const active = this.#spawnInFlight.get(lifecycleIdentity);
		if (active) return error("spawn_in_progress", "subsession.spawn is already in progress");
		const completion = Promise.withResolvers<BrokerResponse>();
		const inFlight: SpawnInFlight = { completion: completion.promise, resolve: completion.resolve };
		const admission: SpawnAdmissionInput = {
			task,
			cwd: effectiveCwd,
			masterCapability: "",
			ownerSessionId: parent.lease.host.ownerSessionId,
			attestationEpoch: parent.lease.epoch,
			modelId: parent.context.modelId,
			parent,
			...(typeof input.label === "string" ? { label: input.label } : {}),
			...(typeof input.toolCallId === "string" ? { spawningToolCallId: input.toolCallId } : {}),
			...(worktree?.plan === undefined
				? {}
				: { worktreePlan: worktree.plan, ...(worktree.name === undefined ? {} : { worktreeName: worktree.name }) }),
		};
		this.#spawnInFlight.set(lifecycleIdentity, inFlight);
		let owner = false;
		let response: BrokerResponse = error("spawn_failed", "Parent spawn admission failed.");
		try {
			response = await this.#driveVerifiedSpawn(lifecycleIdentity, admission, inFlight, value => {
				owner = value;
			});
			return response;
		} catch {
			return response;
		} finally {
			completion.resolve(response);
			this.#spawnInFlight.delete(lifecycleIdentity);
			if (owner) await this.#spawnAuthority?.releaseOwner(lifecycleIdentity);
		}
	}

	async #handleParentSpawnReconcile(
		input: Record<string, unknown>,
		idempotencyKey: string | undefined,
		connection: BrokerConnectionIdentity | undefined,
	): Promise<BrokerResponse> {
		if (
			!idempotencyKey ||
			idempotencyKey.length > MAX_SPAWN_IDEMPOTENCY_KEY_LENGTH ||
			Object.keys(input).some(key => key !== "cwd") ||
			typeof input.cwd !== "string" ||
			!path.isAbsolute(input.cwd)
		)
			return error("invalid_input", "subsession.spawn.reconcile requires an absolute cwd and idempotency key.");
		let parent: NonNullable<SpawnAdmissionInput["parent"]>;
		try {
			const authorized = await this.parentConnections.authorize(connection, input.cwd);
			if (
				!authorized.host.context ||
				path.resolve(authorized.host.context.agentDir) !== path.resolve(this.settings.agentDir)
			)
				return error("not_owned", "Parent and child must use the same persisted authentication profile.");
			parent = { connection: connection!, lease: authorized.lease, context: authorized.host.context };
		} catch (cause) {
			if (cause instanceof UnsupportedProjectPluginPolicyError) return error("unavailable", cause.message);
			return error(
				"not_owned",
				"Parent connection or inherited context was denied. Re-enroll a live parent using persisted auth login without runtime keys, selectors or client-backed tools.",
			);
		}
		await this.#awaitParentSpawnPending(connection, idempotencyKey);
		try {
			parent.lease.assertCurrent(connection!);
		} catch {
			return error("not_owned", "Parent connection was revoked.");
		}
		const lifecycleIdentity = await deriveIdempotencyIdentity(
			this.settings.agentDir,
			"subsession.spawn",
			`${parent.lease.host.ownerSessionId}:${idempotencyKey}`,
		);
		const store = this.#spawnAuthority;
		if (!store) return error("unavailable", "spawn authority is unavailable");
		const claim = store.claim(lifecycleIdentity);
		if (!claim) return { ok: true, result: { status: "closed" } };
		if ((claim.parentSessionId ?? claim.parentRootSessionId) !== parent.lease.host.ownerSessionId)
			return error("not_owned", "Child is not owned by this parent connection.");
		const authority = store.authority(lifecycleIdentity);
		if (authority) {
			try {
				this.parentConnections.childLease(connection, lifecycleIdentity);
			} catch {
				return error("not_owned", "Child is not owned by this parent connection.");
			}
			if (!this.parentConnections.owns(authority)) return error("not_owned", "Child authority is unavailable.");
			const pin = spawnPinFromAuthority(authority);
			if (pin && claim.seed?.commandId && claim.seed.turnId) {
				try {
					await this.#abortParentSeed(parent.lease, pin, claim.seed.commandId, claim.seed.turnId, connection);
				} catch {
					// Closing the exact child remains the authoritative cleanup path.
				}
			}
		}
		let outcome = await this.#closeSpawnAuthority(lifecycleIdentity);
		if (
			outcome !== "closed" &&
			!authority &&
			claim.substrateProof === undefined &&
			(claim.state === "prepared" || claim.state === "pre_send_rejected")
		) {
			if (claim.state === "prepared" && claim.worktree) {
				let settled = false;
				try {
					settled = reconcilePreparedWorktree(claim);
				} catch {
					settled = false;
				}
				if (!settled) return { ok: true, result: { status: "uncertain" } };
			}
			try {
				if (claim.worktree && !releasePreparedWorktreeBackup(worktreePlanFromIntent(claim.worktree)))
					return { ok: true, result: { status: "uncertain" } };
				await store.persistTransition(lifecycleIdentity, {
					claimId: claim.claimId,
					from: claim.state,
					to: "closed",
				});

				await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
				outcome = "closed";
			} catch {
				// Retain the unresolved claim for a same-key retry.
			}
		}
		return { ok: true, result: { status: outcome === "closed" ? "closed" : "uncertain" } };
	}

	async #abortParentSeed(
		lease: ParentConnectionLease,
		pinned: SpawnHostRegistration,
		commandId: string,
		turnId: string,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		const key = await getSecureLocalAuthority(this.settings.agentDir);
		const exchange = await this.#spawnChildExchange({
			sessionId: pinned.sessionId,
			pinned,
			frame: id => ({
				type: "control_request",
				id,
				operation: SCOPED_SEED_ABORT_OPERATION,
				input: scopedSeedAbortInput(
					key,
					{ childId: pinned.sessionId, leaseId: lease.id, grantEpoch: lease.epoch },
					`${commandId}:${turnId}`,
				),
			}),
			responseType: "control_response",
			timeoutMs: SPAWN_HOST_CLOSE_EXCHANGE_TIMEOUT_MS,
			// Automatic revocation cleanup deliberately uses the revoked lease's exact binding.
			beforeSend: connection ? () => lease.assertCurrent(connection) : undefined,
		});
		const result = exchange.frame?.result as { status?: unknown } | undefined;
		if (exchange.frame?.ok === true && (result?.status === "cancelled" || result?.status === "stale_turn"))
			return { ok: true, result: { status: result.status } };
		return error("unavailable", "Scoped seed abort could not be confirmed; no unrelated turn was selected.");
	}

	/** Reservations belong to the enrolled socket, never to the Router attachment. */
	async #handleParentChild(
		operation: string,
		input: Record<string, unknown>,
		idempotencyKey: string | undefined,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		const abort = operation === "subsession.turn.abort";
		const fields = abort ? ["sessionId", "clientRef", "commandId", "turnId"] : ["sessionId"];
		if (
			Object.keys(input).some(key => !fields.includes(key)) ||
			!fields.every(
				key => typeof input[key] === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input[key] as string),
			)
		)
			return error("invalid_input", "Scoped child operation requires exact child and turn references.");
		const claim = this.#spawnAuthority?.claims().find(value => value.childId === input.sessionId);
		if (!claim) return error("not_owned", "Child is not owned by this parent connection.");
		let lease: ParentConnectionLease;
		try {
			lease = this.parentConnections.childLease(connection, claim.lifecycleIdentity);
		} catch {
			return error("not_owned", "Child is not owned by this parent connection.");
		}
		const authority = this.#spawnAuthority?.authority(claim.lifecycleIdentity);
		const pin = authority && spawnPinFromAuthority(authority);
		if (
			!pin ||
			!authority ||
			!this.parentConnections.owns(authority) ||
			authority.closeState !== "active" ||
			this.#closingSpawnAuthorities.has(claim.lifecycleIdentity)
		)
			return error("not_owned", "Child authority is unavailable or closing.");
		if (operation === "subsession.child") return { ok: true, result: { pin } };
		const turns = this.#parentTurns.get(claim.lifecycleIdentity) ?? new Map<string, string>();
		if (!abort) {
			if (!idempotencyKey || idempotencyKey.length > 256)
				return error("invalid_input", "A bounded turn request key is required.");
			let clientRef = turns.get(idempotencyKey);
			if (!clientRef) {
				if (turns.size >= 1024)
					return error("capacity", "Child turn reservation limit reached; close this child and start another.");
				clientRef = randomBytes(24).toString("hex");
				turns.set(idempotencyKey, clientRef);
				this.#parentTurns.set(claim.lifecycleIdentity, turns);
			}
			return { ok: true, result: { pin, clientRef } };
		}
		if (![...turns.values()].includes(input.clientRef as string))
			return error("not_owned", "This parent connection did not reserve that child turn.");
		const run = await this.#spawnPromptLayer.reconcile({
			sessionId: pin.sessionId,
			clientRef: input.clientRef as string,
			pinned: pin,
		});
		try {
			lease.assertCurrent(connection!);
		} catch {
			return error("not_owned", "Parent connection was revoked.");
		}
		if (
			run.clientRef !== input.clientRef ||
			run.commandId !== input.commandId ||
			run.turnId !== input.turnId ||
			run.status === "unknown"
		)
			return error("stale_turn", "The requested run is not the reserved child turn.");
		if (run.status === "terminal_ok" || run.status === "failed")
			return { ok: true, result: { status: "already_terminal" } };
		const cancellationKey = `${claim.lifecycleIdentity}:${input.clientRef}:${input.commandId}:${input.turnId}`;
		let cancellation = this.#parentTurnCancellations.get(cancellationKey);
		if (!cancellation) {
			cancellation = this.#abortParentSeed(
				lease,
				pin,
				input.commandId as string,
				input.turnId as string,
				connection,
			);
			this.#parentTurnCancellations.set(cancellationKey, cancellation);
		}
		try {
			const response = await cancellation;
			if (!response.ok || (response.result as { status?: string }).status !== "cancelled")
				this.#parentTurnCancellations.delete(cancellationKey);
			return response;
		} catch (caught) {
			this.#parentTurnCancellations.delete(cancellationKey);
			throw caught;
		}
	}

	#closeSpawnChildOnce(
		lifecycleIdentity: string,
		idleHostExited?: IndexedSession,
	): Promise<"closed" | "uncertain" | "retained"> {
		const existing = this.#parentCloses.get(lifecycleIdentity);
		if (existing) return existing;
		const closing = this.#closeSpawnAuthority(lifecycleIdentity, idleHostExited);
		this.#parentCloses.set(lifecycleIdentity, closing);
		const clear = () => {
			if (this.#parentCloses.get(lifecycleIdentity) === closing) this.#parentCloses.delete(lifecycleIdentity);
		};
		void closing.then(clear, clear);
		return closing;
	}

	#handleParentChildLeaseRevoked(lifecycleIdentity: string, lease: ParentConnectionLease): void {
		this.#closingSpawnAuthorities.add(lifecycleIdentity);
		const claim = this.#spawnAuthority?.claim(lifecycleIdentity);
		const authority = this.#spawnAuthority?.authority(lifecycleIdentity);
		if (claim) {
			void this.#abortRevokedParentTurns(claim, authority, lease).catch(() => undefined);
		}
		const startClose = () => {
			void this.#closeSpawnChildOnce(lifecycleIdentity).catch(() => undefined);
		};
		const inFlight = this.#spawnInFlight.get(lifecycleIdentity);
		if (inFlight) void inFlight.completion.then(startClose, startClose);
		else startClose();
	}

	async #abortRevokedParentTurns(
		claim: SpawnClaimV2,
		authority: SpawnAuthorityV1 | undefined,
		lease: ParentConnectionLease,
	): Promise<void> {
		if (!authority) return;
		const pin = spawnPinFromAuthority(authority);
		if (!pin) return;
		const aborts = new Map<string, { commandId: string; turnId: string }>();
		if (claim.seed?.commandId && claim.seed.turnId) {
			aborts.set(claim.seed.clientRef, { commandId: claim.seed.commandId, turnId: claim.seed.turnId });
		}
		const tasks: Array<Promise<unknown>> = [...aborts.values()].map(({ commandId, turnId }) =>
			this.#abortParentSeed(lease, pin, commandId, turnId),
		);
		const reservations = this.#parentTurns.get(claim.lifecycleIdentity);
		if (reservations) {
			for (const clientRef of reservations.values()) {
				if (aborts.has(clientRef)) continue;
				tasks.push(
					(async () => {
						try {
							const run = await this.#spawnPromptLayer.reconcile({
								sessionId: pin.sessionId,
								clientRef,
								pinned: pin,
							});
							if (
								run.clientRef === clientRef &&
								run.commandId &&
								run.turnId &&
								run.status !== "terminal_ok" &&
								run.status !== "failed" &&
								run.status !== "unknown"
							)
								await this.#abortParentSeed(lease, pin, run.commandId, run.turnId);
						} catch {
							// Exact closure remains authoritative if reconciliation is unavailable.
						}
					})(),
				);
			}
		}
		await Promise.allSettled(tasks);
	}

	async #handleParentClose(
		input: Record<string, unknown>,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		if (
			Object.keys(input).some(key => key !== "sessionId") ||
			typeof input.sessionId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input.sessionId)
		)
			return error("invalid_input", "Scoped child close requires the exact child session ID.");
		const claim = this.#spawnAuthority?.claims().find(value => value.childId === input.sessionId);
		if (!claim) return error("not_owned", "Child is not owned by this parent connection.");
		try {
			this.parentConnections.childLease(connection, claim.lifecycleIdentity);
		} catch {
			return error("not_owned", "Child is not owned by this parent connection.");
		}
		const authority = this.#spawnAuthority?.authority(claim.lifecycleIdentity);
		if (!authority || !this.parentConnections.owns(authority))
			return error("not_owned", "Child authority is unavailable.");
		const closing = this.#closeSpawnChildOnce(claim.lifecycleIdentity);
		const outcome = await closing;
		return { ok: true, result: { status: outcome === "closed" ? "closed" : "uncertain" } };
	}

	async #handleParentSeedAbort(
		input: Record<string, unknown>,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		if (
			Object.keys(input).some(key => !["sessionId", "commandId", "turnId"].includes(key)) ||
			![input.sessionId, input.commandId, input.turnId].every(
				value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value),
			)
		)
			return error("invalid_input", "Scoped seed abort requires the exact child session, command and turn IDs.");
		const claim = this.#spawnAuthority?.claims().find(value => value.childId === input.sessionId);
		if (!claim) return error("not_owned", "Child is not owned by this parent connection.");
		let lease: ParentConnectionLease;
		try {
			lease = this.parentConnections.childLease(connection, claim.lifecycleIdentity);
		} catch {
			return error("not_owned", "Child is not owned by this parent connection.");
		}
		if (claim.seed?.commandId !== input.commandId || claim.seed?.turnId !== input.turnId)
			return error("stale_turn", "The requested run is not this child's owned seed.");
		const authority = this.#spawnAuthority?.authority(claim.lifecycleIdentity);
		const pin = authority && spawnPinFromAuthority(authority);
		if (!pin || !authority || !this.parentConnections.owns(authority))
			return error("not_owned", "Child authority is unavailable.");
		return await this.#abortParentSeed(lease, pin, input.commandId as string, input.turnId as string, connection);
	}

	#watchParentSeed(
		lease: ParentConnectionLease,
		lifecycleIdentity: string,
		pinned: SpawnHostRegistration,
		clientRef: string,
		dispatch: Promise<SpawnPromptDispatch>,
	): void {
		const abort = () => {
			void (async () => {
				const result = await dispatch.catch(() => ({ kind: "uncertain" as const }));
				if (result.kind === "pre_send_rejected") return;
				if (result.kind === "accepted") {
					await this.#abortParentSeed(lease, pinned, result.commandId, result.turnId);
					return;
				}
				const run = await this.#spawnPromptLayer.reconcile({ sessionId: pinned.sessionId, clientRef, pinned });
				if (run.clientRef === clientRef && run.status !== "unknown" && run.commandId && run.turnId)
					await this.#abortParentSeed(lease, pinned, run.commandId, run.turnId);
			})().catch(() => undefined);
		};
		this.#parentSeedAbortListeners.get(lifecycleIdentity)?.();
		lease.signal.addEventListener("abort", abort, { once: true });
		this.#parentSeedAbortListeners.set(lifecycleIdentity, () => lease.signal.removeEventListener("abort", abort));
		if (lease.signal.aborted) abort();
	}

	async #handleSpawn(input: Record<string, unknown>, idempotencyKey: string | undefined): Promise<BrokerResponse> {
		if (!this.settings.embeddedLaunchEnvVerified) return error("unavailable", UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL);
		const admission = parseSpawnInput(input, idempotencyKey);
		if (isBrokerResponse(admission)) return admission;
		// session.spawn predates target-bound lifecycle identities and its durable
		// authority store already binds the raw request. Keep the v3 identity for
		// new claims, while recognizing the v4 identity written by the short-lived
		// target-bound implementation so an upgrade cannot admit a second child.
		const targetBoundIdentity = await deriveIdempotencyIdentity(
			this.settings.agentDir,
			"session.spawn",
			idempotencyKey!,
		);
		const legacyIdentity = await deriveLegacyIdentity(this.settings.agentDir, "session.spawn", idempotencyKey!);
		const lifecycleIdentity = this.#spawnAuthority?.claim(targetBoundIdentity) ? targetBoundIdentity : legacyIdentity;
		const active = this.#spawnInFlight.get(lifecycleIdentity);
		if (active) {
			if (this.#spawnTasks.get(active) !== admission.task)
				return error("idempotency_conflict", "idempotency key conflicts with a live session.spawn request");
			return error("spawn_in_progress", `session.spawn is ${active.phase ?? "prepared"}`);
		}
		const completion = Promise.withResolvers<BrokerResponse>();
		const inFlight: SpawnInFlight = { completion: completion.promise, resolve: completion.resolve };
		// Installed before verification or a durable mutation. Task ownership is a
		// weak in-memory association and cannot reach durable generic code.
		this.#spawnInFlight.set(lifecycleIdentity, inFlight);
		this.#spawnTasks.set(inFlight, admission.task);
		let response: BrokerResponse | undefined;
		let becameOwner = false;
		const finish = (result: BrokerResponse): BrokerResponse => {
			response = result;
			return result;
		};
		try {
			let verified: { allowed: boolean };
			try {
				verified = await this.verifyMasterCapability(
					admission.ownerSessionId,
					admission.masterCapability,
					admission.attestationEpoch,
				);
			} finally {
				admission.masterCapability = "";
			}
			if (!verified.allowed) return finish(error("spawn_failed", "master capability verification was denied"));
			const managedDenied = await this.#denyOrdinaryManagedSpawn(lifecycleIdentity, idempotencyKey!);
			if (managedDenied) return finish(managedDenied);
			return finish(
				await this.#driveVerifiedSpawn(lifecycleIdentity, admission, inFlight, owner => {
					becameOwner = owner;
				}),
			);
		} catch {
			return finish(error("spawn_failed", "session.spawn admission could not be durably established"));
		} finally {
			completion.resolve(response ?? error("spawn_failed", "session.spawn admission failed"));
			this.#spawnTasks.delete(inFlight);
			this.#spawnInFlight.delete(lifecycleIdentity);
			if (becameOwner) await this.#spawnAuthority?.releaseOwner(lifecycleIdentity);
		}
	}
	async #denyOrdinaryManagedSpawn(lifecycleIdentity: string, callerKey: string): Promise<BrokerResponse | undefined> {
		if (this.#managedAttempts.has(lifecycleIdentity))
			return error("spawn_failed", "managed native identity cannot re-enter ordinary session.spawn");
		if (this.#managedEnrollmentFailed) return error("spawn_failed", "managed enrollment membership is unprovable");
		let enrolled: ManagedEnrollmentRecord;
		try {
			enrolled = await loadManagedEnrollmentRecord(this.settings.agentDir);
		} catch {
			return error("spawn_failed", "managed enrollment membership is unprovable");
		}
		if (enrolled.nativeIdentities.includes(lifecycleIdentity))
			return error("spawn_failed", "managed native identity cannot re-enter ordinary session.spawn");
		for (const root of enrolled.controlRoots) {
			if (this.#managedFailedRoots.has(root)) continue;
			try {
				const scopedIdentity = await deriveScopedIdempotencyIdentity(
					this.settings.agentDir,
					"session.spawn",
					callerKey,
					root,
				);
				if (this.#managedAttempts.has(scopedIdentity) || enrolled.nativeIdentities.includes(scopedIdentity))
					return error("spawn_failed", "managed native identity cannot re-enter ordinary session.spawn");
				const read = await readExistingStateForMutation(managedTaskDomainPath(root));
				if (read.kind !== "valid") continue;
				const state = validateManagedTaskDomain(read.value);
				const attempt =
					lookupManagedAttemptByNativeIdentity(state, lifecycleIdentity) ??
					lookupManagedAttemptByNativeIdentity(state, scopedIdentity) ??
					state.graphs.flatMap(graph => graph.attempts).find(item => item.native.key === callerKey);
				if (attempt) return error("spawn_failed", "managed native identity cannot re-enter ordinary session.spawn");
			} catch {}
		}
		return undefined;
	}

	async #driveVerifiedSpawn(
		lifecycleIdentity: string,
		admission: SpawnAdmissionInput,
		inFlight: SpawnInFlight,
		setOwner: (owned: boolean) => void,
	): Promise<BrokerResponse> {
		const key = await getBrokerIdentityKey(this.settings.agentDir);
		admission.parent?.lease.assertCurrent(admission.parent.connection);
		const parentRootSessionId = admission.parent
			? (admission.parent.context.rootSessionId ?? admission.parent.lease.host.ownerSessionId)
			: undefined;
		const parentSessionId = admission.parent?.lease.host.ownerSessionId;
		const parentDepth = admission.parent ? (admission.parent.context.depth ?? 0) : 0;
		const authority = this.#spawnAuthority;
		if (!authority) return error("unavailable", "spawn authority is unavailable");
		const requestBindingMac = spawnBindingMac(
			key,
			admission,
			admission.modelId ?? null,
			admission.modelPreset ?? null,
		);
		const existing = authority.claim(lifecycleIdentity);
		const availability = this.#spawnSubstrateProvider().availability?.();
		// A new idempotency key must not write a durable claim when no substrate is available,
		// but an existing durable claim still needs its terminal result or replay reconciled first.
		// Only a claim that has not launched yet needs current substrate availability.
		if (availability && !availability.ok && (existing === undefined || existing.state === "prepared"))
			return error("substrate_unavailable", availability.message);
		const worktreeIntent =
			admission.worktreePlan === undefined
				? undefined
				: existing?.worktree === undefined
					? claimWorktreeIntent(admission.worktreePlan)
					: existing.worktree;
		let pendingWorktreeReservation: LaunchWorktreeReservation | undefined;
		if (
			admission.worktreePlan !== undefined &&
			(existing === undefined || existing.state === "prepared") &&
			!this.#spawnWorktreeReservations.has(lifecycleIdentity)
		) {
			try {
				pendingWorktreeReservation =
					(await reserveLaunchWorktree(this.settings.agentDir, admission.worktreePlan.worktreePath)) ?? undefined;
			} catch (caught) {
				return error(
					"spawn_failed",
					`Unable to reserve session.spawn worktree: ${caught instanceof Error ? caught.message : String(caught)}`,
				);
			}
			if (!pendingWorktreeReservation)
				return error(
					"worktree_in_use",
					"The requested worktree is already held by another launch. Choose another worktree name or stop that session.",
				);
		}
		try {
			const resolveModels = async (): Promise<BrokerResponse | undefined> => {
				admission.parent?.lease.assertCurrent(admission.parent.connection);
				if (admission.modelPreset !== undefined) {
					const validated = validateBrokerModelPresetSync(this.settings.agentDir, admission.modelPreset);
					if (isBrokerResponse(validated)) return validated;
					admission.modelPreset = validated;
				}
				if (admission.modelId !== undefined) {
					const resolved = await this.#resolveModelPin(admission.modelId, { cwd: admission.cwd });
					if (!resolved.ok) return error("unknown_model", resolved.error);
					if (resolved.model === null)
						return error("unknown_model", "session.spawn modelId could not be resolved.");
					admission.modelId = resolved.model;
				}
				admission.parent?.lease.assertCurrent(admission.parent.connection);
				return undefined;
			};
			let decision: SpawnClaimDecision | undefined;
			if (existing !== undefined) {
				let existingBindingMac: string | undefined;
				if (existing.requestBindingMac === undefined) {
					const modelError = await resolveModels();
					if (modelError) return modelError;
					existingBindingMac = spawnBindingMac(
						key,
						admission,
						admission.modelId ?? null,
						admission.modelPreset ?? null,
					);
				}
				decision = await authority.claimOrJoin(
					lifecycleIdentity,
					existingBindingMac,
					existingBindingMac ?? requestBindingMac,
					parentRootSessionId,
					worktreeIntent,
					parentDepth,
					parentSessionId,
				);
				if (decision.kind === "owner") {
					setOwner(true);
					const modelError = await resolveModels();
					if (modelError) return modelError;
					const recoveredBindingMac = spawnBindingMac(
						key,
						admission,
						admission.modelId ?? null,
						admission.modelPreset ?? null,
					);
					if (recoveredBindingMac !== decision.claim.bindingMac)
						return error("idempotency_conflict", "session.spawn model selection differs from its durable claim");
				}
			} else {
				const modelError = await resolveModels();
				if (modelError) {
					const raced = authority.claim(lifecycleIdentity);
					if (raced === undefined) return modelError;
					decision = await authority.claimOrJoin(
						lifecycleIdentity,
						undefined,
						requestBindingMac,
						parentRootSessionId,
						worktreeIntent,
						parentDepth,
						parentSessionId,
					);
					if (decision.kind === "owner") {
						setOwner(true);
						return modelError;
					}
				} else {
					const bindingMac = spawnBindingMac(
						key,
						admission,
						admission.modelId ?? null,
						admission.modelPreset ?? null,
					);
					decision = await authority.claimOrJoin(
						lifecycleIdentity,
						bindingMac,
						requestBindingMac,
						parentRootSessionId,
						worktreeIntent,
						parentDepth,
						parentSessionId,
					);
				}
			}
			if (!decision) return error("spawn_failed", "session.spawn admission could not be durably established");
			if (decision.kind === "capacity")
				return error(
					"capacity",
					`Hosted child cap ${decision.cap} reached for this root. Close an existing child and wait for confirmed host release to free a slot; finishing its turn does not free a slot.`,
				);
			if (decision.kind === "depth")
				return error(
					"capacity",
					`Hosted child depth limit ${decision.maxDepth} reached for this root. Nested children inherit the root ownership and concurrency budget.`,
				);
			if (decision.kind === "worktree_in_use")
				return error(
					"worktree_in_use",
					`The requested worktree is reserved by pending spawn ${decision.claim.childId ?? decision.claim.claimId}. Choose another worktree name or stop that session.`,
				);
			if (decision.kind === "managed_key_conflict")
				return error("idempotency_conflict", "idempotency key is reserved by a managed task.dag attempt");
			if (decision.kind === "idempotency_conflict")
				return error("idempotency_conflict", "idempotency key conflicts with an existing session.spawn claim");
			if (decision.kind === "in_progress")
				return error("spawn_in_progress", `session.spawn is ${decision.claim.state}`);
			if (decision.kind === "terminal_uncertain") {
				if (decision.claim.substrateProof !== undefined && decision.claim.authorityRef === undefined)
					return await this.#reconcileUncertainRegistration(lifecycleIdentity, decision.claim);
				return error("terminal_uncertain", "session.spawn outcome is uncertain");
			}
			// A durable request match cannot transfer an existing child to another socket.
			if (admission.parent && decision.claim.authorityRef) {
				const persisted = authority.authority(lifecycleIdentity);
				if (!persisted || !this.parentConnections.owns(persisted))
					return error("not_owned", "Child authority is unavailable.");
				const lease = this.parentConnections.childLease(admission.parent.connection, lifecycleIdentity);
				if (lease !== admission.parent.lease) return error("not_owned", "Child belongs to another lease.");
			}
			if (decision.kind === "terminal") return this.#spawnTerminalResponse(decision.claim);
			if (decision.kind === "replay") return await this.#reconcileSpawnReplay(lifecycleIdentity, decision.claim);
			if (admission.worktreePlan && decision.claim.worktree)
				admission.worktreePlan = worktreePlanFromIntent(decision.claim.worktree);
			setOwner(true);
			inFlight.claimId = decision.claim.claimId;
			inFlight.phase = decision.claim.state;
			await this.ledger.begin(lifecycleIdentity, decision.claim.bindingMac, { spawnAnchor: true });
			if (pendingWorktreeReservation) {
				this.#spawnWorktreeReservations.set(lifecycleIdentity, pendingWorktreeReservation);
				pendingWorktreeReservation = undefined;
			}
			return await this.#driveSpawn(lifecycleIdentity, decision.claim, admission, inFlight, decision.recovery);
		} finally {
			if (pendingWorktreeReservation) {
				try {
					await pendingWorktreeReservation.release();
				} catch (caught) {
					logger.warn(`sdk broker: failed to release pending spawn worktree reservation: ${String(caught)}`);
				}
			}
		}
	}

	async #handleManagedTaskDag(
		input: Record<string, unknown>,
		idempotencyKey: string | undefined,
	): Promise<BrokerResponse> {
		if (input.action === "define") return this.#managedDefine(input);
		if (input.action === "advance") return this.#managedAdvance(input, idempotencyKey);
		if (input.action === "status") return this.#managedStatus(input);
		if (input.action === "revise") return this.#managedRevise(input);
		if (input.action === "cancel") return this.#managedCancel(input);
		if (input.action === "verify") return this.#managedVerify(input);
		return error("invalid_input", "unknown task.dag action");
	}

	async #verifiedManagedOwner(input: Record<string, unknown>): Promise<VerifiedManagedOwner> {
		const ownerSessionId = input.ownerSessionId;
		const attestationEpoch = input.attestationEpoch;
		const masterCapability = input.masterCapability;
		const controlRoot = input.controlRoot;
		const enrollmentId = input.enrollmentId;
		if (
			typeof ownerSessionId !== "string" ||
			!isCanonicalSessionId(ownerSessionId) ||
			typeof attestationEpoch !== "string" ||
			attestationEpoch.length === 0 ||
			attestationEpoch.length > 512 ||
			typeof masterCapability !== "string" ||
			masterCapability.length === 0 ||
			masterCapability.length > 16_384 ||
			typeof controlRoot !== "string" ||
			!path.isAbsolute(controlRoot) ||
			path.normalize(controlRoot) !== controlRoot ||
			typeof enrollmentId !== "string" ||
			enrollmentId.trim().length === 0 ||
			enrollmentId.length > 256
		)
			return { kind: "denied", response: error("invalid_input", "task.dag authorization is invalid") };
		if ("accepted" in input || "pass" in input || "receipt" in input)
			return { kind: "denied", response: error("invalid_input", "public verification material is not authority") };
		if (input.worktrees !== undefined) {
			if (!Array.isArray(input.worktrees) || input.worktrees.length === 0)
				return { kind: "denied", response: error("invalid_input", "worktrees are invalid") };
			if (
				input.worktrees.some(
					value => typeof value !== "string" || !path.isAbsolute(value) || path.normalize(value) !== value,
				)
			)
				return { kind: "denied", response: error("invalid_input", "worktrees are invalid") };
		}
		if (input.aliases !== undefined) {
			if (!Array.isArray(input.aliases))
				return { kind: "denied", response: error("invalid_input", "aliases are invalid") };
			if (
				input.aliases.some(
					value =>
						typeof value !== "string" || value.length === 0 || path.normalize(value) !== path.resolve(value),
				)
			)
				return { kind: "denied", response: error("invalid_input", "aliases are invalid") };
		}
		let allowed = false;
		try {
			allowed = (await this.verifyMasterCapability(ownerSessionId, masterCapability, attestationEpoch)).allowed;
		} finally {
			if (typeof input.masterCapability === "string") input.masterCapability = "";
		}
		if (!allowed)
			return { kind: "denied", response: error("spawn_failed", "master capability verification was denied") };
		const worktrees = Array.isArray(input.worktrees)
			? input.worktrees.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [controlRoot];
		const aliases = Array.isArray(input.aliases)
			? input.aliases.filter((value): value is string => typeof value === "string" && value.length > 0)
			: undefined;
		return {
			kind: "verified",
			ownerSessionId,
			attestationEpoch,
			controlRoot,
			enrollmentId,
			worktrees: worktrees.length > 0 ? worktrees : [controlRoot],
			...(aliases && aliases.length > 0 ? { aliases } : {}),
		};
	}

	#managedPublic(
		stateRevision: number,
		graphs: Array<{ id: string; revision: number; attempts: ManagedTaskAttempt[] }>,
	): Record<string, unknown> {
		return {
			stateRevision,
			graphs: graphs.map(graph => ({
				id: graph.id,
				revision: graph.revision,
				attempts: graph.attempts.length,
				nativeRefs: graph.attempts.map(attempt => attempt.native.identity),
				fences: graph.attempts.map(attempt => attempt.fence),
				validations: graph.attempts.map(attempt => attempt.validation),
				accepted: graph.attempts.map(attempt => attempt.accepted !== null),
			})),
		};
	}

	async #managedDefine(input: Record<string, unknown>): Promise<BrokerResponse> {
		if (
			typeof input.expectedRevision !== "number" ||
			!Number.isSafeInteger(input.expectedRevision) ||
			input.expectedRevision < 0
		)
			return error("invalid_input", "expectedRevision is required");
		if (typeof input.graphId !== "string" || input.graphId.trim().length === 0)
			return error("invalid_input", "graphId is required");
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			let rootWasEstablished = false;
			try {
				rootWasEstablished = (await loadManagedEnrollmentRecord(this.settings.agentDir)).establishedRoots.includes(
					binding.controlRoot,
				);
			} catch {
				throw new Error("native managed evidence exists");
			}
			// Publish the enrollment before the first domain snapshot.  The index is
			// the recovery root list, so this ordering leaves only a recoverable
			// stale index entry if the process dies before the state publication.
			await recordManagedEnrollment(this.settings.agentDir, binding.controlRoot);
			const result = await transactManagedTaskDomain(
				{
					binding,
					expectedRevision: input.expectedRevision,
					...(input.expectedRevision === 0
						? {
								assertNoManagedEvidence: async () => {
									let enrolled: ManagedEnrollmentRecord;
									try {
										enrolled = await loadManagedEnrollmentRecord(this.settings.agentDir);
									} catch {
										throw new Error("native managed evidence exists");
									}
									if (
										rootWasEstablished ||
										enrolled.establishedRoots.includes(binding.controlRoot) ||
										enrolled.publishingRoots.includes(binding.controlRoot) ||
										(enrolled.byRoot[binding.controlRoot] ?? []).length > 0
									)
										throw new Error("native managed evidence exists");
									await recordManagedEnrollment(this.settings.agentDir, binding.controlRoot);
								},
								beforeFirstPublication: async () => {
									await markManagedEnrollmentPublishing(this.settings.agentDir, binding.controlRoot);
								},
								onFirstPublication: async () => {
									await markManagedEnrollmentEstablished(this.settings.agentDir, binding.controlRoot);
								},
								onFirstPublicationAborted: async () => {
									await markManagedEnrollmentPending(this.settings.agentDir, binding.controlRoot);
								},
							}
						: {}),
				},
				async state =>
					defineManagedTaskGraph(state, {
						id: input.graphId as string,
						owner: auth.ownerSessionId,
						nodes: input.nodes,
					}),
			);
			await markManagedEnrollmentEstablished(this.settings.agentDir, binding.controlRoot);
			return {
				ok: true,
				result: {
					...this.#managedPublic(result.state.state_revision, result.state.graphs),
					graphId: result.result.id,
				},
			};
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed define failed");
		}
	}

	async #managedAdvance(input: Record<string, unknown>, idempotencyKey: string | undefined): Promise<BrokerResponse> {
		if (!idempotencyKey || idempotencyKey.length > 512)
			return error("invalid_input", "idempotencyKey is required for task.dag advance");
		if (
			typeof input.expectedRevision !== "number" ||
			!Number.isSafeInteger(input.expectedRevision) ||
			input.expectedRevision < 0
		)
			return error("invalid_input", "expectedRevision is required");
		if (typeof input.graphId !== "string" || typeof input.nodeId !== "string")
			return error("invalid_input", "graphId and nodeId are required");
		const maxAdmissions = input.maxAdmissions === undefined ? 1 : input.maxAdmissions;
		if (typeof maxAdmissions !== "number" || !Number.isSafeInteger(maxAdmissions) || maxAdmissions < 1)
			return error("invalid_input", "maxAdmissions is invalid");
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			const scopedIdentity = await deriveScopedIdempotencyIdentity(
				this.settings.agentDir,
				"session.spawn",
				idempotencyKey,
				binding.controlRoot,
			);
			const ordinaryAliases = await Promise.all([
				deriveIdempotencyIdentity(this.settings.agentDir, "session.spawn", idempotencyKey),
				deriveLegacyIdentity(this.settings.agentDir, "session.spawn", idempotencyKey),
			]);
			const authority = this.#spawnAuthority;
			if (!authority) return error("unavailable", "spawn authority is unavailable");
			const requestHash = managedIdentity({
				graphId: input.graphId,
				nodeId: input.nodeId,
				ownerSessionId: auth.ownerSessionId,
				controlRoot: binding.controlRoot,
			});
			const active = this.#spawnInFlight.get(scopedIdentity);
			if (active) {
				if (active.managedRequestHash !== requestHash)
					return error("idempotency_conflict", "idempotency key conflicts with a live managed task.dag advance");
				return await active.completion;
			}
			const reserved = await transactManagedTaskDomain(
				{ binding, expectedRevision: input.expectedRevision },
				async state => {
					const graph = state.graphs.find(item => item.id === input.graphId);
					if (!graph) throw new Error("graph owner mismatch");
					const node = graph.nodes.find(item => item.definition.id === input.nodeId);
					if (!node) throw new Error("node not ready");
					const workspace = path.resolve(node.definition.workspace);
					if (typeof input.cwd === "string" && input.cwd.length > 0 && path.resolve(input.cwd) !== workspace)
						throw new Error("cwd must match admitted workspace");
					const prior = state.graphs
						.flatMap(item => item.attempts)
						.find(
							attempt =>
								!attempt.retired &&
								attempt.native.key === idempotencyKey &&
								attempt.native.requestHash === requestHash &&
								attempt.nodeId === input.nodeId &&
								attempt.id === `attempt-${idempotencyKey}`,
						);
					const admitted = await observeOrAdmitManagedTask(state, {
						graphId: graph.id,
						owner: auth.ownerSessionId,
						nodeId: input.nodeId as string,
						attemptId: `attempt-${idempotencyKey}`,
						native: {
							key: idempotencyKey,
							identity: prior?.native.identity ?? scopedIdentity,
							requestHash,
						},
					});
					if (
						!(await authority.reserveManagedKeyAliases(
							ordinaryAliases,
							admitted.nativeIdentity,
							binding.controlRoot,
						))
					)
						throw new Error("idempotency key conflicts with an existing ordinary session.spawn claim");
					return admitted;
				},
			);
			const attemptRef = reserved.result;
			if (
				!managedAttemptRefMatches(
					attemptRef,
					reserved.state.graphs.flatMap(g => g.attempts).find(a => a.id === attemptRef.attemptId)!,
					binding,
				)
			)
				return error("spawn_failed", "managed attempt ref mismatch");
			const activeAfterAdmission = this.#spawnInFlight.get(attemptRef.nativeIdentity);
			if (activeAfterAdmission) {
				if (activeAfterAdmission.managedRequestHash !== requestHash)
					return error("idempotency_conflict", "idempotency key conflicts with a live managed task.dag advance");
				return await activeAfterAdmission.completion;
			}
			const node = reserved.state.graphs
				.find(graph => graph.id === attemptRef.graphId)
				?.nodes.find(item => item.definition.id === attemptRef.nodeId);
			const persisted = reserved.state.graphs
				.flatMap(graph => graph.attempts)
				?.find(item => item.id === attemptRef.attemptId);
			if (!node || !persisted) return error("spawn_failed", "admitted node missing");
			this.#managedAttempts.set(attemptRef.nativeIdentity, attemptRef);
			const spawnAdmission: SpawnAdmissionInput = {
				task: node.definition.task,
				masterCapability: "",
				ownerSessionId: auth.ownerSessionId,
				attestationEpoch: auth.attestationEpoch,
				cwd: path.resolve(node.definition.workspace),
				managedAttempt: attemptRef,
				managedBinding: binding,
				managedNativeVector: managedNativeVector(persisted),
			};
			const completion = Promise.withResolvers<BrokerResponse>();
			const inFlight: SpawnInFlight = {
				completion: completion.promise,
				resolve: completion.resolve,
				managedRequestHash: requestHash,
			};
			this.#spawnInFlight.set(attemptRef.nativeIdentity, inFlight);
			this.#spawnTasks.set(inFlight, spawnAdmission.task);
			let becameOwner = false;
			let completionResult: BrokerResponse = error("spawn_failed", "managed advance did not complete");
			try {
				await recordManagedEnrollment(this.settings.agentDir, binding.controlRoot, attemptRef.nativeIdentity);
				const driven = await this.#driveVerifiedSpawn(
					attemptRef.nativeIdentity,
					spawnAdmission,
					inFlight,
					owner => {
						becameOwner = owner;
					},
				);
				completionResult = driven;
				if (!driven.ok) return driven;
				const liveRevision = await currentManagedRevision(binding);
				completionResult = {
					ok: true,
					result: {
						...this.#managedPublic(liveRevision, reserved.state.graphs),
						attemptId: attemptRef.attemptId,
						nativeIdentity: attemptRef.nativeIdentity,
						spawn: driven.result,
					},
				};
				return completionResult;
			} catch (caught) {
				completionResult = error(
					"spawn_failed",
					caught instanceof Error ? caught.message : "managed advance failed",
				);
				throw caught;
			} finally {
				completion.resolve(completionResult);
				this.#spawnTasks.delete(inFlight);
				if (this.#spawnInFlight.get(attemptRef.nativeIdentity) === inFlight)
					this.#spawnInFlight.delete(attemptRef.nativeIdentity);
				if (becameOwner) await this.#spawnAuthority?.releaseOwner(attemptRef.nativeIdentity);
			}
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed advance failed");
		}
	}

	async #managedStatus(input: Record<string, unknown>): Promise<BrokerResponse> {
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			const target = managedTaskDomainPath(binding.controlRoot);
			const state = await withWorkflowStateLock(
				target,
				async () => {
					const read = await readExistingStateForMutation(target);
					if (read.kind !== "valid") throw new Error("established authority missing");
					const parsed = validateManagedTaskDomain(read.value);
					if (managedIdentity(parsed.binding) !== managedIdentity(binding))
						throw new Error("domain binding mismatch");
					return parsed;
				},
				{ cwd: binding.controlRoot, privateDurable: { directory: path.dirname(target) } },
			);
			return { ok: true, result: this.#managedPublic(state.state_revision, state.graphs) };
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed status failed");
		}
	}

	async #managedRevise(input: Record<string, unknown>): Promise<BrokerResponse> {
		if (typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision))
			return error("invalid_input", "expectedRevision is required");
		if (typeof input.graphId !== "string") return error("invalid_input", "graphId is required");
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		if (this.#managedEnrollmentFailed || this.#managedFailedRoots.has(auth.controlRoot))
			return error("terminal_uncertain", "managed enrollment membership is unprovable; revision was not applied");
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			const result = await transactManagedTaskDomain(
				{ binding, expectedRevision: input.expectedRevision },
				async state => {
					const graph = state.graphs.find(item => item.id === input.graphId);
					if (!graph || graph.owner !== auth.ownerSessionId) throw new Error("graph owner mismatch");
					return reviseManagedTaskGraph(state, graph, input.nodes);
				},
			);
			if (!(await this.#closeManagedAttempts(binding.controlRoot, input.graphId as string, result.result)))
				return error("terminal_uncertain", "managed child close remains unresolved after graph revision");
			return {
				ok: true,
				result: {
					...this.#managedPublic(result.state.state_revision, result.state.graphs),
					affected: result.result,
				},
			};
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed revise failed");
		}
	}

	async #managedCancel(input: Record<string, unknown>): Promise<BrokerResponse> {
		if (typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision))
			return error("invalid_input", "expectedRevision is required");
		if (typeof input.graphId !== "string") return error("invalid_input", "graphId is required");
		const ids = Array.isArray(input.nodeIds)
			? input.nodeIds.filter((value): value is string => typeof value === "string")
			: [];
		if (ids.length === 0) return error("invalid_input", "nodeIds are required");
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		if (this.#managedEnrollmentFailed || this.#managedFailedRoots.has(auth.controlRoot))
			return error(
				"terminal_uncertain",
				"managed enrollment membership is unprovable; cancellation was not applied",
			);
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			const result = await transactManagedTaskDomain(
				{ binding, expectedRevision: input.expectedRevision },
				async state => {
					const graph = state.graphs.find(item => item.id === input.graphId);
					if (!graph || graph.owner !== auth.ownerSessionId) throw new Error("graph owner mismatch");
					return cancelManagedTasks(graph, ids);
				},
			);
			if (!(await this.#closeManagedAttempts(binding.controlRoot, input.graphId as string, result.result)))
				return error("terminal_uncertain", "managed child close remains unresolved after cancellation");
			return {
				ok: true,
				result: {
					...this.#managedPublic(result.state.state_revision, result.state.graphs),
					affected: result.result,
				},
			};
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed cancel failed");
		}
	}
	async #managedVerify(input: Record<string, unknown>): Promise<BrokerResponse> {
		if (typeof input.graphId !== "string" || typeof input.nodeId !== "string")
			return error("invalid_input", "graphId and nodeId are required");
		const auth = await this.#verifiedManagedOwner(input);
		if (auth.kind === "denied") return auth.response;
		try {
			const binding = await createManagedDomainBinding({
				controlRoot: auth.controlRoot,
				agentDir: this.settings.agentDir,
				enrollmentId: auth.enrollmentId,
				worktrees: auth.worktrees,
				...(auth.aliases ? { aliases: auth.aliases } : {}),
			});
			const verified = await verifyManagedTaskAttempt({
				binding,
				graphId: input.graphId,
				nodeId: input.nodeId,
				owner: auth.ownerSessionId,
			});
			return { ok: true, result: { ...verified, commandsStarted: verified.started } };
		} catch (caught) {
			return error("spawn_failed", caught instanceof Error ? caught.message : "managed verify failed");
		}
	}

	/** Safe, allowlisted spawn result projection; never carries request material. */
	#spawnResult(code: "spawn_accepted" | "spawn_replayed", claim: SpawnClaimV2): Record<string, unknown> {
		const authorityRecord = this.#spawnAuthority?.authority(claim.lifecycleIdentity);
		const seed = claim.seed;
		return {
			code,
			claimId: claim.claimId,
			...(claim.childId === undefined ? {} : { sessionId: claim.childId }),
			...(authorityRecord === undefined ? {} : { substrateKind: authorityRecord.substrateKind }),
			...(authorityRecord?.relation === undefined ? {} : { relation: cloneSpawnRelation(authorityRecord.relation) }),
			...(authorityRecord?.endpointCwd === undefined ? {} : { cwd: authorityRecord.endpointCwd }),
			...(seed === undefined
				? {}
				: {
						seed: {
							phase: seed.phase,
							clientRef: seed.clientRef,
							...(seed.commandId === undefined ? {} : { commandId: seed.commandId }),
							...(seed.turnId === undefined ? {} : { turnId: seed.turnId }),
							...(seed.lastQ26Status === undefined ? {} : { status: seed.lastQ26Status }),
						},
					}),
		};
	}

	#spawnTerminalResponse(claim: SpawnClaimV2): BrokerResponse {
		if (claim.state === "accepted") return { ok: true, result: this.#spawnResult("spawn_replayed", claim) };
		if (claim.state === "pre_send_rejected")
			return claim.failure
				? spawnFailureError(claim.failure)
				: error("spawn_failed", "session.spawn was rejected before seed handoff");
		return error("resource_gone", "session.spawn claim is closed");
	}

	/** Re-prove an unbound launch on an idempotent retry instead of fencing it forever. */
	async #reconcileUncertainRegistration(lifecycleIdentity: string, claim: SpawnClaimV2): Promise<BrokerResponse> {
		const proof = claim.substrateProof;
		if (claim.state !== "uncertain" || claim.authorityRef !== undefined || !claim.childId || proof === undefined)
			return error("terminal_uncertain", "session.spawn registration authority is unavailable for reconciliation");
		const provider = this.#spawnSubstrateProvider();
		let verdict: "verified" | "mismatch" | "gone";
		try {
			verdict = await provider.verify(proof);
		} catch {
			return error("terminal_uncertain", "session.spawn registration proof could not be re-verified");
		}
		if (verdict === "mismatch")
			return error("terminal_uncertain", "session.spawn registration proof no longer matches the launch");
		if (verdict === "verified") {
			try {
				const closed = await provider.close(proof);
				if (!closed.ok)
					return error(
						"terminal_uncertain",
						"session.spawn child registration remains unresolved after the bounded close attempt",
					);
			} catch {
				return error("terminal_uncertain", "session.spawn child registration close could not be verified");
			}
		}
		const failure: SpawnSubstrateFailure = {
			substrateKind: proof.substrateKind,
			code: "child_registration_reconciled_failed",
			message:
				verdict === "gone"
					? "session.spawn child host exited before registration"
					: "session.spawn child host was closed before registration",
		};
		try {
			await this.#spawnAuthority?.persistTransition(lifecycleIdentity, {
				claimId: claim.claimId,
				from: "uncertain",
				to: "pre_send_rejected",
				failure,
			});
			await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
		} catch {
			return error("terminal_uncertain", "session.spawn registration reconciliation could not be persisted");
		}
		return spawnFailureError(failure);
	}

	async #releaseSpawnWorktreeReservation(lifecycleIdentity: string): Promise<void> {
		const reservation = this.#spawnWorktreeReservations.get(lifecycleIdentity);
		if (!reservation) return;
		this.#spawnWorktreeReservations.delete(lifecycleIdentity);
		try {
			await reservation.release();
		} catch (error) {
			logger.warn(`sdk broker: failed to release spawn worktree reservation: ${String(error)}`);
		}
	}

	#spawnSubstrateProvider(): SpawnSubstrateProvider {
		if (this.settings.spawnSubstrateProvider) return this.settings.spawnSubstrateProvider;
		this.settings.spawnSubstrateProvider = createSpawnSubstrateProvider({
			launchStateRoot: this.settings.agentDir,
		});
		return this.settings.spawnSubstrateProvider;
	}

	/**
	 * Drives one exclusively owned claim through the durable spawn state machine.
	 * Every effect is fenced by a prior fsynced transition: substrate_starting
	 * precedes launch, dispatching (lease consumption) precedes the prompt frame,
	 * and accepted precedes the success response.
	 */
	async #driveSpawn(
		lifecycleIdentity: string,
		claim: SpawnClaimV2,
		admission: SpawnAdmissionInput,
		inFlight: SpawnInFlight,
		recovered = false,
	): Promise<BrokerResponse> {
		const store = this.#spawnAuthority;
		if (!store) return error("unavailable", "spawn authority is unavailable");
		const provider = this.#spawnSubstrateProvider();
		let current = claim;
		let handedOff = false;
		const settlePreparedRejection = async (response: BrokerResponse): Promise<BrokerResponse> => {
			if (current.state !== "prepared") return response;
			let settled = false;
			try {
				settled = reconcilePreparedWorktree(current);
			} catch {
				settled = false;
			}
			if (!settled)
				return error(
					"terminal_uncertain",
					"Parent spawn worktree cleanup could not be verified; the reserved slot remains unresolved.",
				);
			try {
				if (current.worktree && !releasePreparedWorktreeBackup(worktreePlanFromIntent(current.worktree)))
					return error(
						"terminal_uncertain",
						"Parent spawn worktree ownership proof could not be released; the reserved slot remains unresolved.",
					);
				await store.persistTransition(lifecycleIdentity, {
					claimId: current.claimId,
					from: "prepared",
					to: "closed",
				});

				await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
			} catch {
				return error("terminal_uncertain", "Parent spawn pre-launch rejection could not be durably recorded.");
			}
			return response;
		};
		// Set the moment a substrate exists. After this point a failure is
		// ambiguous, never an ordinary pre-effect failure.
		let launchedProof: SpawnSubstrateProof | undefined;
		let pinnedRegistration: SpawnHostRegistration | undefined;
		let contextInstallFailure: string | undefined;
		let hostStorageProbeCleanup: (() => void) | undefined;
		try {
			if (current.state === "prepared") {
				if (admission.worktreePlan) {
					const occupant = worktreeOccupant(
						this.index.listSessions().sessions,
						admission.worktreePlan.worktreePath,
					);
					if (occupant)
						return await settlePreparedRejection(
							error(
								"worktree_in_use",
								`The requested worktree is already held by session ${occupant}. Choose another worktree name or stop that session.`,
							),
						);
					try {
						const prepared = await prepareBrokerLaunchWorktree(admission.worktreePlan, {
							signal: admission.parent?.lease.signal,
							deadlineAt: Date.now() + 60_000,
						});
						if (
							!prepared.enabled ||
							path.resolve(prepared.cwd) !== path.resolve(admission.worktreePlan.worktreePath)
						)
							throw new Error("Lifecycle worktree preparation did not preserve the durable worktree identity.");
						admission.worktreeReceipt = {
							created: prepared.created,
							reused: prepared.reused,
							...(prepared.branch ? { branch: prepared.branch } : {}),
						};
					} catch (caught) {
						const code = (caught as { code?: string }).code;
						if (code === "worktree_preparation_timeout")
							return await settlePreparedRejection(
								error(
									"worktree_preparation_timeout",
									"Worktree preparation exceeded its deadline before the child was launched.",
								),
							);
						if (code === "dependency_preparation_timeout")
							return await settlePreparedRejection(
								error(
									"dependency_preparation_timeout",
									"Dependency preparation exceeded its deadline before the child was launched.",
								),
							);
						return await settlePreparedRejection(
							error(
								"spawn_failed",
								`Unable to prepare lifecycle worktree: ${caught instanceof Error ? caught.message : String(caught)}`,
							),
						);
					}
					admission.parent?.lease.assertCurrent(admission.parent.connection);
				}
				// Only an exclusively owned, pre-launch claim may create a binding.
				if (admission.parent)
					this.parentConnections.bindChild(admission.parent.connection, admission.parent.lease, lifecycleIdentity);
				const childId = current.childId ?? randomUUID();
				const spawnRelation: SpawnRelationV1 | undefined = admission.parent
					? {
							version: SPAWN_RELATION_VERSION,
							relationId: spawnRelationId(lifecycleIdentity),
							parentSessionId: admission.parent.lease.host.ownerSessionId,
							rootSessionId:
								current.parentRootSessionId ??
								admission.parent.context.rootSessionId ??
								admission.parent.lease.host.ownerSessionId,
							childSessionId: childId,
							...(admission.label === undefined ? {} : { label: admission.label }),
							...(admission.spawningToolCallId === undefined
								? {}
								: { spawningToolCallId: admission.spawningToolCallId }),
							createdAt: current.createdAt,
							workspace: {
								cwd: await canonicalSessionCwd(admission.cwd),
								worktreeRoot: await sessionWorktreeRoot(admission.cwd),
								...(admission.worktreePlan === undefined
									? {}
									: {
											worktree: {
												path: path.resolve(admission.worktreePlan.worktreePath),
												...(admission.worktreeName === undefined ? {} : { name: admission.worktreeName }),
												...(admission.worktreePlan.branchName === null
													? {}
													: { branch: admission.worktreePlan.branchName }),
												...(admission.worktreeReceipt === undefined
													? {}
													: {
															created: admission.worktreeReceipt.created,
															reused: admission.worktreeReceipt.reused,
														}),
											},
										}),
							},
						}
					: undefined;
				const prepared = await prepareSpawnChildHostLaunchWithHostStorageProbe(this, {
					cwd: admission.cwd,
					childId,
					...(spawnRelation === undefined ? {} : { spawnProvenance: spawnRelation }),
					...(admission.parent
						? {
								inheritedContext: {
									leaseId: admission.parent.lease.id,
									grantEpoch: admission.parent.lease.epoch,
									...inheritedLaunchPolicy(admission.parent.context),
								},
							}
						: {}),
					...(admission.modelId === undefined ? {} : { modelId: admission.modelId }),
					...(admission.modelPreset === undefined ? {} : { modelPreset: admission.modelPreset }),
				});
				const prep = prepared.launch;
				hostStorageProbeCleanup = prepared.hostStorageProbeCleanup;
				if (admission.managedAttempt && admission.managedBinding && admission.managedNativeVector) {
					try {
						current = await withManagedNativeEffectAuthorized(
							admission.managedBinding,
							admission.managedAttempt.nativeIdentity,
							admission.managedNativeVector,
							"launch",
							async () =>
								(
									await store.persistTransition(
										lifecycleIdentity,
										{
											claimId: current.claimId,
											from: "prepared",
											to: "substrate_starting",
											childId: prep.childId,
											launchCwd: prep.cwd,
										},
										admission.parent
											? () => admission.parent!.lease.assertCurrent(admission.parent!.connection)
											: undefined,
									)
								).claim,
						);
					} catch (caught) {
						return await settlePreparedRejection(
							error("spawn_failed", caught instanceof Error ? caught.message : "managed native fence denied"),
						);
					}
				} else {
					current = (
						await store.persistTransition(
							lifecycleIdentity,
							{
								claimId: current.claimId,
								from: "prepared",
								to: "substrate_starting",
								childId: prep.childId,
								launchCwd: prep.cwd,
							},
							admission.parent
								? () => admission.parent!.lease.assertCurrent(admission.parent!.connection)
								: undefined,
						)
					).claim;
				}
				inFlight.phase = current.state;
				if (current.state === "substrate_starting" && current.worktree)
					releasePreparedWorktreeBackup(worktreePlanFromIntent(current.worktree));
				admission.parent?.lease.assertCurrent(admission.parent.connection);
				const launched = await provider.launch({
					childSessionId: prep.childId,
					cwd: prep.cwd,
					argv: prep.argv,
					inheritedEnv: prep.inheritedEnv,
					env: admission.parent
						? {
								...prep.env,
								GJC_SPAWNED_BY_SESSION: admission.parent.lease.host.ownerSessionId,
								GJC_SPAWNED_BY_STATE_ROOT: admission.parent.lease.host.ownerStateRoot,
								GJC_PARENT_SDK_ENDPOINT: path.join(
									admission.parent.lease.host.ownerStateRoot,
									"sdk",
									`${admission.parent.lease.host.ownerSessionId}.json`,
								),
							}
						: prep.env,
				});
				if (launched.ok) launchedProof = launched.proof;
				if (!launched.ok) {
					const failure: SpawnSubstrateFailure = {
						substrateKind: launched.code === "substrate_unavailable" ? "headless" : "tmux",
						code: launched.code,
						message: launched.message,
					};
					if (launched.cleanupUnproven === true) {
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "uncertain",
								failure: {
									...failure,
									code: "substrate_cleanup_unproven",
									message: "session.spawn substrate cleanup could not be proven",
								},
							})
						).claim;
						inFlight.phase = current.state;
						return error(
							"terminal_uncertain",
							"session.spawn substrate cleanup could not be proven; the launch remains recoverable",
						);
					}
					current = (
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: "substrate_starting",
							to: "pre_send_rejected",
							failure,
						})
					).claim;
					return spawnFailureError(failure);
				}
				if (
					launched.proof.pid === undefined ||
					!Number.isSafeInteger(launched.proof.pid) ||
					launched.proof.pid <= 0 ||
					!safeSpawnOpaque(launched.proof.processIncarnation)
				) {
					const failure: SpawnSubstrateFailure = {
						substrateKind: launched.proof.substrateKind,
						code: "substrate_proof_failed",
						message: "session.spawn substrate lacks lifecycle process authority",
					};
					const release = await this.#releaseUnownedSubstrate(
						provider,
						launchedProof,
						admission.parent !== undefined,
					);
					if (release === "unresolved") {
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "uncertain",
								failure: {
									substrateKind: launched.proof.substrateKind,
									code: "child_registration_release_unproven",
									message: "session.spawn child registration could not prove substrate release",
								},
							})
						).claim;
						launchedProof = undefined;
						return error(
							"terminal_uncertain",
							"session.spawn substrate release could not be proven after the launch proof failed",
						);
					}
					current = (
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: "substrate_starting",
							to: "pre_send_rejected",
							failure,
						})
					).claim;
					launchedProof = undefined;
					return spawnFailureError(failure);
				}
				current = (
					await store.persistTransition(lifecycleIdentity, {
						claimId: current.claimId,
						from: "substrate_starting",
						to: "substrate_starting",
						childId: prep.childId,
						substrateProof: launched.proof,
					})
				).claim;
				inFlight.phase = current.state;
				if (admission.managedAttempt && admission.managedBinding) {
					let attempt: ManagedTaskAttempt | undefined;
					try {
						attempt = await inspectManagedAttemptByNativeIdentity(
							admission.managedBinding,
							admission.managedAttempt.nativeIdentity,
						);
					} catch {
						// A failed fence read cannot prove the launch is still authorized.
					}
					if (attempt?.fence !== "current" || attempt?.retired) {
						const release = await this.#releaseUnownedSubstrate(provider, launched.proof);
						let gone = release === "gone";
						if (release === "closed") {
							try {
								gone = (await provider.verify(launched.proof)) === "gone";
							} catch {
								gone = false;
							}
						}
						if (gone) {
							current = (
								await store.persistTransition(lifecycleIdentity, {
									claimId: current.claimId,
									from: "substrate_starting",
									to: "closed",
								})
							).claim;
							inFlight.phase = current.state;
							launchedProof = undefined;
							return error("spawn_failed", "managed attempt was fenced while its child was launching");
						}
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "uncertain",
								failure: {
									substrateKind: launched.proof.substrateKind,
									code: "managed_child_close_unresolved",
									message: "managed child close could not be proven after its attempt was fenced",
								},
							})
						).claim;
						inFlight.phase = current.state;
						launchedProof = undefined;
						return error("terminal_uncertain", "managed child close is unresolved after its attempt was fenced");
					}
				}
				// The substrate proof names the managed supervisor (cleanup authority);
				// the lifecycle marker and registration must name the real SDK host.
				const resolution = await provider.resolveLifecycleOwner(launched.proof, prep.semanticReadyDeadlineAt);
				if (!resolution.ok || Date.now() >= prep.semanticReadyDeadlineAt) {
					const reason = resolution.ok ? "owner_deadline" : resolution.code;
					const release = await this.#releaseUnownedSubstrate(
						provider,
						launchedProof,
						admission.parent !== undefined,
					);
					if (release === "closed" || release === "gone") {
						const failure: SpawnSubstrateFailure = {
							substrateKind: launched.proof.substrateKind,
							code: "lifecycle_owner_unresolved",
							message: `session.spawn lifecycle owner resolution failed (${reason})`,
						};
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "pre_send_rejected",
								failure,
							})
						).claim;
						launchedProof = undefined;
						return spawnFailureError(failure);
					}
					current = (
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: "substrate_starting",
							to: "uncertain",
							failure: {
								substrateKind: launched.proof.substrateKind,
								code: "child_registration_release_unproven",
								message: "session.spawn child registration could not prove substrate release",
							},
						})
					).claim;
					launchedProof = undefined;
					return error(
						"terminal_uncertain",
						`session.spawn lifecycle owner resolution failed (${reason}) and substrate release could not be proven`,
					);
				}
				const { pid, incarnation } = resolution.owner;
				if (!Number.isSafeInteger(pid) || pid <= 0 || !safeSpawnOpaque(incarnation))
					throw new Error("Invalid resolved lifecycle owner");
				const marker = { pid, incarnation, effectMarker: prep.effectMarker };
				if (Date.now() >= prep.semanticReadyDeadlineAt) throw new Error("Lifecycle owner deadline expired");
				await writeEffectMarker(prep.stateRoot, prep.childId, marker);
				if (Date.now() >= prep.semanticReadyDeadlineAt) throw new Error("Lifecycle marker deadline expired");
				const registrationRequest = {
					childId: prep.childId,
					cwd: prep.cwd,
					stateRoot: prep.stateRoot,
					owner: resolution.owner,
					effectMarker: prep.effectMarker,
				};
				let registration = await this.#spawnPromptLayer.awaitRegistration({
					...registrationRequest,
					deadlineAt: prep.semanticReadyDeadlineAt,
				});
				// No row was observed in time, but the host published readiness, which it
				// does only after registering and only before its cutoff. The observer was
				// too slow, not the host: allow one bounded post-deadline observation.
				// Readiness only gates this extra look (the host may still be writing its
				// commit); admission below still needs the exact predicate on that fresh
				// read and the late verdict, which requires the host's startup commit.
				let firstMiss: SpawnRegistrationMiss | undefined;
				// Retain exact-launch validated evidence for refusal diagnostics only, not
				// cleanup authority: promotion may fence the receipt before the next read.
				let observedStartupFailure: LifecycleFailureArtifact | undefined;
				const ownerAlive = (): boolean => processIncarnationForBroker(this, pid) === incarnation;
				if (
					!registration.ok &&
					registration.reason !== "mismatch" &&
					ownerAlive() &&
					(await hasSessionLifecycleReadiness(prep.stateRoot, prep.childId, marker))
				) {
					observedStartupFailure = await readSessionLifecycleFailure(prep.stateRoot, prep.childId, marker);
					if (observedStartupFailure === undefined) {
						firstMiss = registration.reason ?? "inconclusive";
						registration = await this.#spawnPromptLayer.awaitRegistration({
							...registrationRequest,
							deadlineAt: Date.now() + SPAWN_LATE_REGISTRATION_RECHECK_MS,
							// An owner that provably exited or a readable failure receipt already
							// decides the refusal; do not hold the spawn (or keep polling a
							// contended index) for the bound. Only the tri-state observer decides
							// exit: an owner it cannot query (a Windows PID that fails to open is
							// one) is uncertain, not death, and a receipt still being promoted is
							// not yet readable (ending on it would misreport the failure as a
							// timeout); both keep waiting.
							recheck: {
								decided: async () => {
									if (spawnOwnerProvablyExited(pid, incarnation)) return true;
									observedStartupFailure ??= await readSessionLifecycleFailure(
										prep.stateRoot,
										prep.childId,
										marker,
									);
									return observedStartupFailure !== undefined;
								},
							},
						});
					}
				}
				const registrationMatches =
					registration.ok &&
					registration.registration.sessionId === prep.childId &&
					registration.registration.pid === pid &&
					registration.registration.processIncarnation === incarnation &&
					registration.registration.lifecycleRequestId === prep.effectMarker &&
					Number.isSafeInteger(registration.registration.endpointGeneration) &&
					registration.registration.endpointGeneration > 0 &&
					resolveEquivalentPath(registration.registration.cwd) === resolveEquivalentPath(prep.cwd) &&
					resolveEquivalentPath(registration.registration.stateRoot) === resolveEquivalentPath(prep.stateRoot);
				// The registration layer evaluates a read that began before the deadline
				// even when it ends after it, so a slow observer no longer discards a
				// host that registered in time. Registration is not readiness, though:
				// past the deadline the host may already be rolling back, so a late
				// observation is admitted only on the host's startup commit.
				const lateVerdict =
					registrationMatches && Date.now() >= prep.semanticReadyDeadlineAt
						? await awaitLateSpawnHostVerdict(
								prep.stateRoot,
								prep.childId,
								marker,
								prep.terminationStartDeadlineAt,
								pid => processIncarnationForBroker(this, pid),
							)
						: ({ kind: "ready" } as const);
				// `!registration.ok` is implied by `!registrationMatches`; it is kept for type narrowing.
				if (!registrationMatches || lateVerdict.kind !== "ready" || !registration.ok) {
					const startupFailure =
						lateVerdict.kind === "failed"
							? lateVerdict.failure
							: (observedStartupFailure ??
								(await readSessionLifecycleFailure(prep.stateRoot, prep.childId, marker)));
					const miss: SpawnRegistrationMiss | undefined = !registration.ok
						? registration.reason
						: registrationMatches
							? "unconfirmed"
							: "mismatch";
					const recheckNote =
						firstMiss === undefined
							? ""
							: ` (first observation: ${firstMiss}; the host published readiness, and a post-deadline recheck was taken)`;
					if (startupFailure === undefined)
						logger.warn(
							`sdk broker: spawn child ${prep.childId} registration not admitted (${miss ?? "unknown"})${recheckNote}`,
						);
					const release = await this.#releaseUnownedSubstrate(
						provider,
						launchedProof,
						admission.parent !== undefined,
					);
					if (release === "closed" || release === "gone") {
						const failure: SpawnSubstrateFailure = {
							substrateKind: launched.proof.substrateKind,
							code: startupFailure === undefined ? "child_registration_timeout" : "child_registration_failed",
							message:
								startupFailure === undefined
									? spawnRegistrationMissMessage(miss) + recheckNote
									: `session.spawn child host failed during ${startupFailure.phase}/${startupFailure.reason}`,
						};
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "pre_send_rejected",
								failure,
							})
						).claim;
						launchedProof = undefined;
						return spawnFailureError(failure);
					}
					const unresolvedRelease: SpawnSubstrateFailure = {
						substrateKind: launched.proof.substrateKind,
						code: "child_registration_release_unproven",
						message: "session.spawn child registration could not prove substrate release",
					};
					current = (
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: "substrate_starting",
							to: "uncertain",
							failure: unresolvedRelease,
						})
					).claim;
					launchedProof = undefined;
					return error(
						"terminal_uncertain",
						"session.spawn child registration is uncertain (substrate release could not be proven)" +
							(startupFailure ? ` (${startupFailure.phase}/${startupFailure.reason})` : ""),
					);
				}
				if (firstMiss !== undefined)
					logger.info(
						`sdk broker: spawn child ${prep.childId} admitted by the post-deadline recheck (first observation: ${firstMiss})`,
					);
				pinnedRegistration = registration.registration;
				if (admission.parent) {
					const { lease, connection, context } = admission.parent;
					contextInstallFailure =
						"Inherited child context was not installed. Update host support for inherited_context_install_v2 and retry with a live parent using persisted auth.";
					lease.assertCurrent(connection);
					const authorityKey = await getSecureLocalAuthority(this.settings.agentDir);
					const binding = { childId: prep.childId, leaseId: lease.id, grantEpoch: lease.epoch };
					lease.assertCurrent(connection);
					const installed = await this.#spawnChildExchange({
						sessionId: prep.childId,
						pinned: pinnedRegistration,
						frameWithCapabilities: (id, _row, capabilities) => {
							if (context.disableProjectPlugins && !capabilities.has(INHERITED_PROJECT_PLUGIN_POLICY)) {
								contextInstallFailure = `Inherited child context was not installed. Update the child host to support ${INHERITED_PROJECT_PLUGIN_POLICY}.`;
								throw new Error(contextInstallFailure);
							}
							const childContext = inheritedContextForVersion(
								{
									...context,
									rootSessionId: context.rootSessionId ?? lease.host.ownerSessionId,
									depth: (context.depth ?? 0) + 1,
								},
								capabilities.has(INHERITED_CONTEXT_INSTALL_V2) ? 2 : 1,
							);
							return { ...inheritedContextFrame(authorityKey, binding, childContext), id };
						},
						responseType: "inherited_context_install_result",
						timeoutMs: 2_000,
						requiredCapability: INHERITED_CONTEXT_INSTALL_V2,
						signal: lease.signal,
						beforeSend: () => lease.assertCurrent(connection),
					});
					lease.assertCurrent(connection);
					if (installed.frame?.ok !== true) throw new Error("Inherited child context installation was denied.");
					contextInstallFailure = undefined;
				}
				// Taken now, while the registration is fresh, so attribution never depends
				// on where a symlinked spelling points later.
				// Same primitive as `spawnOwnerForRow`'s `resolveEquivalentPath`, minus its
				// lexical fallback, so an unresolvable root is never recorded as canonical.
				const stateRootIdentity = resolveExistingEquivalentPath(registration.registration.stateRoot);
				const now = Date.now();
				const proof = launched.proof;
				const authorityRecord: SpawnAuthorityV1 = {
					version: 1,
					authorityId: randomBytes(24).toString("base64url"),
					claimId: current.claimId,
					childId: prep.childId,
					ownerSessionId: admission.ownerSessionId,
					...(admission.parent
						? {
								ownerKind: "parent" as const,
								ownerEndpointGeneration: admission.parent.lease.host.ownerEndpointGeneration,
								ownerPid: admission.parent.lease.host.ownerPid,
								ownerIncarnation: admission.parent.lease.host.ownerIncarnation,
								ownerCwd: admission.parent.lease.host.ownerCwd,
								ownerStateRoot: admission.parent.lease.host.ownerStateRoot,
							}
						: {}),
					lifecycleIdentity,
					substrateKind: proof.substrateKind,
					providerIdentity: proof.providerIdentity,
					...(spawnRelation === undefined ? {} : { relation: cloneSpawnRelation(spawnRelation) }),
					...(proof.nativeSessionId === undefined ? {} : { nativeSessionId: proof.nativeSessionId }),
					...(proof.pid === undefined ? {} : { pid: proof.pid }),
					...(proof.processIncarnation === undefined ? {} : { processIncarnation: proof.processIncarnation }),
					...(proof.ownerGeneration === undefined ? {} : { ownerGeneration: proof.ownerGeneration }),
					...(proof.stateFileProof === undefined ? {} : { stateFileProof: proof.stateFileProof }),
					endpointGeneration: registration.registration.endpointGeneration,
					endpointPid: registration.registration.pid,
					endpointIncarnation: registration.registration.processIncarnation,
					endpointCwd: registration.registration.cwd,
					endpointStateRoot: registration.registration.stateRoot,
					...(stateRootIdentity === undefined ? {} : { endpointStateRootIdentity: stateRootIdentity }),
					closeState: "active",
					createdAt: now,
					updatedAt: now,
				};
				current = (
					await store.persistTransition(
						lifecycleIdentity,
						{
							claimId: current.claimId,
							from: "substrate_starting",
							to: "authority_active",
							childId: prep.childId,
							authority: authorityRecord,
						},
						admission.parent
							? () => admission.parent!.lease.assertCurrent(admission.parent!.connection)
							: undefined,
					)
				).claim;
				inFlight.phase = current.state;
			}
			if (current.state === "authority_active") await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
			if (current.state === "authority_active") {
				const seed: SeedDeliveryV2 = {
					version: 2,
					phase: "prepared",
					clientRef: randomBytes(24).toString("base64url"),
				};
				current = (
					await store.persistTransition(lifecycleIdentity, {
						claimId: current.claimId,
						from: "authority_active",
						to: "seed_prepared",
						seed,
					})
				).claim;
				inFlight.phase = current.state;
			}
			if (
				current.state !== "seed_prepared" ||
				current.preSendLease?.status !== "owned" ||
				!current.seed ||
				!current.childId
			)
				return error("terminal_uncertain", "session.spawn cannot proceed from its durable state");
			// A recovery owner resumes a claim whose substrate was launched by an
			// earlier process. Re-prove that exact substrate before handing off the
			// seed: a replaced or vanished substrate must never receive the prompt.
			if (recovered) {
				const recoveredAuthority = store.authority(lifecycleIdentity);
				if (!recoveredAuthority)
					return error("terminal_uncertain", "session.spawn authority is unavailable after restart");
				// A recovery owner has no in-process pin, so it must come from durable
				// authority. An absent pin is missing evidence, not permission to
				// match on session id alone.
				pinnedRegistration = spawnPinFromAuthority(recoveredAuthority);
				let verdict: "verified" | "mismatch" | "gone";
				try {
					verdict =
						pinnedRegistration === undefined
							? "gone"
							: await provider.verify(spawnProofFromAuthority(recoveredAuthority));
				} catch {
					verdict = "gone";
				}
				if (verdict !== "verified") {
					current = (
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: current.state,
							to: "uncertain",
							seed: { ...current.seed, phase: "uncertain" },
						})
					).claim;
					inFlight.phase = current.state;
					return error("terminal_uncertain", "session.spawn substrate could not be re-proven after restart");
				}
			}
			const childId = current.childId;
			const preparedSeed = current.seed;
			const preSendLeaseEpoch = current.preSendLease.epoch;
			const exactPinnedRegistration = pinnedRegistration;
			// Dispatch without a complete pin must never consume the pre-send lease.
			if (exactPinnedRegistration === undefined)
				return error("terminal_uncertain", "session.spawn endpoint pin is unavailable before dispatch");
			const dispatchSeed = async (): Promise<SpawnPromptDispatch> => {
				admission.parent?.lease.assertCurrent(admission.parent.connection);
				const dispatch = this.#spawnPromptLayer.dispatch({
					sessionId: childId,
					task: admission.task,
					clientRef: preparedSeed.clientRef,
					pinned: exactPinnedRegistration,
					...(admission.parent ? { signal: admission.parent.lease.signal } : {}),
				});
				if (admission.parent)
					this.#watchParentSeed(
						admission.parent.lease,
						lifecycleIdentity,
						exactPinnedRegistration,
						preparedSeed.clientRef,
						dispatch,
					);
				return await dispatch;
			};
			let dispatched: SpawnPromptDispatch;
			if (admission.managedAttempt && admission.managedBinding && admission.managedNativeVector) {
				try {
					dispatched = await withManagedNativeEffectAuthorized(
						admission.managedBinding,
						admission.managedAttempt.nativeIdentity,
						admission.managedNativeVector,
						"seed",
						async () => {
							current = (
								await store.persistTransition(lifecycleIdentity, {
									claimId: current.claimId,
									from: "seed_prepared",
									to: "dispatching",
									leaseEpoch: preSendLeaseEpoch,
									seed: { ...preparedSeed, phase: "dispatching" },
								})
							).claim;
							inFlight.phase = current.state;
							handedOff = true;
							return await dispatchSeed();
						},
					);
				} catch (caught) {
					if (handedOff) throw caught;
					return error("spawn_failed", caught instanceof Error ? caught.message : "managed native fence denied");
				}
			} else {
				current = (
					await store.persistTransition(
						lifecycleIdentity,
						{
							claimId: current.claimId,
							from: "seed_prepared",
							to: "dispatching",
							leaseEpoch: current.preSendLease.epoch,
							seed: { ...preparedSeed, phase: "dispatching" },
						},
						admission.parent
							? () => admission.parent!.lease.assertCurrent(admission.parent!.connection)
							: undefined,
					)
				).claim;
				inFlight.phase = current.state;
				admission.parent?.lease.assertCurrent(admission.parent.connection);
				handedOff = true;
				dispatched = await dispatchSeed();
			}
			if (dispatched.kind === "accepted") {
				current = (
					await store.persistTransition(lifecycleIdentity, {
						claimId: current.claimId,
						from: "dispatching",
						to: "accepted",
						seed: {
							...preparedSeed,
							phase: "accepted",
							commandId: dispatched.commandId,
							turnId: dispatched.turnId,
							acceptedAt: dispatched.acceptedAt,
							lastQ26Status: "accepted",
							observedAt: Date.now(),
						},
					})
				).claim;
				inFlight.phase = current.state;
				return { ok: true, result: this.#spawnResult("spawn_accepted", current) };
			}
			if (dispatched.kind === "pre_send_rejected") {
				current = (
					await store.persistTransition(lifecycleIdentity, {
						claimId: current.claimId,
						from: "dispatching",
						to: "pre_send_rejected",
						provenNoHandoff: true,
						seed: { ...preparedSeed, phase: "pre_send_rejected" },
					})
				).claim;
				inFlight.phase = current.state;
				await this.#closeSpawnAuthority(lifecycleIdentity);
				return error("spawn_failed", "session.spawn seed delivery was rejected before handoff");
			}
			current = (
				await store.persistTransition(lifecycleIdentity, {
					claimId: current.claimId,
					from: "dispatching",
					to: "uncertain",
					seed: { ...preparedSeed, phase: "uncertain" },
				})
			).claim;
			inFlight.phase = current.state;
			return error("terminal_uncertain", "session.spawn seed delivery outcome is uncertain");
		} catch {
			// Once a substrate exists the outcome is ambiguous even before handoff:
			if (admission.parent && current.state === "prepared") {
				return await settlePreparedRejection(
					error("spawn_failed", "Parent spawn was rejected before launch; its reserved slot was released."),
				);
			}
			if (admission.parent && !handedOff && store.authority(lifecycleIdentity)) {
				const closed = await this.#closeSpawnAuthority(lifecycleIdentity);
				return closed === "closed"
					? error("spawn_failed", "Parent authority was revoked before seed delivery; the child was closed.")
					: error("terminal_uncertain", "Parent spawn cleanup could not prove child release.");
			}
			// reporting an ordinary failure would downgrade retained uncertainty.
			let ambiguous = handedOff || launchedProof !== undefined;
			// A launched substrate with no persisted authority is invisible to the
			// reaper, so in-process cleanup is its only chance. This must run on
			// EVERY post-launch failure exit, not just a returned registration
			// failure: a throw from awaitRegistration, verify, close, or a durable
			// transition all land here.
			if (!handedOff) {
				const release = await this.#releaseUnownedSubstrate(
					provider,
					launchedProof,
					admission.parent !== undefined,
				);
				if ((release === "closed" || release === "gone") && current.state === "substrate_starting") {
					const failure: SpawnSubstrateFailure = {
						substrateKind: launchedProof?.substrateKind ?? "headless",
						code: "child_registration_failed",
						message: contextInstallFailure ?? "session.spawn child host failed before registration",
					};
					try {
						await store.persistTransition(lifecycleIdentity, {
							claimId: current.claimId,
							from: "substrate_starting",
							to: "pre_send_rejected",
							failure,
						});
						launchedProof = undefined;
						return spawnFailureError(failure);
					} catch {
						// The substrate is closed, but a failed terminal write still leaves
						// the durable claim unresolved for the next broker recovery pass.
					}
				} else if (release === "unresolved" && current.state === "substrate_starting") {
					try {
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "uncertain",
								failure: {
									substrateKind: launchedProof?.substrateKind ?? "headless",
									code: "child_registration_release_unproven",
									message: "session.spawn child registration could not prove substrate release",
								},
							})
						).claim;
						launchedProof = undefined;
					} catch {
						// Preserve the generic durable-state uncertainty if the reason itself
						// cannot be appended.
					}
				} else if (release === "absent" && current.state === "substrate_starting") {
					try {
						current = (
							await store.persistTransition(lifecycleIdentity, {
								claimId: current.claimId,
								from: "substrate_starting",
								to: "uncertain",
							})
						).claim;
						ambiguous = true;
					} catch {
						// Keep the generic failure when even the uncertainty transition cannot be written.
					}
				}
			}
			if (ambiguous && admission.managedBinding)
				await recordManagedNativeObservation(admission.managedBinding, lifecycleIdentity, "unknown").catch(
					() => undefined,
				);
			return ambiguous
				? error(
						"terminal_uncertain",
						current.failure?.message ?? "session.spawn state could not be advanced durably",
					)
				: error("spawn_failed", "session.spawn could not be advanced durably");
		} finally {
			hostStorageProbeCleanup?.();
			const state = store.claim(lifecycleIdentity)?.state;
			if (
				state === "closed" ||
				state === "pre_send_rejected" ||
				state === "authority_active" ||
				state === "seed_prepared" ||
				state === "dispatching" ||
				state === "accepted"
			)
				await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
		}
	}

	/**
	 * Exact crash recovery for a parent-backed claim interrupted after the
	 * durable substrate_starting transition but before a substrate proof was
	 * persisted. Releases the slot only when the provider proves no launch for
	 * the exact child/cwd exists, or after closing the exact launched substrate;
	 * every ambiguous outcome stays durably uncertain.
	 */
	async #recoverNoProofParentLaunch(claim: SpawnClaimV2): Promise<"closed" | "uncertain" | "retained"> {
		const store = this.#spawnAuthority;
		if (!store) return "retained";
		if (this.#spawnInFlight.has(claim.lifecycleIdentity)) return "retained";
		if (
			claim.parentRootSessionId === undefined ||
			claim.authorityRef !== undefined ||
			claim.substrateProof !== undefined ||
			!claim.childId ||
			!claim.launchCwd ||
			(claim.state !== "substrate_starting" && claim.state !== "uncertain")
		)
			return "retained";
		const provider = this.#spawnSubstrateProvider();
		const recover = provider.recoverLaunch;
		if (!recover) return "retained";
		let outcome: SpawnLaunchRecovery;
		try {
			outcome = await recover.call(provider, { childSessionId: claim.childId, cwd: claim.launchCwd });
		} catch {
			outcome = { kind: "uncertain" };
		}
		const persistUncertain = async (substrateKind: SpawnSubstrateProof["substrateKind"]): Promise<void> => {
			const current = store.claim(claim.lifecycleIdentity);
			if (!current || current.state === "uncertain") return;
			if (current.state !== "substrate_starting") return;
			try {
				await store.persistTransition(current.lifecycleIdentity, {
					claimId: current.claimId,
					from: "substrate_starting",
					to: "uncertain",
					failure: {
						substrateKind,
						code: "child_launch_recovery_unproven",
						message: "session.spawn launch could not be proven absent or closed",
					},
				});
			} catch {
				// Retain the durable pre-proof state when uncertainty cannot be appended.
			}
		};
		const persistClosed = async (provenNoLaunch: boolean): Promise<boolean> => {
			const current = store.claim(claim.lifecycleIdentity);
			if (!current) return false;
			if (current.state === "closed") return true;
			if (current.authorityRef !== undefined || current.substrateProof !== undefined) return false;
			if (current.state !== "substrate_starting" && current.state !== "uncertain") return false;
			// A proven-unlaunched claim may still own a prepared worktree and its preserved
			// backup. Settle both before closing the claim or releasing its reservation;
			// retain the claim for recovery when safe settlement is not proven.
			if (provenNoLaunch && current.worktree) {
				let settled = false;
				try {
					settled = reconcilePreparedWorktree(current);
				} catch {
					settled = false;
				}
				if (!settled) return false;
				if (!releasePreparedWorktreeBackup(worktreePlanFromIntent(current.worktree))) return false;
			}
			try {
				await store.persistTransition(current.lifecycleIdentity, {
					claimId: current.claimId,
					from: current.state,
					to: "closed",
				});
				await this.#releaseSpawnWorktreeReservation(current.lifecycleIdentity);
				return true;
			} catch {
				return false;
			}
		};
		if (outcome.kind === "absent") return (await persistClosed(true)) ? "closed" : "uncertain";
		if (outcome.kind === "uncertain") {
			await persistUncertain("headless");
			return "uncertain";
		}
		const proof = outcome.proof;
		let verdict: "verified" | "mismatch" | "gone";
		try {
			verdict = await provider.verify(proof);
		} catch {
			verdict = "mismatch";
		}
		if (verdict === "gone") return (await persistClosed(false)) ? "closed" : "uncertain";
		if (verdict !== "verified") {
			await persistUncertain(proof.substrateKind);
			return "uncertain";
		}
		try {
			await provider.close(proof);
			if ((await provider.verify(proof)) === "gone") return (await persistClosed(false)) ? "closed" : "uncertain";
		} catch {
			// Retain uncertainty below.
		}
		await persistUncertain(proof.substrateKind);
		return "uncertain";
	}

	/**
	 * Closes a substrate that was launched but never got a durable authority row.
	 * The orphan reaper iterates authorities, so such a substrate has no durable
	 * owner and would leak forever. `verify` and `close` are each contained: a
	 * throw or a falsy close result must not skip the remaining work or escape.
	 */
	async #releaseUnownedSubstrate(
		provider: SpawnSubstrateProvider,
		proof: SpawnSubstrateProof | undefined,
		requireGone = false,
	): Promise<"closed" | "gone" | "absent" | "unresolved"> {
		// A launch that throws before returning proof has no substrate identity to
		// classify as gone; keep the claim uncertain instead of fabricating a kind.
		if (!proof) return "absent";
		let verdict: "verified" | "mismatch" | "gone";
		try {
			verdict = await provider.verify(proof);
		} catch {
			// An unprovable substrate is never mutated; uncertainty is retained by
			// the caller's durable transition instead.
			return "unresolved";
		}
		if (verdict === "gone") return "gone";
		if (verdict !== "verified") return "unresolved";
		try {
			if ((await provider.close(proof)).ok && !requireGone) return "closed";
		} catch {
			// Reconciled below: the substrate may survive.
		}
		// An unowned substrate can exit on its own while its close runs (a host that gave
		// up at its readiness cutoff), which fails or refuses the exact close. Its proven
		// absence releases it exactly as before the close; anything else stays uncertain,
		// the honest durable outcome for an unclosed unowned substrate.
		try {
			return (await provider.verify(proof)) === "gone" ? "gone" : "unresolved";
		} catch {
			return "unresolved";
		}
	}

	/**
	 * Resolves a joined non-owner claim from stored facts only. dispatching+
	 * replays exclusively through the stored opaque Q26 clientRef; unknown
	 * outcomes stay retained-uncertain and never re-prompt.
	 */
	async #reconcileSpawnReplay(lifecycleIdentity: string, claim: SpawnClaimV2): Promise<BrokerResponse> {
		const store = this.#spawnAuthority;
		if (!store) return error("unavailable", "spawn authority is unavailable");
		if (claim.state === "dispatching") {
			const childId = claim.childId;
			const seed = claim.seed;
			if (!childId || !seed) return error("terminal_uncertain", "session.spawn dispatch facts are unavailable");
			// Q26 replay must talk to the proven endpoint, not any live row with this
			// session id: a foreign same-id host could otherwise answer and have its
			// command/turn facts persisted as this claim's acceptance.
			const replayAuthority = store.authority(lifecycleIdentity);
			const replayPin = replayAuthority ? spawnPinFromAuthority(replayAuthority) : undefined;
			if (!replayPin)
				return error("terminal_uncertain", "session.spawn endpoint authority is unavailable for replay");
			const q26 = await this.#spawnPromptLayer.reconcile({
				sessionId: childId,
				clientRef: seed.clientRef,
				pinned: replayPin,
			});
			// A present-but-unequal clientRef means the responder answered for another
			// correlation; binding its facts would falsify this claim's acceptance.
			const refMismatch = q26.clientRef !== undefined && q26.clientRef !== seed.clientRef;
			if (
				!refMismatch &&
				(q26.status === "accepted" || q26.status === "in_flight" || q26.status === "terminal_ok") &&
				q26.commandId !== undefined &&
				q26.turnId !== undefined
			) {
				try {
					const advanced = await store.persistTransition(lifecycleIdentity, {
						claimId: claim.claimId,
						from: "dispatching",
						to: "accepted",
						seed: {
							...seed,
							phase: "accepted",
							commandId: q26.commandId,
							turnId: q26.turnId,
							acceptedAt: q26.acceptedAt ?? Date.now(),
							lastQ26Status: q26.status,
							observedAt: Date.now(),
						},
					});
					return { ok: true, result: this.#spawnResult("spawn_replayed", advanced.claim) };
				} catch {
					return error("terminal_uncertain", "session.spawn replay could not be advanced durably");
				}
			}
			if (!refMismatch && q26.status === "failed") {
				try {
					await store.persistSeedObservation(lifecycleIdentity, {
						...seed,
						lastQ26Status: "failed",
						observedAt: Date.now(),
					});
				} catch {
					// The observation is best effort; the durable claim already proves dispatch.
				}
				return error("spawn_failed", "session.spawn seed turn failed after handoff");
			}
			try {
				await store.persistSeedObservation(lifecycleIdentity, {
					...seed,
					lastQ26Status: "unknown",
					observedAt: Date.now(),
				});
			} catch {
				// Retained uncertainty never blocks the typed response below.
			}
			return error("terminal_uncertain", "session.spawn outcome is unknown");
		}
		if (claim.state === "substrate_starting")
			return error("terminal_uncertain", "session.spawn substrate state requires reconciliation");
		return error("spawn_in_progress", `session.spawn is ${claim.state}`);
	}

	/**
	 * Startup reconciliation of non-terminal spawn claims. It never creates a
	 * replacement child or re-sends a prompt: substrate_starting without exact
	 * authority proof retains uncertainty, authority_active durably allocates the
	 * opaque clientRef so one recovery lease may retry, and dispatching resolves
	 * through Q26 only.
	 */
	async #recoverSpawnClaims(): Promise<void> {
		const store = this.#spawnAuthority;
		if (!store) return;
		for (const claim of store.claims()) {
			try {
				// Parent grants cannot resume after restart. Launch requires a durable
				// substrate_starting transition, so only prepared proves no effect.
				if (claim.state === "prepared" && claim.parentRootSessionId !== undefined) {
					// Preparation runs while the claim is still prepared; reconcile its exact
					// worktree effect and release its ownership proof before closing the claim
					// as having had no launch. A crash before the durable close retries both.
					if (!reconcilePreparedWorktree(claim)) continue;
					if (claim.worktree && !releasePreparedWorktreeBackup(worktreePlanFromIntent(claim.worktree))) continue;
					await store.persistTransition(claim.lifecycleIdentity, {
						claimId: claim.claimId,
						from: "prepared",
						to: "closed",
					});

					await this.#releaseSpawnWorktreeReservation(claim.lifecycleIdentity);
					continue;
				}
				if (claim.state === "substrate_starting") {
					if (claim.parentRootSessionId !== undefined && claim.substrateProof) {
						await this.#closeSpawnAuthority(claim.lifecycleIdentity);
						continue;
					}
					if (claim.parentRootSessionId !== undefined) {
						const recovered = await this.#recoverNoProofParentLaunch(claim);
						if (recovered !== "retained") continue;
					}
					await store.persistTransition(claim.lifecycleIdentity, {
						claimId: claim.claimId,
						from: "substrate_starting",
						to: "uncertain",
					});
					continue;
				}
				if (
					claim.state === "uncertain" &&
					claim.parentRootSessionId !== undefined &&
					claim.authorityRef === undefined
				) {
					if (claim.substrateProof !== undefined) {
						await this.#closeSpawnAuthority(claim.lifecycleIdentity);
						continue;
					}
					await this.#recoverNoProofParentLaunch(claim);
					continue;
				}
				if (claim.state === "authority_active") {
					// Only exact evidence that the original substrate is still active may
					// advance this claim; otherwise it retains uncertainty rather than
					// letting a later recovery owner prompt a replaced substrate.
					const authorityRecord = store.authority(claim.lifecycleIdentity);
					// A thrown verify is not evidence of a healthy substrate. Treat it
					// exactly like `gone`, so the claim retains uncertainty instead of
					// staying authority_active and later answering spawn_in_progress.
					let verdict: "verified" | "mismatch" | "gone" = "gone";
					// A row written before the endpoint pin existed carries no proof of
					// WHICH host answers on this session id. That is missing authority,
					// so the claim fails closed here rather than becoming eligible for a
					// recovery lease that would match by session id alone.
					if (authorityRecord && spawnPinFromAuthority(authorityRecord)) {
						try {
							verdict = await this.#spawnSubstrateProvider().verify(spawnProofFromAuthority(authorityRecord));
						} catch {
							verdict = "gone";
						}
					}
					if (verdict !== "verified") {
						await store.persistTransition(claim.lifecycleIdentity, {
							claimId: claim.claimId,
							from: "authority_active",
							to: "uncertain",
						});
						continue;
					}
					await store.persistTransition(claim.lifecycleIdentity, {
						claimId: claim.claimId,
						from: "authority_active",
						to: "seed_prepared",
						seed: { version: 2, phase: "prepared", clientRef: randomBytes(24).toString("base64url") },
					});
					continue;
				}
				if (claim.state === "dispatching") await this.#reconcileSpawnReplay(claim.lifecycleIdentity, claim);
			} catch {
				// Recovery is fail-closed: an unreconciled claim stays retained as-is.
			}
		}
	}

	async #restoreManagedAttempts(): Promise<void> {
		this.#managedAttempts.clear();
		this.#managedFailedRoots.clear();
		this.#managedEnrollmentFailed = false;
		try {
			const restored = await restoreManagedAttemptRefs(this.settings.agentDir);
			for (const ref of restored.refs) this.#managedAttempts.set(ref.nativeIdentity, ref);
			for (const root of restored.failedRoots) this.#managedFailedRoots.add(root);
		} catch {
			this.#managedEnrollmentFailed = true;
		}
	}

	async #observeManagedNative(
		lifecycleIdentity: string,
		worker: "no-effect" | "authorized" | "unknown" | "closed",
	): Promise<void> {
		const ref = this.#managedAttempts.get(lifecycleIdentity);
		if (!ref) return;
		const binding = await loadManagedDomainBinding(ref.controlRoot);
		if (!binding) return;
		await recordManagedNativeObservation(binding, lifecycleIdentity, worker);
	}

	async #reconcileManagedNativeLifetimes(): Promise<void> {
		const store = this.#spawnAuthority;
		if (!store || this.#managedEnrollmentFailed) return;
		for (const ref of this.#managedAttempts.values()) {
			if (this.#managedFailedRoots.has(ref.controlRoot)) continue;
			const binding = await loadManagedDomainBinding(ref.controlRoot);
			if (!binding) throw new Error("managed attempt domain is unavailable during startup reconciliation");
			const attempt = await inspectManagedAttemptByNativeIdentity(binding, ref.nativeIdentity);
			if (!attempt) throw new Error("managed attempt authority is missing during startup reconciliation");
			const claim = store.claim(ref.nativeIdentity);
			if (attempt.fence !== "current" || attempt.retired) {
				if (!claim) {
					await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
					continue;
				}
				if (claim.state === "prepared") {
					if (claim.worktree) {
						let settled = false;
						try {
							settled = reconcilePreparedWorktree(claim);
						} catch {
							settled = false;
						}
						if (!settled) {
							await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
							throw new Error(
								"fenced managed prepared worktree could not be reconciled during startup reconciliation",
							);
						}
						if (!releasePreparedWorktreeBackup(worktreePlanFromIntent(claim.worktree))) {
							await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
							throw new Error(
								"fenced managed prepared worktree ownership proof could not be released during startup reconciliation",
							);
						}
					}
					await store.persistTransition(ref.nativeIdentity, {
						claimId: claim.claimId,
						from: "prepared",
						to: "closed",
					});

					await this.#releaseSpawnWorktreeReservation(ref.nativeIdentity);
					await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
					continue;
				}
				if (claim.state === "closed" && !store.authority(ref.nativeIdentity) && !claim.substrateProof) {
					await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
					continue;
				}
				if (claim.state === "pre_send_rejected" && !store.authority(ref.nativeIdentity) && !claim.substrateProof) {
					await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
					continue;
				}
				const outcome = await this.#closeSpawnAuthority(ref.nativeIdentity);
				if (outcome !== "closed") {
					await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
					throw new Error("fenced managed child could not be exactly closed during startup reconciliation");
				}
				await this.#observeManagedNative(ref.nativeIdentity, "closed");
				continue;
			}
			if (!claim) {
				await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
				continue;
			}
			if (claim.state === "uncertain" || claim.state === "dispatching" || claim.state === "substrate_starting") {
				await this.#observeManagedNative(ref.nativeIdentity, "unknown");
				continue;
			}
			if (claim.state === "closed") {
				const authority = store.authority(ref.nativeIdentity);
				if (authority?.closeState === "closed" || (!authority && claim.substrateProof))
					await this.#observeManagedNative(ref.nativeIdentity, "closed");
				else if (!authority) await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
				else await this.#observeManagedNative(ref.nativeIdentity, "unknown");
				continue;
			}
			if (claim.state === "pre_send_rejected") {
				const authority = store.authority(ref.nativeIdentity);
				if (!authority && claim.substrateProof) {
					const outcome = await this.#closeSpawnAuthority(ref.nativeIdentity);
					await this.#observeManagedNative(ref.nativeIdentity, outcome === "closed" ? "closed" : "unknown");
				} else if (!authority) await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
				else await this.#observeManagedNative(ref.nativeIdentity, "unknown");
				continue;
			}
			if (claim.state === "prepared") continue;
			await this.#observeManagedNative(ref.nativeIdentity, "authorized");
		}
	}

	async #closeManagedAttempts(controlRoot: string, graphId: string, nodeIds: string[]): Promise<boolean> {
		const affected = [...this.#managedAttempts.values()].filter(
			ref => ref.controlRoot === controlRoot && ref.graphId === graphId && nodeIds.includes(ref.nodeId),
		);
		let allClosed = true;
		for (const ref of affected) {
			const inFlight = this.#spawnInFlight.get(ref.nativeIdentity);
			const waitMs = managedCloseWaitOverridesForTest.get(this) ?? MANAGED_CLOSE_WAIT_MS;
			if (inFlight && !(await settlesWithin(inFlight.completion, waitMs))) {
				this.#scheduleManagedCloseAfterFlight(ref, inFlight);
				await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
				allClosed = false;
				continue;
			}
			const claim = this.#spawnAuthority?.claim(ref.nativeIdentity);
			const authority = this.#spawnAuthority?.authority(ref.nativeIdentity);
			if (!claim || (claim.state === "pre_send_rejected" && !authority && !claim.substrateProof)) {
				try {
					await this.#observeManagedNative(ref.nativeIdentity, "no-effect");
				} catch {
					await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
					allClosed = false;
				}
				continue;
			}
			const outcome = await this.#closeSpawnAuthority(ref.nativeIdentity);
			if (outcome === "closed") await this.#observeManagedNative(ref.nativeIdentity, "closed");
			else {
				await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
				allClosed = false;
			}
		}
		return allClosed;
	}

	#scheduleManagedCloseAfterFlight(ref: ManagedAttemptRef, inFlight: SpawnInFlight): void {
		void inFlight.completion
			.then(async () => {
				const outcome = await this.#closeSpawnAuthority(ref.nativeIdentity);
				if (outcome === "closed") await this.#observeManagedNative(ref.nativeIdentity, "closed");
				else await this.#observeManagedNative(ref.nativeIdentity, "unknown");
			})
			.catch(async caught => {
				logger.warn(`sdk broker: deferred managed child close failed for ${ref.nativeIdentity}: ${String(caught)}`);
				await this.#observeManagedNative(ref.nativeIdentity, "unknown").catch(() => undefined);
			});
	}

	/** One nonce-correlated frame exchange over a child host's authenticated endpoint. */
	async #spawnChildExchange(input: {
		sessionId: string;
		/** Endpoint identity captured at registration; the exchange refuses to talk to anything else. */
		pinned: SpawnHostRegistration;
		/** Request for the exact pinned row; `undefined` refuses the exchange before connecting. */
		frame?: (id: string, row: IndexedSession) => Record<string, unknown> | undefined;
		/** Request built from the server hello capabilities; `undefined` refuses before sending. */
		frameWithCapabilities?: (
			id: string,
			row: IndexedSession,
			capabilities: ReadonlySet<string>,
		) => Record<string, unknown> | undefined;
		responseType: string;
		timeoutMs: number;
		requiredCapability?: string;
		signal?: AbortSignal;
		beforeSend?: () => void;
	}): Promise<{ handedOff: boolean; frame?: Record<string, unknown> }> {
		let row: IndexedSession | undefined;
		try {
			await this.index.refresh();
			row = this.index.listSessionIdentities().find(
				candidate =>
					candidate.sessionId === input.sessionId &&
					candidate.endpointGeneration > 0 &&
					candidate.live &&
					!candidate.terminal &&
					!candidate.terminalUncertain &&
					// Bind to the exact endpoint proven at registration. Without this a
					// replaced host or an alternate endpoint for the same id could
					// receive the seed prompt or answer a Q26 reconciliation.
					// Every pin leg is required. Identity fields alone collide across
					// workspaces (pids are reused), so a complete pin is required evidence.
					matchesSpawnPin(candidate, input.pinned),
			);
		} catch {
			row = undefined;
		}
		if (!row) return { handedOff: false };
		const endpoint = await readEndpoint(row);
		if (!endpoint) return { handedOff: false };
		const id = randomBytes(16).toString("base64url");
		const request = input.frame?.(id, row);
		if (input.frame && !request) return { handedOff: false };
		const settled = Promise.withResolvers<Record<string, unknown> | undefined>();
		let handedOff = false;
		let complete = false;
		const settle = (frame?: Record<string, unknown>): void => {
			if (complete) return;
			complete = true;
			settled.resolve(frame);
		};
		let socket: WebSocket | undefined;
		try {
			const url = new URL(endpoint.url);
			url.searchParams.set("token", endpoint.token);
			socket = new WebSocket(url);
			socket.addEventListener("error", () => settle(undefined));
			socket.addEventListener("close", () => settle(undefined));
			socket.addEventListener("message", event => {
				let frame: Record<string, unknown>;
				try {
					const parsed = JSON.parse(String(event.data));
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
					frame = parsed as Record<string, unknown>;
				} catch {
					return;
				}
				if (frame.type === "hello") {
					try {
						const capabilities = new Set(
							Array.isArray(frame.capabilities)
								? frame.capabilities.filter(
										(capability): capability is string => typeof capability === "string",
									)
								: [],
						);
						if (
							input.signal?.aborted ||
							(input.requiredCapability && !capabilities.has(input.requiredCapability))
						) {
							settle(undefined);
							return;
						}
						const outgoing = input.frameWithCapabilities
							? input.frameWithCapabilities(id, row, capabilities)
							: request;
						if (!outgoing) {
							settle(undefined);
							return;
						}
						input.beforeSend?.();
						socket?.send(JSON.stringify(outgoing));
						handedOff = true;
					} catch {
						settle(undefined);
					}
					return;
				}
				if (frame.type !== input.responseType || frame.id !== id) return;
				settle(frame);
			});
			const frame = await Promise.race([settled.promise, Bun.sleep(input.timeoutMs).then(() => undefined)]);
			return { handedOff, frame };
		} catch {
			return { handedOff };
		} finally {
			try {
				socket?.close();
			} catch {
				// Closing an already failed attachment is best effort.
			}
		}
	}

	async #dispatchSpawnPrompt(input: {
		sessionId: string;
		task: string;
		clientRef: string;
		pinned: SpawnHostRegistration;
		signal?: AbortSignal;
	}): Promise<SpawnPromptDispatch> {
		const exchange = await this.#spawnChildExchange({
			sessionId: input.sessionId,
			pinned: input.pinned,
			frame: id => ({
				type: "control_request",
				id,
				operation: "turn.prompt",
				input: { text: input.task, clientRef: input.clientRef },
			}),
			responseType: "control_response",
			timeoutMs: SPAWN_PROMPT_EXCHANGE_TIMEOUT_MS,
			signal: input.signal,
		});
		if (!exchange.handedOff) return { kind: "pre_send_rejected" };
		const frame = exchange.frame;
		if (!frame) return { kind: "uncertain" };
		if (frame.ok === true) {
			const acceptance = promptAcceptanceFromResponse(frame, input.clientRef);
			return acceptance === undefined
				? { kind: "uncertain" }
				: { kind: "accepted", commandId: acceptance.commandId, turnId: acceptance.turnId, acceptedAt: Date.now() };
		}
		// An explicit rejection response proves the prompt never reached the turn loop.
		return frame.ok === false ? { kind: "pre_send_rejected" } : { kind: "uncertain" };
	}

	async #reconcileSpawnPrompt(input: {
		sessionId: string;
		clientRef: string;
		pinned: SpawnHostRegistration;
	}): Promise<SpawnQ26Reconciliation> {
		const exchange = await this.#spawnChildExchange({
			sessionId: input.sessionId,
			pinned: input.pinned,
			frame: id => ({
				type: "query_request",
				id,
				query: "turn.result",
				input: { kind: "prompt", clientRef: input.clientRef },
			}),
			responseType: "query_response",
			timeoutMs: SPAWN_PROMPT_EXCHANGE_TIMEOUT_MS,
		});
		const frame = exchange.frame;
		if (frame?.ok !== true) return { status: "unknown" };
		return q26FromResponse(frame);
	}

	/**
	 * Authenticated graceful close of the exact pinned host. The host accepts it only
	 * with the Broker lifecycle marker it was launched with, which its own index row
	 * carries, so no other caller and no other endpoint can satisfy it.
	 */
	async #requestSpawnHostClose(input: {
		sessionId: string;
		pinned: SpawnHostRegistration;
	}): Promise<"accepted" | "unavailable"> {
		const exchange = await this.#spawnChildExchange({
			sessionId: input.sessionId,
			pinned: input.pinned,
			frame: (id, row) =>
				row.lifecycleRequestId
					? {
							type: "control_request",
							id,
							operation: "session.close",
							input: { [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: row.lifecycleRequestId },
						}
					: undefined,
			responseType: "control_response",
			timeoutMs: SPAWN_HOST_CLOSE_EXCHANGE_TIMEOUT_MS,
		});
		return exchange.frame?.ok === true ? "accepted" : "unavailable";
	}

	/**
	 * A headless host closes through its own endpoint first so it removes its endpoint
	 * and disposes its session; on Windows a substrate signal is `TerminateProcess`,
	 * which skips both. Returns the substrate verdict after the attempt; only an
	 * acknowledged close earns the host's cleanup grace, measured on monotonic time.
	 */
	async #closeSpawnHostGracefully(
		authority: SpawnAuthorityV1,
		proof: SpawnSubstrateProof,
		provider: SpawnSubstrateProvider,
	): Promise<"verified" | "mismatch" | "gone"> {
		const pinned = spawnPinFromAuthority(authority);
		if (!pinned) return "verified";
		let accepted = false;
		try {
			accepted = (await this.#spawnHostClose({ sessionId: pinned.sessionId, pinned })) === "accepted";
		} catch {
			accepted = false;
		}
		// Without an acknowledgement the escalation's own re-verification settles it.
		if (!accepted) return "verified";
		const graceMs = this.settings.spawnHostCloseGraceMs;
		const started = performance.now();
		for (;;) {
			const verdict = await provider.verify(proof);
			if (verdict !== "verified") return verdict;
			const remaining = graceMs - (performance.now() - started);
			if (remaining <= 0) return "verified";
			await Bun.sleep(Math.min(50, remaining));
		}
	}

	/**
	 * Routes session.close for a spawn-created child through its claim/authority
	 * record. Non-spawn sessions fall through to the generic lifecycle path.
	 */
	async #maybeCloseSpawnChild(
		input: Record<string, unknown>,
		idleHostExited?: IndexedSession,
	): Promise<BrokerResponse | undefined> {
		const store = this.#spawnAuthority;
		// This runs BEFORE generic normalization, so it must resolve the same
		// `id` alias that normalizeBrokerInput accepts. Reading only `sessionId`
		// let `session.close {id}` fall through to the generic path, which can
		// signal the child PID without the provider's exact substrate proof.
		const alias = normalizeAliasedString(input, "sessionId", ["id"]);
		const sessionId = alias.error ? undefined : alias.value;
		if (!store || !sessionId) return undefined;
		const claim = store.claims().find(candidate => candidate.childId === sessionId);
		if (!claim) return undefined;
		const outcome = await this.#closeSpawnAuthority(claim.lifecycleIdentity, idleHostExited);
		if (outcome === "closed") {
			await this.#observeManagedNative(claim.lifecycleIdentity, "closed").catch(() => undefined);
			return { ok: true, result: { code: "spawn_child_closed", sessionId } };
		}
		if (outcome === "uncertain")
			return error("terminal_uncertain", "session.close substrate identity could not be re-proven");
		return error("close_refused", "session.close could not complete for the spawned child");
	}

	/**
	 * Ordinary exact close for one spawn authority. It mutates only a re-proven
	 * substrate; identity mismatch retains durable uncertainty and never falls
	 * back to name-only or PID-only cleanup. Repeated close replays safely.
	 */
	async #closeSpawnAuthority(
		lifecycleIdentity: string,
		idleHostExited?: IndexedSession,
	): Promise<"closed" | "uncertain" | "retained"> {
		const store = this.#spawnAuthority;
		if (!store) return "retained";
		// Fence child turns/steers synchronously, before the first await can leave
		// authority.closeState "active" while substrate proof verification is pending.
		this.#closingSpawnAuthorities.add(lifecycleIdentity);
		try {
			const claim = store.claim(lifecycleIdentity);
			let authority = store.authority(lifecycleIdentity);
			if (!claim) return "retained";
			if (claim.state === "closed" && (!authority || authority.closeState === "closed")) return "closed";
			if (!authority) {
				if (!claim.substrateProof || !claim.childId) {
					const recovered = await this.#recoverNoProofParentLaunch(claim);
					if (recovered === "closed") {
						this.#closingSpawnAuthorities.delete(lifecycleIdentity);
						this.#parentSeedAbortListeners.get(lifecycleIdentity)?.();
						this.#parentSeedAbortListeners.delete(lifecycleIdentity);
					}
					return recovered;
				}
				const provider = this.#spawnSubstrateProvider();
				const proof = claim.substrateProof;
				let verdict: "verified" | "mismatch" | "gone";
				try {
					verdict = await provider.verify(proof);
				} catch {
					verdict = "mismatch";
				}
				let gone = verdict === "gone";
				if (verdict === "verified") {
					try {
						gone = (await provider.close(proof)).ok && (await provider.verify(proof)) === "gone";
					} catch {
						gone = false;
					}
				}
				if (!gone) {
					if (claim.state !== "uncertain")
						await store.persistTransition(lifecycleIdentity, {
							claimId: claim.claimId,
							from: claim.state,
							to: "uncertain",
							failure: {
								substrateKind: proof.substrateKind,
								code: "child_close_unresolved",
								message: "session.spawn child close could not be proven",
							},
						});
					return verdict === "mismatch" ? "uncertain" : "retained";
				}
				await store.persistTransition(lifecycleIdentity, {
					claimId: claim.claimId,
					from: claim.state,
					to: "closed",
				});
				return "closed";
			}
			if (authority.closeState === "closed") return "closed";
			const provider = this.#spawnSubstrateProvider();
			const proof = spawnProofFromAuthority(authority);
			const verdict = await provider.verify(proof);
			if (verdict === "mismatch") {
				if (authority.closeState !== "uncertain") {
					const at = Math.max(Date.now(), authority.updatedAt + 1);
					await store.persistAuthority(lifecycleIdentity, {
						...authority,
						closeState: "uncertain",
						updatedAt: at,
					});
				}
				return "uncertain";
			}
			if (authority.closeState === "active") {
				const at = Math.max(Date.now(), authority.updatedAt + 1);
				authority = (
					await store.persistAuthority(lifecycleIdentity, {
						...authority,
						closeState: "close_requested",
						closeRequestedAt: at,
						updatedAt: at,
					})
				).authority!;
			}
			if (verdict === "verified" || verdict === "gone") {
				// A headless child is closed by the proven absence of its exact process, so one
				// that exits on its own (after a lost acknowledgement, at the grace boundary,
				// or before an earlier retained attempt) closes without any signal; its
				// substrate close would refuse an already-gone identity. A managed substrate
				// is closed only by its own successful close (the matching terminal verdict).
				const headless = proof.substrateKind === "headless";
				const pin = spawnPinFromAuthority(authority);
				// Only the host-first idle-close path supplies this exact exit proof.
				// Ordinary reap/close still requires the managed substrate's close verdict.
				const exitedPinnedHost =
					idleHostExited !== undefined &&
					pin !== undefined &&
					idleHostExited.sessionId === pin.sessionId &&
					matchesSpawnPin(idleHostExited, pin);
				let current =
					verdict === "verified" && headless
						? await this.#closeSpawnHostGracefully(authority, proof, provider)
						: verdict;
				if (current === "verified" || (!headless && current === "gone" && !exitedPinnedHost)) {
					let closedSubstrate = false;
					try {
						closedSubstrate = (await provider.close(proof)).ok;
					} catch (error) {
						if (headless || !exitedPinnedHost) throw error;
						// The managed owner can exit while close is running. Only this
						// exact host-first proof permits reconciling a failed/throwing close.
					}
					if (!closedSubstrate && !headless && !exitedPinnedHost) return "retained";
					current = await provider.verify(proof);
					if (!closedSubstrate && current !== "gone") return "retained";
				}
				if (current !== "gone") return "retained";
			} else return "retained";
			const at = Math.max(Date.now(), authority.updatedAt + 1);
			const closedAuthority: SpawnAuthorityV1 = { ...authority, closeState: "closed", closedAt: at, updatedAt: at };
			const currentClaim = store.claim(lifecycleIdentity);
			if (!currentClaim) return "retained";
			if (currentClaim.state !== "closed")
				await store.persistTransition(lifecycleIdentity, {
					claimId: currentClaim.claimId,
					from: currentClaim.state,
					to: "closed",
					authority: closedAuthority,
				});
			return "closed";
		} catch {
			return "retained";
		} finally {
			if (
				store.authority(lifecycleIdentity)?.closeState === "closed" ||
				store.claim(lifecycleIdentity)?.state === "closed"
			) {
				this.#closingSpawnAuthorities.delete(lifecycleIdentity);
				this.#parentSeedAbortListeners.get(lifecycleIdentity)?.();
				this.#parentSeedAbortListeners.delete(lifecycleIdentity);
				await this.#releaseSpawnWorktreeReservation(lifecycleIdentity);
			}
		}
	}

	/**
	 * Replays pending exact closes, then reaps children after confirmed master
	 * loss. Orphan clocks survive recovery and expiry converges through the same
	 * exact close path for only the matching owned child.
	 */
	/** Deterministic single reap pass; used by maintenance paths and tests. */
	async reapSpawnOrphansOnce(): Promise<void> {
		await this.#reapSpawnOrphans();
	}

	/**
	 * Grace before an idle broker exits. The clock starts only after the index has
	 * already stopped proving any host live, so this grace is time on top of that
	 * freshness window, never a substitute for it.
	 */
	#abandonedGraceMs(): number {
		return abandonedGraceOverridesForTest.get(this) ?? this.settings.abandonedGraceMs;
	}

	/**
	 * What the index proves about the hosts using this agent directory. Liveness is
	 * judged on read -- fresh checkpoint, live pid, matching incarnation -- so a host
	 * that died without closing stops proving it without help. A row that is not live
	 * is absence only once the OS confirms the process is gone: an inconclusive
	 * reading is never death proof on any platform, and a pid that still exists but
	 * cannot be matched to the recorded incarnation leaves the host undecided.
	 */
	async #sessionHostLiveness(): Promise<"live" | "absent" | "unknown"> {
		try {
			await this.index.refreshIfChanged();
		} catch (error) {
			logger.warn(`sdk broker: abandonment probe could not read the session index: ${String(error)}`);
			return "unknown";
		}
		for (const row of this.index.listSessionIdentities()) {
			if (row.endpointGeneration <= 0) continue;
			if (row.live) return "live";
			// The tri-state observer keeps positive absence separate from every
			// inconclusive outcome, which is the difference between reaping a broker and
			// killing one out from under a host this platform simply cannot confirm.
			const observed = observeProcessIncarnation(row.pid);
			if (observed.status === "unknown") return "unknown";
			if (observed.status === "absent") continue;
			const recorded = row.hostIncarnation ?? row.processIncarnation;
			if (recorded === undefined) return "unknown";
			if (observed.incarnation === recorded) return "live";
			// The pid names another process now: the host that registered it is gone.
		}
		return "absent";
	}

	/** Whether any client currently holds a transport connection to this broker. */
	#hasAttachedClient(): boolean {
		return (this.#transport?.clientCount ?? 0) > 0;
	}

	/** Whether this broker still owns a spawn authority it must keep serving. */
	#hasOpenSpawnAuthority(): boolean {
		const store = this.#spawnAuthority;
		if (!store) return false;
		for (const claim of store.claims()) {
			const authority = store.authority(claim.lifecycleIdentity);
			if (
				authority &&
				(authority.closeState === "active" ||
					authority.closeState === "close_requested" ||
					authority.closeState === "uncertain")
			)
				return true;
		}
		return false;
	}

	/**
	 * Ends a broker nobody is left to use. A client that dies without closing leaves
	 * no live session host behind, and nothing else reaps this process: without this
	 * pass it would hold its port, its publication, and its lock until the machine
	 * reboots. The clock only runs while absence is confirmed and no client holds a
	 * connection, and any live host, attached client, open authority, or undecided
	 * reading disarms it, so a slow reattach never races the grace. Brokers an
	 * operator supervises never reap themselves at all.
	 */
	async #reapSelfIfAbandoned(): Promise<void> {
		if (!this.settings.reapWhenAbandoned) return;
		if (this.#stopping || this.#completionTask !== null || this.#fenceReason !== null) return;
		if (this.#abandonedReapInFlight) return;
		this.#abandonedReapInFlight = true;
		try {
			const liveness = await this.#sessionHostLiveness();
			const now = Date.now();
			if (liveness !== "absent" || this.#hasAttachedClient() || this.#hasOpenSpawnAuthority()) {
				this.#abandonedAt = null;
				return;
			}
			if (this.#abandonedAt === null) {
				this.#abandonedAt = now;
				return;
			}
			if (now - this.#abandonedAt < this.#abandonedGraceMs()) return;
			await this.#complete(this.#provenOwnedRoot() ? "owned-root" : "lost-root", "abandoned");
		} finally {
			this.#abandonedReapInFlight = false;
		}
	}

	async #reapSpawnOrphans(): Promise<boolean> {
		if (this.#spawnReapInFlight || this.#stopping) return false;
		this.#spawnReapInFlight = true;
		try {
			const store = this.#spawnAuthority;
			if (!store) return true;
			const grace = this.settings.masterOrphanGraceMs;
			let rows: readonly IndexedSession[] | undefined;
			for (const claim of store.claims()) {
				// A live admission owns its claim; the driver alone advances or closes it.
				if (this.#spawnInFlight.has(claim.lifecycleIdentity)) continue;
				const authority = store.authority(claim.lifecycleIdentity);
				if (
					!authority &&
					claim.parentRootSessionId !== undefined &&
					claim.authorityRef === undefined &&
					(claim.state === "substrate_starting" || claim.state === "uncertain")
				) {
					if (claim.substrateProof !== undefined) {
						try {
							await this.#closeSpawnAuthority(claim.lifecycleIdentity);
						} catch {
							// One authority's reap failure never blocks the remaining scan.
						}
						continue;
					}
					await this.#recoverNoProofParentLaunch(claim);
					continue;
				}
				// The durable rejection itself requests cleanup, even if verification
				// failed before close_requested or recorded an uncertain identity.
				if (claim.state === "pre_send_rejected" && authority && authority.closeState !== "closed") {
					await this.#closeSpawnAuthority(claim.lifecycleIdentity);
					continue;
				}
				if (
					!authority ||
					(authority.closeState !== "active" &&
						authority.closeState !== "close_requested" &&
						authority.closeState !== "uncertain")
				)
					continue;
				if (authority.closeState === "close_requested" || authority.closeState === "uncertain") {
					try {
						await this.#closeSpawnChildOnce(claim.lifecycleIdentity);
					} catch {
						// One authority's reap failure never blocks the remaining scan.
					}
					continue;
				}
				if (rows === undefined) {
					try {
						await this.index.refresh();
					} catch {
						return false;
					}
					rows = this.index.listSessionIdentities();
				}
				const ownerAlive =
					authority.ownerKind === "parent"
						? this.parentConnections.owns(authority) &&
							rows.some(
								row =>
									row.sessionId === authority.ownerSessionId &&
									row.endpointGeneration > 0 &&
									row.endpointGeneration === authority.ownerEndpointGeneration &&
									row.pid === authority.ownerPid &&
									(row.hostIncarnation ?? row.processIncarnation) === authority.ownerIncarnation &&
									row.locator.cwd === authority.ownerCwd &&
									row.locator.stateRoot === authority.ownerStateRoot &&
									!row.ambiguous &&
									row.live &&
									!row.terminal &&
									!row.terminalUncertain,
							)
						: authority.ownerKind === undefined &&
							rows.some(
								row =>
									row.endpointGeneration > 0 &&
									row.live &&
									!row.terminal &&
									!row.terminalUncertain &&
									row.masterRole?.role === "master" &&
									row.masterRole.ownerSessionId === authority.ownerSessionId,
							);
				const orphanPending =
					authority.orphanedAt !== undefined &&
					(authority.orphanRecoveredAt === undefined || authority.orphanRecoveredAt < authority.orphanedAt);
				const now = Date.now();
				try {
					if (ownerAlive) {
						if (orphanPending) {
							const at = Math.max(now, authority.updatedAt + 1);
							await store.persistAuthority(claim.lifecycleIdentity, {
								...authority,
								orphanRecoveredAt: at,
								updatedAt: at,
							});
						}
						continue;
					}
					if (!orphanPending) {
						const at = Math.max(now, authority.updatedAt + 1);
						const { orphanRecoveredAt: _cleared, ...rest } = authority;
						await store.persistAuthority(claim.lifecycleIdentity, { ...rest, orphanedAt: at, updatedAt: at });
						// A parent-owned child loses its authorization with the lease. Close it
						// immediately; the orphan grace must never delay fencing accepted work.
						if (authority.ownerKind === "parent") await this.#closeSpawnChildOnce(claim.lifecycleIdentity);
						continue;
					}
					if (
						authority.ownerKind === "parent" ||
						(authority.orphanedAt !== undefined && now - authority.orphanedAt >= grace)
					)
						await this.#closeSpawnChildOnce(claim.lifecycleIdentity);
				} catch {
					// One authority's reap failure never blocks the remaining scan.
				}
			}
			return true;
		} finally {
			this.#spawnReapInFlight = false;
		}
	}

	runStartup<T>(
		queueWaitMs: number,
		timing: StartupAdmissionTiming,
		task: (admittedAt: number) => Promise<T>,
	): Promise<StartupAdmissionResult<T>> {
		return this.#startupAdmissions.run(queueWaitMs, timing, task);
	}
	#lockRecordPath(): string {
		return path.join(this.#lock, BROKER_LOCK_RECORD);
	}
	async #lockSnapshot(raw: string, lockIdentity: string): Promise<BrokerLockSnapshot> {
		try {
			const lock = JSON.parse(raw) as {
				ownerId?: unknown;
				pid?: unknown;
				incarnation?: unknown;
				ownerHostId?: unknown;
			};
			if (
				typeof lock.ownerId === "string" &&
				lock.ownerId.length > 0 &&
				typeof lock.pid === "number" &&
				Number.isInteger(lock.pid) &&
				lock.pid > 0
			)
				return {
					ownerId: lock.ownerId,
					pid: lock.pid,
					incarnation: isProcessIncarnation(lock.incarnation) ? lock.incarnation : undefined,
					ownerHostId: typeof lock.ownerHostId === "string" ? lock.ownerHostId : undefined,
					identity: `owner:${lock.ownerId}`,
					lockIdentity,
				};
		} catch {}
		return { pid: 0, identity: `contents:${createHash("sha256").update(raw).digest("hex")}`, lockIdentity };
	}
	async #readLock(): Promise<BrokerLockSnapshot | null> {
		let lock: BigIntStats;
		try {
			lock = await fs.lstat(this.#lock, { bigint: true });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
		const lockIdentity = `${lock.dev}:${lock.ino}`;
		let raw: string;
		try {
			raw = lock.isDirectory()
				? await fs.readFile(path.join(this.#lock, BROKER_LOCK_RECORD), "utf8")
				: await fs.readFile(this.#lock, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			raw = "";
		}
		try {
			const current = await fs.lstat(this.#lock, { bigint: true });
			if (`${current.dev}:${current.ino}` !== lockIdentity || current.isDirectory() !== lock.isDirectory())
				return null;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
		return this.#lockSnapshot(raw, lockIdentity);
	}
	async #withLockReclaimGuard<T>(operation: () => Promise<T>): Promise<T> {
		const hostIdentity = await brokerLockHostIdentity(this.settings.agentDir);
		return withFileLock(`${this.#lock}.reclaim`, operation, {
			...hostIdentity,
			onContended: () => brokerLockReclaimHooksForTest.get(this)?.onContended?.(),
		});
	}
	async #hasCanonicalLockOwnership(): Promise<boolean> {
		if (!this.#ownedLockIdentity || !this.#ownedLockIncarnation) return false;
		try {
			const current = await this.#readLock();
			return (
				current?.identity === `owner:${this.#owner}` &&
				current.lockIdentity === this.#ownedLockIdentity &&
				current.pid === process.pid &&
				current.incarnation === this.#ownedLockIncarnation
			);
		} catch {
			return false;
		}
	}
	#removeCreatedLockGeneration(
		lockIdentity: { dev: string; ino: string },
		parentIdentity: { dev: bigint; ino: bigint },
		ownerHash?: string,
	): void {
		const captured = snapshotDirectoryTree(this.#lock);
		const snapshot = captured.snapshot;
		const root = snapshot?.entries.find(entry => entry.relativePath === "");
		if (
			!captured.ok ||
			!snapshot ||
			root?.kind !== "directory" ||
			snapshot.rootDev !== lockIdentity.dev ||
			snapshot.rootIno !== lockIdentity.ino
		)
			return;

		const owner = snapshot.entries.find(entry => entry.relativePath === BROKER_LOCK_RECORD);
		const exactOwner =
			ownerHash !== undefined &&
			snapshot.entries.length === 2 &&
			owner?.kind === "file" &&
			owner.sha256 === ownerHash;
		if (!exactOwner && snapshot.entries.length !== 1) return;

		exactRemoveDirectoryTree(this.#lock, snapshot, parentIdentity);
	}
	async #createLockInsideGuard(): Promise<void> {
		const rootDigest = await canonicalServiceRootDigest(this.settings.agentDir);
		const hostIdentity = await brokerLockHostIdentity(this.settings.agentDir);
		const parent = await fs.lstat(path.dirname(this.#lock), { bigint: true });
		await fs.mkdir(this.#lock, { mode: 0o700 });
		let createdLockIdentity: { dev: string; ino: string } | undefined;
		let createdOwnerHash: string | undefined;
		try {
			const lockStat = await fs.lstat(this.#lock, { bigint: true });
			if (!lockStat.isDirectory()) throw new Error("SDK broker lock is not a directory.");
			createdLockIdentity = { dev: String(lockStat.dev), ino: String(lockStat.ino) };
			const incarnation = brokerProcessIncarnation(process.pid);
			if (!incarnation) throw new Error("Broker process incarnation is unavailable.");
			const ownerRecord = JSON.stringify({
				version: 1,
				ownerId: this.#owner,
				pid: process.pid,
				acquiredAt: Date.now(),
				incarnation,
				ownerHostId: hostIdentity.ownerHostId,
				rootDigest,
			});
			createdOwnerHash = createHash("sha256").update(ownerRecord).digest("hex");
			await fs.writeFile(this.#lockRecordPath(), ownerRecord, { flag: "wx", mode: 0o600 });
			const current = await this.#readLock();
			if (
				!current ||
				current.ownerId !== this.#owner ||
				current.pid !== process.pid ||
				current.incarnation !== incarnation
			)
				throw new Error("SDK broker lock ownership changed during startup.");
			this.#ownedLockIdentity = current.lockIdentity;
			this.#ownedLockIncarnation = incarnation;
		} catch (error) {
			try {
				if (createdLockIdentity)
					this.#removeCreatedLockGeneration(
						createdLockIdentity,
						{ dev: parent.dev, ino: parent.ino },
						createdOwnerHash,
					);
			} catch {}
			throw error;
		}
	}
	async #createLock(): Promise<void> {
		await this.#withLockReclaimGuard(() => this.#createLockInsideGuard());
	}
	async #waitForBrokerDiscovery(): Promise<BrokerDiscovery | null> {
		const deadline = Date.now() + BROKER_LOCK_STARTUP_WAIT_MS;
		while (Date.now() < deadline) {
			const live = await readBrokerDiscovery(this.settings.agentDir, this.settings.heartbeatTtlMs);
			if (live) return live;
			await Bun.sleep(BROKER_LOCK_RETRY_MS);
		}
		return readBrokerDiscovery(this.settings.agentDir, this.settings.heartbeatTtlMs);
	}
	async #reclaimStaleLock(snapshot: BrokerLockSnapshot): Promise<boolean> {
		return await this.#withLockReclaimGuard(async () => {
			const current = await this.#readLock();
			const hostIdentity = await brokerLockHostIdentity(this.settings.agentDir);
			if (
				!current ||
				current.identity !== snapshot.identity ||
				current.lockIdentity !== snapshot.lockIdentity ||
				isBrokerLockOwnerAlive(current, hostIdentity.ownerHostId)
			)
				return false;
			await brokerLockReclaimHooksForTest.get(this)?.beforeQuarantine?.();

			// Keep validation, quarantine, and successor lock publication under one
			// cross-process fence so a stale snapshot can never move a newer lock.
			for (let attempt = 0; attempt < 8; attempt++) {
				const tombstone = path.join(
					path.dirname(this.#lock),
					`.broker.lock.stale-${createHash("sha256").update(snapshot.lockIdentity).digest("hex")}-${randomBytes(8).toString("hex")}`,
				);
				try {
					await fs.rename(this.#lock, tombstone);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "EEXIST" || code === "ENOTEMPTY") continue;
					if (["ENOENT", "EISDIR", "ENOTDIR"].includes(code ?? "")) return false;
					if (code === "EPERM") {
						try {
							await fs.lstat(tombstone);
							continue;
						} catch (statError) {
							if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
						}
					}
					throw error;
				}
				try {
					await this.#createLockInsideGuard();
					return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
					throw error;
				}
			}
			throw new Error(`Broker lock quarantine namespace is saturated for ${this.#lock}`);
		});
	}
	async #releaseOwnedLock(): Promise<void> {
		try {
			const lock = await this.#readLock();
			if (
				!lock ||
				lock.ownerId !== this.#owner ||
				lock.lockIdentity !== this.#ownedLockIdentity ||
				lock.incarnation !== this.#ownedLockIncarnation
			)
				return;
			await fs.unlink(this.#lockRecordPath());
			await fs.rmdir(this.#lock);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	/**
	 * Best-effort startup reap of reclaimed lock tombstones and legacy restart
	 * backups. Cleanup debris must never fail an otherwise healthy startup, so a
	 * fault here is logged and swallowed.
	 */
	async #reapLockArtifacts(): Promise<void> {
		try {
			await reapStaleBrokerLockArtifacts({
				agentDir: this.settings.agentDir,
				graceMs: lockArtifactGraceOverridesForTest.get(this),
			});
		} catch (error) {
			logger.warn(`sdk broker: stale lock artifact reap failed: ${String(error)}`);
		}
	}
	#throwIfStartupAborted(): void {
		if (this.#startupAbortSignal?.aborted)
			throw new Error("SDK broker startup was interrupted before retained publication.");
	}

	async start(): Promise<BrokerDiscovery> {
		if (this.#completionTask) {
			await this.#completionTask;
			const completion = Promise.withResolvers<void>();
			this.#completion = completion.promise;
			this.#resolveCompletion = completion.resolve;
			this.#rejectCompletion = completion.reject;
			this.#completionTask = null;
			if (this.#ownsResolveModelPin)
				this.#resolveModelPin = createDefaultSdkHostModelResolver(this.settings.agentDir);
			// A drained queue refuses every later startup by design, so a restarted broker
			// needs a new one or it would admit nothing for the rest of the process.
			this.#startupAdmissions = new StartupAdmissionQueue(sdkHostStartupConcurrency());
		}
		this.#stopping = false;
		this.#publicationWatchdogArmed = false;
		this.#publicationState = "healthy-owned";
		this.#fenceReason = null;
		this.#lossAt = null;
		this.#ambiguousAt = null;
		this.#publishedAt = null;
		this.#startedAt = process.hrtime.bigint();
		this.#ownedLockIdentity = undefined;
		this.#ownedLockIncarnation = undefined;
		this.#watchInFlight = false;
		this.#checkpointInFlight = false;
		// A restarted instance is a new generation: it holds none of the state the
		// previous one stopped with, so the abandonment clock it armed (and any reap
		// still unwinding) must not survive into the generation clients reconnect to.
		this.#abandonedAt = null;
		this.#abandonedReapInFlight = false;
		this.#throwIfStartupAborted();
		await Promise.all([this.ledger.assertSupportedStateVersions(), readBrokerDiscovery(this.settings.agentDir)]);
		this.#throwIfStartupAborted();
		await fs.mkdir(path.dirname(this.#lock), { recursive: true, mode: 0o700 });
		this.#throwIfStartupAborted();
		for (;;) {
			try {
				await this.#createLock();
				break;
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}

			const live = await readBrokerDiscovery(this.settings.agentDir, this.settings.heartbeatTtlMs);
			if (live) {
				// This process loses the ownership race and its caller only ever sees a
				// clean exit, so name the reason here (#3963).
				logger.info(
					`sdk broker: lock contention, yielding to the live broker owner (ownerId=${live.ownerId}, pid=${live.pid}); this process exits without owning discovery`,
					{ reason: "startup-race-lost", ownerId: live.ownerId, pid: live.pid, exitCode: 0 },
				);
				this.discovery = live;
				return live;
			}
			const snapshot = await this.#readLock();
			if (!snapshot) continue;
			const hostIdentity = await brokerLockHostIdentity(this.settings.agentDir);
			if (isBrokerLockOwnerAlive(snapshot, hostIdentity.ownerHostId)) {
				const starting = await this.#waitForBrokerDiscovery();
				if (starting) {
					logger.info(
						`sdk broker: lock contention, yielding to the broker that just started (ownerId=${starting.ownerId}, pid=${starting.pid}); this process exits without owning discovery`,
						{ reason: "startup-race-lost", ownerId: starting.ownerId, pid: starting.pid, exitCode: 0 },
					);
					this.discovery = starting;
					return starting;
				}
				const current = await this.#readLock();
				if (
					current &&
					current.identity === snapshot.identity &&
					isBrokerLockOwnerAlive(current, hostIdentity.ownerHostId)
				) {
					const hostUnqualified = current.ownerHostId === undefined;
					const foreignHostOwner = !hostUnqualified && current.ownerHostId !== hostIdentity.ownerHostId;
					let refusal: string;
					let errorMessage: string;
					let code: BrokerLockRefusalCode;
					if (hostUnqualified) {
						code = "host_unqualified";
						refusal = `owner pid ${current.pid} has no host identity; automatic recovery is unsafe for shared agent directories. Stop every broker using this agent directory on all hosts, then follow https://github.com/Yeachan-Heo/gajae-code/blob/dev/docs/sdk.md#recovering-legacy-broker-locks`;
						errorMessage = `Broker lock owner is host-unqualified (pid ${current.pid}); refusing automatic recovery because its host cannot be verified. Stop every broker using this agent directory on all hosts and follow https://github.com/Yeachan-Heo/gajae-code/blob/dev/docs/sdk.md#recovering-legacy-broker-locks`;
					} else if (foreignHostOwner) {
						code = "foreign_host";
						refusal = `owner pid ${current.pid} is attributed to another host; its liveness cannot be verified here`;
						errorMessage = `Broker lock owner is attributed to a different host (pid ${current.pid}); refusing automatic recovery because its liveness cannot be verified from this host.`;
					} else {
						code = "live_owner";
						refusal = `live pid ${current.pid} has published no discovery record`;
						errorMessage = `Broker lock is held by a live owner (pid ${current.pid})`;
					}
					logger.warn(
						`sdk broker: lock contention, refusing to start because ${this.#lock} is held by ${refusal}`,
					);
					throw new BrokerLockRefusedError(errorMessage, this.#lock, code, current.pid);
				}
				continue;
			}
			if (await this.#reclaimStaleLock(snapshot)) break;
		}
		this.#throwIfStartupAborted();
		// Only the lock holder reaps, so concurrent brokers cannot race the removal.
		await this.#reapLockArtifacts();
		try {
			this.#throwIfStartupAborted();
			// Recheck under the broker ownership lock: a restart can be committed while
			// an ordinary startup is waiting to acquire this lock.
			const restartIntent = await readBrokerRestartIntent(this.settings.agentDir);
			const activeCommittedIntent =
				restartIntent?.phase === "committed" && restartIntent.expiresAt > Date.now() ? restartIntent : undefined;
			if (
				this.settings.restartRequestId === undefined
					? activeCommittedIntent !== undefined
					: activeCommittedIntent?.requestId !== this.settings.restartRequestId
			)
				throw new Error("A committed SDK broker restart is active; startup requires its exact request ID.");
			await this.index.open(
				this.#startupCheckpointDeadline === undefined
					? undefined
					: sessionIndexStartupLockOptions(
							this.#startupCheckpointDeadline,
							this.#startupAbortSignal,
							this.settings.restartRequestId === undefined ? "ordinary" : "authorized-successor",
						),
			);
			await this.ledger.open();
			const brokerIdentityKey = await getBrokerIdentityKey(this.settings.agentDir);
			this.#spawnAuthority = new SpawnAuthorityStore(this.settings.agentDir, brokerIdentityKey);
			await this.#spawnAuthority.open();
			for (const claim of this.#spawnAuthority.claims()) {
				const mirror = this.ledger.get(claim.lifecycleIdentity);
				if (!mirror) await this.ledger.begin(claim.lifecycleIdentity, claim.bindingMac, { spawnAnchor: true });
				else if (mirror.requestHash !== claim.bindingMac)
					throw new Error("Spawn claim lifecycle mirror binding differs from durable authority.");
			}
			await this.#restoreManagedAttempts();
			if (this.#managedEnrollmentFailed || this.#managedFailedRoots.size > 0)
				throw new Error("Broker cannot establish complete managed enrollment membership.");
			await this.#recoverSpawnClaims();
			// A hard restart loses every process-local parent lease. Fence and begin
			// exact closure of persisted parent-owned accepted authorities before
			// publishing this successor as healthy; the periodic reaper is too late.
			if (!(await this.#reapSpawnOrphans()))
				throw new Error(
					"SDK broker could not refresh the session index to fence orphaned spawn authorities before publication.",
				);
			await this.#reconcileManagedNativeLifetimes();
			const reconciledRoots = new Set<string>();
			for (const ref of this.#managedAttempts.values()) {
				if (this.#managedFailedRoots.has(ref.controlRoot) || reconciledRoots.has(ref.controlRoot)) continue;
				reconciledRoots.add(ref.controlRoot);
				try {
					const binding = await loadManagedDomainBinding(ref.controlRoot);
					if (binding) await reconcileRunningManagedVerification(binding);
				} catch {}
			}
			const now = Date.now();
			const incarnation = brokerProcessIncarnation(process.pid);
			if (!incarnation) throw new Error("Broker process incarnation is unavailable.");
			const token = newBrokerToken();
			await writeAcpParentBootstrap(this.settings.agentDir, this.#acpParentBootstrap);
			this.#transport = new BrokerTransport(this, token, this.settings.port);
			const port = await this.#transport.start();
			this.#throwIfStartupAborted();
			const hostSessionStorage = resolveConfiguredHostSessionStorageModule();
			let hostSessionStorageIdentity: string | undefined;
			if (hostSessionStorage.kind === "trusted") {
				const loading = loadHostSessionStorage(undefined, { failOnRejected: true });
				if (loading) {
					try {
						hostSessionStorageIdentity = ensureHostSessionStorageIdentity(await loading, this.settings.agentDir);
					} catch {
						// The store may be unavailable at startup; launches fail closed when it is required.
					}
				}
			}
			this.discovery = {
				version: 1,
				protocolVersion: 3,
				packageGeneration: this.settings.packageGeneration,
				sessionIndexVersion: SESSION_INDEX_EVENT_VERSION,
				runtime: this.settings.runtime ?? sdkInternalRuntimeImage(),
				ownerId: this.#owner,
				pid: process.pid,
				incarnation,
				// Observation capability: the startup-fixed generation and the protocol the
				// broker answers. An old broker simply omits both.
				diagnosticGeneration: this.#diagnosticGeneration,
				diagnosticProtocol: 1,
				// Owner-routed close (`runtime-close-capability.ts`). A test seam publishes a broker
				// without it, standing in for one that predates it.
				...(process.env.GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE === "1" ? {} : { ownerSessionClose: 1 as const }),
				filtersSessionEnv: 1,
				...(this.settings.embeddedLaunchEnvVerified ? { filtersEmbeddedLaunchEnv: 1 as const } : {}),
				...(hostSessionStorage.kind === "trusted"
					? {
							hostSessionStorageModule: hostSessionStorage.specifier,
							...(hostSessionStorageIdentity === undefined ? {} : { hostSessionStorageIdentity }),
						}
					: hostSessionStorage.kind === "unset"
						? {}
						: { hostSessionStorageRejected: 1 as const }),
				exitReceipts: 1,
				acpParentEnrollment: 1,
				subsessions: 1,
				host: "127.0.0.1",
				port,
				url: `ws://127.0.0.1:${port}`,
				token,
				startedAt: now,
				heartbeatAt: now,
				...(this.settings.restartRequestId === undefined
					? {}
					: { restartRequestId: this.settings.restartRequestId }),
			};
			// Readiness must not be externally visible until the initial session
			// checkpoint settles. The bootstrap watchdog owns this pre-publication
			// interval; publishing first allowed it to kill an endpoint already handed
			// to callers when a legitimate index-lock wait outlived the fence.
			await this.#checkpointSessionHeartbeats(this.#startupAbortSignal, this.#startupCheckpointDeadline);
			this.#throwIfStartupAborted();
			await this.#startupPrePublicationTestHook?.();
			if (this.#startupPrePublicationDelayMs > 0) await Bun.sleep(this.#startupPrePublicationDelayMs);
			this.#throwIfStartupAborted();
			if (!(await this.#hasCanonicalLockOwnership()))
				throw new Error("SDK broker lock ownership changed before discovery publication.");
			this.#publication = await publishBrokerDiscovery(
				this.settings.agentDir,
				this.discovery,
				process.platform,
				this.#startupAbortSignal,
				this.#startupAfterDiscoveryWriteTestHook,
			);
			this.#throwIfStartupAborted();
			this.#publicationState = "healthy-owned";
			this.#publishedAt = process.hrtime.bigint();
			this.#onStartupReady?.();
			const cadenceMs = Math.max(
				10,
				Math.min(BROKER_PUBLICATION_CADENCE_MS, Math.floor(this.settings.heartbeatTtlMs / 3)),
			);
			this.#heartbeatTimer = setInterval(() => {
				if (this.#publicationWatchdogArmed && publicationLivenessWatchdogLost()) {
					void this.#complete("lost-root", "publication-liveness-timeout");
					return;
				}
				notePublicationLivenessLoop(this, this.#livenessGraceMs());
				void this.#watchPublication();
				void this.#reapSpawnOrphans();
				void this.#reapSelfIfAbandoned();
			}, cadenceMs);
			// The timer above cannot run while a discovery write blocks this thread.
			// Hard-exit startup must not return until the off-thread watchdog is armed.
			this.#publicationWatchdogArmed = await armPublicationLivenessWatchdog(
				this,
				this.#livenessGraceMs(),
				cadenceMs,
			);
			if (this.#startupPostPublicationDelayMs > 0) await Bun.sleep(this.#startupPostPublicationDelayMs);
			// Only the proven root owner may reclaim expired leases, including a
			// committed handoff whose doctor timed out waiting for predecessor exit.
			// A live commit still requires the exact launch request.
			if (this.#publication)
				await clearStartupRestartIntent(this.settings.agentDir, this.#publication, this.settings.restartRequestId);
			return this.discovery;
		} catch (error) {
			disarmPublicationLivenessWatchdog(this);
			this.#publicationWatchdogArmed = false;
			if (this.#heartbeatTimer) {
				clearInterval(this.#heartbeatTimer);
				this.#heartbeatTimer = null;
				// A tick already queued must not publish or complete over this cleanup.
				this.#stopping = true;
				this.#publicationState = "stopping";
			}
			// `close()` drops the retained handle and leaves the file. After publication,
			// a rejected start has to remove that file too: the lock release below would
			// otherwise leave a live pid in discovery with no watchdog. Cancellation
			// before the publication is retained uses the same rollback.
			const published = this.#publishedAt !== null;
			this.#publishedAt = null;
			if (this.discovery && (this.#startupAbortSignal?.aborted || published)) {
				try {
					await rollbackBrokerDiscoveryIfCurrent(this.settings.agentDir, this.discovery);
				} catch (rollbackError) {
					logger.error("sdk broker: startup publication rollback failed", {
						reason: "startup-publication-rollback-failed",
						pid: process.pid,
						error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
					});
				}
			}
			await this.#transport?.stop();
			this.#transport = null;
			this.#publication?.close();
			this.#publication = null;
			this.discovery = null;
			await this.#releaseOwnedLock();
			throw error;
		}
	}
	get ownsDiscovery(): boolean {
		// A cached discovery record is not ownership proof until its retained publication is healthy.
		return (
			this.#publication !== null &&
			this.#publicationState === "healthy-owned" &&
			this.discovery?.ownerId === this.#owner
		);
	}
	/** Whether this broker completed its initial retained discovery publication. */
	get hasPublishedDiscovery(): boolean {
		return this.#publishedAt !== null;
	}
	get completion(): Promise<void> {
		return this.#completion;
	}
	/** Why this broker completed, or null while it is still running. */
	get terminalExit(): { readonly mode: BrokerExitMode; readonly reason: BrokerExitReason } | null {
		return this.#terminalExit;
	}
	#restartIdentity(): BrokerRestartOwnerIdentity | undefined {
		const d = this.discovery;
		if (!d?.incarnation) return undefined;
		return { ownerId: d.ownerId, generation: d.packageGeneration, pid: d.pid, incarnation: d.incarnation };
	}
	#restartBusy(): boolean {
		for (const session of this.index.listSessions().sessions) {
			if (session.live && !session.terminal) return true;
		}
		return this.#admitted.size > 1;
	}
	async prepareRestart(options: BrokerRestartPrepareOptions): Promise<BrokerRestartResult> {
		const identity = this.#restartIdentity();
		if (
			!identity ||
			options.ownerId !== identity.ownerId ||
			options.generation !== identity.generation ||
			options.pid !== identity.pid ||
			options.incarnation !== identity.incarnation ||
			!options.requestId ||
			!Number.isSafeInteger(options.deadlineAt) ||
			options.deadlineAt <= Date.now()
		)
			return { ok: false, error: { code: "restart_identity_mismatch", message: "broker owner identity mismatch" } };
		if (this.#restart) {
			if (this.#restart.options.requestId !== options.requestId)
				return {
					ok: false,
					error: { code: "restart_request_mismatch", message: "restart request is already prepared" },
				};
			return {
				ok: true,
				result: {
					lease: this.#restart.lease,
					occupancyEpoch: this.#restart.occupancyEpoch,
					expiresAt: this.#restart.expiresAt,
					requestId: this.#restart.options.requestId,
					owner: identity,
				},
			};
		}
		this.#startupAdmissions.close();
		const occupancyEpoch = this.index.listSessions().indexSeq;
		const lease = randomBytes(24).toString("base64url");
		const expiresAt = Math.min(options.deadlineAt, Date.now() + 30_000);
		const timer = setTimeout(() => void this.cancelRestart(options.requestId), Math.max(1, expiresAt - Date.now()));
		this.#restart = { options, lease, occupancyEpoch, expiresAt, timer };
		const abortPrepare = async (code: string, message: string): Promise<BrokerRestartResult> => {
			clearTimeout(timer);
			this.#restart = undefined;
			this.#startupAdmissions.reopen();
			return { ok: false, error: { code, message } };
		};
		try {
			await this.index.refresh();
		} catch {
			return abortPrepare("restart_prepare_failed", "broker occupancy could not be refreshed");
		}
		const deadline = Math.min(options.deadlineAt, Date.now() + 30_000);
		while (options.drain && this.#restartBusy() && Date.now() < deadline) await Bun.sleep(25);
		if (this.#restartBusy()) return abortPrepare("restart_busy", "broker has active or admitted work");
		const intent: NativeBrokerRestartIntent = { requestId: options.requestId, lease, expiresAt };
		const publication = this.#publication;
		if (!publication || !(await publication.prepareRestartIntent(intent)))
			return abortPrepare("restart_prepare_failed", "restart intent could not be durably prepared");
		return { ok: true, result: { lease, occupancyEpoch, expiresAt, requestId: options.requestId, owner: identity } };
	}
	async commitRestart(options: BrokerRestartCommitOptions): Promise<BrokerRestartResult> {
		const current = this.#restart;
		const identity = this.#restartIdentity();
		if (
			!current ||
			!identity ||
			current.lease !== options.lease ||
			current.occupancyEpoch !== options.occupancyEpoch ||
			current.options.requestId !== options.requestId ||
			options.ownerId !== identity.ownerId ||
			options.generation !== identity.generation ||
			options.pid !== identity.pid ||
			options.incarnation !== identity.incarnation ||
			!Number.isSafeInteger(options.deadlineAt) ||
			Date.now() >= Math.min(current.expiresAt, options.deadlineAt) ||
			this.#restartBusy()
		)
			return { ok: false, error: { code: "restart_commit_refused", message: "restart commit proof is invalid" } };
		const publication = this.#publication;
		const intent: NativeBrokerRestartIntent = {
			requestId: options.requestId,
			lease: current.lease,
			expiresAt: current.expiresAt,
		};
		if (!publication || !(await publication.commitRestartIntent(intent)))
			return {
				ok: false,
				error: { code: "restart_commit_refused", message: "restart intent could not be durably committed" },
			};
		clearTimeout(current.timer);
		// The retained restart-intent slot (independent of `sdk/broker.lock/`)
		// deliberately survives this owned-root exit: it is the durable proof a
		// successor's ordinary startup consults, and clearing it here -- before
		// this process has actually exited -- would let a racing ordinary
		// `ensureBroker` treat the still-live old owner as idle and spawn early.
		setTimeout(() => {
			void this.#complete("owned-root", "restart-committed").finally(() => {
				if (this.#restart === current) this.#restart = undefined;
			});
		}, 0);
		return { ok: true, result: { committed: true } };
	}
	async cancelRestart(requestId: string): Promise<BrokerRestartResult> {
		const current = this.#restart;
		if (!current) return { ok: true, result: { cancelled: true } };
		if (current.options.requestId !== requestId)
			return { ok: false, error: { code: "restart_request_mismatch", message: "restart request does not match" } };
		const publication = this.#publication;
		// Best-effort: the owner's own descriptor-bound cancel removes the intent
		// it prepared. A publication that is no longer reachable (already fenced,
		// already stopping) leaves the slot for lease-expiry discovery by the
		// caller instead of retrying indefinitely inside this admission path.
		if (publication) await publication.cancelRestartIntent().catch(() => undefined);
		clearTimeout(current.timer);
		this.#restart = undefined;
		this.#startupAdmissions.reopen();
		return { ok: true, result: { cancelled: true } };
	}
	status(): RedactedBrokerDiscovery | null {
		return this.discovery ? redactBrokerDiscovery(this.discovery) : null;
	}

	/** Verify the private bootstrap credential written for the ACP adapter only. */
	acceptsAcpParentBootstrap(value: unknown): boolean {
		return (
			typeof value === "string" &&
			value.length === this.#acpParentBootstrap.length &&
			timingSafeEqual(Buffer.from(value), Buffer.from(this.#acpParentBootstrap))
		);
	}

	/** Mint one unforgeable, broker-issued ACP parent-enrollment capability. */
	issueAcpParentCapability(): string {
		const nonce = randomBytes(24).toString("base64url");
		return `${nonce}.${createHmac("sha256", this.#acpParentCapabilityKey)
			.update(`acp-parent-enrollment-v1:${nonce}`)
			.digest("base64url")}`;
	}

	#acceptsAcpParentCapability(value: unknown): boolean {
		if (typeof value !== "string" || value.length > 128) return false;
		const dot = value.indexOf(".");
		if (dot !== 32 || dot !== value.lastIndexOf(".")) return false;
		const nonce = value.slice(0, dot);
		const presented = value.slice(dot + 1);
		if (!/^[A-Za-z0-9_-]{32}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(presented)) return false;
		const expected = createHmac("sha256", this.#acpParentCapabilityKey)
			.update(`acp-parent-enrollment-v1:${nonce}`)
			.digest();
		const actual = Buffer.from(presented, "base64url");
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}
	#fence(kind: BrokerFenceReason): void {
		if (this.#publicationState === "stopping") return;
		this.#publicationState = kind;
		this.#fenceReason = kind;
		this.#startupAdmissions.close();
		if (kind === "suspect-unpublished") {
			this.#lossAt ??= process.hrtime.bigint();
			this.#ambiguousAt = null;
		} else {
			this.#lossAt = null;
			this.#ambiguousAt ??= process.hrtime.bigint();
		}
	}
	/**
	 * Whether this broker has been unable to confirm it is the published root for
	 * longer than the deadline for its current fence. Replacement is proven quickly
	 * and ambiguity slowly, but neither may persist indefinitely: a permanently
	 * fenced broker never heartbeats, so it is unreachable through discovery while
	 * still holding its port and memory.
	 */
	#fencedBeyondDeadline(): boolean {
		const now = process.hrtime.bigint();
		if (this.#lossAt !== null && now - this.#lossAt >= BigInt(BROKER_PUBLICATION_GRACE_MS) * 1_000_000n) return true;
		const ambiguityGraceMs = ambiguityGraceOverridesForTest.get(this) ?? BROKER_AMBIGUITY_GRACE_MS;
		return this.#ambiguousAt !== null && now - this.#ambiguousAt >= BigInt(ambiguityGraceMs) * 1_000_000n;
	}
	/**
	 * The wall-clock bound on unproven liveness, never shorter than the window peers
	 * use to judge the published heartbeat stale.
	 */
	#livenessGraceMs(): number {
		return (
			livenessGraceOverridesForTest.get(this) ??
			Math.max(BROKER_LIVENESS_GRACE_MS, this.settings.heartbeatTtlMs * BROKER_LIVENESS_TTL_MULTIPLIER)
		);
	}
	/**
	 * Whether no publication has succeeded within the liveness grace. Unlike the fence
	 * deadlines this needs no observation and no thrown error, so it still fires when
	 * the publication chain is stalled inside an await that never settles.
	 */
	#unprovenBeyondLivenessDeadline(): boolean {
		if (this.#publishedAt === null) return false;
		return process.hrtime.bigint() - this.#publishedAt >= BigInt(this.#livenessGraceMs()) * 1_000_000n;
	}
	async #watchPublication(writeHeartbeat = true): Promise<void> {
		const publication = this.#publication;
		if (!publication || this.#publicationState === "stopping") return;
		// Evaluated before any await, and on every tick even while an earlier tick is
		// still in flight, so a stalled chain cannot starve the only path that ends it.
		// The lock is deliberately left behind: this process is about to exit, and the
		// dead-owner reclaim (#3963) is what hands it to the successor.
		if (this.#unprovenBeyondLivenessDeadline()) {
			void this.#complete("lost-root", "publication-liveness-timeout");
			return;
		}
		// Ticks must not stack behind a stalled one: each would add another pending
		// heartbeat write against the same retained handle for as long as the process
		// lives.
		if (this.#watchInFlight) return;
		this.#watchInFlight = true;
		try {
			await this.#observePublication(publication, writeHeartbeat);
		} finally {
			if (this.#publication === publication) this.#watchInFlight = false;
		}
	}
	async #observePublication(publication: RetainedBrokerDiscovery, writeHeartbeat: boolean): Promise<void> {
		if (this.#publication !== publication || this.#publicationState === "stopping") return;
		let observation: BrokerPublicationObservation;
		try {
			observation = publicationObservationOverridesForTest.get(this) ?? (await publication.observeAsync());
		} catch {
			if (this.#stopping || this.#publication !== publication) return;
			this.#fence("observation-ambiguous");
			if (this.#fencedBeyondDeadline()) void this.#complete("lost-root", "ownership-fence-expired");
			return;
		}
		if (this.#stopping || this.#publication !== publication) return;
		if (observation === "owned") {
			// Recover the cached publication state from the observation, but keep
			// startup admission closed until the heartbeat write has revalidated fresh
			// authority. A replacement can win between this observation and that write;
			// reopening here would admit lifecycle work under stale authority.
			this.#publicationState = "healthy-owned";
			this.#fenceReason = null;
			this.#lossAt = null;
			this.#ambiguousAt = null;
			if (writeHeartbeat) {
				await this.#writeHeartbeat(publication);
				if (this.#stopping || this.#publication !== publication || this.#publicationState !== "healthy-owned")
					return;
			}
			this.#startupAdmissions.reopen();
			if (this.#publicationState === "healthy-owned") void this.#checkpointSessionHeartbeats();
			return;
		}
		this.#fence(observation === "ambiguous" ? "observation-ambiguous" : "suspect-unpublished");
		if (this.#fencedBeyondDeadline()) void this.#complete("lost-root", "ownership-fence-expired");
	}
	async #writeHeartbeat(publication: RetainedBrokerDiscovery): Promise<void> {
		if (!this.discovery || this.#publication !== publication || this.#publicationState === "stopping") return;
		// Refresh the grace before a test blocks the thread, so the watchdog
		// observes the overridden deadline rather than the one stored on the
		// previous interval tick.
		syncPublicationLivenessGrace(this, this.#livenessGraceMs());
		const blockMs = heartbeatMainThreadBlockMsForTest.get(this);
		if (blockMs !== undefined && blockMs > 0) blockHeartbeatMainThreadForTest(blockMs);
		const stall = heartbeatStallOverridesForTest.get(this);
		if (stall) await stall.promise;
		const heartbeatAt = Date.now();
		try {
			if (!(await heartbeatBrokerDiscoveryRetained(publication, heartbeatAt))) {
				if (this.#stopping || this.#publication !== publication) return;
				this.#fence("heartbeat-ambiguous");
				return;
			}
		} catch {
			if (this.#stopping || this.#publication !== publication) return;
			this.#fence("heartbeat-ambiguous");
			return;
		}
		if (this.#stopping || this.#publication !== publication) return;
		// The durable write landed, so liveness is proven for this cycle whatever the
		// authority re-check below decides about this broker's cached state.
		this.#publishedAt = process.hrtime.bigint();
		notePublicationLivenessProven(this);
		const recovery = this.runSynchronousEffectWithFreshPublicationAuthority(() => {
			this.discovery = { ...this.discovery!, heartbeatAt };
		});
		if (!recovery.authorized) return;
	}
	async heartbeat(): Promise<void> {
		if (this.#publicationState !== "healthy-owned") return;
		const publication = this.#publication;
		if (publication) await this.#writeHeartbeat(publication);
	}
	/** Re-observes provably live session hosts and checkpoints their liveness. */
	async heartbeatSessions(now = Date.now(), abortSignal?: AbortSignal, deadlineAt?: number): Promise<number> {
		return await this.index.checkpointLiveHeartbeats(now, abortSignal, deadlineAt);
	}
	async #checkpointSessionHeartbeats(abortSignal?: AbortSignal, startupCheckpointDeadline?: number): Promise<void> {
		if (this.#checkpointInFlight || this.#stopping) return;
		this.#checkpointInFlight = true;
		try {
			// The CLI reserves publication headroom in this startup deadline.
			// Periodic passes use their own budget, not a retired startup signal.
			await this.heartbeatSessions(Date.now(), abortSignal, startupCheckpointDeadline);
		} catch (error) {
			if (
				error instanceof FileLockAcquireError &&
				error.orphanPath &&
				this.#publication !== null &&
				this.#publicationState === "healthy-owned" &&
				this.#fenceReason === null &&
				this.#completionTask === null &&
				this.#provenOwnedRoot()
			) {
				await this.#complete("owned-root", "heartbeat-renewal-blocked", null, error.orphanPath);
				return;
			}
			logger.warn(`sdk broker: session heartbeat checkpoint failed: ${String(error)}`);
		} finally {
			this.#checkpointInFlight = false;
		}
	}
	async #complete(
		mode: BrokerExitMode,
		reason: BrokerExitReason,
		signal: BrokerExitRecord["signal"] = null,
		blockingLockPath?: string,
	): Promise<void> {
		if (this.#completionTask) return this.#completionTask;
		// Disarm before any later syscall. A graceful exit that then blocks must
		// not be SIGKILLed by the watchdog it has already superseded.
		disarmPublicationLivenessWatchdog(this);
		this.#publicationWatchdogArmed = false;
		this.#terminalExit = { mode, reason };
		const now = process.hrtime.bigint();
		const fenceStartedAt = this.#lossAt ?? this.#ambiguousAt;
		const exitRecord: BrokerExitRecord & Record<string, unknown> = {
			version: 1,
			mode,
			reason,
			fenceReason: this.#fenceReason,
			fencedForMs: fenceStartedAt === null ? 0 : Math.max(0, Number((now - fenceStartedAt) / 1_000_000n)),
			uptimeMs: this.#startedAt === null ? 0 : Math.max(0, Number((now - this.#startedAt) / 1_000_000n)),
			...(blockingLockPath === undefined ? {} : { blockingLockPath }),
			pid: process.pid,
			signal,
			writtenAt: Date.now(),
		};
		const message =
			reason === "heartbeat-renewal-blocked" && blockingLockPath
				? `blocked by retained removal transition ${blockingLockPath}`
				: undefined;
		(mode === "lost-root" || message !== undefined ? logger.warn : logger.info)("sdk broker: exiting", {
			...exitRecord,
			...(message === undefined ? {} : { message }),
		});
		this.#stopping = true;
		this.#checkpointInFlight = false;
		this.#publicationState = "stopping";
		// A lost-root broker has been fenced: it no longer owns the published root, and
		// its settlement is bounded, so any startup still queued behind it would be
		// granted after completion and spawn a child the broker has no authority over.
		// An owned-root stop keeps the queue open on purpose: the broker still owns
		// everything it admitted, and completion waits unbounded for those startups, so
		// draining would abandon work that is about to finish correctly.
		if (mode === "lost-root") this.#startupAdmissions.close();
		if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
		this.#heartbeatTimer = null;
		this.#completionTask = (async () => {
			const recordWrite = Promise.withResolvers<boolean>();
			const recordWriteController = new AbortController();
			const recordWriteTimeoutMs =
				reason === "signal" ? BROKER_SIGNAL_EXIT_RECORD_WRITE_TIMEOUT_MS : BROKER_EXIT_RECORD_WRITE_TIMEOUT_MS;
			const recordWriteTimer = setTimeout(() => {
				recordWriteController.abort();
				recordWrite.resolve(false);
			}, recordWriteTimeoutMs);
			void writeBrokerExitRecord(this.settings.agentDir, exitRecord, recordWriteController.signal).then(
				() => recordWrite.resolve(true),
				() => recordWrite.resolve(false),
			);
			const recordPersisted = await recordWrite.promise;
			clearTimeout(recordWriteTimer);
			if (!recordPersisted) {
				logger.error("sdk broker: failed to persist exit reason", {
					reason: "exit-record-write-failed-or-timed-out",
					mode,
					pid: process.pid,
				});
			}
			try {
				await this.#transport?.stop();
				this.#transport = null;
				if (mode === "lost-root")
					await Promise.race([Promise.allSettled(this.#admitted), Bun.sleep(BROKER_SETTLEMENT_MS)]);
				else await Promise.allSettled(this.#admitted);
				this.#publication?.close();
				this.#publication = null;
				if (mode === "owned-root" && this.discovery?.ownerId === this.#owner) {
					try {
						const disk = JSON.parse(await fs.readFile(brokerDiscoveryPath(this.settings.agentDir), "utf8")) as {
							ownerId?: string;
						};
						if (disk.ownerId === this.#owner) await fs.unlink(brokerDiscoveryPath(this.settings.agentDir));
					} catch (e) {
						if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
					}
					await this.#releaseOwnedLock();
				}
			} finally {
				const disposeModelPin = this.#ownsResolveModelPin ? this.#resolveModelPin.dispose?.() : undefined;
				if (mode === "lost-root" && disposeModelPin !== undefined) {
					void disposeModelPin.catch(() => undefined);
					await Promise.race([disposeModelPin, Bun.sleep(BROKER_SETTLEMENT_MS)]);
				} else {
					await disposeModelPin;
				}
				this.discovery = null;
			}
		})();
		void this.#completionTask.then(this.#resolveCompletion, this.#rejectCompletion);
		return this.#completionTask;
	}
	/**
	 * Fresh, uncached proof that this broker still publishes the discovery root.
	 * The cached state is not proof: the watchdog observes on a cadence, so a
	 * replacement can already be on disk without having been seen yet.
	 */
	#provenOwnedRoot(): boolean {
		if (!this.#publication || this.#publicationState !== "healthy-owned") return false;
		try {
			return (publicationObservationOverridesForTest.get(this) ?? this.#publication.observe()) === "owned";
		} catch {
			return false;
		}
	}
	/**
	 * Revalidate retained publication ownership and begin one synchronous effect in
	 * the same stack. The callback is the authority boundary: callers must perform
	 * the authorized effect inside it, so no awaited work can separate proof from
	 * the effect it authorizes.
	 */
	runSynchronousEffectWithFreshPublicationAuthority<T>(
		effect: () => T,
		..._synchronousOnly: T extends PromiseLike<unknown> ? [never] : []
	): { authorized: true; value: T } | { authorized: false } {
		if (!this.#publication || this.#publicationState === "stopping") return { authorized: false };
		let observation: BrokerPublicationObservation;
		try {
			observation = publicationObservationOverridesForTest.get(this) ?? this.#publication.observe();
		} catch {
			this.#fence("observation-ambiguous");
			if (this.#fencedBeyondDeadline()) void this.#complete("lost-root", "ownership-fence-expired");
			return { authorized: false };
		}
		if (observation !== "owned") {
			this.#fence(observation === "ambiguous" ? "observation-ambiguous" : "suspect-unpublished");
			if (this.#fencedBeyondDeadline()) void this.#complete("lost-root", "ownership-fence-expired");
			return { authorized: false };
		}
		return { authorized: true, value: effect() };
	}
	/**
	 * A stop may take the owning path only while it can prove it still owns the root.
	 * Claiming ownership it cannot prove keeps the admission queue open, so a startup
	 * queued behind this broker is granted a slot that frees after completion and
	 * spawns a child the broker has no authority over.
	 */
	async stop(request: BrokerStopRequest = { kind: "shutdown-request" }): Promise<void> {
		await this.#complete(
			this.#provenOwnedRoot() ? "owned-root" : "lost-root",
			request.kind,
			request.kind === "signal" ? request.signal : null,
		);
	}
	async #exitReceipt(input: Record<string, unknown>): Promise<BrokerResponse> {
		const filter = parseSessionExitReceiptFilter(input, false);
		if (isBrokerResponse(filter)) return filter;
		let receipts = await this.index.listExitReceipts(filter);
		if (receipts.length === 0 && filter.receiptId === undefined) {
			// A dead host may have died while the broker was down. Prove that exact
			// process exit now instead of waiting for the periodic dead-registration
			// sweep, so the receipt settles a held turn immediately after restart.
			await this.index.refresh();
			const dead = this.index.listSessionIdentities().filter(session => {
				if (session.sessionId !== filter.sessionId || session.terminal) return false;
				if (filter.endpointGeneration !== undefined && session.endpointGeneration !== filter.endpointGeneration)
					return false;
				if (filter.pid !== undefined && session.pid !== filter.pid) return false;
				const incarnation = session.hostIncarnation ?? session.processIncarnation;
				if (
					filter.hostIncarnation !== undefined &&
					incarnation !== filter.hostIncarnation &&
					session.processIncarnation !== filter.hostIncarnation
				)
					return false;
				if (
					filter.processIncarnation !== undefined &&
					session.processIncarnation !== filter.processIncarnation &&
					incarnation !== filter.processIncarnation
				)
					return false;
				if (
					filter.endpointIncarnation !== undefined &&
					endpointIncarnation(session, session.sessionId) !== filter.endpointIncarnation
				)
					return false;
				if (
					filter.stateRoot !== undefined &&
					resolveEquivalentPath(session.locator.stateRoot) !== resolveEquivalentPath(filter.stateRoot)
				)
					return false;
				return observeProcess(session.pid, incarnation, pid => processIncarnationForBroker(this, pid)) === "exited";
			});
			let proved = false;
			for (const session of dead) {
				if (session.terminalUncertain) {
					// Positive process-exit proof settles the receipt without unregistering the
					// uncertain row or relaxing its authority fence.
					if (await this.index.recordTerminalUncertainExitReceipt(session)) proved = true;
					continue;
				}
				if (await this.index.unregisterIfCurrent(session, "process_exited")) {
					proved = true;
					continue;
				}
				// A dead superseded generation cannot be unregistered without changing
				// current authority, but its process-proven exit still deserves a receipt.
				if (await this.index.recordDeadHistoricalIdentityReceipt(session)) proved = true;
			}
			if (proved) receipts = await this.index.listExitReceipts(filter);
		}
		return { ok: true, result: { receipt: receipts[0] ?? null } };
	}
	async #acknowledgeExitReceipt(input: Record<string, unknown>): Promise<BrokerResponse> {
		const filter = parseSessionExitReceiptFilter(input, true);
		if (isBrokerResponse(filter)) return filter;
		try {
			return {
				ok: true,
				result: { acknowledged: await this.index.acknowledgeExitReceipt(filter, { rejectAmbiguous: true }) },
			};
		} catch (failure) {
			if (failure instanceof SessionExitReceiptAmbiguousError) return error("invalid_input", failure.message);
			throw failure;
		}
	}
	async #endpoint(input: Record<string, unknown>): Promise<BrokerResponse> {
		const sessionId = input.sessionId;
		if (typeof sessionId !== "string" || !isCanonicalSessionId(sessionId))
			return error("invalid_input", "sessionId must be a canonical safe identifier");
		const authority = expectedEndpointAuthority(input);
		if ("ok" in authority) return authority;
		await this.index.refresh();
		let record = this.index.listSessions().sessions.find(session => session.sessionId === sessionId);
		if (
			record &&
			!record.live &&
			!record.terminal &&
			!record.terminalUncertain &&
			isSessionAuthorityEligible(record)
		) {
			await this.heartbeatSessions();
			await this.index.refresh();
			record = this.index.listSessions().sessions.find(session => session.sessionId === sessionId);
		}
		if (!record) return error("resource_gone", "session is not indexed");
		if (!isSessionAuthorityEligible(record)) return error("resource_gone", "session endpoint record is gone");
		if (!matchesEndpointAuthority(record, authority)) return error("endpoint_stale", "session endpoint is stale");
		if (!record.live) return error("resource_gone", "session endpoint record is gone");
		return this.#readEndpoint(record, authority);
	}
	async #readLifecycleReplayEndpoint(
		sessionId: string,
		configuredHostStorageModule: string | undefined,
		configuredHostStorageIdentity: string | undefined,
	): Promise<LifecycleReplayEndpoint | BrokerResponse> {
		await this.index.refresh();
		const record = this.index.listSessions().sessions.find(session => session.sessionId === sessionId);
		if (!record) return error("resource_gone", "session endpoint record is gone");
		if (record.terminalUncertain)
			return error("terminal_uncertain", "Session ownership is uncertain and cannot be replayed safely");
		if (!isSessionAuthorityEligible(record) || !record.live)
			return error("resource_gone", "session endpoint record is gone");
		if (
			!hostSessionStorageBindingsMatch(
				{ module: record.hostStorageModule, identity: record.hostStorageIdentity },
				{ module: configuredHostStorageModule, identity: configuredHostStorageIdentity },
			)
		)
			return error(
				"live_session",
				"Live session host is bound to a different host session storage provider; close or relaunch it before resuming.",
			);
		const endpointMtimeMs = record.endpointMtimeMs;
		if (
			!Number.isSafeInteger(record.endpointGeneration) ||
			record.endpointGeneration <= 0 ||
			!Number.isSafeInteger(record.pid) ||
			record.pid <= 0 ||
			endpointMtimeMs === undefined ||
			!Number.isFinite(endpointMtimeMs) ||
			endpointMtimeMs <= 0
		)
			return error("endpoint_stale", "session endpoint authority is incomplete");
		const currentIncarnation = endpointIncarnation(record, sessionId);
		if (!currentIncarnation) return error("endpoint_stale", "session endpoint incarnation is unavailable");
		const endpoint = await this.#readEndpoint(record, {});
		if (!endpoint.ok) return endpoint;
		if (endpoint.result === null || typeof endpoint.result !== "object" || Array.isArray(endpoint.result))
			return error("endpoint_stale", "session endpoint is malformed");
		return {
			endpoint: endpoint.result as Record<string, unknown>,
			endpointGeneration: record.endpointGeneration,
			endpointIncarnation: currentIncarnation,
			pid: record.pid,
			endpointMtimeMs,
		};
	}
	async #readEndpoint(record: IndexedSession, authority: EndpointAuthority): Promise<BrokerResponse> {
		if (!isCanonicalSessionId(record.sessionId))
			return error("invalid_input", "indexed sessionId is not a canonical safe identifier");

		try {
			const endpointPath = path.join(record.locator.stateRoot, "sdk", `${record.sessionId}.json`);
			const file = await readEndpointFile(endpointPath);
			if (!file) {
				try {
					await fs.lstat(endpointPath);
				} catch (statError) {
					if ((statError as NodeJS.ErrnoException).code === "ENOENT")
						return error("resource_gone", "session endpoint record is gone");
				}
				return error("endpoint_stale", "session endpoint is stale");
			}
			const endpoint = JSON.parse(file.source) as Record<string, unknown>;
			if (
				endpoint.sessionId !== record.sessionId ||
				endpoint.pid !== record.pid ||
				endpoint.stale === true ||
				!matchesIndexedEndpointFile(file, record)
			)
				return error("endpoint_stale", "session endpoint is stale");
			await this.index.refresh();
			const current = this.index.listSessions().sessions.find(session => session.sessionId === record.sessionId);
			if (!current || !sameEndpointRecord(record, current) || !matchesEndpointAuthority(current, authority))
				return error("endpoint_stale", "session endpoint is stale");
			return { ok: true, result: endpoint };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT")
				return error("resource_gone", "session endpoint record is gone");
			throw e;
		}
	}
	async #sessionControlAuthority(sessionId: string): Promise<BrokerSessionControlAuthority | BrokerResponse> {
		await this.index.refresh();
		const indexed = this.index.listSessions().sessions.find(session => session.sessionId === sessionId);
		if (
			!indexed ||
			!isSessionAuthorityEligible(indexed) ||
			!indexed.live ||
			indexed.terminal ||
			indexed.terminalUncertain
		)
			return error("resource_gone", "session endpoint record is gone");
		if (
			!Number.isSafeInteger(indexed.endpointGeneration) ||
			indexed.endpointGeneration <= 0 ||
			!Number.isSafeInteger(indexed.pid) ||
			indexed.pid <= 0 ||
			indexed.endpointMtimeMs === undefined ||
			!Number.isFinite(indexed.endpointMtimeMs) ||
			indexed.endpointMtimeMs <= 0 ||
			endpointIncarnation(indexed, indexed.sessionId) === undefined
		)
			return error("endpoint_stale", "session endpoint authority is incomplete");
		const abortCapability = sessionAbortCapability(indexed);
		// The endpoint itself is current; only its host never published operator
		// authority (a gjc that predates the operator route). Retrying cannot help, so
		// this must not read as a stale endpoint.
		if (abortCapability === undefined)
			return error("operator_control_unsupported", "session host does not publish operator control authority");
		let endpointResponse: BrokerResponse;
		try {
			endpointResponse = await this.#readEndpoint(indexed, {});
		} catch {
			return error("endpoint_stale", "session endpoint is stale");
		}
		if (!endpointResponse.ok) return endpointResponse;
		const endpoint = objectRecord(endpointResponse.result);
		if (
			!endpoint ||
			endpoint.sessionId !== indexed.sessionId ||
			endpoint.pid !== indexed.pid ||
			typeof endpoint.url !== "string" ||
			endpoint.url.length === 0 ||
			typeof endpoint.token !== "string" ||
			endpoint.token.length === 0
		)
			return error("endpoint_stale", "session endpoint is malformed");
		try {
			const endpointIdentity = await fs.lstat(
				path.join(indexed.locator.stateRoot, "sdk", `${indexed.sessionId}.json`),
				{ bigint: true },
			);
			if (!endpointIdentity.isFile()) return error("endpoint_stale", "session endpoint is not a regular file");
			return {
				record: indexed,
				abortCapability,
				endpoint,
				endpointIdentity: {
					dev: endpointIdentity.dev,
					ino: endpointIdentity.ino,
					size: endpointIdentity.size,
					mtimeNs: endpointIdentity.mtimeNs,
					ctimeNs: endpointIdentity.ctimeNs,
				},
			};
		} catch (caught) {
			if ((caught as NodeJS.ErrnoException).code === "ENOENT")
				return error("resource_gone", "session endpoint record is gone");
			return error("endpoint_stale", "session endpoint is stale");
		}
	}
	async #sessionControl(input: Record<string, unknown>, idempotencyKey?: string): Promise<BrokerResponse> {
		if (
			typeof idempotencyKey !== "string" ||
			idempotencyKey.length === 0 ||
			/[\u0000-\u001f\u007f]/u.test(idempotencyKey) ||
			new TextEncoder().encode(idempotencyKey).length > 128
		)
			return error("invalid_input", "idempotencyKey must be a bounded non-empty string");
		const request = brokerSessionControlRequest(input);
		if (isBrokerResponse(request)) return request;
		return this.#dispatchSessionControl(request.sessionId, "turn.abort", request.abortInput, idempotencyKey);
	}
	async #sessionRevise(input: Record<string, unknown>, idempotencyKey?: string): Promise<BrokerResponse> {
		if (
			typeof idempotencyKey !== "string" ||
			idempotencyKey.length === 0 ||
			/[\u0000-\u001f\u007f]/u.test(idempotencyKey) ||
			new TextEncoder().encode(idempotencyKey).length > 128
		)
			return error("invalid_input", "idempotencyKey must be a bounded non-empty string");
		const request = brokerSessionRevisionRequest(input);
		if (isBrokerResponse(request)) return request;
		const { sessionId, ...revision } = request;
		return this.#dispatchSessionControl(sessionId, "session.revise", revision, idempotencyKey);
	}
	async #dispatchSessionControl(
		sessionId: string,
		operation: "turn.abort" | "session.revise",
		input: Record<string, unknown>,
		idempotencyKey: string,
	): Promise<BrokerResponse> {
		const target = `session.control\u0000${sessionId}`;
		const previous = this.#chains.get(target) ?? Promise.resolve();
		const { promise: current, resolve: release } = Promise.withResolvers<void>();
		const chain = previous.then(() => current);
		this.#chains.set(target, chain);
		await previous;
		try {
			const authority = await this.#sessionControlAuthority(sessionId);
			if (isBrokerResponse(authority)) return authority;
			if (operation === "session.revise" && authority.record.lifecycleRequestId === undefined)
				return error("operation_prohibited", "Prompt revisions require a Broker-owned lifecycle session.");
			let client: SdkClient;
			try {
				client = await SdkClient.connect(authority.endpoint.url as string, authority.endpoint.token as string, {
					timeoutMs: BROKER_SESSION_CONTROL_TIMEOUT_MS,
					reconnectAttempts: 0,
				});
			} catch (caught) {
				return caught instanceof SdkClientError
					? error(caught.code, caught.message)
					: error("unavailable", "session endpoint is unavailable");
			}
			try {
				const currentAuthority = await this.#sessionControlAuthority(sessionId);
				if (isBrokerResponse(currentAuthority)) return currentAuthority;
				if (!sameSessionControlAuthority(authority, currentAuthority))
					return error("endpoint_stale", "session endpoint changed before control dispatch");
				if (
					typeof input.expectedSdkRunToken === "string" &&
					!client.supportsCapability(TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY)
				)
					return error("operator_control_unsupported", "session host does not support token-bound terminal abort");
				const capabilityField =
					operation === "session.revise"
						? BROKER_RUNTIME_REVISE_CAPABILITY_FIELD
						: BROKER_RUNTIME_ABORT_CAPABILITY_FIELD;
				const response = await client.control(
					operation,
					{ ...input, [capabilityField]: authority.abortCapability },
					{
						confirm: true,
						idempotencyKey,
						beforeDispatch: () => {
							if (!this.runSynchronousEffectWithFreshPublicationAuthority(() => undefined).authorized)
								throw new SdkClientError("unavailable", "broker publication is unavailable");
						},
					},
				);
				return brokerControlResponse(response);
			} catch (caught) {
				return caught instanceof SdkClientError
					? error(caught.code, caught.message)
					: error("unavailable", "session endpoint control is unavailable");
			} finally {
				await client.close().catch(() => undefined);
			}
		} catch {
			return error("unavailable", "session control is unavailable");
		} finally {
			release();
			if (this.#chains.get(target) === chain) this.#chains.delete(target);
		}
	}
	#storeSessionListCursor(cursor: SessionListCursor, replacingToken?: string): string {
		const now = Date.now();
		for (const [token, stored] of this.#sessionListCursors) {
			if (stored.expiresAt <= now) this.#sessionListCursors.delete(token);
		}
		if (replacingToken !== undefined) this.#sessionListCursors.delete(replacingToken);
		// Pagination cursors are a paging convenience, not durable state (#5370).
		// Evict the oldest cursor when the budget is full so abandoned or partial
		// paginations degrade gracefully instead of failing unrelated session ops.
		while (this.#sessionListCursors.size >= SESSION_LIST_MAX_CURSORS) {
			const oldest = this.#sessionListCursors.keys().next();
			if (oldest.done) break;
			this.#sessionListCursors.delete(oldest.value);
		}
		const token = randomBytes(24).toString("base64url");
		this.#sessionListCursors.set(token, cursor);
		return token;
	}

	async #sessionListPage(input: Record<string, unknown>, result: SessionList): Promise<BrokerResponse> {
		const requestedLimit = input.limit === undefined ? undefined : sessionListLimit(input);
		if (isBrokerResponse(requestedLimit)) return requestedLimit;
		const cursor = input.cursor;
		const stored = typeof cursor === "string" ? this.#sessionListCursors.get(cursor) : undefined;
		if (cursor !== undefined && (!stored || stored.expiresAt <= Date.now())) {
			if (typeof cursor === "string") this.#sessionListCursors.delete(cursor);
			return error("invalid_input", "cursor is expired or invalid");
		}
		if (stored && input.cwd !== undefined && input.cwd !== stored.cwd)
			return error("cwd_cursor_mismatch", "cwd must match the cursor snapshot");
		if (stored && requestedLimit !== undefined && stored.limit !== requestedLimit)
			return error("invalid_input", "limit must match the cursor page shape");
		let scope: ResolvedScopeV1 | undefined;
		if (stored?.scope !== undefined) {
			if (input.scope !== undefined) {
				const supplied = scopeRequestV1(input.scope);
				if (!supplied) return error("scope_cursor_mismatch", "scope must match the cursor snapshot");
				try {
					scope = await resolveScopeRequest(supplied);
				} catch (cause) {
					if (cause instanceof ScopeRequestValidationError)
						return error("scope_cursor_mismatch", "scope must match the cursor snapshot");
					throw cause;
				}
				if (JSON.stringify(scope) !== JSON.stringify(stored.scope))
					return error("scope_cursor_mismatch", "scope must match the cursor snapshot");
			}
			scope = stored.scope;
		} else if (input.scope !== undefined) {
			if (stored !== undefined) return error("scope_cursor_mismatch", "scope must match the cursor snapshot");
			const request = scopeRequestV1(input.scope);
			if (!request) return error("invalid_input", "scope must be a valid ScopeRequestV1");
			try {
				scope = await resolveScopeRequest(request);
			} catch (cause) {
				if (cause instanceof ScopeRequestValidationError) return error("invalid_input", cause.message);
				throw cause;
			}
		}
		const limit = stored?.limit ?? requestedLimit ?? SESSION_LIST_DEFAULT_LIMIT;
		const observedAt = stored?.observedAt ?? (scope === undefined ? undefined : new Date().toISOString());
		const resolveSessionId = typeof input.resolveSessionId === "string" ? input.resolveSessionId : undefined;
		const snapshot = stored ?? {
			sessions: (scope === undefined
				? [...result.sessions]
				: result.sessions.filter(session => scopeMatchesLocator(scope, session.locator))
			).filter(
				session => !session.ephemeral && (resolveSessionId === undefined || session.sessionId === resolveSessionId),
			),
			indexSeq: result.indexSeq,
			warnings: [...result.warnings],
			limit,
			offset: 0,
			expiresAt: Date.now() + SESSION_LIST_CURSOR_TTL_MS,
			...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
			...(scope === undefined ? {} : { scope, observedAt: observedAt! }),
		};
		const spawnOwners = this.#spawnAuthority?.spawnOwnersByChild();
		const spawnRelations = this.#spawnAuthority?.spawnRelationsByChild();
		const sessions = snapshot.sessions.slice(snapshot.offset, snapshot.offset + snapshot.limit).map(session => {
			const {
				lifecycleRequestId: _lifecycleRequestId,
				abortCapability: _abortCapability,
				closeCapability: _closeCapability,
				hostStorageModule: _hostStorageModule,
				hostStorageIdentity: _hostStorageIdentity,
				notificationsOptOut: _notificationsOptOut,
				terminalUncertainRecovered: _terminalUncertainRecovered,
				...publicSession
			} = session;
			const incarnation = endpointIncarnation(session, session.sessionId);
			const spawnOwner = spawnOwnerForRow(session, spawnOwners);
			const spawnRelation = spawnRelationForRow(session, spawnRelations);
			return {
				...publicSession,
				...(incarnation === undefined ? {} : { endpointIncarnation: incarnation }),
				...(spawnOwner === undefined ? {} : { spawnedBy: { masterSessionId: spawnOwner } }),
				...(spawnRelation === undefined ? {} : { spawnRelation: cloneSpawnRelation(spawnRelation) }),
			};
		});
		const offset = snapshot.offset + sessions.length;
		if (offset >= snapshot.sessions.length && typeof cursor === "string") this.#sessionListCursors.delete(cursor);
		const continuationCursor =
			offset >= snapshot.sessions.length
				? undefined
				: this.#storeSessionListCursor(
						{ ...snapshot, offset, expiresAt: Date.now() + SESSION_LIST_CURSOR_TTL_MS },
						typeof cursor === "string" ? cursor : undefined,
					);
		return {
			ok: true,
			result: {
				indexSeq: snapshot.indexSeq,
				sessions,
				warnings: snapshot.warnings,
				...(snapshot.scope === undefined ? {} : { scope: snapshot.scope, observedAt: snapshot.observedAt }),
				...(continuationCursor ? { continuationCursor } : {}),
			},
			indexSeq: snapshot.indexSeq,
		};
	}
	async #lookupLifecycle(
		requestedOperation: string,
		idempotencyKey: string | undefined,
		requestedFingerprint: string,
		legacyFingerprint?: string,
	): Promise<BrokerResponse> {
		if (!idempotencyKey) return error("invalid_input", "operation, idempotencyKey, and fingerprint are required");
		if (requestedOperation === "session.spawn")
			return error("invalid_input", "session.spawn does not support lifecycle lookup");
		if (!LIFECYCLE_OPERATIONS.has(requestedOperation)) return error("not_found", "lifecycle operation was not found");
		const identity = await deriveIdempotencyIdentity(this.settings.agentDir, requestedOperation, idempotencyKey);
		let entry =
			this.ledger.get(identity) ??
			this.ledger.findByOperationKey(`${requestedOperation}\0${idempotencyKey}`, requestedFingerprint);
		let acceptedFingerprint = requestedFingerprint;
		if (!entry && legacyFingerprint !== undefined) {
			// Rows written before target-bound identities (v3) fingerprinted the raw,
			// un-normalized request and are never expired, so they are matched only
			// under their exact v3 identity and only against that raw fingerprint.
			const legacy = this.ledger.get(
				await deriveLegacyIdentity(this.settings.agentDir, requestedOperation, idempotencyKey),
			);
			if (legacy) {
				entry = legacy;
				if (legacy.fingerprint === legacyFingerprint) acceptedFingerprint = legacyFingerprint;
			}
		}
		if (!entry) return error("not_found", "lifecycle operation was not found");
		if (entry.fingerprint !== acceptedFingerprint)
			return error("idempotency_conflict", "lifecycle request fingerprint differs");
		if (entry.state === "terminal_uncertain") {
			if (
				requestedOperation === "session.release_idle" &&
				isBrokerResponse(entry.response) &&
				!entry.response.ok &&
				entry.response.error.code === "terminal_uncertain"
			)
				return entry.response;
			return error("terminal_uncertain", "lifecycle outcome is still uncertain");
		}
		if (entry.state !== "terminal_ok" && entry.state !== "terminal_error")
			return error("lifecycle_pending", "lifecycle outcome is still pending");
		return isBrokerResponse(entry.response)
			? entry.response
			: error("terminal_uncertain", "lifecycle outcome has no recorded response");
	}
	/**
	 * Published diagnostics for observation clients (SPEC "Result contract").
	 *
	 * Everything here is captured once at startup and never recomputed, so a later source
	 * or package change cannot alter what a running broker reports. No token, socket
	 * coordinate, argv or environment value is included; the identity fields are the
	 * internal owner/process/root binding the observer already knows from discovery.
	 */
	#publishedDiagnostics(): Promise<BrokerResponse> {
		// Observation is answered ONLY from an already-owned healthy retained publication.
		// A broker that owns no publication refuses here and recovers nothing: it does not
		// publish, ensure, restart or touch the authority to answer.
		if (this.#publication === null || this.#publicationState !== "healthy-owned") {
			return Promise.resolve(error("unavailable", "broker publication authority is not owned"));
		}
		return Promise.resolve({
			ok: true,
			result: {
				diagnosticProtocol: 1,
				generation: this.#diagnosticGeneration,
				build: this.#startupBuild,
				identity: { ownerId: this.#owner, pid: process.pid, agentRoot: this.settings.agentDir },
			},
		});
	}

	// Wire requests are readiness-gated by BrokerTransport before reaching this dispatcher.
	async handleRequest(
		operation: string,
		input: Record<string, unknown>,
		idempotencyKey?: string,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		if (
			this.#publication !== null &&
			this.#publicationState === "healthy-owned" &&
			!(await this.#hasCanonicalLockOwnership())
		) {
			this.#fence("suspect-unpublished");
			return error("unavailable", "broker lock ownership is not held");
		}
		if (operation === "broker.status")
			return Promise.resolve({
				ok: true,
				result: { ...this.status(), capabilities: { ephemeralSessions: supportsEphemeralSessions(this) } },
			});
		if (operation === "broker.prepare_restart")
			return this.prepareRestart(input as unknown as BrokerRestartPrepareOptions).then(
				result => result as BrokerResponse,
			);
		if (operation === "broker.commit_restart")
			return this.commitRestart(input as unknown as BrokerRestartCommitOptions).then(
				result => result as BrokerResponse,
			);
		if (operation === "broker.cancel_restart") {
			const requestId = typeof input.requestId === "string" ? input.requestId : "";
			return this.cancelRestart(requestId).then(result => result as BrokerResponse);
		}
		if (this.#stopping || (this.#publication !== null && this.#publicationState !== "healthy-owned"))
			return Promise.resolve(error("unavailable", "broker publication is unavailable"));
		if (this.#restart) return Promise.resolve(error("broker_restarting", "broker restart is prepared"));
		let release!: () => void;
		const admission = new Promise<void>(resolve => (release = resolve));
		this.#admitted.add(admission);
		return this.#handleRequest(operation, input, idempotencyKey, connection).finally(() => {
			release();
			this.#admitted.delete(admission);
		});
	}
	/**
	 * Session-targeted lifecycle requests may pass terminal legacy rows recorded
	 * for other sessions. A row equal to this key's legacy target identity for its
	 * recorded session proves cross-target key reuse and keeps the fence; close
	 * targets are reconstructed sessionId-only because legacy close rows may lack
	 * endpoint authority.
	 */
	async #legacySessionTarget(
		operation: string,
		input: Record<string, unknown>,
		idempotencyKey: string,
	): Promise<{ sessionId: string; keyReuseIdentities: ReadonlySet<string> } | undefined> {
		if (!SESSION_TARGETED_LIFECYCLE_OPERATIONS.has(operation)) return undefined;
		const { sessionId } = lifecycleTarget(operation, input) as { sessionId?: string };
		if (sessionId === undefined) return undefined;
		const keyReuseIdentities = new Set<string>();
		for (const recordedSessionId of this.ledger.terminalLegacySessionIds()) {
			const recordedTarget = createHash("sha256")
				.update(canonicalJson(lifecycleTarget(operation, { sessionId: recordedSessionId })))
				.digest("hex");
			keyReuseIdentities.add(
				await deriveLegacyTargetIdentity(this.settings.agentDir, operation, idempotencyKey, recordedTarget),
			);
		}
		return { sessionId, keyReuseIdentities };
	}
	async #handleRequest(
		operation: string,
		input: Record<string, unknown>,
		idempotencyKey?: string,
		connection?: BrokerConnectionIdentity,
	): Promise<BrokerResponse> {
		if (this.#stopping) return error("broker_restarting", "broker is stopping");
		if (input.parentSurface !== undefined)
			return error("invalid_input", "parentSurface is broker-issued and cannot be selected by clients.");
		let acpParentLaunch = false;
		if (Object.hasOwn(input, "acpParentCapability")) {
			if (operation !== "session.create" && operation !== "session.fork" && operation !== "session.resume")
				return error("invalid_input", "acpParentCapability is only accepted for lifecycle session launches.");
			if (!this.#acceptsAcpParentCapability(input.acpParentCapability))
				return error("not_owned", "ACP parent enrollment capability is invalid.");
			const { acpParentCapability: _acpParentCapability, ...rest } = input;
			input = rest;
			acpParentLaunch = true;
		}
		if (operation === "subsession.enroll") {
			if (
				Object.keys(input).some(key => !["ownerSessionId", "epoch", "capability", "cwd"].includes(key)) ||
				typeof input.ownerSessionId !== "string" ||
				typeof input.epoch !== "string" ||
				typeof input.capability !== "string" ||
				typeof input.cwd !== "string"
			)
				return error("invalid_input", "Invalid parent enrollment.");
			try {
				await this.parentConnections.enroll(
					connection,
					{
						ownerSessionId: input.ownerSessionId,
						epoch: input.epoch,
						capability: input.capability,
						cwd: input.cwd,
					},
					input => verifyParentCapability(this.index, input),
				);
				return { ok: true, result: { enrolled: true } };
			} catch {
				return error("not_owned", "Parent connection enrollment was denied.");
			}
		}
		if (operation === "subsession.relations") {
			if (Object.keys(input).length > 0)
				return error("invalid_input", "subsession.relations accepts no caller-selected fields.");
			try {
				const lease = this.parentConnections.activeLease(connection);
				const relations =
					this.#spawnAuthority?.relationsForParent(lease.host.ownerSessionId, lease.host.ownerCwd) ?? [];
				return {
					ok: true,
					result: {
						relations: relations.slice(0, 256).map(item => ({
							relation: item.relation,
							closeState: item.closeState,
						})),
					},
				};
			} catch {
				return error("not_owned", "Parent connection is not enrolled.");
			}
		}
		if (operation === "subsession.spawn") return this.#handleParentSpawn(input, idempotencyKey, connection);
		if (operation === "subsession.spawn.reconcile")
			return this.#handleParentSpawnReconcile(input, idempotencyKey, connection);
		if (["subsession.child", "subsession.turn.prepare", "subsession.turn.abort"].includes(operation))
			return this.#handleParentChild(operation, input, idempotencyKey, connection);
		if (operation === "subsession.close") return this.#handleParentClose(input, connection);
		if (operation === SCOPED_SEED_ABORT_OPERATION) return this.#handleParentSeedAbort(input, connection);
		if (operation !== "session.revise" && input.body !== undefined)
			return error("invalid_input", "body is supported only by session.revise, not lifecycle history operations.");
		// Spawn bypasses generic raw-input transforms. They must never observe task
		// or capability fields, even transiently.
		if (operation === "session.spawn") return this.#handleSpawn(input, idempotencyKey);
		if (operation === "task.dag") return this.#handleManagedTaskDag(input, idempotencyKey);
		if (operation === "session.close" && input.ifIdle !== undefined && typeof input.ifIdle !== "boolean")
			return error("invalid_input", "ifIdle must be a boolean");
		if (operation === "session.close" && input.ifIdle !== true) {
			const spawnClose = await this.#maybeCloseSpawnChild(input);
			if (spawnClose) return spawnClose;
		}
		if (operation === "broker.diagnostics") return this.#publishedDiagnostics();
		if (operation === "session.control") return this.#sessionControl(input, idempotencyKey);
		if (operation === "session.revise") return this.#sessionRevise(input, idempotencyKey);
		if (operation === "session.lookup") {
			const lookup = publicLifecycleLookupInput(input);
			if (isBrokerResponse(lookup)) return lookup;
			// The ledger fingerprint covers the normalized mutation input, so the
			// lookup target must pass through the same normalization to match it.
			const lookupTarget = normalizeBrokerInput(lookup.operation, lookup.target);
			if (isBrokerResponse(lookupTarget)) return lookupTarget;
			return await this.#lookupLifecycle(
				lookup.operation,
				idempotencyKey,
				lifecycleFingerprint(lookup.operation, lookupTarget.input),
				lifecycleFingerprint(lookup.operation, lookup.target),
			);
		}
		const normalization = normalizeBrokerInput(operation, input);
		if (isBrokerResponse(normalization)) return normalization;
		input = normalization.input;
		if (acpParentLaunch) input = { ...input, parentSurface: "acp" };
		if (operation === "session.release_idle") {
			if (
				!closeTargetAuthority(input).endpointIncarnation ||
				(input.ifIdle !== undefined && input.ifIdle !== true) ||
				input.forceReleaseStaleWorktree !== undefined ||
				input.forceRetireStale !== undefined
			)
				return error(
					"invalid_input",
					"Idle release requires exact endpoint authority and cannot force retirement.",
				);
			if (this.#spawnAuthority?.claims().some(claim => claim.childId === input.sessionId))
				return error("close_refused", "Spawn-owned hosts do not support idle release.");
		}
		if (operation === "session.exit_receipt") return this.#exitReceipt(input);
		if (operation === "session.acknowledge_exit_receipt") return this.#acknowledgeExitReceipt(input);
		const fingerprint = lifecycleFingerprint(operation, input);
		if (operation === "session.list") {
			if (input.cursor === undefined) await this.index.refresh();
			const page = await this.#sessionListPage(input, this.index.listSessions());
			if (!page.ok) return page;
			const pageResult = page.result as Record<string, unknown>;
			const resolveSessionId = typeof input.resolveSessionId === "string" ? input.resolveSessionId : undefined;
			const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
			if (resolveSessionId && cwd) {
				const hosted = await resolveHostStoredSavedSession(this, cwd, resolveSessionId);
				if (hosted)
					return {
						...page,
						result: {
							...pageResult,
							...("savedSession" in hosted
								? { savedSession: hosted.savedSession }
								: { savedSessionOmission: hosted.omission }),
						},
					};
				const scope = await resolveManagedSessionScope({ cwd, agentDir: this.settings.agentDir });
				let listed =
					scope.kind === "resolved" ? await listManagedSessionCandidates({ scope: scope.scope }) : undefined;
				if (
					scope.kind === "resolved" &&
					listed?.kind === "complete" &&
					listed.invalid.some(
						candidate => candidate.sessionId === resolveSessionId && candidate.code === "source_changed",
					)
				)
					// A writer can finish after the preflight read but before the independent
					// identity-bound inspection. Retry one complete scan, rerunning every
					// scope, no-follow, uniqueness, and identity check against fresh state.
					listed = await listManagedSessionCandidates({ scope: scope.scope });
				const invalidCandidate =
					listed?.kind === "complete"
						? listed.invalid.find(candidate => candidate.sessionId === resolveSessionId)
						: undefined;
				const matches =
					listed?.kind === "complete"
						? listed.owned.filter(candidate => candidate.sessionId === resolveSessionId)
						: [];
				const match = matches.length === 1 ? matches[0] : undefined;
				let savedSession: Record<string, unknown> | undefined;
				let savedSessionOmission: SessionListSavedSessionOmission | undefined;
				if (scope.kind !== "resolved") {
					savedSessionOmission = {
						sessionId: resolveSessionId,
						reason: "scope_unavailable",
						detailCode: scope.code,
					};
				} else if (listed?.kind !== "complete") {
					savedSessionOmission = {
						sessionId: resolveSessionId,
						reason: "candidate_scan_failed",
						...(listed === undefined ? {} : { detailCode: listed.code }),
					};
				} else if (invalidCandidate !== undefined) {
					const detailCode = savedSessionOmissionDetailCode(invalidCandidate.code);
					savedSessionOmission = {
						sessionId: resolveSessionId,
						reason: "candidate_invalid",
						...(detailCode === undefined ? {} : { detailCode }),
					};
				} else if (matches.length === 0) {
					savedSessionOmission = {
						sessionId: resolveSessionId,
						reason: "candidate_not_found",
					};
				} else if (matches.length > 1) {
					savedSessionOmission = {
						sessionId: resolveSessionId,
						reason: "candidate_ambiguous",
						candidateCount: matches.length,
					};
				} else if (match) {
					const missingIdentityFields: ("nlink" | "ctimeNs")[] = [];
					const { nlink, ctimeNs } = match.identity;
					if (nlink === undefined) missingIdentityFields.push("nlink");
					if (ctimeNs === undefined) missingIdentityFields.push("ctimeNs");
					if (missingIdentityFields.length > 0) {
						savedSessionOmission = {
							sessionId: resolveSessionId,
							reason: "identity_incomplete",
							missingIdentityFields,
						};
					} else if (match.sessionId === resolveSessionId && nlink !== undefined && ctimeNs !== undefined) {
						let recap: SessionListSavedSessionRecap | undefined;
						try {
							recap = sessionListSavedSessionRecap(
								await SessionManager.readSessionRecapReadOnly(match.path, {
									dev: match.identity.dev,
									ino: match.identity.ino,
									nlink,
									size: match.identity.size,
									mtimeNs: match.identity.mtimeNs,
									ctimeNs,
								}),
							);
						} catch {
							recap = undefined;
						}
						savedSession = {
							id: match.sessionId,
							path: match.path,
							identity: {
								dev: match.identity.dev.toString(),
								ino: match.identity.ino.toString(),
								nlink: nlink.toString(),
								size: match.identity.size,
								mtimeMs: match.identity.mtimeMs,
								mtimeNs: match.identity.mtimeNs.toString(),
								ctimeNs: ctimeNs.toString(),
								sha256: match.identity.sha256,
							},
							...(recap === undefined ? {} : { recap }),
						};
					}
				} else {
					savedSessionOmission = { sessionId: resolveSessionId, reason: "candidate_not_found" };
				}
				return {
					...page,
					result: {
						...pageResult,
						...(savedSession === undefined ? {} : { savedSession }),
						...(savedSessionOmission === undefined ? {} : { savedSessionOmission }),
					},
				};
			}
			return page;
		}
		if (operation === "session.get_endpoint") return this.#endpoint(input);
		if (operation === "model.resolve") {
			try {
				const cwd = modelResolutionCwd(input);
				return { ok: true, result: await this.#resolveModelPin(input.model, { cwd }) };
			} catch {
				return error("unavailable", "SDK host model resolution is unavailable.");
			}
		}
		if (operation === "broker.lookup_lifecycle") {
			const requestedOperation = typeof input.operation === "string" ? input.operation : undefined;
			const requestedFingerprint = typeof input.fingerprint === "string" ? input.fingerprint : undefined;
			if (!requestedOperation || !requestedFingerprint)
				return error("invalid_input", "operation, idempotencyKey, and fingerprint are required");
			return await this.#lookupLifecycle(requestedOperation, idempotencyKey, requestedFingerprint);
		}

		if (!idempotencyKey) return error("invalid_input", "idempotencyKey is required for lifecycle operations");
		if (idempotencyKey.length > 256 || /[\u0000-\u001f\u007f]/u.test(idempotencyKey))
			return error("invalid_input", "idempotencyKey must be a bounded non-empty string");
		const target = createHash("sha256")
			.update(canonicalJson(lifecycleTarget(operation, input)))
			.digest("hex");
		const identity = await deriveIdempotencyIdentity(
			this.settings.agentDir,
			operation,
			idempotencyKey,
			operation === "session.create" ? undefined : target,
		);
		const operationKey = `${operation}\0${idempotencyKey}`;
		const requestedRequestHash = createHash("sha256")
			.update(canonicalJson({ operation, input: lifecycleRequestIdentity(input) }))
			.digest("hex");
		const legacyIdentity = await deriveLegacyIdentity(this.settings.agentDir, operation, idempotencyKey);
		const legacyTargetIdentity = await deriveLegacyTargetIdentity(
			this.settings.agentDir,
			operation,
			idempotencyKey,
			target,
		);
		const metadata = {
			operationKey,
			fingerprint,
			...((operation === "session.close" || operation === "session.release_idle") &&
			typeof input.sessionId === "string"
				? { intendedSessionId: input.sessionId }
				: {}),
			...(operation === "session.close" &&
			typeof input.endpointGeneration === "number" &&
			typeof input.endpointIncarnation === "string"
				? { closeAuthorityBound: true }
				: {}),
		};
		// One key admits one request. Checked here and again atomically when the row is
		// begun, because a concurrent request for another target holds another chain.
		const conflictsWithKeyHolder = (holder: LifecycleLedgerEntry): boolean =>
			!(
				operation === "session.close" &&
				(holder.intendedSessionId === input.sessionId || holder.resultSessionId === input.sessionId)
			) &&
			(holder.fingerprint !== fingerprint || holder.requestHash !== requestedRequestHash);
		if (!this.ledger.get(identity)) {
			const matchingOperation = this.ledger.findAnyByOperationKey(operationKey);
			if (matchingOperation && conflictsWithKeyHolder(matchingOperation))
				return error("idempotency_conflict", "idempotency key was used with a different request");
			const matchingLegacy = matchingOperation;
			if (matchingLegacy) {
				if (matchingLegacy.identity === legacyIdentity || matchingLegacy.identity === legacyTargetIdentity)
					await this.ledger.migrateIdentity(matchingLegacy.identity, identity, metadata);
			} else if (this.ledger.get(legacyIdentity)) {
				return error("idempotency_conflict", "idempotency key was used with a different request");
			} else {
				const legacyTargetEntry = this.ledger.get(legacyTargetIdentity);
				if (legacyTargetEntry) {
					if (legacyTargetEntry.requestHash !== requestedRequestHash)
						return error("idempotency_conflict", "idempotency key was used with a different request");
					await this.ledger.migrateIdentity(legacyTargetIdentity, identity, metadata);
					// Exact target-derived legacy identity migrated without granting new authority.
				} else if (
					this.ledger.hasLegacyIdentity(
						new Set(this.#spawnAuthority?.claims().map(claim => claim.lifecycleIdentity) ?? []),
						{
							ignoreFinalRows: operation === "session.create",
							sessionTarget: await this.#legacySessionTarget(operation, input, idempotencyKey),
						},
					)
				) {
					return error("legacy_lifecycle_ambiguous", "legacy lifecycle request has an ambiguous target");
				}
			}
		}

		let reconstructedDeleteCleanup: BrokerCleanupEvidence | undefined;
		if (operation === "session.delete" && input.cwd === undefined && input.sessionPath === undefined) {
			const entry = this.ledger.get(identity);
			const cleanup = cleanupFromResponse(entry?.response) ?? cleanupFromResponse(entry?.unresolvedCleanupResponse);
			reconstructedDeleteCleanup = cleanup;
			const requestedSessionId = typeof input.sessionId === "string" ? input.sessionId : undefined;
			if (!cleanup) {
				if (requestedSessionId && this.ledger.hasUncertainCleanupForSession(requestedSessionId, identity))
					return error(
						"terminal_uncertain",
						"Session cleanup authority is uncertain and cannot be deleted safely",
					);
				const pending = requestedSessionId
					? this.ledger.findCleanupPendingBySessionId(requestedSessionId, identity)
					: undefined;
				if (pending) {
					const pendingResponse = cleanupFromResponse(pending.response)
						? pending.response
						: pending.unresolvedCleanupResponse;
					if (isBrokerResponse(pendingResponse)) return pendingResponse;
					return error(
						"terminal_uncertain",
						"Session cleanup authority is pending under another lifecycle identity",
					);
				}
				if (entry) {
					if (isBrokerResponse(entry.response)) return entry.response;
					return error("terminal_uncertain", "Existing session.delete ledger evidence lacks replayable authority");
				}
				if (requestedSessionId) {
					await this.index.refresh();
					if (this.index.listSessions().sessions.some(session => session.sessionId === requestedSessionId))
						return error(
							"terminal_uncertain",
							"Indexed session requires durable locator authority before deletion",
						);
				}
				return { ok: true, result: requestedSessionId ? { sessionId: requestedSessionId } : undefined };
			}
			if (
				cleanup &&
				cleanup.sessionId === requestedSessionId &&
				typeof cleanup.cwd === "string" &&
				typeof cleanup.transcriptPath === "string"
			)
				input = {
					sessionId: cleanup.sessionId,
					cwd: cleanup.cwd,
					stateRoot: path.join(cleanup.cwd, ".gjc", "state"),
					sessionPath: cleanup.transcriptPath,
				};
		}
		const storedRequestHash = reconstructedDeleteCleanup ? this.ledger.get(identity)?.requestHash : undefined;
		const requestHash =
			storedRequestHash ??
			createHash("sha256")
				.update(canonicalJson({ operation, input: lifecycleRequestIdentity(input) }))
				.digest("hex");
		markLifecycleRequestReceived(this, input);
		const prev = this.#chains.get(target) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>(resolve => (release = resolve));
		this.#chains.set(
			target,
			prev.then(() => current),
		);
		await prev;
		try {
			const beforeBegin = this.ledger.get(identity);
			const begun = await this.ledger.begin(identity, requestHash, metadata, conflictsWithKeyHolder);
			if (begun.kind === "replay") {
				const replay = begun.entry.response as BrokerResponse;
				// Proven errors are immutable even when their response carries cleanup
				// metadata. Only unproven cleanup outcomes may execute again.
				if (begun.entry.state === "terminal_error") return replay;
				const cleanup = cleanupFromResponse(replay) ?? reconstructedDeleteCleanup;
				if (!cleanup) {
					if (
						replay.ok &&
						(operation === "session.create" || operation === "session.fork" || operation === "session.resume") &&
						typeof (replay.result as { sessionId?: unknown } | undefined)?.sessionId === "string"
					) {
						const replayResult = objectRecord(replay.result);
						const replaySessionId = (replay.result as { sessionId: string }).sessionId;
						const replayIncarnation =
							typeof replayResult?.endpointIncarnation === "string" &&
							/^[a-f0-9]{64}$/.test(replayResult.endpointIncarnation)
								? replayResult.endpointIncarnation
								: endpointIncarnation(
										{
											endpointGeneration: replayResult?.endpointGeneration as number,
											endpointMtimeMs: replayResult?.endpointMtimeMs as number,
											pid: replayResult?.pid as number,
										},
										replaySessionId,
									);
						if (!replayIncarnation)
							return error("endpoint_stale", "lifecycle replay lacks original endpoint authority");
						let configuredHostStorageModule: string | undefined;
						try {
							configuredHostStorageModule = brokerHostSessionStorageModule();
						} catch (cause) {
							return error("invalid_input", cause instanceof Error ? cause.message : String(cause));
						}
						if (operation === "session.fork" && configuredHostStorageModule !== undefined)
							return error(
								"invalid_input",
								"A host-supplied session store supports create and resume, not fork.",
							);
						const configuredHostStorageIdentity =
							configuredHostStorageModule === undefined
								? undefined
								: await resolveCurrentHostSessionStorageIdentity(this.settings.agentDir);
						const refreshed = await this.#readLifecycleReplayEndpoint(
							replaySessionId,
							configuredHostStorageModule,
							configuredHostStorageIdentity,
						);
						if (isBrokerResponse(refreshed)) return refreshed;
						if (refreshed.endpointIncarnation !== replayIncarnation)
							return error("endpoint_stale", "lifecycle replay target was replaced");
						return {
							ok: true,
							result: {
								...(replay.result as Record<string, unknown>),
								endpointGeneration: refreshed.endpointGeneration,
								endpointIncarnation: refreshed.endpointIncarnation,
								pid: refreshed.pid,
								endpointMtimeMs: refreshed.endpointMtimeMs,
								endpoint: refreshed.endpoint,
							},
						};
					}
					return replay;
				}
				const anchor = this.ledger.get(identity);
				const outcome = await executeLifecycle(this, operation, input, identity, cleanup);
				const response = outcome.response;
				if (isRetryableDeleteRefusal(operation, response) && this.ledger.get(identity) === anchor) return response;
				const storedResponse = credentialFreeLifecycleResponse(response) as BrokerResponse;
				const recorded = await this.ledger.transition(identity, lifecycleResponseState(response), {
					...(operation === "session.delete" &&
					typeof input.sessionId === "string" &&
					lifecycleResponseState(response) === "terminal_uncertain" &&
					!pendingCleanupSessionId(response)
						? { intendedSessionId: input.sessionId }
						: {}),
					response: storedResponse,
					responseDigest: createHash("sha256").update(canonicalJson(storedResponse)).digest("hex"),
					...(outcome.durableEffects ? { durableEffects: outcome.durableEffects } : {}),
					...(outcome.startupFailure ? { startupFailure: outcome.startupFailure } : {}),
				});
				// A late transition may have proven a terminal result already. The ledger
				// preserves that row; return it instead of the freshly computed response.
				if (recorded.state === "terminal_error" && recorded.response !== undefined)
					return recorded.response as BrokerResponse;
				return response;
			}
			if (begun.kind === "idempotency_conflict")
				return error("idempotency_conflict", "idempotency key was used with a different request");
			if (begun.kind === "terminal_uncertain") {
				const replay = (begun.entry.response ?? beforeBegin?.response) as BrokerResponse | undefined;
				const cleanup = (replay ? cleanupFromResponse(replay) : undefined) ?? reconstructedDeleteCleanup;
				if (!cleanup)
					return replay ?? error("terminal_uncertain", "prior lifecycle operation outcome is uncertain");
				const anchor = this.ledger.get(identity);
				const outcome = await executeLifecycle(this, operation, input, identity, cleanup);
				const response = outcome.response;
				if (isRetryableDeleteRefusal(operation, response) && this.ledger.get(identity) === anchor) return response;
				const storedResponse = credentialFreeLifecycleResponse(response) as BrokerResponse;
				const recorded = await this.ledger.transition(identity, lifecycleResponseState(response), {
					...(pendingCleanupSessionId(response) ? { intendedSessionId: pendingCleanupSessionId(response) } : {}),
					...(operation === "session.delete" &&
					typeof input.sessionId === "string" &&
					lifecycleResponseState(response) === "terminal_uncertain" &&
					!pendingCleanupSessionId(response)
						? { intendedSessionId: input.sessionId }
						: {}),
					response: storedResponse,
					responseDigest: createHash("sha256").update(canonicalJson(storedResponse)).digest("hex"),
					...(outcome.durableEffects ? { durableEffects: outcome.durableEffects } : {}),
					...(outcome.startupFailure ? { startupFailure: outcome.startupFailure } : {}),
				});
				if (recorded.state === "terminal_error" && recorded.response !== undefined)
					return recorded.response as BrokerResponse;
				return response;
			}
			if (begun.kind === "in_progress") return error("broker_restarting", "lifecycle operation is in progress");
			const outcome = await executeLifecycle(this, operation, input, identity);
			let response = outcome.response;
			if (
				(operation === "session.close" && !response.ok && response.error.code === "busy") ||
				(isRetryableDeleteRefusal(operation, response) && this.ledger.get(identity)?.state === "accepted")
			) {
				await this.ledger.retryRefusal(identity);
				return response;
			}
			if (operation === "session.close" && input.ifIdle === true && response.ok) {
				const spawnClose = await this.#maybeCloseSpawnChild(input, outcome.idleHostExited);
				if (spawnClose && !spawnClose.ok) response = spawnClose;
			}
			const storedResponse = credentialFreeLifecycleResponse(response) as BrokerResponse;
			// Record the refusal's own target session so the fence it may leave
			// is scoped to that session. Without this, a session.delete refusal
			// for X persists as an unbound terminal_uncertain row and fences
			// every later delete for unrelated sessions (#5364). A refusal that
			// truly cannot name its target fences nothing (see
			// hasUncertainCleanupForSession).
			const refusalSessionId =
				operation === "session.delete" && typeof input.sessionId === "string" ? input.sessionId : undefined;
			await this.ledger.transition(identity, lifecycleResponseState(response), {
				...(pendingCleanupSessionId(response) ? { intendedSessionId: pendingCleanupSessionId(response) } : {}),
				...(refusalSessionId !== undefined &&
				lifecycleResponseState(response) === "terminal_uncertain" &&
				!pendingCleanupSessionId(response)
					? { intendedSessionId: refusalSessionId }
					: {}),
				resultSessionId:
					response.ok && typeof (response.result as { sessionId?: unknown } | undefined)?.sessionId === "string"
						? (response.result as { sessionId: string }).sessionId
						: undefined,
				response: storedResponse,
				responseDigest: createHash("sha256").update(canonicalJson(storedResponse)).digest("hex"),
				...(outcome.durableEffects ? { durableEffects: outcome.durableEffects } : {}),
				...(outcome.startupFailure ? { startupFailure: outcome.startupFailure } : {}),
			});
			if (isCleanupPending(response)) return response;
			const persisted = await this.ledger.readTerminal(identity, requestHash);
			const persistenceVerification = verifyTerminalPersistence(
				persisted,
				storedResponse,
				outcome.durableEffects,
				outcome.startupFailure,
			);
			if (persistenceVerification.kind === "unverified") {
				logger.warn("sdk broker terminal persistence read-back was unavailable; preserving settled outcome", {
					identity,
				});
			} else if (persistenceVerification.kind === "uncertain") {
				logger.warn("sdk broker terminal persistence verification found conflicting evidence", {
					identity,
					mismatches: persistenceVerification.mismatches,
				});
				const uncertain = error(
					"terminal_uncertain",
					"Lifecycle terminal evidence could not be verified after persistence; retained artifacts require reconciliation.",
				);
				await this.ledger.transition(identity, "terminal_uncertain", {
					response: uncertain,
					responseDigest: createHash("sha256").update(canonicalJson(uncertain)).digest("hex"),
					...(outcome.durableEffects ? { durableEffects: outcome.durableEffects } : {}),
					...(outcome.startupFailure ? { startupFailure: outcome.startupFailure } : {}),
				});
				return uncertain;
			}
			await outcome.deferredArtifactCleanup?.();
			return response;
		} finally {
			release();
			if (this.#chains.get(target) === current) this.#chains.delete(target);
		}
	}
}

/** Test-only hook for shortening the bounded ambiguity deadline. */
export function setAmbiguityGraceForTest(broker: Broker, graceMs: number | undefined): void {
	if (graceMs === undefined) ambiguityGraceOverridesForTest.delete(broker);
	else ambiguityGraceOverridesForTest.set(broker, graceMs);
}

/** Test-only hook for shortening the startup lock-artifact reap bound. */
export function setLockArtifactGraceForTest(broker: Broker, graceMs: number | undefined): void {
	if (graceMs === undefined) lockArtifactGraceOverridesForTest.delete(broker);
	else lockArtifactGraceOverridesForTest.set(broker, graceMs);
}

/** Test-only barriers for exercising the cross-process broker-lock reclaim fence. */
export function setBrokerLockReclaimHooksForTest(
	broker: Broker,
	hooks: { beforeQuarantine?: () => Promise<void>; onContended?: () => void } | undefined,
): void {
	if (hooks === undefined) brokerLockReclaimHooksForTest.delete(broker);
	else brokerLockReclaimHooksForTest.set(broker, hooks);
}

/** Test-only hook for shortening the bounded abandonment grace. */
export function setAbandonedGraceForTest(broker: Broker, graceMs: number | undefined): void {
	if (graceMs === undefined) abandonedGraceOverridesForTest.delete(broker);
	else abandonedGraceOverridesForTest.set(broker, graceMs);
}

/** Test-only hook for shortening the bounded liveness deadline. */
export function setLivenessGraceForTest(broker: Broker, graceMs: number | undefined): void {
	if (graceMs === undefined) livenessGraceOverridesForTest.delete(broker);
	else livenessGraceOverridesForTest.set(broker, graceMs);
	syncPublicationLivenessGrace(
		broker,
		graceMs ?? Math.max(BROKER_LIVENESS_GRACE_MS, broker.settings.heartbeatTtlMs * BROKER_LIVENESS_TTL_MULTIPLIER),
	);
}

/**
 * Test-only hook that blocks the JS thread inside the heartbeat write.
 * `Atomics.wait` stands in for an fsync/rename that does not return to the
 * event loop, which a never-settling promise does not reproduce.
 */
export function setHeartbeatMainThreadBlockForTest(broker: Broker, blockMs: number | undefined): void {
	if (blockMs === undefined || blockMs <= 0) heartbeatMainThreadBlockMsForTest.delete(broker);
	else heartbeatMainThreadBlockMsForTest.set(broker, blockMs);
}

function blockHeartbeatMainThreadForTest(blockMs: number): void {
	const scratch = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	Atomics.wait(scratch, 0, 0, blockMs);
}

/** Test-only hook for shortening the bounded wait before a deferred managed close is queued. */
export function setManagedCloseWaitForTest(broker: Broker, waitMs: number | undefined): void {
	if (waitMs === undefined) managedCloseWaitOverridesForTest.delete(broker);
	else managedCloseWaitOverridesForTest.set(broker, Math.max(0, waitMs));
}

/**
 * Test-only hook for stalling the heartbeat write, reproducing a publication tick
 * whose awaited IO does not settle. Clearing it releases the stalled tick the way
 * recovered IO would, instead of abandoning it forever.
 */
export function setHeartbeatStallForTest(broker: Broker, stalled: boolean): void {
	const stall = heartbeatStallOverridesForTest.get(broker);
	if (stalled) {
		if (!stall) heartbeatStallOverridesForTest.set(broker, Promise.withResolvers<void>());
		return;
	}
	heartbeatStallOverridesForTest.delete(broker);
	stall?.resolve();
}

/** Test-only hook for forcing the observation the publication watchdog sees. */
export function setPublicationObservationForTest(
	broker: Broker,
	observation: BrokerPublicationObservation | undefined,
): void {
	if (observation === undefined) publicationObservationOverridesForTest.delete(broker);
	else publicationObservationOverridesForTest.set(broker, observation);
}
