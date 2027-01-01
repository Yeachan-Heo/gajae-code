/**
 * Gill line selection for large Bash and search tool output.
 *
 * Scores lines through a {@link GillScorer}, selects them by rank inside
 * the smaller of the per-tool window budget and today's model-visible result,
 * and always keeps the first and last lines and Bash exit/status lines. Bash
 * error/failure lines and search structure lines are kept first but bounded
 * when they alone exceed the budget. Every gap is replaced by a marker naming
 * the exact omitted range in the artifact and the full artifact. The shaped
 * output is never larger in bytes or estimated tokens than today's visible
 * result. Any failure returns null so the caller keeps the existing output.
 */
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import { GILL_BASH_TRIGGER_BYTES, GILL_SEARCH_TRIGGER_BYTES } from "./config";
import { isEnumerativeRequest } from "./intent";
import { normalizedLogTemplate } from "./log-preview";
import type {
	GillCallContext,
	GillDecisionFallbackMeta,
	GillDecisionMeta,
	GillOmittedRange,
	GillScorer,
	GillShapingMeta,
	GillSkipReason,
} from "./types";

const FENCE_OPEN = "<untrusted-content>\n";
const FENCE_CLOSE = "\n</untrusted-content>";

export interface GillGeneratedOutputNotice {
	readonly text: string;
	readonly occurrence: number;
}

const generatedOutputNotices = new WeakMap<GillShapingMeta, readonly GillGeneratedOutputNotice[]>();

/** Generated marker notices that carry the final artifact link for this shaping result. */
export function gillGeneratedOutputNotices(meta: GillShapingMeta | undefined): readonly string[] {
	return meta ? (generatedOutputNotices.get(meta)?.map(notice => notice.text) ?? []) : [];
}

/** Generated marker notices with their exact ordinal among identical text occurrences. */
export function gillGeneratedOutputNoticeDetails(
	meta: GillShapingMeta | undefined,
): readonly GillGeneratedOutputNotice[] {
	return meta ? (generatedOutputNotices.get(meta) ?? []) : [];
}

const FORCED_HEAD_LINES = 3;
const FORCED_TAIL_LINES = 3;
const CONTEXT_RADIUS = 1;
const PLACEHOLDER_ARTIFACT_ID = "0".repeat(24);

export const GILL_BASH_WINDOW_BUDGET = 3_000;
export const GILL_SEARCH_WINDOW_BUDGET = 2_000;
export const GILL_MIN_SAVED_TOKENS = 100;
export const GILL_RARE_TEMPLATE_MAX_COUNT = 3;
export const GILL_REPEATED_TEMPLATE_MIN_COUNT = 8;
export const GILL_EXCEPTION_MAX_LINES = 10_000;

const ERROR_OR_FAILURE_PATTERN =
	/\b(?:errors?|fail(?:ed|ing|s|ure|ures)?|fatal|exception|panic|traceback|denied|refused|aborted|segmentation\s+fault|assert(?:ion)?\s+failed|not\s+found|no\s+such\s+file|cannot|can't|unable)\b/i;
// Process exit phrases, exit-code-like statuses (negative, <200), and HTTP 4xx/5xx
// response/access-log forms stay protected. HTTP 2xx/3xx success and redirect
// statuses are shaped like any other line.
const STATUS_PATTERN =
	/\b(?:exit\s+(?:code|status)|exited\s+with|command\s+exited|status(?:_code)?"?\s*[:=]\s*(?:-\d+|\d{1,2}|1\d{2}|[4-9]\d{2})|HTTP\/\d(?:\.\d)?"?\s+[45]\d{2})\b/i;
/** Prior blanket status guard kept for `gill.guards.enabled: false` ON-only ablation. */
const LEGACY_STATUS_PATTERN =
	/\b(?:exit\s+(?:code|status)|exited\s+with|command\s+exited|status(?:_code)?"?\s*[:=]\s*-?\d+|HTTP\/\d(?:\.\d)?"?\s+[45]\d{2})\b/i;
const SEARCH_NOTICE_PATTERN = /^\s*(?:Showing files\b|Skipped\b|Result limit reached\b|Parse issues(?:\s*\(|:))/;
const SEARCH_STRUCTURE_PATTERN =
	/^\s*(?:#{1,6}\s|Showing files\b|Skipped\b|Result limit reached\b|Parse issues(?:\s*\(|:))/;

interface FlagPrefixes {
	readonly errors: readonly number[];
	readonly structures: readonly number[];
}

function buildPrefix(flags: readonly boolean[]): number[] {
	const prefix = Array.from<number>({ length: flags.length + 1 }).fill(0);
	for (let i = 0; i < flags.length; i++) prefix[i + 1] = prefix[i]! + (flags[i] ? 1 : 0);
	return prefix;
}

function countFlags(prefix: readonly number[], start: number, end: number): number {
	return prefix[end + 1]! - prefix[start]!;
}

function unwrapUntrustedFence(text: string): { body: string; fenced: boolean } {
	if (
		text.startsWith(FENCE_OPEN) &&
		text.endsWith(FENCE_CLOSE) &&
		text.length >= FENCE_OPEN.length + FENCE_CLOSE.length
	) {
		return { body: text.slice(FENCE_OPEN.length, text.length - FENCE_CLOSE.length), fenced: true };
	}
	return { body: text, fenced: false };
}

function splitLines(body: string): { lines: string[]; trailingNewline: boolean } {
	const parts = body.split("\n");
	let trailingNewline = false;
	if (parts.length > 1 && parts[parts.length - 1] === "") {
		trailingNewline = true;
		parts.pop();
	}
	return { lines: parts, trailingNewline };
}

function countNewlines(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
	return count;
}

/**
 * Grouped search output carries directory context only through its `# dir/` and
 * `## file.ts` headers. Record the headers each body line needs so selection can
 * keep a match with its owning group instead of attaching it to the previous one.
 */
function buildSearchHeadingDependencies(lines: readonly string[]): ReadonlyMap<number, readonly number[]> {
	const dependencies = new Map<number, readonly number[]>();
	let currentDirectory: number | undefined;
	let currentFile: number | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^##\s/.test(line)) {
			currentFile = i;
			if (currentDirectory !== undefined) dependencies.set(i, [currentDirectory]);
			continue;
		}
		if (/^#\s/.test(line)) {
			if (line.trimEnd().endsWith("/")) {
				currentDirectory = i;
				currentFile = undefined;
			} else {
				currentDirectory = undefined;
				currentFile = i;
			}
			continue;
		}
		if (currentFile === undefined) continue;
		if (line.trim().length === 0) continue;
		if (SEARCH_NOTICE_PATTERN.test(line)) continue;
		dependencies.set(i, currentDirectory === undefined ? [currentFile] : [currentDirectory, currentFile]);
	}
	return dependencies;
}

function markerLineNumber(index0: number, fenced: boolean): number {
	// A fenced result has `<untrusted-content>` on artifact line 1, so body line i is artifact line i + 2.
	return index0 + 2 + (fenced ? 0 : -1);
}

function markerText(
	start0: number,
	end0: number,
	artifactId: string,
	options: {
		readonly fenced: boolean;
		readonly toolKind: "bash" | "search";
		readonly prefixes: FlagPrefixes;
	},
): string {
	const start = markerLineNumber(start0, options.fenced);
	const end = markerLineNumber(end0, options.fenced);
	const parts: string[] = [start === end ? `line ${start} omitted` : `lines ${start}-${end} omitted`];
	if (options.toolKind === "bash") {
		const omittedErrors = countFlags(options.prefixes.errors, start0, end0);
		if (omittedErrors > 0) {
			parts.push(
				omittedErrors === 1 ? "1 error/failure line omitted" : `${omittedErrors} error/failure lines omitted`,
			);
		}
	} else {
		const omittedStructures = countFlags(options.prefixes.structures, start0, end0);
		if (omittedStructures > 0) {
			parts.push(
				omittedStructures === 1
					? "1 structure/notice line omitted"
					: `${omittedStructures} structure/notice lines omitted`,
			);
		}
	}
	return `… [${parts.join(", ")} · full output: artifact://${artifactId}]`;
}

function render(
	lines: readonly string[],
	kept: ReadonlySet<number>,
	artifactId: string,
	trailingNewline: boolean,
	fenced: boolean,
	toolKind: "bash" | "search",
	prefixes: FlagPrefixes,
): { text: string; omittedRanges: GillOmittedRange[]; markers: GillGeneratedOutputNotice[] } {
	const pieces: string[] = [];
	const omittedRanges: GillOmittedRange[] = [];
	const markerPieces: { text: string; pieceIndex: number }[] = [];
	let i = 0;
	while (i < lines.length) {
		if (kept.has(i)) {
			pieces.push(lines[i]!);
			i++;
			continue;
		}
		const start = i;
		while (i < lines.length && !kept.has(i)) i++;
		const end = i - 1;
		omittedRanges.push({
			start: markerLineNumber(start, fenced),
			end: markerLineNumber(end, fenced),
		});
		const marker = markerText(start, end, artifactId, { fenced, toolKind, prefixes });
		markerPieces.push({ text: marker, pieceIndex: pieces.length });
		pieces.push(marker);
	}
	const pieceOffsets: number[] = [];
	let offset = 0;
	for (const piece of pieces) {
		pieceOffsets.push(offset);
		offset += piece.length + 1;
	}
	let body = pieces.join("\n");
	if (trailingNewline) body += "\n";
	const fenceOffset = fenced ? FENCE_OPEN.length : 0;
	if (fenced) body = `${FENCE_OPEN}${body}${FENCE_CLOSE}`;
	const markers = markerPieces.map(entry => {
		const generatedAt = fenceOffset + pieceOffsets[entry.pieceIndex]!;
		let occurrence = 0;
		let cursor = 0;
		while (true) {
			const found = body.indexOf(entry.text, cursor);
			if (found < 0 || found >= generatedAt) break;
			occurrence++;
			cursor = found + entry.text.length;
		}
		return { text: entry.text, occurrence };
	});
	return { text: body, omittedRanges, markers };
}

function lowerBound(sorted: readonly number[], value: number): number {
	let lo = 0;
	let hi = sorted.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (sorted[mid]! < value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

export interface ShapeGillInput {
	readonly text: string;
	/** Today's model-visible text for this call, including its truncation notice when one is appended. */
	readonly baselineText?: string;
	/** True when today's visible result is already truncated (allows relevance-at-same-size for Bash). */
	readonly baselineTruncated?: boolean;
	/** Text retained after the shaped body by the caller (for example, a preserved limit notice). */
	readonly visibleSuffix?: string;
	readonly toolKind: "bash" | "search";
	readonly context: GillCallContext;
	readonly scorer: GillScorer;
	readonly artifact: {
		/** An already-published complete artifact holding `text`, if one exists. */
		readonly existingId?: string;
		/** Save `text` as an artifact when no artifact exists yet. */
		readonly save?: (original: string) => Promise<string | undefined>;
	};
	/** User-configured minimum captured bytes; per-tool trigger bytes still apply. */
	readonly minBytes?: number;
	/** False restores the legacy blanket status guard for ON-only ablation. */
	readonly guardsEnabled?: boolean;
	/** False disables exhaustive bypass/projection for ON-only ablation. */
	readonly exhaustiveEnabled?: boolean;
	signal?: AbortSignal;
}

export interface ShapeGillSuccess {
	readonly text: string;
	readonly meta: GillShapingMeta;
}

export interface ShapeGillOutcome {
	readonly shaped: ShapeGillSuccess | null;
	readonly decision: GillDecisionMeta;
}

interface SelectionInput {
	readonly lines: readonly string[];
	readonly fenced: boolean;
	readonly trailingNewline: boolean;
	readonly toolKind: "bash" | "search";
	readonly artifactId: string;
	readonly prefixes: FlagPrefixes;
	readonly alwaysKept: ReadonlySet<number>;
	readonly softFrame: readonly number[];
	readonly errorIndexes: readonly number[];
	readonly exceptionIndexes: readonly number[];
	readonly structureIndexes: readonly number[];
	readonly searchDependencies: ReadonlyMap<number, readonly number[]>;
	readonly ranked: readonly { readonly index: number; readonly score: number }[];
	readonly scoreByIndex: ReadonlyMap<number, number>;
	readonly budgetBytes: number;
	readonly statusPattern: RegExp;
}

interface SelectionOutcome {
	readonly text: string;
	readonly omittedRanges: readonly GillOmittedRange[];
	readonly markers: readonly GillGeneratedOutputNotice[];
	readonly keptLines: number;
	readonly kept: Set<number>;
	readonly removable: readonly number[];
}

/**
 * Lines whose normalized template is rare (at most 3 occurrences) inside an
 * otherwise repetitive Bash log. A one-off event line such as a kernel I/O
 * hang or a rare JSONL event differs structurally from the background rows,
 * so it must stay eligible even when its wording has weak lexical overlap
 * with the query. Non-repetitive output (for example code or diffs) has no
 * dominant repeated template and returns no exceptional lines.
 */
function findExceptionalBashLines(
	lines: readonly string[],
	baselineText: string,
	baselineTruncated: boolean,
	statusPattern: RegExp,
): number[] {
	if (!baselineTruncated || lines.length > GILL_EXCEPTION_MAX_LINES) return [];
	const counts = new Map<string, number>();
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const template = normalizedLogTemplate(line);
		counts.set(template, (counts.get(template) ?? 0) + 1);
	}
	let hasRepeatedTemplate = false;
	for (const count of counts.values()) {
		if (count >= GILL_REPEATED_TEMPLATE_MIN_COUNT) {
			hasRepeatedTemplate = true;
			break;
		}
	}
	if (!hasRepeatedTemplate) return [];
	const rare: number[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (line.trim().length === 0) continue;
		// Errors and status lines have their own explicit guards.
		if (ERROR_OR_FAILURE_PATTERN.test(line) || statusPattern.test(line)) continue;
		if (!baselineText.includes(line)) continue;
		if (counts.get(normalizedLogTemplate(line))! <= GILL_RARE_TEMPLATE_MAX_COUNT) {
			rare.push(index);
		}
	}
	// If most lines are unique, rare-template frequency is not a useful
	// exception signal; avoid crowding the selection budget with them.
	if (rare.length === 0 || rare.length > Math.max(8, Math.floor(lines.length / 4))) return [];
	return rare;
}

function trackByRank(indexes: readonly number[], scoreByIndex: ReadonlyMap<number, number>): number[] {
	const unique = [...new Set(indexes)].sort((a, b) => a - b);
	if (unique.length <= 1) return unique;
	const first = unique[0]!;
	const last = unique[unique.length - 1]!;
	const middle = unique
		.slice(1, -1)
		.sort((a, b) => (scoreByIndex.get(b) ?? -Infinity) - (scoreByIndex.get(a) ?? -Infinity) || a - b);
	return [first, last, ...middle];
}

function selectWithinBudget(input: SelectionInput): SelectionOutcome | null {
	const {
		lines,
		fenced,
		trailingNewline,
		toolKind,
		artifactId,
		prefixes,
		alwaysKept,
		softFrame,
		searchDependencies,
		ranked,
		scoreByIndex,
		budgetBytes,
		statusPattern,
	} = input;
	if (budgetBytes <= 0) return null;
	const budget = budgetBytes;
	const kept = new Set<number>(alwaysKept);
	const keptSorted = [...alwaysKept].sort((a, b) => a - b);
	const initial = render(lines, kept, artifactId, trailingNewline, fenced, toolKind, prefixes);
	let footprint = Buffer.byteLength(initial.text, "utf-8");
	if (footprint > budget || kept.size >= lines.length) return null;

	const markerPieceCost = (start: number, end: number): number =>
		Buffer.byteLength(markerText(start, end, artifactId, { fenced, toolKind, prefixes }), "utf-8") + 1;
	const linePieceCost = (index: number): number => Buffer.byteLength(lines[index]!, "utf-8") + 1;

	const deltaForGroup = (group: readonly number[]): number => {
		let delta = 0;
		let previousAdded: number | undefined;
		for (const j of group) {
			const pos = lowerBound(keptSorted, j);
			const nextKept = pos < keptSorted.length ? keptSorted[pos]! : lines.length;
			const basePrev = pos > 0 ? keptSorted[pos - 1]! : -1;
			const prevKept = previousAdded !== undefined && previousAdded > basePrev ? previousAdded : basePrev;
			const before = markerPieceCost(prevKept + 1, nextKept - 1);
			let after = linePieceCost(j);
			if (prevKept + 1 <= j - 1) after += markerPieceCost(prevKept + 1, j - 1);
			if (j + 1 <= nextKept - 1) after += markerPieceCost(j + 1, nextKept - 1);
			delta += after - before;
			previousAdded = j;
		}
		return delta;
	};

	const tryAddGroup = (group: readonly number[]): boolean => {
		const unique = [...new Set(group)]
			.filter(index => index >= 0 && index < lines.length && !kept.has(index))
			.sort((a, b) => a - b);
		if (unique.length === 0) return true;
		const delta = deltaForGroup(unique);
		if (footprint + delta > budget) return false;
		for (const index of unique) {
			kept.add(index);
			keptSorted.splice(lowerBound(keptSorted, index), 0, index);
		}
		footprint += delta;
		return true;
	};

	const isBashError = (index: number): boolean => ERROR_OR_FAILURE_PATTERN.test(lines[index]!);
	const withRequiredHeadings = (index: number): number[] => [...(searchDependencies.get(index) ?? []), index];

	const addWithContext = (index: number): boolean => {
		if (kept.has(index)) return true;
		if (toolKind === "search") return tryAddGroup(withRequiredHeadings(index));
		const group = [index];
		for (let offset = -CONTEXT_RADIUS; offset <= CONTEXT_RADIUS; offset++) {
			if (offset === 0) continue;
			const neighbor = index + offset;
			if (neighbor < 0 || neighbor >= lines.length || kept.has(neighbor)) continue;
			// Omitted forced errors were already budgeted in priority order; do not smuggle them back as context.
			if (isBashError(neighbor)) continue;
			group.push(neighbor);
		}
		if (tryAddGroup(group)) return true;
		return tryAddGroup([index]);
	};

	// Grouped search headings are restored with any selected body line through
	// searchDependencies; forcing every heading up front lets headers crowd out the
	// highest-ranked match when the budget or artifact id grows. Keep only pagination
	// notices unconditional, and let selected lines bring their own headings.
	const forcedIndexes =
		toolKind === "bash"
			? [...input.errorIndexes, ...input.exceptionIndexes]
			: input.structureIndexes.filter(index => SEARCH_NOTICE_PATTERN.test(lines[index]!));
	const forcedOrder =
		toolKind === "bash"
			? [...trackByRank(input.errorIndexes, scoreByIndex), ...trackByRank(input.exceptionIndexes, scoreByIndex)]
			: trackByRank(forcedIndexes, scoreByIndex);
	const exceptionSet = new Set(input.exceptionIndexes);
	const evictSoftFrameFor = (group: readonly number[]): boolean => {
		const evicted: number[] = [];
		for (const candidate of softFrame) {
			if (!kept.has(candidate) || group.includes(candidate)) continue;
			if (statusPattern.test(lines[candidate]!) || ERROR_OR_FAILURE_PATTERN.test(lines[candidate]!)) continue;
			kept.delete(candidate);
			keptSorted.splice(lowerBound(keptSorted, candidate), 1);
			evicted.push(candidate);
			footprint = Buffer.byteLength(
				render(lines, kept, artifactId, trailingNewline, fenced, toolKind, prefixes).text,
				"utf-8",
			);
			if (tryAddGroup(group)) return true;
		}
		// Restore soft frame when the exceptional line still cannot fit.
		for (const index of evicted) {
			if (kept.has(index)) continue;
			kept.add(index);
			keptSorted.splice(lowerBound(keptSorted, index), 0, index);
		}
		footprint = Buffer.byteLength(
			render(lines, kept, artifactId, trailingNewline, fenced, toolKind, prefixes).text,
			"utf-8",
		);
		return false;
	};
	for (const index of forcedOrder) {
		if (kept.has(index)) continue;
		// Forced lines claim budget before context so first/last/best-ranked errors stay prioritized.
		const group = toolKind === "search" ? withRequiredHeadings(index) : [index];
		if (tryAddGroup(group)) continue;
		// An exceptionally rare line visible in today's truncated baseline matters
		// more than the optional 2nd/3rd frame lines, so release those before dropping it.
		if (exceptionSet.has(index)) evictSoftFrameFor(group);
	}

	const forcedSet = new Set(forcedIndexes);
	for (const entry of ranked) {
		if (alwaysKept.has(entry.index) || forcedSet.has(entry.index) || kept.has(entry.index)) continue;
		addWithContext(entry.index);
	}

	if (toolKind === "bash") {
		// One extra context pass around lines that were already forced/always kept or selected without their neighbours.
		const owners = [...kept].sort(
			(a, b) => (scoreByIndex.get(b) ?? -Infinity) - (scoreByIndex.get(a) ?? -Infinity) || a - b,
		);
		for (const owner of owners) {
			for (let offset = -CONTEXT_RADIUS; offset <= CONTEXT_RADIUS; offset++) {
				if (offset === 0) continue;
				const neighbor = owner + offset;
				if (neighbor < 0 || neighbor >= lines.length || kept.has(neighbor)) continue;
				if (isBashError(neighbor)) continue;
				tryAddGroup([neighbor]);
			}
		}
	}

	if (kept.size >= lines.length) return null;
	const final = render(lines, kept, artifactId, trailingNewline, fenced, toolKind, prefixes);
	if (Buffer.byteLength(final.text, "utf-8") > budget) return null;
	const forcedAndAlways = new Set([...alwaysKept, ...forcedIndexes]);
	const dependencyProtected = new Set<number>();
	if (toolKind === "search") {
		for (const index of kept) {
			for (const dependency of searchDependencies.get(index) ?? []) dependencyProtected.add(dependency);
		}
	}
	const removable = [...kept]
		.filter(index => !forcedAndAlways.has(index) && !dependencyProtected.has(index))
		.sort((a, b) => (scoreByIndex.get(a) ?? 0) - (scoreByIndex.get(b) ?? 0) || b - a);
	return {
		text: final.text,
		omittedRanges: final.omittedRanges,
		markers: final.markers,
		keptLines: kept.size,
		kept,
		removable,
	};
}

/**
 * Shape `text` for the current call. Returns null (keep today's result) when
 * the input is below the per-tool trigger, the scorer returns no usable
 * scores, no line can be omitted, the artifact cannot be supplied, the forced
 * frame cannot fit, the result would exceed today's visible bytes/tokens, or a
 * fully visible result would not measurably save at least
 * {@link GILL_MIN_SAVED_TOKENS}. Already-truncated Bash only requires not
 * being larger than today's visible result.
 */
export async function shapeGillResultDetailed(input: ShapeGillInput): Promise<ShapeGillOutcome> {
	const sourceBytes = Buffer.byteLength(input.text, "utf-8");
	const triggerBytes = Math.max(
		input.minBytes ?? 0,
		input.toolKind === "search" ? GILL_SEARCH_TRIGGER_BYTES : GILL_BASH_TRIGGER_BYTES,
	);
	const fallbackMeta = (): GillDecisionFallbackMeta =>
		input.scorer.decisionFallbackMeta?.() ?? { enabled: false, attempted: false };
	const baselineTokensBefore = estimateTextTokensHeuristic(input.baselineText ?? input.text);
	const skip = (
		reason: GillSkipReason,
		extra: Partial<Pick<GillDecisionMeta, "candidateLines" | "protectedLines" | "tokensBefore" | "tokensAfter">> = {},
	): ShapeGillOutcome => ({
		shaped: null,
		decision: {
			version: 1,
			enabled: true,
			stage: "shaping",
			outcome: "skipped",
			reason,
			sourceBytes,
			triggerBytes,
			tokensBefore: baselineTokensBefore,
			tokensAfter: baselineTokensBefore,
			...extra,
			decisionFallback: fallbackMeta(),
		},
	});
	try {
		if (input.signal?.aborted) return skip("aborted");
		if (sourceBytes < triggerBytes) return skip("too-small");
		if (input.exhaustiveEnabled !== false && isEnumerativeRequest(input.context)) {
			return skip("enumerative-request");
		}
		const baselineText = input.baselineText ?? input.text;
		const suffix = input.visibleSuffix ?? "";
		const baselineVisibleBytes = Buffer.byteLength(baselineText, "utf-8");
		const suffixBytes = Buffer.byteLength(suffix, "utf-8");
		if (baselineVisibleBytes <= 0) return skip("no-saving");
		const windowBudget = input.toolKind === "search" ? GILL_SEARCH_WINDOW_BUDGET : GILL_BASH_WINDOW_BUDGET;
		const totalBudget = Math.min(windowBudget, baselineVisibleBytes);
		const textBudget = totalBudget - suffixBytes;
		if (textBudget <= 0) return skip("no-saving");

		const { body, fenced } = unwrapUntrustedFence(input.text);
		const { lines, trailingNewline } = splitLines(body);
		if (lines.length <= FORCED_HEAD_LINES + FORCED_TAIL_LINES) return skip("too-small");
		const searchDependencies =
			input.toolKind === "search" ? buildSearchHeadingDependencies(lines) : new Map<number, readonly number[]>();

		// Multiline secrets cannot match per-line items, so redact the complete source
		// before selecting items and keep a verified line-index mapping.
		let scoringLines = lines;
		const redactSource = input.scorer.redactSource?.bind(input.scorer);
		if (redactSource) {
			const redactedText = redactSource(input.text);
			if (input.signal?.aborted) return skip("aborted");
			if (redactedText !== input.text) {
				const redactedBody = unwrapUntrustedFence(redactedText);
				if (redactedBody.fenced !== fenced) return skip("not-eligible");
				const redactedLines = splitLines(redactedBody.body).lines;
				if (redactedLines.length !== lines.length) return skip("not-eligible");
				scoringLines = redactedLines;
			}
		}

		const renderLines = scoringLines;
		const alwaysKept = new Set<number>();
		for (let i = 0; i < FORCED_HEAD_LINES; i++) alwaysKept.add(i);
		for (let i = lines.length - FORCED_TAIL_LINES; i < lines.length; i++) alwaysKept.add(i);
		const softFrame: number[] = [];
		for (let i = FORCED_HEAD_LINES - 1; i >= 1; i--) softFrame.push(i);
		for (let i = lines.length - FORCED_TAIL_LINES; i < lines.length - 1; i++) softFrame.push(i);
		if (input.toolKind === "bash") {
			const statusPattern = input.guardsEnabled === false ? LEGACY_STATUS_PATTERN : STATUS_PATTERN;
			for (let i = 0; i < lines.length; i++) {
				if (!alwaysKept.has(i) && statusPattern.test(lines[i]!)) alwaysKept.add(i);
			}
		}
		if (input.toolKind === "search") {
			const includeRequiredHeadings = (index: number) => {
				for (const dependency of searchDependencies.get(index) ?? []) {
					if (alwaysKept.has(dependency)) continue;
					alwaysKept.add(dependency);
					includeRequiredHeadings(dependency);
				}
			};
			for (const index of [...alwaysKept]) includeRequiredHeadings(index);
		}

		const itemIndexes: number[] = [];
		for (let i = 0; i < lines.length; i++) {
			if (alwaysKept.has(i)) continue;
			if (lines[i]!.trim().length === 0) continue;
			if (input.toolKind === "search" && SEARCH_STRUCTURE_PATTERN.test(lines[i]!)) continue;
			itemIndexes.push(i);
		}
		if (itemIndexes.length === 0) {
			return skip("all-protected", {
				candidateLines: 0,
				protectedLines: lines.filter((line, index) => alwaysKept.has(index) || line.trim().length === 0).length,
			});
		}

		const scores = await input.scorer.score(
			itemIndexes.map(index => scoringLines[index]!),
			input.context,
			input.signal,
		);
		if (input.signal?.aborted) return skip("aborted");
		if (!scores) return skip(input.scorer.lastSkipReason?.() ?? "no-match");
		if (scores.length !== itemIndexes.length) return skip("scorer-error");
		if (!scores.every(score => typeof score === "number" && Number.isFinite(score))) return skip("scorer-error");

		const scoreByIndex = new Map<number, number>();
		for (let i = 0; i < itemIndexes.length; i++) scoreByIndex.set(itemIndexes[i]!, scores[i]!);
		const ranked = itemIndexes
			.map((index, order) => ({ index, score: scores[order]! }))
			.sort((a, b) => b.score - a.score || a.index - b.index);

		const errorFlags = input.toolKind === "bash" ? lines.map(line => ERROR_OR_FAILURE_PATTERN.test(line)) : [];
		const structureFlags = input.toolKind === "search" ? lines.map(line => SEARCH_STRUCTURE_PATTERN.test(line)) : [];
		const errorIndexes: number[] = [];
		const structureIndexes: number[] = [];
		if (input.toolKind === "bash") {
			for (let i = 0; i < lines.length; i++) {
				if (!alwaysKept.has(i) && errorFlags[i] && lines[i]!.trim().length > 0) errorIndexes.push(i);
			}
		} else {
			for (let i = 0; i < lines.length; i++) {
				if (!alwaysKept.has(i) && structureFlags[i]) structureIndexes.push(i);
			}
		}
		const effectiveStatusPattern = input.guardsEnabled === false ? LEGACY_STATUS_PATTERN : STATUS_PATTERN;
		const exceptionIndexes =
			input.toolKind === "bash"
				? findExceptionalBashLines(
						lines,
						baselineText,
						input.baselineTruncated === true,
						effectiveStatusPattern,
					).filter(index => !alwaysKept.has(index))
				: [];
		const prefixes: FlagPrefixes = {
			errors: buildPrefix(errorFlags),
			structures: buildPrefix(structureFlags),
		};
		const tokensBefore = estimateTextTokensHeuristic(baselineText);
		const capturedTokensBefore = estimateTextTokensHeuristic(input.text);
		// Bash whose visible result is already truncated gains relevance at the same
		// or smaller size; other full/visible results must save at least 100 tokens.
		const minSavedTokens = input.toolKind === "bash" && input.baselineTruncated === true ? 0 : GILL_MIN_SAVED_TOKENS;

		const selectionInputBase = {
			lines: renderLines,
			fenced,
			trailingNewline,
			toolKind: input.toolKind,
			prefixes,
			alwaysKept,
			softFrame,
			errorIndexes,
			exceptionIndexes,
			structureIndexes,
			searchDependencies,
			ranked,
			scoreByIndex,
			budgetBytes: textBudget,
			statusPattern: effectiveStatusPattern,
		} as const;

		const applyVisibilityConstraint = (
			outcome: SelectionOutcome,
			artifactId: string,
		): {
			text: string;
			omittedRanges: readonly GillOmittedRange[];
			markers: readonly GillGeneratedOutputNotice[];
			keptLines: number;
			tokensAfter: number;
		} | null => {
			const kept = new Set(outcome.kept);
			let removalCursor = 0;
			while (true) {
				if (kept.size >= lines.length) return null;
				const final = render(renderLines, kept, artifactId, trailingNewline, fenced, input.toolKind, prefixes);
				const visible = final.text + suffix;
				const textBytes = Buffer.byteLength(final.text, "utf-8");
				const visibleBytes = Buffer.byteLength(visible, "utf-8");
				const tokensAfter = estimateTextTokensHeuristic(visible);
				const byteOk = textBytes <= textBudget && visibleBytes <= baselineVisibleBytes;
				const tokenOk = tokensAfter <= tokensBefore && tokensBefore - tokensAfter >= minSavedTokens;
				if (byteOk && tokenOk) {
					return {
						text: final.text,
						omittedRanges: final.omittedRanges,
						markers: final.markers,
						keptLines: kept.size,
						tokensAfter,
					};
				}
				let removed = false;
				while (removalCursor < outcome.removable.length) {
					const candidate = outcome.removable[removalCursor]!;
					removalCursor++;
					if (kept.delete(candidate)) {
						if (input.toolKind === "search") {
							// Recompute heading dependencies to a fixpoint so removing the last
							// row in a nested group also removes its now-orphaned ## file and # dir
							// headings, while never deleting always-kept frame headings.
							let pruned = true;
							while (pruned) {
								pruned = false;
								for (let index = 0; index < lines.length; index++) {
									if (!kept.has(index) || alwaysKept.has(index) || !/^#{1,2}\s/.test(renderLines[index]!))
										continue;
									const stillNeeded = [...kept].some(
										keptIndex =>
											keptIndex !== index && (searchDependencies.get(keptIndex) ?? []).includes(index),
									);
									if (!stillNeeded) {
										kept.delete(index);
										pruned = true;
									}
								}
							}
						}
						removed = true;
						break;
					}
				}
				if (!removed) return null;
			}
		};

		let artifactId = input.artifact.existingId;
		if (!artifactId) {
			const provisional = selectWithinBudget({ ...selectionInputBase, artifactId: PLACEHOLDER_ARTIFACT_ID });
			if (!provisional) return skip("no-saving");
			if (!applyVisibilityConstraint(provisional, PLACEHOLDER_ARTIFACT_ID)) return skip("no-saving");
			if (!input.artifact.save) return skip("artifact-failure");
			const saved = await input.artifact.save(input.text);
			if (input.signal?.aborted) return skip("aborted");
			if (!saved) return skip("artifact-failure");
			artifactId = saved;
		}

		const selected = selectWithinBudget({ ...selectionInputBase, artifactId });
		if (!selected) return skip("no-saving");
		const finalized = applyVisibilityConstraint(selected, artifactId);
		if (!finalized) return skip("no-saving");

		const totalLines = splitLines(input.text).lines.length;
		const retainedFenceLines = fenced ? 2 : 0;
		const shaped: ShapeGillSuccess = {
			text: finalized.text,
			meta: {
				kind: "gill",
				artifactId,
				tokensBefore,
				tokensAfter: finalized.tokensAfter,
				capturedTokensBefore,
				totalLines,
				keptLines: finalized.keptLines + retainedFenceLines,
				omittedRanges: finalized.omittedRanges,
			},
		};
		generatedOutputNotices.set(shaped.meta, finalized.markers);
		return {
			shaped,
			decision: {
				version: 1,
				enabled: true,
				stage: "shaping",
				outcome: "shaped",
				sourceBytes,
				triggerBytes,
				tokensBefore,
				tokensAfter: finalized.tokensAfter,
				candidateLines: itemIndexes.length,
				protectedLines: lines.length - itemIndexes.length,
				artifactId,
				decisionFallback: fallbackMeta(),
			},
		};
	} catch {
		return skip("scorer-error");
	}
}

export async function shapeGillResult(input: ShapeGillInput): Promise<ShapeGillSuccess | null> {
	return (await shapeGillResultDetailed(input)).shaped;
}

export function countGillSourceNewlines(text: string): number {
	return countNewlines(text);
}
