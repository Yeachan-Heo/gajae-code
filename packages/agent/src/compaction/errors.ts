/**
 * Compaction error types.
 *
 * `CompactionCancelledError` is the canonical signal raised when a compaction
 * is explicitly aborted — operator Esc, extension hook returning `cancel`,
 * programmatic `session.abortCompaction()` call, or any other deliberate
 * abort source. Downstream callers (e.g. `executeCompaction`) discriminate
 * cancellation from other failures via `instanceof CompactionCancelledError`
 * rather than introspecting error messages or `name` fields — the typed
 * sentinel makes classification refactor-stable. The source distinguishes a
 * maintenance-only hook veto from an interruption that also cancels user work.
 */

import { isProviderSafetyStopAuthenticated } from "@gajae-code/ai/agent-runtime";
import { type AssistantMessage, type ProviderDiagnostic, sanitizeProviderDiagnostic } from "@gajae-code/ai/core";
import {
	isLocalDispatchRefusalMessage,
	localDispatchRefusalErrorFromMessage,
	markLocalDispatchRefusalError,
} from "@gajae-code/ai/utils/provider-dispatch";
import { isLocalModelRefusal, MODEL_UNAVAILABLE_CODE, markLocalModelRefusal } from "@gajae-code/utils";

// Dispatch provenance alone does not authenticate a provider-supplied model code.
function dispatchErrorCode(response: Pick<AssistantMessage, "errorCode">): string | undefined {
	const code = response.errorCode;
	return code === MODEL_UNAVAILABLE_CODE && !isLocalModelRefusal(response) ? undefined : code;
}

export function throwIfLocalDispatchRefusal(response: AssistantMessage): void {
	if (!isLocalDispatchRefusalMessage(response)) return;
	const error = localDispatchRefusalErrorFromMessage({
		errorMessage: response.errorMessage,
		errorCode: dispatchErrorCode(response),
	});
	if (error.code === MODEL_UNAVAILABLE_CODE) markLocalModelRefusal(error);
	throw error;
}

export class CompactionCancelledError extends Error {
	readonly name = "CompactionCancelledError" as const;

	constructor(
		message = "Compaction cancelled",
		readonly source: "signal" | "hook" = "signal",
	) {
		super(message);
	}
}

/**
 * A summarization request that the provider answered with an error.
 *
 * The message keeps the legacy `<stage> failed: <provider text>` form for
 * display and message-based classifiers. The structured provider facts ride
 * alongside it, so a consumer that must not read free-form provider text (for
 * example a persisted log) can still record the HTTP status and the closed
 * failure family.
 */
export class SummarizationProviderError extends Error {
	readonly name: string = "SummarizationProviderError";
	/** Provider HTTP status, when the provider reported one. */
	readonly errorStatus: number | undefined;
	/** Revalidated closed-vocabulary provider diagnostic, when the adapter minted one. */
	readonly providerDiagnostic: ProviderDiagnostic | undefined;
	/** Local dispatch refusal provenance, when the rollout never reached the provider. */
	readonly errorKind: AssistantMessage["errorKind"];
	/** Closed local error code carried with a dispatch refusal. */
	readonly errorCode: string | undefined;
	/** SDK control code, only for an authenticated local model refusal. */
	readonly code?: typeof MODEL_UNAVAILABLE_CODE;

	constructor(
		stage: string,
		response: Pick<
			AssistantMessage,
			"errorMessage" | "errorStatus" | "providerDiagnostic" | "errorKind" | "errorCode"
		>,
	) {
		super(`${stage} failed: ${response.errorMessage || "Unknown error"}`);
		this.errorStatus =
			typeof response.errorStatus === "number" && Number.isInteger(response.errorStatus)
				? response.errorStatus
				: undefined;
		this.providerDiagnostic = sanitizeProviderDiagnostic(response.providerDiagnostic);
		const localDispatchRefusal = isLocalDispatchRefusalMessage(response);
		this.errorKind = localDispatchRefusal ? response.errorKind : undefined;
		this.errorCode = localDispatchRefusal ? dispatchErrorCode(response) : undefined;
		if (localDispatchRefusal) {
			markLocalDispatchRefusalError(this);
			if (this.errorCode === MODEL_UNAVAILABLE_CODE) {
				this.code = MODEL_UNAVAILABLE_CODE;
				markLocalModelRefusal(this);
			}
		}
	}
}

/**
 * Raised when the provider refuses the summarization call itself instead of
 * producing a summary: an Anthropic refusal stop ("Refusal (...)" /
 * stop_reason "refusal"), a safety-flagged stop, or any provider safety stop
 * minted by an adapter.
 *
 * The refusal is deterministic for the submitted history, so retrying the
 * same model cannot succeed and only re-bills the context. Downstream callers
 * (e.g. the compaction fallback-model chain in the session layer) catch this
 * typed sentinel via `instanceof` and move to the next candidate model rather
 * than failing the turn (issue #8204).
 */
export class SummarizationRefusedError extends SummarizationProviderError {
	override readonly name = "SummarizationRefusedError";
}

/**
 * True when a maintenance summarization response is a provider refusal or
 * provider safety stop rather than an ordinary failure.
 *
 * Both `errorKind` and the legacy `errorMessage` labels are data a custom
 * stream provider can fabricate, and the one-shot compaction path has no
 * agent-loop provenance sanitizer before classifying the response. Only a
 * response carrying the first-party adapter's authenticated safety-stop mark
 * may grant refusal authority; unauthenticated custom-provider labels remain
 * ordinary failures. The label match still requires the complete label through
 * the end of the message, the same boundaries as the session-layer
 * `isLegacyProviderSafetyStopMessage`, so an incidental message that merely
 * begins with a label prefix ("Content flagged by safety filtersXYZ",
 * "Refusal (unterminated transient transport error") stays an ordinary
 * failure. Scoped to the provider response object, never to arbitrary strings.
 */
export function isSummarizationRefusalResponse(response: { errorKind?: string; errorMessage?: string }): boolean {
	if (!isProviderSafetyStopAuthenticated(response)) return false;
	if (response.errorKind === "provider_safety_stop") return true;
	const message = response.errorMessage ?? "";
	return /^(?:refusal(?: \([^()\s\r\n](?:[^()\r\n]*[^()\s\r\n])?\))?(?:: \S(?:[^\r\n]*\S)?)?|content flagged by safety filters|provider finish_reason: content_filter)[ \t]*(?![\s\S])/i.test(
		message,
	);
}

/**
 * Outcome of a compaction attempt, surfaced by `CommandController.executeCompaction`
 * so callers (e.g. the plan-mode approval flow) can distinguish a deliberate abort
 * from an unrelated failure.
 *
 *   "ok"        — compaction completed; transcript was summarized.
 *   "cancelled" — `CompactionCancelledError` was raised. Operator Esc, extension
 *                 hook, programmatic abort — all source-agnostic.
 *   "failed"    — any other rejection from `session.compact()`.
 */
export type CompactionOutcome = "ok" | "cancelled" | "failed";
