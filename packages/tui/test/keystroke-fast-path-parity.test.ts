import { afterEach, describe, expect, it, vi } from "bun:test";
import * as natives from "@gajae-code/natives";
import type { AutocompleteItem, AutocompleteProvider } from "@gajae-code/tui/autocomplete";
import { Editor } from "@gajae-code/tui/components/editor";
import {
	type Keybinding,
	type KeybindingsConfig,
	KeybindingsManager,
	TUI_KEYBINDINGS,
} from "@gajae-code/tui/keybindings";
import {
	decodePrintableKey,
	extractPrintableText,
	isKeyRelease,
	isKeyRepeat,
	type KeyId,
	matchesKey,
	parseKey,
	parseKeyId,
	setKittyProtocolActive,
} from "@gajae-code/tui/keys";
import { isSgrMouseSequence, StdinBuffer } from "@gajae-code/tui/stdin-buffer";
import { parseSgrMouseEvent, TUI } from "@gajae-code/tui/tui";
import { defaultEditorTheme } from "./test-themes";
import { VirtualTerminal } from "./virtual-terminal";

const DUBEOLSIK_BASE_KEYS = new Map<number, string>([
	["ㄱ".codePointAt(0)!, "r"],
	["ㄲ".codePointAt(0)!, "r"],
	["ㄴ".codePointAt(0)!, "s"],
	["ㄷ".codePointAt(0)!, "e"],
	["ㄸ".codePointAt(0)!, "e"],
	["ㄹ".codePointAt(0)!, "f"],
	["ㅁ".codePointAt(0)!, "a"],
	["ㅂ".codePointAt(0)!, "q"],
	["ㅃ".codePointAt(0)!, "q"],
	["ㅅ".codePointAt(0)!, "t"],
	["ㅆ".codePointAt(0)!, "t"],
	["ㅇ".codePointAt(0)!, "d"],
	["ㅈ".codePointAt(0)!, "w"],
	["ㅉ".codePointAt(0)!, "w"],
	["ㅊ".codePointAt(0)!, "c"],
	["ㅋ".codePointAt(0)!, "z"],
	["ㅌ".codePointAt(0)!, "x"],
	["ㅍ".codePointAt(0)!, "v"],
	["ㅎ".codePointAt(0)!, "g"],
	["ㅏ".codePointAt(0)!, "k"],
	["ㅐ".codePointAt(0)!, "o"],
	["ㅑ".codePointAt(0)!, "i"],
	["ㅒ".codePointAt(0)!, "o"],
	["ㅓ".codePointAt(0)!, "j"],
	["ㅔ".codePointAt(0)!, "p"],
	["ㅕ".codePointAt(0)!, "u"],
	["ㅖ".codePointAt(0)!, "p"],
	["ㅗ".codePointAt(0)!, "h"],
	["ㅛ".codePointAt(0)!, "y"],
	["ㅜ".codePointAt(0)!, "n"],
	["ㅠ".codePointAt(0)!, "b"],
	["ㅡ".codePointAt(0)!, "m"],
	["ㅣ".codePointAt(0)!, "l"],
]);

function referenceIsWindowsTerminalSession(): boolean {
	return (
		Boolean(process.env.WT_SESSION) && !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY
	);
}

function referenceMatchesDubeolsik(data: string, keyId: KeyId): boolean {
	if (!data.endsWith("u")) return false;
	const prefix = /^\x1b\[(\d+)[:;u]/.exec(data);
	const baseKey = prefix ? DUBEOLSIK_BASE_KEYS.get(Number(prefix[1])) : undefined;
	if (!baseKey) return false;
	const expected = parseKeyId(keyId);
	if (
		!expected?.modifiers.some(modifier => modifier === "alt" || modifier === "ctrl" || modifier === "super") ||
		expected.baseKey !== baseKey
	) {
		return false;
	}
	const event = natives.parseKittySequence(data);
	if (!event || event.eventType === 3 || event.baseLayoutKey !== undefined) return false;
	let expectedModifier = 0;
	for (const modifier of expected.modifiers) {
		if (modifier === "shift") expectedModifier |= 1;
		else if (modifier === "alt") expectedModifier |= 2;
		else if (modifier === "ctrl") expectedModifier |= 4;
		else if (modifier === "super") expectedModifier |= 8;
	}
	return (event.modifier & ~(64 + 128)) === expectedModifier;
}

function referenceMatchesKey(data: string, keyId: KeyId, kittyActive: boolean): boolean {
	if (data === "\x08") {
		if (keyId === "ctrl+backspace") return referenceIsWindowsTerminalSession();
		if (keyId === "backspace") return !referenceIsWindowsTerminalSession();
	}
	return natives.matchesKey(data, keyId, kittyActive) || referenceMatchesDubeolsik(data, keyId);
}

const SHIFTED_SYMBOLS = new Set<string>([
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

function referenceKeybindingMatches(
	kb: KeybindingsManager,
	data: string,
	action: Keybinding,
	kittyActive: boolean,
): boolean {
	const keys = kb.getKeys(action);
	for (const key of keys) {
		if (referenceMatchesKey(data, key, kittyActive)) return true;
	}
	const parsed = natives.parseKey(data, kittyActive) ?? undefined;
	if (!parsed?.startsWith("shift+")) return false;
	const keyName = parsed.slice("shift+".length);
	if (!SHIFTED_SYMBOLS.has(keyName)) return false;
	return keys.includes(keyName as KeyId);
}

function buildInputCorpus(): string[] {
	const corpus: string[] = [
		"",
		"hello",
		"한",
		"가",
		"é",
		"😀",
		"👩🏽‍💻",
		"\x1b\x1b",
		"\x1b\x1ba",
		"\x1b\x1b\r",
		"\x1b\x1b[A",
		"\x1b\x1b[B",
		"\x1b\x1b[C",
		"\x1b\x1b[D",
		"\x1b\x1b[3~",
		"\x1b\x1b[Z",
		"\x1b\x1bOP",
		"\x1b\x1b[97;5u",
		"\x1b\x1b\x1b[A",
		"\x1b[A",
		"\x1b[B",
		"\x1b[C",
		"\x1b[D",
		"\x1b[E",
		"\x1b[F",
		"\x1b[H",
		"\x1b[Z",
		"\x1bOA",
		"\x1bOB",
		"\x1bOC",
		"\x1bOD",
		"\x1bOE",
		"\x1bOF",
		"\x1bOH",
		"\x1bOM",
		"\x1bOP",
		"\x1bOQ",
		"\x1bOR",
		"\x1bOS",
		"\x1bOa",
		"\x1b[a",
		"\x1b[1~",
		"\x1b[2~",
		"\x1b[3~",
		"\x1b[4~",
		"\x1b[5~",
		"\x1b[6~",
		"\x1b[7~",
		"\x1b[8~",
		"\x1b[11~",
		"\x1b[13~",
		"\x1b[15~",
		"\x1b[24~",
		"\x1b[2$",
		"\x1b[3^",
		"\x1b[1;1P",
		"\x1b[1;5C",
		"\x1b[1;3D",
		"\x1b[1;5Q",
		"\x1b[13;2~",
		"\x1b[13;3~",
		"\x1b[13;6~",
		"\x1b[13;7~",
		// Kitty CSI-u
		"\x1b[97;5u",
		"\x1b[97;1;229u",
		"\x1b[97;1;98u",
		"\x1b[97;1;u",
		"\x1b[97;17;229u",
		"\x1b[9;2u",
		"\x1b[13;2u",
		"\x1b[13;3u",
		"\x1b[13;6u",
		"\x1b[27u",
		"\x1b[27;5u",
		"\x1b[27;9u",
		"\x1b[32u",
		"\x1b[32;2u",
		"\x1b[127u",
		"\x1b[127;1:2u",
		"\x1b[127;1:3u",
		"\x1b[112;1:4u",
		"\x1b[1;1:3P",
		"\x1b[1;1:2P",
		"\x1b[15;1:4~",
		"\x1b[100;6u",
		"\x1b[100;7u",
		"\x1b[65;2u",
		"\x1b[65;5u",
		"\x1b[43;5u",
		"\x1b[45;5u",
		"\x1b[95;2u",
		"\x1b[33;2u",
		"\x1b[45:95;2u",
		"\x1b[97:65;2u",
		// Kitty base-layout & non-Latin
		"\x1b[108::97;5u",
		"\x1b[107::118;5u",
		"\x1b[47::91;5u",
		"\x1b[1089::99u",
		"\x1b[1089::99;5u",
		"\x1b[1089::57400;5u",
		// Keypad & NumLock
		"\x1b[57400u",
		"\x1b[57400;129u",
		"\x1b[57400;133u",
		"\x1b[57410u",
		"\x1b[57413u",
		"\x1b[57413;5u",
		"\x1b[57414;5u",
		// Unsupported modifiers & overflow
		"\x1b[99;17u",
		"\x1b[97;4294967297u",
		// modifyOtherKeys
		"\x1b[27;1;13~",
		"\x1b[27;1;32~",
		"\x1b[27;1;112~",
		"\x1b[27;2;65~",
		"\x1b[27;5;65~",
		"\x1b[27;5;97~",
		"\x1b[27;5;97",
		"\x1b[27;2;95~",
		"\x1b[27;6;13~",
		"\x1b[27;9;112~",
		"\x1b[27;129;112~",
		"\x1b[27;17;112~",
		"\x1b[27;4;78~",
		// Korean Dubeolsik CSI-u
		"\x1b[12621;5u",
		"\x1b[12621;9u",
		"\x1b[12621;3u",
		"\x1b[12621;7u",
		"\x1b[12621u",
		"\x1b[12621;5:3u",
		"\x1b[12626;2u",
		"\x1b[12593;5u",
		// SGR mouse / terminal reports
		"\x1b[<0;10;5M",
		"\x1b[6;20;10t",
		"\x1b[?1;2c",
	];
	// All 128 ASCII single-byte inputs and all 128 ESC + byte pairs
	for (let code = 0; code <= 127; code++) {
		const ch = String.fromCharCode(code);
		corpus.push(ch);
		corpus.push(`\x1b${ch}`);
	}
	return corpus;
}

const KEY_ID_CORPUS: string[] = [
	"a",
	"A",
	"b",
	"c",
	"d",
	"k",
	"l",
	"p",
	"v",
	"z",
	"1",
	"/",
	"+",
	"plus",
	"_",
	"!",
	"-",
	"@",
	"[",
	"]",
	"\\",
	"^",
	"space",
	"tab",
	"enter",
	"return",
	"escape",
	"esc",
	"ESC",
	"backspace",
	"Backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageUp",
	"pageup",
	"pageDown",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"F1",
	"f3",
	"f5",
	"f12",
	"ctrl+a",
	"ctrl+A",
	"ctrl+b",
	"ctrl+c",
	"Ctrl+C",
	"ctrl+d",
	"ctrl+h",
	"ctrl+i",
	"ctrl+j",
	"ctrl+k",
	"ctrl+l",
	"ctrl+m",
	"ctrl+v",
	"ctrl+x",
	"ctrl+[",
	"ctrl+\\",
	"ctrl+]",
	"ctrl+^",
	"ctrl+-",
	"ctrl+_",
	"ctrl+@",
	"ctrl++",
	"ctrl+plus",
	"ctrl+space",
	"ctrl+enter",
	"ctrl+backspace",
	"ctrl+end",
	"ctrl+left",
	"ctrl+right",
	"ctrl+escape",
	"shift+a",
	"shift+A",
	"shift+tab",
	"shift+enter",
	"shift+delete",
	"shift+space",
	"shift+_",
	"shift+-",
	"shift+!",
	"shift+/",
	"shift+ctrl+d",
	"ctrl+shift+d",
	"ctrl+shift+enter",
	"alt+a",
	"alt+b",
	"alt+f",
	"alt+i",
	"alt+p",
	"alt+q",
	"option+q",
	"meta+q",
	"alt+space",
	"alt+enter",
	"alt+tab",
	"alt+backspace",
	"alt+escape",
	"alt+left",
	"alt+right",
	"alt+up",
	"alt+down",
	"alt+delete",
	"alt+shift+b",
	"alt+shift+c",
	"alt+shift+f",
	"alt+shift+n",
	"ctrl+alt+a",
	"ctrl+alt+h",
	"ctrl+alt+i",
	"ctrl+alt+j",
	"ctrl+alt+m",
	"ctrl+alt+]",
	"ctrl+alt+-",
	"ctrl+alt+_",
	"ctrl+alt+@",
	"super+p",
	"command+p",
	"cmd+p",
	"super+v",
	"super+escape",
	"ctrl+ctrl+c",
	"foo+p",
	"__proto__+p",
	"constructor+p",
	"toString+p",
	"++",
	"ctrl+",
];

const originalWtSession = process.env.WT_SESSION;
const originalSshTty = process.env.SSH_TTY;

afterEach(() => {
	vi.restoreAllMocks();
	setKittyProtocolActive(false);
	if (originalWtSession === undefined) delete process.env.WT_SESSION;
	else process.env.WT_SESSION = originalWtSession;
	if (originalSshTty === undefined) delete process.env.SSH_TTY;
	else process.env.SSH_TTY = originalSshTty;
});

describe("keystroke fast-path parity", () => {
	it("matchesKey and parseKey achieve 100% parity with native Rust + Dubeolsik across the full corpus", () => {
		const corpus = buildInputCorpus();
		for (const kittyActive of [false, true]) {
			setKittyProtocolActive(kittyActive);
			for (const data of corpus) {
				const expectedParsed = natives.parseKey(data, kittyActive) ?? undefined;
				expect(parseKey(data), `parseKey(${JSON.stringify(data)}, kitty=${kittyActive})`).toBe(expectedParsed);
				for (const keyId of KEY_ID_CORPUS) {
					const expectedMatch = referenceMatchesKey(data, keyId as KeyId, kittyActive);
					expect(
						matchesKey(data, keyId as KeyId),
						`matchesKey(${JSON.stringify(data)}, ${JSON.stringify(keyId)}, kitty=${kittyActive})`,
					).toBe(expectedMatch);
				}
			}
		}
	});

	it("preserves raw 0x08 Windows Terminal vs non-WT parity", () => {
		delete process.env.SSH_CONNECTION;
		delete process.env.SSH_CLIENT;
		delete process.env.SSH_TTY;
		process.env.WT_SESSION = "1";
		expect(matchesKey("\x08", "ctrl+backspace")).toBe(true);
		expect(matchesKey("\x08", "backspace")).toBe(false);
		expect(matchesKey("\x08", "Backspace" as KeyId)).toBe(true);
		const kb = new KeybindingsManager(TUI_KEYBINDINGS);
		expect(kb.matches("\x08", "tui.editor.deleteWordBackward")).toBe(true);
		expect(kb.matches("\x08", "tui.editor.deleteCharBackward")).toBe(false);

		delete process.env.WT_SESSION;
		expect(matchesKey("\x08", "ctrl+backspace")).toBe(false);
		expect(matchesKey("\x08", "backspace")).toBe(true);
		expect(kb.matches("\x08", "tui.editor.deleteWordBackward")).toBe(false);
		expect(kb.matches("\x08", "tui.editor.deleteCharBackward")).toBe(true);
	});

	it("KeybindingsManager.matches achieves 100% parity across defaults, aliases, shifted symbols, and Kitty toggles", () => {
		const corpus = buildInputCorpus();
		const customConfig: KeybindingsConfig = {
			"tui.editor.undo": ["_", "ctrl+-", "ctrl+_"],
			"tui.input.tab": ["!", "plus" as KeyId, "option+b" as KeyId, "command+p" as KeyId],
			"tui.global.debug": ["ctrl+shift+d", "ESC" as KeyId, "Return" as KeyId],
			"tui.editor.pageUp": "PageUp" as KeyId,
			"tui.editor.pageDown": "pagedown" as KeyId,
		};
		const managers = [new KeybindingsManager(TUI_KEYBINDINGS), new KeybindingsManager(TUI_KEYBINDINGS, customConfig)];
		const actions = Object.keys(TUI_KEYBINDINGS) as Keybinding[];

		for (const kb of managers) {
			for (const kittyActive of [false, true]) {
				setKittyProtocolActive(kittyActive);
				for (const data of corpus) {
					for (const action of actions) {
						const expected = referenceKeybindingMatches(kb, data, action, kittyActive);
						expect(
							kb.matches(data, action),
							`kb.matches(${JSON.stringify(data)}, ${action}, kitty=${kittyActive})`,
						).toBe(expected);
					}
				}
			}
		}

		// Verify setUserBindings invalidates cached last-match state
		const dynamicKb = new KeybindingsManager(TUI_KEYBINDINGS);
		setKittyProtocolActive(true);
		expect(dynamicKb.matches("\x1b[D", "tui.editor.cursorLeft")).toBe(true);
		dynamicKb.setUserBindings({ "tui.editor.cursorLeft": "right" });
		expect(dynamicKb.matches("\x1b[D", "tui.editor.cursorLeft")).toBe(false);
		expect(dynamicKb.matches("\x1b[C", "tui.editor.cursorLeft")).toBe(true);

		// Verify Kitty toggle mid-stream invalidates single-entry cache on same data string
		const toggleKb = new KeybindingsManager({
			...TUI_KEYBINDINGS,
			"tui.editor.cursorWordLeft": { defaultKeys: "alt+left" },
		});
		setKittyProtocolActive(false);
		expect(toggleKb.matches("\x1bb", "tui.editor.cursorWordLeft")).toBe(true);
		setKittyProtocolActive(true);
		expect(toggleKb.matches("\x1bb", "tui.editor.cursorWordLeft")).toBe(false);
	});

	it("makes zero N-API FFI calls for printable/single-byte inputs and at most 1 call per ESC sequence", () => {
		const parseSpy = vi.spyOn(natives, "parseKey");
		const matchSpy = vi.spyOn(natives, "matchesKey");
		const kb = new KeybindingsManager(TUI_KEYBINDINGS);
		const actions = Object.keys(TUI_KEYBINDINGS) as Keybinding[];

		setKittyProtocolActive(true);

		// Printable ASCII, non-ASCII, and single-byte controls -> 0 FFI calls
		for (const seq of ["a", "A", " ", "!", "한", "hello", "\r", "\n", "\t", "\x03", "\x1f", "\x7f"]) {
			for (const action of actions) {
				kb.matches(seq, action);
			}
			matchesKey(seq, "ctrl+c");
			matchesKey(seq, "alt+enter");
			parseKey(seq);
		}
		expect(parseSpy).toHaveBeenCalledTimes(0);
		expect(matchSpy).toHaveBeenCalledTimes(0);

		// One ESC sequence checked across all 31 actions + 10 matchesKey checks -> 1 FFI call total!
		for (const action of actions) {
			kb.matches("\x1b[D", action);
		}
		matchesKey("\x1b[D", "ctrl+c");
		matchesKey("\x1b[D", "ctrl+a");
		matchesKey("\x1b[D", "alt+enter");
		expect(parseSpy).toHaveBeenCalledTimes(1);
		expect(matchSpy).toHaveBeenCalledTimes(0);
	});

	it("extractPrintableText, decodePrintableKey, isKeyRelease, isKeyRepeat, parseSgrMouseEvent, and StdinBuffer handle fast paths accurately", () => {
		setKittyProtocolActive(true);
		// Single ASCII printable
		for (let code = 0x20; code <= 0x7e; code++) {
			const ch = String.fromCharCode(code);
			expect(extractPrintableText(ch)).toBe(ch);
			expect(decodePrintableKey(ch)).toBeUndefined();
			expect(isKeyRelease(ch)).toBe(false);
			expect(isKeyRepeat(ch)).toBe(false);
			expect(isSgrMouseSequence(ch)).toBe(false);
			expect(parseSgrMouseEvent(ch)).toBeUndefined();
		}
		// Control bytes & C1 controls
		for (let code = 0; code < 0x20; code++) {
			expect(extractPrintableText(String.fromCharCode(code))).toBeUndefined();
		}
		expect(extractPrintableText("\x7f")).toBeUndefined();
		expect(extractPrintableText("\x80")).toBeUndefined();
		expect(extractPrintableText("\x9f")).toBeUndefined();
		expect(extractPrintableText("한")).toBe("한");
		expect(extractPrintableText("😀")).toBe("😀");
		expect(extractPrintableText("hello\x00world")).toBeUndefined();
		expect(extractPrintableText("\x1b[A")).toBeUndefined();
		expect(extractPrintableText("\x1b[57407;129u")).toBe("8");
		expect(extractPrintableText("\x1b[27;2;65~")).toBe("A");
		expect(isKeyRelease("\x1b[97;1:3u")).toBe(true);
		expect(isKeyRelease("\x1b[97;1:2u")).toBe(false);
		expect(isKeyRepeat("\x1b[97;1:2u")).toBe(true);
		expect(isKeyRepeat("\x1b[97;1:3u")).toBe(false);

		// StdinBuffer ASCII + Kitty suppression
		const stdin = new StdinBuffer({ timeout: 10 });
		const emitted: string[] = [];
		stdin.on("data", seq => emitted.push(seq));
		stdin.process("abc");
		stdin.process("\x1b[97u");
		stdin.process("a"); // duplicate raw char suppressed after unmodified Kitty printable
		expect(emitted).toEqual(["a", "b", "c", "\x1b[97u"]);
		stdin.destroy();
	});

	it("TUI #handleInput drops SGR mouse, cell size, and device reports while passing ordinary ASCII quickly", () => {
		setKittyProtocolActive(true);
		const term = new VirtualTerminal(80, 24);
		const tui = new TUI(term, false, { widthSettleMs: 0 });
		const received: string[] = [];
		tui.addChild({
			render: () => ["ok"],
			invalidate: () => {},
			handleInput: data => {
				received.push(data);
			},
		});
		tui.setFocus(tui.children[0]!);
		try {
			tui.start();
			term.sendInput("x");
			term.sendInput("\x1b[<0;10;5M"); // mouse event -> consumed
			term.sendInput("\x1b[<bad"); // malformed SGR -> consumed
			term.sendInput("\x1b[6;20;10t"); // cell size -> consumed
			term.sendInput("\x1b[?1;2c"); // DA1 -> consumed
			term.sendInput("\x1b[97;1:3u"); // key release -> filtered
			term.sendInput("y");
			expect(received).toEqual(["x", "y"]);
		} finally {
			tui.stop();
		}
	});

	it("Editor preserves NFC normalization, deep undo isolation, and layout cache parity across all key fields", async () => {
		// 1. ASCII vs combining / NFD Hangul NFC normalization
		const editor = new Editor(defaultEditorTheme);
		editor.focused = true;
		editor.handleInput("hello");
		editor.handleInput("\x1b[D");
		editor.handleInput("\x1b[D");
		editor.handleInput("X");
		expect(editor.getText()).toBe("helXlo");

		// Combining mark after ASCII when inserted before '\u0301'
		editor.setText("\u0301");
		editor.handleInput("\x1b[D");
		editor.handleInput("a");
		expect(editor.getText()).toBe("á");

		// Combining mark inserted after ASCII starter
		editor.setText("e");
		editor.handleInput("\u0301");
		expect(editor.getText()).toBe("é");

		// NFD Hangul insertion -> NFC
		editor.setText("");
		editor.handleInput("ᄒ");
		editor.handleInput("ᅪ");
		expect(editor.getText()).toBe("화");

		// 2. Undo isolation across 120 edits (shallow clone must not share lines array)
		editor.setText("start");
		for (let i = 0; i < 120; i++) {
			editor.handleInput(String.fromCharCode(97 + (i % 26)));
		}
		expect(editor.getText().length).toBe(125);
		for (let i = 0; i < 120; i++) {
			editor.handleInput("\x1f");
		}
		expect(editor.getText()).toBe("start");

		// 3. LayoutCache parity across every cached scalar option field (including autocompleteHint)
		class HintProvider implements AutocompleteProvider {
			items: AutocompleteItem[] = [
				{ value: "alpha", label: "alpha", hint: "-one" },
				{ value: "alpine", label: "alpine", hint: "-two" },
			];
			async getSuggestions() {
				return { items: this.items, prefix: "#a" };
			}
			applyCompletion(lines: string[], cursorLine: number, cursorCol: number) {
				return { lines, cursorLine, cursorCol };
			}
		}

		const cached = new Editor(defaultEditorTheme);
		cached.focused = true;
		cached.setText("hello world");
		cached.render(50);

		cached.setBorderVisible(false);
		expect(cached.render(50).join("\n")).not.toBe("");
		cached.setBorderVisible(true);
		cached.setBorderStyle("sharp");
		cached.setClosedBorderBox(true);
		cached.setInputPrefix("p> ");
		cached.setPlaceholder("ph");
		cached.setPromptGutter("g> ");
		cached.setUseTerminalCursor(true);
		cached.cursorOverride = "*";
		cached.cursorOverrideWidth = 1;
		cached.setAutocompleteProvider(new HintProvider());

		const fresh = new Editor(defaultEditorTheme);
		fresh.focused = true;
		fresh.setText("hello world");
		fresh.setBorderVisible(true);
		fresh.setBorderStyle("sharp");
		fresh.setClosedBorderBox(true);
		fresh.setInputPrefix("p> ");
		fresh.setPlaceholder("ph");
		fresh.setPromptGutter("g> ");
		fresh.setUseTerminalCursor(true);
		fresh.cursorOverride = "*";
		fresh.cursorOverrideWidth = 1;
		fresh.setAutocompleteProvider(new HintProvider());

		expect(cached.render(50)).toEqual(fresh.render(50));
		expect(cached.render(35)).toEqual(fresh.render(35));

		// Trigger autocomplete and ensure autocompleteHint transition invalidates layout cache
		const acCached = new Editor(defaultEditorTheme);
		acCached.focused = true;
		acCached.setAutocompleteProvider(new HintProvider());
		acCached.handleInput("#a");
		await Bun.sleep(125);
		const firstRender = acCached.render(60).join("\n");
		expect(firstRender).toContain("-one");
		acCached.handleInput("\x1b[B");
		const secondRender = acCached.render(60).join("\n");
		expect(secondRender).toContain("-two");
	});
});
