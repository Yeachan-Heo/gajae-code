import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { EditorTheme, SelectListTheme, SymbolTheme, TUI } from "@gajae-code/tui";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { CustomEditor } from "../../../src/modes/components/custom-editor";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { initTheme } from "../../../src/modes/theme/theme";

const identity = (text: string) => text;

const symbols: SymbolTheme = {
	cursor: ">",
	inputCursor: "|",
	boxRound: {
		topLeft: "+",
		topRight: "+",
		bottomLeft: "+",
		bottomRight: "+",
		horizontal: "-",
		vertical: "|",
	},
	boxSharp: {
		topLeft: "+",
		topRight: "+",
		bottomLeft: "+",
		bottomRight: "+",
		horizontal: "-",
		vertical: "|",
		teeDown: "+",
		teeUp: "+",
		teeLeft: "+",
		teeRight: "+",
		cross: "+",
	},
	table: {
		topLeft: "+",
		topRight: "+",
		bottomLeft: "+",
		bottomRight: "+",
		horizontal: "-",
		vertical: "|",
		teeDown: "+",
		teeUp: "+",
		teeLeft: "+",
		teeRight: "+",
		cross: "+",
	},
	quoteBorder: "│",
	hrChar: "-",
	spinnerFrames: ["-", "\\", "|", "/"],
};

const selectList: SelectListTheme = {
	selectedPrefix: identity,
	selectedText: identity,
	description: identity,
	scrollInfo: identity,
	noMatch: identity,
	symbols,
};

const editorTheme: EditorTheme = {
	borderColor: identity,
	selectList,
	symbols,
};

const uiStub = { requestRender() {}, terminal: { columns: 80 } } as unknown as TUI;

describe("CustomEditor indexed key-dispatch parity", () => {
	it("dispatches space and shift+a action bindings without inserting text, while leaving unbound keys alone", () => {
		const editor = new CustomEditor(editorTheme);
		let paletteCount = 0;
		let expandCount = 0;
		editor.onOpenCommandPalette = () => {
			paletteCount += 1;
		};
		editor.onExpandTools = () => {
			expandCount += 1;
		};
		editor.setActionKeys("app.commandPalette.open", ["space"]);
		editor.setActionKeys("app.tools.expand", ["shift+a"]);

		editor.handleInput("a");
		editor.handleInput(" ");
		editor.handleInput("A");
		editor.handleInput("B");

		expect(paletteCount).toBe(1);
		expect(expandCount).toBe(1);
		expect(editor.getText()).toBe("aB");
		expect(editor.hasActionKey("space")).toBe(true);
		expect(editor.hasActionKey("shift+a")).toBe(true);
		editor.dispose();
	});

	it("handles empty-editor ? hotkey trigger, non-empty ? insertion, and action/custom precedence", () => {
		const editor = new CustomEditor(editorTheme);
		let hotkeysCount = 0;
		let customQuestionCount = 0;
		let expandCount = 0;
		editor.onShowHotkeys = () => {
			hotkeysCount += 1;
		};
		editor.onExpandTools = () => {
			expandCount += 1;
		};

		// Empty editor + unbound ?: triggers onShowHotkeys and does not insert "?"
		editor.handleInput("?");
		expect(hotkeysCount).toBe(1);
		expect(editor.getText()).toBe("");

		// Non-empty editor + unbound ?: inserts "?" without triggering onShowHotkeys
		editor.handleInput("h");
		editor.handleInput("?");
		expect(hotkeysCount).toBe(1);
		expect(editor.getText()).toBe("h?");

		// Custom key handler on "?": empty editor still lets onShowHotkeys run first; non-empty runs custom handler
		editor.setCustomKeyHandler("?", () => {
			customQuestionCount += 1;
			return true;
		});
		editor.setText("");
		editor.handleInput("?");
		expect(hotkeysCount).toBe(2);
		expect(customQuestionCount).toBe(0);

		editor.setText("x");
		editor.handleInput("?");
		expect(hotkeysCount).toBe(2);
		expect(customQuestionCount).toBe(1);
		expect(editor.getText()).toBe("x");

		// Built-in action remapped to "?" takes precedence over onShowHotkeys even on empty editor
		editor.setActionKeys("app.tools.expand", ["?"]);
		editor.setText("");
		editor.handleInput("?");
		expect(expandCount).toBe(1);
		expect(hotkeysCount).toBe(2);
		editor.dispose();
	});

	it("supports custom key handlers returning true/false, removal, clear, and remapped ESC/ctrl action keys", () => {
		const editor = new CustomEditor(editorTheme);
		const events: string[] = [];

		editor.setCustomKeyHandler("k", () => {
			events.push("k");
			return true;
		});
		editor.setCustomKeyHandler("m", () => {
			events.push("m-passthrough");
			return false;
		});
		editor.setCustomKeyHandler("alt+x", () => {
			events.push("alt+x");
			return true;
		});

		editor.handleInput("k");
		editor.handleInput("m");
		editor.handleInput("\x1bx"); // alt+x
		expect(events).toEqual(["k", "m-passthrough", "alt+x"]);
		expect(editor.getText()).toBe("m");

		// Removing a custom handler restores normal printable insertion
		editor.removeCustomKeyHandler("k");
		editor.handleInput("k");
		expect(editor.getText()).toBe("mk");

		// Clearing all custom handlers stops remaining ones
		editor.clearCustomKeyHandlers();
		editor.handleInput("\x1bx");
		expect(events).toEqual(["k", "m-passthrough", "alt+x"]);

		// Remapping a built-in action away from its default key stops old default and activates new key
		let expandCalls = 0;
		editor.onExpandTools = () => {
			expandCalls += 1;
		};
		editor.setActionKeys("app.tools.expand", ["alt+e"]);
		expect(editor.hasActionKey("ctrl+o")).toBe(false);
		expect(editor.hasActionKey("alt+e")).toBe(true);

		editor.handleInput("\x0f"); // default ctrl+o is no longer bound
		expect(expandCalls).toBe(0);

		editor.handleInput("\x1be"); // remapped alt+e dispatches onExpandTools
		expect(expandCalls).toBe(1);
		editor.dispose();
	});
});

describe("ToolExecutionComponent independent #args and #result hash budgets", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		await initTheme(false);
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("detects streaming #result updates even when #args exceeds the 10,000-node array budget", () => {
		const oversizedArgs = {
			items: Array.from({ length: 10_050 }, (_, index) => index),
		};
		const component = new ToolExecutionComponent("remote_tool", oversizedArgs, {}, undefined, uiStub, process.cwd());
		try {
			expect(component.consumeVisibleTranscriptChange()).toBe(false);

			// First partial result update
			component.updateResult({ content: [{ type: "text", text: "stream chunk 1" }] }, true);
			expect(component.consumeVisibleTranscriptChange()).toBe(true);

			// Second partial result update: only #result text changes; must NOT be starved by #args budget
			component.updateResult({ content: [{ type: "text", text: "stream chunk 2" }] }, true);
			expect(component.consumeVisibleTranscriptChange()).toBe(true);

			// Identical partial result does not spuriously mark a visible mutation
			component.updateResult({ content: [{ type: "text", text: "stream chunk 2" }] }, true);
			expect(component.consumeVisibleTranscriptChange()).toBe(false);

			// Final completion update
			component.updateResult({ content: [{ type: "text", text: "final output" }] }, false);
			expect(component.consumeVisibleTranscriptChange()).toBe(true);
		} finally {
			component.dispose();
		}
	});

	it("detects streaming #result updates even when #args exceeds 10,000 object keys", () => {
		const oversizedRecord: Record<string, number> = {};
		for (let i = 0; i < 10_050; i++) {
			oversizedRecord[`k${i}`] = i;
		}
		const component = new ToolExecutionComponent(
			"remote_tool",
			oversizedRecord,
			{},
			undefined,
			uiStub,
			process.cwd(),
		);
		try {
			component.updateResult({ content: [{ type: "text", text: "step A" }] }, true);
			expect(component.consumeVisibleTranscriptChange()).toBe(true);

			component.updateResult({ content: [{ type: "text", text: "step B" }] }, true);
			expect(component.consumeVisibleTranscriptChange()).toBe(true);
		} finally {
			component.dispose();
		}
	});
});
