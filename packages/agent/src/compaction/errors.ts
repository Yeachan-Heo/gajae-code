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

import { type AssistantMessage, type ProviderDiagnostic, sanitizeProviderDiagnostic } from "@gajae-code/ai";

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
	readonly name = "SummarizationProviderError" as const;
	/** Provider HTTP status, when the provider reported one. */
	readonly errorStatus: number | undefined;
	/** Revalidated closed-vocabulary provider diagnostic, when the adapter minted one. */
	readonly providerDiagnostic: ProviderDiagnostic | undefined;

	constructor(stage: string, response: Pick<AssistantMessage, "errorMessage" | "errorStatus" | "providerDiagnostic">) {
		super(`${stage} failed: ${response.errorMessage || "Unknown error"}`);
		this.errorStatus =
			typeof response.errorStatus === "number" && Number.isInteger(response.errorStatus)
				? response.errorStatus
				: undefined;
		this.providerDiagnostic = sanitizeProviderDiagnostic(response.providerDiagnostic);
	}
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
