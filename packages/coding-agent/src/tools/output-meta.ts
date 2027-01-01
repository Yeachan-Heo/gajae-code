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
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import { getDefault, type Settings } from "../config/settings";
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
import {
	createSpotlightScorer,
	isJsonProtocolText,
	type OutboundSecretSnapshot,
	resolveSpotlightConfig,
	SPOTLIGHT_SEARCH_TOOLS,
	spotlightTriggerBytes,
} from "../spotlight/config";
import { buildSpotlightCallContext } from "../spotlight/context";
import { shapeSpotlightResult } from "../spotlight/shape";
import type { SpotlightShapingMeta } from "../spotlight/types";

import { formatBytes, wrapBrackets } from "./render-utils";
import { renderError, ToolError, throwIfAborted } from "./tool-errors";

/**
 * Truncation metadata for the output notice.
 */
export interface TruncationMeta {
	direction: "head" | "tail" | "middle";
	/** Rendered excerpts include tool notices and cannot be mapped to original line numbers. */
	rangeBase?: "file" | "window" | "rendered";
	noticeOwner?: "body";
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
	/** Body-owned cap notices that must survive wrapper truncation. */
	bodyNotice?: string;
	/** Missing body cap notices carried only in the wrapper notice override. */
	wrapperBodyNotice?: string;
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
	/** Present when Spotlight rank-based shaping produced this result. */
	shaping?: SpotlightShapingMeta;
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

	/** Record Spotlight shaping metadata and per-result token savings. */
	shaping(meta: SpotlightShapingMeta): this {
		this.#meta.shaping = meta;
		return this;
	}

	/** Record prebuilt truncation metadata (for example, derived from Spotlight shaping). */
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
		const owner =
			noticeOwner === "body" || bodyOwnsArtifact || (!summary.truncated && bodyOwnsFailure)
				? { noticeOwner: "body" as const }
				: {};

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
			};
			return this;
		}

		const truncatedBy: "lines" | "bytes" = summary.viewCutByLines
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
			...(summary.viewFiltered ? {} : { shownRange: { start: shownStart, end: shownEnd } }),
			artifactId: summary.artifactId,
			artifactTruncatedBytes,
			artifactFailureDiagnostic,
			...failureOwner,
			nextOffset: direction === "head" ? shownEnd + 1 : undefined,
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
		truncation.totalBytes === truncation.outputBytes &&
		truncation.totalLines === truncation.outputLines
	) {
		return null;
	}
	const warningMeta =
		truncation.noticeOwner === "body" && truncation.bodyNotice === undefined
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

/** Trusted body failure notice for a Spotlight result, or a structured body-owned tool notice. */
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
const kSpotlightFailureNotice = Symbol("OutputMeta.SpotlightFailureNotice");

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
async function spillLargeResultToArtifact(
	result: AgentToolResult,
	toolName: string,
	context: AgentToolContext | undefined,
	plainSecrets: readonly string[] | undefined,
): Promise<AgentToolResult> {
	if (toolName === "read" && (result.details as { spillEligible?: boolean } | undefined)?.spillEligible !== true) {
		return result;
	}
	if ((result.details as { meta?: OutputMeta } | undefined)?.meta?.shaping) return result;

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

	const fullText = textParts.length === 1 ? textParts[0] : textParts.join("\n");
	const totalBytes = Buffer.byteLength(fullText, "utf-8");
	if (totalBytes <= effectiveThreshold) return result;

	const { id: artifactId, failure } = await saveToolOutput(artifactCapability, fullText, toolName);
	if (failure) return inlineExcerpt(result, fullText, context?.settings, undefined, plainSecrets, failure);
	if (!artifactId) return result;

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
	const carried = carryBodyCapNotice(truncationMeta, existingMeta, truncated.content, plainSecrets);
	const newMeta: OutputMeta = {
		...existingBaseMeta,
		truncation: carried.truncation,
		...(carried.noticeOverride !== undefined ? { noticeOverride: carried.noticeOverride } : {}),
	};
	const newDetails = { ...(result.details ?? {}), meta: newMeta };

	return { ...result, content: newContent, details: newDetails };
}

function carryBodyCapNotice(
	truncation: TruncationMeta,
	existingMeta: OutputMeta | undefined,
	retainedContent: string,
	plainSecrets?: readonly string[],
): { truncation: TruncationMeta; noticeOverride?: string } {
	const prior = existingMeta?.truncation;
	if (!prior?.bodyNotice) return { truncation };
	const maskedBodyNotice = plainSecrets ? maskExcerptSecrets(prior.bodyNotice, plainSecrets) : prior.bodyNotice;
	const missingNotices = maskedBodyNotice
		.split("\n\n")
		.filter(notice => notice.length > 0 && !retainedContent.includes(notice));
	const wrapperBodyNotice = missingNotices.length > 0 ? missingNotices.join("\n\n") : undefined;
	const carried: TruncationMeta = {
		...truncation,
		noticeOwner: "body",
		bodyNotice: maskedBodyNotice,
		...(wrapperBodyNotice !== undefined ? { wrapperBodyNotice } : {}),
		...(prior.maxBytes !== undefined ? { maxBytes: prior.maxBytes } : {}),
		...(prior.partialLine !== undefined ? { partialLine: prior.partialLine } : {}),
		...(prior.elidedLines !== undefined ? { elidedLines: prior.elidedLines } : {}),
		...(prior.elidedBytes !== undefined ? { elidedBytes: prior.elidedBytes } : {}),
		...(prior.rangeBase !== undefined ? { rangeBase: prior.rangeBase } : {}),
	};
	const wrapperNotice = formatTruncationMetaNotice(truncation);
	const { noticeOverride: _priorOverride, truncation: _priorTruncation, ...otherBase } = existingMeta ?? {};
	const otherNotice = formatOutputNotice({ ...otherBase, truncation: carried });
	const sections: string[] = [];
	if (wrapperBodyNotice !== undefined) sections.push(wrapperBodyNotice);
	if (wrapperNotice.length > 0) sections.push(`[${wrapperNotice}]`);
	const noticeOverride = sections.map(section => `\n\n${section}`).join("") + otherNotice;
	return {
		truncation: carried,
		...(noticeOverride.length > 0 ? { noticeOverride } : {}),
	};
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
): Promise<AgentToolResult> {
	const { maxInlineBytes } = getSpillConfig(context?.settings);
	if (maxInlineBytes <= 0) return result;
	if ((result.details as { meta?: OutputMeta } | undefined)?.meta?.shaping) return result;

	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && block.text) {
			textParts.push(block.text);
		}
	}
	if (textParts.length === 0) return result;

	const renderedText = textParts.length === 1 ? textParts[0] : textParts.join("\n");
	const fullText = stripBodyOwnedTruncationFooter(renderedText, result.details);
	const totalBytes = Buffer.byteLength(fullText, "utf-8");
	if (totalBytes <= maxInlineBytes) return result;

	// Reuse an existing artifact (avoid double-artifacting); otherwise save the
	// full output so the truncated view keeps a reference to the complete text.
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	let artifactId = existingMeta?.truncation?.artifactId;
	const artifactCapability = artifactCapabilityForContext(context);
	if (!artifactId && existingMeta?.truncation?.artifactFailureDiagnostic) {
		return inlineExcerpt(result, fullText, context?.settings, undefined, plainSecrets);
	}
	if (!artifactId && artifactCapability) {
		const saved = await saveToolOutput(artifactCapability, fullText, toolName);
		if (saved.failure)
			return inlineExcerpt(result, fullText, context?.settings, undefined, plainSecrets, saved.failure);
		artifactId = saved.id;
	}
	// Without an artifact the elided text would be unrecoverable (e.g. standalone
	// `gjc read` has no session store), so an uncapped result beats silent loss.
	if (!artifactId) return result;

	return inlineExcerpt(result, fullText, context?.settings, artifactId, plainSecrets);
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
	failure?: string,
	noticeReserve = 0,
	pass = 0,
): AgentToolResult {
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	const { maxInlineBytes: configuredCap, tailLines } = getSpillConfig(settings);
	const cap = configuredCap > 0 ? Math.floor(configuredCap) : configuredCap;
	const budgets = resolveInlineExcerptBudgets(result, settings);
	const headBytes = Math.floor(budgets.headBytes);
	const tailBytes = Math.floor(budgets.tailBytes);
	// Mask before cutting so a partial secret cannot bypass downstream redaction.
	const fullText = plainSecrets ? maskExcerptSecrets(text, plainSecrets) : text;
	let maxInlineBytes = cap;
	if (!artifactId) {
		// Include the failure notice in the budget, even for a tail-only excerpt.
		maxInlineBytes = Math.max(0, Math.min(cap || Infinity, headBytes + tailBytes) - 256);
	}
	const contentCap =
		existingMeta?.truncation?.bodyNotice !== undefined && cap > 0
			? Math.max(0, maxInlineBytes - noticeReserve)
			: maxInlineBytes;

	// Budget head+tail below the cap, reserving room for the elision marker so the
	// composed `<head>\n<marker>\n<tail>` view never exceeds the configured cap.
	// Each side is also capped by the result's own retention budget, so the shared
	// cap only ever shrinks an excerpt, never widens it past what the tool keeps.
	const MARKER_RESERVE = 256;
	const budget = contentCap - MARKER_RESERVE;
	const headBudget = Math.max(0, Math.min(headBytes, Math.floor(budget / 2)));
	const tailBudget = Math.max(0, Math.min(tailBytes, budget - headBudget));
	const tailOnlyBytes = Math.min(contentCap, tailBytes);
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
	if (Buffer.byteLength(truncated.content, "utf-8") > contentCap) {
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
	const carried = carryBodyCapNotice(truncationMeta, existingMeta, truncated.content, plainSecrets);
	const newMeta: OutputMeta = {
		...existingBaseMeta,
		truncation: carried.truncation,
		...(carried.noticeOverride !== undefined ? { noticeOverride: carried.noticeOverride } : {}),
	};
	const newDetails = { ...(result.details ?? {}), meta: newMeta };
	if (existingMeta?.truncation?.bodyNotice !== undefined && cap > 0) {
		const contentBytes = newContent.reduce(
			(total, block) => total + (block.type === "text" ? Buffer.byteLength(block.text, "utf-8") : 0),
			0,
		);
		const notice = formatOutputNotice(newMeta) ?? "";
		const noticeBytes = Buffer.byteLength(notice, "utf-8");
		const excess = contentBytes + noticeBytes - cap;
		if (excess > 0) {
			if (noticeBytes >= cap) {
				newMeta.noticeOverride = truncateHeadBytes(notice, Math.floor(cap)).text;
				for (let i = 0; i < newContent.length; i++) {
					const block = newContent[i];
					if (block?.type === "text") {
						newContent[i] = { ...block, text: "" };
						break;
					}
				}
				return { ...result, content: newContent, details: newDetails };
			}
			if (pass < 3) {
				return inlineExcerpt(
					result,
					text,
					settings,
					artifactId,
					plainSecrets,
					failure,
					noticeReserve + excess + 64,
					pass + 1,
				);
			}
			const allowedContent = Math.max(0, Math.floor(cap - noticeBytes));
			for (let i = 0; i < newContent.length; i++) {
				const block = newContent[i];
				if (block?.type === "text") {
					const clipped =
						allowedContent > 0
							? truncateTailKeepingUntrustedFence(block.text, {
									maxBytes: allowedContent,
									maxLines: Number.MAX_SAFE_INTEGER,
								}).content
							: "";
					newContent[i] = { ...block, text: clipped };
					break;
				}
			}
		}
	}
	return { ...result, content: newContent, details: newDetails };
}

// =============================================================================
// Tool wrapper
// =============================================================================

interface OutputRedaction {
	plainSecrets: readonly string[] | undefined;
	/** Masks every configured secret type (plain and regex) while preserving line mapping. */
	artifactMasker: ((text: string) => string) | undefined;
	/** Whether any configured secret regex can span line or window boundaries. */
	hasRegex: boolean;
	/** True when secret loading failed or produced entries without a full-source masker. */
	redactionIncomplete: boolean;
	/** Stable tool-start secrets for the Spotlight scorer and call context. */
	spotlightSecretSnapshot: OutboundSecretSnapshot | undefined;
}

async function outputRedactionFor(settings: Settings): Promise<OutputRedaction> {
	const { collectEnvSecrets, createLinePreservingSecretRedactor, loadSecretsWithStatus } = await import("../secrets");
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	const entries = [...loaded.entries, ...collectEnvSecrets()];
	const plain: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "plain" || entry.content.length === 0 || seen.has(entry.content)) continue;
		seen.add(entry.content);
		plain.push(entry.content);
	}
	let artifactMasker: ((text: string) => string) | undefined;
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
			hasRegex = false;
		}
	}
	return {
		plainSecrets: plain.length > 0 ? plain : undefined,
		artifactMasker,
		hasRegex,
		redactionIncomplete: loaded.failed || (entries.length > 0 && artifactMasker === undefined),
		spotlightSecretSnapshot: loaded.failed ? undefined : { entries: [...entries] },
	};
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

/** Build truthful truncation metadata for an artifact-complete Spotlight-shaped result. */
export function spotlightShapedTruncationMeta(input: {
	artifactId: string;
	shape: SpotlightShapingMeta;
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

function prepareMaskedSpotlightArtifactText(
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	maxBytes: number,
): string | undefined {
	const savedText = artifactMasker ? artifactMasker(original) : original;
	if (artifactMasker && countNewlineCharacters(savedText) !== countNewlineCharacters(original)) {
		return undefined;
	}
	// Never let saveArtifact truncate a masked copy while markers claim it is complete.
	if (Buffer.byteLength(savedText, "utf-8") > maxBytes) return undefined;
	return savedText;
}

export async function saveMaskedSpotlightArtifact(
	capability: Pick<SessionArtifactCapability, "saveArtifact">,
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	toolName: string,
	maxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
): Promise<string | undefined> {
	try {
		const savedText = prepareMaskedSpotlightArtifactText(original, artifactMasker, maxBytes);
		if (savedText === undefined) return undefined;
		return await capability.saveArtifact(savedText, toolName);
	} catch {
		return undefined;
	}
}

interface MaskedSpotlightPublication {
	artifactId?: string;
	failure?: string;
}

async function publishMaskedSpotlightArtifact(
	publication: SessionArtifactPublication | undefined,
	original: string,
	artifactMasker: ((text: string) => string) | undefined,
	toolName: string,
	maxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
): Promise<MaskedSpotlightPublication> {
	try {
		const savedText = prepareMaskedSpotlightArtifactText(original, artifactMasker, maxBytes);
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

function spotlightFailureMeta(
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

function appendSpotlightArtifactFailure(
	result: AgentToolResult,
	failure: string,
	settings: Settings | undefined,
): AgentToolResult {
	const notice = `Artifact storage failed: ${failure}`;
	const suffix = `\n\n${notice}`;
	const cap = getSpillConfig(settings).maxInlineBytes;
	const content = [...result.content];
	const markNotice = (value: AgentToolResult, text: string): AgentToolResult => {
		Object.defineProperty(value, kSpotlightFailureNotice, { value: text, enumerable: false, configurable: true });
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
					const meta = spotlightFailureMeta(existingMeta, block.text, appended.text, suffix);
					return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
				}
				if (existingMeta?.noticeOverride !== undefined) {
					const { noticeOverride: _noticeOverride, ...meta } = existingMeta;
					return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
				}
				return markNotice({ ...result, content }, renderedNotice);
			}
			const meta = spotlightFailureMeta(existingMeta, block.text, appended.text, suffix);
			return markNotice({ ...result, content, details: { ...(details ?? {}), meta } }, renderedNotice);
		}
	}
	const pushed =
		cap > 0 && Buffer.byteLength(notice, "utf-8") > cap ? truncateHeadBytes(notice, Math.floor(cap)).text : notice;
	content.push({ type: "text", text: pushed });
	return markNotice({ ...result, content }, pushed);
}

async function shapeSearchResultWithSpotlight(args: {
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
}): Promise<AgentToolResult> {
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
	// Search can cap output before the wrapper captures it; shaping would replace the
	// upstream truncation notice and publish an incomplete source as "full output".
	if (sourceAlreadyTruncated) return result;
	// Native grep column cuts can split a secret before whole-source or per-item
	// redaction sees it, so outbound scoring cannot reliably mask those matches.
	if (columnTruncated && secretsActive) return result;
	if (Buffer.byteLength(sourceText, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) return result;
	const existingMeta: OutputMeta | undefined = result.details?.meta;
	if (existingMeta?.shaping) return result;
	const baselineBodyText = singleShapeableText(result.content);
	if (!baselineBodyText) return result;
	if (existingMeta?.truncation?.artifactFailureDiagnostic && !existingMeta.truncation.artifactId) return result;
	const { truncation: _baselineTruncation, noticeOverride: _noticeOverride, ...restMeta } = existingMeta ?? {};
	// Match what wrappedExecute's appendOutputNotice will show the model today.
	const baselineVisibleText = baselineBodyText + formatOutputNotice(existingMeta);
	const postShapeNotice = formatOutputNotice(restMeta);

	const config = resolveSpotlightConfig(settings);
	if (!config) return result;
	const capability = sessionArtifactCapability(context?.sessionManager);
	let spotlightPublication: SessionArtifactPublication | undefined;
	if (capability) {
		try {
			spotlightPublication = capability.captureArtifactPublication();
		} catch {
			spotlightPublication = undefined;
		}
	}
	const scorer = await createSpotlightScorer(settings, config, args.secretSnapshot);
	if (!scorer) return result;

	let branch: SessionEntry[] = [];
	try {
		branch = context?.sessionManager?.getBranch() ?? [];
	} catch {
		branch = [];
	}
	const callContext = buildSpotlightCallContext({
		branch,
		toolName,
		toolCallId: args.toolCallId,
		params: args.params,
		redact: artifactMasker,
	});

	const existingArtifactId = existingMeta?.truncation?.artifactId;
	let spotlightSaveFailure: string | undefined;
	const shaped = await shapeSpotlightResult({
		text: sourceText,
		baselineText: baselineVisibleText,
		baselineTruncated: existingMeta?.truncation !== undefined,
		visibleSuffix: postShapeNotice,
		toolKind: "search",
		context: callContext,
		scorer,
		signal: args.signal,
		minBytes: config.minBytes,
		artifact: {
			// A baseline artifact may hold unmasked output; when secret masking is active,
			// publish a fresh masked copy and name that artifact in the markers.
			existingId: artifactMasker ? undefined : existingArtifactId,
			save: capability
				? async original => {
						const saved = await publishMaskedSpotlightArtifact(
							spotlightPublication,
							original,
							artifactMasker,
							toolName,
						);
						if (saved.failure) spotlightSaveFailure = saved.failure;
						return saved.artifactId;
					}
				: undefined,
		},
	});
	if (!shaped) {
		return spotlightSaveFailure ? appendSpotlightArtifactFailure(result, spotlightSaveFailure, settings) : result;
	}

	const truncation = spotlightShapedTruncationMeta({
		artifactId: shaped.meta.artifactId,
		shape: shaped.meta,
		totalBytes: Buffer.byteLength(sourceText, "utf-8"),
		outputBytes: Buffer.byteLength(shaped.text, "utf-8"),
	});
	const newMeta: OutputMeta = { ...restMeta, shaping: shaped.meta, truncation };
	const newContent = result.content.map(block => (block.type === "text" ? { ...block, text: shaped.text } : block));
	return {
		...result,
		content: newContent,
		details: {
			...(result.details ?? {}),
			meta: newMeta,
			...(typeof (result.details as { displayContent?: unknown } | undefined)?.displayContent === "string"
				? { displayContent: shaped.text }
				: {}),
		},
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

	try {
		const settings = context?.settings;
		let plainSecrets: readonly string[] | undefined;
		let artifactMasker: ((text: string) => string) | undefined;
		let hasRegex = false;
		let redactionIncomplete = false;
		let spotlightSecretSnapshot: OutboundSecretSnapshot | undefined;
		if (settings?.get("secrets.enabled") === true) {
			const outputRedaction = await outputRedactionFor(settings);
			plainSecrets = outputRedaction.plainSecrets;
			artifactMasker = outputRedaction.artifactMasker;
			hasRegex = outputRedaction.hasRegex;
			redactionIncomplete = outputRedaction.redactionIncomplete;
			spotlightSecretSnapshot = outputRedaction.spotlightSecretSnapshot;
			throwIfAborted(signal);
		}
		const run = () => originalExecute.call(this, toolCallId, params, signal, onUpdate, context);
		let result =
			plainSecrets || artifactMasker || redactionIncomplete
				? await runWithOutputRedaction(plainSecrets ?? [], run, artifactMasker, hasRegex, redactionIncomplete)
				: await run();
		const checkDiscovery = this.name === "search" ? takeDiscoveryDeliveryCheck(result) : undefined;

		const spotlightConfig = settings ? resolveSpotlightConfig(settings) : undefined;
		let spotlightSource: string | undefined;
		let searchSourceAlreadyTruncated = false;
		let searchColumnTruncated = false;
		if (settings && spotlightConfig && SPOTLIGHT_SEARCH_TOOLS.has(this.name)) {
			const single = singleShapeableText(result.content);
			if (
				single &&
				Buffer.byteLength(single, "utf-8") >= spotlightTriggerBytes(spotlightConfig, "search") &&
				!isJsonProtocolText(single)
			) {
				spotlightSource = single;
				const preSpillDetails = result.details as
					| {
							meta?: OutputMeta;
							truncation?: { truncated?: boolean };
							linesTruncated?: boolean;
					  }
					| undefined;
				const preSpillMeta = preSpillDetails?.meta;
				searchSourceAlreadyTruncated =
					preSpillMeta?.truncation !== undefined || preSpillDetails?.truncation?.truncated === true;
				searchColumnTruncated =
					preSpillDetails?.linesTruncated === true || preSpillMeta?.limits?.columnTruncated !== undefined;
			}
		}

		// Spill large results to artifact, truncate to tail
		result = await spillLargeResultToArtifact(result, this.name, context, plainSecrets);

		// Absolute inline-size backstop: catches oversized text the threshold spill
		// skipped (read exemption, tools with pre-existing partial artifact meta).
		result = await enforceInlineResultBackstop(result, this.name, context, plainSecrets);

		if (spotlightConfig && spotlightSource && settings) {
			result = await shapeSearchResultWithSpotlight({
				result,
				sourceText: spotlightSource,
				toolName: this.name,
				toolCallId,
				params,
				signal,
				context,
				settings,
				artifactMasker,
				sourceAlreadyTruncated: searchSourceAlreadyTruncated,
				columnTruncated: searchColumnTruncated,
				secretsActive: plainSecrets !== undefined || artifactMasker !== undefined,
				secretSnapshot: spotlightSecretSnapshot,
			});
		}

		if (checkDiscovery) {
			if (!checkDiscovery()) throw new ToolError("Approved artifact discovery is no longer available");
			throwIfAborted(signal);
		}

		// Append notices from meta
		const meta: OutputMeta | undefined = result.details?.meta;
		const bodyFailureNotice = (result as AgentToolResult & { [kSpotlightFailureNotice]?: string })[
			kSpotlightFailureNotice
		];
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
		if (e instanceof ToolError) {
			const rendered = renderError(e);
			if (rendered !== e.message) {
				const renderedError = new ToolError(rendered, e.context);
				if (e.stack) renderedError.stack = e.stack;
				throw renderedError;
			}
			throw e;
		}
		if (e instanceof Error) throw e;
		throw new Error(renderError(e));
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
