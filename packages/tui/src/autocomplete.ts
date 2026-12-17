import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { fuzzyFind as fuzzyFindFn } from "@gajae-code/natives";
import { getProjectDir, sanitizeDisplayLine } from "@gajae-code/utils";

type NativeFuzzyFind = typeof fuzzyFindFn;
let nativeFuzzyFind: NativeFuzzyFind | undefined;
let nativeFuzzyFindLoad: Promise<NativeFuzzyFind> | undefined;
let nativeFuzzyFindOverride: NativeFuzzyFind | undefined;

/** @internal Exported for tests. */
export function setAutocompleteFuzzyFindForTests(finder: NativeFuzzyFind | undefined): void {
	nativeFuzzyFindOverride = finder;
}

async function fuzzyFindNative(): Promise<NativeFuzzyFind> {
	if (nativeFuzzyFindOverride) return nativeFuzzyFindOverride;
	if (nativeFuzzyFind) return nativeFuzzyFind;
	nativeFuzzyFindLoad ??= Promise.resolve(
		(require("@gajae-code/natives") as { fuzzyFind: NativeFuzzyFind }).fuzzyFind,
	);
	return await nativeFuzzyFindLoad;
}

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const MAX_AUTOCOMPLETE_SUGGESTIONS = 100;

/**
 * Without a deadline the native walk follows symlinks at unbounded depth and never returns.
 */
const AT_FUZZY_TIMEOUT_MS = 1_500;

/**
 * Settle `work` by an absolute deadline even if a native walker is stuck in a
 * syscall or sorting and cannot observe its own cancellation heartbeat.
 */
function settleByDeadline<T>(work: Promise<T>, deadlineAt: number, fallback: () => T): Promise<T> {
	const remainingMs = deadlineAt - Date.now();
	if (remainingMs <= 0) return Promise.resolve(fallback());
	const { promise: timeout, resolve } = Promise.withResolvers<T>();
	const timer = setTimeout(() => resolve(fallback()), remainingMs);
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function isAbsolutePathLike(value: string): boolean {
	return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

/** @internal Exported for tests. */
export function buildAutocompleteFuzzyDiscoveryProfile(
	query: string,
	basePath: string,
): {
	query: string;
	path: string;
	maxResults: number;
	hidden: boolean;
	gitignore: boolean;
	cache: boolean;
	timeoutMs: number;
} {
	return {
		query,
		path: basePath,
		maxResults: 100,
		hidden: true,
		gitignore: true,
		cache: true,
		timeoutMs: AT_FUZZY_TIMEOUT_MS,
	};
}

function findLastDelimiter(text: string): number {
	for (let i = text.length - 1; i >= 0; i -= 1) {
		if (PATH_DELIMITERS.has(text[i] ?? "")) {
			return i;
		}
	}
	return -1;
}

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;

	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '"') {
			inQuotes = !inQuotes;
			if (inQuotes) {
				quoteStart = i;
			}
		}
	}

	return inQuotes ? quoteStart : null;
}

function isTokenStart(text: string, index: number): boolean {
	return index === 0 || PATH_DELIMITERS.has(text[index - 1] ?? "");
}

function extractQuotedPrefix(text: string): string | null {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart === null) {
		return null;
	}

	if (quoteStart > 0 && text[quoteStart - 1] === "@") {
		if (!isTokenStart(text, quoteStart - 1)) {
			return null;
		}
		return text.slice(quoteStart - 1);
	}

	if (!isTokenStart(text, quoteStart)) {
		return null;
	}

	return text.slice(quoteStart);
}

function parsePathPrefix(prefix: string): { rawPrefix: string; isAtPrefix: boolean; isQuotedPrefix: boolean } {
	if (prefix.startsWith('@"')) {
		return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuotedPrefix: true };
	}
	if (prefix.startsWith('"')) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuotedPrefix: true };
	}
	if (prefix.startsWith("@")) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuotedPrefix: false };
	}
	return { rawPrefix: prefix, isAtPrefix: false, isQuotedPrefix: false };
}

function buildCompletionValue(
	path: string,
	options: { isDirectory: boolean; isAtPrefix: boolean; isQuotedPrefix: boolean },
): string {
	const needsQuotes = options.isQuotedPrefix || path.includes(" ");
	const prefix = options.isAtPrefix ? "@" : "";

	if (!needsQuotes) {
		return `${prefix}${path}`;
	}

	const openQuote = `${prefix}"`;
	const closeQuote = options.isDirectory ? "" : '"';
	return `${openQuote}${path}${closeQuote}`;
}

// Repository names are untrusted display text. The completion value stays the
// on-disk path so accepting a row still inserts that file.
const FILE_AUTOCOMPLETE_PLACEHOLDER = "\uFFFD";

function fileAutocompleteDisplay(text: string): string {
	const cleaned = sanitizeDisplayLine(text);
	return cleaned.length > 0 ? cleaned : FILE_AUTOCOMPLETE_PLACEHOLDER;
}

const HANGUL_INITIAL_COMPAT_JAMO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";

function hangulInitialJamo(char: string): string | undefined {
	const offset = char.charCodeAt(0) - 0xac00;
	if (offset < 0 || offset >= 11172) return undefined;
	return HANGUL_INITIAL_COMPAT_JAMO[Math.floor(offset / 588)];
}

function fuzzyCharMatches(queryChar: string, targetChar: string): boolean {
	return queryChar === targetChar || hangulInitialJamo(targetChar) === queryChar;
}

export function normalizeFuzzyText(value: string): string {
	return value
		.normalize("NFC")
		.toLowerCase()
		.replace(/[\s/\\._-]+/g, "");
}

/**
 * Check if query is a subsequence of target (fuzzy match).
 * "wig" matches "skill:wig" because w-i-g appear in order.
 * A bare Hangul consonant also matches a syllable's initial (초성 검색),
 * so "ㅎㄱ" matches "한글".
 */
function fuzzyMatch(query: string, target: string): boolean {
	if (query.length === 0) return true;
	if (query.length > target.length) return false;

	let qi = 0;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (fuzzyCharMatches(query[qi] as string, target[ti] as string)) qi++;
	}
	return qi === query.length;
}

/**
 * Score a fuzzy match. Higher = better match.
 * Prioritizes: exact match > starts-with > contains > subsequence
 */
function fuzzyScore(query: string, target: string): number {
	if (query.length === 0) return 1;
	if (target === query) return 100;
	if (target.startsWith(query)) return 80;
	if (target.includes(query)) return 60;

	// Subsequence match - score by how "tight" the match is
	// (fewer gaps between matched characters = higher score)
	let qi = 0;
	let gaps = 0;
	let lastMatchIdx = -1;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (fuzzyCharMatches(query[qi] as string, target[ti] as string)) {
			if (lastMatchIdx >= 0 && ti - lastMatchIdx > 1) gaps++;
			lastMatchIdx = ti;
			qi++;
		}
	}
	if (qi !== query.length) return 0;

	// Base score 40 for subsequence, minus penalty for gaps
	return Math.max(1, 40 - gaps * 5);
}

export { fuzzyMatch as autocompleteFuzzyMatch, fuzzyScore as autocompleteFuzzyScore };
export function getSlashCommandMatchRank(query: string, commandName: string): number {
	const normalizedQuery = normalizeSlashCommandText(query);
	if (normalizedQuery.length === 0) return 4;

	const normalizedName = normalizeSlashCommandText(commandName);
	if (commandName.toLowerCase().startsWith(query.toLowerCase()) || normalizedName.startsWith(normalizedQuery)) {
		return 0;
	}

	const queryTokens = normalizedQuery.split(" ").filter(Boolean);
	const nameTokens = normalizedName.split(" ").filter(Boolean);
	if (queryTokens.length === 1 && nameTokens.includes(queryTokens[0]!)) {
		return 1;
	}

	if (
		queryTokens.length > 1 &&
		queryTokens.every((token, index) => {
			const nameToken = nameTokens[index];
			return nameToken ? nameToken.startsWith(token) : false;
		})
	) {
		return 2;
	}

	if (
		queryTokens.length === 1 &&
		nameTokens.some(token => token.startsWith(queryTokens[0]!) || token.includes(queryTokens[0]!))
	) {
		return 3;
	}

	return 4;
}

function normalizeSlashCommandText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.replace(/\s+/g, " ");
}

/**
 * Find the start position of an open code span/fence that contains the end of the text.
 * Matches the runtime parser logic from skills.ts:
 * - Fenced code blocks start with 3+ backticks at line start
 * - Inline code spans use matching backtick run lengths
 * - Longer closing fences are valid
 * - Non-matching backtick runs inside a span are literal text
 */
function findOpenInlineCodeSpanStart(text: string): number | null {
	const delimiterStack: Array<[length: number, isAtLineStart: boolean, position: number]> = [];

	for (let i = 0; i < text.length; ) {
		if (text[i] !== "`") {
			i += 1;
			continue;
		}

		let runEnd = i + 1;
		while (text[runEnd] === "`") runEnd += 1;
		const runLength = runEnd - i;

		let backslashCount = 0;
		for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashCount += 1;
		const isEscaped = backslashCount % 2 === 1;

		if (isEscaped) {
			i = runEnd;
			continue;
		}

		const isAtLineStart = i === 0 || text[i - 1] === "\n";

		// Handle fenced code blocks (3+ backticks at line start)
		if (isAtLineStart && runLength >= 3) {
			const top = delimiterStack[delimiterStack.length - 1];
			if (top?.[1] && runLength >= top[0]) {
				// Closing fence: length must be >= opener (per CommonMark)
				// and only whitespace may follow on the line
				let closingFenceValid = true;
				for (let j = runEnd; j < text.length && text[j] !== "\n"; j++) {
					if (text[j] !== " " && text[j] !== "\t" && !(text[j] === "\r" && text[j + 1] === "\n")) {
						closingFenceValid = false;
						break;
					}
				}
				if (closingFenceValid) delimiterStack.pop();
			} else if (delimiterStack.length === 0 || !delimiterStack[delimiterStack.length - 1]?.[1]) {
				// Opening fence (only if not already inside another fence)
				delimiterStack.push([runLength, true, i]);
			}
			i = runEnd;
			continue;
		}

		// Handle inline code spans (all backticks except 3+ at line start)
		// Don't open new inline spans inside fenced blocks
		const insideFence = delimiterStack.length > 0 && delimiterStack[delimiterStack.length - 1]?.[1];
		if (insideFence) {
			i = runEnd;
			continue;
		}

		// Check for closing inline code span with matching length
		if (delimiterStack.length > 0) {
			const [openLength, openIsAtLineStart] = delimiterStack[delimiterStack.length - 1]!;
			if (!openIsAtLineStart && openLength === runLength) {
				delimiterStack.pop();
				i = runEnd;
				continue;
			}
			// Non-matching run inside a span: treat as literal text, not a delimiter
		} else {
			// Opening inline code span
			delimiterStack.push([runLength, false, i]);
		}

		i = runEnd;
	}

	// If there's an open delimiter at the end of the text, return its position
	const top = delimiterStack[delimiterStack.length - 1];
	return top ? top[2] : null;
}

/**
 * Check if a position is inside a code span/fence.
 * Matches the runtime parser logic from skills.ts:
 * - Fenced code blocks start with 3+ backticks at line start
 * - Inline code spans use matching backtick run lengths
 * - Longer closing fences are valid
 * - Non-matching backtick runs inside a span are literal text
 */
function isPositionInsideCodeSpan(text: string, position: number): boolean {
	const delimiterStack: Array<[length: number, isAtLineStart: boolean, delimiter: string]> = [];
	let indent = 0;
	let indentationOnly = true;

	for (let i = 0; i < position && i < text.length; ) {
		const ch = text[i];
		const isAtLineStart = indentationOnly && indent <= 3;
		if (ch === "\n") {
			indent = 0;
			indentationOnly = true;
		} else if (ch === " " && indentationOnly) {
			indent += 1;
		} else {
			indentationOnly = false;
		}
		if (ch !== "`" && ch !== "~") {
			i += 1;
			continue;
		}

		let runEnd = i + 1;
		while (text[runEnd] === ch) runEnd += 1;
		const runLength = runEnd - i;

		let backslashCount = 0;
		for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashCount += 1;
		const isEscaped = backslashCount % 2 === 1;

		if (isEscaped) {
			i = runEnd;
			continue;
		}

		// Fences accept backticks or tildes after at most three spaces.
		if (isAtLineStart && runLength >= 3) {
			const top = delimiterStack[delimiterStack.length - 1];
			if (top?.[1] && top[2] === ch && runLength >= top[0]) {
				// Closing fence: length must be >= opener (per CommonMark)
				// and only whitespace may follow on the line
				let closingFenceValid = true;
				for (let j = runEnd; j < text.length && text[j] !== "\n"; j++) {
					if (text[j] !== " " && text[j] !== "\t" && !(text[j] === "\r" && text[j + 1] === "\n")) {
						closingFenceValid = false;
						break;
					}
				}
				if (closingFenceValid) delimiterStack.pop();
			} else if (delimiterStack.length === 0 || !delimiterStack[delimiterStack.length - 1]?.[1]) {
				// Opening fence (only if not already inside another fence)
				delimiterStack.push([runLength, true, ch]);
			}
			i = runEnd;
			continue;
		}

		// Handle inline code spans (all backticks except 3+ at line start)
		// Don't open new inline spans inside fenced blocks
		const insideFence = delimiterStack.length > 0 && delimiterStack[delimiterStack.length - 1]?.[1];
		if (insideFence || ch !== "`") {
			i = runEnd;
			continue;
		}

		// Check for closing inline code span with matching length
		if (delimiterStack.length > 0) {
			const [openLength, openIsAtLineStart] = delimiterStack[delimiterStack.length - 1]!;
			if (!openIsAtLineStart && openLength === runLength) {
				delimiterStack.pop();
				i = runEnd;
				continue;
			}
			// Non-matching run inside a span: treat as literal text, not a delimiter
		} else {
			// Opening inline code span
			delimiterStack.push([runLength, false, ch]);
		}

		i = runEnd;
	}

	return delimiterStack.length > 0;
}

export function isInsideInlineCodeSpan(text: string): boolean {
	return isPositionInsideCodeSpan(text, text.length);
}

export function hasInlineCodeDelimiter(text: string): boolean {
	return text.includes("`");
}

export function isSkillSlashCommandToken(text: string): boolean {
	return /^\/skill(?::|-)/i.test(text);
}

export function extractSlashCommandTokenPrefix(text: string): string | null {
	const match = text.match(/(?:^|\s)(\/[^\s]*)$/);
	const token = match?.[1];
	if (!token || token.slice(1).includes("/") || hasInlineCodeDelimiter(token)) return null;

	const tokenStart = text.length - token.length;
	if (isInsideInlineCodeSpan(text.slice(0, tokenStart))) return null;
	return tokenStart === 0 || isSkillSlashCommandToken(token) ? token : null;
}

function getSkillSlashCommandPrefix(text: string): string | null {
	const token = extractSlashCommandTokenPrefix(text);
	return token?.toLowerCase().startsWith("/skill:") ? token : null;
}

export function isSlashCommandPromptStart(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
	return lines.slice(0, cursorLine).every(line => line.trim() === "") && textBeforeCursor.trimStart().startsWith("/");
}
export interface AutocompleteItem {
	value: string;
	label: string;
	description?: string;
	/** Dim hint text shown inline after cursor when this item is selected */
	hint?: string;
}
export type AutocompleteSuggestionKind = "slash-command" | "default";

export interface AutocompleteSuggestions {
	items: AutocompleteItem[];
	prefix: string;
	kind?: AutocompleteSuggestionKind;
}

type Awaitable<T> = T | Promise<T>;

export interface SlashCommand {
	name: string;
	description?: string;
	argumentHint?: string;
	/**
	 * Higher values surface first in autocomplete, ahead of fuzzy-score ordering.
	 * Use this to pin first-class commands (e.g. bundled GJC skills) to the top.
	 */
	priority?: number;
	// Function to get argument completions for this command
	// Returns null if no argument completion is available
	getArgumentCompletions?(argumentPrefix: string): Awaitable<AutocompleteItem[] | null>;
	/** Return inline hint text for the current argument state (shown as dim ghost text after cursor) */
	getInlineHint?(argumentText: string): string | null;
}

export interface AutocompleteProvider {
	/** Get autocomplete suggestions for current text/cursor position */
	getSuggestions(lines: string[], cursorLine: number, cursorCol: number): Promise<AutocompleteSuggestions | null>;

	/** Apply the selected item and return new text + cursor position */
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
		onApplied?: () => void;
	};

	/** Get inline hint text to show as dim ghost text after the cursor */
	getInlineHint?(lines: string[], cursorLine: number, cursorCol: number): string | null;
	/** Synchronously try to complete a slash command at the start of a line (no async I/O). */
	/** Returns matched items and the full prefix, or null if not applicable. */
	trySyncSlashCompletion?(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null;
	/**
	 * Synchronously try to expand text immediately before the cursor (no async I/O).
	 * Called after every single-character insert. Implementations MUST cheaply
	 * early-return when the trailing context cannot trigger them.
	 * Returns the number of characters to delete immediately before the cursor
	 * and the literal string to insert in their place, or null to leave the
	 * buffer untouched.
	 */
	trySyncInlineReplace?(textBeforeCursor: string): { replaceLen: number; insert: string } | null;
}

// Combined provider that handles both slash commands and file paths.
export class CombinedAutocompleteProvider implements AutocompleteProvider {
	#commands: (SlashCommand | AutocompleteItem)[];
	#basePath: string;
	// Intentionally separate from pi-natives cache: this cache is a local,
	// per-directory readdir fast-path for prefix completions. Global fuzzy
	// discovery continues to use native fuzzyFind + shared scan cache.
	#dirCache: Map<string, { entries: fs.Dirent[]; resolvedDir: string; timestamp: number }> = new Map();
	readonly #DIR_CACHE_TTL = 2000; // 2 seconds

	constructor(commands: (SlashCommand | AutocompleteItem)[] = [], basePath: string = getProjectDir()) {
		this.#commands = commands;
		this.#basePath = basePath;
	}

	#getCommandName(cmd: SlashCommand | AutocompleteItem): string {
		return "name" in cmd ? cmd.name : cmd.value;
	}

	#getSlashCommandNameSuggestions(
		prefix: string,
		commands: (SlashCommand | AutocompleteItem)[] = this.#commands,
	): AutocompleteItem[] {
		const lowerPrefix = prefix.toLowerCase();
		const normalizedPrefix = normalizeFuzzyText(prefix);
		if (prefix.length > 0 && normalizedPrefix.length === 0) return [];

		return commands
			.filter(cmd => {
				const name = this.#getCommandName(cmd);
				if (!name) return false;
				const lowerName = name.toLowerCase();
				if (fuzzyMatch(normalizedPrefix, normalizeFuzzyText(name))) return true;
				const isAscii = /^[\x00-\x7F]*$/.test(`${prefix}${name}`);
				if (isAscii && getSlashCommandMatchRank(lowerPrefix, lowerName) < 4) return true;
				const desc = cmd.description;
				return desc ? fuzzyMatch(normalizedPrefix, normalizeFuzzyText(desc)) : false;
			})
			.map((cmd, index) => {
				const name = this.#getCommandName(cmd);
				const lowerName = name?.toLowerCase() ?? "";
				const lowerDesc = cmd.description ?? "";
				const normalizedName = normalizeFuzzyText(name);
				const normalizedDesc = normalizeFuzzyText(lowerDesc);
				const nameScore = fuzzyMatch(normalizedPrefix, normalizedName)
					? fuzzyScore(normalizedPrefix, normalizedName)
					: 0;
				const descScore = fuzzyMatch(normalizedPrefix, normalizedDesc)
					? fuzzyScore(normalizedPrefix, normalizedDesc) * 0.5
					: 0;
				const hint = "argumentHint" in cmd && cmd.argumentHint ? cmd.argumentHint : undefined;
				const desc = cmd.description ?? "";
				const fullDesc = hint ? (desc ? `${hint} — ${desc}` : hint) : desc;
				const priority = "priority" in cmd && typeof cmd.priority === "number" ? cmd.priority : 0;
				return {
					value: name,
					label: "name" in cmd ? cmd.name : cmd.label,
					score: Math.max(nameScore, descScore),
					priority,
					matchRank: /^[\x00-\x7F]*$/.test(`${prefix}${name}`)
						? getSlashCommandMatchRank(lowerPrefix, lowerName)
						: 4,
					index,
					...(fullDesc && { description: fullDesc }),
				} as AutocompleteItem & { score: number; priority: number; matchRank: number; index: number };
			})
			.sort((a, b) => a.matchRank - b.matchRank || b.priority - a.priority || b.score - a.score || a.index - b.index)
			.map(({ score: _score, priority: _priority, matchRank: _matchRank, index: _index, ...rest }) => rest);
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<AutocompleteSuggestions | null> {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		// Check for @ file reference (fuzzy search) - must be after a delimiter or at start
		const atPrefix = this.#extractAtPrefix(textBeforeCursor);
		if (atPrefix) {
			const suggestions = await this.#getAtFileSuggestions(atPrefix);
			if (suggestions.length === 0) return null;

			return {
				items: suggestions,
				prefix: atPrefix,
				kind: "default",
			};
		}

		// Check for slash commands at the submitted-message start
		if (isSlashCommandPromptStart(lines, cursorLine, textBeforeCursor)) {
			const commandText = textBeforeCursor.trimStart();
			const spaceIndex = commandText.indexOf(" ");

			if (spaceIndex === -1) {
				// No space yet - complete command names
				const prefix = commandText.slice(1); // Remove the "/"
				const matches = this.#getSlashCommandNameSuggestions(prefix);

				if (matches.length === 0) return null;

				return {
					items: matches,
					kind: "slash-command",
					prefix: commandText,
				};
			}

			// Space found - complete command arguments
			const commandName = commandText.slice(1, spaceIndex); // Command without "/"
			const argumentText = commandText.slice(spaceIndex + 1); // Text after space

			const command = this.#commands.find(cmd => this.#getCommandName(cmd) === commandName);
			if (!command || !("getArgumentCompletions" in command) || !command.getArgumentCompletions) {
				return null; // No argument completion for this command
			}

			const argumentSuggestions = await command.getArgumentCompletions(argumentText);
			if (!Array.isArray(argumentSuggestions) || argumentSuggestions.length === 0) {
				return null;
			}

			return {
				items: argumentSuggestions,
				kind: "default",
				prefix: argumentText,
			};
		}

		const promptBeforeCursor = [...lines.slice(0, cursorLine), textBeforeCursor].join("\n");
		const skillPrefix = getSkillSlashCommandPrefix(promptBeforeCursor);
		if (skillPrefix) {
			const skillCommands = this.#commands.filter(command =>
				this.#getCommandName(command).toLowerCase().startsWith("skill:"),
			);
			const matches = this.#getSlashCommandNameSuggestions(skillPrefix.slice(1), skillCommands);
			if (matches.length === 0) return null;

			return {
				items: matches,
				kind: "slash-command",
				prefix: skillPrefix,
			};
		}

		const pathMatch = this.#extractPathPrefix(textBeforeCursor, false);

		// Check for file paths - triggered by Tab or if we detect a path pattern
		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			// Check if we have an exact match that is a directory
			// In that case, we might want to return suggestions for the directory content instead
			// But only if the prefix ends with /
			if (suggestions.length === 1 && suggestions[0]?.value === pathMatch && !pathMatch.endsWith("/")) {
				// Exact match found (e.g. user typed "src" and "src/" is the only match)
				// We still return it so user can select it and add /
				return {
					items: suggestions,
					kind: "default",
					prefix: pathMatch,
				};
			}

			return {
				items: suggestions,
				kind: "default",
				prefix: pathMatch,
			};
		}

		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] || "";
		const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
		const afterCursor = currentLine.slice(cursorCol);

		// Plain slash commands and skill invocations are completed only at the start of the prompt.
		const isSlashCommand = prefix.startsWith("/") && !prefix.slice(1).includes("/") && beforePrefix.trim() === "";
		// Skill command completions should not match file path prefixes ending with "."/
		// (review P3: distinguish file suggestions from skill-command suggestions).
		const isSkillSlashCommand = /^\/skill:/i.test(prefix) && !prefix.endsWith("/");
		if (isSlashCommand || isSkillSlashCommand) {
			// This is a command name completion
			const newLine = `${beforePrefix}/${item.value} ${afterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length + 2, // +2 for "/" and space
			};
		}

		// Check if we're completing a file attachment (prefix starts with "@")
		if (prefix.startsWith("@")) {
			// This is a file attachment completion
			const newLine = `${beforePrefix + item.value} ${afterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length + 1, // +1 for space
			};
		}

		// Check if we're in a slash command context (beforePrefix contains "/command ")
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		if (textBeforeCursor.includes("/") && textBeforeCursor.includes(" ")) {
			// This is likely a command argument completion
			const newLine = beforePrefix + item.value + afterCursor;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length,
			};
		}

		// For file paths, complete the path
		const newLine = beforePrefix + item.value + afterCursor;
		const newLines = [...lines];
		newLines[cursorLine] = newLine;

		return {
			lines: newLines,
			cursorLine,
			cursorCol: beforePrefix.length + item.value.length,
		};
	}

	// Extract @ prefix for fuzzy file suggestions
	#extractAtPrefix(text: string): string | null {
		const quotedPrefix = extractQuotedPrefix(text);
		if (quotedPrefix?.startsWith('@"')) {
			return quotedPrefix;
		}

		const lastDelimiterIndex = findLastDelimiter(text);
		const tokenStart = lastDelimiterIndex === -1 ? 0 : lastDelimiterIndex + 1;

		if (text[tokenStart] === "@") {
			return text.slice(tokenStart);
		}

		return null;
	}

	// Extract a path-like prefix from the text before cursor
	#extractPathPrefix(text: string, forceExtract: boolean = false): string | null {
		const quotedPrefix = extractQuotedPrefix(text);
		if (quotedPrefix) {
			return quotedPrefix;
		}

		const lastDelimiterIndex = findLastDelimiter(text);
		const inlineCodeStart = findOpenInlineCodeSpanStart(text);
		const prefixStart = Math.max(lastDelimiterIndex, inlineCodeStart ?? -1);
		const pathPrefix = prefixStart === -1 ? text : text.slice(prefixStart + 1);

		// For forced extraction (Tab key), always return something
		if (forceExtract) {
			return pathPrefix;
		}

		// For natural triggers, return if it looks like a path, ends with /, starts with ~/, .
		// Only return empty string if the text looks like it's starting a path context
		if (pathPrefix.includes("/") || pathPrefix.startsWith(".") || pathPrefix.startsWith("~/")) {
			return pathPrefix;
		}

		// Return empty string only after a space (not for completely empty text)
		// Empty text should not trigger file suggestions - that's for forced Tab completion
		if (pathPrefix === "" && text.endsWith(" ")) {
			return pathPrefix;
		}

		return null;
	}

	// Expand home directory (~/) to actual home path
	#expandHomePath(filePath: string): string {
		if (filePath.startsWith("~/")) {
			const expandedPath = path.join(os.homedir(), filePath.slice(2));
			// Preserve trailing slash if original path had one
			return filePath.endsWith("/") && !expandedPath.endsWith("/") ? `${expandedPath}/` : expandedPath;
		} else if (filePath === "~") {
			return os.homedir();
		}
		return filePath;
	}

	async #resolveScopedFuzzyQuery(
		rawQuery: string,
	): Promise<{ baseDir: string; query: string; displayBase: string } | null> {
		const slashIndex = Math.max(rawQuery.lastIndexOf("/"), rawQuery.lastIndexOf("\\"));
		if (slashIndex === -1) {
			return null;
		}

		const displayBase = rawQuery.slice(0, slashIndex + 1);
		const query = rawQuery.slice(slashIndex + 1);

		let baseDir: string;
		if (displayBase.startsWith("~/")) {
			baseDir = this.#expandHomePath(displayBase);
		} else if (displayBase.startsWith("/")) {
			baseDir = displayBase;
		} else {
			baseDir = path.join(this.#basePath, displayBase);
		}

		const resolvedDir = await this.#resolveDirectoryPath(baseDir);
		if (!resolvedDir) {
			return null;
		}

		return {
			baseDir: resolvedDir,
			query,
			displayBase: this.#formatResolvedDirectoryPrefix(displayBase, resolvedDir),
		};
	}

	#scopedPathForDisplay(displayBase: string, relativePath: string): string {
		if (displayBase === "/") {
			return `/${relativePath}`;
		}
		return `${displayBase}${relativePath}`;
	}

	async #resolveDirectoryPath(candidate: string): Promise<string | null> {
		const absoluteCandidate = path.resolve(candidate);
		const root = path.parse(absoluteCandidate).root;
		const relativePath = path.relative(root, absoluteCandidate);
		const components = relativePath ? relativePath.split(path.sep).filter(Boolean) : [];
		let resolvedPath = root;

		for (const component of components) {
			let entries: fs.Dirent[];
			try {
				entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}

			const exactEntry = entries.find(entry => entry.name === component);
			const matchingEntries = exactEntry
				? [exactEntry]
				: entries.filter(entry => entry.name.normalize("NFC") === component.normalize("NFC"));
			// An exact spelling is unambiguous even when a Linux directory contains
			// both NFC and NFD variants. A normalized-only match must not guess
			// between siblings, since doing so can expose the wrong subtree.
			if (matchingEntries.length !== 1) return null;

			const entry = matchingEntries[0];
			if (!entry) return null;
			let isDirectory = entry.isDirectory();
			if (!isDirectory && entry.isSymbolicLink()) {
				isDirectory = (await fs.promises.stat(path.join(resolvedPath, entry.name))).isDirectory();
			}
			if (!isDirectory) return null;
			resolvedPath = path.join(resolvedPath, entry.name);
		}

		return resolvedPath;
	}

	#formatResolvedDirectoryPrefix(rawPrefix: string, resolvedDir: string): string {
		const normalizedResolvedDir = resolvedDir.replaceAll(path.sep, "/");
		if (rawPrefix === "~" || rawPrefix.startsWith("~/")) {
			const homeRelative = path.relative(path.resolve(os.homedir()), resolvedDir).replaceAll(path.sep, "/");
			return homeRelative ? `~/${homeRelative}/` : "~/";
		}
		if (isAbsolutePathLike(rawPrefix)) {
			return normalizedResolvedDir === "/" ? "/" : `${normalizedResolvedDir}/`;
		}

		const relative = path.relative(path.resolve(this.#basePath), resolvedDir).replaceAll(path.sep, "/");
		if (rawPrefix.startsWith("./")) {
			return relative ? `./${relative}/` : "./";
		}
		return relative ? `${relative}/` : "";
	}

	async #getCachedDirEntries(searchDir: string): Promise<{ entries: fs.Dirent[]; resolvedDir: string }> {
		const now = Date.now();
		const cached = this.#dirCache.get(searchDir);

		if (cached && now - cached.timestamp < this.#DIR_CACHE_TTL) {
			return { entries: cached.entries, resolvedDir: cached.resolvedDir };
		}

		const resolvedDir = await this.#resolveDirectoryPath(searchDir);
		if (!resolvedDir) {
			throw new Error(`Directory not found: ${searchDir}`);
		}
		const entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
		this.#dirCache.set(searchDir, { entries, resolvedDir, timestamp: now });

		if (this.#dirCache.size > 100) {
			const sortedKeys = [...this.#dirCache.entries()]
				.sort((a, b) => a[1].timestamp - b[1].timestamp)
				.slice(0, 50)
				.map(([key]) => key);
			for (const key of sortedKeys) {
				this.#dirCache.delete(key);
			}
		}

		return { entries, resolvedDir };
	}

	invalidateDirCache(dir?: string): void {
		if (dir) {
			this.#dirCache.delete(dir);
		} else {
			this.#dirCache.clear();
		}
	}

	// Get file/directory suggestions for a given path prefix
	async #getFileSuggestions(prefix: string): Promise<AutocompleteItem[]> {
		try {
			let searchDir: string;
			let searchPrefix: string;
			const { rawPrefix, isAtPrefix, isQuotedPrefix } = parsePathPrefix(prefix);
			let expandedPrefix = rawPrefix;

			// Handle home directory expansion
			if (expandedPrefix.startsWith("~")) {
				expandedPrefix = this.#expandHomePath(expandedPrefix);
			}

			const isRootPrefix =
				rawPrefix === "" ||
				rawPrefix === "./" ||
				rawPrefix === "../" ||
				rawPrefix === "~" ||
				rawPrefix === "~/" ||
				rawPrefix === "/" ||
				(isAtPrefix && rawPrefix === "");

			if (isRootPrefix) {
				// Complete from specified position
				if (rawPrefix.startsWith("~") || isAbsolutePathLike(expandedPrefix)) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else if (rawPrefix.endsWith("/")) {
				// If prefix ends with /, show contents of that directory
				if (rawPrefix.startsWith("~") || isAbsolutePathLike(expandedPrefix)) {
					searchDir = expandedPrefix;
				} else {
					searchDir = path.join(this.#basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else {
				// Split into directory and file prefix
				const dir = path.dirname(expandedPrefix);
				const file = path.basename(expandedPrefix);
				if (rawPrefix.startsWith("~") || isAbsolutePathLike(expandedPrefix)) {
					searchDir = dir;
				} else {
					searchDir = path.join(this.#basePath, dir);
				}
				searchPrefix = file;
			}

			const { entries, resolvedDir } = await this.#getCachedDirEntries(searchDir);
			const suggestions: AutocompleteItem[] = [];
			const lowerSearchPrefix = searchPrefix.normalize("NFC").toLowerCase();
			const displayDirectoryPrefix = this.#formatResolvedDirectoryPrefix(rawPrefix, resolvedDir);

			for (const entry of entries) {
				if (!entry.name.normalize("NFC").toLowerCase().startsWith(lowerSearchPrefix)) {
					continue;
				}
				// Skip .git directory
				if (entry.name === ".git") {
					continue;
				}

				// Check if entry is a directory (or a symlink pointing to a directory)
				let isDirectory = entry.isDirectory();
				if (!isDirectory && entry.isSymbolicLink()) {
					try {
						const fullPath = path.join(resolvedDir, entry.name);
						isDirectory = (await fs.promises.stat(fullPath)).isDirectory();
					} catch {
						// Broken symlink, file deleted between readdir and stat, or permission error
						continue;
					}
				}

				const name = entry.name;
				const relativePath = `${displayDirectoryPrefix}${name}`;

				const pathValue = isDirectory ? `${relativePath}/` : relativePath;
				const value = buildCompletionValue(pathValue, {
					isDirectory,
					isAtPrefix,
					isQuotedPrefix,
				});

				suggestions.push({
					value,
					label: `${fileAutocompleteDisplay(name)}${isDirectory ? "/" : ""}`,
				});
			}

			// Sort directories first, then alphabetically
			suggestions.sort((a, b) => {
				const aIsDir = a.value.endsWith("/");
				const bIsDir = b.value.endsWith("/");
				if (aIsDir && !bIsDir) return -1;
				if (!aIsDir && bIsDir) return 1;
				return a.label.localeCompare(b.label);
			});

			return suggestions;
		} catch {
			// Directory doesn't exist or not accessible
			return [];
		}
	}

	async #getFuzzyFileSuggestions(
		query: string,
		options: { isQuotedPrefix: boolean },
		deadlineAt: number = Date.now() + AT_FUZZY_TIMEOUT_MS,
	): Promise<AutocompleteItem[]> {
		const collect = async (): Promise<AutocompleteItem[]> => {
			try {
				const scopedQuery = await this.#resolveScopedFuzzyQuery(query);
				if (query.includes("/") && !scopedQuery) {
					return [];
				}
				if (deadlineAt <= Date.now()) return [];
				const searchPath = scopedQuery?.baseDir ?? this.#basePath;
				const fuzzyQuery = scopedQuery?.query ?? query;
				const profile = buildAutocompleteFuzzyDiscoveryProfile(fuzzyQuery, searchPath);
				const finder = await fuzzyFindNative();
				const result = await finder({
					...profile,
					timeoutMs: Math.max(1, Math.min(profile.timeoutMs, deadlineAt - Date.now())),
				});
				const normalizedQuery = normalizeFuzzyText(fuzzyQuery);
				const filteredMatches = result.matches.filter(entry => {
					const p = entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
					const normalized = p.replaceAll("\\", "/");
					if (/(^|\/)\.git(\/|$)/.test(normalized)) {
						return false;
					}
					return normalizedQuery.length === 0 || fuzzyMatch(normalizedQuery, normalizeFuzzyText(normalized));
				});
				const topEntries = filteredMatches.slice(0, 20);
				const suggestions: AutocompleteItem[] = [];
				for (const { path: entryPath, isDirectory } of topEntries) {
					const pathWithoutSlash = isDirectory ? entryPath.slice(0, -1) : entryPath;
					const displayPath = scopedQuery
						? this.#scopedPathForDisplay(scopedQuery.displayBase, pathWithoutSlash)
						: pathWithoutSlash;
					const entryName = path.basename(pathWithoutSlash);
					const completionPath = isDirectory ? `${displayPath}/` : displayPath;
					const value = buildCompletionValue(completionPath, {
						isDirectory,
						isAtPrefix: true,
						isQuotedPrefix: options.isQuotedPrefix,
					});
					suggestions.push({
						value,
						label: `${fileAutocompleteDisplay(entryName)}${isDirectory ? "/" : ""}`,
						description: fileAutocompleteDisplay(displayPath),
					});
				}
				return suggestions;
			} catch {
				return [];
			}
		};
		return await settleByDeadline(collect(), deadlineAt, () => []);
	}

	async #getAtFileSuggestions(atPrefix: string): Promise<AutocompleteItem[]> {
		const deadlineAt = Date.now() + AT_FUZZY_TIMEOUT_MS;
		const { rawPrefix, isQuotedPrefix } = parsePathPrefix(atPrefix);
		const prefixPromise = this.#getFileSuggestions(atPrefix);
		if (rawPrefix.length === 0) return (await prefixPromise).slice(0, MAX_AUTOCOMPLETE_SUGGESTIONS);

		const [prefixSuggestions, fuzzySuggestions] = await Promise.all([
			prefixPromise,
			this.#getFuzzyFileSuggestions(rawPrefix, { isQuotedPrefix }, deadlineAt),
		]);
		const seen = new Set(fuzzySuggestions.map(item => item.value));
		return [
			...fuzzySuggestions,
			...prefixSuggestions.filter(item => {
				if (seen.has(item.value)) return false;
				seen.add(item.value);
				return true;
			}),
		].slice(0, MAX_AUTOCOMPLETE_SUGGESTIONS);
	}

	// Force file completion (called on Tab key) - always returns suggestions
	async getForceFileSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		// Don't trigger if we're typing a slash command at the start of the line
		if (textBeforeCursor.trim().startsWith("/") && !textBeforeCursor.trim().includes(" ")) {
			return null;
		}

		// Force extract path prefix - this will always return something
		const atPrefix = this.#extractAtPrefix(textBeforeCursor);
		if (atPrefix !== null) {
			const suggestions = await this.#getAtFileSuggestions(atPrefix);
			if (suggestions.length === 0) return null;

			return { items: suggestions, prefix: atPrefix };
		}

		const pathMatch = this.#extractPathPrefix(textBeforeCursor, true);
		if (pathMatch !== null) {
			const suggestions = await this.#getFileSuggestions(pathMatch);
			if (suggestions.length === 0) return null;

			return {
				items: suggestions,
				prefix: pathMatch,
			};
		}

		return null;
	}

	// Check if we should trigger file completion (called on Tab key)
	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		// Don't trigger if we're typing a slash command at the start of the line
		if (textBeforeCursor.trim().startsWith("/") && !textBeforeCursor.trim().includes(" ")) {
			return false;
		}

		return true;
	}

	/** Get inline hint text for slash commands with subcommand hints */
	getInlineHint(lines: string[], cursorLine: number, cursorCol: number): string | null {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		if (!textBeforeCursor.startsWith("/")) return null;

		const spaceIndex = textBeforeCursor.indexOf(" ");
		if (spaceIndex === -1) return null;

		const commandName = textBeforeCursor.slice(1, spaceIndex);
		const argumentText = textBeforeCursor.slice(spaceIndex + 1);

		const command = this.#commands.find(cmd => {
			const name = "name" in cmd ? cmd.name : cmd.value;
			return name === commandName;
		});

		if (!command || !("getInlineHint" in command) || !command.getInlineHint) {
			return null;
		}

		return command.getInlineHint(argumentText);
	}
	trySyncSlashCompletion(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null {
		const skillPrefix = getSkillSlashCommandPrefix(textBeforeCursor);
		if (skillPrefix) {
			const skillCommands = this.#commands.filter(command =>
				this.#getCommandName(command).toLowerCase().startsWith("skill:"),
			);
			const matches = this.#getSlashCommandNameSuggestions(skillPrefix.slice(1), skillCommands);
			return matches.length === 0 ? null : { items: matches, prefix: skillPrefix };
		}

		const commandText = textBeforeCursor.trimStart();
		if (!commandText.startsWith("/")) return null;
		if (commandText.length <= 1) return null; // Bare "/" alone, don't auto-complete
		if (commandText.includes(" ")) return null; // Only complete command name, not args

		const matches = this.#getSlashCommandNameSuggestions(commandText.slice(1));

		if (matches.length === 0) return null;
		return { items: matches, prefix: commandText };
	}
}
