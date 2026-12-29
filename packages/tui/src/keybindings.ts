import {
	canonicalizeKeyId,
	isKittyProtocolActive,
	isWindowsTerminalSession,
	type KeyId,
	matchesKey,
	parseKey,
	resolveKeyMatchCandidates,
} from "./keys";

/**
 * Global keybinding registry.
 * Downstream packages can add keybindings via declaration merging.
 */
export interface Keybindings {
	// Editor navigation and editing
	"tui.editor.cursorUp": true;
	"tui.editor.cursorDown": true;
	"tui.editor.cursorLeft": true;
	"tui.editor.cursorRight": true;
	"tui.editor.cursorWordLeft": true;
	"tui.editor.cursorWordRight": true;
	"tui.editor.cursorLineStart": true;
	"tui.editor.cursorLineEnd": true;
	"tui.editor.jumpForward": true;
	"tui.editor.jumpBackward": true;
	"tui.editor.pageUp": true;
	"tui.editor.pageDown": true;
	"tui.editor.deleteCharBackward": true;
	"tui.editor.deleteCharForward": true;
	"tui.editor.deleteWordBackward": true;
	"tui.editor.deleteWordForward": true;
	"tui.editor.deleteToLineStart": true;
	"tui.editor.deleteToLineEnd": true;
	"tui.editor.yank": true;
	"tui.editor.yankPop": true;
	"tui.editor.undo": true;
	// Generic input actions
	"tui.input.newLine": true;
	"tui.input.submit": true;
	"tui.input.tab": true;
	// Generic selection actions
	"tui.select.up": true;
	"tui.select.down": true;
	"tui.select.pageUp": true;
	"tui.select.pageDown": true;
	"tui.select.confirm": true;
	"tui.select.cancel": true;
	// Global engine actions
	"tui.global.debug": true;
}

export type Keybinding = keyof Keybindings;

// Re-export KeyId from keys.ts
export type { KeyId };

export interface KeybindingDefinition {
	defaultKeys: KeyId | KeyId[];
	description?: string;
}

export type KeybindingDefinitions = Record<string, KeybindingDefinition>;
export type KeybindingsConfig = Record<string, KeyId | KeyId[] | undefined>;

export const TUI_KEYBINDINGS = {
	"tui.editor.cursorUp": { defaultKeys: "up", description: "Move cursor up" },
	"tui.editor.cursorDown": { defaultKeys: "down", description: "Move cursor down" },
	"tui.editor.cursorLeft": {
		defaultKeys: ["left", "ctrl+b"],
		description: "Move cursor left",
	},
	"tui.editor.cursorRight": {
		defaultKeys: ["right", "ctrl+f"],
		description: "Move cursor right",
	},
	"tui.editor.cursorWordLeft": {
		defaultKeys: ["alt+left", "ctrl+left", "alt+b"],
		description: "Move cursor word left",
	},
	"tui.editor.cursorWordRight": {
		defaultKeys: ["alt+right", "ctrl+right", "alt+f"],
		description: "Move cursor word right",
	},
	"tui.editor.cursorLineStart": {
		defaultKeys: ["home", "ctrl+a"],
		description: "Move to line start",
	},
	"tui.editor.cursorLineEnd": {
		defaultKeys: ["end", "ctrl+e"],
		description: "Move to line end",
	},
	"tui.editor.jumpForward": {
		defaultKeys: "ctrl+]",
		description: "Jump forward to character",
	},
	"tui.editor.jumpBackward": {
		defaultKeys: "ctrl+alt+]",
		description: "Jump backward to character",
	},
	"tui.editor.pageUp": { defaultKeys: "pageUp", description: "Page up" },
	"tui.editor.pageDown": { defaultKeys: "pageDown", description: "Page down" },
	"tui.editor.deleteCharBackward": {
		defaultKeys: "backspace",
		description: "Delete character backward",
	},
	"tui.editor.deleteCharForward": {
		defaultKeys: ["delete", "ctrl+d"],
		description: "Delete character forward",
	},
	"tui.editor.deleteWordBackward": {
		defaultKeys: ["ctrl+w", "alt+backspace", "ctrl+backspace"],
		description: "Delete word backward",
	},
	"tui.editor.deleteWordForward": {
		defaultKeys: ["alt+delete", "alt+d"],
		description: "Delete word forward",
	},
	"tui.editor.deleteToLineStart": {
		defaultKeys: "ctrl+u",
		description: "Delete to line start",
	},
	"tui.editor.deleteToLineEnd": {
		defaultKeys: "ctrl+k",
		description: "Delete to line end",
	},
	"tui.editor.yank": { defaultKeys: "ctrl+y", description: "Yank" },
	"tui.editor.yankPop": { defaultKeys: "alt+y", description: "Yank pop" },
	"tui.editor.undo": { defaultKeys: ["ctrl+-", "ctrl+_"], description: "Undo" },
	"tui.input.newLine": { defaultKeys: "shift+enter", description: "Insert newline" },
	"tui.input.submit": { defaultKeys: "enter", description: "Submit input" },
	"tui.input.tab": { defaultKeys: "tab", description: "Tab / autocomplete" },
	"tui.select.up": { defaultKeys: "up", description: "Move selection up" },
	"tui.select.down": { defaultKeys: "down", description: "Move selection down" },
	"tui.select.pageUp": { defaultKeys: "pageUp", description: "Selection page up" },
	"tui.select.pageDown": {
		defaultKeys: "pageDown",
		description: "Selection page down",
	},
	"tui.select.confirm": { defaultKeys: "enter", description: "Confirm selection" },
	"tui.select.cancel": {
		defaultKeys: ["escape", "ctrl+c"],
		description: "Cancel selection",
	},
	"tui.global.debug": {
		defaultKeys: "shift+ctrl+d",
		description: "Toggle debug overlay",
	},
} as const satisfies KeybindingDefinitions;

export interface KeybindingConflict {
	key: KeyId;
	keybindings: string[];
}

const SHIFTED_SYMBOL_KEYS = new Set<string>([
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
	"{",
	"}",
	"|",
	":",
	"<",
	">",
	"?",
	"~",
]);

const normalizeKeyId = (key: KeyId): KeyId => {
	const normalized = key.toLowerCase();
	if (normalized.endsWith("pageup")) {
		return `${normalized.slice(0, -6)}pageUp` as KeyId;
	}
	if (normalized.endsWith("pagedown")) {
		return `${normalized.slice(0, -8)}pageDown` as KeyId;
	}
	return normalized as KeyId;
};

function normalizeKeys(keys: KeyId | KeyId[] | undefined): KeyId[] {
	if (keys === undefined) return [];
	const keyList = Array.isArray(keys) ? keys : [keys];
	const seen = new Set<KeyId>();
	const result: KeyId[] = [];
	for (const key of keyList) {
		const normalized = normalizeKeyId(key);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
}

function cloneKeybindingsConfig(config: KeybindingsConfig): KeybindingsConfig {
	const clone: KeybindingsConfig = {};
	for (const [keybinding, keys] of Object.entries(config)) {
		clone[keybinding] = Array.isArray(keys) ? [...keys] : keys;
	}
	return clone;
}

const SHIFTED_ASCII_LETTERS: ReadonlyArray<string> = Array.from(
	{ length: 26 },
	(_, index) => `shift+${String.fromCharCode(97 + index)}`,
);

export class KeybindingsManager {
	#definitions: KeybindingDefinitions;
	#userBindings: KeybindingsConfig;
	#keysById = new Map<Keybinding, KeyId[]>();
	#conflicts: KeybindingConflict[] = [];
	#bindingsByCanonicalKey = new Map<string, Set<Keybinding>>();
	#bindingsByShiftedSymbol = new Map<string, Set<Keybinding>>();
	#printableAsciiBound = new Uint8Array(128);
	#lastMatchData: string | undefined;
	#lastMatchKittyActive = false;
	#lastMatchUseFallback = false;
	#lastPrimaryMatches: Set<Keybinding> | undefined;
	#lastSecondaryMatches: Set<Keybinding> | undefined;

	constructor(definitions: KeybindingDefinitions, userBindings: KeybindingsConfig = {}) {
		this.#definitions = definitions;
		this.#userBindings = cloneKeybindingsConfig(userBindings);
		this.#rebuild();
	}

	#rebuild(): void {
		this.#keysById.clear();
		this.#conflicts = [];
		this.#bindingsByCanonicalKey.clear();
		this.#bindingsByShiftedSymbol.clear();
		this.#printableAsciiBound.fill(0);
		this.#lastMatchData = undefined;
		this.#lastMatchUseFallback = false;
		this.#lastPrimaryMatches = undefined;
		this.#lastSecondaryMatches = undefined;

		const userClaims = new Map<KeyId, Set<Keybinding>>();
		for (const [keybinding, keys] of Object.entries(this.#userBindings)) {
			if (!(keybinding in this.#definitions)) continue;
			for (const key of normalizeKeys(keys)) {
				const claimants = userClaims.get(key) ?? new Set<Keybinding>();
				claimants.add(keybinding as Keybinding);
				userClaims.set(key, claimants);
			}
		}

		for (const [key, keybindings] of userClaims) {
			if (keybindings.size > 1) {
				this.#conflicts.push({ key, keybindings: [...keybindings] });
			}
		}

		for (const [id, definition] of Object.entries(this.#definitions)) {
			const bindingId = id as Keybinding;
			const userKeys = this.#userBindings[id];
			const keys = userKeys === undefined ? normalizeKeys(definition.defaultKeys) : normalizeKeys(userKeys);
			this.#keysById.set(bindingId, keys);

			for (const key of keys) {
				const canonical = canonicalizeKeyId(key);
				if (canonical !== undefined) {
					let set = this.#bindingsByCanonicalKey.get(canonical);
					if (!set) {
						set = new Set<Keybinding>();
						this.#bindingsByCanonicalKey.set(canonical, set);
					}
					set.add(bindingId);
					if (canonical === "space") {
						this.#printableAsciiBound[0x20] = 1;
					} else if (canonical.length === 1) {
						const code = canonical.charCodeAt(0);
						if (code >= 0x21 && code <= 0x7e) {
							this.#printableAsciiBound[code] = 1;
						}
					} else if (canonical.length === 7 && canonical.startsWith("shift+")) {
						const code = canonical.charCodeAt(6);
						if (code >= 0x61 && code <= 0x7a) {
							this.#printableAsciiBound[code - 32] = 1;
						}
					}
				}
				if (SHIFTED_SYMBOL_KEYS.has(key)) {
					let shiftedSet = this.#bindingsByShiftedSymbol.get(key);
					if (!shiftedSet) {
						shiftedSet = new Set<Keybinding>();
						this.#bindingsByShiftedSymbol.set(key, shiftedSet);
					}
					shiftedSet.add(bindingId);
				}
			}
		}
	}

	#resolveEscapeMatchCache(data: string): void {
		const kittyActive = isKittyProtocolActive();
		if (this.#lastMatchData === data && this.#lastMatchKittyActive === kittyActive) {
			return;
		}
		this.#lastMatchData = data;
		this.#lastMatchKittyActive = kittyActive;
		const resolved = resolveKeyMatchCandidates(data);
		this.#lastMatchUseFallback = resolved.useFallback;
		if (resolved.useFallback) {
			this.#lastPrimaryMatches = undefined;
			this.#lastSecondaryMatches = undefined;
		} else {
			this.#lastPrimaryMatches =
				resolved.primary !== undefined ? this.#bindingsByCanonicalKey.get(resolved.primary) : undefined;
			if (resolved.primary?.startsWith("shift+")) {
				const keyName = resolved.primary.slice("shift+".length);
				this.#lastSecondaryMatches = SHIFTED_SYMBOL_KEYS.has(keyName)
					? this.#bindingsByShiftedSymbol.get(keyName)
					: undefined;
			} else if (resolved.secondary !== undefined) {
				this.#lastSecondaryMatches = this.#bindingsByCanonicalKey.get(resolved.secondary);
			} else {
				this.#lastSecondaryMatches = undefined;
			}
		}
	}

	#matchesFallback(data: string, keybinding: Keybinding): boolean {
		const keys = this.#keysById.get(keybinding) ?? [];
		for (const key of keys) {
			if (matchesKey(data, key)) return true;
		}

		// Handle shifted symbol keys (e.g., shift+- produces _ on US layout)
		const parsed = parseKey(data);
		if (!parsed?.startsWith("shift+")) return false;
		const keyName = parsed.slice("shift+".length);
		if (!SHIFTED_SYMBOL_KEYS.has(keyName)) return false;
		return keys.includes(keyName as KeyId);
	}

	/**
	 * Returns true if `data` matches at least one registered keybinding.
	 * Single-byte printable ASCII characters are checked in O(1) via a precomputed table.
	 */
	hasAnyMatch(data: string): boolean {
		const len = data.length;
		if (len === 1) {
			const code = data.charCodeAt(0);
			if (code >= 0x20 && code <= 0x7e) {
				return this.#printableAsciiBound[code] !== 0;
			}
			if (code > 0x7f) return false;
			if (code === 0x08) {
				const resolved = isWindowsTerminalSession() ? "ctrl+backspace" : "backspace";
				return this.#bindingsByCanonicalKey.has(resolved);
			}
			const resolved = resolveKeyMatchCandidates(data);
			return (
				(resolved.primary !== undefined && this.#bindingsByCanonicalKey.has(resolved.primary)) ||
				(resolved.secondary !== undefined && this.#bindingsByCanonicalKey.has(resolved.secondary))
			);
		}
		if (len === 0 || data.charCodeAt(0) !== 0x1b) {
			return false;
		}
		this.#resolveEscapeMatchCache(data);
		if (this.#lastMatchUseFallback) {
			for (const keybinding of this.#keysById.keys()) {
				if (this.#matchesFallback(data, keybinding)) return true;
			}
			return false;
		}
		return this.#lastPrimaryMatches !== undefined || this.#lastSecondaryMatches !== undefined;
	}

	matches(data: string, keybinding: Keybinding): boolean {
		const len = data.length;
		if (len === 1) {
			const code = data.charCodeAt(0);
			if (code >= 0x20 && code <= 0x7e) {
				if (this.#printableAsciiBound[code] === 0) return false;
				const canonical =
					code === 0x20 ? "space" : code >= 0x41 && code <= 0x5a ? SHIFTED_ASCII_LETTERS[code - 0x41]! : data;
				return this.#bindingsByCanonicalKey.get(canonical)?.has(keybinding) === true;
			}
			if (code > 0x7f) return false;
			if (code === 0x08) {
				const resolved = isWindowsTerminalSession() ? "ctrl+backspace" : "backspace";
				return this.#bindingsByCanonicalKey.get(resolved)?.has(keybinding) === true;
			}
			const resolved = resolveKeyMatchCandidates(data);
			if (resolved.primary !== undefined && this.#bindingsByCanonicalKey.get(resolved.primary)?.has(keybinding)) {
				return true;
			}
			return (
				resolved.secondary !== undefined &&
				this.#bindingsByCanonicalKey.get(resolved.secondary)?.has(keybinding) === true
			);
		}
		if (len === 0 || data.charCodeAt(0) !== 0x1b) {
			return false;
		}

		this.#resolveEscapeMatchCache(data);
		if (this.#lastMatchUseFallback) {
			return this.#matchesFallback(data, keybinding);
		}

		return this.#lastPrimaryMatches?.has(keybinding) === true || this.#lastSecondaryMatches?.has(keybinding) === true;
	}

	getKeys(keybinding: Keybinding): KeyId[] {
		return [...(this.#keysById.get(keybinding) ?? [])];
	}

	getDefinition(keybinding: Keybinding): KeybindingDefinition {
		return this.#definitions[keybinding];
	}

	getConflicts(): KeybindingConflict[] {
		return this.#conflicts.map(conflict => ({ ...conflict, keybindings: [...conflict.keybindings] }));
	}

	setUserBindings(userBindings: KeybindingsConfig): void {
		this.#userBindings = cloneKeybindingsConfig(userBindings);
		this.#rebuild();
	}

	getUserBindings(): KeybindingsConfig {
		return cloneKeybindingsConfig(this.#userBindings);
	}

	getResolvedBindings(): KeybindingsConfig {
		const resolved: KeybindingsConfig = {};
		for (const id of Object.keys(this.#definitions)) {
			const keys = this.#keysById.get(id as Keybinding) ?? [];
			resolved[id] = keys.length === 1 ? keys[0]! : [...keys];
		}
		return resolved;
	}
}

/**
 * Detect default-key collisions across the registry: keys whose default
 * binding is claimed by more than one action. Cross-context collisions are
 * often intentional (the dispatch context disambiguates them), so this is a
 * diagnostics aid for auditing the surface, not an error by itself.
 */
export function detectDefaultKeyCollisions(definitions: KeybindingDefinitions): KeybindingConflict[] {
	const claims = new Map<KeyId, Set<Keybinding>>();
	for (const [id, definition] of Object.entries(definitions)) {
		for (const key of normalizeKeys(definition.defaultKeys)) {
			const claimants = claims.get(key) ?? new Set<Keybinding>();
			claimants.add(id as Keybinding);
			claims.set(key, claimants);
		}
	}
	const collisions: KeybindingConflict[] = [];
	for (const [key, keybindings] of claims) {
		if (keybindings.size > 1) {
			collisions.push({ key, keybindings: [...keybindings] });
		}
	}
	return collisions;
}

let globalKeybindings: KeybindingsManager | null = null;

export function setKeybindings(keybindings: KeybindingsManager): void {
	globalKeybindings = keybindings;
}

export function getKeybindings(): KeybindingsManager {
	if (!globalKeybindings) {
		globalKeybindings = new KeybindingsManager(TUI_KEYBINDINGS);
	}
	return globalKeybindings;
}
