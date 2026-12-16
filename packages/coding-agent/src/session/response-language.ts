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

/** Script letters a user message needs before it says anything about the user's language. */
const MIN_SCRIPT_LETTERS = 2;
/** Latin words a message needs before it counts as written in Latin script. */
const MIN_LATIN_WORDS = 3;

/** A Latin word of ordinary prose: not an acronym, an identifier, a path, or a version. */
const PROSE_WORD = /^\p{Script=Latin}\p{Ll}+(?:['’-]\p{Script=Latin}\p{Ll}*)*$/u;

/** `User language:` lines and split-turn `## User Language` headings summaries and handoffs record. */
const RECORDED_LANGUAGE_LINE = /^[ \t]*(?:[-*][ \t]+)?[*_]*User language[*_]*:[*_]*[ \t]*(.*)$/i;
const RECORDED_LANGUAGE_HEADING = /^[ \t]{0,3}#{1,6}[ \t]+[*_]*User language[*_]*:?[*_]*[ \t]*(.*)$/i;
const RECORDED_LANGUAGE_NEXT_HEADING = /^[ \t]{0,3}#{1,6}[ \t]/;
const UNRECORDED_LANGUAGE = /^(?:not shown here|none|unknown|n\/a)\b/i;

/** What is left of a message once code, quoted text, links and markup are removed. */
function proseOf(text: string): string {
	return (
		text
			// Fenced code, closed or cut off.
			.replace(/```[\s\S]*?(?:```|$)/g, " ")
			// Inline code, closed or cut off.
			.replace(/`[^`\n]*(?:`|$)/g, " ")
			// Markdown images and links, label included: a label is usually a page or file title.
			.replace(/!?\[[^\]\n]*\]\([^)\n]*\)/g, " ")
			.replace(/!?\[[^\]\n]*\]\[[^\]\n]*\]/g, " ")
			// Block quotes and quoted text are someone else's words.
			.replace(/^[ \t]*>.*$/gm, " ")
			.replace(/"[^"\n]*"|“[^”\n]*”/g, " ")
			.replace(/<[^>\n]*>/g, " ")
			.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
	);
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

/**
 * The tracked script with the most letters in `prose`. Han without kana is Chinese unless `current` is
 * Japanese: a Japanese user often writes a kanji-only note such as `修正希望`.
 */
function dominantScript(
	prose: string,
	current: UserScript | undefined,
): { script: UserScript; letters: number } | undefined {
	const hangul = countMatches(prose, HANGUL);
	const kana = countMatches(prose, KANA);
	const han = countMatches(prose, HAN);
	const hanScript = kana > 0 || current === JAPANESE ? JAPANESE : CHINESE;
	const dominant =
		hangul >= kana + han ? { script: KOREAN, letters: hangul } : { script: hanScript, letters: kana + han };
	return dominant.letters > 0 ? dominant : undefined;
}

/** A message in the conversation, reduced to what the guard reads. */
export type LanguageEvidence =
	/** The user's own words. */
	| { kind: "user"; text: string }
	/** A summary or handoff document that may record the user's language. */
	| { kind: "summary"; text: string };

/**
 * What a user message says about the user's language: the script it is written in, `"latin"` when it is
 * Latin prose with no tracked script, or `undefined` when it says nothing (too short, code, a paste the
 * user's script outweighs).
 */
function scriptOfUserMessage(text: string, current: UserScript | undefined): UserScript | "latin" | undefined {
	const prose = proseOf(text);
	const words = latinWords(prose);
	const dominant = dominantScript(prose, current);
	if (dominant) {
		if (dominant.letters < MIN_SCRIPT_LETTERS) return undefined;
		// The script has to outweigh the Latin prose around it, so Korean quoted in an English question
		// does not read as the user's language. A user who wrote in the script before keeps it when they
		// mix in English terms or a pasted error line.
		const latinLetters = words.reduce((total, word) => total + word.length, 0);
		return dominant.script === current || dominant.letters >= latinLetters ? dominant.script : undefined;
	}
	return words.length >= MIN_LATIN_WORDS ? "latin" : undefined;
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

/** Consecutive Latin-only user messages that mean the user now writes in a Latin-script language. */
const LATIN_SWITCH_MESSAGES = 2;

/**
 * The language a reminder should name, or `undefined` when the user writes in Latin script or their
 * language is unknown.
 *
 * Reads the conversation in order: each user message in a tracked script sets the language, and a recorded
 * `User language:` line in a summary or handoff stands in for the messages it replaced. One Latin-only user
 * message is not enough to change it: it is as likely a pasted log as a switch to English. Two in a row,
 * or a summary that records a Latin-script language, mean the user now writes in that language.
 */
export function userLanguageOf(evidence: Iterable<LanguageEvidence>): string | undefined {
	let script: UserScript | undefined;
	let latinMessages = 0;
	for (const item of evidence) {
		if (item.kind === "summary") {
			const recorded = recordedScript(item.text);
			if (recorded === undefined) continue;
			script = recorded === "latin" ? undefined : recorded;
			latinMessages = 0;
			continue;
		}
		const seen = scriptOfUserMessage(item.text, script);
		if (seen === undefined) continue;
		if (seen === "latin") {
			latinMessages++;
			if (latinMessages >= LATIN_SWITCH_MESSAGES) script = undefined;
		} else {
			script = seen;
			latinMessages = 0;
		}
	}
	return script?.language;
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
