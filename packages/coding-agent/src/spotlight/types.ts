/**
 * Spotlight tool-output shaping types.
 *
 * Adapted from the Spotlight experiment in can1357/oh-my-pi at commit
 * 0e29f2ba75 (MIT). This local version keeps only the line-ranking shape hook,
 * an HTTP scorer, and the line selection/marker rules for large Bash and search
 * output; it does not copy omp's broader shaping pipeline.
 *
 * Copyright (c) 2025 Mario Zechner, 2025–2026 Can Bölük, and 2026 Stencil Labs, Inc.
 */

/** What the agent is doing at one tool call, sent to the scorer as context. */
export interface SpotlightCallContext {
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
export interface SpotlightScorer {
	/** One score per item in item order, or null when unavailable/failed/timed out. Never throws for those. */
	score(
		items: readonly string[],
		context: SpotlightCallContext,
		signal?: AbortSignal,
	): Promise<readonly number[] | null>;
	/** Redact the complete result source before it is split into scoring items. */
	redactSource?(text: string): string;
	/** True when regex secret masking needs the complete source before column caps split a match. */
	usesRegexRedaction?(): boolean;
}

/** Per-result shaping statistics persisted with the tool result metadata. */
export interface SpotlightShapingMeta {
	readonly kind: "spotlight";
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
export interface SpotlightOmittedRange {
	readonly start: number;
	readonly end: number;
}
