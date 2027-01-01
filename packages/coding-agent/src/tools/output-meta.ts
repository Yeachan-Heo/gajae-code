/**
 * Structured metadata for tool outputs.
 *
 * Tools populate details.meta using the fluent OutputMetaBuilder.
 * The tool wrapper automatically formats and appends notices at message boundary.
 */
import type {
	AgentTool,
	AgentToolContext,
	AgentToolExecFn,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@gajae-code/agent-core";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import { sanitizeText } from "@gajae-code/utils";
import { getDefault, type Settings } from "../config/settings";
import {
	createGillScorerDetailed,
	createOutboundRedactionPlan,
	createOutboundRedactor,
	GILL_SEARCH_TOOLS,
	GILL_SEARCH_TRIGGER_BYTES,
	gillConfigProof,
	gillTriggerBytes,
	isJsonProtocolText,
	mergeOutboundSecretSnapshots,
	type OutboundSecretSnapshot,
	resolveGillConfig,
	resolveGillDecisionConfig,
} from "../gill/config";
import { buildGillCallContext } from "../gill/context";
import { buildExhaustiveProjection, GILL_EXHAUSTIVE_MAX_INLINE_BYTES } from "../gill/exhaustive";
import { isExhaustiveRequest } from "../gill/intent";
import { shapeGillResultDetailed } from "../gill/shape";
import type { GillDecisionMeta, GillShapingMeta, GillSkipReason } from "../gill/types";
import { withheldGillDecision } from "../gill/withheld";
import { formatGroupedDiagnosticMessages } from "../lsp/utils";
import type { Theme } from "../modes/theme/theme";
import { takeDiscoveryDeliveryCheck } from "../session/internal/artifact-discovery-grants";
import { maskExcerptSecrets } from "../session/internal/mask-excerpt-secrets";
import {
	type SessionArtifactCapability,
	type SessionArtifactPublication,
	type SessionEntry,
	sessionArtifactCapability,
} from "../session/session-manager";
import {
	activeOutputRedactionFailed,
	activeOutputSecretSnapshot,
	awaitBoundedArtifactOperation,
	DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS,
	DEFAULT_ARTIFACT_MAX_BYTES,
	formatMiddleElisionMarker,
	type OutputSummary,
	type ReadWindow,
	runWithOutputRedaction,
	type TruncationResult,
	truncateHeadBytes,
	truncateMiddle,
	truncateTail,
} from "../session/streaming-output";

import { formatBytes, wrapBrackets } from "./render-utils";
import { renderError, ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

/**
 * Truncation metadata for the output notice.
 */
export interface TruncationMeta {
	direction: "head" | "tail" | "middle";
	/** Rendered excerpts include tool notices and cannot be mapped to original line numbers. */
	rangeBase?: "file" | "window" | "rendered";
	noticeOwner?: "body";
	/** Multi-range result whose per-block disclosures are already rendered in the body. */
	multiRange?: boolean;
	truncatedBy: "lines" | "bytes" | "middle";
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	maxBytes?: number;
	/** Line range shown (1-indexed, inclusive). Omitted for middle elision. */
	shownRange?: { start: number; end: number };
	/** Head/tail line ranges shown when direction === "middle". */
	headRange?: { start: number; end: number };
	tailRange?: { start: number; end: number };
	/** Partial source-line preview retained by a directional window. */
	partialLine?: { line: number; bytes: number; sourceBytes: number };
	/** Bytes elided from the middle. */
	elidedBytes?: number;
	/** Lines elided from the middle. */
	elidedLines?: number;
	/** Artifact ID when output was persisted; completeness is tracked separately below. */
	artifactId?: string;
	/** Bytes omitted from an artifact after its hard storage cap was reached. */
	artifactTruncatedBytes?: number;
	/** Bounded diagnostic when artifact writer creation, write, or finalization failed. */
	artifactFailureDiagnostic?: string;
	/** A second cut retained the reference but still needs its own range notice. */
	artifactReferenceOwner?: "body";
	/** Failure notice is already rendered in the tool body; omit duplicate notice text. */
	artifactFailureNoticeOwner?: "body";
	/** Exact generated failure notice rendered in the body, used to preserve it without scanning output. */
	artifactFailureNoticeText?: string;
	/** Next offset for pagination (head truncation only) */
	nextOffset?: number;
}

/**
 * Source resolution info for the output.
 */
export type SourceMeta =
	| { type: "path"; value: string }
	| { type: "url"; value: string }
	| { type: "internal"; value: string };

/**
 * LSP diagnostic info (for edit/write tools).
 */
export interface DiagnosticMeta {
	summary: string;
	messages: string[];
}

/**
 * Limit-specific notices.
 */
export interface LimitsMeta {
	matchLimit?: { reached: number; suggestion: number };
	resultLimit?: { reached: number; suggestion: number };
	headLimit?: { reached: number; suggestion: number };
	columnTruncated?: { maxColumn: number };
}

/**
 * Structured metadata for tool outputs.
 */
/**
 * Versioned handle for an exact persisted tool-output artifact. `complete` is
 * intentionally literal: incomplete/capped artifacts MUST NOT be represented
 * by this handle, so callers cannot accidentally claim rehydration support.
 */
export interface EvictedToolOutputHandle {
	v: 1;
	artifactId: string;
	uri: `artifact://${string}`;
	encoding: "utf-8";
	bytes: number;
	sha256: string;
	complete: true;
}

export interface OutputMeta {
	truncation?: TruncationMeta;
	/** Present when Gill rank-based shaping produced this result. */
	shaping?: GillShapingMeta;
	/** Local-only Gill shaped/skipped decision metadata (never model-visible). */
	gill?: GillDecisionMeta;
	source?: SourceMeta;
	diagnostics?: DiagnosticMeta;
	limits?: LimitsMeta;
	eviction?: EvictedToolOutputHandle;
	/**
	 * Which settings budget this output's inline excerpt when the result wrapper
	 * spills or caps it. Bash stamps `"bash"` on every result it builds, so tools
	 * that return a Bash result under their own name (`recipe`) inherit the Bash
	 * budgets; absent means the shared `tools.artifact*Bytes` budgets.
	 */
	retention?: "bash";
	/** Tail budget this call requested; replaces the settings budgets for its excerpt. */
	retentionBytes?: number;
	/** Fail-closed marker when outbound secret masking withheld this result. */
	redactionFailed?: boolean;
	/** Exact rendered notice when a capped failure payload clipped or dropped the formatted metadata notice. */
	noticeOverride?: string;
}

// =============================================================================
// OutputMetaBuilder - Fluent API for building OutputMeta
// =============================================================================

export interface TruncationOptions {
	direction: "head" | "tail" | "middle";
	startLine?: number;
	totalFileLines?: number;
	artifactId?: string;
	maxBytes?: number;
	noticeOwner?: "body";
}

export interface TruncationSummaryOptions {
	direction: "head" | "tail" | "middle";
	startLine?: number;
	totalFileLines?: number;
	noticeOwner?: "body";
	artifactFailureNoticeOwner?: "body";
	artifactFailureNoticeText?: string;
	/** Override the source line range shown by a body-owned projection; null omits it. */
	shownRange?: { start: number; end: number } | null;
	/** Override pagination offset; null omits it. */
	nextOffset?: number | null;
	/** Override the automatic truncation classification. */
	truncatedBy?: "lines" | "bytes" | "middle";
}

/** One shared truncation-options mapping for pageable exhaustive Bash results. */
export interface ExhaustivePageableTruncationOptions {
	direction: "head";
	noticeOwner: "body";
	truncatedBy: "lines";
	shownRange: { start: number; end: number } | null;
	nextOffset: number | null;
}

export function exhaustivePageableTruncationOptions(
	gill: GillDecisionMeta | undefined,
	totalLines: number,
): ExhaustivePageableTruncationOptions | undefined {
	if (gill?.stage !== "exhaustive" || gill.exhaustive?.pageable !== true) return undefined;
	const start = gill.exhaustive.shownStartLine;
	const end = gill.exhaustive.shownEndLine;
	const shownRange = start === undefined || end === undefined ? null : { start, end };
	return {
		direction: "head",
		noticeOwner: "body",
		truncatedBy: "lines",
		shownRange,
		nextOffset: shownRange !== null && shownRange.end < totalLines ? shownRange.end + 1 : null,
	};
}

export interface TruncationTextOptions {
	direction: "head" | "tail" | "middle";
	totalLines?: number;
	totalBytes?: number;
	maxBytes?: number;
	artifactId?: string;
	noticeOwner?: "body";
}

/**
 * Fluent builder for OutputMeta.
 *
 * @example
 * ```ts
 * details.meta = outputMeta()
 *   .truncation(truncation, { direction: "head" })
 *   .matchLimit(limitReached ? effectiveLimit : 0)
 *   .columnTruncated(linesTruncated ? DEFAULT_MAX_COLUMN : 0)
 *   .get();
 * ```
 */
export class OutputMetaBuilder {
	#meta: OutputMeta = {};

	/** Record Gill shaping metadata and per-result token savings. */
	shaping(meta: GillShapingMeta): this {
		this.#meta.shaping = meta;
		return this;
	}

	/** Record local-only Gill shaped/skipped decision metadata. */
	gillDecision(meta: GillDecisionMeta): this {
		this.#meta.gill = meta;
		return this;
	}

	/** Record prebuilt truncation metadata (for example, derived from Gill shaping). */
	truncationMeta(meta: TruncationMeta): this {
		this.#meta.truncation = meta;
		return this;
	}

	/** Add truncation info from TruncationResult. No-op if not truncated. */
	truncation(result: TruncationResult, options: TruncationOptions): this {
		if (!result.truncated) return this;

		const { direction, startLine = 1, totalFileLines, artifactId, noticeOwner, maxBytes } = options;
		const outputLines = result.outputLines ?? result.totalLines;
		const outputBytes = result.outputBytes ?? result.totalBytes;
		const isMiddle = direction === "middle" || result.truncatedBy === "middle";
		const truncatedBy: "lines" | "bytes" | "middle" = isMiddle
			? "middle"
			: result.truncatedBy === "lines"
				? "lines"
				: "bytes";

		const effectiveTotalLines = totalFileLines ?? result.totalLines;
		const owner = noticeOwner !== undefined ? { noticeOwner } : {};

		if (isMiddle) {
			const elidedLines = result.elidedLines ?? Math.max(0, effectiveTotalLines - outputLines);
			const elidedBytes = result.elidedBytes ?? Math.max(0, result.totalBytes - outputBytes);
			// Reconstruct head/tail line ranges. The kept output spans the first
			// `headLines` lines and the last `tailLines` lines of the source; lines
			// in the middle (count == elidedLines) are dropped.
			const keptLines = Math.max(0, outputLines - 1); // -1 for marker line
			const headLines = Math.ceil(keptLines / 2);
			const tailLines = keptLines - headLines;
			this.#meta.truncation = {
				direction: "middle",
				truncatedBy: "middle",
				...owner,
				totalLines: effectiveTotalLines,
				totalBytes: result.totalBytes,
				outputLines,
				outputBytes,
				...(maxBytes !== undefined ? { maxBytes } : {}),
				headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
				tailRange:
					tailLines > 0 ? { start: effectiveTotalLines - tailLines + 1, end: effectiveTotalLines } : undefined,
				elidedLines,
				elidedBytes,
				artifactId,
			};
			return this;
		}

		let shownStart: number;
		let shownEnd: number;

		if (direction === "tail") {
			shownStart = result.totalLines - outputLines + 1;
			shownEnd = result.totalLines;
		} else {
			shownStart = startLine;
			shownEnd = startLine + outputLines - 1;
		}

		this.#meta.truncation = {
			direction,
			truncatedBy,
			...owner,
			totalLines: effectiveTotalLines,
			totalBytes: result.totalBytes,
			outputLines,
			outputBytes,
			...(maxBytes !== undefined ? { maxBytes } : {}),
			shownRange: { start: shownStart, end: shownEnd },
			artifactId,
			nextOffset: direction === "head" ? shownEnd + 1 : undefined,
		};

		return this;
	}

	/** Add metadata from the actual head/tail windows retained by middle truncation. */
	truncationWindows(
		windows: ReadWindow,
		options: {
			artifactId?: string;
			noticeOwner?: "body";
			maxBytes?: number;
			rangeBase?: "file" | "window";
		} = {},
	): this {
		if (windows.kind === "full") return this;

		const { artifactId, noticeOwner, rangeBase } = options;
		const maxBytes = options.maxBytes ?? (windows as ReadWindow & { maxBytes?: number }).maxBytes;
		const outputLinesOverride = (windows as ReadWindow & { outputLinesOverride?: number }).outputLinesOverride;
		const outputBytesOverride = (windows as ReadWindow & { outputBytesOverride?: number }).outputBytesOverride;
		const owner = noticeOwner !== undefined ? { noticeOwner } : {};
		const rangeBaseMeta = rangeBase !== undefined ? { rangeBase } : {};
		const hiddenReason = (windows as ReadWindow & { truncatedBy?: "lines" | "bytes" | "middle" }).truncatedBy;
		const fallbackTruncatedBy: "lines" | "bytes" = hiddenReason === "bytes" ? "bytes" : "lines";
		const partialTail = windows.tail?.kind === "partial-line" ? windows.tail : undefined;
		if (partialTail) {
			const headBytes = windows.head?.bytes ?? 0;
			const separatorBytes = windows.head ? 1 : 0;
			const markerBytes =
				windows.elidedLines > 0
					? Buffer.byteLength(formatMiddleElisionMarker(windows.elidedLines, windows.elidedBytes), "utf-8") + 1
					: 0;
			this.#meta.truncation = {
				direction: windows.kind === "tail-only" ? "tail" : "middle",
				truncatedBy: "bytes",
				...owner,
				...rangeBaseMeta,
				totalLines: windows.totalLines,
				totalBytes: windows.totalBytes,
				outputLines:
					outputLinesOverride ??
					(windows.head
						? windows.head.lines + partialTail.lines + (windows.elidedLines > 0 ? 1 : 0)
						: partialTail.lines),
				outputBytes: outputBytesOverride ?? headBytes + partialTail.bytes + separatorBytes + markerBytes,
				...(maxBytes !== undefined ? { maxBytes } : {}),
				partialLine: {
					line: partialTail.origin.startLine,
					bytes: partialTail.bytes,
					sourceBytes: partialTail.sourceLineBytes,
				},
				artifactId,
			};
			return this;
		}

		if (windows.kind === "head-only" && windows.head) {
			const { head } = windows;
			this.#meta.truncation = {
				direction: "head",
				truncatedBy: fallbackTruncatedBy,
				...owner,
				...rangeBaseMeta,
				totalLines: windows.totalLines,
				totalBytes: windows.totalBytes,
				outputLines: outputLinesOverride ?? head.lines,
				outputBytes: outputBytesOverride ?? head.bytes,
				...(maxBytes !== undefined ? { maxBytes } : {}),
				shownRange: { start: head.origin.startLine, end: head.origin.endLine },
				artifactId,
				nextOffset: head.origin.endLine + 1,
			};
			return this;
		}

		if (windows.kind === "tail-only" && windows.tail) {
			const { tail } = windows;
			this.#meta.truncation = {
				direction: "tail",
				truncatedBy: fallbackTruncatedBy,
				...owner,
				...rangeBaseMeta,
				totalLines: windows.totalLines,
				totalBytes: windows.totalBytes,
				outputLines: outputLinesOverride ?? tail.lines,
				outputBytes: outputBytesOverride ?? tail.bytes,
				...(maxBytes !== undefined ? { maxBytes } : {}),
				shownRange: { start: tail.origin.startLine, end: tail.origin.endLine },
				artifactId,
			};
			return this;
		}

		const { head, tail } = windows;
		if (!head || !tail) return this;
		const marker = formatMiddleElisionMarker(windows.elidedLines, windows.elidedBytes);
		this.#meta.truncation = {
			direction: "middle",
			truncatedBy: "middle",
			...owner,
			...rangeBaseMeta,
			totalLines: windows.totalLines,
			totalBytes: windows.totalBytes,
			outputLines: head.lines + tail.lines + 1,
			outputBytes: head.bytes + tail.bytes + Buffer.byteLength(marker, "utf-8") + 2,
			...(maxBytes !== undefined ? { maxBytes } : {}),
			headRange: { start: head.origin.startLine, end: head.origin.endLine },
			tailRange: { start: tail.origin.startLine, end: tail.origin.endLine },
			elidedLines: windows.elidedLines,
			elidedBytes: windows.elidedBytes,
			artifactId,
		};
		return this;
	}

	/** Add truncation info from OutputSummary. No-op if not truncated or artifact evidence is absent. */
	truncationFromSummary(summary: OutputSummary, options: TruncationSummaryOptions): this {
		const artifactFailureDiagnostic = summary.artifactFailureDiagnostic;
		const artifactTruncatedBytes =
			summary.artifactTruncatedBytes != null && summary.artifactTruncatedBytes > 0
				? summary.artifactTruncatedBytes
				: undefined;
		const hasArtifactEvidence =
			summary.artifactId !== undefined ||
			artifactFailureDiagnostic !== undefined ||
			artifactTruncatedBytes !== undefined;
		if (!summary.truncated && !hasArtifactEvidence) return this;

		const {
			direction,
			startLine = 1,
			totalFileLines,
			noticeOwner,
			artifactFailureNoticeOwner,
			artifactFailureNoticeText,
		} = options;
		const totalLines = totalFileLines ?? summary.totalLines;
		// Only producers that actually rendered the generated notice may claim body ownership.
		const bodyOwnsFailure = artifactFailureDiagnostic !== undefined && artifactFailureNoticeOwner === "body";
		const failureOwner = bodyOwnsFailure
			? {
					artifactFailureNoticeOwner: "body" as const,
					...(artifactFailureNoticeText !== undefined ? { artifactFailureNoticeText } : {}),
				}
			: {};
		const bodyHasArtifact =
			summary.artifactId !== undefined && summary.output.includes(`artifact://${summary.artifactId}`);
		const bodyOwnsArtifact =
			bodyHasArtifact &&
			(artifactTruncatedBytes === undefined ||
				(summary.artifactId !== undefined &&
					summary.output.includes(formatArtifactReference(summary.artifactId, artifactTruncatedBytes))));
		const renderedRedaction = summary.viewFiltered === true && bodyOwnsArtifact;
		const owner =
			noticeOwner === "body" || (!renderedRedaction && bodyOwnsArtifact) || (!summary.truncated && bodyOwnsFailure)
				? { noticeOwner: "body" as const }
				: {};
		const renderedArtifactOwner = renderedRedaction ? { artifactReferenceOwner: "body" as const } : {};

		// Middle elision: the sink retained head + tail with an elision marker.
		if (summary.elidedBytes != null && summary.elidedBytes > 0) {
			const elidedLines = summary.elidedLines ?? Math.max(0, totalLines - summary.outputLines);
			const keptLines = Math.max(0, summary.outputLines - 1); // -1 for marker line
			const headLines = Math.ceil(keptLines / 2);
			const tailLines = keptLines - headLines;
			this.#meta.truncation = {
				direction: "middle",
				truncatedBy: "middle",
				...owner,
				totalLines,
				totalBytes: summary.totalBytes,
				outputLines: summary.outputLines,
				outputBytes: summary.outputBytes,
				headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
				tailRange: tailLines > 0 ? { start: totalLines - tailLines + 1, end: totalLines } : undefined,
				elidedBytes: summary.elidedBytes,
				elidedLines,
				artifactId: summary.artifactId,
				artifactTruncatedBytes,
				artifactFailureDiagnostic,
				...failureOwner,
				...renderedArtifactOwner,
			};
			return this;
		}

		const truncatedBy: "lines" | "bytes" =
			options.truncatedBy === "lines" || options.truncatedBy === "bytes"
				? options.truncatedBy
				: summary.viewCutByLines
					? "lines"
					: summary.outputBytes < summary.totalBytes
						? "bytes"
						: summary.outputLines < summary.totalLines
							? "lines"
							: "bytes";

		let shownStart: number;
		let shownEnd: number;

		if (direction === "tail") {
			shownStart = totalLines - summary.outputLines + 1;
			shownEnd = totalLines;
		} else {
			shownStart = startLine;
			shownEnd = startLine + summary.outputLines - 1;
		}
		const resolvedShownRange =
			options.shownRange === null ? undefined : (options.shownRange ?? { start: shownStart, end: shownEnd });
		const resolvedNextOffset =
			direction !== "head"
				? undefined
				: options.nextOffset === null
					? undefined
					: (options.nextOffset ?? (resolvedShownRange ? resolvedShownRange.end + 1 : undefined));

		this.#meta.truncation = {
			direction,
			truncatedBy,
			...owner,
			// Filtered lines are not contiguous, so a source line range would be false.
			...(summary.viewFiltered ? { rangeBase: "rendered" as const } : {}),
			totalLines,
			totalBytes: summary.totalBytes,
			outputLines: summary.outputLines,
			outputBytes: summary.outputBytes,
			...(summary.viewFiltered ? {} : resolvedShownRange === undefined ? {} : { shownRange: resolvedShownRange }),
			artifactId: summary.artifactId,
			artifactTruncatedBytes,
			artifactFailureDiagnostic,
			...failureOwner,
			...renderedArtifactOwner,
			...(resolvedNextOffset === undefined ? {} : { nextOffset: resolvedNextOffset }),
		};

		return this;
	}

	/** Add truncation info from truncated output text. No-op if truncation not detected. */
	truncationFromText(text: string, options: TruncationTextOptions): this {
		const outputLines = text.length > 0 ? text.split("\n").length : 0;
		const outputBytes = Buffer.byteLength(text, "utf-8");
		const totalLines = options.totalLines ?? outputLines;
		const totalBytes = options.totalBytes ?? outputBytes;

		const truncated = totalLines > outputLines || totalBytes > outputBytes || false;
		if (!truncated) return this;

		const truncatedBy: "lines" | "bytes" =
			options.maxBytes && outputBytes >= options.maxBytes
				? "bytes"
				: totalBytes > outputBytes
					? "bytes"
					: totalLines > outputLines
						? "lines"
						: "bytes";

		let shownStart: number;
		let shownEnd: number;

		if (options.direction === "tail") {
			shownStart = totalLines - outputLines + 1;
			shownEnd = totalLines;
		} else {
			shownStart = 1;
			shownEnd = outputLines;
		}

		this.#meta.truncation = {
			direction: options.direction,
			truncatedBy,
			...(options.noticeOwner !== undefined ? { noticeOwner: options.noticeOwner } : {}),
			totalLines,
			totalBytes,
			outputLines,
			outputBytes,
			maxBytes: options.maxBytes,
			artifactId: options.artifactId,
			shownRange: { start: shownStart, end: shownEnd },
			nextOffset: options.direction === "head" ? shownEnd + 1 : undefined,
		};

		return this;
	}

	/** Add match limit notice. No-op if reached <= 0. */
	matchLimit(reached: number, suggestion = reached * 2): this {
		if (reached <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, matchLimit: { reached, suggestion } };
		return this;
	}

	/** Add limit notices in one call. */
	limits(limits: { matchLimit?: number; resultLimit?: number; headLimit?: number; columnMax?: number }): this {
		if (limits.matchLimit !== undefined) {
			this.matchLimit(limits.matchLimit);
		}
		if (limits.resultLimit !== undefined) {
			this.resultLimit(limits.resultLimit);
		}
		if (limits.headLimit !== undefined) {
			this.headLimit(limits.headLimit);
		}
		if (limits.columnMax !== undefined) {
			this.columnTruncated(limits.columnMax);
		}
		return this;
	}

	/** Add result limit notice. No-op if reached <= 0. */
	resultLimit(reached: number, suggestion = reached * 2): this {
		if (reached <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, resultLimit: { reached, suggestion } };
		return this;
	}

	/** Add limit notice for head truncation. No-op if reached <= 0. */
	headLimit(reached: number, suggestion = reached * 2): this {
		if (reached <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, headLimit: { reached, suggestion } };
		return this;
	}

	/** Add column truncation notice. No-op if maxColumn <= 0. */
	columnTruncated(maxColumn: number): this {
		if (maxColumn <= 0) return this;
		this.#meta.limits = { ...this.#meta.limits, columnTruncated: { maxColumn } };
		return this;
	}

	/** Add source path info. */
	sourcePath(value: string): this {
		this.#meta.source = { type: "path", value };
		return this;
	}

	/** Add source URL info. */
	sourceUrl(value: string): this {
		this.#meta.source = { type: "url", value };
		return this;
	}

	/** Add internal URL source info (skill://, agent://, artifact://). */
	sourceInternal(value: string): this {
		this.#meta.source = { type: "internal", value };
		return this;
	}

	/** Add LSP diagnostics. No-op if no messages. */
	diagnostics(summary: string, messages: string[]): this {
		if (messages.length === 0) return this;
		this.#meta.diagnostics = { summary, messages };
		return this;
	}

	/** Declare which settings budget this output's inline excerpt. */
	retention(policy: "bash", bytes?: number): this {
		this.#meta.retention = policy;
		if (bytes !== undefined) this.#meta.retentionBytes = bytes;
		return this;
	}

	/** Get the built OutputMeta, or undefined if empty. */
	get(): OutputMeta | undefined {
		return Object.keys(this.#meta).length > 0 ? this.#meta : undefined;
	}
}

/** Create a new OutputMetaBuilder. */
export function outputMeta(): OutputMetaBuilder {
	return new OutputMetaBuilder();
}

// =============================================================================
// Notice formatting
// =============================================================================

export function formatFullOutputReference(artifactId: string): string {
	return `Read artifact://${artifactId} for full output`;
}

/**
 * Format an artifact reference without claiming completeness when storage was hard-capped.
 */
export function formatArtifactReference(artifactId: string, artifactTruncatedBytes?: number): string {
	if (artifactTruncatedBytes != null && artifactTruncatedBytes > 0) {
		return `Read artifact://${artifactId} for retained output (at least ${formatBytes(artifactTruncatedBytes)} omitted by the artifact storage cap)`;
	}
	return formatFullOutputReference(artifactId);
}

function formatTruncationArtifactNotice(truncation: TruncationMeta): string {
	const reference =
		truncation.artifactId && truncation.artifactReferenceOwner !== "body"
			? formatArtifactReference(truncation.artifactId, truncation.artifactTruncatedBytes)
			: undefined;
	if (truncation.artifactFailureDiagnostic && truncation.artifactFailureNoticeOwner !== "body") {
		const failure = `Artifact storage failed: ${truncation.artifactFailureDiagnostic}`;
		if (reference) return `${reference}; ${failure}`;
		return failure;
	}
	if (reference) return reference;
	if (
		truncation.artifactReferenceOwner === "body" ||
		truncation.artifactFailureNoticeOwner === "body" ||
		!truncation.artifactTruncatedBytes
	)
		return "";
	return `Artifact storage omitted at least ${formatBytes(truncation.artifactTruncatedBytes ?? 0)}; no artifact reference is available`;
}

function formatTruncationRangeTotal(truncation: TruncationMeta): string {
	return truncation.rangeBase === "window"
		? `the selected ${truncation.totalLines}-line range`
		: `${truncation.totalLines}`;
}

export function formatTruncationMetaNotice(truncation: TruncationMeta): string {
	if (truncation.rangeBase === "rendered") {
		const notice = `Showing ${formatBytes(truncation.outputBytes)} of rendered output after truncation`;
		const artifact = formatTruncationArtifactNotice(truncation);
		return artifact ? `${notice}. ${artifact}` : notice;
	}
	const rangeTotal = formatTruncationRangeTotal(truncation);
	if (truncation.partialLine) {
		let notice = `Showing last ${formatBytes(truncation.partialLine.bytes)} of line ${truncation.partialLine.line} of ${rangeTotal}`;
		if (truncation.partialLine.sourceBytes > truncation.partialLine.bytes) {
			notice += ` (line is ${formatBytes(truncation.partialLine.sourceBytes)})`;
		}
		const partialArtifactNotice = formatTruncationArtifactNotice(truncation);
		if (partialArtifactNotice) {
			notice += `. ${partialArtifactNotice}`;
		}
		return notice;
	}

	let notice: string;

	if (truncation.direction === "middle") {
		const head = truncation.headRange;
		const tail = truncation.tailRange;
		const totalLines = truncation.totalLines;
		const elidedBytes = truncation.elidedBytes ?? Math.max(0, truncation.totalBytes - truncation.outputBytes);
		const elidedLines = truncation.elidedLines ?? Math.max(0, totalLines - truncation.outputLines);
		const headPart = head ? `lines ${head.start}-${head.end}` : "";
		const tailPart = tail ? `${tail.start}-${tail.end}` : "";
		if (head && tail && elidedLines === 0 && head.start === tail.start && head.end === tail.end) {
			notice = `Showing head and tail of line ${head.start} of ${rangeTotal}; ${formatBytes(elidedBytes)} middle bytes elided`;
		} else if (headPart && tailPart) {
			notice = `Showing ${headPart} and ${tailPart} of ${rangeTotal}; ${elidedLines.toLocaleString()} middle line${elidedLines === 1 ? "" : "s"} (${formatBytes(elidedBytes)}) elided`;
		} else {
			notice = `Showing ${truncation.outputLines} of ${rangeTotal}${truncation.rangeBase === "window" ? "" : " lines"}; ${formatBytes(elidedBytes)} middle bytes elided`;
		}
		if (truncation.nextOffset != null) {
			notice += `. Use :${truncation.nextOffset} to continue`;
		}
		const middleArtifactNotice = formatTruncationArtifactNotice(truncation);
		if (middleArtifactNotice) {
			notice += `. ${middleArtifactNotice}`;
		}
		return notice;
	}

	const range = truncation.shownRange;
	if (range && range.end >= range.start) {
		notice = `Showing lines ${range.start}-${range.end} of ${rangeTotal}`;
	} else {
		notice = `Showing ${truncation.outputLines} of ${rangeTotal}${truncation.rangeBase === "window" ? "" : " lines"}`;
	}

	if (truncation.truncatedBy === "bytes") {
		const maxBytes = truncation.maxBytes ?? truncation.outputBytes;
		notice += ` (${formatBytes(maxBytes)} limit)`;
	}

	if (truncation.nextOffset != null) {
		notice += `. Use :${truncation.nextOffset} to continue`;
	}

	const artifactNotice = formatTruncationArtifactNotice(truncation);
	if (artifactNotice) {
		notice += `. ${artifactNotice}`;
	}

	return notice;
}

/**
 * Format styled artifact reference with warning color and brackets.
 * For TUI rendering of truncation warnings.
 */
export function formatStyledArtifactReference(artifactId: string, theme: Theme): string {
	return theme.fg("warning", formatFullOutputReference(artifactId));
}

/**
 * Format notices from OutputMeta for LLM consumption.
 * Returns empty string if no notices needed.
 */
export function formatOutputNotice(meta: OutputMeta | undefined): string {
	if (!meta) return "";
	if (meta.noticeOverride !== undefined) return meta.noticeOverride;

	const parts: string[] = [];

	// Truncation notice
	if (meta.truncation && meta.truncation.noticeOwner !== "body") {
		parts.push(formatTruncationMetaNotice(meta.truncation));
	}

	// Limit notices
	if (meta.limits?.matchLimit) {
		const l = meta.limits.matchLimit;
		parts.push(`${l.reached} matches limit reached. Use limit=${l.suggestion} for more`);
	}
	if (meta.limits?.resultLimit) {
		const l = meta.limits.resultLimit;
		parts.push(`${l.reached} results limit reached. Use limit=${l.suggestion} for more`);
	}
	if (meta.limits?.headLimit) {
		const l = meta.limits.headLimit;
		parts.push(`${l.reached} results limit reached. Use limit=${l.suggestion} for more`);
	}
	if (meta.limits?.columnTruncated) {
		parts.push(`Some lines truncated to ${meta.limits.columnTruncated.maxColumn} chars`);
	}

	// Diagnostics
	let diagnosticsNotice = "";
	if (meta.diagnostics && meta.diagnostics.messages.length > 0) {
		const d = meta.diagnostics;
		diagnosticsNotice = `\n\nLSP Diagnostics (${d.summary}):\n${formatGroupedDiagnosticMessages(d.messages)}`;
	}

	const notice = parts.length ? `\n\n[${parts.join(". ")}]` : "";
	return notice + diagnosticsNotice;
}

/**
 * Format a styled truncation warning message.
 * Returns null if no truncation metadata present.
 */
export function formatStyledTruncationWarning(meta: OutputMeta | undefined, theme: Theme): string | null {
	const message = meta?.truncation && formatTruncationFooter(meta.truncation);
	return message ? theme.fg("warning", wrapBrackets(message, theme)) : null;
}

/** Show real truncation in the terminal without repeating body-owned notices. */
export function formatTruncationFooter(truncation: TruncationMeta): string | null {
	if (
		truncation.noticeOwner === "body" &&
		(truncation.multiRange ||
			(truncation.totalBytes === truncation.outputBytes && truncation.totalLines === truncation.outputLines))
	) {
		return null;
	}
	const warningMeta =
		truncation.noticeOwner === "body"
			? {
					...truncation,
					artifactId: undefined,
					artifactTruncatedBytes: undefined,
					artifactFailureDiagnostic: undefined,
				}
			: truncation;
	return formatTruncationMetaNotice(warningMeta);
}

/**
 * Strip the trailing notice that {@link appendOutputNotice} bakes into the
 * LLM-facing content body. Renderers should call this before printing
 * `result.content` text in the TUI, because they emit a styled warning line of
 * their own; without this, users see the same `[Showing lines …]` string twice
 * (once verbatim from the body, once as the styled `⟨…⟩` warning).
 *
 * Safe to call eagerly: returns the input unchanged when no notice is present
 * (e.g. during streaming, before {@link wrappedExecute} runs).
 */
export function stripOutputNotice(text: string, meta: OutputMeta | undefined): string {
	const notice = formatOutputNotice(meta);
	if (!notice) return text;
	// Trim trailing whitespace from `text` and from the notice itself so we
	// match regardless of whether: (a) the caller already trimEnd()'d, (b)
	// extra blank lines slipped in after the notice (diagnostics blocks add
	// `\n\n` between sections, OutputSink may pad), or (c) neither. Returns
	// the prefix before the notice so the caller can re-trim as needed.
	const trimmedText = text.trimEnd();
	const trimmedNotice = notice.trimEnd();
	if (trimmedText.endsWith(trimmedNotice)) {
		return trimmedText.slice(0, -trimmedNotice.length);
	}
	return text;
}

// =============================================================================
// Tool wrapper
// =============================================================================

/**
 * Append a suffix (carrying its own separator) while staying within `cap` bytes.
 * The suffix stays intact unless it alone exceeds the cap, in which case it is
 * UTF-8-safely clipped; only the body is tail-trimmed with fence repair.
 */
function appendInlineSuffixWithinCap(
	text: string,
	suffix: string,
	cap: number,
): { text: string; body: string; suffixText: string } {
	if (cap <= 0) return { text: `${text}${suffix}`, body: text, suffixText: suffix };
	const byteCap = Math.floor(cap);
	const textBytes = Buffer.byteLength(text, "utf-8");
	const suffixBytes = Buffer.byteLength(suffix, "utf-8");
	if (textBytes + suffixBytes <= byteCap) return { text: `${text}${suffix}`, body: text, suffixText: suffix };
	const trimmedSuffix = suffix.trimStart();
	if (byteCap <= 0) return { text: "", body: "", suffixText: "" };
	if (suffixBytes >= byteCap) {
		const clipped = truncateHeadBytes(trimmedSuffix, byteCap).text;
		return { text: clipped, body: "", suffixText: clipped };
	}
	const trimmed = truncateTailKeepingUntrustedFence(text, {
		maxBytes: byteCap - suffixBytes,
		maxLines: Number.MAX_SAFE_INTEGER,
	});
	if (trimmed.content.length === 0) return { text: trimmedSuffix, body: "", suffixText: trimmedSuffix };
	return { text: `${trimmed.content}${suffix}`, body: trimmed.content, suffixText: suffix };
}

interface ClampedFailurePayload {
	body: string;
	text: string;
	renderedNotice: string;
}

/** Clamp policy for failure notices: keep the visible failure notice and obey the absolute cap. */
function clampFailurePayload(
	composedBody: string,
	notice: string,
	cap: number,
	trustedTail?: string,
): ClampedFailurePayload {
	const noticeBytes = Buffer.byteLength(notice, "utf-8");
	const byteCap = Math.floor(cap);
	if (trustedTail !== undefined && composedBody.endsWith(trustedTail)) {
		const hasPrefix = composedBody.length > trustedTail.length;
		const prefix = hasPrefix ? composedBody.slice(0, composedBody.length - trustedTail.length) : "";
		const rawTail = hasPrefix ? trustedTail : trustedTail.trimStart();
		const tailBody = trustedTail.trimStart();
		const tailBytes = Buffer.byteLength(rawTail, "utf-8");
		if (tailBytes > cap) {
			const clippedTail = truncateHeadBytes(tailBody, byteCap).text;
			return { body: clippedTail, text: clippedTail, renderedNotice: "" };
		}
		if (tailBytes + noticeBytes <= cap) {
			const prefixBudget = byteCap - tailBytes - noticeBytes;
			const trimmedPrefix =
				prefix.length > 0 && prefixBudget > 0
					? truncateTailKeepingUntrustedFence(prefix, {
							maxBytes: prefixBudget,
							maxLines: Number.MAX_SAFE_INTEGER,
						}).content
					: "";
			const body = trimmedPrefix.length > 0 ? `${trimmedPrefix}${trustedTail}` : tailBody;
			return { body, text: `${body}${notice}`, renderedNotice: notice };
		}
		// The metadata notice does not fit beside the full failure notice; keep the failure notice.
		const clippedNotice = truncateHeadBytes(notice, byteCap - tailBytes).text;
		return {
			body: tailBody,
			text: clippedNotice.length > 0 ? `${tailBody}${clippedNotice}` : tailBody,
			renderedNotice: clippedNotice,
		};
	}
	if (noticeBytes > cap) {
		const clippedNotice = truncateHeadBytes(notice.trimStart(), byteCap).text;
		return { body: "", text: clippedNotice, renderedNotice: clippedNotice };
	}
	const trimmed = truncateTailKeepingUntrustedFence(composedBody, {
		maxBytes: byteCap - noticeBytes,
		maxLines: Number.MAX_SAFE_INTEGER,
	}).content;
	if (trimmed.length === 0) {
		const rendered = notice.trimStart();
		return { body: "", text: rendered, renderedNotice: rendered };
	}
	return { body: trimmed, text: `${trimmed}${notice}`, renderedNotice: notice };
}

/** Keep truncation metadata truthful after a failure-notice clamp trimmed the body tail. */
function clampTruncationMeta(meta: OutputMeta, bodyText: string): OutputMeta {
	const truncation = meta.truncation;
	if (!truncation) return meta;
	const { noticeOverride: _noticeOverride, ...baseMeta } = meta;
	const outputBytes = Buffer.byteLength(bodyText, "utf-8");
	const outputLines = bodyText.length === 0 ? 0 : countNewlineCharacters(bodyText) + 1;
	const next: TruncationMeta = {
		...truncation,
		direction: "tail",
		rangeBase: "rendered",
		truncatedBy: "bytes",
		totalLines: Math.max(truncation.totalLines, outputLines),
		totalBytes: Math.max(truncation.totalBytes, outputBytes),
		outputLines,
		outputBytes,
		maxBytes: undefined,
		shownRange: undefined,
		headRange: undefined,
		tailRange: undefined,
		elidedBytes: undefined,
		elidedLines: undefined,
		partialLine: undefined,
		nextOffset: undefined,
	};
	delete next.shownRange;
	return { ...baseMeta, truncation: next };
}

function synthesizeClampedTruncationMeta(meta: OutputMeta, originalBody: string, clampedBody: string): OutputMeta {
	if (originalBody === clampedBody) return meta;
	const { noticeOverride: _noticeOverride, ...baseMeta } = meta;
	const totalBytes = Buffer.byteLength(originalBody, "utf-8");
	const outputBytes = Buffer.byteLength(clampedBody, "utf-8");
	const totalLines = originalBody.length === 0 ? 0 : countNewlineCharacters(originalBody) + 1;
	const outputLines = clampedBody.length === 0 ? 0 : countNewlineCharacters(clampedBody) + 1;
	const truncation: TruncationMeta = {
		direction: "tail",
		rangeBase: "rendered",
		truncatedBy: "bytes",
		totalLines: Math.max(totalLines, outputLines),
		totalBytes: Math.max(totalBytes, outputBytes),
		outputLines,
		outputBytes,
	};
	return { ...baseMeta, truncation };
}

/** Trusted body failure notice for a Gill result, or a structured body-owned tool notice. */
function trustedFailureTail(
	composedBody: string,
	bodyFailureNotice: string | undefined,
	meta: OutputMeta,
): string | undefined {
	const noticeText =
		bodyFailureNotice ??
		(meta.truncation?.artifactFailureNoticeOwner === "body" ? meta.truncation.artifactFailureNoticeText : undefined);
	if (!noticeText) return undefined;
	const suffix = `\n\n${noticeText}`;
	if (composedBody.endsWith(suffix)) return suffix;
	const noticeStart = composedBody.lastIndexOf(noticeText);
	if (noticeStart < 0) return undefined;
	const before = composedBody.slice(0, noticeStart);
	const separator = before.endsWith("\n\n") ? "\n\n" : before.endsWith("\n") ? "\n" : "";
	return `${separator}${composedBody.slice(noticeStart)}`;
}

function withNoticeOverride(meta: OutputMeta, renderedNotice: string): OutputMeta {
	return { ...meta, noticeOverride: renderedNotice };
}

interface AppendedOutputNotice {
	content: (TextContent | ImageContent)[];
	meta: OutputMeta | undefined;
}

/**
 * Append output notice to tool result content if meta is present.
 */
function appendOutputNotice(
	content: (TextContent | ImageContent)[],
	meta: OutputMeta | undefined,
	settings: Settings | undefined,
	bodyFailureNotice?: string,
): AppendedOutputNotice {
	if (!meta) return { content, meta };
	const notice = formatOutputNotice(meta);
	const cap = getSpillConfig(settings).maxInlineBytes;
	const result = [...content];
	const bodyOwnsFailure = meta.truncation?.artifactFailureNoticeOwner === "body";
	const failureBound =
		meta.truncation?.artifactFailureDiagnostic !== undefined || bodyOwnsFailure || bodyFailureNotice !== undefined;
	let lastTextIndex = -1;
	for (let i = result.length - 1; i >= 0; i--) {
		if (result[i]?.type === "text") {
			lastTextIndex = i;
			break;
		}
	}
	if (lastTextIndex < 0) {
		if (!notice) return { content: result, meta };
		const pushed = notice.trim();
		if (!failureBound) {
			result.push({ type: "text", text: pushed });
			return { content: result, meta };
		}
		const clipped =
			cap > 0 && Buffer.byteLength(pushed, "utf-8") > cap ? truncateHeadBytes(pushed, Math.floor(cap)).text : pushed;
		result.push({ type: "text", text: clipped });
		return { content: result, meta: clipped !== pushed ? withNoticeOverride(meta, clipped) : meta };
	}

	const composed = result
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
	const combinedBytes = Buffer.byteLength(composed, "utf-8") + Buffer.byteLength(notice, "utf-8");
	if (!notice && !failureBound) return { content: result, meta };
	if (cap <= 0 || combinedBytes <= cap) {
		if (!notice) return { content: result, meta };
		const last = result[lastTextIndex];
		if (last?.type !== "text") return { content: result, meta };
		result[lastTextIndex] = { ...last, text: last.text + notice };
		return { content: result, meta };
	}
	if (!failureBound) {
		if (!notice) return { content: result, meta };
		const last = result[lastTextIndex];
		if (last?.type !== "text") return { content: result, meta };
		result[lastTextIndex] = { ...last, text: last.text + notice };
		return { content: result, meta };
	}

	const trustedTail = trustedFailureTail(composed, bodyFailureNotice, meta);
	const rebuildMeta = (body: string): OutputMeta =>
		meta.truncation ? clampTruncationMeta(meta, body) : synthesizeClampedTruncationMeta(meta, composed, body);
	let currentMeta = meta;
	let currentNotice = notice;
	let clamped = clampFailurePayload(composed, currentNotice, cap, trustedTail);
	let settled = false;
	for (let pass = 0; pass < 4; pass++) {
		const nextMeta = rebuildMeta(clamped.body);
		const nextNotice = formatOutputNotice(nextMeta);
		const nextClamped = clampFailurePayload(composed, nextNotice, cap, trustedTail);
		const stable =
			nextNotice === currentNotice &&
			nextClamped.body === clamped.body &&
			nextClamped.renderedNotice === clamped.renderedNotice;
		currentMeta = nextMeta;
		currentNotice = nextNotice;
		clamped = nextClamped;
		if (stable) {
			settled = true;
			break;
		}
	}
	if (!settled) {
		let finalBody = clamped.body;
		let finalMeta = rebuildMeta(finalBody);
		let finalNotice = formatOutputNotice(finalMeta);
		for (let pass = 0; pass < 8; pass++) {
			if (Buffer.byteLength(finalBody, "utf-8") + Buffer.byteLength(finalNotice, "utf-8") <= cap) break;
			const shrunk = clampFailurePayload(composed, finalNotice, cap, trustedTail);
			if (shrunk.body === finalBody) break;
			finalBody = shrunk.body;
			finalMeta = rebuildMeta(finalBody);
			finalNotice = formatOutputNotice(finalMeta);
		}
		const fits = Buffer.byteLength(finalBody, "utf-8") + Buffer.byteLength(finalNotice, "utf-8") <= cap;
		clamped = fits
			? {
					body: finalBody,
					text: finalNotice.length > 0 ? `${finalBody}${finalNotice}` : finalBody,
					renderedNotice: finalNotice,
				}
			: clampFailurePayload(composed, finalNotice, cap, trustedTail);
		if (clamped.body !== finalBody) finalMeta = rebuildMeta(clamped.body);
		currentMeta = finalMeta;
		currentNotice = finalNotice;
	}
	const computedNotice = formatOutputNotice(currentMeta);
	if (clamped.renderedNotice !== computedNotice) {
		currentMeta = withNoticeOverride(currentMeta, clamped.renderedNotice);
	}

	const nextContent: (TextContent | ImageContent)[] = [];
	let placed = false;
	for (const block of content) {
		if (block.type === "text") {
			if (!placed) {
				nextContent.push({ type: "text", text: clamped.text });
				placed = true;
			}
			continue;
		}
		nextContent.push(block);
	}
	if (!placed) nextContent.push({ type: "text", text: clamped.text });
	return { content: nextContent, meta: currentMeta };
}

const kUnwrappedExecute = Symbol("OutputMeta.UnwrappedExecute");
const kGillFailureNotice = Symbol("OutputMeta.GillFailureNotice");
const kSpillSavedMaskedArtifact = Symbol("OutputMeta.SpillSavedMaskedArtifact");

const UNTRUSTED_FENCE_OPEN = "<untrusted-content>\n";
const UNTRUSTED_FENCE_CLOSE = "\n</untrusted-content>";

function hasOuterUntrustedFence(text: string): boolean {
	return (
		text.startsWith(UNTRUSTED_FENCE_OPEN) &&
		text.endsWith(UNTRUSTED_FENCE_CLOSE) &&
		text.length > UNTRUSTED_FENCE_OPEN.length + UNTRUSTED_FENCE_CLOSE.length
	);
}

function fenceLineCount(text: string): number {
	let lines = 1;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
	return lines;
}

function hideFenceCloser(value: string): string {
	return value.replace(/<\/untrusted-content>/gi, "&lt;/untrusted-content>");
}

/** Fence whose opener the tail cut removed. Null when every opener is still in the tail. */
function splitFenceAt(text: string, cut: number): { bodyStart: number; bodyEnd: number; closeEnd: number } | null {
	let search = 0;
	while (search <= cut && search < text.length) {
		const openStart = text.indexOf(UNTRUSTED_FENCE_OPEN, search);
		if (openStart < 0 || openStart >= cut) return null;
		const bodyStart = openStart + UNTRUSTED_FENCE_OPEN.length;
		const bodyEnd = text.indexOf(UNTRUSTED_FENCE_CLOSE, bodyStart);
		if (bodyEnd < 0) return null;
		const closeEnd = bodyEnd + UNTRUSTED_FENCE_CLOSE.length;
		if (cut < closeEnd) return { bodyStart, bodyEnd, closeEnd };
		search = closeEnd;
	}
	return null;
}

/**
 * Put the opener back when the line budget and the byte budget both have
 * room for the tags, the trusted suffix, and one body line. Lines before
 * the cut stay dropped. If either budget is short, the unfenced plain tail
 * is returned instead of an empty fence.
 */
function repairSplitFenceTail(
	fullText: string,
	truncated: TruncationResult,
	options: { maxBytes: number; maxLines: number },
): TruncationResult {
	if (!truncated.truncated || !fullText.endsWith(truncated.content)) return truncated;
	const cut = fullText.length - truncated.content.length;
	const split = splitFenceAt(fullText, cut);
	if (!split) return truncated;
	const retained = cut < split.bodyEnd ? fullText.slice(Math.max(cut, split.bodyStart), split.bodyEnd) : "";
	const suffix = fullText.slice(Math.max(cut, split.closeEnd));
	const escaped = hideFenceCloser(retained);
	if (escaped.length === 0) return truncated;
	const shellLines = fenceLineCount(`${UNTRUSTED_FENCE_OPEN}.${UNTRUSTED_FENCE_CLOSE}${suffix}`) - 1;
	let bodyLines = options.maxLines - shellLines;
	const tagBytes =
		Buffer.byteLength(UNTRUSTED_FENCE_OPEN, "utf-8") + Buffer.byteLength(UNTRUSTED_FENCE_CLOSE, "utf-8");
	const innerBytes = options.maxBytes - tagBytes - Buffer.byteLength(suffix, "utf-8");
	if (bodyLines < 1 || innerBytes < 1) return truncated;
	let fitted: string | undefined;
	while (bodyLines >= 1) {
		const body = truncateTail(escaped, { maxBytes: innerBytes, maxLines: bodyLines }).content;
		if (body.length === 0) break;
		const content = `${UNTRUSTED_FENCE_OPEN}${body}${UNTRUSTED_FENCE_CLOSE}${suffix}`;
		const over = fenceLineCount(content) - options.maxLines;
		if (over <= 0 && Buffer.byteLength(content, "utf-8") <= options.maxBytes) {
			fitted = content;
			break;
		}
		if (over <= 0) break;
		bodyLines -= over;
	}
	if (!fitted) return truncated;
	return {
		...truncated,
		content: fitted,
		truncated: true,
		outputLines: fenceLineCount(fitted),
		outputBytes: Buffer.byteLength(fitted, "utf-8"),
	};
}

/**
 * Tail truncation keeps a suffix, so an outer untrusted-content fence loses its
 * opening tag. Reapply that fence around the retained body. Embedded closing
 * tags stay escaped. The fenced excerpt stays within `maxBytes`.
 */
function truncateTailKeepingUntrustedFence(
	fullText: string,
	options: { maxBytes: number; maxLines: number },
): TruncationResult {
	const truncated = truncateTail(fullText, options);
	if (!hasOuterUntrustedFence(fullText)) return repairSplitFenceTail(fullText, truncated, options);
	if (truncated.content.startsWith(UNTRUSTED_FENCE_OPEN) && truncated.content.endsWith(UNTRUSTED_FENCE_CLOSE)) {
		return truncated;
	}
	const overhead =
		Buffer.byteLength(UNTRUSTED_FENCE_OPEN, "utf-8") + Buffer.byteLength(UNTRUSTED_FENCE_CLOSE, "utf-8");
	const body = fullText.slice(UNTRUSTED_FENCE_OPEN.length, fullText.length - UNTRUSTED_FENCE_CLOSE.length);
	const innerBudget = Math.max(0, options.maxBytes - overhead);
	const inner = truncateTail(body, { maxBytes: innerBudget, maxLines: options.maxLines });
	let escaped = inner.content.replace(/<\/untrusted-content>/gi, "&lt;/untrusted-content>");
	let content = `${UNTRUSTED_FENCE_OPEN}${escaped}${UNTRUSTED_FENCE_CLOSE}`;
	if (Buffer.byteLength(content, "utf-8") > options.maxBytes) {
		const fitted = truncateTail(escaped, { maxBytes: innerBudget, maxLines: options.maxLines });
		escaped = fitted.content.replace(/<\/untrusted-content>/gi, "&lt;/untrusted-content>");
		content = `${UNTRUSTED_FENCE_OPEN}${escaped}${UNTRUSTED_FENCE_CLOSE}`;
	}
	if (Buffer.byteLength(content, "utf-8") > options.maxBytes) return truncated;
	return {
		...truncated,
		content,
		truncated: true,
		truncatedBy: inner.truncatedBy ?? truncated.truncatedBy,
		outputLines: content.split("\n").length,
		outputBytes: Buffer.byteLength(content, "utf-8"),
	};
}

// =============================================================================
// Centralized artifact spill for large tool results
// =============================================================================

/** Resolved artifact spill config sourced from the session settings (or schema defaults). */
function getSpillConfig(s: Settings | undefined) {
	type Path =
		| "tools.artifactSpillThreshold"
		| "tools.artifactTailBytes"
		| "tools.artifactTailLines"
		| "tools.artifactHeadBytes"
		| "tools.maxInlineResultBytes"
		| "tools.readArtifactSpillThreshold";
	const get = <P extends Path>(path: P) => s?.get(path) ?? getDefault(path);
	return {
		threshold: Math.floor(get("tools.artifactSpillThreshold") * 1024),
		readThreshold: Math.floor(get("tools.readArtifactSpillThreshold") * 1024),
		tailBytes: Math.floor(get("tools.artifactTailBytes") * 1024),
		tailLines: get("tools.artifactTailLines"),
		headBytes: Math.floor(get("tools.artifactHeadBytes") * 1024),
		maxInlineBytes: Math.floor(get("tools.maxInlineResultBytes") * 1024),
	};
}

/**
 * Resolve the OutputSink `headBytes` budget from session settings.
 * Exposed so streaming executors (bash/python/ssh/eval) can opt into
 * middle elision with the same per-user configuration.
 */
export function resolveOutputSinkHeadBytes(s: Settings | undefined): number {
	return getSpillConfig(s).headBytes;
}

/**
 * Bash has its own retention budgets (`tools.bashOutputTailBytes`,
 * `tools.bashOutputHeadBytes`) instead of the shared artifact spill keys: its
 * default tail is deliberately small (1 KiB, no head) to nudge callers toward
 * focused commands and dedicated search tools, while other tools keep the
 * larger shared defaults. Keeping the keys separate means the value a user
 * sees in settings is the value Bash applies.
 */
export function resolveBashOutputSinkTailBytes(s: Settings | undefined): number {
	return (s?.get("tools.bashOutputTailBytes") ?? getDefault("tools.bashOutputTailBytes")) * 1024;
}

export function resolveBashOutputSinkHeadBytes(s: Settings | undefined): number {
	return (s?.get("tools.bashOutputHeadBytes") ?? getDefault("tools.bashOutputHeadBytes")) * 1024;
}

/**
 * Head/tail byte budgets for the inline excerpt the post-processing wrapper
 * builds (threshold spill and absolute backstop). The policy comes from the
 * result itself (`meta.retention`), not from the wrapped tool's name, so a
 * Bash result returned by `recipe` is still budgeted by the Bash keys and the
 * shared `tools.artifact*Bytes` keys never reshape Bash output. Results
 * without a policy use the shared spill budgets.
 */
function resolveInlineExcerptBudgets(
	result: AgentToolResult,
	s: Settings | undefined,
): { headBytes: number; tailBytes: number } {
	const meta: OutputMeta | undefined = result.details?.meta;
	if (meta?.retentionBytes !== undefined) return { headBytes: 0, tailBytes: meta.retentionBytes };
	if (meta?.retention === "bash") {
		return { headBytes: resolveBashOutputSinkHeadBytes(s), tailBytes: resolveBashOutputSinkTailBytes(s) };
	}
	const { headBytes, tailBytes } = getSpillConfig(s);
	return { headBytes, tailBytes };
}

/**
 * Resolve the per-line column cap from session settings. Shared by streaming
 * executors (bash/python/ssh/eval via OutputSink) and the `read` tool's
 * line-buffer post-processing, so one setting controls both surfaces.
 */
export function resolveOutputMaxColumns(s: Settings | undefined): number {
	return s?.get("tools.outputMaxColumns") ?? getDefault("tools.outputMaxColumns");
}

/** Effective inline cap for exhaustive projection: the 10 KiB default, tightened by `tools.maxInlineResultBytes` when set. */
export function resolveGillExhaustiveMaxInlineBytes(s: Settings | undefined): number {
	const configured = getSpillConfig(s).maxInlineBytes;
	return configured > 0 ? Math.min(GILL_EXHAUSTIVE_MAX_INLINE_BYTES, configured) : GILL_EXHAUSTIVE_MAX_INLINE_BYTES;
}

function artifactCapabilityForContext(context: AgentToolContext | undefined) {
	return sessionArtifactCapability(context?.sessionManager);
}

/** Never let a deferred save follow the session manager into a different session. */
async function saveToolOutput(capability: SessionArtifactCapability, text: string, toolName: string) {
	try {
		const publish = capability.captureArtifactPublication();
		const outcome = await awaitBoundedArtifactOperation(() => publish(text, toolName), "tool-result");
		if (outcome.status === "settled") return { id: outcome.value };
		if (outcome.status === "timed-out")
			return {
				failure: `save timed out after ${DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS}ms; no artifact reference is available`,
			};
		if (outcome.status === "busy") return { failure: "save capacity exhausted; no artifact reference is available" };
	} catch {
		// Do not expose private paths or other publisher errors in the result.
	}
	return { failure: "no artifact reference is available" };
}

/**
 * If the tool result text exceeds the spill threshold, save the full output
 * as a session artifact and replace the content with a head+tail (middle
 * elision) view plus an artifact reference. When `tools.artifactHeadBytes`
 * is 0, falls back to tail-only truncation. Skips when the tool already
 * saved its own artifact (e.g. bash/python via OutputSink).
 */
function hasGillExhaustiveProjection(details: unknown): boolean {
	const meta = (details as { meta?: OutputMeta } | undefined)?.meta;
	return meta?.gill?.stage === "exhaustive" && meta.gill.outcome === "projected";
}

function countTextLines(text: string): number {
	if (text.length === 0) return 0;
	let newlines = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) newlines++;
	return newlines + (text.endsWith("\n") ? 0 : 1);
}

type SecretMaskReason = "redaction-failed" | "layout-change" | "too-large";
type SecretMaskOutcome =
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly reason: SecretMaskReason };

function maskResultTextForSecrets(
	text: string,
	artifactMasker: ((text: string) => string) | undefined,
	secretsLoadFailed: boolean,
): SecretMaskOutcome {
	if (secretsLoadFailed) return { ok: false, reason: "redaction-failed" };
	if (!artifactMasker) return { ok: true, text };
	try {
		const masked = artifactMasker(text);
		if (lineBreakLayout(masked) !== lineBreakLayout(text)) {
			return { ok: false, reason: "layout-change" };
		}
		if (Buffer.byteLength(masked, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) {
			return { ok: false, reason: "too-large" };
		}
		return { ok: true, text: masked };
	} catch {
		return { ok: false, reason: "redaction-failed" };
	}
}

function maskStructuredValueForSecrets(
	value: unknown,
	masker: ((text: string) => string) | undefined,
	seen: WeakSet<object>,
): SecretMaskOutcome & { readonly value?: unknown } {
	if (masker === undefined) return { ok: true, text: "", value };
	if (typeof value === "string") {
		const masked = maskResultTextForSecrets(value, masker, false);
		return masked.ok ? { ok: true, text: masked.text, value: masked.text } : masked;
	}
	if (value === null || typeof value !== "object") {
		return { ok: true, text: "", value };
	}
	if (seen.has(value)) return { ok: true, text: "", value };
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			let changed = false;
			const masked: unknown[] = [];
			for (const item of value) {
				const result = maskStructuredValueForSecrets(item, masker, seen);
				if (!result.ok) return result;
				if (result.value !== item) changed = true;
				masked.push(result.value);
			}
			return { ok: true, text: "", value: changed ? masked : value };
		}
		const entries: Array<[string, unknown]> = [];
		let changed = false;
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const result = maskStructuredValueForSecrets(item, masker, seen);
			if (!result.ok) return result;
			if (result.value !== item) changed = true;
			entries.push([key, result.value]);
		}
		return { ok: true, text: "", value: changed ? Object.fromEntries(entries) : value };
	} finally {
		seen.delete(value);
	}
}

function maskStructuredDetailsForSecrets(
	details: unknown,
	masker: ((text: string) => string) | undefined,
): SecretMaskOutcome & { readonly details?: unknown } {
	if (masker === undefined) return { ok: true, text: "", details };
	const result = maskStructuredValueForSecrets(details, masker, new WeakSet<object>());
	if (!result.ok) return result;
	return { ok: true, text: "", details: result.value };
}

function maskProgressValueForSecrets(
	value: unknown,
	masker: ((text: string) => string) | undefined,
	plainSecrets: readonly string[],
	seen: WeakSet<object>,
): { ok: true; value: unknown } | { ok: false; reason: SecretMaskReason } {
	if (masker === undefined) return { ok: true, value };
	if (typeof value === "string") {
		if (plainSecrets.some(secret => secret.length > 0 && value.includes(secret))) {
			return { ok: false, reason: "redaction-failed" };
		}
		if (hasSecretPrefixSuffix(value, plainSecrets)) return { ok: false, reason: "redaction-failed" };
		try {
			const masked = masker(value);
			if (lineBreakLayout(masked) !== lineBreakLayout(value)) return { ok: false, reason: "layout-change" };
			if (plainSecrets.some(secret => secret.length > 0 && masked.includes(secret))) {
				return { ok: false, reason: "redaction-failed" };
			}
			if (hasSecretPrefixSuffix(masked, plainSecrets)) return { ok: false, reason: "redaction-failed" };
			return { ok: true, value: masked };
		} catch {
			return { ok: false, reason: "redaction-failed" };
		}
	}
	if (value === null || typeof value !== "object") return { ok: true, value };
	if (seen.has(value)) return { ok: true, value };
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			let changed = false;
			const masked: unknown[] = [];
			for (const item of value) {
				const result = maskProgressValueForSecrets(item, masker, plainSecrets, seen);
				if (!result.ok) return result;
				if (result.value !== item) changed = true;
				masked.push(result.value);
			}
			return { ok: true, value: changed ? masked : value };
		}
		const entries: Array<[string, unknown]> = [];
		let changed = false;
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const result = maskProgressValueForSecrets(item, masker, plainSecrets, seen);
			if (!result.ok) return result;
			if (result.value !== item) changed = true;
			entries.push([key, result.value]);
		}
		return { ok: true, value: changed ? Object.fromEntries(entries) : value };
	} finally {
		seen.delete(value);
	}
}

function hasSecretPrefixSuffix(text: string, secrets: readonly string[]): boolean {
	if (text.length === 0) return false;
	for (const secret of secrets) {
		if (secret.length <= 1) continue;
		const maxPrefix = Math.min(secret.length - 1, text.length);
		for (let length = maxPrefix; length >= 1; length -= 1) {
			if (secret.startsWith(text.slice(-length))) return true;
		}
	}
	return false;
}

function withheldProgressUpdate(update: AgentToolResult): AgentToolResult {
	return {
		...update,
		content: [{ type: "text", text: "[output withheld: secret redaction failed]" }],
		details: undefined,
	};
}

function maskProgressUpdateForSecrets(
	update: AgentToolResult,
	masker: ((text: string) => string) | undefined,
	plainSecrets: readonly string[],
	failClosedProgress: boolean,
): AgentToolResult {
	if (failClosedProgress || masker === undefined) return withheldProgressUpdate(update);
	const masked = maskProgressValueForSecrets(update, masker, plainSecrets, new WeakSet<object>());
	if (!masked.ok) return withheldProgressUpdate(update);
	return masked.value as AgentToolResult;
}

function stripDisplayContent(details: Record<string, unknown>): Record<string, unknown> {
	const { displayContent: _discarded, ...rest } = details;
	return rest;
}

function replaceDisplayContent(details: unknown, text: string): unknown {
	if (!details || typeof details !== "object") return details;
	const record = details as Record<string, unknown>;
	if (!("displayContent" in record) || record.displayContent === undefined) return details;
	if (typeof record.displayContent === "string") {
		return { ...record, displayContent: text };
	}
	// Structured display shapes (for example read's {text,startLine}) cannot be
	// reconstructed from replacement text; drop them so renderers fall back to
	// the replaced content instead of showing stale raw source.
	return stripDisplayContent(record);
}

function maskDisplayContentDetails(details: unknown, masker: ((text: string) => string) | undefined): unknown {
	const masked = maskStructuredDetailsForSecrets(details, masker);
	if (!masked.ok || masked.details === details) return details;
	return masked.details;
}

export type CompletionTextRedaction = { ok: true; text: string } | { ok: false; message: string };

export interface CompletionRedactionPlan {
	readonly redact?: (text: string) => string;
	readonly carryLines: number;
	readonly holdAll: boolean;
}

export type CompletionRedactionResolution =
	| { ok: true; plan: CompletionRedactionPlan }
	| { ok: false; message: string };

/** Resolve the same completion-time secret union and stream-hold policy used by streaming redaction. */
export async function resolveCompletionRedaction(
	settings: Settings | undefined,
	options?: { snapshot?: OutboundSecretSnapshot; admissionFailed?: boolean },
): Promise<CompletionRedactionResolution> {
	const snapshot = mergeOutboundSecretSnapshots(options?.snapshot, activeOutputSecretSnapshot());
	const admissionFailed = options?.admissionFailed === true || activeOutputRedactionFailed();
	const secretsActive =
		admissionFailed || settings?.get("secrets.enabled") === true || (snapshot?.entries.length ?? 0) > 0;
	if (!secretsActive) return { ok: true, plan: { carryLines: 0, holdAll: false } };
	if (admissionFailed || !settings) {
		return { ok: false, message: "[output withheld: secret redaction failed]" };
	}
	try {
		const plan = await createOutboundRedactionPlan(settings, snapshot);
		return {
			ok: true,
			plan: plan
				? { redact: plan.redact, carryLines: plan.carryLines, holdAll: plan.holdAll }
				: { carryLines: 0, holdAll: false },
		};
	} catch {
		return { ok: false, message: "[output withheld: secret redaction failed]" };
	}
}

export async function redactCompletionText(
	settings: Settings | undefined,
	text: string,
	options?: { snapshot?: OutboundSecretSnapshot; admissionFailed?: boolean },
): Promise<CompletionTextRedaction> {
	const resolution = await resolveCompletionRedaction(settings, options);
	if (!resolution.ok) return resolution;
	if (!resolution.plan.redact) return { ok: true, text };
	try {
		const masked = resolution.plan.redact(text);
		if (lineBreakLayout(masked) !== lineBreakLayout(text)) {
			return { ok: false, message: "[output withheld: secret redaction changed line layout]" };
		}
		return { ok: true, text: masked };
	} catch {
		return { ok: false, message: "[output withheld: secret redaction failed]" };
	}
}

function replaceResultText(result: AgentToolResult, text: string): AgentToolResult {
	const content: (TextContent | ImageContent)[] = [];
	let replaced = false;
	for (const block of result.content) {
		if (block.type === "text") {
			if (!replaced) {
				content.push({ type: "text", text });
				replaced = true;
			}
		} else {
			content.push(block);
		}
	}
	if (!replaced) content.push({ type: "text", text });
	const details = replaceDisplayContent(result.details, text);
	return {
		...result,
		content,
		...(details === result.details ? {} : { details: details as AgentToolResult["details"] }),
	};
}

function preserveGillFailureNotice(source: AgentToolResult, target: AgentToolResult): AgentToolResult {
	const notice = (source as AgentToolResult & { [kGillFailureNotice]?: string })[kGillFailureNotice];
	if (notice !== undefined) {
		Object.defineProperty(target, kGillFailureNotice, {
			value: notice,
			enumerable: false,
			configurable: true,
		});
	}
	return target;
}

function maskResultForSecrets(
	result: AgentToolResult,
	masker: ((text: string) => string) | undefined,
	secretsLoadFailed: boolean,
): AgentToolResult {
	if (!masker && !secretsLoadFailed) return result;
	if (secretsLoadFailed) return withheldSecretResult(result, "redaction-failed");
	const content: (TextContent | ImageContent)[] = [];
	for (const block of result.content) {
		if (block.type !== "text") {
			content.push(block);
			continue;
		}
		const masked = maskResultTextForSecrets(block.text, masker, secretsLoadFailed);
		if (!masked.ok) return withheldSecretResult(result, masked.reason);
		content.push({ ...block, text: masked.text });
	}
	const details = maskStructuredDetailsForSecrets(result.details, masker);
	if (!details.ok) return withheldSecretResult(result, details.reason);
	return preserveGillFailureNotice(result, {
		...result,
		content,
		...(details.details === result.details ? {} : { details: details.details as AgentToolResult["details"] }),
	});
}

function scrubWithheldValue(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === "string") return value.length > 0 ? "[withheld]" : value;
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[withheld]";
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map(item => scrubWithheldValue(item, seen));
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, scrubWithheldValue(item, seen)]),
		);
	} finally {
		seen.delete(value);
	}
}

function withheldSecretResult(result: AgentToolResult, reason: SecretMaskReason): AgentToolResult {
	const message =
		reason === "layout-change"
			? "[output withheld: secret redaction changed line layout]"
			: reason === "too-large"
				? "[output withheld: secret-redacted output exceeds the artifact size limit]"
				: "[output withheld: secret redaction failed]";
	const base = replaceResultText(result, message);
	const originalDetails = result.details as Record<string, unknown> | undefined;
	const originalMeta = originalDetails?.meta as OutputMeta | undefined;
	const cleanMeta: OutputMeta = { redactionFailed: true };
	if (originalMeta && typeof originalMeta === "object") {
		for (const [key, value] of Object.entries(originalMeta)) {
			if (key === "truncation" || key === "shaping" || key === "gill" || key === "spotlight") continue;
			(cleanMeta as Record<string, unknown>)[key] = scrubWithheldValue(value, new WeakSet<object>());
		}
		const originalGill = originalMeta.gill as unknown;
		if (originalGill && typeof originalGill === "object") {
			cleanMeta.gill = withheldGillDecision(originalGill) as OutputMeta["gill"];
		}
	}
	const nextDetails: Record<string, unknown> = {};
	const baseDetails = base.details as Record<string, unknown> | undefined;
	if (baseDetails && "displayContent" in baseDetails) {
		nextDetails.displayContent = baseDetails.displayContent;
	}
	if (originalMeta) nextDetails.meta = cleanMeta;
	return {
		...base,
		details: nextDetails as AgentToolResult["details"],
	};
}

async function spillLargeResultToArtifact(
	result: AgentToolResult,
	toolName: string,
	context: AgentToolContext | undefined,
	plainSecrets: readonly string[] | undefined,
	artifactMasker?: (text: string) => string,
	secretsLoadFailed = false,
): Promise<AgentToolResult> {
	if (toolName === "read" && (result.details as { spillEligible?: boolean } | undefined)?.spillEligible !== true) {
		return result;
	}
	if ((result.details as { meta?: OutputMeta } | undefined)?.meta?.shaping) return result;
	if (hasGillExhaustiveProjection(result.details)) return result;

	const artifactCapability = artifactCapabilityForContext(context);
	if (!artifactCapability) return result;
	const { threshold, readThreshold, tailLines } = getSpillConfig(context?.settings);
	const { headBytes, tailBytes } = resolveInlineExcerptBudgets(result, context?.settings);
	// `read` manages its own per-range truncation, but the combined multi-range
	// output has no cap — enforce a read-specific (higher) combined threshold
	// instead of exempting read entirely. 0 disables read spill (backstop only).
	const effectiveThreshold = toolName === "read" ? readThreshold : threshold;
	if (effectiveThreshold <= 0) return result;

	// Skip if tool already saved an artifact or already reported a terminal save failure.
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	if (existingMeta?.truncation?.artifactId || existingMeta?.truncation?.artifactFailureDiagnostic) return result;

	// Measure total text content
	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && block.text) {
			textParts.push(block.text);
		}
	}
	if (textParts.length === 0) return result;

	const rawFullText = textParts.length === 1 ? textParts[0] : textParts.join("\n");
	if (Buffer.byteLength(rawFullText, "utf-8") <= effectiveThreshold) return result;
	const maskedFull = maskResultTextForSecrets(rawFullText, artifactMasker, secretsLoadFailed);
	if (!maskedFull.ok) return withheldSecretResult(result, maskedFull.reason);
	const fullText = maskedFull.text;

	const { id: artifactId, failure } = await saveToolOutput(artifactCapability, fullText, toolName);
	if (failure)
		return inlineExcerpt(
			result,
			rawFullText,
			context?.settings,
			undefined,
			plainSecrets,
			artifactMasker,
			secretsLoadFailed,
			failure,
		);
	if (!artifactId) {
		if (!artifactMasker && !secretsLoadFailed) return result;
		return replaceResultText(result, fullText);
	}

	// Truncate: middle elision when a head budget is configured, otherwise tail-only.
	const useMiddle = headBytes > 0;
	const truncated = useMiddle
		? truncateMiddle(fullText, {
				maxBytes: headBytes + tailBytes,
				maxLines: tailLines * 2,
				maxHeadBytes: headBytes,
				maxHeadLines: tailLines,
			})
		: truncateTailKeepingUntrustedFence(fullText, {
				maxBytes: tailBytes,
				maxLines: tailLines,
			});

	// Rebuild content preserving original block order while replacing text content.
	const newContent: (TextContent | ImageContent)[] = [];
	let textReplaced = false;
	for (const block of result.content) {
		if (block.type === "text") {
			// Replace the first text block with truncated content, keep subsequent blocks in order.
			if (!textReplaced) {
				newContent.push({ type: "text", text: truncated.content });
				textReplaced = true;
			}
		} else {
			newContent.push(block);
		}
	}
	// If there was no text block (edge case), add the truncated text at the end.
	if (!textReplaced) {
		newContent.push({ type: "text", text: truncated.content });
	}

	// Build truncation meta
	const outputLines = truncated.outputLines ?? truncated.totalLines;
	const outputBytes = truncated.outputBytes ?? truncated.totalBytes;
	let truncationMeta: TruncationMeta;
	if (truncated.truncatedBy === "middle") {
		const elidedLines = truncated.elidedLines ?? Math.max(0, truncated.totalLines - outputLines);
		const elidedBytes = truncated.elidedBytes ?? Math.max(0, truncated.totalBytes - outputBytes);
		const keptLines = Math.max(0, outputLines - 1); // -1 for marker line
		const headLines = Math.ceil(keptLines / 2);
		const tailLineCount = keptLines - headLines;
		truncationMeta = {
			direction: "middle",
			truncatedBy: "middle",
			totalLines: truncated.totalLines,
			totalBytes: truncated.totalBytes,
			outputLines,
			outputBytes,
			maxBytes: headBytes + tailBytes,
			headRange: headLines > 0 ? { start: 1, end: headLines } : undefined,
			tailRange:
				tailLineCount > 0
					? { start: truncated.totalLines - tailLineCount + 1, end: truncated.totalLines }
					: undefined,
			elidedLines,
			elidedBytes,
			artifactId,
		};
	} else {
		const shownStart = truncated.totalLines - outputLines + 1;
		truncationMeta = {
			direction: "tail",
			truncatedBy: truncated.truncatedBy ?? "bytes",
			totalLines: truncated.totalLines,
			totalBytes: truncated.totalBytes,
			outputLines,
			outputBytes,
			maxBytes: tailBytes,
			shownRange: { start: shownStart, end: truncated.totalLines },
			artifactId,
		};
	}

	const { noticeOverride: _noticeOverride, ...existingBaseMeta } = existingMeta ?? {};
	const newMeta: OutputMeta = { ...existingBaseMeta, truncation: truncationMeta };
	const newDetails = { ...(result.details ?? {}), meta: newMeta };

	const spilled = {
		...result,
		content: newContent,
		details: maskDisplayContentDetails(newDetails, artifactMasker) as AgentToolResult["details"],
	};
	if (artifactMasker !== undefined || secretsLoadFailed) {
		Object.defineProperty(spilled, kSpillSavedMaskedArtifact, {
			value: true,
			enumerable: false,
			configurable: true,
		});
	}
	return spilled;
}

const BODY_TRUNCATION_FOOTER_KEY = "__bodyTruncationFooter";

function stripBodyOwnedTruncationFooter(text: string, details: unknown): string {
	const footer = (details as { [BODY_TRUNCATION_FOOTER_KEY]?: unknown } | undefined)?.[BODY_TRUNCATION_FOOTER_KEY];
	if (typeof footer !== "string" || footer.length === 0) return text;
	const trimmedText = text.trimEnd();
	const trimmedFooter = footer.trim();
	if (!trimmedText.endsWith(trimmedFooter)) return text;
	return trimmedText.slice(0, -trimmedFooter.length).trimEnd();
}

/**
 * Absolute inline-size backstop enforced after {@link spillLargeResultToArtifact}.
 *
 * The threshold-based spill above has escape hatches: it skips ineligible `read`
 * results and results that already carry an `artifactId` (a tool may set
 * partial truncation meta yet still emit oversized inline text). This backstop
 * closes those gaps: when `tools.maxInlineResultBytes` is configured (> 0), any
 * final result whose inline text exceeds the cap is force-saved to an artifact
 * (reusing an existing artifactId to avoid double-artifacting) and truncated to a
 * head+tail view that fits the cap. Defaults to 12 KB, chosen by the live
 * tool-result A/B in #5945; a 0 cap, or a context that cannot store an
 * artifact, returns the result untouched. The cap itself is shared by every
 * tool; the head and tail inside it are each capped by the result's own
 * retention budgets (`tools.bashOutput*Bytes` for Bash output,
 * `tools.artifact*Bytes` otherwise), so a 1 KB Bash tail stays 1 KB even when
 * the cap would allow more.
 */
async function enforceInlineResultBackstop(
	result: AgentToolResult,
	toolName: string,
	context: AgentToolContext | undefined,
	plainSecrets: readonly string[] | undefined,
	artifactMasker?: (text: string) => string,
	secretsLoadFailed = false,
): Promise<AgentToolResult> {
	const { maxInlineBytes } = getSpillConfig(context?.settings);
	if (maxInlineBytes <= 0) return result;
	if ((result.details as { meta?: OutputMeta } | undefined)?.meta?.shaping) return result;
	if (hasGillExhaustiveProjection(result.details)) return result;

	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && block.text) {
			textParts.push(block.text);
		}
	}
	if (textParts.length === 0) return result;

	const renderedText = textParts.length === 1 ? textParts[0] : textParts.join("\n");
	const rawFullText = stripBodyOwnedTruncationFooter(renderedText, result.details);
	if (Buffer.byteLength(rawFullText, "utf-8") <= maxInlineBytes) return result;
	const maskedFull = maskResultTextForSecrets(rawFullText, artifactMasker, secretsLoadFailed);
	if (!maskedFull.ok) return withheldSecretResult(result, maskedFull.reason);
	const fullText = maskedFull.text;

	// Reuse an existing artifact (avoid double-artifacting); otherwise save the
	// full output so the truncated view keeps a reference to the complete text.
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	const spillSavedMaskedArtifact =
		(result as AgentToolResult & { [kSpillSavedMaskedArtifact]?: boolean })[kSpillSavedMaskedArtifact] === true;
	const mayReuseExisting = spillSavedMaskedArtifact || (!artifactMasker && !secretsLoadFailed);
	let artifactId = mayReuseExisting ? existingMeta?.truncation?.artifactId : undefined;
	const artifactCapability = artifactCapabilityForContext(context);
	if (!artifactId && existingMeta?.truncation?.artifactFailureDiagnostic) {
		return inlineExcerpt(
			result,
			rawFullText,
			context?.settings,
			undefined,
			plainSecrets,
			artifactMasker,
			secretsLoadFailed,
		);
	}
	if (!artifactId && artifactCapability) {
		const saved = await saveToolOutput(artifactCapability, fullText, toolName);
		if (saved.failure)
			return inlineExcerpt(
				result,
				rawFullText,
				context?.settings,
				undefined,
				plainSecrets,
				artifactMasker,
				secretsLoadFailed,
				saved.failure,
			);
		artifactId = saved.id;
	}
	// Without an artifact the elided text would be unrecoverable (e.g. standalone
	// `gjc read` has no session store), so an uncapped result beats silent loss.
	if (!artifactId) {
		if (!artifactMasker && !secretsLoadFailed) return result;
		return replaceResultText(result, fullText);
	}

	return inlineExcerpt(
		result,
		rawFullText,
		context?.settings,
		artifactId,
		plainSecrets,
		artifactMasker,
		secretsLoadFailed,
	);
}

export function bashArtifactSaveFailureNotice(diagnostic: string): string {
	return `Bash output artifact save failed: ${diagnostic.replace(/^(?:failed|unavailable):\s*/u, "")}`;
}

export function hasBashArtifactFailureNotice(text: string, diagnostic: string | undefined): boolean {
	if (!diagnostic) return false;
	const normalized = diagnostic.replace(/^(?:failed|unavailable):\s*/u, "");
	return (
		text.includes(bashArtifactSaveFailureNotice(diagnostic)) ||
		text.includes(`Bash output artifact writer failed: ${normalized}`) ||
		(diagnostic.startsWith("unavailable:") && text.includes(`Bash output artifact unavailable: ${normalized}`))
	);
}

// Without an ID, preserve the storage failure and mask secrets before truncating.
function inlineExcerpt(
	result: AgentToolResult,
	text: string,
	settings: Settings | undefined,
	artifactId: string | undefined,
	plainSecrets?: readonly string[],
	artifactMasker?: (text: string) => string,
	secretsLoadFailed = false,
	failure?: string,
): AgentToolResult {
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	const { maxInlineBytes: configuredCap, tailLines } = getSpillConfig(settings);
	const cap = configuredCap > 0 ? Math.floor(configuredCap) : configuredCap;
	const budgets = resolveInlineExcerptBudgets(result, settings);
	const headBytes = Math.floor(budgets.headBytes);
	const tailBytes = Math.floor(budgets.tailBytes);
	// Mask before cutting so a partial secret cannot bypass downstream redaction.
	let fullText = text;
	if (artifactMasker || secretsLoadFailed) {
		const masked = maskResultTextForSecrets(text, artifactMasker, secretsLoadFailed);
		if (!masked.ok) return withheldSecretResult(result, masked.reason);
		fullText = masked.text;
	} else if (plainSecrets) {
		fullText = maskExcerptSecrets(text, plainSecrets);
	}
	let maxInlineBytes = cap;
	if (!artifactId) {
		// Include the failure notice in the budget, even for a tail-only excerpt.
		maxInlineBytes = Math.max(0, Math.min(cap || Infinity, headBytes + tailBytes) - 256);
	}

	// Budget head+tail below the cap, reserving room for the elision marker so the
	// composed `<head>\n<marker>\n<tail>` view never exceeds the configured cap.
	// Each side is also capped by the result's own retention budget, so the shared
	// cap only ever shrinks an excerpt, never widens it past what the tool keeps.
	const MARKER_RESERVE = 256;
	const budget = maxInlineBytes - MARKER_RESERVE;
	const headBudget = Math.max(0, Math.min(headBytes, Math.floor(budget / 2)));
	const tailBudget = Math.max(0, Math.min(tailBytes, budget - headBudget));
	const tailOnlyBytes = Math.min(maxInlineBytes, tailBytes);
	const useMiddle = headBudget > 0 && (artifactId !== undefined || !fullText.includes(UNTRUSTED_FENCE_OPEN));
	let truncated = useMiddle
		? truncateMiddle(fullText, {
				maxBytes: headBudget + tailBudget,
				maxLines: tailLines * 2,
				maxHeadBytes: headBudget,
				maxHeadLines: tailLines,
			})
		: truncateTailKeepingUntrustedFence(fullText, { maxBytes: tailOnlyBytes, maxLines: tailLines });

	// Defensive clamp: guarantee the contract even for pathological marker sizes.
	if (Buffer.byteLength(truncated.content, "utf-8") > maxInlineBytes) {
		truncated = truncateTailKeepingUntrustedFence(fullText, { maxBytes: tailOnlyBytes, maxLines: tailLines });
	}

	// Rebuild content preserving original block order while replacing text content.
	const newContent: (TextContent | ImageContent)[] = [];
	let textReplaced = false;
	for (const block of result.content) {
		if (block.type === "text") {
			// Replace the first text block with truncated content, keep subsequent blocks in order.
			if (!textReplaced) {
				newContent.push({ type: "text", text: truncated.content });
				textReplaced = true;
			}
		} else {
			newContent.push(block);
		}
	}
	// If there was no text block (edge case), add the truncated text at the end.
	if (!textReplaced) {
		newContent.push({ type: "text", text: truncated.content });
	}

	const outputLines = truncated.outputLines ?? truncated.totalLines;
	const outputBytes = truncated.outputBytes ?? truncated.totalBytes;

	// If a prior truncation exists from spillLargeResultToArtifact (not from tool-owned window
	// metadata like read with explicit ranges), preserve its totals instead of using the
	// intermediate truncated view's totals. The intermediate view was already truncated by the
	// spill step, so its totalLines/totalBytes do not reflect the original full output.
	// Tool-owned windows have different semantics: totalLines is file-relative but totalBytes
	// are window-relative, and they include a nextOffset for pagination. We must keep them as-is
	// and only update outputLines/outputBytes to reflect the new backstop truncation level.
	const priorTruncation = existingMeta?.truncation;
	// Detect tool-owned window metadata by checking for nextOffset (present in read windows).
	// The read tool produces nextOffset for pagination, which must survive the backstop.
	const isToolOwnedWindow = priorTruncation?.nextOffset !== undefined;
	// Preserve prior totals when they exist (either from spill or tool-owned window).
	// The backstop's truncated view has reduced totalLines/totalBytes that don't reflect
	// the original full output or window.
	const realTotalLines = priorTruncation?.totalLines ?? truncated.totalLines;
	const realTotalBytes = priorTruncation?.totalBytes ?? truncated.totalBytes;
	const elidedLines = Math.max(0, realTotalLines - outputLines);
	const elidedBytes = Math.max(0, realTotalBytes - outputBytes);

	const nextOffsetProp =
		isToolOwnedWindow && priorTruncation?.nextOffset !== undefined ? { nextOffset: priorTruncation.nextOffset } : {};
	const diagnostic = priorTruncation?.artifactFailureDiagnostic ?? failure;
	const priorArtifactFailureDiagnostic =
		diagnostic && plainSecrets ? maskExcerptSecrets(diagnostic, plainSecrets) : diagnostic;
	const priorArtifactFailureNoticeText =
		priorTruncation?.artifactFailureNoticeText && plainSecrets
			? maskExcerptSecrets(priorTruncation.artifactFailureNoticeText, plainSecrets)
			: priorTruncation?.artifactFailureNoticeText;
	// Preserve structured producer ownership only while the exact trusted notice suffix survives.
	let retainedFailureNotice = false;
	if (priorTruncation?.artifactFailureNoticeOwner === "body" && priorArtifactFailureNoticeText !== undefined) {
		const trustedStart = fullText.lastIndexOf(priorArtifactFailureNoticeText);
		retainedFailureNotice = trustedStart >= 0 && truncated.content.endsWith(fullText.slice(trustedStart));
	}
	const artifactFailureNoticeOwnerProp = retainedFailureNotice
		? {
				artifactFailureNoticeOwner: "body" as const,
				artifactFailureNoticeText: priorArtifactFailureNoticeText,
			}
		: {};

	const truncationMeta: TruncationMeta =
		truncated.truncatedBy === "middle"
			? {
					direction: "middle",
					truncatedBy: "middle",
					totalLines: realTotalLines,
					totalBytes: realTotalBytes,
					outputLines,
					outputBytes,
					maxBytes: maxInlineBytes,
					headRange: undefined,
					tailRange: undefined,
					elidedLines,
					elidedBytes,
					artifactId,
					...nextOffsetProp,
					...artifactFailureNoticeOwnerProp,
				}
			: {
					direction: "tail",
					truncatedBy: truncated.truncatedBy ?? "bytes",
					totalLines: realTotalLines,
					totalBytes: realTotalBytes,
					outputLines,
					outputBytes,
					maxBytes: maxInlineBytes,
					shownRange: { start: realTotalLines - outputLines + 1, end: realTotalLines },
					artifactId,
					...nextOffsetProp,
					...artifactFailureNoticeOwnerProp,
				};

	const priorCut =
		priorTruncation !== undefined &&
		(priorTruncation.totalBytes !== priorTruncation.outputBytes ||
			priorTruncation.totalLines !== priorTruncation.outputLines);
	const renderedCut = existingMeta?.retention === "bash" && (priorCut || truncated.truncated);
	if (renderedCut) {
		// A tail containing a link, blank line and terminal notices can be
		// longer in lines than the original command. Only bytes are known.
		truncationMeta.rangeBase = "rendered";
		delete truncationMeta.shownRange;
	}
	if (artifactId && artifactId === priorTruncation?.artifactId) {
		const omitted = priorTruncation.artifactTruncatedBytes;
		if (omitted !== undefined) truncationMeta.artifactTruncatedBytes = omitted;
		const reference = omitted ? formatArtifactReference(artifactId, omitted) : `artifact://${artifactId}`;
		if (
			(priorTruncation.noticeOwner === "body" || priorTruncation.artifactReferenceOwner === "body") &&
			truncated.content.includes(reference)
		) {
			truncationMeta.artifactReferenceOwner = "body";
		}
	}
	if (
		!renderedCut &&
		!truncated.truncated &&
		priorTruncation?.noticeOwner === "body" &&
		(!artifactId || truncationMeta.artifactReferenceOwner === "body") &&
		(!priorArtifactFailureDiagnostic || truncationMeta.artifactFailureNoticeOwner === "body")
	) {
		truncationMeta.noticeOwner = "body";
		// Redaction alone may shrink the entire result below the cap.
		if (!priorCut) {
			truncationMeta.totalBytes = outputBytes;
			truncationMeta.totalLines = outputLines;
			delete truncationMeta.shownRange;
		}
	}
	const artifactFailureDiagnostic =
		artifactId === undefined
			? (priorArtifactFailureDiagnostic ?? "no artifact reference is available")
			: priorArtifactFailureDiagnostic;
	if (artifactFailureDiagnostic !== undefined) truncationMeta.artifactFailureDiagnostic = artifactFailureDiagnostic;
	const { noticeOverride: _noticeOverride, ...existingBaseMeta } = existingMeta ?? {};
	const newMeta: OutputMeta = { ...existingBaseMeta, truncation: truncationMeta };
	const newDetails = { ...(result.details ?? {}), meta: newMeta };
	return {
		...result,
		content: newContent,
		details: maskDisplayContentDetails(newDetails, artifactMasker) as AgentToolResult["details"],
	};
}

// =============================================================================
// Tool wrapper
// =============================================================================

export interface OutputRedaction {
	plainSecrets: readonly string[] | undefined;
	/** Masks every configured secret type (plain and regex) while preserving line mapping. */
	artifactMasker: ((text: string) => string) | undefined;
	/** Whether any configured secret regex can span line or window boundaries. */
	hasRegex: boolean;
	/** True when secret loading failed or produced entries without a full-source masker. */
	redactionIncomplete: boolean;
	/** Stable tool-start secrets for the Gill scorer and call context. */
	gillSecretSnapshot: OutboundSecretSnapshot | undefined;
	/** True when secrets are enabled and loading/parsing failed; Gill must fail closed. */
	secretsLoadFailed: boolean;
}

export async function outputRedactionFor(settings: Settings): Promise<OutputRedaction> {
	const { collectEnvSecrets, createLinePreservingSecretRedactor, loadSecretsWithStatus } = await import("../secrets");
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	const entries = [...loaded.entries, ...collectEnvSecrets()];
	const plain: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "plain" || entry.content.length === 0) continue;
		for (const value of [entry.content, sanitizeText(entry.content)]) {
			if (value.length === 0 || seen.has(value)) continue;
			seen.add(value);
			plain.push(value);
		}
	}
	let artifactMasker: ((text: string) => string) | undefined;
	let secretsLoadFailed = loaded.failed;
	let hasRegex = false;
	if (!loaded.failed && entries.length > 0) {
		try {
			const redactor = createLinePreservingSecretRedactor(entries);
			if (redactor.hasSecrets()) {
				artifactMasker = (text: string) => redactor.redact(text);
				hasRegex = redactor.hasRegex();
			}
		} catch {
			artifactMasker = undefined;
			secretsLoadFailed = true;
			hasRegex = false;
		}
	}
	return {
		plainSecrets: plain.length > 0 ? plain : undefined,
		artifactMasker,
		hasRegex,
		redactionIncomplete: secretsLoadFailed || (entries.length > 0 && artifactMasker === undefined),
		gillSecretSnapshot: secretsLoadFailed ? undefined : { entries: [...entries] },
		secretsLoadFailed,
	};
}

function lineBreakLayout(text: string): string {
	return text.match(/\r\n|[\r\n\u2028\u2029]/gu)?.join("\u0000") ?? "";
}

function countNewlineCharacters(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
	return count;
}

function singleShapeableText(content: readonly (TextContent | ImageContent)[]): string | undefined {
	let text: string | undefined;
	for (const block of content) {
		if (block.type !== "text") return undefined;
		if (text !== undefined) return undefined;
		text = block.text;
	}
	return text && text.length > 0 ? text : undefined;
}

/** Build truthful truncation metadata for an artifact-complete Gill-shaped result. */
export function gillShapedTruncationMeta(input: {
	artifactId: string;
	shape: GillShapingMeta;
	totalBytes: number;
	outputBytes: number;
}): TruncationMeta {
	return {
		direction: "middle",
		truncatedBy: "middle",
		totalLines: input.shape.totalLines,
		totalBytes: input.totalBytes,
		outputLines: input.shape.keptLines,
		outputBytes: input.outputBytes,
		elidedLines: Math.max(0, input.shape.totalLines - input.shape.keptLines),
		artifactId: input.artifactId,
		// Gap markers in the shaped body already carry the omitted ranges and artifact reference.
		noticeOwner: "body",
	};
}

function prepareMaskedGillArtifactText(
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	maxBytes: number,
): string | undefined {
	const savedText = artifactMasker ? artifactMasker(original) : original;
	if (artifactMasker && lineBreakLayout(savedText) !== lineBreakLayout(original)) {
		return undefined;
	}
	// Never let saveArtifact truncate a masked copy while markers claim it is complete.
	if (Buffer.byteLength(savedText, "utf-8") > maxBytes) return undefined;
	return savedText;
}

export async function saveMaskedGillArtifact(
	capability: Pick<SessionArtifactCapability, "saveArtifact">,
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	toolName: string,
	maxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
): Promise<string | undefined> {
	try {
		const savedText = prepareMaskedGillArtifactText(original, artifactMasker, maxBytes);
		if (savedText === undefined) return undefined;
		return await capability.saveArtifact(savedText, toolName);
	} catch {
		return undefined;
	}
}

function attachGillDecision(result: AgentToolResult, decision: GillDecisionMeta): AgentToolResult {
	const existingDetails = result.details as { meta?: OutputMeta } | undefined;
	return preserveGillFailureNotice(result, {
		...result,
		details: {
			...(result.details ?? {}),
			meta: { ...(existingDetails?.meta ?? {}), gill: decision },
		},
	});
}

interface MaskedGillPublication {
	artifactId?: string;
	failure?: string;
}

async function publishMaskedGillArtifact(
	publication: SessionArtifactPublication | undefined,
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	toolName: string,
	maxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
): Promise<MaskedGillPublication> {
	try {
		const savedText = prepareMaskedGillArtifactText(original, artifactMasker, maxBytes);
		if (savedText === undefined) return {};
		if (!publication) return { failure: "no artifact reference is available" };
		const outcome = await awaitBoundedArtifactOperation(() => publication(savedText, toolName), "tool-result");
		if (outcome.status === "settled") return outcome.value ? { artifactId: outcome.value } : {};
		if (outcome.status === "timed-out")
			return {
				failure: `save timed out after ${DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS}ms; no artifact reference is available`,
			};
		if (outcome.status === "busy") return { failure: "save capacity exhausted; no artifact reference is available" };
	} catch {
		// Do not expose private paths or other publisher errors in the result.
	}
	return { failure: "no artifact reference is available" };
}

function gillFailureMeta(
	meta: OutputMeta | undefined,
	originalText: string,
	outputText: string,
	suffix: string,
): OutputMeta {
	const outputBytes = Buffer.byteLength(outputText, "utf-8");
	const outputLines = outputText.length === 0 ? 0 : countNewlineCharacters(outputText) + 1;
	const suffixBytes = Buffer.byteLength(suffix, "utf-8");
	const suffixLines = suffix.length === 0 ? 0 : countNewlineCharacters(suffix) + (originalText.length === 0 ? 1 : 0);
	const { noticeOverride: _noticeOverride, ...baseMeta } = meta ?? {};
	if (meta?.truncation) {
		const prior = meta.truncation;
		return {
			...baseMeta,
			truncation: {
				direction: "tail",
				rangeBase: "rendered",
				truncatedBy: "bytes",
				...(prior.noticeOwner !== undefined ? { noticeOwner: prior.noticeOwner } : {}),
				totalLines: Math.max(prior.totalLines + suffixLines, outputLines),
				totalBytes: Math.max(prior.totalBytes + suffixBytes, outputBytes),
				outputLines,
				outputBytes,
				...(prior.artifactId !== undefined ? { artifactId: prior.artifactId } : {}),
				...(prior.artifactTruncatedBytes !== undefined
					? { artifactTruncatedBytes: prior.artifactTruncatedBytes }
					: {}),
				...(prior.artifactFailureDiagnostic !== undefined
					? { artifactFailureDiagnostic: prior.artifactFailureDiagnostic }
					: {}),
				...(prior.artifactReferenceOwner !== undefined
					? { artifactReferenceOwner: prior.artifactReferenceOwner }
					: {}),
				...(prior.artifactFailureNoticeOwner !== undefined
					? { artifactFailureNoticeOwner: prior.artifactFailureNoticeOwner }
					: {}),
				...(prior.artifactFailureNoticeText !== undefined
					? { artifactFailureNoticeText: prior.artifactFailureNoticeText }
					: {}),
			},
		};
	}
	const fullText = `${originalText}${suffix}`;
	const totalBytes = Math.max(Buffer.byteLength(fullText, "utf-8"), outputBytes);
	const totalLines = Math.max(fullText.length === 0 ? 0 : countNewlineCharacters(fullText) + 1, outputLines);
	return {
		...baseMeta,
		truncation: {
			direction: "tail",
			rangeBase: "rendered",
			truncatedBy: "bytes",
			totalLines,
			totalBytes,
			outputLines,
			outputBytes,
		},
	};
}

function appendGillArtifactFailure(
	result: AgentToolResult,
	failure: string,
	settings: Settings | undefined,
): AgentToolResult {
	const notice = `Artifact storage failed: ${failure}`;
	const suffix = `\n\n${notice}`;
	const cap = getSpillConfig(settings).maxInlineBytes;
	const content = [...result.content];
	const markNotice = (value: AgentToolResult, text: string): AgentToolResult => {
		Object.defineProperty(value, kGillFailureNotice, { value: text, enumerable: false, configurable: true });
		return value;
	};
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i];
		if (block?.type === "text") {
			const appended = appendInlineSuffixWithinCap(block.text, suffix, cap);
			content[i] = { ...block, text: appended.text };
			const renderedNotice = appended.suffixText.startsWith("\n\n")
				? appended.suffixText.slice(2)
				: appended.suffixText;
			const details =
				result.details && typeof result.details === "object"
					? (result.details as Record<string, unknown>)
					: undefined;
			const existingMeta =
				details?.meta && typeof details.meta === "object" ? (details.meta as OutputMeta) : undefined;
			if (appended.body === block.text) {
				if (existingMeta?.truncation !== undefined) {
					const meta = gillFailureMeta(existingMeta, block.text, appended.text, suffix);
					return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
				}
				if (existingMeta?.noticeOverride !== undefined) {
					const { noticeOverride: _noticeOverride, ...meta } = existingMeta;
					return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
				}
				return markNotice({ ...result, content }, renderedNotice);
			}
			const meta = gillFailureMeta(existingMeta, block.text, appended.text, suffix);
			return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
		}
	}
	const pushed =
		cap > 0 && Buffer.byteLength(notice, "utf-8") > cap ? truncateHeadBytes(notice, Math.floor(cap)).text : notice;
	content.push({ type: "text", text: pushed });
	return markNotice({ ...result, content }, pushed);
}

async function shapeSearchResultWithGill(args: {
	result: AgentToolResult;
	sourceText: string;
	toolName: string;
	toolCallId: string;
	params: unknown;
	signal: AbortSignal | undefined;
	context: AgentToolContext | undefined;
	settings: Settings;
	artifactMasker?: (text: string) => string;
	sourceAlreadyTruncated?: boolean;
	columnTruncated?: boolean;
	secretsActive?: boolean;
	secretSnapshot?: OutboundSecretSnapshot;
}): Promise<{ result: AgentToolResult; decision: GillDecisionMeta }> {
	const {
		result,
		sourceText,
		toolName,
		context,
		settings,
		artifactMasker,
		sourceAlreadyTruncated,
		columnTruncated,
		secretsActive,
	} = args;
	const sourceBytes = Buffer.byteLength(sourceText, "utf-8");
	const config = resolveGillConfig(settings);
	const triggerBytes = config ? gillTriggerBytes(config, "search") : GILL_SEARCH_TRIGGER_BYTES;
	const decisionFallbackEnabled =
		config !== undefined && config.url === undefined && resolveGillDecisionConfig(settings) !== undefined;
	const stamp = (decision: GillDecisionMeta): GillDecisionMeta =>
		config ? { ...decision, ...gillConfigProof(config) } : decision;
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	const baselineBodyText = singleShapeableText(result.content);
	const baselineVisibleText = baselineBodyText ? baselineBodyText + formatOutputNotice(existingMeta) : sourceText;
	const baselineTokens = estimateTextTokensHeuristic(baselineVisibleText);
	const skip = (reason: GillSkipReason): { result: AgentToolResult; decision: GillDecisionMeta } => ({
		result,
		decision: stamp({
			version: 1,
			enabled: config !== undefined,
			stage: config === undefined ? "disabled" : "shaping",
			outcome: "skipped",
			reason,
			sourceBytes,
			triggerBytes,
			tokensBefore: baselineTokens,
			tokensAfter: baselineTokens,
			decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
		}),
	});
	// Search can cap output before the wrapper captures it; shaping would replace the
	// upstream truncation notice and publish an incomplete source as "full output".
	if (sourceAlreadyTruncated) return skip("truncated-source");
	// Native grep column cuts can split a secret before whole-source or per-item
	// redaction sees it, so outbound scoring cannot reliably mask those matches.
	if (columnTruncated && secretsActive) return skip("column-truncated");
	if (sourceBytes > DEFAULT_ARTIFACT_MAX_BYTES) return skip("too-large");
	if (existingMeta?.shaping) {
		return skip("already-shaped");
	}
	if (!baselineBodyText) return skip("not-eligible");
	if (existingMeta?.truncation?.artifactFailureDiagnostic && !existingMeta.truncation.artifactId)
		return skip("artifact-failure");
	if (!config) return skip("disabled");
	const { truncation: _baselineTruncation, noticeOverride: _noticeOverride, ...restMeta } = existingMeta ?? {};
	const postShapeNotice = formatOutputNotice(restMeta);
	const postShapeNoticeBytes = Buffer.byteLength(postShapeNotice, "utf-8");
	const exhaustiveBudget = resolveGillExhaustiveMaxInlineBytes(settings) - postShapeNoticeBytes;

	let branch: SessionEntry[] = [];
	try {
		branch = context?.sessionManager?.getBranch() ?? [];
	} catch {
		branch = [];
	}
	const callContext = buildGillCallContext({
		branch,
		toolName,
		toolCallId: args.toolCallId,
		params: args.params,
		redact: artifactMasker,
	});
	const capability = sessionArtifactCapability(context?.sessionManager);
	let gillPublication: SessionArtifactPublication | undefined;
	if (capability) {
		try {
			gillPublication = capability.captureArtifactPublication();
		} catch {
			gillPublication = undefined;
		}
	}

	if (config.exhaustiveEnabled && isExhaustiveRequest(callContext) && exhaustiveBudget > 0) {
		let exhaustiveMasker: ((text: string) => string) | undefined;
		if (settings.get("secrets.enabled") === true || (args.secretSnapshot?.entries.length ?? 0) > 0) {
			try {
				exhaustiveMasker = (await createOutboundRedactor(settings, args.secretSnapshot))?.redact;
			} catch {
				return skip("redaction-failed");
			}
		}
		let projectionSourceText = sourceText;
		if (exhaustiveMasker) {
			const masked = exhaustiveMasker(sourceText);
			if (lineBreakLayout(masked) !== lineBreakLayout(sourceText)) return skip("redaction-layout-change");
			if (Buffer.byteLength(masked, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) return skip("too-large");
			projectionSourceText = masked;
		}
		const projectionMasker = exhaustiveMasker ?? artifactMasker;
		const existingDisplayContent = (result.details as { displayContent?: unknown } | undefined)?.displayContent;
		let projectionDisplayContent = existingDisplayContent;
		if (exhaustiveMasker && typeof existingDisplayContent === "string") {
			const maskedDisplay = exhaustiveMasker(existingDisplayContent);
			if (lineBreakLayout(maskedDisplay) !== lineBreakLayout(existingDisplayContent)) {
				return skip("redaction-layout-change");
			}
			projectionDisplayContent = maskedDisplay;
		} else if (
			exhaustiveMasker &&
			existingDisplayContent &&
			typeof existingDisplayContent === "object" &&
			typeof (existingDisplayContent as { text?: unknown }).text === "string"
		) {
			const structured = existingDisplayContent as { text: string } & Record<string, unknown>;
			const maskedDisplayText = exhaustiveMasker(structured.text);
			if (lineBreakLayout(maskedDisplayText) !== lineBreakLayout(structured.text)) {
				return skip("redaction-layout-change");
			}
			projectionDisplayContent = { ...structured, text: maskedDisplayText };
		}
		const projectionResult = await buildExhaustiveProjection({
			sourceText: projectionSourceText,
			matchMode:
				toolName === "search" || toolName === "ast_grep"
					? "formatted-search"
					: toolName === "find"
						? "find-paths"
						: "all-lines",
			maxInlineBytes: exhaustiveBudget,
			signal: args.signal,
			...(capability
				? {
						saveArtifact: async (original: string): Promise<string | undefined> => {
							const saved = await publishMaskedGillArtifact(
								gillPublication,
								original,
								projectionMasker,
								toolName,
							);
							return saved.artifactId;
						},
					}
				: {}),
		});
		if (projectionResult.ok) {
			const projection = projectionResult.projection;
			const decision: GillDecisionMeta = stamp({
				version: 1,
				enabled: true,
				stage: "exhaustive",
				outcome: "projected",
				reason: projection.completeInOutput ? "complete-list" : "pageable-original",
				sourceBytes,
				triggerBytes,
				tokensBefore: estimateTextTokensHeuristic(baselineVisibleText),
				tokensAfter: estimateTextTokensHeuristic(projection.text + postShapeNotice),
				decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
				exhaustive: {
					matchedLines: projection.matchedLines,
					outputBytes: Buffer.byteLength(projection.text, "utf-8"),
					pageable: projection.pageable,
					...(projection.pages === undefined ? {} : { pages: projection.pages }),
					...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
					completeInOutput: projection.completeInOutput,
					...(projection.shownStartLine === undefined ? {} : { shownStartLine: projection.shownStartLine }),
					...(projection.shownEndLine === undefined ? {} : { shownEndLine: projection.shownEndLine }),
				},
				...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
			});
			const projectionLines = countTextLines(projection.text);
			const projectionBytes = Buffer.byteLength(projection.text, "utf-8");
			const pageableTruncation = projection.pageable
				? {
						direction: "head" as const,
						noticeOwner: "body" as const,
						truncatedBy: "lines" as const,
						totalLines: countTextLines(sourceText),
						totalBytes: sourceBytes,
						outputLines: projectionLines,
						outputBytes: projectionBytes,
						...(projection.shownStartLine === undefined || projection.shownEndLine === undefined
							? {}
							: { shownRange: { start: projection.shownStartLine, end: projection.shownEndLine } }),
						...(projection.artifactId === undefined ? {} : { artifactId: projection.artifactId }),
					}
				: undefined;
			const newMeta: OutputMeta = {
				...restMeta,
				...(pageableTruncation === undefined ? {} : { truncation: pageableTruncation }),
				gill: decision,
			};
			const newContent = result.content.map(block =>
				block.type === "text" ? { ...block, text: projection.text } : block,
			);
			const projectedDetails: Record<string, unknown> = { ...(result.details ?? {}), meta: newMeta };
			if (existingDisplayContent !== undefined) {
				projectedDetails.displayContent = projectionDisplayContent;
			}
			return {
				result: {
					...result,
					content: newContent,
					details: projectedDetails as AgentToolResult["details"],
				},
				decision,
			};
		}
	}

	const scorerSetup = await createGillScorerDetailed(settings, config, args.secretSnapshot, {
		...(context?.modelRegistry?.authStorage === undefined ? {} : { authStorage: context.modelRegistry.authStorage }),
		...(context?.credentialSessionId === undefined ? {} : { credentialSessionId: context.credentialSessionId }),
	});
	if (!scorerSetup.scorer) return skip(scorerSetup.failure ?? "scorer-error");
	const scorer = scorerSetup.scorer;
	const completionArtifactMasker = scorerSetup.redact ?? artifactMasker;
	const secretsEnabled = settings.get("secrets.enabled") === true;

	const existingArtifactId = existingMeta?.truncation?.artifactId;
	let gillSaveFailure: string | undefined;
	const outcome = await shapeGillResultDetailed({
		text: sourceText,
		baselineText: baselineVisibleText,
		baselineTruncated: existingMeta?.truncation !== undefined,
		visibleSuffix: postShapeNotice,
		toolKind: "search",
		context: callContext,
		scorer,
		signal: args.signal,
		minBytes: config.minBytes,
		guardsEnabled: config.guardsEnabled,
		exhaustiveEnabled: config.exhaustiveEnabled,
		artifact: {
			// A baseline artifact may hold unmasked output; while secret masking is active,
			// publish a fresh masked copy with the completion-time redactor.
			existingId: secretsEnabled || completionArtifactMasker ? undefined : existingArtifactId,
			save: capability
				? async original => {
						const saved = await publishMaskedGillArtifact(
							gillPublication,
							original,
							completionArtifactMasker,
							toolName,
						);
						if (saved.failure) gillSaveFailure = saved.failure;
						return saved.artifactId;
					}
				: undefined,
		},
	});
	const shaped = outcome.shaped;
	if (!shaped) {
		return {
			result: gillSaveFailure ? appendGillArtifactFailure(result, gillSaveFailure, settings) : result,
			decision: stamp(outcome.decision),
		};
	}

	const truncation = gillShapedTruncationMeta({
		artifactId: shaped.meta.artifactId,
		shape: shaped.meta,
		totalBytes: sourceBytes,
		outputBytes: Buffer.byteLength(shaped.text, "utf-8"),
	});
	const newMeta: OutputMeta = { ...restMeta, shaping: shaped.meta, truncation, gill: outcome.decision };
	const newContent = result.content.map(block => (block.type === "text" ? { ...block, text: shaped.text } : block));
	return {
		result: {
			...result,
			content: newContent,
			details: replaceDisplayContent(
				{ ...(result.details ?? {}), meta: newMeta },
				shaped.text,
			) as AgentToolResult["details"],
		},
		decision: stamp(outcome.decision),
	};
}

async function wrappedExecute(
	this: AgentTool & { [kUnwrappedExecute]: AgentToolExecFn },
	toolCallId: string,
	params: any,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback,
	context?: AgentToolContext,
): Promise<AgentToolResult> {
	const originalExecute = this[kUnwrappedExecute];
	const settings = context?.settings;
	let plainSecrets: readonly string[] | undefined;
	let artifactMasker: ((text: string) => string) | undefined;
	let hasRegex = false;
	let redactionIncomplete = false;
	let gillSecretSnapshot: OutboundSecretSnapshot | undefined;
	let secretsLoadFailed = false;

	try {
		if (settings?.get("secrets.enabled") === true) {
			const outputRedaction = await outputRedactionFor(settings);
			plainSecrets = outputRedaction.plainSecrets;
			artifactMasker = outputRedaction.artifactMasker;
			hasRegex = outputRedaction.hasRegex;
			redactionIncomplete = outputRedaction.redactionIncomplete;
			gillSecretSnapshot = outputRedaction.gillSecretSnapshot;
			secretsLoadFailed = outputRedaction.secretsLoadFailed;
			throwIfAborted(signal);
		}
		const secretsActiveForCall =
			secretsLoadFailed ||
			redactionIncomplete ||
			settings?.get("secrets.enabled") === true ||
			(gillSecretSnapshot?.entries.length ?? 0) > 0 ||
			artifactMasker !== undefined;
		const failClosedProgress =
			secretsLoadFailed ||
			redactionIncomplete ||
			hasRegex ||
			(gillSecretSnapshot?.entries ?? []).some(
				entry => entry.type === "plain" && /[\r\n\u2028\u2029]/u.test(entry.content),
			);
		const progressPlainSecrets = plainSecrets ?? [];
		const progressUpdater: AgentToolUpdateCallback | undefined =
			onUpdate && secretsActiveForCall && (artifactMasker !== undefined || failClosedProgress)
				? update =>
						onUpdate(
							maskProgressUpdateForSecrets(update, artifactMasker, progressPlainSecrets, failClosedProgress),
						)
				: onUpdate;
		const run = () => originalExecute.call(this, toolCallId, params, signal, progressUpdater, context);
		let result =
			plainSecrets || artifactMasker || secretsLoadFailed || redactionIncomplete
				? await runWithOutputRedaction(
						plainSecrets ?? [],
						run,
						artifactMasker,
						hasRegex,
						redactionIncomplete,
						secretsLoadFailed,
						gillSecretSnapshot,
					)
				: await run();
		const checkDiscovery = this.name === "search" ? takeDiscoveryDeliveryCheck(result) : undefined;

		const gillConfig = settings ? resolveGillConfig(settings) : undefined;
		let gillSource: string | undefined;
		let gillDecision: GillDecisionMeta | undefined;
		let searchSourceAlreadyTruncated = false;
		let searchColumnTruncated = false;
		if (settings && GILL_SEARCH_TOOLS.has(this.name)) {
			const single = singleShapeableText(result.content);
			const sourceBytes = single ? Buffer.byteLength(single, "utf-8") : 0;
			const decisionFallbackEnabled =
				gillConfig !== undefined &&
				gillConfig.url === undefined &&
				resolveGillDecisionConfig(settings) !== undefined;
			const approxTokens = single ? estimateTextTokensHeuristic(single) : 0;
			if (!gillConfig) {
				gillDecision = {
					version: 1,
					enabled: false,
					stage: "disabled",
					outcome: "skipped",
					reason: "disabled",
					sourceBytes,
					tokensBefore: approxTokens,
					tokensAfter: approxTokens,
					urlConfigured: false,
					decisionFallback: { enabled: false, attempted: false },
				};
			} else if (secretsLoadFailed) {
				gillDecision = {
					version: 1,
					enabled: true,
					stage: "shaping",
					outcome: "skipped",
					reason: "redaction-failed",
					sourceBytes,
					triggerBytes: gillTriggerBytes(gillConfig, "search"),
					tokensBefore: approxTokens,
					tokensAfter: approxTokens,
					...gillConfigProof(gillConfig),
					decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
				};
			} else if (
				single &&
				Buffer.byteLength(single, "utf-8") >= gillTriggerBytes(gillConfig, "search") &&
				!isJsonProtocolText(single)
			) {
				gillSource = single;
				const preSpillDetails = result.details as
					| {
							meta?: OutputMeta;
							truncation?: { truncated?: boolean };
							linesTruncated?: boolean;
							truncated?: boolean;
							fileLimitReached?: number;
							perFileLimitReached?: number;
							resultLimitReached?: number;
							limitReached?: boolean;
					  }
					| undefined;
				const preSpillMeta = preSpillDetails?.meta;
				searchSourceAlreadyTruncated =
					preSpillMeta?.truncation !== undefined ||
					preSpillDetails?.truncation?.truncated === true ||
					preSpillDetails?.truncated === true ||
					preSpillDetails?.fileLimitReached !== undefined ||
					preSpillDetails?.perFileLimitReached !== undefined ||
					preSpillDetails?.resultLimitReached !== undefined ||
					preSpillDetails?.limitReached === true ||
					preSpillMeta?.limits?.resultLimit !== undefined ||
					preSpillMeta?.limits?.matchLimit !== undefined ||
					preSpillMeta?.limits?.headLimit !== undefined;
				searchColumnTruncated =
					preSpillDetails?.linesTruncated === true || preSpillMeta?.limits?.columnTruncated !== undefined;
			} else {
				gillDecision = {
					version: 1,
					enabled: true,
					stage: "shaping",
					outcome: "skipped",
					reason: !single || isJsonProtocolText(single) ? "not-eligible" : "too-small",
					sourceBytes,
					triggerBytes: gillTriggerBytes(gillConfig, "search"),
					tokensBefore: approxTokens,
					tokensAfter: approxTokens,
					...gillConfigProof(gillConfig),
					decisionFallback: { enabled: decisionFallbackEnabled, attempted: false },
				};
			}
		}

		let spillMasker = artifactMasker;
		let spillSecretsFailed = secretsLoadFailed;
		if (settings && secretsActiveForCall && !secretsLoadFailed) {
			try {
				spillMasker = (await createOutboundRedactor(settings, gillSecretSnapshot))?.redact;
				spillSecretsFailed = false;
			} catch {
				spillMasker = undefined;
				spillSecretsFailed = true;
			}
		}

		// Spill large results to artifact, truncate to tail
		result = await spillLargeResultToArtifact(
			result,
			this.name,
			context,
			plainSecrets,
			spillMasker,
			spillSecretsFailed,
		);

		// Absolute inline-size backstop: catches oversized text the threshold spill
		// skipped (read exemption, tools with pre-existing partial artifact meta).
		result = await enforceInlineResultBackstop(
			result,
			this.name,
			context,
			plainSecrets,
			spillMasker,
			spillSecretsFailed,
		);

		if (gillConfig && gillSource && settings && !secretsLoadFailed) {
			const shaped = await shapeSearchResultWithGill({
				result,
				sourceText: gillSource,
				toolName: this.name,
				toolCallId,
				params,
				signal,
				context,
				settings,
				artifactMasker,
				sourceAlreadyTruncated: searchSourceAlreadyTruncated,
				columnTruncated: searchColumnTruncated,
				secretsActive:
					settings.get("secrets.enabled") === true ||
					(gillSecretSnapshot?.entries.length ?? 0) > 0 ||
					plainSecrets !== undefined ||
					artifactMasker !== undefined,
				secretSnapshot: gillSecretSnapshot,
			});
			result = shaped.result;
			gillDecision = shaped.decision;
		}
		if (gillDecision?.outcome === "skipped") {
			const finalMeta: OutputMeta | undefined = result.details?.meta;
			const finalBody = singleShapeableText(result.content);
			if (finalBody) {
				const baselineTokens = estimateTextTokensHeuristic(finalBody + formatOutputNotice(finalMeta));
				gillDecision = {
					...gillDecision,
					tokensBefore: baselineTokens,
					tokensAfter: baselineTokens,
				};
			}
		}
		if (gillDecision) result = attachGillDecision(result, gillDecision);
		if (settings && secretsActiveForCall) {
			result = maskResultForSecrets(result, spillMasker, spillSecretsFailed || redactionIncomplete);
		}

		if (checkDiscovery) {
			if (!checkDiscovery()) throw new ToolError("Approved artifact discovery is no longer available");
			throwIfAborted(signal);
		}

		// Append notices from meta
		const meta: OutputMeta | undefined = result.details?.meta;
		const bodyFailureNotice = (result as AgentToolResult & { [kGillFailureNotice]?: string })[kGillFailureNotice];
		if (meta) {
			const appended = appendOutputNotice(result.content, meta, settings, bodyFailureNotice);
			return {
				...result,
				content: appended.content,
				...(appended.meta !== meta ? { details: { ...(result.details ?? {}), meta: appended.meta } } : {}),
			};
		}
		return result;
	} catch (e) {
		// Preserve the original Error class and stack so designed tool outcomes can
		// be classified by the agent telemetry path and genuine failures retain the
		// frame where they actually occurred. Non-Error throws still need a stable
		// Error envelope for the agent loop.
		const redactErrorText = async (text: string): Promise<string> => {
			const redacted = await redactCompletionText(settings, text, {
				snapshot: gillSecretSnapshot,
				admissionFailed: secretsLoadFailed,
			});
			return redacted.ok ? redacted.text : redacted.message;
		};
		if (e instanceof ToolError) {
			const rendered = await redactErrorText(renderError(e));
			if (rendered !== e.message) {
				const renderedError = new ToolError(rendered, e.context);
				if (e.stack) renderedError.stack = await redactErrorText(e.stack);
				throw renderedError;
			}
			if (e.stack) e.stack = await redactErrorText(e.stack);
			throw e;
		}
		if (e instanceof ToolAbortError) {
			const rendered = await redactErrorText(e.message);
			if (rendered !== e.message) {
				const renderedError = new ToolAbortError(rendered);
				if (e.stack) renderedError.stack = await redactErrorText(e.stack);
				throw renderedError;
			}
			if (e.stack) e.stack = await redactErrorText(e.stack);
			throw e;
		}
		if (e instanceof Error) {
			const rendered = await redactErrorText(e.message);
			if (rendered !== e.message) {
				e.message = rendered;
			}
			if (e.stack) e.stack = await redactErrorText(e.stack);
			throw e;
		}
		throw new Error(await redactErrorText(renderError(e)));
	}
}

/**
 * Wrap a tool to:
 * 1. Automatically append output notices based on details.meta
 * 2. Handle ToolError rendering
 */
export function wrapToolWithMetaNotice<T extends AgentTool<any, any, any>>(tool: T): T {
	if (kUnwrappedExecute in tool) {
		return tool;
	}

	const originalExecute = tool.execute;

	return Object.defineProperties(tool, {
		[kUnwrappedExecute]: {
			value: originalExecute,
			enumerable: false,
			configurable: true,
		},
		execute: {
			value: wrappedExecute,
			enumerable: false,
			configurable: true,
			writable: true,
		},
	});
}
