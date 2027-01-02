import { sanitizeDisplayLine, sanitizeText } from "@gajae-code/utils";

/** Maximum accepted size of a secrets.yml file. */
export const MAX_SECRETS_FILE_BYTES = 512 * 1024;
/** Maximum number of configured entries accepted from a secrets.yml file. */
export const MAX_SECRETS_ENTRY_COUNT = 1024;
/** Maximum UTF-8 byte length of a single configured secret content value. */
export const MAX_SECRET_CONTENT_BYTES = 8 * 1024;
/**
 * Maximum per-read secret lookbehind retained for secret-aware partial previews.
 * Larger required context suppresses the partial preview instead of enlarging
 * the capture buffer.
 */
export const MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES = MAX_SECRET_CONTENT_BYTES;

function displaySecretForm(content: string): string {
	const lineSafe = content
		.replace(/\r\n?|\u2028|\u2029/gu, "\n")
		.split("\n")
		.map(line => sanitizeDisplayLine(line))
		.join("\n");
	return sanitizeDisplayLine(lineSafe.replace(/[\t\u2028\u2029]+/gu, " "));
}

/**
 * Canonical forms a plain secret can take after captured output is sanitized.
 * The raw configured value, its sanitizeText form, and its single-line display
 * form must all be protected consistently by preview boundary checks, artifact
 * redaction, and provider-bound obfuscation.
 */
export function plainSecretVariants(content: string): string[] {
	const displayForm = displaySecretForm(content);
	const variants =
		displayForm.trim().length === 0
			? [content, sanitizeText(content)]
			: [content, sanitizeText(content), displayForm];
	const result: string[] = [];
	for (const value of variants) {
		if (value.length === 0 || result.includes(value)) continue;
		result.push(value);
	}
	return result;
}

/** Expand configured plain secrets to their deduplicated canonical variants. */
export function expandPlainSecretVariants(contents: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const content of contents) {
		for (const variant of plainSecretVariants(content)) {
			if (seen.has(variant)) continue;
			seen.add(variant);
			result.push(variant);
		}
	}
	return result;
}

const MULTILINE_BREAK_RE = /\r\n?|\n|\u2028|\u2029/u;
const MULTILINE_SPLIT_RE = /\r\n?|\n|\u2028|\u2029/u;

/**
 * Non-empty line fragments of configured multi-line plain secrets. A cut that
 * keeps only one side of a multi-line secret leaves one of these fragments in
 * the output, where whole-value masking can no longer recognize it.
 */
export function multilineSecretFragments(contents: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const content of expandPlainSecretVariants(contents)) {
		if (!MULTILINE_SPLIT_RE.test(content)) continue;
		for (const fragment of content.split(MULTILINE_SPLIT_RE)) {
			if (fragment.length === 0 || seen.has(fragment)) continue;
			seen.add(fragment);
			result.push(fragment);
		}
	}
	result.sort((a, b) => b.length - a.length);
	return result;
}

const REDACTED_MARKER = "[REDACTED]";

const REDACTION_MARKER_CANDIDATES = [
	REDACTED_MARKER,
	"[MASKED]",
	"[HIDDEN]",
	"[SECRET]",
	"[WITHHELD]",
	"[REDACTED-1]",
	"[REDACTED-2]",
];

interface TextRange {
	start: number;
	end: number;
}

/**
 * Pick a replacement marker that contains none of the configured fragments.
 * Reusing `[REDACTED]` when a fragment is contained in it would both expose
 * that fragment and make repeated masking passes rewrite the marker itself.
 */
function selectRedactionMarker(fragments: readonly string[]): string {
	for (const candidate of REDACTION_MARKER_CANDIDATES) {
		if (!fragments.some(fragment => candidate.includes(fragment))) return candidate;
	}
	const used = new Set<string>();
	for (const fragment of fragments) {
		for (const char of fragment) used.add(char);
	}
	for (let codePoint = 0xe000; codePoint <= 0x10ffff; codePoint++) {
		if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
		const char = String.fromCodePoint(codePoint);
		if (used.has(char)) continue;
		const marker = char.repeat(8);
		if (!fragments.some(fragment => marker.includes(fragment))) return marker;
	}
	return REDACTED_MARKER;
}

/** Bound for fragment presence probes and incremental fragment-range merging; past this, fail closed. */
const MAX_FRAGMENT_MATCH_WORK = 100_000;
const FRAGMENT_PROBE_WORK_CHARS = 1024;

function addMergedRange(ranges: TextRange[], start: number, end: number): void {
	const last = ranges[ranges.length - 1];
	if (!last || start >= last.end) {
		ranges.push({ start, end });
		return;
	}
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.end <= start) low = mid + 1;
		else high = mid;
	}
	const index = low;
	const current = ranges[index];
	if (!current) {
		ranges.push({ start, end });
		return;
	}
	if (end <= current.start) {
		ranges.splice(index, 0, { start, end });
		return;
	}
	const mergedStart = Math.min(start, current.start);
	let mergedEnd = Math.max(end, current.end);
	let next = index + 1;
	while (next < ranges.length && ranges[next]!.start < mergedEnd) {
		mergedEnd = Math.max(mergedEnd, ranges[next]!.end);
		next++;
	}
	ranges[index] = { start: mergedStart, end: mergedEnd };
	if (next > index + 1) ranges.splice(index + 1, next - (index + 1));
}

/**
 * Mask line fragments of configured multi-line plain secrets that remain in
 * truncated output. Whole-value redaction cannot match a fragment whose other
 * lines were cut away, so mask those fragments fail-closed. Every occurrence
 * is located in the original text, including source text shaped like a
 * redaction marker, and overlapping ranges are merged so a later-starting
 * fragment cannot survive because an earlier match consumed its start. The
 * replacement marker is chosen to contain no configured fragment, so literal
 * marker-shaped source text cannot suppress masking and repeated passes stay
 * idempotent without trusting source markers.
 */
export function maskMultilineSecretFragments(text: string, contents: readonly string[]): string {
	if (text.length === 0 || !contents.some(content => MULTILINE_BREAK_RE.test(content))) return text;
	const fragments = multilineSecretFragments(contents);
	if (fragments.length === 0) return text;
	const marker = selectRedactionMarker(fragments);
	const merged: TextRange[] = [];
	const probeWork = Math.max(1, Math.ceil(text.length / FRAGMENT_PROBE_WORK_CHARS));
	let work = 0;
	for (const fragment of fragments) {
		work += probeWork;
		if (work > MAX_FRAGMENT_MATCH_WORK) return REDACTED_MARKER;
		let index = text.indexOf(fragment);
		while (index !== -1) {
			work++;
			if (work > MAX_FRAGMENT_MATCH_WORK) return REDACTED_MARKER;
			const end = index + fragment.length;
			addMergedRange(merged, index, end);
			index = text.indexOf(fragment, index + 1);
		}
	}
	if (merged.length === 0) return text;
	let output = "";
	let cursor = 0;
	for (const range of merged) {
		output += text.slice(cursor, range.start) + marker;
		cursor = range.end;
	}
	output += text.slice(cursor);
	return output;
}
