import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
	type AuthenticateRequest,
	type AuthenticateResponse,
	type AuthMethod,
	type AvailableCommand,
	type CancelNotification,
	type ClientCapabilities,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type DeleteSessionRequest,
	type DeleteSessionResponse,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	type NewSessionRequest,
	type NewSessionResponse,
	PROTOCOL_VERSION,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SessionNotification,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SetSessionModeResponse,
} from "@agentclientprotocol/sdk/unstable";
import { getAgentDir, logger } from "@gajae-code/utils";
import packageJson from "../../../package.json" with { type: "json" };
import { parseModelString } from "../../config/model-string";
import { parseSkillInvocations } from "../../extensibility/skill-invocations";
import { PROJECT_PROGRESS_SNAPSHOT_SCHEMA, type ProjectProgressSnapshot } from "../../progress/progress-contract";
import { PROGRESS_COMMAND_ACP_DESCRIPTION, renderProgressSnapshot } from "../../progress/render-progress";
import {
	ACP_SESSION_RECONNECT,
	type AcpProviderRegistration,
	type AcpReverseConnection,
	AcpSdkAdapter,
	AcpSdkAdapterError,
	acpMcpLaunchFailure,
} from "../../sdk/acp";
import { hasAcpFinalTextContent, resolveAcpFinalText } from "../../sdk/acp/final-text";
import type { SessionLifecycleMcpServer } from "../../sdk/acp/mcp";
import { readAcpParentBootstrap, readBrokerDiscovery } from "../../sdk/broker/discovery";
import { ensureBroker } from "../../sdk/broker/ensure";
import { brokerLockRefusalApiMessage, normalizeBrokerLockRefusalError } from "../../sdk/broker/lock-refusal";
import { canonicalSessionCwd } from "../../sdk/broker/session-index";
import { BrokerStartupError } from "../../sdk/broker/startup-failure";
import { isTypedConnectionFailureCode, readSdkBrokerDiscovery, SdkClient, SdkClientError } from "../../sdk/client";
import type { AbortScope } from "../../sdk/host/control/operations";
import { SYNTHETIC_PROVIDER_ID } from "../../sdk/model-profile-namespace";
import {
	failedPromptOutcome,
	hasLocalRefusalEvidence,
	isProviderFailureCode,
	isSafePromptFailureCode,
	isSdkPromptFailurePhase,
	promptFailureRetryability,
	rephaseFailedOutcome,
} from "../../sdk/prompt-failure";
import type {
	SdkPromptFailureCategory,
	SdkPromptFailurePhase,
	SdkPromptTerminalOutcome,
} from "../../sdk/prompt-status";
import { PromptActivity, type PromptWatchdogClock, systemPromptWatchdogClock } from "../../sdk/prompt-watchdog";
import { validateRequiredPromptText } from "../../sdk/protocol/adapter-validation";
import { type SessionAttachment, SessionRouter, type SessionRouterFrame } from "../../sdk/router";
import { SessionListTraversalError, sessionListPageFromResponse, traverseSessionList } from "../../sdk/session-list";
import { findOperatorMessage } from "../../session/operator-error-message";
import { sessionOwnerHolderSummary } from "../../session/session-owner-holder";
import { MAX_STAGED_PROMPT_IMAGES } from "../../utils/image-limits";
import { resolveAcpAbortScope } from "./abort-scope";
import { ACP_EXTENSION_METHODS, type AcpAgentHandlers, type AcpClientPeer } from "./acp-connection";
import {
	type AgentSessionEvent,
	buildToolCallStartUpdate,
	mapAgentSessionEventToAcpSessionUpdates,
	mapAgentWireEventPayloadToAcpSessionUpdates,
	normalizeReplayToolArguments,
} from "./acp-event-mapper";
import { resolveAcpPermissionMode } from "./permission-mode";
import { AcpPromptImageStaging } from "./prompt-image-staging";
import {
	type AcpIndexedSessionRow,
	type AcpSessionHistoryRow,
	AcpSessionListCursors,
	type AcpSessionListPage,
	acpSessionInfos,
	listAcpSavedTranscripts,
	mergeAcpSessionHistory,
} from "./session-history";
import type { AcpStartupOptions } from "./startup-options";
import { resolveStartupProvenance } from "./startup-provenance";
import { ACP_TERMINAL_AUTH_FLAG } from "./terminal-auth";

const ACP_DEFAULT_MODE_ID = "default";
const ACP_PLAN_MODE_ID = "plan";
const MODE_CONFIG_ID = "mode";
const MODEL_CONFIG_ID = "model";
const MODEL_PRESET_CONFIG_KEY = "modelPreset";
const ACP_CUSTOM_MODEL_PRESET = "__custom__";
const THINKING_CONFIG_ID = "thinking";
const MAX_ACP_REPLAY_PAGES = 10_000;
/** Bounded retention of settled prompt correlations so late duplicates stay closed. */
const SETTLED_PROMPT_CORRELATION_RETENTION = 16;
/** Bounded valid terminal candidates retained while an uncertain prompt has only clientRef identity. */
const PROVISIONAL_ABORT_TERMINAL_CANDIDATE_RETENTION = 16;
/**
 * Generic `_gjc/sdk/control` operations that submit a turn on behalf of this ACP connection.
 * The SDK makes the submitting connection the turn's owner, so its frames reach ACP only
 * correlated to the control response's command/turn (issue #7560).
 */
const ACP_CONTROL_TURN_OPERATIONS = new Set(["turn.prompt", "turn.follow_up", "turn.abort_and_prompt", "skill.invoke"]);
/** Bounded control-started turns retained until their terminal; oldest are evicted first. */
const CONTROL_TURN_CORRELATION_RETENTION = 16;
/** Bounded unowned correlated frames held while a control turn submission awaits its response; beyond it, frames are not held. */
const CONTROL_TURN_DEFERRED_FRAME_RETENTION = 512;
/**
 * A cancelled prompt must still settle. The SDK acknowledges `turn.abort` before the
 * aborted run publishes its normalized terminal, and agent-owned async work that
 * outlives the turn can keep that terminal from ever arriving. A real terminal still
 * wins inside this grace; past it ACP's mandated `cancelled` stop reason is published,
 * so the client is never left holding a turn it cannot resolve or replace.
 * Injectable in tests, never a user setting.
 */
const CANCEL_SETTLEMENT_GRACE_MS = 5_000;
/**
 * Mirrors `REQUEST_FRAME_BYTES` in `crates/gjc-sdk/src/query.rs`: the SDK WebSocket
 * server sets `max_message_size`/`max_frame_size` to 256 KiB and closes the socket on
 * an oversize frame, so an over-limit prompt must be refused before it is sent.
 */
const MAX_PROMPT_FRAME_BYTES = 256 * 1024;
/**
 * `SdkClient` wraps every control request as `{type,operation,input,id}` with a UUID
 * `id` before it reaches the socket, so the prompt must be measured inside that
 * envelope. A canonical-length UUID keeps the measurement equal to the real frame.
 */
const PROMPT_FRAME_ID_PLACEHOLDER = "00000000-0000-4000-8000-000000000000";
/**
 * Wall-clock ceiling an external ACP client grants a `session/new` before it
 * abandons the connection (paseo's daemon uses 60s). gjc must return a
 * `session.create` response — a launched session or a terminal launch error —
 * inside this window, or the client reports a dead provider while gjc is still
 * healthily spawning the host. See issue #5565.
 */
export const ACP_EXTERNAL_CONNECT_TIMEOUT_MS = 60_000;
/** Reserve inside {@link ACP_EXTERNAL_CONNECT_TIMEOUT_MS} for final response construction. */
const ACP_SESSION_NEW_RESPONSE_MARGIN_MS = 5_000;
/**
 * Bounded tail inside session/new for the required final state query and response.
 * The launch/attach/startup-option phases are sized so this tail is protected.
 */
const ACP_SESSION_NEW_STATE_RESERVE_MS = 2_000;
/** Guaranteed window for required explicit startup model/thinking setters after attachment. */
const ACP_SESSION_NEW_STARTUP_OPTIONS_RESERVE_MS = 2_000;
/** Minimum useful budget before starting or continuing the nonessential startup bind requests. */
const ACP_CONFIGURED_DEFAULT_BINDING_MIN_BUDGET_MS = 1_000;
/** Reserve so the host can abort/release startup binding before the client timeout. */
const ACP_CONFIGURED_DEFAULT_BINDING_HOST_MARGIN_MS = 250;
/**
 * Readiness budget every ACP session launch requests, independent of MCP.
 *
 * Two constraints bound this value:
 *
 * 1. Floor — host cold start costs the same whether or not the client declared
 *    MCP servers, so leaving the MCP-less path on the broker's 10s default made
 *    it the only ACP launch that failed under ordinary concurrency: a second
 *    host starting beside the first measurably crosses that deadline, the broker
 *    reports the launch as `terminal_uncertain`, and an external client surfaces
 *    a dead provider.
 * 2. Ceiling — the broker may park a startup in its admission queue for a whole
 *    readiness budget before the readiness clock even starts, so the ACP adapter
 *    sizes its client-side wait at `lifecycleStartupBudgetMs(R)` = queue wait +
 *    readiness = `2·R`, plus caller slack. With R = 30.5s that wait reached ~62s
 *    — past paseo's 60s connect timeout — so a queued or slow-cold-start launch
 *    let paseo abandon the connection before gjc could answer `session/new` at
 *    all (#5565). R must keep `2·R + slack` safely under
 *    {@link ACP_EXTERNAL_CONNECT_TIMEOUT_MS}.
 *
 * 22s satisfies both: comfortably above the ~16s cold starts observed on slow
 * hosts (and the 10s concurrency floor) while holding the client-side lifecycle
 * budget near 45s — a ~15s margin under the 60s ceiling.
 */
export const ACP_SESSION_READINESS_TIMEOUT_MS = 22_000;

export interface AcpSessionNewDeadlines {
	deadline: number;
	startupOptionsDeadline: number;
	attachDeadline: number;
}

/**
 * Phase deadlines for one ACP session/new request.
 *
 * `deadline` is the overall response ceiling. Attachment RPCs must finish before
 * `attachDeadline` so required explicit model/thinking setters retain their
 * `startupOptionsDeadline` window, which in turn leaves the bounded state query
 * tail before `deadline`.
 */
export function acpSessionNewDeadlines(now = Date.now()): AcpSessionNewDeadlines {
	const deadline = now + ACP_EXTERNAL_CONNECT_TIMEOUT_MS - ACP_SESSION_NEW_RESPONSE_MARGIN_MS;
	const startupOptionsDeadline = deadline - ACP_SESSION_NEW_STATE_RESERVE_MS;
	const attachDeadline = startupOptionsDeadline - ACP_SESSION_NEW_STARTUP_OPTIONS_RESERVE_MS;
	return { deadline, startupOptionsDeadline, attachDeadline };
}

/**
 * A freshly created session host can accept the first turn before it has finished
 * coming up (provider stream, tool registry, MCP wiring), so the very first prompt
 * can terminalize as `prompt_failed` — surfaced to an ACP client as an opaque
 * `-32603` with no usable result (issue #5574). The failed turn produced no answer,
 * so re-submitting the same first prompt a bounded number of times recovers the
 * startup race instead of ending the session on its first turn. Only the first
 * logical prompt of a session retries, and only an `agent_failed` `prompt_failed`
 * terminal (never a deadline, a client cancel, or a clean stop) is retried.
 */
const ACP_FIRST_PROMPT_MAX_RETRIES = 2;
/** Backoff before each first-prompt retry, scaled by attempt (250ms, then 500ms). */
const ACP_FIRST_PROMPT_RETRY_BASE_DELAY_MS = 250;
const ACP_BUSY_SETTLE_WAIT_MS = 5_000;
/**
 * Default model settlement timeout: when no --model is passed but modelRoles.default is configured,
 * we wait for the SDK to apply the default before answering session/new, so the model option is present.
 * The SDK applies defaults synchronously for known models, so this is a bounded safety timeout.
 */
const ACP_MODEL_SETTLEMENT_TIMEOUT_MS = 500;

type JsonObject = Record<string, unknown>;
interface PromptWaiter {
	acknowledged: boolean;
	invocationKind: "prompt" | "skill";
	/** ACP-owned identity, never inherited from caller metadata or reused for replay. */
	clientRef: string;
	/** True once turn.prompt / skill.invoke has been sent; cancel must not fake-settle after this. */
	dispatched: boolean;
	/** True only while the dispatched control request can still reveal its correlation. */
	acknowledgementPending: boolean;
	/**
	 * Recovery learned the correlation from an `admitted` turn.result: the host still runs
	 * the submission's preflight and may yet reject it. Its first correlated frame proves
	 * acceptance; until then an inactivity expiry re-reads turn.result instead of abandoning.
	 */
	awaitingAdmission?: boolean;

	/** Highest inbound frame sequence already observed when the prompt was acknowledged. */
	boundary: number;
	correlation: PromptCorrelation;
	messageProgress?: { textEmitted: boolean; thoughtEmitted: boolean };
	emittedAssistantText: string;
	settled: boolean;
	terminal?: { outcome: SdkPromptTerminalOutcome; correlation: PromptCorrelation };
	/** Exact terminal observed at ingress; no later timeout/cancel/frame failure may supersede it. */
	terminalReserved: boolean;
	/** Additive diagnostics held until settlement so they cannot block the terminal response writer. */
	failureDiagnostics: Array<{ notification: SessionNotification; publicationGeneration: number }>;
	/** Frames for an already-settled correlation held until acknowledgement resolves ownership. */
	deferredFrames: Array<{ frame: JsonObject; publicationGeneration: number }>;
	/** Activity frames held until acknowledgement establishes exact prompt ownership. */
	deferredActivityFrames: JsonObject[];
	/** Clock reading of the last frame proven to belong to this prompt; watchdog silence baseline. */
	lastFrameAt: number;
	/** Type of that prompt-owned frame, reported when the watchdog expires. */
	lastFrameType: string;
	/** True while the prompt is blocked in provider preflight, before the turn is dispatched. */
	awaitingProviderPreflight: boolean;
	/** Cancels the armed inactivity watchdog; re-armed by prompt-owned frames. */
	cancelWatchdog?: () => void;
	/** The owning prompt is parked at its explicit dependency checkpoint. */
	awaitedJobsWaiting?: boolean;
	/** What the host is observably doing — a tool running, a model call unanswered — and the bound that follows from it. */
	activity: PromptActivity;
	/** True once a prompt-owned progress frame (agent_start / message / tool) was observed; gates first-turn retries. */
	observedTurnActivity: boolean;
	/** True once a prompt-owned tool execution frame was observed; vetoes a first-turn retry that would re-run it. */
	observedToolExecution: boolean;
	/**
	 * Newest `plan` update published for this prompt, retained so an abandoned turn can report
	 * what it had left to do (issue #5669). Absent means no plan was ever observed, which is
	 * evidence of nothing — distinct from an observed plan whose entries are all `completed`.
	 */
	planSnapshot?: AcpPlanSnapshot;
	/** Coordinates a prompt-control rejection racing an acknowledged ACP cancellation. */
	cancelAttempt?: Promise<boolean>;
	/** Whether ANY overlapping cancel attempt for this prompt was acknowledged:
	 *  a later failed attempt must not erase an earlier success (review thread P2). */
	cancelAcknowledged?: boolean;
	/** Durable cancel intent after a no-effect abort before this waiter starts work; retained until settlement. */
	cancelBeforeAdmission?: boolean;
	/** Abort scope replayed after admission and again at correlated start if no turn was active yet. */
	cancelBeforeAdmissionScope?: AbortScope;
	/** A correlated start may need one final abort after an admitted-but-not-running no-effect response. */
	cancelAfterStartAbortIssued?: boolean;
	/** In-flight cancel attempts for this prompt: cancellation intent must stay
	 *  set while any attempt can still acknowledge, so a failure only clears
	 *  the shared flag when no attempt remains pending (review thread P2). */
	pendingCancelAttempts?: number;
	/** Shared resolver for cancelAttempt: ANY successful attempt resolves it
	 *  immediately (no request-order serialization), and the LAST failing
	 *  attempt resolves false (review thread P2). */
	cancelAttemptResolve?: (acknowledged: boolean) => void;
	resolve: (response: PromptResponse) => void;
	reject: (error: Error) => void;
	/** Resolves when the prompt response settles, regardless of success or failure. */
	settlement: Promise<void>;
}

type PromptCorrelation = { commandId?: string; turnId?: string };
type UncertainAbortOwner = {
	kind: PromptWaiter["invocationKind"];
	clientRef: string;
	correlation?: { commandId: string; turnId: string };
};
type UncertainPromptRecoveryResult =
	| { kind: "terminal" }
	| { kind: "in_flight" }
	| { kind: "uncertain"; error: AcpSdkAdapterError }
	| { kind: "ownership_lost" };
type PromptPhaseOwner = PromptWaiter | "background" | undefined;

type BrokerConnection = {
	adapter: AcpSdkAdapter;
	client: SdkClient;
	hostSessionStorageModule?: string;
	hostSessionStorageIdentity?: string;
};
type PendingAttachment = { epoch: number; task: Promise<void> };

type PromptAdmissionSettlement = { kind: "cancelled" } | { kind: "rejected"; error: AcpSdkAdapterError };
type PromptAdmissionReservation = {
	/** Held by a model-free builtin (`/progress`) answered locally; no host turn exists to abort. */
	localCommand?: true;
	cancelled?: boolean;
	settlement?: PromptAdmissionSettlement;
	wake: () => void;
	woken: Promise<void>;
};

type SessionRecord = {
	cwd: string;
	adapter: AcpSdkAdapter;
	primaryControlSurface: "cli" | "sdk";
	attachment: SessionAttachment;
	closeIdempotencyKey: string;
	unsubscribe: () => void;
	reconnectUnsubscribe: () => void;
	/** Per-session frame work queue; callbacks never race prompt ownership. */
	frameTail: Promise<void>;
	/** Advances when an owned terminal retires all earlier frame publications. */
	publicationGeneration: number;
	/** Monotonic at WebSocket ingress, before queued work begins. */
	inboundSequence: number;
	/** Updated at ingress so a prompt acknowledgement can distinguish a steer from a fresh turn. */
	busy: boolean;
	/** Shared only while a complete, current skill catalog snapshot is being fetched. */
	inlineSkillDiscovery?: Promise<{ skills: unknown; commands: Map<string, { name: string }> }>;
	/** Last SDK activity state; ACP prompt settlement can precede the SDK's idle publication. */
	sdkIdle: boolean;
	backgroundBusy: boolean;
	backgroundAnonymousCount: number;
	backgroundCorrelations: PromptCorrelation[];
	/**
	 * Turns this connection started through a generic `_gjc/sdk/control` submission such as
	 * `turn.abort_and_prompt`. No `session/prompt` owns them, yet the SDK delivers their frames
	 * to this connection only, correlated to the control response, so they publish as session
	 * updates until their terminal (issue #7560). Kept apart from `backgroundCorrelations`, which
	 * also holds cancelled and cancel-uncertain prompt owners whose output must stay closed.
	 */
	controlTurnCorrelations: PromptCorrelation[];
	/** In-flight control turn submissions; while nonzero, unowned correlated frames are held. */
	pendingControlTurnSubmissions: number;
	/** Unowned correlated frames held until the pending control responses name their turns. */
	controlTurnDeferredFrames: Array<{ frame: JsonObject; publicationGeneration: number }>;
	idleWaiters: Set<() => void>;
	/** Start/update args retained because tool_execution_end does not carry them. */
	toolArgs: Map<string, unknown>;
	/** Message projection state for correlationless session-scoped assistant events. */
	sessionMessageProgress?: { textEmitted: boolean; thoughtEmitted: boolean };
	/** Actionable model-profile authentication failure detected before prompt dispatch. */
	connectionId?: string;
	/** Bounded set of correlations already settled; they stay closed for publication. */
	settledPromptCorrelations: PromptCorrelation[];
	authFailure?: string;
	/** Counts session-state rewrites of `authFailure`; a credential recheck that began before one is stale. */
	authRevision?: number;
	/** Replayable startup notice captured before ACP bootstrap; emitted once after the session id is known. */
	routingInactiveNotice?: string;
	activePrompt?: PromptWaiter;
	/** One bounded read-only recovery owner for this attachment and waiter. */
	statusRecovery?: PromptWaiter;
	statusRecoveryTask?: Promise<UncertainPromptRecoveryResult>;
	/** One Router-only recovery owner for an ephemeral transport failure. */
	ephemeralRecoveryTask?: Promise<void>;
	/** An uncertain abort's exact late terminal is required before a successor may start. */
	uncertainAbortOwner?: UncertainAbortOwner;
	/** Set by `session/cancel` so an in-flight prompt settles as `cancelled`, never as an error. */
	cancelRequested?: boolean;
	/** True once the session's first logical prompt has settled; gates first-turn readiness retries. */
	firstPromptDone?: boolean;
	/** Whether the current prompt attempt was observed doing work; reset per attempt, read by the first-turn retry gate. */
	promptObservedActivity?: boolean;
	/** Whether the current prompt attempt executed a tool; reset per attempt, vetoes a first-turn retry that would re-run it. */
	promptObservedToolExecution?: boolean;
	/** Whether the current prompt attempt published assistant text/thought output; reset per attempt, vetoes a first-turn retry that would re-emit it. */
	promptObservedAssistantOutput?: boolean;
	/** Owner token held across the first-turn retry backoff; a non-owner prompt is rejected as a conflict (review P1). */
	pendingFirstPromptRetry?: FirstPromptRetryReservation;
	/** Sole successor admitted while a cancelled prompt settles and publication tails drain. */
	pendingPromptAdmission?: PromptAdmissionReservation;
};

/**
 * Identity token proving a caller owns an in-progress first-turn retry. While it is held on the
 * session record, `#submitPrompt` rejects any prompt that is not this owner, so a concurrent
 * request cannot slip into the gap between `#settlePrompt` clearing `activePrompt` on the failed
 * first attempt and the retry resubmitting after its backoff (review P1, issue #5574).
 */
type FirstPromptRetryReservation = {
	readonly firstPromptRetry: true;
	/**
	 * Set once `#submitPrompt` dispatched a turn for this prompt. Distinguishes a prompt that
	 * genuinely owned the session's first turn from a preflight rejection, so only the former
	 * settles `firstPromptDone` (review P2).
	 */
	admitted?: boolean;
	/**
	 * Terminal settlement recorded by a teardown that won the backoff gap. The failed attempt
	 * already cleared `activePrompt`, so `#teardownSession` has no waiter to settle for this
	 * caller and nothing else carries the outcome across the sleep. Without it the retry wakes
	 * to a deleted record and resubmits into `not_found`, where a client-driven close/delete
	 * owes the ACP `cancelled` stop reason (review P1).
	 */
	settlement?: { kind: "cancelled" } | { kind: "rejected"; error: AcpSdkAdapterError };
};

/**
 * Prompt-owned frame types that prove the turn is underway (as opposed to a
 * terminal or a bare failure diagnostic). Observing one is the first-turn
 * readiness-race fingerprint the retry gate keys on.
 */
function isTurnProgressEventType(type: string | undefined): boolean {
	switch (type) {
		case "agent_start":
		case "message_start":
		case "message_update":
		case "message_end":
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
			return true;
		default:
			return false;
	}
}

/**
 * Prompt-owned frame types that prove a tool actually executed. A turn that ran a tool did
 * side-effecting work, so it must never be re-run by the first-turn readiness retry (issue
 * #5574 / review P1): a re-submit is an independent turn that would repeat those side effects.
 */
function isTurnToolExecutionEventType(type: string | undefined): boolean {
	switch (type) {
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
			return true;
		default:
			return false;
	}
}

function promptWaiterRetired(record: SessionRecord, waiter: PromptWaiter): boolean {
	return waiter.settled || record.activePrompt !== waiter;
}

type BrokerSession = {
	sessionId: string;
	locator?: { cwd?: string; worktreeRoot?: string | null; stateRoot?: string };
	live?: boolean;
	terminal?: boolean;
	endpointGeneration?: number;
	endpointMtimeMs?: number;
	filesystemScope?: string;
	title?: string;
	updatedAt?: string;
};

function parseAcpStartupOptions(value: unknown): AcpStartupOptions | undefined {
	const candidate = object(value);
	if (!candidate) return undefined;
	const modelId = typeof candidate.modelId === "string" ? candidate.modelId : undefined;
	const modelPreset = typeof candidate.modelPreset === "string" ? candidate.modelPreset : undefined;
	const thinkingLevel = typeof candidate.thinkingLevel === "string" ? candidate.thinkingLevel : undefined;
	return modelId || modelPreset || thinkingLevel
		? {
				...(modelId ? { modelId } : {}),
				...(modelPreset ? { modelPreset } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
			}
		: undefined;
}

/** Tests inject a virtual clock so watchdog coverage never sleeps in real time. */
function parsePromptWatchdogClock(value: unknown): PromptWatchdogClock | undefined {
	const candidate = object(value);
	return typeof candidate?.now === "function" && typeof candidate.schedule === "function"
		? (candidate as unknown as PromptWatchdogClock)
		: undefined;
}

function object(value: unknown): JsonObject | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function isAcpUnavailableSlashCommand(text: string): boolean {
	return /^\/import-session(?:\s|:|$)/u.test(text);
}

/**
 * The broker returned no saved session for an exact lookup. The code stays `not_found`, which
 * session/load callers retry on; `omissionReason` is the broker's `savedSessionOmission.reason`.
 * Only `candidate_not_found` (or no reason) means the transcript is gone: a busy migration, a
 * changed source or an unavailable scope clears up on its own.
 */
class SavedSessionUnavailableError extends AcpSdkAdapterError {
	readonly omissionReason: string | undefined;
	constructor(sessionId: string, omissionReason: string | undefined) {
		super("not_found", `Saved ACP session does not exist: ${sessionId}`);
		this.omissionReason = omissionReason;
	}
	get gone(): boolean {
		return this.omissionReason === undefined || this.omissionReason === "candidate_not_found";
	}
}

/** This connection's own cwd or scope authority disagrees with the broker's: a retry cannot fix it. */
class AcpSessionScopeConflictError extends AcpSdkAdapterError {
	constructor(message: string) {
		super("conflict", message);
	}
}

async function collectAcpSessionList(
	request: (input: JsonObject) => Promise<unknown>,
	input: JsonObject = {},
): Promise<JsonObject> {
	try {
		const pages = await traverseSessionList(
			input,
			async pageInput => {
				const response = await request(pageInput);
				const envelope = object(response);
				if (envelope?.ok === false) {
					const failure = object(envelope.error);
					throw new AcpSdkAdapterError(
						typeof failure?.code === "string" ? failure.code : "broker_error",
						typeof failure?.message === "string" ? failure.message : "session.list failed",
					);
				}
				return response;
			},
			response => sessionListPageFromResponse(response),
		);
		const aggregate: JsonObject = {};
		const sessions: unknown[] = [];
		for (const { page } of pages) {
			for (const [key, value] of Object.entries(page)) {
				if (key !== "sessions" && key !== "continuationCursor") aggregate[key] = value;
			}
			sessions.push(...page.sessions);
		}
		return { ...aggregate, sessions };
	} catch (error) {
		if (error instanceof SessionListTraversalError) throw new AcpSdkAdapterError("protocol_error", error.message);
		throw error;
	}
}

function aggregateAcpFailure(code: string, message: string, failures: unknown[]): AcpSdkAdapterError {
	const aggregate = new AggregateError(failures, message);
	return Object.assign(new AcpSdkAdapterError(code, aggregate.message), {
		cause: aggregate,
		errors: aggregate.errors,
	});
}

/** Narrow broker index rows to the fields the ACP history listing orders and names by. */
function acpIndexedSessionRows(
	listed: readonly unknown[],
	sessionMetadata: ReadonlyMap<string, { title?: string; updatedAt?: string }>,
): AcpIndexedSessionRow[] {
	const rows: AcpIndexedSessionRow[] = [];
	for (const item of listed) {
		const value = object(item) as BrokerSession | undefined;
		if (typeof value?.sessionId !== "string" || typeof value.locator?.cwd !== "string") continue;
		const metadata = sessionMetadata.get(value.sessionId);
		let activityMs: number | undefined;
		for (const candidate of [
			typeof metadata?.updatedAt === "string" ? Date.parse(metadata.updatedAt) : undefined,
			typeof value.updatedAt === "string" ? Date.parse(value.updatedAt) : undefined,
			value.endpointMtimeMs,
		])
			if (typeof candidate === "number" && Number.isFinite(candidate))
				activityMs = activityMs === undefined ? candidate : Math.max(activityMs, candidate);
		rows.push({
			sessionId: value.sessionId,
			cwd: value.locator.cwd,
			...(value.terminal === true ? { terminal: true } : {}),
			...(typeof value.title === "string" && value.title ? { title: value.title } : {}),
			...(activityMs === undefined ? {} : { activityMs }),
		});
	}
	return rows;
}

function sessionId(value: unknown): string {
	const candidate = object(value);
	const result = object(candidate?.result) ?? candidate;
	if (typeof result?.sessionId !== "string" || !result.sessionId)
		throw new AcpSdkAdapterError("unavailable", "SDK lifecycle response omitted a session id.");
	return result.sessionId;
}

function pageItems(value: unknown): unknown[] {
	const response = object(value);
	const result = object(response?.result) ?? response;
	const page = object(result?.page);
	return Array.isArray(page?.items) ? page.items : [];
}

/** Builtin `/progress`: answered locally from the read-only `session.progress` SDK query, never a model turn. */
const ACP_PROGRESS_COMMAND: AvailableCommand = { name: "progress", description: PROGRESS_COMMAND_ACP_DESCRIPTION };

/** Build the ACP command palette from the shared builtins and live SDK skill state. */
export function acpAvailableCommandsFromSkills(query: unknown): AvailableCommand[] {
	const commands = new Map<string, AvailableCommand>([[ACP_PROGRESS_COMMAND.name, ACP_PROGRESS_COMMAND]]);
	for (const item of pageItems(query)) {
		const skill = object(item);
		if (typeof skill?.name !== "string" || !skill.name) continue;
		const name = `skill:${skill.name}`;
		if (commands.has(name)) continue;
		commands.set(name, {
			name,
			description:
				typeof skill.description === "string" && skill.description
					? skill.description
					: `Run the ${skill.name} skill`,
			input: { hint: "[request]" },
		});
	}
	return [...commands.values()];
}

function acpSkillCommandMap(query: unknown): Map<string, { name: string }> {
	const skills = new Map<string, { name: string }>();
	for (const command of acpAvailableCommandsFromSkills(query)) {
		if (!command.name.startsWith("skill:")) continue;
		const name = command.name.slice("skill:".length);
		skills.set(command.name, { name });
	}
	return skills;
}

const MAX_SKILL_COMMAND_PAGES = 100;

async function collectInlineSkillCatalog(
	adapter: Pick<AcpSdkAdapter, "query">,
): Promise<{ skills: unknown; commands: Map<string, { name: string }> }> {
	const items: unknown[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let pageCount = 0; pageCount < MAX_SKILL_COMMAND_PAGES; pageCount++) {
		const page = queryPage(await adapter.query("skill.list/state", {}, cursor));
		if (!page) throw new AcpSdkAdapterError("protocol_error", "skill.list/state returned no page.");
		if (!Array.isArray(page.items))
			throw new AcpSdkAdapterError("protocol_error", "skill.list/state returned a malformed page.");
		items.push(...page.items);
		if (page.complete === true) {
			const skills = { page: { items, complete: true } };
			return { skills, commands: acpSkillCommandMap(skills) };
		}
		if (typeof page.continuationCursor !== "string" || page.continuationCursor.length === 0)
			throw new AcpSdkAdapterError(
				"protocol_error",
				"skill.list/state page is incomplete without a continuation cursor.",
			);
		if (seenCursors.has(page.continuationCursor))
			throw new AcpSdkAdapterError("protocol_error", "skill.list/state repeated a continuation cursor.");
		seenCursors.add(page.continuationCursor);
		cursor = page.continuationCursor;
	}
	throw new AcpSdkAdapterError("protocol_error", "skill.list/state exceeded the page budget.");
}

function hasCorrelation(correlation: PromptCorrelation): boolean {
	return correlation.commandId !== undefined || correlation.turnId !== undefined;
}
function correlationsMatch(expected: PromptCorrelation, actual: PromptCorrelation): boolean {
	return (
		hasCorrelation(actual) &&
		(expected.commandId === undefined || expected.commandId === actual.commandId) &&
		(expected.turnId === undefined || expected.turnId === actual.turnId)
	);
}

function hasCompleteCorrelation(correlation: PromptCorrelation): correlation is { commandId: string; turnId: string } {
	return (
		typeof correlation.commandId === "string" &&
		correlation.commandId.trim().length > 0 &&
		typeof correlation.turnId === "string" &&
		correlation.turnId.trim().length > 0
	);
}

function clearPromptWatchdog(waiter: PromptWaiter): void {
	waiter.cancelWatchdog?.();
	waiter.cancelWatchdog = undefined;
}

function describeCorrelation(correlation: PromptCorrelation): string {
	return `commandId=${correlation.commandId ?? "none"} turnId=${correlation.turnId ?? "none"}`;
}

/**
 * Names the selector that can still resolve an uncertain submission. Before the host
 * acknowledges a submission the ACP-generated clientRef is the only identity it shares
 * with the host, so the guidance must not point at correlation ids nobody knows.
 */
function uncertainPromptMessage(sessionId: string, detail: string, waiter: PromptWaiter): string {
	const { commandId, turnId } = waiter.correlation;
	const selector = JSON.stringify(
		commandId !== undefined && turnId !== undefined
			? { kind: waiter.invocationKind, commandId, turnId }
			: { kind: waiter.invocationKind, clientRef: waiter.clientRef },
	);
	const identity =
		commandId !== undefined && turnId !== undefined
			? `commandId=${commandId}, turnId=${turnId}`
			: "the host never acknowledged it, so it has no commandId/turnId yet";
	return (
		`ACP prompt outcome remains uncertain: ${detail}. No mutation was replayed (${identity}). ` +
		`Run \`gjc sdk session raw query ${sessionId} --query turn.result --json-input '${selector}'\` to learn whether it ran ` +
		"before submitting it again; the session reattaches to its host automatically."
	);
}

function correlationsExactlyMatch(expected: PromptCorrelation, actual: PromptCorrelation): boolean {
	return (
		hasCompleteCorrelation(expected) &&
		hasCompleteCorrelation(actual) &&
		expected.commandId === actual.commandId &&
		expected.turnId === actual.turnId
	);
}

function promptAcknowledgement(value: unknown): PromptCorrelation | undefined {
	const candidate = object(value);
	if (
		!candidate ||
		candidate.ok === false ||
		candidate.error !== undefined ||
		(candidate.accepted !== undefined && candidate.accepted !== true)
	)
		return undefined;
	const payload = object(candidate.result) ?? candidate;
	if (payload.accepted !== true) return undefined;
	if (typeof payload.commandId !== "string" || payload.commandId.trim().length === 0) return undefined;
	if (typeof payload.turnId !== "string" || payload.turnId.trim().length === 0) return undefined;
	return { commandId: payload.commandId, turnId: payload.turnId };
}

/**
 * A `session/cancel` is acknowledged ONLY by a matching-scope C04 `stopped`
 * disposition (`{ok:true, turn:"stopped", selection: <requested scope>, ...}`)
 * or by the legacy `{aborted:true}` plain-abort ack from a broker that predates
 * terminal mode. The no-effect dispositions (`no_active_turn`, `no_effect`,
 * `no_store`) and `uncertain` explicitly provide NO proof the worker was
 * stopped — the agent turn may keep running and executing tools — so accepting
 * them would settle the ACP prompt as cancelled against a live worker (review
 * thread P1). `no_active_turn` can also be a requester-ownership no-op after an
 * SDK reconnect. Anything else means the SDK did not confirm the stop and the
 * client must see an error rather than a settled turn.
 */
function isAbortAcknowledged(value: unknown, scope: AbortScope): boolean {
	const candidate = object(value);
	const result = object(candidate?.result) ?? candidate;
	if (result === undefined) return false;
	if (result.aborted === true) return true;
	return result.ok === true && result.turn === "stopped" && result.selection === scope;
}
function isAbortNoEffect(value: unknown): boolean {
	const candidate = object(value);
	const result = object(candidate?.result) ?? candidate;
	return result?.turn === "no_active_turn" || result?.turn === "no_effect" || result?.turn === "no_store";
}
function isAbortUncertain(value: unknown): boolean {
	const candidate = object(value);
	const result = object(candidate?.result) ?? candidate;
	return result?.turn === "uncertain";
}

function strictCorrelationFrom(...values: unknown[]): PromptCorrelation | undefined {
	const correlation: PromptCorrelation = {};
	let malformed = false;
	for (const value of values) {
		const candidate = object(value);
		if (!candidate) continue;
		for (const [field, aliases] of [
			["commandId", ["commandId", "command_id"]],
			["turnId", ["turnId", "turn_id"]],
		] as const) {
			for (const alias of aliases) {
				if (!Object.hasOwn(candidate, alias)) continue;
				const identity = candidate[alias];
				if (typeof identity !== "string" || identity.trim().length === 0) {
					malformed = true;
					continue;
				}
				const previous = correlation[field];
				if (previous !== undefined && previous !== identity) malformed = true;
				correlation[field] = identity;
			}
		}
	}
	return malformed ? undefined : correlation;
}

function sdkFrameCorrelation(frame: JsonObject, event?: JsonObject): PromptCorrelation | undefined {
	return strictCorrelationFrom(frame, event);
}

function sdkFrameBelongsToSession(frame: JsonObject, event: JsonObject | undefined, sessionId: string): boolean {
	return (
		frame.routerSessionId === sessionId &&
		(frame.sessionId === undefined || frame.sessionId === sessionId) &&
		(event?.sessionId === undefined || event.sessionId === sessionId)
	);
}

/**
 * Conflicting envelope/event identities own no prompt and therefore cannot
 * refresh a watchdog or publish into either turn.
 */
function watchdogCorrelationFrom(frame: JsonObject, event?: JsonObject): PromptCorrelation {
	return strictCorrelationFrom(frame, event) ?? {};
}

function logDroppedPromptTerminal(
	sessionId: string,
	event: JsonObject,
	reason: "incomplete_correlation" | "correlation_mismatch" | "session_mismatch",
	actual: PromptCorrelation,
	expected?: PromptCorrelation,
): void {
	logger.error("acp_prompt_terminal_dropped", {
		sessionId,
		terminalType: event.type,
		reason,
		...(actual.commandId ? { commandId: actual.commandId } : {}),
		...(actual.turnId ? { turnId: actual.turnId } : {}),
		...(expected?.commandId ? { expectedCommandId: expected.commandId } : {}),
		...(expected?.turnId ? { expectedTurnId: expected.turnId } : {}),
	});
}

type SdkPromptFailedOutcome = Extract<SdkPromptTerminalOutcome, { kind: "failed" }> & {
	deliveryFailure?: { cause: string; frameBytes: number };
};

/**
 * The broker indexed a session as live, but this process's Router holds no attachment for it
 * after the bounded reconcile window. A distinct type lets reattachment fall back to
 * `session.resume`, which re-proves the host and returns its exact endpoint authority.
 */
class RouterAttachmentMissingError extends AcpSdkAdapterError {
	constructor(sessionId: string) {
		super("unavailable", `ACP session ${sessionId} has no current Router attachment.`);
	}
}

/**
 * A prompt rejection that still carries the terminal's structured failure classification.
 * The ACP client sees only the code and message, but the first-turn retry gate must decide on
 * what the terminal actually proved — the failure's execution phase and its bounded origin
 * category — so settlement carries that classification instead of discarding it into a bare
 * `AcpSdkAdapterError` (review P1, issue #5574).
 */
export class AcpPromptFailureError extends AcpSdkAdapterError {
	readonly failure: SdkPromptFailedOutcome;
	constructor(failure: SdkPromptFailedOutcome) {
		super(failure.code, failure.message);
		this.failure = failure;
	}
}

/**
 * Recover the shared prompt-failure projection for a direct SDK rejection.
 *
 * A terminal frame normally reaches {@link AcpPromptFailureError} through
 * `#settlePrompt`, but a host may reject the `turn.prompt` control request
 * itself with `code: "prompt_failed"`. That path never has a terminal outcome
 * to retain, so translating the raw adapter error used to bypass
 * `promptFailureWireData` and publish only the bare `code`/`details` pair.
 * Keep the fallback deliberately narrow: only the two prompt terminal codes
 * are upgraded, and any optional provider classifier is re-validated before
 * it enters the existing classifier/projection seam.
 */
function promptFailureFromDirectError(error: unknown): SdkPromptFailedOutcome | undefined {
	if (error instanceof AcpPromptFailureError) return error.failure;
	let code: unknown;
	let providerCode: unknown;
	let phase: unknown;
	try {
		const candidate = error as {
			code?: unknown;
			providerCode?: unknown;
			transportFailure?: { providerCode?: unknown };
			phase?: unknown;
		};
		code = candidate?.code;
		const transport = candidate?.transportFailure?.providerCode;
		// A raw transport token is provider-supplied: it never selects the local refusal classifier.
		providerCode = candidate?.providerCode ?? (isProviderFailureCode(transport) ? transport : undefined);
		phase = candidate?.phase;
	} catch {
		return undefined;
	}
	if (code !== "prompt_failed" && code !== "prompt_deadline_exceeded") return undefined;
	return failedPromptOutcome({
		code,
		provenance: code === "prompt_deadline_exceeded" ? "deadline" : "agent_failed",
		...(isSafePromptFailureCode(providerCode) ? { providerCode } : {}),
		...(isSdkPromptFailurePhase(phase) ? { phase } : {}),
		evidence: {},
	});
}

/**
 * The wire projection of a prompt terminal's classification (issue #5615).
 *
 * `super(failure.code, failure.message)` above narrows the error to the generic
 * `prompt_failed` plus its fixed redacted message, so the classification the
 * terminal already computed used to die at the JSON-RPC boundary: an ACP client
 * saw only `-32603 {code, details}` and could not tell a transient provider blip
 * from a dead session without parsing English. These fields carry it across.
 *
 * `providerCode` is re-checked against the safe-token rule rather than trusted:
 * `terminalOutcome` accepts the host's `providerCode` on a `typeof` check alone,
 * and this is the first path that puts it on the wire, so an unbounded value is
 * dropped instead of becoming a leak of provider text (the redaction contract in
 * `sanitizePromptFailure`). A dropped or absent code is omitted, never nulled.
 */
export const OPERATOR_UPSTREAM_LABEL = "Upstream provider failure";
export const OPERATOR_UPSTREAM_SUFFIX = ": the model provider ended this turn.";
/**
 * `post_start` proves execution began, so tools may already have run and had effects before the
 * provider died. The wording therefore qualifies the turn rather than absolving the task: saying
 * the task was unaffected would assert something the bounded classifiers do not establish.
 */
export const OPERATOR_PARTIAL_WORK_NOTE =
	" Work this turn had already performed may have taken effect; check before retrying.";

/**
 * Operator-facing wording for a post-start terminal, assembled ONLY from bounded safe tokens: the
 * classifier `phase`, the `category`, and a `providerCode` that passes `isSafePromptFailureCode`.
 * Raw provider text never reaches this function and must never reach it.
 *
 * Gated on BOTH `phase === "post_start"` and `category === "provider_transport"`. A submission-phase
 * provider failure is rejected by the phase gate: nothing executed, so wording about a turn the
 * provider ended would describe an event that never occurred.
 *
 * It claims only what those tokens prove — that the upstream provider ended the turn — and says
 * nothing about whether the operator's work survived. `post_start` proves execution began, so the
 * wording qualifies that earlier work may already have taken effect instead of absolving the task.
 *
 * This is additive. The wire `code`/`details` pair and every `PROMPT_FAILURE_MESSAGE_*` constant
 * stay exactly as they are — pinned ACP core-v1 conformance asserts on them — so this wording
 * travels alongside the redacted message instead of repurposing it.
 *
 * It says NOTHING about the worktree, deliberately. Nothing on this path inspects the worktree, so
 * any sentence about uncommitted work would assert a check that never ran — reporting an
 * uninspected tree as clean is the absence-of-evidence-as-evidence-of-absence error, and an
 * operator who believed it would sweep work away. Silence is the only honest option until something
 * actually looks.
 *
 * Returns `undefined` for every other category: `phase` and `category` are already on the wire, so
 * restating them in prose tells an operator nothing they do not already have.
 */
export function postStartOperatorMessage(input: {
	phase: SdkPromptFailurePhase;
	category: SdkPromptFailureCategory;
	providerCode?: string;
}): string | undefined {
	// Phase first: a submission-phase provider failure never started executing, so wording about a
	// turn that ended mid-flight would describe something that did not happen. `phase` is a bounded
	// classifier already on the wire, so gating on it widens nothing.
	if (input.phase !== "post_start") return undefined;
	if (input.category !== "provider_transport") return undefined;
	const code = isSafePromptFailureCode(input.providerCode) ? ` (${input.providerCode})` : "";
	return `${OPERATOR_UPSTREAM_LABEL}${code}${OPERATOR_UPSTREAM_SUFFIX}${OPERATOR_PARTIAL_WORK_NOTE}`;
}

function promptFailureWireData(failure: SdkPromptFailedOutcome): Record<string, string> {
	// `operatorMessage` says, in words, what the classifier tokens already say in codes: that the
	// cause was an upstream provider problem rather than a failure of the operator's task. Built
	// only from those same bounded tokens, so it widens nothing that reaches the wire.
	const operatorMessage = postStartOperatorMessage({
		phase: failure.phase,
		category: failure.category,
		...(failure.providerCode === undefined ? {} : { providerCode: failure.providerCode }),
	});
	return {
		phase: failure.phase,
		category: failure.category,
		retryability: promptFailureRetryability(failure.category),
		...(isSafePromptFailureCode(failure.providerCode) ? { providerCode: failure.providerCode } : {}),
		...(failure.deliveryFailure
			? {
					reason: "delivery_failed",
					cause: failure.deliveryFailure.cause,
					frameBytes: String(failure.deliveryFailure.frameBytes),
				}
			: {}),
		...(operatorMessage === undefined ? {} : { operatorMessage }),
	};
}

/**
 * What an ACP `plan` update said the turn intended to do. Structural rather than the SDK's
 * `PlanEntry` so only the fields this evidence reads are depended on.
 */
type AcpPlanSnapshot = Array<{
	content: string;
	status: "pending" | "in_progress" | "completed";
	_meta?: { gjcTodoStatus?: unknown } | null;
}>;

/**
 * An abandoned prompt that still carries the plan its turn was working through (issue #5669).
 *
 * The watchdog settles a prompt whose host stopped producing frames, and that rejection used to
 * be a bare `AcpSdkAdapterError`: `{code, details}` and nothing else. A wrapper could not tell
 * "the agent finished" from "the agent stopped with work left", so an abandoned turn's unverified
 * diff was published as if it were complete. The last observed plan is the evidence that settles
 * that question, so settlement carries it instead of dropping it at the JSON-RPC boundary.
 */
export class AcpPromptAbandonedError extends AcpSdkAdapterError {
	readonly plan: AcpPlanSnapshot | undefined;
	constructor(code: string, message: string, plan: AcpPlanSnapshot | undefined) {
		super(code, message);
		this.plan = plan;
	}
}

/** Most pending plan entries that may reach the wire. */
const ACP_ABANDON_PLAN_MAX_ENTRIES = 10;
/** Longest one pending entry's text may be on the wire. */
const ACP_ABANDON_PLAN_MAX_CONTENT_CHARS = 200;

/**
 * Whether a plan entry describes work the turn never finished (issue #5669).
 *
 * An entry whose ACP status is `completed` can still be unfinished: ACP's `PlanEntryStatus` has no
 * `abandoned` member, so a task dropped via `/todo drop` is projected as `completed` for the
 * client's plan UI while the mapper keeps the internal status in `_meta.gjcTodoStatus`. Completion
 * evidence has to read that internal truth — reading the wire status alone would report a plan of
 * nothing but dropped tasks as a finished turn. `_meta` crosses a JSON boundary, so the internal
 * status is compared as `unknown` rather than asserted into a type.
 */
function planEntryUnfinished(entry: AcpPlanSnapshot[number]): boolean {
	return entry.status !== "completed" || entry._meta?.gjcTodoStatus === "abandoned";
}

/**
 * The wire projection of an abandoned prompt's plan (issue #5669).
 *
 * Plan text is model-authored, so it is bounded the same way `promptFailureWireData` bounds a
 * provider classifier: a capped number of entries, each capped in length, and never restated in
 * the human message. The counts are what a wrapper actually gates on; the contents are there so
 * the reader can name the unfinished steps without a log dive.
 *
 * An absent plan yields no keys at all. "No plan was ever observed" is not the same claim as
 * "the plan was complete", and a client must be able to tell them apart, so the fields are
 * omitted rather than nulled or reported as unknown.
 */
function promptAbandonWireData(plan: AcpPlanSnapshot | undefined): Record<string, string> {
	if (!plan) return {};
	const pending = plan.filter(planEntryUnfinished);
	return {
		planIncomplete: pending.length > 0 ? "true" : "false",
		planPendingCount: String(pending.length),
		planTotalCount: String(plan.length),
		planPending: JSON.stringify(
			pending
				.slice(0, ACP_ABANDON_PLAN_MAX_ENTRIES)
				.map(entry => entry.content.slice(0, ACP_ABANDON_PLAN_MAX_CONTENT_CHARS)),
		),
	};
}

/**
 * The startup-readiness failure class (issue #5574): the turn failed AFTER it started, with a
 * bounded provider/transport classifier — the signature of a host that accepted the turn before
 * its provider stream had finished coming up.
 *
 * Every other failure a `prompt_failed` terminal can carry is a genuine failure of this turn and
 * is surfaced rather than re-submitted, even when it happened to publish nothing: a provider
 * rejection (quota, refusal, 4xx), an agent runtime failure, a submission-phase rejection, or a
 * deadline. Without this class check, "started, no output" alone authorized a retry, so any such
 * rejection was silently re-run as a second turn (review P1).
 */
function isStartupReadinessFailure(error: unknown): boolean {
	if (!(error instanceof AcpPromptFailureError)) return false;
	const { failure } = error;
	return (
		failure.code === "prompt_failed" &&
		failure.provenance === "agent_failed" &&
		failure.phase === "post_start" &&
		failure.category === "provider_transport"
	);
}

function terminalOutcome(event: JsonObject): SdkPromptTerminalOutcome | undefined {
	const outcome = object(event.outcome);
	if (!outcome) return undefined;
	if (
		outcome.kind === "stopped" &&
		(outcome.reason === "end_turn" ||
			outcome.reason === "max_tokens" ||
			outcome.reason === "max_turn_requests" ||
			outcome.reason === "refusal" ||
			outcome.reason === "cancelled") &&
		(outcome.provenance === "agent" || outcome.provenance === "client_cancel")
	)
		return outcome as SdkPromptTerminalOutcome;
	if (
		outcome.kind === "failed" &&
		(outcome.code === "prompt_failed" || outcome.code === "prompt_deadline_exceeded") &&
		typeof outcome.message === "string" &&
		(outcome.provenance === "agent_failed" || outcome.provenance === "deadline")
	) {
		const failure = failedPromptOutcome({
			code: outcome.code,
			provenance: outcome.provenance,
			...(typeof outcome.providerCode === "string" ? { providerCode: outcome.providerCode } : {}),
			localRefusal: hasLocalRefusalEvidence(outcome),
			...(isSdkPromptFailurePhase(outcome.phase) ? { phase: outcome.phase } : {}),
			evidence: {},
		});
		const delivery = object(event.error);
		if (
			delivery?.code === "delivery_failed" &&
			isSafePromptFailureCode(delivery.cause) &&
			typeof delivery.frameBytes === "number" &&
			Number.isSafeInteger(delivery.frameBytes) &&
			delivery.frameBytes >= 0
		) {
			const classified: SdkPromptFailedOutcome = {
				...failure,
				deliveryFailure: { cause: delivery.cause, frameBytes: delivery.frameBytes },
			};
			return classified;
		}
		return failure;
	}
	return undefined;
}

export type TranscriptReplayBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * The production transcript query exposes durable `{ body, textSummary }`
 * entries, not an ACP-shaped `content` array. Historical session JSONL has no
 * recoverable image bytes, so replay exposes that boundary rather than
 * pretending images were restored.
 */
export interface TranscriptReplayContent {
	blocks: TranscriptReplayBlock[];
	images: { available: false; reason: "historical_transcript_images_unavailable" };
}

/** Machine-readable reason replay could not restore a transcript entry. */
export type TranscriptReplaySkipReason = "transcript_body_unavailable" | "transcript_tool_call_unavailable";

/**
 * Replay decides per entry. An entry whose production body is missing is not
 * replayable, and the caller reports that boundary instead of failing the whole
 * load; fabricating an empty body would replay a message that never existed.
 */
export type TranscriptReplayEntry =
	| { replayable: true; content: TranscriptReplayContent }
	| { replayable: false; reason: TranscriptReplaySkipReason };

export function transcriptReplayContent(entry: unknown): TranscriptReplayEntry {
	const record = object(entry);
	if (typeof record?.body !== "string") return { replayable: false, reason: "transcript_body_unavailable" };
	return {
		replayable: true,
		content: {
			blocks: record.body.length > 0 ? [{ type: "text", text: record.body }] : [],
			images: { available: false, reason: "historical_transcript_images_unavailable" },
		},
	};
}

/**
 * `transcript.list` answers an entry larger than one page with a body-less row
 * `{ id, error: { code: "item_too_large" }, continuations }`. Each continuation is a
 * `Q23` (`resource.body`) descriptor for one indexed string field of that entry, so
 * the row is a pointer to the largest message in the session rather than a broken
 * entry. Replay follows it instead of dropping the message.
 */
export interface TranscriptContinuation {
	query: string;
	resourceKind: string;
	resourceId: string;
	revision: string;
	itemId: string;
	field: string;
}

/** Fields replay consumes; `textSummary` and the rest stay unread so recovery costs one query per used field. */
const RECOVERABLE_TRANSCRIPT_FIELDS = ["role", "body", "content", "toolCallId", "toolName", "isError"] as const;

/** Stands in for a tool result whose transcript entry replay could not restore. */
const TRANSCRIPT_TOOL_RESULT_UNAVAILABLE = "The transcript entry holding this tool result could not be replayed.";

/** Stands in for a tool call the transcript never recorded a result for. */
const TRANSCRIPT_TOOL_CALL_UNRESOLVED = "The session transcript ends without a result for this tool call.";

/** Stands in for a tool call replay abandoned before it could read back a result. */
const TRANSCRIPT_REPLAY_INTERRUPTED = "Transcript replay stopped before this tool call reached a result.";

/**
 * The published tool calls a replay cleanup pass could not close, with the frame failures
 * that refused them. `#replaySession` reads `unclosedToolCallIds` to name every stranded
 * call in the `session/load` rejection, so a close that could not happen is reported to the
 * caller instead of being discarded with the session record.
 */
interface UnclosedReplayToolCalls {
	unclosedToolCallIds: string[];
	failures: unknown[];
}
function decodeTranscriptContinuation(field: string, body: string): unknown {
	if (field !== "content" && field !== "isError") return body;
	try {
		const value: unknown = JSON.parse(body);
		if (field === "content") return Array.isArray(value) ? value : undefined;
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
}

export function transcriptContinuations(entry: unknown): TranscriptContinuation[] {
	const record = object(entry);
	if (!Array.isArray(record?.continuations)) return [];
	const descriptors: TranscriptContinuation[] = [];
	for (const value of record.continuations) {
		const candidate = object(value);
		if (
			typeof candidate?.query !== "string" ||
			typeof candidate.resourceKind !== "string" ||
			typeof candidate.resourceId !== "string" ||
			typeof candidate.revision !== "string" ||
			typeof candidate.itemId !== "string" ||
			typeof candidate.field !== "string"
		)
			continue;
		descriptors.push({
			query: candidate.query,
			resourceKind: candidate.resourceKind,
			resourceId: candidate.resourceId,
			revision: candidate.revision,
			itemId: candidate.itemId,
			field: candidate.field,
		});
	}
	return descriptors;
}

type ReceivedSdkEvent = {
	event: JsonObject;
	/** Event payload accepted by the ACP event mapper, when this is an agent-wire frame. */
	wirePayload?: JsonObject;
};

/**
 * Native session hosts emit `activity` directly; test-only/legacy adapters may
 * wrap agent-wire events in `{ type: "event", payload }`. Normalize both
 * without treating notification-specific frames as agent lifecycle truth.
 */
function receivedSdkEvent(frame: JsonObject): ReceivedSdkEvent | undefined {
	if (frame.type === "activity") return undefined;
	if (frame.type === "agent_start" || frame.type === "agent_end" || frame.type === "agent_failed")
		return { event: frame };
	if (frame.type !== "event") return undefined;
	const payload = object(frame.payload);
	if (!payload) return undefined;
	const replayPayload = object(payload.payload);
	const event = object(payload.event) ?? replayPayload ?? payload;
	if (typeof event.type !== "string") return undefined;
	return {
		event,
		...(object(payload.event) ? { wirePayload: payload } : {}),
	};
}

const ROUTER_PASSTHROUGH_FRAME_TYPES = new Set([
	"hello",
	"server_hello",
	"reverse_request",
	"reverse_response",
	"reverse_cancel",
	"reverse_request_cancel",
	"reverse_request_cancelled",
]);

function acpFrameFromRouted(frame: SessionRouterFrame, attachmentSessionId: string): JsonObject {
	if (
		frame.body.type === "activity" ||
		frame.body.type === "agent_start" ||
		frame.body.type === "agent_end" ||
		frame.body.type === "agent_failed"
	)
		return { ...frame.body, routerSessionId: attachmentSessionId };
	if (typeof frame.body.type === "string" && ROUTER_PASSTHROUGH_FRAME_TYPES.has(frame.body.type))
		return { ...frame.body, routerSessionId: attachmentSessionId };
	const connectionId = typeof frame.body.connectionId === "string" ? frame.body.connectionId : undefined;
	return {
		type: "event",
		routerSessionId: attachmentSessionId,
		...(frame.name === undefined ? {} : { kind: frame.name }),
		...(frame.sessionId === undefined ? {} : { sessionId: frame.sessionId }),
		...(frame.commandId === undefined ? {} : { commandId: frame.commandId }),
		...(frame.turnId === undefined ? {} : { turnId: frame.turnId }),
		...(connectionId === undefined ? {} : { connectionId }),
		payload: frame.body,
	};
}

/**
 * Author of the message a `message_start`/`message_end` frame carries. The host echoes the
 * user prompt and every tool result back through the same events, so only `"assistant"`
 * proves a model call answered.
 */
function frameMessageRole(event: JsonObject | undefined): string | undefined {
	const role = object(event?.message)?.role;
	return typeof role === "string" ? role : undefined;
}

function frameMessageHasToolCall(event: JsonObject | undefined): boolean {
	const content = object(event?.message)?.content;
	if (!Array.isArray(content)) return false;
	return content.some(block => {
		const value = object(block);
		return value?.type === "toolCall" || value?.type === "tool_use";
	});
}

const ACP_CONFIG_OPTIONS = [
	{ id: MODEL_CONFIG_ID, name: "Model", category: "model", options: [] },
	{ id: THINKING_CONFIG_ID, name: "Thinking", category: "thought_level", options: [] },
	{
		id: "steeringMode",
		name: "Steering queue",
		options: [
			{ value: "all", name: "All" },
			{ value: "one-at-a-time", name: "One at a time" },
		],
	},
	{
		id: "followUpMode",
		name: "Follow-up queue",
		options: [
			{ value: "all", name: "All" },
			{ value: "one-at-a-time", name: "One at a time" },
		],
	},
	{
		id: "toolInterruptPolicy",
		name: "Tool interrupt policy",
		options: [
			{ value: "abort_tools", name: "Abort running tools" },
			{ value: "finish_tools", name: "Finish running tools" },
		],
	},
] as const;

const ACP_CONFIG_CONTROL_OPERATIONS: Record<string, string> = {
	steeringMode: "queue.steering_mode.set",
	followUpMode: "queue.follow_up_mode.set",
	toolInterruptPolicy: "queue.tool_interrupt_policy.set",
};

function configValues(query: unknown): Map<string, string> {
	const values = new Map<string, string>();
	for (const item of pageItems(query)) {
		const record = object(item);
		if (!record) continue;
		if (typeof record.id === "string" && typeof record.value === "string") {
			values.set(record.id, record.value);
			continue;
		}
		for (const [id, value] of Object.entries(record)) {
			if (typeof value === "string") values.set(id, value);
		}
	}
	return values;
}

/** Older reusable hosts omit this default-enabled setting; explicit false still disables it. */
function isInlineSkillDiscoveryEnabled(configQuery: unknown): boolean {
	const setting = configValues(configQuery).get("enableSkillCommands");
	return setting === undefined || setting === "true";
}

/** Cheap pre-check so prompts without a `/skill:` token never pay for config or skill queries. */
function hasInlineSkillTokenCandidate(text: string, multipleBlocks: boolean): boolean {
	return (multipleBlocks || !text.startsWith("/")) && /(?:^|\s)\/skill:\S/i.test(text);
}

/**
 * Recover a session-scoped preset only when the host's current model carries
 * the synthetic profile namespace. A plain `modelPreset` value may be the
 * persisted default and is therefore insufficient to identify an active
 * profile, especially when attaching through the base ACP provider.
 */
export function activeModelPresetFromConfig(query: unknown): string | undefined {
	const values = configValues(query);
	const model = values.get(MODEL_CONFIG_ID);
	const preset = values.get(MODEL_PRESET_CONFIG_KEY);
	const prefix = `${SYNTHETIC_PROVIDER_ID}/`;
	if (!model?.startsWith(prefix) || !preset) return undefined;
	const syntheticPreset = model.slice(prefix.length);
	return syntheticPreset === preset ? syntheticPreset : undefined;
}

function modelPresetConfigOptions(query: unknown, current: string): { value: string; name: string }[] {
	const options = new Map<string, string>();
	for (const item of pageItems(query)) {
		const profile = object(item);
		if (!profile || typeof profile.id !== "string") continue;
		if (profile.available === false && profile.id !== current) continue;
		options.set(profile.id, typeof profile.displayName === "string" ? profile.displayName : profile.id);
	}
	if (current === ACP_CUSTOM_MODEL_PRESET) options.set(ACP_CUSTOM_MODEL_PRESET, "Custom (current model)");
	else if (!options.has(current)) options.set(current, current);
	return [...options].map(([value, name]) => ({ value, name }));
}

export interface AcpDefaultModelSelection {
	id: string;
	thinkingLevel?: string;
}

/**
 * Extract the configured default model selection from a `model.roles.get` response.
 * Prefers a resolved effective model and its thinking level, then the concrete
 * `modelRoles.default` selector. Returns undefined when no concrete model is configured.
 */
export function acpDefaultModelSelectionFromRoles(query: unknown): AcpDefaultModelSelection | undefined {
	const response = object(query);
	const result = object(response?.result) ?? response;
	if (!result) return undefined;
	const roleRows: unknown[] = [];
	if (Array.isArray(result.roles)) roleRows.push(...result.roles);
	const defaults = object(result.defaults);
	if (Array.isArray(defaults?.roles)) roleRows.push(...defaults.roles);
	const concreteSelector = (value: unknown): string | undefined => {
		const selector = Array.isArray(value) ? value[0] : value;
		return typeof selector === "string" && selector.trim().length > 0 ? selector.trim() : undefined;
	};
	const nonEmpty = (value: unknown): string | undefined =>
		typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
	let configured: string | undefined;
	for (const raw of roleRows) {
		const row = object(raw);
		if (row?.role !== "default") continue;
		const effective = object(row.effective);
		const provider = nonEmpty(effective?.provider);
		const modelId = nonEmpty(effective?.modelId);
		if (provider && modelId) {
			const thinkingLevel = nonEmpty(effective?.thinkingLevel);
			return { id: `${provider}/${modelId}`, ...(thinkingLevel ? { thinkingLevel } : {}) };
		}
		if (row.target !== undefined && row.target !== "modelRoles") continue;
		configured ??= concreteSelector(row.configured) ?? concreteSelector(row.global);
	}
	if (!configured) return undefined;
	const parsed = parseModelString(configured);
	if (!parsed) return { id: configured };
	return {
		id: `${parsed.provider}/${parsed.id}`,
		...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
	};
}

/**
 * Extract the configured default model selector from a `model.roles.get` response.
 * Includes a concrete thinking suffix when the role resolves an explicit level.
 */
export function acpDefaultModelSelectorFromRoles(query: unknown): string | undefined {
	const selection = acpDefaultModelSelectionFromRoles(query);
	if (!selection) return undefined;
	return selection.thinkingLevel ? `${selection.id}:${selection.thinkingLevel}` : selection.id;
}

function hasCatalogModelProfile(query: unknown, profileId: string): boolean {
	for (const item of pageItems(query)) {
		const profile = object(item);
		if (profile && typeof profile.id === "string" && profile.id === profileId) return true;
	}
	return false;
}

function modelConfigOptions(
	query: unknown,
	current: string | undefined,
	activeProviders?: ReadonlySet<string>,
): { value: string; name: string }[] {
	const options = new Map<string, string>();
	for (const item of pageItems(query)) {
		const model = object(item);
		if (!model || typeof model.provider !== "string" || typeof model.id !== "string") continue;
		// The reserved `gajae-code` namespace is a logical facade, not a real
		// active provider: the Q10 projection already availability-filters the
		// synthetic rows, so the Q29 provider filter must not drop them.
		if (
			activeProviders !== undefined &&
			model.provider !== SYNTHETIC_PROVIDER_ID &&
			!activeProviders.has(model.provider)
		)
			continue;
		const value = `${model.provider}/${model.id}`;
		options.set(value, typeof model.name === "string" ? model.name : value);
	}
	if (current && !options.has(current)) options.set(current, current);
	return [...options].map(([value, name]) => ({ value, name }));
}
const MAX_ACTIVE_PROVIDER_PAGES = 100;

/**
 * Unsupported-query compatibility fallback. Session hosts without
 * `providers.list/active` reject the unknown named query as either
 * `operation_not_session_owned` (host knows the registry but not the query)
 * or `invalid_request` (pre-Q29 host that predates the registry entry). Both
 * keep the full catalog authoritative on the first page; every other failure
 * mode fails closed so the active-provider contract is never silently
 * widened.
 */
function isUnsupportedQueryError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		((error as { code?: unknown }).code === "operation_not_session_owned" ||
			(error as { code?: unknown }).code === "invalid_request")
	);
}

function queryPage(query: unknown): { items?: unknown; complete?: unknown; continuationCursor?: unknown } | undefined {
	const response = object(query);
	const result = object(response?.result) ?? response;
	return object(result?.page);
}

/**
 * Collect every page of `providers.list/active` (Q29, GJC >= 0.12.8) and
 * return the providers with usable stored credentials or credentialless
 * connection kinds, mirroring the TUI model picker's
 * `modelRegistry.getAvailable()`. The openwebui-gjc-adapter applies the same
 * filter to `/v1/models`. Q29 pages are byte-bounded and can span multiple
 * pages when custom provider ids inflate the payload, so all pages are
 * consumed before the provider set is built. Returns undefined only when the
 * session host rejects the query with `operation_not_session_owned`; any
 * other query failure or malformed page is thrown.
 */
export async function collectActiveProviderIds(
	adapter: Pick<AcpSdkAdapter, "query">,
	options?: { timeoutMs?: number; deadline?: number },
): Promise<ReadonlySet<string> | undefined> {
	const providers = new Set<string>();
	let cursor: string | undefined;
	for (let pageCount = 0; pageCount < MAX_ACTIVE_PROVIDER_PAGES; pageCount++) {
		let response: unknown;
		try {
			response = await adapter.query("providers.list/active", {}, cursor, options);
		} catch (error) {
			if (cursor === undefined && isUnsupportedQueryError(error)) return undefined;
			throw error;
		}
		const page = queryPage(response);
		if (!page) throw new AcpSdkAdapterError("protocol_error", "providers.list/active returned no page.");
		const items = page.items;
		if (!Array.isArray(items))
			throw new AcpSdkAdapterError("protocol_error", "providers.list/active returned a malformed page.");
		for (const item of items) {
			const record = object(item);
			if (!record || typeof record.provider !== "string") continue;
			const connectionKind = record.connectionKind;
			if (connectionKind === "credential" || connectionKind === "credentialless") providers.add(record.provider);
		}
		if (page.complete === true) return providers;
		if (typeof page.continuationCursor !== "string")
			throw new AcpSdkAdapterError(
				"protocol_error",
				"providers.list/active page is incomplete without a continuation cursor.",
			);
		cursor = page.continuationCursor;
	}
	throw new AcpSdkAdapterError("protocol_error", "providers.list/active exceeded the page budget.");
}
const MAX_MODEL_CATALOG_PAGES = 100;

/**
 * Validate one `models.list/current` response and return its page. The SDK pages
 * Q10 at a fixed byte target (256 KiB), which a fully configured catalog can
 * exceed, so every page shape failure fails closed instead of silently dropping
 * models the active-provider filter would need.
 */
interface ModelCatalogPage {
	items: unknown[];
	complete?: unknown;
	continuationCursor?: unknown;
}

function requireCatalogPage(response: unknown): ModelCatalogPage {
	const page = queryPage(response);
	if (!page) throw new AcpSdkAdapterError("protocol_error", "models.list/current returned no page.");
	if (!Array.isArray(page.items))
		throw new AcpSdkAdapterError("protocol_error", "models.list/current returned a malformed page.");
	return page as ModelCatalogPage;
}

async function collectModelCatalogContinuation(
	adapter: Pick<AcpSdkAdapter, "query">,
	firstPage: ModelCatalogPage,
	options?: { timeoutMs?: number; deadline?: number },
): Promise<unknown[]> {
	if (firstPage.complete === true) return [];
	if (typeof firstPage.continuationCursor !== "string")
		throw new AcpSdkAdapterError(
			"protocol_error",
			"models.list/current page is incomplete without a continuation cursor.",
		);
	let cursor: string | undefined = firstPage.continuationCursor;
	const items: unknown[] = [];
	// Page 1 was already consumed by the caller, so the remaining budget is one shorter.
	for (let pageCount = 1; pageCount < MAX_MODEL_CATALOG_PAGES; pageCount++) {
		const response = await adapter.query("models.list/current", {}, cursor, options);
		const page = requireCatalogPage(response);
		items.push(...page.items);
		if (page.complete === true) return items;
		if (typeof page.continuationCursor !== "string")
			throw new AcpSdkAdapterError(
				"protocol_error",
				"models.list/current page is incomplete without a continuation cursor.",
			);
		cursor = page.continuationCursor;
	}
	throw new AcpSdkAdapterError("protocol_error", "models.list/current exceeded the page budget.");
}

/**
 * Collect the model catalog (Q10) and the active-provider set (Q29) under one
 * credential ordering. Assembling the first Q10 page is what finalizes host-side
 * credential state — expired or invalid OAuth credentials are refreshed or
 * disabled while that snapshot is built, and continuation pages replay the
 * frozen revision without further side effects — so Q29 must not start until
 * page 1 has resolved. Starting both together would let Q29 snapshot pre-refresh
 * credential state and mix catalog rows and provider availability from different
 * credential states. After page 1, the provider walk overlaps the remaining
 * catalog pages instead of adding its latency after them.
 */
export async function collectModelCatalogAndActiveProviders(
	adapter: Pick<AcpSdkAdapter, "query">,
	options?: { timeoutMs?: number; deadline?: number },
): Promise<{ modelCatalog: unknown; activeProviders: ReadonlySet<string> | undefined }> {
	const firstResponse = await adapter.query("models.list/current", {}, undefined, options);
	const firstPage = requireCatalogPage(firstResponse);
	const [remaining, activeProviders] = await Promise.all([
		collectModelCatalogContinuation(adapter, firstPage, options),
		collectActiveProviderIds(adapter, options),
	]);
	return {
		modelCatalog: { result: { page: { items: [...firstPage.items, ...remaining] } } },
		activeProviders,
	};
}

const THINKING_CONFIG_OPTIONS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"].map(
	value => ({
		value,
		name: value,
	}),
);

function thinkingConfigOptions(query: unknown, currentModel: string | undefined): { value: string; name: string }[] {
	if (!currentModel) return THINKING_CONFIG_OPTIONS;
	const separator = currentModel.indexOf("/");
	if (separator <= 0 || separator === currentModel.length - 1) return THINKING_CONFIG_OPTIONS;
	const provider = currentModel.slice(0, separator);
	const id = currentModel.slice(separator + 1);
	const model = pageItems(query)
		.map(item => object(item))
		.find(item => item?.provider === provider && item.id === id);
	const validLevels = object(model?.thinking)?.validLevels;
	if (!Array.isArray(validLevels) || validLevels.length === 0) return THINKING_CONFIG_OPTIONS;
	const levels = validLevels.filter((value): value is string => typeof value === "string");
	return levels.length === 0 ? THINKING_CONFIG_OPTIONS : levels.map(value => ({ value, name: value }));
}

/** Maps live canonical SDK config and the selected model catalog into the ACP 1.2.1 session state surface. */
export function acpSessionStateFromConfig(
	query: unknown,
	modelCatalogQuery?: unknown,
	modelPreset?: string,
	activeProviders?: ReadonlySet<string>,
) {
	const values = configValues(query);
	const useModelPresets = modelPreset !== undefined;
	const currentModeId = values.get(MODE_CONFIG_ID) === ACP_PLAN_MODE_ID ? ACP_PLAN_MODE_ID : ACP_DEFAULT_MODE_ID;
	const thinkingOptions = thinkingConfigOptions(modelCatalogQuery, values.get(MODEL_CONFIG_ID));
	return {
		configOptions: [
			{
				id: MODE_CONFIG_ID,
				name: "Mode",
				category: "mode" as const,
				type: "select" as const,
				currentValue: currentModeId,
				options: [
					{ value: ACP_DEFAULT_MODE_ID, name: "Default" },
					{ value: ACP_PLAN_MODE_ID, name: "Plan" },
				],
			},
			...ACP_CONFIG_OPTIONS.flatMap(option => {
				const value =
					option.id === MODEL_CONFIG_ID && useModelPresets
						? (values.get(MODEL_PRESET_CONFIG_KEY) ?? ACP_CUSTOM_MODEL_PRESET)
						: values.get(option.id);
				if (value === undefined) return [];
				const options =
					option.id === MODEL_CONFIG_ID
						? useModelPresets
							? modelPresetConfigOptions(modelCatalogQuery, value)
							: modelConfigOptions(modelCatalogQuery, value, activeProviders)
						: option.id === THINKING_CONFIG_ID
							? thinkingOptions
							: [...option.options];
				return [
					{
						...option,
						...(option.id === MODEL_CONFIG_ID && useModelPresets ? { name: "Preset" } : {}),
						type: "select" as const,
						currentValue: value,
						options,
					},
				];
			}),
		],
		modes: {
			availableModes: [
				{ id: ACP_DEFAULT_MODE_ID, name: "Default" },
				{ id: ACP_PLAN_MODE_ID, name: "Plan" },
			],
			currentModeId,
		},
	};
}

/** Recognize a complete ACP skill command or a single known inline skill token. */
export function acpSkillInvocation(
	blocks: PromptRequest["prompt"],
	inlineSkills?: ReadonlyMap<string, { name: string }>,
): { name: string; args: string } | undefined {
	if (!blocks.every(block => block.type === "text")) return undefined;
	const rawText = blocks.map(block => block.text).join("\n");
	const text = rawText.trim();
	const match = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
	if (blocks.length === 1 && match?.[1]) return { name: match[1], args: match[2]?.trim() ?? "" };
	if ((blocks.length === 1 && text.startsWith("/")) || !inlineSkills) return undefined;
	const invocations = parseSkillInvocations(rawText, inlineSkills);
	if (invocations.length !== 1) return undefined;
	const invocation = invocations[0];
	if (!invocation) return undefined;
	return { name: invocation.skill.name, args: invocation.args };
}

/**
 * Recognize the builtin `/progress` command only when it is the complete, single text
 * prompt. Like the TUI (`allowArgs: false`), `/progress <args>` is not the command.
 */
export function isAcpProgressCommand(blocks: PromptRequest["prompt"]): boolean {
	return blocks.length === 1 && blocks[0]?.type === "text" && blocks[0].text.trim() === "/progress";
}

/** Render the `session.progress` query result as the plain-text `/progress` view. */
export function acpProgressReportText(query: unknown): string {
	const snapshot = object(pageItems(query)[0]);
	if (snapshot?.schema !== PROJECT_PROGRESS_SNAPSHOT_SCHEMA)
		throw new AcpSdkAdapterError("unavailable", "SDK session.progress response omitted the progress snapshot.");
	return renderProgressSnapshot(snapshot as unknown as ProjectProgressSnapshot).join("\n");
}

/** Convert every ACP prompt block the agent advertises without silently discarding context. */
export function acpPromptPayload(blocks: PromptRequest["prompt"]): {
	text: string;
	images: Array<{ data: string; mimeType: string }>;
} {
	const text: string[] = [];
	const images: Array<{ data: string; mimeType: string }> = [];
	for (const block of blocks) {
		switch (block.type) {
			case "text":
				text.push(block.text);
				break;
			case "image":
				images.push({ data: block.data, mimeType: block.mimeType });
				break;
			case "resource_link":
				text.push(
					[
						`[Resource: ${block.name}]`,
						`URI: ${block.uri}`,
						...(block.title ? [`Title: ${block.title}`] : []),
						...(block.description ? [block.description] : []),
						...(block.mimeType ? [`MIME: ${block.mimeType}`] : []),
						...(typeof block.size === "number" ? [`Size: ${block.size}`] : []),
					].join("\n"),
				);
				break;
			case "resource": {
				const resource = block.resource;
				if ("text" in resource) {
					text.push(
						[
							`[Resource: ${resource.uri}]`,
							...(resource.mimeType ? [`MIME: ${resource.mimeType}`] : []),
							resource.text,
						].join("\n"),
					);
					break;
				}
				const mimeType = resource.mimeType ?? "application/octet-stream";
				if (!mimeType.startsWith("image/"))
					throw new AcpSdkAdapterError(
						"unsupported_content",
						`Unsupported embedded resource MIME type: ${mimeType}`,
					);
				images.push({ data: resource.blob, mimeType });
				break;
			}
			case "audio":
				throw new AcpSdkAdapterError("unsupported_content", "ACP audio prompts are not supported.");
			default:
				throw new AcpSdkAdapterError("unsupported_content", "Unsupported ACP prompt content.");
		}
	}
	if (text.length === 0 && images.length === 0)
		throw new AcpSdkAdapterError("invalid_input", "Prompt must not be empty.");
	return { text: text.join("\n"), images };
}

/**
 * `AcpSdkAdapterError.code` is an internal string, but the SDK only derives a
 * JSON-RPC code from a `RequestError`. Everything else collapses to an opaque
 * `-32603 Internal error`, which hides the reason and defeats client-side
 * recovery (an ACP client cannot see that it must authenticate). Map the codes
 * that have a defined ACP/JSON-RPC counterpart onto a real `RequestError`.
 */
export function acpRequestFailure(error: unknown): unknown {
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	if (typeof code !== "string") return error;
	const message = error instanceof Error ? error.message : code;
	// ACP clients render `data.details` after the JSON-RPC message. The MCP launch
	// diagnostic is already the complete additional message, so repeating it in
	// `details` produces `Internal error: X.: X.` on the wire.
	const duplicateMcpLaunchDetails =
		code === "unavailable" && message.startsWith("MCP server request failed to start (");
	// A prompt terminal additionally publishes its classification (issue #5615). The
	// spread is empty for every other error, so their payloads are byte-identical to
	// before. `code`/`details` and the JSON-RPC code itself are untouched either way:
	// this enriches `data`, it does not restate the redacted message.
	const promptFailure = promptFailureFromDirectError(error);
	const data =
		promptFailure !== undefined
			? { code, ...(duplicateMcpLaunchDetails ? {} : { details: message }), ...promptFailureWireData(promptFailure) }
			: { code, ...(duplicateMcpLaunchDetails ? {} : { details: message }) };
	if (typeof error === "object" && error !== null && (error as { admitted?: unknown }).admitted === false)
		Object.assign(data, { admitted: false });
	// An abandoned prompt additionally publishes the plan it never finished (issue #5669).
	// Same rule as above: `code`/`details` and the JSON-RPC code are untouched, and an abandon
	// that observed no plan adds no keys, so its payload stays byte-identical to before.
	if (error instanceof AcpPromptAbandonedError) Object.assign(data, promptAbandonWireData(error.plan));
	// A session refusal that carries operator text (for example a transcript another
	// process changed) publishes it under the same `data.operatorMessage` key prompt
	// terminals use (#5615). `code`/`details` and the JSON-RPC message are untouched.
	const operatorMessage = findOperatorMessage(error);
	if (operatorMessage !== undefined) Object.assign(data, { operatorMessage });
	// A resume the broker refused because another process holds the session names that process
	// (surface and pid) beside the code, as the broker reported it.
	const holder =
		code === "live_session" && error instanceof SdkClientError
			? sessionOwnerHolderSummary(object(error.details)?.holder)
			: undefined;
	if (holder !== undefined) Object.assign(data, { holder });
	switch (code) {
		case "authentication_failed":
			return RequestError.authRequired(data, message);
		// `not_found` stays -32603 with its discriminator in `data`: ACP's
		// `resourceNotFound` (-32002) is a URI-addressed resource error, and an unknown
		// session id is not a resource URI. Pinned ACP core-v1 conformance also requires
		// -32603/-32000 for a prompt against an unknown session.
		case "invalid_input":
		case "unsupported":
		case "unsupported_content":
			return RequestError.invalidParams(data, message);
		default:
			// The remaining internal codes (conflict, unavailable, busy, …) have no ACP
			// counterpart and stay -32603. Keep the discriminator in `data` so a client can
			// branch on retry/reconnect instead of parsing an English message. `prompt_failed`
			// and `prompt_deadline_exceeded` land here and keep -32603 by design: pinned ACP
			// core-v1 conformance expects -32603/-32000 for this class, so the added
			// classification travels in `data` rather than in a renumbered code.
			return RequestError.internalError(data, message);
	}
}

/**
 * Registers the permission reverse channel whenever a form-less client needs
 * to answer selector asks. The permission mode (prompt vs allow) only gates
 * tool-authorization prompts via `permission_mode.set`; workflow questions
 * still need a channel, so form-less clients always get the permission
 * capability and the bus installs the permission-backed ask source on it.
 */
export function acpProviderRegistrations(
	capabilities: ClientCapabilities | undefined,
	env: NodeJS.ProcessEnv = process.env,
): AcpProviderRegistration[] {
	return [
		// `fs.readTextFile` and `fs.writeTextFile` are independently optional, so the
		// advertised methods travel with the lease instead of being inferred as both.
		...(capabilities?.fs?.readTextFile || capabilities?.fs?.writeTextFile
			? [
					{
						capability: "fs",
						definitions: [
							...(capabilities.fs.readTextFile ? [{ name: "fs.readTextFile" }] : []),
							...(capabilities.fs.writeTextFile ? [{ name: "fs.writeTextFile" }] : []),
						],
					},
				]
			: []),
		...(capabilities?.terminal ? [{ capability: "terminal", definitions: [] }] : []),
		...(resolveAcpPermissionMode(capabilities, env) === "prompt" || !capabilities?.elicitation?.form
			? [{ capability: "permission", definitions: [] }]
			: []),
		...(capabilities?.elicitation?.form ? [{ capability: "ui", definitions: [] }] : []),
	];
}

const ACP_PERMISSION_OPTION_KINDS: ReadonlySet<string> = new Set([
	"allow_once",
	"allow_always",
	"reject_once",
	"reject_always",
]);
const MAX_ACP_PERMISSION_COMMENT_CHARS = 4096;

export function createAcpReverseConnection(connection: AcpClientPeer, sessionId: string): AcpReverseConnection {
	const methods: Record<string, string> = {
		request: "session/request_permission",
		"permission.request": "session/request_permission",
		"fs.readTextFile": "fs/read_text_file",
		"fs.writeTextFile": "fs/write_text_file",
		"terminal.create": "terminal/create",
		"ui.elicit": "elicitation/create",
	};
	return {
		request: async (
			method: string,
			params: JsonObject,
			options?: { cancellationSignal?: AbortSignal },
		): Promise<unknown> => {
			const name = methods[method];
			if (!name)
				throw new AcpSdkAdapterError("acp_reverse_unavailable", `ACP reverse method is unavailable: ${method}`);
			const rawRequest = (connection as unknown as Record<string, unknown>).request;
			if (typeof rawRequest !== "function")
				throw new AcpSdkAdapterError("acp_reverse_unavailable", "ACP reverse request surface is unavailable.");
			const result = await (
				rawRequest as (
					method: string,
					input: JsonObject,
					options?: { cancellationSignal?: AbortSignal },
				) => Promise<unknown>
			).call(connection, name, { ...params, sessionId }, options);
			// ACP clients answer `session/request_permission` with the spec-shaped
			// `RequestPermissionResponse` `{ outcome: { outcome, optionId } }`, while the
			// SDK permission-provider contract is the flat decision `{ outcome, optionId }`.
			// Normalize the outer wrapper (accepting the flat legacy shape as well) so
			// permission-gated tool calls resolve instead of failing as an invalid response.
			const response = object(result);
			if (name === "session/request_permission" && response) {
				const decision = object(response.outcome) ?? response;
				if (decision.outcome === "cancelled") return { outcome: "cancelled" };
				if (decision.outcome === "selected" && typeof decision.optionId === "string") {
					const decisionMeta = object(decision._meta);
					const responseMeta = object(response._meta);
					const rawComment =
						typeof decision.comment === "string"
							? decision.comment
							: typeof decisionMeta?.comment === "string"
								? decisionMeta.comment
								: typeof responseMeta?.comment === "string"
									? responseMeta.comment
									: undefined;
					const comment = rawComment?.slice(0, MAX_ACP_PERMISSION_COMMENT_CHARS);
					return {
						outcome: "selected",
						optionId: decision.optionId,
						...(typeof decision.kind === "string" && ACP_PERMISSION_OPTION_KINDS.has(decision.kind)
							? { kind: decision.kind }
							: {}),
						...(comment === undefined ? {} : { comment }),
					};
				}
			}
			return result;
		},
	};
}

/** Maps ACP permission handling to the session's canonical SDK policy. */
export async function applyAcpPermissionMode(
	adapter: Pick<AcpSdkAdapter, "control">,
	capabilities: ClientCapabilities | undefined,
	env: NodeJS.ProcessEnv = process.env,
	requestOptions?: { timeoutMs?: number; deadline?: number },
): Promise<void> {
	const mode = resolveAcpPermissionMode(capabilities, env);
	await adapter.control("permission_mode.set", { mode: mode === "prompt" ? "prompt" : "allow" }, requestOptions);
}

/** Applies CLI-provided ACP startup settings through SDK controls before session exposure. */
export async function applyAcpStartupOptions(
	adapter: Pick<AcpSdkAdapter, "setModel" | "control">,
	options: AcpStartupOptions | undefined,
	requestOptions?: { timeoutMs?: number; deadline?: number },
): Promise<void> {
	if (options?.modelId) {
		const result = await adapter.setModel(options.modelId, requestOptions);
		if (object(result)?.changed === false)
			throw new AcpSdkAdapterError(
				"unavailable",
				`Startup model "${options.modelId}" is unavailable for this session.`,
			);
	}
	if (options?.thinkingLevel) {
		await adapter.control("thinking.set", { level: options.thinkingLevel }, requestOptions);
	}
}

type SessionStateCatalog = {
	mode: "preset" | "model";
	modelCatalog: unknown;
	activeProviders: ReadonlySet<string> | undefined;
};

/**
 * ACP is a pure SDK client. Session processes are created and resumed by the
 * broker, while all per-session operations use that session's authenticated SDK
 * endpoint. This class deliberately imports neither AgentSession nor any local
 * runtime host component.
 */
export class AcpAgent implements AcpAgentHandlers {
	readonly #connection: AcpClientPeer;
	readonly #agentDir: string;
	readonly #router: SessionRouter;
	readonly #pendingRouterAdapters = new Map<string, AcpSdkAdapter>();
	readonly #pendingRouterFrames = new Map<string, Record<string, unknown>[]>();
	#routerStartPromise: Promise<void> | undefined;
	readonly #sessions = new Map<string, SessionRecord>();
	/** Exact abort owners survive SessionRecord replacement until terminal proof or retirement. */
	readonly #uncertainAbortOwners = new Map<string, UncertainAbortOwner>();
	/** Retain settled prompt identities across automatic transport reattachment. */
	readonly #retiredPromptCorrelations = new Map<string, PromptCorrelation[]>();
	/** Prevent a successor admission while a retired prompt can still reveal its identity. */
	readonly #retiredPromptAcknowledgements = new Map<string, PromptWaiter>();
	/** Ready terminal metadata writes retain ownership across same-id record replacement. */
	readonly #terminalMetadataTails = new Map<string, Promise<void>>();
	/** Unstreamed terminal text retains transcript ownership across same-id replacement. */
	readonly #finalTextTails = new Map<string, Promise<void>>();
	/** Generic failure diagnostics publish independently from authoritative terminal ingress. */
	readonly #failureDiagnosticTails = new Map<string, Promise<void>>();
	/** Prompt phase writes retain ordering across same-id record replacement. */
	readonly #promptPhaseTails = new Map<string, Promise<void>>();
	readonly #attaching = new Map<string, PendingAttachment>();
	readonly #resolvingExisting = new Map<string, PendingAttachment>();
	readonly #knownSessionCwds = new Map<string, string>();
	/**
	 * Sessions this connection actually owns, i.e. ones it created or attached to.
	 * Destructive lifecycle control gates on this set, never on `#knownSessionCwds`.
	 *
	 * `session/list` legitimately populates `#knownSessionCwds` for every session a
	 * shared broker reports, so treating that map as ownership let a second ACP
	 * connection enumerate another connection's sessions and then close or delete
	 * them. Knowing a session's cwd is not authority over its lifecycle.
	 */
	readonly #ownedSessionIds = new Set<string>();
	/** Temporary intent survives attachment replacement and uncertain lifecycle cleanup. */
	readonly #ephemeralSessionIds = new Set<string>();
	/**
	 * Sessions whose host attachment failed and could not be restored, mapped to the typed error
	 * every later request receives instead of `not_found`. Cleared once the session attaches
	 * again (session/load, session/resume) or is closed.
	 */
	readonly #unrecoverableSessions = new Map<string, AcpSdkAdapterError>();
	/** Reattachments in progress; requests for the session wait for them instead of racing `not_found`. */
	readonly #reattachingSessions = new Map<string, Promise<void>>();
	readonly #knownSessionMcpServers = new Map<string, SessionLifecycleMcpServer[]>();
	readonly #knownSessionMetadata = new Map<string, { title?: string; updatedAt?: string }>();
	readonly #sessionListCursors = new AcpSessionListCursors();
	readonly #pendingDeleteLocators = new Map<string, { cwd: string; path: string }>();
	readonly #pendingCloseIdempotencyKeys = new Map<string, string>();
	readonly #sessionEpochs = new Map<string, number>();
	readonly #tearingDown = new Map<string, number>();
	readonly #lifecycleOperations = new Map<string, Promise<void>>();
	#clientCapabilities: ClientCapabilities | undefined;
	#broker: Promise<BrokerConnection> | undefined;
	/** Endpoint the cached `#broker` connection was opened against. */
	#brokerEndpoint: { connection: Promise<BrokerConnection>; url: string; token: string } | undefined;
	readonly #startupOptions: AcpStartupOptions | undefined;
	readonly #cancelSettlementGraceMs: number;
	readonly #promptWatchdogClock: PromptWatchdogClock;
	#disposed = false;
	#disposePromise: Promise<void> | undefined;

	constructor(
		connection: AcpClientPeer,
		options?:
			| {
					agentDir?: string;
					startupOptions?: AcpStartupOptions;
					cancelSettlementGraceMs?: number;
					promptWatchdogClock?: PromptWatchdogClock;
			  }
			| unknown,
	) {
		this.#connection = connection;
		const candidate = object(options);
		this.#agentDir = typeof candidate?.agentDir === "string" ? candidate.agentDir : getAgentDir();
		this.#router = new SessionRouter({
			agentDir: this.#agentDir,
			// Receive turns the attached host runs for another owner (a terminal-typed
			// turn) while still counting as demand for a broker-launched host.
			turnStream: true,
			// ACP maps streaming deltas from assistantMessageEvent + final message_end;
			// omit cumulative message snapshots on intermediate message_update frames.
			compactTurnStream: true,
			attachFilter: sessionId =>
				this.#sessions.has(sessionId) ||
				this.#pendingRouterAdapters.has(sessionId) ||
				this.#pendingRouterFrames.has(sessionId),
			deps: {
				onAttachment: attachment => {
					const record = this.#sessions.get(attachment.sessionId);
					if (record && this.#ownerEndpointChanged(record, attachment)) {
						// A new endpoint generation can be another process: a terminal that took the
						// session over with Continue here (session single-owner design §13 H1). The
						// record's provenance (lifecycle ownership, reverse providers) belongs to the
						// old host, so re-establish the session through the broker instead of rebinding.
						void this.#reattachInPlace(attachment.sessionId, record);
						return;
					}
					const adapter = record?.adapter ?? this.#pendingRouterAdapters.get(attachment.sessionId);
					if (!adapter) return;
					if (record) record.attachment = attachment;
					adapter.acceptAttachment(attachment);
				},
				onAttachmentReady: async attachment => {
					const record = this.#sessions.get(attachment.sessionId);
					if (record && this.#ownerEndpointChanged(record, attachment)) return;
					const adapter = record?.adapter ?? this.#pendingRouterAdapters.get(attachment.sessionId);
					if (!adapter) return;
					if (record) record.attachment = attachment;
					await adapter.attachmentReady(attachment);
				},
				onFrame: (attachment, frame) => {
					const acpFrame = acpFrameFromRouted(frame, attachment.sessionId);
					const adapter =
						this.#sessions.get(attachment.sessionId)?.adapter ??
						this.#pendingRouterAdapters.get(attachment.sessionId);
					if (adapter) adapter.acceptFrame(acpFrame);
					else this.#pendingRouterFrames.get(attachment.sessionId)?.push(acpFrame);
				},
				onSessionRemoved: (attachment, removalReason) => {
					const adapter =
						this.#sessions.get(attachment.sessionId)?.adapter ??
						this.#pendingRouterAdapters.get(attachment.sessionId);
					adapter?.revokeAttachment(attachment);
					if (adapter && removalReason !== "replaced_same_generation")
						this.#settlePromptAfterHostClose(attachment.sessionId, removalReason ?? "host_exit");
				},
			},
		});
		this.#startupOptions = parseAcpStartupOptions(candidate?.startupOptions);
		this.#cancelSettlementGraceMs =
			typeof candidate?.cancelSettlementGraceMs === "number" &&
			Number.isSafeInteger(candidate.cancelSettlementGraceMs)
				? candidate.cancelSettlementGraceMs
				: CANCEL_SETTLEMENT_GRACE_MS;
		this.#promptWatchdogClock = parsePromptWatchdogClock(candidate?.promptWatchdogClock) ?? systemPromptWatchdogClock;
		queueMicrotask(() => {
			if (connection.signal.aborted) {
				this.#beginDispose();
			} else {
				connection.signal.addEventListener("abort", () => this.#beginDispose(), { once: true });
			}
		});
	}

	async initialize(params: InitializeRequest): Promise<InitializeResponse> {
		this.#clientCapabilities = params.clientCapabilities;
		const authMethods: AuthMethod[] = [
			{
				id: "agent",
				name: "Use existing local credentials",
				description: "Authenticate via the provider keys/OAuth state already configured under ~/.gjc.",
			},
		];
		if (params.clientCapabilities?.auth?.terminal === true) {
			authMethods.push({
				type: "terminal",
				id: "terminal",
				name: "Set up Gajae Code in terminal",
				description: "Launch the gjc TUI to add provider keys and select models.",
				args: [ACP_TERMINAL_AUTH_FLAG],
			});
		}
		return {
			protocolVersion: PROTOCOL_VERSION,
			_meta: { gjc: { ephemeralSessions: true } },
			agentInfo: { name: "gajae-code", title: "Gajae Code", version: packageJson.version },
			authMethods,
			agentCapabilities: {
				loadSession: true,
				promptCapabilities: { embeddedContext: true, image: true },
				// Legacy MCP HTTP+SSE (spec 2024-11-05) is deprecated and not implemented: an
				// `sse` config is served by the Streamable HTTP transport (runtime-mcp/client.ts),
				// which never performs the `endpoint`-event handshake. Advertising it would
				// invite a client to hand us a server we cannot connect to. Locally configured
				// `sse` entries still resolve through createTransport, so they keep working.
				mcpCapabilities: { http: true },
				sessionCapabilities: {
					list: {},
					fork: {},
					resume: {},
					close: {},
					delete: {},
				},
			},
		};
	}

	async authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse> {
		const methods = this.#clientCapabilities?.auth?.terminal ? ["agent", "terminal"] : ["agent"];
		if (!methods.includes(params.methodId)) throw new Error(`Unknown ACP auth method: ${params.methodId}`);
		return {};
	}

	async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
		const metadata = object(object(params._meta)?.gjc);
		if (metadata && Object.hasOwn(metadata, "ephemeral") && typeof metadata.ephemeral !== "boolean")
			throw new AcpSdkAdapterError("invalid_input", "ACP _meta.gjc.ephemeral must be a boolean.");
		const ephemeral = metadata?.ephemeral === true;
		const mcpServers = this.#mcpServers(params);
		this.#assertAbsoluteCwd(params.cwd);
		this.#assertNoAdditionalDirectories(params.additionalDirectories);
		const startedAt = performance.now();
		const { deadline, startupOptionsDeadline, attachDeadline } = acpSessionNewDeadlines();
		const phases: Record<string, number> = {};
		let id: string | undefined;
		try {
			let phaseStartedAt = performance.now();
			const result = await this.#launchSessionWithMcp(
				"session.create",
				{
					cwd: params.cwd,
					target: { path: params.cwd },
					...(ephemeral ? { ephemeral: true } : {}),
					...(this.#startupOptions?.modelPreset ? { modelPreset: this.#startupOptions.modelPreset } : {}),
					readinessTimeoutMs: ACP_SESSION_READINESS_TIMEOUT_MS,
					...(mcpServers.length > 0 ? { mcpServers } : {}),
				},
				randomUUID(),
				mcpServers,
			);
			phases.launchMs = performance.now() - phaseStartedAt;
			id = sessionId(result);
			if (ephemeral) this.#ephemeralSessionIds.add(id);
			this.#knownSessionCwds.set(id, params.cwd);
			this.#knownSessionMcpServers.set(id, mcpServers);
			// This connection launched the host, so it owns the broker lifecycle before the
			// attachment reports a control surface. Without it a failed attach discards the
			// session as unowned and masks the real error with cleanup uncertainty.
			this.#ownedSessionIds.add(id);
			phaseStartedAt = performance.now();
			await this.#attach(id, params.cwd, undefined, result, attachDeadline);
			phases.attachMs = performance.now() - phaseStartedAt;
			phaseStartedAt = performance.now();
			await applyAcpStartupOptions(this.#adapter(id), this.#startupOptions, { deadline: startupOptionsDeadline });
			phases.startupOptionsMs = performance.now() - phaseStartedAt;
			phaseStartedAt = performance.now();
			await this.#waitForModelSettle(id, startupOptionsDeadline);
			if (!this.#startupOptions?.modelId && !this.#startupOptions?.modelPreset) {
				await this.#bindConfiguredDefaultModel(id, startupOptionsDeadline);
			}
			phases.modelSettleMs = performance.now() - phaseStartedAt;
			phaseStartedAt = performance.now();
			const response = { sessionId: id, ...(await this.#sessionState(id, true, deadline)) };
			phases.sessionStateMs = performance.now() - phaseStartedAt;
			this.#scheduleBootstrap(id);
			logger.debug("acp_session_new_phases", {
				sessionId: id,
				...phases,
				outcome: "ok",
				totalMs: performance.now() - startedAt,
			});
			return response;
		} catch (error) {
			try {
				if (id !== undefined) await this.#discardNewSession(id);
			} finally {
				logger.debug("acp_session_new_phases", {
					...(id !== undefined ? { sessionId: id } : {}),
					...phases,
					outcome: "error",
					totalMs: performance.now() - startedAt,
				});
			}
			throw error;
		}
	}

	async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
		this.#assertPersistentSession(params.sessionId);
		const mcpServers = this.#mcpServers(params);
		this.#assertAbsoluteCwd(params.cwd);
		this.#assertNoAdditionalDirectories(params.additionalDirectories);
		if (mcpServers.length > 0) this.#knownSessionMcpServers.set(params.sessionId, mcpServers);
		await this.#attachExisting(params.sessionId, params.cwd, mcpServers);
		await this.#replaySession(params.sessionId);
		const response = await this.#sessionState(params.sessionId);
		this.#scheduleBootstrap(params.sessionId);
		return response;
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		this.#assertPersistentSession(params.sessionId);
		const mcpServers = this.#mcpServers(params);
		this.#assertAbsoluteCwd(params.cwd);
		this.#assertNoAdditionalDirectories(params.additionalDirectories);
		if (mcpServers.length > 0) this.#knownSessionMcpServers.set(params.sessionId, mcpServers);
		await this.#attachExisting(params.sessionId, params.cwd, mcpServers);
		const response = await this.#sessionState(params.sessionId);
		this.#scheduleBootstrap(params.sessionId);
		return response;
	}

	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		// gjc announces no session cursors, and a fork at an unknown one must not copy the whole session.
		if (params.cursorId != null)
			throw new AcpSdkAdapterError("invalid_input", "ACP session cursors are not supported.");
		const mcpServers = this.#mcpServers(params);
		this.#assertAbsoluteCwd(params.cwd);
		this.#assertNoAdditionalDirectories(params.additionalDirectories);
		const source = await this.#resolveSavedSession(params.sessionId, params.cwd);
		const result = await this.#launchSessionWithMcp(
			"session.fork",
			{
				cwd: params.cwd,
				sourceSessionId: params.sessionId,
				sourceSessionPath: source,
				target: { path: params.cwd },
				readinessTimeoutMs: ACP_SESSION_READINESS_TIMEOUT_MS,
				...(mcpServers.length > 0 ? { mcpServers } : {}),
			},
			randomUUID(),
			mcpServers,
		);
		const id = sessionId(result);
		this.#knownSessionCwds.set(id, params.cwd);
		this.#knownSessionMcpServers.set(id, mcpServers);
		// Forking launches a host through this connection, so lifecycle ownership is
		// established before attachment for the same reason as `newSession`.
		this.#ownedSessionIds.add(id);
		try {
			await this.#attach(id, params.cwd, undefined, result);
			const response = { sessionId: id, ...(await this.#sessionState(id)) };
			this.#scheduleBootstrap(id);
			return response;
		} catch (error) {
			await this.#discardNewSession(id);
			throw error;
		}
	}

	/**
	 * ACP `session/list` is the saved-conversation-history surface: broker index rows
	 * merged with every saved transcript `session/load`/`session/resume` can open, one
	 * row per session id, newest activity first. See `./session-history.ts`.
	 */
	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		if (params.cwd) this.#assertAbsoluteCwd(params.cwd);
		const canonicalCwd = params.cwd ? await canonicalSessionCwd(params.cwd) : undefined;
		let page: AcpSessionListPage;
		if (params.cursor) {
			// A continuation serves its immutable local snapshot; it must not require a live broker.
			page = this.#sessionListCursors.resume(params.cursor, canonicalCwd);
		} else {
			const connection = await this.#brokerConnection();
			page = this.#sessionListCursors.start(
				canonicalCwd,
				await this.#sessionHistory(connection, params.cwd, canonicalCwd),
				connection.hostSessionStorageModule,
				connection.hostSessionStorageIdentity,
			);
		}
		return {
			sessions: await acpSessionInfos(page.rows, this.#knownSessionMetadata, {
				agentDir: this.#agentDir,
				...(page.hostSessionStorageModule ? { brokerVerifiedModule: page.hostSessionStorageModule } : {}),
				...(page.hostSessionStorageIdentity ? { brokerVerifiedIdentity: page.hostSessionStorageIdentity } : {}),
			}),
			...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		};
	}

	async #sessionHistory(
		connection: BrokerConnection,
		cwd: string | null | undefined,
		canonicalCwd: string | undefined,
	): Promise<AcpSessionHistoryRow[]> {
		const adapter = connection.adapter;
		const listing = await collectAcpSessionList(input => adapter.global("session.list", input));
		const listed = (Array.isArray(listing.sessions) ? listing.sessions : []).filter(item => {
			const candidate = object(item);
			return typeof candidate?.sessionId !== "string" || !this.#ephemeralSessionIds.has(candidate.sessionId);
		});
		const indexedIds = new Set<string>();
		for (const item of listed) {
			const candidate = object(item);
			if (typeof candidate?.sessionId === "string") indexedIds.add(candidate.sessionId);
		}
		const scoped: unknown[] = [];
		const scopedIds = new Set<string>();
		for (const session of listed) {
			const candidate = object(session) as BrokerSession | undefined;
			if (typeof candidate?.sessionId !== "string" || typeof candidate.locator?.cwd !== "string") continue;
			if (canonicalCwd === undefined) {
				scoped.push(session);
				continue;
			}
			if (candidate.locator.cwd !== canonicalCwd) continue;
			if (scopedIds.has(candidate.sessionId))
				throw new AcpSdkAdapterError("conflict", `Broker returned duplicate session id: ${candidate.sessionId}`);
			const knownCwd = this.#knownSessionCwds.get(candidate.sessionId);
			if (knownCwd && (await canonicalSessionCwd(knownCwd)) !== canonicalCwd)
				throw new AcpSdkAdapterError(
					"conflict",
					`ACP session ${candidate.sessionId} has conflicting cwd authority.`,
				);
			this.#knownSessionCwds.set(candidate.sessionId, canonicalCwd);
			scopedIds.add(candidate.sessionId);
			scoped.push(session);
		}
		const saved = await listAcpSavedTranscripts({
			agentDir: this.#agentDir,
			...(cwd ? { cwd, canonicalCwd } : {}),
			...(connection.hostSessionStorageModule ? { brokerVerifiedModule: connection.hostSessionStorageModule } : {}),
			...(connection.hostSessionStorageIdentity
				? { brokerVerifiedIdentity: connection.hostSessionStorageIdentity }
				: {}),
		});
		const visibleScoped = scoped.filter(session => {
			const candidate = object(session) as BrokerSession | undefined;
			if (candidate?.filesystemScope === "cwd") return false;
			return typeof candidate?.sessionId !== "string" || !saved.confinedSessionIds.has(candidate.sessionId);
		});
		return mergeAcpSessionHistory(
			acpIndexedSessionRows(visibleScoped, this.#knownSessionMetadata),
			indexedIds,
			saved.transcripts.filter(transcript => !this.#ephemeralSessionIds.has(transcript.sessionId)),
			{ hostStored: saved.hostStored },
		);
	}

	closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const record = this.#sessions.get(params.sessionId);
		// A session re-attaching in place is still this connection's: the close wins. Advancing the
		// epoch makes the re-attach fail without restoring its record; the close then runs after it.
		const reattaching = this.#reattachingSessions.get(params.sessionId);
		if (reattaching) this.#advanceSessionEpoch(params.sessionId);
		// ACP close has no cwd. Broker lifecycle control stays owner-only, but a live
		// local attachment is always released: a CLI-primary session the client closed
		// must not keep its adapter, lease heartbeat, subscriptions and pending prompt.
		if (!this.#ownedSessionIds.has(params.sessionId) && record === undefined && !reattaching)
			return Promise.resolve({});
		const cwd = record?.cwd ?? this.#knownSessionCwds.get(params.sessionId);
		if (!cwd) return Promise.resolve({});
		return this.#enqueueLifecycleOperation(params.sessionId, async () => {
			await reattaching;
			// A preceding delete in the same lifecycle chain already completed the terminal operation.
			if (!this.#ownedSessionIds.has(params.sessionId) && !this.#sessions.has(params.sessionId)) return {};
			return this.#closeOwnedSession(params.sessionId);
		});
	}

	async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
		const record = this.#sessions.get(params.sessionId);
		const pendingLocator = this.#pendingDeleteLocators.get(params.sessionId);
		// Capture authority before joining the lifecycle chain: an admitted delete must
		// remain authorized when a preceding close retires connection ownership.
		if (!this.#ownedSessionIds.has(params.sessionId) && pendingLocator === undefined) {
			// Deleting a live session this connection does not own would claim a durable
			// deletion it never performs. Unknown ids stay the protocol no-op; a live
			// CLI-primary attachment is refused explicitly instead of faking success.
			if (record !== undefined)
				throw new AcpSdkAdapterError(
					"operation_prohibited",
					`ACP session ${params.sessionId} is owned by its terminal host; delete it from that session instead.`,
				);
			return {};
		}
		const cwd = record?.cwd ?? this.#knownSessionCwds.get(params.sessionId) ?? pendingLocator?.cwd;
		return this.#enqueueLifecycleOperation(params.sessionId, async () => {
			// ACP's delete request has no cwd. Unknown ids remain the protocol no-op,
			// while the broker can reconstruct an authenticated pending locator from its durable ledger.
			if (!cwd) {
				await (await this.#brokerAdapter()).global(
					"session.delete",
					{ sessionId: params.sessionId },
					this.#lifecycleIdempotencyKey(params.sessionId, "session.delete"),
				);
				this.#uncertainAbortOwners.delete(params.sessionId);
				this.#ephemeralSessionIds.delete(params.sessionId);
				this.#unrecoverableSessions.delete(params.sessionId);
				return {};
			}
			this.#beginTeardown(params.sessionId);
			try {
				// A preceding close in the lifecycle chain already completed process teardown.
				// Continue with durable deletion instead of re-closing an already-dead process.
				const teardownCompleted =
					!this.#ownedSessionIds.has(params.sessionId) && !this.#sessions.has(params.sessionId);
				if (!teardownCompleted) {
					// A retained delete locator proves the prior attempt already completed
					// connection/process teardown and reached durable artifact cleanup. Re-closing
					// that terminal session can only replace the authoritative cleanup_pending
					// result with unrelated close uncertainty, so retries resume deletion directly.
					await this.#teardownSession(
						params.sessionId,
						"deleted",
						pendingLocator === undefined || record !== undefined,
					);
				}
				let saved = pendingLocator?.cwd === cwd ? pendingLocator.path : undefined;
				if (!saved) {
					try {
						saved = await this.#resolveSavedSession(params.sessionId, cwd);
					} catch (error) {
						if (error instanceof AcpSdkAdapterError && error.code === "not_found") {
							this.#knownSessionCwds.delete(params.sessionId);
							this.#ownedSessionIds.delete(params.sessionId);
							this.#ephemeralSessionIds.delete(params.sessionId);
							this.#unrecoverableSessions.delete(params.sessionId);
							this.#knownSessionMcpServers.delete(params.sessionId);
							this.#knownSessionMetadata.delete(params.sessionId);
							this.#retiredPromptCorrelations.delete(params.sessionId);
							this.#retiredPromptAcknowledgements.delete(params.sessionId);
							this.#uncertainAbortOwners.delete(params.sessionId);
							return {};
						}
						throw error;
					}
				}
				this.#pendingDeleteLocators.set(params.sessionId, { cwd, path: saved });
				await (await this.#brokerAdapter()).global(
					"session.delete",
					{ sessionId: params.sessionId, sessionPath: saved, cwd, target: { path: cwd } },
					this.#lifecycleIdempotencyKey(params.sessionId, "session.delete"),
				);
				this.#uncertainAbortOwners.delete(params.sessionId);
				this.#knownSessionCwds.delete(params.sessionId);
				this.#ownedSessionIds.delete(params.sessionId);
				this.#ephemeralSessionIds.delete(params.sessionId);
				this.#unrecoverableSessions.delete(params.sessionId);
				this.#knownSessionMcpServers.delete(params.sessionId);
				this.#knownSessionMetadata.delete(params.sessionId);
				this.#pendingDeleteLocators.delete(params.sessionId);
				this.#retiredPromptCorrelations.delete(params.sessionId);
				this.#retiredPromptAcknowledgements.delete(params.sessionId);
				return {};
			} finally {
				this.#finishTeardown(params.sessionId);
			}
		});
	}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		if (params.modeId !== ACP_DEFAULT_MODE_ID && params.modeId !== ACP_PLAN_MODE_ID)
			throw new Error(`Unsupported ACP mode: ${params.modeId}`);
		if (params.modeId === ACP_PLAN_MODE_ID)
			throw new AcpSdkAdapterError(
				"unsupported",
				"ACP plan mode is not available because this ACP session has no host plan-mode lifecycle.",
			);
		await this.#publishSessionUpdate(params.sessionId, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "current_mode_update", currentModeId: ACP_DEFAULT_MODE_ID },
		});
		return {};
	}

	async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
		if (typeof params.value !== "string")
			throw new AcpSdkAdapterError("invalid_input", `Unsupported boolean ACP config option: ${params.configId}`);
		let state: Pick<NewSessionResponse, "configOptions" | "modes"> | undefined;
		switch (params.configId) {
			case MODE_CONFIG_ID:
				await this.setSessionMode({ sessionId: params.sessionId, modeId: params.value });
				break;
			case MODEL_CONFIG_ID:
				{
					const adapter = this.#adapter(params.sessionId);
					const config = await adapter.query("config.list/get");
					const activePreset = this.#startupOptions?.modelPreset ?? activeModelPresetFromConfig(config);
					if (activePreset === undefined) {
						await adapter.setModel(params.value);
					} else if (params.value !== ACP_CUSTOM_MODEL_PRESET) {
						// Custom profile IDs may contain `/`, so check the host profile catalog
						// before routing a slash-bearing selector away from `model.profile.set`.
						let routeToConcreteModel = false;
						if (params.value.includes("/") && params.value !== activePreset) {
							const profiles = await adapter.query("models.profiles.list");
							routeToConcreteModel = !hasCatalogModelProfile(profiles, params.value);
						}
						if (routeToConcreteModel) {
							await adapter.setModel(params.value);
						} else {
							await adapter.control("model.profile.set", { id: params.value });
						}
					}
				}
				break;
			case THINKING_CONFIG_ID:
				{
					const before = await this.#resolveSessionState(params.sessionId);
					const thinkingOption = before.state.configOptions?.find(option => option.id === THINKING_CONFIG_ID);
					if (
						thinkingOption?.type !== "select" ||
						!thinkingOption.options.some(option => "value" in option && option.value === params.value)
					)
						throw new AcpSdkAdapterError("invalid_input", `Unsupported thinking level: ${params.value}`);
					await this.#adapter(params.sessionId).control("thinking.set", { level: params.value });
					const after = await this.#resolveSessionState(params.sessionId, false, before.catalog);
					const currentValue = after.state.configOptions?.find(
						option => option.id === THINKING_CONFIG_ID,
					)?.currentValue;
					if (currentValue !== params.value)
						throw new AcpSdkAdapterError(
							"unavailable",
							`Thinking level was not applied: requested ${params.value}, current ${currentValue ?? "unknown"}`,
						);
					state = after.state;
				}
				break;
			default: {
				const operation = ACP_CONFIG_CONTROL_OPERATIONS[params.configId];
				if (!operation)
					throw new AcpSdkAdapterError("invalid_input", `Unknown ACP config option: ${params.configId}`);
				await this.#adapter(params.sessionId).control(operation, { mode: params.value });
			}
		}
		const finalState = state ?? (await this.#sessionState(params.sessionId));
		await this.#publishSessionUpdate(params.sessionId, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "config_option_update", configOptions: finalState.configOptions ?? [] },
		});
		return { configOptions: finalState.configOptions ?? [] };
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		return await this.#prompt(params, false);
	}

	/** `rebound`: this prompt already re-attached its session once and is not re-attached again. */
	async #prompt(params: PromptRequest, rebound: boolean): Promise<PromptResponse> {
		const record = this.#sessions.get(params.sessionId);
		// An unknown session must still report not_found; the retry loop only guards a
		// live session's first turn against a startup readiness race (issue #5574).
		if (!record) {
			const reattaching = this.#reattachingSessions.get(params.sessionId);
			if (reattaching) {
				await reattaching;
				return await this.#prompt(params, rebound);
			}
			// A session whose host attachment could not be restored reports its typed failure.
			const unrecoverable = this.#unrecoverableSessions.get(params.sessionId);
			if (unrecoverable) throw unrecoverable;
			return await this.#submitPrompt(params, true);
		}
		// The host may have closed between turns, as Continue here closes a broker-launched host for
		// the terminal taking the session over (session single-owner design §13 H1). Reconcile first,
		// so the Router learns of it before anything is dispatched; with no successor attached yet,
		// re-attach the session to its current owner through the broker, which waits for that owner's
		// endpoint, then submit there. If that fails the session keeps its record, and this prompt
		// fails as it did before; a later prompt or attachment recovers it.
		if (!rebound && this.#idleForReattach(params.sessionId, record)) {
			await this.#router.reconcile({ waitForReplay: false }).catch(() => undefined);
			if (this.#sessions.get(params.sessionId) !== record) return await this.#prompt(params, true);
			if (this.#idleForReattach(params.sessionId, record) && !record.attachment.isCurrent()) {
				await this.#reattachInPlace(params.sessionId, record);
				return await this.#prompt(params, true);
			}
		}
		// Identity of THIS caller's first-turn retry. Held on the record across the backoff so a
		// concurrent prompt racing the gap is rejected as a conflict rather than admitted (review P1).
		const retryReservation: FirstPromptRetryReservation = { firstPromptRetry: true };
		try {
			let echoUserMessage = true;
			for (let attempt = 0; ; attempt++) {
				try {
					return await this.#submitPrompt(params, echoUserMessage, retryReservation);
				} catch (error) {
					if (!this.#shouldRetryFirstPrompt(record, error, attempt)) throw error;
					// The user's message was already echoed on the first attempt; re-echoing
					// would duplicate it in the client transcript.
					echoUserMessage = false;
					// Reserve the session BEFORE the backoff sleep. `#settlePrompt` already cleared
					// `activePrompt` when it rejected this attempt, so without the reservation the
					// backoff gap admits a competing prompt that steals the first turn (review P1).
					record.pendingFirstPromptRetry = retryReservation;
					logger.warn("ACP first-turn prompt failed; retrying after readiness backoff", {
						sessionId: params.sessionId,
						attempt: attempt + 1,
						maxRetries: ACP_FIRST_PROMPT_MAX_RETRIES,
					});
					await this.#delayFirstPromptRetry(attempt);
					// The failed attempt publishes its final text and its failure diagnostic on async
					// tails, and `#submitPrompt` rejects any prompt while one of them is still in
					// flight. A slow or backpressured ACP client keeps a tail running well past a
					// 250/500ms backoff, so an authorized retry would lose its own turn to a
					// `conflict` raised by its own predecessor's publications. Wait the tails out
					// here instead of weakening those guards, which still have to reject prompts
					// racing in from other callers (review P1).
					await this.#drainPromptPublicationTails(params.sessionId);
					// A session/close or session/delete that won the backoff gap tore the record
					// down without a waiter to settle, leaving its outcome on this reservation.
					// Honor it here: resubmitting would only reach `#submitPrompt`'s not_found,
					// which is not what a client-driven teardown owes the caller (review P1).
					const settlement = retryReservation.settlement;
					if (settlement) {
						if (settlement.kind === "cancelled") return { stopReason: "cancelled" };
						throw settlement.error;
					}
					// A session/cancel that arrived during the backoff gap (activePrompt already
					// cleared by the failed attempt, retry not yet resubmitted) must settle the
					// retry as `cancelled` instead of dispatching a fresh turn the client no
					// longer wants. The check lives here, before resubmission, because
					// `#submitPrompt` unconditionally clears `cancelRequested` for the new turn
					// it is about to start, so a later check would miss it (review P1).
					if (record.cancelRequested) {
						record.cancelRequested = false;
						return { stopReason: "cancelled" };
					}
				}
			}
		} finally {
			// Release the reservation on retry completion (success), cancellation, or final
			// failure. Guarded so a later prompt that took ownership is never cleared by this caller.
			if (record.pendingFirstPromptRetry === retryReservation) record.pendingFirstPromptRetry = undefined;
			// Only a turn that was actually admitted (dispatched to the host) settles the
			// session's first prompt. A preflight rejection — validation, auth/preflight, a
			// stale-state conflict, an oversize frame, or an ensureProviders() failure — never
			// owned a turn, so it must not consume the one-shot first-turn retry budget: a later
			// valid first prompt that hits the startup readiness race must still be retryable
			// (review P2).
			if (retryReservation.admitted) record.firstPromptDone = true;
		}
	}

	/**
	 * The readiness-race signature (issue #5574): the session's first turn was accepted
	 * and started producing frames (an `agent_start`), then failed as `prompt_failed` before
	 * ever completing. Re-submitting the same first prompt a bounded number of times lets a
	 * host that has since finished coming up answer it, instead of ending the session on its
	 * first turn.
	 *
	 * A retry re-submits the prompt as a fresh, INDEPENDENT `turn.prompt` — `AcpSdkAdapter`
	 * assigns a new request id per call — so it must never re-run a turn that already did
	 * side-effecting work. If the failed turn executed a tool, re-submitting would run the
	 * user's instruction, and its side effects, a second time (review P1). A turn that only
	 * started (agent_start / streamed text) but ran no tool produced no external effect, so
	 * recovering it is safe.
	 *
	 * Every gate is deliberately narrow so a genuine failure is still surfaced:
	 * - only the first logical prompt of the session (`!firstPromptDone`);
	 * - only the startup-readiness failure class the terminal itself classified
	 *   (`isStartupReadinessFailure`): a post-start `agent_failed` `prompt_failed` with a
	 *   provider/transport classifier — never a client cancel, a `prompt_deadline_exceeded`,
	 *   a provider rejection, an agent runtime failure, a transport error, or a preflight
	 *   rejection, however little output they happened to produce;
	 * - only after the turn was observed starting (`promptObservedActivity`), the race's
	 *   fingerprint, which a turn rejected before it ever started never has;
	 * - but NEVER once the turn executed a tool (`promptObservedToolExecution`), so a
	 *   progressed, side-effecting turn is never re-run as a second turn;
	 * - but NEVER once the turn published assistant text/thought output
	 *   (`promptObservedAssistantOutput`), so a re-submit cannot expose duplicated output
	 *   from both attempts to the live ACP update stream — including a failed terminal's own
	 *   `finalText`, which is published on an async tail after this gate runs;
	 * - never once the client has asked to cancel.
	 */
	#shouldRetryFirstPrompt(record: SessionRecord, error: unknown, attempt: number): boolean {
		if (attempt >= ACP_FIRST_PROMPT_MAX_RETRIES) return false;
		// The primary gate: only the failure class the terminal classified as a startup
		// readiness race is recoverable. The activity/tool/output gates below stay as secondary
		// safety checks on top of it — they bound what may be re-run, not what is worth re-running.
		if (!isStartupReadinessFailure(error)) return false;
		if (record.firstPromptDone) return false;
		if (record.cancelRequested) return false;
		if (!record.promptObservedActivity) return false;
		// Never re-run a turn that already executed a tool: a re-submit is a new, independent
		// turn.prompt, so repeating a tool-executing turn would run the user's instruction and
		// its side effects a second time (review P1).
		if (record.promptObservedToolExecution) return false;
		// Never re-run a turn that already published — or has committed to publishing —
		// assistant text/thought output: a re-submit is a new, independent turn.prompt whose
		// output would be delivered to ACP consumers on top of the failed attempt's chunks or
		// its terminal's final text, duplicating or corrupting the assistant stream.
		if (record.promptObservedAssistantOutput) return false;
		return true;
	}

	/**
	 * Settles the publication tails a finished turn left running: its terminal's final text, its
	 * end-of-turn metadata, and its failure diagnostic. Each tail owns one of `#submitPrompt`'s
	 * conflict guards, and a tail can start another (the failure diagnostic awaits the final text),
	 * so this drains until none is left rather than sampling once.
	 */
	async #drainPromptPublicationTails(id: string): Promise<void> {
		for (;;) {
			const tails = [
				this.#finalTextTails.get(id),
				this.#terminalMetadataTails.get(id),
				this.#failureDiagnosticTails.get(id),
			].filter((tail): tail is Promise<void> => tail !== undefined);
			if (tails.length === 0) return;
			// A publication failure is the tail's own business; it is logged where it happens and
			// must not decide the retry.
			await Promise.allSettled(tails);
		}
	}

	/** Backoff between first-prompt retries, on the injectable watchdog clock so tests can advance it. */
	#delayFirstPromptRetry(attempt: number): Promise<void> {
		const delayMs = ACP_FIRST_PROMPT_RETRY_BASE_DELAY_MS * (attempt + 1);
		return new Promise<void>(resolve => {
			this.#promptWatchdogClock.schedule(resolve, delayMs);
		});
	}

	async #submitPrompt(
		params: PromptRequest,
		echoUserMessage: boolean,
		retryReservation?: FirstPromptRetryReservation,
	): Promise<PromptResponse> {
		const record = this.#sessions.get(params.sessionId);
		if (!record) throw new AcpSdkAdapterError("not_found", `Unknown session, not found: ${params.sessionId}`);
		const text = params.prompt.every(block => block.type === "text")
			? params.prompt.map(block => block.text).join("\n")
			: undefined;
		// The host's enableSkillCommands setting is read under admission ownership below (review P2).
		const needsInlineSkillDiscovery =
			text !== undefined && hasInlineSkillTokenCandidate(text, params.prompt.length > 1);
		const discoveryAdapter = record.adapter;
		let inlineSkillCommands: Map<string, { name: string }> | undefined;
		let admissionReservation: PromptAdmissionReservation | undefined;
		if (record.pendingPromptAdmission)
			throw new AcpSdkAdapterError("conflict", "ACP session already has an active prompt.");
		const activePrompt = record.activePrompt;
		if (activePrompt) {
			const cancellationPending =
				activePrompt.awaitedJobsWaiting === true ||
				record.cancelRequested ||
				activePrompt.cancelAttempt !== undefined ||
				activePrompt.cancelAcknowledged === true;
			if (!cancellationPending || record.pendingPromptAdmission)
				throw new AcpSdkAdapterError("conflict", "ACP session already has an active prompt.");
			const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
			admissionReservation = { wake, woken };
			record.pendingPromptAdmission = admissionReservation;
		} else if (needsInlineSkillDiscovery) {
			// The first turn while the authorized retry is still pending must not be stolen by
			// a competing prompt's discovery (review P1, issue #5574).
			if (record.pendingFirstPromptRetry && record.pendingFirstPromptRetry !== retryReservation)
				throw new AcpSdkAdapterError("conflict", "ACP session is retrying its first prompt.");
			const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
			admissionReservation = { localCommand: true, wake, woken };
			record.pendingPromptAdmission = admissionReservation;
		}
		try {
			if (admissionReservation) {
				if (activePrompt) {
					if (activePrompt.awaitedJobsWaiting) {
						await this.#cancel({ sessionId: params.sessionId, _meta: { gjc: { abortScope: "turn" } } }, true);
					}
					const settled = await this.#waitForPromptSettlement(activePrompt, admissionReservation);
					const settlement = admissionReservation.settlement;
					if (settlement?.kind === "rejected") throw settlement.error;
					if (settlement?.kind === "cancelled" || admissionReservation.cancelled)
						return { stopReason: "cancelled" };
					if (!settled) throw new AcpSdkAdapterError("conflict", "ACP session already has an active prompt.");
					await this.#drainPromptPublicationTails(params.sessionId);
					if (admissionReservation.settlement?.kind === "rejected") throw admissionReservation.settlement.error;
					if (admissionReservation.settlement?.kind === "cancelled" || admissionReservation.cancelled)
						return { stopReason: "cancelled" };
				}
			}
			if (needsInlineSkillDiscovery) {
				const discoveryReservation = admissionReservation;
				if (!discoveryReservation) throw new Error("Inline skill discovery requires prompt admission ownership.");
				// Discovery runs before a host turn exists, even when this prompt first waited
				// for a cancelled predecessor to settle.
				discoveryReservation.localCommand = true;
				// Config is optional for skill-capable hosts; only an explicit false disables discovery.
				const discovery = discoveryAdapter
					.query("config.list/get")
					.catch(() => undefined)
					.then(config =>
						isInlineSkillDiscoveryEnabled(config)
							? this.#discoverInlineSkillCommands(record, discoveryAdapter)
							: undefined,
					);
				void discovery.catch(() => undefined);
				const result = await Promise.race([
					discovery.then(
						value => ({ value }),
						() => ({ unavailable: true as const }),
					),
					discoveryReservation.woken.then(() => ({ cancelled: true as const })),
				]);
				const settlement = discoveryReservation.settlement;
				if (settlement?.kind === "rejected") throw settlement.error;
				if (settlement?.kind === "cancelled" || discoveryReservation.cancelled || "cancelled" in result)
					return { stopReason: "cancelled" };
				if ("value" in result) inlineSkillCommands = result.value?.commands;
				if (this.#sessions.get(params.sessionId) !== record || record.adapter !== discoveryAdapter)
					throw new AcpSdkAdapterError(
						"conflict",
						"ACP session attachment changed during inline skill discovery; retry the prompt.",
					);
			}
			return await this.#submitPromptCore(
				params,
				echoUserMessage,
				retryReservation,
				admissionReservation,
				inlineSkillCommands,
			);
		} finally {
			if (record.pendingPromptAdmission === admissionReservation) record.pendingPromptAdmission = undefined;
		}
	}

	/**
	 * Read-only builtin `/progress`: answered from the session.progress query instead of a
	 * model turn. It owns prompt admission (`pendingPromptAdmission`) from the query until its
	 * response is published, so a concurrent prompt is refused as `conflict` exactly as it is
	 * while a model turn is active. `cancel` and session teardown settle that reservation
	 * through the existing admission paths; this command observes it and stops publishing.
	 */
	async #runProgressCommand(sessionId: string, record: SessionRecord): Promise<PromptResponse> {
		const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
		const reservation: PromptAdmissionReservation = { localCommand: true, wake, woken };
		// Replaces a follow-up reservation this prompt already consumed; `#submitPrompt` only
		// clears the reservation it installed, so ownership stays with this command.
		record.pendingPromptAdmission = reservation;
		try {
			const query = record.adapter.query("session.progress");
			void query.catch(() => undefined);
			const result = await Promise.race([query.then(value => ({ value })), woken.then(() => undefined)]);
			const settlement = reservation.settlement;
			if (settlement?.kind === "rejected") throw settlement.error;
			if (settlement?.kind === "cancelled" || reservation.cancelled || !result) return { stopReason: "cancelled" };
			const text = acpProgressReportText(result.value);
			await this.#publishSessionUpdate(
				sessionId,
				{ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
				record.adapter,
			);
			return { stopReason: "end_turn" };
		} finally {
			if (record.pendingPromptAdmission === reservation) record.pendingPromptAdmission = undefined;
		}
	}

	async #waitForPromptSettlement(
		waiter: PromptWaiter,
		admissionReservation: PromptAdmissionReservation,
	): Promise<boolean> {
		let cancelTimer: (() => void) | undefined;
		const timeout = new Promise<boolean>(resolve => {
			cancelTimer = this.#promptWatchdogClock.schedule(() => resolve(false), ACP_BUSY_SETTLE_WAIT_MS);
		});
		try {
			return await Promise.race([
				waiter.settlement.then(() => true),
				timeout,
				admissionReservation.woken.then(() => true),
			]);
		} finally {
			cancelTimer?.();
		}
	}

	async #submitPromptCore(
		params: PromptRequest,
		echoUserMessage: boolean,
		retryReservation?: FirstPromptRetryReservation,
		admissionReservation?: PromptAdmissionReservation,
		inlineSkillCommands?: Map<string, { name: string }>,
	): Promise<PromptResponse> {
		const admissionSettlement = admissionReservation?.settlement;
		if (admissionSettlement?.kind === "rejected") throw admissionSettlement.error;
		if (admissionSettlement?.kind === "cancelled" || admissionReservation?.cancelled)
			return { stopReason: "cancelled" };
		const record = this.#sessions.get(params.sessionId);
		if (!record) throw new AcpSdkAdapterError("not_found", `Unknown session, not found: ${params.sessionId}`);
		// A first-turn retry holds the session across its backoff gap. Any prompt that is not the
		// retry owner is rejected here, before any state mutation or dispatch, so it cannot steal
		// the first turn while the authorized retry is still pending (review P1, issue #5574).
		const rejectIfSessionOwned = (): void => {
			if (record.pendingFirstPromptRetry && record.pendingFirstPromptRetry !== retryReservation)
				throw new AcpSdkAdapterError("conflict", "ACP session is retrying its first prompt.");
			if (record.activePrompt) throw new AcpSdkAdapterError("conflict", "ACP session already has an active prompt.");
			if (record.uncertainAbortOwner)
				throw new AcpSdkAdapterError(
					"conflict",
					"ACP session is still awaiting the uncertainly aborted turn's terminal.",
				);
		};
		rejectIfSessionOwned();
		if (record.authFailure) {
			// The recheck awaits the host, so this prompt owns admission for its whole duration: a
			// concurrent prompt, `/progress` or teardown meets the ordinary reservation instead of a
			// window. A reservation the caller already holds covers it.
			let recheckReservation = admissionReservation;
			if (!recheckReservation) {
				const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
				recheckReservation = { wake, woken };
				record.pendingPromptAdmission = recheckReservation;
			}
			try {
				await this.#revalidateAuthFailure(record);
				// A close during the recheck removed this record while its adapter can stay live.
				if (this.#sessions.get(params.sessionId) !== record)
					throw new AcpSdkAdapterError("not_found", `Unknown session, not found: ${params.sessionId}`);
				const settlement = recheckReservation.settlement;
				if (settlement?.kind === "rejected") throw settlement.error;
				if (settlement?.kind === "cancelled" || recheckReservation.cancelled) return { stopReason: "cancelled" };
				if (record.authFailure) throw new AcpSdkAdapterError("authentication_failed", record.authFailure);
			} finally {
				if (recheckReservation !== admissionReservation && record.pendingPromptAdmission === recheckReservation)
					record.pendingPromptAdmission = undefined;
			}
		}
		if (this.#retiredPromptAcknowledgements.has(params.sessionId))
			throw new AcpSdkAdapterError(
				"conflict",
				"ACP session is still reconciling a previous prompt acknowledgement.",
			);
		if (this.#finalTextTails.has(params.sessionId))
			throw new AcpSdkAdapterError("conflict", "ACP session is still publishing the previous prompt's final text.");
		if (this.#terminalMetadataTails.has(params.sessionId))
			throw new AcpSdkAdapterError("conflict", "ACP session is still publishing the previous prompt's metadata.");
		if (this.#failureDiagnosticTails.has(params.sessionId))
			throw new AcpSdkAdapterError(
				"conflict",
				"ACP session is still publishing the previous prompt's failure diagnostic.",
			);

		const payload = acpPromptPayload(params.prompt);
		const skillInvocation = acpSkillInvocation(params.prompt, inlineSkillCommands);
		const clientRef = randomUUID();
		if (!skillInvocation) {
			const promptError = validateRequiredPromptText("turn.prompt", {
				text: payload.text,
				images: payload.images,
			});
			if (promptError) throw new AcpSdkAdapterError(promptError.code, promptError.message);
		}
		// A new turn starts uncancelled; a stale flag must never settle it as `cancelled`.
		record.cancelRequested = false;
		if (isAcpUnavailableSlashCommand(payload.text)) {
			await this.#publishSessionUpdate(
				params.sessionId,
				{
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Slash command /import-session is unavailable over ACP." },
					},
				},
				record.adapter,
			);
			return { stopReason: "end_turn" };
		}
		if (isAcpProgressCommand(params.prompt)) return await this.#runProgressCommand(params.sessionId, record);
		// The SDK transport hard-caps a single request frame at 256 KiB and answers an
		// oversize frame by closing the socket (CloseCode::Size, crates/gjc-sdk/src/server.rs),
		// which surfaces to the client as an opaque `connection_closed` mid-turn. Reject
		// the prompt up front with a typed, actionable error instead of losing the session.
		// Measure the frame the server actually receives, not just the payload: SdkClient
		// wraps it as {type,operation,input,id} with a UUID id, so a prompt sized just
		// under the cap would still be killed by CloseCode::Size.
		const promptFrameBytes = (input: Record<string, unknown>): number =>
			Buffer.byteLength(
				JSON.stringify({
					type: "control_request",
					operation: skillInvocation ? "skill.invoke" : "turn.prompt",
					input: { ...input, clientRef, holdAwaitedJobs: true },
					// AcpSdkAdapter.control passes `confirm: false` to SdkClient, which serializes
					// the field even though it is not part of the skill input payload.
					...(skillInvocation ? { confirm: false } : {}),
					id: PROMPT_FRAME_ID_PLACEHOLDER,
				}),
			);
		// Images that do not fit inline are staged losslessly through the host's bounded
		// `turn.image.*` uploads and referenced by one-shot ID, so only the text-only frame
		// (with its staged-ID references) is bound by the cap.
		const stagePromptImages =
			!skillInvocation &&
			payload.images.length > 0 &&
			promptFrameBytes({ text: payload.text, images: payload.images }) > MAX_PROMPT_FRAME_BYTES;
		const dispatchFrameBytes = promptFrameBytes(
			skillInvocation ??
				(stagePromptImages
					? {
							text: payload.text,
							stagedImages: payload.images.map(() => ({ id: PROMPT_FRAME_ID_PLACEHOLDER })),
						}
					: { text: payload.text, images: payload.images }),
		);
		if (dispatchFrameBytes > MAX_PROMPT_FRAME_BYTES)
			throw new AcpSdkAdapterError(
				"invalid_input",
				`ACP prompt text is ${Math.ceil(dispatchFrameBytes / 1024)} KiB, over the ${Math.floor(
					MAX_PROMPT_FRAME_BYTES / 1024,
				)} KiB transport limit. Shorten the prompt text.`,
			);
		if (stagePromptImages && payload.images.length > MAX_STAGED_PROMPT_IMAGES)
			throw new AcpSdkAdapterError(
				"invalid_input",
				`ACP prompt carries ${payload.images.length} images; at most ${MAX_STAGED_PROMPT_IMAGES} fit when they exceed the inline transport limit.`,
			);
		record.publicationGeneration++;
		// Reset per attempt: a first-turn readiness retry keys on whether THIS attempt was
		// observed doing work, never a prior attempt's activity.
		record.promptObservedActivity = false;
		record.promptObservedToolExecution = false;
		record.promptObservedAssistantOutput = false;
		const { promise: response, resolve, reject } = Promise.withResolvers<PromptResponse>();
		const { promise: settlement, resolve: completeOwnership } = Promise.withResolvers<void>();
		void response.then(
			() => completeOwnership(),
			() => completeOwnership(),
		);
		const waiter: PromptWaiter = {
			invocationKind: skillInvocation ? "skill" : "prompt",
			clientRef,
			acknowledged: false,
			dispatched: false,
			acknowledgementPending: false,
			boundary: record.inboundSequence,
			correlation: {},
			emittedAssistantText: "",
			settled: false,
			terminalReserved: false,
			failureDiagnostics: [],
			deferredFrames: [],
			deferredActivityFrames: [],
			lastFrameAt: this.#promptWatchdogClock.now(),
			lastFrameType: "prompt_dispatch",
			awaitingProviderPreflight: true,
			activity: new PromptActivity(),
			observedTurnActivity: false,
			observedToolExecution: false,
			settlement,
			resolve,
			reject,
		};
		const stagedImages = stagePromptImages
			? new AcpPromptImageStaging(
					payload.images,
					clientRef,
					() =>
						!waiter.settled &&
						record.activePrompt === waiter &&
						!record.cancelRequested &&
						this.#sessions.get(params.sessionId) === record,
				)
			: undefined;
		try {
			record.activePrompt = waiter;
			if (record.pendingPromptAdmission === admissionReservation) record.pendingPromptAdmission = undefined;
			// The watchdog may reject this waiter while the SDK acknowledgement request is still
			// pending. Retain the original promise for the caller, but mark that delayed rejection
			// as observed until prompt() can resume and await it.
			void response.catch(() => undefined);
			// Silence has to be bounded from the moment the prompt owns the session: a host that
			// dies before it ever answers is exactly the failure that leaves the client running.
			// Provider preflight is part of that window — it awaits a lease the host may never win
			// — so the bound is armed before it, not after (issue #5658). The arm below re-arms
			// this same waiter once preflight clears, and #armPromptWatchdog cancels the previous
			// timer first, so only one timer is ever live.
			this.#armPromptWatchdog(params.sessionId, record, waiter);
			// The watchdog settles `response`, not this await, so a preflight that never returns
			// would pin session/prompt open with the caller's promise already rejected. Racing the
			// settlement lets the re-checks below hand that rejection back to the caller.
			// Oversize images are staged inside the same preflight window, so a cancel, watchdog
			// or staging failure takes the existing pre-dispatch settlement paths below.
			try {
				const preflightAdapter = record.adapter;
				await Promise.race([
					(async () => {
						await preflightAdapter.ensureProviders();
						if (stagedImages) await stagedImages.stage(preflightAdapter);
					})(),
					settlement,
				]);
			} catch (error) {
				waiter.awaitingProviderPreflight = false;
				if (waiter.settled || record.activePrompt !== waiter) {
					this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
					return await response;
				}
				if (record.cancelRequested && (waiter.cancelAcknowledged || waiter.cancelBeforeAdmission)) {
					this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
					await this.#settleCancelledPrompt(params.sessionId, record, waiter);
					return await response;
				}
				if (record.activePrompt === waiter) {
					record.activePrompt = undefined;
					record.busy = record.backgroundBusy;
					clearPromptWatchdog(waiter);
					// #5526's guarded release replaces the unguarded delete: it only clears
					// the entry when it still belongs to THIS waiter, so a successor's
					// acknowledgement is never dropped. Strictly narrower than the delete
					// it supersedes; dev's watchdog clear above is unaffected.
					this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
					void this.#publishPromptPhaseIdle(params.sessionId, record.adapter);
				}
				throw error;
			}
			waiter.awaitingProviderPreflight = false;
			if (waiter.settled || record.activePrompt !== waiter) {
				this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
				return await response;
			}
			if (record.cancelRequested && (waiter.cancelAcknowledged || waiter.cancelBeforeAdmission)) {
				this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
				await this.#settleCancelledPrompt(params.sessionId, record, waiter);
				return await response;
			}

			// Re-arm now that preflight is behind us: the bound armed before it already covered
			// this prompt's ownership window, and this call replaces that timer rather than
			// racing it, so the dispatched turn gets the full inactivity bound of its own.
			this.#armPromptWatchdog(params.sessionId, record, waiter);
			// Echo the user's own message back as `user_message_chunk`. Clients render their
			// transcript from session/update, so without this a prompt's text and any attached
			// image never appear in the client UI — only the agent's reply does. Replay
			// (session/load) already emits these; a live turn must too, and the image blocks
			// must be published verbatim so attachments are visible, not just fed to the model.
			// A first-turn readiness retry (issue #5574) skips the echo: the message was already
			// published on the first attempt and re-echoing would duplicate it in the transcript.
			if (echoUserMessage)
				for (const block of params.prompt) {
					if (block.type !== "text" && block.type !== "image") continue;
					if (block.type === "text" && block.text.length === 0) continue;
					await this.#publishSessionUpdate(
						params.sessionId,
						{
							sessionId: params.sessionId,
							update: { sessionUpdate: "user_message_chunk", content: block },
						},
						record.adapter,
					);
				}
			if (waiter.settled || record.activePrompt !== waiter) {
				return await response;
			}
			if (record.cancelRequested && (waiter.cancelAcknowledged || waiter.cancelBeforeAdmission)) {
				await this.#settleCancelledPrompt(params.sessionId, record, waiter);
				return await response;
			}
			waiter.dispatched = true;
			record.sdkIdle = false;
			// The turn is now dispatched to the host: this prompt owned the session's first turn,
			// so it — not a preflight rejection that threw before this point — is what settles
			// `firstPromptDone` in `prompt()` (review P2).
			if (retryReservation) retryReservation.admitted = true;

			waiter.acknowledgementPending = true;
			const promptAdapter = record.adapter;
			const acknowledgementTask = (async (): Promise<PromptResponse> => {
				if (waiter.settled || record.activePrompt !== waiter) return await response;
				const submit = async (): Promise<unknown> =>
					skillInvocation
						? await promptAdapter.control("skill.invoke", {
								...skillInvocation,
								clientRef,
								holdAwaitedJobs: true,
							})
						: stagedImages
							? await stagedImages.submit(
									promptAdapter,
									async staged =>
										await promptAdapter.prompt({ text: payload.text, clientRef, stagedImages: staged }),
								)
							: await promptAdapter.prompt({
									text: payload.text,
									clientRef,
									...(payload.images.length ? { images: payload.images } : {}),
								});
				let acknowledgement: unknown;
				try {
					acknowledgement = await submit();
				} catch (error) {
					if (!(error instanceof SdkClientError || error instanceof AcpSdkAdapterError) || error.code !== "busy")
						throw error;
					if (
						record.activePrompt !== waiter ||
						waiter.settled ||
						record.cancelRequested ||
						waiter.cancelAcknowledged ||
						waiter.cancelBeforeAdmission
					)
						throw error;
					const ready = await this.#waitForSessionIdle(record);
					if (!ready) throw error;
					if (
						record.activePrompt !== waiter ||
						waiter.settled ||
						record.cancelRequested ||
						waiter.cancelAcknowledged ||
						waiter.cancelBeforeAdmission
					)
						throw error;
					acknowledgement = await submit();
				}
				// A recovered waiter already owns its exact identity; a late ack cannot rebind it.
				if (waiter.settled && waiter.acknowledged) return await response;

				const acknowledgementCorrelation = promptAcknowledgement(acknowledgement);
				if (!acknowledgementCorrelation)
					throw new AcpSdkAdapterError(
						"invalid_prompt_acknowledgement",
						"SDK prompt acknowledgement must accept the prompt and include commandId and turnId.",
					);
				if (
					this.#sessions.get(params.sessionId) !== record ||
					record.adapter !== promptAdapter ||
					record.activePrompt !== waiter
				) {
					const current = this.#sessions.get(params.sessionId);
					const provisionalOwner = current?.uncertainAbortOwner;
					if (
						provisionalOwner?.kind === waiter.invocationKind &&
						provisionalOwner.clientRef === waiter.clientRef &&
						provisionalOwner.correlation === undefined &&
						this.#hasRetiredPromptCorrelation(params.sessionId, record, acknowledgementCorrelation)
					) {
						// A stale ACK cannot bind a provisional abort owner. Keep the fence
						// until this session is retired or new exact evidence is available.
						waiter.deferredFrames.length = 0;
						return await response;
					}
					this.#bindUncertainAbortOwner(params.sessionId, waiter, acknowledgementCorrelation);
					this.#rememberSettledPromptCorrelation(params.sessionId, record, acknowledgementCorrelation);
					const retainedOwner = current?.uncertainAbortOwner;
					if (
						current &&
						retainedOwner?.kind === waiter.invocationKind &&
						retainedOwner.clientRef === waiter.clientRef &&
						retainedOwner.correlation &&
						correlationsExactlyMatch(retainedOwner.correlation, acknowledgementCorrelation)
					) {
						await current.frameTail;
						const deferredFrames = waiter.deferredFrames.splice(0);
						let reconciledDeferredTerminal = false;
						for (const deferred of deferredFrames) {
							const deferredEvent = receivedSdkEvent(deferred.frame)?.event;
							if (!deferredEvent) continue;
							const deferredOutcome = terminalOutcome(deferredEvent);
							const validDeferredTerminal =
								(deferredEvent.type === "agent_end" && deferredOutcome !== undefined) ||
								(deferredEvent.type === "agent_failed" && deferredOutcome?.kind === "failed");
							const deferredCorrelation = sdkFrameCorrelation(deferred.frame, deferredEvent);
							if (
								!validDeferredTerminal ||
								!sdkFrameBelongsToSession(deferred.frame, deferredEvent, params.sessionId) ||
								!deferredCorrelation ||
								!hasCompleteCorrelation(deferredCorrelation) ||
								!correlationsExactlyMatch(deferredCorrelation, acknowledgementCorrelation)
							)
								continue;
							waiter.terminalReserved = true;
							await this.#handleSdkFrame(
								params.sessionId,
								current.adapter,
								deferred.frame,
								current.publicationGeneration,
							);
							reconciledDeferredTerminal = true;
							break;
						}
						if (!reconciledDeferredTerminal)
							void this.#recoverUncertainAbortAfterLateAcknowledgement(
								params.sessionId,
								current.adapter,
								retainedOwner,
							);
					} else {
						waiter.deferredFrames.length = 0;
					}
					return await response;
				}
				if (this.#hasRetiredPromptCorrelation(params.sessionId, record, acknowledgementCorrelation)) {
					try {
						const abortAcknowledgement = await record.adapter.cancel("turn");
						if (!isAbortAcknowledged(abortAcknowledgement, "turn"))
							throw new Error("SDK did not confirm retirement of the reused prompt correlation.");
					} catch (error) {
						await this.#failSession(
							params.sessionId,
							record.adapter,
							new AcpSdkAdapterError(
								"connection_closed",
								`ACP could not retire a prompt with a reused correlation: ${error instanceof Error ? error.message : String(error)}`,
							),
						);
						throw error;
					}
					throw new AcpSdkAdapterError(
						"invalid_prompt_acknowledgement",
						"SDK prompt acknowledgement reused a settled commandId/turnId pair.",
					);
				}
				// Retain the acknowledgement ingress boundary with its complete correlation.
				waiter.boundary = record.inboundSequence;
				waiter.correlation = acknowledgementCorrelation;
				waiter.acknowledged = true;
				this.#bindUncertainAbortOwner(params.sessionId, waiter, acknowledgementCorrelation);
				if (promptWaiterRetired(record, waiter)) {
					this.#rememberSettledPromptCorrelation(params.sessionId, record, acknowledgementCorrelation);
					return await response;
				}
				if (waiter.cancelBeforeAdmission && record.cancelRequested) {
					const scope = waiter.cancelBeforeAdmissionScope ?? "turn";
					// Keep the intent until an acknowledged abort or the prompt terminal settles it.
					void this.cancel({
						sessionId: params.sessionId,
						_meta: { gjc: { abortScope: scope } },
					} as CancelNotification).catch(error =>
						logger.warn("ACP could not retry a cancel after prompt admission", {
							sessionId: params.sessionId,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				}
				// Frames held while ownership was unknown belong to this prompt only when the
				// acknowledgement proves their complete correlation matches exactly.
				const deferredActivityFrames = waiter.deferredActivityFrames.splice(0);
				let observedDeferredActivity = false;
				for (const deferredFrame of deferredActivityFrames) {
					const deferredEvent = receivedSdkEvent(deferredFrame)?.event;
					const matchesWaiter = correlationsExactlyMatch(
						waiter.correlation,
						watchdogCorrelationFrom(deferredFrame, deferredEvent),
					);
					if (deferredEvent?.type === "agent_start" && !matchesWaiter) {
						const deferredCorrelation = sdkFrameCorrelation(deferredFrame, deferredEvent);
						const tombstoned =
							deferredCorrelation &&
							record.settledPromptCorrelations.some(settled =>
								correlationsExactlyMatch(settled, deferredCorrelation),
							);
						if (!tombstoned) {
							record.backgroundBusy = true;
							if (deferredCorrelation && hasCompleteCorrelation(deferredCorrelation)) {
								if (
									!record.backgroundCorrelations.some(owner =>
										correlationsExactlyMatch(owner, deferredCorrelation),
									)
								)
									record.backgroundCorrelations.push(deferredCorrelation);
							} else record.backgroundAnonymousCount++;
						}
					}
					if (matchesWaiter) {
						this.#observePromptActivity(waiter, deferredFrame);
						if (waiter.observedTurnActivity) record.promptObservedActivity = true;
						if (waiter.observedToolExecution) record.promptObservedToolExecution = true;
						observedDeferredActivity = true;
					}
				}
				if (observedDeferredActivity) this.#armPromptWatchdog(params.sessionId, record, waiter);
				const deferred = waiter.deferredFrames.splice(0);
				for (const { frame: deferredFrame, publicationGeneration: deferredGeneration } of deferred) {
					const deferredEvent = receivedSdkEvent(deferredFrame)?.event;
					if (!deferredEvent) continue;
					const deferredCorrelation = sdkFrameCorrelation(deferredFrame, deferredEvent) ?? {};
					const deferredOutcome =
						deferredEvent.type === "agent_end" || deferredEvent.type === "agent_failed"
							? terminalOutcome(deferredEvent)
							: undefined;
					const deferredIsTerminal =
						(deferredEvent.type === "agent_end" && deferredOutcome !== undefined) ||
						(deferredEvent.type === "agent_failed" && deferredOutcome?.kind === "failed");
					if (!hasCompleteCorrelation(deferredCorrelation)) {
						if (deferredIsTerminal)
							logDroppedPromptTerminal(
								params.sessionId,
								deferredEvent,
								"incomplete_correlation",
								deferredCorrelation,
								waiter.correlation,
							);
						continue;
					}
					const matchesPrompt = correlationsExactlyMatch(waiter.correlation, deferredCorrelation);
					if (
						!matchesPrompt &&
						deferredIsTerminal &&
						record.backgroundCorrelations.some(owner => correlationsExactlyMatch(owner, deferredCorrelation))
					) {
						record.backgroundCorrelations = record.backgroundCorrelations.filter(
							owner => !correlationsExactlyMatch(owner, deferredCorrelation),
						);
						record.backgroundBusy =
							record.backgroundAnonymousCount > 0 || record.backgroundCorrelations.length > 0;
						record.busy = true;
						continue;
					}
					if (
						!matchesPrompt &&
						record.settledPromptCorrelations.some(settled =>
							correlationsExactlyMatch(settled, deferredCorrelation),
						)
					)
						continue;
					if (!matchesPrompt) {
						if (deferredIsTerminal)
							logDroppedPromptTerminal(
								params.sessionId,
								deferredEvent,
								"correlation_mismatch",
								deferredCorrelation,
								waiter.correlation,
							);
						continue;
					}
					if (deferredIsTerminal) {
						waiter.terminalReserved = true;
						clearPromptWatchdog(waiter);
					}
					const task = record.frameTail.then(
						async () =>
							await this.#handleSdkFrame(params.sessionId, record.adapter, deferredFrame, deferredGeneration),
					);
					record.frameTail = task.catch(async error => {
						if (deferredGeneration !== record.publicationGeneration) return;
						if (record.activePrompt?.terminalReserved) return;
						await this.#failSession(params.sessionId, record.adapter, this.#frameProcessingFailure(error));
					});
				}
				this.#settlePrompt(params.sessionId, record, waiter);
				return await response;
			})()
				.catch(async error => {
					if (
						!(error instanceof SdkClientError || error instanceof AcpSdkAdapterError) ||
						error.code !== "uncertain_after_send"
					)
						throw error;
					if (record.adapter === promptAdapter)
						this.#startUncertainPromptRecovery(params.sessionId, record, waiter);
					return await response;
				})
				.finally(() => {
					waiter.acknowledgementPending = false;
					this.#releaseRetiredPromptAcknowledgement(params.sessionId, waiter);
				});
			// Settlement can win before the SDK answers `turn.prompt`; acknowledgement processing
			// must remain alive to tombstone its eventual correlation without holding the ACP caller.
			void acknowledgementTask.catch(() => undefined);
			try {
				return await Promise.race([response, acknowledgementTask]);
			} catch (error) {
				if (waiter.cancelAttempt && (await waiter.cancelAttempt) && waiter.settled) return await response;
				waiter.deferredFrames.length = 0;
				waiter.deferredActivityFrames.length = 0;
				clearPromptWatchdog(waiter);
				waiter.terminal = undefined;
				waiter.settled = true;
				if (record.activePrompt === waiter) {
					record.activePrompt = undefined;
					record.busy = record.backgroundBusy;
					void this.#publishPromptPhaseIdle(params.sessionId, record.adapter);
				}
				// Keep a late terminal for this (cancelled) turn closed, exactly like the
				// other settlement paths, so an aborted run's trailing frame can never
				// publish over a later prompt that reuses the identity.
				this.#rememberSettledPromptCorrelation(params.sessionId, record, waiter.correlation);
				// A prompt cancelled before the SDK acknowledged it still ends this turn by
				// client request, and ACP is explicit: "Agents MUST catch these errors and
				// return the semantically meaningful `cancelled` stop reason, so that Clients
				// can reliably confirm the cancellation." Surfacing the transport's `busy`
				// rejection instead would show the user a spurious error for their own cancel.
				if (
					record.cancelRequested &&
					(waiter.cancelAcknowledged ||
						(waiter.cancelBeforeAdmission && !waiter.acknowledged && !waiter.dispatched))
				) {
					record.cancelRequested = false;
					waiter.resolve({ stopReason: "cancelled" });
					// The client's turn is settled by the return; the advisory idle publication
					// must not gate it and must still be attempted so the running phase is
					// released (gjcRunning:false) instead of spinning behind a settled cancel.
					return { stopReason: "cancelled" };
				}
				throw error;
			}
		} finally {
			// IDs never handed to turn.prompt (cancel, failure, watchdog) must not hold host quota.
			stagedImages?.retire();
			// Exception exits can release ownership without settling the public response.
			// Wake successor admission without replacing the predecessor's original result.
			completeOwnership();
		}
	}

	async cancel(params: CancelNotification): Promise<void> {
		return await this.#cancel(params);
	}

	async #cancel(params: CancelNotification, preserveSuccessorAdmission = false): Promise<void> {
		const record = this.#sessions.get(params.sessionId);
		// A session re-attaching in place is still there: cancel whatever prompt it carries once it settles.
		const reattaching = record ? undefined : this.#reattachingSessions.get(params.sessionId);
		if (reattaching) {
			await reattaching;
			if (this.#sessions.has(params.sessionId)) return await this.cancel(params);
		}
		if (!record) throw new AcpSdkAdapterError("not_found", `Unknown session, not found: ${params.sessionId}`);
		// Record the client's intent before awaiting the SDK so a prompt that rejects
		// mid-cancel (e.g. preflight `busy`) can still settle as `cancelled`.
		record.cancelRequested = true;
		const localCommand = !record.activePrompt && record.pendingPromptAdmission?.localCommand === true;
		if (!preserveSuccessorAdmission) this.#settlePendingPromptAdmission(record, { kind: "cancelled" });
		// C04 terminal abort: an external client cancel stops the current turn
		// (`scope:"turn"`, the default, matching the SDK `turn.abort` default and
		// other ACP clients' cancel behavior). A client that also wants exact owned
		// subagents and background tasks stopped opts in with
		// `_meta.gjc.abortScope: "owned"` (or `GJC_ACP_ABORT_SCOPE=owned`).
		const scope = resolveAcpAbortScope(params._meta, process.env);
		// The current turn is a model-free builtin answered locally: settling its reservation
		// above cancels it, and the host has no turn to abort.
		if (localCommand && scope === "turn") {
			record.cancelRequested = false;
			return;
		}
		const waiter = record.activePrompt;
		const waiterWasUnacknowledged = waiter !== undefined && !waiter.acknowledged;
		const waiterWasBeforeActivity = waiter !== undefined && !waiter.observedTurnActivity;
		if (waiter) {
			// Overlapping cancels must not lose an earlier successful
			// acknowledgement: ANY successful attempt resolves the shared
			// waiter promise IMMEDIATELY (aggregation, not request-order
			// serialization — an unanswered first attempt must not delay the
			// second attempt's acknowledged success, or a prompt rejection
			// awaiting cancelAttempt could hang past the grace bound; review
			// thread P2). The LAST failing attempt resolves false. In-flight
			// attempts are counted so a failure only clears the shared intent
			// when no earlier attempt can still acknowledge.
			waiter.pendingCancelAttempts = (waiter.pendingCancelAttempts ?? 0) + 1;
			if (!waiter.cancelAttemptResolve) {
				const deferred = Promise.withResolvers<boolean>();
				waiter.cancelAttempt = deferred.promise;
				waiter.cancelAttemptResolve = deferred.resolve;
			}
		}
		try {
			let acknowledgement = await record.adapter.cancel(scope);
			let acknowledgementScope = scope;
			if (
				!isAbortAcknowledged(acknowledgement, scope) &&
				(isAbortNoEffect(acknowledgement) || isAbortUncertain(acknowledgement)) &&
				(waiterWasUnacknowledged || waiterWasBeforeActivity) &&
				waiter &&
				record.activePrompt === waiter &&
				!waiter.settled
			) {
				// An uncertain replay result is not proof that the worker stopped, but it
				// also must not erase a cancellation that arrived before prompt admission.
				// Retain the intent and retry once the prompt acknowledgement/start gives
				// the abort a concrete active turn to target.
				waiter.cancelBeforeAdmission = true;
				waiter.cancelBeforeAdmissionScope =
					waiter.cancelBeforeAdmissionScope === "owned" || scope === "owned" ? "owned" : "turn";
				if (waiter.acknowledged) {
					// The first abort raced prompt admission. Retry now that the turn is admitted.
					acknowledgementScope = waiter.cancelBeforeAdmissionScope;
					acknowledgement = await record.adapter.cancel(acknowledgementScope);
				}
			}
			const result = object(object(acknowledgement)?.result) ?? object(acknowledgement);
			if (!isAbortAcknowledged(acknowledgement, acknowledgementScope))
				throw new AcpSdkAdapterError(
					"abort_unacknowledged",
					"SDK did not acknowledge cancellation of the active prompt.",
				);
			if (waiter) {
				waiter.cancelAcknowledged = true;
			}
			if (waiter && record.activePrompt !== waiter) {
				waiter.cancelAttemptResolve?.(true);
				return;
			}
			if (
				result?.disposition === "preflight_cancelled" &&
				waiter &&
				record.activePrompt === waiter &&
				!waiter.acknowledged &&
				!waiter.settled
			) {
				record.activePrompt = undefined;
				record.busy = record.backgroundBusy;
				record.cancelRequested = false;
				clearPromptWatchdog(waiter);
				waiter.settled = true;
				this.#fenceRetiredPromptAcknowledgement(params.sessionId, waiter);
				waiter.deferredFrames.length = 0;
				waiter.deferredActivityFrames.length = 0;
				waiter.terminal = undefined;
				waiter.resolve({ stopReason: "cancelled" });
				this.#flushFailureDiagnostics(params.sessionId, waiter, record.adapter);
				// Release the running phase for consistency with the resolved cancel; the
				// publication is advisory and must never gate the settlement above.
				void this.#publishPromptPhaseIdle(params.sessionId, record.adapter);
			} else {
				if (waiter && record.activePrompt === waiter && waiter.terminal && !waiter.settled)
					this.#settlePrompt(params.sessionId, record, waiter);
				// The acknowledgement proves the run was aborted, not that its terminal was
				// published. Arm the bounded settlement so the turn cannot outlive the cancel.
				else this.#scheduleCancelSettlement(params.sessionId, record);
			}
			waiter?.cancelAttemptResolve?.(true);
		} catch (error) {
			let cancellationError = error;
			const abortDetails = error instanceof SdkClientError ? object(error.details) : undefined;
			if (
				error instanceof SdkClientError &&
				error.code === "uncertain_after_send" &&
				abortDetails?.operation === "turn.abort" &&
				waiter &&
				record.activePrompt === waiter &&
				waiter.dispatched &&
				!waiter.settled
			) {
				if (waiter.terminalReserved) {
					await record.frameTail;
					if (record.activePrompt === waiter && waiter.terminal && !waiter.settled)
						this.#settlePrompt(params.sessionId, record, waiter);
					waiter.cancelAttemptResolve?.(true);
					return;
				}
				this.#retainUncertainAbortOwner(params.sessionId, record, waiter);
				let recovery = record.statusRecovery === waiter ? record.statusRecoveryTask : undefined;
				if (!recovery && this.#startUncertainPromptRecovery(params.sessionId, record, waiter))
					recovery = record.statusRecoveryTask;
				if (recovery) {
					const recoveryResult = await recovery;
					if (
						recoveryResult.kind === "terminal" ||
						(recoveryResult.kind === "ownership_lost" && waiter.terminalReserved)
					) {
						record.cancelRequested = false;
						waiter.cancelAttemptResolve?.(true);
						return;
					}
					cancellationError =
						recoveryResult.kind === "uncertain"
							? recoveryResult.error
							: recoveryResult.kind === "in_flight"
								? new AcpSdkAdapterError(
										"terminal_uncertain",
										"SDK did not acknowledge cancellation; the turn is still in flight.",
									)
								: new AcpSdkAdapterError(
										"terminal_uncertain",
										"ACP abort recovery lost ownership before exact terminal evidence was resolved. No mutation was replayed.",
									);
				} else {
					cancellationError = new AcpSdkAdapterError(
						"terminal_uncertain",
						"ACP abort could not retain recovery ownership. No mutation was replayed.",
					);
				}
			}
			// With no active prompt the cancel intent normally clears — except when a first-turn
			// retry is reserved across its backoff gap. That reservation owner has not yet observed
			// the cancel; clearing it here would let the retry resubmit a turn the client cancelled
			// (review P1). Leave the flag for the retry's post-backoff check to settle as cancelled.
			if (!waiter && !record.pendingFirstPromptRetry) record.cancelRequested = false;
			// Only the LAST in-flight attempt resolves the shared promise false;
			// an earlier attempt may still acknowledge (review thread P2). After
			// every attempt of this wave failed, RE-ARM the aggregate: a later
			// cancellation wave must get a fresh resolver — a stale resolved-false
			// promise would let the prompt path observe the old failure
			// immediately and report cancelled while the retry is still pending
			// (review thread P2).
			// Only clear and re-arm the aggregate when the LAST in-flight
			// attempt fails AND the entire wave was unacknowledged: a
			// failing attempt that follows an acknowledged one must not
			// erase the already-resolved successful aggregate, or a later
			// cancel installs a fresh unresolved cancelAttempt that a
			// concurrent prompt-preflight rejection awaits past the grace
			// bound (review thread P2).
			if (waiter && (waiter.pendingCancelAttempts ?? 0) <= 1 && !waiter.cancelAcknowledged) {
				waiter.cancelAttemptResolve?.(false);
				waiter.cancelAttempt = undefined;
				waiter.cancelAttemptResolve = undefined;
			}
			const cancelWaveSettled = !waiter || waiter.cancelAcknowledged || (waiter.pendingCancelAttempts ?? 0) <= 1;
			if (cancelWaveSettled && waiter && record.activePrompt === waiter && waiter.terminal && !waiter.settled)
				this.#settlePrompt(params.sessionId, record, waiter);
			throw cancellationError;
		} finally {
			if (waiter) {
				waiter.pendingCancelAttempts = Math.max(0, (waiter.pendingCancelAttempts ?? 1) - 1);
				if (
					waiter.pendingCancelAttempts === 0 &&
					!waiter.cancelAcknowledged &&
					!waiter.cancelBeforeAdmission &&
					record.activePrompt === waiter
				) {
					record.cancelRequested = false;
				}
			}
		}
	}

	#settlePendingPromptAdmission(record: SessionRecord, settlement: PromptAdmissionSettlement): void {
		const reservation = record.pendingPromptAdmission;
		if (!reservation) return;
		reservation.settlement ??= settlement;
		if (settlement.kind === "cancelled") reservation.cancelled = true;
		reservation.wake();
		for (const resolve of record.idleWaiters) resolve();
		record.idleWaiters.clear();
	}

	/**
	 * `aborted: true` means the run is gone, so the pending prompt is already over even
	 * if no normalized terminal follows. Without this the waiter stays pending forever:
	 * the client's turn never resolves, its composer stays in the running phase, and
	 * every later `session/prompt` is refused with `conflict`.
	 */
	#scheduleCancelSettlement(id: string, record: SessionRecord): void {
		const waiter = record.activePrompt;
		if (!waiter || waiter.settled) return;
		setTimeout(() => {
			void this.#settleCancelledPrompt(id, record, waiter);
		}, this.#cancelSettlementGraceMs).unref?.();
	}

	async #settleCancelledPrompt(id: string, record: SessionRecord, waiter: PromptWaiter): Promise<void> {
		// The authoritative terminal wins whenever it arrives in time; this only runs
		// after an acknowledged abort or before turn dispatch for this waiter.
		const preAdmissionCancellation = waiter.cancelBeforeAdmission && !waiter.acknowledged && !waiter.dispatched;
		if (!waiter.cancelAcknowledged && !preAdmissionCancellation) return;
		if (this.#sessions.get(id) !== record || record.activePrompt !== waiter || waiter.settled) return;
		if (waiter.terminalReserved) return;
		// An overlapping acknowledged cancel does not supersede the earlier
		// uncertain abort's bounded terminal lookup. Let that exact read either
		// prove a terminal or retire the waiter as still uncertain before grace
		// settlement can discard its foreground recovery owner.
		if (record.statusRecovery === waiter && this.#ownsUncertainAbort(record, waiter)) return;
		const uncertainAbortOwner = this.#uncertainAbortOwners.get(id);
		if (uncertainAbortOwner && this.#ownsUncertainAbort(record, waiter)) {
			record.uncertainAbortOwner = uncertainAbortOwner;
			const ownerCorrelation = uncertainAbortOwner.correlation;
			if (
				ownerCorrelation &&
				!record.backgroundCorrelations.some(owner => correlationsExactlyMatch(owner, ownerCorrelation))
			)
				record.backgroundCorrelations.push(ownerCorrelation);
			record.backgroundBusy = true;
		}
		record.activePrompt = undefined;
		if (!record.backgroundBusy) record.busy = false;
		clearPromptWatchdog(waiter);
		record.cancelRequested = false;
		waiter.cancelBeforeAdmission = false;
		waiter.cancelBeforeAdmissionScope = undefined;
		waiter.settled = true;
		this.#fenceRetiredPromptAcknowledgement(id, waiter);
		waiter.deferredFrames.length = 0;
		waiter.deferredActivityFrames.length = 0;
		waiter.terminal = undefined;
		// A late terminal for this turn must stay closed rather than publish over a
		// prompt the client has already been told is cancelled.
		this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
		// The client's turn ends with the resolution, not with the advisory idle update.
		// Publishing the phase transition first made a backpressured ACP transport hold
		// the settlement hostage: `sessionUpdate` awaits the stream write, a client that
		// stops reading (force-cancel in progress) blocks it, and `waiter.resolve` never
		// ran — the acknowledged cancel left the prompt pending forever, the client
		// force-cancelled, and the next prompt collided with the stale foreground turn.
		waiter.resolve({ stopReason: "cancelled" });
		this.#flushFailureDiagnostics(id, waiter, record.adapter);
		void this.#publishPromptPhaseIdle(id, record.adapter);
	}

	async extMethod(method: string, params: JsonObject): Promise<JsonObject> {
		// An unrecognized extension method is a protocol failure, not an application
		// result: it must reach the client as JSON-RPC -32601 rather than a resolved
		// payload. Recognized `_gjc/*` methods keep their `{ok:false}` result contract.
		if (!ACP_EXTENSION_METHODS.includes(method)) throw RequestError.methodNotFound(method);
		// Standard ACP request: failures must reject so the connection boundary maps
		// them to JSON-RPC errors rather than resolving to the `_gjc/sdk/*` `{ ok: false }` envelope.
		if (method === "session/set_model") {
			const input = object(params);
			if (!input) throw new AcpSdkAdapterError("invalid_input", "params must be an object.");
			const sessionId = typeof input.sessionId === "string" ? input.sessionId : undefined;
			const modelId = typeof input.modelId === "string" ? input.modelId : undefined;
			if (!sessionId) throw new AcpSdkAdapterError("invalid_input", "sessionId is required.");
			if (!modelId) throw new AcpSdkAdapterError("invalid_input", "modelId is required.");
			await this.setSessionConfigOption({ sessionId, configId: MODEL_CONFIG_ID, value: modelId });
			return {};
		}
		try {
			if (method === "_gjc/sdk/global") {
				const result = await (await this.#brokerAdapter()).handle(method, params);
				return object(result) ?? {};
			}
			const id = typeof params.sessionId === "string" ? params.sessionId : undefined;
			if (!id) throw new AcpSdkAdapterError("invalid_input", "sessionId is required.");
			const adapter = this.#adapter(id);
			const record = this.#sessions.get(id);
			if (
				method !== "_gjc/sdk/control" ||
				!record ||
				record.adapter !== adapter ||
				typeof params.operation !== "string" ||
				!ACP_CONTROL_TURN_OPERATIONS.has(params.operation)
			)
				return object(await adapter.handle(method, params)) ?? {};
			record.pendingControlTurnSubmissions++;
			let result: unknown;
			try {
				result = await adapter.handle(method, params);
			} finally {
				this.#settleControlTurnSubmission(id, record, adapter, result);
			}
			return object(result) ?? {};
		} catch (error) {
			let code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "internal";
			let message = error instanceof Error ? error.message : String(error);

			// Redact lock paths from broker startup refusal errors to prevent exposing local paths in ACP responses.
			// Unwrap AggregateError to handle cleanup failures alongside primary refusal.
			const normalized = normalizeBrokerLockRefusalError(error);
			if (normalized.refusalCode !== undefined) {
				code = "broker_unavailable";
				message = normalized.cleanupUnverified
					? `${brokerLockRefusalApiMessage(normalized.refusalCode)} Spawned broker cleanup was not verified.`
					: brokerLockRefusalApiMessage(normalized.refusalCode);
			} else if (normalized.primaryError instanceof BrokerStartupError && normalized.primaryError.lockRefused) {
				code = "broker_unavailable";
				const refusalMsg = normalized.primaryError.refusalCode
					? brokerLockRefusalApiMessage(normalized.primaryError.refusalCode)
					: "SDK broker startup refused existing lock (held by an owner whose liveness cannot be verified).";
				message = normalized.cleanupUnverified
					? `${refusalMsg} Spawned broker cleanup was not verified.`
					: refusalMsg;
			}

			return { ok: false, error: { code, message } };
		}
	}

	/**
	 * Record the turn a generic control submission started, then release the frames held while
	 * its response was in flight. A turn's first frames can precede the control response, so the
	 * work runs on the frame queue: after every frame that arrived before the response and before
	 * every frame that arrives after it. A steer degrade starts no turn and records nothing.
	 */
	#settleControlTurnSubmission(id: string, record: SessionRecord, adapter: AcpSdkAdapter, result: unknown): void {
		const queuedAsSteer = object(object(result)?.result ?? result)?.queuedAs === "steer";
		const correlation = queuedAsSteer ? undefined : promptAcknowledgement(result);
		const task = record.frameTail.then(async () => {
			record.pendingControlTurnSubmissions = Math.max(0, record.pendingControlTurnSubmissions - 1);
			if (
				correlation &&
				hasCompleteCorrelation(correlation) &&
				!record.controlTurnCorrelations.some(owner => correlationsExactlyMatch(owner, correlation))
			) {
				record.controlTurnCorrelations.push(correlation);
				if (record.controlTurnCorrelations.length > CONTROL_TURN_CORRELATION_RETENTION)
					record.controlTurnCorrelations.shift();
			}
			// Replayed in arrival order; frames still unowned are held again while another
			// submission is pending, and dropped by the ordinary ownership gate otherwise.
			for (const { frame, publicationGeneration } of record.controlTurnDeferredFrames.splice(0))
				await this.#handleSdkFrame(id, adapter, frame, publicationGeneration);
		});
		record.frameTail = task.catch(async error => {
			if (this.#sessions.get(id) !== record || record.activePrompt?.terminalReserved) return;
			await this.#failSession(id, adapter, this.#frameProcessingFailure(error));
		});
	}

	/** Whether a correlated frame belongs to a turn this connection started through control. */
	#ownsControlTurn(record: SessionRecord, correlation: PromptCorrelation): boolean {
		return record.controlTurnCorrelations.some(owner => correlationsExactlyMatch(owner, correlation));
	}

	/**
	 * Hold an unowned correlated frame while a control turn submission awaits its response: it may
	 * be the submitted turn's own early frame. Returns false when nothing is pending or the hold is
	 * full, so the frame takes the ordinary ownership path at once.
	 */
	#holdForControlTurn(record: SessionRecord, frame: JsonObject, publicationGeneration: number): boolean {
		if (
			record.pendingControlTurnSubmissions === 0 ||
			record.controlTurnDeferredFrames.length >= CONTROL_TURN_DEFERRED_FRAME_RETENTION
		)
			return false;
		record.controlTurnDeferredFrames.push({ frame, publicationGeneration });
		return true;
	}

	get signal(): AbortSignal {
		return this.#connection.signal;
	}
	get closed(): Promise<void> {
		return this.#connection.closed;
	}

	#sessionEpoch(id: string): number {
		return this.#sessionEpochs.get(id) ?? 0;
	}

	#advanceSessionEpoch(id: string): void {
		this.#sessionEpochs.set(id, this.#sessionEpoch(id) + 1);
	}

	#assertSessionEpoch(id: string, epoch: number): void {
		if (this.#disposed || this.#tearingDown.has(id) || this.#sessionEpoch(id) !== epoch)
			throw new AcpSdkAdapterError("connection_closed", `ACP session ${id} was closed while attaching.`);
	}

	#beginTeardown(id: string): void {
		this.#tearingDown.set(id, (this.#tearingDown.get(id) ?? 0) + 1);
	}

	#finishTeardown(id: string): void {
		const remaining = (this.#tearingDown.get(id) ?? 1) - 1;
		if (remaining > 0) this.#tearingDown.set(id, remaining);
		else this.#tearingDown.delete(id);
	}

	#enqueueLifecycleOperation<T>(id: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#lifecycleOperations.get(id) ?? Promise.resolve();
		const result = previous.catch(() => undefined).then(operation);
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		this.#lifecycleOperations.set(id, settled);
		void settled.finally(() => {
			if (this.#lifecycleOperations.get(id) === settled) this.#lifecycleOperations.delete(id);
		});
		return result;
	}

	#lifecycleIdempotencyKey(id: string, operation: "session.close" | "session.delete"): string {
		return `acp:${operation}:${id}`;
	}

	#isAlreadyGone(error: unknown): boolean {
		return (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			((error.code === "not_found" || error.code === "resource_gone") as boolean)
		);
	}

	#isDefinitiveBrokerResponse(error: unknown): boolean {
		// Response-derived client errors retain the broker error as details. Responses
		// that represent ongoing or ambiguous lifecycle work must keep their key.
		if (!(error instanceof SdkClientError)) return false;
		const details = object(error.details);
		if (details?.code !== error.code || details.message !== error.message) return false;
		return !["terminal_uncertain", "cleanup_pending", "broker_restarting", "unavailable"].includes(error.code);
	}

	async #ensureRouterReady(): Promise<void> {
		if (!this.#routerStartPromise) {
			let pending!: Promise<void>;
			pending = this.#router.start().catch(error => {
				if (this.#routerStartPromise === pending) this.#routerStartPromise = undefined;
				throw error;
			});
			this.#routerStartPromise = pending;
		}
		await this.#routerStartPromise;
	}

	async #attachExisting(id: string, cwd: string, mcpServers: SessionLifecycleMcpServer[] = []): Promise<void> {
		const epoch = this.#sessionEpoch(id);
		const attached = this.#sessions.get(id);
		if (attached) {
			if (path.resolve(attached.cwd) !== path.resolve(cwd))
				throw new AcpSessionScopeConflictError(`ACP session ${id} has conflicting cwd authority.`);
			// ACP clients replay their declared MCP servers when reconnecting. The live
			// session host remains authoritative for its immutable configuration, so
			// attachment must not reinterpret the replay as a mutation request.
			this.#pendingDeleteLocators.delete(id);
			if (attached.primaryControlSurface === "sdk") await attached.adapter.ensureProviders();
			return;
		}
		const knownCwd = this.#knownSessionCwds.get(id);
		if (knownCwd && path.resolve(knownCwd) !== path.resolve(cwd))
			throw new AcpSessionScopeConflictError(`ACP session ${id} has conflicting cwd authority.`);
		const resolving = this.#resolvingExisting.get(id);
		if (resolving?.epoch === epoch) {
			await resolving.task;
			this.#assertSessionEpoch(id, epoch);
			const resolved = this.#sessions.get(id);
			if (!resolved) throw new AcpSdkAdapterError("unavailable", `ACP session ${id} did not attach.`);
			if (path.resolve(resolved.cwd) !== path.resolve(cwd))
				throw new AcpSessionScopeConflictError(`ACP session ${id} has conflicting cwd authority.`);
			return;
		}

		const task = this.#resolveExistingAttachment(id, cwd, epoch, mcpServers);
		const pending = { epoch, task };
		this.#resolvingExisting.set(id, pending);
		try {
			await task;
			this.#assertSessionEpoch(id, epoch);
		} finally {
			if (this.#resolvingExisting.get(id) === pending) this.#resolvingExisting.delete(id);
		}
	}

	async #resolveExistingAttachment(
		id: string,
		cwd: string,
		epoch: number,
		mcpServers: SessionLifecycleMcpServer[],
	): Promise<void> {
		this.#assertSessionEpoch(id, epoch);
		const indexed = await this.#scopedBrokerSession(id, cwd);
		this.#assertSessionEpoch(id, epoch);
		if (indexed?.live) {
			// A reconnect may repeat the client's MCP declaration. Attaching to the
			// existing endpoint preserves the live host's immutable configuration.
			try {
				await this.#attach(id, cwd, epoch);
				return;
			} catch (error) {
				// A long-lived ACP process can outlast the Router's attachment while the broker
				// index still reports the host live. Resume re-proves the host and either returns
				// its exact endpoint (`reused`) or relaunches it, so only this error falls through.
				if (!(error instanceof RouterAttachmentMissingError)) throw error;
				this.#assertSessionEpoch(id, epoch);
				logger.warn(
					`ACP session ${id} is broker-live without a Router attachment; retrying through session.resume.`,
				);
			}
		}

		const saved = await this.#resolveSavedSession(id, cwd);
		this.#assertSessionEpoch(id, epoch);
		const result = await this.#launchSessionWithMcp(
			"session.resume",
			{
				cwd,
				sessionId: id,
				sessionPath: saved,
				target: { path: cwd },
				readinessTimeoutMs: ACP_SESSION_READINESS_TIMEOUT_MS,
				...(mcpServers.length > 0 ? { mcpServers } : {}),
			},
			randomUUID(),
			mcpServers,
		);
		this.#assertSessionEpoch(id, epoch);
		await this.#attach(id, cwd, epoch, result);
	}

	async #scopedBrokerSession(id: string, cwd: string): Promise<BrokerSession | undefined> {
		const canonicalCwd = await canonicalSessionCwd(cwd);
		const adapter = await this.#brokerAdapter();
		const result = await collectAcpSessionList(input => adapter.global("session.list", input), { cwd: canonicalCwd });

		const matches: BrokerSession[] = [];
		for (const item of Array.isArray(result?.sessions) ? result.sessions : []) {
			const session = object(item) as BrokerSession | undefined;
			if (session?.sessionId !== id) continue;
			if (typeof session.locator?.cwd !== "string" || session.locator.cwd !== canonicalCwd)
				throw new AcpSessionScopeConflictError(`Broker returned conflicting session scope for ${id}.`);
			matches.push(session);
		}
		if (matches.length > 1) throw new AcpSessionScopeConflictError(`Broker returned duplicate session id: ${id}`);
		return matches[0];
	}

	async #attach(
		id: string,
		cwd: string,
		epoch = this.#sessionEpoch(id),
		lifecycleResult?: unknown,
		deadline?: number,
	): Promise<void> {
		this.#assertSessionEpoch(id, epoch);
		const existing = this.#sessions.get(id);
		if (existing) {
			if (path.resolve(existing.cwd) !== path.resolve(cwd))
				throw new AcpSessionScopeConflictError(`ACP session ${id} has conflicting cwd authority.`);
			if (existing.primaryControlSurface === "sdk") await existing.adapter.ensureProviders(deadline);
			return;
		}
		const attaching = this.#attaching.get(id);
		if (attaching?.epoch === epoch) {
			await attaching.task;
			this.#assertSessionEpoch(id, epoch);
			const attached = this.#sessions.get(id);
			if (!attached) throw new AcpSdkAdapterError("unavailable", `ACP session ${id} did not attach.`);
			if (path.resolve(attached.cwd) !== path.resolve(cwd))
				throw new AcpSessionScopeConflictError(`ACP session ${id} has conflicting cwd authority.`);
			return;
		}

		const task = this.#attachEndpoint(id, cwd, epoch, lifecycleResult, deadline);
		const pending = { epoch, task };
		this.#attaching.set(id, pending);
		try {
			await task;
			this.#assertSessionEpoch(id, epoch);
		} finally {
			if (this.#attaching.get(id) === pending) this.#attaching.delete(id);
		}
	}

	async #attachEndpoint(
		id: string,
		cwd: string,
		epoch: number,
		lifecycleResult?: unknown,
		deadline?: number,
	): Promise<void> {
		let adapter: AcpSdkAdapter | undefined;
		const bufferedFrames: Record<string, unknown>[] = [];
		const pendingAdapterFrames: Record<string, unknown>[] = [];
		const requestOptions = deadline === undefined ? undefined : { deadline };
		let unsubscribePendingFrames = () => {};
		this.#pendingRouterFrames.set(id, bufferedFrames);
		try {
			await this.#ensureRouterReady();
			await this.#router.reconcile({ waitForReplay: false });
			if (lifecycleResult) await this.#router.adoptLifecycleResult(lifecycleResult, { sessionId: id, cwd });
			let currentAttachment = this.#router.attachment(id);
			for (let attempt = 0; !currentAttachment && attempt < 40; attempt++) {
				if (deadline !== undefined && Date.now() >= deadline) break;
				await Bun.sleep(50);
				await this.#router.reconcile();
				currentAttachment = this.#router.attachment(id);
			}
			if (!currentAttachment) throw new RouterAttachmentMissingError(id);
			adapter = new AcpSdkAdapter({
				router: this.#router,
				attachment: currentAttachment,
				sessionId: id,
				connection: this.#reverseConnection(id),
				providers: this.#providers(),
			});
			unsubscribePendingFrames = adapter.onFrame(frame => pendingAdapterFrames.push(frame));
			this.#pendingRouterAdapters.set(id, adapter);
			// Query startup provenance before activating reverse providers. A CLI
			// host must retain terminal permission/UI leases and lifecycle authority;
			// a broker-launched SDK host keeps ACP ownership across reconnects.
			await adapter.start({ activateProviders: false });
			let capabilities: JsonObject | undefined;
			// A query that never answered and a host that answered without provenance are
			// different operator problems, so the failure is retained instead of discarded.
			let capabilitiesFailure: unknown;
			try {
				const response = object(await adapter.query("runtime.capabilities", {}, undefined, requestOptions));
				const result = object(response?.result) ?? response;
				// Q18 is a paged query surface: the capability object arrives as the single
				// page item, so fall back to the envelope only for direct-result hosts.
				capabilities = object(pageItems(result)[0]) ?? result;
			} catch (error) {
				capabilitiesFailure = error;
			}
			const primaryControlSurface = resolveStartupProvenance({
				sessionId: id,
				capabilities,
				queryFailure: capabilitiesFailure,
			});
			if (primaryControlSurface === "sdk") {
				adapter.authorizeProviderActivation();
				await adapter.ensureProviders(deadline);
				await applyAcpPermissionMode(adapter, this.#clientCapabilities, undefined, requestOptions);
			}
			this.#assertSessionEpoch(id, epoch);
			const exactAttachment = this.#router.attachment(id) ?? currentAttachment;
			if (!exactAttachment.isCurrent())
				throw new AcpSdkAdapterError("unavailable", `ACP session ${id} lost exact Router authority.`);
			const retainedAbortOwner = this.#uncertainAbortOwners.get(id);
			const record: SessionRecord = {
				cwd,
				adapter,
				primaryControlSurface,
				attachment: exactAttachment,
				closeIdempotencyKey: randomUUID(),
				unsubscribe: () => {},
				reconnectUnsubscribe: () => {},
				frameTail: Promise.resolve(),
				publicationGeneration: 0,
				settledPromptCorrelations: this.#retiredPromptCorrelations.get(id) ?? [],
				inboundSequence: 0,
				connectionId: adapter.connectionId,
				busy: retainedAbortOwner !== undefined,
				backgroundBusy: retainedAbortOwner !== undefined,
				backgroundAnonymousCount: 0,
				backgroundCorrelations: retainedAbortOwner?.correlation ? [retainedAbortOwner.correlation] : [],
				controlTurnCorrelations: [],
				pendingControlTurnSubmissions: 0,
				controlTurnDeferredFrames: [],
				sdkIdle: retainedAbortOwner === undefined,
				idleWaiters: new Set(),
				toolArgs: new Map(),
				uncertainAbortOwner: retainedAbortOwner,
			};
			// Preserve first-turn state across reattachment (issue #5574). The startup-readiness
			// retry only guards a session's very first logical prompt; a fresh record built on
			// reconnect/reattach would otherwise reset that guard and let a later prompt take the
			// retry — and re-run — path. Reattachment retains the session's settled prompt
			// correlations, so a non-empty set proves at least one prompt has already completed.
			if (record.settledPromptCorrelations.length > 0) record.firstPromptDone = true;
			record.unsubscribe = adapter.onFrame(frame => this.#enqueueSdkFrame(id, adapter!, frame));
			record.reconnectUnsubscribe = adapter.onReconnectFailed(error =>
				this.#recoverSessionAfterTransportFailure(id, adapter!, error),
			);
			this.#sessions.set(id, record);
			this.#unrecoverableSessions.delete(id);
			unsubscribePendingFrames();
			for (const frame of bufferedFrames) adapter.acceptFrame(frame);
			for (const frame of pendingAdapterFrames) this.#enqueueSdkFrame(id, adapter, frame);
			this.#pendingRouterAdapters.delete(id);
			this.#pendingRouterFrames.delete(id);
			this.#knownSessionCwds.set(id, cwd);
			// Host provenance is authoritative for lifecycle authority: a CLI-primary host
			// keeps it in its terminal even when this connection created the session.
			if (primaryControlSurface === "sdk") this.#ownedSessionIds.add(id);
			else this.#ownedSessionIds.delete(id);
			this.#assertSessionEpoch(id, epoch);
			// A successful attachment establishes a new live-owner epoch. Any locator
			// retained from an earlier cleanup_pending delete belongs to the terminal
			// owner and must not suppress remote close when this live session is deleted.
			this.#pendingDeleteLocators.delete(id);
			this.#pendingCloseIdempotencyKeys.delete(id);
		} catch (error) {
			unsubscribePendingFrames();
			this.#pendingRouterAdapters.delete(id);
			this.#pendingRouterFrames.delete(id);
			if (adapter && this.#sessions.get(id)?.adapter === adapter) {
				try {
					await this.#teardownSession(id, "attachment failed", false);
				} finally {
					if (!this.#uncertainAbortOwners.has(id)) {
						this.#knownSessionCwds.delete(id);
						this.#knownSessionMcpServers.delete(id);
					}
					this.#ownedSessionIds.delete(id);
				}
			} else if (adapter) {
				try {
					await adapter.close();
				} catch {}
				try {
					await this.#router.attachment(id)?.retire?.();
				} catch {}
			} else {
				try {
					await this.#router.attachment(id)?.retire?.();
				} catch {}
			}
			throw error;
		}
	}

	#rememberSettledPromptCorrelation(id: string, record: SessionRecord, correlation: PromptCorrelation): void {
		if (!hasCompleteCorrelation(correlation)) return;
		const shared = this.#retiredPromptCorrelations.get(id);
		const retained = shared ?? record.settledPromptCorrelations;
		if (shared && shared !== record.settledPromptCorrelations) {
			for (const candidate of record.settledPromptCorrelations) {
				if (
					hasCompleteCorrelation(candidate) &&
					!retained.some(settled => correlationsExactlyMatch(settled, candidate))
				)
					retained.push(candidate);
			}
		}
		if (!retained.some(settled => correlationsExactlyMatch(settled, correlation))) retained.push(correlation);
		while (retained.length > SETTLED_PROMPT_CORRELATION_RETENTION) retained.shift();
		record.settledPromptCorrelations = retained;
		this.#retiredPromptCorrelations.set(id, retained);
	}

	#hasRetiredPromptCorrelation(id: string, record: SessionRecord, correlation: PromptCorrelation): boolean {
		return (this.#retiredPromptCorrelations.get(id) ?? record.settledPromptCorrelations).some(settled =>
			correlationsExactlyMatch(settled, correlation),
		);
	}

	#fenceRetiredPromptAcknowledgement(id: string, waiter: PromptWaiter): void {
		if (waiter.dispatched && waiter.acknowledgementPending && !waiter.acknowledged)
			this.#retiredPromptAcknowledgements.set(id, waiter);
	}

	#releaseRetiredPromptAcknowledgement(id: string, waiter: PromptWaiter): void {
		if (this.#retiredPromptAcknowledgements.get(id) === waiter) this.#retiredPromptAcknowledgements.delete(id);
	}

	#retainUncertainAbortOwner(id: string, record: SessionRecord, waiter: PromptWaiter): void {
		let owner: UncertainAbortOwner = {
			kind: waiter.invocationKind,
			clientRef: waiter.clientRef,
		};
		if (hasCompleteCorrelation(waiter.correlation))
			owner = {
				...owner,
				correlation: { commandId: waiter.correlation.commandId, turnId: waiter.correlation.turnId },
			};
		const retained = this.#uncertainAbortOwners.get(id);
		if (
			retained &&
			(retained.kind !== owner.kind ||
				retained.clientRef !== owner.clientRef ||
				(retained.correlation !== undefined &&
					owner.correlation !== undefined &&
					!correlationsExactlyMatch(retained.correlation, owner.correlation)))
		) {
			record.uncertainAbortOwner = retained;
			return;
		}
		if (retained?.correlation && !owner.correlation) owner = retained;
		this.#uncertainAbortOwners.set(id, owner);
		record.uncertainAbortOwner = owner;
	}

	#bindUncertainAbortOwner(id: string, waiter: PromptWaiter, correlation: PromptCorrelation): void {
		if (!hasCompleteCorrelation(correlation)) return;
		const retained = this.#uncertainAbortOwners.get(id);
		if (!retained || retained.kind !== waiter.invocationKind || retained.clientRef !== waiter.clientRef) return;
		if (retained.correlation && !correlationsExactlyMatch(retained.correlation, correlation)) return;
		const boundCorrelation = { commandId: correlation.commandId, turnId: correlation.turnId };
		const owner: UncertainAbortOwner = {
			kind: retained.kind,
			clientRef: retained.clientRef,
			correlation: boundCorrelation,
		};
		this.#uncertainAbortOwners.set(id, owner);
		const current = this.#sessions.get(id);
		if (!current) return;
		current.uncertainAbortOwner = owner;
		if (current.activePrompt !== waiter || waiter.settled) {
			if (!current.backgroundCorrelations.some(background => correlationsExactlyMatch(background, correlation)))
				current.backgroundCorrelations.push(boundCorrelation);
			current.backgroundBusy = true;
			current.busy = true;
		}
	}

	async #recoverUncertainAbortAfterLateAcknowledgement(
		id: string,
		adapter: AcpSdkAdapter,
		owner: UncertainAbortOwner,
	): Promise<void> {
		const correlation = owner.correlation;
		if (!correlation) return;
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		try {
			const deadline = Promise.withResolvers<never>();
			timer = setTimeout(() => {
				timedOut = true;
				deadline.reject(new Error("status query timeout"));
			}, 5_000);
			const response = object(
				await Promise.race([
					adapter.query("turn.result", {
						kind: owner.kind,
						commandId: correlation.commandId,
						turnId: correlation.turnId,
					}),
					deadline.promise,
				]),
			);
			const status = object(response?.result) ?? response;
			const reportedCorrelation = strictCorrelationFrom(response, status);
			const outcome = status ? terminalOutcome(status) : undefined;
			const failure = object(status?.error);
			const conflictingIdentity = [response, status].some(
				value =>
					(value?.kind !== undefined && value.kind !== owner.kind) ||
					(value?.sessionId !== undefined && value.sessionId !== id) ||
					(value?.clientRef !== undefined && value.clientRef !== owner.clientRef),
			);
			const failedReceipt =
				status?.status === "failed" &&
				((outcome?.kind === "failed" &&
					(status.receiptState === "present" ||
						status.receiptState === "missing" ||
						status.receiptState === "unknown")) ||
					(outcome === undefined &&
						(status.receiptState === "present" ||
							status.receiptState === "missing" ||
							status.receiptState === "unknown") &&
						typeof failure?.code === "string" &&
						/^[a-zA-Z0-9_.-]{1,64}$/.test(failure.code) &&
						typeof failure.message === "string" &&
						failure.message.trim().length > 0 &&
						failure.message.length <= 512));
			const terminal =
				(status?.status === "terminal_ok" &&
					outcome?.kind === "stopped" &&
					(status.receiptState === "present" || status.receiptState === "missing")) ||
				failedReceipt;
			// The original prompt has already settled as terminal_uncertain on this
			// detached follow-up path. Missing receipt remains a failure classification;
			// this proof retires only the session ownership fence, never the old result
			// as a successful stop reason.
			if (
				!terminal ||
				conflictingIdentity ||
				status?.kind !== owner.kind ||
				!reportedCorrelation ||
				!hasCompleteCorrelation(reportedCorrelation) ||
				!correlationsExactlyMatch(correlation, reportedCorrelation)
			)
				return;
			const record = this.#sessions.get(id);
			const retained = this.#uncertainAbortOwners.get(id);
			if (
				!record ||
				record.adapter !== adapter ||
				retained?.kind !== owner.kind ||
				retained.clientRef !== owner.clientRef ||
				!retained.correlation ||
				!correlationsExactlyMatch(retained.correlation, correlation)
			)
				return;
			this.#clearUncertainAbortOwner(id, record, owner.kind, correlation);
			record.backgroundCorrelations = record.backgroundCorrelations.filter(
				background => !correlationsExactlyMatch(background, correlation),
			);
			record.backgroundBusy = record.backgroundAnonymousCount > 0 || record.backgroundCorrelations.length > 0;
			record.busy = record.backgroundBusy;
			void this.#publishPromptPhaseIdle(id, adapter);
		} catch {
			logger.warn("acp_uncertain_abort_late_ack_lookup_unresolved", {
				sessionId: id,
				reason: timedOut ? "timeout" : "unavailable",
			});
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	#clearUncertainAbortOwner(
		id: string,
		record: SessionRecord,
		kind: PromptWaiter["invocationKind"],
		correlation: PromptCorrelation,
	): void {
		const owner = this.#uncertainAbortOwners.get(id);
		if (owner?.kind === kind && owner.correlation && correlationsExactlyMatch(owner.correlation, correlation))
			this.#uncertainAbortOwners.delete(id);
		const recordOwner = record.uncertainAbortOwner;
		if (
			recordOwner?.kind === kind &&
			recordOwner.correlation &&
			correlationsExactlyMatch(recordOwner.correlation, correlation)
		)
			record.uncertainAbortOwner = undefined;
	}

	#ownsUncertainAbort(record: SessionRecord, waiter: PromptWaiter): boolean {
		const owner = record.uncertainAbortOwner;
		return (
			owner?.kind === waiter.invocationKind &&
			owner.clientRef === waiter.clientRef &&
			(!owner.correlation ||
				!hasCompleteCorrelation(waiter.correlation) ||
				correlationsExactlyMatch(owner.correlation, waiter.correlation))
		);
	}

	#advanceTerminalGeneration(record: SessionRecord): void {
		record.publicationGeneration++;
	}

	#recoverSessionAfterTransportFailure(id: string, adapter: AcpSdkAdapter, error: Error): void {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		// Ephemeral sessions have no durable broker listing or resume path. Give the
		// creating agent's Router one chance to restore its exact in-process attachment
		// before declaring the session unrecoverable.
		if (this.#ephemeralSessionIds.has(id)) {
			if (error instanceof SdkClientError && error.code === "uncertain_after_send") {
				const details = object(error.details);
				const abortWaiter = record.activePrompt;
				if (details?.operation === "turn.abort" && abortWaiter?.dispatched && !abortWaiter.settled) {
					if (abortWaiter.terminalReserved) return;
					this.#retainUncertainAbortOwner(id, record, abortWaiter);
					if (record.statusRecovery !== abortWaiter) this.#startUncertainPromptRecovery(id, record, abortWaiter);
					return;
				}
				const waiter = record.activePrompt;
				if (waiter?.dispatched && waiter.acknowledgementPending && !waiter.acknowledged) {
					if (record.statusRecovery !== waiter) this.#startUncertainPromptRecovery(id, record, waiter);
					return;
				}
			}
			if (
				!(error instanceof SdkClientError) ||
				(error.code !== "reconnect_exhausted" &&
					error.code !== "provider_rebind_failed" &&
					error.code !== "uncertain_after_send" &&
					!isTypedConnectionFailureCode(error.code))
			)
				return;
			if (record.ephemeralRecoveryTask) return;
			const recovery = this.#recoverEphemeralSessionAfterTransportFailure(id, record, adapter);
			record.ephemeralRecoveryTask = recovery;
			void recovery
				.catch(error => {
					logger.warn(`ACP temporary session ${id} Router recovery failed: ${String(error)}`);
				})
				.finally(() => {
					if (record.ephemeralRecoveryTask === recovery) record.ephemeralRecoveryTask = undefined;
				});
			return;
		}
		if (error instanceof SdkClientError && error.code === "uncertain_after_send") {
			const details = object(error.details);
			const abortWaiter = record.activePrompt;
			if (details?.operation === "turn.abort" && abortWaiter?.dispatched && !abortWaiter.settled) {
				if (abortWaiter.terminalReserved) return;
				this.#retainUncertainAbortOwner(id, record, abortWaiter);
				if (record.statusRecovery !== abortWaiter) this.#startUncertainPromptRecovery(id, record, abortWaiter);
				return;
			}
			// Provider-registration requests share this transport error. Recover only when the
			// prompt's own dispatched acknowledgement is still pending; ordinary acknowledged
			// turns continue until their terminal frame arrives.
			const waiter = record.activePrompt;
			if (waiter?.dispatched && waiter.acknowledgementPending && !waiter.acknowledged)
				this.#startUncertainPromptRecovery(id, record, waiter);
			return;
		}
		if (
			error instanceof SdkClientError &&
			error.code !== "reconnect_exhausted" &&
			error.code !== "provider_rebind_failed" &&
			!isTypedConnectionFailureCode(error.code)
		) {
			logger.warn(
				`ACP session ${id} transport failure is not recoverable (${error.code}); ignoring terminal recovery.`,
			);
			return;
		}
		if (!(error instanceof SdkClientError)) {
			logger.warn(`ACP session ${id} non-transport error reached reconnect handler; ignoring terminal recovery.`);
			return;
		}
		const waiter = record.activePrompt;
		if (waiter?.terminalReserved && this.#ownsUncertainAbort(record, waiter)) return;
		if (waiter?.dispatched) {
			// A prior uncertainty notification already owns recovery for this waiter. Keep
			// the in-flight lookup alive; only declined, non-recovering waiters fall through
			// to the ordinary transport-loss teardown and reattachment path.
			if (record.statusRecovery === waiter || this.#startUncertainPromptRecovery(id, record, waiter)) return;
		}
		const detail = error.message || "SDK transport reconnect failed.";
		const terminal = new AcpSdkAdapterError("connection_closed", `ACP session transport was lost: ${detail}`);
		void this.#recoverSessionAfterTransportFailureAsync(id, adapter, record.cwd, terminal);
	}

	async #recoverEphemeralSessionAfterTransportFailure(
		id: string,
		record: SessionRecord,
		adapter: AcpSdkAdapter,
	): Promise<void> {
		const unrecoverable = new AcpSdkAdapterError(
			"ephemeral_session_unrecoverable",
			"ACP temporary session cannot be recovered after transport failure.",
		);
		try {
			// Observe only the creating ACP agent's already-published Router
			// attachment. Never ask the broker to discover this temporary session or
			// replay its lifecycle operation.
			const attachment = this.#router.attachment(id);
			if (!attachment?.isCurrent()) throw new Error("No current in-process Router attachment.");
			await adapter.attachmentReady(attachment);
			record.attachment = attachment;

			// A published capability can outlive a socket reconnect attempt. Confirm
			// the exact attachment answers a read-only query before retaining the
			// ephemeral session; the original prompt mutation is never replayed.
			const deadline = Promise.withResolvers<never>();
			const timer = setTimeout(() => deadline.reject(new Error("Router attachment recovery timed out.")), 5_000);
			try {
				await Promise.race([adapter.query("runtime.capabilities"), deadline.promise]);
			} finally {
				clearTimeout(timer);
			}
			if (
				this.#sessions.get(id) !== record ||
				record.adapter !== adapter ||
				this.#router.attachment(id) !== attachment ||
				!attachment.isCurrent()
			)
				return;
			record.attachment = attachment;
			record.connectionId = attachment.connectionId;
			this.#unrecoverableSessions.delete(id);
			void this.#publishPromptPhase(id, adapter, this.#promptPhaseOwner(record));
		} catch {
			if (this.#sessions.get(id) === record && record.adapter === adapter)
				await this.#failSession(id, adapter, unrecoverable);
		}
	}

	#startUncertainPromptRecovery(id: string, record: SessionRecord, waiter: PromptWaiter): boolean {
		if (
			this.#sessions.get(id) !== record ||
			promptWaiterRetired(record, waiter) ||
			!waiter.dispatched ||
			waiter.terminalReserved ||
			record.statusRecovery === waiter
		)
			return false;
		record.statusRecovery = waiter;
		clearPromptWatchdog(waiter);
		const recovery = this.#recoverUncertainPrompt(id, record, record.adapter, waiter);
		record.statusRecoveryTask = recovery;
		const clearRecovery = (): void => {
			if (record.statusRecovery !== waiter) return;
			record.statusRecovery = undefined;
			record.statusRecoveryTask = undefined;
		};
		void recovery.then(result => {
			clearRecovery();
			if (result.kind === "in_flight" && this.#sessions.get(id) === record && record.activePrompt === waiter)
				this.#armPromptWatchdog(id, record, waiter);
		}, clearRecovery);
		return true;
	}

	async #recoverUncertainPrompt(
		id: string,
		record: SessionRecord,
		adapter: AcpSdkAdapter,
		waiter: PromptWaiter,
	): Promise<UncertainPromptRecoveryResult> {
		const ownsRecovery = (): boolean =>
			this.#sessions.get(id) === record &&
			record.adapter === adapter &&
			record.statusRecovery === waiter &&
			!promptWaiterRetired(record, waiter) &&
			!waiter.terminalReserved;
		// Keep the lookup selector's authority even if an ack arrives during the read.
		const acknowledgedAtLookup = waiter.acknowledged;
		let detail = "status query unavailable";
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		try {
			const deadline = Promise.withResolvers<never>();
			timer = setTimeout(() => {
				timedOut = true;
				deadline.reject(new Error("status query timeout"));
			}, 5_000);
			const refreshAttachment = async (): Promise<void> => {
				if (this.#sessions.get(id) !== record || record.adapter !== adapter) return;
				// A reconnect can revoke the adapter's opaque attachment before Router has
				// published its replacement. Force an authority pass first, then hand the
				// exact current capability back to the adapter before issuing the read-only
				// lookup. This pass does not replay the prompt mutation.
				await this.#router.reconcile({ waitForReplay: false });
				if (!ownsRecovery()) return;
				const refreshed = this.#router.attachment(id);
				if (!refreshed?.isCurrent())
					throw new AcpSdkAdapterError(
						"unavailable",
						"ACP session has no current Router attachment for recovery.",
					);
				if (refreshed !== record.attachment || !record.attachment.isCurrent()) {
					await adapter.attachmentReady(refreshed);
					record.attachment = refreshed;
				}
			};
			await Promise.race([refreshAttachment(), deadline.promise]);
			if (!ownsRecovery()) return { kind: "ownership_lost" };
			// Bound observation only: the mutation and the read are never replayed or aborted.
			const response = object(
				await Promise.race([
					adapter.query("turn.result", {
						kind: waiter.invocationKind,
						...(acknowledgedAtLookup ? waiter.correlation : { clientRef: waiter.clientRef }),
					}),
					deadline.promise,
				]),
			);
			if (!ownsRecovery()) return { kind: "ownership_lost" };
			const status = object(response?.result) ?? response;
			const correlation = strictCorrelationFrom(response, status);
			const outcome = status ? terminalOutcome(status) : undefined;
			const content = object(status?.content);
			const readableText =
				content?.version === 1 &&
				content.type === "text" &&
				typeof content.text === "string" &&
				content.text.trim().length > 0;
			const failure = object(status?.error);
			const conflictingIdentity = [response, status].some(
				value =>
					(value?.kind !== undefined && value.kind !== waiter.invocationKind) ||
					(value?.sessionId !== undefined && value.sessionId !== id) ||
					(value?.clientRef !== undefined && value.clientRef !== waiter.clientRef),
			);
			if (
				status?.kind !== waiter.invocationKind ||
				conflictingIdentity ||
				(!acknowledgedAtLookup && status.clientRef !== waiter.clientRef) ||
				!correlation ||
				!hasCompleteCorrelation(correlation) ||
				(waiter.acknowledged && !correlationsExactlyMatch(waiter.correlation, correlation)) ||
				this.#hasRetiredPromptCorrelation(id, record, correlation)
			) {
				detail = "status correlation is missing, retired, or mismatched";
			} else if (
				status.status === "failed" &&
				status.outcome === undefined &&
				(status.receiptState === "present" ||
					status.receiptState === "missing" ||
					status.receiptState === "unknown") &&
				typeof failure?.code === "string" &&
				/^[a-zA-Z0-9_.-]{1,64}$/.test(failure.code) &&
				typeof failure.message === "string" &&
				failure.message.trim().length > 0 &&
				failure.message.length <= 512
			) {
				waiter.correlation = correlation;
				waiter.acknowledged = true;
				this.#bindUncertainAbortOwner(id, waiter, correlation);
				this.#clearUncertainAbortOwner(id, record, waiter.invocationKind, correlation);
				record.busy = record.backgroundBusy;
				this.#advanceTerminalGeneration(record);
				void this.#rejectPrompt(record, id, waiter, new AcpSdkAdapterError(failure.code, failure.message));
				return { kind: "terminal" };
			} else if (
				this.#ownsUncertainAbort(record, waiter) &&
				status.status === "terminal_ok" &&
				outcome?.kind === "stopped" &&
				outcome.reason === "end_turn" &&
				status.receiptState === "missing"
			) {
				waiter.correlation = correlation;
				waiter.acknowledged = true;
				this.#bindUncertainAbortOwner(id, waiter, correlation);
				this.#clearUncertainAbortOwner(id, record, waiter.invocationKind, correlation);
				record.busy = record.backgroundBusy;
				this.#advanceTerminalGeneration(record);
				void this.#rejectPrompt(
					record,
					id,
					waiter,
					new AcpSdkAdapterError(
						"prompt_failed",
						"Runtime completed without reportable final response text or artifact_path.",
					),
				);
				return { kind: "terminal" };
			} else if (
				(status.status === "terminal_ok" &&
					outcome?.kind === "stopped" &&
					(status.receiptState === "present" || status.receiptState === "missing") &&
					(outcome.reason !== "end_turn" || (status.receiptState === "present" && readableText))) ||
				(status.status === "failed" &&
					outcome?.kind === "failed" &&
					(status.receiptState === "present" ||
						status.receiptState === "missing" ||
						status.receiptState === "unknown"))
			) {
				waiter.correlation = correlation;
				waiter.acknowledged = true;
				this.#bindUncertainAbortOwner(id, waiter, correlation);
				this.#clearUncertainAbortOwner(id, record, waiter.invocationKind, correlation);
				record.busy = record.backgroundBusy;
				this.#advanceTerminalGeneration(record);
				const settledOutcome =
					record.cancelRequested && outcome.kind === "stopped" && outcome.reason === "end_turn"
						? { ...outcome, reason: "cancelled" as const, provenance: "client_cancel" as const }
						: outcome;
				const publicationBarrier = record.frameTail;
				waiter.terminal = { outcome: settledOutcome, correlation };
				// Recovered final text is published on the async terminal tail below. Record it
				// before settling so a first-turn startup-readiness failure cannot be retried
				// after this retained answer has already been committed for publication.
				if (readableText) record.promptObservedAssistantOutput = true;
				this.#settlePrompt(id, record, waiter);
				this.#scheduleTerminalUpdates(
					id,
					adapter,
					record.publicationGeneration,
					{
						type: settledOutcome.kind === "failed" ? "agent_failed" : "agent_end",
						outcome: settledOutcome,
						finalText: readableText ? content.text : undefined,
						finalTextTruncated: content?.truncated === true,
					},
					waiter,
					publicationBarrier,
				);
				return { kind: "terminal" };
			} else {
				if (!acknowledgedAtLookup) {
					waiter.correlation = correlation;
					waiter.acknowledged = true;
					this.#bindUncertainAbortOwner(id, waiter, correlation);
					const terminalIndex = waiter.deferredFrames.findIndex(({ frame }) => {
						const candidate = receivedSdkEvent(frame)?.event;
						if (!candidate) return false;
						const candidateOutcome = terminalOutcome(candidate);
						const validTerminal =
							(candidate.type === "agent_end" && candidateOutcome !== undefined) ||
							(candidate.type === "agent_failed" && candidateOutcome?.kind === "failed");
						const candidateCorrelation = sdkFrameCorrelation(frame, candidate);
						return (
							validTerminal &&
							sdkFrameBelongsToSession(frame, candidate, id) &&
							candidateCorrelation !== undefined &&
							correlationsExactlyMatch(candidateCorrelation, correlation)
						);
					});
					if (terminalIndex !== -1) {
						const bufferedFrames = waiter.deferredFrames.splice(0, terminalIndex + 1);
						const terminalFrame = bufferedFrames[terminalIndex]!;
						waiter.terminalReserved = true;
						clearPromptWatchdog(waiter);
						await record.frameTail;
						if (
							this.#sessions.get(id) !== record ||
							record.adapter !== adapter ||
							record.activePrompt !== waiter ||
							waiter.settled
						)
							return { kind: "ownership_lost" };
						// Replay non-terminal frames before the terminal to preserve buffered progress.
						// Only replay frames that match the current prompt's correlation.
						for (let i = 0; i < terminalIndex; i++) {
							const { frame: bufferedFrame, publicationGeneration: bufferedGeneration } = bufferedFrames[i]!;
							const bufferedEvent = receivedSdkEvent(bufferedFrame)?.event;
							if (!bufferedEvent) continue;
							const bufferedCorrelation = sdkFrameCorrelation(bufferedFrame, bufferedEvent);
							// Only replay frames that match the current prompt's correlation.
							if (bufferedCorrelation && correlationsExactlyMatch(bufferedCorrelation, correlation)) {
								await this.#handleSdkFrame(id, adapter, bufferedFrame, bufferedGeneration);
							}
						}
						// Replay the terminal frame with its original generation.
						await this.#handleSdkFrame(id, adapter, terminalFrame.frame, terminalFrame.publicationGeneration);
						return { kind: "terminal" };
					}
				}
				if (
					(status.status === "admitted" || status.status === "accepted" || status.status === "in_flight") &&
					(this.#ephemeralSessionIds.has(id) ||
						// An uncertain abort keeps its own fenced settlement below; the session is
						// retained as background-busy either way.
						((!acknowledgedAtLookup || waiter.awaitingAdmission) && !this.#ownsUncertainAbort(record, waiter)))
				) {
					// The exact Router host proved it still owns the submission. Keep its
					// waiter, correlation, and connection: only terminal evidence may settle
					// it. Tearing the session down here closed the requester connection,
					// which cancels an admitted preflight (a long pre-prompt compaction, for
					// example) so the prompt was never run or recorded (#7867).
					waiter.awaitingAdmission = status.status === "admitted";
					return { kind: "in_flight" };
				}
				detail = "status has no usable retained terminal outcome and receipt";
			}
		} catch {
			detail = timedOut ? "status query timed out after 5000ms" : "status query unavailable";
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
		if (!ownsRecovery()) return { kind: "ownership_lost" };
		const uncertain = new AcpSdkAdapterError("terminal_uncertain", uncertainPromptMessage(id, detail, waiter));
		if (this.#ephemeralSessionIds.has(id)) {
			const unrecoverable = new AcpSdkAdapterError(
				"ephemeral_session_unrecoverable",
				"ACP temporary session cannot be recovered after transport failure.",
			);
			await this.#failSession(id, adapter, unrecoverable);
			return { kind: "uncertain", error: unrecoverable };
		}
		const uncertainAbortOwner = this.#uncertainAbortOwners.get(id);
		if (uncertainAbortOwner?.kind === waiter.invocationKind && uncertainAbortOwner.clientRef === waiter.clientRef) {
			record.uncertainAbortOwner = uncertainAbortOwner;
			const ownerCorrelation = uncertainAbortOwner.correlation;
			if (
				ownerCorrelation &&
				!record.backgroundCorrelations.some(owner => correlationsExactlyMatch(owner, ownerCorrelation))
			)
				record.backgroundCorrelations.push(ownerCorrelation);
			record.backgroundBusy = true;
			record.busy = true;
			record.cancelRequested = false;
			record.statusRecovery = undefined;
			record.statusRecoveryTask = undefined;
			await this.#rejectPrompt(record, id, waiter, uncertain);
			return { kind: "uncertain", error: uncertain };
		}
		// The prompt's own attachment cannot be trusted any more, but the session can: reattach
		// the same session id to its live host (or report it closed) instead of forgetting it,
		// which turned every later request into `not_found` (#7867).
		await this.#failAndReattachSession(id, adapter, record.cwd, uncertain);
		return { kind: "uncertain", error: uncertain };
	}

	async #recoverSessionAfterTransportFailureAsync(
		id: string,
		adapter: AcpSdkAdapter,
		cwd: string,
		error: AcpSdkAdapterError,
	): Promise<void> {
		await this.#failAndReattachSession(id, adapter, cwd, error);
	}

	/**
	 * Fails the session's current attachment, then re-establishes it under the same session id.
	 * Resolves once the attachment has failed; reattachment continues in the background. The
	 * reattachment is registered before the failure is published, so a request the client sends
	 * in reaction to that failure waits for the outcome instead of racing into `not_found`; when
	 * reattachment is impossible the request receives a typed `session_closed` error.
	 */
	async #failAndReattachSession(
		id: string,
		adapter: AcpSdkAdapter,
		cwd: string,
		error: AcpSdkAdapterError,
	): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		if (this.#disposed || this.#knownSessionCwds.get(id) !== cwd || this.#reattachingSessions.has(id)) {
			await this.#failSession(id, adapter, error);
			return;
		}
		const reattached = Promise.withResolvers<void>();
		this.#reattachingSessions.set(id, reattached.promise);
		const failed = this.#failSession(id, adapter, error);
		void failed
			.then(() => this.#reattachSession(id, cwd))
			.catch(() => undefined)
			.finally(() => {
				if (this.#reattachingSessions.get(id) === reattached.promise) this.#reattachingSessions.delete(id);
				reattached.resolve();
			});
		await failed;
	}

	async #reattachSession(id: string, cwd: string): Promise<void> {
		if (this.#disposed || this.#knownSessionCwds.get(id) !== cwd) return;
		const epoch = this.#sessionEpoch(id);
		const mcpServers = this.#knownSessionMcpServers.get(id) ?? [];
		try {
			await this.#attachExisting(id, cwd, mcpServers);
			const current = this.#sessions.get(id);
			if (current) {
				void this.#publishPromptPhase(id, current.adapter, this.#promptPhaseOwner(current));
				void this.#publishAvailableCommands(id, current.adapter).catch(error =>
					logger.warn(`ACP session ${id} could not republish commands after transport recovery`, {
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
		} catch (attachError) {
			logger.warn(`ACP session ${id} auto-reattach after transport loss failed: ${String(attachError)}`);
			// A close, delete or disposal that started meanwhile now owns the session: it is not a
			// recovery failure. Same predicate as the in-place re-attach's `closing`.
			if (this.#disposed || this.#tearingDown.has(id) || this.#sessionEpoch(id) !== epoch) return;
			await this.#reportReattachFailed(id, cwd, attachError);
		}
	}

	/**
	 * The session lost its host and cannot be re-established: later prompts report `session_closed`
	 * with the session/load guidance, and the client is told through `gjcRecoverFailed`.
	 */
	async #reportReattachFailed(id: string, cwd: string, attachError: unknown): Promise<void> {
		const detail = attachError instanceof Error ? attachError.message : String(attachError);
		if (!this.#sessions.has(id) && this.#knownSessionCwds.get(id) === cwd)
			this.#unrecoverableSessions.set(
				id,
				new AcpSdkAdapterError(
					"session_closed",
					`ACP session ${id} lost its SDK session host and could not be reattached (${detail}). ` +
						"Load it again with session/load or start a new session.",
				),
			);
		try {
			await this.#connection.sessionUpdate({
				sessionId: id,
				update: {
					sessionUpdate: "session_info_update",
					_meta: { gjcRecoverFailed: true, gjcRecoverError: detail },
				},
			});
		} catch {}
	}

	async #discardNewSession(id: string): Promise<void> {
		await this.#teardownSession(id, "discarded", true);
		this.#knownSessionCwds.delete(id);
		this.#ownedSessionIds.delete(id);
		this.#ephemeralSessionIds.delete(id);
		this.#unrecoverableSessions.delete(id);
		this.#knownSessionMcpServers.delete(id);
		this.#knownSessionMetadata.delete(id);
		this.#retiredPromptCorrelations.delete(id);
		this.#retiredPromptAcknowledgements.delete(id);
	}

	async #closeOwnedSession(id: string): Promise<CloseSessionResponse> {
		this.#beginTeardown(id);
		try {
			const attaching = this.#attaching.get(id);
			// The record is published before permission initialization. Let a canceled
			// provisional attachment retire it before selecting the generation key.
			if (attaching) await Promise.allSettled([attaching.task]);
			// A CLI-primary host owns its own process lifecycle: release this ACP
			// attachment locally and never ask the broker to close the session.
			const closesHost = this.#ownedSessionIds.has(id);
			await this.#teardownSession(id, "closed", closesHost);
			this.#knownSessionCwds.delete(id);
			this.#ownedSessionIds.delete(id);
			this.#ephemeralSessionIds.delete(id);
			this.#unrecoverableSessions.delete(id);
			this.#knownSessionMcpServers.delete(id);
			this.#knownSessionMetadata.delete(id);
			this.#retiredPromptCorrelations.delete(id);
			// Detaching locally cannot retire an outstanding host acknowledgement.
			if (closesHost) this.#retiredPromptAcknowledgements.delete(id);
			return {};
		} finally {
			this.#finishTeardown(id);
		}
	}

	/**
	 * All local session disposal follows one path: remove ownership and reject a
	 * waiting prompt before any awaited socket or broker work. A failed close is
	 * terminally uncertain, not a reason to leave a usable-looking ACP record.
	 */
	async #teardownSession(id: string, reason: string, closeRemote: boolean): Promise<void> {
		const record = this.#sessions.get(id);
		const ownershipBound = record !== undefined || this.#ownedSessionIds.has(id);
		this.#beginTeardown(id);
		try {
			this.#advanceSessionEpoch(id);
			if (record) {
				const waiter = record.activePrompt;
				if (waiter) {
					this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
					this.#fenceRetiredPromptAcknowledgement(id, waiter);
				}
				this.#sessions.delete(id);
				record.unsubscribe();
				record.reconnectUnsubscribe();
				record.activePrompt = undefined;
				const voluntary = reason === "closed" || reason === "discarded" || reason === "deleted";
				// `session/close` and `session/delete` are the client asking to end its own work, so
				// the pending turn settles as `cancelled` rather than surfacing a spurious error.
				// ACP: "Agents MUST catch these errors and return the semantically meaningful
				// `cancelled` stop reason." Involuntary teardown (transport loss) still rejects.
				if (waiter && !waiter.settled) {
					clearPromptWatchdog(waiter);
					if (voluntary) {
						waiter.settled = true;
						waiter.resolve({ stopReason: "cancelled" });
					} else {
						waiter.reject(new AcpSdkAdapterError("connection_closed", `ACP session was ${reason}.`));
					}
				}
				// A first-turn retry sleeping out its backoff owns no waiter — its failed attempt
				// already cleared `activePrompt` — so the settlement above cannot reach it. Record
				// the teardown on its reservation instead, with the same voluntary/involuntary
				// split, and release the reservation: otherwise the retry wakes to a deleted
				// record and resubmits, surfacing `not_found` where the client's close/delete owes
				// `cancelled` (review P1).
				const reservation = record.pendingFirstPromptRetry;
				if (reservation) {
					reservation.settlement ??= voluntary
						? { kind: "cancelled" }
						: {
								kind: "rejected",
								error: new AcpSdkAdapterError("connection_closed", `ACP session was ${reason}.`),
							};
					record.pendingFirstPromptRetry = undefined;
				}
				const admissionReservation = record.pendingPromptAdmission;
				if (admissionReservation) {
					admissionReservation.settlement ??= voluntary
						? { kind: "cancelled" }
						: {
								kind: "rejected",
								error: new AcpSdkAdapterError("connection_closed", `ACP session was ${reason}.`),
							};
					admissionReservation.wake();
					record.pendingPromptAdmission = undefined;
				}
			}

			const failures: unknown[] = [];
			if (closeRemote) {
				const closeIdempotencyKey =
					record?.closeIdempotencyKey ?? this.#pendingCloseIdempotencyKeys.get(id) ?? randomUUID();
				this.#pendingCloseIdempotencyKeys.set(id, closeIdempotencyKey);
				try {
					await (await this.#brokerAdapter()).global("session.close", { sessionId: id }, closeIdempotencyKey);
				} catch (error) {
					if (this.#isDefinitiveBrokerResponse(error)) this.#pendingCloseIdempotencyKeys.delete(id);
					if (!(ownershipBound && this.#isAlreadyGone(error))) failures.push(error);
				}
			}
			try {
				await record?.adapter.close();
			} catch (error) {
				failures.push(error);
			}
			try {
				await record?.attachment.retire?.();
			} catch (error) {
				failures.push(error);
			}
			if (failures.length > 0) {
				const detail = failures
					.map(failure => (failure instanceof Error ? failure.message : String(failure)))
					.join("; ");
				throw aggregateAcpFailure("terminal_uncertain", `ACP session cleanup is uncertain: ${detail}`, failures);
			}
			if (closeRemote) {
				this.#pendingCloseIdempotencyKeys.delete(id);
				this.#uncertainAbortOwners.delete(id);
			}
		} finally {
			this.#finishTeardown(id);
		}
	}

	async #failSession(id: string, adapter: AcpSdkAdapter, error: AcpSdkAdapterError): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		this.#advanceSessionEpoch(id);
		this.#sessions.delete(id);
		record.unsubscribe();
		record.reconnectUnsubscribe();
		// Track failed ephemeral sessions so idle prompts get the correct error
		if (this.#ephemeralSessionIds.has(id) && error.code === "ephemeral_session_unrecoverable") {
			this.#unrecoverableSessions.set(id, error);
		}
		const waiter = record.activePrompt;
		record.activePrompt = undefined;
		if (waiter) {
			clearPromptWatchdog(waiter);
			this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
			this.#fenceRetiredPromptAcknowledgement(id, waiter);
		}
		if (record.pendingPromptAdmission) {
			record.pendingPromptAdmission.settlement = { kind: "rejected", error };
			record.pendingPromptAdmission.wake();
			record.pendingPromptAdmission = undefined;
		}
		if (record.pendingFirstPromptRetry) {
			record.pendingFirstPromptRetry.settlement = { kind: "rejected", error };
			record.pendingFirstPromptRetry = undefined;
		}
		waiter?.reject(error);
		try {
			await adapter.close();
		} catch {}
		try {
			await record.attachment.retire?.();
		} catch {}
	}

	/**
	 * The Router attached a new endpoint generation for an idle session: possibly another process,
	 * whose lifecycle ownership and provider rules the record does not know. A prompt in flight keeps
	 * the old rebind, so its own settlement and recovery paths stay as they are.
	 */
	#ownerEndpointChanged(record: SessionRecord, attachment: SessionAttachment): boolean {
		return (
			attachment.generation !== record.attachment.generation && this.#idleForReattach(attachment.sessionId, record)
		);
	}

	/**
	 * Whether an idle session may be re-attached in place. Temporary sessions keep their own
	 * recovery (`ephemeral_session_unrecoverable`); a prompt in flight, an admission waiting for one,
	 * or a first-turn retry in its backoff (#5574) keep the session busy.
	 */
	#idleForReattach(id: string, record: SessionRecord): boolean {
		return (
			!this.#ephemeralSessionIds.has(id) &&
			!record.activePrompt &&
			!record.pendingPromptAdmission &&
			!record.pendingFirstPromptRetry &&
			!this.#reattachingSessions.has(id)
		);
	}

	/**
	 * Re-attach an idle session to its current owner through the broker without giving it up first
	 * (session single-owner design §13 H1). The record leaves the session table only while the new
	 * attachment is built, and comes back unchanged when that fails (the owner is still starting, for
	 * example), so the next prompt or attachment can recover it. `true` once the session runs on the
	 * new attachment. A prompt arriving meanwhile waits for the outcome.
	 */
	async #reattachInPlace(id: string, record: SessionRecord): Promise<boolean> {
		if (this.#disposed || this.#sessions.get(id) !== record || !this.#idleForReattach(id, record)) return false;
		const cwd = record.cwd;
		const mcpServers = this.#knownSessionMcpServers.get(id);
		const owned = this.#ownedSessionIds.has(id);
		const epoch = this.#sessionEpoch(id);
		const done = Promise.withResolvers<void>();
		this.#reattachingSessions.set(id, done.promise);
		this.#sessions.delete(id);
		try {
			await this.#attachExisting(id, cwd, mcpServers ?? []);
			const current = this.#sessions.get(id);
			if (!current) throw new AcpSdkAdapterError("unavailable", `ACP session ${id} did not attach.`);
			if (record.firstPromptDone) current.firstPromptDone = true;
			await this.#retireReplacedRecord(record, current);
			return true;
		} catch (error) {
			logger.warn(`ACP session ${id} could not re-attach to its new owner yet: ${String(error)}`);
			const current = this.#sessions.get(id);
			if (current) {
				await this.#retireReplacedRecord(record, current);
				return true;
			}
			// A close, delete or disposal that ran meanwhile owns the session now: never resurrect it.
			const closing = this.#disposed || this.#tearingDown.has(id) || this.#sessionEpoch(id) !== epoch;
			// The saved session is gone (the broker found no candidate) or this connection's own cwd or
			// scope authority conflicts: retrying would only fail again, so it is reported closed with
			// the session/load guidance, as after a lost transport. A migration in progress, a changed
			// source, an unavailable scope or a host's own conflict answer is transient.
			const permanent =
				(error instanceof SavedSessionUnavailableError && error.gone) ||
				error instanceof AcpSessionScopeConflictError;
			if (closing || permanent) {
				record.unsubscribe();
				record.reconnectUnsubscribe();
				await record.adapter.close().catch(() => undefined);
				// A close queued behind this re-attach still needs the session's cwd and ownership.
				if (!this.#disposed && !this.#tearingDown.has(id)) {
					this.#knownSessionCwds.set(id, cwd);
					if (owned) this.#ownedSessionIds.add(id);
				}
				if (permanent && !closing) await this.#reportReattachFailed(id, cwd, error);
				return false;
			}
			// Anything else (the new owner still starting, a busy index) is transient: keep the session.
			this.#sessions.set(id, record);
			this.#knownSessionCwds.set(id, cwd);
			if (mcpServers) this.#knownSessionMcpServers.set(id, mcpServers);
			if (owned) this.#ownedSessionIds.add(id);
			return false;
		} finally {
			if (this.#reattachingSessions.get(id) === done.promise) this.#reattachingSessions.delete(id);
			done.resolve();
		}
	}

	/** Releases an idle record that a re-attachment replaced; its prompts are already settled. */
	async #retireReplacedRecord(record: SessionRecord, replacement: SessionRecord): Promise<void> {
		record.unsubscribe();
		record.reconnectUnsubscribe();
		if (record.adapter !== replacement.adapter) await record.adapter.close().catch(() => undefined);
		if (record.attachment !== replacement.attachment)
			await Promise.resolve(record.attachment.retire?.()).catch(() => undefined);
	}

	async #brokerAdapter(): Promise<AcpSdkAdapter> {
		return (await this.#brokerConnection()).adapter;
	}

	async #brokerConnection(): Promise<BrokerConnection> {
		// A replaced or retired broker (new url/token, or broker.json removed) leaves the cached
		// client reconnecting to a dead endpoint. Read discovery (no ensureBroker on this path) and
		// drop the cached connection only if it is still the one opened against the stale endpoint,
		// so concurrent callers never close a connection another caller has already rebuilt. Neither
		// an unreadable discovery file (EIO, EACCES) nor a late heartbeat from a still-live broker
		// proves the endpoint is gone: the read ignores heartbeat age (it still rejects a dead or
		// recycled pid) and a read failure keeps the cached connection.
		const cached = this.#broker;
		if (cached) {
			const discovery = await readBrokerDiscovery(this.#agentDir, Number.POSITIVE_INFINITY).catch(() => undefined);
			const endpoint = this.#brokerEndpoint;
			if (
				discovery !== undefined &&
				this.#broker === cached &&
				endpoint?.connection === cached &&
				(discovery === null || discovery.url !== endpoint.url || discovery.token !== endpoint.token)
			) {
				this.#broker = undefined;
				this.#brokerEndpoint = undefined;
				void cached.then(connection => connection.adapter.close()).catch(() => undefined);
			}
		}
		if (!this.#broker) {
			// Disposal sets #disposed synchronously before it releases #broker, so a connection
			// started before disposal is still owned (and closed) by #dispose; refusing here is
			// the only gate needed to keep a request that resumes after disposal from opening an
			// unowned connection.
			if (this.#disposed) throw new AcpSdkAdapterError("connection_closed", "ACP agent connection is closed");
			let pending!: Promise<BrokerConnection>;
			pending = (async () => {
				await ensureBroker({ agentDir: this.#agentDir });
				const discovery = await readSdkBrokerDiscovery(this.#agentDir);
				if (!discovery) throw new AcpSdkAdapterError("unavailable", "SDK broker discovery is unavailable.");
				const acpBootstrapToken = await readAcpParentBootstrap(this.#agentDir);
				this.#brokerEndpoint = { connection: pending, url: discovery.url, token: discovery.token };
				const client = await SdkClient.connect(discovery.url, discovery.token, {
					...ACP_SESSION_RECONNECT,
					...(acpBootstrapToken === null ? {} : { acpParentEnrollment: true, acpBootstrapToken }),
				});
				const adapter = new AcpSdkAdapter({ client });
				adapter.onReconnectFailed(() => {
					if (this.#broker === pending) this.#broker = undefined;
					void adapter.close().catch(() => undefined);
				});
				await adapter.start();
				return {
					adapter,
					client,
					...(discovery.hostSessionStorageModule
						? { hostSessionStorageModule: discovery.hostSessionStorageModule }
						: {}),
					...(discovery.hostSessionStorageIdentity
						? { hostSessionStorageIdentity: discovery.hostSessionStorageIdentity }
						: {}),
				};
			})();
			this.#broker = pending;
		}
		const pending = this.#broker;
		try {
			return await pending;
		} catch (error) {
			if (this.#broker === pending) this.#broker = undefined;
			throw error;
		}
	}

	#adapter(id: string): AcpSdkAdapter {
		const record = this.#sessions.get(id);
		if (!record)
			throw (
				this.#unrecoverableSessions.get(id) ??
				new AcpSdkAdapterError("not_found", `Unknown session, not found: ${id}`)
			);
		return record.adapter;
	}

	async #resolveSavedSession(id: string, cwd: string): Promise<string> {
		const adapter = await this.#brokerAdapter();
		const result = await collectAcpSessionList(input => adapter.global("session.list", input), {
			resolveSessionId: id,
			cwd,
		});
		const saved = object(result?.savedSession);
		if (saved?.id !== id || typeof saved.path !== "string") {
			const reason = object(result?.savedSessionOmission)?.reason;
			throw new SavedSessionUnavailableError(id, typeof reason === "string" ? reason : undefined);
		}
		return saved.path;
	}

	#providers(): AcpProviderRegistration[] {
		return acpProviderRegistrations(this.#clientCapabilities);
	}

	#reverseConnection(sessionId: string): AcpReverseConnection {
		return createAcpReverseConnection(this.#connection, sessionId);
	}

	#observeSessionActivity(record: SessionRecord, frame: JsonObject): void {
		if (frame.type === "activity") {
			if (frame.state === "busy") {
				record.sdkIdle = false;
				record.busy = true;
				if (!record.activePrompt) {
					record.backgroundBusy = true;
					record.backgroundAnonymousCount = Math.max(record.backgroundAnonymousCount, 1);
				}
			} else if (frame.state === "idle") {
				record.sdkIdle = true;
				if (record.backgroundAnonymousCount > 0 || record.backgroundCorrelations.length > 0) {
					record.busy = true;
					record.backgroundBusy = true;
					return;
				}
				record.busy = false;
				record.backgroundBusy = false;
				record.backgroundAnonymousCount = 0;
				record.backgroundCorrelations.length = 0;
				for (const resolve of record.idleWaiters) resolve();
				record.idleWaiters.clear();
			}
			return;
		}
		const event = receivedSdkEvent(frame)?.event;
		if (event?.type === "agent_start") {
			const correlation = sdkFrameCorrelation(frame, event);
			if (
				correlation &&
				record.settledPromptCorrelations.some(settled => correlationsExactlyMatch(settled, correlation))
			)
				return;
			if (
				record.activePrompt?.terminalReserved &&
				correlation &&
				correlationsExactlyMatch(record.activePrompt.correlation, correlation)
			)
				return;
			record.busy = true;
			if (
				!record.activePrompt ||
				record.activePrompt.terminalReserved ||
				(record.activePrompt.acknowledged &&
					(!correlation || !correlationsExactlyMatch(record.activePrompt.correlation, correlation)))
			) {
				record.backgroundBusy = true;
				if (correlation && hasCompleteCorrelation(correlation)) {
					if (!record.backgroundCorrelations.some(owner => correlationsExactlyMatch(owner, correlation)))
						record.backgroundCorrelations.push(correlation);
				} else record.backgroundAnonymousCount++;
			}
		}
	}

	/** Wait for the SDK's winding-down turn to publish idle before retrying a fresh prompt. */
	#waitForSessionIdle(record: SessionRecord): Promise<boolean> {
		if (record.sdkIdle && !record.backgroundBusy) return Promise.resolve(true);
		const deferred = Promise.withResolvers<void>();
		record.idleWaiters.add(deferred.resolve);
		const cancel = this.#promptWatchdogClock.schedule(deferred.resolve, ACP_BUSY_SETTLE_WAIT_MS);
		return deferred.promise
			.then(() => record.sdkIdle && !record.backgroundBusy)
			.finally(() => {
				record.idleWaiters.delete(deferred.resolve);
				cancel();
			});
	}

	#frameProcessingFailure(error: unknown): AcpSdkAdapterError {
		if (error instanceof AcpSdkAdapterError && error.code === "frame_processing_failed") return error;
		const detail = error instanceof Error ? error.message : String(error);
		return new AcpSdkAdapterError("frame_processing_failed", `ACP session frame processing failed: ${detail}`);
	}

	/**
	 * Bounds how long one prompt may stay silent. A session host that stops producing
	 * never publishes a terminal frame, and an ACP prompt only settles on a terminal, so
	 * without this bound `session/prompt` never returns and the client reports the turn as
	 * running forever behind a dead session.
	 */
	#armPromptWatchdog(id: string, record: SessionRecord, waiter: PromptWaiter): void {
		if (waiter.settled || record.statusRecovery === waiter) return;
		waiter.cancelWatchdog?.();
		if (waiter.awaitedJobsWaiting && !this.#promptTransportGone(id, record)) return;
		// No frame can still arrive once the transport is known to be gone, so waiting out
		// the full bound would only add dead time to an outcome that is already decided.
		const delayMs = this.#promptTransportGone(id, record) ? 0 : waiter.activity.inactivityBoundMs;
		waiter.cancelWatchdog = this.#promptWatchdogClock.schedule(() => {
			void this.#expirePromptWatchdog(id, record, waiter);
		}, delayMs);
	}

	/**
	 * A frame only restarts this prompt's watchdog after its complete correlation proves
	 * that it belongs to the prompt. Correlationless or foreign traffic still proves the
	 * session host process is alive, but not that it is making progress on this turn; using
	 * process liveness as turn liveness lets an otherwise healthy host keep a wedged prompt
	 * open forever. Matching frames retain the per-gap behavior for hosts demonstrably
	 * working on this turn, while pre-acknowledgement activity is replayed after ownership
	 * becomes known.
	 */
	#refreshPromptWatchdog(id: string, record: SessionRecord, frame: JsonObject): void {
		const waiter = record.activePrompt;
		if (!waiter || waiter.settled || waiter.terminalReserved) return;
		const event = receivedSdkEvent(frame)?.event;
		if (event && !sdkFrameBelongsToSession(frame, event, id)) return;
		const correlation = watchdogCorrelationFrom(frame, event);
		if (!waiter.acknowledged) {
			if (hasCorrelation(correlation)) waiter.deferredActivityFrames.push(frame);
			return;
		}
		if (!correlationsExactlyMatch(waiter.correlation, correlation)) return;
		waiter.awaitingAdmission = false;
		this.#observePromptActivity(waiter, frame);
		if (waiter.observedTurnActivity) record.promptObservedActivity = true;
		if (waiter.observedToolExecution) record.promptObservedToolExecution = true;
		this.#armPromptWatchdog(id, record, waiter);
	}

	#observePromptActivity(waiter: PromptWaiter, frame: JsonObject): void {
		const event = receivedSdkEvent(frame)?.event;
		if (event?.type === "notice" && event.source === "awaited-jobs-wait") waiter.awaitedJobsWaiting = true;
		if (event?.type === "notice" && event.source === "awaited-jobs-resume") waiter.awaitedJobsWaiting = false;
		waiter.lastFrameAt = this.#promptWatchdogClock.now();
		waiter.lastFrameType =
			typeof event?.type === "string" ? event.type : typeof frame.type === "string" ? frame.type : "unknown";
		if (isTurnProgressEventType(typeof event?.type === "string" ? event.type : undefined))
			waiter.observedTurnActivity = true;
		if (isTurnToolExecutionEventType(typeof event?.type === "string" ? event.type : undefined))
			waiter.observedToolExecution = true;
		waiter.activity.observe(
			typeof event?.type === "string" ? event.type : undefined,
			typeof event?.toolCallId === "string" ? event.toolCallId : undefined,
			frameMessageRole(event),
			frameMessageHasToolCall(event),
		);
	}

	/** Names why the prompt can be settled at once instead of waiting out the inactivity bound. */
	#promptTransportGone(id: string, record: SessionRecord): string | undefined {
		if (this.#disposed || this.#connection.signal.aborted) return "the ACP client connection is closed";
		if (this.#sessions.get(id) !== record) return "the SDK session host record was already discarded";
		return undefined;
	}

	/** Settles the active prompt when the host explicitly reports that its session closed. */
	#settlePromptAfterHostClose(id: string, reason: string): void {
		const record = this.#sessions.get(id);
		if (!record) return;
		if (this.#ephemeralSessionIds.has(id)) {
			// Router authority removal is already a terminal result for an ephemeral
			// session. Store the typed failure before removing the record so both a
			// waiting prompt and any later idle prompt observe the same error.
			void this.#failSession(
				id,
				record.adapter,
				new AcpSdkAdapterError(
					"ephemeral_session_unrecoverable",
					`ACP temporary session cannot be recovered after transport failure (${reason}).`,
				),
			);
			return;
		}
		const waiter = record.activePrompt;
		if (!waiter || waiter.settled || waiter.terminalReserved) return;
		if (record.cancelRequested && waiter.cancelAcknowledged) {
			void this.#settleCancelledPrompt(id, record, waiter);
			return;
		}
		// An accepted mutation without its acknowledgement remains uncertain. Keep the
		// existing reconciliation path so a host exit never turns an ambiguous prompt
		// into a retryable failure.
		if (waiter.dispatched && !waiter.acknowledged) {
			this.#startUncertainPromptRecovery(id, record, waiter);
			return;
		}
		record.busy = record.backgroundBusy;
		void this.#rejectPrompt(
			record,
			id,
			waiter,
			new AcpPromptAbandonedError(
				"prompt_abandoned",
				`ACP prompt was abandoned because the SDK session host closed (${reason}). The turn was settled so the ` +
					`client stops waiting; a new prompt requires a valid or re-established session attachment.`,
				waiter.planSnapshot,
			),
		);
	}

	/**
	 * Settles the ACP prompt only. The agent's own work is left alone: this reports that the
	 * turn can no longer be observed, it does not cancel or tear down the session.
	 */
	async #expirePromptWatchdog(id: string, record: SessionRecord, waiter: PromptWaiter): Promise<void> {
		if (
			record.activePrompt !== waiter ||
			waiter.settled ||
			waiter.terminalReserved ||
			record.statusRecovery === waiter
		)
			return;
		// An admitted submission produces no frames while its preflight (e.g. a pre-prompt
		// compaction) runs; the host's turn.result, not frame silence, decides its fate.
		if (
			waiter.awaitingAdmission &&
			!this.#promptTransportGone(id, record) &&
			this.#startUncertainPromptRecovery(id, record, waiter)
		)
			return;
		const silenceMs = Math.max(0, this.#promptWatchdogClock.now() - waiter.lastFrameAt);
		// A prompt still in preflight has never reached the host, so "stopped producing frames"
		// would point the reader at the wrong phase: nothing was ever dispatched to produce them.
		const cause =
			this.#promptTransportGone(id, record) ??
			(waiter.awaitingProviderPreflight
				? "the SDK session host never finished provider preflight"
				: "the SDK session host stopped producing frames");
		// Counts only: the plan's contents are model-authored and belong on the bounded wire
		// projection, not in the log line (issue #5669).
		const plan = waiter.planSnapshot;
		logger.error("acp_prompt_watchdog_expired", {
			sessionId: id,
			cause,
			silenceMs,
			lastFrameType: waiter.lastFrameType,
			awaitingProviderPreflight: waiter.awaitingProviderPreflight,
			inactivityBoundMs: waiter.activity.inactivityBoundMs,
			toolRunning: waiter.activity.running,
			awaitingModel: waiter.activity.awaitingModel,
			...(plan
				? {
						planIncomplete: plan.some(planEntryUnfinished),
						planPendingCount: plan.filter(planEntryUnfinished).length,
						planTotalCount: plan.length,
					}
				: {}),
			...(waiter.correlation.commandId ? { commandId: waiter.correlation.commandId } : {}),
			...(waiter.correlation.turnId ? { turnId: waiter.correlation.turnId } : {}),
		});
		await this.#rejectPrompt(
			record,
			id,
			waiter,
			new AcpPromptAbandonedError(
				"prompt_abandoned",
				`ACP prompt was abandoned after ${Math.round(silenceMs / 1_000)}s of silence: ${cause}. Last frame was ` +
					`"${waiter.lastFrameType}" (${describeCorrelation(waiter.correlation)}). The turn was settled so the ` +
					`client stops waiting; the session still accepts the next prompt.`,
				plan,
			),
		);
	}

	#enqueueSdkFrame(id: string, adapter: AcpSdkAdapter, frame: JsonObject): void {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		const received = receivedSdkEvent(frame);
		const ingressEvent = received?.event;
		if (!sdkFrameBelongsToSession(frame, ingressEvent, id)) {
			if (ingressEvent?.type === "agent_end" || ingressEvent?.type === "agent_failed")
				logDroppedPromptTerminal(
					id,
					ingressEvent,
					"session_mismatch",
					sdkFrameCorrelation(frame, ingressEvent) ?? {},
					record.activePrompt?.correlation,
				);
			else logger.warn(`ACP session ${id} dropped an event from a foreign session identity.`);
			return;
		}
		if (ingressEvent?.type === "session_closed" || ingressEvent?.type === "session_terminated") {
			const reason =
				typeof ingressEvent.reason === "string" && ingressEvent.reason.length > 0
					? ingressEvent.reason
					: ingressEvent.type;
			this.#settlePromptAfterHostClose(id, reason);
			return;
		}
		if (frame.type !== "hello" && frame.type !== "server_hello" && typeof frame.connectionId === "string")
			record.connectionId = frame.connectionId;
		// Ingress ordering is recorded before queued work begins.
		this.#observeSessionActivity(record, frame);
		// Correlation is checked at ingress before a prompt-owned frame may refresh the
		// watchdog, so queued processing cannot turn unrelated host traffic into turn liveness.
		this.#refreshPromptWatchdog(id, record, frame);
		const ingressOutcome =
			ingressEvent?.type === "agent_end" || ingressEvent?.type === "agent_failed"
				? terminalOutcome(ingressEvent)
				: undefined;
		const ingressIsTerminal =
			(ingressEvent?.type === "agent_end" && ingressOutcome !== undefined) ||
			(ingressEvent?.type === "agent_failed" && ingressOutcome?.kind === "failed");
		const ingressCorrelation = ingressEvent ? sdkFrameCorrelation(frame, ingressEvent) : undefined;
		if (
			ingressIsTerminal &&
			record.activePrompt?.acknowledged &&
			ingressCorrelation &&
			correlationsExactlyMatch(record.activePrompt.correlation, ingressCorrelation)
		) {
			record.activePrompt.terminalReserved = true;
			clearPromptWatchdog(record.activePrompt);
		}
		++record.inboundSequence;
		const frameGeneration = record.publicationGeneration;
		const task = record.frameTail.then(async () => await this.#handleSdkFrame(id, adapter, frame, frameGeneration));
		record.frameTail = task.catch(async error => {
			if (frameGeneration !== record.publicationGeneration) return;
			if (record.activePrompt?.terminalReserved) return;
			await this.#failSession(id, adapter, this.#frameProcessingFailure(error));
		});
	}

	async #handleSdkFrame(
		id: string,
		adapter: AcpSdkAdapter,
		frame: JsonObject,
		ingressPublicationGeneration?: number,
	): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		if ((frame.type === "hello" || frame.type === "server_hello") && typeof frame.connectionId === "string") {
			const reconnected = record.connectionId !== undefined && record.connectionId !== frame.connectionId;
			record.connectionId = frame.connectionId;
			if (reconnected) {
				const waiter = record.activePrompt;
				if (waiter && !waiter.settled && !waiter.terminal) {
					// A successful abort acknowledgement is authoritative for this prompt even
					// when the SDK transport changes identity during the cancellation grace.
					// Treating the reconnect as owner loss would replace the acknowledged
					// cancellation with connection_closed and leave cancellation nondeterministic.
					if (record.cancelRequested && waiter.cancelAcknowledged) {
						await this.#settleCancelledPrompt(id, record, waiter);
						return;
					}
					if (waiter.terminalReserved) return;
					if (record.statusRecovery === waiter && this.#ownsUncertainAbort(record, waiter)) return;
					if (this.#ephemeralSessionIds.has(id) && waiter.dispatched) {
						// Let the creating Router's bounded read-only lookup distinguish
						// a still-running turn from an unrecoverable temporary session.
						if (record.statusRecovery !== waiter) this.#startUncertainPromptRecovery(id, record, waiter);
						return;
					}
					if (record.statusRecovery === waiter || (waiter.dispatched && !waiter.acknowledged)) {
						await this.#failAndReattachSession(
							id,
							adapter,
							record.cwd,
							new AcpSdkAdapterError(
								"terminal_uncertain",
								uncertainPromptMessage(
									id,
									"the prompt owner connection changed before retained evidence was resolved",
									waiter,
								),
							),
						);
						return;
					}
					record.activePrompt = undefined;
					record.busy = record.backgroundBusy;
					clearPromptWatchdog(waiter);
					waiter.settled = true;
					this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
					this.#fenceRetiredPromptAcknowledgement(id, waiter);
					waiter.reject(
						new AcpSdkAdapterError(
							"connection_closed",
							"The prompt owner connection was lost before completion.",
						),
					);
					this.#flushFailureDiagnostics(id, waiter, record.adapter);
					// The turn is settled by the rejection; release the running phase
					// best-effort so a cancelled prompt is not left reporting working.
					void this.#publishPromptPhaseIdle(id, record.adapter);
				}
			}
			return;
		}
		const received = receivedSdkEvent(frame);
		if (!received) return;
		const { event, wirePayload } = received;
		let publicationGeneration = ingressPublicationGeneration ?? record.publicationGeneration;
		const outcome = event.type === "agent_end" || event.type === "agent_failed" ? terminalOutcome(event) : undefined;
		const isTerminal = event.type === "agent_end" || (event.type === "agent_failed" && outcome?.kind === "failed");
		// Session-scoped model identity updates need no prompt correlation, but a
		// frame naming another session must never publish into this one.
		const sessionScopedModelChanged = !isTerminal && event.type === "model_changed";
		if (sessionScopedModelChanged && !sdkFrameBelongsToSession(frame, event, id)) return;
		if (event.type === "notice" && event.source === "autorouting" && typeof event.message === "string") {
			record.routingInactiveNotice = event.message;
			return;
		}
		const derivedCorrelation = sdkFrameCorrelation(frame, event);
		const correlation = derivedCorrelation ?? {};
		const activePrompt = record.activePrompt;
		let terminalPromptOwner: PromptWaiter | undefined;
		const settledCorrelation = record.settledPromptCorrelations.some(settled =>
			correlationsMatch(settled, correlation),
		);
		const ownedBackgroundCorrelation = hasCompleteCorrelation(correlation)
			? record.backgroundCorrelations.find(owner => correlationsExactlyMatch(owner, correlation))
			: undefined;
		const ownsBackgroundTerminal =
			ownedBackgroundCorrelation !== undefined ||
			(!hasCorrelation(correlation) && record.backgroundAnonymousCount > 0);
		const provisionalAbortOwner = this.#uncertainAbortOwners.get(id);
		const retiredPromptAcknowledgement = this.#retiredPromptAcknowledgements.get(id);
		const validTerminalProof =
			(event.type === "agent_end" && outcome !== undefined) ||
			(event.type === "agent_failed" && outcome?.kind === "failed");
		if (isTerminal && !sdkFrameBelongsToSession(frame, event, id)) {
			logDroppedPromptTerminal(id, event, "session_mismatch", correlation, activePrompt?.correlation);
			return;
		}
		if (isTerminal && hasCompleteCorrelation(correlation)) {
			if (this.#ownsControlTurn(record, correlation))
				record.controlTurnCorrelations = record.controlTurnCorrelations.filter(
					owner => !correlationsExactlyMatch(owner, correlation),
				);
			// A control-submitted turn can end before its response names it; its terminal must
			// not overtake the held output it closes.
			else if (
				!(activePrompt && correlationsExactlyMatch(activePrompt.correlation, correlation)) &&
				this.#holdForControlTurn(record, frame, publicationGeneration)
			)
				return;
		}
		if (
			isTerminal &&
			!activePrompt &&
			provisionalAbortOwner &&
			!provisionalAbortOwner.correlation &&
			retiredPromptAcknowledgement?.settled &&
			retiredPromptAcknowledgement.acknowledgementPending &&
			!retiredPromptAcknowledgement.acknowledged &&
			provisionalAbortOwner.kind === retiredPromptAcknowledgement.invocationKind &&
			provisionalAbortOwner.clientRef === retiredPromptAcknowledgement.clientRef &&
			validTerminalProof &&
			hasCompleteCorrelation(correlation) &&
			sdkFrameBelongsToSession(frame, event, id) &&
			!this.#hasRetiredPromptCorrelation(id, record, correlation)
		) {
			// Query-by-clientRef has not yet yielded the command/turn identity. Retain
			// a bounded set of distinct candidates without publishing them until the
			// delayed prompt acknowledgement proves which exact correlation belongs.
			const duplicateCandidate = retiredPromptAcknowledgement.deferredFrames.some(({ frame: candidateFrame }) => {
				const candidateEvent = receivedSdkEvent(candidateFrame)?.event;
				const candidateCorrelation = candidateEvent
					? sdkFrameCorrelation(candidateFrame, candidateEvent)
					: undefined;
				return candidateCorrelation !== undefined && correlationsExactlyMatch(candidateCorrelation, correlation);
			});
			if (
				!duplicateCandidate &&
				retiredPromptAcknowledgement.deferredFrames.length < PROVISIONAL_ABORT_TERMINAL_CANDIDATE_RETENTION
			)
				retiredPromptAcknowledgement.deferredFrames.push({ frame, publicationGeneration });
			return;
		}
		if (isTerminal) {
			if (!activePrompt) {
				if (
					!record.backgroundBusy ||
					!ownsBackgroundTerminal ||
					(settledCorrelation && !ownedBackgroundCorrelation)
				)
					return;
				const uncertainAbortOwner = this.#uncertainAbortOwners.get(id);
				if (
					uncertainAbortOwner?.correlation &&
					ownedBackgroundCorrelation &&
					correlationsExactlyMatch(uncertainAbortOwner.correlation, ownedBackgroundCorrelation) &&
					!validTerminalProof
				)
					return;
				if (ownedBackgroundCorrelation)
					record.backgroundCorrelations = record.backgroundCorrelations.filter(
						owner => !correlationsExactlyMatch(owner, ownedBackgroundCorrelation),
					);
				else record.backgroundAnonymousCount--;
				if (
					uncertainAbortOwner?.correlation &&
					ownedBackgroundCorrelation &&
					validTerminalProof &&
					correlationsExactlyMatch(uncertainAbortOwner.correlation, ownedBackgroundCorrelation)
				)
					this.#clearUncertainAbortOwner(id, record, uncertainAbortOwner.kind, ownedBackgroundCorrelation);
				record.backgroundBusy = record.backgroundAnonymousCount > 0 || record.backgroundCorrelations.length > 0;
				record.busy = record.backgroundBusy;
				await this.#publishPromptPhase(id, record.adapter, undefined);
				return;
			}
			const matchesActivePrompt =
				hasCompleteCorrelation(correlation) && correlationsExactlyMatch(activePrompt.correlation, correlation);
			if (
				record.backgroundBusy &&
				ownsBackgroundTerminal &&
				!matchesActivePrompt &&
				!settledCorrelation &&
				(!hasCorrelation(correlation) || hasCompleteCorrelation(correlation))
			) {
				if (ownedBackgroundCorrelation)
					record.backgroundCorrelations = record.backgroundCorrelations.filter(
						owner => !correlationsExactlyMatch(owner, ownedBackgroundCorrelation),
					);
				else record.backgroundAnonymousCount--;
				record.backgroundBusy = record.backgroundAnonymousCount > 0 || record.backgroundCorrelations.length > 0;
				record.busy = true;
				await this.#publishPromptPhase(id, record.adapter, activePrompt);
				return;
			}
			// Terminal ownership requires a complete identity. Unowned, partial, and
			// duplicate terminals are never allowed to publish or query anything.
			if (activePrompt.settled) return;
			if (!hasCompleteCorrelation(correlation)) {
				logDroppedPromptTerminal(id, event, "incomplete_correlation", correlation, activePrompt.correlation);
				return;
			}
			if (!activePrompt.acknowledged) {
				// Hold the entire frame until the prompt acknowledgement proves ownership.
				activePrompt.deferredFrames.push({ frame, publicationGeneration });
				return;
			}
			const matchesPrompt = correlationsExactlyMatch(activePrompt.correlation, correlation);
			if (settledCorrelation && !matchesPrompt) return;
			if (!matchesPrompt) {
				logDroppedPromptTerminal(id, event, "correlation_mismatch", correlation, activePrompt.correlation);
				return;
			}
			if (activePrompt.terminal) return;
			record.busy = record.backgroundBusy;
			terminalPromptOwner = activePrompt;
			this.#advanceTerminalGeneration(record);
			publicationGeneration = record.publicationGeneration;
			if (!outcome) {
				const uncertainAbortOwner = this.#uncertainAbortOwners.get(id);
				if (
					uncertainAbortOwner?.kind === activePrompt.invocationKind &&
					uncertainAbortOwner.correlation &&
					correlationsExactlyMatch(uncertainAbortOwner.correlation, correlation)
				) {
					record.uncertainAbortOwner = uncertainAbortOwner;
					if (!record.backgroundCorrelations.some(owner => correlationsExactlyMatch(owner, correlation)))
						record.backgroundCorrelations.push(uncertainAbortOwner.correlation);
					record.backgroundBusy = true;
					record.busy = true;
				}
				await this.#rejectPrompt(
					record,
					id,
					activePrompt,
					new AcpSdkAdapterError("connection_closed", "ACP prompt terminal was invalid or incomplete."),
				);
				return;
			}
			const uncertainAbortOwner = this.#uncertainAbortOwners.get(id);
			if (
				uncertainAbortOwner?.kind === activePrompt.invocationKind &&
				uncertainAbortOwner.correlation &&
				correlationsExactlyMatch(uncertainAbortOwner.correlation, correlation)
			)
				this.#clearUncertainAbortOwner(id, record, uncertainAbortOwner.kind, correlation);
			// When a client cancel has been requested, a trailing stopped terminal may
			// still carry the normal `end_turn` reason (the model finished its response as
			// the cancel arrived mid-stream, or the cancel was processed before the prompt
			// was acknowledged). The client's cancellation is the authoritative cause;
			// remap only `end_turn` — deliberate host reasons (e.g. `refusal`, `max_tokens`)
			// remain authoritative and must NOT be overridden.
			const settledOutcome =
				record.cancelRequested && outcome.kind === "stopped" && outcome.reason === "end_turn"
					? { ...outcome, reason: "cancelled" as const, provenance: "client_cancel" as const }
					: outcome;
			activePrompt.terminal = { outcome: settledOutcome, correlation };
			// A terminal carrying final text still publishes it as an assistant chunk, on the
			// async tail `#scheduleTerminalUpdates` starts below. A failed terminal can carry it
			// with no preceding stream chunks at all, so the streamed-chunk flag stays false and
			// the first-turn retry gate — which the settlement below releases — would see
			// "started, no output", resubmit, and let BOTH this terminal's final text and the
			// retry's answer reach ACP consumers. Record the output before settling (review P1).
			// Whitespace-only final text carries no assistant content. `hasAcpFinalTextContent` is the
			// single presence predicate shared with the terminal publication gate below, so a terminal
			// this gate treats as "no output" can never publish a chunk alongside the retry's answer.
			if (typeof event.finalText === "string" && hasAcpFinalTextContent(event.finalText))
				record.promptObservedAssistantOutput = true;
			// Failure diagnostics are useful but advisory. Settle before any mapped
			// session update can await a backpressured client transport; otherwise an
			// already-decided failure can still lose to the inactivity watchdog.
			// A terminal that races an in-flight cancel must not settle the public prompt before
			// the cancel request proves its outcome. Otherwise a follow-up prompt can be admitted
			// between the stale terminal settlement and the abort acknowledgement, leaving the
			// cancelled background request reported as `end_turn`.
			const cancelSettlementPending =
				activePrompt.cancelAttempt !== undefined &&
				!activePrompt.cancelAcknowledged &&
				record.statusRecovery !== activePrompt &&
				!this.#ownsUncertainAbort(record, activePrompt);
			if (!cancelSettlementPending) {
				this.#settlePrompt(id, record, activePrompt);
			}
		}
		if (!isTerminal && derivedCorrelation === undefined && !sessionScopedModelChanged) return;
		if (
			!isTerminal &&
			!sessionScopedModelChanged &&
			hasCorrelation(correlation) &&
			!this.#ownsControlTurn(record, correlation)
		) {
			if (!activePrompt || activePrompt.settled) {
				this.#holdForControlTurn(record, frame, publicationGeneration);
				return;
			}
			if (!activePrompt.acknowledged) {
				activePrompt.deferredFrames.push({ frame, publicationGeneration });
				return;
			}
			if (!correlationsExactlyMatch(activePrompt.correlation, correlation)) {
				this.#holdForControlTurn(record, frame, publicationGeneration);
				return;
			}
		}
		if (!sessionScopedModelChanged && settledCorrelation) {
			// Frames for an already-settled correlation stay closed until an active prompt
			// acknowledges the exact same identity.
			if (activePrompt && !activePrompt.settled && !activePrompt.acknowledged) {
				activePrompt.deferredFrames.push({ frame, publicationGeneration });
				return;
			}
			if (!activePrompt || activePrompt.settled || !correlationsMatch(activePrompt.correlation, correlation)) {
				if (event.type === "agent_failed" && object(event.error)) {
					const lateNotifications = wirePayload
						? mapAgentWireEventPayloadToAcpSessionUpdates(wirePayload as never, id, { cwd: record.cwd })
						: mapAgentSessionEventToAcpSessionUpdates(event as unknown as AgentSessionEvent, id, {
								cwd: record.cwd,
							});
					for (const notification of lateNotifications)
						this.#scheduleFailureDiagnostic(id, notification, adapter, publicationGeneration);
				}
				return;
			}
		}
		const promptOwner =
			terminalPromptOwner ??
			(activePrompt &&
			!activePrompt.settled &&
			activePrompt.acknowledged &&
			correlationsExactlyMatch(activePrompt.correlation, correlation)
				? activePrompt
				: undefined);
		const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
		if (
			toolCallId &&
			(event.type === "tool_execution_start" || event.type === "tool_execution_update") &&
			"args" in event
		) {
			record.toolArgs.set(toolCallId, event.args);
		}
		const mapperOptions = {
			cwd: record.cwd,
			agentDir: this.#agentDir,
			getToolArgs: (id: string) => record.toolArgs.get(id),
			getMessageProgress: (message: unknown) => {
				if (!object(message)) return undefined;
				if (promptOwner) {
					promptOwner.messageProgress ??= { textEmitted: false, thoughtEmitted: false };
					return promptOwner.messageProgress;
				}
				record.sessionMessageProgress ??= { textEmitted: false, thoughtEmitted: false };
				return record.sessionMessageProgress;
			},
		};
		const notifications = wirePayload
			? event.type === "agent_failed" && !object(event.error)
				? []
				: mapAgentWireEventPayloadToAcpSessionUpdates(wirePayload as never, id, mapperOptions)
			: event.type === "agent_failed" && object(event.error)
				? mapAgentSessionEventToAcpSessionUpdates(event as unknown as AgentSessionEvent, id, mapperOptions)
				: sessionScopedModelChanged
					? mapAgentSessionEventToAcpSessionUpdates(event as unknown as AgentSessionEvent, id, mapperOptions)
					: [];
		for (const notification of notifications) {
			if (
				promptOwner &&
				notification.update.sessionUpdate === "agent_message_chunk" &&
				notification.update.content.type === "text"
			)
				promptOwner.emittedAssistantText += notification.update.content.text;
			// The newest plan REPLACES the retained one: a plan update is the whole list, not a
			// delta, so `todo_auto_clear`'s empty `entries` correctly leaves no pending work behind
			// (issue #5669). Retained here rather than at frame ingress because this is where the
			// mapper has already decided what the client is being told the plan is.
			if (promptOwner && notification.update.sessionUpdate === "plan")
				promptOwner.planSnapshot = notification.update.entries;
			// A live assistant text/thought chunk for this prompt owner has now been exposed to
			// ACP consumers. Record it so the first-turn readiness retry is vetoed: a re-submit
			// would deliver a second attempt's output on top of these chunks (issue #5574).
			if (
				promptOwner &&
				event.type !== "agent_failed" &&
				(notification.update.sessionUpdate === "agent_message_chunk" ||
					notification.update.sessionUpdate === "agent_thought_chunk")
			)
				record.promptObservedAssistantOutput = true;
			// The prompt rejection carries the sanitized failure diagnostic. Publishing
			// a second session update after settlement would be stale as soon as the client
			// starts a replacement turn, and an in-flight transport write cannot be revoked.
			if (!(event.type === "agent_failed" && isTerminal))
				if (event.type === "agent_failed") {
					const diagnosticOwner = promptOwner ?? record.activePrompt;
					if (diagnosticOwner) diagnosticOwner.failureDiagnostics.push({ notification, publicationGeneration });
					else this.#scheduleFailureDiagnostic(id, notification, adapter, publicationGeneration);
				} else
					await this.#publishSessionUpdate(
						id,
						notification,
						adapter,
						promptOwner ? publicationGeneration : undefined,
					);
		}
		if (toolCallId && event.type === "tool_execution_end") record.toolArgs.delete(toolCallId);
		if (event.type === "agent_start") {
			if (
				promptOwner?.cancelBeforeAdmission &&
				record.cancelRequested &&
				!promptOwner.cancelAcknowledged &&
				!promptOwner.cancelAfterStartAbortIssued
			) {
				promptOwner.cancelAfterStartAbortIssued = true;
				const scope = promptOwner.cancelBeforeAdmissionScope ?? "turn";
				void this.cancel({
					sessionId: id,
					_meta: { gjc: { abortScope: scope } },
				} as CancelNotification).catch(error =>
					logger.warn("ACP could not retry a cancel after prompt start", {
						sessionId: id,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
			await this.#publishSessionUpdate(
				id,
				{
					sessionId: id,
					update: {
						sessionUpdate: "session_info_update",
						updatedAt: new Date().toISOString(),
						_meta: { gjcPhase: "working", running: true, gjcRunning: true },
					},
				},
				adapter,
				promptOwner ? publicationGeneration : undefined,
			);
		}
		if (event.type === "message_end" && object(event.message)?.role === "assistant") {
			if (promptOwner) promptOwner.messageProgress = undefined;
			else record.sessionMessageProgress = undefined;
		}
		if (isTerminal) this.#scheduleTerminalUpdates(id, adapter, publicationGeneration, event, promptOwner);
	}

	#scheduleFailureDiagnostic(
		id: string,
		notification: SessionNotification,
		adapter: AcpSdkAdapter,
		_publicationGeneration: number,
	): void {
		const prior = this.#failureDiagnosticTails.get(id) ?? Promise.resolve();
		const task = prior.then(async () => {
			await Bun.sleep(0);
			const owner = this.#sessions.get(id);
			if (!owner || owner.adapter !== adapter) return;
			await this.#connection.sessionUpdate(notification);
			const finalTextTail = this.#finalTextTails.get(id);
			if (finalTextTail) await finalTextTail;
			const current = this.#sessions.get(id);
			if (current) await this.#publishPromptPhase(id, current.adapter, this.#promptPhaseOwner(current));
		});
		let tail: Promise<void>;
		tail = task
			.catch(error => {
				logger.warn("acp_failure_diagnostic_update_failed", { sessionId: id, error: String(error) });
			})
			.finally(() => {
				if (this.#failureDiagnosticTails.get(id) === tail) this.#failureDiagnosticTails.delete(id);
			});
		this.#failureDiagnosticTails.set(id, tail);
	}

	#flushFailureDiagnostics(id: string, waiter: PromptWaiter, adapter: AcpSdkAdapter): void {
		for (const { notification, publicationGeneration } of waiter.failureDiagnostics)
			this.#scheduleFailureDiagnostic(id, notification, adapter, publicationGeneration);
		waiter.failureDiagnostics.length = 0;
	}

	#scheduleTerminalUpdates(
		id: string,
		adapter: AcpSdkAdapter,
		publicationGeneration: number,
		event: JsonObject,
		promptOwner: PromptWaiter | undefined,
		publicationBarrier?: Promise<void>,
	): void {
		const failedTerminal = event.type === "agent_failed";
		const turnFailed = terminalOutcome(event)?.kind === "failed";
		if (promptOwner) this.#flushFailureDiagnostics(id, promptOwner, adapter);
		let decorationStart = publicationBarrier ?? Promise.resolve();
		const finalText = typeof event.finalText === "string" ? event.finalText : "";
		if (promptOwner && hasAcpFinalTextContent(finalText)) {
			const finalTextTask = (async () => {
				if (publicationBarrier) await publicationBarrier;
				await Bun.sleep(0);
				const resolution = resolveAcpFinalText(promptOwner.emittedAssistantText, finalText);
				if (resolution.kind === "emit") {
					promptOwner.emittedAssistantText += resolution.text;
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: resolution.text },
								...(resolution.final.truncated || event.finalTextTruncated === true
									? { _meta: { gjcFinalTextTruncated: true } }
									: {}),
							},
						},
						adapter,
						publicationGeneration,
					);
				} else if (resolution.kind === "divergent") {
					logger.warn("acp_final_text_diverged", {
						sessionId: id,
						...(promptOwner.correlation.commandId ? { commandId: promptOwner.correlation.commandId } : {}),
						...(promptOwner.correlation.turnId ? { turnId: promptOwner.correlation.turnId } : {}),
						streamedLength: promptOwner.emittedAssistantText.length,
						finalLength: resolution.final.text.length,
					});
				}
				if (resolution.kind !== "emit" && event.finalTextTruncated === true) {
					// A retained prefix may already equal the streamed text, leaving no suffix for
					// `resolveAcpFinalText` to emit. Still publish a metadata-only chunk so the
					// caller can distinguish an incomplete retained result from a complete answer.
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: "" },
								_meta: { gjcFinalTextTruncated: true },
							},
						},
						adapter,
						publicationGeneration,
					);
				}
			})();
			let finalTextTail: Promise<void>;
			finalTextTail = finalTextTask
				.catch(error => {
					logger.warn("acp_terminal_update_failed", { sessionId: id, error: String(error) });
				})
				.finally(() => {
					if (this.#finalTextTails.get(id) === finalTextTail) this.#finalTextTails.delete(id);
				});
			this.#finalTextTails.set(id, finalTextTail);
			decorationStart = finalTextTail;
		}
		if (failedTerminal) {
			void decorationStart.then(
				async () =>
					await this.#publishPromptPhaseIdle(
						id,
						adapter,
						turnFailed ? { gjcTurnFailed: true } : undefined,
						turnFailed ? publicationGeneration : undefined,
					),
			);
			return;
		}
		void decorationStart
			.then(async () => await this.#emitEndOfTurnUpdates(id, adapter, publicationGeneration, turnFailed))
			.catch(error => {
				logger.warn("acp_terminal_update_failed", { sessionId: id, error: String(error) });
			});
	}

	async #rejectPrompt(
		record: SessionRecord,
		id: string,
		waiter: PromptWaiter,
		error: AcpSdkAdapterError,
		publishIdle = true,
	): Promise<void> {
		if (record.activePrompt !== waiter || waiter.settled) return;
		record.activePrompt = undefined;
		if (!waiter.acknowledged) record.busy = record.backgroundBusy;
		clearPromptWatchdog(waiter);
		waiter.settled = true;
		this.#fenceRetiredPromptAcknowledgement(id, waiter);
		const abortOwner = this.#uncertainAbortOwners.get(id);
		const preserveAbortTerminal =
			abortOwner?.kind === waiter.invocationKind &&
			abortOwner.clientRef === waiter.clientRef &&
			abortOwner.correlation === undefined &&
			waiter.acknowledgementPending &&
			!waiter.acknowledged;
		const candidateTerminal = preserveAbortTerminal
			? waiter.deferredFrames.find(({ frame }) => {
					const candidate = receivedSdkEvent(frame)?.event;
					if (!candidate) return false;
					const candidateOutcome = terminalOutcome(candidate);
					const validTerminal =
						(candidate.type === "agent_end" && candidateOutcome !== undefined) ||
						(candidate.type === "agent_failed" && candidateOutcome?.kind === "failed");
					const candidateCorrelation = sdkFrameCorrelation(frame, candidate);
					return (
						validTerminal &&
						sdkFrameBelongsToSession(frame, candidate, id) &&
						hasCompleteCorrelation(candidateCorrelation ?? {}) &&
						!this.#hasRetiredPromptCorrelation(id, record, candidateCorrelation ?? {})
					);
				})
			: undefined;
		waiter.deferredFrames.length = 0;
		if (candidateTerminal) waiter.deferredFrames.push(candidateTerminal);
		waiter.deferredActivityFrames.length = 0;
		waiter.terminal = undefined;
		this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
		// The turn is over even though it ended badly, so the client's running phase has
		// to be released. Rejection is the settlement; the advisory idle publication must
		// never gate it (a backpressured transport would otherwise hold the rejection
		// forever). Skipping the idle publish entirely is what left a client composer
		// spinning on a turn that already produced its terminal.
		waiter.reject(error);
		this.#flushFailureDiagnostics(id, waiter, record.adapter);
		if (publishIdle) void this.#publishPromptPhaseIdle(id, record.adapter);
	}

	/**
	 * Publishes only the phase transition — no `context.get`/`session.metadata` queries —
	 * because an abnormal settlement has no trustworthy usage or title to report. Publish
	 * failures are swallowed: the turn is already settled, and escalating to session
	 * failure here would tear down a session the client can still use. Callers must
	 * settle the prompt BEFORE invoking this (or detach it with `void`): `sessionUpdate`
	 * awaits the transport write, so awaiting it ahead of resolution lets a backpressured
	 * client hold the settlement hostage.
	 */
	async #publishPromptPhaseIdle(
		id: string,
		adapter: AcpSdkAdapter,
		idleMeta?: JsonObject,
		idlePublicationGeneration?: number,
	): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		await this.#publishPromptPhase(id, adapter, this.#promptPhaseOwner(record), idleMeta, idlePublicationGeneration);
	}

	#promptPhaseOwner(record: SessionRecord): PromptPhaseOwner {
		return record.activePrompt ?? (record.busy ? "background" : undefined);
	}

	async #publishPromptPhase(
		id: string,
		adapter: AcpSdkAdapter,
		observedPrompt: PromptPhaseOwner,
		idleMeta?: JsonObject,
		idlePublicationGeneration?: number,
	): Promise<void> {
		const pending = this.#promptPhaseTails.get(id);
		if (pending) {
			await pending;
			const current = this.#sessions.get(id);
			if (current)
				await this.#publishPromptPhase(
					id,
					current.adapter,
					this.#promptPhaseOwner(current),
					idleMeta,
					idlePublicationGeneration,
				);
			return;
		}
		const task = this.#runPromptPhase(id, adapter, observedPrompt, idleMeta, idlePublicationGeneration);
		let tail: Promise<void>;
		tail = task.finally(() => {
			if (this.#promptPhaseTails.get(id) === tail) this.#promptPhaseTails.delete(id);
		});
		this.#promptPhaseTails.set(id, tail);
		await tail;
	}

	async #runPromptPhase(
		id: string,
		adapter: AcpSdkAdapter,
		observedPrompt: PromptPhaseOwner,
		idleMeta?: JsonObject,
		idlePublicationGeneration?: number,
	): Promise<void> {
		try {
			await Bun.sleep(0);
			for (;;) {
				const current = this.#sessions.get(id);
				const idleForUpdate =
					idleMeta &&
					(idlePublicationGeneration === undefined ||
						(current?.adapter === adapter && current.publicationGeneration === idlePublicationGeneration))
						? idleMeta
						: undefined;
				await this.#connection.sessionUpdate({
					sessionId: id,
					update: {
						sessionUpdate: "session_info_update",
						...(observedPrompt ? { updatedAt: new Date().toISOString() } : {}),
						_meta: observedPrompt
							? { gjcPhase: "working", running: true, gjcRunning: true }
							: { gjcPhase: "idle", running: false, gjcRunning: false, ...(idleForUpdate ?? {}) },
					},
				});
				// A prompt may start or finish while any phase write is backpressured.
				// Continue until the last published phase describes the current waiter.
				const after = this.#sessions.get(id);
				if (!after) return;
				if (after.adapter !== adapter) {
					void this.#publishPromptPhase(id, after.adapter, this.#promptPhaseOwner(after));
					return;
				}
				const currentOwner = this.#promptPhaseOwner(after);
				if (currentOwner === observedPrompt) return;
				observedPrompt = currentOwner;
				idleMeta = undefined;
				idlePublicationGeneration = undefined;
			}
		} catch {
			// The client transport is gone; there is no phase left to restore.
		}
	}

	#settlePrompt(id: string, record: SessionRecord, waiter: PromptWaiter): void {
		if (record.activePrompt !== waiter || waiter.settled || !waiter.acknowledged || !waiter.terminal) return;
		// A terminal captured before acknowledgement is only this prompt's terminal when the
		// eventual acknowledgement correlates with it; otherwise it belonged to an earlier prompt.
		if (!correlationsExactlyMatch(waiter.correlation, waiter.terminal.correlation)) {
			waiter.terminal = undefined;
			return;
		}
		record.activePrompt = undefined;
		clearPromptWatchdog(waiter);
		waiter.settled = true;
		waiter.cancelBeforeAdmission = false;
		waiter.cancelBeforeAdmissionScope = undefined;
		const { outcome } = waiter.terminal;
		this.#rememberSettledPromptCorrelation(id, record, waiter.correlation);
		if (outcome.kind === "stopped") {
			// Once the SDK has acknowledged a client cancel, the cancellation owns the
			// turn even if a stale terminal frame races in with another stopped reason.
			waiter.resolve({ stopReason: waiter.cancelAcknowledged ? "cancelled" : outcome.reason });
			return;
		}
		// `phase` is the host's own claim, and a host that omits it leaves `terminalOutcome`
		// deriving the phase with no evidence at all — `submission`, even for a turn this
		// connection watched start. Upgrade it from the frames this prompt actually owned, never
		// downgrade a terminal that already reported `post_start`, and carry the whole
		// classification on the rejection so the first-turn retry gate can read it (review P1).
		const failure = (
			outcome.phase === "post_start"
				? outcome
				: rephaseFailedOutcome(outcome, { hasActivity: waiter.observedTurnActivity })
		) as SdkPromptFailedOutcome;
		waiter.reject(new AcpPromptFailureError(failure));
	}

	async #emitEndOfTurnUpdates(
		id: string,
		adapter: AcpSdkAdapter,
		publicationGeneration: number,
		turnFailed = false,
	): Promise<void> {
		let usage: JsonObject | undefined;
		let title: string | undefined;
		try {
			const response = object(await adapter.query("context.get"));
			const result = object(response?.result) ?? response;
			usage = object(result?.usage);
		} catch {
			// Context usage is advisory ACP metadata; prompt completion remains authoritative.
		}
		try {
			const response = object(await adapter.query("session.metadata"));
			const result = object(response?.result) ?? response;
			const metadata = pageItems(result)[0];
			const item = object(metadata);
			if (typeof item?.name === "string" && item.name) title = item.name;
		} catch {
			// Session naming is advisory; prompt completion remains authoritative.
		}
		// The prompt settled before these queries were asked, so a host that answers late
		// must not report the session idle after the next turn has already started.
		const ownsCurrentGeneration = (): boolean => {
			const current = this.#sessions.get(id);
			return Boolean(
				current &&
					current.adapter === adapter &&
					current.publicationGeneration === publicationGeneration &&
					!current.activePrompt &&
					!current.busy,
			);
		};
		if (!ownsCurrentGeneration()) return;
		const record = this.#sessions.get(id);
		if (!record || record.adapter !== adapter) return;
		const observedPhaseOwner = this.#promptPhaseOwner(record);
		const publishTask = (async () => {
			if (typeof usage?.tokens === "number" && typeof usage.contextWindow === "number") {
				await this.#publishSessionUpdate(
					id,
					{
						sessionId: id,
						update: {
							sessionUpdate: "usage_update",
							size: usage.contextWindow,
							used: usage.tokens,
						},
					},
					adapter,
					publicationGeneration,
				);
			}
			if (!ownsCurrentGeneration()) return;
			const updatedAt = new Date().toISOString();
			this.#knownSessionMetadata.set(id, { ...(title ? { title } : {}), updatedAt });
			await this.#publishSessionUpdate(
				id,
				{
					sessionId: id,
					update: {
						sessionUpdate: "session_info_update",
						...(title ? { title } : {}),
						updatedAt,
						_meta: {
							gjcPhase: "idle",
							running: false,
							gjcRunning: false,
							...(turnFailed ? { gjcTurnFailed: true } : {}),
						},
					},
				},
				adapter,
				publicationGeneration,
			);
			const current = this.#sessions.get(id);
			if (current && this.#promptPhaseOwner(current) !== observedPhaseOwner)
				await this.#publishPromptPhase(id, current.adapter, this.#promptPhaseOwner(current));
		})();
		let metadataTail: Promise<void>;
		metadataTail = publishTask.finally(() => {
			if (this.#terminalMetadataTails.get(id) === metadataTail) this.#terminalMetadataTails.delete(id);
		});
		this.#terminalMetadataTails.set(id, metadataTail);
		await metadataTail;
	}

	async #publishSessionUpdate(
		id: string,
		notification: SessionNotification,
		expectedAdapter?: AcpSdkAdapter,
		publicationGeneration?: number,
	): Promise<void> {
		// A session that is gone has no update channel, so this is a drop and not a failure:
		// whoever owned the frame is the one that ended the session. Callers whose bookkeeping
		// assumes delivery have to end at the session too — see `#replaySession`.
		const record = this.#sessions.get(id);
		if (!record || (expectedAdapter && record.adapter !== expectedAdapter)) return;
		try {
			await this.#connection.sessionUpdate(notification);
			const current = this.#sessions.get(id);
			if (
				current &&
				((expectedAdapter && current.adapter !== expectedAdapter) ||
					(publicationGeneration !== undefined && publicationGeneration !== current.publicationGeneration))
			) {
				void this.#publishPromptPhase(id, current.adapter, this.#promptPhaseOwner(current));
			}
		} catch (error) {
			// A validated terminal can retire this publication while it is blocked in
			// the client transport. Its failure belongs to the drained prompt and must
			// not tear down a successor that has since taken session ownership.
			const current = this.#sessions.get(id);
			if (
				publicationGeneration !== undefined &&
				current &&
				current.adapter === record.adapter &&
				current.activePrompt?.terminalReserved
			)
				return;
			if (publicationGeneration !== undefined && publicationGeneration !== record.publicationGeneration) return;
			const failure = this.#frameProcessingFailure(error);
			await this.#failSession(id, record.adapter, failure);
			throw failure;
		}
	}

	/**
	 * Wait for the model to settle when no explicit --model was passed but a default might be configured.
	 * Give each probe its own timeout clamped to the remaining budget so wedged probes cannot exceed 500ms total.
	 * Catch probe errors as advisory so a rejected probe does not discard the session (issue #6009).
	 */
	async #waitForModelSettle(id: string, sessionDeadline?: number): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record) return; // Session was closed; skip settlement wait.

		// If an explicit --model was passed, it's already settled by applyAcpStartupOptions.
		if (this.#startupOptions?.modelId) return;

		// Set the deadline once for all probes (including the first).
		const deadline = Math.min(
			Date.now() + ACP_MODEL_SETTLEMENT_TIMEOUT_MS,
			sessionDeadline ?? Number.POSITIVE_INFINITY,
		);

		// Query the config once to check if the model is already settled.
		// Even the first probe gets its own timeout clamped to the remaining budget.
		let config: unknown;
		const remaining = deadline - Date.now();
		if (remaining > 0) {
			try {
				const controller = new AbortController();
				const timeoutHandle = setTimeout(() => controller.abort(), remaining);
				try {
					const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
					const listener = () => rejectTimeout(new Error("probe_timeout"));
					controller.signal.addEventListener("abort", listener);
					config = await Promise.race([record.adapter.query("config.list/get"), timeoutPromise]);
				} finally {
					clearTimeout(timeoutHandle);
				}
			} catch {
				// Advisory: ignore first probe error and proceed to retry loop.
				// The first probe's failure doesn't mean the model won't settle later.
				config = undefined;
			}
		}
		const currentModel = config !== undefined ? configValues(config).get(MODEL_CONFIG_ID) : undefined;
		if (currentModel !== undefined) return; // Model is settled.
		if (remaining <= 0) return; // Budget exhausted before entering retry loop.

		// No explicit model and no settled value: the SDK may be applying a default.
		// Retry with a bounded timeout, where each probe gets its own timeout clamped to the remaining budget.
		// Only wait if there's a reasonable chance a default is configured (no model after first probe).
		while (Date.now() < deadline) {
			await Bun.sleep(50); // Small delay before retry.
			const remaining = deadline - Date.now();
			if (remaining <= 0) break; // Budget exhausted.

			let nextConfig: unknown;
			try {
				// Give this probe its own timeout clamped to the remaining budget.
				// A wedged probe will timeout after `remaining` ms, not the full SDK timeout.
				const controller = new AbortController();
				const timeoutHandle = setTimeout(() => controller.abort(), remaining);
				try {
					const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
					const listener = () => rejectTimeout(new Error("probe_timeout"));
					controller.signal.addEventListener("abort", listener);
					nextConfig = await Promise.race([record.adapter.query("config.list/get"), timeoutPromise]);
				} finally {
					clearTimeout(timeoutHandle);
				}
			} catch {
				// Advisory: probe failed or timed out; continue retrying while budget remains.
				continue;
			}
			if (configValues(nextConfig).get(MODEL_CONFIG_ID) !== undefined) return; // Settled.
		}
		// Budget exhausted: proceed without model. The model option may be missing from the response.
	}

	/**
	 * Older hosts or a startup that raced discovery can return a session with no
	 * selected model even though a default role is configured. Bind that concrete
	 * default through the startup-only control so session/new exposes the model
	 * config option and prompts are admitted without persisting a user selection.
	 * All requests share the session/new deadline; the nonessential bind is skipped
	 * when too little time remains for it or the required state query.
	 */
	async #bindConfiguredDefaultModel(id: string, deadline: number): Promise<void> {
		const record = this.#sessions.get(id);
		if (!record) return;
		const remaining = () => deadline - Date.now();
		if (remaining() < ACP_CONFIGURED_DEFAULT_BINDING_MIN_BUDGET_MS) return;
		const config = await record.adapter.query("config.list/get", {}, undefined, { deadline }).catch(() => undefined);
		if (config !== undefined && configValues(config).get(MODEL_CONFIG_ID) !== undefined) return;
		if (remaining() < ACP_CONFIGURED_DEFAULT_BINDING_MIN_BUDGET_MS) return;
		let roles: unknown;
		try {
			roles = await record.adapter.query("model.roles.get", {}, undefined, { deadline });
		} catch {
			return;
		}
		const selection = acpDefaultModelSelectionFromRoles(roles);
		if (!selection) return;
		if (remaining() < ACP_CONFIGURED_DEFAULT_BINDING_MIN_BUDGET_MS) return;
		// An explicit startup thinking level was already applied by
		// applyAcpStartupOptions, so it outranks the default role's suffix (and the
		// bound model's own default level, which the host would otherwise apply).
		const thinkingLevel = this.#startupOptions?.thinkingLevel ?? selection.thinkingLevel;
		const hostDeadline = Math.max(Date.now(), deadline - ACP_CONFIGURED_DEFAULT_BINDING_HOST_MARGIN_MS);
		try {
			await record.adapter.bindStartupModel(
				{
					id: selection.id,
					...(thinkingLevel ? { thinkingLevel } : {}),
					deadline: hostDeadline,
				},
				{ deadline },
			);
		} catch (error) {
			// An uncertain after-send timeout leaves the host operation unsettled; do not
			// expose a session that could still receive a late bind.
			if (
				(error instanceof SdkClientError || error instanceof AcpSdkAdapterError) &&
				error.code === "uncertain_after_send"
			)
				throw error;
			// The default may reference a model this session's catalog cannot resolve; keep
			// the unselected session rather than discarding a successfully launched one.
		}
	}

	/**
	 * The host reports `available: false` only when the active preset has no usable provider
	 * credentials; a field the host could not determine is omitted and never rejects.
	 */
	#presetAuthFailure(
		config: unknown,
		modelCatalog: unknown,
		modelPreset: string | undefined,
	): { preset: string; message: string } | undefined {
		if (modelPreset === undefined) return undefined;
		const activePreset = configValues(config).get(MODEL_PRESET_CONFIG_KEY);
		const activeProfile = pageItems(modelCatalog)
			.map(item => object(item))
			.find(item => item?.id === activePreset);
		if (!activePreset || activeProfile?.available !== false) return undefined;
		return {
			preset: activePreset,
			message:
				`Model preset "${activePreset}" has no usable provider credentials. ` +
				"Authenticate the required provider in Gajae Code or select an available preset before prompting.",
		};
	}

	/**
	 * Asks the host again before a prompt is refused for credentials: the failure recorded at
	 * load time can be stale once credentials appear, and the host runs the turn regardless.
	 * An unanswered query keeps the recorded failure.
	 */
	async #revalidateAuthFailure(record: SessionRecord): Promise<void> {
		const revision = record.authRevision ?? 0;
		try {
			const config = await record.adapter.query("config.list/get");
			const modelPreset = this.#startupOptions?.modelPreset ?? activeModelPresetFromConfig(config);
			if (modelPreset === undefined) {
				if ((record.authRevision ?? 0) === revision) record.authFailure = undefined;
				return;
			}
			const profiles = await record.adapter.query("models.profiles.list");
			// A session-state refresh during the queries (a profile switch) already wrote the
			// answer for the profile that is active now; this answer describes an older one.
			if ((record.authRevision ?? 0) !== revision) return;
			record.authFailure = this.#presetAuthFailure(config, profiles, modelPreset)?.message;
		} catch {
			// Keep the failure recorded at load time.
		}
	}

	async #sessionState(
		id: string,
		rejectUnavailableStartupPreset = false,
		deadline?: number,
	): Promise<Pick<NewSessionResponse, "configOptions" | "modes">> {
		const { state } = await this.#resolveSessionState(id, rejectUnavailableStartupPreset, undefined, deadline);
		return state;
	}

	async #resolveSessionState(
		id: string,
		rejectUnavailableStartupPreset = false,
		preloadedCatalog?: SessionStateCatalog,
		deadline?: number,
	): Promise<{
		state: Pick<NewSessionResponse, "configOptions" | "modes">;
		catalog: SessionStateCatalog;
	}> {
		const record = this.#sessions.get(id);
		if (!record) throw new AcpSdkAdapterError("not_found", `Unknown session, not found: ${id}`);
		const requestOptions = deadline === undefined ? undefined : { deadline };
		const config = await record.adapter.query("config.list/get", {}, undefined, requestOptions);
		const modelPreset = this.#startupOptions?.modelPreset ?? activeModelPresetFromConfig(config);
		const mode: "preset" | "model" = modelPreset === undefined ? "model" : "preset";
		let sessionCatalog: SessionStateCatalog;
		if (preloadedCatalog && preloadedCatalog.mode === mode) {
			sessionCatalog = preloadedCatalog;
		} else if (modelPreset === undefined) {
			const catalog = await collectModelCatalogAndActiveProviders(record.adapter, requestOptions);
			sessionCatalog = {
				mode: "model",
				...catalog,
			};
		} else {
			const profiles = await record.adapter.query("models.profiles.list", {}, undefined, requestOptions);
			sessionCatalog = {
				mode: "preset",
				modelCatalog: profiles,
				activeProviders: undefined,
			};
		}
		// Only an older session host that rejects `providers.list/active` with
		// `operation_not_session_owned` falls back to the full catalog;
		// operational failures fail closed so the active-provider contract is not
		// silently widened.
		const modelCatalog = sessionCatalog.modelCatalog;
		const activeProviders = sessionCatalog.activeProviders;
		record.authFailure = undefined;
		record.authRevision = (record.authRevision ?? 0) + 1;
		const failure = this.#presetAuthFailure(config, modelCatalog, modelPreset);
		if (failure) {
			record.authFailure = failure.message;
			if (rejectUnavailableStartupPreset && failure.preset === modelPreset)
				throw new AcpSdkAdapterError("authentication_failed", failure.message);
		}
		return {
			state: acpSessionStateFromConfig(config, modelCatalog, modelPreset, activeProviders),
			catalog: sessionCatalog,
		};
	}

	#discoverInlineSkillCommands(
		record: SessionRecord,
		adapter: AcpSdkAdapter,
	): Promise<{
		skills: unknown;
		commands: Map<string, { name: string }>;
	}> {
		if (record.inlineSkillDiscovery) return record.inlineSkillDiscovery;
		const discovery = collectInlineSkillCatalog(adapter);
		record.inlineSkillDiscovery = discovery;
		void discovery.then(
			() => {
				if (record.inlineSkillDiscovery === discovery) record.inlineSkillDiscovery = undefined;
			},
			() => {
				if (record.inlineSkillDiscovery === discovery) record.inlineSkillDiscovery = undefined;
			},
		);
		return discovery;
	}

	async #publishAvailableCommands(id: string, adapter: AcpSdkAdapter): Promise<void> {
		let skills: unknown;
		const record = this.#sessions.get(id);
		try {
			skills =
				record?.adapter === adapter
					? (await this.#discoverInlineSkillCommands(record, adapter)).skills
					: (await collectInlineSkillCatalog(adapter)).skills;
		} catch {
			// Builtins remain useful when an older SDK host cannot expose skill state.
		}
		await this.#publishSessionUpdate(
			id,
			{
				sessionId: id,
				update: {
					sessionUpdate: "available_commands_update",
					availableCommands: acpAvailableCommandsFromSkills(skills),
				},
			},
			adapter,
		);
	}

	/**
	 * Reassembles a body-less `item_too_large` entry from the `continuations` the
	 * producer already published, reading each field replay consumes through the same
	 * `resource.body` query the descriptor names. Partial recovery is retained so a
	 * failed body continuation cannot discard tool-call identity needed to close an
	 * already-published pending call.
	 */
	async #recoverTranscriptEntry(adapter: AcpSdkAdapter, entry: JsonObject): Promise<JsonObject> {
		const continuations = transcriptContinuations(entry);
		const recovered: JsonObject = { ...entry };
		for (const field of RECOVERABLE_TRANSCRIPT_FIELDS) {
			const continuation = continuations.find(candidate => candidate.field === field);
			if (!continuation) continue;
			const body = await this.#readContinuation(adapter, continuation);
			const value = body === undefined ? undefined : decodeTranscriptContinuation(field, body);
			// A row that advertises `isError` but will not yield it leaves the outcome
			// unproven, so replay reports failure rather than claiming a success it cannot
			// read back. A row that never advertised the field simply had no error flag.
			if (value === undefined) {
				if (field === "isError") recovered.isError = true;
				continue;
			}
			recovered[field] = value;
		}
		return recovered;
	}

	/** Follows one continuation to its end, joining every page of that field's bytes. */
	async #readContinuation(adapter: AcpSdkAdapter, continuation: TranscriptContinuation): Promise<string | undefined> {
		const chunks: string[] = [];
		let cursor: string | undefined;
		for (let pageCount = 0; pageCount < MAX_ACP_REPLAY_PAGES; pageCount++) {
			let response: JsonObject | undefined;
			try {
				response = object(
					await adapter.query(
						continuation.query,
						cursor
							? {}
							: {
									resourceKind: continuation.resourceKind,
									resourceId: continuation.resourceId,
									revision: continuation.revision,
									itemId: continuation.itemId,
									field: continuation.field,
								},
						cursor,
					),
				);
			} catch {
				// A continuation that cannot be read costs one entry, never the whole
				// `session/load`; the caller reports the boundary instead.
				return undefined;
			}
			const result = object(response?.result) ?? response;
			const page = object(result?.page);
			const chunk = object(Array.isArray(page?.items) ? page.items[0] : undefined);
			if (typeof chunk?.body !== "string") return undefined;
			chunks.push(chunk.body);
			cursor = typeof page?.continuationCursor === "string" ? page.continuationCursor : undefined;
			if (!cursor) return chunks.join("");
		}
		return undefined;
	}

	/**
	 * Publishes the terminal update for one replayed tool call and reports whether the client
	 * took it. A `toolResult` replay cannot use leaves its already-published `tool_call` at
	 * `status: "pending"` forever, so replay closes it with the same `tool_execution_end`
	 * shape a real result uses. Replay cannot know the outcome, so it reports failure rather
	 * than claiming a success it cannot prove.
	 *
	 * Publication runs straight off the connection instead of through
	 * {@link AcpAgent.#publishSessionUpdate}: that helper fails the session and deletes its
	 * record on the first rejected frame, which turns every later close into a silent no-op
	 * and would strand every call queued behind the first refusal. The direct path still
	 * checks session ownership before every frame so a concurrent `session/close` stops it.
	 */
	async #closeReplayToolCall(
		id: string,
		expectedAdapter: AcpSdkAdapter,
		cwd: string,
		toolCallId: string,
		tool: { name: string; args: unknown },
		reason: string,
	): Promise<AcpSdkAdapterError | undefined> {
		try {
			for (const notification of mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "tool_execution_end",
					toolCallId,
					toolName: tool.name,
					result: { content: [{ type: "text", text: reason }] },
					isError: true,
				} as never,
				id,
				{ cwd, agentDir: this.#agentDir, getToolArgs: () => tool.args },
			)) {
				const record = this.#sessions.get(id);
				if (!record || record.adapter !== expectedAdapter) return undefined;
				await this.#connection.sessionUpdate(notification);
			}
			return undefined;
		} catch (error) {
			return this.#frameProcessingFailure(error);
		}
	}

	/**
	 * Closes every tool call still open when replay stops, in a single pass, and hands back
	 * the ones the client refused.
	 *
	 * An entry leaves `replayTools` only once its close was accepted. Removing it on the
	 * attempt is what made a refused close disappear from the map before anything could name
	 * it, so the one call the report exists to surface was the one call it never mentioned.
	 */
	async #closeOpenReplayToolCalls(
		id: string,
		adapter: AcpSdkAdapter,
		cwd: string,
		replayTools: Map<string, { name: string; args: unknown }>,
		reason: string,
	): Promise<UnclosedReplayToolCalls> {
		const unclosed: UnclosedReplayToolCalls = { unclosedToolCallIds: [], failures: [] };
		for (const [toolCallId, tool] of [...replayTools]) {
			const failure = await this.#closeReplayToolCall(id, adapter, cwd, toolCallId, tool, reason);
			if (failure === undefined) {
				replayTools.delete(toolCallId);
				continue;
			}
			unclosed.unclosedToolCallIds.push(toolCallId);
			unclosed.failures.push(failure);
		}
		return unclosed;
	}

	async #replaySession(id: string): Promise<void> {
		const adapter = this.#adapter(id);
		const record = this.#sessions.get(id);
		if (!record) return;
		const replayTools = new Map<string, { name: string; args: unknown }>();
		let replayFailure: unknown;
		try {
			await this.#replayTranscriptPages(id, adapter, record, replayTools);
		} catch (error) {
			replayFailure = error;
		}
		// Every terminal below is addressed to this session, and `session/close`, a failed
		// session, or connection teardown can remove it mid-replay. That removal takes the
		// client's view of these calls with it: nothing is left to observe a `pending` one,
		// and a frame carrying a closed session id is one the client asked to stop receiving.
		// The obligation ends where the session ends; the next `session/load` replays the same
		// transcript rows from scratch. The boundary check avoids entering cleanup for an
		// already-closed session, while `#closeReplayToolCall` repeats the ownership check before
		// each direct publication so a close during cleanup stops the remaining frames without
		// restoring the failure side effects that used to silence calls behind a refused close.
		if (this.#sessions.get(id)?.adapter !== adapter) return;
		// The one boundary that closes replayed tool calls, covering every way the replay body
		// can end: normal return, early exit, or a `transcript.list` page that throws. Whatever
		// is still open was abandoned mid-replay, so it reaches a terminal status now instead of
		// spinning at `pending` for the life of the session.
		const unclosed = await this.#closeOpenReplayToolCalls(
			id,
			adapter,
			record.cwd,
			replayTools,
			replayFailure === undefined ? TRANSCRIPT_TOOL_CALL_UNRESOLVED : TRANSCRIPT_REPLAY_INTERRUPTED,
		);
		if (unclosed.unclosedToolCallIds.length === 0) {
			if (replayFailure !== undefined) throw replayFailure;
			return;
		}
		const cleanupFailure = aggregateAcpFailure(
			"frame_processing_failed",
			`ACP transcript replay could not close published tool calls: ${unclosed.unclosedToolCallIds.join(", ")}`,
			unclosed.failures,
		);
		// A client refusing this session's frames leaves no usable record behind, but teardown
		// runs only after every open call has been attempted and every refusal named above.
		await this.#failSession(id, adapter, cleanupFailure);
		if (replayFailure === undefined) throw cleanupFailure;
		// Both facts matter: what stopped replay, and which calls it left open. Reporting
		// only one is what kept a whole session's orphaned tool calls invisible.
		const detail = [replayFailure, cleanupFailure]
			.map(failure => (failure instanceof Error ? failure.message : String(failure)))
			.join("; ");
		throw aggregateAcpFailure(
			"frame_processing_failed",
			`ACP transcript replay failed and left published tool calls unclosed: ${detail}`,
			[replayFailure, cleanupFailure],
		);
	}

	/**
	 * Walks the transcript pages for {@link AcpAgent.#replaySession}. `replayTools` stays
	 * owned by the caller so every start this pass published is still closable once it
	 * exits, however it exits.
	 */
	async #replayTranscriptPages(
		id: string,
		adapter: AcpSdkAdapter,
		record: SessionRecord,
		replayTools: Map<string, { name: string; args: unknown }>,
	): Promise<void> {
		let cursor: string | undefined;
		let imageLimitationReported = false;
		let unreplayableEntries = 0;
		let unreplayableReason: TranscriptReplaySkipReason | undefined;
		for (let pageCount = 0; pageCount < MAX_ACP_REPLAY_PAGES; pageCount++) {
			const response = object(await adapter.query("transcript.list", {}, cursor));
			const result = object(response?.result) ?? response;
			const page = object(result?.page);
			for (const item of Array.isArray(page?.items) ? page.items : []) {
				const raw = object(item);
				if (!raw) continue;
				// A body-less row is usually an oversized message, not a malformed entry:
				// its `continuations` say exactly how to read it back, so replay follows
				// them instead of dropping the largest message in the session.
				const message = typeof raw.body === "string" ? raw : await this.#recoverTranscriptEntry(adapter, raw);
				const replay = transcriptReplayContent(message);
				if (!replay.replayable) {
					unreplayableEntries++;
					unreplayableReason ??= replay.reason;
					const unresolvedId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
					const unresolved = unresolvedId === undefined ? undefined : replayTools.get(unresolvedId);
					// The start keeps its place in `replayTools` until the close is accepted, so a
					// refused close is retried and named by the boundary instead of dropped here.
					if (unresolvedId !== undefined && unresolved) {
						const failure = await this.#closeReplayToolCall(
							id,
							adapter,
							record.cwd,
							unresolvedId,
							unresolved,
							TRANSCRIPT_TOOL_RESULT_UNAVAILABLE,
						);
						if (failure === undefined) replayTools.delete(unresolvedId);
					}
					continue;
				}
				const content = replay.content;
				if (!imageLimitationReported) {
					imageLimitationReported = true;
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: "session_info_update",
								_meta: { gjcTranscriptImageReplay: content.images },
							},
						},
						adapter,
					);
				}
				const messageId = typeof message.id === "string" ? message.id : undefined;
				// A replayed user turn is proof the loaded session already had a prompt, so the
				// next live prompt is not its first — keep the first-turn readiness retry (issue
				// #5574) off for a resumed/loaded session that has prior history.
				if (message.role === "user") record.firstPromptDone = true;
				const richContent = Array.isArray(message.content) ? message.content : undefined;
				if ((message.role === "user" || message.role === "assistant") && richContent) {
					for (const rawBlock of richContent) {
						const block = object(rawBlock);
						if (!block || typeof block.type !== "string") continue;
						if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
							await this.#publishSessionUpdate(
								id,
								{
									sessionId: id,
									update: {
										sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
										content: { type: "text", text: block.text },
										...(messageId ? { messageId } : {}),
									},
								},
								adapter,
							);
						} else if (
							message.role === "assistant" &&
							block.type === "thinking" &&
							typeof block.thinking === "string" &&
							block.thinking.length > 0
						) {
							await this.#publishSessionUpdate(
								id,
								{
									sessionId: id,
									update: {
										sessionUpdate: "agent_thought_chunk",
										content: { type: "text", text: block.thinking },
										...(messageId ? { messageId } : {}),
									},
								},
								adapter,
							);
						} else if (
							message.role === "assistant" &&
							block.type === "toolCall" &&
							typeof block.id === "string" &&
							typeof block.name === "string"
						) {
							const { args } = normalizeReplayToolArguments(block.arguments);
							replayTools.set(block.id, { name: block.name, args });
							await this.#publishSessionUpdate(
								id,
								{
									sessionId: id,
									update: buildToolCallStartUpdate({
										toolCallId: block.id,
										toolName: block.name,
										args,
										cwd: record.cwd,
									}),
								},
								adapter,
							);
						}
					}
					continue;
				}
				if (message.role === "toolResult" && typeof message.toolCallId === "string") {
					const replayTool = replayTools.get(message.toolCallId);
					// Pairing outranks content: publishing a result whose `tool_call` start
					// never reached the client renders an update for a call it never saw begin.
					if (!replayTool) {
						unreplayableEntries++;
						unreplayableReason ??= "transcript_tool_call_unavailable";
						continue;
					}
					// The start already named the call, so a result row that lost its own name
					// falls back to it rather than dropping a result the client can still place.
					const toolName =
						typeof message.toolName === "string" && message.toolName ? message.toolName : replayTool.name;
					// A start with no usable name anywhere still has to reach a terminal status:
					// skipping it here is what left the call spinning at `pending` forever.
					if (!toolName) {
						unreplayableEntries++;
						unreplayableReason ??= "transcript_tool_call_unavailable";
						// The start keeps its place in `replayTools` until the close is accepted, so a
						// refused close is retried and named by the boundary instead of dropped here.
						const failure = await this.#closeReplayToolCall(
							id,
							adapter,
							record.cwd,
							message.toolCallId,
							replayTool,
							TRANSCRIPT_TOOL_RESULT_UNAVAILABLE,
						);
						if (failure === undefined) replayTools.delete(message.toolCallId);
						continue;
					}
					const resultContent = richContent
						?.map(object)
						.filter(
							(block): block is JsonObject =>
								block !== undefined && block.type === "text" && typeof block.text === "string",
						)
						.map(block => ({ type: "text" as const, text: String(block.text) }));
					for (const notification of mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_end",
							toolCallId: message.toolCallId,
							toolName,
							result: { content: resultContent ?? content.blocks },
							isError: message.isError === true,
						} as never,
						id,
						{
							cwd: record.cwd,
							agentDir: this.#agentDir,
							getToolArgs: toolCallId => replayTools.get(toolCallId)?.args,
						},
					)) {
						await this.#publishSessionUpdate(id, notification, adapter);
					}
					replayTools.delete(message.toolCallId);
					continue;
				}
				if (message.role !== "user" && message.role !== "assistant") continue;
				for (const block of content.blocks) {
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
								content: block,
								...(messageId ? { messageId } : {}),
							},
						},
						adapter,
					);
				}
			}
			cursor = typeof page?.continuationCursor === "string" ? page.continuationCursor : undefined;
			if (cursor) continue;
			// Every start still parked here outlived its result row. `#replaySession` owns the
			// close at its single boundary, so this pass only accounts for them.
			if (replayTools.size > 0) {
				unreplayableEntries += replayTools.size;
				unreplayableReason ??= "transcript_tool_call_unavailable";
			}
			// An entry without its production body is skipped, never fatal: losing one
			// transcript row must not revoke `session/load` for the whole session.
			if (unreplayableReason)
				await this.#publishSessionUpdate(
					id,
					{
						sessionId: id,
						update: {
							sessionUpdate: "session_info_update",
							_meta: {
								gjcTranscriptReplaySkipped: { count: unreplayableEntries, reason: unreplayableReason },
							},
						},
					},
					adapter,
				);
			return;
		}
		throw new AcpSdkAdapterError("resource_exhausted", "ACP transcript replay exceeded the page limit.");
	}

	/**
	 * Bootstrap updates must reach the client only after the request that introduced the
	 * session has resolved. `session/new` and `session/resume` carry the sessionId in
	 * their response, so a `session/update` published first names a session the client
	 * has never seen and is dropped — which is how the skill list went missing in Paseo.
	 * The ACP session-setup sequence shows updates before the response only for
	 * `session/load`.
	 */
	#scheduleBootstrap(id: string): void {
		// A macrotask runs after the microtask that resolves this request and writes its
		// response, so the client always learns the sessionId first. Scheduling therefore
		// has to happen once the response payload is ready, not before the session-state
		// queries that produce it.
		setTimeout(() => {
			const record = this.#sessions.get(id);
			if (!record || this.#connection.signal.aborted) return;
			void (async () => {
				await this.#publishAvailableCommands(id, record.adapter);
				if (record.authFailure) {
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: "agent_thought_chunk",
								content: { type: "text", text: `[error:auth] ${record.authFailure}\n` },
							},
						},
						record.adapter,
					);
				}
				// Not consumed on publish: this mirrors authFailure's lifecycle, where a
				// later load/resume legitimately re-announces the condition. Clearing here
				// would also lose the warning outright if the publish below rejected, since
				// the enclosing bootstrap task swallows failures.
				if (record.routingInactiveNotice) {
					const message = record.routingInactiveNotice;
					await this.#publishSessionUpdate(
						id,
						{
							sessionId: id,
							update: {
								sessionUpdate: "agent_thought_chunk",
								content: { type: "text", text: `[warning:autorouting] ${message}\n` },
							},
						},
						record.adapter,
					);
				}
				const current = this.#sessions.get(id);
				if (current) await this.#publishPromptPhase(id, current.adapter, this.#promptPhaseOwner(current));
			})().catch(() => undefined);
		});
	}

	#assertAbsoluteCwd(cwd: string): void {
		if (!path.isAbsolute(cwd)) throw new Error(`ACP cwd must be an absolute path: ${cwd}`);
	}

	#assertPersistentSession(id: string): void {
		if (this.#ephemeralSessionIds.has(id))
			throw new AcpSdkAdapterError(
				"operation_prohibited",
				`ACP temporary session ${id} cannot be loaded or resumed.`,
			);
	}

	#assertNoAdditionalDirectories(directories: string[] | null | undefined): void {
		if (directories && directories.length > 0)
			throw new AcpSdkAdapterError("unsupported", "ACP additional directories are not supported.");
	}

	#mcpServers(params: { mcpServers?: unknown[] }): SessionLifecycleMcpServer[] {
		const servers = params.mcpServers ?? [];
		if (servers.length > 64)
			throw new AcpSdkAdapterError("unsupported", "ACP supports at most 64 MCP servers per session.");
		const result: SessionLifecycleMcpServer[] = [];
		const names = new Set<string>();
		for (const value of servers) {
			if (typeof value !== "object" || value === null || Array.isArray(value))
				throw new AcpSdkAdapterError("invalid_input", "ACP MCP server definitions must be objects.");
			const server = value as Record<string, unknown>;
			if (typeof server.name !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(server.name) || names.has(server.name))
				throw new AcpSdkAdapterError("invalid_input", "ACP MCP servers must have unique safe names.");
			names.add(server.name);
			if (server.type === "http" || server.type === "sse") {
				if (
					typeof server.url !== "string" ||
					server.url.length > 8_192 ||
					!Array.isArray(server.headers) ||
					server.headers.length > 100
				)
					throw new AcpSdkAdapterError("invalid_input", "ACP remote MCP servers require a valid URL and headers.");
				let parsedUrl: URL;
				try {
					parsedUrl = new URL(server.url);
				} catch {
					throw new AcpSdkAdapterError("invalid_input", "ACP MCP URL is invalid.");
				}
				if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
					throw new AcpSdkAdapterError("invalid_input", "ACP MCP URLs must use HTTP or HTTPS.");
				const headers: Record<string, string> = {};
				for (const value of server.headers) {
					const header = object(value);
					if (
						typeof header?.name !== "string" ||
						header.name.length === 0 ||
						header.name.length > 256 ||
						header.name.includes("\r") ||
						header.name.includes("\n") ||
						typeof header.value !== "string" ||
						header.value.length > 8_192 ||
						header.value.includes("\r") ||
						header.value.includes("\n") ||
						Object.hasOwn(headers, header.name)
					)
						throw new AcpSdkAdapterError(
							"invalid_input",
							"ACP MCP headers must have unique valid names and values.",
						);
					headers[header.name] = header.value;
				}
				result.push({
					type: server.type,
					name: server.name,
					url: parsedUrl.toString(),
					...(Object.keys(headers).length > 0 ? { headers } : {}),
				});
				continue;
			}
			if (
				(server.type !== undefined && server.type !== "stdio") ||
				typeof server.command !== "string" ||
				server.command.length > 4_096 ||
				!path.isAbsolute(server.command) ||
				!Array.isArray(server.args) ||
				server.args.length > 100 ||
				!server.args.every(argument => typeof argument === "string" && argument.length <= 8_192) ||
				!Array.isArray(server.env) ||
				server.env.length > 100
			)
				throw new AcpSdkAdapterError(
					"invalid_input",
					"ACP stdio MCP servers require an absolute command and bounded arguments and environment variables.",
				);
			const env: Record<string, string> = {};
			for (const value of server.env) {
				const variable = object(value);
				if (
					typeof variable?.name !== "string" ||
					!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.name) ||
					typeof variable.value !== "string" ||
					variable.value.length > 32_768 ||
					Object.hasOwn(env, variable.name)
				)
					throw new AcpSdkAdapterError(
						"invalid_input",
						"ACP MCP environment variables must have unique valid names and string values.",
					);
				env[variable.name] = variable.value;
			}
			result.push({
				name: server.name,
				command: server.command,
				args: server.args as string[],
				...(Object.keys(env).length > 0 ? { env } : {}),
			});
		}
		return result;
	}

	async #launchSessionWithMcp(
		operation: "session.create" | "session.fork" | "session.resume",
		input: JsonObject,
		idempotencyKey: string,
		mcpServers: SessionLifecycleMcpServer[],
	): Promise<unknown> {
		try {
			return await (await this.#brokerAdapter()).lifecycle(operation, input, idempotencyKey);
		} catch (error) {
			throw acpMcpLaunchFailure(error, mcpServers);
		}
	}

	#beginDispose(): void {
		if (this.#disposePromise) return;
		this.#disposePromise = this.#dispose();
		// AbortSignal listeners cannot return a promise to their caller. Retain the
		// aggregate cleanup result while attaching a rejection handler so disposal
		// never creates a detached unhandled rejection.
		void this.#disposePromise.catch(() => undefined);
	}

	async #dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		const failures: unknown[] = [];
		for (const id of [...this.#sessions.keys()]) {
			try {
				await this.#teardownSession(id, "connection closed", false);
			} catch (error) {
				failures.push(error);
			}
		}
		this.#attaching.clear();
		this.#resolvingExisting.clear();
		this.#knownSessionCwds.clear();
		this.#ownedSessionIds.clear();
		this.#ephemeralSessionIds.clear();
		this.#unrecoverableSessions.clear();
		this.#reattachingSessions.clear();
		this.#knownSessionMcpServers.clear();
		this.#knownSessionMetadata.clear();
		this.#sessionListCursors.clear();
		this.#retiredPromptCorrelations.clear();
		this.#retiredPromptAcknowledgements.clear();
		this.#terminalMetadataTails.clear();
		this.#finalTextTails.clear();
		this.#failureDiagnosticTails.clear();
		this.#promptPhaseTails.clear();
		this.#pendingDeleteLocators.clear();
		this.#pendingCloseIdempotencyKeys.clear();
		if (this.#lifecycleOperations.size === 0) this.#lifecycleOperations.clear();
		this.#tearingDown.clear();
		if (this.#broker) {
			const broker = this.#broker;
			this.#broker = undefined;
			this.#brokerEndpoint = undefined;
			try {
				await (await broker).adapter.close();
			} catch (error) {
				failures.push(error);
			}
		}
		this.#pendingRouterAdapters.clear();
		this.#pendingRouterFrames.clear();
		try {
			await this.#router.stop();
		} catch (error) {
			failures.push(error);
		}
		if (failures.length > 0) {
			const detail = failures
				.map(failure => (failure instanceof Error ? failure.message : String(failure)))
				.join("; ");
			throw aggregateAcpFailure("terminal_uncertain", `ACP connection cleanup is uncertain: ${detail}`, failures);
		}
		this.#ephemeralSessionIds.clear();
	}
}
