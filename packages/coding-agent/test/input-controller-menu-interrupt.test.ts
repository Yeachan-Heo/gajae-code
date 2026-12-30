import { afterAll, afterEach, beforeAll, describe, expect, type Mock, test, vi } from "bun:test";
import { Effort, getBundledModel } from "@gajae-code/ai";
import { KeybindingsManager } from "@gajae-code/coding-agent/config/keybindings";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { CommandPaletteComponent } from "@gajae-code/coding-agent/modes/components/command-palette";
import { CustomEditor } from "@gajae-code/coding-agent/modes/components/custom-editor";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InputController } from "@gajae-code/coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@gajae-code/coding-agent/modes/controllers/selector-controller";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import {
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	type Component,
	Container,
	type KeyId,
	matchesKey,
	setKeybindings,
	setKittyProtocolActive,
	Text,
	TUI,
} from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { defaultEditorTheme } from "../../tui/test/test-themes";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ThemeSelectorComponent } from "../src/modes/components/theme-selector";
import { MCPCommandController } from "../src/modes/controllers/runtime-mcp-command-controller";
import { PromptActionAutocompleteProvider } from "../src/modes/prompt-action-autocomplete";
import * as smitheryAuth from "../src/runtime-mcp/smithery-auth";
import * as openUtils from "../src/utils/open";
import { createMainRootStub } from "./helpers/main-root-stub";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false);
});
afterAll(() => {
	resetSettingsForTest();
});
afterEach(() => {
	setKeybindings(KeybindingsManager.inMemory());
	vi.restoreAllMocks();
});

type Harness = {
	terminal: VirtualTerminal;
	ui: TUI;
	editor: CustomEditor;
	ctx: InteractiveModeContext;
	session: {
		isCompacting: boolean;
		isGeneratingHandoff: boolean;
		isRetrying: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		isEvalRunning: boolean;
		drainableQueuedMessageCount: number;
		hasQueuedSteering: boolean;
		clearQueue: Mock<() => { steering: unknown[]; followUp: unknown[] }>;
		abortCompaction: Mock<() => void>;
		abortHandoff: Mock<() => void>;
		retryNow: Mock<() => void>;
		abortRetry: Mock<() => void>;
		abort: Mock<() => Promise<void>>;
		abortBash: Mock<() => void>;
		abortEval: Mock<() => void>;
		modelRegistry: { authStorage: { set: () => Promise<void> } };
	};
	input: InputController;
	events: EventController;
	selectors: SelectorController;
	clock: { now: () => number; advance: (ms: number) => void };
	spies: {
		abortCompaction: Mock<() => void>;
		abortHandoff: Mock<() => void>;
		retryNow: Mock<() => void>;
		abortRetry: Mock<() => void>;
		abort: Mock<() => Promise<void>>;
		abortBash: Mock<() => void>;
		abortEval: Mock<() => void>;
		handleBtwEscape: Mock<() => boolean>;
		hasActiveBtw: Mock<() => boolean>;
	};
	close: () => void;
};

type HarnessOptions = {
	scrollHistory?: (offset: number) => Promise<number | "unsent" | undefined>;
	beforeStart?: (parts: { ui: TUI; editor: CustomEditor; editorContainer: Container }) => void;
};

function createHarness(
	interrupt: KeyId | KeyId[] = "escape",
	clear: KeyId | KeyId[] = "ctrl+c",
	options: HarnessOptions = {},
): Harness {
	const terminal = new VirtualTerminal(100, 40);
	const ui = new TUI(
		terminal,
		undefined,
		options.scrollHistory ? { scrollHistory: options.scrollHistory } : undefined,
	);
	const keybindings = KeybindingsManager.inMemory({ "app.interrupt": interrupt, "app.clear": clear });
	setKeybindings(keybindings);
	const editor = new CustomEditor(defaultEditorTheme);
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const abortCompaction = vi.fn();
	const abortHandoff = vi.fn();
	const retryNow = vi.fn();
	const abortRetry = vi.fn(() => true);
	const abort = vi.fn(async () => {});
	const abortBash = vi.fn();
	const abortEval = vi.fn();
	const handleBtwEscape = vi.fn(() => true);
	const hasActiveBtw = vi.fn(() => false);
	const session = {
		isCompacting: false,
		isGeneratingHandoff: false,
		isRetrying: false,
		isStreaming: false,
		isBashRunning: false,
		isEvalRunning: false,
		drainableQueuedMessageCount: 0,
		hasQueuedSteering: false,
		clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
		abortCompaction,
		abortHandoff,
		retryNow,
		abortRetry,
		abort,
		abortBash,
		abortEval,
		modelRegistry: { authStorage: { set: async () => {} } },
	};
	const ctx = {
		ui,
		editor,
		editorContainer,
		keybindings,
		session,
		sessionManager: { getSessionId: () => "test-session-id" },
		settings: Settings.isolated(),
		pendingImages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		compactionQueuedMessages: [],
		updatePendingMessagesDisplay: vi.fn(),
		isInitialized: true,
		chatContainer: new Container(),
		statusContainer: new Container(),
		hasActiveBtw,
		handleBtwEscape,
		cancelPendingSubmission: () => false,
		hasPendingSubmission: () => false,
		updateEditorBorderColor: () => {},
		updateEditorTopBorder: () => {},
		statusLine: { invalidate() {} },
		showStatus: () => {},
		showError: () => {},
		beginOAuthUrlForCopy: () => () => {},
		restoreComposer: () => {
			editorContainer.clear();
			editorContainer.addChild(editor);
			ui.setFocus(editor);
		},
	} as unknown as InteractiveModeContext;
	const context = ctx as unknown as {
		editor: unknown;
		editorContainer: typeof editorContainer;
		ui: { setFocus(component: unknown): void; requestRender(force?: boolean): void };
		restoreComposer?: () => void;
		mainRoot?: unknown;
	};
	context.mainRoot = createMainRootStub({
		editor: context.editor,
		editorContainer,
		ui: context.ui,
		getRestoreComposer: () => context.restoreComposer,
	});
	let clockNow = 1_000_000;
	const clock = {
		now: () => clockNow,
		advance: (ms: number) => {
			clockNow += ms;
		},
	};
	const input = new InputController(ctx, { now: clock.now });
	input.setupKeyHandlers();
	const events = new EventController(ctx);
	const selectors = new SelectorController(ctx);
	options.beforeStart?.({ ui, editor, editorContainer });
	ui.addChild(editorContainer);
	ui.setFocus(editor);
	ui.start();
	return {
		terminal,
		ui,
		editor,
		ctx,
		session,
		input,
		events,
		selectors,
		clock,
		spies: {
			abortCompaction,
			abortHandoff,
			retryNow,
			abortRetry,
			abort,
			abortBash,
			abortEval,
			handleBtwEscape,
			hasActiveBtw,
		},
		close: () => {
			events.dispose();
			editor.dispose();
			ui.stop();
		},
	};
}

function expectNoInterrupt(h: Harness) {
	expect(h.session.clearQueue).not.toHaveBeenCalled();
	expect(h.spies.abort).not.toHaveBeenCalled();
	expect(h.spies.abortCompaction).not.toHaveBeenCalled();
}

function expectUserInterrupt(h: Harness) {
	expect(h.spies.abort).toHaveBeenCalledTimes(1);
	expect(h.spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
	expect(h.spies.abortCompaction).not.toHaveBeenCalled();
	expect(h.spies.abortHandoff).not.toHaveBeenCalled();
}

function expectCompactionInterrupt(h: Harness) {
	expectUserInterrupt(h);
	expect(h.session.clearQueue).toHaveBeenCalledTimes(1);
}

function mountMenu(
	h: { ui: TUI; ctx: InteractiveModeContext; selectors: SelectorController },
	overlay = false,
	cancelKey: KeyId = "escape",
) {
	const cancel = vi.fn();
	let depth = 0;
	let close = () => {};
	const menu: Component = {
		invalidate() {},
		render: () => [depth ? "Nested menu" : "Menu"],
		handleInput: data => {
			if (matchesKey(data, "enter")) depth++;
			else if (matchesKey(data, cancelKey)) {
				if (depth > 0) depth--;
				else {
					cancel();
					close();
				}
			}
		},
	};
	if (overlay) {
		const handle = h.ui.showOverlay(menu);
		close = () => handle.hide();
	} else {
		h.selectors.showSelector(done => {
			close = done;
			return { component: menu, focus: menu };
		});
	}
	return { menu, cancel, depth: () => depth };
}

const maintenanceCases = ["manual compact", "manual handoff", "retry", "loader cleanup", "handler cleanup"] as const;
describe("autocomplete owns Escape before background work", () => {
	test("idle Escape remapped to app.clear reaches clear on the first press with autocomplete open", async () => {
		const h = createHarness("ctrl+x", "escape");
		try {
			const clear = vi.fn();
			h.editor.onClear = clear;
			h.editor.setAutocompleteProvider(
				new PromptActionAutocompleteProvider([], process.cwd(), [
					{ id: "test", label: "Test action", description: "Test", keywords: [], execute: () => {} },
				]),
			);
			h.terminal.sendInput("Inspect this #");
			for (let attempt = 0; attempt < 100 && !h.editor.isShowingAutocomplete(); attempt++) {
				await Bun.sleep(10);
			}
			expect(h.editor.isShowingAutocomplete()).toBe(true);
			h.terminal.sendInput("\x1b");
			expect(clear).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	for (const action of ["app.message.queue", "app.clipboard.pasteImage"] as const) {
		test(`Escape dismisses # before ${action} during streaming`, async () => {
			const h = createHarness("ctrl+x");
			try {
				h.session.isStreaming = true;
				const shortcut = vi.fn(async () => true);
				h.editor.setActionKeys(action, ["escape"]);
				if (action === "app.message.queue") h.editor.onQueue = shortcut;
				else h.editor.onPasteImage = shortcut;
				h.editor.setAutocompleteProvider(
					new PromptActionAutocompleteProvider([], process.cwd(), [
						{ id: "test", label: "Test action", description: "Test", keywords: [], execute: () => {} },
					]),
				);
				h.terminal.sendInput("Inspect this #");
				for (let attempt = 0; attempt < 100 && !h.editor.isShowingAutocomplete(); attempt++) {
					await Bun.sleep(10);
				}
				expect(h.editor.isShowingAutocomplete()).toBe(true);
				h.terminal.sendInput("\x1b");
				expect(h.editor.isShowingAutocomplete()).toBe(false);
				expect(h.editor.getText()).toBe("Inspect this #");
				expect(shortcut).not.toHaveBeenCalled();
				expect(h.spies.abort).not.toHaveBeenCalled();
				h.terminal.sendInput("\x1b");
				expect(shortcut).toHaveBeenCalledTimes(1);
			} finally {
				h.close();
			}
		});
	}

	for (const { interrupt, clear, data } of [
		{ interrupt: "ctrl+x", clear: "ctrl+c", data: "\x18" },
		{ interrupt: "ctrl+c", clear: "ctrl+x", data: "\x03" },
	] as const) {
		for (const compacting of [false, true]) {
			const work = compacting ? "compaction" : "streaming";
			test(`${interrupt} still interrupts ${work} with autocomplete open`, async () => {
				const h = createHarness(interrupt, clear);
				try {
					h.session.isStreaming = true;
					h.session.isCompacting = compacting;
					h.editor.setAutocompleteProvider(
						new PromptActionAutocompleteProvider([], process.cwd(), [
							{ id: "test", label: "Test action", description: "Test", keywords: [], execute: () => {} },
						]),
					);
					h.terminal.sendInput("Inspect this #");
					for (let attempt = 0; attempt < 100 && !h.editor.isShowingAutocomplete(); attempt++) {
						await Bun.sleep(10);
					}
					expect(h.editor.isShowingAutocomplete()).toBe(true);
					h.terminal.sendInput(data);
					if (compacting) expectCompactionInterrupt(h);
					else expectUserInterrupt(h);
				} finally {
					h.close();
				}
			});
		}
	}

	for (const { prefix, undo } of [
		{ prefix: "@", undo: undefined },
		{ prefix: "#", undo: undefined },
		{ prefix: "#", undo: "escape" },
	] as const) {
		for (const compacting of [false, true]) {
			test(`${prefix} popup during ${compacting ? "compaction" : "streaming"}${undo ? " with Esc bound to undo" : ""}`, async () => {
				const h = createHarness();
				try {
					if (undo) setKeybindings(KeybindingsManager.inMemory({ "tui.editor.undo": undo }));
					h.session.isStreaming = true;
					h.session.isCompacting = compacting;
					h.editor.setAutocompleteProvider(
						new PromptActionAutocompleteProvider([], process.cwd(), [
							{ id: "test", label: "Test action", description: "Test", keywords: [], execute: () => {} },
						]),
					);
					h.terminal.sendInput(`Inspect this ${prefix}`);
					for (let attempt = 0; attempt < 100 && !h.editor.isShowingAutocomplete(); attempt++) {
						await Bun.sleep(10);
					}
					expect(h.editor.isShowingAutocomplete()).toBe(true);
					const draft = h.editor.getText();
					h.terminal.sendInput("\x1b");
					expect(h.editor.isShowingAutocomplete()).toBe(false);
					expect(h.editor.getText()).toBe(draft);
					expectNoInterrupt(h);
					h.terminal.sendInput("\x1b");
					if (compacting) expectCompactionInterrupt(h);
					else expectUserInterrupt(h);
				} finally {
					h.close();
				}
			});
		}
	}
});

describe("Ctrl+C clears autocomplete drafts while work runs", () => {
	function installComposerClear(h: Harness) {
		h.ctx.clearEditor = () => {
			h.editor.setText("");
			h.ctx.pendingImages = [];
		};
		h.ctx.lastSigintTime = 0;
	}

	async function waitForAutocomplete(editor: CustomEditor, visible = true): Promise<void> {
		for (let attempt = 0; attempt < 100 && editor.isShowingAutocomplete() !== visible; attempt++) {
			await Bun.sleep(10);
		}
		expect(editor.isShowingAutocomplete()).toBe(visible);
	}

	test("clears a slash-command completion draft, closes the popup, then aborts on the next Ctrl+C", async () => {
		const h = createHarness();
		try {
			installComposerClear(h);
			h.session.isStreaming = true;
			h.editor.setAutocompleteProvider(
				new CombinedAutocompleteProvider([{ name: "model", description: "Switch model" }], process.cwd()),
			);
			h.terminal.sendInput("/mod");
			await waitForAutocomplete(h.editor);
			expect(h.editor.getText()).toBe("/mod");

			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(h.editor.isShowingAutocomplete()).toBe(false);
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.clock.advance(750);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	test("clears an @ file completion draft, closes the popup, then aborts on the next Ctrl+C", async () => {
		const temp = TempDir.createSync("@gjc-at-autocomplete-");
		const h = createHarness();
		try {
			await Bun.write(temp.join("sample.txt"), "sample\n");
			installComposerClear(h);
			h.session.isStreaming = true;
			h.editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], temp.path()));
			h.terminal.sendInput("@sam");
			await waitForAutocomplete(h.editor);
			expect(h.editor.getText()).toBe("@sam");

			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(h.editor.isShowingAutocomplete()).toBe(false);
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.clock.advance(750);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
			temp.removeSync();
		}
	});

	for (const kind of ["slash", "file"] as const) {
		test(`discards a delayed ${kind} completion result that resolves after Ctrl+C clear`, async () => {
			const temp = TempDir.createSync("@gjc-delayed-autocomplete-");
			const h = createHarness();
			const secondStarted = Promise.withResolvers<void>();
			const releaseSecond = Promise.withResolvers<void>();
			try {
				await Bun.write(temp.join("sample.txt"), "sample\n");
				installComposerClear(h);
				h.session.isStreaming = true;
				const base =
					kind === "slash"
						? new CombinedAutocompleteProvider([{ name: "model", description: "Switch model" }], process.cwd())
						: new CombinedAutocompleteProvider([], temp.path());
				let calls = 0;
				let applyCalls = 0;
				const provider: AutocompleteProvider = {
					async getSuggestions(lines, cursorLine, cursorCol) {
						calls++;
						if (calls === 2) {
							secondStarted.resolve();
							await releaseSecond.promise;
						}
						return base.getSuggestions(lines, cursorLine, cursorCol);
					},
					applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
						applyCalls++;
						return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
					},
				};
				h.editor.setAutocompleteProvider(provider);

				const trigger = kind === "slash" ? "/" : "@";
				const suffix = kind === "slash" ? "mod" : "sam";
				const draft = `${trigger}${suffix}`;
				h.terminal.sendInput(trigger);
				await waitForAutocomplete(h.editor);
				h.terminal.sendInput(suffix);
				await secondStarted.promise;
				expect(h.editor.isShowingAutocomplete()).toBe(true);
				expect(h.editor.getText()).toBe(draft);

				h.terminal.sendInput("\x03");
				expect(h.editor.getText()).toBe("");
				expect(h.editor.isShowingAutocomplete()).toBe(false);
				expect(h.spies.abort).not.toHaveBeenCalled();

				releaseSecond.resolve();
				await Bun.sleep(20);
				expect(calls).toBe(2);
				expect(applyCalls).toBe(0);
				expect(h.editor.getText()).toBe("");
				expect(h.editor.isShowingAutocomplete()).toBe(false);

				h.clock.advance(750);
				h.terminal.sendInput("\x03");
				expect(h.spies.abort).toHaveBeenCalledTimes(1);
			} finally {
				releaseSecond.resolve();
				h.close();
				temp.removeSync();
			}
		});
	}
});

describe("focused menus own interrupt before background work", () => {
	for (const overlay of [false, true]) {
		for (const state of maintenanceCases) {
			test(`${overlay ? "overlay" : "selector"}: ${state}`, () => {
				const h = createHarness();
				try {
					if (state === "manual compact") h.session.isCompacting = true;
					if (state === "manual handoff") h.session.isGeneratingHandoff = true;
					if (state === "retry") h.session.isRetrying = true;
					if (state === "loader cleanup")
						h.ctx.autoCompactionLoader = { stop() {} } as InteractiveModeContext["autoCompactionLoader"];
					if (state === "handler cleanup") h.ctx.autoCompactionEscapeHandler = () => {};
					const m = mountMenu(h, overlay);
					h.terminal.sendInput("\x1b");
					expect(m.cancel).toHaveBeenCalledTimes(1);
					expectNoInterrupt(h);
					expect(h.spies.abortHandoff).not.toHaveBeenCalled();
					expect(h.spies.retryNow).not.toHaveBeenCalled();
					h.terminal.sendInput("\x1b");
					if (state === "manual handoff") expect(h.spies.abortHandoff).toHaveBeenCalledTimes(1);
					else if (state === "retry") {
						expect(h.spies.retryNow).not.toHaveBeenCalled();
						expect(h.spies.abortRetry).toHaveBeenCalledTimes(1);
					} else expectCompactionInterrupt(h);
				} finally {
					h.close();
				}
			});
		}
	}

	for (const reason of ["threshold", "overflow", "idle"] as const) {
		for (const menuFirst of [false, true]) {
			test(`auto compact ${reason}, menu ${menuFirst ? "before" : "after"} start event`, async () => {
				const h = createHarness();
				try {
					const m = menuFirst ? mountMenu(h) : undefined;
					h.session.isCompacting = true;
					await h.events.handleEvent({ type: "auto_compaction_start", reason, action: "context-full" });
					const active = m ?? mountMenu(h);
					h.terminal.sendInput("\x1b");
					expect(active.cancel).toHaveBeenCalledTimes(1);
					expectNoInterrupt(h);
					h.terminal.sendInput("\x1b");
					expectCompactionInterrupt(h);
				} finally {
					h.close();
				}
			});
		}
	}

	test("auto handoff event keeps menu cancellation local", async () => {
		const h = createHarness();
		try {
			h.session.isCompacting = true;
			h.session.isGeneratingHandoff = true;
			await h.events.handleEvent({ type: "auto_compaction_start", reason: "threshold", action: "handoff" });
			const m = mountMenu(h);
			h.terminal.sendInput("\x1b");
			expect(m.cancel).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
			h.terminal.sendInput("\x1b");
			expectCompactionInterrupt(h);
		} finally {
			h.close();
		}
	});

	test("a menu consumes Esc before the next Esc cancels retry backoff", async () => {
		const h = createHarness();
		try {
			await h.events.handleEvent({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 10_000,
				errorMessage: "rate limit",
			});
			const m = mountMenu(h);
			h.terminal.sendInput("\x1b");
			expect(m.cancel).toHaveBeenCalledTimes(1);
			expect(h.spies.retryNow).not.toHaveBeenCalled();
			expect(h.spies.abortRetry).not.toHaveBeenCalled();
			h.terminal.sendInput("\x1b");
			expect(h.spies.abortRetry).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	test("nested back action and stacked overlays are handled one level at a time", () => {
		const h = createHarness();
		try {
			h.session.isCompacting = true;
			const lower = mountMenu(h, true);
			h.terminal.sendInput("\r");
			const upper = mountMenu(h, true);
			h.terminal.sendInput("\x1b");
			expect(upper.cancel).toHaveBeenCalledTimes(1);
			expect(h.ui.getFocusedComponent()).toBe(lower.menu);
			h.terminal.sendInput("\x1b");
			expect(lower.depth()).toBe(0);
			expect(lower.cancel).not.toHaveBeenCalled();
			h.terminal.sendInput("\x1b");
			expect(lower.cancel).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
			h.terminal.sendInput("\x1b");
			expectCompactionInterrupt(h);
		} finally {
			h.close();
		}
	});

	test("a focused menu wins over BTW and stale hook flags", () => {
		const h = createHarness();
		try {
			h.spies.hasActiveBtw.mockReturnValue(true);
			h.session.isCompacting = true;
			h.ctx.hookSelector = {} as InteractiveModeContext["hookSelector"];
			const m = mountMenu(h);
			h.terminal.sendInput("\x1b");
			expect(m.cancel).toHaveBeenCalledTimes(1);
			expect(h.spies.handleBtwEscape).not.toHaveBeenCalled();
			expectNoInterrupt(h);
			h.terminal.sendInput("\x1b");
			expect(h.spies.handleBtwEscape).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	test("remapped interrupt belongs to the focused menu; raw Esc still closes an Esc menu", () => {
		const h = createHarness("ctrl+x");
		try {
			h.session.isCompacting = true;
			const remapped = mountMenu(h, false, "ctrl+x");
			h.terminal.sendInput("\x18");
			expect(remapped.cancel).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
			const raw = mountMenu(h);
			h.terminal.sendInput("\x1b");
			expect(raw.cancel).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
			h.terminal.sendInput("\x18");
			expectCompactionInterrupt(h);
		} finally {
			h.close();
		}
	});

	for (const binding of [
		{ interrupt: ["escape", "ctrl+c"] as KeyId[], clear: "ctrl+c" as KeyId, key: "ctrl+c" as KeyId, data: "\x03" },
		{
			interrupt: ["escape", "ctrl+x"] as KeyId[],
			clear: ["ctrl+c", "ctrl+x"] as KeyId[],
			key: "ctrl+x" as KeyId,
			data: "\x18",
		},
	]) {
		for (const state of ["compaction", "handoff", "retry"] as const) {
			test(`overlapping ${binding.key} remains global clear during ${state}`, () => {
				const h = createHarness(binding.interrupt, binding.clear);
				try {
					h.session.isCompacting = state === "compaction";
					h.session.isGeneratingHandoff = state === "handoff";
					h.session.isRetrying = state === "retry";
					const m = mountMenu(h, true, binding.key);
					h.terminal.sendInput(binding.data);
					expect(m.cancel).not.toHaveBeenCalled();
					if (state === "compaction") expectCompactionInterrupt(h);
					else if (state === "handoff") expect(h.spies.abortHandoff).toHaveBeenCalledTimes(1);
					else {
						expect(h.spies.abortRetry).toHaveBeenCalledTimes(1);
						expect(h.spies.retryNow).not.toHaveBeenCalled();
					}
				} finally {
					h.close();
				}
			});
		}
	}

	test("hidden overlay restores work interrupt ownership", () => {
		const h = createHarness();
		try {
			h.session.isCompacting = true;
			const local = vi.fn();
			const handle = h.ui.showOverlay({ invalidate() {}, render: () => ["Hidden menu"], handleInput: local });
			handle.setHidden(true);
			expect(h.ui.getFocusedComponent()).toBe(h.editor);
			h.terminal.sendInput("\x1b");
			expect(local).not.toHaveBeenCalled();
			expectCompactionInterrupt(h);
		} finally {
			h.close();
		}
	});

	test("a remapped interrupt cancels a repeated retry without starting another attempt", async () => {
		const h = createHarness("ctrl+x");
		try {
			const originalEscape = h.editor.onEscape;
			for (const attempt of [2, 3]) {
				await h.events.handleEvent({
					type: "auto_retry_start",
					attempt,
					maxAttempts: 3,
					delayMs: 0,
					errorMessage: "transient error",
				});
			}
			expect(h.editor.onEscape).toBe(originalEscape);
			const status = h.ctx.statusContainer.render(120).join(" ");
			expect(status).toContain(` (${h.ctx.keybindings.getDisplayString("app.interrupt")} to cancel)`);
			expect(status).not.toContain("next in 0s");
			expect(h.ctx.retryCountdownTimer).toBeUndefined();
			h.terminal.sendInput("\x18");
			expect(h.spies.abortRetry).toHaveBeenCalledTimes(1);
			expect(h.spies.retryNow).not.toHaveBeenCalled();
		} finally {
			h.close();
		}
	});

	for (const live of [false, true]) {
		test(`a remapped interrupt cancels a ${live ? "live" : "backoff"} retry while the command palette is focused`, async () => {
			const h = createHarness("ctrl+x");
			try {
				if (live) {
					h.session.isRetrying = true;
					h.session.isStreaming = true;
				} else {
					await h.events.handleEvent({
						type: "auto_retry_start",
						attempt: 1,
						maxAttempts: 3,
						delayMs: 10_000,
						errorMessage: "rate limit",
					});
					const status = h.ctx.statusContainer.render(120).join(" ");
					expect(status).toContain(` (${h.ctx.keybindings.getDisplayString("app.interrupt")} to cancel)`);
				}
				const paletteCancelled = vi.fn();
				h.selectors.showSelector(done => {
					const palette = new CommandPaletteComponent(
						[],
						() => {},
						() => {
							paletteCancelled();
							done();
						},
					);
					return { component: palette, focus: palette };
				});
				h.terminal.sendInput("\x18");
				if (live) {
					expect(h.spies.abort).toHaveBeenCalledTimes(1);
					expect(h.spies.abort).toHaveBeenCalledWith(
						expect.objectContaining({ cause: "user_interrupt", preserveProcesses: true }),
					);
				} else {
					expect(h.spies.abortRetry).toHaveBeenCalledTimes(1);
				}
				expect(h.spies.retryNow).not.toHaveBeenCalled();
				expect(paletteCancelled).not.toHaveBeenCalled();
			} finally {
				h.close();
			}
		});
	}

	test("Ctrl+C retains global abort semantics while a menu is focused", () => {
		const h = createHarness();
		try {
			h.session.isCompacting = true;
			const m = mountMenu(h);
			h.terminal.sendInput("\x03");
			expectCompactionInterrupt(h);
			expect(m.cancel).not.toHaveBeenCalled();
		} finally {
			h.close();
		}
	});

	test("focused hook option list still interrupts workflow, inline input stays local", () => {
		const h = createHarness();
		try {
			let inline = false;
			const local = vi.fn();
			const hook = {
				invalidate() {},
				render: () => ["Hook"],
				handleInput: local,
				hasActiveInlineInput: () => inline,
			};
			h.ctx.hookSelector = hook as unknown as InteractiveModeContext["hookSelector"];
			h.ui.setFocus(hook);
			h.session.isStreaming = true;
			h.terminal.sendInput("\x1b");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
			expect(local).not.toHaveBeenCalled();
			inline = true;
			h.session.isCompacting = true;
			h.terminal.sendInput("\x1b");
			expect(local).toHaveBeenCalledTimes(1);
			expectUserInterrupt(h);
			expect(h.session.clearQueue).not.toHaveBeenCalled();
		} finally {
			h.close();
		}
	});

	test("ordinary streaming, bash and eval menus cancel locally", () => {
		const h = createHarness();
		try {
			for (const state of ["isStreaming", "isBashRunning", "isEvalRunning"] as const) {
				h.session[state] = true;
				const m = mountMenu(h);
				h.terminal.sendInput("\x1b");
				expect(m.cancel).toHaveBeenCalledTimes(1);
				h.session[state] = false;
			}
			expect(h.spies.abort).not.toHaveBeenCalled();
			expect(h.spies.abortBash).not.toHaveBeenCalled();
			expect(h.spies.abortEval).not.toHaveBeenCalled();
		} finally {
			h.close();
		}
	});

	test("real model selector and palette cancel callbacks receive TUI input during compaction", async () => {
		const h = createHarness();
		try {
			const model = {
				...getBundledModel("anthropic", "claude-sonnet-4-5"),
				reasoning: true,
				thinking: { minLevel: Effort.Low, maxLevel: Effort.XHigh, mode: "anthropic-adaptive" as const },
			};
			const registry = {
				getAll: () => [model],
				hasConfiguredProviderAuth: () => false,
				getDiscoverableProviders: () => [],
				getCanonicalModels: () => [],
				getCanonicalModelSelections: () => [],
				resolveCanonicalModel: () => undefined,
			} as unknown as ModelRegistry;
			h.session.isCompacting = true;
			const cancelled = vi.fn();
			h.selectors.showSelector(done => {
				const selector = new ModelSelectorComponent(
					h.ui,
					model,
					Settings.isolated(),
					registry,
					[{ model, thinkingLevel: "off" }],
					() => {},
					() => {
						cancelled();
						done();
					},
				);
				return { component: selector, focus: selector };
			});
			await Bun.sleep(0);
			const focused = h.ui.getFocusedComponent();
			if (!(focused instanceof ModelSelectorComponent)) throw new Error("Expected focused model selector");
			h.terminal.sendInput("\r");
			expect(focused.render(100).join("\n")).toContain("Action for:");
			h.terminal.sendInput("\r");
			expect(focused.render(100).join("\n")).toContain("Reasoning for Default");
			h.terminal.sendInput("\x1b");
			expect(focused.render(100).join("\n")).toContain("Action for:");
			h.terminal.sendInput("\x1b");
			expect(cancelled).not.toHaveBeenCalled();
			h.terminal.sendInput("\x1b");
			expect(cancelled).toHaveBeenCalledTimes(1);
			const paletteCancelled = vi.fn();
			h.selectors.showSelector(done => {
				const palette = new CommandPaletteComponent(
					[],
					() => {},
					() => {
						paletteCancelled();
						done();
					},
				);
				return { component: palette, focus: palette };
			});
			h.terminal.sendInput("\x1b");
			expect(paletteCancelled).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
		} finally {
			h.close();
		}
	});

	test("focused inner SelectList runs theme preview rollback instead of cancelling compaction", () => {
		const h = createHarness();
		let preview = "original";
		try {
			h.session.isCompacting = true;
			h.selectors.showSelector(done => {
				const selector = new ThemeSelectorComponent(
					"original",
					["original", "preview"],
					() => {},
					() => {
						preview = "original";
						done();
					},
					name => {
						preview = name;
					},
				);
				return { component: selector, focus: selector.getSelectList() };
			});
			h.terminal.sendInput("\x1b[B");
			expect(preview).toBe("preview");
			h.terminal.sendInput("\x1b");
			expect(preview).toBe("original");
			expect(h.ui.getFocusedComponent()).toBe(h.editor);
			expectNoInterrupt(h);
		} finally {
			h.close();
		}
	});

	test("auto compaction cleanup while a menu is open preserves local cancellation", async () => {
		const h = createHarness();
		try {
			h.ctx.flushCompactionQueue = async () => {};
			h.session.isCompacting = true;
			await h.events.handleEvent({ type: "auto_compaction_start", reason: "overflow", action: "context-full" });
			const m = mountMenu(h);
			h.session.isCompacting = false;
			await h.events.handleEvent({
				type: "auto_compaction_end",
				action: "context-full",
				result: undefined,
				aborted: true,
				willRetry: false,
			});
			h.terminal.sendInput("\x1b");
			expect(m.cancel).toHaveBeenCalledTimes(1);
			expectNoInterrupt(h);
		} finally {
			h.close();
		}
	});

	for (const kind of ["hookInput", "hookEditor"] as const) {
		test(`focused ${kind} retains workflow interrupt rather than ordinary menu priority`, () => {
			const h = createHarness();
			try {
				const local = vi.fn();
				const hook = { invalidate() {}, render: () => ["Workflow input"], handleInput: local };
				Object.assign(h.ctx, { [kind]: hook });
				h.ui.setFocus(hook);
				h.session.isStreaming = true;
				h.terminal.sendInput("\x1b");
				expect(h.spies.abort).toHaveBeenCalledTimes(1);
				expect(local).not.toHaveBeenCalled();
			} finally {
				h.close();
			}
		});
	}

	test("finished work does not change local menu cancellation or clear the draft", () => {
		const h = createHarness();
		try {
			h.editor.setText("preserved draft");
			h.session.isCompacting = true;
			const m = mountMenu(h);
			h.session.isCompacting = false;
			h.terminal.sendInput("\x1b");
			expect(m.cancel).toHaveBeenCalledTimes(1);
			expect(h.editor.getText()).toBe("preserved draft");
			expectNoInterrupt(h);
		} finally {
			h.close();
		}
	});

	for (const clearOverlap of [false, true]) {
		test(`Smithery authorization respects menu Esc and ${clearOverlap ? "overlapping clear" : "composer interrupt"}`, async () => {
			const h = clearOverlap ? createHarness(["escape", "ctrl+x"], ["ctrl+c", "ctrl+x"]) : createHarness();
			const started = Promise.withResolvers<AbortSignal>();
			vi.spyOn(openUtils, "openPath").mockImplementation(() => {});
			vi.spyOn(smitheryAuth, "createSmitheryCliAuthSession").mockResolvedValue({
				sessionId: "test-session",
				authUrl: "https://smithery.example.test/login",
			});
			vi.spyOn(smitheryAuth, "pollSmitheryCliAuthSession").mockImplementation(async (_id, signal) => {
				if (!signal) throw new Error("missing signal");
				const pending = Promise.withResolvers<{ status: "pending" }>();
				signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
				started.resolve(signal);
				return pending.promise;
			});
			const fallback = vi.fn(async () => undefined);
			h.ctx.showHookInput = fallback;
			let warning = "";
			h.ctx.showWarning = text => {
				warning = text;
			};
			const operation = new MCPCommandController(h.ctx).handle("/mcp smithery-login");
			try {
				const signal = await Promise.race([
					started.promise,
					operation.then(() => {
						throw new Error(`Authorization never started: ${warning}`);
					}),
				]);
				const m = mountMenu(h, true);
				h.terminal.sendInput("\x1b");
				expect(m.cancel).toHaveBeenCalledTimes(1);
				expect(signal.aborted).toBe(false);
				if (clearOverlap) {
					const secondMenu = mountMenu(h, true, "ctrl+x");
					h.terminal.sendInput("\x18");
					expect(secondMenu.cancel).not.toHaveBeenCalled();
				} else h.terminal.sendInput("\x1b");
				expect(signal.aborted).toBe(true);
				await operation;
				expect(fallback).toHaveBeenCalledTimes(1);
			} finally {
				h.terminal.sendInput("\x03");
				await operation;
				h.close();
			}
		});
	}

	for (const clearOverlap of [false, true]) {
		test(`non-wizard OAuth respects menu interrupt and ${clearOverlap ? "overlapping remapped clear" : "composer interrupt"}`, async () => {
			const h = clearOverlap ? createHarness(["escape", "ctrl+x"], ["ctrl+c", "ctrl+x"]) : createHarness();
			const controller = new MCPCommandController(h.ctx);
			const started = Promise.withResolvers<AbortSignal>();
			const operation = controller.handleOAuthFlow(
				"https://mcp.example.test",
				"https://auth.example.test/authorize",
				"https://auth.example.test/token",
				"test-client",
				"",
				"",
				undefined,
				undefined,
				undefined,
				undefined,
				(config, callbacks) => ({
					resolvedClientId: config.clientId,
					registeredClientSecret: undefined,
					login: async () => {
						const signal = callbacks.signal;
						if (!signal) throw new Error("missing signal");
						const pending = Promise.withResolvers<never>();
						signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
						started.resolve(signal);
						return pending.promise;
					},
				}),
				() => {},
			);
			const outcome = operation.then(
				() => "unexpected success",
				error => String(error),
			);
			try {
				const signal = await started.promise;
				const m = mountMenu(h, true);
				h.terminal.sendInput("\x1b");
				expect(m.cancel).toHaveBeenCalledTimes(1);
				expect(signal.aborted).toBe(false);
				if (clearOverlap) {
					const secondMenu = mountMenu(h, true, "ctrl+x");
					h.terminal.sendInput("\x18");
					expect(secondMenu.cancel).not.toHaveBeenCalled();
				} else h.terminal.sendInput("\x1b");
				expect(signal.aborted).toBe(true);
			} finally {
				h.terminal.sendInput("\x03");
				expect(await outcome).toContain("OAuth flow cancelled");
				h.close();
			}
		});
	}
});

describe("Legacy Ctrl+C repeat handling through the TUI", () => {
	test("swallows legacy repeats after a draft clear and aborts after the onset window", () => {
		const h = createHarness();
		try {
			h.ctx.clearEditor = () => {
				h.editor.setText("");
				h.ctx.pendingImages = [];
			};
			h.ctx.lastSigintTime = 0;
			const shutdown = vi.fn(() => Promise.resolve());
			h.ctx.shutdown = shutdown;
			h.session.isStreaming = true;
			h.editor.setText("draft message");

			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.clock.advance(40);
			h.terminal.sendInput("\x03");
			h.clock.advance(40);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).not.toHaveBeenCalled();
			expect(shutdown).not.toHaveBeenCalled();

			h.clock.advance(750);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	test("ends the legacy hold when an unbound character is typed", () => {
		const h = createHarness();
		try {
			const clearEditor = vi.fn(() => {
				h.editor.setText("");
				h.ctx.pendingImages = [];
			});
			h.ctx.clearEditor = clearEditor;
			h.ctx.lastSigintTime = 0;
			const shutdown = vi.fn(() => Promise.resolve());
			h.ctx.shutdown = shutdown;
			h.session.isStreaming = true;
			h.editor.setText("draft message");

			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(clearEditor).toHaveBeenCalledTimes(1);
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.terminal.sendInput("x");
			expect(h.editor.getText()).toBe("x");
			h.clock.advance(20);
			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(clearEditor).toHaveBeenCalledTimes(2);
			expect(h.spies.abort).not.toHaveBeenCalled();
			expect(shutdown).not.toHaveBeenCalled();

			h.clock.advance(750);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
		} finally {
			h.close();
		}
	});

	test("disarms the legacy hold when typing is queued behind host-history paging", async () => {
		const page = Promise.withResolvers<number | undefined>();
		let hostCalls = 0;
		const h = createHarness("escape", "ctrl+c", {
			scrollHistory: async offset => {
				if (hostCalls++ === 0) return page.promise;
				return offset;
			},
			beforeStart: ({ ui, editorContainer }) => {
				const body = new Container();
				body.addChild(new Text(Array.from({ length: 80 }, (_, index) => `row ${index}`).join("\n"), 0, 0));
				ui.addChild(body);
				ui.setBottomPinnedComponent(editorContainer);
				ui.setViewportAnchorComponent(body);
				ui.setViewportOutputSource({ identity: "chat", revision: 1n });
			},
		});
		try {
			h.ctx.clearEditor = () => new UiHelpers(h.ctx).clearEditor();
			h.ctx.lastSigintTime = 0;
			h.ctx.shutdown = vi.fn(() => Promise.resolve());
			h.session.isStreaming = true;
			h.editor.setText("draft message");
			h.ui.requestRender(true);
			await h.terminal.waitForRender();
			expect(h.ui.scrollViewportPages(-1)).toBe(true);

			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.terminal.sendInput("x");
			expect(h.editor.getText()).toBe("");

			h.clock.advance(20);
			h.terminal.sendInput("\x03");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
			expect(h.spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		} finally {
			page.resolve(0);
			await Bun.sleep(0);
			h.close();
		}
	});

	test("active-work Ctrl+C clear discards large-paste backing so yank and submit do not expand stale payload", () => {
		const h = createHarness();
		try {
			h.ctx.clearEditor = () => new UiHelpers(h.ctx).clearEditor();
			h.ctx.lastSigintTime = 0;
			h.ctx.shutdown = vi.fn(() => Promise.resolve());
			h.session.isStreaming = true;
			const payload = Array.from({ length: 12 }, (_, index) => `payload line ${index + 1}`).join("\n");
			h.editor.setText("prefix ");
			h.editor.handleInput(`\x1b[200~${payload}\x1b[201~`);
			const marker = h.editor.getText().match(/\[paste #\d+ \+\d+ lines\]/)?.[0];
			if (!marker) throw new Error("expected collapsed paste marker");
			expect(h.editor.getExpandedText()).toContain("payload line 1");

			// Kill the marker into the kill ring, leaving the prefix as the draft.
			h.editor.handleInput("\x01");
			for (let index = 0; index < "prefix ".length; index++) h.editor.handleInput("\x1b[C");
			h.editor.handleInput("\x0b");
			expect(h.editor.getText()).toBe("prefix ");

			// Active-work Ctrl+C clears the draft and must discard paste backing + ids.
			h.terminal.sendInput("\x03");
			expect(h.editor.getText()).toBe("");
			expect(h.editor.getExpandedText()).toBe("");
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.terminal.sendInput("\x19");
			expect(h.editor.getText()).toContain(marker);
			expect(h.editor.getExpandedText()).not.toContain("payload line 1");

			let submitted: string | undefined;
			h.editor.onSubmit = text => {
				submitted = text;
			};
			h.terminal.sendInput("\r");
			expect(submitted).toContain(marker);
			expect(submitted).not.toContain("payload line 1");
		} finally {
			h.close();
		}
	});
});

describe("Kitty Ctrl+C draft clearing through the TUI", () => {
	test("clears a focused draft once and repeat/release never abort running work", () => {
		setKittyProtocolActive(true);
		const h = createHarness();
		try {
			h.ctx.clearEditor = () => {
				h.editor.setText("");
				h.ctx.pendingImages = [];
			};
			h.ctx.lastSigintTime = 0;
			h.session.isStreaming = true;
			h.editor.setText("draft message");

			h.terminal.sendInput("\x1b[99;5u");
			expect(h.editor.getText()).toBe("");
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.terminal.sendInput("\x1b[99;5:2u");
			h.terminal.sendInput("\x1b[99;5:3u");
			expect(h.spies.abort).not.toHaveBeenCalled();

			h.terminal.sendInput("\x1b[99;5u");
			expect(h.spies.abort).toHaveBeenCalledTimes(1);
			expect(h.spies.abort).toHaveBeenCalledWith(expect.objectContaining({ cause: "user_interrupt" }));
		} finally {
			setKittyProtocolActive(false);
			h.close();
		}
	});

	test("swallows idle Kitty repeat so a single press clear does not exit via double-press", async () => {
		setKittyProtocolActive(true);
		const h = createHarness();
		try {
			const clearEditor = vi.fn(() => {
				h.editor.setText("");
				h.ctx.pendingImages = [];
			});
			h.ctx.clearEditor = clearEditor;
			const shutdown = vi.fn(() => Promise.resolve());
			h.ctx.shutdown = shutdown;
			h.ctx.lastSigintTime = 0;
			h.editor.setText("draft message");

			h.terminal.sendInput("\x1b[99;5u");
			await Bun.sleep(0);
			expect(h.editor.getText()).toBe("");
			expect(clearEditor).toHaveBeenCalledTimes(1);
			expect(shutdown).not.toHaveBeenCalled();

			h.terminal.sendInput("\x1b[99;5:2u");
			h.terminal.sendInput("\x1b[99;5:3u");
			await Bun.sleep(0);
			expect(clearEditor).toHaveBeenCalledTimes(1);
			expect(shutdown).not.toHaveBeenCalled();
		} finally {
			setKittyProtocolActive(false);
			h.close();
		}
	});
});
