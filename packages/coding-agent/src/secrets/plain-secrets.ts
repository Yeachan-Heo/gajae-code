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

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Mask line fragments of configured multi-line plain secrets that remain in
 * truncated output. Whole-value redaction cannot match a fragment whose other
 * lines were cut away, so mask those fragments fail-closed.
 */
export function maskMultilineSecretFragments(text: string, contents: readonly string[]): string {
	if (text.length === 0 || !contents.some(content => MULTILINE_BREAK_RE.test(content))) return text;
	const fragments = multilineSecretFragments(contents);
	if (fragments.length === 0) return text;
	const present = fragments.filter(fragment => text.includes(fragment));
	if (present.length === 0) return text;
	const pattern = present.map(escapeRegExp).join("|");
	return text.replace(new RegExp(pattern, "gu"), "[REDACTED]");
}
