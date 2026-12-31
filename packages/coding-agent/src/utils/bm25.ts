/**
 * Shared Unicode-aware tokenization and BM25 helpers for local text search.
 *
 * Tokenization is used by tool discovery (`search_tool_bm25`) and by the
 * built-in Spotlight line scorer. It splits paths and identifiers into word
 * parts, keeps numbers and error-code components searchable, and segments
 * CJK runs into unigrams/bigrams so text without spaces still matches.
 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const BM25_DELTA = 1.0;

const CJK_RUN = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/u;
const CJK_CHARS = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;

function emitCjkRun(run: string, tokens: string[]): void {
	const chars = Array.from(run);
	for (const char of chars) tokens.push(char);
	for (let i = 0; i + 1 < chars.length; i++) tokens.push(`${chars[i]}${chars[i + 1]}`);
}

/**
 * Split text into lowercase search terms.
 *
 * - paths and punctuation become separators (`/src/foo_bar.ts` → `src`, `foo`, `bar`, `ts`)
 * - camelCase / ACRONYMBoundary / snake_case identifiers split into parts
 * - letters and digits split at their boundary (`E401` → `e`, `401`; `HTTP2` → `http`, `2`)
 * - combining marks are dropped so `café` matches `cafe`
 * - CJK runs emit unigrams and bigrams (and stay intact when no separators exist)
 */
export function tokenizeSearchText(value: string): string[] {
	const normalized = value
		.normalize("NFKD")
		// Drop combining marks (accents) so "café" → "cafe", but keep Japanese
		// voiced-sound marks so ク + ゛ recomposes to グ instead of collapsing to ク.
		.replace(/\p{M}+/gu, marks => marks.replace(/[^\u3099\u309A]/g, ""))
		// Recompose Hangul jamo, Japanese kana, and compatibility decompositions.
		.normalize("NFC")
		// Split ACRONYMBoundary: "MCPTool" → "MCP Tool".
		.replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
		// Split camelCase: "fooBar" → "foo Bar".
		.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
		// Split digit→letter: "v2Beta" → "v2 Beta".
		.replace(/(\p{N})(\p{Lu})/gu, "$1 $2")
		.replace(/(\p{N})(\p{L})/gu, "$1 $2")
		// Split letter→digit: "E401" → "E 401".
		.replace(/(\p{L})(\p{N})/gu, "$1 $2")
		// Everything else (including path separators and underscores) becomes whitespace.
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.toLowerCase()
		.trim();
	if (normalized.length === 0) return [];

	const tokens: string[] = [];
	for (const raw of normalized.split(/\s+/)) {
		if (raw.length === 0) continue;
		if (CJK_CHARS.test(raw)) {
			emitCjkRun(raw, tokens);
			continue;
		}
		if (!CJK_RUN.test(raw)) {
			tokens.push(raw);
			continue;
		}
		for (const part of raw.split(CJK_RUN)) {
			if (!part) continue;
			if (CJK_CHARS.test(part)) emitCjkRun(part, tokens);
			else tokens.push(part);
		}
	}
	return tokens;
}

/** Standard BM25 inverse document frequency, always positive for a present term. */
export function bm25Idf(documentCount: number, documentFrequency: number): number {
	return Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
}

/** BM25 term-frequency contribution including the optional delta floor. */
export function bm25TermWeight(termFrequency: number, documentLength: number, averageLength: number): number {
	const normalization = BM25_K1 * (1 - BM25_B + BM25_B * (documentLength / (averageLength || 1)));
	return (termFrequency * (BM25_K1 + 1)) / (termFrequency + normalization) + BM25_DELTA;
}
