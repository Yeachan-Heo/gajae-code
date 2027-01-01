/**
 * Deterministic exact-result lane for explicit literal list-all/count requests.
 *
 * Given a known source and an explicit literal, scan the source as plain text
 * (no regex interpretation), preserve row order, duplicates and numeric fields,
 * and return the computed count plus matching rows. This module performs no
 * intent inference beyond conservative explicit list/count phrasing and literal
 * extraction; callers remain responsible for source authorization and masking.
 */

export interface DeterministicLiteralRequest {
	readonly literal: string;
	readonly wantsList: boolean;
	readonly wantsCount: boolean;
}

export interface DeterministicLiteralMatch {
	readonly lineNumber: number;
	readonly text: string;
}

export interface DeterministicLiteralResult {
	readonly ok: true;
	readonly literal: string;
	readonly totalLines: number;
	readonly matchedLines: readonly DeterministicLiteralMatch[];
	readonly matchCount: number;
}

export const GILL_DETERMINISTIC_MAX_SOURCE_BYTES = 4 * 1024 * 1024;
export const GILL_DETERMINISTIC_MAX_SOURCE_LINES = 100_000;

export interface DeterministicLiteralLimits {
	readonly maxSourceBytes?: number;
	readonly maxLines?: number;
}

export type DeterministicLiteralFailure = {
	readonly ok: false;
	readonly reason: "empty-literal" | "invalid-utf8" | "too-large";
};

const COUNT_PATTERN =
	/\b(?:exact\s+count|count(?:ing|s)?|how\s+many|number\s+of|total\s+(?:number|count)|tally|tallies)\b|(?:몇\s*개|개수|총\s*개수|세어|카운트)|(?:いくつ|件数|数えて)/iu;
const LIST_ALL_PATTERN =
	/\b(?:list|enumerate|show|give|report|return|print|output)\b[\s\S]*\b(?:all|every|each)\b|\b(?:all|every|each)\s+(?:matching\s+)?(?:lines?|rows?|matches?|occurrences?|entries|items?)\b|(?:모두|모든|전부|나열|목록)|(?:すべて|全て|全部|列挙|一覧)/iu;

const QUOTED_LITERAL_PATTERN = /`([^`]*)`|"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
const KEYWORD_LITERAL_PATTERN =
	/(?:containing|contains?|matching|matches?(?:\s+for)?|occurrences?\s+of|instances?\s+of|lines?\s+(?:with|containing)|rows?\s+(?:with|containing))\s+(?:the\s+)?(?:(?:literal|word|string|text|token|phrase|keyword|term)\s+)?(?:`([^`]*)`|"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s,;]+))/i;
const STOPWORD_LITERALS = new Set([
	"all",
	"any",
	"anything",
	"each",
	"entries",
	"entry",
	"everything",
	"every",
	"it",
	"item",
	"items",
	"keyword",
	"keywords",
	"line",
	"lines",
	"match",
	"matches",
	"nothing",
	"occurrence",
	"occurrences",
	"one",
	"ones",
	"pattern",
	"patterns",
	"row",
	"rows",
	"some",
	"something",
	"string",
	"strings",
	"term",
	"terms",
	"text",
	"that",
	"them",
	"these",
	"this",
	"those",
	"token",
	"tokens",
	"value",
	"values",
	"what",
	"when",
	"where",
	"which",
	"who",
	"word",
	"words",
]);
const SOURCE_PATH_PATTERN =
	/(?:^|[\s"'`(=<>])((?:[A-Za-z0-9_.@~/-]*\/)?[A-Za-z0-9_.@-]+\.(?:log|txt|jsonl|json|csv|tsv|md|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|sql|yml|yaml|xml|html|css|sh|toml|ini|conf))(?=$|[\s"'`),.;:!?\]])/g;
const SOURCE_EXTENSIONS = new Set([
	"log",
	"txt",
	"jsonl",
	"json",
	"csv",
	"tsv",
	"md",
	"ts",
	"tsx",
	"js",
	"jsx",
	"mjs",
	"cjs",
	"py",
	"go",
	"rs",
	"java",
	"kt",
	"c",
	"cc",
	"cpp",
	"h",
	"hpp",
	"sql",
	"yml",
	"yaml",
	"xml",
	"html",
	"css",
	"sh",
	"toml",
	"ini",
	"conf",
]);

function normalizeQuotedLiteral(value: string): string | undefined {
	return value.length === 0 ? undefined : value;
}

function stripTrailingPunctuation(value: string): string {
	return value.replace(/[.,;:!?]+$/u, "");
}

function normalizeUnquotedLiteral(value: string): string | undefined {
	const cleaned = stripTrailingPunctuation(value.trim());
	if (cleaned.length === 0) return undefined;
	if (STOPWORD_LITERALS.has(cleaned.toLowerCase())) return undefined;
	return cleaned;
}

function looksLikeSourcePath(value: string): boolean {
	const trimmed = value.replace(/^[`'"]|[`'"]$/g, "").trim();
	if (!trimmed || trimmed.includes("://") || /^https?:/i.test(trimmed)) return false;
	const lastDot = trimmed.lastIndexOf(".");
	if (lastDot <= 0 || lastDot === trimmed.length - 1) return false;
	return SOURCE_EXTENSIONS.has(trimmed.slice(lastDot + 1).toLowerCase());
}

/** Extract named source paths from a request, preserving request order and uniqueness. */
export function extractDeterministicSourcePaths(requestText: string): string[] {
	const paths: string[] = [];
	const seen = new Set<string>();
	for (const match of requestText.matchAll(SOURCE_PATH_PATTERN)) {
		const candidate = match[1]!.replace(/^[`'"]|[`'"]$/g, "");
		if (!candidate || seen.has(candidate)) continue;
		seen.add(candidate);
		paths.push(candidate);
	}
	return paths;
}

function literalFromQuotedMatch(match: RegExpExecArray): string | undefined {
	const raw = match[1] ?? match[2] ?? match[3];
	if (raw === undefined) return undefined;
	if (match[2] !== undefined) {
		try {
			return JSON.parse(`"${raw}"`) as string;
		} catch {
			return raw;
		}
	}
	return raw;
}

function unquotedLiteralEndsClause(after: string): boolean {
	if (after.trim().length === 0) return true;
	if (/^[\s]*[.,;:!?)\]}]/u.test(after)) return true;
	return /^[\s]+(?:and|or|then)\b[\s]+(?:also\s+)?(?:count|report|list|show|give|print|output|return|include|tally|enumerate|total|tell|explain|verify|check|describe|state|provide|fetch|find|compute|calculate)\b/iu.test(
		after,
	);
}

function extractLiteral(requestText: string): string | undefined {
	const sourcePaths = new Set(extractDeterministicSourcePaths(requestText));
	// Prefer a literal explicitly introduced by a containing/matching phrase;
	// skip rejected candidates (such as a quoted source path) and keep scanning.
	const keywordPattern = new RegExp(KEYWORD_LITERAL_PATTERN.source, `${KEYWORD_LITERAL_PATTERN.flags}g`);
	for (const keyword of requestText.matchAll(keywordPattern)) {
		const quoted = keyword[1] ?? keyword[2] ?? keyword[3];
		if (quoted !== undefined) {
			const decoded =
				keyword[2] !== undefined
					? (() => {
							try {
								return JSON.parse(`"${keyword[2]}"`) as string;
							} catch {
								return keyword[2]!;
							}
						})()
					: quoted;
			const cleaned = normalizeQuotedLiteral(decoded);
			if (cleaned !== undefined && !looksLikeSourcePath(cleaned) && !sourcePaths.has(cleaned)) return cleaned;
			continue;
		}
		if (keyword[4] !== undefined) {
			const after = requestText.slice((keyword.index ?? 0) + keyword[0].length);
			if (!unquotedLiteralEndsClause(after)) continue;
			const cleaned = normalizeUnquotedLiteral(keyword[4]);
			if (cleaned !== undefined && !looksLikeSourcePath(cleaned) && !sourcePaths.has(cleaned)) return cleaned;
		}
	}
	// Fall back to a quoted/backticked literal that is not a source path.
	for (const match of requestText.matchAll(QUOTED_LITERAL_PATTERN)) {
		const literal = literalFromQuotedMatch(match);
		if (literal === undefined) continue;
		if (normalizeQuotedLiteral(literal) === undefined) continue;
		if (looksLikeSourcePath(literal) || sourcePaths.has(literal)) continue;
		return literal;
	}
	return undefined;
}

/** Parse an explicit literal list-all/count request; returns undefined when not explicit. */
export function extractDeterministicLiteralRequest(requestText: string): DeterministicLiteralRequest | undefined {
	const trimmed = requestText.trim();
	if (!trimmed) return undefined;
	const wantsCount = COUNT_PATTERN.test(trimmed);
	const wantsList = LIST_ALL_PATTERN.test(trimmed);
	if (!wantsCount && !wantsList) return undefined;
	if (extractDeterministicSourcePaths(trimmed).length !== 1) return undefined;
	const literal = extractLiteral(trimmed);
	if (literal === undefined) return undefined;
	return { literal, wantsList, wantsCount };
}

function splitSourceLines(source: string): string[] {
	const lines = source.split(/\r\n|\n|\r/);
	if (lines.length > 0 && lines[lines.length - 1] === "" && /(?:\r\n|\n|\r)$/u.test(source)) {
		lines.pop();
	}
	return lines;
}

/** Compute exact literal matches over the full source text; literal is never a regex. */
export function computeDeterministicLiteralMatches(
	source: string | Uint8Array,
	literal: string,
	limits?: DeterministicLiteralLimits,
): DeterministicLiteralResult | DeterministicLiteralFailure {
	if (literal.length === 0) return { ok: false, reason: "empty-literal" };
	const sourceBytes = typeof source === "string" ? Buffer.byteLength(source, "utf-8") : source.byteLength;
	const maxSourceBytes = limits?.maxSourceBytes ?? GILL_DETERMINISTIC_MAX_SOURCE_BYTES;
	if (sourceBytes > maxSourceBytes) return { ok: false, reason: "too-large" };
	let text: string;
	if (typeof source === "string") {
		text = source;
	} else {
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(source);
		} catch {
			return { ok: false, reason: "invalid-utf8" };
		}
	}
	const maxLines = limits?.maxLines ?? GILL_DETERMINISTIC_MAX_SOURCE_LINES;
	let roughLines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) roughLines++;
		if (roughLines > maxLines) return { ok: false, reason: "too-large" };
	}
	const lines = splitSourceLines(text);
	if (lines.length > maxLines) return { ok: false, reason: "too-large" };
	const matchedLines: DeterministicLiteralMatch[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (line.includes(literal)) {
			matchedLines.push({ lineNumber: index + 1, text: line });
		}
	}
	return {
		ok: true,
		literal,
		totalLines: lines.length,
		matchedLines,
		matchCount: matchedLines.length,
	};
}

/** Format the deterministic exact result with an explicit count and ordered verbatim rows. */
export function formatDeterministicLiteralResult(sourcePath: string, result: DeterministicLiteralResult): string {
	const header = `[Gill exact literal result] source=${sourcePath} literal=${JSON.stringify(result.literal)} count=${result.matchCount} total_lines=${result.totalLines}`;
	if (result.matchCount === 0) return `${header}\n(no matching lines)`;
	return [header, ...result.matchedLines.map(match => match.text)].join("\n");
}
