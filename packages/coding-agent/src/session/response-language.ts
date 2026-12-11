/**
 * Response-language guard.
 *
 * Learns the script the user writes in from their own messages and tells a reply written in Latin script
 * apart from it. The check is by Unicode script, so it is deterministic and needs no model call. It covers
 * users who write in Korean, Japanese or Chinese; a reply to a user who writes in Latin script is never
 * checked.
 */

interface UserScript {
	/** How the reminder names the user's language. */
	readonly language: string;
	/** `ui.language` value that states a preference for this script. */
	readonly uiLanguage: string;
	/** Letters a reply in this script contains. */
	readonly letters: RegExp;
}

const KOREAN: UserScript = { language: "Korean", uiLanguage: "ko", letters: /\p{Script=Hangul}/u };
const JAPANESE: UserScript = {
	language: "Japanese",
	uiLanguage: "ja",
	letters: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
};
const CHINESE: UserScript = { language: "Chinese", uiLanguage: "zh", letters: /\p{Script=Han}/u };

const HANGUL = /\p{Script=Hangul}/gu;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HAN = /\p{Script=Han}/gu;
const ANY_TRACKED_SCRIPT = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

/** Script letters a user message needs before it says anything about the user's language. */
const MIN_SCRIPT_LETTERS = 2;
/** Latin words in a user message without any tracked script before it reads as a switch to a Latin-script language. */
const MIN_LATIN_SWITCH_WORDS = 6;
/** Latin words a reply needs before it counts as written in Latin script. */
const MIN_REPLY_WORDS = 3;

/** A Latin word of ordinary prose: not an acronym, an identifier, a path, or a version. */
const PROSE_WORD = /^\p{Script=Latin}\p{Ll}+(?:['’-]\p{Script=Latin}\p{Ll}*)*$/u;

/** What is left of a message once code, quoted text, links and markup are removed. */
function proseOf(text: string): string {
	return (
		text
			// Fenced code, closed or cut off.
			.replace(/```[\s\S]*?(?:```|$)/g, " ")
			// Inline code, closed or cut off.
			.replace(/`[^`\n]*(?:`|$)/g, " ")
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

/** The tracked script with the most letters in `prose`. */
function dominantScript(prose: string): { script: UserScript; letters: number } | undefined {
	const hangul = countMatches(prose, HANGUL);
	const kana = countMatches(prose, KANA);
	const han = countMatches(prose, HAN);
	// Japanese is kana with Han; Han without kana is Chinese.
	const hanScript = kana > 0 ? { script: JAPANESE, letters: kana + han } : { script: CHINESE, letters: han };
	const dominant = hangul >= hanScript.letters ? { script: KOREAN, letters: hangul } : hanScript;
	return dominant.letters > 0 ? dominant : undefined;
}

export class ResponseLanguageGuard {
	/** Script the user writes in; undefined while unknown or Latin. */
	#script: UserScript | undefined;
	/**
	 * `reminded`: a reminder went out and the next reply answers it. `quiet`: that reply stayed in Latin
	 * script, so the user asked for it; no reminder until a reply is in the user's script again.
	 */
	#state: "armed" | "reminded" | "quiet" = "armed";

	/** Forget the user; the conversation changed. */
	reset(): void {
		this.#script = undefined;
		this.#state = "armed";
	}

	/**
	 * Take a message the user wrote. `uiLanguage` is the interface language the user chose: its script is
	 * trusted on sight, and Latin text from that user is a paste rather than a switch of language.
	 */
	observeUserMessage(text: string, uiLanguage: string | undefined): void {
		const prose = proseOf(text);
		const words = latinWords(prose);
		const dominant = dominantScript(prose);
		if (dominant) {
			if (dominant.letters < MIN_SCRIPT_LETTERS) return;
			// Without a stated preference the script has to outweigh the Latin prose around it, so
			// Korean pasted into an English question does not read as the user's language.
			const latinLetters = words.reduce((total, word) => total + word.length, 0);
			if (dominant.script.uiLanguage === uiLanguage || dominant.letters >= latinLetters) {
				this.#setScript(dominant.script);
			}
		} else if (words.length >= MIN_LATIN_SWITCH_WORDS && this.#script?.uiLanguage !== uiLanguage) {
			this.#setScript(undefined);
		}
	}

	/**
	 * Take a finished assistant reply. Returns the language to name in a reminder when the reply is in
	 * Latin script although the user writes in another one and a reminder is due.
	 */
	observeReply(text: string): string | undefined {
		const script = this.#script;
		if (!script) return undefined;
		const prose = proseOf(text);
		if (ANY_TRACKED_SCRIPT.test(prose)) {
			// A reply in another tracked script is not the drift into English this guards against.
			if (script.letters.test(prose)) this.#state = "armed";
			return undefined;
		}
		if (latinWords(prose).length < MIN_REPLY_WORDS) return undefined;
		if (this.#state === "reminded") this.#state = "quiet";
		return this.#state === "armed" ? script.language : undefined;
	}

	/** The reminder for the last reply reached the model. */
	reminderDelivered(): void {
		if (this.#state === "armed") this.#state = "reminded";
	}

	#setScript(script: UserScript | undefined): void {
		if (this.#script === script) return;
		this.#script = script;
		this.#state = "armed";
	}
}
