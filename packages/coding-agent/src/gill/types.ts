/**
 * Gill tool-output shaping types.
 *
 * Adapted from the Spotlight experiment in can1357/oh-my-pi at commit
 * 0e29f2ba75 (MIT). This local version keeps only the line-ranking shape hook,
 * an HTTP scorer, and the line selection/marker rules for large Bash and search
 * output; it does not copy omp's broader shaping pipeline.
 *
 * Copyright (c) 2025 Mario Zechner, 2025–2026 Can Bölük, and 2026 Stencil Labs, Inc.
 */

/** What the agent is doing at one tool call, sent to the scorer as context. */
export interface GillCallContext {
	/** The user's first real (non-synthetic) message of the session (the task). */
	readonly task: string;
	/** The most recent real user request, which outranks `task` when the task changed. */
	readonly recentTask: string;
	/** The agent's last assistant text before the call. */
	readonly said: string;
	/** The call's intent, when available. */
	readonly intent: string;
	/** Optional model-provided search terms for ranking this call's output lines. */
	readonly searchTerms: string;
	/** Up to three earlier Bash commands, oldest first. */
	readonly commands: readonly string[];
	/** The current command or tool call source text. */
	readonly source: string;
}

/**
 * Ranks the lines of one result for the agent's current call; scores are
 * comparable within one call only and higher means more relevant.
 */
export interface GillScorer {
	/** One score per item in item order, or null when unavailable/failed/timed out. Never throws for those. */
	score(items: readonly string[], context: GillCallContext, signal?: AbortSignal): Promise<readonly number[] | null>;
	/** Redact the complete result source before it is split into scoring items. */
	redactSource?(text: string): string;
	/** True when regex secret masking needs the complete source before column caps split a match. */
	usesRegexRedaction?(): boolean;
	/** Why the most recent score() returned null, when the scorer can distinguish causes. */
	lastSkipReason?(): GillSkipReason | undefined;
	/** Per-call decision-model fallback diagnostics, when this scorer can invoke it. */
	decisionFallbackMeta?(): GillDecisionFallbackMeta | undefined;
}

export type GillSkipReason =
	| "disabled"
	| "too-small"
	| "too-large"
	| "no-match"
	| "all-protected"
	| "no-saving"
	| "artifact-failure"
	| "aborted"
	| "not-eligible"
	| "already-shaped"
	| "column-truncated"
	| "truncated-source"
	| "scorer-error"
	| "redaction-failed"
	| "redaction-layout-change"
	| "candidate-bound"
	| "enumerative-request"
	| "decision-cap"
	| "decision-no-match"
	| "decision-all-relevant"
	| "decision-failed"
	| "bytes-limit"
	| "lines-limit"
	| "invalid-utf8"
	| "conflict-markers"
	| "file-changed-during-read"
	| "preview-disabled"
	| "empty"
	| "records-limit"
	| "decode-mismatch"
	| "not-shorter"
	| "lossy-not-allowed-enumerative"
	| "lossy-empty"
	| "lossy-bytes-limit"
	| "lossy-invalid-utf8"
	| "lossy-lines-limit"
	| "lossy-records-limit"
	| "lossy-not-shorter"
	| "exact-reversible"
	| "lossy-high-variation"
	| "complete-list"
	| "pageable-original"
	| "exact-literal";

export interface GillDecisionFallbackMeta {
	readonly enabled: boolean;
	readonly attempted: boolean;
	readonly outcome?: "selected" | "no-match" | "all-relevant" | "failed" | "capped" | "aborted";
	readonly backend?: "openai" | "typesafe" | "opengateway";
	readonly blocks?: number;
	readonly requests?: number;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly totalTokens?: number;
	readonly cachedInputTokens?: number;
	readonly elapsedMs?: number;
	readonly errorCode?: string;
	readonly budgetChars?: number;
	readonly budgetTokens?: number;
}

/** Local-only Gill preview/exhaustive diagnostics persisted with a tool result. */
export interface GillPreviewMeta {
	readonly kind: "exact" | "lossy";
	readonly inputBytes: number;
	readonly outputBytes: number;
	readonly inputLines: number;
	readonly outputRecords: number;
	readonly collapsedRuns: number;
	readonly notice?: boolean;
	readonly pageableOriginal?: boolean;
}

/** Local-only exhaustive projection diagnostics persisted with a tool result. */
export interface GillExhaustiveMeta {
	readonly matchedLines: number;
	readonly outputBytes: number;
	readonly pageable: boolean;
	readonly pages?: number;
	readonly artifactId?: string;
	readonly completeInOutput: boolean;
	/** First original physical source line shown for a pageable projection. */
	readonly shownStartLine?: number;
	/** Last original physical source line shown for a pageable projection. */
	readonly shownEndLine?: number;
}

/** Local-only Gill decision metadata persisted with a tool result (never model-visible). */
export interface GillDecisionMeta {
	readonly version: 1;
	readonly enabled: boolean;
	readonly outcome: "shaped" | "skipped" | "previewed" | "projected" | "deduplicated" | "computed";
	/** Local pipeline stage that produced this record. */
	readonly stage?:
		| "shaping"
		| "preview"
		| "lossy-preview"
		| "exhaustive"
		| "decision"
		| "disabled"
		| "first-request"
		| "deterministic";
	readonly reason?: GillSkipReason;
	readonly sourceBytes: number;
	readonly triggerBytes?: number;
	/** Estimated tokens of today's model-visible output before this stage. */
	readonly tokensBefore?: number;
	/** Estimated tokens of the model-visible output after this stage. */
	readonly tokensAfter?: number;
	readonly candidateLines?: number;
	readonly protectedLines?: number;
	/** Effective scorer selected for this call, recorded locally as run-proof metadata. */
	readonly scorer?: "bm25" | "http";
	/** Whether a Gill HTTP endpoint URL was configured for this call. */
	readonly urlConfigured?: boolean;
	readonly decisionFallback?: GillDecisionFallbackMeta;
	readonly preview?: GillPreviewMeta;
	readonly exhaustive?: GillExhaustiveMeta;
	readonly artifactId?: string;
}

/** Per-result shaping statistics persisted with the tool result metadata. */
export interface GillShapingMeta {
	readonly kind: "gill";
	readonly artifactId: string;
	/** Tokens of today's model-visible output for the same call before shaping. */
	readonly tokensBefore: number;
	/** Tokens of the final model-visible output after shaping (including any retained notices). */
	readonly tokensAfter: number;
	/** Tokens of the full captured input before baseline truncation, recorded separately for diagnostics. */
	readonly capturedTokensBefore: number;
	readonly totalLines: number;
	readonly keptLines: number;
	readonly omittedRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

/** An omitted-line gap marker naming the exact omitted range and the full artifact. */
export interface GillOmittedRange {
	readonly start: number;
	readonly end: number;
}
