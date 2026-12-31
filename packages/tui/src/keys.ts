/**
 * Keyboard input handling for terminal applications.
 *
 * Supports both legacy terminal sequences and Kitty keyboard protocol.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 * Reference: https://github.com/sst/opentui/blob/7da92b4088aebfe27b9f691c04163a48821e49fd/packages/core/src/lib/parse.keypress.ts
 *
 * Symbol keys are also supported, however some ctrl+symbol combos
 * overlap with ASCII codes, e.g. ctrl+[ = ESC.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#legacy-ctrl-mapping-of-ascii-keys
 * Those can still be * used for ctrl+shift combos
 *
 * API:
 * - matchesKey(data, keyId) - Check if input matches a key identifier
 * - parseKey(data) - Parse input and return the key identifier
 * - Key - Helper object for creating typed key identifiers
 * - setKittyProtocolActive(active) - Set global Kitty protocol state
 * - isKittyProtocolActive() - Query global Kitty protocol state
 */

import type { KeyEventType } from "@gajae-code/natives";

type NativeKeyBindings = Pick<typeof import("@gajae-code/natives"), "matchesKey" | "parseKey" | "parseKittySequence">;
let nativeKeyBindings: NativeKeyBindings | undefined;

function nativeKeys(): NativeKeyBindings {
	if (!nativeKeyBindings) nativeKeyBindings = require("@gajae-code/natives") as NativeKeyBindings;
	return nativeKeyBindings;
}

// =============================================================================
// Platform Detection
// =============================================================================

function isWindowsTerminalSession(): boolean {
	return (
		Boolean(process.env.WT_SESSION) && !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY
	);
}

/**
 * Raw 0x08 (BS) is ambiguous in legacy terminals.
 *
 * - Windows Terminal uses it for Ctrl+Backspace.
 * - Some legacy terminals and tmux setups send it for plain Backspace.
 *
 * Prefer explicit Kitty / CSI-u / modifyOtherKeys sequences whenever they are
 * available. Fall back to a Windows Terminal heuristic only for raw BS bytes.
 */
/**
 * Resolve the ambiguous raw backspace bytes against a chord's expected modifier.
 *
 * `\x7f` is always plain backspace. `\x08` is the ambiguous one: Windows
 * Terminal sends it for Ctrl+Backspace, while legacy terminals and some tmux
 * setups send it for plain Backspace. Returns undefined when the byte is neither,
 * meaning the caller should fall through to normal matching.
 */
function matchesRawBackspace(data: string, expectedModifier: number): boolean | undefined {
	if (data === "\x7f") return expectedModifier === 0;
	if (data !== "\x08") return undefined;
	// On Windows Terminal, 0x08 = Ctrl+Backspace. On others, it's plain Backspace.
	return isWindowsTerminalSession() ? expectedModifier === RAW_BACKSPACE_CTRL_MODIFIER : expectedModifier === 0;
}

/** Modifier code the raw-backspace heuristic treats as Ctrl. */
const RAW_BACKSPACE_CTRL_MODIFIER = 4;

export { isWindowsTerminalSession, matchesRawBackspace };

// =============================================================================
// Global Kitty Protocol State
// =============================================================================

let kittyProtocolActive = false;

/**
 * Set the global Kitty keyboard protocol state.
 * Called by ProcessTerminal after detecting protocol support.
 */
export function setKittyProtocolActive(active: boolean): void {
	kittyProtocolActive = active;
	lastEscData = undefined;
}

/**
 * Query whether Kitty keyboard protocol is currently active.
 */
export function isKittyProtocolActive(): boolean {
	return kittyProtocolActive;
}

// =============================================================================
// Type-Safe Key Identifiers
// =============================================================================

type Letter =
	| "a"
	| "b"
	| "c"
	| "d"
	| "e"
	| "f"
	| "g"
	| "h"
	| "i"
	| "j"
	| "k"
	| "l"
	| "m"
	| "n"
	| "o"
	| "p"
	| "q"
	| "r"
	| "s"
	| "t"
	| "u"
	| "v"
	| "w"
	| "x"
	| "y"
	| "z";

type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

type SymbolKey =
	| "`"
	| "-"
	| "="
	| "["
	| "]"
	| "\\"
	| ";"
	| "'"
	| '"'
	| ","
	| "."
	| "/"
	| "!"
	| "@"
	| "#"
	| "$"
	| "%"
	| "^"
	| "&"
	| "*"
	| "("
	| ")"
	| "_"
	| "+"
	| "|"
	| "~"
	| "{"
	| "}"
	| ":"
	| "<"
	| ">"
	| "?";

type SpecialKey =
	| "escape"
	| "esc"
	| "enter"
	| "return"
	| "tab"
	| "space"
	| "backspace"
	| "delete"
	| "insert"
	| "clear"
	| "home"
	| "end"
	| "pageUp"
	| "pageDown"
	| "up"
	| "down"
	| "left"
	| "right"
	| "f1"
	| "f2"
	| "f3"
	| "f4"
	| "f5"
	| "f6"
	| "f7"
	| "f8"
	| "f9"
	| "f10"
	| "f11"
	| "f12";

export type BaseKey = Letter | Digit | SymbolKey | SpecialKey;
export type KeyModifier = "ctrl" | "shift" | "alt" | "super";

type ModifiedKeyId<Key extends string, RemainingModifiers extends KeyModifier = KeyModifier> = {
	[M in RemainingModifiers]: `${M}+${Key}` | `${M}+${ModifiedKeyId<Key, Exclude<RemainingModifiers, M>>}`;
}[RemainingModifiers];

/**
 * Union type of all valid key identifiers.
 * Provides autocomplete and catches typos at compile time.
 */
export type KeyId = BaseKey | ModifiedKeyId<BaseKey>;

export interface ParsedKeyId {
	keyId: KeyId;
	modifiers: KeyModifier[];
	baseKey: BaseKey;
}

const BASE_KEYS = new Set<string>([
	..."abcdefghijklmnopqrstuvwxyz",
	..."0123456789",
	"`",
	"-",
	"=",
	"[",
	"]",
	"\\",
	";",
	"'",
	'"',
	",",
	".",
	"/",
	"!",
	"@",
	"#",
	"$",
	"%",
	"^",
	"&",
	"*",
	"(",
	")",
	"_",
	"+",
	"|",
	"~",
	"{",
	"}",
	":",
	"<",
	">",
	"?",
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

const KEY_MODIFIER_ALIASES: Readonly<Partial<Record<string, KeyModifier>>> = {
	ctrl: "ctrl",
	alt: "alt",
	shift: "shift",
	super: "super",
	option: "alt",
	meta: "alt",
	cmd: "super",
	command: "super",
};

/**
 * Parse a case-insensitive key identifier into normalized dispatch parts.
 * The legacy `plus` base-key alias normalizes to `+`; the trailing `+` in
 * values such as `ctrl++` is the literal plus base.
 * Modifier aliases `option`/`meta` and `command`/`cmd` normalize to `alt` and `super`.
 */
export function parseKeyId(value: string): ParsedKeyId | undefined {
	if (hasControlChars(value) || value.length === 0) return undefined;

	const lowerCaseValue = value
		.trim()
		.toLowerCase()
		.replace(/\s*\+\s*/g, "+");
	const normalized = lowerCaseValue === "plus" ? "+" : lowerCaseValue.replace(/\+plus$/, "++");
	const baseKey = normalized.endsWith("+") ? "+" : normalized.split("+").pop();
	if (!baseKey || !BASE_KEYS.has(baseKey)) return undefined;

	const modifierSource = normalized.slice(0, normalized.length - baseKey.length);
	const modifierParts =
		modifierSource.length === 0
			? []
			: modifierSource
					.slice(0, -1)
					.split("+")
					.map(part => part.trim());
	const modifiers: KeyModifier[] = [];
	for (const part of modifierParts) {
		const modifier = Object.hasOwn(KEY_MODIFIER_ALIASES, part) ? KEY_MODIFIER_ALIASES[part] : undefined;
		if (!modifier || modifiers.includes(modifier)) return undefined;
		modifiers.push(modifier);
	}

	const canonicalBase = baseKey === "pageup" ? "pageUp" : baseKey === "pagedown" ? "pageDown" : baseKey;
	return {
		keyId: [...modifiers, canonicalBase].join("+") as KeyId,
		modifiers,
		baseKey: canonicalBase as BaseKey,
	};
}

/** Whether a value is a valid canonical key identifier. */
export function isKeyId(value: string): value is KeyId {
	return parseKeyId(value)?.keyId === value;
}

/**
 * Typed helper for constructing key identifiers with autocomplete.
 *
 * The runtime values are just the canonical key-name strings (so `Key.enter`
 * is literally `"enter"`); the value of `Key` over a bag of magic strings is
 * that each property is typed to the exact `KeyId` literal it produces and the
 * modifier methods return precisely-typed concatenations (e.g. `Key.ctrl("c")`
 * The canonical modifier helpers mirror the upstream `@mariozechner/pi-tui` `Key` export so plugins built against any scope alias (`@mariozechner`, `@earendil-works`, `@gajae-code`) keep working once the specifier shim remaps them to this package. The additional `option`/`command` helpers normalize macOS naming to the portable `alt`/`super` identifiers.
 */
export const Key = {
	escape: "escape",
	esc: "esc",
	enter: "enter",
	return: "return",
	tab: "tab",
	space: "space",
	backspace: "backspace",
	delete: "delete",
	insert: "insert",
	clear: "clear",
	home: "home",
	end: "end",
	pageUp: "pageUp",
	pageDown: "pageDown",
	up: "up",
	down: "down",
	left: "left",
	right: "right",
	f1: "f1",
	f2: "f2",
	f3: "f3",
	f4: "f4",
	f5: "f5",
	f6: "f6",
	f7: "f7",
	f8: "f8",
	f9: "f9",
	f10: "f10",
	f11: "f11",
	f12: "f12",
	backtick: "`",
	hyphen: "-",
	equals: "=",
	leftbracket: "[",
	rightbracket: "]",
	backslash: "\\",
	semicolon: ";",
	quote: "'",
	comma: ",",
	period: ".",
	slash: "/",
	exclamation: "!",
	at: "@",
	hash: "#",
	dollar: "$",
	percent: "%",
	caret: "^",
	ampersand: "&",
	asterisk: "*",
	leftparen: "(",
	rightparen: ")",
	underscore: "_",
	plus: "+",
	pipe: "|",
	tilde: "~",
	leftbrace: "{",
	rightbrace: "}",
	colon: ":",
	lessthan: "<",
	greaterthan: ">",
	question: "?",
	ctrl: <K extends BaseKey>(key: K) => `ctrl+${key}` as const,
	shift: <K extends BaseKey>(key: K) => `shift+${key}` as const,
	alt: <K extends BaseKey>(key: K) => `alt+${key}` as const,
	option: <K extends BaseKey>(key: K) => `alt+${key}` as const,
	super: <K extends BaseKey>(key: K) => `super+${key}` as const,
	cmd: <K extends BaseKey>(key: K) => `super+${key}` as const,
	command: <K extends BaseKey>(key: K) => `super+${key}` as const,
	ctrlShift: <K extends BaseKey>(key: K) => `ctrl+shift+${key}` as const,
	shiftCtrl: <K extends BaseKey>(key: K) => `shift+ctrl+${key}` as const,
	ctrlAlt: <K extends BaseKey>(key: K) => `ctrl+alt+${key}` as const,
	altCtrl: <K extends BaseKey>(key: K) => `alt+ctrl+${key}` as const,
	shiftAlt: <K extends BaseKey>(key: K) => `shift+alt+${key}` as const,
	altShift: <K extends BaseKey>(key: K) => `alt+shift+${key}` as const,
	ctrlSuper: <K extends BaseKey>(key: K) => `ctrl+super+${key}` as const,
	superCtrl: <K extends BaseKey>(key: K) => `super+ctrl+${key}` as const,
	shiftSuper: <K extends BaseKey>(key: K) => `shift+super+${key}` as const,
	superShift: <K extends BaseKey>(key: K) => `super+shift+${key}` as const,
	altSuper: <K extends BaseKey>(key: K) => `alt+super+${key}` as const,
	superAlt: <K extends BaseKey>(key: K) => `super+alt+${key}` as const,
	ctrlShiftAlt: <K extends BaseKey>(key: K) => `ctrl+shift+alt+${key}` as const,
	ctrlShiftSuper: <K extends BaseKey>(key: K) => `ctrl+shift+super+${key}` as const,
} as const;

// =============================================================================
// Kitty Protocol Parsing
// =============================================================================

interface ParsedKittySequence {
	codepoint: number;
	shiftedKey?: number; // Shifted version of the key (when shift is pressed)
	baseLayoutKey?: number; // Key in standard PC-101 layout (for non-Latin layouts)
	modifier: number;
	eventType?: KeyEventType;
}

// Regex for Kitty protocol event type detection
// Matches CSI sequences with :2 (repeat) or :3 (release) event type
// Format: \x1b[...;modifier:event_type<terminator> where terminator is u, ~, navigation, or function-key finals
const KITTY_RELEASE_PATTERN = /^\x1b\[[\d:;]*:3[u~ABCDEFHPQRS]$/;
const KITTY_REPEAT_PATTERN = /^\x1b\[[\d:;]*:2[u~ABCDEFHPQRS]$/;
const KITTY_CSI_U_PATTERN = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?(?:;([\d:]*))?u$/;
const KITTY_MOD_SHIFT = 1;
const KITTY_MOD_ALT = 2;
const KITTY_MOD_CTRL = 4;
const KITTY_MOD_SUPER = 8;
const KITTY_MOD_NUM_LOCK = 128;
const KITTY_LOCK_MASK = 64 + 128; // Caps Lock + Num Lock
const KOREAN_DUBEOLSIK_BASE_KEYS = new Map<number, BaseKey>(
	[
		["ㄱ", "r"],
		["ㄲ", "r"],
		["ㄴ", "s"],
		["ㄷ", "e"],
		["ㄸ", "e"],
		["ㄹ", "f"],
		["ㅁ", "a"],
		["ㅂ", "q"],
		["ㅃ", "q"],
		["ㅅ", "t"],
		["ㅆ", "t"],
		["ㅇ", "d"],
		["ㅈ", "w"],
		["ㅉ", "w"],
		["ㅊ", "c"],
		["ㅋ", "z"],
		["ㅌ", "x"],
		["ㅍ", "v"],
		["ㅎ", "g"],
		["ㅏ", "k"],
		["ㅐ", "o"],
		["ㅑ", "i"],
		["ㅒ", "o"],
		["ㅓ", "j"],
		["ㅔ", "p"],
		["ㅕ", "u"],
		["ㅖ", "p"],
		["ㅗ", "h"],
		["ㅛ", "y"],
		["ㅜ", "n"],
		["ㅠ", "b"],
		["ㅡ", "m"],
		["ㅣ", "l"],
	].map(([character, key]) => [character.codePointAt(0)!, key as BaseKey]),
);

// Leading CSI-u codepoint, read without the native parser so that the common
// case (any input that is not a mapped Hangul jamo) is rejected cheaply.
const CSI_U_CODEPOINT_PREFIX = /^\x1b\[(\d+)[:;u]/;

const SINGLE_BYTE_PARSE_KEY: ReadonlyArray<string | undefined> = Array.from({ length: 128 }, (_, code) => {
	if (code === 0x1b) return "escape";
	if (code === 0x09) return "tab";
	if (code === 0x0d || code === 0x0a) return "enter";
	if (code === 0x00) return "ctrl+space";
	if (code === 0x20) return "space";
	if (code === 0x7f || code === 0x08) return "backspace";
	if (code === 28) return "ctrl+\\";
	if (code === 29) return "ctrl+]";
	if (code === 30) return "ctrl+^";
	if (code === 31) return "ctrl+_";
	if (code >= 1 && code <= 26) return `ctrl+${String.fromCharCode(code + 96)}`;
	if (code >= 33 && code <= 126) return String.fromCharCode(code);
	return undefined;
});

const SINGLE_BYTE_CANONICAL_MATCH_KEY: ReadonlyArray<string | undefined> = Array.from({ length: 128 }, (_, code) => {
	if (code >= 0x41 && code <= 0x5a) return `shift+${String.fromCharCode(code + 32)}`;
	return SINGLE_BYTE_PARSE_KEY[code];
});

const CANONICAL_NAMED_BASE_KEYS = new Set<string>([
	"escape",
	"space",
	"tab",
	"enter",
	"backspace",
	"insert",
	"delete",
	"clear",
	"home",
	"end",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

const CANONICAL_KEY_ID_CACHE = new Map<string, string | null>();
const MAX_CANONICAL_KEY_ID_CACHE_SIZE = 512;

function formatWithModifiers(modifier: number, keyName: string): string {
	if (modifier === 0) return keyName;
	const hasAlt = (modifier & KITTY_MOD_ALT) !== 0;
	const hasShift = (modifier & KITTY_MOD_SHIFT) !== 0;
	let result = "";
	if (hasAlt && hasShift) {
		result = "alt+shift+";
	} else if (hasShift) {
		result = "shift+";
	}
	if ((modifier & KITTY_MOD_CTRL) !== 0) {
		result += "ctrl+";
	}
	if (hasAlt && !hasShift) {
		result += "alt+";
	}
	if ((modifier & KITTY_MOD_SUPER) !== 0) {
		result += "super+";
	}
	return result + keyName;
}

function normalizeCanonicalBaseKey(rawKey: string): string | undefined {
	if (rawKey.length === 1) {
		const code = rawKey.charCodeAt(0);
		if (code < 0x21 || code > 0x7e) return undefined;
		return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : rawKey;
	}
	if (rawKey === "pageUp" || rawKey === "pageDown" || CANONICAL_NAMED_BASE_KEYS.has(rawKey)) {
		return rawKey;
	}
	for (let i = 0; i < rawKey.length; i++) {
		if (rawKey.charCodeAt(i) > 0x7f) return undefined;
	}
	const lower = rawKey.toLowerCase();
	switch (lower) {
		case "plus":
			return "+";
		case "esc":
			return "escape";
		case "return":
			return "enter";
		case "pageup":
			return "pageUp";
		case "pagedown":
			return "pageDown";
		default:
			return CANONICAL_NAMED_BASE_KEYS.has(lower) ? lower : undefined;
	}
}

function computeCanonicalKeyId(keyId: string): string | undefined {
	const rawLen = keyId.length;
	if (rawLen === 0) return undefined;
	if (rawLen === 1) {
		const code = keyId.charCodeAt(0);
		if (code < 0x21 || code > 0x7e) return undefined;
		return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : keyId;
	}

	const firstCode = keyId.charCodeAt(0);
	const lastCode = keyId.charCodeAt(rawLen - 1);
	const s = firstCode > 0x20 && firstCode <= 0x7e && lastCode > 0x20 && lastCode <= 0x7e ? keyId : keyId.trim();
	const sLen = s.length;
	if (sLen === 0) return undefined;
	if (sLen === 1) {
		const code = s.charCodeAt(0);
		if (code < 0x21 || code > 0x7e) return undefined;
		return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : s;
	}

	const firstPlus = s.indexOf("+");
	if (firstPlus === -1) {
		return normalizeCanonicalBaseKey(s);
	}

	let end = sLen;
	let forcedKeyPlus = false;
	if (s.charCodeAt(end - 1) === 0x2b && s.charCodeAt(end - 2) === 0x2b) {
		end -= 2;
		if (end === 0 || s.charCodeAt(end - 1) === 0x2b) return undefined;
		forcedKeyPlus = true;
	}

	let modifier = 0;
	let key: string | undefined = forcedKeyPlus ? "+" : undefined;
	let pos = 0;
	while (pos <= end) {
		const nextPlus = pos === 0 ? firstPlus : s.indexOf("+", pos);
		const tokenEnd = nextPlus === -1 || nextPlus >= end ? end : nextPlus;
		let part: string;
		if (tokenEnd === pos) {
			return undefined;
		}
		const pFirst = s.charCodeAt(pos);
		const pLast = s.charCodeAt(tokenEnd - 1);
		part =
			pFirst > 0x20 && pFirst <= 0x7e && pLast > 0x20 && pLast <= 0x7e
				? s.slice(pos, tokenEnd)
				: s.slice(pos, tokenEnd).trim();
		if (part.length === 0) return undefined;

		if (part === "ctrl") {
			if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_CTRL) !== 0) return undefined;
			modifier |= KITTY_MOD_CTRL;
		} else if (part === "shift") {
			if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_SHIFT) !== 0) return undefined;
			modifier |= KITTY_MOD_SHIFT;
		} else if (part === "alt") {
			if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_ALT) !== 0) return undefined;
			modifier |= KITTY_MOD_ALT;
		} else if (part === "super") {
			if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_SUPER) !== 0) return undefined;
			modifier |= KITTY_MOD_SUPER;
		} else {
			const lower = part.toLowerCase();
			if (lower === "ctrl") {
				if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_CTRL) !== 0) return undefined;
				modifier |= KITTY_MOD_CTRL;
			} else if (lower === "shift") {
				if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_SHIFT) !== 0) return undefined;
				modifier |= KITTY_MOD_SHIFT;
			} else if (lower === "alt" || lower === "option" || lower === "meta") {
				if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_ALT) !== 0) return undefined;
				modifier |= KITTY_MOD_ALT;
			} else if (lower === "command" || lower === "cmd" || lower === "super") {
				if ((!forcedKeyPlus && key !== undefined) || (modifier & KITTY_MOD_SUPER) !== 0) return undefined;
				modifier |= KITTY_MOD_SUPER;
			} else {
				if (key !== undefined) return undefined;
				key = part;
			}
		}

		if (nextPlus === -1 || nextPlus >= end) break;
		pos = nextPlus + 1;
	}

	if (key === undefined) return undefined;
	const canonicalBase = normalizeCanonicalBaseKey(key);
	if (canonicalBase === undefined) return undefined;
	return formatWithModifiers(modifier, canonicalBase);
}

/**
 * Normalize a key identifier into the canonical `parseKey()` output format
 * (memoized for hot dispatch loops). Returns undefined for invalid key IDs.
 */
export function canonicalizeKeyId(keyId: string): string | undefined {
	const cached = CANONICAL_KEY_ID_CACHE.get(keyId);
	if (cached !== undefined) {
		return cached ?? undefined;
	}
	const computed = computeCanonicalKeyId(keyId);
	if (CANONICAL_KEY_ID_CACHE.size >= MAX_CANONICAL_KEY_ID_CACHE_SIZE) {
		CANONICAL_KEY_ID_CACHE.clear();
	}
	CANONICAL_KEY_ID_CACHE.set(keyId, computed ?? null);
	return computed;
}

let lastEscData: string | undefined;
let lastEscKittyActive = false;
let lastEscParsedChecked = false;
let lastEscParsedKey: string | undefined;
let lastEscDubeolsikChecked = false;
let lastEscDubeolsikKey: string | undefined;

function resetEscCacheIfNeeded(data: string): void {
	if (lastEscData !== data || lastEscKittyActive !== kittyProtocolActive) {
		lastEscData = data;
		lastEscKittyActive = kittyProtocolActive;
		lastEscParsedChecked = false;
		lastEscParsedKey = undefined;
		lastEscDubeolsikChecked = false;
		lastEscDubeolsikKey = undefined;
	}
}

function isEscapeEdgeCaseRequiringNativeMatch(data: string): boolean {
	// Unwrapped double-ESC (e.g. "\x1b\x1b" or "\x1b\x1ba") differs between parseKey and matchesKey.
	if (
		data.charCodeAt(1) === 0x1b &&
		(data.length < 3 || (data.charCodeAt(2) !== 0x5b && data.charCodeAt(2) !== 0x4f))
	) {
		return true;
	}
	// Kitty CSI-u with an explicit ;text third field can parse to text_codepoint while matching codepoint.
	if (data.length >= 7 && data.charCodeAt(1) === 0x5b && data.charCodeAt(data.length - 1) === 0x75) {
		const firstSemi = data.indexOf(";", 2);
		if (firstSemi !== -1 && data.indexOf(";", firstSemi + 1) !== -1) {
			return true;
		}
	}
	return false;
}

function resolveKoreanDubeolsikKittyKey(data: string): string | undefined {
	if (
		data.length < 4 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 1) !== 0x75
	) {
		return undefined;
	}
	const prefix = CSI_U_CODEPOINT_PREFIX.exec(data);
	const baseKey = prefix ? KOREAN_DUBEOLSIK_BASE_KEYS.get(Number(prefix[1])) : undefined;
	if (!baseKey) return undefined;

	const event = parseKittySequence(data);
	if (!event || event.eventType === 3 || event.baseLayoutKey !== undefined) return undefined;

	const effectiveMod = event.modifier & ~KITTY_LOCK_MASK;
	if ((effectiveMod & (KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER)) === 0) return undefined;
	if ((effectiveMod & ~(KITTY_MOD_SHIFT | KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER)) !== 0) {
		return undefined;
	}
	return formatWithModifiers(effectiveMod, baseKey);
}

function resolveCachedKoreanDubeolsikKittyKey(data: string): string | undefined {
	resetEscCacheIfNeeded(data);
	if (!lastEscDubeolsikChecked) {
		lastEscDubeolsikKey = resolveKoreanDubeolsikKittyKey(data);
		lastEscDubeolsikChecked = true;
	}
	return lastEscDubeolsikKey;
}

/**
 * Resolve a single non-ESC or cached ESC sequence to its primary and optional secondary
 * canonical key names without calling native `matchesKey` per binding.
 */
export function resolveKeyMatchCandidates(data: string): {
	primary: string | undefined;
	secondary: string | undefined;
	useFallback: boolean;
} {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if (code > 0x7f) return { primary: undefined, secondary: undefined, useFallback: false };
		if (code === 0x08) {
			return {
				primary: isWindowsTerminalSession() ? "ctrl+backspace" : "backspace",
				secondary: undefined,
				useFallback: false,
			};
		}
		return {
			primary: SINGLE_BYTE_CANONICAL_MATCH_KEY[code],
			secondary: code === 0x00 ? "ctrl+@" : code === 0x1f ? "ctrl+-" : undefined,
			useFallback: false,
		};
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return { primary: undefined, secondary: undefined, useFallback: false };
	}
	if (isEscapeEdgeCaseRequiringNativeMatch(data)) {
		return { primary: undefined, secondary: undefined, useFallback: true };
	}
	const parsed = parseKey(data);
	if (parsed !== undefined) {
		return {
			primary: parsed,
			secondary: !kittyProtocolActive && data === "\x1b\x1f" ? "ctrl+alt+-" : undefined,
			useFallback: false,
		};
	}
	return {
		primary: resolveCachedKoreanDubeolsikKittyKey(data),
		secondary: undefined,
		useFallback: false,
	};
}

function matchesKoreanDubeolsikKittySequence(data: string, keyId: KeyId): boolean {
	const resolved = resolveCachedKoreanDubeolsikKittyKey(data);
	if (resolved === undefined) return false;
	return canonicalizeKeyId(keyId) === resolved;
}
const MODIFY_OTHER_KEYS_PATTERN = /^\x1b\[27;(\d+);(\d+)~$/;
const KITTY_KEYPAD_OPERATOR_TEXT: Record<number, string> = {
	57410: "/",
	57411: "*",
	57412: "-",
	57413: "+",
	57415: "=",
};
const KITTY_NUMPAD_TEXT: Record<number, string> = {
	57399: "0",
	57400: "1",
	57401: "2",
	57402: "3",
	57403: "4",
	57404: "5",
	57405: "6",
	57406: "7",
	57407: "8",
	57408: "9",
	57409: ".",
};

/**
 * Check if the input is a key release event.
 * Only meaningful when Kitty keyboard protocol with flag 2 is active.
 * Returns false if Kitty protocol is not active.
 */
export function isKeyRelease(data: string): boolean {
	// Only detect release events when Kitty protocol is active
	if (
		!kittyProtocolActive ||
		data.length < 6 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 3) !== 0x3a ||
		data.charCodeAt(data.length - 2) !== 0x33
	) {
		return false;
	}

	// Match the full CSI sequence pattern for release events
	return KITTY_RELEASE_PATTERN.test(data);
}

/**
 * Check if the input is a key repeat event.
 * Only meaningful when Kitty keyboard protocol with flag 2 is active.
 * Returns false if Kitty protocol is not active.
 */
export function isKeyRepeat(data: string): boolean {
	// Only detect repeat events when Kitty protocol is active
	if (
		!kittyProtocolActive ||
		data.length < 6 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 3) !== 0x3a ||
		data.charCodeAt(data.length - 2) !== 0x32
	) {
		return false;
	}

	// Match the full CSI sequence pattern for repeat events
	return KITTY_REPEAT_PATTERN.test(data);
}

export function parseKittySequence(data: string): ParsedKittySequence | null {
	if (data.length < 4 || data.charCodeAt(0) !== 0x1b || data.charCodeAt(1) !== 0x5b) {
		return null;
	}
	const result = nativeKeys().parseKittySequence(data);
	if (!result) return null;
	return {
		codepoint: result.codepoint,
		shiftedKey: result.shiftedKey ?? undefined,
		baseLayoutKey: result.baseLayoutKey ?? undefined,
		modifier: result.modifier,
		eventType: result.eventType,
	};
}
function hasControlChars(data: string): boolean {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
	}
	for (let i = 0; i < len; i++) {
		const code = data.charCodeAt(i);
		if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

function isValidProtocolNumber(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isPrintableCodePoint(value: number): boolean {
	return (
		Number.isSafeInteger(value) &&
		value >= 32 &&
		value <= 0x10ffff &&
		value !== 0x7f &&
		!(value >= 0x80 && value <= 0x9f) &&
		!(value >= 0xd800 && value <= 0xdfff)
	);
}

function decodeKittyPrintable(data: string): string | undefined {
	if (
		data.length < 4 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 1) !== 0x75
	) {
		return undefined;
	}
	const match = KITTY_CSI_U_PATTERN.exec(data);
	if (!match) return undefined;

	const codepoint = Number.parseInt(match[1] ?? "", 10);
	if (!isValidProtocolNumber(codepoint)) return undefined;

	const eventTypeText = match[5];
	const eventType =
		eventTypeText === undefined || eventTypeText.length === 0 ? undefined : Number.parseInt(eventTypeText, 10);
	if (eventType !== undefined && eventType !== 1 && eventType !== 2) return undefined;

	const shiftedKey = match[2] && match[2].length > 0 ? Number.parseInt(match[2], 10) : undefined;
	const modValue = match[4] ? Number.parseInt(match[4], 10) : 1;
	if (!isValidProtocolNumber(modValue) || modValue < 1) return undefined;
	const modifier = modValue - 1;
	const effectiveMod = modifier & ~KITTY_LOCK_MASK;
	const supportedModifierMask = KITTY_MOD_SHIFT | KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER;

	if (effectiveMod & ~supportedModifierMask) return undefined;
	if (effectiveMod & (KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER)) return undefined;

	const textField = match[6];
	if (textField && textField.length > 0) {
		const codepoints = textField
			.split(":")
			.filter(Boolean)
			.map(value => Number.parseInt(value, 10))
			.filter(value => isPrintableCodePoint(value));
		if (codepoints.length > 0) {
			try {
				return String.fromCodePoint(...codepoints);
			} catch {
				return undefined;
			}
		}
		return undefined;
	}
	const keypadOperatorText = KITTY_KEYPAD_OPERATOR_TEXT[codepoint];
	if (keypadOperatorText) return keypadOperatorText;

	if (effectiveMod === 0 && modifier & KITTY_MOD_NUM_LOCK) {
		const numpadText = KITTY_NUMPAD_TEXT[codepoint];
		if (numpadText) return numpadText;
	}

	let effectiveCodepoint = codepoint;
	if (effectiveMod & KITTY_MOD_SHIFT && typeof shiftedKey === "number") {
		effectiveCodepoint = shiftedKey;
	}

	if (effectiveCodepoint >= 0xe000 && effectiveCodepoint <= 0xf8ff) {
		return undefined;
	}

	if (!isPrintableCodePoint(effectiveCodepoint)) return undefined;

	try {
		return String.fromCodePoint(effectiveCodepoint);
	} catch {
		return undefined;
	}
}

/**
 * Extract printable text from raw terminal input.
 *
 * Handles Kitty CSI-u text-producing keys so text-entry components can treat
 * keypad digits, keypad operators, and shifted symbols the same as direct character input.
 */
export function extractPrintableText(data: string): string | undefined {
	const len = data.length;
	if (len === 0) return undefined;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if ((code >= 0x20 && code <= 0x7e) || code > 0x9f) {
			return data;
		}
		return undefined;
	}
	if (data.charCodeAt(0) === 0x1b) {
		const printable = decodePrintableKey(data);
		if (printable !== undefined && !hasControlChars(printable)) return printable;
	}
	if (hasControlChars(data)) return undefined;
	return data;
}

interface ParsedModifyOtherKeysSequence {
	codepoint: number;
	modifier: number;
}

/**
 * Parse an xterm `modifyOtherKeys` format sequence: `CSI 27 ; modifiers ; keycode ~`.
 * Modifier values are 1-indexed in the wire format; we normalize to a 0-based bitmask.
 */
function parseModifyOtherKeysSequence(data: string): ParsedModifyOtherKeysSequence | null {
	if (
		data.length < 9 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(2) !== 0x32 ||
		data.charCodeAt(3) !== 0x37 ||
		data.charCodeAt(4) !== 0x3b ||
		data.charCodeAt(data.length - 1) !== 0x7e
	) {
		return null;
	}
	const match = MODIFY_OTHER_KEYS_PATTERN.exec(data);
	if (!match) return null;
	const modValue = Number.parseInt(match[1] ?? "", 10);
	const codepoint = Number.parseInt(match[2] ?? "", 10);
	if (!isValidProtocolNumber(modValue) || modValue < 1 || !isValidProtocolNumber(codepoint)) return null;
	return { codepoint, modifier: modValue - 1 };
}

/**
 * Decode an xterm modifyOtherKeys sequence into the printable character it represents.
 *
 * Only sequences with no modifiers or Shift alone produce text; Ctrl/Alt/Super combos
 * are treated as bindings, not text input.
 */
function decodeModifyOtherKeysPrintable(data: string): string | undefined {
	const parsed = parseModifyOtherKeysSequence(data);
	if (!parsed) return undefined;
	const modifier = parsed.modifier & ~KITTY_LOCK_MASK;
	if ((modifier & ~KITTY_MOD_SHIFT) !== 0) return undefined;
	if (!isPrintableCodePoint(parsed.codepoint)) return undefined;
	try {
		return String.fromCodePoint(parsed.codepoint);
	} catch {
		return undefined;
	}
}

/**
 * Decode terminal input into the printable character it represents.
 *
 * Tries Kitty CSI-u first, then falls back to xterm modifyOtherKeys. Returns
 * undefined for control sequences and modifier-only events.
 */
export function decodePrintableKey(data: string): string | undefined {
	if (data.length < 4 || data.charCodeAt(0) !== 0x1b) return undefined;
	return decodeKittyPrintable(data) ?? decodeModifyOtherKeysPrintable(data);
}

/**
 * Match input data against a key identifier string.
 *
 * Supported key identifiers:
 * - Single keys: "escape", "tab", "enter", "backspace", "delete", "home", "end", "space"
 * - Arrow keys: "up", "down", "left", "right"
 * - Ctrl combinations: "ctrl+c", "ctrl+z", etc.
 * - Shift combinations: "shift+tab", "shift+enter"
 * - Alt combinations: "alt+enter", "alt+backspace"
 * - Combined modifiers: "shift+ctrl+p", "ctrl+alt+x"
 *
 * Use the Key helper for autocomplete: Key.ctrl("c"), Key.escape, Key.ctrlShift("p")
 *
 * @param data - Raw input data from terminal
 * @param keyId - Key identifier (e.g., "ctrl+c", "escape", Key.ctrl("c"))
 */
export function matchesKey(data: string, keyId: KeyId): boolean {
	if (data === "\x08") {
		// Raw 0x08 is ambiguous and the native matcher resolves it as unmodified
		// backspace only, so on Windows Terminal -- where the byte means
		// ctrl+backspace -- every chord declaring ctrl+backspace silently never
		// fired. One helper owns that decision for both chords so the two cannot
		// drift apart.
		if (keyId === "ctrl+backspace") return matchesRawBackspace(data, RAW_BACKSPACE_CTRL_MODIFIER) === true;
		if (keyId === "backspace") return matchesRawBackspace(data, 0) === true;
		return canonicalizeKeyId(keyId) === "backspace";
	}
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if (code > 0x7f) return false;
		if (code >= 0x20 && code <= 0x7e) {
			const kLen = keyId.length;
			if (kLen === 0) return false;
			if (code === 0x20) {
				if (keyId === "space") return true;
				if (
					kLen === 5 &&
					(keyId.charCodeAt(0) | 0x20) === 0x73 &&
					(keyId.charCodeAt(1) | 0x20) === 0x70 &&
					(keyId.charCodeAt(2) | 0x20) === 0x61 &&
					(keyId.charCodeAt(3) | 0x20) === 0x63 &&
					(keyId.charCodeAt(4) | 0x20) === 0x65
				) {
					return true;
				}
				const first = keyId.charCodeAt(0);
				const last = keyId.charCodeAt(kLen - 1);
				if (first > 0x20 && first <= 0x7e && last > 0x20 && last <= 0x7e) return false;
				return canonicalizeKeyId(keyId) === "space";
			}
			if (code >= 0x41 && code <= 0x5a) {
				if (kLen < 7) return false;
				const lowerCode = code + 32;
				if (
					kLen === 7 &&
					(keyId.charCodeAt(6) | 0x20) === lowerCode &&
					keyId.charCodeAt(5) === 0x2b &&
					(keyId.charCodeAt(0) | 0x20) === 0x73 &&
					(keyId.charCodeAt(1) | 0x20) === 0x68 &&
					(keyId.charCodeAt(2) | 0x20) === 0x69 &&
					(keyId.charCodeAt(3) | 0x20) === 0x66 &&
					(keyId.charCodeAt(4) | 0x20) === 0x74
				) {
					return true;
				}
				const first = keyId.charCodeAt(0);
				const last = keyId.charCodeAt(kLen - 1);
				if (first > 0x20 && first <= 0x7e && last > 0x20 && last <= 0x7e) {
					if (kLen === 7 || (first | 0x20) !== 0x73 || (last | 0x20) !== lowerCode) return false;
				}
				return canonicalizeKeyId(keyId) === SINGLE_BYTE_CANONICAL_MATCH_KEY[code];
			}
			if (keyId === data) return true;
			if (kLen === 1) {
				return code >= 0x61 && code <= 0x7a && keyId.charCodeAt(0) === code - 32;
			}
			if (
				code === 0x2b &&
				kLen === 4 &&
				(keyId.charCodeAt(0) | 0x20) === 0x70 &&
				(keyId.charCodeAt(1) | 0x20) === 0x6c &&
				(keyId.charCodeAt(2) | 0x20) === 0x75 &&
				(keyId.charCodeAt(3) | 0x20) === 0x73
			) {
				return true;
			}
			const first = keyId.charCodeAt(0);
			const last = keyId.charCodeAt(kLen - 1);
			if (first > 0x20 && first <= 0x7e && last > 0x20 && last <= 0x7e) return false;
			return canonicalizeKeyId(keyId) === data;
		}
		const canonicalKeyId = canonicalizeKeyId(keyId);
		if (canonicalKeyId === undefined) return false;
		if (canonicalKeyId === SINGLE_BYTE_CANONICAL_MATCH_KEY[code]) return true;
		if (code === 0x00) return canonicalKeyId === "ctrl+@";
		if (code === 0x1f) return canonicalKeyId === "ctrl+-";
		return false;
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return false;
	}
	if (!isEscapeEdgeCaseRequiringNativeMatch(data)) {
		const canonicalKeyId = canonicalizeKeyId(keyId);
		if (canonicalKeyId === undefined) return false;
		const parsed = parseKey(data);
		if (parsed !== undefined) {
			if (canonicalKeyId === parsed) return true;
			if (!kittyProtocolActive && data === "\x1b\x1f" && canonicalKeyId === "ctrl+alt+-") return true;
			return false;
		}
		return resolveCachedKoreanDubeolsikKittyKey(data) === canonicalKeyId;
	}
	// Not gated on kittyProtocolActive: terminals can send CSI-u without the Kitty
	// protocol (iTerm2's "Report modifiers using CSI u"), the native matcher already
	// accepts Latin CSI-u in that mode, and a Hangul jamo codepoint is unambiguous.
	return nativeKeys().matchesKey(data, keyId, kittyProtocolActive) || matchesKoreanDubeolsikKittySequence(data, keyId);
}

/**
 * Whether `data` is a bare line feed: legacy Ctrl+J, or a terminal's Shift+Enter→LF
 * mapping. `matchesKey` reports it as "enter" so selectors confirm on it; text entry
 * treats it as a newline instead.
 */
export function isBareLineFeed(data: string): boolean {
	return data === "\n";
}

/**
 * Parse terminal input and return a normalized key identifier.
 *
 * Returns key names like "escape", "ctrl+c", "shift+tab", "alt+enter".
 * Returns undefined if the input is not a recognized key sequence.
 *
 * @param data - Raw input data from terminal
 */
export function parseKey(data: string): string | undefined {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		return code <= 0x7f ? SINGLE_BYTE_PARSE_KEY[code] : undefined;
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return undefined;
	}
	resetEscCacheIfNeeded(data);
	if (!lastEscParsedChecked) {
		lastEscParsedKey = nativeKeys().parseKey(data, kittyProtocolActive) ?? undefined;
		lastEscParsedChecked = true;
	}
	return lastEscParsedKey;
}
