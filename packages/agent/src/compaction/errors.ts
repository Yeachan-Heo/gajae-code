/**
 * Compaction error types.
 *
 * `CompactionCancelledError` is the canonical signal raised when a compaction
 * is explicitly aborted — operator Esc, extension hook returning `cancel`,
 * programmatic `session.abortCompaction()` call, or any other deliberate
 * abort source. Downstream callers (e.g. `executeCompaction`) discriminate
 * cancellation from other failures via `instanceof CompactionCancelledError`
 * rather than introspecting error messages or `name` fields — the typed
 * sentinel makes classification source-agnostic and refactor-stable.
 */

export class CompactionCancelledError extends Error {
	readonly name = "CompactionCancelledError" as const;

	constructor(message = "Compaction cancelled") {
		super(message);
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
export class SummarizationRefusedError extends Error {
	readonly name = "SummarizationRefusedError" as const;

	constructor(message = "Summarization refused by provider") {
		super(message);
	}
}

/**
 * True when a maintenance summarization response is a provider refusal or
 * provider safety stop rather than an ordinary failure.
 *
 * First-party adapters mint `errorKind: "provider_safety_stop"` for structured
 * refusal signals. The same parse sites also stamp stable labels on
 * `errorMessage` ("Refusal (...)", "Content flagged by safety filters"), which
 * stay recognizable when the mint cannot authenticate the mark. The label
 * match requires the complete label through the end of the message, the same
 * boundaries as the session-layer `isLegacyProviderSafetyStopMessage`, so an
 * incidental message that merely begins with a label prefix
 * ("Content flagged by safety filtersXYZ", "Refusal (unterminated transient
 * transport error") stays an ordinary failure. Scoped to the provider
 * response object, never to arbitrary strings.
 */
export function isSummarizationRefusalResponse(response: { errorKind?: string; errorMessage?: string }): boolean {
	if (response.errorKind === "provider_safety_stop") return true;
	const message = response.errorMessage ?? "";
	return /^(?:refusal(?: \([^()\s\r\n](?:[^()\r\n]*[^()\s\r\n])?\))?(?:: \S(?:[^\r\n]*\S)?)?|content flagged by safety filters)[ \t]*(?![\s\S])/i.test(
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
