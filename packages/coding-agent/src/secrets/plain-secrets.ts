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
