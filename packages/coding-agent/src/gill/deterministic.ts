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

const SOURCE_SLOT = "(?:`([^`\\r\\n]+)`|\"([^\"\\r\\n]+)\"|'([^'\\r\\n]+)'|([A-Za-z0-9_.@~/-]+))";
const INTRO_SLOT =
	"(?:containing|contains|matching|matches?(?:\\s+for)?|occurrences?\\s+of|instances?\\s+of|with)\\s+(?:the\\s+)?(?:(?:literal|word|string|text|token|phrase|keyword|term)\\s+)?";
const LITERAL_SLOT =
	"(?:`([^`\\r\\n]+)`|\"((?:[^\"\\\\\\r\\n]|\\\\.)+)\"|'([^'\\r\\n]+)'|([\\p{L}\\p{N}_](?:[\\p{L}\\p{N}_.@~/:+=-]*[\\p{L}\\p{N}_])?))";
const COUNT_SUFFIX = "(?:,\\s*|\\s+)and\\s+(?:report(?:\\s+the)?(?:\\s+exact)?\\s+count|count\\s+them)";
const LIST_ACTION_PREFIX =
	"(?:list|enumerate|show|give|report|return|print|output)\\s+(?:all|every|each)\\s+(?:matching\\s+)?(?:lines?|rows?|matches?|occurrences?|entries|items?)\\s+";
const COUNT_SUBJECT = "counts?(?:\\s+(?:all|the))?\\s+(?:lines?|rows?|entries?|matches?|occurrences?)";
const STOPWORD_LITERALS = new Set([
	"all",
	"any",
	"anything",
	"each",
	"entries",
	"entry",
	"everything",
	"every",
	"literal",
	"literals",
	"phrase",
	"phrases",
	"substring",
	"substrings",
	"a",
	"an",
	"the",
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

function normalizeUnquotedLiteral(value: string): string | undefined {
	const cleaned = value.trim();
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

interface DeterministicRequestForm {
	readonly pattern: RegExp;
	readonly wantsList: boolean;
	readonly wantsCount: boolean;
	readonly hasOptionalCountSuffix: boolean;
}

const OPTIONAL_COUNT_CAPTURE = `(?:(${COUNT_SUFFIX}))?`;
const TRAILING_SENTENCE_PUNCTUATION = "\\.?";
const REQUEST_FORMS: readonly DeterministicRequestForm[] = [
	{
		pattern: new RegExp(
			`^Inspect\\s+${SOURCE_SLOT},\\s+${LIST_ACTION_PREFIX}${INTRO_SLOT}${LITERAL_SLOT}${OPTIONAL_COUNT_CAPTURE}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: true,
		wantsCount: false,
		hasOptionalCountSuffix: true,
	},
	{
		pattern: new RegExp(
			`^Inspect\\s+${SOURCE_SLOT},\\s+${COUNT_SUBJECT}\\s+${INTRO_SLOT}${LITERAL_SLOT}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: false,
		wantsCount: true,
		hasOptionalCountSuffix: false,
	},
	{
		pattern: new RegExp(
			`^${LIST_ACTION_PREFIX}(?:in|from)\\s+${SOURCE_SLOT}\\s+${INTRO_SLOT}${LITERAL_SLOT}${OPTIONAL_COUNT_CAPTURE}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: true,
		wantsCount: false,
		hasOptionalCountSuffix: true,
	},
	{
		pattern: new RegExp(
			`^${COUNT_SUBJECT}\\s+(?:in|from)\\s+${SOURCE_SLOT}\\s+${INTRO_SLOT}${LITERAL_SLOT}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: false,
		wantsCount: true,
		hasOptionalCountSuffix: false,
	},
	{
		pattern: new RegExp(
			`^For\\s+${SOURCE_SLOT},\\s+${LIST_ACTION_PREFIX}${INTRO_SLOT}${LITERAL_SLOT}${OPTIONAL_COUNT_CAPTURE}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: true,
		wantsCount: false,
		hasOptionalCountSuffix: true,
	},
	{
		pattern: new RegExp(
			`^For\\s+${SOURCE_SLOT},\\s+${COUNT_SUBJECT}\\s+${INTRO_SLOT}${LITERAL_SLOT}${TRAILING_SENTENCE_PUNCTUATION}$`,
			"iu",
		),
		wantsList: false,
		wantsCount: true,
		hasOptionalCountSuffix: false,
	},
];

function resolveRequestSource(match: RegExpExecArray, requestText: string): string | undefined {
	const source = match[1] ?? match[2] ?? match[3] ?? match[4];
	if (source === undefined || !looksLikeSourcePath(source)) return undefined;
	const paths = extractDeterministicSourcePaths(requestText);
	if (paths.length !== 1 || paths[0] !== source) return undefined;
	return source;
}

function resolveRequestLiteral(match: RegExpExecArray, requestText: string): string | undefined {
	let literal: string | undefined;
	if (match[5] !== undefined) {
		literal = match[5];
	} else if (match[6] !== undefined) {
		try {
			literal = JSON.parse(`"${match[6]}"`) as string;
		} catch {
			return undefined;
		}
	} else if (match[7] !== undefined) {
		literal = match[7];
	} else if (match[8] !== undefined) {
		literal = normalizeUnquotedLiteral(match[8]);
	}
	if (literal === undefined || literal.trim().length === 0) return undefined;
	if (/[\r\n\u0000-\u001f\u007f]/u.test(literal)) return undefined;
	if (looksLikeSourcePath(literal)) return undefined;
	if (extractDeterministicSourcePaths(requestText).includes(literal)) return undefined;
	return literal;
}

/** Parse an explicit literal list-all/count request; returns undefined when not explicit. */
export function extractDeterministicLiteralRequest(requestText: string): DeterministicLiteralRequest | undefined {
	const trimmed = requestText.trim();
	if (!trimmed) return undefined;
	for (const form of REQUEST_FORMS) {
		const match = form.pattern.exec(trimmed);
		if (!match) continue;
		if (resolveRequestSource(match, trimmed) === undefined) continue;
		const literal = resolveRequestLiteral(match, trimmed);
		if (literal === undefined) continue;
		return {
			literal,
			wantsList: form.wantsList,
			wantsCount: form.wantsCount || (form.hasOptionalCountSuffix && match[9] !== undefined),
		};
	}
	return undefined;
}

function splitSourceLines(source: string): string[] {
	if (source.length === 0) return [];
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
	let logicalLines = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code !== 10 && code !== 13) continue;
		logicalLines++;
		if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
		if (logicalLines > maxLines) return { ok: false, reason: "too-large" };
	}
	const lastCode = text.length > 0 ? text.charCodeAt(text.length - 1) : -1;
	if (text.length > 0 && lastCode !== 10 && lastCode !== 13) logicalLines++;
	if (logicalLines > maxLines) return { ok: false, reason: "too-large" };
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
