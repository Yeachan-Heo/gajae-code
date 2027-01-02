import { createHash } from "node:crypto";
import path from "node:path";
import { isRecord } from "@gajae-code/utils";
import { type SessionOwnerHolderSummary, sessionOwnerHolderSummary } from "../../session/session-owner-holder";
import {
	resolvedScopeV1,
	resolveScopeRequest,
	type ScopeRequestV1,
	type SdkSearchResultV1,
	type SdkSearchRowV1,
	scopeRequestV1,
	searchRowV1,
	sessionOwnershipV1,
} from "../broker/session-scope";
import { isTypedConnectionFailureCode } from "../client/client";
import {
	normalizeSdkRevisionInput,
	type SdkRevisionInput,
	type SdkRevisionResult,
	validRevisionEntryId,
} from "../protocol/revision-contracts";
import type { SessionBindingAuthority } from "../session-authority";
import {
	SESSION_LIST_SAVED_SESSION_OMISSION_DETAIL_CODES,
	type SessionListSavedSessionOmission,
	type SessionListSavedSessionOmissionDetailCode,
	type SessionListSavedSessionRecap,
	SessionListTraversalError,
	type SessionListTraversalPage,
	sessionListPageFromResponse,
	sessionListSavedSessionRecap,
	traverseSessionList,
} from "../session-list";
import type { SpawnRelationV1 } from "../subsession-relation";

export type { SessionBindingAuthority, SessionEndpointAuthority } from "../session-authority";

export type SessionLifecycleOperation =
	| "session.create"
	| "session.fork"
	| "session.resume"
	| "session.revise"
	| "session.close"
	| "session.delete"
	| "session.reconcile_uncertain"
	| "session.lookup"
	| "session.list";

export type SessionLifecycleMutationOperation = Exclude<SessionLifecycleOperation, "session.lookup" | "session.list">;
export type SessionLifecycleLookupOperation = "session.create";

/** Lifecycle mutations exposed by transport adapters; session.revise stays daemon-CLI only. */
export type SessionLifecycleTransportMutationOperation = Exclude<SessionLifecycleMutationOperation, "session.revise">;

const SESSION_LIFECYCLE_MUTATION_OPERATIONS: ReadonlySet<string> = new Set([
	"session.create",
	"session.fork",
	"session.resume",
	"session.close",
	"session.delete",
	"session.reconcile_uncertain",
] satisfies SessionLifecycleTransportMutationOperation[]);

/** Excludes session.revise, which only the local daemon CLI composes on top of this predicate. */
export function isSessionLifecycleMutationOperation(
	operation: string,
): operation is SessionLifecycleTransportMutationOperation {
	return SESSION_LIFECYCLE_MUTATION_OPERATIONS.has(operation);
}

export interface SessionLifecycleActor {
	readonly id: string;
	readonly namespace: string;
}

export interface SessionLifecycleClientRequestOptions {
	readonly idempotencyKey?: string;
	readonly timeoutMs?: number;
}

/** The deliberately small client surface needed by the lifecycle facade. */
export interface SessionLifecycleClient {
	global(
		operation: SessionLifecycleOperation,
		input: Record<string, unknown>,
		options: SessionLifecycleClientRequestOptions,
	): Promise<unknown>;
}

export interface SessionLifecycleWorktreeTarget {
	readonly enabled: true;
	readonly name?: string;
}

export interface SessionLifecycleTranscriptIdentity {
	readonly dev: string;
	readonly ino: string;
	readonly size: number;
	readonly mtimeMs: number;
	readonly mtimeNs: string;
	readonly sha256: string;
}

export interface SessionLifecycleSavedSessionIdentity extends SessionLifecycleTranscriptIdentity {
	readonly nlink: string;
	readonly ctimeNs: string;
}

export interface SessionLifecycleSavedSession {
	readonly id: string;
	readonly path: string;
	readonly identity: SessionLifecycleSavedSessionIdentity;
	readonly recap?: SessionListSavedSessionRecap;
}

export type SessionLifecycleCoordinatorTarget =
	| {
			readonly coordinatorStateDir?: undefined;
			readonly coordinatorSidecarSigningKey?: undefined;
			readonly coordinatorSidecarKeyId?: undefined;
			readonly coordinatorSessionId?: string;
			readonly coordinatorSessionBranch?: string;
	  }
	| {
			readonly coordinatorStateDir: string;
			readonly coordinatorSidecarSigningKey: string;
			readonly coordinatorSidecarKeyId: string;
			readonly coordinatorSessionId?: string;
			readonly coordinatorSessionBranch?: string;
	  };

export type SessionCreateTarget = SessionLifecycleCoordinatorTarget & {
	readonly cwd: string;
	readonly stateRoot?: string;
	readonly modelPreset?: string;
	readonly mcpServers?: readonly Record<string, unknown>[];
	/** Per-session environment for the hosted session; `GJC_*` names are reserved (#6735). */
	readonly env?: Readonly<Record<string, string>>;
	/** Inherited broker environment names removed from the hosted session (#6735). */
	readonly unsetEnv?: readonly string[];
	readonly worktree?: SessionLifecycleWorktreeTarget;
	readonly readiness?: "immediate" | "deferred";
	readonly readinessTimeoutMs?: number;
};

export type SessionForkTarget = SessionLifecycleCoordinatorTarget & {
	readonly cwd: string;
	readonly stateRoot?: string;
	readonly sourceSessionId?: string;
	readonly sourceSessionPath?: string;
	readonly sourceSessionIdentity?: SessionLifecycleTranscriptIdentity;
	/** Omit to copy all history; null starts at root; an entry ID copies its ancestor path. */
	readonly sourceEntryId?: string | null;
	readonly modelPreset?: string;
	readonly mcpServers?: readonly Record<string, unknown>[];
	/** Per-session environment for the hosted session; `GJC_*` names are reserved (#6735). */
	readonly env?: Readonly<Record<string, string>>;
	/** Inherited broker environment names removed from the hosted session (#6735). */
	readonly unsetEnv?: readonly string[];
	readonly worktree?: SessionLifecycleWorktreeTarget;
	readonly readinessTimeoutMs?: number;
};

export type SessionResumeTarget = SessionLifecycleCoordinatorTarget & {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly stateRoot?: string;
	readonly sessionPath?: string;
	readonly sessionIdentity?: SessionLifecycleTranscriptIdentity;
	readonly modelPreset?: string;
	readonly mcpServers?: readonly Record<string, unknown>[];
	/** Per-session environment for the hosted session; `GJC_*` names are reserved (#6735). */
	readonly env?: Readonly<Record<string, string>>;
	/** Inherited broker environment names removed from the hosted session (#6735). */
	readonly unsetEnv?: readonly string[];
	readonly worktree?: SessionLifecycleWorktreeTarget;
	readonly readinessTimeoutMs?: number;
};

export type SessionReviseTarget = SdkRevisionInput;

export type SessionCloseTarget = (
	| {
			readonly sessionId: string;
			readonly endpointGeneration?: never;
			readonly endpointIncarnation?: never;
	  }
	| SessionBindingAuthority
) & { readonly ifIdle?: boolean };

export interface SessionReconcileUncertainTarget {
	readonly sessionId: string;
	readonly cwd: string;
	readonly stateRoot: string;
	readonly endpointGeneration: number;
	readonly endpointMtimeMs: number;
	readonly processIncarnation: string;
	readonly hostIncarnation: string;
	readonly lifecycleRequestId: string;
	readonly remoteCreateKey: string;
}

export interface SessionDeleteTarget {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly stateRoot?: string;
	readonly sessionPath?: string;
}

export interface SessionListTarget {
	readonly cwd?: string;
	readonly resolveSessionId?: string;
	readonly scope?: ScopeRequestV1;
	readonly limit?: number;
	readonly cursor?: string;
}

interface SessionLifecycleMutationRequestBase<TOperation extends SessionLifecycleMutationOperation, TTarget> {
	readonly operation: TOperation;
	readonly actor: SessionLifecycleActor;
	readonly capability: TOperation;
	readonly requestKey: string;
	readonly target: TTarget;
	readonly timeoutMs?: number;
}

export type SessionCreateRequest = SessionLifecycleMutationRequestBase<"session.create", SessionCreateTarget>;
export type SessionForkRequest = SessionLifecycleMutationRequestBase<"session.fork", SessionForkTarget>;
export type SessionResumeRequest = SessionLifecycleMutationRequestBase<"session.resume", SessionResumeTarget>;
export type SessionReviseRequest = SessionLifecycleMutationRequestBase<"session.revise", SessionReviseTarget>;
export type SessionCloseRequest = SessionLifecycleMutationRequestBase<"session.close", SessionCloseTarget>;
export type SessionDeleteRequest = SessionLifecycleMutationRequestBase<"session.delete", SessionDeleteTarget>;
export type SessionReconcileUncertainRequest = SessionLifecycleMutationRequestBase<
	"session.reconcile_uncertain",
	SessionReconcileUncertainTarget
>;
export interface SessionListRequest {
	readonly operation: "session.list";
	readonly actor: SessionLifecycleActor;
	readonly capability: "session.list";
	readonly target?: SessionListTarget;
	readonly timeoutMs?: number;
}

export interface SessionLifecycleLookupRequest {
	readonly operation: SessionLifecycleLookupOperation;
	readonly actor: SessionLifecycleActor;
	readonly capability: "session.lookup";
	readonly requestKey: string;
	readonly target: Readonly<Record<string, unknown>>;
	readonly timeoutMs?: number;
}

export type SessionLifecycleRequest =
	| SessionLifecycleMutationRequest
	| SessionListRequest
	| SessionLifecycleLookupRequest;

export type SessionLifecycleMutationRequest =
	| SessionCreateRequest
	| SessionForkRequest
	| SessionResumeRequest
	| SessionReviseRequest
	| SessionCloseRequest
	| SessionDeleteRequest
	| SessionReconcileUncertainRequest;

export type SessionLifecycleCertainty = "terminal" | "retryable" | "cleanup_pending" | "uncertain";

export interface SessionLifecycleSessionResult {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly endpointGeneration?: number;
	readonly endpointIncarnation?: string;
	readonly reused?: boolean;
	readonly note?: string;
}

export type SessionLifecycleRevisionResult = Readonly<SdkRevisionResult>;

export interface SessionLifecycleListEntry {
	readonly sessionId: string;
	readonly live?: boolean;
	readonly endpointGeneration?: number;
	readonly endpointIncarnation?: string;
	readonly terminal?: boolean;
	readonly terminalUncertain?: boolean;
	readonly cwd?: string;
	readonly locator?: { readonly cwd: string; readonly worktreeRoot: string | null; readonly stateRoot: string };
	readonly role?: "master";
	readonly spawnedBy?: { readonly masterSessionId: string };
	readonly spawnRelation?: SpawnRelationV1;
}

export interface SessionLifecycleListResult {
	readonly indexSeq: number;
	readonly sessions: readonly SessionLifecycleListEntry[];
	readonly warnings: readonly string[];
	readonly savedSession?: SessionLifecycleSavedSession;
	readonly savedSessionOmission?: SessionListSavedSessionOmission;
}

export type SessionScopedListResult = SdkSearchResultV1;

export interface SessionCreateResult {
	readonly ok: true;
	readonly operation: "session.create";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionForkResult {
	readonly ok: true;
	readonly operation: "session.fork";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionResumeResult {
	readonly ok: true;
	readonly operation: "session.resume";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionReviseResult {
	readonly ok: true;
	readonly operation: "session.revise";
	readonly result: SessionLifecycleRevisionResult;
}
export interface SessionCloseResult {
	readonly ok: true;
	readonly operation: "session.close";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionDeleteResult {
	readonly ok: true;
	readonly operation: "session.delete";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionReconcileUncertainResult {
	readonly ok: true;
	readonly operation: "session.reconcile_uncertain";
	readonly result: SessionLifecycleSessionResult;
}
export interface SessionListSuccessResult {
	readonly ok: true;
	readonly operation: "session.list";
	readonly result: SessionLifecycleListResult | SessionScopedListResult;
}

export interface SessionLifecycleLookupIdentity {
	readonly operation: SessionLifecycleLookupOperation;
	readonly requestKey: string;
}

export type SessionLifecycleLookupStatus = "found" | "pending" | "not_found" | "conflict" | "uncertain" | "terminal";

export interface SessionLifecycleLookupSuccessResult {
	readonly ok: true;
	readonly operation: "session.lookup";
	readonly status: "found";
	readonly request: SessionLifecycleLookupIdentity;
	readonly result: SessionLifecycleSessionResult;
}

export interface SessionLifecycleLookupFailure {
	readonly ok: false;
	readonly operation: "session.lookup";
	readonly status: Exclude<SessionLifecycleLookupStatus, "found"> | "unavailable";
	readonly request: SessionLifecycleLookupIdentity;
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
}

export interface SessionLifecycleError {
	readonly code: string;
	readonly message: string;
	/** The process that holds the session, when a resume was refused under `enforce` (`live_session`). */
	readonly holder?: SessionOwnerHolderSummary;
	/** Error details including close operation metadata like whether the close was dispatched. */
	readonly details?: Record<string, unknown>;
}

export type SessionCreateFailure = {
	readonly ok: false;
	readonly operation: "session.create";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionForkFailure = {
	readonly ok: false;
	readonly operation: "session.fork";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionResumeFailure = {
	readonly ok: false;
	readonly operation: "session.resume";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionReviseFailure = {
	readonly ok: false;
	readonly operation: "session.revise";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionCloseFailure = {
	readonly ok: false;
	readonly operation: "session.close";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionDeleteFailure = {
	readonly ok: false;
	readonly operation: "session.delete";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionReconcileUncertainFailure = {
	readonly ok: false;
	readonly operation: "session.reconcile_uncertain";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
};
export type SessionListFailure = {
	readonly ok: false;
	readonly operation: "session.list";
	readonly certainty: SessionLifecycleCertainty;
	readonly error: SessionLifecycleError;
	readonly result?: SessionScopedListResult;
};

export type SessionCreateOutcome = SessionCreateResult | SessionCreateFailure;
export type SessionForkOutcome = SessionForkResult | SessionForkFailure;
export type SessionResumeOutcome = SessionResumeResult | SessionResumeFailure;
export type SessionReviseOutcome = SessionReviseResult | SessionReviseFailure;
export type SessionCloseOutcome = SessionCloseResult | SessionCloseFailure;
export type SessionDeleteOutcome = SessionDeleteResult | SessionDeleteFailure;
export type SessionReconcileUncertainOutcome = SessionReconcileUncertainResult | SessionReconcileUncertainFailure;
export type SessionListOutcome = SessionListSuccessResult | SessionListFailure;
export type SessionLifecycleLookupOutcome = SessionLifecycleLookupSuccessResult | SessionLifecycleLookupFailure;
export type SessionLifecycleResult =
	| SessionCreateOutcome
	| SessionForkOutcome
	| SessionResumeOutcome
	| SessionReviseOutcome
	| SessionCloseOutcome
	| SessionDeleteOutcome
	| SessionReconcileUncertainOutcome
	| SessionListOutcome
	| SessionLifecycleLookupOutcome;

/** Shared, side-effect-free validation for lifecycle mutation requests. */
export type SessionLifecycleMutationValidation =
	| {
			readonly ok: true;
			readonly operation: SessionLifecycleMutationOperation;
			readonly actor: SessionLifecycleActor;
			readonly requestKey: string;
			readonly target: Readonly<Record<string, unknown>>;
	  }
	| SessionCreateFailure
	| SessionForkFailure
	| SessionResumeFailure
	| SessionReviseFailure
	| SessionCloseFailure
	| SessionDeleteFailure
	| SessionReconcileUncertainFailure;

const RETRYABLE_BROKER_ERRORS = new Set([
	"busy",
	"unavailable",
	"broker_restarting",
	"readiness_timeout",
	"startup_admission_timeout",
]);

/** Lifecycle idempotency digests: sorted keys, omits undefined-valued keys, and stringifies non-record values (undefined becomes the string "undefined"). */
function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string" || typeof value === "boolean" || typeof value === "number")
		return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.filter(key => value[key] !== undefined)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(String(value));
}

/** Derives a stable Broker idempotency key without exposing caller identity to Broker inputs. */
export function deriveSessionLifecycleIdempotencyKey(
	actor: SessionLifecycleActor,
	requestKey: string,
	operation: SessionLifecycleOperation,
): string {
	const identity = {
		actorNamespace: actor.namespace,
		actorId: actor.id,
		requestKey,
		operation,
	};
	return createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex");
}

function operationOf(value: unknown): SessionLifecycleMutationOperation | "session.list" {
	if (
		value === "session.create" ||
		value === "session.fork" ||
		value === "session.resume" ||
		value === "session.revise" ||
		value === "session.close" ||
		value === "session.delete" ||
		value === "session.reconcile_uncertain" ||
		value === "session.list"
	)
		return value;
	return "session.list";
}

function failure<TOperation extends SessionLifecycleMutationOperation | "session.list">(
	operation: TOperation,
	certainty: SessionLifecycleCertainty,
	code: string,
	message: string,
	details?: Record<string, unknown>,
): {
	ok: false;
	operation: TOperation;
	certainty: SessionLifecycleCertainty;
	error: SessionLifecycleError;
} {
	return {
		ok: false,
		operation,
		certainty,
		error: { code, message, ...(details ? { details } : {}) },
	};
}

function validActor(actor: unknown): actor is SessionLifecycleActor {
	return (
		isRecord(actor) &&
		typeof actor.id === "string" &&
		actor.id.length > 0 &&
		typeof actor.namespace === "string" &&
		actor.namespace.length > 0
	);
}

function validRequestKey(requestKey: unknown): requestKey is string {
	return typeof requestKey === "string" && requestKey.length > 0;
}

function validTarget(target: unknown): target is Readonly<Record<string, unknown>> {
	return isRecord(target);
}

const REVISION_SELECTION_RESULT_FIELDS = new Set(["sessionId", "selected", "entryId", "leafEntryId", "status"]);
const REVISION_RESULT_FIELDS = new Set([
	"sessionId",
	"revised",
	"entryId",
	"replacementEntryId",
	"assistantEntryId",
	"status",
]);

function validSessionReviseTarget(target: Readonly<Record<string, unknown>>): boolean {
	return normalizeSdkRevisionInput(target) !== undefined;
}

function validSessionCloseTarget(target: Readonly<Record<string, unknown>>): boolean {
	if (target.ifIdle !== undefined && typeof target.ifIdle !== "boolean") return false;
	const hasGeneration = Object.hasOwn(target, "endpointGeneration");
	const hasIncarnation = Object.hasOwn(target, "endpointIncarnation");
	if (hasGeneration !== hasIncarnation) return false;
	if (!hasGeneration) return true;
	return (
		typeof target.endpointGeneration === "number" &&
		Number.isSafeInteger(target.endpointGeneration) &&
		target.endpointGeneration > 0 &&
		typeof target.endpointIncarnation === "string" &&
		/^[a-f0-9]{64}$/u.test(target.endpointIncarnation)
	);
}

export function validateSessionReconcileUncertainTarget(value: unknown): value is SessionReconcileUncertainTarget {
	if (!isRecord(value)) return false;
	const target = value;
	const bounded = (value: unknown, max: number): value is string =>
		typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
	return (
		bounded(target.sessionId, 256) &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(target.sessionId) &&
		bounded(target.cwd, 4096) &&
		path.isAbsolute(target.cwd) &&
		bounded(target.stateRoot, 4096) &&
		path.isAbsolute(target.stateRoot) &&
		path.resolve(target.stateRoot) === path.join(path.resolve(target.cwd), ".gjc", "state") &&
		typeof target.endpointGeneration === "number" &&
		Number.isSafeInteger(target.endpointGeneration) &&
		target.endpointGeneration > 0 &&
		typeof target.endpointMtimeMs === "number" &&
		Number.isFinite(target.endpointMtimeMs) &&
		target.endpointMtimeMs > 0 &&
		bounded(target.processIncarnation, 256) &&
		bounded(target.hostIncarnation, 256) &&
		bounded(target.lifecycleRequestId, 128) &&
		/^[A-Za-z0-9._-]+$/u.test(target.lifecycleRequestId) &&
		bounded(target.remoteCreateKey, 256)
	);
}

/** Validates lifecycle authority and shape without contacting the Broker. */
export function validateSessionLifecycleMutationRequest(request: unknown): SessionLifecycleMutationValidation {
	const record = isRecord(request) ? request : {};
	const operation = operationOf(record.operation);
	if (operation === "session.list")
		return failure("session.create", "terminal", "invalid_request", "lifecycle mutation operation is required");
	if (!validActor(record.actor))
		return failure(operation, "terminal", "unauthorized", "authenticated actor is required");
	if (!validRequestKey(record.requestKey))
		return failure(operation, "terminal", "invalid_request", "requestKey is required");
	if (record.capability !== operation)
		return failure(operation, "terminal", "capability_denied", `capability does not authorize ${operation}`);
	if (operation === "session.revise") {
		const validIdentity = (value: string): boolean =>
			value.trim().length > 0 && value.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(value);
		if (!validIdentity(record.actor.id) || !validIdentity(record.actor.namespace))
			return failure(operation, "terminal", "unauthorized", "authenticated actor is required");
		if (!validIdentity(record.requestKey))
			return failure(operation, "terminal", "invalid_request", "requestKey must be nonempty well-formed text");
	}
	if (!validTarget(record.target))
		return failure(operation, "terminal", "invalid_request", "target must be an object");
	if (
		record.target.sourceEntryId !== undefined &&
		(operation !== "session.fork" ||
			(record.target.sourceEntryId !== null &&
				(typeof record.target.sourceEntryId !== "string" ||
					record.target.sourceEntryId.length === 0 ||
					record.target.sourceEntryId.length > 128 ||
					/[\u0000-\u001f\u007f]/u.test(record.target.sourceEntryId))))
	)
		return failure(operation, "terminal", "invalid_input", "sourceEntryId must be a fork entry ID or null");
	if (operation === "session.revise" && !validSessionReviseTarget(record.target))
		return failure(
			operation,
			"terminal",
			"invalid_input",
			"session.revise requires safe session and entry IDs and nonempty well-formed body of at most 65536 characters",
		);
	if (operation === "session.close" && !validSessionCloseTarget(record.target))
		return failure(operation, "terminal", "invalid_input", "session.close endpoint authority is invalid");
	if (operation === "session.reconcile_uncertain" && !validateSessionReconcileUncertainTarget(record.target))
		return failure(
			operation,
			"terminal",
			"invalid_request",
			"session.reconcile_uncertain target must carry complete identity-bound retirement proof",
		);
	return {
		ok: true,
		operation,
		actor: record.actor,
		requestKey: record.requestKey,
		target: record.target,
	};
}

function certaintyForBrokerCode(code: string): SessionLifecycleCertainty {
	if (code === "terminal_uncertain" || code === "legacy_lifecycle_ambiguous") return "uncertain";
	if (code === "cleanup_pending") return "cleanup_pending";
	if (RETRYABLE_BROKER_ERRORS.has(code)) return "retryable";
	return "terminal";
}

function credentialFreeRecord(value: Record<string, unknown>): Record<string, unknown> {
	const output: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(value)) {
		if (key === "endpoint" || key === "token" || key === "url") continue;
		if (isRecord(nested)) output[key] = credentialFreeRecord(nested);
		else if (Array.isArray(nested))
			output[key] = nested.map(item => (isRecord(item) ? credentialFreeRecord(item) : item));
		else output[key] = nested;
	}
	return output;
}

function sessionEndpointProjection(value: Record<string, unknown>): {
	endpointGeneration?: number;
	endpointIncarnation?: string;
} {
	const endpointGeneration = value.endpointGeneration;
	const endpointIncarnation = value.endpointIncarnation;
	if (
		typeof endpointGeneration !== "number" ||
		!Number.isSafeInteger(endpointGeneration) ||
		endpointGeneration <= 0 ||
		typeof endpointIncarnation !== "string" ||
		!/^[a-f0-9]{64}$/u.test(endpointIncarnation)
	)
		return {};
	return { endpointGeneration, endpointIncarnation };
}

function sessionResult(value: unknown, expectedSessionId?: string): SessionLifecycleSessionResult | undefined {
	if (!isRecord(value)) return undefined;
	const record = credentialFreeRecord(value);
	const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
	if (!sessionId || (expectedSessionId !== undefined && sessionId !== expectedSessionId)) return undefined;
	const result: {
		sessionId: string;
		cwd?: string;
		endpointGeneration?: number;
		endpointIncarnation?: string;
		reused?: boolean;
		note?: string;
	} = { sessionId, ...sessionEndpointProjection(record) };
	if (typeof record.cwd === "string") result.cwd = record.cwd;
	if (typeof record.reused === "boolean") result.reused = record.reused;
	if (typeof record.note === "string") result.note = record.note;
	return result;
}

function reconcileUncertainResult(
	value: unknown,
	target: SessionReconcileUncertainTarget,
): SessionLifecycleSessionResult | undefined {
	if (!isRecord(value)) return undefined;
	if (
		value.sessionId !== target.sessionId ||
		value.retired !== true ||
		value.ledgerState !== "terminal_error" ||
		value.indexType !== "session_closed" ||
		value.stateRoot !== target.stateRoot ||
		value.endpointGeneration !== target.endpointGeneration ||
		value.endpointMtimeMs !== target.endpointMtimeMs ||
		value.processIncarnation !== target.processIncarnation ||
		value.hostIncarnation !== target.hostIncarnation ||
		value.lifecycleRequestId !== target.lifecycleRequestId ||
		value.remoteCreateKey !== target.remoteCreateKey
	)
		return undefined;
	return { sessionId: target.sessionId, endpointGeneration: target.endpointGeneration };
}

function revisionErrorCode(code: string, target: Readonly<Record<string, unknown>>): string {
	return /^[a-z][a-z0-9_]{0,63}$/u.test(code) && !(typeof target.body === "string" && code.includes(target.body))
		? code
		: "broker_error";
}

function revisionResult(
	value: unknown,
	target: Readonly<Record<string, unknown>>,
): SessionLifecycleRevisionResult | undefined {
	if (target.action === "select") {
		if (
			!isRecord(value) ||
			Object.keys(value).some(key => !REVISION_SELECTION_RESULT_FIELDS.has(key)) ||
			value.sessionId !== target.sessionId ||
			value.entryId !== target.entryId ||
			!validRevisionEntryId(value.sessionId) ||
			!validRevisionEntryId(value.entryId) ||
			!validRevisionEntryId(value.leafEntryId) ||
			value.leafEntryId === value.entryId ||
			value.selected !== true ||
			value.status !== "selected"
		)
			return undefined;
		return {
			sessionId: value.sessionId,
			entryId: value.entryId,
			leafEntryId: value.leafEntryId,
			selected: true,
			status: "selected",
		};
	}
	if (
		!isRecord(value) ||
		Object.keys(value).some(key => !REVISION_RESULT_FIELDS.has(key)) ||
		typeof value.sessionId !== "string" ||
		value.sessionId !== target.sessionId ||
		!validRevisionEntryId(value.entryId) ||
		value.entryId !== target.entryId ||
		value.revised !== true ||
		value.status !== "completed" ||
		!validRevisionEntryId(value.replacementEntryId) ||
		!validRevisionEntryId(value.assistantEntryId) ||
		value.replacementEntryId === value.entryId ||
		value.assistantEntryId === value.entryId ||
		value.replacementEntryId === value.assistantEntryId
	)
		return undefined;
	return {
		sessionId: value.sessionId,
		revised: true,
		entryId: value.entryId,
		replacementEntryId: value.replacementEntryId,
		assistantEntryId: value.assistantEntryId,
		status: "completed",
	};
}

function savedSessionTranscriptIdentity(value: unknown): SessionLifecycleSavedSessionIdentity | undefined {
	if (!isRecord(value)) return undefined;
	const { dev, ino, nlink, size, mtimeMs, mtimeNs, ctimeNs, sha256 } = value;
	if (
		typeof dev !== "string" ||
		!/^\d+$/.test(dev) ||
		typeof ino !== "string" ||
		!/^\d+$/.test(ino) ||
		typeof nlink !== "string" ||
		!/^\d+$/.test(nlink) ||
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		size < 0 ||
		typeof mtimeMs !== "number" ||
		!Number.isFinite(mtimeMs) ||
		mtimeMs < 0 ||
		typeof mtimeNs !== "string" ||
		!/^\d+$/.test(mtimeNs) ||
		typeof ctimeNs !== "string" ||
		!/^\d+$/.test(ctimeNs) ||
		typeof sha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(sha256)
	)
		return undefined;
	return { dev, ino, nlink, size, mtimeMs, mtimeNs, ctimeNs, sha256 };
}

function savedSessionFromResult(value: unknown): SessionLifecycleSavedSession | undefined {
	if (!isRecord(value)) return undefined;
	const identity = savedSessionTranscriptIdentity(value.identity);
	if (
		typeof value.id !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.id) ||
		typeof value.path !== "string" ||
		value.path.length === 0 ||
		!identity
	)
		return undefined;
	if (!Object.hasOwn(value, "recap")) return { id: value.id, path: value.path, identity };
	const recap = sessionListSavedSessionRecap(value.recap);
	if (!recap) return undefined;
	return { id: value.id, path: value.path, identity, recap };
}

const savedSessionOmissionFields = new Set([
	"sessionId",
	"reason",
	"detailCode",
	"candidateCount",
	"missingIdentityFields",
]);
const savedSessionOmissionDetailCodes = new Set<string>(SESSION_LIST_SAVED_SESSION_OMISSION_DETAIL_CODES);
const savedSessionScopeDetailCodes = new Set([
	"cwd_missing",
	"cwd_not_directory",
	"identity_unavailable",
	"network_unsupported",
	"sessions_root_unavailable",
	"binding_conflict",
	"binding_invalid",
	"migration_busy",
	"atomic_unavailable",
	"invalid_request",
	"permission_denied",
	"durability_failed",
	"durability_not_provable",
	"capacity_exceeded",
]);
const savedSessionScanDetailCodes = new Set(["scan_failed", "unsafe_root", "invalid_candidate"]);
const savedSessionCandidateDetailCodes = new Set([
	"invalid_header",
	"unreadable_candidate",
	"source_changed",
	"cwd_not_found",
	"cwd_not_directory",
	"cwd_not_utf8",
	"cwd_network_unsupported",
	"cwd_identity_unavailable",
	"permission_denied",
	"cwd_io_error",
]);

function isSafeSavedSessionOmissionDetailCode(value: unknown): value is SessionListSavedSessionOmissionDetailCode {
	return typeof value === "string" && savedSessionOmissionDetailCodes.has(value);
}

function savedSessionOmissionDetailMatchesReason(
	reason: SessionListSavedSessionOmission["reason"],
	detailCode: SessionListSavedSessionOmissionDetailCode,
): boolean {
	if (reason === "scope_unavailable") return savedSessionScopeDetailCodes.has(detailCode);
	if (reason === "candidate_scan_failed") return savedSessionScanDetailCodes.has(detailCode);
	if (reason === "candidate_invalid") return savedSessionCandidateDetailCodes.has(detailCode);
	return false;
}

function savedSessionOmissionFromResult(value: unknown): SessionListSavedSessionOmission | undefined {
	if (!isRecord(value)) return undefined;
	if (Object.keys(value).some(field => !savedSessionOmissionFields.has(field))) return undefined;
	if (
		typeof value.sessionId !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.sessionId) ||
		(value.reason !== "scope_unavailable" &&
			value.reason !== "candidate_scan_failed" &&
			value.reason !== "candidate_not_found" &&
			value.reason !== "candidate_ambiguous" &&
			value.reason !== "candidate_invalid" &&
			value.reason !== "identity_incomplete")
	)
		return undefined;
	if (
		value.detailCode !== undefined &&
		(!isSafeSavedSessionOmissionDetailCode(value.detailCode) ||
			!savedSessionOmissionDetailMatchesReason(value.reason, value.detailCode))
	)
		return undefined;
	if (
		value.candidateCount !== undefined &&
		(value.reason !== "candidate_ambiguous" ||
			typeof value.candidateCount !== "number" ||
			!Number.isSafeInteger(value.candidateCount) ||
			value.candidateCount < 2)
	)
		return undefined;
	let missingIdentityFields: ("nlink" | "ctimeNs")[] | undefined;
	if (value.missingIdentityFields !== undefined) {
		if (
			value.reason !== "identity_incomplete" ||
			!Array.isArray(value.missingIdentityFields) ||
			value.missingIdentityFields.length === 0 ||
			value.missingIdentityFields.some(field => field !== "nlink" && field !== "ctimeNs") ||
			new Set(value.missingIdentityFields).size !== value.missingIdentityFields.length
		)
			return undefined;
		missingIdentityFields = value.missingIdentityFields as ("nlink" | "ctimeNs")[];
	}
	if (value.reason === "candidate_ambiguous" && value.candidateCount === undefined) return undefined;
	if (value.reason === "identity_incomplete" && missingIdentityFields === undefined) return undefined;
	return {
		sessionId: value.sessionId,
		reason: value.reason,
		...(value.detailCode === undefined ? {} : { detailCode: value.detailCode }),
		...(value.candidateCount === undefined ? {} : { candidateCount: value.candidateCount }),
		...(missingIdentityFields === undefined ? {} : { missingIdentityFields }),
	};
}

function listResult(value: unknown): SessionLifecycleListResult | undefined {
	if (!isRecord(value) || !Array.isArray(value.sessions)) return undefined;
	const indexSeq = value.indexSeq;
	if (
		typeof indexSeq !== "number" ||
		!Number.isSafeInteger(indexSeq) ||
		indexSeq < 0 ||
		!Array.isArray(value.warnings)
	)
		return undefined;
	const sessions: SessionLifecycleListEntry[] = [];
	for (const entry of value.sessions) {
		if (!isRecord(entry) || typeof entry.sessionId !== "string") return undefined;
		const item: {
			sessionId: string;
			live?: boolean;
			endpointGeneration?: number;
			endpointIncarnation?: string;
			terminal?: boolean;
			terminalUncertain?: boolean;
			cwd?: string;
			locator?: { cwd: string; worktreeRoot: string | null; stateRoot: string };
			role?: "master";
			spawnedBy?: { masterSessionId: string };
			spawnRelation?: SpawnRelationV1;
		} = { sessionId: entry.sessionId, ...sessionEndpointProjection(entry), ...sessionOwnershipV1(entry) };
		if (typeof entry.live === "boolean") item.live = entry.live;
		if (typeof entry.terminal === "boolean") item.terminal = entry.terminal;
		if (typeof entry.terminalUncertain === "boolean") item.terminalUncertain = entry.terminalUncertain;
		if (isRecord(entry.locator) && typeof entry.locator.cwd === "string") item.cwd = entry.locator.cwd;
		if (
			isRecord(entry.locator) &&
			typeof entry.locator.cwd === "string" &&
			(entry.locator.worktreeRoot === null || typeof entry.locator.worktreeRoot === "string") &&
			typeof entry.locator.stateRoot === "string"
		)
			item.locator = {
				cwd: entry.locator.cwd,
				worktreeRoot: entry.locator.worktreeRoot,
				stateRoot: entry.locator.stateRoot,
			};
		sessions.push(item);
	}
	const warnings: string[] = [];
	for (const warning of value.warnings) {
		if (typeof warning !== "string") return undefined;
		warnings.push(warning);
	}
	const savedSessionPresent = Object.hasOwn(value, "savedSession");
	const savedSession = savedSessionPresent ? savedSessionFromResult(value.savedSession) : undefined;
	const savedSessionOmissionPresent = Object.hasOwn(value, "savedSessionOmission");
	const savedSessionOmission = savedSessionOmissionPresent
		? savedSessionOmissionFromResult(value.savedSessionOmission)
		: undefined;
	if (savedSessionPresent && (!savedSession || savedSessionOmissionPresent)) return undefined;
	if (savedSessionOmissionPresent && !savedSessionOmission) return undefined;
	return {
		indexSeq,
		sessions,
		warnings,
		...(savedSession ? { savedSession } : {}),
		...(savedSessionOmission ? { savedSessionOmission } : {}),
	};
}

function scopedPage(value: unknown): { scope: SdkSearchResultV1["scope"]; observedAt: string } | undefined {
	if (!isRecord(value)) return undefined;
	const scope = resolvedScopeV1(value.scope);
	return scope && typeof value.observedAt === "string" ? { scope, observedAt: value.observedAt } : undefined;
}

function scopedSearchRows(sessions: readonly SessionLifecycleListEntry[]): SdkSearchRowV1[] | undefined {
	const rows: SdkSearchRowV1[] = [];
	for (const session of sessions) {
		const locator = session.locator;
		if (
			locator === undefined ||
			typeof locator.cwd !== "string" ||
			(locator.worktreeRoot !== null && typeof locator.worktreeRoot !== "string") ||
			typeof locator.stateRoot !== "string"
		)
			return undefined;
		rows.push(
			searchRowV1({
				sessionId: session.sessionId,
				locator: { cwd: locator.cwd, worktreeRoot: locator.worktreeRoot, stateRoot: locator.stateRoot },
				live: session.live === true,
				...(session.endpointGeneration === undefined ? {} : { endpointGeneration: session.endpointGeneration }),
				...(session.role === undefined ? {} : { role: session.role }),
				...(session.spawnedBy === undefined ? {} : { spawnedBy: session.spawnedBy }),
				...(session.spawnRelation === undefined ? {} : { spawnRelation: session.spawnRelation }),
			}),
		);
	}
	return rows;
}
type LifecycleListPage = {
	readonly result: SessionLifecycleListResult;
	readonly sessions: readonly SessionLifecycleListEntry[];
	readonly continuationCursor?: unknown;
	readonly scope?: SdkSearchResultV1["scope"];
	readonly observedAt?: string;
};

function brokerError(value: unknown): { code: string; message: string; details?: Record<string, unknown> } | undefined {
	if (!isRecord(value) || value.ok !== false || !isRecord(value.error)) return undefined;
	if (typeof value.error.code !== "string" || typeof value.error.message !== "string") return undefined;
	return {
		code: value.error.code,
		message: value.error.message,
		...(isRecord(value.error.details) ? { details: value.error.details } : {}),
	};
}

class BrokerSessionListResponseError extends Error {
	readonly #brokerError: { readonly code: string; readonly message: string };

	constructor(error: { readonly code: string; readonly message: string }) {
		super(error.message);
		this.name = "BrokerSessionListResponseError";
		this.#brokerError = error;
	}

	get brokerError(): { readonly code: string; readonly message: string } {
		return this.#brokerError;
	}
}

function brokerErrorFromThrown(
	value: unknown,
): { code: string; message: string; requestSent?: boolean; details?: Record<string, unknown> } | undefined {
	if (!isRecord(value)) return undefined;
	const details = isRecord(value.details) ? value.details : undefined;
	const code =
		typeof details?.code === "string" ? details.code : typeof value.code === "string" ? value.code : undefined;
	if (!code) return undefined;
	const message =
		typeof details?.message === "string"
			? details.message
			: typeof value.message === "string"
				? value.message
				: "lifecycle broker request failed";
	const requestSent =
		typeof details?.requestSent === "boolean"
			? details.requestSent
			: typeof value.requestSent === "boolean"
				? value.requestSent
				: undefined;
	// A thrown SdkClientError carries the whole broker error as `details`; the broker's own
	// details (e.g. `closeDispatched`) sit one level down.
	const brokerDetails = isRecord(details?.details) ? details.details : undefined;
	return {
		code,
		message,
		...(requestSent === undefined ? {} : { requestSent }),
		...(brokerDetails ? { details: brokerDetails } : {}),
	};
}

/** The holder a broker refusal names, from a response or a thrown client error, checked field by field. */
function brokerErrorHolder(value: unknown): SessionOwnerHolderSummary | undefined {
	if (!isRecord(value)) return undefined;
	const error = isRecord(value.error) ? value.error : isRecord(value.details) ? value.details : undefined;
	return sessionOwnerHolderSummary(error?.holder);
}

function withHolder<T extends { readonly error: SessionLifecycleError }>(
	outcome: T,
	holder: SessionOwnerHolderSummary | undefined,
): T {
	return holder ? { ...outcome, error: { ...outcome.error, holder } } : outcome;
}

function unavailableScopedList(scope: SdkSearchResultV1["scope"]): SessionListFailure {
	return {
		ok: false,
		operation: "session.list",
		certainty: "retryable",
		error: { code: "unavailable", message: "broker search is unavailable" },
		result: {
			version: 1,
			scope,
			status: "unavailable",
			observedAt: new Date().toISOString(),
			rows: [],
			warnings: [],
			error: { code: "unavailable", message: "broker search is unavailable" },
		},
	};
}

const TRANSPORT_ERROR_CODES = new Set([
	"timeout",
	"connection_closed",
	"reconnect_exhausted",
	"uncertain_after_send",
	"unavailable",
	"protocol_error",
]);

function isTransportErrorCode(code: string): boolean {
	return TRANSPORT_ERROR_CODES.has(code) || isTypedConnectionFailureCode(code);
}

function certaintyForThrownError(error: {
	readonly code: string;
	readonly requestSent?: boolean;
}): SessionLifecycleCertainty {
	if (error.code === "uncertain_after_send") return "uncertain";
	if (error.code === "protocol_error") return error.requestSent === false ? "retryable" : "uncertain";
	if (!isTransportErrorCode(error.code)) return certaintyForBrokerCode(error.code);
	if (error.requestSent === false) return "retryable";
	if (error.requestSent === true || error.code === "connection_closed") return "uncertain";
	return "retryable";
}

function lookupStatusForError(code: string): {
	status: Exclude<SessionLifecycleLookupStatus, "found"> | "unavailable";
	certainty: SessionLifecycleCertainty;
} {
	if (code === "not_found") return { status: "not_found", certainty: "uncertain" };
	if (code === "idempotency_conflict") return { status: "conflict", certainty: "uncertain" };
	if (code === "lifecycle_pending") return { status: "pending", certainty: "uncertain" };
	if (code === "terminal_uncertain") return { status: "uncertain", certainty: "uncertain" };
	return { status: "terminal", certainty: certaintyForBrokerCode(code) };
}

function lookupFailure(
	request: SessionLifecycleLookupIdentity,
	status: Exclude<SessionLifecycleLookupStatus, "found"> | "unavailable",
	certainty: SessionLifecycleCertainty,
	error: SessionLifecycleError,
): SessionLifecycleLookupFailure {
	return { ok: false, operation: "session.lookup", status, request, certainty, error };
}

function brokerSuccess(value: unknown): unknown | undefined {
	if (!isRecord(value) || value.ok !== true) return undefined;
	return value.result;
}

export class SessionLifecycleService {
	readonly #client: SessionLifecycleClient;

	constructor(client: SessionLifecycleClient) {
		this.#client = client;
	}

	async lookup(request: SessionLifecycleLookupRequest): Promise<SessionLifecycleLookupOutcome> {
		const operation = request.operation;
		const requestKey = typeof request.requestKey === "string" ? request.requestKey : "";
		const identity: SessionLifecycleLookupIdentity = { operation, requestKey };
		if (!validActor(request.actor))
			return lookupFailure(identity, "terminal", "terminal", {
				code: "unauthorized",
				message: "authenticated actor is required",
			});
		if (request.capability !== "session.lookup")
			return lookupFailure(identity, "terminal", "terminal", {
				code: "capability_denied",
				message: "capability does not authorize session.lookup",
			});
		if (!validRequestKey(request.requestKey))
			return lookupFailure(identity, "terminal", "terminal", {
				code: "invalid_request",
				message: "requestKey is required",
			});
		if (!validTarget(request.target))
			return lookupFailure(identity, "terminal", "terminal", {
				code: "invalid_request",
				message: "target must be an object",
			});

		const validation = validateSessionLifecycleMutationRequest({
			operation,
			actor: request.actor,
			capability: operation,
			requestKey: request.requestKey,
			target: request.target,
		});
		if (!validation.ok) return lookupFailure(identity, "terminal", validation.certainty, validation.error);

		let response: unknown;
		try {
			response = await this.#client.global(
				"session.lookup",
				{ operation, target: { ...validation.target } },
				{
					idempotencyKey: deriveSessionLifecycleIdempotencyKey(request.actor, request.requestKey, operation),
					...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				},
			);
		} catch (thrown) {
			const error = brokerError(thrown) ?? brokerErrorFromThrown(thrown);
			if (error) {
				const mapped = lookupStatusForError(error.code);
				const transport = isTransportErrorCode(error.code);
				return lookupFailure(
					identity,
					transport ? "unavailable" : mapped.status,
					transport ? certaintyForThrownError(error) : mapped.certainty,
					{
						code: error.code,
						message: error.message,
					},
				);
			}
			return lookupFailure(identity, "unavailable", "retryable", {
				code: "unavailable",
				message: "lifecycle broker request was unavailable",
			});
		}

		const error = brokerError(response);
		if (error) {
			const mapped = lookupStatusForError(error.code);
			return lookupFailure(identity, mapped.status, mapped.certainty, error);
		}
		if (!isRecord(response) || response.ok !== true)
			return lookupFailure(identity, "uncertain", "uncertain", {
				code: "malformed_response",
				message: "lifecycle broker returned a malformed lookup result",
			});
		const result = sessionResult(brokerSuccess(response));
		if (!result)
			return lookupFailure(identity, "uncertain", "uncertain", {
				code: "malformed_response",
				message: "lifecycle broker returned a malformed session result",
			});
		return { ok: true, operation: "session.lookup", status: "found", request: identity, result };
	}

	async scopedList(scope: ScopeRequestV1, limit?: number, cursor?: string): Promise<SessionListOutcome> {
		return await this.#list(
			{
				actor: { id: "gjc-sdk-search-cli", namespace: "sdk:search-cli" },
				capability: "session.list",
				target: {
					scope,
					...(limit === undefined ? {} : { limit }),
					...(cursor === undefined ? {} : { cursor }),
				},
			},
			true,
		);
	}

	async #singleScopedList(
		request: Omit<SessionListRequest, "operation">,
		target: Readonly<Record<string, unknown>>,
		locallyResolvedScope: SdkSearchResultV1["scope"],
	): Promise<SessionListOutcome> {
		let response: unknown;
		try {
			response = await this.#client.global(
				"session.list",
				{ ...target },
				{
					...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				},
			);
		} catch (thrown) {
			const error = brokerError(thrown) ?? brokerErrorFromThrown(thrown);
			if (!error || error.code === "unavailable") return unavailableScopedList(locallyResolvedScope);
			return failure("session.list", certaintyForThrownError(error), error.code, error.message);
		}
		const error = brokerError(response);
		if (error) {
			if (error.code === "unavailable") return unavailableScopedList(locallyResolvedScope);
			return failure("session.list", certaintyForBrokerCode(error.code), error.code, error.message);
		}
		if (!isRecord(response) || response.ok !== true)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed scoped list result",
			);
		const page = sessionListPageFromResponse(response);
		const result = page === undefined ? undefined : listResult(page);
		const pageScope = page === undefined ? undefined : scopedPage(page);
		if (page === undefined || !result || !pageScope)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed scoped list result",
			);
		if (result.savedSession !== undefined || result.savedSessionOmission !== undefined)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker attached an exact saved session to a scoped list result",
			);
		if (JSON.stringify(pageScope.scope) !== JSON.stringify(locallyResolvedScope))
			return failure(
				"session.list",
				"uncertain",
				"scope_observation_drift",
				"lifecycle broker scope does not match the locally resolved request scope",
			);
		const continuationCursor = page.continuationCursor;
		if (
			continuationCursor !== undefined &&
			(typeof continuationCursor !== "string" || continuationCursor.length === 0)
		)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed scoped list result",
			);
		const rows = scopedSearchRows(result.sessions);
		if (!rows)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed scoped list result",
			);
		return {
			ok: true,
			operation: "session.list",
			result: {
				version: 1,
				scope: pageScope.scope,
				status:
					pageScope.scope.resolution === "not-in-git-worktree"
						? "not-in-git-worktree"
						: rows.length === 0
							? "empty"
							: "populated",
				observedAt: pageScope.observedAt,
				indexSeq: result.indexSeq,
				rows,
				...(continuationCursor === undefined ? {} : { cursor: continuationCursor }),
				warnings: result.warnings,
			},
		};
	}

	async execute(
		request: SessionLifecycleMutationRequest,
		idempotencyKeyOverride?: string,
	): Promise<
		| SessionCreateOutcome
		| SessionForkOutcome
		| SessionResumeOutcome
		| SessionReviseOutcome
		| SessionCloseOutcome
		| SessionDeleteOutcome
		| SessionReconcileUncertainOutcome
	> {
		const validation = validateSessionLifecycleMutationRequest(request);
		if (!validation.ok) return validation;
		const { operation, actor, requestKey, target } = validation;
		const normalizedTarget =
			operation === "session.revise"
				? { ...normalizeSdkRevisionInput(target) }
				: operation === "session.reconcile_uncertain"
					? {
							...target,
							cwd: path.resolve((target as unknown as SessionReconcileUncertainTarget).cwd),
							stateRoot: path.join(
								path.resolve((target as unknown as SessionReconcileUncertainTarget).cwd),
								".gjc",
								"state",
							),
						}
					: target;
		const scopedKey = deriveSessionLifecycleIdempotencyKey(actor, requestKey, operation);
		if (
			operation === "session.revise" &&
			idempotencyKeyOverride !== undefined &&
			idempotencyKeyOverride !== scopedKey
		)
			return failure(operation, "terminal", "invalid_input", "session.revise requires the actor-scoped request key");
		const idempotencyKey = idempotencyKeyOverride ?? scopedKey;
		let response: unknown;
		try {
			response = await this.#client.global(
				operation,
				{ ...normalizedTarget },
				{
					idempotencyKey,
					...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				},
			);
		} catch (thrown) {
			const error = brokerError(thrown) ?? brokerErrorFromThrown(thrown);
			return error
				? withHolder(
						failure(
							operation,
							certaintyForThrownError(error),
							operation === "session.revise" ? revisionErrorCode(error.code, normalizedTarget) : error.code,
							operation === "session.revise" ? "lifecycle broker revision request failed" : error.message,
							error.details,
						),
						brokerErrorHolder(thrown),
					)
				: failure(operation, "retryable", "unavailable", "lifecycle broker request was unavailable");
		}

		const error = brokerError(response);
		if (error)
			return withHolder(
				failure(
					operation,
					certaintyForBrokerCode(error.code),
					operation === "session.revise" ? revisionErrorCode(error.code, normalizedTarget) : error.code,
					operation === "session.revise" ? "lifecycle broker revision request failed" : error.message,
					error.details,
				),
				brokerErrorHolder(response),
			);
		if (operation === "session.revise") {
			const parsed = revisionResult(brokerSuccess(response), normalizedTarget);
			return parsed
				? { ok: true, operation, result: parsed }
				: failure(
						operation,
						"uncertain",
						"malformed_response",
						"lifecycle broker returned a malformed revision result",
					);
		}
		if (!isRecord(response) || response.ok !== true)
			return failure(operation, "uncertain", "malformed_response", "lifecycle broker returned a malformed response");
		const expectedSessionId =
			operation === "session.resume" ||
			operation === "session.close" ||
			operation === "session.delete" ||
			operation === "session.reconcile_uncertain"
				? typeof normalizedTarget.sessionId === "string"
					? normalizedTarget.sessionId
					: undefined
				: undefined;
		const parsed =
			operation === "session.reconcile_uncertain"
				? reconcileUncertainResult(
						brokerSuccess(response),
						normalizedTarget as unknown as SessionReconcileUncertainTarget,
					)
				: sessionResult(brokerSuccess(response), expectedSessionId);
		if (!parsed)
			return failure(
				operation,
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed session result",
			);
		return { ok: true, operation, result: parsed } as
			| SessionCreateOutcome
			| SessionForkOutcome
			| SessionResumeOutcome
			| SessionReviseOutcome
			| SessionCloseOutcome
			| SessionDeleteOutcome
			| SessionReconcileUncertainOutcome;
	}

	async executeWithIdempotencyKey(
		request: SessionLifecycleMutationRequest,
		idempotencyKey: string,
	): Promise<
		| SessionCreateOutcome
		| SessionForkOutcome
		| SessionResumeOutcome
		| SessionReviseOutcome
		| SessionCloseOutcome
		| SessionDeleteOutcome
		| SessionReconcileUncertainOutcome
	> {
		return this.execute(request, idempotencyKey);
	}

	async create(request: Omit<SessionCreateRequest, "operation">): Promise<SessionCreateOutcome> {
		return (await this.execute({ ...request, operation: "session.create" })) as SessionCreateOutcome;
	}

	async fork(request: Omit<SessionForkRequest, "operation">): Promise<SessionForkOutcome> {
		return (await this.execute({ ...request, operation: "session.fork" })) as SessionForkOutcome;
	}

	async resume(request: Omit<SessionResumeRequest, "operation">): Promise<SessionResumeOutcome> {
		return (await this.execute({ ...request, operation: "session.resume" })) as SessionResumeOutcome;
	}

	async revise(request: Omit<SessionReviseRequest, "operation">): Promise<SessionReviseOutcome> {
		return (await this.execute({ ...request, operation: "session.revise" })) as SessionReviseOutcome;
	}

	async close(request: Omit<SessionCloseRequest, "operation">): Promise<SessionCloseOutcome> {
		return (await this.execute({ ...request, operation: "session.close" })) as SessionCloseOutcome;
	}

	async delete(request: Omit<SessionDeleteRequest, "operation">): Promise<SessionDeleteOutcome> {
		return (await this.execute({ ...request, operation: "session.delete" })) as SessionDeleteOutcome;
	}

	async reconcileUncertain(
		request: Omit<SessionReconcileUncertainRequest, "operation">,
	): Promise<SessionReconcileUncertainOutcome> {
		return (await this.execute({
			...request,
			operation: "session.reconcile_uncertain",
		})) as SessionReconcileUncertainOutcome;
	}

	async list(request: Omit<SessionListRequest, "operation">): Promise<SessionListOutcome> {
		return await this.#list(request, false);
	}
	async #list(request: Omit<SessionListRequest, "operation">, singleScopedPage: boolean): Promise<SessionListOutcome> {
		if (!validActor((request as { actor?: unknown }).actor))
			return failure("session.list", "terminal", "unauthorized", "authenticated actor is required");
		if ((request as { capability?: unknown }).capability !== "session.list")
			return failure("session.list", "terminal", "capability_denied", "capability does not authorize session.list");
		const target = request.target ?? {};
		if (!validTarget(target))
			return failure("session.list", "terminal", "invalid_request", "target must be an object");
		const scopeRequest = target.scope === undefined ? undefined : scopeRequestV1(target.scope);
		if (target.scope !== undefined && !scopeRequest)
			return failure("session.list", "terminal", "invalid_request", "scope must be a valid ScopeRequestV1");
		if (target.cwd !== undefined && (typeof target.cwd !== "string" || target.cwd.length === 0))
			return failure("session.list", "terminal", "invalid_request", "cwd must be a non-empty string");
		if (target.cursor !== undefined && (typeof target.cursor !== "string" || target.cursor.length === 0))
			return failure("session.list", "terminal", "invalid_request", "cursor must be a non-empty opaque string");
		if (
			target.resolveSessionId !== undefined &&
			(typeof target.resolveSessionId !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(target.resolveSessionId))
		)
			return failure(
				"session.list",
				"terminal",
				"invalid_request",
				"resolveSessionId must be a canonical safe identifier",
			);
		if (scopeRequest !== undefined && (target.cwd !== undefined || target.resolveSessionId !== undefined))
			return failure(
				"session.list",
				"terminal",
				"invalid_request",
				"cwd and resolveSessionId cannot be combined with a scoped session.list target",
			);
		if (target.cursor !== undefined && target.resolveSessionId !== undefined)
			return failure(
				"session.list",
				"terminal",
				"invalid_request",
				"cursor cannot be combined with resolveSessionId",
			);
		let locallyResolvedScope: SdkSearchResultV1["scope"] | undefined;
		if (scopeRequest !== undefined) {
			try {
				locallyResolvedScope = await resolveScopeRequest(scopeRequest);
			} catch (cause) {
				return failure(
					"session.list",
					"terminal",
					"invalid_request",
					cause instanceof Error ? cause.message : "scope could not be resolved",
				);
			}
		}
		if (singleScopedPage && locallyResolvedScope !== undefined)
			return await this.#singleScopedList(request, target, locallyResolvedScope);
		let pages: readonly SessionListTraversalPage<unknown, LifecycleListPage>[];
		try {
			pages = await traverseSessionList<Record<string, unknown>, unknown, LifecycleListPage>(
				{ ...target },
				async input =>
					await this.#client.global("session.list", input, {
						...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
					}),
				response => {
					const error = brokerError(response);
					if (error) throw new BrokerSessionListResponseError(error);
					if (!isRecord(response) || response.ok !== true) return undefined;
					const page = sessionListPageFromResponse(response);
					if (!page) return undefined;
					const result = listResult(page);
					const scoped = scopedPage(page);
					return result
						? {
								result,
								sessions: result.sessions,
								continuationCursor: page.continuationCursor,
								...(scoped === undefined ? {} : scoped),
							}
						: undefined;
				},
			);
		} catch (thrown) {
			if (thrown instanceof BrokerSessionListResponseError) {
				const error = thrown.brokerError;
				if (error.code === "unavailable" && locallyResolvedScope)
					return unavailableScopedList(locallyResolvedScope);
				return failure("session.list", certaintyForBrokerCode(error.code), error.code, error.message);
			}
			if (thrown instanceof SessionListTraversalError)
				return failure(
					"session.list",
					"uncertain",
					thrown.kind === "malformed_page" ? "malformed_response" : "protocol_error",
					thrown.kind === "malformed_page"
						? "lifecycle broker returned a malformed list result"
						: thrown.kind === "repeated_cursor"
							? "session.list returned a repeated continuation cursor"
							: "session.list exceeded the page budget",
				);
			const error = brokerError(thrown) ?? brokerErrorFromThrown(thrown);
			if (locallyResolvedScope && (!error || error.code === "unavailable"))
				return unavailableScopedList(locallyResolvedScope);
			return error
				? failure("session.list", certaintyForThrownError(error), error.code, error.message, error.details)
				: failure("session.list", "retryable", "unavailable", "lifecycle broker request was unavailable");
		}
		const firstPage = pages[0];
		if (!firstPage)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker returned a malformed list result",
			);
		const { result } = firstPage.page;
		const requestedSessionId = typeof target.resolveSessionId === "string" ? target.resolveSessionId : undefined;
		const exactSavedSessionTarget = requestedSessionId !== undefined && typeof target.cwd === "string";
		if (requestedSessionId !== undefined && pages.length > 1)
			return failure(
				"session.list",
				"uncertain",
				"malformed_response",
				"lifecycle broker paginated an exact session.list result",
			);
		for (const page of pages) {
			const { savedSession, savedSessionOmission } = page.page.result;
			if (savedSession === undefined && savedSessionOmission === undefined) continue;
			if (
				!exactSavedSessionTarget ||
				(savedSession !== undefined && savedSession.id !== requestedSessionId) ||
				(savedSessionOmission !== undefined && savedSessionOmission.sessionId !== requestedSessionId)
			)
				return failure(
					"session.list",
					"uncertain",
					"malformed_response",
					"lifecycle broker returned a saved session that does not match the requested target",
				);
		}
		if (request.target?.scope !== undefined) {
			const scope = firstPage.page.scope;
			const observedAt = firstPage.page.observedAt;
			if (!scope || !observedAt)
				return failure(
					"session.list",
					"uncertain",
					"malformed_response",
					"lifecycle broker returned a malformed scoped list result",
				);
			const frozenScope = JSON.stringify(scope);
			const frozenIndexSeq = result.indexSeq;
			for (const page of pages) {
				const pageScope = page.page.scope;
				const pageObservedAt = page.page.observedAt;
				if (
					pageScope === undefined ||
					pageObservedAt !== observedAt ||
					page.page.result.indexSeq !== frozenIndexSeq ||
					JSON.stringify(pageScope) !== frozenScope
				)
					return failure(
						"session.list",
						"uncertain",
						"scope_observation_drift",
						"lifecycle broker changed the frozen scope observation across list pages",
					);
			}
			if (locallyResolvedScope && JSON.stringify(locallyResolvedScope) !== frozenScope)
				return failure(
					"session.list",
					"uncertain",
					"scope_observation_drift",
					"lifecycle broker scope does not match the locally resolved request scope",
				);
			const rows = scopedSearchRows(pages.flatMap(page => page.page.result.sessions));
			if (!rows)
				return failure(
					"session.list",
					"uncertain",
					"malformed_response",
					"lifecycle broker returned a malformed scoped list result",
				);
			return {
				ok: true,
				operation: "session.list",
				result: {
					version: 1,
					scope,
					status:
						scope.resolution === "not-in-git-worktree"
							? "not-in-git-worktree"
							: rows.length === 0
								? "empty"
								: "populated",
					observedAt,
					indexSeq: result.indexSeq,
					rows,
					warnings: result.warnings,
				},
			};
		}
		return {
			ok: true,
			operation: "session.list",
			result: {
				indexSeq: result.indexSeq,
				sessions: pages.flatMap(page => page.page.result.sessions),
				warnings: result.warnings,
				...(result.savedSession === undefined ? {} : { savedSession: result.savedSession }),
				...(result.savedSessionOmission === undefined ? {} : { savedSessionOmission: result.savedSessionOmission }),
			},
		};
	}
}
