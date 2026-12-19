/**
 * Response-language guard.
 *
 * Tells a message the model writes in Latin script apart from the script the user writes in. The check is
 * by Unicode script, so it is deterministic and needs no model call. It covers users who write in Korean,
 * Japanese or Chinese; a reply to a user who writes in Latin script is never checked.
 *
 * The guard keeps no state of its own: {@link userLanguageOf} reads the user's language from the
 * conversation the model sees, so a resumed, switched or handed-off transcript is judged by what it holds.
 */

interface UserScript {
	/** How the reminder and summaries name the user's language. */
	readonly language: string;
	/** Letters a reply in this script contains. */
	readonly letters: RegExp;
}

const KOREAN: UserScript = { language: "Korean", letters: /\p{Script=Hangul}/u };
const JAPANESE: UserScript = {
	language: "Japanese",
	letters: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
};
const CHINESE: UserScript = { language: "Chinese", letters: /\p{Script=Han}/u };
const SCRIPTS = [KOREAN, JAPANESE, CHINESE];

const HANGUL = /\p{Script=Hangul}/gu;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HAN = /\p{Script=Han}/gu;
const ANY_TRACKED_SCRIPT = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

/** Request-scoped custom message that reminds the model to write in the user's language. */
export const RESPONSE_LANGUAGE_REMINDER_TYPE = "response-language-reminder";

/** Script letters a user message needs before it says anything about the user's language. */
const MIN_SCRIPT_LETTERS = 2;
/** Latin words a message needs before it counts as written in Latin script. */
const MIN_LATIN_WORDS = 3;

/** A Latin word of ordinary prose: not an acronym, an identifier, a path, or a version. */
const PROSE_WORD = /^\p{Script=Latin}\p{Ll}+(?:['’-]\p{Script=Latin}\p{Ll}*)*$/u;

/** Whitespace-delimited tokens that look like filesystem paths (`src/테스트/log.txt`, `/tmp/log`, `C:\\dir\\file`); not prose. */
function stripFilesystemPaths(text: string): string {
	return text
		.split(/\s+/)
		.filter(token => !token.includes("/") && !token.includes("\\"))
		.join(" ");
}

/** `User language:` lines and split-turn `## User Language` headings summaries and handoffs record. */
const RECORDED_LANGUAGE_LINE = /^[ \t]*(?:[-*][ \t]+)?[*_]*User language[*_]*:[*_]*[ \t]*(.*)$/i;
const RECORDED_LANGUAGE_HEADING = /^[ \t]{0,3}#{1,6}[ \t]+[*_]*User language[*_]*:?[*_]*[ \t]*(.*)$/i;
const RECORDED_LANGUAGE_NEXT_HEADING = /^[ \t]{0,3}#{1,6}[ \t]/;
const UNRECORDED_LANGUAGE = /^(?:not shown here|none|unknown|n\/a)\b/i;

/** Strip Markdown links and images (`[label](url)`, `[label][ref]`, with optional `!`) in linear time. */
function stripMarkdownLinksInLine(line: string): string {
	let pos = line.indexOf("[");
	if (pos === -1) return line;
	let out = "";
	let lastEmit = 0;
	let noMoreCloseParen = false;
	while (pos !== -1) {
		const close = line.indexOf("]", pos + 1);
		if (close === -1) break;
		const start = pos > lastEmit && line[pos - 1] === "!" ? pos - 1 : pos;
		const next = line[close + 1];
		if (next === "(") {
			if (!noMoreCloseParen) {
				const end = line.indexOf(")", close + 2);
				if (end !== -1) {
					out += `${line.slice(lastEmit, start)} `;
					lastEmit = end + 1;
					pos = line.indexOf("[", lastEmit);
					continue;
				}
				noMoreCloseParen = true;
			}
			pos = line.indexOf("[", close + 2);
		} else if (next === "[") {
			const end = line.indexOf("]", close + 2);
			if (end === -1) break;
			out += `${line.slice(lastEmit, start)} `;
			lastEmit = end + 1;
			pos = line.indexOf("[", lastEmit);
		} else {
			pos = line.indexOf("[", close + 1);
		}
	}
	return lastEmit === 0 ? line : out + line.slice(lastEmit);
}

/** Strip paired single-line delimiters (such as `<...>`, `"..."`, `“...”`) in linear time. */
function stripDelimitedInLine(line: string, open: string, close: string): string {
	let i = line.indexOf(open);
	if (i === -1) return line;
	let out = "";
	let last = 0;
	while (i !== -1) {
		const end = line.indexOf(close, i + open.length);
		if (end === -1) break;
		out += `${line.slice(last, i)} `;
		last = end + close.length;
		i = line.indexOf(open, last);
	}
	return last === 0 ? line : out + line.slice(last);
}

/** Extract single-line quoted spans (`"..."` and `“...”`) in linear time. */
function extractQuotedInLine(line: string, open: string, close: string, out: string[]): void {
	let i = line.indexOf(open);
	while (i !== -1) {
		const end = line.indexOf(close, i + open.length);
		if (end === -1) break;
		out.push(line.slice(i + open.length, end));
		i = line.indexOf(open, end + close.length);
	}
}

function stripCode(text: string): string {
	return (
		text
			// Fenced code, closed or cut off.
			.replace(/```[\s\S]*?(?:```|$)/g, " ")
			// Inline code, closed or cut off.
			.replace(/`[^`\n]*(?:`|$)/g, " ")
	);
}

/** What is left of a message once code, links, markup and optionally quoted text are removed. */
function proseWithoutCodeOrLinks(text: string, stripQuotes: boolean): string {
	const cleaned = stripCode(text)
		// Block quotes are someone else's words.
		.replace(/^[ \t]*>.*$/gm, " ");
	const lines = cleaned.split("\n");
	for (let i = 0; i < lines.length; i++) {
		let line = stripMarkdownLinksInLine(lines[i]!);
		if (stripQuotes) {
			line = stripDelimitedInLine(line, '"', '"');
			line = stripDelimitedInLine(line, "“", "”");
		}
		line = stripDelimitedInLine(line, "<", ">");
		lines[i] = line;
	}
	return stripFilesystemPaths(lines.join("\n").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " "));
}

/** What is left of a message once code, quoted text, links and markup are removed. */
function proseOf(text: string): string {
	return proseWithoutCodeOrLinks(text, true);
}

function countMatches(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0;
}

function latinWords(prose: string): string[] {
	const words: string[] = [];
	for (const token of prose.split(/\s+/)) {
		const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
		if (PROSE_WORD.test(word)) words.push(word);
	}
	return words;
}

interface ProseStats {
	readonly hangul: number;
	readonly kana: number;
	readonly han: number;
	readonly latinWordCount: number;
	readonly latinLetters: number;
}

function analyzeProse(prose: string): ProseStats {
	const words = latinWords(prose);
	let latinLetters = 0;
	for (const word of words) latinLetters += word.length;
	return {
		hangul: countMatches(prose, HANGUL),
		kana: countMatches(prose, KANA),
		han: countMatches(prose, HAN),
		latinWordCount: words.length,
		latinLetters,
	};
}

/**
 * The tracked script with the most letters in `stats`. Han without kana is Chinese unless `current` is
 * Japanese: a Japanese user often writes a kanji-only note such as `修正希望`.
 */
function dominantScriptFromStats(
	stats: ProseStats,
	current: UserScript | undefined,
): { script: UserScript; letters: number } | undefined {
	const hanScript = stats.kana > 0 || current === JAPANESE ? JAPANESE : CHINESE;
	const dominant =
		stats.hangul >= stats.kana + stats.han
			? { script: KOREAN, letters: stats.hangul }
			: { script: hanScript, letters: stats.kana + stats.han };
	return dominant.letters > 0 ? dominant : undefined;
}

/** A message in the conversation, reduced to what the guard reads. */
export type LanguageEvidence =
	/** The user's own words. */
	| { kind: "user"; text: string }
	/** A compaction summary or handoff document that replaces earlier messages. */
	| { kind: "summary"; text: string }
	/** A branch summary attached after retained destination messages; fallback only when destination has no evidence. */
	| { kind: "branchSummary"; text: string }
	/** An earlier assistant reply in view; fallback only after a legacy summary without language metadata. */
	| { kind: "assistant"; text: string };

export interface LanguageInspection {
	/** The tracked script language to remind in, or `undefined` when Latin-script or unknown. */
	readonly language: string | undefined;
	/** Whether any explicit user message, tagged summary, or used branch-summary fallback established language evidence. */
	readonly hasEvidence: boolean;
}

/**
 * What a message's prose says about its language: the tracked script it is written in, `"latin"` when it is
 * Latin prose with no tracked script, or `undefined` when it says nothing (too short, code, a paste the
 * user's script outweighs).
 */
function scriptOfStats(stats: ProseStats, current: UserScript | undefined): UserScript | "latin" | undefined {
	const dominant = dominantScriptFromStats(stats, current);
	if (dominant) {
		if (dominant.letters < MIN_SCRIPT_LETTERS) return undefined;
		// The script has to strictly outweigh the Latin prose around it, so Korean quoted in an English
		// question or a tied pair like "go 가자" does not read as the user's language. A user who wrote
		// in the script before keeps it when they mix in English terms or a pasted error line.
		return dominant.script === current || dominant.letters > stats.latinLetters ? dominant.script : undefined;
	}
	return stats.latinWordCount >= MIN_LATIN_WORDS ? "latin" : undefined;
}

function trackedScriptOfStats(stats: ProseStats): UserScript | undefined {
	const seen = scriptOfStats(stats, undefined);
	return seen && seen !== "latin" ? seen : undefined;
}

function legacySummaryScripts(text: string): {
	readonly prose: UserScript | undefined;
	readonly quoted: UserScript | undefined;
} {
	const prose = trackedScriptOfStats(analyzeProse(proseWithoutCodeOrLinks(text, false)));
	if (prose) return { prose, quoted: undefined };
	const codeStripped = stripCode(text);
	const quotes: string[] = [];
	for (const line of codeStripped.split("\n")) {
		extractQuotedInLine(line, '"', '"', quotes);
		extractQuotedInLine(line, "“", "”", quotes);
	}
	const quoted =
		quotes.length > 0
			? trackedScriptOfStats(analyzeProse(proseWithoutCodeOrLinks(quotes.join(" "), false)))
			: undefined;
	return { prose: undefined, quoted };
}

function recordedLanguageValues(text: string): string[] {
	const lines = text.split(/\r?\n/);
	const values: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const inline = RECORDED_LANGUAGE_LINE.exec(line);
		if (inline) {
			values.push(inline[1] ?? "");
			continue;
		}
		const heading = RECORDED_LANGUAGE_HEADING.exec(line);
		if (!heading) continue;
		let value = (heading[1] ?? "").trim();
		if (!value) {
			let next = index + 1;
			while (next < lines.length && lines[next]!.trim() === "") next++;
			if (next < lines.length && !RECORDED_LANGUAGE_NEXT_HEADING.test(lines[next]!)) {
				value = lines[next]!.trim();
				index = next;
			}
		}
		if (value) values.push(value);
	}
	return values;
}

/**
 * The language a summary explicitly records in the form the branch-summary reader recognizes, or
 * `undefined` when it records none or records Latin script.
 */
export function recordedSummaryLanguage(text: string): string | undefined {
	const script = recordedScript(text);
	return script === undefined || script === "latin" ? undefined : script.language;
}

function recordedScript(text: string): UserScript | "latin" | undefined {
	let script: UserScript | "latin" | undefined;
	for (const recorded of recordedLanguageValues(text)) {
		if (UNRECORDED_LANGUAGE.test(recorded)) continue;
		const named = SCRIPTS.find(candidate => new RegExp(`\\b${candidate.language}\\b`, "i").test(recorded));
		if (named) script = named;
		else if (/\p{L}/u.test(recorded)) script = "latin";
	}
	return script;
}

interface SummaryAnalysis {
	readonly recorded: UserScript | "latin" | undefined;
	legacy?: { readonly prose: UserScript | undefined; readonly quoted: UserScript | undefined };
}

const proseStatsCache = new WeakMap<LanguageEvidence, ProseStats>();
const summaryAnalysisCache = new WeakMap<LanguageEvidence, SummaryAnalysis>();

function cachedProseStats(item: LanguageEvidence): ProseStats {
	let stats = proseStatsCache.get(item);
	if (!stats) {
		stats = analyzeProse(proseOf(item.text));
		proseStatsCache.set(item, stats);
	}
	return stats;
}

function cachedSummaryAnalysis(item: LanguageEvidence): SummaryAnalysis {
	let analysis = summaryAnalysisCache.get(item);
	if (!analysis) {
		analysis = { recorded: recordedScript(item.text) };
		summaryAnalysisCache.set(item, analysis);
	}
	return analysis;
}

/** Consecutive Latin-only user messages that mean the user now writes in a Latin-script language. */
const LATIN_SWITCH_MESSAGES = 2;

/**
 * Inspect the conversation evidence to determine both the tracked language to remind in and whether
 * explicit user/summary evidence was present.
 *
 * Reads the conversation in order: each user message in a tracked script sets the language, and a recorded
 * `User language:` line in a compaction summary or handoff stands in for the messages it replaced. A branch
 * summary acts only as a fallback when the destination branch has no language evidence. Pre-metadata legacy
 * summaries without a recorded language fall back to earlier assistant replies in view or the summary's own
 * prose/quoted user words when no explicit evidence is present.
 */
export function inspectUserLanguage(evidence: Iterable<LanguageEvidence>): LanguageInspection {
	let script: UserScript | undefined;
	let latinMessages = 0;
	let hasEvidence = false;
	let sawUntaggedSummary = false;
	let legacySummaryProseScript: UserScript | undefined;
	let legacySummaryQuotedScript: UserScript | undefined;
	let assistantFallbackScript: UserScript | undefined;
	let sawLatinAssistant = false;

	for (const item of evidence) {
		if (item.kind === "summary") {
			const analysis = cachedSummaryAnalysis(item);
			if (analysis.recorded !== undefined) {
				script = analysis.recorded === "latin" ? undefined : analysis.recorded;
				latinMessages = 0;
				hasEvidence = true;
				sawUntaggedSummary = false;
				legacySummaryProseScript = undefined;
				legacySummaryQuotedScript = undefined;
				assistantFallbackScript = undefined;
				sawLatinAssistant = false;
				continue;
			}
			sawUntaggedSummary = true;
			if (!analysis.legacy) analysis.legacy = legacySummaryScripts(item.text);
			if (analysis.legacy.prose) legacySummaryProseScript = analysis.legacy.prose;
			if (analysis.legacy.quoted) legacySummaryQuotedScript = analysis.legacy.quoted;
			continue;
		}
		if (item.kind === "branchSummary") {
			// A branch summary describes an abandoned side-branch, attached after the destination
			// branch's retained messages. Only use it as a fallback when the destination branch
			// itself has no language evidence yet (e.g. a root rewind).
			const hasLegacyFallback =
				sawUntaggedSummary &&
				(assistantFallbackScript !== undefined ||
					legacySummaryProseScript !== undefined ||
					(!sawLatinAssistant && legacySummaryQuotedScript !== undefined));
			if (hasEvidence || hasLegacyFallback) continue;
			const analysis = cachedSummaryAnalysis(item);
			if (analysis.recorded !== undefined) {
				script = analysis.recorded === "latin" ? undefined : analysis.recorded;
				latinMessages = 0;
				hasEvidence = true;
				continue;
			}
			// Base-version root rewinds could persist an untagged branch summary. Recover
			// its language from its prose or quoted user words only while the active
			// destination branch has no language evidence of its own.
			if (!analysis.legacy) analysis.legacy = legacySummaryScripts(item.text);
			const legacy = analysis.legacy.prose ?? analysis.legacy.quoted;
			if (legacy) {
				script = legacy;
				latinMessages = 0;
				hasEvidence = true;
			}
			continue;
		}
		if (item.kind === "assistant") {
			if (!sawUntaggedSummary || hasEvidence) continue;
			const seen = scriptOfStats(cachedProseStats(item), assistantFallbackScript);
			if (seen === "latin") sawLatinAssistant = true;
			else if (seen !== undefined) assistantFallbackScript = seen;
			continue;
		}
		const seen = scriptOfStats(cachedProseStats(item), script);
		if (seen === undefined) {
			// Neutral input breaks a switch streak while keeping the tracked language.
			latinMessages = 0;
			continue;
		}
		hasEvidence = true;
		if (seen === "latin") {
			latinMessages++;
			if (latinMessages >= LATIN_SWITCH_MESSAGES) script = undefined;
		} else {
			script = seen;
			latinMessages = 0;
		}
	}

	if (hasEvidence) {
		return { language: script?.language, hasEvidence: true };
	}
	if (sawUntaggedSummary) {
		const fallback =
			assistantFallbackScript ??
			legacySummaryProseScript ??
			(sawLatinAssistant ? undefined : legacySummaryQuotedScript);
		return { language: fallback?.language, hasEvidence: false };
	}
	return { language: undefined, hasEvidence: false };
}

/**
 * The language a reminder should name, or `undefined` when the user writes in Latin script or their
 * language is unknown.
 */
export function userLanguageOf(evidence: Iterable<LanguageEvidence>): string | undefined {
	return inspectUserLanguage(evidence).language;
}

/**
 * Whether a message the model wrote is in Latin script although the user writes in `language`: enough
 * Latin prose and none of the tracked scripts. A message in another tracked script is not the drift into
 * English this guards against.
 */
export function isLatinReply(text: string): boolean {
	const prose = proseOf(text);
	if (ANY_TRACKED_SCRIPT.test(prose)) return false;
	return latinWords(prose).length >= MIN_LATIN_WORDS;
}

/** Whether `text` contains letters of the script `language` names. */
export function isInLanguage(text: string, language: string): boolean {
	const script = SCRIPTS.find(candidate => candidate.language === language);
	return script?.letters.test(proseOf(text)) === true;
}
