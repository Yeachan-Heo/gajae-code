/**
 * Public prompt-result DTO contract for canonical Q26 `turn.result` with
 * `kind: "prompt"`, plus the legacy `turn.prompt_status` alias and the `clientRef`
 * correlation field on `turn.prompt`.
 *
 * Semantics:
 * - `turn.prompt` remains ordered and non-idempotent. An envelope
 *   `idempotencyKey` is ignored for replay/conflict purposes on ordered
 *   operations (no replay cache, no `idempotency_conflict`).
 * - `clientRef` is a caller-chosen correlation key (trimmed, non-empty,
 *   1..PROMPT_CLIENT_REF_MAX_LENGTH chars; one fresh value per logical prompt)
 *   mapped to the generated commandId/turnId at preflight acceptance so a
 *   caller can reconcile after a lost acknowledgement frame.
 * - The clientRef index is scoped to one live session runtime: identical refs
 *   may coexist in different sessions, lookups never cross sessions, a ref
 *   conflicts only while its record is retained (`client_ref_conflict`), and
 *   after terminal capacity eviction a ref may be admitted again with the
 *   prior outcome unknown — callers MUST NOT reuse a clientRef as a retry
 *   mechanism and MUST treat `unknown` as uncertainty, not proof of
 *   non-execution.
 * - Prompt records survive process restart: an active prompt is finalized from its
 *   durable pending outcome, or as `prompt_failed` when it has none. Only skill
 *   records settle as `process_restart`, and a lookup reports `unknown` only after
 *   retained-record capacity eviction.
 * - Q26 tracks prompts accepted through the SDK control surface (which always
 *   carries a requesting connection); submissions without a delivery owner are
 *   outside the reconciliation contract and hold no reservation.
 * - A terminal outcome settles once: the first terminal transition wins. A late
 *   `agent_failed` (arriving on a different delivery path than the one that
 *   claimed the terminal) may still attach its bounded, sanitized reason to an
 *   already-terminal record that has none, surfaced as `error` on `terminal_ok`.
 *   It never changes status, `terminalAt`, retention order, or the clientRef
 *   index, and the first recorded reason always wins over a later frame.
 */

export const PROMPT_CLIENT_REF_MAX_LENGTH = 128;

/**
 * Minimum host contract required by harness prompt dispatch:
 * - `turn.prompt` accepts `clientRef` and returns `accepted: true` with the host-generated
 *   `commandId` (never assumed equal to `clientRef`) and echoed `clientRef`;
 * - live `agent_start`/`agent_end` frames for the invocation carry that `commandId`; and
 * - `turn.result` with `{ kind: "prompt", clientRef }` reports the durable prompt record so
 *   a replacement harness owner can reconcile after owner loss.
 *
 * Harness dispatch rejects a host that does not advertise this capability before sending.
 */
export const TURN_PROMPT_CORRELATION_CAPABILITY = "turn_prompt_correlation_v1";

export interface TurnPromptImageInput {
	data: string;
	mimeType?: string;
}

/** Public input contract for ordered `turn.prompt`; direct and staged images cannot be mixed. */
export type TurnPromptInput = {
	text: string;
	clientRef?: string;
	/** Exact active SDK turn (`commandId:turnId`) or null to require an idle host. */
	expectedSdkRunToken?: string | null;
} & (
	| { images?: TurnPromptImageInput[]; stagedImages?: never }
	| { images?: never; stagedImages: Array<{ id: string }> }
);

/**
 * Terminal outcome is preserved exactly; active records never age into terminal. An
 * ordinary prompt active at process restart is finalized from its durable pending
 * outcome (or `prompt_failed` when it has none), so it never reports as unknown.
 * A `deadlineRecoveryPending` prompt is the safety exception: its status remains
 * accepted/in-flight and its pending outcome stays private until exact execution
 * settlement is proven.
 */
import type { ProviderDiagnostic } from "@gajae-code/ai/core";
import type { ReceiptState } from "./receipt-state";

export type PromptReconciliationStatus = "accepted" | "in_flight" | "terminal_ok" | "failed";
export type SdkPromptStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
export type SdkPromptFailureCode = "prompt_failed" | "prompt_deadline_exceeded";
/**
 * Stable, safe execution phase of a failed prompt. `submission` means the
 * failure happened before the run started (a genuine submission rejection);
 * `post_start` means the run had already started, so it must never be described
 * as a submission rejection.
 */
export type SdkPromptFailurePhase = "submission" | "post_start";
/**
 * Allowlisted, bounded origin category for a failed prompt. It is derived only
 * from safe classifiers (never raw provider text) and preserves `unknown` when
 * attribution is uncertain instead of guessing.
 */
export type SdkPromptFailureCategory =
	| "provider_transport"
	| "provider_rejected"
	| "agent_runtime"
	| "deadline"
	| "unknown";
/**
 * Whether the failure class says an identical re-submission could still succeed.
 * Derived from `SdkPromptFailureCategory` alone (see `promptFailureRetryability`)
 * so a consumer never has to re-implement the category matrix or parse a message.
 * `unknown` is preserved rather than collapsed into `terminal`: an uncertain
 * attribution is not evidence that the turn is unrecoverable.
 */
export type SdkPromptFailureRetryability = "transient" | "terminal" | "unknown";
export type SdkPromptTerminalOutcome =
	| { kind: "stopped"; reason: SdkPromptStopReason; provenance: "agent" | "client_cancel" }
	| {
			kind: "failed";
			code: SdkPromptFailureCode;
			message: string;
			provenance: "agent_failed" | "deadline";
			/** Execution phase at failure time; never a submission rejection when post_start. */
			phase: SdkPromptFailurePhase;
			/** Bounded failure-origin category; `unknown` when attribution is uncertain. */
			category: SdkPromptFailureCategory;
			/** Bounded safe provider/transport classifier when the provider supplied one. */
			providerCode?: string;
			/** Present as false only when the failure proved the submission was never admitted. */
			admitted?: false;
			/** Authenticated local model_unavailable refusal carried from the live terminal boundary. */
			localRefusal?: true;
			/**
			 * Bounded provider failure family, present only when the provider adapter
			 * classified the failure from its own structured metadata. Purely
			 * additive: `code`, `message`, `phase`, `category` and `providerCode`
			 * are identical with or without it, and a malformed value is dropped
			 * rather than invalidating the outcome.
			 */
			providerDiagnostic?: ProviderDiagnostic;
	  };

/** Exactly one selector per lookup. */
export type TurnPromptStatusSelector = { clientRef: string } | { commandId: string; turnId: string };

interface TurnPromptReconciliationIdentity {
	commandId: string;
	turnId: string;
	clientRef?: string;
	/** Epoch milliseconds of preflight acceptance. */
	acceptedAt: number;
}

export interface TurnPromptReconciliationAccepted extends TurnPromptReconciliationIdentity {
	status: "accepted";
	receiptState: Extract<ReceiptState, "absent">;
}

export interface TurnPromptReconciliationInFlight extends TurnPromptReconciliationIdentity {
	status: "in_flight";
	receiptState: Extract<ReceiptState, "absent">;
	/** Epoch milliseconds of the agent_start transition. */
	startedAt: number;
}

export interface TurnPromptReconciliationTerminalOk extends TurnPromptReconciliationIdentity {
	status: "terminal_ok";
	receiptState: Exclude<ReceiptState, "absent">;
	startedAt?: number;
	/** Epoch milliseconds of the terminal transition. */
	terminalAt: number;
	outcome?: SdkPromptTerminalOutcome;
	/** Present when a late `agent_failed` supplied the only failure reason. */
	error?: { code: string; message: string };
}

export interface TurnPromptReconciliationFailed extends TurnPromptReconciliationIdentity {
	status: "failed";
	receiptState: Exclude<ReceiptState, "absent">;
	startedAt?: number;
	terminalAt: number;
	/** Bounded, sanitized failure detail (code safe-token ≤64, message ≤512). */
	error: { code: string; message: string };
	outcome?: SdkPromptTerminalOutcome;
}

export interface TurnPromptReconciliationUnknown {
	status: "unknown";
	receiptState: Extract<ReceiptState, "unknown">;
}

export type TurnPromptReconciliation =
	| TurnPromptReconciliationAccepted
	| TurnPromptReconciliationInFlight
	| TurnPromptReconciliationTerminalOk
	| TurnPromptReconciliationFailed
	| TurnPromptReconciliationUnknown;

/** Result of a successful `turn.prompt` preflight acknowledgement. */
export interface TurnPromptAcceptedResult {
	commandId: string;
	turnId: string;
	accepted: true;
	clientRef?: string;
}
