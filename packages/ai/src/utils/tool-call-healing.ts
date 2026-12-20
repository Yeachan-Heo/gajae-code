/**
 * Streaming-safe filter for the Kimi K2 chat-template "tool-call section"
 * grammar.
 *
 * Some providers hosting Kimi K2 (the native `kimi-code` API, OpenRouter,
 * Fireworks, and others) leak the raw chat-template special tokens into
 * `delta.content` instead of emitting structured `tool_calls`. Visually
 * that looks like:
 *
 *     <|tool_calls_section_begin|>
 *       <|tool_call_begin|>functions.read:0<|tool_call_argument_begin|>{"path":"foo"}<|tool_call_end|>
 *     <|tool_calls_section_end|>
 *
 * Without healing, the user sees the raw markers and the agent loop never
 * sees a tool call. This module reconstructs the embedded calls and strips
 * the markers from visible text. It is stream-aware: any partial token at
 * the end of a chunk is held back until the next chunk arrives.
 */

import { INTENT_FIELD, LEGACY_INTENT_FIELD } from "./intent-field";
import {
	attachUnicodeEscapeEvidence,
	collectUnsafeUnicodeEscapeEvidence,
	parseJsonWithRepair,
	type UnicodeEscapeEvidence,
} from "./json-parse";

const TOK_SECTION_BEGIN = "<|tool_calls_section_begin|>";
const TOK_SECTION_END = "<|tool_calls_section_end|>";
const TOK_CALL_BEGIN = "<|tool_call_begin|>";
const TOK_CALL_END = "<|tool_call_end|>";
const TOK_ARG_BEGIN = "<|tool_call_argument_begin|>";

const TOKENS = [TOK_SECTION_BEGIN, TOK_SECTION_END, TOK_CALL_BEGIN, TOK_CALL_END, TOK_ARG_BEGIN] as const;

/** Maximum buffered partial-token length before we give up holding back. */
const MAX_PARTIAL_HOLD = 64;

// Re-exported so other streaming filters (e.g. the thinking-channel fence
// stripper) share this token list instead of duplicating the literals.
export { MAX_PARTIAL_HOLD as MAX_TOOL_FENCE_PARTIAL_HOLD, TOKENS as TOOL_FENCE_TOKENS };

export interface HealedToolCall {
	readonly id: string;
	readonly name: string;
	readonly arguments: string;
	/**
	 * Whether the raw leaked payload carried unsafe Unicode argument data.
	 * Captured before the normalizing round-trip below, which would otherwise
	 * erase malformed escape evidence. Valid `\uXXXX` spellings decode
	 * canonically and leave this false.
	 */
	readonly escapedNonAsciiArguments: boolean;
	readonly escapedUnicodeArgumentEvidence?: UnicodeEscapeEvidence;
	/**
	 * Whether the invocation was finalized while a parameter was still open.
	 * Incomplete calls should be rejected downstream rather than executed.
	 */
	readonly incomplete?: boolean;
}

/**
 * State machine that consumes streamed text, emits visible text with all
 * Kimi tool-call markers stripped, and accumulates the embedded tool calls
 * for the caller to drain after each `feed()`.
 *
 * One instance per stream. Feed only the channel that may carry leaked
 * markers (typically `delta.content`); mixing reasoning + content into the
 * same accumulator corrupts the holdback buffer if both channels race in
 * the same chunk.
 */
export class ToolCallHealer {
	#buffer = "";
	#offset = 0;
	#inSection = false;
	#inCall = false;
	#inArgs = false;
	#pendingId = "";
	#pendingArgs = "";
	#sectionTerminated = false;
	readonly #completed: HealedToolCall[] = [];

	/**
	 * Feed a chunk of streamed text. Returns the portion safe to emit
	 * downstream (with all tokens stripped). Any partial token suffix is
	 * held back until the next chunk arrives or {@link flushPending} is
	 * called.
	 */

	feed(text: string): string {
		if (text.length === 0) return "";
		this.#compact();
		this.#buffer += text;
		return this.#consume();
	}

	/**
	 * Like {@link feed}, but discards any tool calls that the chunk completes.
	 * Used when the upstream provider also emits structured `delta.tool_calls`
	 * for the same chunk: the healer still strips leaked marker text from the
	 * visible output, but the structured payload remains the single source of
	 * truth for the call list.
	 */
	consumeWithoutCalls(text: string): string {
		const clean = this.feed(text);
		if (this.#completed.length > 0) this.#completed.length = 0;
		return clean;
	}

	/**
	 * Drain accumulated tool calls. The internal list is cleared so a
	 * subsequent section in the same stream (rare) yields fresh calls.
	 */
	drainCompleted(): HealedToolCall[] {
		if (this.#completed.length === 0) return [];
		return this.#completed.splice(0, this.#completed.length);
	}

	/**
	 * Flush any held-back fragment when the stream ends. If we were mid-call
	 * the partial is dropped (emitting raw token bytes would surface markers
	 * to the user); otherwise the fragment is returned verbatim so a literal
	 * `<|` in prose is not silently lost.
	 */
	flushPending(): string {
		const tail = this.#remaining();
		this.#buffer = "";
		this.#offset = 0;
		if (this.#inCall || this.#inSection) return "";
		return tail;
	}

	/** True once any tool-call section in this stream has fully closed. */
	get sectionClosed(): boolean {
		return this.#sectionTerminated;
	}

	#remaining(): string {
		return this.#offset === 0 ? this.#buffer : this.#buffer.slice(this.#offset);
	}

	#compact(): void {
		if (this.#offset === 0) return;
		this.#buffer = this.#buffer.slice(this.#offset);
		this.#offset = 0;
	}

	#consume(): string {
		let clean = "";

		while (this.#offset < this.#buffer.length) {
			if (this.#startsWithPartialToken()) break;

			if (this.#matches(TOK_SECTION_BEGIN)) {
				this.#inSection = true;
				this.#offset += TOK_SECTION_BEGIN.length;
				continue;
			}
			if (this.#matches(TOK_SECTION_END)) {
				this.#inSection = false;
				this.#sectionTerminated = true;
				this.#offset += TOK_SECTION_END.length;
				continue;
			}
			if (this.#matches(TOK_CALL_BEGIN)) {
				if (!this.#inSection) {
					// Literal mention outside a section — pass through as text so
					// docs/examples explaining tool tokens are not silently eaten.
					clean += TOK_CALL_BEGIN;
					this.#offset += TOK_CALL_BEGIN.length;
					continue;
				}
				this.#inCall = true;
				this.#inArgs = false;
				this.#pendingId = "";
				this.#pendingArgs = "";
				this.#offset += TOK_CALL_BEGIN.length;
				continue;
			}
			if (this.#matches(TOK_ARG_BEGIN)) {
				if (!this.#inSection) {
					clean += TOK_ARG_BEGIN;
					this.#offset += TOK_ARG_BEGIN.length;
					continue;
				}
				this.#inArgs = true;
				this.#offset += TOK_ARG_BEGIN.length;
				continue;
			}
			if (this.#matches(TOK_CALL_END)) {
				if (!this.#inSection || !this.#inCall) {
					// Token appeared outside an active call (e.g. an assistant
					// turn explaining the Kimi format). Emit it verbatim instead
					// of synthesizing a bogus empty tool call.
					clean += TOK_CALL_END;
					this.#offset += TOK_CALL_END.length;
					continue;
				}
				this.#finalizeCall();
				this.#offset += TOK_CALL_END.length;
				continue;
			}

			const ch = this.#buffer[this.#offset]!;
			this.#offset += 1;

			if (this.#inCall) {
				if (this.#inArgs) {
					this.#pendingArgs += ch;
				} else {
					this.#pendingId += ch;
				}
				continue;
			}

			// Inside the section but outside an individual call: swallow
			// inter-call whitespace/newlines. Outside the section: pass through.
			if (!this.#inSection) clean += ch;
		}

		return clean;
	}

	#matches(token: string): boolean {
		return this.#buffer.startsWith(token, this.#offset);
	}

	/**
	 * True if the remaining buffer is a strict prefix of any known token —
	 * we need more bytes before deciding whether it's a token or prose.
	 * Capped so a stray `<|` in normal text can't grow the holdback
	 * unboundedly.
	 */
	#startsWithPartialToken(): boolean {
		const remainingLength = this.#buffer.length - this.#offset;
		if (remainingLength === 0 || remainingLength > MAX_PARTIAL_HOLD) return false;
		for (const token of TOKENS) {
			if (token.length <= remainingLength) continue;
			if (this.#bufferIsPrefixOf(token, remainingLength)) return true;
		}
		return false;
	}

	#bufferIsPrefixOf(token: string, remainingLength: number): boolean {
		for (let i = 0; i < remainingLength; i++) {
			if (this.#buffer[this.#offset + i] !== token[i]) return false;
		}
		return true;
	}

	#finalizeCall(): void {
		const rawId = this.#pendingId.trim();
		const rawArgs = this.#pendingArgs.trim();
		const name = normalizeFunctionName(rawId);
		const id = generateHealedToolCallId();

		// Sample unsafe raw payloads first: the round-trip below decodes `\uXXXX`
		// into literal characters, so malformed escape data must be retained before
		// normalization. Valid escapes need no evidence because their decoded value
		// is canonical.
		const escapedUnicodeArgumentEvidence = collectUnsafeUnicodeEscapeEvidence(rawArgs);
		const escapedNonAsciiArguments = escapedUnicodeArgumentEvidence !== undefined;

		let argsJson = rawArgs;
		if (rawArgs.length > 0) {
			try {
				// Round-trip to normalize whitespace and repair near-valid JSON.
				argsJson = JSON.stringify(parseJsonWithRepair<unknown>(rawArgs));
			} catch {
				// Leave raw; downstream parseStreamingJson absorbs the failure.
			}
		} else {
			argsJson = "{}";
		}

		const completed: HealedToolCall = {
			id,
			name,
			arguments: argsJson,
			escapedNonAsciiArguments,
		};
		if (escapedUnicodeArgumentEvidence) attachUnicodeEscapeEvidence(completed, escapedUnicodeArgumentEvidence);
		this.#completed.push(completed);
		this.#inCall = false;
		this.#inArgs = false;
		this.#pendingId = "";
		this.#pendingArgs = "";
	}
}

/**
 * Upper bound for a recognized-but-unterminated DSML tag. Real tags carry only
 * a short name plus `name="..."`/`string="..."` attributes.
 */
const MAX_DSML_TAG_HOLD = 512;

const DSML_TAG_PREFIXES = [
	{ prefix: "</｜DSML｜", closing: true },
	{ prefix: "</|DSML|", closing: true },
	{ prefix: "<｜DSML｜", closing: false },
	{ prefix: "<|DSML|", closing: false },
] as const;

export interface MarkdownQuoteState {
	/** Inside a ``` fence. */
	fence: boolean;
	/** Inside a single-backtick code span. */
	inline: boolean;
	/** On a Markdown blockquote line (started by `>`). */
	blockquote: boolean;
	/**
	 * The open span crosses line breaks. Only a span whose opening backticks end their line does:
	 * a stray backtick mid-line must not quote a leak on the next line. A blank line or a line
	 * that starts a block ends it.
	 *
	 * This is an approximation by design. A streaming filter cannot know at the newline whether a
	 * closer follows, so a matched span opened mid-line is treated as unquoted, and an unmatched
	 * opener that ends its line quotes the rest of its paragraph. Telling them apart would mean
	 * holding back every open span's text until its closer or a paragraph break (#8532).
	 */
	carries: boolean;
	/** Only whitespace has followed the backticks that opened the span on this line. */
	openerEndsLine: boolean;
	/** Length of a backtick run that may continue in the next chunk. */
	ticks: number;
	/** Only whitespace precedes the pending backtick run or next character on this line. */
	lineStart: boolean;
	/** Only-whitespace/block-container prefix precedes this point on the line, so a fence may start. */
	blockStart: boolean;
	/** Digits that open the line while a span carries; `.` or `)` after them starts an ordered-list item. */
	ordinalDigits: number;
	/**
	 * The previous character was an unescaped backslash outside any code, so the next backtick is
	 * literal (CommonMark 6.1). Inside a span or fence a backslash is itself literal.
	 */
	escaped: boolean;
}

/** First characters of a line that start a block (heading, quote, list, fence, break) and so end a paragraph. */
const MARKDOWN_BLOCK_START_CHARS = new Set(["#", ">", "-", "*", "+", "~", "=", "_"]);

const CLOSED_SPAN = {
	inline: false,
	carries: false,
	openerEndsLine: false,
	ordinalDigits: 0,
	escaped: false,
	blockStart: false,
} as const;

function isMarkdownBlockPrefixChar(char: string): boolean {
	return (
		char === ">" ||
		char === "-" ||
		char === "*" ||
		char === "+" ||
		char === "." ||
		char === ")" ||
		(char >= "0" && char <= "9")
	);
}

export function initialMarkdownQuoteState(): MarkdownQuoteState {
	return { fence: false, ...CLOSED_SPAN, blockquote: false, ticks: 0, lineStart: true, blockStart: true };
}

function closeBacktickRun(state: MarkdownQuoteState): MarkdownQuoteState {
	if (state.ticks === 0) return state;
	// Fences open and close only at valid Markdown block starts: line indentation,
	// blockquote markers, or list markers. A mid-line triple-backtick run is not a
	// fence and must not quote later content.
	if (state.ticks >= 3 && state.blockStart) {
		return {
			...CLOSED_SPAN,
			fence: !state.fence,
			blockquote: state.blockquote,
			ticks: 0,
			lineStart: false,
			blockStart: false,
		};
	}
	if (state.fence || state.inline) {
		return {
			...CLOSED_SPAN,
			fence: state.fence,
			blockquote: state.blockquote,
			ticks: 0,
			lineStart: false,
			blockStart: false,
		};
	}
	if (state.ticks >= 3) {
		return {
			...CLOSED_SPAN,
			fence: false,
			blockquote: state.blockquote,
			ticks: 0,
			lineStart: false,
			blockStart: false,
		};
	}
	return {
		...CLOSED_SPAN,
		fence: false,
		inline: true,
		blockquote: state.blockquote,
		openerEndsLine: true,
		ticks: 0,
		lineStart: false,
		blockStart: false,
	};
}

export function advanceMarkdownQuoteState(state: MarkdownQuoteState, text: string): MarkdownQuoteState {
	let next = state;
	for (const char of text) {
		if (char === "`") {
			if (next.escaped) {
				// A literal backtick: plain text that opens and closes nothing.
				next = {
					...next,
					escaped: false,
					lineStart: false,
					openerEndsLine: false,
					ordinalDigits: 0,
					blockStart: false,
				};
				continue;
			}
			next = { ...next, ticks: next.ticks + 1 };
			continue;
		}
		next = closeBacktickRun(next);
		const escapedChar = next.escaped;
		const escapes = char === "\\" && !next.escaped && !next.fence && !next.inline;
		const opensBlockquote =
			char === ">" && next.lineStart && !escapedChar && !next.fence && !next.inline && next.ticks === 0;
		next = { ...next, escaped: escapes, ...(opensBlockquote ? { blockquote: true } : {}) };
		if (char === "\n") {
			if (next.inline) {
				// A blank line ends the paragraph and the span with it; a span opened mid-line ends here.
				const carries = !next.lineStart && (next.carries || next.openerEndsLine);
				next = carries ? { ...next, carries: true, openerEndsLine: false } : { ...next, ...CLOSED_SPAN };
			}
			next = { ...next, blockquote: false, lineStart: true, blockStart: true };
		} else if (char !== " " && char !== "\t" && char !== "\r") {
			const opensLine = next.lineStart || next.ordinalDigits > 0;
			if (next.carries && opensLine && char >= "0" && char <= "9" && next.ordinalDigits < 9) {
				next = {
					...next,
					lineStart: false,
					ordinalDigits: next.ordinalDigits + 1,
					blockStart: next.blockStart && isMarkdownBlockPrefixChar(char),
				};
				continue;
			}
			const startsBlock =
				(next.lineStart && MARKDOWN_BLOCK_START_CHARS.has(char)) ||
				(next.ordinalDigits > 0 && (char === "." || char === ")"));
			if (next.carries && startsBlock) {
				next = { ...next, ...CLOSED_SPAN, blockStart: isMarkdownBlockPrefixChar(char) };
			}
			next = {
				...next,
				lineStart: false,
				openerEndsLine: false,
				ordinalDigits: 0,
				blockStart: next.blockStart && isMarkdownBlockPrefixChar(char),
			};
		} else if (next.ordinalDigits > 0) {
			next = { ...next, ordinalDigits: 0 };
		}
	}
	return next;
}

export function isMarkdownQuoted(state: MarkdownQuoteState): boolean {
	const settled = closeBacktickRun(state);
	return settled.fence || settled.inline || settled.blockquote;
}

type DsmlTagKind = "invoke" | "parameter" | "wrapper" | "unknown";

interface DsmlTag {
	readonly length: number;
	readonly kind: DsmlTagKind;
	readonly closing: boolean;
	readonly name?: string;
	readonly string?: boolean;
}

/**
 * Streaming-safe recovery for DeepSeek DSML tool-call markup leaked into
 * `delta.content` by hosts whose server-side parser did not recognize it.
 * One instance per stream; completed calls use deterministic per-stream IDs.
 */
export class DsmlToolCallHealer {
	#buffer = "";
	#offset = 0;
	#inWrapper = false;
	#inCall = false;
	#nestingDepth = 0;
	#inParameter = false;
	#incomplete = false;
	#pendingName = "";
	#pendingInvokeString: boolean | undefined;
	#pendingParameterName = "";
	#pendingParameterString = true;
	#pendingValue = "";
	#pendingArguments: string[] = [];
	#nextId = 1;
	readonly #idPrefix: string;
	readonly #stripOrphanParameterClose: boolean;
	#literalParameterClose: string | undefined;
	readonly #completed: HealedToolCall[] = [];
	#quote: MarkdownQuoteState = initialMarkdownQuoteState();
	#quotedWrapperDepth = 0;

	/**
	 * `idPrefix` keeps recovered ids distinct across streams: conversation-level
	 * consumers index tool calls by id, so two turns both starting at `dsml_1`
	 * would overwrite each other.
	 */
	constructor(idPrefix = "dsml", stripOrphanParameterClose = false) {
		this.#idPrefix = idPrefix;
		this.#stripOrphanParameterClose = stripOrphanParameterClose;
	}

	/**
	 * Drop whatever invocation is in progress. Used when the provider also sent a
	 * structured call for the same chunk: the structured payload is the source of
	 * truth, and a half-consumed invocation left active would otherwise be re-emitted
	 * from the closing tag in a later content-only delta under a synthesized id.
	 */
	#abandonCall(): void {
		this.#inCall = false;
		this.#nestingDepth = 0;
		this.#inParameter = false;
		this.#incomplete = false;
		this.#pendingName = "";
		this.#pendingInvokeString = undefined;
		this.#pendingParameterName = "";
		this.#pendingParameterString = true;
		this.#pendingValue = "";
		this.#pendingArguments = [];
	}

	feed(text: string): string {
		if (text.length === 0) return "";
		this.#compact();
		this.#buffer += text;
		return this.#consume();
	}

	drainCompleted(): HealedToolCall[] {
		if (this.#completed.length === 0) return [];
		return this.#completed.splice(0, this.#completed.length);
	}

	flushPending(): string {
		const tail = this.#remaining();
		this.#buffer = "";
		this.#offset = 0;
		if (this.#inCall) return "";
		return tail;
	}

	#remaining(): string {
		return this.#offset === 0 ? this.#buffer : this.#buffer.slice(this.#offset);
	}

	#compact(): void {
		if (this.#offset === 0) return;
		this.#buffer = this.#buffer.slice(this.#offset);
		this.#offset = 0;
	}

	#consume(): string {
		let clean = "";
		let pendingProse = "";
		const emitProse = (text: string): void => {
			clean += text;
			// Prose inside an active control wrapper must not affect Markdown quoting.
			if (!this.#inWrapper) pendingProse += text;
		};
		const flushProse = (): void => {
			if (pendingProse.length === 0) return;
			this.#quote = advanceMarkdownQuoteState(this.#quote, pendingProse);
			pendingProse = "";
			// Quoted-wrapper depth belongs to the Markdown quote region that opened
			// it; once a fence or code span closes, an unmatched example wrapper
			// must not keep suppressing later genuine wrappers.
			if (!isMarkdownQuoted(this.#quote)) this.#quotedWrapperDepth = 0;
		};

		while (this.#offset < this.#buffer.length) {
			if (this.#buffer[this.#offset] === "<") {
				flushProse();
				const tag = this.#parseTag();
				if (tag === "partial") {
					// A recognized DSML prefix may legitimately span chunks, but its tag
					// body is short; an unterminated one must not hide the rest of the
					// stream. Past the bound, outside an invocation the '<' is prose;
					// inside one the call is malformed and must not execute.
					const limit = this.#isRecognizedPrefix() ? MAX_DSML_TAG_HOLD : MAX_PARTIAL_HOLD;
					if (this.#remaining().length <= limit) break;
					const ch = this.#buffer[this.#offset]!;
					this.#offset += 1;
					if (this.#inCall) {
						this.#incomplete = true;
						this.#pendingValue += ch;
					} else {
						emitProse(ch);
					}
					continue;
				}
				if (tag !== undefined) {
					// A complete wrapper inside Markdown prose (a code span or fence) is a
					// quoted example, not a leaked control section. Keep the whole example
					// visible and avoid opening control state.
					if (tag.kind === "wrapper" && (isMarkdownQuoted(this.#quote) || this.#quotedWrapperDepth > 0)) {
						const rawTag = this.#buffer.slice(this.#offset, this.#offset + tag.length);
						this.#offset += tag.length;
						if (tag.closing) {
							if (this.#quotedWrapperDepth > 0) this.#quotedWrapperDepth -= 1;
						} else {
							this.#quotedWrapperDepth += 1;
						}
						emitProse(rawTag);
						continue;
					}
					// Outside the function-calls wrapper, DSML markup is prose (for example
					// quoted by the model) and stays visible text.
					if (!this.#inWrapper && tag.kind !== "wrapper") {
						const rawTag = this.#buffer.slice(this.#offset, this.#offset + tag.length);
						// An intent opener or a `parameter name="..."` opener in prose makes the
						// next parameter close its literal pair, not an orphan to strip.
						const isIntentInvoke = [INTENT_FIELD, LEGACY_INTENT_FIELD].some(
							field =>
								rawTag === `<｜DSML｜ invoke name="${field}" string="true">` ||
								rawTag === `<|DSML| invoke name="${field}" string="true">`,
						);
						if (isIntentInvoke) {
							this.#literalParameterClose = rawTag.startsWith("<｜")
								? "</｜DSML｜ parameter>"
								: "</|DSML| parameter>";
						} else if (rawTag.startsWith('<｜DSML｜ parameter name="')) {
							this.#literalParameterClose = "</｜DSML｜ parameter>";
						} else if (rawTag.startsWith('<|DSML| parameter name="')) {
							this.#literalParameterClose = "</|DSML| parameter>";
						}
						const literalClose = rawTag === this.#literalParameterClose;
						if (literalClose) this.#literalParameterClose = undefined;
						if (
							literalClose ||
							!this.#stripOrphanParameterClose ||
							(rawTag !== "</｜DSML｜ parameter>" && rawTag !== "</|DSML| parameter>")
						) {
							emitProse(rawTag);
						}
						this.#offset += tag.length;
						continue;
					}
					this.#offset += tag.length;
					this.#handleTag(tag);
					continue;
				}
			}

			const ch = this.#buffer[this.#offset]!;
			this.#offset += 1;
			if (this.#inCall) {
				this.#pendingValue += ch;
			} else {
				emitProse(ch);
			}
		}
		flushProse();

		return clean;
	}

	#isRecognizedPrefix(): boolean {
		const remaining = this.#remaining();
		return DSML_TAG_PREFIXES.some(candidate => remaining.startsWith(candidate.prefix));
	}

	/** Returns "partial" when the remaining bytes could still become a DSML tag. */
	#parseTag(): DsmlTag | "partial" | undefined {
		const remaining = this.#remaining();
		let matched: (typeof DSML_TAG_PREFIXES)[number] | undefined;
		for (const candidate of DSML_TAG_PREFIXES) {
			if (remaining.startsWith(candidate.prefix)) {
				matched = candidate;
				break;
			}
		}
		if (!matched) {
			for (const candidate of DSML_TAG_PREFIXES) {
				if (candidate.prefix.startsWith(remaining)) return "partial";
			}
			return undefined;
		}

		const end = remaining.indexOf(">", matched.prefix.length);
		if (end < 0) return "partial";

		const body = remaining.slice(matched.prefix.length, end).trim();
		const length = end + 1;
		const match = /^([A-Za-z_][\w-]*)(?:\s+([\s\S]*))?$/.exec(body);
		if (!match) return { length, kind: "unknown", closing: matched.closing };

		const tagName = match[1];
		if (tagName === "calls" || tagName === "tool_calls") {
			return { length, kind: "wrapper", closing: matched.closing };
		}
		if (tagName !== "invoke" && tagName !== "parameter") {
			return { length, kind: "unknown", closing: matched.closing };
		}
		if (matched.closing) return { length, kind: tagName, closing: true };

		const attributes = match[2] ?? "";
		const stringAttribute = readDsmlAttribute(attributes, "string");
		return {
			length,
			kind: tagName,
			closing: false,
			name: readDsmlAttribute(attributes, "name"),
			string: stringAttribute === undefined ? undefined : stringAttribute !== "false",
		};
	}

	#handleTag(tag: DsmlTag): void {
		if (tag.kind === "wrapper") {
			if (tag.closing) {
				// Closing wrapper: finalize any pending call and reset wrapper state.
				if (this.#inCall) {
					// Invoke is still open when wrapper closes: mark incomplete because the
					// invoke tag itself is not properly terminated.
					this.#incomplete = true;
					this.#finalizeCall();
				}
				this.#inWrapper = false;
			} else {
				// Opening wrapper inside an invocation is malformed: the altered parameter
				// text must not execute silently. Mark incomplete but don't activate wrapper.
				if (this.#inCall) {
					this.#incomplete = true;
					return;
				}
				// Opening wrapper: begin accepting invoke tags.
				this.#inWrapper = true;
			}
			return;
		}

		if (tag.kind === "invoke") {
			if (tag.closing) {
				if (this.#inCall) {
					if (this.#nestingDepth > 0) {
						// Closing a nested invocation: decrement depth without finalizing.
						this.#nestingDepth--;
					} else {
						// Closing the outermost invocation: finalize it.
						// Parse failures and nested invocations already marked the call.
						this.#incomplete = this.#incomplete || this.#inParameter;
						this.#rejectUnassignedText();
						this.#finalizeCall();
					}
				}
				return;
			}
			// Reject nested invocations: track nesting depth and mark incomplete.
			if (this.#inCall) {
				this.#nestingDepth++;
				this.#incomplete = true;
				return;
			}
			this.#inCall = true;
			this.#nestingDepth = 0;
			this.#inParameter = false;
			this.#pendingName = tag.name?.trim() ?? "";
			this.#pendingInvokeString = tag.string;
			this.#pendingParameterName = "";
			this.#pendingParameterString = true;
			this.#pendingValue = "";
			this.#pendingArguments = [];
			this.#incomplete = false;
			return;
		}

		if (tag.kind === "unknown") {
			// Unknown DSML markup inside an invocation would otherwise vanish and splice
			// the surrounding argument text; the altered call must not execute.
			if (this.#inCall) this.#incomplete = true;
			return;
		}
		if (!this.#inCall) return;
		if (!tag.closing) {
			// A parameter opening inside another is malformed: the call must not execute.
			if (this.#inParameter) this.#incomplete = true;
			else this.#rejectUnassignedText();
			this.#inParameter = true;
			this.#pendingParameterName = tag.name ?? "";
			this.#pendingParameterString = tag.string !== false;
			this.#pendingValue = "";
			return;
		}

		if (this.#inParameter) {
			this.#addArgument(this.#pendingParameterName, this.#pendingValue, this.#pendingParameterString);
		} else if (this.#pendingInvokeString !== undefined) {
			// An observed Venice deviation closes the invoke's direct value as a
			// parameter. Its invoke attributes describe that first parameter too.
			this.#addArgument(this.#pendingName, this.#pendingValue, this.#pendingInvokeString);
		} else {
			// A close with no open parameter is malformed regardless of payload.
			this.#incomplete = true;
			this.#rejectUnassignedText();
		}
		this.#inParameter = false;
		this.#pendingParameterName = "";
		this.#pendingParameterString = true;
		this.#pendingValue = "";
	}

	/**
	 * Invocation text outside any parameter carries no argument slot. Dropping it
	 * would execute the call without the input it represented, so non-whitespace
	 * leftovers mark the call incomplete; formatting whitespace stays harmless.
	 */
	#rejectUnassignedText(): void {
		if (this.#pendingValue.trim().length > 0) this.#incomplete = true;
		this.#pendingValue = "";
	}

	#addArgument(name: string, value: string, isString: boolean): void {
		let rawJson: string;
		if (isString) {
			rawJson = JSON.stringify(value);
		} else {
			const candidate = value.trim();
			try {
				parseJsonWithRepair<unknown>(candidate);
				rawJson = candidate;
			} catch {
				// A JSON-typed value that does not parse is malformed, not a string.
				this.#incomplete = true;
				return;
			}
		}
		this.#pendingArguments.push(`${JSON.stringify(name)}:${rawJson}`);
	}

	#finalizeCall(): void {
		const rawArgs = this.#pendingArguments.length === 0 ? "{}" : `{${this.#pendingArguments.join(",")}}`;
		const escapedUnicodeArgumentEvidence = collectUnsafeUnicodeEscapeEvidence(rawArgs);
		const escapedNonAsciiArguments = escapedUnicodeArgumentEvidence !== undefined;

		let argsJson = rawArgs;
		try {
			argsJson = JSON.stringify(parseJsonWithRepair<unknown>(rawArgs));
		} catch {
			// Leave raw; downstream parseStreamingJson absorbs the failure.
		}

		const completed: HealedToolCall = {
			id: `${this.#idPrefix}_${this.#nextId++}`,
			name: this.#pendingName,
			arguments: argsJson,
			escapedNonAsciiArguments,
			...(this.#incomplete ? { incomplete: true } : {}),
		};
		if (escapedUnicodeArgumentEvidence) attachUnicodeEscapeEvidence(completed, escapedUnicodeArgumentEvidence);
		this.#completed.push(completed);
		this.#abandonCall();
	}
}

function readDsmlAttribute(attributes: string, name: "name" | "string"): string | undefined {
	const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
	return match?.[1] ?? match?.[2];
}

/**
 * Cheap test for whether a given model is known to leak Kimi-K2 chat-template
 * tool-call tokens into visible text. Used to gate the per-stream healer so
 * non-Kimi providers do not pay for the scan.
 */
export function modelMayLeakKimiToolCalls(provider: string, modelId: string): boolean {
	if (provider === "kimi-code" || provider === "moonshot") return true;
	return /kimi[-/_.]?k2/i.test(modelId);
}

function normalizeFunctionName(rawId: string): string {
	const stripped = rawId.startsWith("functions.") ? rawId.slice("functions.".length) : rawId;
	const colon = stripped.indexOf(":");
	return colon >= 0 ? stripped.slice(0, colon) : stripped;
}

function generateHealedToolCallId(): string {
	return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}
