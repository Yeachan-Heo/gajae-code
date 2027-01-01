import type { GillDecisionMeta } from "./types";

/** Normalize a Gill decision after completion-time redaction withheld tool output. */
export function withheldGillDecision(previous?: unknown): GillDecisionMeta {
	const record = previous && typeof previous === "object" ? (previous as Partial<GillDecisionMeta>) : undefined;
	const sourceBytes =
		typeof record?.sourceBytes === "number" && Number.isFinite(record.sourceBytes) && record.sourceBytes >= 0
			? record.sourceBytes
			: 0;
	const tokensBefore =
		typeof record?.tokensBefore === "number" && Number.isFinite(record.tokensBefore) && record.tokensBefore >= 0
			? record.tokensBefore
			: 0;
	return {
		version: 1,
		enabled: record?.enabled === true,
		stage: record?.stage === "exhaustive" || record?.stage === "deterministic" ? record.stage : "shaping",
		outcome: "skipped",
		reason: "redaction-failed",
		sourceBytes,
		tokensBefore,
		tokensAfter: tokensBefore,
		...(record?.decisionFallback ? { decisionFallback: record.decisionFallback } : {}),
	};
}
