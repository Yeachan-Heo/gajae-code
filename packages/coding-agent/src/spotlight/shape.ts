/**
 * Spotlight line selection for large Bash and search tool output.
 *
 * Scores non-forced lines through a {@link SpotlightScorer}, keeps the highest
 * scored lines that fit inside the existing result budget, and always keeps
 * head, tail, error/failure/status, and search-structure lines. Every gap is
 * replaced by a marker naming the omitted line range and the full artifact.
 * Any failure returns null so the caller keeps the existing output untouched.
 */
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { SpotlightCallContext, SpotlightOmittedRange, SpotlightScorer, SpotlightShapingMeta } from "./types";

const FENCE_OPEN = "<untrusted-content>\n";
const FENCE_CLOSE = "\n</untrusted-content>";
const FORCED_HEAD_LINES = 3;
const FORCED_TAIL_LINES = 3;
const MARKER_RESERVE_BYTES = 110;
const PLACEHOLDER_ARTIFACT_ID = "0".repeat(24);

const ERROR_OR_FAILURE_PATTERN =
	/\b(?:errors?|fail(?:ed|ing|s|ure|ures)?|fatal|exception|panic|traceback|denied|refused|aborted|segmentation\s+fault|assert(?:ion)?\s+failed|not\s+found|no\s+such\s+file|cannot|can't|unable)\b/i;
const STATUS_PATTERN = /\b(?:exit\s+(?:code|status)|exited\s+with|command\s+exited|status\s*[:=]\s*-?\d+)\b/i;
const SEARCH_STRUCTURE_PATTERN = /^\s*(?:#{1,6}\s|Showing files\b|Skipped\b)/;

function isForcedLine(line: string, toolKind: "bash" | "search"): boolean {
	if (ERROR_OR_FAILURE_PATTERN.test(line) || STATUS_PATTERN.test(line)) return true;
	return toolKind === "search" && SEARCH_STRUCTURE_PATTERN.test(line);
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

function render(
	lines: readonly string[],
	kept: ReadonlySet<number>,
	artifactId: string,
	trailingNewline: boolean,
	fenced: boolean,
): { text: string; omittedRanges: SpotlightOmittedRange[] } {
	const pieces: string[] = [];
	const omittedRanges: SpotlightOmittedRange[] = [];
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
		omittedRanges.push({ start: start + 1, end: end + 1 });
		const count = end - start + 1;
		const label = count === 1 ? `line ${start + 1}` : `lines ${start + 1}-${end + 1}`;
		pieces.push(`… [${label} omitted · full output: artifact://${artifactId}]`);
	}
	let body = pieces.join("\n");
	if (trailingNewline) body += "\n";
	if (fenced) body = `${FENCE_OPEN}${body}${FENCE_CLOSE}`;
	return { text: body, omittedRanges };
}

export interface ShapeSpotlightInput {
	readonly text: string;
	/** Today's visible result text; shaping is adopted only when it saves tokens against this. */
	readonly baselineText: string;
	readonly toolKind: "bash" | "search";
	readonly context: SpotlightCallContext;
	readonly scorer: SpotlightScorer;
	readonly artifact: {
		/** An already-published complete artifact holding `text`, if one exists. */
		readonly existingId?: string;
		/** Save `text` as an artifact when no artifact exists yet. */
		readonly save?: (original: string) => Promise<string | undefined>;
	};
	signal?: AbortSignal;
}

export interface ShapeSpotlightSuccess {
	readonly text: string;
	readonly meta: SpotlightShapingMeta;
}

/**
 * Shape `text` for the current call. Returns null (keep today's result) when
 * the scorer returns no usable scores, no line can be omitted, the artifact
 * cannot be supplied, or the shaped text does not measurably save tokens.
 */
export async function shapeSpotlightResult(input: ShapeSpotlightInput): Promise<ShapeSpotlightSuccess | null> {
	try {
		if (input.signal?.aborted) return null;
		if (Buffer.byteLength(input.baselineText, "utf-8") <= 0) return null;
		const { body, fenced } = unwrapUntrustedFence(input.text);
		const { lines, trailingNewline } = splitLines(body);
		if (lines.length <= FORCED_HEAD_LINES + FORCED_TAIL_LINES) return null;

		const forced = new Set<number>();
		for (let i = 0; i < Math.min(FORCED_HEAD_LINES, lines.length); i++) forced.add(i);
		for (let i = Math.max(0, lines.length - FORCED_TAIL_LINES); i < lines.length; i++) forced.add(i);
		for (let i = 0; i < lines.length; i++) {
			if (!forced.has(i) && isForcedLine(lines[i]!, input.toolKind)) forced.add(i);
		}

		const candidates: number[] = [];
		for (let i = 0; i < lines.length; i++) {
			if (!forced.has(i) && lines[i]!.trim().length > 0) candidates.push(i);
		}
		if (candidates.length === 0) return null;

		const scores = await input.scorer.score(
			candidates.map(index => lines[index]!),
			input.context,
			input.signal,
		);
		if (input.signal?.aborted || !scores || scores.length !== candidates.length) return null;
		if (!scores.every(score => typeof score === "number" && Number.isFinite(score))) return null;

		const ranked = candidates
			.map((index, order) => ({ index, score: scores[order]! }))
			.filter(entry => entry.score > 0)
			.sort((a, b) => b.score - a.score || a.index - b.index);

		const baselineBytes = Buffer.byteLength(input.baselineText, "utf-8");
		const limit = baselineBytes - 1;
		const forcedRender = render(lines, forced, PLACEHOLDER_ARTIFACT_ID, trailingNewline, fenced);
		if (Buffer.byteLength(forcedRender.text, "utf-8") > limit) return null;

		const kept = new Set(forced);
		let estimatedBytes = Buffer.byteLength(forcedRender.text, "utf-8");
		for (const entry of ranked) {
			const lineBytes = Buffer.byteLength(lines[entry.index]!, "utf-8");
			if (estimatedBytes + lineBytes + MARKER_RESERVE_BYTES > limit) continue;
			kept.add(entry.index);
			estimatedBytes += lineBytes + MARKER_RESERVE_BYTES;
		}

		if (kept.size >= lines.length) return null;
		const planned = render(lines, kept, PLACEHOLDER_ARTIFACT_ID, trailingNewline, fenced);
		if (Buffer.byteLength(planned.text, "utf-8") > limit) return null;

		// Only save the artifact once a plausible selection exists; if saving fails, do not cut.
		let artifactId = input.artifact.existingId;
		if (!artifactId) {
			if (!input.artifact.save) return null;
			const saved = await input.artifact.save(input.text);
			if (!saved) return null;
			artifactId = saved;
		}
		if (input.signal?.aborted) return null;

		const rankedOptional = ranked.filter(entry => kept.has(entry.index)).reverse(); // lowest score first
		const tokensBefore = estimateTextTokensHeuristic(input.baselineText);
		let current = render(lines, kept, artifactId, trailingNewline, fenced);
		let currentBytes = Buffer.byteLength(current.text, "utf-8");
		let tokensAfter = estimateTextTokensHeuristic(current.text);
		while ((currentBytes > limit || tokensAfter >= tokensBefore) && rankedOptional.length > 0) {
			const drop = rankedOptional.shift();
			if (!drop) break;
			kept.delete(drop.index);
			current = render(lines, kept, artifactId, trailingNewline, fenced);
			currentBytes = Buffer.byteLength(current.text, "utf-8");
			tokensAfter = estimateTextTokensHeuristic(current.text);
		}
		if (currentBytes > limit || tokensAfter >= tokensBefore) return null;
		if (current.omittedRanges.length === 0) return null;

		return {
			text: current.text,
			meta: {
				kind: "spotlight",
				artifactId,
				tokensBefore,
				tokensAfter,
				totalLines: lines.length,
				keptLines: kept.size,
				omittedRanges: current.omittedRanges,
			},
		};
	} catch {
		return null;
	}
}
