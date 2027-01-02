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

interface TextRange {
	start: number;
	end: number;
}

function findRedactedMarkerRanges(text: string): TextRange[] {
	const ranges: TextRange[] = [];
	let index = text.indexOf(REDACTED_MARKER);
	while (index !== -1) {
		ranges.push({ start: index, end: index + REDACTED_MARKER.length });
		index = text.indexOf(REDACTED_MARKER, index + REDACTED_MARKER.length);
	}
	return ranges;
}

function overlapsProtectedRange(start: number, end: number, ranges: readonly TextRange[]): boolean {
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]!.end <= start) low = mid + 1;
		else high = mid;
	}
	return low < ranges.length && ranges[low]!.start < end;
}

/**
 * Mask line fragments of configured multi-line plain secrets that remain in
 * truncated output. Whole-value redaction cannot match a fragment whose other
 * lines were cut away, so mask those fragments fail-closed. Every occurrence
 * is located in the original text and overlapping ranges are merged so a
 * later-starting fragment cannot survive because an earlier match consumed
 * its start. Existing replacement markers are left intact so repeated masking
 * passes stay idempotent and cannot expand output again.
 */
export function maskMultilineSecretFragments(text: string, contents: readonly string[]): string {
	if (text.length === 0 || !contents.some(content => MULTILINE_BREAK_RE.test(content))) return text;
	const fragments = multilineSecretFragments(contents);
	if (fragments.length === 0) return text;
	const present = fragments.filter(fragment => text.includes(fragment));
	if (present.length === 0) return text;
	const protectedRanges = text.includes(REDACTED_MARKER) ? findRedactedMarkerRanges(text) : [];
	const matches: TextRange[] = [];
	for (const fragment of present) {
		let index = text.indexOf(fragment);
		while (index !== -1) {
			const end = index + fragment.length;
			if (protectedRanges.length === 0 || !overlapsProtectedRange(index, end, protectedRanges)) {
				matches.push({ start: index, end });
			}
			index = text.indexOf(fragment, index + 1);
		}
	}
	if (matches.length === 0) return text;
	matches.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: TextRange[] = [];
	for (const range of matches) {
		const last = merged[merged.length - 1];
		if (last && range.start < last.end) {
			if (range.end > last.end) last.end = range.end;
			continue;
		}
		merged.push({ ...range });
	}
	let output = "";
	let cursor = 0;
	for (const range of merged) {
		output += text.slice(cursor, range.start) + REDACTED_MARKER;
		cursor = range.end;
	}
	output += text.slice(cursor);
	return output;
}
