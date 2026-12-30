import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	isContinuingMidRunMaintenanceOutcome,
	isLateToolUpdateEvent,
	isNonDispatchedToolEvent,
	type RunSettlementProof,
	ThinkingLevel,
} from "@gajae-code/agent-core";
import type { AttemptScope } from "@gajae-code/agent-core/attempt-scope";
import type { Api, ImageContent, Model, ProviderDiagnostic } from "@gajae-code/ai/core";
import { isLocalModelRefusal, logger, MODEL_UNAVAILABLE_CODE, markLocalModelRefusal } from "@gajae-code/utils";
import { AsyncJobManager } from "../../async";
import {
	getProxyRoutableProviders,
	inspectProxyProviderId,
	tryResolveProxyProviderId,
} from "../../config/model-profile-activation";
import {
	collectModelProfileAuthentication,
	isModelProfileSelectable,
	type ModelProfileAuthentication,
	type ModelProfileAvailability,
	type ModelProfileAvailabilityContext,
	resolveModelProfileAvailability,
} from "../../config/model-profile-availability";
import { isModelProfileProviderAvailable, projectModelProfileCatalog } from "../../config/model-profile-contract";
import type { ModelProfileDefinition } from "../../config/model-profiles";
import {
	resolveSdkPromptDeadlineMs,
	resolveSdkPromptMaxRuntimeMs,
	type Settings,
	validateSettingPatch,
} from "../../config/settings";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../extensibility/extensions";
import { tagSdkLifecycleObserver } from "../../extensibility/extensions/function-hooks-internal";
import type { AgentEndEvent } from "../../extensibility/shared-events";
import { isOrdinaryGoalOperation, normalizeGoal } from "../../goals/state";
import { toAgentWireEventPayload, toCompactTurnStreamEventPayload } from "../../modes/shared/agent-wire/event-envelope";
import type { AgentSessionEvent, QueuedRunStartFailure } from "../../session/agent-session";
import { clearContextForCommand } from "../../session/context-clear";
import { isQueuedSubmissionUncertainError } from "../../session/internal/prompt-ingress-refusal";
import { RESPONSE_LANGUAGE_REMINDER_TYPE } from "../../session/response-language";
import type { SdkRunCapability } from "../../session/sdk-run-capability";
import {
	establishHostStorageIdentityForSessionManager,
	hostStorageModuleForSessionManager,
} from "../../session/session-manager";
import {
	boundTerminalRetentionState,
	findOwnedRegistrationsForTurn,
	isOwnedAttemptRegistrationIncomplete,
	settleOwnedWork,
} from "../../session/terminal-abort";
import { MODEL_UNAVAILABLE_RECOVERY_MESSAGE } from "../../setup/model-onboarding-guidance";
import { parseThinkingLevel } from "../../thinking";
import { answerPendingAsk, closePendingAsks, listPendingAsks } from "../../tools/pending-asks";
import { endpointIncarnation, readEndpointFile } from "../broker/endpoint-authority";
import { ensureBroker } from "../broker/ensure";
import { processIncarnation } from "../broker/process-incarnation";
import { RecoveryBackoffTracker } from "../broker/recovery-backoff";
import {
	captureRuntimeImageIdentity,
	isSdkInternalRuntimeImageReplaced,
	sdkInternalRuntimeImage,
} from "../broker/runtime";
import {
	allocateSessionEventGeneration,
	type MasterRoleAttestationV2,
	resolveSessionLocator,
	SessionIndex,
	type SessionIndexEvent,
	type SessionLocatorV2,
} from "../broker/session-index";
import { captureConfigOverridesShadow, reconcileConfigOverridesShadow } from "../config-override-shadow";
import { collectSdkStoredSecrets } from "../credential-secrets";
import { readSdkWorkingTreeDiff, SdkDiffObservationError } from "../diff-observation";
import {
	parseSyntheticModelId,
	resolveSyntheticModelSelection,
	SYNTHETIC_PROVIDER_ID,
	syntheticModelInputError,
	syntheticNamespaceCollision,
} from "../model-profile-model";
import { projectQ10Models } from "../models.js";
import { PreflightAdmissionLedger } from "../preflight-admissions";
import { autosaveWorktreeOnPromptDeadline } from "../prompt-deadline-flush";
import {
	PromptDeadlineManager,
	type PromptDeadlinePublicationResult,
	type PromptDeadlineTerminalization,
	type PromptTerminalTransitionEvidence,
} from "../prompt-deadline-manager";
import {
	assistantFailureCode,
	failedOutcomePrimaryCode,
	failedPromptOutcome,
	failureEvidence,
	failureProviderDiagnostic,
	formatPromptFailureForLocalLog,
	hasLocalRefusalEvidence,
	isPreservedProviderFailure,
	markRefusalNotAdmitted,
	PROMPT_FAILURE_MESSAGE_SUBMISSION,
	type PromptFailureEvidence,
	providerDiagnosticField,
	publicTerminalOutcome,
	publishedPromptFailure,
	rephaseFailedOutcome,
	sanitizeDurablePromptFailure,
	sanitizePromptFailure,
	sanitizePromptFailureRecord,
} from "../prompt-failure";
import type { SdkPromptTerminalOutcome } from "../prompt-status";
import { TOOL_CALL_BOUNDARY_GRACE_MS, waitForToolCallBoundary } from "../prompt-tool-boundary";
import { containsSecretConfigKey, validateRequiredPromptText } from "../protocol/adapter-validation";
import { OPERATIONS } from "../protocol/operation-registry";
import { MAX_DURABLE_TERMINAL_RESERVATIONS } from "../protocol/terminal-abort-contract";
import { PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE } from "../provider-human-reply-proof";
import { type ReceiptState, reduceReceiptState } from "../receipt-state";
import {
	createKindAwareReconciliation,
	createReconciliationStore,
	type KindAwareReconciliation,
	type ReconciliationStore,
	type ReconciliationStoreInstrumentationEvent,
	resolveReconciliationSessionFile,
} from "../reconciliation-extensions";
import { tryGetSecureLocalAuthority } from "../secure-local-authority";
import {
	reduceTurnResultContent,
	reportableTurnResultContent,
	sanitizeTurnResultContent,
	type TurnResultContent,
} from "../turn-result";
import {
	abortAndPromptSteerClientRef,
	type ControlSurface,
	controlRequestFromFrame,
	createBtwAskHandler,
	dispatchControl,
	type EphemeralQuestionRunner,
	terminalAbortIdentity,
} from "./control";
import {
	BROKER_RUNTIME_ABORT_CAPABILITY_FIELD,
	BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD,
	createOperatorTerminalAbortAttribution,
	hasBrokerRuntimeAbortCapability,
} from "./control/runtime-gate";
import { ExternalPermissionRuntime } from "./external-permissions";
import {
	canDeliverSdkEvent,
	EXECUTION_APPROVAL_RESPONDER_CAPABILITY,
	GATE_RESPONDER_CAPABILITY,
	isAmbiguousLegacyNotificationAdapterCapabilities,
	isNotificationAdapterCapabilities,
	SessionSdkHost,
	type SessionSdkHostOptions,
	TURN_STREAM_CAPABILITY,
	TURN_STREAM_COMPACT_CAPABILITY,
} from "./host";
import { createHostToolAdapters, normalizeHostToolDefinitions } from "./host-tools";
import { clearAutoroutingInactive, isAutoroutingInactive, markAutoroutingInactive } from "./internal-autorouting-state";
import { PromptImageUploadStore, retirePromptImageReservation } from "./prompt-image-upload";
import { CursorRegistry, QueryHandlers, RevisionStore, type SessionSurface } from "./query";
import type { ProviderDefinitionRegistration } from "./reverse-leases";
import { createSdkRunCapability } from "./sdk-run-capability";
import {
	createSdkCapabilities,
	createSdkSurfacePolicyForContext,
	hasSdkWorkflowGateCapability,
	type SdkCapabilities,
	type SdkSurfacePolicy,
} from "./surface-policy";

import type { BrokerIndexWriter, SdkFrame } from "./types";

const sdkControlRequesterContext = new AsyncLocalStorage<string>();

/**
 * Claims correlated terminal boundaries exactly once while retaining a bounded
 * recent history. A live publisher's key is never evicted; the history may
 * temporarily exceed the bound when every candidate remains publishable.
 */
export class RetainedTerminalBoundaryRegistry {
	static readonly #MAX_PUBLISHED = 1024;
	#published = new Set<string>();
	#publicationResults = new Map<string, boolean>();
	#retained = new Map<string, number>();

	get size(): number {
		return this.#published.size;
	}

	retain(keys: readonly string[]): () => void {
		for (const key of keys) this.#retained.set(key, (this.#retained.get(key) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const key of keys) {
				const retained = this.#retained.get(key);
				if (retained === undefined) continue;
				if (retained > 1) this.#retained.set(key, retained - 1);
				else this.#retained.delete(key);
			}
			this.#trim();
		};
	}

	claim(key: string): boolean {
		if (this.#published.has(key)) return false;
		this.#published.add(key);
		this.#trim();
		return true;
	}

	#trim(): void {
		while (this.#published.size > RetainedTerminalBoundaryRegistry.#MAX_PUBLISHED) {
			let victim: string | undefined;
			for (const candidate of this.#published) {
				if (this.#retained.has(candidate)) continue;
				victim = candidate;
				break;
			}
			if (victim === undefined) break;
			this.#published.delete(victim);
			this.#publicationResults.delete(victim);
		}
	}

	hasClaimed(key: string): boolean {
		return this.#published.has(key);
	}

	publicationResult(key: string): boolean | undefined {
		return this.#publicationResults.get(key);
	}

	setPublicationResult(key: string, observed: boolean): void {
		if (this.#published.has(key)) this.#publicationResults.set(key, observed);
	}

	releaseClaim(key: string): void {
		this.#published.delete(key);
		this.#publicationResults.delete(key);
		this.#trim();
	}
}

/**
 * Thrown from a serialized durable terminal-scope transaction when the
 * idempotency key is already owned by a DIFFERENT input (scope). After the
 * dispatch cache evicts an in-flight entry, two concurrent requests can both
 * pass the earlier snapshot check; the atomic recheck inside the transaction
 * must reject the second instead of appending a duplicate-key row (review
 * thread P2).
 */
class SdkOnlyIdempotencyConflictError extends Error {
	constructor() {
		super("Idempotency key was reused with different input.");
	}
}

/** Bounded wait for the correlated agent_end lifecycle publication after a
 *  terminal abort settles, before the durable row may claim
 *  `terminalPublished` (review thread P2). The bus runtime needs no such wait:
 *  it publishes the correlated event inline during terminalization and records
 *  the outcome synchronously on its capture slot, while this runtime observes
 *  the publication from the separate `agent_end` handler. */
const SDK_ONLY_TERMINAL_PUBLICATION_WAIT_MS = 1_000;
/** Queue-owner cancellation is synchronous in AgentSession; this bound fails closed if its disposition is lost. */
const SDK_ONLY_QUEUE_CANCELLATION_WAIT_MS = 1_000;
/** Bounded wait for in-flight workflow gate resolutions to settle during SDK
 *  runtime shutdown before proceeding with cleanup. Unresolved resolutions
 *  after this bound are abandoned — their durable broker state is the recovery
 *  authority, and outcomes are inherently uncertain. */
const GATE_RESOLUTION_QUIESCENCE_MS = 5_000;
/** Master verification fields are ephemeral protocol values, not unbounded input. */
const MASTER_AUTH_VALUE_MAX_LENGTH = 512;
const MASTER_AUTH_VALUE_PATTERN = /^[A-Za-z0-9_-]+$/u;
/** Keep replay protection finite even when an authenticated client floods nonces. */
const MASTER_NONCE_REPLAY_MAX_ENTRIES = 1_024;
/** Verification exchanges complete in seconds; retain replay evidence for a bounded window. */
const MASTER_NONCE_REPLAY_TTL_MS = 5 * 60_000;

export type MasterCapabilityReplayState = Map<string, number>;

export function verifyMasterCapabilityFrame(input: {
	frame: { nonce: unknown; attestationEpoch: unknown; capability: unknown };
	expectedCapability: string | undefined;
	expectedEpoch: string | undefined;
	replay: MasterCapabilityReplayState;
	now?: number;
}): { ok: boolean; nonce: string; attestationEpoch: string } {
	const now = input.now ?? Date.now();
	for (const [consumedNonce, expiresAt] of input.replay) {
		if (expiresAt <= now) input.replay.delete(consumedNonce);
	}
	const bounded = (value: unknown): value is string =>
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MASTER_AUTH_VALUE_MAX_LENGTH &&
		MASTER_AUTH_VALUE_PATTERN.test(value);
	const nonce = bounded(input.frame.nonce) ? input.frame.nonce : "";
	const epoch = bounded(input.frame.attestationEpoch) ? input.frame.attestationEpoch : "";
	const capability = bounded(input.frame.capability) ? input.frame.capability : "";
	const expectedCapability = bounded(input.expectedCapability) ? input.expectedCapability : "";
	const expectedEpoch = bounded(input.expectedEpoch) ? input.expectedEpoch : "";
	const authenticatedFields =
		bounded(input.frame.nonce) &&
		bounded(input.frame.attestationEpoch) &&
		bounded(input.frame.capability) &&
		bounded(input.expectedCapability) &&
		bounded(input.expectedEpoch) &&
		epoch === expectedEpoch;
	const expectedBytes = Buffer.from(expectedCapability);
	const capabilityBytes = Buffer.from(capability);
	const capabilityMatches =
		authenticatedFields &&
		expectedBytes.length === capabilityBytes.length &&
		crypto.timingSafeEqual(expectedBytes, capabilityBytes);
	const reusable = capabilityMatches && !input.replay.has(nonce);
	if (reusable) {
		if (input.replay.size >= MASTER_NONCE_REPLAY_MAX_ENTRIES) {
			const oldest = input.replay.keys().next().value;
			if (typeof oldest === "string") input.replay.delete(oldest);
		}
		input.replay.set(nonce, now + MASTER_NONCE_REPLAY_TTL_MS);
	}
	return {
		ok: reusable,
		nonce,
		attestationEpoch: authenticatedFields ? epoch : "",
	};
}

/** Maximum time a replaced runtime may retain a lifecycle persistence task. */
const LIFECYCLE_QUIESCENCE_MS = 1_000;
/**
 * Keep a live session's broker discovery recoverable well inside the session
 * index's two-minute heartbeat freshness window. `ensureBroker` has its own
 * bounded startup/recovery budget; the in-flight guard below prevents those
 * budgets from stacking when one attempt outlives this cadence.
 */
export const SESSION_BROKER_RECOVERY_INTERVAL_MS = 30_000;

/**
 * Normalize an agent-loop stop reason into the published terminal outcome.
 *
 * Only reached for a boundary that actually terminalizes an owned invocation,
 * so every result is a `stopped` disposition: a failed run publishes its own
 * correlated `agent_failed` frame with the sanitized cause instead.
 */
export function terminalStoppedOutcome(
	stopReason: AgentEndEvent["stopReason"],
	maintenanceOutcome: string | undefined,
): Extract<SdkPromptTerminalOutcome, { kind: "stopped" }> {
	// An aborted maintenance checkpoint is the one maintenance path that really
	// ends the run, and it ends it the same way an explicit stop does.
	return stopReason === "cancelled" || maintenanceOutcome === "aborted"
		? { kind: "stopped", reason: "cancelled", provenance: "client_cancel" }
		: { kind: "stopped", reason: "end_turn", provenance: "agent" };
}

/** Transport-neutral endpoint contract consumed by the SDK session runtime. */
export interface SessionSdkTransport {
	readonly sessionId: string;
	readonly stateRoot: string;
	readonly token: string;
	/**
	 * Largest directed frame, in UTF-8 bytes, that `sendFrame` delivers. Omitted
	 * means the native server's ceiling; `null` declares a transport without one.
	 */
	readonly directedFrameCeilingBytes?: number | null;
	sendFrame(
		connectionId: string,
		frame: SdkFrame,
	): void | "written" | "dropped" | Promise<void> | Promise<"written" | "dropped">;
	/**
	 * Deliver an already serialized frame. Optional: when present, a frame fanned
	 * out to several connections is serialized once instead of once per
	 * connection. Streamed `message_update` frames carry the whole message so
	 * far, so per-connection serialization multiplies an O(message) cost by the
	 * number of attached stream observers on every provider delta. Synchronous:
	 * a connection that is no longer available throws. It replaces the
	 * `sendFrame` call for that connection, so implement it only when `sendFrame`
	 * does nothing but write the serialized frame.
	 */
	sendSerializedFrame?(connectionId: string, serialized: string): void;
	onFrame(handler: (connectionId: string, frame: SdkFrame) => void): undefined | (() => void);
	onMalformedFrame?(handler: (connectionId: string, message: string) => void): undefined | (() => void);
	start(supportsIdleRelease?: boolean): Promise<{ url: string }>;
	stop(): Promise<void>;
	broadcastFrame?(frame: SdkFrame): void;
	onConnectionClose?(handler: (connectionId: string) => void): undefined | (() => void);
	/** Authoritative live socket membership, not a cache of previously observed frames. */
	isConnectionOpen?(connectionId: string): boolean;
	onNegotiatedCapabilities?(
		handler: (connectionId: string, capabilities: readonly string[]) => void,
	): undefined | (() => void);
}

export interface SessionSdkRuntimeOptions
	extends Omit<
		SessionSdkHostOptions,
		"sessionId" | "stateRoot" | "token" | "sendFrame" | "onFrame" | "control" | "directedFrameCeilingBytes"
	> {
	/** The signal is supplied internally only for connection-owned BTW requests. */
	control?: (connectionId: string, frame: SdkFrame, signal?: AbortSignal) => unknown | Promise<unknown>;
	onDisconnected?: (connectionId: string) => void;
	transport: SessionSdkTransport;
	/** Session settings; enables `config.patch` application on this runtime. */
	settings?: Settings;
	/** Mutable shadow of patched config values merged into query readback. */
	configOverrides?: Map<string, unknown>;
	/** Stable master lineage identity retained across session switches/branches. */
	masterOwnerSessionId?: string;
	/**
	 * Live-event delivery boundary for `connectionEventBlocked`: while active,
	 * publication avoids transport-wide broadcast and targets only positively
	 * classified eligible connections, so an authenticated socket that has not
	 * yet sent an inbound frame cannot bypass the filter.
	 */
	connectionEventFenceActive?: () => boolean;
}

export interface SdkOnlyInvocationRecord extends InvocationCorrelation {
	kind: InvocationKind | "terminal" | "steer";
	clientRef?: string;
	status: InvocationStatus | "dispatching" | "rejected";
	acceptedAt: number;
	startedAt?: number;
	terminalAt?: number;
	error?: { code: string; message: string; admitted?: false };
	content?: TurnResultContent;
	receiptState?: Exclude<ReceiptState, "absent">;
	outcome?: unknown;
	pendingOutcome?: unknown;
	skillName?: string;
	/** Steer records (origin/dev) carry their own dispatching lifecycle. */
	textDigest?: string;
	createdAt?: number;
	settledAt?: number;
}

export interface SdkOnlyTerminalScopeRecord {
	selection: "turn" | "owned";
	idempotencyKeyHash?: string;
	idempotencyInputHash?: string;
	turnDisposition:
		| "pending"
		| "stopped"
		| "uncertain"
		| "no_effect"
		| "no_effect_reserved"
		| "no_effect_marker_failure";
	terminalPublished?: boolean;
	ownedWorkDisposition: "not_requested" | "left_running" | "stopped" | "uncertain";
	automaticDeliveryDisposition: "enabled" | "none";
	resumeOnOwnedCompletion: boolean;
	turnContinuationFence: {
		state: "retained" | "released";
		abortedAttemptEpoch: number;
		blockedContinuationIds: string[];
		predecessorTombstones: string[];
		ownedCompletionPolicy: "enabled" | "disabled";
	};
	responseState: "pending" | "sent" | "delivered" | "failed";
	responsePayloadHash: string;
	replayPayloadHash?: string;
	acceptedAt: number;
	terminalAt?: number;
}

export interface SdkOnlyEvictedTerminalKeyEntry {
	keyHash: string;
	inputHash: string;
	turnDisposition?: "stopped" | "uncertain" | "no_effect" | "no_effect_reserved" | "no_effect_marker_failure";
	ownedWorkDisposition?: "not_requested" | "left_running" | "stopped" | "uncertain";
	responseState?: "pending" | "sent" | "delivered" | "failed";
	responsePayloadHash?: string;
	replayPayloadHash?: string;
	terminalPublished?: boolean;
}

export interface SdkOnlyReconciliationStore {
	readonly path: string | null;
	readonly sessionId?: string;
	snapshot?: ReconciliationStore["snapshot"];
	drain?: ReconciliationStore["drain"];
	load(): Promise<unknown[]>;
	transact(mutator: (records: SdkOnlyInvocationRecord[]) => SdkOnlyInvocationRecord[]): Promise<void>;
	snapshotTerminalScopes(): SdkOnlyTerminalScopeRecord[];
	snapshotTerminalKeys(): SdkOnlyEvictedTerminalKeyEntry[];
	transactTerminalScopes(
		mutator: (scopes: SdkOnlyTerminalScopeRecord[]) => SdkOnlyTerminalScopeRecord[],
	): Promise<void>;
	transactTerminalState(
		mutator: (state: { scopes: SdkOnlyTerminalScopeRecord[]; keys: SdkOnlyEvictedTerminalKeyEntry[] }) => {
			scopes: SdkOnlyTerminalScopeRecord[];
			keys: SdkOnlyEvictedTerminalKeyEntry[];
		},
	): Promise<void>;
}

export interface SdkOnlyTerminalAbortSeams {
	/** Trusted in-process human controls; deliberately absent from ExtensionContext. */
	registerHumanGoalStopAbort?: (abort: (key: string) => Promise<unknown>) => void;
	/** Factory-owned identity for shared image budgets; never supplied by a client or extension context. */
	getImageAdmissionSession?: () => object;
	/** Definitive event-driven observation: never abort, seal or quarantine a run to reclaim images. */
	waitForRunSettlement?: (handle: string) => Promise<RunSettlementProof>;
	getReconciliationStore?: () => SdkOnlyReconciliationStore | undefined;
	getTerminalTurnEpoch: () => number | undefined;
	getActivePromptHandle: () => string | undefined;
	getActiveSdkRunToken?: () => string | undefined;
	onDeadlineRecoveryCheckpointForTests?: (checkpoint: SdkOnlyDeadlineRecoveryCheckpoint) => void;
	onPersistenceInstrumentationForTests?: (event: PersistenceInstrumentationEvent) => void;
	/** Re-read the active prompt's owning SDK connection for the owner-mismatch
	 *  recheck; falls back to the runtime-tracked owner when absent (review
	 *  thread P1). */
	getActivePromptOwnerConnectionId?: () => string | undefined;
	cancelPendingPreflightForTerminalAbort: () => void;
	/** Capture the steering admission snapshot at abort ADMISSION (before any
	 *  durable transaction), so steers admitted while the abort is in flight
	 *  classify as post-snapshot (review thread P1). */
	captureTerminalAbortSteeringSnapshot?: () => number | undefined;
	/** Discard the steering snapshot when a replay-only abort never settles
	 *  (review thread P1). */
	discardTerminalAbortSteeringSnapshot?: (token: number) => void;
	/** Rebind the snapshot to the current turn when the requester's turn
	 *  wins the race (review thread P1). */
	rebindTerminalAbortSteeringSnapshot?: (token: number) => void;
	abortPromptAndWaitWithTerminal: (
		handle: string,
		options: {
			graceMs: number;
			terminal?: { scope: "turn" | "owned"; expectedEpoch?: number; steeringSnapshotToken?: number };
		},
	) => Promise<{ status: string; terminalScope?: unknown }>;
	/**
	 * Live, SYNCHRONOUS view of the dispatched tool calls the run resource
	 * ledger holds for an execution handle (#5637). Strictly read-only: it
	 * never claims, reserves, seals or quarantines ledger state. Declared here
	 * so both hosts expose ONE seam contract. Both deadline paths wait for the
	 * dispatched tool boundary before aborting; an older host may omit this seam,
	 * but this host fails deadline terminalization closed without it rather than
	 * interrupting a tool mid-call.
	 */
	pendingToolExecutions?: (handle: string) => readonly string[];
	/** Test override for the maximum durable terminal reservation rows. */
	maxDurableTerminalReservationsForTests?: number;
}

export interface SdkOnlyDeadlineRecoveryCheckpoint {
	at: number;
	stage:
		| "terminalization-start"
		| "terminalization-result"
		| "publication-start"
		| "publication-result"
		| "note-transition-start"
		| "note-transition-awaiting-finalization"
		| "note-transition-finalization-ready"
		| "note-transition-before-persist"
		| "note-transition-persisted"
		| "note-transition-persist-failed"
		| "deadline-recovery-retired";
	correlation: InvocationCorrelation;
	result?: "settled" | "uncertain" | "published" | "not-published" | "rejected";
	reason?: string;
	recordStatus?: string;
	recordRevision?: number;
	recordTerminalAt?: number;
	pendingFinalization?: boolean;
	eventCaptured?: boolean;
	eventPrepared?: boolean;
	terminalCommitted?: boolean;
	leaseCurrent?: boolean;
	pendingToolCount?: number;
	errorCode?: string;
}

/**
 * The transport-neutral SDK session runtime.
 *
 * Concrete transports (including the optional notification/native transport) are
 * injected by the caller. This module owns host construction, control/query
 * dispatch, replay/event publication, and reverse-provider lifecycle without
 * importing any notification adapter or native notification class.
 */
function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function sdkFrameKind(frame: SdkFrame): string {
	return typeof frame.kind === "string" ? frame.kind : typeof frame.type === "string" ? frame.type : "event";
}

// Both the native notification adapter and the SDK-only adapter forward the
// exact verifier. Associate teardown with that enrollment, never a reusable ID.
type ParentVerifier = NonNullable<SessionSdkHostOptions["parentCapabilityVerify"]>;
const parentCleanups = new WeakMap<ParentVerifier, () => Promise<void>>();

export function registerParentHostCleanup(verify: ParentVerifier, cleanup: () => Promise<void>): void {
	parentCleanups.set(verify, cleanup);
}

export class SessionSdkSessionRuntime {
	readonly #closeParent?: () => Promise<void>;
	readonly host: SessionSdkHost;
	readonly transport: SessionSdkTransport;
	readonly #connectionCapabilities = new Map<string, ReadonlySet<string>>();
	readonly #connectionIds = new Set<string>();
	readonly #providerAttestedConnections = new Set<string>();
	readonly #legacyRoleResolvedConnections = new Set<string>();
	readonly #btwControllers = new Map<string, Set<AbortController>>();
	#btwStopping = false;
	readonly #connectionCapabilitiesProvider: (connectionId: string) => ReadonlySet<string> | undefined;
	readonly #connectionEventBlocked?: (connectionId: string, kind: string) => boolean;
	readonly #connectionEventFenceActive?: () => boolean;
	readonly #connectionDisposer?: () => void;
	readonly #malformedDisposer?: () => void;
	readonly #capabilitiesDisposer?: () => void;
	#transportStarted = false;
	#transportStartPromise?: Promise<{ url: string }>;
	readonly #connectionStateListeners = new Set<() => void>();

	constructor(options: SessionSdkRuntimeOptions) {
		if (options.parentCapabilityVerify) this.#closeParent = parentCleanups.get(options.parentCapabilityVerify);
		this.transport = options.transport;
		this.#connectionEventBlocked = options.connectionEventBlocked;
		this.#connectionEventFenceActive = options.connectionEventFenceActive;
		this.#connectionCapabilitiesProvider =
			options.connectionCapabilities ?? (connectionId => this.#connectionCapabilities.get(connectionId));
		this.host = new SessionSdkHost({
			...options,
			...(options.control
				? {
						control: async (connectionId: string, frame: SdkFrame) => {
							if (frame.operation !== "btw.ask") return await options.control!(connectionId, frame);
							const controller = new AbortController();
							const controllers = this.#btwControllers.get(connectionId) ?? new Set<AbortController>();
							controllers.add(controller);
							this.#btwControllers.set(connectionId, controllers);
							if (this.#btwStopping || !this.#connectionIds.has(connectionId)) controller.abort();
							try {
								return await options.control!(connectionId, frame, controller.signal);
							} finally {
								controllers.delete(controller);
								if (controllers.size === 0) this.#btwControllers.delete(connectionId);
							}
						},
					}
				: {}),
			connectionCapabilities: this.#connectionCapabilitiesProvider,
			sessionId: options.transport.sessionId,
			stateRoot: options.transport.stateRoot,
			token: options.transport.token,
			...(options.transport.directedFrameCeilingBytes === undefined
				? {}
				: { directedFrameCeilingBytes: options.transport.directedFrameCeilingBytes }),
			sendFrame: (connectionId, frame) => {
				const result = options.transport.sendFrame(connectionId, frame);
				if (result instanceof Promise) return result.then(outcome => outcome ?? "written");
				return result ?? "written";
			},
			onFrame: handler =>
				options.transport.onFrame((connectionId, frame) => {
					this.#connectionIds.add(connectionId);
					if (frame.type === PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE && frame.connectionId === connectionId) {
						this.#providerAttestedConnections.add(connectionId);
						this.#legacyRoleResolvedConnections.delete(connectionId);
					} else if (frame.type !== "hello" && !this.#providerAttestedConnections.has(connectionId)) {
						this.#legacyRoleResolvedConnections.add(connectionId);
					}
					if (
						!options.connectionCapabilities &&
						frame.type === "event_replay" &&
						isStringArray(frame.capabilities)
					) {
						this.#connectionCapabilities.set(
							connectionId,
							new Set([...(this.#connectionCapabilities.get(connectionId) ?? []), ...frame.capabilities]),
						);
						this.#notifyConnectionStateChanged();
					}
					handler(connectionId, frame);
				}),
		});
		this.#connectionDisposer = options.transport.onConnectionClose?.(connectionId => {
			this.#connectionIds.delete(connectionId);
			this.#connectionCapabilities.delete(connectionId);
			this.#providerAttestedConnections.delete(connectionId);
			this.#legacyRoleResolvedConnections.delete(connectionId);
			for (const controller of this.#btwControllers.get(connectionId) ?? []) controller.abort();
			options.onDisconnected?.(connectionId);
			this.host.handleDisconnect(connectionId);
			this.#notifyConnectionStateChanged();
		});
		this.#capabilitiesDisposer = options.transport.onNegotiatedCapabilities?.((connectionId, negotiated) => {
			if (options.connectionCapabilities && this.#connectionCapabilitiesProvider(connectionId) === undefined) return;
			this.#connectionIds.add(connectionId);
			this.#connectionCapabilities.set(
				connectionId,
				new Set([...(this.#connectionCapabilities.get(connectionId) ?? []), ...negotiated]),
			);
			this.#notifyConnectionStateChanged();
		});
		this.#malformedDisposer = options.transport.onMalformedFrame?.((connectionId, message) => {
			this.host.handleMalformedFrame(connectionId, message);
		});
	}

	get started(): boolean {
		return this.host.started;
	}

	get generation(): number {
		return this.host.generation;
	}

	getProviderDefinitions(capability: string): unknown | undefined {
		return this.host.getProviderDefinitions(capability);
	}

	/** Persist the host's current observable activity for broker/session-list consumers. */
	async reportActivity(state: "active" | "idle", at = Date.now()): Promise<void> {
		await this.host.reportActivity(state, at);
	}

	emitEvent(frame: SdkFrame): void {
		const eventInput =
			typeof frame.kind === "string"
				? frame
				: { kind: typeof frame.type === "string" ? frame.type : "event", payload: frame };
		const event = this.host.emitEvent(eventInput);
		const kind = String(event.kind);
		const connectionEventBlocked = this.#connectionEventBlocked;
		if (connectionEventBlocked === undefined || this.#connectionEventFenceActive?.() === false) {
			this.transport.broadcastFrame?.(event);
			return;
		}
		// Live delivery and replay must share the same per-connection fence: a
		// blocked notification adapter -- and any authenticated socket the host
		// has not positively classified yet -- must not receive this frame through
		// the transport-wide broadcast while ordinary SDK clients continue to.
		const recipients = [...this.#connectionIds].filter(
			connectionId =>
				connectionEventBlocked(connectionId, kind) !== true &&
				canDeliverSdkEvent(kind, this.#connectionCapabilitiesProvider(connectionId)),
		);
		this.sendFrameToConnections(recipients, event);
	}

	/**
	 * Deliver a frame to specific connections without recording it.
	 *
	 * Deliberately not `emitEvent`: that assigns a ring position and broadcasts to
	 * every authenticated socket. Streamed turn content is high-frequency and
	 * unbounded in size, so a count-bounded ring would evict the lifecycle events
	 * clients depend on -- including the `agent_end` that settles their prompt --
	 * and broadcasting would hand every subscriber a stream only the submitter
	 * asked for. Delivery failure is ignored: a disconnected consumer must never
	 * disturb the turn producing the content.
	 */
	sendFrameTo(connectionId: string, frame: SdkFrame): void {
		if (this.#connectionEventBlocked?.(connectionId, sdkFrameKind(frame)) === true) return;
		try {
			const result = this.transport.sendFrame(connectionId, frame);
			if (result instanceof Promise) result.catch(() => undefined);
		} catch {
			// A dead connection is reaped by the transport's own close handling.
		}
	}

	/** Whether a connection negotiated a specific capability. */
	hasConnectionCapability(connectionId: string, capability: string): boolean {
		return this.#connectionCapabilitiesProvider(connectionId)?.has(capability) === true;
	}

	/** Snapshot negotiated capabilities for one connection, if still live. */
	connectionCapabilities(connectionId: string): ReadonlySet<string> | undefined {
		return this.#connectionCapabilitiesProvider(connectionId);
	}

	/**
	 * Resolve the opt-out delivery role. Explicit notification markers and
	 * provider-attested legacy adapters are blocked; an unmarked legacy
	 * observer+turn-stream connection stays conservatively blocked only until
	 * its first non-hello frame identifies a subsession router or ordinary SDK
	 * client.
	 */
	connectionHasNotificationAdapterRole(connectionId: string): boolean {
		if (this.#providerAttestedConnections.has(connectionId)) return true;
		const capabilities = this.#connectionCapabilitiesProvider(connectionId);
		if (isNotificationAdapterCapabilities(capabilities)) return true;
		return (
			isAmbiguousLegacyNotificationAdapterCapabilities(capabilities) &&
			!this.#legacyRoleResolvedConnections.has(connectionId)
		);
	}

	/** Snapshot connections that negotiated every capability in the requirement set. */
	connectionIdsWithCapabilities(required: readonly string[], kind?: string): string[] {
		return [...this.#connectionIds].flatMap(connectionId => {
			const capabilities = this.#connectionCapabilitiesProvider(connectionId);
			if (capabilities === undefined || !required.every(capability => capabilities.has(capability))) return [];
			if (kind !== undefined && this.#connectionEventBlocked?.(connectionId, kind) === true) return [];
			return [connectionId];
		});
	}

	/** Deliver a non-replayable frame to specific connections, serializing once across 2+ recipients. */
	sendFrameToConnections(recipients: readonly string[], frame: SdkFrame): void {
		if (recipients.length < 2 || !this.transport.sendSerializedFrame) {
			for (const connectionId of recipients) this.sendFrameTo(connectionId, frame);
			return;
		}
		let serialized: string;
		try {
			serialized = JSON.stringify(frame);
		} catch {
			// Same contract as sendFrameTo: delivery failure never disturbs the turn.
			return;
		}
		const kind = sdkFrameKind(frame);
		for (const connectionId of recipients) {
			if (this.#connectionEventBlocked?.(connectionId, kind) === true) continue;
			try {
				this.transport.sendSerializedFrame(connectionId, serialized);
			} catch {
				// A dead connection is reaped by the transport's own close handling.
			}
		}
	}

	/** Deliver a non-replayable frame to connections with an explicit capability intersection. */
	sendFrameToCapabilities(
		required: readonly string[],
		frame: SdkFrame,
		excluding: ReadonlySet<string> = new Set(),
	): void {
		const recipients = this.connectionIdsWithCapabilities(required, sdkFrameKind(frame)).filter(
			connectionId => !excluding.has(connectionId),
		);
		this.sendFrameToConnections(recipients, frame);
	}

	publish(frame: SdkFrame): void {
		this.emitEvent(frame);
	}

	async startHost(): Promise<"started" | "already"> {
		try {
			return await this.host.start();
		} catch (error) {
			await this.#cleanupFailedParentStartup(error);
			throw error;
		}
	}

	async #cleanupFailedParentStartup(error: unknown): Promise<void> {
		try {
			await this.#closeParent?.();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "SDK parent startup cleanup failed.");
		}
	}

	async startTransport(): Promise<{ url: string }> {
		if (this.#transportStarted) throw new Error("SDK transport is already started.");
		if (this.#transportStartPromise) return await this.#transportStartPromise;
		const startPromise = (async () => {
			try {
				const endpoint = await this.transport.start(this.host.supportsIdleRelease);
				this.#transportStarted = true;
				return endpoint;
			} catch (error) {
				this.#transportStarted = false;
				try {
					await this.transport.stop();
				} catch (cleanupError) {
					throw new AggregateError([error, cleanupError], "SDK transport startup failed and cleanup failed.");
				}
				throw error;
			}
		})();
		this.#transportStartPromise = startPromise;
		try {
			return await startPromise;
		} catch (error) {
			await this.#cleanupFailedParentStartup(error);
			throw error;
		} finally {
			if (this.#transportStartPromise === startPromise) this.#transportStartPromise = undefined;
		}
	}

	async start(): Promise<{ url: string }> {
		await this.startHost();
		try {
			return await this.startTransport();
		} catch (error) {
			let hostError: unknown;
			try {
				await this.host.stop();
			} catch (cleanupError) {
				hostError = cleanupError;
			}
			await this.host.reverse.dispose();
			this.#transportStarted = false;
			if (hostError !== undefined)
				throw new AggregateError([error, hostError], "SDK runtime startup cleanup failed.");
			throw error;
		}
	}

	/** Fence new BTW work and cancel existing questions without touching durable turns. */
	abortBtwQuestions(): void {
		this.#btwStopping = true;
		for (const controllers of this.#btwControllers.values()) {
			for (const controller of controllers) controller.abort();
		}
	}

	async stop(options: { allowLockContention?: boolean; unregisterReason?: "detached_idle" } = {}): Promise<void> {
		// Revoke synchronously, but never skip endpoint teardown on a child cleanup failure.
		const parentCleanup = this.#closeParent?.().then(
			() => undefined,
			(error: unknown) => ({ error }),
		);
		this.abortBtwQuestions();
		this.#connectionDisposer?.();
		this.#capabilitiesDisposer?.();
		this.#malformedDisposer?.();
		let hostError: unknown;
		try {
			await this.host.stop(options);
		} catch (error) {
			hostError = error;
		} finally {
			await this.host.reverse.dispose();
		}
		this.#transportStarted = false;
		let transportError: unknown;
		try {
			await this.transport.stop();
		} catch (error) {
			transportError = error;
		}
		const parentFailure = await parentCleanup;
		const failures: unknown[] = [hostError, transportError].filter(error => error !== undefined);
		if (parentFailure) failures.push(parentFailure.error);
		if (failures.length > 1) throw new AggregateError(failures, "SDK runtime shutdown failed.");
		if (failures.length) throw failures[0];
	}

	/**
	 * Returns whether any connected client has the gate-responder capability,
	 * indicating that workflow gates (autoresearch asks, ralplan approvals) can be answered.
	 * Passive clients that only poll query endpoints do not negotiate this capability.
	 */
	hasRemoteGateAnswerChannel(): boolean {
		return [...this.#connectionIds].some(
			connectionId => this.#connectionCapabilitiesProvider(connectionId)?.has(GATE_RESPONDER_CAPABILITY) === true,
		);
	}

	hasExecutionApprovalAnswerChannel(): boolean {
		return [...this.#connectionIds].some(
			connectionId =>
				this.#connectionCapabilitiesProvider(connectionId)?.has(EXECUTION_APPROVAL_RESPONDER_CAPABILITY) === true,
		);
	}

	/**
	 * Register a listener that is called immediately and whenever the set of connected clients or their
	 * capabilities changes. This allows callers to monitor whether a gate-answer channel
	 * becomes available or unavailable.
	 */
	onConnectionStateChanged(listener: () => void): () => void {
		this.#connectionStateListeners.add(listener);
		try {
			listener();
		} catch (error) {
			logger.warn("Connection state listener threw", { error });
		}
		return () => this.#connectionStateListeners.delete(listener);
	}

	#notifyConnectionStateChanged(): void {
		for (const listener of this.#connectionStateListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Connection state listener threw", { error });
			}
		}
	}

	async registerWithBroker(writer: BrokerIndexWriter): Promise<void> {
		await this.host.registerWithBroker(writer);
	}
}

/** Narrow extension-facing factory for the SDK-only session path. */
export interface CreateSdkSessionRuntimeOptions {
	/** Authoritative broker state root for this session's endpoint lifecycle. */
	agentDir: string;
	/** Temporary session intent retained on every broker registration. */
	ephemeral?: boolean;
	/** Session opted out of managed notification delivery; notification daemons skip attachment. */
	notificationsOptOut?: boolean;
	/** Lifecycle-owned sessions require broker publication before they become usable. */
	brokerRegistrationRequired?: boolean;
	/** Trusted broker-issued lifecycle marker bound to lifecycle host index events. */
	lifecycleRequestId?: string;
	/** Startup surface that owns host-level permission and lifecycle authority. */
	primaryControlSurface?: "cli" | "sdk";
	/** Called after each host broker registration, for every session this runtime hosts across switches. */
	onBrokerRegistered?: (sessionId: string, endpointGeneration: number) => void;
	onRuntimeReady?: (sessionId: string, isActive: () => boolean) => void;
	createTransport(input: {
		sessionId: string;
		stateRoot: string;
		token: string;
	}): SessionSdkTransport | Promise<SessionSdkTransport>;
	/** Session settings; enables `config.patch` application on this runtime. */
	settings?: Settings;
	/** Callback for diagnostics and lifecycle request observation. */
	onSdkRequest?: SessionSdkHostOptions["onRequest"];
	/** Mutable shadow of patched config values merged into query readback. */
	configOverrides?: Map<string, unknown>;
	/** In-memory master capability for private broker verification only. */
	masterCapability?: string;
	/** Trusted bootstrap enrollment; never exposed through ExtensionContext. */
	parentCapabilityVerify?: SessionSdkHostOptions["parentCapabilityVerify"];
	inheritedContext?: SessionSdkHostOptions["inheritedContext"];
	abortInheritedSeed?: SessionSdkHostOptions["abortInheritedSeed"];
	/** Opaque direct-role epoch this effective host may adopt. */
	masterAttestationEpoch?: string;
	/** Stable master lineage identity retained across session switches/branches. */
	masterOwnerSessionId?: string;
	/** Private session-owned terminal-abort capabilities; never exposed on ExtensionContext. */
	terminalAbortSeams?: SdkOnlyTerminalAbortSeams;
	/**
	 * Private session-owned ephemeral side-question runner (`/btw`); never exposed
	 * on ExtensionContext. Absent on hosts that cannot serve one, in which case
	 * `btw.ask` reports `unavailable` instead of admitting turn work.
	 */
	askEphemeralQuestion?: EphemeralQuestionRunner;
	/** Callback when a frame is admitted to the runtime (test harness). */
	onFrameAdmitted?: () => void;
	/** Timer seams for deterministic broker-recovery lifecycle tests. */
	setIntervalImpl?: typeof setInterval;
	clearIntervalImpl?: typeof clearInterval;
	/** Test-only broker ensure seam; production always uses the owner-fenced helper. */
	ensureBrokerImpl?: typeof ensureBroker;
	/** Test-only observation of a genuinely timed-out lifecycle drain. */
	onLifecycleDrainTimeoutForTests?: () => void;
	/** Test-only observation of bounded failure-diagnostic deduplication state. */
	onFailureDiagnosticKeyCountForTests?: (count: number) => void;
	/** Test-only observation after a resolved invocation completion is reconciled. */
	onInvocationCompletionReconciledForTests?: (kind: InvocationKind, correlation: InvocationCorrelation) => void;
	/** Test hook: provides a function to inject a controlled clock for broker recovery backoff assertions. */
	setRecoveryBackoffClockForTest?: (inject: (clock: { now(): number }) => void) => void;
	/** Test hook: inject mock runtime image identity and replacement detection for broker recovery tests. */
	setRuntimeImageIdentityForTest?: (
		register: (
			captureFn: () => Awaited<ReturnType<typeof captureRuntimeImageIdentity>> | undefined,
			isReplacedFn: () => Promise<boolean>,
		) => void,
	) => void;
}

function unavailable(operation: string): () => never {
	return () => {
		throw Object.assign(new Error(`${operation} is unavailable without an installed session seam.`), {
			code: "unavailable",
		});
	};
}

export interface InvocationCorrelation {
	commandId: string;
	turnId: string;
}

type AcceptedQueueDisposition = "preflight" | "queued" | "consumed" | "promoted" | "removed" | "teardown";

interface AcceptedQueueCancellationResult {
	removed: boolean;
	consumed: boolean;
	unconfirmed: boolean;
}

interface AcceptedQueueCancellation {
	correlation: InvocationCorrelation;
	connectionId: string | undefined;
	controller: AbortController;
	accepted: boolean;
	queueCandidate: boolean;
	disposition: AcceptedQueueDisposition;
	dispositionPromise: Promise<AcceptedQueueDisposition>;
	resolveDisposition: (disposition: AcceptedQueueDisposition) => void;
	ExecutionStarted: boolean;
	removalTerminalization?: Promise<boolean>;
	removalFailure?: unknown;
}

function retireAcceptedQueueCancellation(
	cancellations: Map<string, AcceptedQueueCancellation>,
	correlation: InvocationCorrelation,
	durableTerminalConfirmed = false,
): void {
	const key = `${correlation.commandId}:${correlation.turnId}`;
	const cancellation = cancellations.get(key);
	if (!cancellation) return;
	if (!cancellation.controller.signal.aborted) cancellation.controller.abort();
	if (!durableTerminalConfirmed && cancellation.disposition === "removed" && cancellation.removalTerminalization) {
		void cancellation.removalTerminalization.then(published => {
			if (published && cancellations.get(key) === cancellation) cancellations.delete(key);
		});
		return;
	}
	if (cancellations.get(key) === cancellation) cancellations.delete(key);
	if (cancellation.disposition === "queued") {
		cancellation.disposition = "teardown";
		cancellation.resolveDisposition("teardown");
	}
}

export type InvocationKind = "prompt" | "skill" | "steer";
type InvocationStatus = "accepted" | "in_flight" | "terminal_ok" | "failed" | "uncertain";
type InvocationOutcome = SdkPromptTerminalOutcome;
type InvocationOutcomeInput = {
	kind: string;
	reason?: unknown;
	code?: unknown;
	message?: unknown;
	provenance?: unknown;
};
const EMPTY_PROMPT_FAILURE = { code: "prompt_failed", message: "Prompt submission failed." } as const;

/**
 * Durable reconciliation accepts only the bounded outcome vocabulary from
 * reconciliation-store.ts. Provider diagnostics keep their specific safe code
 * in `error`, while the durable outcome is normalized to the public failure
 * classifier so a failed terminal can never be quarantined on reload.
 */
function canonicalFailedOutcome(
	failure?: {
		code?: unknown;
		message?: unknown;
		category?: unknown;
		providerCode?: unknown;
		providerDiagnostic?: unknown;
		admitted?: unknown;
		localRefusal?: unknown;
	},
	provenance: "agent_failed" | "deadline" = "agent_failed",
	evidence: PromptFailureEvidence = {},
	providerCode?: string,
	providerDiagnostic?: unknown,
): InvocationOutcome {
	const deadline = provenance === "deadline" || failure?.code === "prompt_deadline_exceeded";
	const known = typeof failure?.code === "string" ? failure.code : undefined;
	const explicit = providerCode ?? (typeof failure?.providerCode === "string" ? failure.providerCode : undefined);
	const outcome = failedPromptOutcome({
		code: deadline ? "prompt_deadline_exceeded" : "prompt_failed",
		provenance: deadline ? "deadline" : "agent_failed",
		...(explicit !== undefined
			? { providerCode: explicit }
			: known !== undefined && known !== "prompt_failed" && known !== "prompt_deadline_exceeded"
				? { providerCode: known }
				: {}),
		localRefusal: hasLocalRefusalEvidence(failure),
		evidence,
		...providerDiagnosticField(providerDiagnostic ?? failure?.providerDiagnostic),
	});
	return failure?.admitted === false ? { ...outcome, admitted: false } : outcome;
}

function canonicalTerminalOutcome(
	outcome: unknown,
	failure?: { code?: unknown; message?: unknown; providerCode?: unknown },
	evidence: PromptFailureEvidence = {},
): InvocationOutcome | undefined {
	if (outcome && typeof outcome === "object") {
		const candidate = outcome as {
			kind?: unknown;
			reason?: unknown;
			provenance?: unknown;
			code?: unknown;
			providerCode?: unknown;
		};
		if (candidate.kind === "stopped") {
			if (candidate.reason === "cancelled" && candidate.provenance === "client_cancel")
				return { kind: "stopped", reason: "cancelled", provenance: "client_cancel" };
			if (candidate.reason === "end_turn" && candidate.provenance === "agent")
				return { kind: "stopped", reason: "end_turn", provenance: "agent" };
			return undefined;
		}
		if (candidate.kind === "failed")
			return canonicalFailedOutcome(
				{
					code: candidate.code,
					message: (outcome as { message?: unknown }).message,
					category: (outcome as { category?: unknown }).category,
					localRefusal: (outcome as { localRefusal?: unknown }).localRefusal,
				},
				candidate.provenance === "deadline" ? "deadline" : "agent_failed",
				evidence,
				typeof candidate.providerCode === "string" ? candidate.providerCode : undefined,
				(outcome as { providerDiagnostic?: unknown }).providerDiagnostic,
			);
	}
	if (failure !== undefined) return canonicalFailedOutcome(failure, "agent_failed", evidence);
	return undefined;
}
interface InvocationRecord extends InvocationCorrelation {
	kind: InvocationKind;
	revision: number;
	clientRef?: string;
	status: InvocationStatus;
	acceptedAt: number;
	deadlineRecoveryPending?: boolean;
	startedAt?: number;
	terminalAt?: number;
	error?: { code: string; message: string; admitted?: false };
	content?: TurnResultContent;
	receiptState?: Exclude<ReceiptState, "absent">;
	outcome?: unknown;
	/** Adapter-classified failure family recorded before the terminal boundary. */
	providerDiagnostic?: ProviderDiagnostic;
}
export interface InvocationReconciliation {
	readyForIdleRelease(): Promise<boolean>;
	/** Shared v2 reconciliation owner; present for durable terminal admission. */
	readonly store?: SdkOnlyReconciliationStore;
	/**
	 * Reserves the clientRef. The generated `correlation` stays observable through
	 * `turn.result` as `admitted` until the submission is accepted or released.
	 */
	admit(kind: InvocationKind, clientRef?: string, correlation?: InvocationCorrelation): void;
	/** Releases an unaccepted admission; a `rejection` is reported by `turn.result` as a definite failure. */
	release(kind: InvocationKind, clientRef?: string, rejection?: { cause: unknown }): void;
	noteAccepted(kind: InvocationKind, correlation: InvocationCorrelation, clientRef?: string): Promise<void>;
	noteTransition(
		kind: InvocationKind,
		correlation: InvocationCorrelation | undefined,
		frame:
			| {
					type: "agent_start" | "agent_end";
					content?: TurnResultContent;
					hasActivity?: boolean;
					outcome?: InvocationOutcome;
			  }
			| { type: "agent_failed"; error: unknown; content?: TurnResultContent; hasActivity?: boolean },
	): Promise<void>;
	lookup(kind: InvocationKind, selector: { commandId?: string; turnId?: string; clientRef?: string }): unknown;
	lookupResult(kind: InvocationKind, selector: { commandId?: string; turnId?: string; clientRef?: string }): unknown;
	listDeadlineRecoveryPendingPrompts(): Array<{
		correlation: InvocationCorrelation;
		acceptedAt: number;
		deadlineMaxAt?: number;
		pendingOutcome?: InvocationOutcome;
	}>;
	hydrate(): Promise<void>;
	stagePendingTerminalOutcome(
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		outcome: InvocationOutcomeInput,
		keepDeadlineRecoveryPending?: boolean,
		deadlineMaxAt?: number,
	): Promise<InvocationOutcome | undefined>;
	claimPendingOutcome(
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		outcome: InvocationOutcomeInput,
		deadlineMaxAt?: number,
	): Promise<InvocationOutcome>;
	// Positional compatibility (exact-head review P1): the 4th argument is either
	// the generation-fence isCurrent callback or the legacy recordError object;
	// both shapes are normalized in the implementation so a legacy object can
	// never be invoked as a function.
	finalizeOutcome(
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		outcome?: InvocationOutcomeInput,
		arg4?: (() => boolean) | { code: string; message: string },
		// Terminal evidence accepted by finalizeOutcome (exact-head review P1/P2):
		// when an explicit outcome is absent, a content-bearing, activity-bearing,
		// or explicitly stopped finalization is still a successful terminal; only a
		// genuinely empty, no-activity completion fails closed with the sanitized
		// empty-prompt failure. Mirrors the noteTransition evidence predicate.
		arg5?: unknown,
		arg6?: { content?: TurnResultContent; hasActivity?: boolean; outcomeKind?: string },
	): Promise<void>;
	markUncertain(
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		isCurrent?: () => boolean,
		deadlineMaxAt?: number,
	): Promise<void>;
}

/**
 * Durable rows are untrusted input at hydrate time: the new optional diagnostic
 * is re-validated and rebuilt on `outcome` and `pendingOutcome`, and dropped
 * when it fails. The legacy row itself — status, receipt, terminal time, error
 * — is never invalidated by a bad diagnostic.
 */
/**
 * A late diagnostic may only be credited to the failure it describes: either
 * the record has no primary classifier yet, or the incoming classifier is
 * exactly the recorded one.
 */
function diagnosticForSamePrimaryCode(record: { error?: { code: string } }, failure: { code: string }): boolean {
	return record.error === undefined || record.error.code === failure.code;
}

/**
 * A collected diagnostic belongs to ONE failure: it may only fill a hole in a
 * terminal whose primary matches the primary the record classified.
 */
function diagnosticBelongsToOutcome(record: { error?: { code: string } }, outcome: unknown): boolean {
	if (!outcome || typeof outcome !== "object") return false;
	const failed = outcome as { kind?: unknown; code?: unknown; providerCode?: unknown };
	if (failed.kind !== "failed") return false;
	const recordPrimary = record.error?.code;
	if (recordPrimary === undefined) return true;
	const outcomePrimary = typeof failed.providerCode === "string" ? failed.providerCode : failed.code;
	return recordPrimary === outcomePrimary;
}

/**
 * Additive late enrichment: fill a MISSING diagnostic on an already settled
 * failed outcome. An existing diagnostic is never replaced, and no other field
 * of the terminal is touched.
 */
function enrichOutcomeDiagnostic(outcome: unknown, diagnostic: unknown): unknown {
	if (!outcome || typeof outcome !== "object") return outcome;
	const failed = outcome as { kind?: unknown; providerDiagnostic?: unknown };
	if (failed.kind !== "failed" || failed.providerDiagnostic !== undefined) return outcome;
	const field = providerDiagnosticField(diagnostic);
	return field.providerDiagnostic === undefined ? outcome : { ...(outcome as object), ...field };
}

function canonicalizeHydratedDiagnostics(record: InvocationRecord): InvocationRecord {
	const canonical = { ...record };
	const rewrite = (value: unknown): SdkPromptTerminalOutcome | undefined => {
		if (!value || typeof value !== "object") return undefined;
		const outcome = value as SdkPromptTerminalOutcome;
		if (outcome.kind !== "failed") return outcome;
		// Remove first, then re-add only a validated canonical snapshot, so a
		// rejected value can never survive by being spread over with nothing.
		const next = { ...outcome };
		delete next.providerDiagnostic;
		const field = providerDiagnosticField((outcome as { providerDiagnostic?: unknown }).providerDiagnostic);
		if (field.providerDiagnostic !== undefined) next.providerDiagnostic = field.providerDiagnostic;
		return next;
	};
	if (canonical.outcome !== undefined) canonical.outcome = rewrite(canonical.outcome);
	const pending = (canonical as { pendingOutcome?: unknown }).pendingOutcome;
	if (pending !== undefined) (canonical as { pendingOutcome?: unknown }).pendingOutcome = rewrite(pending);
	const recordDiagnostic = providerDiagnosticField(canonical.providerDiagnostic);
	if (recordDiagnostic.providerDiagnostic === undefined) delete canonical.providerDiagnostic;
	else canonical.providerDiagnostic = recordDiagnostic.providerDiagnostic;
	return canonical;
}

export interface PersistenceInstrumentationEvent {
	at: number;
	phase: "enqueued" | "started" | "completed" | "failed";
	operation?: string;
	substep?: string;
	error?: string;
	/** Detailed information about lock acquisition, promise identity, db state, etc. */
	detail?: string;
	/** Time spent waiting (ms) before the operation started. */
	waitMs?: number;
}

export function createInvocationReconciliation(
	options: {
		stateRoot?: string;
		sessionId?: string;
		store?: SdkOnlyReconciliationStore;
		onDeadlineRecoveryCheckpointForTests?: (checkpoint: SdkOnlyDeadlineRecoveryCheckpoint) => void;
		onPersistenceInstrumentationForTests?: (event: PersistenceInstrumentationEvent) => void;
	} = {},
): InvocationReconciliation {
	const ACTIVE_CAPACITY = 256;
	const TERMINAL_CAPACITY = 512;
	const PENDING_TERMINAL_OUTCOME_RETRIES = 3;
	const PENDING_TERMINAL_OUTCOME_RETRY_DELAY_MS = 25;
	const records = new Map<string, InvocationRecord>();
	const reservations = new Map<string, InvocationKind>();
	const admissions = new PreflightAdmissionLedger();
	const reservationCounts = new Map<InvocationKind, number>([
		["prompt", 0],
		["skill", 0],
		["steer", 0],
	]);
	const key = (kind: InvocationKind, correlation: InvocationCorrelation) =>
		`${kind}:${correlation.commandId}:${correlation.turnId}`;
	const ref = (kind: InvocationKind, clientRef: string) => `${kind}\\0${clientRef}`;
	if (options.sessionId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.sessionId))
		throw Object.assign(new Error("Unsafe SDK reconciliation session id."), { code: "invalid_input" });
	const store = options.store;
	// Legacy fs-backed path retained for callers that pass stateRoot/sessionId
	// without a store (origin/dev behavior); the store path is authoritative
	// when present (shared v2 reconciliation owner).
	const reconciliationFile =
		options.stateRoot && options.sessionId && !store
			? path.join(options.stateRoot, ".sdk-reconciliation", `${options.sessionId}.json`)
			: undefined;
	let persistenceChain: Promise<void> = Promise.resolve();
	let persistenceFailed = false;
	let mutationRevision = 0;
	const pendingFinalizations = new Map<
		string,
		{
			finalizedRecord: InvocationRecord;
			commit: PromiseWithResolvers<void>;
			upgrades: Set<PromiseWithResolvers<void>>;
			errors: unknown[];
		}
	>();
	const pendingTerminalVisibility = new Map<string, { visibleRecord: InvocationRecord; writes: number }>();
	const recordDeadlineRecoveryCheckpoint = (
		stage: SdkOnlyDeadlineRecoveryCheckpoint["stage"],
		correlation: InvocationCorrelation,
		details: Omit<SdkOnlyDeadlineRecoveryCheckpoint, "at" | "correlation" | "stage"> = {},
	): void => {
		try {
			options.onDeadlineRecoveryCheckpointForTests?.({ at: Date.now(), stage, correlation, ...details });
		} catch {
			// A test observer must never participate in durable reconciliation.
		}
	};
	const retainPendingTerminalVisibility = (recordKey: string, visibleRecord: InvocationRecord): (() => void) => {
		const existing = pendingTerminalVisibility.get(recordKey);
		if (existing) existing.writes += 1;
		else pendingTerminalVisibility.set(recordKey, { visibleRecord: { ...visibleRecord }, writes: 1 });
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const pending = pendingTerminalVisibility.get(recordKey);
			if (!pending) return;
			pending.writes -= 1;
			if (pending.writes === 0) pendingTerminalVisibility.delete(recordKey);
		};
	};
	const persist = async (): Promise<void> => {
		const run = async (): Promise<void> => {
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "enqueued" });
			} catch {
				// A test observer must never participate in durable reconciliation.
			}
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "started" });
			} catch {
				// Ignore observer errors.
			}
			// Construct the candidate only when this serialized write starts. A
			// pre-await full snapshot lets a later agent_start/agent_end transition
			// be overwritten on disk by an older queued write even though the live
			// map has already converged.
			const snapshot = [...records.values()].map(record => ({ ...record }));
			if (store) {
				const promiseId = `transact-${crypto.randomUUID().slice(0, 8)}`;
				const lockWaitStart = Date.now();
				try {
					options.onPersistenceInstrumentationForTests?.({
						at: lockWaitStart,
						phase: "started",
						operation: "store.transact",
						detail: `promise=${promiseId} awaiting-lock`,
					});
				} catch {}
				const lockAcquiredTime = Date.now();
				try {
					await store.transact(current => [
						...current.filter(record => record.kind !== "prompt" && record.kind !== "skill"),
						...snapshot.map(record => ({ ...record })),
					]);
				} catch (error) {
					try {
						options.onPersistenceInstrumentationForTests?.({
							at: Date.now(),
							phase: "failed",
							operation: "store.transact",
							detail: `promise=${promiseId} lock-wait=${Date.now() - lockWaitStart}ms`,
							error: error instanceof Error ? error.message : String(error),
						});
					} catch {}
					throw error;
				}
				try {
					options.onPersistenceInstrumentationForTests?.({
						at: Date.now(),
						phase: "completed",
						operation: "store.transact",
						detail: `promise=${promiseId} lock-acquire=${lockAcquiredTime - lockWaitStart}ms`,
					});
				} catch {}
				return;
			}
			if (!reconciliationFile) return;
			const directory = path.dirname(reconciliationFile);
			const temporary = `${reconciliationFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "started", substep: "mkdir" });
			} catch {}
			await fs.mkdir(directory, { recursive: true, mode: 0o700 });
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "completed", substep: "mkdir" });
			} catch {}
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "started", substep: "writeFile" });
			} catch {}
			await fs.writeFile(
				temporary,
				JSON.stringify({ version: 1, sessionId: options.sessionId, records: [...snapshot] }),
				{ encoding: "utf8", mode: 0o600 },
			);
			try {
				options.onPersistenceInstrumentationForTests?.({
					at: Date.now(),
					phase: "completed",
					substep: "writeFile",
				});
			} catch {}
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "started", substep: "chmod" });
			} catch {}
			await fs.chmod(temporary, 0o600);
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "completed", substep: "chmod" });
			} catch {}
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "started", substep: "rename" });
			} catch {}
			await fs.rename(temporary, reconciliationFile);
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "completed", substep: "rename" });
			} catch {}
		};
		const pending = persistenceChain.then(run, run);
		persistenceChain = pending.then(
			() => undefined,
			() => {
				persistenceFailed = true;
			},
		);
		try {
			await pending;
			try {
				options.onPersistenceInstrumentationForTests?.({ at: Date.now(), phase: "completed" });
			} catch {}
		} catch (error) {
			try {
				options.onPersistenceInstrumentationForTests?.({
					at: Date.now(),
					phase: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
			} catch {}
			throw error;
		}
	};
	// Retention contract (#4547): terminal records are never age-evicted; only
	// the per-kind oldest-terminal-first capacity trim removes them, so a
	// fire-and-wake consumer can still query the canonical terminal outcome
	// until capacity eviction honestly reports `unknown`.
	const cleanup = (): void => {
		for (const kind of ["prompt", "skill"] as const) {
			const terminal = [...records.entries()]
				.filter(
					([recordKey, record]) =>
						record.kind === kind && record.terminalAt !== undefined && !pendingTerminalVisibility.has(recordKey),
				)
				.sort(([, left], [, right]) => (left.terminalAt as number) - (right.terminalAt as number));
			for (const [recordKey] of terminal.slice(0, Math.max(0, terminal.length - TERMINAL_CAPACITY)))
				records.delete(recordKey);
		}
	};
	const find = (kind: InvocationKind, selector: { commandId?: string; turnId?: string; clientRef?: string }) => {
		cleanup();
		if (selector.clientRef !== undefined) {
			const reserved = reservations.get(ref(kind, selector.clientRef));
			if (reserved) return undefined;
			return [...records.values()].find(record => record.kind === kind && record.clientRef === selector.clientRef);
		}
		if (selector.commandId === undefined || selector.turnId === undefined) return undefined;
		return records.get(key(kind, { commandId: selector.commandId, turnId: selector.turnId }));
	};
	const hydrate = async (): Promise<void> => {
		if (store) {
			const loaded = (await store.load()) as SdkOnlyInvocationRecord[];
			for (const candidate of loaded) {
				if (candidate.kind !== "prompt" && candidate.kind !== "skill") continue;
				if (!candidate.commandId || !candidate.turnId || typeof candidate.acceptedAt !== "number") continue;
				const kind = candidate.kind as InvocationKind;
				const persistedRevision = (candidate as SdkOnlyInvocationRecord & { revision?: unknown }).revision;
				const record: InvocationRecord = {
					...candidate,
					kind,
					revision: typeof persistedRevision === "number" ? persistedRevision : ++mutationRevision,
				} as InvocationRecord;
				mutationRevision = Math.max(mutationRevision, record.revision);
				// Never re-hydrate a failure reason that could contain provider secrets
				// into a fresh process (origin/dev sanitization preserved). Sanitize an
				// in-flight diagnostic too so a legacy promoted `model_unavailable`
				// primary never survives recovery as the reserved local token.
				if (record.error !== undefined) record.error = sanitizePromptFailureRecord(record.error);
				records.set(key(kind, candidate), canonicalizeHydratedDiagnostics(record));
			}
			cleanup();
			return;
		}
		if (!reconciliationFile) return;
		let raw: string;
		try {
			raw = await fs.readFile(reconciliationFile, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const parsed = JSON.parse(raw) as { version?: unknown; sessionId?: unknown; records?: unknown };
		if (parsed.version !== 1 || parsed.sessionId !== options.sessionId || !Array.isArray(parsed.records))
			throw new Error("Invalid SDK reconciliation store.");
		for (const candidate of parsed.records) {
			if (!candidate || typeof candidate !== "object") continue;
			const record = candidate as InvocationRecord;
			if (
				(record.kind === "prompt" || record.kind === "skill") &&
				typeof record.commandId === "string" &&
				typeof record.turnId === "string" &&
				typeof record.acceptedAt === "number" &&
				(record.status === "accepted" ||
					record.status === "in_flight" ||
					record.status === "terminal_ok" ||
					record.status === "failed")
			) {
				if (
					record.terminalAt === undefined &&
					(record.status === "accepted" || record.status === "in_flight") &&
					!(record as unknown as { deadlineRecoveryPending?: boolean }).deadlineRecoveryPending
				) {
					record.status = "failed";
					record.terminalAt = Date.now();
					record.error = { code: "process_restart", message: "Reconciliation incomplete after process restart." };
				}
				if (record.error !== undefined) record.error = sanitizePromptFailureRecord(record.error);
				record.revision = typeof record.revision === "number" ? record.revision : ++mutationRevision;
				mutationRevision = Math.max(mutationRevision, record.revision);
				records.set(key(record.kind, record), canonicalizeHydratedDiagnostics({ ...record }));
			}
		}
		cleanup();
	};
	return {
		store,
		async readyForIdleRelease() {
			const tail = persistenceChain;
			await tail;
			return (
				tail === persistenceChain &&
				!persistenceFailed &&
				pendingFinalizations.size === 0 &&
				pendingTerminalVisibility.size === 0 &&
				[...reservationCounts.values()].every(count => count === 0) &&
				[...records.values()].every(
					record =>
						record.terminalAt !== undefined &&
						(record.status === "terminal_ok" || record.status === "failed") &&
						!record.deadlineRecoveryPending,
				)
			);
		},
		admit(kind, clientRef, correlation) {
			cleanup();
			const active = [...records.values()].filter(
				record => record.kind === kind && record.terminalAt === undefined,
			).length;
			const reservedCount = reservationCounts.get(kind) ?? 0;
			if (active + reservedCount >= ACTIVE_CAPACITY)
				throw Object.assign(new Error("Too many active submissions; reconcile or await terminal state."), {
					code: "reconciliation_capacity",
				});
			if (clientRef !== undefined) {
				if (
					reservations.has(ref(kind, clientRef)) ||
					[...records.values()].some(record => record.kind === kind && record.clientRef === clientRef)
				)
					throw Object.assign(
						new Error("A submission with this clientRef is already retained; never reuse a clientRef for retry."),
						{ code: "client_ref_conflict" },
					);
				reservations.set(ref(kind, clientRef), kind);
				if (correlation && kind !== "steer") admissions.admitted(kind, clientRef, correlation);
			}
			reservationCounts.set(kind, reservedCount + 1);
		},
		release(kind, clientRef, rejection) {
			if (clientRef !== undefined) reservations.delete(ref(kind, clientRef));
			reservationCounts.set(kind, Math.max(0, (reservationCounts.get(kind) ?? 1) - 1));
			if (kind === "steer") return;
			if (rejection) admissions.rejected(kind, clientRef, rejection.cause);
			else admissions.accepted(kind, clientRef);
		},
		async noteAccepted(kind, correlation, clientRef) {
			const recordKey = key(kind, correlation);
			const acceptedRecord: InvocationRecord = {
				...correlation,
				kind,
				revision: ++mutationRevision,
				...(clientRef === undefined ? {} : { clientRef }),
				status: "accepted",
				acceptedAt: Date.now(),
			};
			records.set(recordKey, acceptedRecord);
			try {
				await persist();
			} catch (error) {
				// Admission is not accepted until its durable record publishes. Roll the
				// provisional in-memory row back so the caller's release() can discharge
				// the still-live reservation without leaving a conflicting clientRef.
				if (records.get(recordKey) === acceptedRecord) records.delete(recordKey);
				throw error;
			}
			if (clientRef !== undefined) reservations.delete(ref(kind, clientRef));
			reservationCounts.set(kind, Math.max(0, (reservationCounts.get(kind) ?? 1) - 1));
			if (kind !== "steer") admissions.accepted(kind, clientRef);
		},
		async noteTransition(kind, correlation, frame) {
			if (!correlation) return;
			const recordKey = key(kind, correlation);
			let record = records.get(recordKey);
			if (!record) return;
			const pending = pendingFinalizations.get(recordKey);
			const isPromptEnd = kind === "prompt" && frame.type === "agent_end";
			if (isPromptEnd)
				recordDeadlineRecoveryCheckpoint("note-transition-start", correlation, {
					recordStatus: record.status,
					recordRevision: record.revision,
					recordTerminalAt: record.terminalAt,
					pendingFinalization: pending?.finalizedRecord === record,
				});
			if (pending?.finalizedRecord === record) {
				if (isPromptEnd)
					recordDeadlineRecoveryCheckpoint("note-transition-awaiting-finalization", correlation, {
						recordStatus: record.status,
						recordRevision: record.revision,
						recordTerminalAt: record.terminalAt,
						pendingFinalization: true,
					});
				const upgrade = Promise.withResolvers<void>();
				pending.upgrades.add(upgrade);
				let upgradeError: unknown;
				try {
					try {
						await pending.commit.promise;
					} catch {
						// The deadline write failed; continue against the restored record
						// so a real lifecycle event is never swallowed.
					}
					const current = records.get(recordKey);
					if (isPromptEnd)
						recordDeadlineRecoveryCheckpoint("note-transition-finalization-ready", correlation, {
							recordStatus: current?.status,
							recordRevision: current?.revision,
							recordTerminalAt: current?.terminalAt,
							pendingFinalization: pendingFinalizations.get(recordKey) === pending,
						});
					const incomingOutcome = frame.type === "agent_end" ? canonicalTerminalOutcome(frame.outcome) : undefined;
					const providerFailure =
						current?.error !== undefined && current.error.code !== "prompt_deadline_exceeded";
					if (
						current !== undefined &&
						frame.type === "agent_end" &&
						incomingOutcome?.kind === "failed" &&
						incomingOutcome.provenance !== "deadline"
					) {
						const content = reduceTurnResultContent(current.content, frame.content);
						const failed = {
							...current,
							revision: ++mutationRevision,
							status: "failed" as const,
							outcome: incomingOutcome,
							error:
								current.error?.code !== "prompt_deadline_exceeded" && current.error !== undefined
									? current.error
									: { code: incomingOutcome.code, message: incomingOutcome.message },
							content,
							receiptState: reduceReceiptState(
								current.receiptState,
								reportableTurnResultContent(content) ? "present" : undefined,
							),
						};
						delete (failed as unknown as { pendingOutcome?: unknown }).pendingOutcome;
						delete (failed as unknown as { pendingReceiptState?: unknown }).pendingReceiptState;
						records.set(recordKey, failed);
						try {
							await persist();
						} catch (error) {
							if (records.get(recordKey) === failed) records.set(recordKey, current);
							throw error;
						}
						return;
					}
					if (
						frame.type === "agent_end" &&
						current === pending.finalizedRecord &&
						incomingOutcome?.kind !== "failed" &&
						!providerFailure &&
						(kind !== "prompt" ||
							incomingOutcome?.kind === "stopped" ||
							frame.hasActivity === true ||
							frame.content?.text.trim())
					) {
						// A real lifecycle end that arrived during deadline finalization is
						// stronger evidence than the synthetic deadline outcome. Upgrade the
						// durable terminal instead of treating it as a duplicate.
						const content = reduceTurnResultContent(current.content, frame.content);
						const upgraded = {
							...current,
							revision: ++mutationRevision,
							status: "terminal_ok" as const,
							content,
							...(incomingOutcome?.kind === "stopped" ? { outcome: incomingOutcome } : {}),
							receiptState: reduceReceiptState(
								current.receiptState,
								reportableTurnResultContent(content) ? "present" : undefined,
							),
						};
						// Drop the superseded synthetic deadline error so the surfaced payload is
						// not the contradictory {status: terminal_ok, error: prompt_deadline_exceeded}.
						delete (upgraded as Partial<InvocationRecord>).error;
						if (incomingOutcome?.kind !== "stopped") delete (upgraded as Partial<InvocationRecord>).outcome;
						records.set(recordKey, upgraded);
						try {
							await persist();
						} catch (error) {
							// Restore the durable deadline record identity so the lifecycle
							// caller retains ownership and retries instead of clearing the
							// lease after a contradictory in-memory success.
							if (records.get(recordKey) === upgraded) records.set(recordKey, current);
							upgradeError = error;
							pending.errors.push(error);
							throw error;
						}
						return;
					}
					record = current;
					if (!record) return;
				} finally {
					pending.upgrades.delete(upgrade);
					if (upgradeError === undefined) upgrade.resolve();
					else upgrade.reject(upgradeError);
				}
			}
			if (record.terminalAt !== undefined) {
				if (frame.type === "agent_end") {
					const incomingOutcome = canonicalTerminalOutcome(frame.outcome);
					if (incomingOutcome?.kind === "failed" && incomingOutcome.provenance !== "deadline") {
						const content = reduceTurnResultContent(record.content, frame.content);
						const failed = {
							...record,
							revision: ++mutationRevision,
							status: "failed" as const,
							outcome: incomingOutcome,
							error:
								record.error?.code !== "prompt_deadline_exceeded" && record.error !== undefined
									? record.error
									: { code: incomingOutcome.code, message: incomingOutcome.message },
							content,
							receiptState: reduceReceiptState(
								record.receiptState,
								reportableTurnResultContent(content) ? "present" : undefined,
							),
						};
						delete (failed as unknown as { pendingOutcome?: unknown }).pendingOutcome;
						delete (failed as unknown as { pendingReceiptState?: unknown }).pendingReceiptState;
						records.set(recordKey, failed);
						try {
							await persist();
						} catch (error) {
							if (records.get(recordKey) === failed) records.set(recordKey, record);
							throw error;
						}
						return;
					}
				}
				if (frame.type === "agent_failed" && record.error?.code === "prompt_deadline_exceeded") {
					const failure = sanitizePromptFailure(frame.error);
					const next = {
						...record,
						revision: ++mutationRevision,
						status: "failed" as const,
						error: failure,
						outcome: canonicalFailedOutcome(failure),
					};
					delete (next as unknown as { pendingOutcome?: unknown }).pendingOutcome;
					delete (next as unknown as { pendingReceiptState?: unknown }).pendingReceiptState;
					records.set(recordKey, next);
					try {
						await persist();
					} catch (error) {
						if (records.get(recordKey) === next) records.set(recordKey, record);
						throw error;
					}
					return;
				}
				if (frame.type === "agent_end" && record.error?.code !== "prompt_deadline_exceeded") {
					const content = reduceTurnResultContent(record.content, frame.content);
					const receiptState = reduceReceiptState(
						record.receiptState,
						reportableTurnResultContent(content) ? "present" : undefined,
					);
					let outcome = record.outcome;
					const incomingOutcome = canonicalTerminalOutcome(frame.outcome);
					if (outcome === undefined) {
						if (record.status === "failed" && record.error !== undefined)
							outcome = canonicalFailedOutcome(record.error);
						else if (record.status === "terminal_ok" && incomingOutcome?.kind === "stopped")
							outcome = incomingOutcome;
					}
					if (content !== record.content || receiptState !== record.receiptState || outcome !== record.outcome) {
						const enriched = {
							...record,
							revision: ++mutationRevision,
							content,
							receiptState,
							...(outcome === undefined ? {} : { outcome }),
						};
						records.set(recordKey, enriched);
						try {
							await persist();
						} catch (error) {
							if (records.get(recordKey) === enriched) records.set(recordKey, record);
							throw error;
						}
					}
					return;
				}
				if (
					frame.type === "agent_end" &&
					record.error?.code === "prompt_deadline_exceeded" &&
					canonicalTerminalOutcome(frame.outcome)?.kind !== "failed" &&
					(kind !== "prompt" ||
						canonicalTerminalOutcome(frame.outcome)?.kind === "stopped" ||
						frame.hasActivity === true ||
						frame.content?.text.trim())
				) {
					const content = reduceTurnResultContent(record.content, frame.content);
					const incomingOutcome = canonicalTerminalOutcome(frame.outcome);
					const upgraded = {
						...record,
						revision: ++mutationRevision,
						status: "terminal_ok" as const,
						content,
						...(incomingOutcome?.kind === "stopped" ? { outcome: incomingOutcome } : {}),
						receiptState: reduceReceiptState(
							record.receiptState,
							reportableTurnResultContent(content) ? "present" : undefined,
						),
					};
					// The synthetic deadline error is superseded evidence; terminal_ok must not
					// surface a deadline failure for a prompt that actually completed.
					delete (upgraded as Partial<InvocationRecord>).error;
					if (incomingOutcome?.kind !== "stopped") delete (upgraded as Partial<InvocationRecord>).outcome;
					records.set(recordKey, upgraded);
					try {
						await persist();
					} catch (error) {
						if (records.get(recordKey) === upgraded) records.set(recordKey, record);
						throw error;
					}
					return;
				}
				// Same late agent_failed enrichment as the kind-aware bus reconciler: a
				// failure reason may arrive on a different delivery path than the one that
				// claimed the terminal. Enrich the settled record instead of dropping it;
				// never resurrect (status/terminalAt untouched), and first reason wins.
				if (frame.type === "agent_failed") {
					const failure = sanitizePromptFailureRecord(frame.error);
					// Attribution first: a same-code late frame may fill a MISSING
					// diagnostic on the settled terminal without touching status,
					// terminalAt, receipt, owner or the primary classifier. A
					// different-code frame belongs to another failure and is ignored.
					const lateDiagnostic = diagnosticForSamePrimaryCode(record, failure)
						? failureProviderDiagnostic(frame.error)
						: undefined;
					const enrichedOutcome = enrichOutcomeDiagnostic(record.outcome, lateDiagnostic);
					if (enrichedOutcome !== record.outcome) {
						const settled: InvocationRecord = {
							...record,
							revision: ++mutationRevision,
							outcome: enrichedOutcome,
						};
						if (settled.providerDiagnostic === undefined && lateDiagnostic !== undefined)
							settled.providerDiagnostic = lateDiagnostic;
						records.set(recordKey, settled);
						try {
							await persist();
						} catch (error) {
							if (records.get(recordKey) === settled) records.set(recordKey, record);
							throw error;
						}
						record = settled;
					}
					if (
						record.error !== undefined &&
						!(record.error.code === "agent_failed" && failure.code !== "agent_failed")
					)
						return;
					const next = { ...record, revision: ++mutationRevision };
					logger.error("SDK invocation failed (late)", {
						kind,
						commandId: correlation.commandId,
						turnId: correlation.turnId,
						error: formatPromptFailureForLocalLog(frame.error),
					});
					next.error = failure;
					records.set(recordKey, next);
					try {
						await persist();
					} catch (error) {
						if (records.get(recordKey) === next) records.set(recordKey, record);
						throw error;
					}
				}
				return;
			}
			const next = { ...record, revision: ++mutationRevision };
			const preserveDeadlineRecovery =
				(frame.type === "agent_start" &&
					(frame as unknown as { preserveDeadlineRecovery?: boolean }).preserveDeadlineRecovery === true) ||
				(frame.type === "agent_failed" && record.deadlineRecoveryPending === true);
			if (!preserveDeadlineRecovery) {
				delete (next as unknown as { deadlineRecoveryPending?: boolean }).deadlineRecoveryPending;
				delete (next as unknown as { deadlineMaxAt?: number }).deadlineMaxAt;
			}
			if (frame.type === "agent_start") {
				next.status = "in_flight";
				next.startedAt = Date.now();
			} else if (frame.type === "agent_failed") {
				// Failure is diagnostic only; agent_end remains the terminal boundary.
				const failureForDiagnostic = sanitizePromptFailure(frame.error);
				const diagnostic = diagnosticForSamePrimaryCode(next, failureForDiagnostic)
					? failureProviderDiagnostic(frame.error)
					: undefined;
				if (next.providerDiagnostic === undefined && diagnostic !== undefined) next.providerDiagnostic = diagnostic;
				logger.error("SDK invocation failed", {
					kind,
					commandId: correlation.commandId,
					turnId: correlation.turnId,
					error: formatPromptFailureForLocalLog(frame.error),
				});
				const failure = sanitizePromptFailureRecord(frame.error);
				if (next.error === undefined || (next.error.code === "agent_failed" && failure.code !== "agent_failed"))
					next.error = failure;
			} else {
				const pendingOutcome = (next as unknown as { pendingOutcome?: unknown }).pendingOutcome;
				delete (next as unknown as { pendingOutcome?: unknown }).pendingOutcome;
				delete (next as unknown as { pendingReceiptState?: unknown }).pendingReceiptState;
				next.content = reduceTurnResultContent(next.content, frame.content);
				const incomingOutcome =
					canonicalTerminalOutcome(frame.outcome, undefined, failureEvidence(next, frame.hasActivity)) ??
					canonicalTerminalOutcome(pendingOutcome, undefined, failureEvidence(next, frame.hasActivity));
				if (
					incomingOutcome?.kind === "stopped" &&
					(next.error === undefined || next.error.code === "prompt_deadline_exceeded")
				) {
					next.outcome = incomingOutcome;
					if (next.error?.code === "prompt_deadline_exceeded") delete next.error;
					next.status = "terminal_ok";
				} else if (incomingOutcome?.kind === "failed") {
					// The provider diagnostic recorded before the boundary carries the
					// bounded classifier; prefer it over a generic frame outcome that lost
					// the provider code.
					const recordErrorOutcome =
						next.error !== undefined && next.error.code !== "prompt_deadline_exceeded"
							? canonicalFailedOutcome(
									next.error,
									"agent_failed",
									failureEvidence(next),
									undefined,
									next.providerDiagnostic,
								)
							: undefined;
					const preferRecordError =
						recordErrorOutcome?.kind === "failed" &&
						recordErrorOutcome.providerCode !== undefined &&
						incomingOutcome.providerCode === undefined;
					// The frame outcome now carries the provider code on its own (the
					// post-start failure evidence supplies it), so preferRecordError no
					// longer fires for a provider refusal and the frame outcome wins. It
					// is built from evidence and never carries the diagnostic, so fill the
					// hole additively from the classification already recorded by
					// agent_failed: the primary classifier, phase, category, providerCode
					// and evidence of the chosen outcome stay exactly as upstream built
					// them, and an outcome that already carries a diagnostic is untouched.
					const selectedOutcome = preferRecordError ? recordErrorOutcome : incomingOutcome;
					// Same-primary only: a collected diagnostic describes the failure the
					// record classified, so it must not travel onto a terminal that reports a
					// different provider primary.
					next.outcome = (
						diagnosticBelongsToOutcome(next, selectedOutcome)
							? enrichOutcomeDiagnostic(selectedOutcome, next.providerDiagnostic)
							: selectedOutcome
					) as InvocationOutcome;
					if (next.error === undefined)
						next.error = { code: incomingOutcome.code, message: incomingOutcome.message };
					else
						next.error = {
							code: next.error.code,
							message: incomingOutcome.message,
							...(next.error.admitted === false ? { admitted: false as const } : {}),
						};
					next.status = "failed";
				} else if (next.error !== undefined) {
					next.outcome = canonicalFailedOutcome(
						next.error,
						"agent_failed",
						{},
						undefined,
						next.providerDiagnostic,
					);
					next.status = "failed";
				} else if (
					kind === "prompt" &&
					frame.type === "agent_end" &&
					!frame.content?.text.trim() &&
					!frame.hasActivity
				) {
					next.status = "failed";
					next.error = EMPTY_PROMPT_FAILURE;
					next.outcome = canonicalFailedOutcome(EMPTY_PROMPT_FAILURE);
				} else next.status = "terminal_ok";
				if (next.outcome !== undefined)
					next.outcome = rephaseFailedOutcome(
						next.outcome as SdkPromptTerminalOutcome,
						failureEvidence(next, frame.hasActivity),
					);
				if ((next.outcome as SdkPromptTerminalOutcome | undefined)?.kind === "failed") {
					const failed = next.outcome as Extract<SdkPromptTerminalOutcome, { kind: "failed" }>;
					next.error = {
						code: next.error?.code ?? failed.code,
						message: failed.message,
						...(next.error?.admitted === false ? { admitted: false as const } : {}),
					};
				}
				next.receiptState = reduceReceiptState(
					next.receiptState,
					reportableTurnResultContent(next.content) ? "present" : "missing",
				);
				next.terminalAt = Date.now();
			}

			const releaseTerminalVisibility =
				record.terminalAt === undefined && next.terminalAt !== undefined
					? retainPendingTerminalVisibility(recordKey, record)
					: undefined;
			if (isPromptEnd)
				recordDeadlineRecoveryCheckpoint("note-transition-before-persist", correlation, {
					recordStatus: next.status,
					recordRevision: next.revision,
					recordTerminalAt: next.terminalAt,
					pendingFinalization: pendingFinalizations.has(recordKey),
				});
			records.set(recordKey, next);
			try {
				await persist();
				if (isPromptEnd)
					recordDeadlineRecoveryCheckpoint("note-transition-persisted", correlation, {
						recordStatus: next.status,
						recordRevision: next.revision,
						recordTerminalAt: next.terminalAt,
						pendingFinalization: pendingFinalizations.has(recordKey),
					});
			} catch (error) {
				if (isPromptEnd)
					recordDeadlineRecoveryCheckpoint("note-transition-persist-failed", correlation, {
						recordStatus: next.status,
						recordRevision: next.revision,
						recordTerminalAt: next.terminalAt,
						pendingFinalization: pendingFinalizations.has(recordKey),
					});
				if (records.get(recordKey) === next) records.set(recordKey, record);
				throw error;
			} finally {
				releaseTerminalVisibility?.();
			}
		},
		lookup(kind, selector) {
			const found = find(kind, selector);
			if (!found) return { status: "unknown", receiptState: "unknown" };
			const recordKey = key(kind, { commandId: found.commandId, turnId: found.turnId });
			const record = pendingTerminalVisibility.get(recordKey)?.visibleRecord ?? found;
			const identity = {
				commandId: record.commandId,
				turnId: record.turnId,
				...(record.clientRef === undefined ? {} : { clientRef: record.clientRef }),
				acceptedAt: record.acceptedAt,
			};
			if (record.status === "accepted") return { status: "accepted", receiptState: "absent", ...identity };
			if (record.status === "in_flight")
				return { status: "in_flight", receiptState: "absent", ...identity, startedAt: record.startedAt };
			return {
				status: record.status,
				...identity,
				...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
				terminalAt: record.terminalAt,
				receiptState: record.receiptState ?? "unknown",
				...(record.outcome === undefined
					? {}
					: { outcome: publicTerminalOutcome(record.outcome as SdkPromptTerminalOutcome) }),
				...(reportableTurnResultContent(record.content) ? { content: record.content } : {}),
				...(record.error === undefined ? {} : { error: record.error }),
			};
		},
		lookupResult(kind, selector) {
			const result = this.lookup(kind, selector) as Record<string, unknown>;
			if (result.status !== "unknown") return { kind, ...result };
			return (kind === "steer" ? undefined : admissions.lookup(kind, selector)) ?? result;
		},
		listDeadlineRecoveryPendingPrompts() {
			return [...records.values()]
				.filter(
					record =>
						record.kind === "prompt" &&
						record.deadlineRecoveryPending === true &&
						record.terminalAt === undefined,
				)
				.map(record => {
					const deadlineMaxAt = (record as unknown as { deadlineMaxAt?: number }).deadlineMaxAt;
					const pendingOutcome = canonicalTerminalOutcome(
						(record as unknown as { pendingOutcome?: unknown }).pendingOutcome,
						undefined,
						failureEvidence(record),
					);
					return {
						correlation: { commandId: record.commandId, turnId: record.turnId },
						acceptedAt: record.acceptedAt,
						...(deadlineMaxAt === undefined ? {} : { deadlineMaxAt }),
						...(pendingOutcome === undefined ? {} : { pendingOutcome }),
					};
				});
		},
		hydrate,
		async stagePendingTerminalOutcome(
			kind,
			correlation,
			outcome,
			keepDeadlineRecoveryPending = false,
			deadlineMaxAt,
		) {
			const recordKey = key(kind, correlation);
			for (let attempt = 0; attempt < PENDING_TERMINAL_OUTCOME_RETRIES; attempt += 1) {
				const record = records.get(recordKey);
				if (!record || record.kind !== kind || record.terminalAt !== undefined) return undefined;
				const requested = canonicalTerminalOutcome(outcome, undefined, failureEvidence(record));
				if (requested === undefined) return undefined;
				const pending = (record as unknown as { pendingOutcome?: unknown }).pendingOutcome;
				const prior =
					pending === undefined
						? undefined
						: canonicalTerminalOutcome(pending, undefined, failureEvidence(record));
				let staged = requested;
				if (record.error !== undefined && record.error.code !== "prompt_deadline_exceeded") {
					staged = canonicalFailedOutcome(
						record.error,
						"agent_failed",
						failureEvidence(record),
						requested.kind === "failed" ? requested.providerCode : undefined,
					);
				} else if (prior !== undefined) {
					const priorIsDeadlineFailure = prior.kind === "failed" && prior.provenance === "deadline";
					if (!priorIsDeadlineFailure) {
						// A real, already-staged terminal intent is stronger than this
						// publisher's duplicate event. Provider errors were handled above.
						staged = prior;
						const storedDeadlineMaxAt = (record as unknown as { deadlineMaxAt?: number }).deadlineMaxAt;
						if (
							(record.deadlineRecoveryPending === true) === keepDeadlineRecoveryPending &&
							(deadlineMaxAt === undefined || storedDeadlineMaxAt === deadlineMaxAt)
						)
							return prior;
					}
				}
				const next = { ...record, revision: ++mutationRevision } as InvocationRecord & {
					pendingOutcome?: unknown;
					deadlineRecoveryPending?: boolean;
					deadlineMaxAt?: number;
				};
				next.pendingOutcome = staged;
				if (keepDeadlineRecoveryPending) {
					next.deadlineRecoveryPending = true;
					if (deadlineMaxAt !== undefined) next.deadlineMaxAt = deadlineMaxAt;
				} else if (!(staged.kind === "failed" && staged.provenance === "deadline")) {
					delete next.deadlineRecoveryPending;
					delete next.deadlineMaxAt;
				}
				records.set(recordKey, next);
				try {
					await persist();
					return staged;
				} catch (error) {
					if (records.get(recordKey) === next) records.set(recordKey, record);
					if (attempt + 1 >= PENDING_TERMINAL_OUTCOME_RETRIES) throw error;
					await Bun.sleep(PENDING_TERMINAL_OUTCOME_RETRY_DELAY_MS);
				}
			}
			return undefined;
		},
		async claimPendingOutcome(kind, correlation, outcome, deadlineMaxAt) {
			const record = records.get(key(kind, correlation));
			const requested = canonicalTerminalOutcome(outcome, undefined);
			const normalized = canonicalTerminalOutcome(outcome, undefined, failureEvidence(record ?? {}));
			if (normalized === undefined) throw new Error("Invalid terminal outcome.");
			if (!record || record.terminalAt !== undefined || record.kind !== kind) return normalized;
			const deadlineClaim =
				kind === "prompt" &&
				requested?.kind === "failed" &&
				requested.code === "prompt_deadline_exceeded" &&
				requested.provenance === "deadline";
			const pending = (record as unknown as { pendingOutcome?: unknown }).pendingOutcome;
			if (pending !== undefined) {
				const prior = canonicalTerminalOutcome(pending, undefined, failureEvidence(record)) ?? normalized;
				const priorIsDeadlineOutcome =
					prior.kind === "failed" && prior.code === "prompt_deadline_exceeded" && prior.provenance === "deadline";
				if (!deadlineClaim || !priorIsDeadlineOutcome || record.deadlineRecoveryPending) return prior;
			}
			const next = { ...record, revision: ++mutationRevision } as InvocationRecord & {
				pendingOutcome?: unknown;
				deadlineRecoveryPending?: boolean;
				deadlineMaxAt?: number;
			};
			next.pendingOutcome = pending === undefined ? normalized : pending;
			if (deadlineClaim) {
				next.deadlineRecoveryPending = true;
				if (deadlineMaxAt !== undefined) next.deadlineMaxAt = deadlineMaxAt;
			}
			records.set(key(kind, correlation), next);
			try {
				await persist();
			} catch (error) {
				if (records.get(key(kind, correlation)) === next) records.set(key(kind, correlation), record);
				throw error;
			}
			return normalized;
		},
		async finalizeOutcome(
			kind,
			correlation,
			outcome,
			arg4?: (() => boolean) | { code: string; message: string },
			arg5?: unknown,
			arg6?: { content?: TurnResultContent; hasActivity?: boolean; outcomeKind?: string },
		) {
			// Normalize every supported positional form (exact-head review P1):
			//   (…, isCurrent) | (…, recordError) | (…, undefined, recordError) |
			//   (…, isCurrent, recordError)
			const isCurrent = typeof arg4 === "function" ? arg4 : undefined;
			const recordErrorCandidate =
				typeof arg4 === "object" && arg4 !== null && "code" in arg4
					? arg4
					: typeof arg5 === "object" && arg5 !== null && "code" in arg5
						? (arg5 as { code: string; message: string })
						: undefined;
			const recordError = recordErrorCandidate;
			// Terminal evidence may also arrive positionally through arg5 (legacy
			// callers) when it does not carry a recordError shape; normalize it so
			// the empty predicate below sees every evidence channel consistently.
			const legacyEvidenceCandidate =
				typeof arg5 === "object" && arg5 !== null && !("code" in arg5)
					? (arg5 as { content?: TurnResultContent; hasActivity?: boolean; outcomeKind?: string })
					: undefined;
			const evidence = arg6 ?? legacyEvidenceCandidate;
			const recordKey = key(kind, correlation);
			const record = records.get(recordKey);
			if (!record || record.terminalAt !== undefined || record.kind !== kind) return;
			const requestedOutcome = canonicalTerminalOutcome(
				outcome ?? (record as unknown as { pendingOutcome?: unknown }).pendingOutcome,
				undefined,
				failureEvidence(record, evidence?.hasActivity),
			);
			const priorFailure = record.error;
			const requestedProviderCode = requestedOutcome?.kind === "failed" ? requestedOutcome.providerCode : undefined;
			// A provider diagnostic recorded before a deadline finalization is stronger
			// than the synthetic deadline claim. Preserve it as the terminal failure
			// intent instead of allowing a later agent_end to look successful.
			const finalOutcome =
				priorFailure !== undefined && priorFailure.code !== "prompt_deadline_exceeded"
					? canonicalFailedOutcome(
							priorFailure,
							"agent_failed",
							failureEvidence(record, evidence?.hasActivity),
							requestedProviderCode,
							record.providerDiagnostic ??
								(requestedOutcome?.kind === "failed" ? requestedOutcome.providerDiagnostic : undefined),
						)
					: requestedOutcome?.kind === "stopped"
						? requestedOutcome
						: priorFailure !== undefined &&
								(requestedOutcome === undefined ||
									(requestedOutcome.kind === "failed" &&
										(requestedOutcome.code === "prompt_deadline_exceeded" ||
											priorFailure.code !== "prompt_deadline_exceeded")))
							? canonicalFailedOutcome(
									priorFailure,
									"agent_failed",
									failureEvidence(record, evidence?.hasActivity),
									requestedProviderCode,
									record.providerDiagnostic ??
										(requestedOutcome?.kind === "failed" ? requestedOutcome.providerDiagnostic : undefined),
								)
							: requestedOutcome;
			const previousRecord = { ...record };
			const finalizedRecord: InvocationRecord = { ...record, revision: ++mutationRevision, terminalAt: Date.now() };
			finalizedRecord.content = reduceTurnResultContent(finalizedRecord.content, evidence?.content);
			let resolvedOutcome = finalOutcome;
			if (resolvedOutcome !== undefined)
				resolvedOutcome = rephaseFailedOutcome(
					resolvedOutcome,
					failureEvidence(record, evidence?.hasActivity),
				) as InvocationOutcome;
			if (resolvedOutcome?.kind === "stopped") {
				// Stopped is a successful terminal boundary: it must never coexist with
				// an earlier diagnostic failure.
				finalizedRecord.status = "terminal_ok";
				delete finalizedRecord.error;
			} else if (resolvedOutcome?.kind === "failed") {
				finalizedRecord.status = "failed";
				finalizedRecord.error =
					recordError !== undefined
						? { code: recordError.code, message: resolvedOutcome.message }
						: priorFailure !== undefined &&
								(resolvedOutcome.code === "prompt_deadline_exceeded" ||
									priorFailure.code !== "prompt_deadline_exceeded")
							? {
									code: priorFailure.code,
									message: resolvedOutcome.message,
									...(priorFailure.admitted === false ? { admitted: false as const } : {}),
								}
							: { code: resolvedOutcome.code, message: resolvedOutcome.message };
			} else if (kind === "prompt") {
				// Evidence-based empty predicate (exact-head review P1/P2): the same
				// semantics as the noteTransition agent_end classifier. A
				// content-bearing or activity-bearing finalization is successful;
				// only a genuinely empty, no-activity completion fails closed.
				const terminalText = evidence?.content?.text.trim() ?? "";
				if (terminalText === "" && !evidence?.hasActivity && evidence?.outcomeKind !== "stopped") {
					const emptyOutcome = canonicalFailedOutcome(
						EMPTY_PROMPT_FAILURE,
						"agent_failed",
						failureEvidence(finalizedRecord, evidence?.hasActivity),
					) as Extract<InvocationOutcome, { kind: "failed" }>;
					resolvedOutcome = emptyOutcome;
					finalizedRecord.status = "failed";
					finalizedRecord.error = { code: emptyOutcome.code, message: emptyOutcome.message };
				} else finalizedRecord.status = "terminal_ok";
			} else finalizedRecord.status = "terminal_ok";
			finalizedRecord.receiptState = reduceReceiptState(
				finalizedRecord.receiptState,
				reportableTurnResultContent(finalizedRecord.content) ? "present" : "unknown",
			);
			if (resolvedOutcome === undefined) delete finalizedRecord.outcome;
			else finalizedRecord.outcome = resolvedOutcome;
			delete (finalizedRecord as unknown as Record<string, unknown>).pendingOutcome;
			delete (finalizedRecord as unknown as Record<string, unknown>).pendingReceiptState;
			delete finalizedRecord.deadlineRecoveryPending;
			delete (finalizedRecord as unknown as { deadlineMaxAt?: number }).deadlineMaxAt;
			if (isCurrent !== undefined && !isCurrent()) return;
			const commit = Promise.withResolvers<void>();
			// This promise is an internal coordination signal for lifecycle transitions
			// that race finalization. A failed durable commit must still reject racing
			// waiters, but a finalization with no waiter must not create an unhandled
			// rejection in the host process.
			void commit.promise.catch(() => undefined);
			const pending = {
				finalizedRecord,
				commit,
				upgrades: new Set<PromiseWithResolvers<void>>(),
				errors: [] as unknown[],
			};
			pendingFinalizations.set(recordKey, pending);
			records.set(recordKey, finalizedRecord);
			try {
				await persist();
				commit.resolve();
				await Promise.allSettled([...pending.upgrades].map(upgrade => upgrade.promise));
				if (pending.errors.length > 0) throw pending.errors[0];
				if (isCurrent !== undefined && !isCurrent()) {
					const current = records.get(recordKey);
					if (current === finalizedRecord) {
						records.set(recordKey, previousRecord);
						await persist();
					}
				}
			} catch (error) {
				const current = records.get(recordKey);
				if (current === finalizedRecord) records.set(recordKey, previousRecord);
				commit.reject(error);
				throw error;
			} finally {
				if (pendingFinalizations.get(recordKey) === pending) pendingFinalizations.delete(recordKey);
			}
		},
		async markUncertain(kind, correlation, isCurrent, deadlineMaxAt) {
			if (isCurrent !== undefined && !isCurrent()) return;
			const recordKey = key(kind, correlation);
			const record = records.get(recordKey);
			if (!record || record.kind !== kind) return;
			if (record.terminalAt !== undefined && record.error?.code !== "prompt_deadline_exceeded") return;
			const pendingOutcome = canonicalTerminalOutcome(
				(record as unknown as { pendingOutcome?: unknown }).pendingOutcome,
				undefined,
				failureEvidence(record),
			);
			const preserveRealPendingOutcome =
				pendingOutcome !== undefined &&
				!(
					pendingOutcome.kind === "failed" &&
					pendingOutcome.code === "prompt_deadline_exceeded" &&
					pendingOutcome.provenance === "deadline"
				);
			const next: InvocationRecord = {
				...record,
				status: record.startedAt === undefined ? "accepted" : "in_flight",
				revision: ++mutationRevision,
			};
			if (isCurrent !== undefined && !isCurrent()) return;
			delete next.terminalAt;
			if (next.error?.code === "prompt_deadline_exceeded" || !isPreservedProviderFailure(next.error?.code))
				delete next.error;
			delete next.receiptState;
			delete (next as unknown as { outcome?: unknown; pendingReceiptState?: unknown }).outcome;
			if (!preserveRealPendingOutcome) delete (next as unknown as { pendingOutcome?: unknown }).pendingOutcome;
			delete (next as unknown as { pendingReceiptState?: unknown }).pendingReceiptState;
			(next as unknown as { deadlineRecoveryPending?: boolean }).deadlineRecoveryPending = true;
			if (deadlineMaxAt !== undefined) (next as unknown as { deadlineMaxAt?: number }).deadlineMaxAt = deadlineMaxAt;
			records.set(recordKey, next);
			try {
				await persist();
				if (isCurrent !== undefined && !isCurrent()) {
					const current = records.get(recordKey);
					if (current === next) {
						records.set(recordKey, record);
						await persist();
					}
				}
			} catch (error) {
				if (records.get(recordKey) === next) records.set(recordKey, record);
				throw error;
			}
		},
	};
}

export interface SdkSurfaceFactoryOptions {
	ctx: ExtensionContext;
	id: string;
	api: ExtensionAPI;
	/** Startup surface that owns host-level permission and lifecycle authority. */
	primaryControlSurface?: "cli" | "sdk";
	/** Private staging controls are advertised only with authoritative transport liveness. */
	imageUploadsAvailable?: boolean;
	/** True only when the host has installed trusted local authority; omission excludes secure-local operations. */
	secureLocalAuthorityAvailable?: boolean;
	policy?: SdkSurfacePolicy;
	getInstalledDefinitions?: (capability: string) => unknown | undefined;
	getLiveState?: () => { isStreaming: boolean; steeringQueueDepth: number; followupQueueDepth: number };
	configOverrides?: ReadonlyMap<string, unknown>;
	/** Session settings; used for model-usage preferences in profile-limit resolution. */
	settings?: Settings;
	turnResultLookup?: (selector: {
		kind: "prompt" | "skill";
		commandId?: string;
		turnId?: string;
		clientRef?: string;
	}) => unknown;
	steerStatusLookup?: (selector: { commandId?: string; turnId?: string; clientRef?: string }) => unknown;
	hostTools?: boolean | (() => boolean);
	getRuntimeHost?: () => SessionSdkHost | undefined;
	externalPermissions?: ExternalPermissionRuntime;
}

/** Shared policy, capability, and query-surface factory for every SDK transport. */
export interface SdkSurfaceFactory {
	readonly policy: SdkSurfacePolicy;
	readonly query: SessionSurface;
	getCapabilities(): SdkCapabilities;
}

function createQuerySurface(
	ctx: ExtensionContext,
	id: string,
	api: ExtensionAPI,
	reconciliation: InvocationReconciliation,
	options: {
		policy?: SdkSurfacePolicy;
		getInstalledDefinitions?: (capability: string) => unknown | undefined;
		getLiveState?: () => { isStreaming: boolean; steeringQueueDepth: number; followupQueueDepth: number };
		configOverrides?: ReadonlyMap<string, unknown>;
		/** Session settings; used for model-usage preferences in profile-limit resolution. */
		settings?: Settings;
		turnResultLookup?: (selector: {
			kind: "prompt" | "skill";
			commandId?: string;
			turnId?: string;
			clientRef?: string;
		}) => unknown;
		steerStatusLookup?: (selector: { commandId?: string; turnId?: string; clientRef?: string }) => unknown;
		hostTools?: boolean | (() => boolean);
		getRuntimeHost?: () => SessionSdkHost | undefined;
		externalPermissions?: ExternalPermissionRuntime;
		primaryControlSurface?: "cli" | "sdk";
	} = {},
): SessionSurface {
	const policy =
		options.policy ?? createSdkSurfacePolicyForContext(ctx, hasSdkWorkflowGateCapability(ctx.workflowGate));
	const hasHostTools = (): boolean =>
		typeof options.hostTools === "function" ? options.hostTools() : options.hostTools === true;
	const getLiveState =
		options.getLiveState ??
		(() => {
			const counts = ctx.getPendingMessageCounts();
			return {
				isStreaming: !ctx.isIdle(),
				steeringQueueDepth: counts.steering,
				followupQueueDepth: counts.followUp,
			};
		});
	const metadata = () => ({
		sessionId: id,
		name: ctx.sessionManager.getSessionName(),
		cwd: ctx.cwd,
		kind: ctx.sessionMetadata?.kind ?? "main",
	});
	const lastAssistant = () => {
		const transcript =
			typeof (ctx as Partial<ExtensionContext>).getTranscript === "function" ? ctx.getTranscript() : [];
		for (const entry of transcript.toReversed()) {
			if (entry.role !== "assistant") continue;
			const text =
				typeof entry.body === "string"
					? entry.body
					: entry.content?.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			if (text !== undefined && text.trim().length > 0) return text;
		}
		return null;
	};
	const getProfileCredentialSessionId = () => ctx.credentialSessionId ?? id;
	const profileSettings = (options.settings ?? ctx.settings) as Pick<Settings, "get"> | undefined;
	const profileAvailabilityContext = (): ModelProfileAvailabilityContext => ({
		registry: ctx.modelRegistry,
		settings: profileSettings,
		resolutionSettings: options.settings,
		credentialSessionId: getProfileCredentialSessionId(),
	});
	const resolveProfileAvailability = (
		profile: ModelProfileDefinition,
		authenticatedProviders: ReadonlySet<string>,
	): Promise<ModelProfileAvailability> =>
		resolveModelProfileAvailability(profileAvailabilityContext(), profile, authenticatedProviders);
	const collectProfileAuthentication = (
		profiles: ReadonlyMap<string, ModelProfileDefinition>,
	): Promise<ModelProfileAuthentication> => collectModelProfileAuthentication(profileAvailabilityContext(), profiles);
	const getDiff = async () => {
		try {
			const snapshot = await readSdkWorkingTreeDiff(ctx.cwd, {
				knownSecrets: collectSdkStoredSecrets(ctx.modelRegistry.authStorage),
				selection: "tracked-unstaged",
			});
			// Legacy responses have no aggregate omission contract. Never retain a
			// partial array as though it were the complete revision for pagination.
			if (snapshot.truncated) throw new SdkDiffObservationError("diff_too_large");
			return snapshot.files;
		} catch (error) {
			if (error instanceof SdkDiffObservationError) throw error;
			throw new SdkDiffObservationError("git_failure");
		}
	};
	const getDurableGoalState = (): { kind: "state"; state: unknown } | { kind: "empty" } | { kind: "unavailable" } => {
		// A recreated SDK host can observe the session before its in-memory goal
		// projection is hydrated. The latest mode_change is the durable authority;
		// never borrow a goal from another session or an older branch.
		let branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			return { kind: "unavailable" };
		}
		for (const entry of branch.toReversed()) {
			if (entry.type !== "mode_change") continue;
			if (entry.mode !== "goal" && entry.mode !== "goal_paused") return { kind: "empty" };
			const goal = normalizeGoal(entry.data?.goal);
			if (!goal) return { kind: "unavailable" };
			return { kind: "state", state: { enabled: entry.mode === "goal", mode: "active", goal } };
		}
		return { kind: "empty" };
	};
	const getGoalState = (): unknown => {
		const liveState =
			typeof (ctx as Partial<ExtensionContext>).getGoalState === "function" ? ctx.getGoalState() : undefined;
		if (liveState !== undefined) return liveState;
		const durableState = getDurableGoalState();
		if (durableState.kind === "state") return durableState.state;
		if (durableState.kind === "unavailable")
			return {
				enabled: false,
				goal: null,
				reason: "goal_state_unavailable",
				recoverable: true,
				message:
					"The authoritative goal state could not be recovered from this session. Reconnect or resume the session before retrying.",
			};
		return {
			enabled: false,
			goal: null,
			reason: "no_active_goal",
			message:
				"No goal is active in this session: goal mode has not created or resumed a goal, so no goal snapshot exists yet.",
		};
	};
	return {
		getTranscriptEntries: () =>
			typeof (ctx as Partial<ExtensionContext>).getTranscript === "function" ? ctx.getTranscript() : [],
		getContextSnapshot: () => ({
			usage: ctx.getContextUsage(),
			systemPrompt: ctx.getSystemPrompt(),
			...getLiveState(),
		}),
		getGoalState,
		getTodoState: () =>
			typeof (ctx as Partial<ExtensionContext>).getTodoState === "function" ? ctx.getTodoState() : [],
		getDiff,
		getUsage: () => ctx.sessionManager.getUsageStatistics(),
		getModels: async () => {
			const models = ctx.modelRegistry.getAll(getProfileCredentialSessionId());
			const currentModel = ctx.model;
			const currentThinkingLevel = api.getThinkingLevel();
			const activeProfile =
				typeof ctx.getActiveModelProfile === "function" ? ctx.getActiveModelProfile() : undefined;
			// A user-defined provider under the reserved logical namespace makes
			// `gajae-code/*` ids ambiguous: selection is rejected, so Q10 must
			// NOT advertise any rows from that namespace (neither the colliding
			// provider's concrete models nor synthetic profiles). The collided
			// provider's rows are filtered out of every degraded projection too,
			// making the documented fail-closed behavior effective.
			const collision = syntheticNamespaceCollision(models, ctx.modelRegistry.getConfiguredProviderIds?.() ?? []);
			const concreteRows = collision ? models.filter(model => model.provider !== SYNTHETIC_PROVIDER_ID) : models;
			// Degraded projection: concrete rows always (minus a collided
			// gajae-code provider), plus a bounded synthetic current readback
			// when a profile marker is active — unless the namespace is collided,
			// in which case no synthetic row (including the active fallback) may
			// appear because selection is rejected.
			const degraded = () =>
				projectQ10Models(
					activeProfile !== undefined && !collision
						? {
								models: concreteRows,
								currentModel,
								currentThinkingLevel,
								profiles: new Map<string, ModelProfileDefinition>(),
								activeProfile,
							}
						: { models: concreteRows, currentModel, currentThinkingLevel },
				);
			let profiles: ReadonlyMap<string, ModelProfileDefinition>;
			try {
				const registryWithProfiles = ctx.modelRegistry as {
					getModelProfiles?: () => ReadonlyMap<string, ModelProfileDefinition>;
				};
				profiles =
					typeof registryWithProfiles.getModelProfiles === "function"
						? registryWithProfiles.getModelProfiles()
						: new Map<string, ModelProfileDefinition>();
			} catch {
				// The profile registry is unreadable: keep the concrete catalog
				// and the active marker readback; never fail the whole Q10 query.
				return degraded();
			}
			if (profiles.size === 0) return degraded();
			// An invalid models configuration must not advertise synthetic rows:
			// the same registry error rejects selection, so Q10 fails closed to
			// the concrete catalog (plus the active-marker readback).
			if (ctx.modelRegistry.getError?.() !== undefined) return degraded();
			if (collision) return degraded();
			let authenticatedProviders: ReadonlySet<string>;
			try {
				authenticatedProviders = (await collectProfileAuthentication(profiles)).authenticated;
			} catch {
				// Availability join failed: degrade only the synthetic facade,
				// retain concrete rows and the active marker readback.
				return degraded();
			}
			const resolvedDefaultModels = new Map<string, Model<Api>>();
			const fullyResolvedProfiles = new Set<string>();
			await Promise.all(
				[...profiles.entries()].map(async ([name, profile]) => {
					const result = await resolveProfileAvailability(profile, authenticatedProviders);
					if (!result.available) return;
					fullyResolvedProfiles.add(name);
					if (result.defaultModel) resolvedDefaultModels.set(name, result.defaultModel);
				}),
			);
			const availableProfileIds = new Set<string>();
			for (const [name, profile] of profiles) {
				if (profile.source !== "user" && inspectProxyProviderId(profileSettings).status === "invalid") continue;
				const profileAuthenticated = new Set(authenticatedProviders);
				const proxyProvider = profile.source === "user" ? undefined : tryResolveProxyProviderId(profileSettings);
				if (proxyProvider !== undefined && profileAuthenticated.has(proxyProvider))
					for (const provider of getProxyRoutableProviders(profile)) profileAuthenticated.add(provider);
				if (!isModelProfileProviderAvailable(profile, profileAuthenticated)) continue;
				if (!fullyResolvedProfiles.has(name)) continue;
				// A profile with a default mapping is selectable only when its
				// default chain actually resolves to an authenticated model:
				// activation rejects unresolvable defaults even when the
				// required providers are authenticated. Role-only profiles
				// (no default) remain selectable.
				if (profile.modelMapping.default !== undefined && !resolvedDefaultModels.has(name)) continue;
				availableProfileIds.add(name);
			}
			const resolveProfileDefaultModel = (profile: ModelProfileDefinition) =>
				resolvedDefaultModels.get(profile.name);
			return projectQ10Models({
				models,
				currentModel,
				currentThinkingLevel,
				profiles,
				availableProfileIds,
				activeProfile,
				resolveProfileDefaultModel,
			});
		},
		getSkillState: () => ctx.getSkillState(),
		getGates: () => {
			const workflowGate = ctx.workflowGate;
			if (!workflowGate) return [];
			return (
				workflowGate.listWorkflowGateQueryRecords?.() ??
				workflowGate.listPendingGates?.().map(gate => ({
					...gate,
					id: `pending:${gate.gate_id}`,
					tag: "pending" as const,
					answer_recorded: false as const,
				})) ??
				[]
			);
		},
		getConfigItems: () => {
			const items = ctx.getConfigItems();
			return items && typeof items === "object" && !Array.isArray(items)
				? { ...(items as Record<string, unknown>), ...Object.fromEntries(options.configOverrides ?? []) }
				: items;
		},
		readComposer: (operation, input) =>
			ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)(),
		getAuthorization: (operation, input) =>
			ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)(),
		getProviderSetup: (operation, input) =>
			ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)(),
		readActivity: (operation, input) =>
			ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)(),
		readDiff: (operation, input) => (ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)()),

		readOperator: input => (ctx.sdkControl ? ctx.sdkControl("operator.read", input) : unavailable("operator.read")()),
		readSide: input => (ctx.sdkControl ? ctx.sdkControl("btw.read", input) : unavailable("btw.read")()),

		getRoleModels: input =>
			ctx.sdkControl ? ctx.sdkControl("model.roles.get", input) : unavailable("model.roles.get")(),
		getSessionMetadata: metadata,
		getStats: () => ctx.sessionManager.getUsageStatistics(),
		getBranchCandidates: () => ctx.getBranchCandidates(),
		getLastAssistant: lastAssistant,
		getCapabilities: () => createSdkCapabilities(policy, hasHostTools(), options.primaryControlSurface),
		getAskRequests: () => listPendingAsks(id),
		getPermissionRequests: input =>
			options.externalPermissions?.list(input) ?? unavailable("permission.requests.list")(),
		getAuthProviders: () => [
			...new Set(ctx.modelRegistry.getAll(getProfileCredentialSessionId()).map(model => model.provider)),
		],
		getActiveProviders: () => ctx.modelRegistry.getActiveProviders(),
		getTools: () => {
			const tools = typeof (ctx as Partial<ExtensionContext>).getAllTools === "function" ? ctx.getAllTools() : [];
			return tools.length > 0 ? tools : (options.getInstalledDefinitions?.("host_tools") ?? []);
		},
		getQueueMessages: () => ctx.getQueuedMessages(),
		getExtensions: () => ctx.getExtensions(),
		getArtifactRange: (artifactId, offset, length) => ctx.getArtifactRange?.(artifactId, offset, length),
		getJobs: () => ctx.getJobs(),
		...(typeof (ctx as Partial<ExtensionContext>).getProjectProgress === "function"
			? { getProjectProgress: () => ctx.getProjectProgress!() }
			: {}),
		getPromptStatus: (selector: { commandId?: string; turnId?: string; clientRef?: string }) =>
			reconciliation.lookup("prompt", selector),
		getSkillInvokeStatus: (selector: { commandId?: string; turnId?: string; clientRef?: string }) =>
			reconciliation.lookup("skill", selector),
		getTurnResult: (selector: {
			kind: "prompt" | "skill";
			commandId?: string;
			turnId?: string;
			clientRef?: string;
		}) => (options.turnResultLookup ?? (value => reconciliation.lookupResult(value.kind, value)))(selector),
		getCheckpointSnapshot: () => {
			const host = options.getRuntimeHost?.();
			if (!host)
				throw Object.assign(new Error("Atomic session checkpoint capture is unavailable."), {
					code: "unavailable",
				});
			const entries =
				typeof (ctx as Partial<ExtensionContext>).getTranscript === "function" ? ctx.getTranscript() : undefined;
			if (!Array.isArray(entries))
				throw Object.assign(new Error("Atomic session checkpoint capture is unavailable."), {
					code: "unavailable",
				});
			return {
				entries,
				watermark: {
					revision: entries.length,
					generation: host.events.generation,
					seq: host.events.sequence,
					idle: ctx.isIdle(),
				},
			};
		},
		getSteerStatus: (selector: { commandId?: string; turnId?: string; clientRef?: string }) =>
			(options.steerStatusLookup ?? (value => reconciliation.lookup("steer", value)))(selector),
		getModelProfiles: async () => {
			const profiles = ctx.modelRegistry.getModelProfiles();
			const authentication = await collectProfileAuthentication(profiles);
			return (await Promise.all(
				projectModelProfileCatalog(profiles, ctx.modelRegistry.getError()).map(async item => {
					const available = await isModelProfileSelectable(
						profileAvailabilityContext(),
						profiles.get(item.id)!,
						authentication,
					);
					// A credential state that could not be read is unknown, not absent: omit the field so
					// clients that reject only on `available === false` do not report missing credentials.
					return available === undefined ? item : { ...item, available };
				}),
			)) as unknown[];
		},
		installedQueries: policy.installedQueries,
	};
}

/**
 * Build the transport-neutral SDK policy/capability/query bundle. Native and
 * loopback transports must use this entry point so their advertised surface,
 * query handlers, and error behavior cannot drift.
 */
export function createSdkSurfaceFactory(
	options: SdkSurfaceFactoryOptions & { reconciliation?: InvocationReconciliation },
): SdkSurfaceFactory {
	const policy =
		options.policy ??
		createSdkSurfacePolicyForContext(
			options.ctx,
			hasSdkWorkflowGateCapability(options.ctx.workflowGate),
			options.imageUploadsAvailable,
			options.externalPermissions !== undefined,
			options.secureLocalAuthorityAvailable,
		);
	const reconciliation =
		options.reconciliation ??
		createInvocationReconciliation({
			stateRoot: undefined,
			sessionId: undefined,
		});
	const query = createQuerySurface(options.ctx, options.id, options.api, reconciliation, {
		policy,
		getInstalledDefinitions: options.getInstalledDefinitions,
		getLiveState: options.getLiveState,
		configOverrides: options.configOverrides,
		settings: options.settings,
		turnResultLookup: options.turnResultLookup,
		steerStatusLookup: options.steerStatusLookup,
		hostTools: options.hostTools,
		getRuntimeHost: options.getRuntimeHost,
		externalPermissions: options.externalPermissions,
		primaryControlSurface: options.primaryControlSurface,
	});
	return {
		policy,
		query,
		getCapabilities: () => query.getCapabilities() as SdkCapabilities,
	};
}

const workflowGateTransactions = new WeakMap<object, Map<string, Promise<void>>>();

async function withWorkflowGateTransaction<T>(
	workflowGate: object,
	gateId: string,
	work: () => Promise<T>,
): Promise<T> {
	let chains = workflowGateTransactions.get(workflowGate);
	if (!chains) {
		chains = new Map();
		workflowGateTransactions.set(workflowGate, chains);
	}
	const previous = chains.get(gateId) ?? Promise.resolve();
	const run = previous.then(work, work);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	chains.set(gateId, tail);
	try {
		return await run;
	} finally {
		if (chains.get(gateId) === tail) {
			chains.delete(gateId);
			if (chains.size === 0) workflowGateTransactions.delete(workflowGate);
		}
	}
}

async function resolveSdkWorkflowGate(
	ctx: ExtensionContext,
	operation: "workflow.gate_answer" | "workflow.plan_approve",
	id: string,
	answer: unknown,
	expectedSessionId: string | undefined,
	idempotencyKey: string,
	canResolve: () => boolean,
	options: { executionApprovalVerified?: boolean } = {},
): Promise<unknown> {
	if (!canResolve())
		throw Object.assign(new Error("Workflow gate is no longer answerable."), { code: "resource_gone" });
	if (expectedSessionId !== undefined && expectedSessionId !== ctx.sessionManager.getSessionId())
		throw Object.assign(new Error("Workflow gate session does not match this endpoint."), { code: "resource_gone" });
	if (expectedSessionId === undefined) logger.warn("workflow_control_missing_expected_session_id", { operation });
	const workflowGate = ctx.workflowGate;
	const resolveGate = workflowGate?.resolveGate;
	const recoverAcceptedGates = workflowGate?.recoverAcceptedGates;
	const lookupCompletedResolution = workflowGate?.lookupCompletedResolution;
	const prepareTerminalization = workflowGate?.prepareTerminalization;
	const clearPreparedTerminalization = workflowGate?.clearPreparedTerminalization;
	if (
		!workflowGate ||
		typeof resolveGate !== "function" ||
		typeof recoverAcceptedGates !== "function" ||
		typeof lookupCompletedResolution !== "function" ||
		typeof prepareTerminalization !== "function" ||
		typeof clearPreparedTerminalization !== "function"
	)
		throw Object.assign(new Error("Workflow gates are unavailable for this session."), { code: "resource_gone" });
	const pendingGate = workflowGate.listPendingGates?.().find(gate => gate.gate_id === id);
	const executionApprovalGate =
		pendingGate !== undefined &&
		((pendingGate.stage === "deep-interview" && pendingGate.kind === "execution") ||
			(pendingGate.stage === "ralplan" && pendingGate.kind === "approval"));
	if (executionApprovalGate && options.executionApprovalVerified !== true) {
		throw Object.assign(
			new Error("Execution approval gates require authenticated human-origin proof from a trusted local client."),
			{ code: "operation_prohibited" },
		);
	}
	const response = { gate_id: id, answer, idempotency_key: idempotencyKey };
	const resolutionOptions =
		executionApprovalGate && options.executionApprovalVerified === true
			? { resolutionOrigin: { kind: "human_approval" as const, channel: "sdk" as const } }
			: undefined;
	return await withWorkflowGateTransaction(workflowGate, id, async () => {
		if (!canResolve())
			throw Object.assign(new Error("Workflow gate is no longer answerable."), { code: "resource_gone" });
		const completed = lookupCompletedResolution.call(workflowGate, response);
		if (completed.kind === "completed") return completed.resolution;
		if (completed.kind === "accepted_incomplete") {
			try {
				await recoverAcceptedGates.call(workflowGate);
			} catch {
				throw Object.assign(new Error("Workflow gate resolution outcome is uncertain."), {
					code: "terminal_uncertain",
				});
			}
			const recovered = lookupCompletedResolution.call(workflowGate, response);
			if (recovered.kind === "completed") return recovered.resolution;
			throw Object.assign(new Error("Workflow gate resolution outcome is uncertain."), {
				code: "terminal_uncertain",
			});
		}
		const proofOwner = {};
		if (!prepareTerminalization.call(workflowGate, id, "not_published", proofOwner))
			throw Object.assign(new Error("Workflow gate is no longer answerable."), { code: "resource_gone" });
		try {
			const resolution = await resolveGate.call(workflowGate, response, resolutionOptions);
			if ((resolution as { status?: unknown }).status === "rejected")
				clearPreparedTerminalization.call(workflowGate, id, proofOwner);
			return resolution;
		} catch (error) {
			const completedAfterFailure = lookupCompletedResolution.call(workflowGate, response);
			if (completedAfterFailure.kind === "completed") return completedAfterFailure.resolution;
			if (completedAfterFailure.kind === "accepted_incomplete") {
				try {
					await recoverAcceptedGates.call(workflowGate);
				} catch {
					throw Object.assign(new Error("Workflow gate resolution outcome is uncertain."), {
						code: "terminal_uncertain",
					});
				}
				const recovered = lookupCompletedResolution.call(workflowGate, response);
				if (recovered.kind === "completed") return recovered.resolution;
				throw Object.assign(new Error("Workflow gate resolution outcome is uncertain."), {
					code: "terminal_uncertain",
				});
			}
			const stillPending = workflowGate.listPendingGates?.().some(gate => gate.gate_id === id) === true;
			if (stillPending) clearPreparedTerminalization.call(workflowGate, id, proofOwner);
			else workflowGate.quarantineGate?.(id);
			throw error;
		}
	});
}

/** Compound failure-plus-terminal recovery intent for a rejected submission:
 * the deadline manager's replay re-records this cause before agent_end so the
 * abandoned prompt terminalizes failed, never terminal_ok (exact-head review). */
function rejectionRecoveryIntent(error: unknown): {
	code: string;
	message: string;
	providerDiagnostic?: ProviderDiagnostic;
} {
	// The recovery intent is persisted and surfaced through prompt status, so it
	// carries the sanitized classifier only — never a raw provider message
	// (exact-head review P1). The optional revalidated diagnostic travels with it
	// because this intent is the only surviving copy of the failure once the
	// initial durable write and the inline re-record have both failed; dropping it
	// here silently downgrades the recovered terminal.
	return publishedPromptFailure(error);
}

/**
 * A provider can finish a stream with an assistant error message rather than
 * rejecting the prompt promise. The SDK extension receives the final agent_end
 * after retry/fallback policy has settled, so this is the safe boundary at which
 * to publish the additive failure diagnostic before terminal reconciliation.
 */
export function providerFailureFromAgentEnd(event: unknown):
	| {
			code: string;
			message: string;
			providerCode?: string;
			providerDiagnostic?: ProviderDiagnostic;
			localRefusal?: true;
	  }
	| undefined {
	try {
		if (!event || typeof event !== "object") return undefined;
		const messages = (event as { messages?: unknown }).messages;
		if (!Array.isArray(messages)) return undefined;
		const lastAssistant = [...messages]
			.reverse()
			.find(
				message => message && typeof message === "object" && (message as { role?: unknown }).role === "assistant",
			);
		if (!lastAssistant || typeof lastAssistant !== "object") return undefined;
		const assistant = lastAssistant as {
			stopReason?: unknown;
			errorMessage?: unknown;
			errorKind?: unknown;
			errorStatus?: unknown;
			errorCode?: unknown;
			transportFailure?: { status?: unknown; providerCode?: unknown };
		};
		let stopReason: unknown;
		try {
			stopReason = assistant.stopReason;
		} catch {
			return undefined;
		}
		if (stopReason !== "error") return undefined;
		// Admission and dispatch both mark local refusals; a provider's errorCode alone is not evidence.
		if (isLocalModelRefusal(lastAssistant)) {
			const refusal = {
				code: MODEL_UNAVAILABLE_CODE,
				message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
				localRefusal: true as const,
			};
			markLocalModelRefusal(refusal);
			return refusal;
		}
		let errorKind: unknown;
		try {
			errorKind = assistant.errorKind;
		} catch {
			return undefined;
		}
		if (errorKind === "local_snapshot_failure" || errorKind === "local_buffer_overflow") return undefined;
		if (errorKind === "local_empty_response")
			return {
				code: "empty_response",
				message: PROMPT_FAILURE_MESSAGE_SUBMISSION,
			};
		let errorMessage: unknown;
		try {
			errorMessage = assistant.errorMessage;
		} catch {
			return undefined;
		}
		// Agent-local malformed-tool and composer policy circuit breakers also use
		// stopReason=error, but they are not provider failures and must not be
		// reported as provider_rejected to SDK callers.
		if (
			typeof errorMessage === "string" &&
			(errorMessage.includes("Composer bash policy blocked repository file I/O again") ||
				errorMessage.includes("consecutive turns of malformed tool calls"))
		)
			return undefined;
		let status: number | undefined;
		try {
			const errorStatus = assistant.errorStatus;
			if (typeof errorStatus === "number" && Number.isSafeInteger(errorStatus)) status = errorStatus;
		} catch {
			// A malformed errorStatus is equivalent to a statusless provider error.
		}
		if (status === undefined) {
			try {
				const transportStatus = assistant.transportFailure?.status;
				if (typeof transportStatus === "number" && Number.isSafeInteger(transportStatus)) status = transportStatus;
			} catch {
				// A throwing transport metadata accessor is also statusless.
			}
		}
		const providerCode = assistantFailureCode(assistant);
		// Additive only: the adapter's own bounded classification, revalidated
		// here. It never participates in choosing the primary code below.
		let providerDiagnostic: { providerDiagnostic?: ProviderDiagnostic } = {};
		try {
			providerDiagnostic = providerDiagnosticField(
				(assistant as { providerDiagnostic?: unknown }).providerDiagnostic,
			);
		} catch {
			// A throwing accessor leaves the failure undiagnosed, never unterminalized.
		}
		if (status === 402 || status === 429)
			return {
				code: `provider_http_${status}`,
				message: PROMPT_FAILURE_MESSAGE_SUBMISSION,
				...(providerCode !== undefined ? { providerCode } : {}),
				...providerDiagnostic,
			};
		if (status !== undefined)
			return {
				code: "provider_rejected",
				message: PROMPT_FAILURE_MESSAGE_SUBMISSION,
				...(providerCode !== undefined ? { providerCode } : {}),
				...providerDiagnostic,
			};
		return {
			code: "provider_rejected",
			message: PROMPT_FAILURE_MESSAGE_SUBMISSION,
			...(providerCode !== undefined ? { providerCode } : {}),
			...providerDiagnostic,
		};
	} catch {
		// Provider metadata is untrusted: an SDK/provider adapter may expose a
		// throwing getter while the lifecycle boundary still needs to terminalize.
		return undefined;
	}
}

interface PromptTerminalEvidence {
	content?: TurnResultContent;
	hasActivity: boolean;
}

function assistantMessageHasPromptActivity(assistant: object): boolean {
	const hasUsage = Object.hasOwn(assistant, "usage");
	const usage = hasUsage ? (assistant as { usage?: unknown }).usage : undefined;
	const hasTokenActivity =
		hasUsage &&
		usage !== null &&
		typeof usage === "object" &&
		!Array.isArray(usage) &&
		typeof (usage as { totalTokens?: unknown }).totalTokens === "number" &&
		Number.isFinite((usage as { totalTokens: number }).totalTokens) &&
		(usage as { totalTokens: number }).totalTokens > 0;
	if (hasTokenActivity) return true;
	const content = (assistant as { content?: unknown }).content;
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	return content.some(block => {
		if (block === null || typeof block !== "object") return false;
		const type = (block as { type?: unknown }).type;
		if (type === "text") {
			const text = (block as { text?: unknown }).text;
			return typeof text === "string" && text.trim().length > 0;
		}
		if (type === "thinking") {
			const thinking = (block as { thinking?: unknown }).thinking;
			return typeof thinking === "string" && thinking.trim().length > 0;
		}
		if (type === "redactedThinking") {
			const data = (block as { data?: unknown }).data;
			return typeof data === "string" && data.trim().length > 0;
		}
		if (type !== "toolCall") return false;
		const toolCall = block as {
			id?: unknown;
			name?: unknown;
			arguments?: unknown;
			incompleteArguments?: unknown;
			incompleteArgumentsReason?: unknown;
		};
		return (
			typeof toolCall.id === "string" &&
			toolCall.id.trim().length > 0 &&
			typeof toolCall.name === "string" &&
			toolCall.name.trim().length > 0 &&
			toolCall.arguments !== null &&
			typeof toolCall.arguments === "object" &&
			!Array.isArray(toolCall.arguments) &&
			(toolCall.incompleteArguments === undefined || toolCall.incompleteArguments === false) &&
			toolCall.incompleteArgumentsReason === undefined
		);
	});
}

function promptTerminalEvidenceFromAgentEnd(event: unknown): PromptTerminalEvidence {
	try {
		if (!event || typeof event !== "object") return { hasActivity: false };
		const messages = (event as { messages?: unknown }).messages;
		if (!Array.isArray(messages)) return { hasActivity: false };
		const assistants = messages.filter(
			(message): message is object =>
				message !== null && typeof message === "object" && (message as { role?: unknown }).role === "assistant",
		);
		const assistant = assistants.at(-1);
		if (!assistant) return { hasActivity: false };
		const hasActivity = assistants.some(assistantMessageHasPromptActivity);
		const content = (assistant as { content?: unknown }).content;
		if (typeof content === "string") {
			const bounded = sanitizeTurnResultContent(content);
			return { content: bounded, hasActivity };
		}
		if (Array.isArray(content)) {
			const text = content
				.filter(
					(block): block is { type: "text"; text: string } =>
						block !== null &&
						typeof block === "object" &&
						(block as { type?: unknown }).type === "text" &&
						typeof (block as { text?: unknown }).text === "string",
				)
				.map(block => block.text)
				.join("");
			return { content: sanitizeTurnResultContent(text), hasActivity };
		}
		return { content: sanitizeTurnResultContent(""), hasActivity };
	} catch {
		return { hasActivity: false };
	}
}

function createControlSurface(
	ctx: ExtensionContext,
	api: ExtensionAPI,
	reconciliation: InvocationReconciliation,
	onAccepted: (
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		connectionId: string | undefined,
		startsOwnTurn: boolean,
		sdkRunToken: string,
	) => void,
	armPromptDeadline: (correlation: InvocationCorrelation) => void,
	steerReconciliation: KindAwareReconciliation,
	imageUploads: PromptImageUploadStore | undefined,
	onPromotedTurn?: (
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		connectionId: string | undefined,
		sdkRunToken: string,
		promotion?: { startsOwnRun?: boolean; removed?: boolean },
	) => undefined | Promise<boolean>,
	policy?: SdkSurfacePolicy,
	settings?: Settings,
	configOverrides?: Map<string, unknown>,
	configRevision: { current: number } = { current: 0 },
	getRuntimeHost: () => SessionSdkHost | undefined = () => undefined,
	terminalAbortSeams?: SdkOnlyTerminalAbortSeams,
	terminalPublicationCapture?: {
		waiters?: Array<{ epoch: number; correlationKey?: string; resolve: (observed: boolean) => void }>;
	},
	activePromptOwnerHolder?: {
		connectionIds?: ReadonlySet<string>;
		lifecycleEpoch?: number;
		turnId?: string;
		awaitedHoldGeneration?: number;
	},
	retirePendingOwner?: (
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		leaseRelease?: "always" | "recover-failure" | "recover-terminal",
		failureIntent?: { code: string; message: string; providerDiagnostic?: ProviderDiagnostic },
	) => void,
	canResolveGate: () => boolean = () => true,
	trackGateResolution: <T>(resolution: Promise<T>) => Promise<T> = async resolution => await resolution,
	onInvocationCompletionReconciledForTests?: (kind: InvocationKind, correlation: InvocationCorrelation) => void,
	publishLifecycleFrame?: (frame: SdkFrame) => void,
	retainAcceptedImage?: (correlation: InvocationCorrelation, release: () => void) => void,
	settleAcceptedImageSubmission?: (correlation: InvocationCorrelation) => void,
	releaseAcceptedImage?: (correlation: InvocationCorrelation) => void,
	acceptedQueueCancellations: Map<string, AcceptedQueueCancellation> = new Map(),
	onQueuedRunStartFailed?: (
		kind: InvocationKind,
		correlation: InvocationCorrelation,
		failure: QueuedRunStartFailure,
	) => boolean,
	askEphemeralQuestion?: EphemeralQuestionRunner,
	/** Connections of accepted own-run submissions whose agent_start has not adopted them yet. */
	pendingRunOwnerConnectionIds?: () => ReadonlyArray<string | undefined>,
	/** Retains a supervised retry owner until a refused steer's durable rejection commits. */
	scheduleSteerRefusalRecovery?: (
		clientRef: string,
		error: unknown,
		correlation: InvocationCorrelation,
		onPersisted: () => void,
	) => void,
): ControlSurface {
	const normalizePromptImages = (value: unknown): ImageContent[] => {
		if (!Array.isArray(value)) return [];
		const normalized: ImageContent[] = [];
		for (const candidate of value) {
			if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
			const image = candidate as Record<string, unknown>;
			if (typeof image.data !== "string" || image.data.trim().length === 0) continue;
			if (image.mimeType !== undefined && typeof image.mimeType !== "string") continue;
			normalized.push({
				type: "image",
				data: image.data,
				mimeType: typeof image.mimeType === "string" && image.mimeType.length > 0 ? image.mimeType : "image/png",
			});
		}
		return normalized;
	};
	type InternalSendOptions = NonNullable<Parameters<ExtensionAPI["sendUserMessage"]>[1]> & {
		holdAwaitedJobs?: boolean;
		sdkRunCapability?: SdkRunCapability;
		expectedSdkRunToken?: string | null;
		/** undefined: unbounded; string: exact captured run; null: no active run, reject. */
		expectedPromptHandle?: string | null;
		onQueuedRunStartFailed?: (failure: QueuedRunStartFailure) => void;
	};
	type InternalSdkApi = Omit<ExtensionAPI, "sendUserMessage"> & {
		sendUserMessage: (
			content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
			options?: InternalSendOptions,
		) => Promise<void>;
	};
	const internalApi = api as InternalSdkApi;
	const sendSdkUserMessage = (
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
		options?: InternalSendOptions,
	): Promise<void> => internalApi.sendUserMessage(content, options);
	const surfacePolicy =
		policy ?? createSdkSurfacePolicyForContext(ctx, hasSdkWorkflowGateCapability(ctx.workflowGate));
	const typed = (operation: string, input: Record<string, unknown> = {}) =>
		ctx.sdkControl ? ctx.sdkControl(operation, input) : unavailable(operation)();
	const resolveModel = (id: string) => {
		const [provider, ...modelId] = id.split("/");
		const model =
			modelId.length > 0
				? ctx.modelRegistry.find(
						provider,
						modelId.join("/"),
						ctx.credentialSessionId ?? ctx.sessionManager.getSessionId(),
					)
				: ctx.modelRegistry
						.getAll(ctx.credentialSessionId ?? ctx.sessionManager.getSessionId())
						.find(candidate => candidate.id === id);
		if (!model) throw Object.assign(new Error(`Model ${id} was not found.`), { code: "invalid_input" });
		return model;
	};
	/**
	 * Route a synthetic `gajae-code/<profile>` model selection into the
	 * session-scoped activation transaction. ACP model selection never writes a
	 * global profile default; persistence remains an explicit TUI choice. Only
	 * an absent or `off` thinking level is forwarded (synthetic rows advertise
	 * `validLevels: ["off"]`); any other level is rejected before admission.
	 * A user-defined provider under the reserved namespace fails closed rather
	 * than being shadowed. With a thinking level the typed host surface returns
	 * the pinned `DefaultModelSelectionResult`-shaped result.
	 */
	const setSyntheticModel = async (id: string, requestedThinkingLevel: unknown) => {
		const hasLevel = requestedThinkingLevel !== undefined;
		const thinkingLevel =
			typeof requestedThinkingLevel === "string" ? parseThinkingLevel(requestedThinkingLevel) : undefined;
		if (
			hasLevel &&
			(!thinkingLevel || thinkingLevel === ThinkingLevel.Inherit || thinkingLevel !== ThinkingLevel.Off)
		)
			throw syntheticModelInputError('model.set thinkingLevel for a synthetic profile must be "off".');
		const profiles = ctx.modelRegistry.getModelProfiles();
		const resolved = resolveSyntheticModelSelection(id, profiles, ctx.modelRegistry.getError?.());
		if (syntheticNamespaceCollision(ctx.modelRegistry.getAll(), ctx.modelRegistry.getConfiguredProviderIds?.() ?? []))
			throw syntheticModelInputError(
				`The ${SYNTHETIC_PROVIDER_ID} namespace is reserved; synthetic preset selection is disabled while a provider of the same name is configured.`,
			);
		const setDefaultModelProfile = ctx.setDefaultModelProfile;
		if (!setDefaultModelProfile) return unavailable("model.set")();
		await setDefaultModelProfile(resolved.canonicalName, {
			persistDefault: false,
			...(hasLevel ? { thinkingLevelOverride: ThinkingLevel.Off } : {}),
		});
		return hasLevel
			? {
					provider: SYNTHETIC_PROVIDER_ID,
					modelId: resolved.canonicalName,
					thinkingLevel: ThinkingLevel.Off,
				}
			: { changed: true };
	};
	const newCorrelation = () => ({ commandId: crypto.randomUUID(), turnId: crypto.randomUUID() });
	const pendingPreflights = new Map<string, Set<() => undefined | boolean>>();
	// The SDK connection that accepted the currently active prompt/skill, if
	// any: terminal aborts are requester-scoped, so another connection must
	// never stop it, and an agent-initiated turn (monitor/cron follow-up) has
	// no owner — every client is refused (review thread P1). Shared with the
	// runtime extension so agent_end clears it: a stale owner must not
	// authorize its old client against a later turn it did not submit (review
	// thread P1).
	const activePromptOwner = activePromptOwnerHolder ?? {
		connectionIds: new Set<string>(),
		lifecycleEpoch: 0,
		turnId: undefined,
		awaitedHoldGeneration: 0,
	};
	const currentRequesterPreflights = (): Set<() => void> => {
		const key = sdkControlRequesterContext.getStore() ?? "";
		let pending = pendingPreflights.get(key);
		if (!pending) {
			pending = new Set();
			pendingPreflights.set(key, pending);
		}
		return pending;
	};
	const cancelAcceptedQueueSubmissions = async (
		connectionId: string | undefined,
		admittedRequests: readonly AcceptedQueueCancellation[] = [...acceptedQueueCancellations.values()],
	): Promise<AcceptedQueueCancellationResult> => {
		const result: AcceptedQueueCancellationResult = { removed: false, consumed: false, unconfirmed: false };
		if (connectionId === undefined) return result;
		const owned = admittedRequests.filter(
			request => request.connectionId === connectionId && request.accepted && request.queueCandidate,
		);
		for (const request of owned) {
			let disposition = request.disposition;
			if (disposition === "queued") {
				request.controller.abort();
				disposition = request.disposition;
				if (disposition === "queued") {
					const timedOut = Promise.withResolvers<AcceptedQueueDisposition>();
					const timer = setTimeout(() => timedOut.resolve("teardown"), SDK_ONLY_QUEUE_CANCELLATION_WAIT_MS);
					timer.unref();
					try {
						disposition = await Promise.race([request.dispositionPromise, timedOut.promise]);
					} finally {
						clearTimeout(timer);
					}
				}
			}
			if (disposition === "removed") {
				if (await request.removalTerminalization) result.removed = true;
				else result.unconfirmed = true;
			} else if (disposition === "consumed" || disposition === "promoted") {
				result.consumed = true;
			} else if (disposition === "teardown") {
				result.unconfirmed = true;
			}
		}
		return result;
	};
	const requesterOwnsActiveRun = (connectionId: string | undefined): boolean => {
		if (connectionId === undefined) return false;
		const seamOwner = terminalAbortSeams?.getActivePromptOwnerConnectionId?.();
		return seamOwner === undefined
			? (activePromptOwner.connectionIds?.has(connectionId) ?? false)
			: seamOwner === connectionId;
	};
	// An accepted own-run prompt is adopted as the active owner only at its
	// agent_start. Between acceptance and that start the session is already busy
	// with the requester's own work, so it may still replace it. Foreign pending
	// work, or any run another connection or the host owns, is never replaced.
	const requesterOwnsReplaceableWork = (connectionId: string): boolean => {
		if (requesterOwnsActiveRun(connectionId)) return true;
		const seamOwner = terminalAbortSeams?.getActivePromptOwnerConnectionId?.();
		if (seamOwner !== undefined || (activePromptOwner.connectionIds?.size ?? 0) > 0) return false;
		const pendingOwners = pendingRunOwnerConnectionIds?.() ?? [];
		return pendingOwners.length > 0 && pendingOwners.every(owner => owner === connectionId);
	};
	const normalizeClientRef = (clientRef: string | undefined): string | undefined => {
		if (clientRef === undefined) return undefined;
		const trimmed = clientRef.trim();
		if (!trimmed || trimmed.length > 128)
			throw markRefusalNotAdmitted(
				Object.assign(new Error("clientRef must be a non-empty string of at most 128 characters."), {
					code: "invalid_input",
				}),
			);
		return trimmed;
	};
	const submit = async (
		kind: InvocationKind,
		clientRef: string | undefined,
		run: (options: {
			sdkRunCapability: SdkRunCapability;
			preflightSignal: AbortSignal;
			onPreflightAccepted: () => void;
			onPreflightAcceptCommit: () => Promise<void>;
			/** Internal disposition before a queued submission is actually consumed. */
			onDispatchDisposition: (promotion: { startsOwnRun: boolean }) => void;
			/** Fired when a queued submission (steering or follow-up) is promoted to its own run (SDK ownership correlation). */
			onQueuedPromoted: (promotion?: { startsOwnRun?: boolean; removed?: boolean }) => void;
			onQueuedRunStartFailed: (failure: QueuedRunStartFailure) => void;
			queuedAtDispatch: boolean;
		}) => Promise<unknown>,
		acceptedFields?: () => Record<string, unknown>,
		allowCompletionFallback = false,
		alwaysQueued = false,
		onCreated?: (correlation: InvocationCorrelation) => void,
	): Promise<unknown> => {
		// Capture the REQUESTING connection at admission: a terminal abort from
		// another SDK connection must never stop the prompt this one accepts
		// (review thread P1).
		const requesterConnectionId = sdkControlRequesterContext.getStore();
		const retainedClientRef = normalizeClientRef(clientRef);
		const correlation = newCorrelation();
		// Preflight (a pre-prompt compaction, for example) can outlast the client's
		// acknowledgement budget; the admission stays observable until it settles.
		try {
			reconciliation.admit(kind, retainedClientRef, correlation);
		} catch (error) {
			throw markRefusalNotAdmitted(error);
		}
		onCreated?.(correlation);
		const sdkRunToken = `${correlation.commandId}:${correlation.turnId}`;
		const sdkRunCapability = createSdkRunCapability(sdkRunToken);
		const publishTerminal = (outcome: InvocationOutcome): void => {
			releaseAcceptedImage?.(correlation);
			retireAcceptedQueueCancellation(acceptedQueueCancellations, correlation);
			publishLifecycleFrame?.({
				type: "agent_end",
				sessionId: ctx.sessionManager.getSessionId(),
				...correlation,
				outcome,
			});
		};
		const publishFailure = (error: unknown): void => {
			const failure = sanitizePromptFailureRecord(error);
			publishLifecycleFrame?.({
				type: "agent_failed",
				sessionId: ctx.sessionManager.getSessionId(),
				...correlation,
				error: failure,
			});
			publishTerminal(canonicalFailedOutcome(failure));
		};
		const preflight = Promise.withResolvers<void>();
		const preflightController = new AbortController();
		const queueDisposition = Promise.withResolvers<AcceptedQueueDisposition>();
		const queueCancellation: AcceptedQueueCancellation = {
			correlation,
			connectionId: requesterConnectionId,
			controller: preflightController,
			accepted: false,
			queueCandidate: false,
			disposition: "preflight",
			dispositionPromise: queueDisposition.promise,
			resolveDisposition: queueDisposition.resolve,
			ExecutionStarted: false,
		};
		let accepted = false;
		let settled = false;
		let submission: Promise<unknown> | undefined;
		let unregisteredOnExecutionStart = false;
		const cancelPreflight = (): boolean => {
			preflightController.abort();
			// Issue #7853: Check if execution has started. Only return true if the submission
			// is still in the preflight phase (accepted but NOT started). Once execution starts
			// (at agent_start), we cannot cancel the preflight anymore.
			const cancellationRecord = acceptedQueueCancellations.get(`${correlation.commandId}:${correlation.turnId}`);
			if (cancellationRecord?.ExecutionStarted === true) {
				// Execution has started; cannot cancel preflight after agent_start has fired.
				// Unregister this callback so it won't be called again.
				if (!unregisteredOnExecutionStart) {
					unregisteredOnExecutionStart = true;
					const requesterPreflights = currentRequesterPreflights();
					requesterPreflights.delete(cancelPreflight);
				}
				return false; // Cannot cancel; execution has already started
			}
			if (accepted) {
				// The preflight was accepted (durable write succeeded) and execution has NOT started yet.
				// The signal is now aborted, which interrupts the preflight. This is a successful cancellation.
				return true;
			}
			if (settled) return false; // Already settled and not accepted, didn't cancel
			settled = true;
			preflight.reject(
				Object.assign(new Error("Prompt preflight was cancelled before execution."), {
					code: "busy",
					admitted: false as const,
				}),
			);
			return true; // Successfully cancelled
		};
		const requesterPreflights = currentRequesterPreflights();
		requesterPreflights.add(cancelPreflight);
		const accept = async (): Promise<void> => {
			if (settled) return;
			// startsOwnTurn is captured from the pre-dispatch idle snapshot (see
			// below): re-reading ctx.isIdle() here would observe the session as
			// already streaming, because the production AgentSession begins its
			// in-flight bookkeeping before the preflight acceptance callback
			// (review thread P1).
			try {
				await reconciliation.noteAccepted(kind, correlation, retainedClientRef);
				accepted = true;
				queueCancellation.accepted = true;
				if (queueCancellation.queueCandidate) queueCancellation.disposition = "queued";
				settled = true;
				if (kind === "prompt" && startsOwnTurn) armPromptDeadline(correlation);
				// The accepted submission does NOT own the active turn until its run
				// actually STARTS: the connection is carried on the pending entry and
				// associated at agent_start instead (review thread P1).
				onAccepted(kind, correlation, requesterConnectionId, startsOwnTurn, sdkRunToken);
				preflight.resolve();
			} catch (error) {
				settled = true;
				preflight.reject(error);
				throw error;
			}
		};
		// Snapshot before run(): if the session is streaming when the submission starts,
		// sendUserMessage will divert to steer-queue and resolve before the turn runs.
		// Re-reading ctx.isIdle() after run() would race — accept() does async fs I/O that
		// yields, so isStreaming can flip during the persist window.
		// Queued when the submission is always-queued or the session is NOT idle; the
		// optional chaining keeps harness contexts without isIdle working (the branch
		// model treats an absent isIdle as idle).
		const queuedAtDispatch = alwaysQueued || ctx.isIdle?.() === false;
		// Decide whether this submission ever starts its OWN turn from the SAME
		// pre-dispatch snapshot: a plain prompt accepted while another turn
		// streams is queued as STEERING and consumed inside the current run — it
		// emits no agent_start, so its pending entry would be wrongly consumed
		// (and its connection associated as owner) by a later agent-initiated
		// monitor/cron turn (review thread P1). A follow-up is ALWAYS queued
		// (never started inline): its ownership entry is created only when the
		// queued follow-up is actually promoted to a run (review thread P1).
		// Skills always start their own invocation; a plain prompt starts one
		// only when idle at dispatch time.
		const startsOwnTurn = kind === "skill" || (kind === "prompt" && !alwaysQueued && !queuedAtDispatch);
		queueCancellation.queueCandidate = queuedAtDispatch;
		if (queuedAtDispatch && queueCancellation.accepted) queueCancellation.disposition = "queued";
		if (kind === "prompt" || kind === "skill")
			acceptedQueueCancellations.set(`${correlation.commandId}:${correlation.turnId}`, queueCancellation);
		let promotionStartsOwnRun: boolean | undefined;
		let queuedRunStartRefused = false;
		try {
			submission = Promise.resolve(
				run({
					onPreflightAccepted: () => void accept().catch(() => undefined),
					preflightSignal: preflightController.signal,
					sdkRunCapability,
					onPreflightAcceptCommit: accept,
					onDispatchDisposition: promotion => {
						if (queuedRunStartRefused) return;
						promotionStartsOwnRun = promotion.startsOwnRun;
						if (promotion.startsOwnRun === false) {
							queueCancellation.queueCandidate = true;
							if (queueCancellation.accepted) queueCancellation.disposition = "queued";
							// Dispatch-race diversion (#4668 review P1): the idle snapshot leased
							// this prompt at acceptance, but it was actually diverted into the
							// in-flight run's steering queue. While it sits queued — legitimately
							// waiting behind a long turn — nothing renews that lease, so it would
							// false-fire prompt_deadline_exceeded before consumption. Drop the
							// acceptance-anchored lease and pending entry now; the real
							// consumption boundary (onQueuedPromoted) re-leases and re-owns it.
							retirePendingOwner?.(kind, correlation, "always");
						}
					},
					// A queued submission (busy-accepted steering, or a follow-up) that
					// is later PROMOTED to its own run needs its pending ownership entry
					// created at promotion so the submitting connection can
					// terminal-abort that turn (review threads P1/P2).
					onQueuedPromoted: (promotion?: { startsOwnRun?: boolean; removed?: boolean }) => {
						if (queuedRunStartRefused) return;
						promotionStartsOwnRun = promotion?.startsOwnRun;
						if (promotion?.removed) {
							queueCancellation.disposition = "removed";
							queueCancellation.removalTerminalization = (async () => {
								try {
									return (
										(await onPromotedTurn?.(
											kind,
											correlation,
											requesterConnectionId,
											sdkRunToken,
											promotion,
										)) === true
									);
								} catch (error) {
									queueCancellation.removalFailure = error;
									logger.error("SDK queued prompt terminal publication failed", {
										commandId: correlation.commandId,
										turnId: correlation.turnId,
										error: String(error),
									});
									return false;
								}
							})();
							queueCancellation.resolveDisposition("removed");
							return;
						}
						if (queueCancellation.queueCandidate) {
							queueCancellation.disposition = promotion?.startsOwnRun === false ? "consumed" : "promoted";
							queueCancellation.resolveDisposition(queueCancellation.disposition);
						}
						void onPromotedTurn?.(kind, correlation, requesterConnectionId, sdkRunToken, promotion);
					},
					onQueuedRunStartFailed: failure => {
						if (
							queuedRunStartRefused ||
							!accepted ||
							!queueCancellation.queueCandidate ||
							failure.disposition !== "not-started"
						)
							return;
						// Only the private Core decision for this selected queue entry is proof.
						// The lifecycle owner rejects contradictory decisions after adoption.
						queuedRunStartRefused = onQueuedRunStartFailed?.(kind, correlation, failure) === true;
						if (queuedRunStartRefused) {
							queueCancellation.disposition = "consumed";
							queueCancellation.resolveDisposition("consumed");
						}
					},
					queuedAtDispatch,
				}),
			);
			void submission.then(
				result => {
					settleAcceptedImageSubmission?.(correlation);
					if (queuedRunStartRefused) return;
					if (settled) {
						// A resolved submission after preflight acceptance means the work is over
						// for every kind. `noteTransition` ignores an already-terminal record, so
						// terminalizing here is safe — unless the submission resolved at queue time
						// (followUp, or a prompt diverted to steer while streaming), in which case
						// the turn's own lifecycle events drive terminalization.
						// Dispatch-race P1: queuedAtDispatch is the pre-dispatch snapshot;
						// a delayed preflight diverted to steering fires onQueuedPromoted
						// with startsOwnRun:false and is now attached to the in-flight run.
						// Do not terminalize from the stale snapshot — the run will.
						// Remember actual diversion even after own-run promotion changes
						// promotionStartsOwnRun: enqueue completion is still not run completion.
						if (!queueCancellation.queueCandidate && promotionStartsOwnRun !== false) {
							// The accepted work settled without its own run still pending:
							// retire the pending ownership entry (and with it the
							// acceptance-anchored deadline lease, #4668 review) BEFORE
							// terminalizing. A stale entry would otherwise be drained by
							// a later agent_start and hand this connection ownership of
							// a turn it did not start. No-op when agent_start already
							// drained the entry.
							retirePendingOwner?.(kind, correlation);
							const attemptTerminalization = async (remaining: number): Promise<void> => {
								try {
									const before = reconciliation.lookup(kind, correlation) as {
										status?: string;
									};
									const alreadyTerminal = before.status === "terminal_ok" || before.status === "failed";
									await reconciliation.noteTransition(kind, correlation, {
										type: "agent_end",
										...(typeof result === "string" ? { content: sanitizeTurnResultContent(result) } : {}),
									});
									onInvocationCompletionReconciledForTests?.(kind, correlation);
									if (!alreadyTerminal) {
										const settledRecord = reconciliation.lookup(kind, correlation) as {
											status?: string;
											outcome?: unknown;
											error?: { code?: unknown; message?: unknown };
										};
										const outcome = canonicalTerminalOutcome(settledRecord.outcome, settledRecord.error);
										if (outcome?.kind === "failed")
											publishFailure(sanitizeDurablePromptFailure(settledRecord.error ?? outcome));
										else if (outcome) publishTerminal(outcome);
									}
									retirePendingOwner?.(kind, correlation, "always");
								} catch (transitionError) {
									if (kind === "prompt" || kind === "skill") {
										retirePendingOwner?.(kind, correlation, "recover-terminal");
										return;
									}
									if (remaining <= 1) {
										logger.error(
											"SDK skill completion exhausted terminal retries; continuing scheduled recovery",
											{
												kind,
												commandId: correlation.commandId,
												turnId: correlation.turnId,
												error: sanitizePromptFailure(transitionError),
											},
										);
										await Bun.sleep(1_000);
										return attemptTerminalization(remaining);
									}
									await Bun.sleep(1_000);
									return attemptTerminalization(remaining - 1);
								}
							};
							void attemptTerminalization(3);
						}
						return;
					}
					if (allowCompletionFallback) {
						void accept().catch(() => undefined);
						return;
					}
					settled = true;
					preflight.reject(
						Object.assign(new Error("Prompt submission completed without preflight acceptance."), {
							code: "busy",
						}),
					);
				},
				error => {
					settleAcceptedImageSubmission?.(correlation);
					if (queuedRunStartRefused) return;
					if (settled) {
						releaseAcceptedImage?.(correlation);
						retireAcceptedQueueCancellation(acceptedQueueCancellations, correlation);
						// The submission promise rejects after preflight acceptance only when the
						// work itself is over (provider stream interrupt, abort, queue failure).
						// The accepted run never started (agent_start never fired), so its pending
						// entry must be retired — otherwise a later agent-initiated
						// monitor/cron turn's agent_start would shift the stale entry and
						// associate the failed submission's connection as owner (review
						// thread P1).
						retirePendingOwner?.(kind, correlation);
						// agent_failed alone is diagnostic-only (agent_end is the
						// terminal boundary), so the failure reason is recorded first
						// and the same submission is then terminalized as failed.
						// Terminalizing only with agent_failed would leave the record
						// accepted forever — exactly the #4668 zero-activity strand.
						void (async () => {
							// Compound failure+terminal recovery, kind-aware (exact-head review P1):
							// the reason must be durable BEFORE the boundary or the rejection reads
							// terminal_ok. Prompts hand the compound intent to the deadline manager
							// (which also retires pending ownership at expiry). Skills have NO lease,
							// so their recovery owner is this bounded in-place retry loop: the same
							// order, retried, until both writes land or the budget is spent.
							const attemptRejectionTerminalization = async (remaining: number): Promise<void> => {
								// AgentSession can reject cleanup after its durable terminal was published.
								// That rejection is diagnostic, not another outcome for this correlation.
								const record = reconciliation.lookup(kind, correlation) as { status?: string };
								if (record.status === "terminal_ok" || record.status === "failed") {
									logger.warn("SDK submission cleanup failed after terminal publication", {
										kind,
										commandId: correlation.commandId,
										turnId: correlation.turnId,
										error: sanitizePromptFailure(error),
									});
									retirePendingOwner?.(kind, correlation, "always");
									return;
								}
								try {
									await reconciliation.noteTransition(kind, correlation, { type: "agent_failed", error });
								} catch {
									if (kind === "prompt" || kind === "skill") {
										retirePendingOwner?.(
											kind,
											correlation,
											"recover-failure",
											rejectionRecoveryIntent(error),
										);
										return;
									}
									if (remaining <= 1) {
										// Budget exhausted but NEVER park inert (exact-head review P1): a
										// skill has no deadline lease, so this loop is its only recovery
										// owner. Log the sanitized classifier and keep a live scheduled retry
										// so the accepted record terminalizes eventually instead of stranding
										// accepted forever.
										logger.error(
											"SDK skill rejection exhausted its failure-reason retries; continuing scheduled recovery",
											{
												kind,
												commandId: correlation.commandId,
												turnId: correlation.turnId,
												error: sanitizePromptFailure(error),
											},
										);
										await Bun.sleep(1_000);
										return attemptRejectionTerminalization(remaining);
									}
									await Bun.sleep(1_000);
									return attemptRejectionTerminalization(remaining - 1);
								}
								try {
									await reconciliation.noteTransition(kind, correlation, { type: "agent_end" });
									publishFailure(error);
								} catch (transitionError) {
									if (kind === "prompt" || kind === "skill") {
										retirePendingOwner?.(
											kind,
											correlation,
											"recover-failure",
											rejectionRecoveryIntent(error),
										);
									} else if (remaining > 1) {
										await Bun.sleep(1_000);
										return attemptRejectionTerminalization(remaining - 1);
									} else {
										logger.error(
											"SDK skill rejection exhausted its terminal retries; continuing scheduled recovery",
											{
												kind,
												commandId: correlation.commandId,
												turnId: correlation.turnId,
												error: sanitizePromptFailure(transitionError),
											},
										);
										await Bun.sleep(1_000);
										return attemptRejectionTerminalization(remaining);
									}
									logger.error("SDK accepted submission failed to terminalize after rejection", {
										kind,
										commandId: correlation.commandId,
										turnId: correlation.turnId,
										// Sanitized representation only: the raw transition error may
										// carry transport or filesystem detail (exact-head review P2).
										error: sanitizePromptFailure(transitionError),
									});
								}
							};
							void attemptRejectionTerminalization(3);
						})();
						return;
					}
					settled = true;
					preflight.reject(error);
				},
			);
			await preflight.promise;
			return {
				accepted: true,
				...correlation,
				...(retainedClientRef === undefined ? {} : { clientRef: retainedClientRef }),
				...(acceptedFields?.() ?? {}),
			};
		} catch (caught) {
			const uncertainQueued = isQueuedSubmissionUncertainError(caught);
			const error = accepted || uncertainQueued ? caught : markRefusalNotAdmitted(caught);
			if (!accepted) preflightController.abort();
			if (!submission) settleAcceptedImageSubmission?.(correlation);
			releaseAcceptedImage?.(correlation);
			retireAcceptedQueueCancellation(acceptedQueueCancellations, correlation);
			// An uncertain queued submission may still be delivered: keep its
			// admission reserved so turn.result continues reporting the same clientRef
			// until delivery or a terminal outcome resolves it, instead of recording
			// a definite non-admission that would let the harness retry it.
			if (!accepted && !uncertainQueued) reconciliation.release(kind, retainedClientRef, { cause: error });
			throw error;
		} finally {
			// Issue #7853: Keep the preflight in the set until the submission completes
			// or is aborted, so that a terminal abort can still cancel an accepted preflight.
			// Delete only happens after submission completes or abort successfully cancels it.
			const connectionId = sdkControlRequesterContext.getStore() ?? "";
			if (!submission) {
				// Cleanup synchronously when dispatch throws before submission is assigned:
				// imageUploads.redeem() throws before submission is created, leaving the
				// preflight callback in the set indefinitely.
				requesterPreflights.delete(cancelPreflight);
				if (requesterPreflights.size === 0 && pendingPreflights.get(connectionId) === requesterPreflights)
					pendingPreflights.delete(connectionId);
			}
			void submission?.then(
				() => {
					requesterPreflights.delete(cancelPreflight);
					if (requesterPreflights.size === 0 && pendingPreflights.get(connectionId) === requesterPreflights)
						pendingPreflights.delete(connectionId);
				},
				() => {
					requesterPreflights.delete(cancelPreflight);
					if (requesterPreflights.size === 0 && pendingPreflights.get(connectionId) === requesterPreflights)
						pendingPreflights.delete(connectionId);
				},
			);
		}
	};
	const terminalAbort = async (
		input: {
			mode: "terminal";
			scope?: "turn" | "owned";
			operator?: boolean;
			expectedSdkRunToken?: string;
			expectedTurnId?: string;
			expectedHoldGeneration?: number;
		},
		idempotencyKey?: string,
	): Promise<unknown> => {
		const scope = input.scope === "owned" ? "owned" : "turn";
		// Capture the steering snapshot at ADMISSION (before any durable
		// transaction): client steering admitted while the abort is in flight
		// classifies as post-snapshot and is preserved at abortPromptAndWait
		// (review thread P1).
		const steeringSnapshotToken = terminalAbortSeams?.captureTerminalAbortSteeringSnapshot?.();
		let steeringSnapshotConsumed = false;
		const terminalReservationLimit =
			terminalAbortSeams?.maxDurableTerminalReservationsForTests ?? MAX_DURABLE_TERMINAL_RESERVATIONS;
		try {
			// Hash the EXACT response payload this abort will return: the durable row
			// stores it at finalization so the response-state advance requires
			// equality instead of trusting a non-pending placeholder (review thread P2).
			const hashResult = (value: unknown): string =>
				crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
			const store = reconciliation.store;
			if (!store?.path || !terminalAbortSeams) {
				return {
					ok: true,
					selection: scope,
					turn: "no_store",
					terminal: "terminal_no_effect",
				};
			}
			const keyHash =
				typeof idempotencyKey === "string"
					? crypto.createHash("sha256").update(idempotencyKey).digest("hex")
					: undefined;
			const abortIdentity = terminalAbortIdentity(
				{
					mode: "terminal",
					scope,
					...(input.operator === true ? { operator: true } : {}),
					...(input.expectedSdkRunToken !== undefined ? { expectedSdkRunToken: input.expectedSdkRunToken } : {}),
					...(input.expectedTurnId !== undefined ? { expectedTurnId: input.expectedTurnId } : {}),
					...(input.expectedHoldGeneration !== undefined
						? { expectedHoldGeneration: input.expectedHoldGeneration }
						: {}),
				},
				input.operator === true,
			);
			if (!abortIdentity) throw new Error("Terminal abort identity is invalid after dispatch validation.");
			const inputHash = abortIdentity.inputHash;
			const stored = (record: SdkOnlyTerminalScopeRecord | SdkOnlyEvictedTerminalKeyEntry) => ({
				responseState: record.responseState ?? "pending",
				responsePayloadHash: record.responsePayloadHash ?? inputHash,
				terminalPublished: record.terminalPublished === true,
			});
			// The exact response a same-key retry delivers appends the replay envelope
			// (and, for uncertainty, the replay reason). The delivery hash check
			// requires exact equality, so the durable row must store BOTH the original
			// response hash (first write) and the replay-shaped hash (retry write) or a
			// successfully written replay could never advance a pending row to sent
			// (review thread P2).
			const replayShapedHash = (
				record: SdkOnlyTerminalScopeRecord,
				result: Record<string, unknown>,
				payloadHash: string,
			): string =>
				crypto
					.createHash("sha256")
					.update(
						JSON.stringify({
							...result,
							...(result.turn === "uncertain" && typeof result.reason === "string"
								? { reason: "replay_uncertain" }
								: {}),
							replay: {
								responseState: record.responseState ?? "pending",
								responsePayloadHash: payloadHash,
								terminalPublished: record.terminalPublished === true,
							},
						}),
					)
					.digest("hex");
			const replay = (): unknown => {
				const scopes = store.snapshotTerminalScopes();
				const existing = keyHash ? scopes.find(record => record.idempotencyKeyHash === keyHash) : undefined;
				if (existing) {
					if (existing.idempotencyInputHash !== inputHash)
						throw Object.assign(new Error("Idempotency key was reused with different input."), {
							code: "idempotency_conflict",
						});
					const persisted = stored(existing);
					if (existing.turnDisposition === "stopped") {
						const isPrefCancelled = existing.ownedWorkDisposition === "not_requested";
						const isPreflightPath =
							isPrefCancelled || (scope === "turn" && existing.ownedWorkDisposition === "uncertain");
						return {
							ok: true,
							selection: scope,
							turn: "stopped",
							...(scope === "owned"
								? {
										ownedWork: isPrefCancelled
											? "stopped"
											: existing.ownedWorkDisposition === "stopped"
												? "stopped"
												: "uncertain",
										automaticDelivery: "none",
										resumeOnOwnedCompletion: false,
									}
								: { ownedWork: "left_running", automaticDelivery: "enabled", resumeOnOwnedCompletion: true }),
							...(isPreflightPath
								? {
										reason: isPrefCancelled ? "preflight_cancelled" : "worker_unsettled",
									}
								: {}),
							replay: persisted,
						};
					}
					if (existing.turnDisposition === "no_effect")
						return {
							ok: true,
							selection: scope,
							turn: "no_active_turn",
							terminal: "terminal_no_effect",
							replay: persisted,
						};
					if (existing.turnDisposition === "no_effect_marker_failure")
						// The initial marker write failed before any destructive work;
						// replay the SAME no_effect result the request returned, never
						// a no_active_turn fabrication (review thread P2).
						return {
							ok: true,
							selection: scope,
							turn: "no_effect",
							terminal: "terminal_no_effect",
							replay: persisted,
						};
					if (existing.turnDisposition === "no_effect_reserved")
						// A no-effect reservation that may still transition to active: a
						// duplicate must never claim no_active_turn over a provisional row
						// (review thread P2).
						return {
							ok: true,
							selection: scope,
							turn: "uncertain",
							ownedWork: scope === "turn" ? "left_running" : "uncertain",
							automaticDelivery: scope === "turn" ? "enabled" : "none",
							resumeOnOwnedCompletion: scope === "turn",
							reason: "reservation_in_flight",
							replay: persisted,
						};
					return {
						ok: true,
						selection: scope,
						turn: "uncertain",
						ownedWork: scope === "turn" ? "left_running" : "uncertain",
						automaticDelivery: scope === "turn" ? "enabled" : "none",
						resumeOnOwnedCompletion: scope === "turn",
						reason: existing.turnDisposition === "pending" ? "replay_pending" : "replay_uncertain",
						replay: persisted,
					};
				}
				if (keyHash) {
					const tombstone = store.snapshotTerminalKeys().find(record => record.keyHash === keyHash);
					if (tombstone) {
						if (tombstone.inputHash !== inputHash)
							throw Object.assign(new Error("Idempotency key was reused with different input."), {
								code: "idempotency_conflict",
							});
						return tombstone.turnDisposition === "stopped"
							? (() => {
									const isPrefCancelled = tombstone.ownedWorkDisposition === "not_requested";
									const isPreflightPath =
										isPrefCancelled || (scope === "turn" && tombstone.ownedWorkDisposition === "uncertain");
									return {
										ok: true,
										selection: scope,
										turn: "stopped",
										...(scope === "owned"
											? {
													ownedWork: isPrefCancelled
														? "stopped"
														: tombstone.ownedWorkDisposition === "stopped"
															? "stopped"
															: "uncertain",
													automaticDelivery: "none",
													resumeOnOwnedCompletion: false,
												}
											: {
													ownedWork: "left_running",
													automaticDelivery: "enabled",
													resumeOnOwnedCompletion: true,
												}),
										...(isPreflightPath
											? { reason: isPrefCancelled ? "preflight_cancelled" : "worker_unsettled" }
											: {}),
										replay: stored(tombstone),
									};
								})()
							: tombstone.turnDisposition === "no_effect"
								? {
										ok: true,
										selection: scope,
										turn: "no_active_turn",
										terminal: "terminal_no_effect",
										replay: stored(tombstone),
									}
								: tombstone.turnDisposition === "no_effect_marker_failure"
									? {
											ok: true,
											selection: scope,
											turn: "no_effect",
											terminal: "terminal_no_effect",
											replay: stored(tombstone),
										}
									: {
											ok: true,
											selection: scope,
											turn: "uncertain",
											ownedWork: scope === "turn" ? "left_running" : "uncertain",
											automaticDelivery: scope === "turn" ? "enabled" : "none",
											resumeOnOwnedCompletion: scope === "turn",
											replay: stored(tombstone),
										};
					}
				}
				return undefined;
			};
			const prior = replay();
			if (prior !== undefined) return prior;
			const writeNoEffect = async (markerFailure = false): Promise<"ok" | "conflict"> => {
				try {
					await store.transactTerminalState(state => {
						// Atomic recheck: a concurrent request may have committed a
						// DIFFERENT input under this key after the earlier snapshot
						// check; appending a second same-key row would make later
						// replay's .find() by key hash ambiguous (review thread P2).
						const conflicting = state.scopes.find(record => keyHash && record.idempotencyKeyHash === keyHash);
						if (conflicting && conflicting.idempotencyInputHash !== inputHash)
							throw new SdkOnlyIdempotencyConflictError();
						// A SAME-input live row is durable replay authority (the original
						// in-flight abort's marker): never replace it with a no-effect
						// reservation, or the successful abort would replay later as
						// no_active_turn. Leave the store unchanged and let the caller
						// re-run the replay snapshot (review thread P2).
						if (conflicting) {
							existingReplay = conflicting;
							return { scopes: state.scopes, keys: state.keys };
						}
						// A concurrent admission may ALSO have evicted a same-key row into
						// the tombstone collection after this request's snapshot; recheck
						// keys so a different input can never install a fresh marker over
						// existing durable replay authority (review thread P2). A
						// same-input tombstone already carries the reservation: leave the
						// store unchanged and replay it.
						const tombstone = state.keys.find(record => keyHash && record.keyHash === keyHash);
						if (tombstone) {
							if (tombstone.inputHash !== inputHash) throw new SdkOnlyIdempotencyConflictError();
							existingReplay = tombstone;
							return { scopes: state.scopes, keys: state.keys };
						}
						const preBound: SdkOnlyTerminalScopeRecord[] = [
							...state.scopes.filter(record => !(keyHash && record.idempotencyKeyHash === keyHash)),
							{
								selection: scope,
								...(keyHash ? { idempotencyKeyHash: keyHash, idempotencyInputHash: inputHash } : {}),
								// A marker-failure reservation must replay as the SAME
								// no_effect result it was returned with, so one idempotency
								// key can never produce no_effect first and no_active_turn
								// after eviction/restart (review thread P2). The idle-abort
								// path writes a TRANSITIONAL reserved disposition: the
								// requester's prompt may become active while the reservation
								// is awaited, and a duplicate must never claim no_active_turn
								// over a provisional row — the reserved row is finalized to
								// plain no_effect only when the recheck confirms no active
								// turn (review thread P2).
								turnDisposition: markerFailure
									? "no_effect_marker_failure"
									: keyHash
										? "no_effect_reserved"
										: "no_effect",
								ownedWorkDisposition: "not_requested",
								automaticDeliveryDisposition: scope === "turn" ? "enabled" : "none",
								resumeOnOwnedCompletion: scope === "turn",
								turnContinuationFence: {
									state: "retained",
									abortedAttemptEpoch: 0,
									blockedContinuationIds: [],
									predecessorTombstones: [],
									ownedCompletionPolicy: scope === "turn" ? "enabled" : "disabled",
								},
								responseState: "pending",
								// marker_failure rows are FINAL as written (the abort returns the
								// public no_effect disposition immediately, no later
								// finalization), so store the public payload hash; idle
								// reservations are finalized by finalizeNoEffectReservation
								// (review thread P2). The replay-shaped hash is stored too so a
								// same-key retry's metadata-bearing replay can still advance the
								// row on delivery (review thread P2).
								responsePayloadHash: markerFailure
									? hashResult({
											ok: true,
											selection: scope,
											turn: "no_effect",
											terminal: "terminal_no_effect",
										})
									: inputHash,
								replayPayloadHash: markerFailure
									? hashResult({
											ok: true,
											selection: scope,
											turn: "no_effect",
											terminal: "terminal_no_effect",
											replay: {
												responseState: "pending",
												responsePayloadHash: hashResult({
													ok: true,
													selection: scope,
													turn: "no_effect",
													terminal: "terminal_no_effect",
												}),
												terminalPublished: false,
											},
										})
									: undefined,
								acceptedAt: Date.now(),
							},
						];
						return boundTerminalRetentionState(state.keys, preBound, terminalReservationLimit);
					});
					return "ok";
				} catch (error) {
					if (error instanceof SdkOnlyIdempotencyConflictError) return "conflict";
					throw error;
				}
			};
			// Finalize THIS abort's transitional no_effect_reserved reservation to
			// plain no_effect once the recheck confirms there is no active turn to
			// stop: a later same-key retry then replays the deterministic
			// no_active_turn result instead of reservation_in_flight uncertainty
			// (review thread P2). Only OUR row (exact key+input, still reserved) is
			// touched — a concurrent transition that already replaced it is left
			// alone. The EXACT final response payload hash is stored so the
			// response-state advance can require equality instead of trusting a
			// non-pending placeholder (review thread P2).
			const finalizeNoEffectReservation = async (result: {
				ok: boolean;
				selection: string;
				turn: string;
				terminal: string;
			}): Promise<void> => {
				if (!keyHash) return;
				const payloadHash = hashResult(result);
				// The same-key retry delivers the metadata-bearing replay envelope;
				// store its hash too so the retry's written response can advance the
				// finalized row (review thread P2).
				const replayPayloadHash = hashResult({
					...result,
					replay: { responseState: "pending", responsePayloadHash: payloadHash, terminalPublished: false },
				});
				try {
					await store.transactTerminalState(state => {
						const scopes: SdkOnlyTerminalScopeRecord[] = state.scopes.map(record =>
							record.idempotencyKeyHash === keyHash &&
							record.idempotencyInputHash === inputHash &&
							record.turnDisposition === "no_effect_reserved"
								? {
										...record,
										turnDisposition: "no_effect",
										responsePayloadHash: payloadHash,
										replayPayloadHash,
									}
								: record,
						);
						// Finalized reservations become evictable completed rows: apply
						// the SAME bounded retention as writeNoEffect so a burst of idle
						// aborts cannot grow the document (review thread P2).
						return boundTerminalRetentionState(state.keys, scopes, terminalReservationLimit);
					});
				} catch {
					// Best-effort: the row stays reserved (replays as uncertainty)
					// rather than failing the abort (review thread P2).
				}
			};
			// Finalize pending markers through the SAME bounded retention as the
			// admission writes: mapping pending rows to completed dispositions
			// (uncertain/stopped) must evict the oldest completed rows and retain
			// tombstones, or a burst of concurrent distinct-key aborts of one slow
			// turn leaves an arbitrarily large reconciliation document (review
			// thread P2).
			const transactBoundedTerminalScopes = async (
				mutate: (scopes: SdkOnlyTerminalScopeRecord[]) => SdkOnlyTerminalScopeRecord[],
			): Promise<void> => {
				await store.transactTerminalState(state => {
					return boundTerminalRetentionState(state.keys, mutate(state.scopes), terminalReservationLimit);
				});
			};
			const unconfirmedQueueTerminal = async (): Promise<unknown> => {
				const result = {
					ok: true,
					selection: scope,
					turn: "uncertain",
					ownedWork: scope === "turn" ? "left_running" : "uncertain",
					automaticDelivery: scope === "turn" ? "enabled" : "none",
					resumeOnOwnedCompletion: scope === "turn",
					reason: "queue_terminal_unconfirmed",
				};
				const payloadHash = hashResult(result);
				await transactBoundedTerminalScopes(scopes =>
					scopes.map(record =>
						(keyHash
							? record.idempotencyKeyHash === keyHash
							: record.turnContinuationFence.abortedAttemptEpoch === epoch) &&
						record.turnDisposition === "no_effect_reserved"
							? {
									...record,
									turnDisposition: "uncertain",
									responsePayloadHash: payloadHash,
									replayPayloadHash: replayShapedHash(record, result, payloadHash),
									terminalAt: Date.now(),
								}
							: record,
					),
				);
				return result;
			};
			const abortingConnectionId = sdkControlRequesterContext.getStore();
			const expectedTurnActive = (): boolean =>
				input.expectedSdkRunToken === undefined ||
				terminalAbortSeams.getActiveSdkRunToken?.() === input.expectedSdkRunToken;
			let handle = expectedTurnActive() ? terminalAbortSeams.getActivePromptHandle() : undefined;
			let epoch = expectedTurnActive() ? terminalAbortSeams.getTerminalTurnEpoch() : undefined;
			// Set when the no-effect reservation found an existing SAME-input row or
			// tombstone: the caller re-runs the replay snapshot instead of returning
			// a no-active result over the original row's replay authority (review
			// thread P2).
			let existingReplay: SdkOnlyTerminalScopeRecord | SdkOnlyEvictedTerminalKeyEntry | undefined;
			// Read the requester's preflight bucket WITHOUT creating one: an
			// abort-only request that returns via an early replay/marker path (which
			// never runs the bucket cleanup) must not leave an empty per-connection
			// entry behind — reconnecting clients would otherwise accumulate buckets
			// indefinitely (review thread P2).
			const requesterBucketKey = sdkControlRequesterContext.getStore() ?? "";
			const requesterPreflights = pendingPreflights.get(requesterBucketKey);
			// Snapshot the requester's preflight callbacks AT ADMISSION: a successor
			// turn.prompt pipelined by the same connection while the abort awaits
			// (e.g. the reconciliation transaction) must never be cancelled as part
			// of this abort — only the callbacks present when it was admitted are
			// its to cancel, mirroring the full-bus capture (review thread P1).
			const admittedRequesterPreflights = new Set(requesterPreflights ?? []);
			let preflightsCancelledByAbort = false;
			const cancelRequesterPreflights = () => {
				let actualCancellations = 0;
				for (const cancel of [...admittedRequesterPreflights]) {
					if (cancel()) {
						actualCancellations++;
					}
				}
				if (actualCancellations > 0) {
					// Issue #7853: Check if ANY cancellation record for this requester has
					// started execution. If so, we can't be certain the specific invocation
					// being aborted had its preflight cancelled—only mark stopped if the
					// requester's cancellations are all pre-execution and we have no other
					// active submissions with started execution on this connection.
					const requesterCancellations = [...acceptedQueueCancellations.values()].filter(
						r => r.connectionId === abortingConnectionId,
					);
					const hasStartedExecution = requesterCancellations.some(r => r.ExecutionStarted === true);
					if (!hasStartedExecution) {
						preflightsCancelledByAbort = true;
					}
					// Remove the admitted callbacks from the live set so a preflight
					// added by a LATER submission is untouched by this abort (and the
					// bucket cleanup below reflects what actually remains).
					for (const cancel of admittedRequesterPreflights) requesterPreflights?.delete(cancel);
					// The seam cancels the SESSION-WIDE preflight controller, so only
					// invoke it when NO OTHER connection has a pending admission: a
					// queued requester's abort must reject its own wrapper callback
					// (above) without cancelling another connection's active
					// preflight — the aborting requester's admission is already
					// rejected, so the session-wide abort is never required for it
					// (review thread P1).
					const otherConnectionPreflights = [...pendingPreflights.entries()].some(
						([bucket, callbacks]) => bucket !== requesterBucketKey && callbacks.size > 0,
					);
					if (!otherConnectionPreflights) terminalAbortSeams.cancelPendingPreflightForTerminalAbort();
				}
				if (requesterPreflights && requesterPreflights.size === 0) {
					// Abort-only lookups must not retain an empty per-connection bucket:
					// connections are ephemeral UUIDs and nothing else removes the
					// bucket when no prompt submission ever registered on it, so a
					// long-lived runtime handling aborts from reconnecting clients
					// would accumulate one entry per connection forever (review
					// thread P2).
					if (pendingPreflights.get(requesterBucketKey) === requesterPreflights)
						pendingPreflights.delete(requesterBucketKey);
				}
			};
			const returnNoActiveTurn = async () => {
				const result = {
					ok: true,
					selection: scope,
					turn: "no_active_turn",
					terminal: "terminal_no_effect",
				};
				await finalizeNoEffectReservation(result);
				return result;
			};
			const expectedRunTokenMismatch = (): boolean =>
				input.expectedSdkRunToken !== undefined &&
				terminalAbortSeams.getActiveSdkRunToken?.() !== input.expectedSdkRunToken;
			const conditionalIdentityMismatch = (): boolean =>
				expectedRunTokenMismatch() ||
				(input.expectedTurnId !== undefined && activePromptOwner.turnId !== input.expectedTurnId) ||
				(input.expectedHoldGeneration !== undefined &&
					(activePromptOwner.awaitedHoldGeneration ?? 0) !== input.expectedHoldGeneration);
			if (!handle || epoch === undefined) {
				if ((await writeNoEffect()) === "conflict") {
					throw Object.assign(new Error("Idempotency key was reused with different input."), {
						code: "idempotency_conflict",
					});
				}
				// A SAME-input row or tombstone existed while the reservation
				// awaited the store: it is durable replay authority, so replay its
				// stored result (stopped/pending/uncertain/no_effect) instead of
				// returning no_active_turn over it (review thread P2).
				if (existingReplay) {
					const replayed = replay();
					if (replayed !== undefined) return replayed;
				}
				// A stale conditional abort must be a definitive no-effect without
				// cancelling a separate pending prompt preflight (the active-owner
				// mismatch path returns before its cancellation too). Finalize the
				// no-effect reservation and return no_active_turn first.
				if (conditionalIdentityMismatch()) return await returnNoActiveTurn();
				cancelRequesterPreflights();
				// Operator authority overrides connection ownership only for a turn
				// observed at admission. It must never adopt a successor that starts
				// while the durable no-effect reservation is being written.
				if (input.operator === true) return await returnNoActiveTurn();
				// A prompt for this requester may have become ACTIVE while the
				// reservation awaited the filesystem transaction: its submit()
				// cleanup already removed the preflight callback, so cancelling here
				// saw an empty set and never reached the session cancellation seam —
				// and the durable no-effect row would prevent a same-key retry from
				// ever stopping the now-running prompt. Re-read the active prompt and
				// fall through to ACTIVE terminalization when it won the race
				// (review thread P1); the active-turn marker write replaces the
				// no-effect reservation.
				const recheckedHandle = expectedTurnActive() ? terminalAbortSeams.getActivePromptHandle() : undefined;
				const recheckedEpoch = expectedTurnActive() ? terminalAbortSeams.getTerminalTurnEpoch() : undefined;
				if (!recheckedHandle || recheckedEpoch === undefined) {
					// An accepted SDK queue owner is independent of the root prompt. Remove
					// only this requester's exact queued submissions, and do not claim the
					// root stopped; terminal success waits for each correlated removal
					// failure+terminal transaction to become durable.
					const queueCancellation = await cancelAcceptedQueueSubmissions(abortingConnectionId);
					if (queueCancellation.unconfirmed) return await unconfirmedQueueTerminal();
					return await returnNoActiveTurn();
				}
				handle = recheckedHandle;
				epoch = recheckedEpoch;
				// The requester's OWN prompt won the race: rebind the snapshot
				// to the current turn so the settlement classifies steering
				// admitted since admission as post-snapshot (review thread P1).
				if (steeringSnapshotToken !== undefined) {
					terminalAbortSeams?.rebindTerminalAbortSteeringSnapshot?.(steeringSnapshotToken);
				}
			}
			// Requester ownership: the active prompt belongs to the SDK connection
			// that accepted it. Another connection's terminal abort must not stop it
			// (review thread P1) — no-op with an idle reservation, mirroring the
			// per-connection selection of the full bus path. The owner is re-read
			// through the seam when provided (deterministic tests) and otherwise
			// from the runtime-tracked accepting connection.
			const currentOwnerConnectionIds = (): ReadonlySet<string> => {
				const seam = terminalAbortSeams.getActivePromptOwnerConnectionId?.();
				// The seam reports a single deterministic owner (test harnesses); the
				// runtime holder may carry every connection whose follow-up was
				// promoted into the current run (review thread P2).
				return seam === undefined ? (activePromptOwner.connectionIds ?? new Set<string>()) : new Set([seam]);
			};
			// FAIL CLOSED unless the active handle is POSITIVELY associated with the
			// requester: an undefined owner (agent-initiated monitor/cron turn, or
			// cleared after a terminal lifecycle boundary) authorizes no client, and
			// a stale prior owner authorizes only that old client — never a later
			// turn it did not submit (review thread P1).
			if (
				input.operator !== true &&
				handle &&
				(abortingConnectionId === undefined || !currentOwnerConnectionIds().has(abortingConnectionId))
			) {
				if ((await writeNoEffect()) === "conflict") {
					throw Object.assign(new Error("Idempotency key was reused with different input."), {
						code: "idempotency_conflict",
					});
				}
				if (existingReplay) {
					const replayed = replay();
					if (replayed !== undefined) return replayed;
				}
				// A stale conditional abort on the non-owner path must likewise
				// finalize and return no_active_turn without cancelling a separate
				// pending prompt preflight.
				if (conditionalIdentityMismatch()) return await returnNoActiveTurn();
				cancelRequesterPreflights();
				// A prompt for this requester may have become ACTIVE while the
				// no-effect reservation awaited the filesystem transaction: the
				// owner-mismatch decision was taken against the OLD owner, and the
				// newly active submission already removed its preflight callback, so
				// cancelling here saw an empty set and never reached the session
				// cancellation seam — and the durable no-effect row would prevent a
				// same-key retry from ever stopping the now-running prompt. Re-read
				// the active prompt, its epoch, and its owner; when the ABORTING
				// connection now owns the turn, fall through to ACTIVE
				// terminalization (the active-turn marker write replaces the
				// no-effect reservation) (review thread P1).
				const recheckedHandle = expectedTurnActive() ? terminalAbortSeams.getActivePromptHandle() : undefined;
				const recheckedEpoch = expectedTurnActive() ? terminalAbortSeams.getTerminalTurnEpoch() : undefined;
				const recheckedOwners = currentOwnerConnectionIds();
				if (
					!recheckedHandle ||
					recheckedEpoch === undefined ||
					abortingConnectionId === undefined ||
					!recheckedOwners.has(abortingConnectionId)
				) {
					// Request-owned steering cannot borrow the unrelated root's abort
					// authority. It may still be removed by its exact queue capability.
					const queueCancellation = await cancelAcceptedQueueSubmissions(abortingConnectionId);
					if (queueCancellation.unconfirmed) return await unconfirmedQueueTerminal();
					const noActiveTurnResult = {
						ok: true,
						selection: scope,
						turn: "no_active_turn",
						terminal: "terminal_no_effect",
					};
					await finalizeNoEffectReservation(noActiveTurnResult);
					return noActiveTurnResult;
				}
				handle = recheckedHandle;
				epoch = recheckedEpoch;
				// The requester's OWN prompt won the race: rebind the snapshot
				// to the current turn so the settlement classifies steering
				// admitted since admission as post-snapshot (review thread P1).
				if (steeringSnapshotToken !== undefined) {
					terminalAbortSeams?.rebindTerminalAbortSteeringSnapshot?.(steeringSnapshotToken);
				}
			}
			let pendingReplay: SdkOnlyTerminalScopeRecord | undefined;
			let tombstoneReplay: SdkOnlyEvictedTerminalKeyEntry | undefined;
			try {
				await store.transactTerminalState(state => {
					// Atomic recheck (same rationale as writeNoEffect): never wipe a
					// row a concurrent request committed under this key (review thread
					// P2). A same-input PENDING row is an in-flight duplicate admitted
					// past the snapshot (dispatch-cache eviction): replay it instead of
					// replacing the marker, so the duplicate cannot race terminalization
					// and flip the row to uncertain while the original returns stopped
					// (or execute the abort twice).
					const conflicting = state.scopes.find(record => keyHash && record.idempotencyKeyHash === keyHash);
					if (conflicting) {
						if (conflicting.idempotencyInputHash !== inputHash) throw new SdkOnlyIdempotencyConflictError();
						if (conflicting.turnDisposition === "pending") {
							pendingReplay = conflicting;
							return { scopes: state.scopes, keys: state.keys };
						}
					}
					// A concurrent admission may ALSO have evicted a same-key row into
					// the tombstone collection after this request's snapshot. Recheck
					// keys so a different input can never install a fresh marker over
					// existing durable replay authority; a same-input tombstone already
					// carries replay authority, so never install a second marker here
					// (review thread P2).
					const tombstone = state.keys.find(record => keyHash && record.keyHash === keyHash);
					if (tombstone) {
						if (tombstone.inputHash !== inputHash) throw new SdkOnlyIdempotencyConflictError();
						tombstoneReplay = tombstone;
						return { scopes: state.scopes, keys: state.keys };
					}
					const preBound: SdkOnlyTerminalScopeRecord[] = [
						...state.scopes.filter(record => !(keyHash && record.idempotencyKeyHash === keyHash)),
						{
							selection: scope,
							...(keyHash ? { idempotencyKeyHash: keyHash, idempotencyInputHash: inputHash } : {}),
							turnDisposition: "pending",
							terminalPublished: false,
							ownedWorkDisposition: "not_requested",
							automaticDeliveryDisposition: scope === "turn" ? "enabled" : "none",
							resumeOnOwnedCompletion: scope === "turn",
							turnContinuationFence: {
								state: "retained",
								abortedAttemptEpoch: epoch,
								blockedContinuationIds: [],
								predecessorTombstones: [],
								ownedCompletionPolicy: scope === "turn" ? "enabled" : "disabled",
							},
							responseState: "pending",
							responsePayloadHash: inputHash,
							acceptedAt: Date.now(),
						},
					];
					return boundTerminalRetentionState(state.keys, preBound, terminalReservationLimit);
				});
			} catch (error) {
				if (error instanceof SdkOnlyIdempotencyConflictError) {
					throw Object.assign(new Error("Idempotency key was reused with different input."), {
						code: "idempotency_conflict",
					});
				}
				// Marker persistence failed before any destructive work: reserve a
				// distinct marker-failure disposition so replay returns the same
				// no_effect result (review thread P2).
				if ((await writeNoEffect(true)) === "conflict") {
					throw Object.assign(new Error("Idempotency key was reused with different input."), {
						code: "idempotency_conflict",
					});
				}
				if (existingReplay) {
					const replayed = replay();
					if (replayed !== undefined) return replayed;
				}
				return {
					ok: true,
					selection: scope,
					turn: "no_effect",
					terminal: "terminal_no_effect",
				};
			}
			if (pendingReplay) {
				// An in-flight duplicate of this exact key+input was already admitted;
				// replay its pending row WITHOUT touching the seam, so the duplicate
				// cannot abort the run a second time or race the terminalization.
				return {
					ok: true,
					selection: scope,
					turn: "uncertain",
					ownedWork: scope === "turn" ? "left_running" : "uncertain",
					automaticDelivery: scope === "turn" ? "enabled" : "none",
					resumeOnOwnedCompletion: scope === "turn",
					reason: "replay_pending",
					replay: {
						responseState: pendingReplay.responseState,
						responsePayloadHash: pendingReplay.responsePayloadHash,
						terminalPublished: pendingReplay.terminalPublished === true,
					},
				};
			}
			if (tombstoneReplay) {
				// The key gained durable replay authority via an eviction tombstone
				// while this request was in flight; never install a second marker or
				// run the abort. Re-run the replay snapshot (the tombstone is now
				// visible) so the STORED result is returned (review thread P2).
				const replayed = replay();
				if (replayed !== undefined) return replayed;
			}
			// A conditional abort is admitted only while the exact turn and awaited-hold
			// boundary it names are still current. Check both here, immediately before
			// the destructive effect can begin, so an awaited-jobs-resume or successor
			// turn that won while the durable marker was persisted turns this into a
			// definitive no-effect without stopping the current turn.
			const conditionMismatch = conditionalIdentityMismatch();
			if (conditionMismatch) {
				const result = {
					ok: true,
					selection: scope,
					turn: "no_effect",
					terminal: "terminal_no_effect",
				};
				const conditionPayloadHash = hashResult(result);
				await transactBoundedTerminalScopes(scopes =>
					scopes.map(record =>
						(keyHash
							? record.idempotencyKeyHash === keyHash
							: record.turnContinuationFence.abortedAttemptEpoch === epoch) &&
						record.turnDisposition === "pending"
							? {
									...record,
									turnDisposition: "no_effect_marker_failure",
									ownedWorkDisposition: "not_requested",
									responsePayloadHash: conditionPayloadHash,
									replayPayloadHash: replayShapedHash(record, result, conditionPayloadHash),
									terminalAt: Date.now(),
								}
							: record,
					),
				);
				return result;
			}
			// A new prompt won the race while the marker was being persisted. Never
			// apply this request to that later handle; replay remains a safe uncertainty.
			if (
				!expectedTurnActive() ||
				terminalAbortSeams.getActivePromptHandle() !== handle ||
				terminalAbortSeams.getTerminalTurnEpoch() !== epoch
			) {
				const result = {
					ok: true,
					selection: scope,
					turn: "uncertain",
					ownedWork: scope === "turn" ? "left_running" : "uncertain",
					automaticDelivery: scope === "turn" ? "enabled" : "none",
					resumeOnOwnedCompletion: scope === "turn",
					reason: "active_turn_changed",
				};
				const activeTurnPayloadHash = hashResult(result);
				await transactBoundedTerminalScopes(scopes =>
					scopes.map(record =>
						(keyHash
							? record.idempotencyKeyHash === keyHash
							: record.turnContinuationFence.abortedAttemptEpoch === epoch) &&
						record.turnDisposition === "pending"
							? {
									...record,
									turnDisposition: "uncertain",
									responsePayloadHash: activeTurnPayloadHash,
									replayPayloadHash: replayShapedHash(record, result, activeTurnPayloadHash),
									terminalAt: Date.now(),
								}
							: record,
					),
				);
				return result;
			}
			cancelRequesterPreflights();
			// Observe the correlated agent_end publication (AC 19) instead of
			// assuming it: the aborted run's lifecycle event is published
			// independently by emitLifecycle, so the durable stopped row must only
			// claim terminalPublished when the publication was actually observed
			// (review thread P2). Multiple concurrent aborts of the SAME turn (distinct
			// idempotency keys, same scope) are all admitted and all await the ONE
			// agent_end the turn emits, so every waiter is registered — a single slot
			// would resolve only the latest and leave the earlier abort to record a
			// false negative (review thread P2).
			const terminalPublication = Promise.withResolvers<boolean>();
			const removeTerminalPublicationWaiter = () => {
				const waiters = terminalPublicationCapture?.waiters;
				if (!waiters) return;
				const index = waiters.findIndex(waiter => waiter.resolve === terminalPublication.resolve);
				if (index >= 0) waiters.splice(index, 1);
			};
			if (terminalPublicationCapture) {
				if (!terminalPublicationCapture.waiters) terminalPublicationCapture.waiters = [];
				terminalPublicationCapture.waiters.push({
					epoch: activePromptOwner.lifecycleEpoch ?? 0,
					resolve: terminalPublication.resolve,
				});
			}
			let proof: { status: string; terminalScope?: unknown };
			try {
				proof = await terminalAbortSeams.abortPromptAndWaitWithTerminal(handle, {
					graceMs: 10_000,
					terminal: {
						scope,
						expectedEpoch: epoch,
						...(steeringSnapshotToken !== undefined ? { steeringSnapshotToken } : {}),
					},
				});
			} catch {
				proof = { status: "unfenced" };
			}
			steeringSnapshotConsumed = proof.status === "settled";
			if (proof.status !== "settled" || proof.terminalScope === undefined) {
				removeTerminalPublicationWaiter();
				// Issue #7853: if preflights were successfully cancelled, the prompt never
				// actually started execution, so the abort is effective. Settle as stopped
				// instead of uncertain.
				const turnValue = preflightsCancelledByAbort ? "stopped" : "uncertain";
				const reason = preflightsCancelledByAbort ? "preflight_cancelled" : "worker_unsettled";
				const result = {
					ok: true,
					selection: scope,
					turn: turnValue,
					ownedWork: scope === "turn" ? "left_running" : preflightsCancelledByAbort ? "stopped" : "uncertain",
					automaticDelivery: scope === "turn" ? "enabled" : "none",
					resumeOnOwnedCompletion: scope === "turn",
					reason,
				};
				const payloadHash = hashResult(result);
				const turnDisposition = preflightsCancelledByAbort ? "stopped" : "uncertain";
				const ownedWorkDisposition = preflightsCancelledByAbort ? "not_requested" : "uncertain";
				await transactBoundedTerminalScopes(scopes =>
					scopes.map(record =>
						(keyHash
							? record.idempotencyKeyHash === keyHash
							: record.turnContinuationFence.abortedAttemptEpoch === epoch) &&
						record.turnDisposition === "pending"
							? {
									...record,
									turnDisposition,
									ownedWorkDisposition,
									responsePayloadHash: payloadHash,
									replayPayloadHash: replayShapedHash(record, result, payloadHash),
									terminalAt: Date.now(),
								}
							: record,
					),
				);
				return result;
			}
			// scope:"owned" must generation-verify and CANCEL the exact owned work
			// before reporting it stopped: abortPromptAndWaitWithTerminal only aborts
			// the foreground run and registers the disabled-delivery scope — a
			// background Bash/task/detached subagent would otherwise keep running
			// while the client receives stopped_owned (review thread P1).
			const ownedStopped = true;
			if (scope === "owned") {
				const terminalScope = proof.terminalScope as
					| { abortedAttemptEpoch?: number; lineageIdHash?: string }
					| undefined;
				const failOwnedUncertain = async (): Promise<unknown> => {
					removeTerminalPublicationWaiter();
					const result = {
						ok: true,
						selection: scope,
						turn: "uncertain",
						ownedWork: "uncertain",
						automaticDelivery: "none",
						resumeOnOwnedCompletion: false,
						reason: "owned_unsettled",
					};
					const ownedUnsettledPayloadHash = hashResult(result);
					await transactBoundedTerminalScopes(scopes =>
						scopes.map(record =>
							(keyHash
								? record.idempotencyKeyHash === keyHash
								: record.turnContinuationFence.abortedAttemptEpoch === epoch) &&
							record.turnDisposition === "pending"
								? {
										...record,
										turnDisposition: "uncertain",
										ownedWorkDisposition: "uncertain",
										responsePayloadHash: ownedUnsettledPayloadHash,
										replayPayloadHash: replayShapedHash(record, result, ownedUnsettledPayloadHash),
										terminalAt: Date.now(),
									}
								: record,
						),
					);
					return result;
				};
				if (
					!terminalScope ||
					terminalScope.abortedAttemptEpoch === undefined ||
					!terminalScope.lineageIdHash ||
					isOwnedAttemptRegistrationIncomplete(terminalScope.lineageIdHash, terminalScope.abortedAttemptEpoch)
				) {
					// The attempt's registration set may be KNOWN incomplete (registry
					// saturation or an evicted in-flight binding): never claim
					// stopped_owned over an incomplete causal set.
					return await failOwnedUncertain();
				}
				const exactJobs = findOwnedRegistrationsForTurn(
					terminalScope.lineageIdHash,
					terminalScope.abortedAttemptEpoch,
				);
				if (exactJobs.length > 0) {
					// Resolve the manager from the ABORTING ENDPOINT captured on the
					// registrations — never the process-global last-created session,
					// which could cancel a foreign same-id job and report stopped_owned
					// while the aborting session's job keeps running (review thread P1).
					const endpointId = exactJobs[0]?.endpointId;
					const manager = AsyncJobManager.forEndpoint(endpointId) ?? AsyncJobManager.instance();
					if (!manager || (await settleOwnedWork(manager, exactJobs, 500)) !== "stopped") {
						return await failOwnedUncertain();
					}
				}
			}
			// The worker settled; await the correlated agent_end publication for a
			// bounded window and persist the OBSERVED result (review thread P2). A
			// publication that never lands (lifecycle listener absent, still
			// pending, or failed) yields observed=false — the durable row never
			// claims a terminal event reached clients unless it was actually
			// published.
			const observed = await Promise.race([
				terminalPublication.promise,
				Bun.sleep(SDK_ONLY_TERMINAL_PUBLICATION_WAIT_MS).then(() => false as const),
			]);
			removeTerminalPublicationWaiter();
			const terminalPublished = observed === true;
			const result = {
				ok: true,
				selection: scope,
				turn: "stopped",
				...(scope === "turn"
					? { ownedWork: "left_running", automaticDelivery: "enabled", resumeOnOwnedCompletion: true }
					: {
							ownedWork: ownedStopped ? "stopped" : "uncertain",
							automaticDelivery: "none",
							resumeOnOwnedCompletion: false,
						}),
			};
			const payloadHash = crypto.createHash("sha256").update(JSON.stringify(result)).digest("hex");
			await transactBoundedTerminalScopes(scopes =>
				scopes.map(record =>
					(keyHash
						? record.idempotencyKeyHash === keyHash
						: record.turnContinuationFence.abortedAttemptEpoch === epoch) && record.turnDisposition === "pending"
						? {
								...record,
								turnDisposition: "stopped",
								terminalPublished,
								ownedWorkDisposition:
									scope === "turn" ? "left_running" : ownedStopped ? "stopped" : "uncertain",
								responsePayloadHash: payloadHash,
								// The replay envelope carries the POST-CAS publication
								// flag; the replay-shaped hash must be computed from the
								// updated row or a written replay could never match it
								// (review thread P2).
								replayPayloadHash: replayShapedHash({ ...record, terminalPublished }, result, payloadHash),
								terminalAt: Date.now(),
							}
						: record,
				),
			);
			return result;
		} finally {
			// A replay-only abort (or any pre-settlement failure) never consumed its
			// snapshot: discard it so a later real abort cannot consume the stale
			// entry and treat steering admitted since the replay as post-abort
			// (review thread P1).
			if (steeringSnapshotToken !== undefined && !steeringSnapshotConsumed) {
				terminalAbortSeams?.discardTerminalAbortSteeringSnapshot?.(steeringSnapshotToken);
			}
		}
	};
	/**
	 * Ephemeral side question (`/btw`): answered from the session-owned runner,
	 * owning no turn and appending nothing to the transcript.
	 */
	terminalAbortSeams?.registerHumanGoalStopAbort?.(key =>
		terminalAbort({ mode: "terminal", scope: "owned", operator: true }, key),
	);
	const askBtw = createBtwAskHandler(askEphemeralQuestion);
	// A steer with a clientRef is reserved durably before dispatch, so a retry of
	// the same clientRef replays the recorded outcome instead of queueing again.
	// When a steer is queued as a fallback for a non-owning connection, it must
	// target only the run it was intended for: if the run ends before the steer
	// is dispatched, the steer must be rejected to prevent it reaching a new run.
	const sendSteer = async (
		text: string,
		clientRef: string | undefined,
		expectedSdkRunToken?: string,
		expectedPromptHandle?: string | null,
	) => {
		const requesterConnectionId = sdkControlRequesterContext.getStore();
		// A steer carries a run capability minted from its own correlation, as a prompt does, so the
		// session treats it as a remote client's message. Admitted into a running run it joins that
		// run as before, without taking the run's SDK ownership. When it cannot be admitted (no run is
		// live) or the run ends before taking it, it becomes a run of its own: that run is the steer's,
		// owned and terminalized under the steer's correlation like a promoted prompt.
		const dispatch = (correlation: InvocationCorrelation) => {
			const sdkRunToken = `${correlation.commandId}:${correlation.turnId}`;
			let runStartRefusalHandled = false;
			let runStartRefusalPending = false;
			return sendSdkUserMessage(text, {
				deliverAs: "steer",
				sdkRunCapability: createSdkRunCapability(sdkRunToken),
				onQueuedPromoted: promotion => {
					if (promotion?.startsOwnRun !== true || promotion.removed) return;
					// Bound to its owner only now, as the run it starts begins: an admitted steer's token
					// never reaches a run, so it is never registered.
					onAccepted("steer", correlation, requesterConnectionId, false, sdkRunToken);
					void onPromotedTurn?.("steer", correlation, requesterConnectionId, sdkRunToken, promotion);
				},
				onQueuedRunStartFailed: failure => {
					if (failure.disposition !== "not-started" || runStartRefusalHandled) return;
					if (runStartRefusalPending) return;
					const failureError = failure.error;
					const publishRunStartRefusal = () => {
						const publishedFailure = publishedPromptFailure(failureError);
						publishLifecycleFrame?.({
							type: "agent_failed",
							sessionId: ctx.sessionManager.getSessionId(),
							...correlation,
							error: publishedFailure,
						});
						publishLifecycleFrame?.({
							type: "agent_end",
							sessionId: ctx.sessionManager.getSessionId(),
							...correlation,
							outcome: canonicalFailedOutcome(publishedFailure),
						});
						runStartRefusalHandled = true;
						runStartRefusalPending = false;
					};
					// A queued steer promoted to its own run had a pending correlation registered
					// before start admission refused it. Retire that owner immediately, or a later
					// tokenless run would inherit it.
					retirePendingOwner?.("steer", correlation, "always");
					if (clientRef === undefined) {
						publishRunStartRefusal();
						return;
					}
					runStartRefusalPending = true;
					if (scheduleSteerRefusalRecovery) {
						scheduleSteerRefusalRecovery(clientRef, failureError, correlation, publishRunStartRefusal);
						return;
					}
					// Fallback for surfaces assembled without the supervised owner: only mark the
					// refusal handled once the durable rejection actually commits.
					void steerReconciliation.refuseSteer(clientRef, failureError, correlation).then(
						() => publishRunStartRefusal(),
						error => {
							runStartRefusalPending = false;
							logger.error("SDK steer run-start refusal persistence failed", {
								commandId: correlation.commandId,
								turnId: correlation.turnId,
								error: sanitizePromptFailure(error),
							});
						},
					);
				},
				...(expectedSdkRunToken === undefined ? {} : { expectedSdkRunToken }),
				...(expectedPromptHandle === undefined ? {} : { expectedPromptHandle }),
			});
		};
		if (clientRef === undefined) {
			const correlation = newCorrelation();
			await dispatch(correlation);
			return { accepted: true, ...correlation };
		}
		const durable = steerReconciliation;
		const reservation = await durable.reserveSteer(clientRef, text);
		if (reservation.replay) return { accepted: reservation.result.status === "accepted", ...reservation.result };
		try {
			await dispatch({ commandId: reservation.result.commandId, turnId: reservation.result.turnId });
		} catch (error) {
			const uncertain = isQueuedSubmissionUncertainError(error);
			// A failed settlement write must not replace the uncertainty of a steer
			// that may already have run: keep the dispatching reservation, which
			// replays as uncertain, just like the acceptance-write failure branch.
			const settled = await durable
				.settleSteer(clientRef, uncertain ? "uncertain" : "rejected", error)
				.catch(() => durable.lookupSteer(clientRef));
			if (expectedSdkRunToken !== undefined && !uncertain) throw error;
			return { accepted: false, ...settled };
		}
		try {
			const settled = await durable.settleSteer(clientRef, "accepted");
			return { accepted: settled.status === "accepted", ...settled };
		} catch (error) {
			// The steer is already queued in the session. A failed acceptance write
			// must not become a durable rejection that invites a second delivery:
			// record the outcome as uncertain, or keep the in-flight dispatching
			// record (which replays as uncertain) when that write fails as well.
			const uncertain = await durable
				.settleSteer(clientRef, "uncertain", error)
				.catch(() => durable.lookupSteer(clientRef));
			return { accepted: false, ...uncertain };
		}
	};
	return {
		prompt: async (text, images, clientRef, stagedImages, holdAwaitedJobs, expectedSdkRunToken) => {
			let reservation: { images: ImageContent[]; release: () => void } | undefined;
			let imageCorrelation: InvocationCorrelation | undefined;
			try {
				return await submit(
					"prompt",
					clientRef,
					({ queuedAtDispatch, sdkRunCapability, ...options }) => {
						// Pre-check rejections run inside the admitted submission boundary so
						// they are recorded as turn.result failures with admitted:false.
						const invalid = validateRequiredPromptText("turn.prompt", { text, images, stagedImages });
						if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.code });
						if (expectedSdkRunToken === null && ctx.isIdle?.() === false)
							throw Object.assign(new Error("Session is not idle."), { code: "busy" });
						if (stagedImages !== undefined && images !== undefined)
							throw Object.assign(new Error("Direct and staged images cannot be mixed."), {
								code: "invalid_input",
							});
						if (stagedImages !== undefined && !imageUploads)
							throw Object.assign(new Error("Image uploads are unavailable."), {
								code: "operation_prohibited",
							});
						// submit has reserved reconciliation/clientRef before consuming staged IDs.
						if (stagedImages !== undefined) {
							reservation = imageUploads!.redeem(sdkControlRequesterContext.getStore(), stagedImages);
							if (imageCorrelation && retainAcceptedImage)
								retainAcceptedImage(imageCorrelation, reservation.release);
						}
						return sendSdkUserMessage(
							typeof images === "undefined" && !reservation
								? text
								: ([{ type: "text", text }, ...(reservation?.images ?? normalizePromptImages(images))] as [
										{ type: "text"; text: string },
										...ImageContent[],
									]),
							{
								...options,
								sdkRunCapability,
								holdAwaitedJobs,
								...(queuedAtDispatch ? { queuedAtDispatch: true } : {}),
								...(expectedSdkRunToken === undefined ? {} : { expectedSdkRunToken }),
							},
						);
					},
					undefined,
					false,
					false,
					correlation => {
						if (retainAcceptedImage) imageCorrelation = correlation;
					},
				);
			} catch (error) {
				if (imageCorrelation) releaseAcceptedImage?.(imageCorrelation);
				else reservation?.release();
				throw error;
			}
		},
		...(imageUploads
			? {
					imageBegin: (input: unknown) => imageUploads.begin(sdkControlRequesterContext.getStore(), input),
					imageAppend: (input: unknown) => imageUploads.append(sdkControlRequesterContext.getStore(), input),
					imageFinish: (input: unknown) => imageUploads.finish(sdkControlRequesterContext.getStore(), input),
					imageDiscard: (input: unknown) => imageUploads.discard(sdkControlRequesterContext.getStore(), input),
				}
			: {}),
		steer: async (text, clientRef, expectedSdkRunToken) => {
			const invalid = validateRequiredPromptText("turn.steer", { text });
			if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.code });
			return await sendSteer(text, normalizeClientRef(clientRef), expectedSdkRunToken);
		},
		followUp: async text => {
			const invalid = validateRequiredPromptText("turn.follow_up", { text });
			if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.code });
			return await submit(
				"prompt",
				undefined,
				({ sdkRunCapability, ...options }) =>
					sendSdkUserMessage(text, {
						...options,
						sdkRunCapability,
						deliverAs: "followUp",
					}),
				undefined,
				false,
				// Follow-ups never start inline; ownership correlates at promotion.
				true,
			);
		},
		abort: async () => {
			const connectionId = sdkControlRequesterContext.getStore();
			const ownedAdmissions = [...acceptedQueueCancellations.values()].filter(
				request => connectionId !== undefined && request.connectionId === connectionId,
			);
			const ownedPreflights = connectionId === undefined ? [] : [...(pendingPreflights.get(connectionId) ?? [])];
			// Capture both phases before cancellation or any awaited terminal work:
			// acceptance can settle its callback before agent_start owns the run.
			let cancelledAdmission = false;
			for (const cancel of ownedPreflights) {
				if (cancel()) cancelledAdmission = true;
			}
			for (const request of ownedAdmissions) {
				if (request.disposition !== "preflight" || request.controller.signal.aborted) continue;
				request.controller.abort();
				cancelledAdmission = true;
			}
			if (connectionId !== undefined && !requesterOwnsActiveRun(connectionId)) {
				const queueCancellation = await cancelAcceptedQueueSubmissions(connectionId, ownedAdmissions);
				if (queueCancellation.unconfirmed) return { aborted: false, reason: "queue_terminal_unconfirmed" };
				if (queueCancellation.removed || cancelledAdmission) return { aborted: true };
				return { aborted: false, turn: "no_active_turn" };
			}
			await Promise.resolve(ctx.abort()).catch(() => undefined);
			return { aborted: true };
		},
		abortTerminal: terminalAbort,
		abortAndPrompt: async (text, idempotencyKey) => {
			const invalid = validateRequiredPromptText("turn.abort_and_prompt", { text });
			if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.code });
			// A retry of a request that already degraded to a steer replays that steer,
			// even when the run it targeted has since ended: the text was delivered once
			// and must neither be queued again nor start a replacement run. The replay is
			// fenced to no run: retention can evict the record between this lookup and
			// the durable reservation, and a fresh reservation must then be refused at
			// queue admission instead of reaching whatever run is current.
			const steerClientRef = abortAndPromptSteerClientRef(idempotencyKey);
			if (steerClientRef !== undefined) {
				const prior = steerReconciliation.lookupSteer(steerClientRef);
				if (prior.status !== "unknown")
					return {
						...(await sendSteer(text, steerClientRef, undefined, null)),
						aborted: false,
						queuedAs: "steer",
					};
			}
			// Replacement is the same authority as turn.abort: a connection that
			// does not own the active run (another client's prompt, or a turn the
			// host itself started) must not stop it. The replacement text degrades
			// to a queued steer for that run instead.
			// Capture the real run identity synchronously, before any await (including
			// the durable reservation), so the session can reject the steer if that
			// run ends first instead of delivering it to a successor.
			const connectionId = sdkControlRequesterContext.getStore();
			if (connectionId !== undefined && ctx.isIdle?.() === false && !requesterOwnsReplaceableWork(connectionId)) {
				const expectedPromptHandle = ctx.getActivePromptHandle() ?? null;
				return {
					...(await sendSteer(text, steerClientRef, undefined, expectedPromptHandle)),
					aborted: false,
					queuedAs: "steer",
				};
			}
			await ctx.abort();
			return await submit("prompt", undefined, ({ sdkRunCapability, ...options }) =>
				sendSdkUserMessage(text, { ...options, sdkRunCapability }),
			);
		},
		answerAsk: (requestId, answer) => answerPendingAsk(ctx.sessionManager.getSessionId(), requestId, answer),
		answerGate: async (id, response, expectedSessionId, idempotencyKey, gateOptions) =>
			await trackGateResolution(
				resolveSdkWorkflowGate(
					ctx,
					"workflow.gate_answer",
					id,
					response,
					expectedSessionId,
					idempotencyKey ?? id,
					canResolveGate,
					gateOptions,
				),
			),
		approvePlan: async (id, choice, expectedSessionId) =>
			await trackGateResolution(
				resolveSdkWorkflowGate(ctx, "workflow.plan_approve", id, choice, expectedSessionId, id, canResolveGate),
			),
		invokeSkill: async (name, args, clientRef, holdAwaitedJobs) => {
			if (!ctx.invokeSkill) return unavailable("skill.invoke")();
			if (args !== undefined && typeof args !== "string")
				throw Object.assign(new Error("skill.invoke args must be a string."), { code: "invalid_input" });
			let prepared: { name: string; path: string; lineCount?: number; cleanedArgs?: string } | undefined;
			return await submit(
				"skill",
				clientRef,
				({ sdkRunCapability, ...options }) =>
					ctx.invokeSkill!(name, args, {
						...options,
						...(holdAwaitedJobs ? { holdAwaitedJobs: true } : {}),
						sdkRunCapability,
						onSkillPrepared: meta => {
							prepared = meta;
						},
					}).then(result => result),
				() => ({
					name: prepared?.name ?? String(name),
					path: prepared?.path ?? "",
					...(prepared?.lineCount === undefined ? {} : { lineCount: prepared.lineCount }),
					...(prepared?.cleanedArgs === undefined ? {} : { args: prepared.cleanedArgs }),
				}),
				true,
			);
		},
		setPlanMode: on => (ctx.setPlanMode ? ctx.setPlanMode(on) : unavailable("mode.plan.set")()),
		operateGoal: (op, objective) => {
			// The SDK surface has no force-drop capability; fail closed on any
			// non-ordinary operation before the ordinary drop path can run.
			if (!isOrdinaryGoalOperation(op))
				throw Object.assign(new Error("mode.goal.operate requires a supported op."), { code: "invalid_input" });
			if (objective !== undefined && typeof objective !== "string")
				throw Object.assign(new Error("mode.goal.operate objective must be a string."), { code: "invalid_input" });
			return ctx.operateGoal ? ctx.operateGoal(op, objective) : unavailable("mode.goal.operate")();
		},
		replaceTodo: items => typed("todo.replace", { items }),
		preferenceControl: (operation, input) => typed(operation, input),

		authorizationControl: (operation, input) => typed(operation, input),
		providerSetupControl: (operation, input) => typed(operation, input),
		operatorControl: (operation, input) => typed(operation, input),
		activityControl: (operation, input) => typed(operation, input),
		sideControl: (operation, input) => typed(operation, input),

		reviseSession: input => typed("session.revise", input),
		setModel: async (id, thinkingLevel) => {
			if (parseSyntheticModelId(id) !== undefined) return setSyntheticModel(id, thinkingLevel);
			// Serialize the concrete selection (and the Q13 shadow capture/reconcile)
			// against config.patch through the session admission boundary so a
			// concurrent patch cannot race the snapshot.
			const run = async () => {
				const shadowBefore =
					settings && configOverrides ? captureConfigOverridesShadow(settings, configOverrides) : undefined;
				const changed = await api.setModelTemporaryForControl(
					resolveModel(id),
					undefined,
					thinkingLevel as ThinkingLevel | undefined,
				);
				if (!changed)
					throw Object.assign(new Error("Model unavailable for this session."), { code: "unavailable" });
				if (settings && configOverrides && shadowBefore)
					reconcileConfigOverridesShadow(settings, configOverrides, shadowBefore);
				return { changed: true };
			};
			return typeof (ctx as Partial<ExtensionContext>).withSdkControlMutation === "function"
				? ctx.withSdkControlMutation!(run)
				: run();
		},
		bindStartupModel: async (id, thinkingLevel, controlOptions) => {
			const rawThinkingLevel = typeof thinkingLevel === "string" ? thinkingLevel : undefined;
			if (thinkingLevel !== undefined && rawThinkingLevel === undefined)
				throw Object.assign(new Error("model.startup_bind thinkingLevel must be a string."), {
					code: "invalid_input",
				});
			const parsedThinkingLevel = rawThinkingLevel === undefined ? undefined : parseThinkingLevel(rawThinkingLevel);
			if (rawThinkingLevel !== undefined && !parsedThinkingLevel)
				throw Object.assign(new Error("model.startup_bind requires a valid thinkingLevel."), {
					code: "invalid_input",
				});
			const deadline = controlOptions?.deadline;
			if (deadline !== undefined && Date.now() >= deadline)
				throw Object.assign(new Error("Startup model binding deadline elapsed."), { code: "unavailable" });
			const deadlineSignal =
				deadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, deadline - Date.now()));
			const signal =
				controlOptions?.signal && deadlineSignal
					? AbortSignal.any([controlOptions.signal, deadlineSignal])
					: (controlOptions?.signal ?? deadlineSignal);
			const run = async () => {
				const changed = await api.bindStartupModelForControl(resolveModel(id), undefined, parsedThinkingLevel, {
					...(signal === undefined ? {} : { signal }),
					...(deadline === undefined ? {} : { deadline }),
				});
				if (!changed)
					throw Object.assign(new Error("Model unavailable for this session."), { code: "unavailable" });
				return { changed: true };
			};
			try {
				return typeof (ctx as Partial<ExtensionContext>).withSdkControlMutation === "function"
					? await ctx.withSdkControlMutation!(run, signal === undefined ? undefined : { signal })
					: await run();
			} catch (error) {
				if (signal?.aborted)
					throw Object.assign(new Error("Startup model binding deadline elapsed."), { code: "unavailable" });
				throw error;
			}
		},
		setModelProfile: id => (ctx.setModelProfile ? ctx.setModelProfile(id) : unavailable("model.profile.set")()),
		cycleModel: () => (ctx.cycleModel ? ctx.cycleModel() : unavailable("model.cycle")()),
		setThinking: async level => {
			await api.setThinkingLevelForControl(level as ThinkingLevel, false);
			return { changed: true };
		},
		cycleThinking: async () =>
			ctx.cycleThinkingLevel ? { level: await ctx.cycleThinkingLevel() } : unavailable("thinking.cycle")(),
		setPermissionMode: mode => typed("permission_mode.set", { mode }),
		setQueueMode: (kind, mode) =>
			ctx.setQueueMode(kind as never, mode) ? { changed: true } : unavailable(`queue.${kind}_mode.set`)(),
		runCompaction: async () => {
			await ctx.compact();
			return { started: true };
		},
		setAutoCompaction: on => typed("compaction.auto.set", { on }),
		setAutoRetry: on => typed("retry.auto.set", { on }),
		abortRetry: () => typed("retry.abort"),
		executeBash: cmd => typed("bash.execute", { cmd }),
		abortBash: () => typed("bash.abort"),
		newSession: () => typed("session.new"),
		forkSession: () => typed("session.fork"),
		resumeSession: id => typed("session.resume", { id }),
		closeSession: (capability, ifIdle) =>
			typed("session.close", {
				...(capability === undefined ? {} : { [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: capability }),
				...(ifIdle === true ? { ifIdle: true } : {}),
			}),
		switchSession: id => typed("session.switch", { id }),
		branchSession: entryId => typed("session.branch", { entryId }),
		renameSession: name => typed("session.rename", { name }),
		handoffSession: target => typed("session.handoff", { target }),
		exportHtml: () => typed("session.export_html"),
		patchConfig: patch => {
			if (!patch || typeof patch !== "object" || Array.isArray(patch))
				throw Object.assign(new Error("config.patch requires an object."), { code: "invalid_input" });
			if (containsSecretConfigKey(patch))
				throw Object.assign(new Error("config.patch rejects secret fields at the SDK host."), {
					code: "invalid_input",
				});
			const patchIssues = validateSettingPatch(patch as Record<string, unknown>);
			if (patchIssues.length > 0) {
				const detail = patchIssues.map(issue => `${issue.path} (${issue.detail})`).join("; ");
				throw Object.assign(new Error(`config.patch rejects invalid settings: ${detail}`), {
					code: "invalid_input",
				});
			}
			if (!settings) return unavailable("config.patch")();
			const applyPatch = async () => {
				const wasAutoroutingInactive =
					settings.get("task.autorouting.enabled") === true && !settings.getEffectiveAutorouting().active;
				const entries = Object.entries(patch as Record<string, unknown>);
				for (const [key, value] of entries) settings.set(key as never, value as never);
				if (configOverrides) for (const [key, value] of entries) configOverrides.set(key, value);
				configRevision.current += 1;
				const isAutoroutingInactiveNow =
					settings.get("task.autorouting.enabled") === true && !settings.getEffectiveAutorouting().active;
				if (isAutoroutingInactiveNow && !wasAutoroutingInactive) {
					const host = getRuntimeHost();
					if (host) {
						markAutoroutingInactive(host);
						if (host.started) host.emitAutoroutingInactiveNotice();
					}
				} else if (!isAutoroutingInactiveNow && wasAutoroutingInactive) {
					const host = getRuntimeHost();
					if (host) clearAutoroutingInactive(host);
				}
				return { patched: entries.map(([key]) => key), revision: String(configRevision.current) };
			};
			// Serialize config mutations against synthetic profile activation and
			// default-model selection so an interleaved patch can never be lost or
			// clobbered by an activation rollback. The patch itself authoritatively
			// updates the shadow, so it must NOT be wrapped in the shadow refresh
			// (that would delete the entry it just wrote on the second patch).
			if (typeof (ctx as Partial<ExtensionContext>).withSdkControlMutation === "function") {
				return ctx.withSdkControlMutation!(applyPatch);
			}
			return applyPatch();
		},
		reloadRuntime: components => typed("runtime.reload", { components }),
		login: provider => typed("auth.login", { provider }),
		registerHostTools: defs => typed("host_tools.register", { defs }),
		registerHostUri: defs => typed("host_uri.register", { defs }),
		setServiceTier: tier => typed("service_tier.set", { tier }),
		setActiveTools: async names => {
			await api.setActiveTools(
				Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [],
			);
			return { changed: true };
		},
		removeQueueMessage: id => typed("queue.message.remove", { id }),
		moveQueueMessage: (id, position) => typed("queue.message.move", { id, ...position }),
		updateQueueMessage: (id, patch) => typed("queue.message.update", { id, patch }),
		setExtensionEnabled: (id, on) => typed("extension.set_enabled", { id, on }),
		clearContext: async confirm => {
			if (!confirm)
				throw Object.assign(new Error("context.clear requires confirmation."), { code: "confirmation_required" });
			return clearContextForCommand(ctx);
		},
		deleteSession: (id, confirm) => {
			if (!confirm)
				throw Object.assign(new Error("session.delete requires confirmation."), { code: "confirmation_required" });
			return typed("session.delete", { id });
		},
		moveCwd: path => typed("session.cwd.move", { path }),
		retryLast: () => typed("retry.last"),
		retryNow: () => typed("retry.now"),
		backgroundBash: () => typed("bash.background"),
		askBtw,
		installedOperations: imageUploads
			? surfacePolicy.installedControls
			: new Set([...surfacePolicy.installedControls].filter(operation => !operation.startsWith("turn.image."))),
		revisionProvider: resource => (resource === "config" ? String(configRevision.current) : undefined),
	};
}

/** Register the default-session notification command without loading notification adapters. */
export function registerSdkOnlyNotificationCommand(api: ExtensionAPI): void {
	api.registerCommand("notify", {
		description: "Control notifications for this session (on, off, status).",
		handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			const command = args.trim().split(/\s+/, 1)[0]?.toLowerCase() || "status";
			if (command === "status") {
				ctx.ui.notify("Notifications are disabled for this SDK session.", "info");
				return;
			}
			if (command === "on") {
				ctx.ui.notify(
					"Notifications are unavailable in this session; start a new session with notifications configured.",
					"warning",
				);
				return;
			}
			if (command === "off") {
				ctx.ui.notify("Notifications are already disabled for this session.", "info");
				return;
			}
			ctx.ui.notify("Usage: /notify status | /notify on | /notify off", "warning");
		},
	});
}

export function masterAttestationForEffectiveHost(input: {
	masterCapability: string | undefined;
	attestationEpoch: string | undefined;
	ownerSessionId?: string;
	sessionId: string;
	pid: number;
	processIncarnation: string | undefined;
	direct: MasterRoleAttestationV2 | undefined;
}): MasterRoleAttestationV2 | undefined {
	const direct = input.direct;
	if (
		input.masterCapability === undefined ||
		input.attestationEpoch === undefined ||
		direct === undefined ||
		direct.ownerSessionId !== (input.ownerSessionId ?? input.sessionId) ||
		direct.launchPid !== input.pid ||
		direct.launchProcessIncarnation !== input.processIncarnation ||
		direct.attestationEpoch !== input.attestationEpoch
	)
		return undefined;
	return direct;
}

function masterDirectAttestation(input: {
	masterCapability: string | undefined;
	attestationEpoch: string | undefined;
	ownerSessionId?: string;
	sessionId: string;
	pid: number;
	processIncarnation: string | undefined;
}): MasterRoleAttestationV2 | undefined {
	if (
		input.masterCapability === undefined ||
		input.attestationEpoch === undefined ||
		input.processIncarnation === undefined
	)
		return undefined;
	return {
		version: 2,
		ownerSessionId: input.ownerSessionId ?? input.sessionId,
		launchPid: input.pid,
		launchProcessIncarnation: input.processIncarnation,
		role: "master",
		attestationEpoch: input.attestationEpoch,
	};
}

function sameMasterAttestation(left: MasterRoleAttestationV2, right: MasterRoleAttestationV2): boolean {
	return (
		left.version === right.version &&
		left.ownerSessionId === right.ownerSessionId &&
		left.launchPid === right.launchPid &&
		left.launchProcessIncarnation === right.launchProcessIncarnation &&
		left.role === right.role &&
		left.attestationEpoch === right.attestationEpoch
	);
}

/**
 * Establish direct master authority for the session currently hosted by this
 * process. Session identity transitions retain the master capability and epoch
 * but require a new direct attestation before their effective endpoint can
 * adopt that authority.
 */
export async function reattestMasterSessionIdentity(input: {
	index: SessionIndex;
	locator: SessionLocatorV2;
	ephemeral?: boolean;
	masterCapability: string | undefined;
	attestationEpoch: string | undefined;
	ownerSessionId?: string;
	sessionId: string;
	pid: number;
	processIncarnation: string | undefined;
	hostStorageModule?: string;
	hostStorageIdentity?: string;
}): Promise<MasterRoleAttestationV2 | undefined> {
	const masterRole = masterDirectAttestation(input);
	if (!masterRole) return undefined;
	const directExists = input.index.listSessionIdentities().some(row => {
		const processIdentity = row.hostIncarnation ?? row.processIncarnation;
		return (
			row.sessionId === input.sessionId &&
			row.endpointGeneration === 0 &&
			row.pid === input.pid &&
			processIdentity === input.processIncarnation &&
			(!input.ephemeral || row.ephemeral === true) &&
			row.masterRole !== undefined &&
			sameMasterAttestation(row.masterRole, masterRole)
		);
	});
	if (!directExists) {
		if (input.hostStorageModule !== undefined && input.hostStorageIdentity === undefined)
			throw new Error("Host session storage identity is required to publish a host-store registration.");
		await input.index.append({
			type: "host_registered",
			sessionId: input.sessionId,
			locator: input.locator,
			endpointGeneration: 0,
			pid: input.pid,
			processIncarnation: input.processIncarnation,
			...(input.hostStorageModule === undefined ? {} : { hostStorageModule: input.hostStorageModule }),
			...(input.hostStorageIdentity === undefined ? {} : { hostStorageIdentity: input.hostStorageIdentity }),
			...(input.ephemeral ? { ephemeral: true } : {}),
			masterRole,
		});
	}
	return masterRole;
}

function quiescingFrame(frame: Record<string, unknown>): Record<string, unknown> | undefined {
	const error = { code: "session_quiescing", message: "The session endpoint is being replaced." };
	const id = typeof frame.id === "string" ? frame.id : "";
	if (frame.type === "control_request") return { type: "control_response", id, ok: false, error };
	if (frame.type === "query_request") return { type: "query_response", id, ok: false, error };
	if (frame.type === "event_replay") return { type: "event_replay_result", id, ok: false, error };
	if (frame.type === "session_activate")
		return { type: "session_activate_result", id, ok: false, status: "authority_unavailable", error };
	if (frame.type === "register_provider") return { type: "register_provider_result", id, ok: false, error };
	if (frame.type === "reverse_response" || frame.type === "reverse_update")
		return { type: "transport_error", id, code: error.code, message: error.message };
	if (frame.type === "provider_heartbeat" || frame.type === "lease_release")
		return { type: "transport_error", code: "session_quiescing", message: error.message };
	return undefined;
}

/** Refuse inbound control/query dispatch from a notification adapter on an opted-out host. */
export function notificationOptOutFrame(frame: Record<string, unknown>): Record<string, unknown> | undefined {
	const error = {
		code: "operation_prohibited",
		message: "Notification adapters cannot dispatch controls to an opted-out session.",
	};
	const id = typeof frame.id === "string" ? frame.id : "";
	if (frame.type === "control_request") return { type: "control_response", id, ok: false, error };
	if (frame.type === "query_request") return { type: "query_response", id, ok: false, error };
	return undefined;
}

/** Both transports must prove the same lifecycle, endpoint and receipt authority.
 * Registration happens after hello is installed, so pin the live owner per request. */
export function createIdleReleaseHandler(options: {
	ctx: ExtensionContext;
	sessionId: string;
	sessionFile: string | null | undefined;
	stateRoot: string;
	token: string;
	brokerRegistrationRequired?: boolean;
	lifecycleRequestId?: string;
	ephemeral?: boolean;
	registration(): SessionIndexEvent | undefined;
	endpointUrl(): string | undefined;
	store: Pick<
		SdkOnlyReconciliationStore,
		"path" | "sessionId" | "snapshot" | "snapshotTerminalScopes" | "drain"
	> | null;
	captureOwner(): { idle(): boolean; fence(): void } | undefined;
	ready(): Promise<boolean>;
}): SessionSdkHostOptions["releaseIdle"] {
	const { ctx, sessionId, sessionFile, stateRoot, token, store, lifecycleRequestId } = options;
	if (
		!options.brokerRegistrationRequired ||
		!lifecycleRequestId ||
		options.ephemeral ||
		typeof ctx.sdkControl !== "function" ||
		typeof ctx.shutdown !== "function" ||
		typeof ctx.getJobs !== "function" ||
		typeof ctx.isIdle !== "function" ||
		typeof ctx.hasPendingMessages !== "function" ||
		typeof ctx.getPendingMessageCounts !== "function" ||
		!sessionFile ||
		!path.isAbsolute(sessionFile) ||
		ctx.sessionManager.getSessionFile?.() !== sessionFile ||
		!store?.path ||
		typeof store.snapshot !== "function" ||
		typeof store.snapshotTerminalScopes !== "function" ||
		typeof store.drain !== "function" ||
		store.sessionId !== sessionId
	)
		return undefined;
	let receiptDrainFailed = false;
	return async frame => {
		const id = frame.id;
		const refuse = (code = "operation_prohibited") => ({
			id,
			ok: false,
			error: { code, message: "Durable idle release could not be established." },
		});
		const registration = options.registration();
		const url = options.endpointUrl();
		const input = frame.input as Record<string, unknown> | undefined;
		if (
			!registration?.endpointFileId ||
			!registration.hostIncarnation ||
			!url ||
			registration.lifecycleRequestId !== lifecycleRequestId ||
			registration.pid !== process.pid ||
			!input ||
			input[BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD] !== lifecycleRequestId ||
			input.sessionId !== sessionId ||
			input.hostIncarnation !== registration.hostIncarnation ||
			input.endpointGeneration !== registration.endpointGeneration ||
			typeof input.endpointIncarnation !== "string" ||
			input.endpointIncarnation !== endpointIncarnation(registration, sessionId) ||
			typeof input.operationId !== "string" ||
			!input.operationId.trim() ||
			!ctx.sdkControl ||
			receiptDrainFailed ||
			!store.snapshot ||
			!store.drain
		)
			return refuse();
		const owner = options.captureOwner();
		if (!owner) return refuse();
		const idle = () => {
			const jobs = ctx.getJobs() as {
				running?: unknown;
				delivery?: {
					queued: number;
					delivering: boolean;
					pendingJobIds: string[];
					deadLettered: number;
					nextRetryAt?: number;
				};
			} | null;
			return (
				owner.idle() &&
				options.registration() === registration &&
				options.endpointUrl() === url &&
				ctx.sessionManager.getSessionId() === sessionId &&
				ctx.sessionManager.getSessionFile?.() === sessionFile &&
				ctx.isIdle() === true &&
				ctx.hasPendingMessages() === false &&
				ctx.getPendingMessageCounts().nextTurn === 0 &&
				ctx.getPendingMessageCounts().steering === 0 &&
				ctx.getPendingMessageCounts().followUp === 0 &&
				Array.isArray(jobs?.running) &&
				jobs.running.length === 0 &&
				jobs.delivery?.queued === 0 &&
				jobs.delivery.delivering === false &&
				jobs.delivery.deadLettered === 0 &&
				jobs.delivery.nextRetryAt === undefined &&
				Array.isArray(jobs.delivery.pendingJobIds) &&
				!jobs.delivery.pendingJobIds.length &&
				!listPendingAsks(sessionId).length
			);
		};
		if (!idle()) return refuse("busy");
		try {
			if (!(await options.ready())) return refuse("busy");
			await store.drain();
		} catch {
			// Draining consumes write-failure evidence. Never let a retry erase it.
			receiptDrainFailed = true;
			return refuse();
		}
		const file = await readEndpointFile(path.join(stateRoot, "sdk", `${sessionId}.json`));
		if (
			!file ||
			`${file.dev}:${file.ino}` !== registration.endpointFileId ||
			file.mtimeMs !== registration.endpointMtimeMs
		)
			return refuse();
		const endpoint = JSON.parse(file.source);
		if (
			endpoint.sessionId !== sessionId ||
			endpoint.token !== token ||
			endpoint.pid !== process.pid ||
			endpoint.url !== url
		)
			return refuse();
		if (
			!idle() ||
			store
				.snapshot()
				.some(row =>
					row.kind === "steer"
						? !row.settledAt || (row.status !== "accepted" && row.status !== "rejected")
						: !row.terminalAt ||
							(row.status !== "terminal_ok" && row.status !== "failed") ||
							row.pendingOutcome ||
							row.pendingReceiptState ||
							row.deadlineRecoveryPending,
				) ||
			store
				.snapshotTerminalScopes()
				.some(
					scope =>
						scope.responseState !== "delivered" ||
						(scope.turnDisposition !== "stopped" && scope.turnDisposition !== "no_effect"),
				)
		)
			return refuse("busy");
		try {
			// AgentSession owns the synchronous non-SDK prompt/job fence and checkpoint.
			const result = await ctx.sdkControl("session.release_idle", input);
			if (!result || typeof result !== "object" || !("released" in result) || result.released !== true)
				return refuse();
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
			return refuse(code === "busy" || code === "operation_prohibited" ? code : "terminal_uncertain");
		}
		owner.fence();
		return {
			id,
			ok: true,
			result: {
				outcome: "accepted",
				operationId: input.operationId,
				endpointIncarnation: input.endpointIncarnation,
			},
		};
	};
}

/** Mirrors hard notification env opt-outs locally so the SDK host stays decoupled from notification adapters. */
function isNotificationsEnvOptedOut(env: NodeJS.ProcessEnv): boolean {
	if (env.GJC_NOTIFICATIONS === "0") return true;
	const notify = env.GJC_NOTIFY?.trim().toLowerCase();
	return notify === "off" || notify === "0" || notify === "false";
}

/** True when this SDK-only host must withhold delivery from notification-adapter connections. */
function isNotificationAdapterConnection(
	runtime: Pick<SessionSdkSessionRuntime, "connectionHasNotificationAdapterRole"> | undefined,
	connectionId: string,
): boolean {
	return runtime?.connectionHasNotificationAdapterRole(connectionId) ?? false;
}

/** Install a complete SDK host for a session when notifications are inactive. */
export function createSdkSessionRuntimeExtension(api: ExtensionAPI, options: CreateSdkSessionRuntimeOptions): void {
	const notificationsOptedOut = (): boolean =>
		options.notificationsOptOut === true || isNotificationsEnvOptedOut(process.env);
	let sdkRuntimeGeneration = 0;
	let retireProviderInstallations: (() => void) | undefined;
	const acceptedImages = new Map<
		string,
		{
			store: PromptImageUploadStore;
			release: () => void;
			handle?: string;
			executionStarted?: boolean;
			submissionPending?: boolean;
			awaitingAdoption?: boolean;
			releaseRequested?: boolean;
			retiring?: boolean;
		}
	>();
	const imageKey = (correlation: InvocationCorrelation): string => `${correlation.commandId}:${correlation.turnId}`;
	const retireAcceptedImage = (key: string): void => {
		const reservation = acceptedImages.get(key);
		if (!reservation) return;
		if ((reservation.submissionPending || reservation.awaitingAdoption) && !reservation.executionStarted) {
			reservation.releaseRequested = true;
			return;
		}
		if (reservation.retiring) return;
		const release = (): void => {
			if (acceptedImages.get(key) !== reservation) return;
			acceptedImages.delete(key);
			reservation.release();
		};
		if (!reservation.handle) {
			if (reservation.executionStarted) {
				reservation.retiring = true;
				logger.warn("SDK image capacity retained for execution without an exact resource handle");
				return;
			}
			release();
			return;
		}
		const waitForSettlement = options.terminalAbortSeams?.waitForRunSettlement;
		if (!waitForSettlement) return;
		reservation.retiring = true;
		retirePromptImageReservation(
			reservation.handle,
			waitForSettlement,
			() => acceptedImages.get(key) === reservation,
			release,
		);
	};
	const releaseAcceptedImage = (correlation: InvocationCorrelation): void =>
		retireAcceptedImage(imageKey(correlation));
	const settleAcceptedImageSubmission = (correlation: InvocationCorrelation): void => {
		const key = imageKey(correlation);
		const reservation = acceptedImages.get(key);
		if (!reservation) return;
		reservation.submissionPending = false;
		if (reservation.releaseRequested) {
			reservation.releaseRequested = false;
			retireAcceptedImage(key);
		}
	};
	const bindAcceptedImage = (correlation: InvocationCorrelation, handle: string | undefined): void => {
		const reservation = acceptedImages.get(imageKey(correlation));
		if (!reservation) return;
		reservation.awaitingAdoption = false;
		reservation.executionStarted = true;
		if (handle && reservation.handle === undefined) reservation.handle = handle;
		if (reservation.releaseRequested) retireAcceptedImage(imageKey(correlation));
	};
	// Promotion commits a queued image to its next own-run before agent_start supplies the exact resource handle.
	const awaitAcceptedImageAdoption = (correlation: InvocationCorrelation): void => {
		const reservation = acceptedImages.get(imageKey(correlation));
		if (reservation) reservation.awaitingAdoption = true;
	};
	const releaseImagesForStore = (store: PromptImageUploadStore | undefined): void => {
		for (const [key, reservation] of acceptedImages) {
			if (reservation.store !== store) continue;
			retireAcceptedImage(key);
		}
	};
	const pendingImageCleanups = new Set<PromptImageUploadStore>();
	const completeImageCleanups = (): void => {
		for (const store of pendingImageCleanups) releaseImagesForStore(store);
		pendingImageCleanups.clear();
	};
	let currentImageUploads: PromptImageUploadStore | undefined;
	const acceptedQueueCancellations = new Map<string, AcceptedQueueCancellation>();
	const disposeAcceptedQueueCancellations = async (): Promise<void> => {
		const cancellations = [...acceptedQueueCancellations.values()];
		const queuedRemovals = cancellations.filter(
			cancellation =>
				cancellation.accepted &&
				cancellation.queueCandidate &&
				(cancellation.disposition === "queued" || cancellation.disposition === "removed"),
		);
		for (const cancellation of cancellations)
			if (!cancellation.controller.signal.aborted) cancellation.controller.abort();

		const failures: unknown[] = [];
		const timedOut = Promise.withResolvers<void>();
		const timer = setTimeout(timedOut.resolve, SDK_ONLY_QUEUE_CANCELLATION_WAIT_MS);
		timer.unref();
		try {
			await Promise.all(
				queuedRemovals.map(async cancellation => {
					const publication = (async (): Promise<boolean> => {
						const disposition =
							cancellation.disposition === "queued"
								? await cancellation.dispositionPromise
								: cancellation.disposition;
						if (disposition === "promoted" || disposition === "consumed") return true;
						return disposition === "removed" && (await cancellation.removalTerminalization) === true;
					})();
					const published = await Promise.race([publication, timedOut.promise.then(() => false)]);
					const key = `${cancellation.correlation.commandId}:${cancellation.correlation.turnId}`;
					if (published || acceptedQueueCancellations.get(key) !== cancellation) {
						if (acceptedQueueCancellations.get(key) === cancellation) acceptedQueueCancellations.delete(key);
					} else {
						failures.push(
							cancellation.removalFailure ??
								new Error(
									`Queued prompt ${cancellation.correlation.commandId}:${cancellation.correlation.turnId} terminal publication was not confirmed during shutdown.`,
								),
						);
					}
				}),
			);
		} finally {
			clearTimeout(timer);
		}
		for (const cancellation of cancellations) {
			if (queuedRemovals.includes(cancellation)) continue;
			const key = `${cancellation.correlation.commandId}:${cancellation.correlation.turnId}`;
			if (acceptedQueueCancellations.get(key) === cancellation) acceptedQueueCancellations.delete(key);
		}
		if (failures.length > 0)
			throw Object.assign(
				new AggregateError(failures, "SDK runtime could not durably publish queued prompt cancellations."),
				{ code: "sdk_reconciliation_teardown_failed" },
			);
	};
	let active:
		| {
				sessionId: string;
				sessionIdentity: string;
				runtime: SessionSdkSessionRuntime;
				revisions: RevisionStore;
				cursors: CursorRegistry;
				reconciliation: InvocationReconciliation;
				steerReconciliation: KindAwareReconciliation;
				deadlineManager: PromptDeadlineManager;
				pending: Array<{
					kind: InvocationKind;
					correlation: InvocationCorrelation;
					connectionId: string | undefined;
					sdkRunToken: string;
				}>;
				registerBroker: () => Promise<void>;
				stopBrokerRecovery: () => void;
				quiesceInput: () => void;
				fenceGateResolutions: () => void;
				waitForGateResolutionQuiescence: () => Promise<void>;
				activeInvocation?: { kind: InvocationKind; correlation: InvocationCorrelation };
				drainedInvocations?: Array<{ kind: InvocationKind; correlation: InvocationCorrelation }>;
				attachedInvocations?: Array<{
					kind: InvocationKind;
					correlation: InvocationCorrelation;
					connectionId: string | undefined;
				}>;
				openLifecycleBatches: Array<{
					epoch: number;
					/** Session-initiated starts still reserve their own unmatched end. */
					unownedStart: boolean;
					invocations: Array<{
						kind: InvocationKind;
						correlation: InvocationCorrelation;
						connectionId: string | undefined;
						sdkRunToken: string;
					}>;
					attachedInvocations: Array<{
						kind: InvocationKind;
						correlation: InvocationCorrelation;
						connectionId: string | undefined;
					}>;
					/**
					 * Content frames observed before this batch's correlated agent_start
					 * reached the wire. The synchronous session subscription can see a
					 * message_update before emitLifecycle finishes awaiting durable start
					 * persistence; holding them here keeps the producer's start/content
					 * boundary for every SDK consumer. Each entry carries the recipients
					 * that owned the run when the event was produced: an owner attached
					 * later must not receive content from before its attachment.
					 */
					startPublished: boolean;
					/** Set once the hold bound dropped content for this batch; gates the single warning. */
					heldContentDropped: boolean;
					heldContent: Array<{
						event: AgentSessionEvent;
						recipients: Array<{ correlation: InvocationCorrelation; connectionId: string | undefined }>;
					}>;
				}>;
				disposeGate?: () => void;
				lifecycleActive: boolean;
				lifecycleEpoch: number;
				failureDiagnosticKeys: Set<string>;
				failureDiagnosticCodes: Map<string, string>;
				lifecycleTasks: Set<Promise<void>>;
				/** Failure reasons whose durable agent_failed write failed; the
				 * subsequent agent_end must re-record them before terminalizing or
				 * the record classifies terminal_ok (exact-head review P1). */
				unrecordedFailureReasons?: Map<
					string,
					{ code: string; message: string; providerDiagnostic?: ProviderDiagnostic }
				>;
		  }
		| undefined;
	type RuntimeState = NonNullable<typeof active>;
	type LifecycleBatch = RuntimeState["openLifecycleBatches"][number];
	type LifecycleOwner = { state: RuntimeState; sessionId: string; batch?: LifecycleBatch };
	const retiredLifecycleOwners = new Map<string, RuntimeState[]>();
	const retiredLifecycleOwnerTimers = new Map<RuntimeState, ReturnType<typeof setTimeout>>();
	const skillRecoveryControllers = new Map<string, AbortController>();
	const skillTerminalRecoveryControllers = new Map<string, AbortController>();
	const steerRefusalRecoveryTasks = new Map<string, Promise<void>>();
	const steerRefusalRecoveryControllers = new Map<string, AbortController>();
	const ambiguousLifecycleIdentities = new Set<string>();
	const lifecycleRunOwners = new Map<
		string,
		{ state: RuntimeState; batch?: LifecycleBatch; correlationKey?: string }
	>();
	const lifecycleScopeOwners = new WeakMap<AttemptScope, { state: RuntimeState; batch: LifecycleBatch }>();
	/**
	 * Attempt scopes observed on streamed session events of the active run. A run
	 * mints a new main-attempt scope per turn; remembering each scope's batch lets
	 * late tool updates keep their originating invocation instead of borrowing a
	 * successor's mutable activeInvocation.
	 */
	const streamedTurnScopeOwners = new WeakMap<AttemptScope, { state: RuntimeState; batch: LifecycleBatch }>();
	const lifecycleCorrelationKey = (correlation: InvocationCorrelation): string =>
		`${correlation.commandId}:${correlation.turnId}`;
	const sessionIdentityForContext = (ctx: ExtensionContext): string | undefined => {
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile?.();
		if (sessionFile) return `${sessionId}\u0000${sessionFile}`;
		const stateRoot = path.join(ctx.cwd, ".gjc", "state");
		return `${sessionId}\u0000${resolveReconciliationSessionFile(undefined, stateRoot, sessionId)}`;
	};
	const lifecycleStateForContext = (
		ctx: ExtensionContext,
		type: "agent_start" | "agent_end" | "agent_failed" = "agent_start",
	): RuntimeState | undefined => {
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionIdentity = sessionIdentityForContext(ctx);
		if (!sessionIdentity) return undefined;
		const retired = (retiredLifecycleOwners.get(sessionId) ?? []).filter(
			owner => owner.sessionIdentity === sessionIdentity,
		);
		if (type !== "agent_start") {
			if (ambiguousLifecycleIdentities.has(sessionIdentity)) return undefined;
			if (retired.length > 1) {
				ambiguousLifecycleIdentities.add(sessionIdentity);
				return undefined;
			}
			const delayedOwner = retired.find(owner => owner.openLifecycleBatches.length > 0);
			if (delayedOwner) {
				if (active?.sessionIdentity === sessionIdentity && active.lifecycleActive) {
					ambiguousLifecycleIdentities.add(sessionIdentity);
					return undefined;
				}
				return delayedOwner;
			}
		}
		if (active?.sessionIdentity === sessionIdentity) return active;
		// The same session id on another session file is the live session after its file
		// was relocated without a session_switch, as a committed rescope (`/move`,
		// `move_session`, `session.cwd.move`) does. The runtime still carries the
		// identity of the file it started on, so its routing identity follows the file
		// instead of dropping every later turn, tool and stream event of that session.
		// A different transcript arrives through session_switch or session_branch, which
		// restart the runtime. A retired owner of the same session id keeps the
		// fail-closed behavior: a tokenless event could be its delayed one.
		if (active && active.sessionId === sessionId && !retiredLifecycleOwners.has(sessionId)) {
			active.sessionIdentity = sessionIdentity;
			return active;
		}
		return retired[0];
	};
	const lifecycleStateForEvent = (
		ctx: ExtensionContext,
		type: "agent_start" | "agent_end" | "agent_failed",
		sdkRunToken: unknown,
	): RuntimeState | undefined =>
		typeof sdkRunToken === "string" && sdkRunToken.length > 0
			? lifecycleRunOwners.get(sdkRunToken)?.state
			: lifecycleStateForContext(ctx, type);
	const removeRetiredLifecycleOwner = (owner: RuntimeState): void => {
		const timer = retiredLifecycleOwnerTimers.get(owner);
		if (timer !== undefined) {
			clearTimeout(timer);
			retiredLifecycleOwnerTimers.delete(owner);
		}
		const owners = retiredLifecycleOwners.get(owner.sessionId);
		if (!owners) {
			ambiguousLifecycleIdentities.delete(owner.sessionIdentity);
			return;
		}
		const remaining = owners.filter(candidate => candidate !== owner);
		if (remaining.length === 0) retiredLifecycleOwners.delete(owner.sessionId);
		else retiredLifecycleOwners.set(owner.sessionId, remaining);
		const remainingSameIdentity = remaining.filter(candidate => candidate.sessionIdentity === owner.sessionIdentity);
		if (remainingSameIdentity.length < 2) ambiguousLifecycleIdentities.delete(owner.sessionIdentity);
		// Expiry is the final lifecycle-reference boundary. Do not retain
		// diagnostic suppression or failed-write recovery state after the owner is
		// no longer eligible to receive a delayed event.
		owner.failureDiagnosticKeys.clear();
		owner.failureDiagnosticCodes.clear();
		owner.unrecordedFailureReasons?.clear();
		for (const [token, binding] of lifecycleRunOwners) if (binding.state === owner) lifecycleRunOwners.delete(token);
	};
	const hasQueuedTerminalRecovery = (owner: RuntimeState): boolean =>
		[...acceptedQueueCancellations.values()].some(
			cancellation => cancellation.disposition === "removed" && owner.deadlineManager.has(cancellation.correlation),
		);
	const maybeRetireLifecycleOwner = (owner: RuntimeState): void => {
		if (
			owner.pending.length > 0 ||
			owner.openLifecycleBatches.length > 0 ||
			(owner.attachedInvocations?.length ?? 0) > 0 ||
			(owner.drainedInvocations?.length ?? 0) > 0 ||
			owner.lifecycleTasks.size > 0 ||
			hasQueuedTerminalRecovery(owner)
		)
			return;
		removeRetiredLifecycleOwner(owner);
	};
	const removeLifecycleTokenAliases = (owner: RuntimeState, correlation: InvocationCorrelation): void => {
		const target = lifecycleCorrelationKey(correlation);
		for (const [token, binding] of lifecycleRunOwners) {
			if (binding.state === owner && binding.correlationKey === target) lifecycleRunOwners.delete(token);
		}
	};
	const removeLifecycleReferences = (owner: RuntimeState, correlation: InvocationCorrelation): void => {
		const target = lifecycleCorrelationKey(correlation);
		const retainedPending = owner.pending.filter(entry => lifecycleCorrelationKey(entry.correlation) !== target);
		owner.pending.splice(0, owner.pending.length, ...retainedPending);
		for (const batch of owner.openLifecycleBatches) {
			batch.invocations = batch.invocations.filter(entry => lifecycleCorrelationKey(entry.correlation) !== target);
			batch.attachedInvocations = batch.attachedInvocations.filter(
				entry => lifecycleCorrelationKey(entry.correlation) !== target,
			);
		}
		// Retiring an SDK correlation must not discard an unrelated session-
		// initiated start. Its delayed end still belongs to that empty batch.
		owner.openLifecycleBatches = owner.openLifecycleBatches.filter(
			batch => batch.unownedStart || batch.invocations.length > 0 || batch.attachedInvocations.length > 0,
		);
		owner.drainedInvocations = owner.drainedInvocations?.filter(
			entry => lifecycleCorrelationKey(entry.correlation) !== target,
		);
		owner.attachedInvocations = owner.attachedInvocations?.filter(
			entry => lifecycleCorrelationKey(entry.correlation) !== target,
		);
		if (owner.activeInvocation && lifecycleCorrelationKey(owner.activeInvocation.correlation) === target) {
			const replacement =
				owner.openLifecycleBatches.flatMap(batch => batch.invocations)[0] ?? owner.attachedInvocations?.[0];
			owner.activeInvocation = replacement
				? { kind: replacement.kind, correlation: replacement.correlation }
				: undefined;
		}
		removeLifecycleTokenAliases(owner, correlation);
		if (owner === active) {
			const owners = new Set<string>();
			const activeBatch = owner.activeInvocation
				? owner.openLifecycleBatches.find(batch =>
						batch.invocations.some(
							entry =>
								lifecycleCorrelationKey(entry.correlation) ===
								lifecycleCorrelationKey(owner.activeInvocation!.correlation),
						),
					)
				: undefined;
			for (const entry of activeBatch?.invocations ?? [])
				if (entry.connectionId !== undefined) owners.add(entry.connectionId);
			activePromptOwnerHolder.connectionIds = owners.size > 0 ? owners : undefined;
			const turnId = owner.activeInvocation?.correlation.turnId;
			if (activePromptOwnerHolder.turnId !== turnId) {
				activePromptOwnerHolder.turnId = turnId;
				activePromptOwnerHolder.awaitedHoldGeneration = 0;
			}
		}
	};
	// Shared with the control surface's terminal abort: the correlated
	// agent_end publication capture (AC 19). terminalAbort installs a fresh
	// resolver before settling the abort; emitLifecycle resolves it with the
	// OBSERVED publication result when the aborted run's lifecycle event
	// lands, so the durable stopped row never claims terminalPublished without
	// observing it (review thread P2). Single slot: only the abort that
	// reaches the stopped path awaits it; a concurrent abort for the same turn
	// is settled by the durable marker transaction instead.
	const terminalPublicationCapture: {
		waiters?: Array<{ epoch: number; correlationKey?: string; resolve: (observed: boolean) => void }>;
	} = {};
	type DeadlineTerminalizationObservation = {
		owner: RuntimeState;
		handle: string;
		epoch: number;
		lifecycleEpoch: number;
		deadlineMaxAt: number;
		terminalPublication: Promise<boolean>;
		eventCaptured: boolean;
		eventPrepared: boolean;
		deadlineAbortStarted: boolean;
		terminalCommitted: boolean;
		eventCapture: Promise<void>;
		resolveEventCapture: () => void;
		observed?: boolean;
		terminalContent?: TurnResultContent;
		terminalHasActivity?: boolean;
		terminalOutcome?: InvocationOutcome;
		sessionId?: string;
		clearUnrecordedFailure?: () => void;
		releaseTerminalRetention?: () => void;
		removeWaiter: () => void;
	};
	const deadlineTerminalizationObservations = new Map<string, DeadlineTerminalizationObservation>();
	const cleanupDeadlineTerminalizationObservation = (
		key: string,
		observation: DeadlineTerminalizationObservation,
	): void => {
		observation.removeWaiter();
		observation.releaseTerminalRetention?.();
		observation.releaseTerminalRetention = undefined;
		if (deadlineTerminalizationObservations.get(key) === observation) deadlineTerminalizationObservations.delete(key);
	};
	const deadlineOutcomeAfterAbort = (
		correlation: InvocationCorrelation,
		outcome: InvocationOutcome | undefined,
		hasActivity?: boolean,
	): InvocationOutcome | undefined => {
		const observation = deadlineTerminalizationObservations.get(lifecycleCorrelationKey(correlation));
		if (!observation?.deadlineAbortStarted || outcome?.kind !== "stopped" || outcome.reason !== "cancelled")
			return outcome;
		return failedPromptOutcome({
			code: "prompt_deadline_exceeded",
			provenance: "deadline",
			evidence: hasActivity === true ? { hasActivity: true } : {},
		});
	};
	// Shared with the control surface: the SDK connection owning the currently
	// active prompt/skill turn. Cleared at every agent_end (terminal lifecycle
	// boundary) so a stale owner never authorizes an abort against a later
	// turn it did not submit, and never set for agent-initiated turns (review
	// thread P1).
	const activePromptOwnerHolder: {
		connectionIds?: Set<string>;
		lifecycleEpoch?: number;
		turnId?: string;
		awaitedHoldGeneration?: number;
	} = {};
	let nextLifecycleEpoch = 0;
	const skillTerminalRecoveryKeys = new Set<string>();
	/**
	 * Exactly one correlated terminal BOUNDARY (agent_end) may reach the wire per
	 * correlation. The provider agent_end handler and the prompt-deadline expiry can both
	 * reach their emission after the other has already published: the handler captures its
	 * transitions synchronously and then awaits durable writes, while the deadline callback
	 * fires only after its own claim/finalize awaits have settled. Neither can be stopped by
	 * removing lifecycle references, and noteTransition is a no-op once the record is
	 * terminal, so durable state would record one outcome while clients received two. This
	 * claim is the shared arbiter, taken synchronously -- no await between the check and the
	 * set -- by whoever is about to publish the boundary.
	 *
	 * The key is never removed at cleanup: dropping it when the correlation retires would
	 * re-open the window, and would stop a late real boundary from being idempotent for an
	 * already-retired correlation. Growth is bounded by FIFO eviction instead (a Set
	 * preserves insertion order). A correlation displaced by 1024 later boundaries is long
	 * retired, and its durable record stays authoritative for anything a consumer missed.
	 *
	 * Eviction must never reach a correlation that can still be published (review P1). A
	 * handler captures its transitions, awaits durable writes, and claims only immediately
	 * before its emit; parked on those awaits, 1024 later boundaries would otherwise evict
	 * its key and let its delayed agent_end publish a SECOND boundary for a correlation the
	 * deadline already terminalized. Every would-be publisher therefore RETAINS its
	 * correlations for as long as it can still reach a claim, and a retained key is skipped
	 * as an eviction victim.
	 */
	const terminalBoundaryClaims = new RetainedTerminalBoundaryRegistry();
	const retainTerminalBoundaries = (
		invocations: ReadonlyArray<{ correlation: InvocationCorrelation }>,
	): (() => void) =>
		terminalBoundaryClaims.retain(invocations.map(({ correlation }) => lifecycleCorrelationKey(correlation)));
	const claimTerminalBoundary = (correlation: InvocationCorrelation): boolean =>
		terminalBoundaryClaims.claim(lifecycleCorrelationKey(correlation));
	const hasClaimedTerminalBoundary = (correlation: InvocationCorrelation): boolean =>
		terminalBoundaryClaims.hasClaimed(lifecycleCorrelationKey(correlation));
	const resolveDeadlineTerminalPublicationWaiters = (
		observation: DeadlineTerminalizationObservation,
		correlation: InvocationCorrelation,
		observed: boolean,
	): void => {
		const waiters = terminalPublicationCapture.waiters;
		if (!waiters) return;
		const key = lifecycleCorrelationKey(correlation);
		const matched = waiters.filter(
			waiter => waiter.epoch === observation.lifecycleEpoch && waiter.correlationKey === key,
		);
		const remaining = waiters.filter(waiter => !matched.includes(waiter));
		terminalPublicationCapture.waiters = remaining.length > 0 ? remaining : undefined;
		for (const waiter of matched) waiter.resolve(observed);
	};
	const publishDeadlineTerminalBoundary = (
		observation: DeadlineTerminalizationObservation,
		correlation: InvocationCorrelation,
		outcome: InvocationOutcome,
	): boolean => {
		const owner = observation.owner;
		const key = lifecycleCorrelationKey(correlation);
		if (!claimTerminalBoundary(correlation)) {
			const previouslyPublished = terminalBoundaryClaims.publicationResult(key) === true;
			if (previouslyPublished) {
				observation.observed = true;
				resolveDeadlineTerminalPublicationWaiters(observation, correlation, true);
				return true;
			}
			terminalBoundaryClaims.releaseClaim(key);
			if (!claimTerminalBoundary(correlation)) return false;
		}
		const sequenceBefore = owner.runtime.host.events.sequence;
		try {
			owner.runtime.emitEvent({
				type: "agent_end",
				sessionId: observation.sessionId ?? owner.sessionId,
				...correlation,
				...(observation.terminalContent === undefined ? {} : { content: observation.terminalContent }),
				...(observation.terminalHasActivity ? { hasActivity: true } : {}),
				outcome,
			});
			terminalBoundaryClaims.setPublicationResult(key, true);
			observation.observed = true;
			resolveDeadlineTerminalPublicationWaiters(observation, correlation, true);
			return true;
		} catch (error) {
			if (owner.runtime.host.events.sequence > sequenceBefore) {
				terminalBoundaryClaims.setPublicationResult(key, true);
				observation.observed = true;
				logger.warn("sdk: terminal boundary broadcast failed after replay-ring append", {
					commandId: correlation.commandId,
					turnId: correlation.turnId,
					code: brokerDiagnosticCode(error),
				});
				resolveDeadlineTerminalPublicationWaiters(observation, correlation, true);
				return true;
			}
			terminalBoundaryClaims.releaseClaim(key);
			observation.observed = false;
			resolveDeadlineTerminalPublicationWaiters(observation, correlation, false);
			return false;
		}
	};
	const trackLifecycle = (handler: () => Promise<void>, owner: RuntimeState | undefined): Promise<void> => {
		if (!owner) return Promise.resolve();
		let task: Promise<void>;
		task = handler().finally(() => {
			owner.lifecycleTasks.delete(task);
			maybeRetireLifecycleOwner(owner);
		});
		owner.lifecycleTasks.add(task);
		return task;
	};
	/**
	 * Publish one correlated content frame per owning invocation, plus one
	 * unpositioned copy for connections that negotiated turn streaming. A shared run therefore lets every submitter attribute the content
	 * to its own prompt without exposing it to ordinary attached clients.
	 * Content is best-effort and bypasses the lifecycle replay ring; the turn
	 * producing it is authoritative.
	 */
	const publishContentFrames = (
		current: RuntimeState,
		event: AgentSessionEvent,
		invocations: ReadonlyArray<{ correlation: InvocationCorrelation; connectionId: string | undefined }>,
	): void => {
		try {
			const isMessageUpdate = event.type === "message_update";
			let fullPayload: ReturnType<typeof toAgentWireEventPayload> | undefined;
			let compactPayload: ReturnType<typeof toCompactTurnStreamEventPayload> | undefined;
			const getFullPayload = (): ReturnType<typeof toAgentWireEventPayload> => {
				if (fullPayload === undefined) fullPayload = toAgentWireEventPayload(event);
				return fullPayload;
			};
			const getCompactPayload = (): ReturnType<typeof toCompactTurnStreamEventPayload> => {
				if (compactPayload === undefined) compactPayload = toCompactTurnStreamEventPayload(event);
				return compactPayload;
			};
			const delivered = new Set<string>();
			for (const invocation of invocations) {
				if (invocation.connectionId === undefined) continue;
				delivered.add(invocation.connectionId);
				const wantsCompact =
					isMessageUpdate &&
					current.runtime.hasConnectionCapability(invocation.connectionId, TURN_STREAM_COMPACT_CAPABILITY);
				current.runtime.sendFrameTo(invocation.connectionId, {
					type: "event",
					kind: event.type,
					payload: wantsCompact ? getCompactPayload() : getFullPayload(),
					...invocation.correlation,
				});
			}
			// A relay, dashboard or ACP client can follow a turn submitted by another
			// client or typed in the host's terminal. It negotiates the stream capability,
			// so give it the same live content frames without inventing a submitter
			// correlation. Whether it also counts as demand is the observer capability's
			// concern, not delivery's.
			const observers = current.runtime
				.connectionIdsWithCapabilities([TURN_STREAM_CAPABILITY], event.type)
				.filter(connectionId => !delivered.has(connectionId));
			if (observers.length === 0) return;
			if (!isMessageUpdate) {
				current.runtime.sendFrameToConnections(observers, {
					type: "event",
					kind: event.type,
					payload: getFullPayload(),
				});
				return;
			}
			const compactObservers: string[] = [];
			const legacyObservers: string[] = [];
			for (const connectionId of observers) {
				if (current.runtime.hasConnectionCapability(connectionId, TURN_STREAM_COMPACT_CAPABILITY)) {
					compactObservers.push(connectionId);
				} else {
					legacyObservers.push(connectionId);
				}
			}
			if (compactObservers.length > 0) {
				current.runtime.sendFrameToConnections(compactObservers, {
					type: "event",
					kind: event.type,
					payload: getCompactPayload(),
				});
			}
			if (legacyObservers.length > 0) {
				current.runtime.sendFrameToConnections(legacyObservers, {
					type: "event",
					kind: event.type,
					payload: getFullPayload(),
				});
			}
		} catch {
			// Streamed content is best-effort; the turn producing it is authoritative.
		}
	};
	/**
	 * Upper bound on content events held for one batch while its correlated
	 * agent_start is still being durably recorded. A start write normally settles
	 * in milliseconds, so this is only reached when persistence is wedged. Past
	 * the bound the OLDEST held content is dropped (with one warning per batch):
	 * content is never published before its start, so a wedged write degrades
	 * to a gap in the stream, not an inverted start/content boundary, and it
	 * can never accumulate an entire response in memory. The turn's terminal
	 * result remains authoritative for anything a consumer did not see.
	 */
	const MAX_HELD_CONTENT_EVENTS = 256;
	/**
	 * Release content that arrived before the batch's correlated agent_start
	 * reached the wire. Called once per batch, after the start frames are
	 * published (or after the start publication path gave up), so SDK consumers
	 * observe start before any content, in producer order.
	 */
	const releaseHeldContent = (current: RuntimeState, batch: LifecycleBatch): void => {
		if (batch.startPublished) return;
		batch.startPublished = true;
		const held = batch.heldContent;
		batch.heldContent = [];
		for (const { event, recipients } of held) publishContentFrames(current, event, recipients);
	};
	const emitLifecycle = async (
		type: "agent_start" | "agent_end" | "agent_failed",
		ctx: ExtensionContext,
		failureCause?: unknown,
		maintenanceOutcome?: string,
		lifecycleOwner?: LifecycleOwner,
		terminalContent?: TurnResultContent,
		terminalHasActivity = false,
		terminalOutcome?: InvocationOutcome,
		stopReason?: AgentEndEvent["stopReason"],
		startToken?: string,
		startTokens?: string[],
		startLifecycleScope?: AttemptScope,
	): Promise<void> => {
		const current = lifecycleOwner?.state ?? active;
		if (!current) return;
		const imageRunHandle =
			type === "agent_start" && acceptedImages.size > 0
				? options.terminalAbortSeams?.getActivePromptHandle()
				: undefined;
		const failureBatch = lifecycleOwner?.batch;
		const adoptLifecycleBatch = (batch: LifecycleBatch | undefined): void => {
			current.activeInvocation = batch?.invocations[0];
			current.drainedInvocations = batch
				? [...batch.invocations, ...batch.attachedInvocations].map(({ kind, correlation }) => ({
						kind,
						correlation,
					}))
				: undefined;
			current.attachedInvocations = batch?.attachedInvocations.slice();
			const owners = new Set<string>();
			for (const entry of batch?.invocations ?? [])
				if (entry.connectionId !== undefined) owners.add(entry.connectionId);
			if (current === active) {
				activePromptOwnerHolder.connectionIds = owners.size > 0 ? owners : undefined;
				const turnId = batch?.invocations[0]?.correlation.turnId;
				if (activePromptOwnerHolder.turnId !== turnId) {
					activePromptOwnerHolder.turnId = turnId;
					activePromptOwnerHolder.awaitedHoldGeneration = 0;
				}
			}
		};
		let transitions: Array<{ kind: InvocationKind; correlation: InvocationCorrelation }> = [];
		if (type === "agent_failed") {
			const activeInvocation = failureBatch?.invocations[0] ?? current.activeInvocation;
			const activeBatch = activeInvocation
				? (failureBatch ??
					current.openLifecycleBatches.find(batch =>
						batch.invocations.some(
							entry =>
								entry.correlation.commandId === activeInvocation.correlation.commandId &&
								entry.correlation.turnId === activeInvocation.correlation.turnId,
						),
					))
				: undefined;
			const fallback =
				activeBatch?.invocations ??
				current.drainedInvocations ??
				(activeInvocation ? [activeInvocation] : current.pending);
			// In-run ATTACHED correlations share the failing run: without their
			// agent_failed diagnostic the later agent_end marks them terminal_ok
			// after a failed shared run (exact-head review P1). Deduplicate by
			// correlation against the fallback set.
			const seen = new Set(fallback.map(({ correlation }) => `${correlation.commandId}:${correlation.turnId}`));
			const attached = (activeBatch?.attachedInvocations ?? current.attachedInvocations ?? []).filter(
				({ correlation }) => {
					const id = `${correlation.commandId}:${correlation.turnId}`;
					if (seen.has(id)) return false;
					seen.add(id);
					return true;
				},
			);
			transitions = [...fallback, ...attached].map(({ kind, correlation }) => ({ kind, correlation }));
		} else if (type === "agent_start") {
			const scopeOwner = startLifecycleScope ? lifecycleScopeOwners.get(startLifecycleScope) : undefined;
			const scopeBatch =
				scopeOwner?.state === current && current.openLifecycleBatches.includes(scopeOwner.batch)
					? scopeOwner.batch
					: undefined;
			current.lifecycleEpoch = scopeBatch?.epoch ?? ++nextLifecycleEpoch;
			if (current === active) activePromptOwnerHolder.lifecycleEpoch = current.lifecycleEpoch;
			// Mark lifecycle active even when the drain is empty: a monitor/cron
			// run started by the session has no SDK pending entry but is still a
			// real active run that later in-run promotions must attach to instead
			// of falling back to pending (review P1). Only an explicitly bound
			// continuation retains a previous public lifecycle boundary.
			current.lifecycleActive = true;
			// Drain EVERY entry admitted for this run: a continuation may promote
			// several follow-ups (each with its own requester correlation) into one
			// run, and each submitting connection must be able to terminal-abort it.
			// Entries are only created for submissions that actually start their own
			// turn (queued-while-streaming submissions never push), so a mid-prompt
			// continuation agent_start with an empty queue leaves the current owner
			// untouched (review thread P1).
			const cohort = new Set(startTokens);
			if (startToken) cohort.add(startToken);
			const matchingPending =
				cohort.size > 0 ? current.pending.filter(entry => cohort.has(entry.sdkRunToken)) : current.pending.slice();
			const matchingKeys = new Set(matchingPending.map(entry => entry.sdkRunToken));
			const pendingSnapshot = current.pending.splice(0);
			const drained = pendingSnapshot.filter(entry => matchingKeys.has(entry.sdkRunToken));
			current.pending.push(...pendingSnapshot.filter(entry => !matchingKeys.has(entry.sdkRunToken)));
			const existingTokenBatch =
				typeof startToken === "string" && startToken.length > 0
					? lifecycleRunOwners.get(startToken)?.batch
					: undefined;
			const continuationBatch =
				scopeBatch ??
				(drained.length === 0 && existingTokenBatch && current.openLifecycleBatches.includes(existingTokenBatch)
					? existingTokenBatch
					: undefined);
			let batch: LifecycleBatch;
			if (!continuationBatch) {
				// Every new run owns an end, including interactive/monitor runs
				// without SDK invocations. Their delayed ends must never consume
				// the next SDK run's terminal receipt.
				batch = {
					epoch: current.lifecycleEpoch,
					unownedStart: drained.length === 0,
					invocations: drained,
					attachedInvocations: [],
					startPublished: drained.length === 0,
					heldContentDropped: false,
					heldContent: [],
				};
				current.openLifecycleBatches.push(batch);
			} else {
				// The producer consumed the predecessor end, or this is the same
				// token-owned run. Preserve its attached owners and single final end.
				batch = continuationBatch;
				batch.invocations.push(...drained);
				if (drained.length > 0) batch.startPublished = false;
			}
			if (startLifecycleScope) lifecycleScopeOwners.set(startLifecycleScope, { state: current, batch });
			for (const entry of drained) {
				lifecycleRunOwners.set(entry.sdkRunToken, {
					state: current,
					batch,
					correlationKey: lifecycleCorrelationKey(entry.correlation),
				});
			}
			adoptLifecycleBatch(batch);
			for (const entry of drained) {
				if (entry.kind !== "prompt") continue;
				bindAcceptedImage(entry.correlation, imageRunHandle);
				if (current.deadlineManager.isExpiring(entry.correlation))
					current.deadlineManager.captureExpiringRun(entry.correlation);
				else current.deadlineManager.onRunStarted(entry.correlation);
			}
			transitions = drained.map(({ kind, correlation }) => ({ kind, correlation }));
			// Mark submissions as having started execution so cancelPreflight can distinguish
			// preflight cancellations (which succeed) from aborts after agent_start (which don't).
			for (const { correlation } of transitions) {
				const cancellationRecord = acceptedQueueCancellations.get(`${correlation.commandId}:${correlation.turnId}`);
				if (cancellationRecord) {
					cancellationRecord.ExecutionStarted = true;
				}
			}
		} else {
			// Pair this agent_end with the oldest unmatched start. A delayed
			// aborted-turn end that lands after a successor agent_start must
			// terminalize the aborted invocation, never the successor.
			const ended = failureBatch ?? current.openLifecycleBatches[0];
			const baseTransitions = ended
				? ended.invocations.map(({ kind, correlation }) => ({ kind, correlation }))
				: current.activeInvocation
					? [current.activeInvocation]
					: [];
			const attached = ended?.attachedInvocations ?? current.attachedInvocations ?? [];
			const seen = new Set(
				baseTransitions.map(({ correlation }) => `${correlation.commandId}:${correlation.turnId}`),
			);
			transitions = [
				...baseTransitions,
				...attached.filter(({ correlation }) => {
					const id = `${correlation.commandId}:${correlation.turnId}`;
					if (seen.has(id)) return false;
					seen.add(id);
					return true;
				}),
			];
		}
		// A delayed end belongs to the immutable epoch of the oldest unmatched
		// lifecycle batch, not the mutable session-global epoch a successor start
		// may already have advanced to. Publication proof and race retirement must
		// use the same batch identity as reconciliation.
		const eventLifecycleEpoch =
			(type === "agent_failed" || type === "agent_end") && failureBatch
				? failureBatch.epoch
				: current.lifecycleEpoch;
		const resolveTerminalPublicationWaiters = (
			observed: boolean,
			correlatedObservations: ReadonlyMap<string, boolean>,
		): void => {
			if (type !== "agent_end") return;
			const waiters = terminalPublicationCapture.waiters;
			if (!waiters) return;
			const transitionsMatch = (waiter: { correlationKey?: string }): boolean =>
				waiter.correlationKey === undefined ||
				transitions.some(({ correlation }) => lifecycleCorrelationKey(correlation) === waiter.correlationKey);
			const deferredFramesReady = (waiter: { correlationKey?: string }): boolean => {
				if (waiter.correlationKey !== undefined)
					return (
						!deferredTerminalOutcomeRequired.has(waiter.correlationKey) ||
						correlatedObservations.has(waiter.correlationKey)
					);
				return !transitions.some(({ correlation }) => {
					const key = lifecycleCorrelationKey(correlation);
					return deferredTerminalOutcomeRequired.has(key) && !correlatedObservations.has(key);
				});
			};
			const matched = waiters.filter(
				waiter => waiter.epoch === eventLifecycleEpoch && transitionsMatch(waiter) && deferredFramesReady(waiter),
			);
			const remaining = waiters.filter(waiter => !matched.includes(waiter));
			terminalPublicationCapture.waiters = remaining.length === 0 ? undefined : remaining;
			for (const waiter of matched) {
				waiter.resolve(
					waiter.correlationKey === undefined
						? observed
						: (correlatedObservations.get(waiter.correlationKey) ?? false),
				);
			}
		};
		const retireEndedLifecycleBatch = (): void => {
			const ended = failureBatch ?? current.openLifecycleBatches[0];
			if (!ended) return;
			const transitionKeys = new Set(
				transitions.map(({ correlation }) => `${correlation.commandId}:${correlation.turnId}`),
			);
			if (
				(ended.invocations.length > 0 || ended.attachedInvocations.length > 0) &&
				![...ended.invocations, ...ended.attachedInvocations].some(({ correlation }) =>
					transitionKeys.has(`${correlation.commandId}:${correlation.turnId}`),
				)
			)
				return;
			const index = current.openLifecycleBatches.indexOf(ended);
			if (index >= 0) current.openLifecycleBatches.splice(index, 1);
		};
		const scheduleSkillTerminalRecovery = (invocation: {
			kind: InvocationKind;
			correlation: InvocationCorrelation;
		}): void => {
			if (invocation.kind !== "skill") return;
			const recoveryKey = `${invocation.correlation.commandId}:${invocation.correlation.turnId}`;
			if (skillTerminalRecoveryKeys.has(recoveryKey)) return;
			skillTerminalRecoveryKeys.add(recoveryKey);
			const controller = new AbortController();
			skillTerminalRecoveryControllers.set(recoveryKey, controller);
			const attempt = async (): Promise<void> => {
				try {
					const unrecorded = current.unrecordedFailureReasons?.get(recoveryKey);
					if (unrecorded !== undefined) {
						await current.reconciliation.noteTransition("skill", invocation.correlation, {
							type: "agent_failed",
							// The cached reason is the only surviving copy of this failure after
							// both earlier writes failed, so replay it whole: dropping the carrier
							// here loses the classification exactly when durability was in doubt.
							error: (() => {
								const wrapped = Object.assign(new Error(unrecorded.message), {
									code: unrecorded.code,
									...(unrecorded.providerDiagnostic === undefined
										? {}
										: { providerDiagnostic: unrecorded.providerDiagnostic }),
								});
								if (isLocalModelRefusal(unrecorded)) markLocalModelRefusal(wrapped);
								return wrapped;
							})(),
						} as never);
						current.unrecordedFailureReasons?.delete(recoveryKey);
					}
					await current.reconciliation.noteTransition("skill", invocation.correlation, { type: "agent_end" });
					skillTerminalRecoveryKeys.delete(recoveryKey);
					current.failureDiagnosticKeys.delete(recoveryKey);
					for (const batch of current.openLifecycleBatches) {
						batch.invocations = batch.invocations.filter(
							entry =>
								entry.correlation.commandId !== invocation.correlation.commandId ||
								entry.correlation.turnId !== invocation.correlation.turnId,
						);
					}
					current.openLifecycleBatches = current.openLifecycleBatches.filter(
						batch => batch.unownedStart || batch.invocations.length > 0 || batch.attachedInvocations.length > 0,
					);
					current.drainedInvocations = current.drainedInvocations?.filter(
						entry =>
							entry.correlation.commandId !== invocation.correlation.commandId ||
							entry.correlation.turnId !== invocation.correlation.turnId,
					);
					if (
						current.activeInvocation?.correlation.commandId === invocation.correlation.commandId &&
						current.activeInvocation.correlation.turnId === invocation.correlation.turnId
					)
						adoptLifecycleBatch(current.openLifecycleBatches[0]);
					if (current.openLifecycleBatches.length === 0) current.lifecycleActive = false;
				} catch (error) {
					if (controller.signal.aborted) {
						skillTerminalRecoveryKeys.delete(recoveryKey);
						return;
					}
					logger.error("SDK skill lifecycle terminal recovery retrying", {
						commandId: invocation.correlation.commandId,
						turnId: invocation.correlation.turnId,
						error: sanitizePromptFailure(error),
					});
					const wait = Promise.withResolvers<void>();
					const timer = setTimeout(wait.resolve, 1_000);
					timer.unref();
					const onAbort = () => {
						clearTimeout(timer);
						wait.resolve();
					};
					controller.signal.addEventListener("abort", onAbort, { once: true });
					await wait.promise;
					controller.signal.removeEventListener("abort", onAbort);
					if (controller.signal.aborted) {
						skillTerminalRecoveryKeys.delete(recoveryKey);
						return;
					}
					return attempt();
				}
			};
			void attempt().finally(() => skillTerminalRecoveryControllers.delete(recoveryKey));
		};
		if (type === "agent_end" && isContinuingMidRunMaintenanceOutcome(maintenanceOutcome)) {
			try {
				current.runtime.emitEvent({ type, sessionId: ctx.sessionManager.getSessionId() });
			} catch {
				// Maintenance checkpoints are non-terminal lifecycle observations.
			}
			return;
		}
		const correlationKey = (correlation: InvocationCorrelation): string =>
			`${correlation.commandId}:${correlation.turnId}`;
		if (type === "agent_failed") {
			transitions = transitions.filter(
				invocation => !current.failureDiagnosticKeys.has(correlationKey(invocation.correlation)),
			);
			const diagnosticCode = sanitizePromptFailure(
				failureCause ?? Object.assign(new Error("agent run failed"), { code: "agent_failed" }),
			).code;
			for (const invocation of transitions)
				current.failureDiagnosticKeys.add(correlationKey(invocation.correlation));
			for (const invocation of transitions)
				current.failureDiagnosticCodes.set(correlationKey(invocation.correlation), diagnosticCode);
		}
		// Observe whether the lifecycle publication actually landed: a terminal
		// abort awaits this result so its durable row only claims
		// terminalPublished when the correlated agent_end event reached the
		// ring/broadcast (review thread P2). Reconciliation or event failure is
		// recorded as observed=false, never rethrown into the api handler.
		let observed = true;
		const terminalPublicationByCorrelation = new Map<string, boolean>();
		const deferredTerminalOutcomeRequired = new Set<string>();
		const failedTransitions: Array<{ kind: InvocationKind; correlation: InvocationCorrelation }> = [];
		// Retained BEFORE the first durable await: from here this publisher can still
		// reach the claim below, so no later boundary may evict its correlations while
		// it is parked. A start retains too -- its keys are not published yet, so the
		// protection is inert, and one unconditional release path cannot leak.
		const releaseTerminalRetention = retainTerminalBoundaries(transitions);
		try {
			for (const invocation of transitions) {
				try {
					const reasonKey = `${invocation.correlation.commandId}:${invocation.correlation.turnId}`;
					const unrecorded = type === "agent_end" ? current.unrecordedFailureReasons?.get(reasonKey) : undefined;
					const deferDeadlineTerminal =
						type === "agent_end" &&
						invocation.kind === "prompt" &&
						current.deadlineManager.shouldDeferTerminalTransition(invocation.correlation);
					const preserveDeadlineRecovery =
						type === "agent_start" &&
						invocation.kind === "prompt" &&
						current.deadlineManager.shouldDeferTerminalTransition(invocation.correlation);
					const observation = deferDeadlineTerminal
						? deadlineTerminalizationObservations.get(lifecycleCorrelationKey(invocation.correlation))
						: undefined;
					const invocationTerminalOutcome = deadlineOutcomeAfterAbort(
						invocation.correlation,
						terminalOutcome,
						terminalHasActivity,
					);
					if (type === "agent_end" && invocation.kind === "prompt")
						current.deadlineManager.noteTerminalTransition(
							invocation.correlation,
							unrecorded,
							terminalContent !== undefined || terminalHasActivity || invocationTerminalOutcome !== undefined
								? ({
										content: terminalContent,
										hasActivity: terminalHasActivity,
										...(invocationTerminalOutcome === undefined
											? {}
											: { outcome: invocationTerminalOutcome }),
									} satisfies PromptTerminalTransitionEvidence)
								: undefined,
							deferDeadlineTerminal,
						);
					if (type === "agent_end") {
						let terminalKey: string | undefined;
						let capturedOutcome = invocationTerminalOutcome;
						if (deferDeadlineTerminal) {
							terminalKey = lifecycleCorrelationKey(invocation.correlation);
							deferredTerminalOutcomeRequired.add(terminalKey);
							if (observation) {
								observation.owner = current;
								observation.eventCaptured = true;
								observation.terminalContent = terminalContent;
								observation.terminalHasActivity = terminalHasActivity;
								if (capturedOutcome !== undefined) observation.terminalOutcome = capturedOutcome;
								observation.sessionId = lifecycleOwner?.sessionId ?? current.sessionId;
								observation.clearUnrecordedFailure = () => current.unrecordedFailureReasons?.delete(reasonKey);
							}
						}
						let diagnosticWriteFailed = false;
						let diagnosticWriteError: unknown;
						if (unrecorded !== undefined) {
							try {
								await current.reconciliation.noteTransition(invocation.kind, invocation.correlation, {
									type: "agent_failed",
									error: (() => {
										const wrapped = Object.assign(new Error(unrecorded.message), {
											code: unrecorded.code,
											...(unrecorded.providerDiagnostic === undefined
												? {}
												: { providerDiagnostic: unrecorded.providerDiagnostic }),
										});
										if (isLocalModelRefusal(unrecorded)) markLocalModelRefusal(wrapped);
										return wrapped;
									})(),
								} as never);
								current.unrecordedFailureReasons?.delete(reasonKey);
							} catch (error) {
								diagnosticWriteFailed = true;
								diagnosticWriteError = error;
							}
						}
						if (deferDeadlineTerminal) {
							if (capturedOutcome !== undefined) {
								try {
									const staged = await current.reconciliation.stagePendingTerminalOutcome(
										invocation.kind,
										invocation.correlation,
										capturedOutcome,
										true,
										observation?.deadlineMaxAt,
									);
									if (staged !== undefined) capturedOutcome = staged;
								} catch {
									// The in-memory observation remains owned by the deadline
									// retry path if durable staging is still unavailable.
								}
							}
							if (observation) {
								if (capturedOutcome !== undefined) observation.terminalOutcome = capturedOutcome;
								observation.eventPrepared = true;
								observation.resolveEventCapture();
							}
						}
						if (diagnosticWriteFailed) throw diagnosticWriteError;
					}
					// agent_failed is additive diagnostic state; agent_end remains the
					// lifecycle boundary that terminalizes ownership and deadlines.
					const frame =
						type === "agent_failed"
							? {
									type,
									error:
										failureCause ?? Object.assign(new Error("agent run failed"), { code: "agent_failed" }),
								}
							: {
									type,
									...(type === "agent_end" && terminalContent !== undefined
										? { content: terminalContent }
										: {}),
									...(type === "agent_end" && terminalHasActivity ? { hasActivity: true } : {}),
									...(type === "agent_end" && invocationTerminalOutcome !== undefined
										? { outcome: invocationTerminalOutcome }
										: {}),
									...(preserveDeadlineRecovery ? { preserveDeadlineRecovery: true } : {}),
								};
					// The deadline manager flushes only after the run and its tools settle;
					// keep its durable pending marker until that flush completes.
					if (!deferDeadlineTerminal) {
						if (type === "agent_end" && invocation.kind === "prompt") {
							let persisted = false;
							let lastError: unknown;
							for (let attempt = 0; attempt < 3; attempt += 1) {
								try {
									await current.reconciliation.noteTransition(
										invocation.kind,
										invocation.correlation,
										frame as never,
									);
									persisted = true;
									break;
								} catch (error) {
									lastError = error;
									if (attempt < 2) await Bun.sleep(25);
								}
							}
							if (!persisted) throw lastError;
						} else {
							await current.reconciliation.noteTransition(
								invocation.kind,
								invocation.correlation,
								frame as never,
							);
						}
					}
					if ((type as string) === "agent_end") {
						if (
							invocation.kind === "prompt" &&
							!current.deadlineManager.shouldDeferTerminalTransition(invocation.correlation)
						)
							current.deadlineManager.clear(invocation.correlation);
					}
				} catch {
					// One broken durable transition must not strand the rest of a
					// shared-run batch. The failed record remains leased/repairable
					// and the publication is marked unobserved for terminal callers.
					observed = false;
					failedTransitions.push(invocation);
					if (type === "agent_failed") {
						// Keep the sanitized reason: the later agent_end must re-record
						// it before terminalizing, or a successful boundary write
						// classifies the failed run terminal_ok (exact-head review P1).
						if (current.unrecordedFailureReasons === undefined) current.unrecordedFailureReasons = new Map();
						current.unrecordedFailureReasons.set(
							`${invocation.correlation.commandId}:${invocation.correlation.turnId}`,
							publishedPromptFailure(failureCause),
						);
					}
				}
			}
		} finally {
			releaseTerminalRetention();
		}
		const sessionId = lifecycleOwner?.sessionId ?? ctx.sessionManager.getSessionId();
		const failedTransitionKeys = new Set(failedTransitions.map(({ correlation }) => correlationKey(correlation)));
		if (type === "agent_failed") {
			// Failure is a correlated diagnostic, not the terminal lifecycle boundary.
			// Publish one safe frame per invocation so clients can attribute a shared
			// run's failure without receiving provider text or an uncorrelated signal.
			// Publication carries the same bounded code/message plus the validated
			// optional diagnostic: the frame is what a client actually observes.
			const error = publishedPromptFailure(
				failureCause ?? Object.assign(new Error("agent run failed"), { code: "agent_failed" }),
			);
			for (const invocation of transitions) {
				// A correlation whose terminal boundary is already published was
				// terminalized by the deadline, which emitted its own diagnostic together
				// with the pair; a second correlated agent_failed would duplicate it. The
				// check is READ-ONLY: the claim is taken by would-be agent_end publishers
				// alone, because the real path emits its agent_failed and its agent_end
				// from two SEPARATE emitLifecycle invocations, so claiming here would make
				// the publisher block its own boundary. In the ordinary flow this changes
				// nothing -- agent_failed precedes agent_end and the claim is untaken.
				if (hasClaimedTerminalBoundary(invocation.correlation)) continue;
				try {
					current.runtime.emitEvent({
						type,
						sessionId,
						...invocation.correlation,
						error,
					});
				} catch {
					observed = false;
				}
			}
		} else if (type === "agent_start" && transitions.length > 0) {
			for (const invocation of transitions) {
				try {
					current.runtime.emitEvent({ type, sessionId, ...invocation.correlation });
				} catch {
					observed = false;
				}
			}
			// The start frames are on the wire (or definitively failed); content
			// that the synchronous session subscription observed meanwhile must
			// follow them, never precede them.
			const started = current.openLifecycleBatches.find(candidate =>
				candidate.invocations.some(entry =>
					transitions.some(
						({ correlation }) =>
							correlation.commandId === entry.correlation.commandId &&
							correlation.turnId === entry.correlation.turnId,
					),
				),
			);
			if (started) releaseHeldContent(current, started);
		} else if (type === "agent_end" && transitions.length > 0) {
			// An invocation-owned terminal must carry the identity it was accepted
			// under and the normalized outcome. A client that submitted this turn
			// matches the terminal against its own acknowledged correlation and
			// refuses an unowned one, so the bare `{ type, sessionId }` boundary left
			// every externally submitted prompt reporting `working` forever even
			// though the turn had finished -- ACP dropped it as
			// `incomplete_correlation`, and the notifications runtime has always
			// stamped both fields for exactly this reason. One frame per invocation,
			// matching the agent_failed shape above, also lets a shared run attribute
			// the boundary to each owner instead of one signal nobody can claim. A
			// continuing maintenance checkpoint never reaches this branch: it returned
			// above with the one uncorrelated frame, so it cannot settle a live prompt.
			for (const invocation of transitions) {
				// Claim synchronously, immediately before the emit: the durable awaits
				// above give the deadline expiry room to publish this correlation's
				// boundary first. On a lost claim skip ONLY this frame -- every durable
				// write, diagnostic cleanup, batch retirement and waiter resolution below
				// still runs. `observed` deliberately stays true: it means "the correlated
				// publication reached the wire", and it did, the deadline put it there.
				// Flipping it would make a terminal abort's durable row refuse to claim
				// terminalPublished when a boundary that IS on the wire.
				const terminalKey = correlationKey(invocation.correlation);
				if (failedTransitionKeys.has(terminalKey)) {
					terminalPublicationByCorrelation.set(terminalKey, false);
					continue;
				}
				if (deferredTerminalOutcomeRequired.has(terminalKey)) {
					continue;
				}
				const outcome = deadlineOutcomeAfterAbort(
					invocation.correlation,
					terminalOutcome ?? terminalStoppedOutcome(stopReason, maintenanceOutcome),
					terminalHasActivity,
				);
				if (outcome === undefined) continue;
				if (!claimTerminalBoundary(invocation.correlation)) {
					const previouslyPublished = terminalBoundaryClaims.publicationResult(terminalKey) === true;
					if (previouslyPublished) {
						terminalPublicationByCorrelation.set(terminalKey, true);
						continue;
					}
					terminalBoundaryClaims.releaseClaim(terminalKey);
					if (!claimTerminalBoundary(invocation.correlation)) {
						terminalPublicationByCorrelation.set(terminalKey, false);
						continue;
					}
				}
				const sequenceBefore = current.runtime.host.events.sequence;
				try {
					current.runtime.emitEvent({ type, sessionId, ...invocation.correlation, outcome });
					terminalPublicationByCorrelation.set(terminalKey, true);
					terminalBoundaryClaims.setPublicationResult(terminalKey, true);
				} catch (error) {
					if (current.runtime.host.events.sequence > sequenceBefore) {
						// The event is replayable even though its live broadcast failed.
						terminalPublicationByCorrelation.set(terminalKey, true);
						terminalBoundaryClaims.setPublicationResult(terminalKey, true);
						logger.warn("sdk: terminal boundary broadcast failed after replay-ring append", {
							commandId: invocation.correlation.commandId,
							turnId: invocation.correlation.turnId,
							code: brokerDiagnosticCode(error),
						});
					} else {
						terminalPublicationByCorrelation.set(terminalKey, false);
						terminalBoundaryClaims.releaseClaim(terminalKey);
						observed = false;
					}
				}
			}
		} else {
			// Host-originated runs without an invocation keep an uncorrelated frame.
			try {
				current.runtime.emitEvent({ type, sessionId });
			} catch {
				observed = false;
			}
		}
		if (type === "agent_end" && isContinuingMidRunMaintenanceOutcome(maintenanceOutcome)) return;
		if (type === "agent_end") {
			for (const invocation of transitions) {
				// A deadline can capture this event while the exact run still owns
				// pending tools. Its settlement owner, not event capture, releases quota.
				if (!current.deadlineManager.shouldDeferTerminalTransition(invocation.correlation))
					releaseAcceptedImage(invocation.correlation);
				retireAcceptedQueueCancellation(acceptedQueueCancellations, invocation.correlation);
			}
			if (current.lifecycleEpoch !== eventLifecycleEpoch) {
				// A successor agent_start won the lifecycle race while this event's
				// durable transitions were awaiting persistence. Retire the ended
				// batch before returning; otherwise it remains ahead of the successor
				// and the next agent_end is paired with stale ownership.
				for (const invocation of failedTransitions) scheduleSkillTerminalRecovery(invocation);
				retireEndedLifecycleBatch();
				const failedKeys = new Set(failedTransitions.map(({ correlation }) => correlationKey(correlation)));
				for (const invocation of transitions) {
					if (!failedKeys.has(correlationKey(invocation.correlation)))
						removeLifecycleReferences(current, invocation.correlation);
					if (!failedKeys.has(correlationKey(invocation.correlation)))
						current.failureDiagnosticKeys.delete(correlationKey(invocation.correlation));
					if (!failedKeys.has(correlationKey(invocation.correlation)))
						current.failureDiagnosticCodes.delete(correlationKey(invocation.correlation));
				}
				options.onFailureDiagnosticKeyCountForTests?.(current.failureDiagnosticKeys.size);
				resolveTerminalPublicationWaiters(observed, terminalPublicationByCorrelation);
				return;
			}
			if (failedTransitions.length > 0) {
				// Durable terminalization failed. Keep the recovery-owned batch and
				// its deadline leases alive so the deadline manager can replay a real
				// agent_end instead of clearing into a stale synthetic failure.
				retireEndedLifecycleBatch();
				current.lifecycleActive = false;
				current.activeInvocation = failedTransitions[0];
				current.drainedInvocations = failedTransitions;
				for (const invocation of failedTransitions) scheduleSkillTerminalRecovery(invocation);
				resolveTerminalPublicationWaiters(observed, terminalPublicationByCorrelation);
				return;
			}
			const ended = failureBatch ?? current.openLifecycleBatches[0];
			if (ended) {
				const index = current.openLifecycleBatches.indexOf(ended);
				if (index >= 0) current.openLifecycleBatches.splice(index, 1);
			}
			for (const invocation of transitions) removeLifecycleReferences(current, invocation.correlation);
			for (const invocation of transitions)
				current.failureDiagnosticKeys.delete(correlationKey(invocation.correlation));
			for (const invocation of transitions)
				current.failureDiagnosticCodes.delete(correlationKey(invocation.correlation));
			options.onFailureDiagnosticKeyCountForTests?.(current.failureDiagnosticKeys.size);
			for (const invocation of transitions)
				if (
					invocation.kind === "prompt" &&
					!current.deadlineManager.shouldDeferTerminalTransition(invocation.correlation)
				)
					current.deadlineManager.clear(invocation.correlation);
			adoptLifecycleBatch(current.openLifecycleBatches[0]);
			if (current.openLifecycleBatches.length === 0) current.lifecycleActive = false;
			// Resolve EVERY concurrent waiter for the aborted turn: the turn emits
			// exactly one agent_end, and each admitted abort of it must observe the
			// the same publication result rather than a single latest-wins slot (review
			// thread P2).
			resolveTerminalPublicationWaiters(observed, terminalPublicationByCorrelation);
		}
	};
	api.on(
		"agent_start",
		tagSdkLifecycleObserver((event, ctx) => {
			const owner = lifecycleStateForEvent(ctx, "agent_start", event.sdkRunToken);
			// The activity checkpoint is already fire-and-forget and does not depend on
			// the handler awaiting trackLifecycle, so it composes with #5683 unchanged.
			void (owner?.runtime ?? lifecycleStateForContext(ctx, "agent_start")?.runtime)
				?.reportActivity("active")
				.catch(error => logger.warn(`sdk: active activity checkpoint failed: ${String(error)}`));
			// Interactive/skill turns must not wait on durable start persist. Keep
			// trackLifecycle so drain, persist-then-publish, content-hold release, and
			// shutdown still run; do not return that promise to the extension runner
			// (EXTENSION_HANDLER_TIMEOUT_MS would otherwise stall the prompt).
			void trackLifecycle(
				async () =>
					emitLifecycle(
						"agent_start",
						ctx,
						undefined,
						undefined,
						owner ? { state: owner, sessionId: owner.sessionId } : undefined,
						undefined,
						false,
						undefined,
						undefined,
						typeof event.sdkRunToken === "string" ? event.sdkRunToken : undefined,
						event.sdkRunTokens,
						event.lifecycleScope,
					),
				owner,
			).catch(error => {
				logger.error("SDK agent_start lifecycle task failed", {
					error: sanitizePromptFailure(error),
				});
			});
		}),
	);
	api.on("agent_end", (event, ctx) => {
		const tokenBinding =
			typeof event.sdkRunToken === "string" ? lifecycleRunOwners.get(event.sdkRunToken) : undefined;
		const owner = tokenBinding?.state ?? lifecycleStateForEvent(ctx, "agent_end", event.sdkRunToken);
		void (owner?.runtime ?? lifecycleStateForContext(ctx, "agent_end")?.runtime)
			?.reportActivity("idle")
			.catch(error => logger.warn(`sdk: idle activity checkpoint failed: ${String(error)}`));
		// Capture the oldest unmatched batch synchronously. A successor may start
		// while the failed diagnostic persists; that must not retarget the
		// predecessor's reason or terminal boundary to the successor invocation.
		const endedBatch = tokenBinding?.batch ?? owner?.openLifecycleBatches[0];
		const lifecycleOwner = owner
			? {
					state: owner,
					sessionId: owner.sessionId,
					...(endedBatch ? { batch: endedBatch } : {}),
				}
			: undefined;
		const currentInvocation = endedBatch?.invocations[0] ?? owner?.activeInvocation;
		const failureCandidates = endedBatch
			? [...endedBatch.invocations, ...endedBatch.attachedInvocations]
			: currentInvocation
				? [currentInvocation]
				: [];
		const eventFailure = providerFailureFromAgentEnd(event);
		const recordedFailureCode = failureCandidates
			.map(({ correlation }) => owner?.failureDiagnosticCodes.get(lifecycleCorrelationKey(correlation)))
			.find((code): code is string => code !== undefined);
		const failure =
			eventFailure ??
			(recordedFailureCode === undefined
				? undefined
				: Object.assign(new Error("agent run failed"), { code: recordedFailureCode }));
		const genericFailureKeys = failureCandidates
			.map(({ correlation }) => lifecycleCorrelationKey(correlation))
			.filter(key => owner?.failureDiagnosticCodes.get(key) === "agent_failed");
		const hasExistingFailure = failureCandidates.some(({ correlation }) =>
			owner?.failureDiagnosticKeys.has(lifecycleCorrelationKey(correlation)),
		);
		const failureAlreadyPublished =
			eventFailure === undefined || (hasExistingFailure && genericFailureKeys.length === 0);
		const terminalEvidence = promptTerminalEvidenceFromAgentEnd(event);
		const terminalOutcome =
			failure !== undefined
				? canonicalFailedOutcome(failure)
				: event.stopReason === "cancelled" ||
						(event.stopReason === "maintenance" && event.maintenanceOutcome === "aborted")
					? terminalStoppedOutcome(
							event.stopReason,
							event.stopReason === "maintenance" ? event.maintenanceOutcome : undefined,
						)
					: terminalEvidence.content?.text.trim() || terminalEvidence.hasActivity
						? terminalStoppedOutcome(
								event.stopReason,
								event.stopReason === "maintenance" ? event.maintenanceOutcome : undefined,
							)
						: canonicalFailedOutcome(EMPTY_PROMPT_FAILURE);
		const releaseTerminalRetention = retainTerminalBoundaries(failureCandidates);
		return trackLifecycle(async () => {
			for (const invocation of failureCandidates) {
				if (
					invocation.kind !== "prompt" ||
					!owner?.deadlineManager.shouldDeferTerminalTransition(invocation.correlation)
				)
					continue;
				const key = lifecycleCorrelationKey(invocation.correlation);
				const observation = deadlineTerminalizationObservations.get(key);
				const failureReason =
					owner.unrecordedFailureReasons?.get(key) ??
					(failure !== undefined && !failureAlreadyPublished ? sanitizePromptFailure(failure) : undefined);
				owner.deadlineManager.noteTerminalTransition(
					invocation.correlation,
					failureReason,
					terminalEvidence.content !== undefined || terminalEvidence.hasActivity || terminalOutcome !== undefined
						? {
								content: terminalEvidence.content,
								hasActivity: terminalEvidence.hasActivity,
								...(terminalOutcome === undefined ? {} : { outcome: terminalOutcome }),
							}
						: undefined,
					true,
				);
				let capturedOutcome = terminalOutcome;
				if (observation) {
					observation.owner = owner;
					observation.eventCaptured = true;
					observation.terminalContent = terminalEvidence.content;
					observation.terminalHasActivity = terminalEvidence.hasActivity;
					if (capturedOutcome !== undefined) observation.terminalOutcome = capturedOutcome;
					observation.sessionId = owner.sessionId;
					observation.clearUnrecordedFailure = () => owner.unrecordedFailureReasons?.delete(key);
				}
				if (capturedOutcome !== undefined) {
					try {
						const staged = await owner.reconciliation.stagePendingTerminalOutcome(
							"prompt",
							invocation.correlation,
							capturedOutcome,
							true,
							observation?.deadlineMaxAt,
						);
						if (staged !== undefined) capturedOutcome = staged;
					} catch {
						// Keep the exact outcome in the observation while the manager's
						// live retry owner waits for durable storage to recover.
					}
				}
				if (observation) {
					if (capturedOutcome !== undefined) observation.terminalOutcome = capturedOutcome;
					observation.eventPrepared = true;
					observation.resolveEventCapture();
				}
			}
			if (failure && !failureAlreadyPublished) {
				for (const key of genericFailureKeys) owner?.failureDiagnosticKeys.delete(key);
				await emitLifecycle("agent_failed", ctx, failure, undefined, lifecycleOwner);
			}
			await emitLifecycle(
				"agent_end",
				ctx,
				undefined,
				event.stopReason === "maintenance" ? event.maintenanceOutcome : undefined,
				lifecycleOwner,
				terminalEvidence.content,
				terminalEvidence.hasActivity,
				terminalOutcome,
				event.stopReason,
			);
		}, owner).finally(() => {
			releaseTerminalRetention();
			if (typeof event.sdkRunToken === "string" && lifecycleRunOwners.get(event.sdkRunToken)?.state === owner)
				lifecycleRunOwners.delete(event.sdkRunToken);
		});
	});
	api.on("agent_failed", (event, ctx) => {
		const tokenBinding =
			typeof event.sdkRunToken === "string" ? lifecycleRunOwners.get(event.sdkRunToken) : undefined;
		const owner = tokenBinding?.state ?? lifecycleStateForEvent(ctx, "agent_failed", event.sdkRunToken);
		const failedBatch = tokenBinding?.batch ?? owner?.openLifecycleBatches[0];
		return trackLifecycle(
			async () =>
				emitLifecycle(
					"agent_failed",
					ctx,
					event.error,
					undefined,
					owner
						? {
								state: owner,
								sessionId: owner.sessionId,
								...(failedBatch ? { batch: failedBatch } : {}),
							}
						: undefined,
				),
			owner,
		);
	});
	api.on("turn_start", async (_event, ctx) => {
		const current = lifecycleStateForContext(ctx, "agent_start");
		if (!current) return;
		// Optional broker discovery must not hold an interactive extension event open.
		// registerBroker owns single-flight recovery and optional-failure diagnostics.
		const registration = current.registerBroker();
		if (options.brokerRegistrationRequired) await registration;
		current.runtime.emitEvent({ type: "turn_start", sessionId: ctx.sessionManager.getSessionId() });
	});
	const consumedMasterNonces = new Map<string, number>();
	api.on("turn_end", (_event, ctx) =>
		lifecycleStateForContext(ctx, "agent_end")?.runtime.emitEvent({
			type: "turn_end",
			sessionId: ctx.sessionManager.getSessionId(),
		}),
	);
	// Tool activity renews the deadline of EVERY prompt correlation attached to
	// the active run — the root invocation plus any in-run consumed follow-ups
	// sharing it — not only the head, or an attached correlation would
	// false-fire prompt_deadline_exceeded during a long shared run.
	const renewAttributableProgress = (
		eventType: "tool_execution_start" | "tool_execution_update" | "tool_execution_end",
		event: AgentSessionEvent,
		ctx: ExtensionContext,
	): void => {
		// Pairing-only tool boundaries synthesized while an abort unwinds never
		// entered a tool. Treating them as progress lets a deadline renew its own
		// lease after claiming the terminal outcome, leaving that claim pending
		// instead of durably finalizing it.
		if (isNonDispatchedToolEvent(event)) return;
		// A detached late update belongs to its launching run, not the active
		// prompt on another connection: it must not renew that prompt's lease.
		if (event.type === "tool_execution_update" && isLateToolUpdateEvent(event)) return;
		// Tool events do not carry an SDK run token. Prefer the lifecycle-active
		// runtime for the current session so a retained predecessor cannot make a
		// live replacement look ambiguous and suppress its lease renewal.
		const current = lifecycleStateForContext(ctx, "agent_start");
		if (!current) return;
		// Renew only invocations adopted by the CURRENT run: the live lifecycle
		// batch plus in-run attachments. drainedInvocations may still hold
		// invocations retained only by the failedTransitions recovery path (their
		// run already ended), whose leases must NOT be renewed by an unrelated
		// successor run's tool activity (#4668 review P3) — renewal there
		// postpones the bounded terminal replay up to maxMs while durable writes
		// keep failing. In-run attachments are not in any batch yet (no
		// agent_start follows for them), so they renew through
		// attachedInvocations instead.
		const activeInvocation = current.activeInvocation;
		const activeBatch = activeInvocation
			? current.openLifecycleBatches.find(batch =>
					batch.invocations.some(
						entry =>
							entry.correlation.commandId === activeInvocation.correlation.commandId &&
							entry.correlation.turnId === activeInvocation.correlation.turnId,
					),
				)
			: undefined;
		// A delayed predecessor end may leave its batch at index zero after a
		// successor start. Renew the batch containing the active invocation, never
		// the oldest unmatched batch. An agent-initiated run has no SDK root batch;
		// only its explicitly attached in-run correlations are attributable.
		const liveRenewalSet = activeBatch
			? [...activeBatch.invocations, ...activeBatch.attachedInvocations]
			: current.lifecycleActive && activeInvocation === undefined
				? (current.attachedInvocations ?? [])
				: [];
		const seen = new Set<string>();
		for (const invocation of liveRenewalSet) {
			const correlationKey = `${invocation.correlation.commandId}:${invocation.correlation.turnId}`;
			if (seen.has(correlationKey)) continue;
			seen.add(correlationKey);
			if (invocation.kind === "prompt")
				current.deadlineManager.onAttributableEvent(invocation.correlation, eventType);
		}
	};
	/**
	 * Stream one turn event to the connections that submitted the running turn.
	 *
	 * This is the same frame the notifications runtime sends for an ACP-launched
	 * session (`{ type: "event", kind, payload: { event_type, event }, ...correlation }`),
	 * built from the same shared producer, so an ACP client attached to a live
	 * interactive session renders assistant text and tool calls exactly as it does
	 * for a session it started itself. Without it an attached client could drive
	 * the session and see the turn settle but never receive a single word of the
	 * answer.
	 *
	 * Correlated content is scoped to the owning invocations of the batch that is
	 * actually running. Connections that negotiated turn streaming additionally
	 * receive the uncorrelated copy, including for agent-owned runs with no SDK
	 * submitter. A session with no owner or stream connection pays one
	 * capability-map lookup.
	 */
	const STREAMED_TURN_EVENT_TYPES: ReadonlySet<string> = new Set([
		"notice",
		"message_update",
		"message_end",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
	]);
	const streamTurnEvent = (event: AgentSessionEvent | null | undefined, ctx: ExtensionContext): void => {
		// Content bypasses the lifecycle replay ring and must never interrupt its producer.
		if (!event || typeof event.type !== "string" || !STREAMED_TURN_EVENT_TYPES.has(event.type)) return;
		const current = lifecycleStateForContext(ctx, "agent_start");
		const activeInvocation = current?.activeInvocation;
		if (!current) return;
		const streamConnections = current.runtime.connectionIdsWithCapabilities(
			[TURN_STREAM_CAPABILITY],
			typeof event?.type === "string" ? event.type : "event",
		);
		const batch = activeInvocation
			? current.openLifecycleBatches.find(candidate =>
					candidate.invocations.some(
						entry =>
							entry.correlation.commandId === activeInvocation.correlation.commandId &&
							entry.correlation.turnId === activeInvocation.correlation.turnId,
					),
				)
			: undefined;
		const activeBatch =
			batch ?? current.openLifecycleBatches.find(candidate => candidate.epoch === current.lifecycleEpoch);
		const eventScope = (event as AgentSessionEvent & { scope?: AttemptScope }).scope;
		// An explicitly late callback is detached even when it has no attempt scope.
		let correlatedInvocation = event.type !== "tool_execution_update" || !isLateToolUpdateEvent(event);
		if (correlatedInvocation && eventScope) {
			if (event.type === "tool_execution_update") {
				// A detached background task update retains the scope of the turn
				// that dispatched it. Correlate it only while that originating batch
				// is the active one; otherwise route it as an uncorrelated event so a
				// successor invocation never inherits the predecessor's tool data.
				const scopeOwner = lifecycleScopeOwners.get(eventScope) ?? streamedTurnScopeOwners.get(eventScope);
				correlatedInvocation =
					scopeOwner !== undefined && scopeOwner.state === current && scopeOwner.batch === activeBatch;
			} else if (activeBatch && !lifecycleScopeOwners.has(eventScope) && !streamedTurnScopeOwners.has(eventScope)) {
				streamedTurnScopeOwners.set(eventScope, { state: current, batch: activeBatch });
			}
		}
		const invocations = !correlatedInvocation
			? []
			: batch
				? [...batch.invocations, ...batch.attachedInvocations]
				: current.lifecycleActive
					? (current.attachedInvocations ?? [])
					: [];
		if (invocations.length === 0 && streamConnections.length === 0) return;
		if (
			(event.type === "message_start" || event.type === "message_end") &&
			event.message.role === "custom" &&
			event.message.customType === RESPONSE_LANGUAGE_REMINDER_TYPE
		) {
			return;
		}
		if (event.type === "notice") {
			if (event.source === "awaited-jobs-wait" || event.source === "awaited-jobs-resume") {
				if (current === active && activePromptOwnerHolder.turnId !== undefined)
					activePromptOwnerHolder.awaitedHoldGeneration = (activePromptOwnerHolder.awaitedHoldGeneration ?? 0) + 1;
				for (const invocation of invocations) {
					if (invocation.kind === "prompt")
						current.deadlineManager.setAwaitedJobsWaiting(
							invocation.correlation,
							event.source === "awaited-jobs-wait",
						);
				}
			} else if (event.source !== "session-persistence") {
				return;
			}
		}
		// emitLifecycle("agent_start") awaits durable persistence before it
		// publishes the correlated start frame, while this subscription is
		// synchronous. Hold content until that start is on the wire so no consumer
		// sees turn content before the turn it belongs to.
		if (batch && !batch.startPublished && correlatedInvocation) {
			batch.heldContent.push({ event: event as AgentSessionEvent, recipients: invocations });
			if (batch.heldContent.length > MAX_HELD_CONTENT_EVENTS) {
				if (!batch.heldContentDropped) {
					batch.heldContentDropped = true;
					logger.warn(
						"sdk: agent_start persistence still pending; dropping oldest held turn content to bound memory",
						{
							epoch: batch.epoch,
							bound: MAX_HELD_CONTENT_EVENTS,
							invocations: batch.invocations.length,
						},
					);
				}
				batch.heldContent.splice(0, batch.heldContent.length - MAX_HELD_CONTENT_EVENTS);
			}
			return;
		}
		publishContentFrames(current, event as AgentSessionEvent, invocations);
	};
	api.on("tool_execution_start", async (event, ctx) => {
		renewAttributableProgress("tool_execution_start", event as AgentSessionEvent, ctx);
	});
	api.on("tool_execution_update", async (event, ctx) => {
		renewAttributableProgress("tool_execution_update", event as AgentSessionEvent, ctx);
	});
	api.on("tool_execution_end", async (event, ctx) => {
		renewAttributableProgress("tool_execution_end", event as AgentSessionEvent, ctx);
	});
	const errorCode = (error: unknown): string | undefined =>
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined;
	const brokerDiagnosticCode = (error: unknown): string => {
		const code = errorCode(error);
		return code !== undefined && /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : "unavailable";
	};
	const startRuntime = async (ctx: ExtensionContext): Promise<void> => {
		if (active) return;
		if (acceptedQueueCancellations.size > 0) await disposeAcceptedQueueCancellations();
		completeImageCleanups();
		if (active) return;
		const runtimeGeneration = ++sdkRuntimeGeneration;
		let providerInstallationsRetired = false;
		retireProviderInstallations = () => {
			providerInstallationsRetired = true;
		};
		const sessionId = ctx.sessionManager.getSessionId();
		const stateRoot = path.join(ctx.cwd, ".gjc", "state");
		const token = crypto.randomBytes(24).toString("base64url");
		const transport = await options.createTransport({ sessionId, stateRoot, token });
		const revisions = new RevisionStore(sessionId, Date.now, { storageDir: stateRoot });
		const cursors = new CursorRegistry(token, revisions);
		const sessionFile =
			(typeof ctx.sessionManager.getSessionFile === "function" ? ctx.sessionManager.getSessionFile() : undefined) ??
			resolveReconciliationSessionFile(undefined, stateRoot, sessionId);
		const sessionIdentity = `${sessionId}\u0000${sessionFile}`;
		const reconciliationInstrumentation = options.terminalAbortSeams?.onPersistenceInstrumentationForTests
			? (event: ReconciliationStoreInstrumentationEvent) => {
					try {
						options.terminalAbortSeams?.onPersistenceInstrumentationForTests?.(event as never);
					} catch {}
				}
			: undefined;
		const reconciliationStore =
			options.terminalAbortSeams?.getReconciliationStore?.() ??
			createReconciliationStore({
				sessionFile,
				sessionId,
				onInstrumentationForTests: reconciliationInstrumentation,
			});
		const reconciliation = createInvocationReconciliation({
			store: reconciliationStore,
			onDeadlineRecoveryCheckpointForTests: options.terminalAbortSeams?.onDeadlineRecoveryCheckpointForTests,
			onPersistenceInstrumentationForTests: options.terminalAbortSeams?.onPersistenceInstrumentationForTests,
		});
		await reconciliation.hydrate();
		const steerReconciliation = createKindAwareReconciliation({
			store: reconciliationStore as never,
			ownedKinds: ["steer"],
		});
		await steerReconciliation.hydrateFromStore();
		const recordDeadlineRecoveryCheckpoint = (checkpoint: Omit<SdkOnlyDeadlineRecoveryCheckpoint, "at">): void => {
			try {
				options.terminalAbortSeams?.onDeadlineRecoveryCheckpointForTests?.({ ...checkpoint, at: Date.now() });
			} catch {
				// A test observer must never participate in deadline correctness.
			}
		};
		const deadlineManager = new PromptDeadlineManager({
			reconciliation,
			getLeaseMs: () => resolveSdkPromptDeadlineMs(options.settings?.get("sdk.promptDeadlineMs" as never)),
			getMaxMs: () => resolveSdkPromptMaxRuntimeMs(options.settings?.get("sdk.promptMaxRuntimeMs" as never)),
			onDeadlineStarted: (correlation, deadlineMaxAt) => {
				const owner = lifecycleOwnerHolder.state;
				if (!owner) return;
				const key = lifecycleCorrelationKey(correlation);
				const currentBatch = owner.openLifecycleBatches.find(batch => batch.epoch === owner.lifecycleEpoch);
				if (
					!currentBatch ||
					![...currentBatch.invocations, ...currentBatch.attachedInvocations].some(
						entry => lifecycleCorrelationKey(entry.correlation) === key,
					)
				)
					return;
				const seams = options.terminalAbortSeams;
				const handle = seams?.getActivePromptHandle();
				const epoch = seams?.getTerminalTurnEpoch();
				// Capture lifecycle ownership independently of settlement proof. Without
				// a tool-set observer the later terminalization hook still fails closed,
				// but a matching real end must remain private and recoverable meanwhile.
				if (!seams || !handle || epoch === undefined) return;
				const existing = deadlineTerminalizationObservations.get(key);
				if (existing) return () => cleanupDeadlineTerminalizationObservation(key, existing);

				const terminalPublication = Promise.withResolvers<boolean>();
				const eventCapture = Promise.withResolvers<void>();
				let waiter: { epoch: number; correlationKey: string; resolve: (observed: boolean) => void } | undefined;
				const observation: DeadlineTerminalizationObservation = {
					owner,
					handle,
					epoch,
					lifecycleEpoch: currentBatch.epoch,
					deadlineMaxAt,
					terminalPublication: terminalPublication.promise,
					eventCaptured: false,
					eventPrepared: false,
					deadlineAbortStarted: false,
					terminalCommitted: false,
					eventCapture: eventCapture.promise,
					resolveEventCapture: () => eventCapture.resolve(),
					releaseTerminalRetention: retainTerminalBoundaries([{ correlation }]),
					removeWaiter: () => {
						const waiters = terminalPublicationCapture.waiters;
						if (waiters === undefined || waiter === undefined) return;
						const index = waiters.indexOf(waiter);
						if (index >= 0) waiters.splice(index, 1);
						if (waiters.length === 0) terminalPublicationCapture.waiters = undefined;
					},
				};
				waiter = {
					epoch: currentBatch.epoch,
					correlationKey: key,
					resolve: observed => {
						observation.observed = observed;
						terminalPublication.resolve(observed);
					},
				};
				if (!terminalPublicationCapture.waiters) terminalPublicationCapture.waiters = [];
				terminalPublicationCapture.waiters.push(waiter);
				deadlineTerminalizationObservations.set(key, observation);
				return () => cleanupDeadlineTerminalizationObservation(key, observation);
			},
			onDeadlineTerminalization: async (correlation, isCurrent): Promise<PromptDeadlineTerminalization> => {
				const target = lifecycleCorrelationKey(correlation);
				const observation = deadlineTerminalizationObservations.get(target);
				const seams = options.terminalAbortSeams;
				const pendingToolExecutions = seams?.pendingToolExecutions;
				recordDeadlineRecoveryCheckpoint({
					stage: "terminalization-start",
					correlation,
					eventCaptured: observation?.eventCaptured,
					eventPrepared: observation?.eventPrepared,
					terminalCommitted: observation?.terminalCommitted,
				});
				let pendingToolCount: number | undefined;
				const finish = (result: PromptDeadlineTerminalization, reason: string): PromptDeadlineTerminalization => {
					recordDeadlineRecoveryCheckpoint({
						stage: "terminalization-result",
						correlation,
						result,
						reason,
						eventCaptured: observation?.eventCaptured,
						eventPrepared: observation?.eventPrepared,
						terminalCommitted: observation?.terminalCommitted,
						pendingToolCount,
					});
					// Notify deadline manager about termination result to adjust retry strategy
					deadlineManager.notifyTerminationResult(correlation, result, reason);
					return result;
				};
				if (!observation || !seams || !pendingToolExecutions)
					return finish("uncertain", "missing-observation-or-tool-observer");
				const pendingTools = () => {
					const pending = pendingToolExecutions(observation.handle);
					pendingToolCount = pending.length;
					return pending;
				};
				const awaitEventPreparation = async (): Promise<boolean> => {
					if (observation.eventPrepared) return true;
					const captured = await Promise.race([
						observation.eventCapture.then(() => true as const),
						Bun.sleep(SDK_ONLY_TERMINAL_PUBLICATION_WAIT_MS).then(() => false as const),
					]);
					return captured && observation.eventPrepared;
				};
				if (observation.eventCaptured) {
					const prepared = await awaitEventPreparation();
					pendingToolCount = pendingTools().length;
					return finish(
						prepared && pendingToolCount === 0 ? "settled" : "uncertain",
						!prepared
							? "captured-event-not-prepared"
							: pendingToolCount > 0
								? "tools-still-pending"
								: "captured-event-and-tools-settled",
					);
				}

				if (!observation.eventCaptured) {
					const owner = lifecycleOwnerHolder.state;
					const currentBatch = owner?.openLifecycleBatches.find(
						batch => batch.epoch === observation.lifecycleEpoch,
					);
					if (
						!currentBatch ||
						![...currentBatch.invocations, ...currentBatch.attachedInvocations].some(
							entry => lifecycleCorrelationKey(entry.correlation) === target,
						)
					)
						return finish("uncertain", "lifecycle-batch-no-longer-owns-correlation");
					if (
						!isCurrent() ||
						seams.getActivePromptHandle() !== observation.handle ||
						seams.getTerminalTurnEpoch() !== observation.epoch
					)
						return finish("uncertain", "lease-or-active-run-mismatch");
				}
				await waitForToolCallBoundary({
					pending: pendingTools,
					whenIdle: () => new Promise<void>(() => {}),
					graceMs: TOOL_CALL_BOUNDARY_GRACE_MS,
				});
				if (observation.eventCaptured) {
					const prepared = await awaitEventPreparation();
					pendingToolCount = pendingTools().length;
					return finish(
						prepared && pendingToolCount === 0 ? "settled" : "uncertain",
						!prepared
							? "captured-event-not-prepared"
							: pendingToolCount > 0
								? "tools-still-pending"
								: "captured-event-and-tools-settled",
					);
				}
				if (
					!isCurrent() ||
					seams.getActivePromptHandle() !== observation.handle ||
					seams.getTerminalTurnEpoch() !== observation.epoch
				)
					return finish("uncertain", "lease-or-active-run-mismatch-after-tool-boundary");

				let steeringSnapshotToken: number | undefined;
				let proof: { status: string; terminalScope?: unknown } | undefined;
				try {
					steeringSnapshotToken = seams.captureTerminalAbortSteeringSnapshot?.();
					observation.deadlineAbortStarted = true;
					proof = await seams.abortPromptAndWaitWithTerminal(observation.handle, {
						graceMs: 10_000,
						terminal: {
							scope: "owned",
							expectedEpoch: observation.epoch,
							...(steeringSnapshotToken === undefined ? {} : { steeringSnapshotToken }),
						},
					});
					if (proof.status !== "settled") {
						const prepared = await awaitEventPreparation();
						pendingToolCount = pendingTools().length;
						return finish(
							prepared && pendingToolCount === 0 ? "settled" : "uncertain",
							!prepared
								? "abort-proof-not-settled-and-event-not-prepared"
								: pendingToolCount > 0
									? "tools-still-pending"
									: "captured-event-and-tools-settled",
						);
					}
					const terminalScope = proof.terminalScope as
						| { abortedAttemptEpoch?: unknown; lineageIdHash?: unknown }
						| undefined;
					if (
						terminalScope?.abortedAttemptEpoch !== observation.epoch ||
						typeof terminalScope.lineageIdHash !== "string" ||
						isOwnedAttemptRegistrationIncomplete(terminalScope.lineageIdHash, observation.epoch)
					)
						return finish("uncertain", "terminal-scope-mismatch");
					const exactJobs = findOwnedRegistrationsForTurn(terminalScope.lineageIdHash, observation.epoch);
					if (exactJobs.length > 0) {
						const endpointId = exactJobs[0]?.endpointId;
						const manager = AsyncJobManager.forEndpoint(endpointId) ?? AsyncJobManager.instance();
						if (!manager || (await settleOwnedWork(manager, exactJobs, 500)) !== "stopped")
							return finish("uncertain", "owned-work-not-stopped");
					}
					const prepared = await awaitEventPreparation();
					pendingToolCount = pendingTools().length;
					return finish(
						prepared && pendingToolCount === 0 ? "settled" : "uncertain",
						!prepared
							? "captured-event-not-prepared"
							: pendingToolCount > 0
								? "tools-still-pending"
								: "captured-event-and-tools-settled",
					);
				} catch {
					return finish("uncertain", "terminal-abort-error");
				} finally {
					if (steeringSnapshotToken !== undefined && proof?.status !== "settled")
						seams.discardTerminalAbortSteeringSnapshot?.(steeringSnapshotToken);
				}
			},
			onDeadlinePublishTerminal: async (correlation, isCurrent) => {
				const key = lifecycleCorrelationKey(correlation);
				const observation = deadlineTerminalizationObservations.get(key);
				const terminalOutcome = observation
					? deadlineOutcomeAfterAbort(correlation, observation.terminalOutcome, observation.terminalHasActivity)
					: undefined;
				let terminalIsCurrent: boolean | undefined;
				let pendingToolCount = -1;
				const recordPublicationResult = (
					result: SdkOnlyDeadlineRecoveryCheckpoint["result"],
					reason: string,
					errorCodeValue?: string,
				): void => {
					recordDeadlineRecoveryCheckpoint({
						stage: "publication-result",
						correlation,
						result,
						reason,
						eventCaptured: observation?.eventCaptured,
						eventPrepared: observation?.eventPrepared,
						terminalCommitted: observation?.terminalCommitted,
						leaseCurrent: terminalIsCurrent,
						pendingToolCount,
						errorCode: errorCodeValue,
					});
				};
				recordDeadlineRecoveryCheckpoint({
					stage: "publication-start",
					correlation,
					eventCaptured: observation?.eventCaptured,
					eventPrepared: observation?.eventPrepared,
					terminalCommitted: observation?.terminalCommitted,
				});
				if (!observation?.eventCaptured || !observation.eventPrepared || terminalOutcome === undefined) {
					recordPublicationResult("rejected", "missing-captured-terminal-outcome");
					return false;
				}
				if (!observation.terminalCommitted) {
					const pendingTools = options.terminalAbortSeams?.pendingToolExecutions;
					try {
						terminalIsCurrent = isCurrent();
						if (pendingTools) pendingToolCount = pendingTools(observation.handle).length;
					} catch (error) {
						recordPublicationResult("rejected", "publication-precheck-threw", errorCode(error));
						return false;
					}
					if (!terminalIsCurrent || !pendingTools || pendingToolCount > 0) {
						recordPublicationResult("rejected", "publication-precheck-rejected");
						return false;
					}
					try {
						terminalIsCurrent = isCurrent();
						pendingToolCount = pendingTools(observation.handle).length;
						if (!terminalIsCurrent || pendingToolCount > 0) {
							recordPublicationResult("rejected", "publication-recheck-rejected");
							return false;
						}
						// Commit the authoritative Q26 result before exposing its terminal
						// boundary; a crash between publication and this write would strand
						// restart recovery with only a hidden pending claim.
						await reconciliation.noteTransition("prompt", correlation, {
							type: "agent_end",
							...(observation.terminalContent === undefined ? {} : { content: observation.terminalContent }),
							...(observation.terminalHasActivity ? { hasActivity: true } : {}),
							outcome: terminalOutcome,
						});
						observation.terminalOutcome = terminalOutcome;
						observation.terminalCommitted = true;
						observation.clearUnrecordedFailure?.();
					} catch (error) {
						recordPublicationResult("rejected", "terminal-transition-persist-failed", errorCode(error));
						return false;
					}
				}
				const published = publishDeadlineTerminalBoundary(observation, correlation, terminalOutcome);
				recordPublicationResult(published ? "published" : "not-published", "terminal-boundary-result");
				return { outcome: terminalOutcome, published } satisfies PromptDeadlinePublicationResult;
			},
			// Persist the agent's uncommitted work before the retirement below tears
			// the session down (#5583). Best effort by contract: failures are logged
			// inside the flush and the deadline outcome is unaffected.
			onDeadlineExceeded: async (_correlation, signal, isCurrent) => {
				// Project `.gjc` files are not an opt-in. The shared helper reads the
				// user/global layer and runtime overrides only (#5583).
				await autosaveWorktreeOnPromptDeadline(ctx.cwd, options.settings, {
					isCurrent,
					signal,
					confined: ctx.sessionManager.isFilesystemConfined?.() === true,
				});
			},
			onExpired: correlation => {
				// The manager invokes retirement only after confirmed settlement and
				// durable terminalization (including recovered queue removals), never
				// merely because an inactivity timer fired or execution is uncertain.
				releaseAcceptedImage(correlation);
				retireAcceptedQueueCancellation(acceptedQueueCancellations, correlation, true);
				const owner = lifecycleOwnerHolder.state;
				if (owner) {
					removeLifecycleReferences(owner, correlation);
					maybeRetireLifecycleOwner(owner);
				}
				recordDeadlineRecoveryCheckpoint({
					stage: "deadline-recovery-retired",
					correlation,
					terminalCommitted: true,
				});
			},
		});
		const pending: Array<{
			kind: InvocationKind;
			correlation: InvocationCorrelation;
			connectionId: string | undefined;
			sdkRunToken: string;
		}> = [];
		for (const {
			correlation,
			acceptedAt,
			deadlineMaxAt,
			pendingOutcome,
		} of reconciliation.listDeadlineRecoveryPendingPrompts()) {
			deadlineManager.recoverPending(correlation, acceptedAt, deadlineMaxAt);
			if (
				pendingOutcome !== undefined &&
				!(
					pendingOutcome.kind === "failed" &&
					pendingOutcome.code === "prompt_deadline_exceeded" &&
					pendingOutcome.provenance === "deadline"
				)
			)
				deadlineManager.noteTerminalTransition(
					correlation,
					pendingOutcome.kind === "failed"
						? { code: failedOutcomePrimaryCode(pendingOutcome), message: pendingOutcome.message }
						: undefined,
					{ outcome: pendingOutcome },
					true,
				);
		}
		const openLifecycleBatches: LifecycleBatch[] = [];
		const configRevision = { current: 0 };
		let acceptingGateResolutions = true;
		const inFlightGateResolutions = new Set<Promise<unknown>>();
		const trackGateResolution = <T>(resolution: Promise<T>): Promise<T> => {
			const tracked = resolution.finally(() => inFlightGateResolutions.delete(tracked));
			inFlightGateResolutions.add(tracked);
			return tracked;
		};
		const waitForGateResolutionQuiescence = async (): Promise<void> => {
			const settled = Promise.allSettled(inFlightGateResolutions);
			const timeout = Bun.sleep(GATE_RESOLUTION_QUIESCENCE_MS).then(() => "timed_out" as const);
			if ((await Promise.race([settled, timeout])) === "timed_out") {
				logger.warn("SDK workflow gate resolution drain timed out; proceeding with uncertain outcomes.");
			}
		};
		let runtime: SessionSdkSessionRuntime;
		const externalPermissions = new ExternalPermissionRuntime(sessionId);
		const secureLocalAuthority = await tryGetSecureLocalAuthority(options.agentDir);
		const surfaceFactory = createSdkSurfaceFactory({
			secureLocalAuthorityAvailable: Boolean(secureLocalAuthority),
			ctx,
			id: sessionId,
			api,
			imageUploadsAvailable:
				typeof transport.isConnectionOpen === "function" &&
				typeof options.terminalAbortSeams?.waitForRunSettlement === "function",
			reconciliation,
			turnResultLookup: selector => reconciliation.lookupResult(selector.kind, selector),
			steerStatusLookup: selector => steerReconciliation.lookupSteer(selector),
			configOverrides: options.configOverrides,
			settings: options.settings,
			hostTools: () => runtime?.getProviderDefinitions("host_tools") !== undefined,
			getRuntimeHost: () => runtime?.host,
			externalPermissions,
			// Origin is explicit at the session bootstrap boundary. The low-level
			// runtime defaults to SDK for existing embedders; CLI roots pass cli.
			primaryControlSurface: options.primaryControlSurface ?? "sdk",
		});
		const queryHandlers = new QueryHandlers(surfaceFactory.query, sessionId, revisions, cursors);
		const inputGate = { quiescing: false };
		const lifecycleOwnerHolder: { state?: RuntimeState; quiescing: boolean } = { quiescing: false };
		const skillRecoveryTasks = new Map<string, Promise<void>>();
		const scheduleSteerRefusalRecovery = (
			clientRef: string,
			error: unknown,
			correlation: InvocationCorrelation,
			onPersisted: () => void,
		): void => {
			const key = lifecycleCorrelationKey(correlation);
			if (steerRefusalRecoveryTasks.has(key)) return;
			const controller = new AbortController();
			steerRefusalRecoveryControllers.set(key, controller);
			const task = (async (): Promise<void> => {
				let delayMs = 25;
				for (;;) {
					if (controller.signal.aborted) return;
					try {
						await steerReconciliation.refuseSteer(clientRef, error, correlation);
						onPersisted();
						return;
					} catch (persistError) {
						if (controller.signal.aborted) return;
						logger.error("SDK steer run-start refusal persistence failed", {
							commandId: correlation.commandId,
							turnId: correlation.turnId,
							error: sanitizePromptFailure(persistError),
						});
						const wait = Promise.withResolvers<void>();
						const timer = setTimeout(wait.resolve, delayMs);
						timer.unref();
						const onAbort = () => {
							clearTimeout(timer);
							wait.resolve();
						};
						controller.signal.addEventListener("abort", onAbort, { once: true });
						await wait.promise;
						controller.signal.removeEventListener("abort", onAbort);
						delayMs = Math.min(delayMs * 2, 1_000);
					}
				}
			})();
			steerRefusalRecoveryTasks.set(key, task);
			void task.finally(() => {
				steerRefusalRecoveryTasks.delete(key);
				steerRefusalRecoveryControllers.delete(key);
			});
		};
		const scheduleSkillRecovery = (
			correlation: InvocationCorrelation,
			failureIntent?: { code: string; message: string; providerDiagnostic?: ProviderDiagnostic },
		): void => {
			const key = lifecycleCorrelationKey(correlation);
			if (skillRecoveryTasks.has(key)) return;
			const controller = new AbortController();
			skillRecoveryControllers.set(key, controller);
			const intent = failureIntent;
			const task = (async (): Promise<void> => {
				let failureRecorded = intent === undefined;
				for (;;) {
					if (controller.signal.aborted) return;
					try {
						if (!failureRecorded) {
							await reconciliation.noteTransition("skill", correlation, {
								type: "agent_failed",
								// The intent is the only surviving copy of this failure at this
								// point, so replay it whole; the consumer revalidates the carrier.
								error: (() => {
									const wrapped = Object.assign(new Error(intent?.message ?? "skill invocation failed"), {
										code: intent?.code ?? "skill_failed",
										...(intent?.providerDiagnostic === undefined
											? {}
											: { providerDiagnostic: intent.providerDiagnostic }),
									});
									if (intent !== undefined && isLocalModelRefusal(intent)) markLocalModelRefusal(wrapped);
									return wrapped;
								})(),
							} as never);
							failureRecorded = true;
						}
						await reconciliation.noteTransition("skill", correlation, { type: "agent_end" });
						return;
					} catch (error) {
						if (controller.signal.aborted) return;
						logger.error("SDK skill lifecycle recovery retrying", {
							commandId: correlation.commandId,
							turnId: correlation.turnId,
							error: sanitizePromptFailure(error),
						});
						const wait = Promise.withResolvers<void>();
						const timer = setTimeout(wait.resolve, 1_000);
						timer.unref();
						const onAbort = () => {
							clearTimeout(timer);
							wait.resolve();
						};
						controller.signal.addEventListener("abort", onAbort, { once: true });
						await wait.promise;
						controller.signal.removeEventListener("abort", onAbort);
					}
				}
			})();
			skillRecoveryTasks.set(key, task);
			void task.finally(() => {
				skillRecoveryTasks.delete(key);
				skillRecoveryControllers.delete(key);
			});
		};
		// Durable-first bounded terminalization for accepted submissions that leave
		// their queue or race a run WITHOUT consumption (exact-head review: clearing
		// the lease before the durable writes strands the row accepted with no
		// recovery owner when persistence fails, and an agent_failed write that
		// silently fails lets the following agent_end terminalize the cancellation
		// as terminal_ok). The reason MUST be durable before the terminal boundary
		// lands, and the lease is only released after durable terminalization.
		const terminalizeAbandonedSubmission = (
			kind: InvocationKind,
			correlation: InvocationCorrelation,
			error: { code: string; message: string },
		): Promise<boolean> => {
			if (lifecycleOwnerHolder.state) removeLifecycleTokenAliases(lifecycleOwnerHolder.state, correlation);
			const attempt = async (remaining: number): Promise<boolean> => {
				try {
					// 1. Record the failure reason durably FIRST. If this write fails,
					// never fall through to agent_end: the record still has no error,
					// so the terminal boundary would classify it terminal_ok.
					const wrappedError = Object.assign(new Error(error.message), { code: error.code });
					if (isLocalModelRefusal(error)) markLocalModelRefusal(wrappedError);
					await reconciliation.noteTransition(kind, correlation, {
						type: "agent_failed",
						error: wrappedError,
					} as never);
				} catch (reasonError) {
					if (remaining <= 1) {
						// Prompts use the deadline lease; skills have no prompt lease and
						// must use their kind-aware durable retry owner instead.
						if (kind === "skill") {
							// The recovery replay rebuilds its wrapped failure from this intent,
							// so it must keep the local-refusal carrier or the reserved
							// `model_unavailable` code re-classifies as a provider rejection.
							const intent = { code: error.code, message: error.message };
							if (isLocalModelRefusal(error)) markLocalModelRefusal(intent);
							scheduleSkillRecovery(correlation, intent);
						} else
							deadlineManager.noteTerminalTransition(correlation, { code: error.code, message: error.message });
						logger.error("SDK abandoned submission failed to record its failure reason", {
							kind,
							commandId: correlation.commandId,
							turnId: correlation.turnId,
							error: sanitizePromptFailure(reasonError),
						});
						return false;
					}
					await Bun.sleep(1_000);
					return attempt(remaining - 1);
				}
				try {
					// 2. Terminal boundary. The durable error from step 1 makes this
					// classify as failed, never terminal_ok.
					await reconciliation.noteTransition(kind, correlation, { type: "agent_end" });
					const wrappedFailure = Object.assign(new Error(error.message), { code: error.code });
					if (isLocalModelRefusal(error)) markLocalModelRefusal(wrappedFailure);
					const failure = sanitizePromptFailure(wrappedFailure);
					runtime.emitEvent({
						type: "agent_failed",
						sessionId,
						...correlation,
						error: failure,
					});
					runtime.emitEvent({
						type: "agent_end",
						sessionId,
						...correlation,
						outcome: canonicalFailedOutcome(failure),
					});
					// 3. Release recovery ownership ONLY after durable terminalization.
					deadlineManager.clear(correlation);
					if (kind === "prompt") {
						releaseAcceptedImage(correlation);
						retireAcceptedQueueCancellation(acceptedQueueCancellations, correlation);
					}
					return true;
				} catch (transitionError) {
					// Keep prompt recovery leased; skill recovery has no prompt lease.
					if (kind === "skill") scheduleSkillRecovery(correlation);
					else deadlineManager.noteTerminalTransition(correlation, { code: error.code, message: error.message });
					logger.error("SDK abandoned submission failed to terminalize", {
						kind,
						commandId: correlation.commandId,
						turnId: correlation.turnId,
						error: sanitizePromptFailure(transitionError),
					});
					return false;
				}
			};
			return attempt(3);
		};

		// This is a private SDK transport facility. A frame-observer cache cannot
		// establish that the authenticated connection still exists at redemption.
		const imageUploads =
			typeof transport.isConnectionOpen === "function" &&
			typeof options.terminalAbortSeams?.waitForRunSettlement === "function"
				? new PromptImageUploadStore(
						connectionId => transport.isConnectionOpen?.(connectionId) === true,
						options.terminalAbortSeams?.getImageAdmissionSession?.(),
					)
				: undefined;
		currentImageUploads = imageUploads;
		const controlSurface = createControlSurface(
			ctx,
			api,
			reconciliation,
			(kind, correlation, connectionId, startsOwnTurn, sdkRunToken) => {
				const owner = lifecycleOwnerHolder.state;
				if (lifecycleOwnerHolder.quiescing) {
					terminalizeAbandonedSubmission(kind, correlation, {
						code: "session_quiescing",
						message: "Session endpoint was replaced before the invocation started.",
					});
					return;
				}
				if (sdkRunToken && owner)
					lifecycleRunOwners.set(sdkRunToken, {
						state: owner,
						correlationKey: lifecycleCorrelationKey(correlation),
					});
				// Only submissions that start their OWN turn get a pending entry: a
				// steering-queued submission consumed inside the current run never
				// emits the agent_start that would consume the entry, so leaving it
				// queued would assign its stale connection as owner of a later
				// agent-initiated turn (review thread P1).
				if (startsOwnTurn) pending.push({ kind, correlation, connectionId, sdkRunToken });
				// Anchor the zero-progress deadline at durable acceptance, not at
				// agent_start (#4668): an accepted own-turn prompt that wedges
				// between acceptance and run start (provider/credential/compaction
				// preflight) never emits agent_start, so a lease created only at
				// agent_start would leave it accepted with zero activity forever.
				// Queued submissions (startsOwnTurn === false) are leased at
				// promotion/agent_start instead, so a prompt waiting behind a
				// legitimately long turn never false-fires. The agent_start
				// re-entry in emitLifecycle is a no-op for an existing lease.
			},
			correlation => deadlineManager.onAccepted(correlation),
			steerReconciliation,
			imageUploads,
			(kind, correlation, connectionId, sdkRunToken, promotion) => {
				if (!promotion?.removed) {
					if (promotion?.startsOwnRun === false)
						bindAcceptedImage(correlation, options.terminalAbortSeams?.getActivePromptHandle());
					else awaitAcceptedImageAdoption(correlation);
				}
				const bindPromotedToken = (batch?: LifecycleBatch): void => {
					const owner = lifecycleOwnerHolder.state;
					if (sdkRunToken && owner)
						lifecycleRunOwners.set(sdkRunToken, {
							state: owner,
							batch,
							correlationKey: lifecycleCorrelationKey(correlation),
						});
				};
				if (lifecycleOwnerHolder.quiescing) {
					return terminalizeAbandonedSubmission(kind, correlation, {
						code: "session_quiescing",
						message: "Session endpoint was replaced before the invocation started.",
					});
				}
				// Lease at the ACTUAL promotion boundary (#4668 review): a promoted
				// submission that wedges before its run's agent_start must still
				// terminalize boundedly instead of remaining accepted forever.
				if (kind === "prompt") deadlineManager.onAccepted(correlation);
				if (promotion?.removed) {
					// The queued submission was REMOVED from its queue before
					// consumption (queue.message.remove, queue editing, clearQueue, or
					// the terminal-abort purge). No run will ever adopt it, so retire
					// any pending ownership entry, drop the lease, and terminalize as a
					// bounded client-visible failure — never accepted forever (#4668
					// review P1). agent_failed records the reason; agent_end is the
					// terminal boundary.
					const pendingIdx = pending.findIndex(
						entry =>
							entry.correlation.commandId === correlation.commandId &&
							entry.correlation.turnId === correlation.turnId,
					);
					if (pendingIdx >= 0) pending.splice(pendingIdx, 1);
					return terminalizeAbandonedSubmission(kind, correlation, {
						code: "cancelled",
						message: "Queued prompt was removed before consumption.",
					});
				}
				if (promotion?.startsOwnRun !== false) {
					// A submission PROMOTED to its own run (finished prompt unwinding)
					// starts with an empty pending queue at its agent_start; create the
					// entry at promotion so the submitting connection owns that turn
					// (review thread P2).
					pending.push({ kind, correlation, connectionId, sdkRunToken });
					return;
				}
				// Consumed INSIDE the currently running turn: no new agent_start
				// follows for it, so a pending entry would be drained by an
				// UNRELATED later agent_start and hand the connection ownership of
				// a turn it did not start, plus a false prompt_deadline_exceeded
				// (#4668 review). Attach the submitter to the in-flight run
				// immediately: it shares that run's ownership and terminalizes
				// with it.
				const current = active;
				if (current?.lifecycleActive) {
					bindAcceptedImage(correlation, options.terminalAbortSeams?.getActivePromptHandle());
					// If this correlation was already admitted as own-run via the
					// idle snapshot (onAccepted -> pending) but later diverted to
					// steering and consumed in-run, move it from pending to the
					// active run so a later unrelated agent_start cannot re-drain it
					// (dispatch-race P1).
					const pendingIdx = pending.findIndex(
						entry =>
							entry.correlation.commandId === correlation.commandId &&
							entry.correlation.turnId === correlation.turnId,
					);
					if (pendingIdx >= 0) pending.splice(pendingIdx, 1);
					// In-run consumed steering tracks deadline but must NOT gain
					// root turn.abort authority (review P1). The same correlation can
					// be reported twice — once by the synchronous dispatch-race
					// disposition at queue time and again when the steering batch is
					// actually consumed — so attach idempotently (#4668 review P1).
					if (current.drainedInvocations === undefined)
						current.drainedInvocations = current.activeInvocation ? [current.activeInvocation] : [];
					if (current.attachedInvocations === undefined) current.attachedInvocations = [];
					const activeBatch = current.activeInvocation
						? current.openLifecycleBatches.find(batch =>
								batch.invocations.some(
									entry =>
										entry.correlation.commandId === current.activeInvocation?.correlation.commandId &&
										entry.correlation.turnId === current.activeInvocation?.correlation.turnId,
								),
							)
						: current.openLifecycleBatches.at(-1);
					const alreadyAttached = current.drainedInvocations.some(
						entry =>
							entry.correlation.commandId === correlation.commandId &&
							entry.correlation.turnId === correlation.turnId,
					);
					if (!alreadyAttached) current.drainedInvocations.push({ kind, correlation });
					if (
						!current.attachedInvocations.some(
							entry =>
								entry.correlation.commandId === correlation.commandId &&
								entry.correlation.turnId === correlation.turnId,
						)
					)
						current.attachedInvocations.push({ kind, correlation, connectionId });
					if (
						activeBatch &&
						!activeBatch.attachedInvocations.some(
							entry =>
								entry.correlation.commandId === correlation.commandId &&
								entry.correlation.turnId === correlation.turnId,
						)
					)
						activeBatch.attachedInvocations.push({ kind, correlation, connectionId });
					bindPromotedToken(activeBatch);
					return;
				}
				// No in-flight run visible and this is an in-run consumption
				// racing agent_end (review P1): do not park in pending for the
				// next unrelated run. Drop and terminalize boundedly.
				const pendingIdx = pending.findIndex(
					entry =>
						entry.correlation.commandId === correlation.commandId &&
						entry.correlation.turnId === correlation.turnId,
				);
				if (pendingIdx >= 0) pending.splice(pendingIdx, 1);
				terminalizeAbandonedSubmission(kind, correlation, {
					code: "busy",
					message: "in-run promotion raced turn end",
				});
			},
			surfaceFactory.policy,
			options.settings,
			options.configOverrides,
			configRevision,
			() => runtime?.host,
			options.terminalAbortSeams,
			terminalPublicationCapture,
			activePromptOwnerHolder,
			(
				kind: InvocationKind,
				correlation: InvocationCorrelation,
				leaseRelease?: "always" | "recover-failure" | "recover-terminal",
				failureIntent?: { code: string; message: string; providerDiagnostic?: ProviderDiagnostic },
			) => {
				// An accepted submission that settles WITHOUT starting (a rejection
				// after acceptance) must not leave its pending entry behind: remove
				// the matching correlation so a later agent-initiated turn never
				// inherits the failed submission's connection as owner (review
				// thread P1).
				if (!lifecycleOwnerHolder.quiescing) {
					const index = pending.findIndex(entry => entry.correlation === correlation);
					if (index >= 0) {
						const [removed] = pending.splice(index, 1);
						if (removed && lifecycleRunOwners.get(removed.sdkRunToken)?.state === lifecycleOwnerHolder.state)
							lifecycleRunOwners.delete(removed.sdkRunToken);
					}
				}
				// Release the acceptance-anchored lease ONLY when the durable row is
				// already terminal (exact-head review #4): clearing it before the
				// settlement writes land strands the row accepted with no recovery
				// owner if persistence fails. When the row is not terminal yet, the
				// lease stays armed as the bounded recovery owner, and the deadline
				// manager self-clears it at expiry once the durable row IS terminal —
				// no phantom prompt_deadline_exceeded over the real outcome.
				if (leaseRelease === "always") {
					deadlineManager.clear(correlation);
					return;
				}
				if (leaseRelease === "recover-failure" && failureIntent !== undefined) {
					if (kind === "skill") {
						scheduleSkillRecovery(correlation, failureIntent);
						return;
					}
					// Compound failure-plus-terminal recovery: the settlement's durable
					// writes failed, so the lease stays armed as the recovery owner and its
					// replay re-records the failure reason before agent_end (exact-head
					// review HIGH: a bare terminal replay made rejections terminal_ok).
					deadlineManager.noteTerminalTransition(correlation, failureIntent);
					return;
				}
				if (leaseRelease === "recover-terminal") {
					if (kind === "skill") {
						scheduleSkillRecovery(correlation);
						return;
					}
					deadlineManager.noteTerminalTransition(correlation);
					return;
				}
				const settledRow = reconciliation.lookup(kind, correlation) as { status?: string };
				if (settledRow.status === "terminal_ok" || settledRow.status === "failed")
					deadlineManager.clear(correlation);
			},
			() => acceptingGateResolutions,
			trackGateResolution,
			options.onInvocationCompletionReconciledForTests,
			frame => {
				// Completion can win the durable transaction while a lifecycle end is
				// still waiting on it. Both publishers must share the same claim.
				if (typeof frame.commandId !== "string" || typeof frame.turnId !== "string") return;
				const correlation = { commandId: frame.commandId, turnId: frame.turnId };
				if (frame.type !== "agent_end") {
					if (!hasClaimedTerminalBoundary(correlation)) runtime.emitEvent(frame);
					return;
				}
				const key = lifecycleCorrelationKey(correlation);
				if (!claimTerminalBoundary(correlation)) {
					const previouslyPublished = terminalBoundaryClaims.publicationResult(key) === true;
					if (previouslyPublished) return;
					terminalBoundaryClaims.releaseClaim(key);
					if (!claimTerminalBoundary(correlation)) return;
				}
				const sequenceBefore = runtime.host.events.sequence;
				try {
					runtime.emitEvent(frame);
					terminalBoundaryClaims.setPublicationResult(key, true);
				} catch (error) {
					if (runtime.host.events.sequence > sequenceBefore)
						terminalBoundaryClaims.setPublicationResult(key, true);
					else terminalBoundaryClaims.releaseClaim(key);
					throw error;
				}
			},
			(correlation, release) => {
				if (imageUploads)
					acceptedImages.set(imageKey(correlation), {
						store: imageUploads,
						release,
						submissionPending: true,
					});
			},
			settleAcceptedImageSubmission,
			releaseAcceptedImage,
			acceptedQueueCancellations,
			(kind, correlation, failure) => {
				const record = reconciliation.lookup(kind, correlation) as { status?: string };
				const reservation = acceptedImages.get(imageKey(correlation));
				const terminal = record.status === "terminal_ok" || record.status === "failed";
				if (record.status !== "accepted" && !(terminal && reservation)) return false;
				// A known execution/handle retains exact-ledger authority even if a
				// contradictory callback arrives later. Never downgrade adoption.
				if (reservation?.executionStarted || reservation?.handle) return false;
				const adopted = active?.openLifecycleBatches.some(batch =>
					[...batch.invocations, ...batch.attachedInvocations].some(
						entry => entry.kind === kind && imageKey(entry.correlation) === imageKey(correlation),
					),
				);
				if (adopted) return false;
				const index = pending.findIndex(entry => entry.kind === kind && entry.correlation === correlation);
				if (index >= 0) {
					const [removed] = pending.splice(index, 1);
					if (removed) lifecycleRunOwners.delete(removed.sdkRunToken);
				}
				if (reservation) {
					reservation.awaitingAdoption = false;
					// Ordinary retirement still waits for an outstanding enqueue producer.
					retireAcceptedImage(imageKey(correlation));
				}
				// Keep the existing durable-first failure/recovery owner; this is not
				// queue removal, and cannot publish cancellation or synthetic success.
				if (!terminal)
					void terminalizeAbandonedSubmission(kind, correlation, rejectionRecoveryIntent(failure.error));
				return true;
			},
			// INTERNAL session-owned ephemeral side-question runner (`/btw`),
			// threaded from the owning session (NOT on the public context).
			options.askEphemeralQuestion,
			() => pending.map(entry => entry.connectionId),
			scheduleSteerRefusalRecovery,
		);
		// The person at this terminal did not stop the turn, so say who did.
		const attributeOperatorTerminalAbort = createOperatorTerminalAbortAttribution(message =>
			ctx.ui.notify(message, "warning"),
		);
		const installProviderDefinitions = (
			capability: string,
			definitions: unknown,
			registration: ProviderDefinitionRegistration,
		): void | Promise<void> => {
			if (providerInstallationsRetired || runtimeGeneration !== sdkRuntimeGeneration)
				throw Object.assign(new Error("SDK runtime was retired before provider definitions could be installed."), {
					code: "resource_gone",
				});
			if (capability === "host_tools") {
				const hostTools = createHostToolAdapters(
					normalizeHostToolDefinitions(definitions),
					(call, signal, onUpdate) => registration.request("invoke", call, signal, onUpdate),
				);
				return ctx.setSdkHostTools?.(hostTools, {
					isCurrent: () => !providerInstallationsRetired && runtimeGeneration === sdkRuntimeGeneration,
				});
			}
			if (capability === "permission") {
				if (externalPermissions.enabled)
					throw Object.assign(new Error("External permission polling is enabled."), {
						code: "provider_lease_conflict",
					});
				ctx.setSdkPermissionProvider?.(async (toolCall, permissionOptions, signal) => {
					const result = await runtime.host.reverse.request(
						"permission",
						"request",
						{ toolCall, options: permissionOptions },
						signal,
					);
					if (!result || typeof result !== "object")
						throw new Error("permission provider returned an invalid response");
					const response = result as { outcome?: unknown; optionId?: unknown; kind?: unknown; comment?: unknown };
					if (response.outcome === "cancelled") return { outcome: "cancelled" };
					if (response.outcome === "selected" && typeof response.optionId === "string")
						return {
							outcome: "selected",
							optionId: response.optionId,
							...(typeof response.kind === "string" ? { kind: response.kind as never } : {}),
							...(typeof response.comment === "string" ? { comment: response.comment.slice(0, 4096) } : {}),
						};
					throw new Error("permission provider returned an invalid response");
				});
				return;
			}
			if (capability !== "fs") return;
			const names = new Set(
				(Array.isArray(definitions) ? definitions : [])
					.map(definition =>
						definition && typeof definition === "object" ? (definition as { name?: unknown }).name : undefined,
					)
					.filter((name): name is string => typeof name === "string"),
			);
			const canRead = names.size === 0 || names.has("fs.readTextFile");
			const canWrite = names.size === 0 || names.has("fs.writeTextFile");
			const bridge = {
				capabilities: { readTextFile: canRead, writeTextFile: canWrite },
				deferAgentInitiatedTurns: true,
				...(canRead
					? {
							readTextFile: async (params: unknown) => {
								const result = await runtime.host.reverse.request("fs", "fs.readTextFile", params);
								if (
									!result ||
									typeof result !== "object" ||
									typeof (result as { content?: unknown }).content !== "string"
								)
									throw new Error("fs provider returned an invalid read response");
								return (result as { content: string }).content;
							},
						}
					: {}),
				...(canWrite
					? {
							writeTextFile: async (params: unknown) => {
								await runtime.host.reverse.request("fs", "fs.writeTextFile", params);
							},
						}
					: {}),
			};
			ctx.setSdkClientBridge?.(bridge);
		};
		const removeProviderDefinitions = (capability: string): void | Promise<void> => {
			if (runtimeGeneration !== sdkRuntimeGeneration) return;
			if (capability === "host_tools") {
				const pending = ctx.setSdkHostTools?.(undefined);
				if (!pending) return;
				return Promise.resolve(pending).catch(error => {
					logger.warn("sdk: host tool removal failed", {
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				});
			}
			if (capability === "permission") ctx.setSdkPermissionProvider?.(undefined);
			if (capability === "fs") ctx.setSdkClientBridge?.(undefined);
		};
		externalPermissions.installControls(
			controlSurface,
			provider => ctx.setSdkPermissionProvider?.(provider),
			() => Boolean(runtime.host.reverse.getLease("permission")),
		);
		let releaseRegistration: SessionIndexEvent | undefined;
		runtime = new SessionSdkSessionRuntime({
			secureLocalAuthority,
			transport,
			connectionEventBlocked: connectionId =>
				notificationsOptedOut() && isNotificationAdapterConnection(runtime, connectionId),
			connectionQueryResponseBlocked: connectionId =>
				notificationsOptedOut() && isNotificationAdapterConnection(runtime, connectionId),
			connectionEventFenceActive: notificationsOptedOut,
			onBrokerRegistered: options.onBrokerRegistered,
			allocateEventGeneration: (sessionId, floor) =>
				allocateSessionEventGeneration(options.agentDir, sessionId, floor),
			onDisconnected: connectionId => imageUploads?.disconnect(connectionId),
			eventRevision: () =>
				typeof (ctx as Partial<ExtensionContext>).getTranscript === "function"
					? ctx.getTranscript().length
					: undefined,
			masterCapabilityVerify: frame =>
				verifyMasterCapabilityFrame({
					frame,
					expectedCapability: options.masterCapability,
					expectedEpoch: options.masterAttestationEpoch,
					replay: consumedMasterNonces,
				}),
			parentCapabilityVerify: options.parentCapabilityVerify,
			inheritedContext: options.inheritedContext,
			abortInheritedSeed: token => {
				const pending = acceptedQueueCancellations.get(token);
				if (pending && (pending.disposition === "preflight" || pending.disposition === "queued")) {
					pending.controller.abort();
					// Promotion can win cancellation; the session seam still compares this exact token.
					options.abortInheritedSeed?.(token);
					return true;
				}
				return options.abortInheritedSeed?.(token) ?? false;
			},
			onFrameAdmission: (connectionId, frame) => {
				if (notificationsOptedOut() && isNotificationAdapterConnection(runtime, connectionId)) {
					const rejected = notificationOptOutFrame(frame as Record<string, unknown>);
					if (rejected !== undefined) return rejected;
				}
				return inputGate.quiescing ? quiescingFrame(frame as Record<string, unknown>) : undefined;
			},
			releaseIdle: createIdleReleaseHandler({
				ctx,
				sessionId,
				sessionFile,
				stateRoot,
				token: transport.token,
				brokerRegistrationRequired: options.brokerRegistrationRequired,
				lifecycleRequestId: options.lifecycleRequestId,
				ephemeral: options.ephemeral,
				registration: () => releaseRegistration,
				endpointUrl: () => publishedEndpointUrl,
				store: reconciliationStore,
				ready: () => reconciliation.readyForIdleRelease(),
				captureOwner() {
					const owner = lifecycleOwnerHolder.state;
					if (!owner) return undefined;
					return {
						idle: () =>
							owner === active &&
							!inputGate.quiescing &&
							brokerRegistered &&
							!brokerRecoveryStopped &&
							!brokerRegistrationInFlight &&
							!owner.lifecycleActive &&
							!owner.activeInvocation &&
							!owner.pending.length &&
							!owner.openLifecycleBatches.length &&
							!owner.attachedInvocations?.length &&
							!owner.drainedInvocations?.length &&
							!owner.lifecycleTasks.size &&
							!hasQueuedTerminalRecovery(owner) &&
							!skillRecoveryTasks.size &&
							!steerRefusalRecoveryTasks.size &&
							!inFlightGateResolutions.size &&
							!ambiguousLifecycleIdentities.has(sessionIdentity),
						fence() {
							owner.quiesceInput();
							owner.fenceGateResolutions();
						},
					};
				},
			}),
			control: async (connectionId, frame, signal) => {
				options.onFrameAdmitted?.();
				const request = controlRequestFromFrame(frame as Record<string, unknown>);
				request.signal = signal;
				// Scope preflight cancellation to the REQUESTING SDK connection: the
				// requester preflight buckets are keyed by this context, so a
				// terminal abort from one client must never cancel another client's
				// pending preflight (review thread P1).
				return sdkControlRequesterContext.run(connectionId, () =>
					dispatchControl(
						controlSurface,
						OPERATIONS.find(operation => operation.kind === "control" && operation.sdkId === request.operation),
						request,
					),
				);
			},
			query: async (connectionId, frame) => {
				const request = frame as Record<string, unknown>;
				if (
					["permission.requests.list", "Q33", "ask.requests.list", "Q34"].includes(String(request.query)) &&
					request.input !== undefined &&
					(!request.input || typeof request.input !== "object" || Array.isArray(request.input))
				)
					return {
						id: request.id,
						ok: false,
						error: {
							code: "invalid_input",
							message:
								request.query === "ask.requests.list" || request.query === "Q34"
									? "Ask query input must be an empty object."
									: "Permission query input must be an empty object.",
						},
					};
				return queryHandlers.dispatch({
					id: typeof request.id === "string" ? request.id : undefined,
					query: typeof request.query === "string" ? request.query : "",
					input:
						request.input && typeof request.input === "object" && !Array.isArray(request.input)
							? (request.input as Record<string, unknown>)
							: undefined,
					cursor: typeof request.cursor === "string" ? request.cursor : undefined,
					connectionId,
				});
			},
			onRequest: options.onSdkRequest,
			onControlResponseDelivery: async (_connectionId, request, response, outcome) => {
				attributeOperatorTerminalAbort(request, response);
				// Strict key validation: a malformed retry (e.g. numeric
				// idempotencyKey) rejected by dispatch must NEVER hash to the same
				// key as a legitimate stored string and advance its response state
				// (review thread P2).
				if (
					!reconciliationStore ||
					request.operation !== "turn.abort" ||
					typeof request.idempotencyKey !== "string" ||
					typeof request.input !== "object" ||
					request.input === null ||
					(request.input as { mode?: unknown }).mode !== "terminal"
				)
					return;
				const rawInput = request.input as Record<string, unknown>;
				const operatorAuthorized = hasBrokerRuntimeAbortCapability(rawInput);
				const { [BROKER_RUNTIME_ABORT_CAPABILITY_FIELD]: _capability, ...publicInput } = rawInput;
				const abortIdentity = terminalAbortIdentity(publicInput, operatorAuthorized);
				if (!abortIdentity) return;
				const keyHash = crypto.createHash("sha256").update(String(request.idempotencyKey)).digest("hex");
				const inputHash = abortIdentity.inputHash;
				// Hash the ACTUAL written response payload: the durable state may only
				// advance when the written response corresponds to the row's payload.
				// When more than 256 concurrent requests evict an in-flight abort from
				// the dispatch cache, a same-key retry can return pending_replay while
				// the original is still terminalizing — matching only key+input would
				// mark the original marker sent for the retry's uncertainty response,
				// and the original's later stopped CAS would replace the payload hash
				// without resetting the state, making durable replay claim the stopped
				// payload was sent when only the pending response was written (review
				// thread P2). A final non-pending row whose stored hash is the input
				// placeholder (no_effect/uncertain) still advances: its own response is
				// the only one written for it.
				const responsePayloadHash =
					response && typeof response === "object" && "result" in response
						? crypto
								.createHash("sha256")
								.update(JSON.stringify((response as { result: unknown }).result))
								.digest("hex")
						: undefined;
				// Require EXACT payload equality: finalization now stores the precise
				// final response hash for every disposition (including uncertainty and
				// no-effect), so a pending_replay retry whose payload differs can never
				// mark the durable row sent (review thread P2).
				const payloadMatches = (record: { responsePayloadHash?: string; replayPayloadHash?: string }) =>
					responsePayloadHash !== undefined &&
					(record.responsePayloadHash === responsePayloadHash || record.replayPayloadHash === responsePayloadHash);
				await reconciliationStore.transactTerminalState(state => ({
					scopes: state.scopes.map(record =>
						record.idempotencyKeyHash === keyHash &&
						record.idempotencyInputHash === inputHash &&
						record.responseState === "pending" &&
						payloadMatches(record)
							? { ...record, responseState: outcome === "written" ? "sent" : "failed" }
							: record,
					),
					keys: state.keys.map(record =>
						record.keyHash === keyHash &&
						record.inputHash === inputHash &&
						record.responseState === "pending" &&
						payloadMatches(record)
							? { ...record, responseState: outcome === "written" ? "sent" : "failed" }
							: record,
					),
				}));
			},
			installProviderDefinitions,
			onProviderDefinitionsRemoved: removeProviderDefinitions,
			afterControlResponse: async (_connectionId, request, response) => {
				if (
					(request.operation === "session.close" || request.operation === "session.release_idle") &&
					response.ok === true
				)
					ctx.shutdown();
			},
		});
		if (isAutoroutingInactive(api)) markAutoroutingInactive(runtime.host);
		const disposeWorkflowGate = ctx.workflowGate?.onGateEmitted?.(gate =>
			runtime.emitEvent({ kind: "workflow_gate", payload: gate }),
		);
		// Ask admission and its live description consult the emitter, not the SDK
		// transport. Hold one registration while this runtime has any responders.
		let disposeAnswerChannel: (() => void) | undefined;
		let disposeApprovalAnswerChannel: (() => void) | undefined;
		const disposeConnectionState = runtime.onConnectionStateChanged(() => {
			if (runtime.hasRemoteGateAnswerChannel()) {
				disposeAnswerChannel ??= ctx.workflowGate?.registerRemoteGateAnswerChannel?.();
			} else {
				disposeAnswerChannel?.();
				disposeAnswerChannel = undefined;
			}
			if (runtime.hasExecutionApprovalAnswerChannel()) {
				disposeApprovalAnswerChannel ??= ctx.workflowGate?.registerExecutionApprovalAnswerChannel?.();
			} else {
				disposeApprovalAnswerChannel?.();
				disposeApprovalAnswerChannel = undefined;
			}
		});
		// Every fold (steer, chord, auto-background timer, `bash.background`)
		// publishes one replayable `bash_folded` frame; `runtime.jobs.list`
		// `foldReason` remains the source of truth clients reconcile against after
		// a replay, since a replayed frame may describe a job that has since ended.
		const disposeFold = ctx.onJobFold?.(event => {
			try {
				runtime.emitEvent({
					type: "bash_folded",
					sessionId,
					jobId: event.jobId,
					generation: event.generation,
					reason: event.reason,
				});
			} catch (error) {
				// The fold already happened; publication failure must not affect it,
				// but it must leave evidence because a client relying on the event
				// instead of runtime.jobs.list would otherwise never learn of the fold.
				logger.warn("sdk: bash_folded publication failed", {
					jobId: event.jobId,
					reason: event.reason,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		});
		// Extension message_update hooks are queued while final/tool hooks are not.
		// Use only the synchronous session boundary so those paths cannot reorder or duplicate content.
		const disposeStream = ctx.onSessionEvent?.(event => {
			if (event.type === "model_changed") {
				// Model identity is session state, not prompt content: publish it as a
				// session-scoped frame so idle controls and extensions reach SDK and ACP
				// observers without an active turn or correlation.
				try {
					runtime.emitEvent({
						kind: "model_changed",
						sessionId: ctx.sessionManager.getSessionId(),
						payload: toAgentWireEventPayload(event),
					});
				} catch (error) {
					logger.warn("sdk: model_changed publication failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			if (STREAMED_TURN_EVENT_TYPES.has(event.type)) streamTurnEvent(event, ctx);
		});
		const disposeGate = (): void => {
			const externalPermissionsEnabled = externalPermissions.enabled;
			externalPermissions.dispose();
			if (externalPermissionsEnabled) ctx.setSdkPermissionProvider?.(undefined);
			disposeWorkflowGate?.();
			disposeConnectionState();
			disposeAnswerChannel?.();
			disposeAnswerChannel = undefined;
			disposeFold?.();
			disposeStream?.();
		};
		let publishedEndpointUrl: string | undefined;
		let brokerRegistered = false;
		let brokerRegistrationInFlight: Promise<void> | undefined;
		let brokerRecoveryStopped = false;
		let brokerRecoveryRestartRequired = false;
		const brokerRecoveryBackoff = new RecoveryBackoffTracker();
		if (options.setRecoveryBackoffClockForTest) {
			options.setRecoveryBackoffClockForTest((clock: { now(): number }) =>
				brokerRecoveryBackoff.setClockForTest(clock),
			);
		}
		// Capture runtime image identity at startup to detect replacements
		let startupRuntimeImageIdentity: Awaited<ReturnType<typeof captureRuntimeImageIdentity>> | undefined;
		let captureStartupRuntimeImageForTest:
			| (() => Awaited<ReturnType<typeof captureRuntimeImageIdentity>> | undefined)
			| undefined;
		let isRuntimeImageReplacedForTest: (() => Promise<boolean>) | undefined;
		if (options.setRuntimeImageIdentityForTest) {
			options.setRuntimeImageIdentityForTest(
				(
					captureFn: () => Awaited<ReturnType<typeof captureRuntimeImageIdentity>> | undefined,
					isReplacedFn: () => Promise<boolean>,
				) => {
					captureStartupRuntimeImageForTest = captureFn;
					isRuntimeImageReplacedForTest = isReplacedFn;
				},
			);
		}
		const captureStartupRuntimeImage = async (): Promise<void> => {
			if (options.setRuntimeImageIdentityForTest) {
				// Test mode: use injected identity
				startupRuntimeImageIdentity = captureStartupRuntimeImageForTest?.();
			} else {
				// Production mode: capture real runtime image
				const runtimeImage = sdkInternalRuntimeImage();
				if (runtimeImage) {
					startupRuntimeImageIdentity = await captureRuntimeImageIdentity(runtimeImage);
				}
			}
		};
		const startupImageCapture = captureStartupRuntimeImage();
		const ensureCurrentBroker = () => {
			const verifiedHostSessionStorageModule = hostStorageModuleForSessionManager(ctx.sessionManager);
			return (options.ensureBrokerImpl ?? ensureBroker)({
				agentDir: options.agentDir,
				...(verifiedHostSessionStorageModule === undefined ? {} : { verifiedHostSessionStorageModule }),
			});
		};
		const registerBroker = async (): Promise<void> => {
			if (brokerRecoveryStopped || brokerRegistered) return;
			if (brokerRegistrationInFlight !== undefined) {
				await brokerRegistrationInFlight;
				return;
			}
			const registration = (async (): Promise<void> => {
				try {
					if (options.brokerRegistrationRequired && !options.lifecycleRequestId)
						throw new Error("Lifecycle broker registration requires a request identity.");
					await ensureCurrentBroker();
					if (brokerRecoveryStopped) return;
					const index = await new SessionIndex(options.agentDir).open();
					if (brokerRecoveryStopped) return;
					const locator = await resolveSessionLocator(ctx.cwd, stateRoot);
					const effectiveIncarnation = processIncarnation(process.pid);
					const hostStorageModule = hostStorageModuleForSessionManager(ctx.sessionManager);
					const hostStorageIdentity = establishHostStorageIdentityForSessionManager(ctx.sessionManager);
					const direct = await reattestMasterSessionIdentity({
						index,
						locator,
						ephemeral: options.ephemeral,
						masterCapability: options.masterCapability,
						attestationEpoch: options.masterAttestationEpoch,
						ownerSessionId: options.masterOwnerSessionId,
						sessionId,
						pid: process.pid,
						processIncarnation: effectiveIncarnation,
						hostStorageModule,
						hostStorageIdentity,
					});
					if (brokerRecoveryStopped) return;
					let brokerRegistrationEvent: SessionIndexEvent | undefined;
					await runtime.registerWithBroker({
						register: async input => {
							if (publishedEndpointUrl === undefined)
								throw new Error("SDK transport endpoint was not published before broker registration.");
							const endpointPath = path.join(input.stateRoot, "sdk", `${input.sessionId}.json`);
							const file = await readEndpointFile(endpointPath);
							if (brokerRecoveryStopped) return;
							if (!file) throw new Error("SDK endpoint could not be read as a stable regular file.");
							const endpoint = JSON.parse(file.source) as Record<string, unknown>;
							if (
								endpoint.sessionId !== input.sessionId ||
								endpoint.pid !== process.pid ||
								endpoint.url !== publishedEndpointUrl ||
								endpoint.token !== transport.token
							)
								throw new Error("SDK endpoint did not match the published transport authority.");
							const endpointMtimeMs = file.mtimeMs;
							const endpointFileId = `${file.dev}:${file.ino}`;
							const masterRole = masterAttestationForEffectiveHost({
								masterCapability: options.masterCapability,
								attestationEpoch: options.masterAttestationEpoch,
								ownerSessionId: options.masterOwnerSessionId,
								sessionId: input.sessionId,
								pid: process.pid,
								processIncarnation: effectiveIncarnation,
								direct,
							});
							const notificationsOptOut = notificationsOptedOut();
							const published = await index.append({
								type: "host_registered",
								...input,
								locator,
								pid: process.pid,
								endpointMtimeMs,
								endpointFileId,
								...(hostStorageModule === undefined ? {} : { hostStorageModule }),
								...(hostStorageIdentity === undefined ? {} : { hostStorageIdentity }),
								...(ctx.sessionManager.isFilesystemConfined?.() === true
									? { filesystemScope: "cwd" as const }
									: {}),
								...(options.ephemeral ? { ephemeral: true } : {}),
								notificationsOptOut,
								...(options.lifecycleRequestId ? { lifecycleRequestId: options.lifecycleRequestId } : {}),
								...(masterRole ? { masterRole } : {}),
							});
							brokerRegistrationEvent = published;
							releaseRegistration = published;
							if (brokerRecoveryStopped) {
								// Teardown may have run before append returned its ownership proof.
								await index.unregisterIfCurrent(published);
								if (brokerRegistrationEvent === published) brokerRegistrationEvent = undefined;
							}
						},
						heartbeat: async input => {
							// Heartbeat only ever speaks for the publication this host proved it
							// owns. A stale or foreign generation must not renew liveness.
							const expected = brokerRegistrationEvent;
							if (
								!expected ||
								expected.sessionId !== input.sessionId ||
								expected.endpointGeneration !== input.endpointGeneration ||
								path.resolve(expected.locator.stateRoot) !== path.resolve(input.stateRoot)
							)
								return;
							await index.append({
								type: "host_heartbeat",
								sessionId: expected.sessionId,
								locator: expected.locator,
								endpointGeneration: expected.endpointGeneration,
								pid: expected.pid,
								...(expected.processIncarnation === undefined
									? {}
									: { processIncarnation: expected.processIncarnation }),
								...(expected.hostIncarnation === undefined
									? {}
									: { hostIncarnation: expected.hostIncarnation }),
								...(expected.masterRole === undefined ? {} : { masterRole: expected.masterRole }),
								...(expected.hostStorageModule === undefined
									? {}
									: { hostStorageModule: expected.hostStorageModule }),
								...(expected.hostStorageIdentity === undefined
									? {}
									: { hostStorageIdentity: expected.hostStorageIdentity }),
								...(expected.filesystemScope === undefined
									? {}
									: { filesystemScope: expected.filesystemScope }),
								activity: input.activity,
								ts: input.activity.at,
							});
						},
						unregister: async input => {
							const expected = brokerRegistrationEvent;
							if (
								!expected ||
								expected.sessionId !== input.sessionId ||
								expected.endpointGeneration !== input.endpointGeneration ||
								path.resolve(expected.locator.stateRoot) !== path.resolve(input.stateRoot)
							)
								return;
							// Use the successful publication's proof, never a teardown-time file read.
							await index.unregisterIfCurrent(expected, input.reason);
							if (brokerRegistrationEvent === expected) brokerRegistrationEvent = undefined;
						},
					});
					if (brokerRecoveryStopped) return;
					brokerRegistered = true;
				} catch (error) {
					if (options.brokerRegistrationRequired) throw error;
					// A runtime stopped while this attempt was in flight no longer wants a broker; its
					// teardown (e.g. a removed agent directory) is not a registration failure to report.
					if (brokerRecoveryStopped) return;
					logger.warn("sdk broker registration unavailable", { code: brokerDiagnosticCode(error) });
				}
			})();
			brokerRegistrationInFlight = registration;
			try {
				await registration;
			} finally {
				if (brokerRegistrationInFlight === registration) brokerRegistrationInFlight = undefined;
			}
		};
		let brokerRecoveryTimer: NodeJS.Timeout | undefined;
		let brokerRecoveryInFlight: Promise<void> | undefined;
		const runBrokerRecovery = async (): Promise<void> => {
			if (brokerRecoveryStopped || brokerRecoveryInFlight !== undefined || brokerRecoveryRestartRequired) return;
			// Checked synchronously so an interval tick cannot start an attempt the backoff forbids.
			if (!brokerRecoveryBackoff.canAttemptRecovery(options.agentDir)) return;

			// The single-flight slot is claimed before the first await: the interval does not wait
			// for prior callbacks, so a slow runtime-image probe must not let a second tick through
			// to ensure the broker and record the same failure twice.
			const recovery = (async (): Promise<void> => {
				// A replaced runtime image cannot launch a broker; restarting the session is the only fix.
				const imageReplaced = await (isRuntimeImageReplacedForTest
					? isRuntimeImageReplacedForTest()
					: isSdkInternalRuntimeImageReplaced(startupRuntimeImageIdentity).catch(() => false));
				if (imageReplaced) {
					brokerRecoveryRestartRequired = true;
					stopBrokerRecovery();
					logger.warn("sdk broker recovery requires session restart", {
						reason: "runtime_image_replaced",
					});
					return;
				}
				if (brokerRecoveryStopped) return;
				if (brokerRegistered) await ensureCurrentBroker();
				else {
					// Optional registration logs and resolves on failure; recovery must still count it
					// as a failed attempt so the backoff holds instead of resetting every tick.
					await registerBroker();
					if (!brokerRegistered && !brokerRecoveryStopped)
						throw Object.assign(new Error("SDK broker registration did not complete."), {
							code: "registration_incomplete",
						});
				}
			})();
			brokerRecoveryInFlight = recovery;
			try {
				await recovery;
				if (brokerRecoveryRestartRequired || brokerRecoveryStopped) return;
				brokerRecoveryBackoff.recordSuccess(options.agentDir);
			} catch (error) {
				const shouldContinue = brokerRecoveryBackoff.recordFailure(options.agentDir);
				if (!shouldContinue) {
					// Max recovery attempts reached; mark that restart is required.
					brokerRecoveryRestartRequired = true;
					stopBrokerRecovery();
					logger.warn("sdk broker recovery max attempts exceeded", {
						code: brokerDiagnosticCode(error),
					});
				} else {
					logger.warn("sdk broker recovery unavailable", {
						code: brokerDiagnosticCode(error),
						backoffWaitMs: brokerRecoveryBackoff.getBackoffWaitMs(options.agentDir),
					});
				}
			} finally {
				if (brokerRecoveryInFlight === recovery) brokerRecoveryInFlight = undefined;
			}
		};
		const startBrokerRecovery = (): void => {
			if (brokerRecoveryStopped || brokerRecoveryTimer !== undefined) return;
			const timer = (options.setIntervalImpl ?? setInterval)(
				() => void runBrokerRecovery(),
				SESSION_BROKER_RECOVERY_INTERVAL_MS,
			) as NodeJS.Timeout;
			brokerRecoveryTimer = timer;
			timer.unref?.();
		};
		const stopBrokerRecovery = (): void => {
			brokerRecoveryStopped = true;
			if (brokerRecoveryTimer === undefined) return;
			(options.clearIntervalImpl ?? clearInterval)(brokerRecoveryTimer);
			brokerRecoveryTimer = undefined;
		};
		const runtimeOwner: RuntimeState = {
			sessionId,
			sessionIdentity,
			runtime,
			revisions,
			cursors,
			reconciliation,
			steerReconciliation,
			deadlineManager,
			pending,
			openLifecycleBatches,
			registerBroker,
			stopBrokerRecovery,
			quiesceInput: () => {
				inputGate.quiescing = true;
				lifecycleOwnerHolder.quiescing = true;
			},
			fenceGateResolutions: () => {
				acceptingGateResolutions = false;
			},
			waitForGateResolutionQuiescence,
			disposeGate,
			lifecycleActive: false,
			lifecycleEpoch: 0,
			failureDiagnosticKeys: new Set(),
			failureDiagnosticCodes: new Map(),
			lifecycleTasks: new Set(),
		};
		// Capture the SDK turn that owns a headless workflow gate before it is
		// persisted. Q12 can then explain both sides of a stalled turn: the gate
		// identity and whether an answer was recorded for that originating turn.
		ctx.workflowGate?.setRuntimeTurnProvider?.(() => active?.activeInvocation?.correlation.turnId);
		lifecycleOwnerHolder.state = runtimeOwner;
		active = runtimeOwner;
		try {
			publishedEndpointUrl = (await runtime.start()).url;
			// Parent enrollment reads the broker index immediately after session_start.
			// Join its initial publication without imposing lifecycle request requirements.
			// Other optional hosts register outside the extension watchdog.
			const awaitRegistration = options.brokerRegistrationRequired || options.parentCapabilityVerify !== undefined;
			const registration = registerBroker();
			if (awaitRegistration) await registration;
			// Await the startup runtime image capture before arming recovery.
			// This ensures replacement detection works correctly on the first recovery check.
			await startupImageCapture;
			// Recovery arms only after the startup attempt settles, so no tick overlaps it, and
			// a failed startup attempt holds the backoff like a failed recovery registration.
			const armBrokerRecovery = (): void => {
				if (brokerRecoveryStopped) return;
				startBrokerRecovery();
			};
			if (awaitRegistration) armBrokerRecovery();
			else void registration.then(armBrokerRecovery);
			if (active === runtimeOwner)
				options.onRuntimeReady?.(sessionId, () => active === runtimeOwner && !inputGate.quiescing);
		} catch (error) {
			runtimeOwner.quiesceInput();
			runtimeOwner.fenceGateResolutions();
			imageUploads?.close();
			active = undefined;
			providerInstallationsRetired = true;
			let queueCancellationFailure: unknown;
			try {
				await disposeAcceptedQueueCancellations();
			} catch (cleanupError) {
				queueCancellationFailure = cleanupError;
			}
			stopBrokerRecovery();
			disposeGate?.();
			try {
				await runtime.stop();
			} catch (cleanupError) {
				logger.error("sdk runtime startup cleanup failed", {
					code: errorCode(cleanupError),
					error: String(cleanupError),
				});
				const failedRuntimeOwner: RuntimeState = {
					sessionId,
					sessionIdentity,
					runtime,
					revisions,
					cursors,
					reconciliation,
					steerReconciliation,
					deadlineManager,
					pending,
					openLifecycleBatches,
					registerBroker,
					stopBrokerRecovery,
					quiesceInput: () => {
						inputGate.quiescing = true;
						lifecycleOwnerHolder.quiescing = true;
					},
					fenceGateResolutions: () => {
						acceptingGateResolutions = false;
					},
					waitForGateResolutionQuiescence,
					disposeGate,
					lifecycleActive: false,
					lifecycleEpoch: 0,
					failureDiagnosticKeys: new Set(),
					failureDiagnosticCodes: new Map(),
					lifecycleTasks: new Set(),
				};
				lifecycleOwnerHolder.state = failedRuntimeOwner;
				active = failedRuntimeOwner;
				const failures = [
					error,
					...(queueCancellationFailure === undefined ? [] : [queueCancellationFailure]),
					cleanupError,
				];
				const startupFailure = new AggregateError(failures, "SDK runtime startup failed and cleanup failed.");
				if (queueCancellationFailure !== undefined)
					Object.assign(startupFailure, { code: "sdk_reconciliation_teardown_failed" });
				throw startupFailure;
			}
			cursors.close();
			await revisions.close().catch(() => undefined);
			if (queueCancellationFailure !== undefined) {
				if (imageUploads) pendingImageCleanups.add(imageUploads);
				throw Object.assign(
					new AggregateError(
						[error, queueCancellationFailure],
						"SDK runtime startup failed with queued cancellation publication errors.",
					),
					{ code: "sdk_reconciliation_teardown_failed" },
				);
			}
			if (currentImageUploads === imageUploads) currentImageUploads = undefined;
			releaseImagesForStore(imageUploads);
			throw error;
		}
	};
	const stopActive = async (cancelSkillRecovery = false, unregisterReason?: "detached_idle"): Promise<void> => {
		const current = active;
		if (!current) {
			if (pendingImageCleanups.size > 0) {
				await disposeAcceptedQueueCancellations();
				completeImageCleanups();
			}
			return;
		}
		retireProviderInstallations?.();
		retireProviderInstallations = undefined;
		current.quiesceInput();
		current.fenceGateResolutions();
		current.runtime.abortBtwQuestions();
		const imageUploads = currentImageUploads;
		imageUploads?.close();
		let queueCancellationFailure: unknown;
		try {
			await disposeAcceptedQueueCancellations();
		} catch (cleanupError) {
			queueCancellationFailure = cleanupError;
		}
		if (cancelSkillRecovery) {
			for (const controller of skillRecoveryControllers.values()) controller.abort();
			for (const controller of skillTerminalRecoveryControllers.values()) controller.abort();
			for (const controller of steerRefusalRecoveryControllers.values()) controller.abort();
		}
		activePromptOwnerHolder.connectionIds = undefined;
		activePromptOwnerHolder.lifecycleEpoch = undefined;
		activePromptOwnerHolder.turnId = undefined;
		activePromptOwnerHolder.awaitedHoldGeneration = 0;
		current.stopBrokerRecovery();
		try {
			await current.waitForGateResolutionQuiescence();
			if (current.lifecycleTasks.size > 0) {
				const lifecycleDrain = Promise.all([...current.lifecycleTasks]);
				const timeout = Promise.withResolvers<void>();
				const timer = setTimeout(timeout.resolve, LIFECYCLE_QUIESCENCE_MS);
				const drained = Promise.race([lifecycleDrain, timeout.promise]);
				await drained;
				clearTimeout(timer);
				if (current.lifecycleTasks.size > 0) {
					logger.warn("SDK runtime lifecycle drain timed out; durable lifecycle recovery remains authoritative.");
					options.onLifecycleDrainTimeoutForTests?.();
				}
			}
			active = undefined;
			const retainsLifecycleWork =
				current.pending.length > 0 ||
				current.openLifecycleBatches.length > 0 ||
				(current.attachedInvocations?.length ?? 0) > 0 ||
				(current.drainedInvocations?.length ?? 0) > 0 ||
				current.lifecycleTasks.size > 0 ||
				hasQueuedTerminalRecovery(current);
			if (retainsLifecycleWork) {
				const owners = retiredLifecycleOwners.get(current.sessionId) ?? [];
				if (!owners.includes(current)) owners.push(current);
				retiredLifecycleOwners.set(current.sessionId, owners);
				const retryCleanup = (): void => {
					retiredLifecycleOwnerTimers.delete(current);
					if (
						current.pending.length > 0 ||
						current.openLifecycleBatches.length > 0 ||
						(current.attachedInvocations?.length ?? 0) > 0 ||
						(current.drainedInvocations?.length ?? 0) > 0 ||
						current.lifecycleTasks.size > 0 ||
						hasQueuedTerminalRecovery(current)
					) {
						const retry = setTimeout(retryCleanup, LIFECYCLE_QUIESCENCE_MS);
						retry.unref();
						retiredLifecycleOwnerTimers.set(current, retry);
						return;
					}
					removeRetiredLifecycleOwner(current);
				};
				const timer = setTimeout(retryCleanup, LIFECYCLE_QUIESCENCE_MS);
				timer.unref();
				retiredLifecycleOwnerTimers.set(current, timer);
			} else current.deadlineManager.clearAll();
			current.disposeGate?.();
			await current.runtime.stop({
				allowLockContention: cancelSkillRecovery,
				...(unregisterReason === undefined ? {} : { unregisterReason }),
			});
			if (queueCancellationFailure === undefined) {
				if (currentImageUploads === imageUploads) currentImageUploads = undefined;
				releaseImagesForStore(imageUploads);
			} else if (imageUploads) pendingImageCleanups.add(imageUploads);
		} catch (error) {
			// Keep the immutable owner available for a retry when transport teardown
			// fails after quiescing. Clearing `active` before stop prevents a second
			// shutdown from retrying the failed endpoint removal.
			if (active === undefined) active = current;
			logger.error("sdk runtime stop failed", { code: errorCode(error), error: String(error) });
			if (queueCancellationFailure !== undefined)
				throw Object.assign(
					new AggregateError(
						[queueCancellationFailure, error],
						"SDK runtime stop and queued cancellation publication both failed.",
					),
					{ code: "sdk_reconciliation_teardown_failed" },
				);
			throw error;
		}
		current.cursors.close();
		await current.revisions.close();
		if (queueCancellationFailure !== undefined) throw queueCancellationFailure;
	};
	api.on("session_start", async (_event, ctx) => {
		await startRuntime(ctx);
	});
	api.on("session_switch", async (_event, ctx) => {
		await stopActive();
		await startRuntime(ctx);
	});
	api.on("session_branch", async (_event, ctx) => {
		await stopActive();
		await startRuntime(ctx);
	});
	api.on("session_shutdown", async (event, ctx) => {
		closePendingAsks(ctx.sessionManager.getSessionId());
		await stopActive(true, event.reason);
	});
}
