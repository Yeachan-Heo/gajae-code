import { sanitizeDisplayLine, sanitizeText } from "@gajae-code/utils";
import { type ExcerptSecretRange, findExcerptSecretRanges } from "../session/internal/mask-excerpt-secrets";
import type { SecretEntry } from "./obfuscator";
import { compileSecretRegex } from "./regex";

const REDACTED = "[REDACTED]";

export interface LinePreservingSecretRedactor {
	hasSecrets(): boolean;
	/** Whether any configured regex entry can match text that line-oriented caps split. */
	hasRegex(): boolean;
	hasMatch(text: string): boolean;
	redact(text: string): string;
}

function mergeOverlappingRanges(ranges: ExcerptSecretRange[]): ExcerptSecretRange[] {
	if (ranges.length <= 1) return ranges;
	ranges.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: ExcerptSecretRange[] = [];
	for (const range of ranges) {
		const last = merged[merged.length - 1];
		if (last && range.start < last.end) {
			last.end = Math.max(last.end, range.end);
			continue;
		}
		merged.push({ start: range.start, end: range.end });
	}
	return merged;
}

/** Keep every newline sequence in a match so line-indexed items stay aligned. */
function redactMatchPreservingLines(match: string): string {
	if (!match.includes("\n") && !match.includes("\r") && !match.includes("\u2028") && !match.includes("\u2029"))
		return REDACTED;
	let output = "";
	let hasSegmentText = false;
	for (let i = 0; i < match.length; i++) {
		const char = match[i]!;
		if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
			if (hasSegmentText) {
				output += REDACTED;
				hasSegmentText = false;
			}
			output += char;
		} else {
			hasSegmentText = true;
		}
	}
	if (hasSegmentText) output += REDACTED;
	return output;
}

function displaySecretForm(content: string): string {
	const lineSafe = content
		.replace(/\r\n?|\u2028|\u2029/gu, "\n")
		.split("\n")
		.map(line => sanitizeDisplayLine(line))
		.join("\n");
	return sanitizeDisplayLine(lineSafe.replace(/[\t\u2028\u2029]+/gu, " "));
}

/**
 * Build a non-reversible redactor covering every configured secret type. Unlike
 * the session obfuscator it keeps newline characters inside multiline matches,
 * so a redacted copy keeps the original line numbering for scorer items and
 * saved artifacts.
 */
export function createLinePreservingSecretRedactor(entries: readonly SecretEntry[]): LinePreservingSecretRedactor {
	const plain: string[] = [];
	const seenPlain = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "plain" || entry.content.length === 0) continue;
		// Captured output passes through sanitizeText before outbound redaction, so a
		// configured secret (for example a CRLF private key) can reach the redactor in
		// a normalized form that no longer matches the literal configured value.
		const displayForm = displaySecretForm(entry.content);
		const variants =
			displayForm.trim().length === 0
				? [entry.content, sanitizeText(entry.content)]
				: [entry.content, sanitizeText(entry.content), displayForm];
		for (const value of variants) {
			if (value.length === 0 || seenPlain.has(value)) continue;
			seenPlain.add(value);
			plain.push(value);
		}
	}
	const regexes = entries
		.filter(entry => entry.type === "regex")
		.map(entry => compileSecretRegex(entry.content, entry.flags));
	const hasSecrets = plain.length > 0 || regexes.length > 0;

	const collectRanges = (text: string): ExcerptSecretRange[] => {
		const ranges: ExcerptSecretRange[] = findExcerptSecretRanges(text, plain);
		for (const regex of regexes) {
			regex.lastIndex = 0;
			for (;;) {
				const match = regex.exec(text);
				if (match === null) break;
				if (match[0].length === 0) {
					if (regex.lastIndex >= text.length) break;
					regex.lastIndex++;
					continue;
				}
				ranges.push({ start: match.index, end: match.index + match[0].length });
			}
		}
		return ranges.length === 0 ? [] : mergeOverlappingRanges(ranges);
	};

	return {
		hasSecrets: () => hasSecrets,
		hasRegex: () => regexes.length > 0,
		hasMatch(text: string): boolean {
			return hasSecrets && text.length > 0 && collectRanges(text).length > 0;
		},
		redact(text: string): string {
			if (!hasSecrets || text.length === 0) return text;
			const merged = collectRanges(text);
			if (merged.length === 0) return text;
			let output = "";
			let end = 0;
			for (const range of merged) {
				output += text.slice(end, range.start);
				output += redactMatchPreservingLines(text.slice(range.start, range.end));
				end = range.end;
			}
			return output + text.slice(end);
		},
	};
}
