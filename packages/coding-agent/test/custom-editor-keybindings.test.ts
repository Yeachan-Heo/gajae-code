import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AutocompleteProvider, parseKey, setKittyProtocolActive } from "@gajae-code/tui";
import { defaultEditorTheme } from "../../tui/test/test-themes";
import {
	defaultClipboardPasteImageKeysForPlatform,
	defaultMessageQueueKeysForPlatform,
	KEYBINDINGS,
} from "../src/config/keybindings";
import { CustomEditor } from "../src/modes/components/custom-editor";

function ctrl(key: string): string {
	return String.fromCharCode(key.toLowerCase().charCodeAt(0) & 31);
}

function inputForKey(key: string): string {
	switch (key) {
		case "alt+q":
			return "\x1bq";
		case "alt+p":
			return "\x1bp";
		case "alt+enter":
			return "\x1b\r";
		default:
			throw new Error(`Unsupported test key: ${key}`);
	}
}

function createEditor() {
	return new CustomEditor(defaultEditorTheme);
}

async function flushMicrotasks(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i++) await Promise.resolve();
}

afterEach(() => {
	vi.useRealTimers();
	setKittyProtocolActive(false);
});

describe("CustomEditor command palette keybinding", () => {
	it("routes Ctrl+P to the command palette instead of model cycling", () => {
		const editor = createEditor();
		const onOpenCommandPalette = vi.fn();
		const onCycleModelForward = vi.fn();
		editor.onOpenCommandPalette = onOpenCommandPalette;
		editor.onCycleModelForward = onCycleModelForward;

		editor.handleInput(ctrl("p"));

		expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
		expect(onCycleModelForward).not.toHaveBeenCalled();
	});

	it("routes a remapped palette binding through the same editor action", () => {
		const editor = createEditor();
		const onOpenCommandPalette = vi.fn();
		editor.onOpenCommandPalette = onOpenCommandPalette;
		editor.setActionKeys("app.commandPalette.open", ["alt+p"]);

		editor.handleInput(inputForKey("alt+p"));

		expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
	});

	it("moves model cycling to Alt+N by default", () => {
		const editor = createEditor();
		const onCycleModelForward = vi.fn();
		editor.onCycleModelForward = onCycleModelForward;

		editor.handleInput("\x1bn");

		expect(KEYBINDINGS["app.model.cycleForward"].defaultKeys).toBe("alt+n");
		expect(onCycleModelForward).toHaveBeenCalledTimes(1);
	});

	it("opens the slash command autocomplete surface from an empty prompt", async () => {
		const editor = createEditor();
		editor.setAutocompleteProvider({
			async getSuggestions() {
				return { items: [{ value: "new", label: "new", description: "Start a new session" }], prefix: "/" };
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		} satisfies AutocompleteProvider);
		editor.onOpenCommandPalette = () => editor.handleInput("/");

		editor.handleInput(ctrl("p"));
		await Bun.sleep(0);

		expect(editor.getText()).toBe("/");
		expect(editor.isShowingAutocomplete()).toBe(true);
	});
});

describe("CustomEditor temporary model selector keybinding", () => {
	it("triggers the temporary selector from a remapped action key instead of Alt+P", () => {
		const editor = createEditor();
		const onSelectModelTemporary = vi.fn();
		editor.onSelectModelTemporary = onSelectModelTemporary;
		editor.setActionKeys("app.model.selectTemporary", ["ctrl+y"]);

		editor.handleInput(ctrl("y"));
		expect(onSelectModelTemporary).toHaveBeenCalledTimes(1);

		editor.handleInput("\x1bp");
		expect(onSelectModelTemporary).toHaveBeenCalledTimes(1);
	});

	it("removes the default Alt+P shortcut when the action is disabled", () => {
		const editor = createEditor();
		const onSelectModelTemporary = vi.fn();
		editor.onSelectModelTemporary = onSelectModelTemporary;

		editor.handleInput("\x1bp");
		expect(onSelectModelTemporary).toHaveBeenCalledTimes(1);

		editor.setActionKeys("app.model.selectTemporary", []);
		editor.handleInput("\x1bp");
		expect(onSelectModelTemporary).toHaveBeenCalledTimes(1);
	});
});

describe("CustomEditor queue keybinding", () => {
	it("triggers explicit queue from the configured action key", () => {
		const editor = createEditor();
		const onQueue = vi.fn();
		editor.onQueue = onQueue;

		editor.handleInput(inputForKey(defaultMessageQueueKeysForPlatform()));

		expect(onQueue).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});

	it("parses and dispatches macOS Option queue and dequeue sequences", () => {
		const inputs = [
			{ data: "\x1bq", key: "alt+q" },
			{ data: "\x1b\x1b[A", key: "alt+up" },
			{ data: "\x1b\x1b[B", key: "alt+down" },
			{ data: "\x1b[1;3A", key: "alt+up" },
			{ data: "\x1b[1;3B", key: "alt+down" },
		] as const;
		for (const { data, key } of inputs) expect(parseKey(data)).toBe(key);

		const editor = createEditor();
		const onQueue = vi.fn();
		const onDequeue = vi.fn();
		editor.onQueue = onQueue;
		editor.onDequeue = onDequeue;
		editor.setActionKeys("app.message.queue", ["alt+q"]);
		editor.setActionKeys("app.message.dequeue", ["alt+up", "alt+down"]);

		for (const { data } of inputs) editor.handleInput(data);

		expect(onQueue).toHaveBeenCalledTimes(1);
		expect(onDequeue).toHaveBeenCalledTimes(4);
		expect(editor.getText()).toBe("");
	});

	it("triggers explicit queue from legacy Alt+LF terminals", () => {
		const editor = createEditor();
		const onQueue = vi.fn();
		editor.onQueue = onQueue;
		editor.setActionKeys("app.message.queue", ["alt+enter"]);

		editor.handleInput("\x1b\n");

		expect(onQueue).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});

	it("keeps Ctrl+Enter as a multiline newline chord", () => {
		const editor = createEditor();
		const onQueue = vi.fn();
		const onSubmit = vi.fn();
		editor.onQueue = onQueue;
		editor.onSubmit = onSubmit;

		editor.handleInput("a");
		editor.handleInput("\x1b[13;5u");

		expect(onQueue).not.toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("a\n");
	});

	it("keeps macOS Option+Enter legacy CR sequence as newline when queue uses Alt+Q", () => {
		const editor = createEditor();
		const onQueue = vi.fn();
		const onSubmit = vi.fn();
		editor.onQueue = onQueue;
		editor.onSubmit = onSubmit;
		editor.setActionKeys("app.message.queue", [defaultMessageQueueKeysForPlatform("darwin")]);

		editor.handleInput("a");
		editor.handleInput("\x1b\r");

		expect(onQueue).not.toHaveBeenCalled();
		expect(onSubmit).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("a\n");
	});

	it("submits plain Enter", () => {
		const editor = createEditor();
		const onSubmit = vi.fn();
		editor.onSubmit = onSubmit;

		editor.handleInput("a");
		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("a");
		expect(editor.getText()).toBe("");
	});

	it("keeps Ctrl+Enter as newline without routing slash command completion", () => {
		const editor = createEditor();
		const onSubmit = vi.fn();
		editor.onSubmit = onSubmit;
		editor.setAutocompleteProvider({
			async getSuggestions() {
				return null;
			},
			applyCompletion(_lines, cursorLine, _cursorCol, _item, _prefix) {
				return { lines: ["/model"], cursorLine, cursorCol: "/model".length };
			},
			trySyncSlashCompletion(textBeforeCursor) {
				return textBeforeCursor === "/mo" ? { items: [{ value: "/model", label: "/model" }], prefix: "/mo" } : null;
			},
		} satisfies AutocompleteProvider);

		editor.handleInput("/mo");
		editor.handleInput("\x1b[13;5u");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("/mo\n");
	});

	it("keeps Shift+Enter as the multiline newline chord", () => {
		const editor = createEditor();
		const onSubmit = vi.fn();
		editor.onSubmit = onSubmit;

		editor.handleInput("a");
		editor.handleInput("\x1b[13;2u");
		editor.handleInput("b");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("a\nb");
	});

	it("supports remapping the explicit queue key when Alt+Enter is unavailable", () => {
		const editor = createEditor();
		const onQueue = vi.fn();
		editor.onQueue = onQueue;
		editor.setActionKeys("app.message.queue", ["alt+q"]);

		editor.handleInput("\x1b\r");
		expect(onQueue).not.toHaveBeenCalled();

		editor.handleInput("\x1bq");
		expect(onQueue).toHaveBeenCalledTimes(1);
	});
});
describe("CustomEditor viewport paging", () => {
	it("routes PageUp and PageDown to transcript scrolling instead of prompt history", () => {
		const editor = createEditor();
		const onViewportPageScroll = vi.fn((_direction: -1 | 1) => undefined);
		editor.onViewportPageScroll = onViewportPageScroll;
		editor.addToHistory("previous prompt");

		editor.handleInput("\x1b[5~");
		editor.handleInput("\x1b[6~");

		expect(onViewportPageScroll).toHaveBeenNthCalledWith(1, -1);
		expect(onViewportPageScroll).toHaveBeenNthCalledWith(2, 1);
		expect(editor.getText()).toBe("");
	});

	it("keeps PageUp and PageDown available to autocomplete lists", async () => {
		const editor = createEditor();
		const onViewportPageScroll = vi.fn((_direction: -1 | 1) => undefined);
		editor.onViewportPageScroll = onViewportPageScroll;
		editor.setAutocompleteProvider({
			async getSuggestions() {
				return {
					items: [
						{ value: "alpha", label: "alpha" },
						{ value: "beta", label: "beta" },
					],
					prefix: "/",
				};
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		} satisfies AutocompleteProvider);

		editor.handleInput("/");
		await Bun.sleep(0);
		editor.handleInput("\x1b[5~");
		editor.handleInput("\x1b[6~");

		expect(editor.isShowingAutocomplete()).toBe(true);
		expect(onViewportPageScroll).not.toHaveBeenCalled();
	});

	it("returns the transcript viewport to live output before regular input", () => {
		const editor = createEditor();
		const onViewportFollowLive = vi.fn();
		editor.onViewportFollowLive = onViewportFollowLive;

		editor.handleInput("a");

		expect(onViewportFollowLive).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("a");
	});
});

describe("CustomEditor pasteImage platform defaults", () => {
	it.each([
		["darwin", "super+v", "\x1b[118;9u"],
		["darwin", "ctrl+v", ctrl("v")],
		["win32", "ctrl+v", ctrl("v")],
		["win32", "alt+v", "\x1bv"],
	] as const)("intercepts %s %s as image paste", (platform, _key, data) => {
		const editor = createEditor();
		const onPasteImage = vi.fn();
		editor.onPasteImage = onPasteImage;
		editor.setActionKeys("app.clipboard.pasteImage", defaultClipboardPasteImageKeysForPlatform(platform));
		setKittyProtocolActive(data.startsWith("\x1b["));

		editor.handleInput(data);

		expect(onPasteImage).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});

	it.each([
		["darwin", "super+v", "\x1b[12621;9u"],
		["darwin", "ctrl+v", "\x1b[12621;5u"],
		["win32", "ctrl+v", "\x1b[12621;5u"],
		["win32", "alt+v", "\x1b[12621;3u"],
	] as const)("maps the Korean Dubeolsik V key for %s %s", (platform, _key, data) => {
		const editor = createEditor();
		const onPasteImage = vi.fn();
		editor.onPasteImage = onPasteImage;
		editor.setActionKeys("app.clipboard.pasteImage", defaultClipboardPasteImageKeysForPlatform(platform));
		setKittyProtocolActive(true);

		editor.handleInput(data);

		expect(onPasteImage).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});
});

describe("CustomEditor bracketed paste interception", () => {
	it("does not retain a standalone Escape as a possible paste prefix", () => {
		const editor = createEditor();
		const onEscape = vi.fn();
		editor.onEscape = onEscape;
		editor.onPasteText = vi.fn(() => false);

		editor.handleInput("\x1b");

		expect(onEscape).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
	});
	it("lets coding-agent consume pasted content before the base editor stores it", async () => {
		const editor = createEditor();
		const onPasteText = vi.fn(() => true);
		editor.onPasteText = onPasteText;

		editor.handleInput("\x1b[200~/tmp/clipboard-2026-06-04-120441-CAC144E7.png\x1b[201~");
		await Bun.sleep(0);

		expect(onPasteText).toHaveBeenCalledWith(
			"/tmp/clipboard-2026-06-04-120441-CAC144E7.png",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(editor.getText()).toBe("");
	});

	it("falls back to normal paste handling when coding-agent does not consume it", async () => {
		const editor = createEditor();
		const onPasteText = vi.fn(() => false);
		editor.onPasteText = onPasteText;

		editor.handleInput("\x1b[200~hello\x1b[201~");
		await Bun.sleep(0);

		expect(onPasteText).toHaveBeenCalledWith("hello", expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(editor.getText()).toBe("hello");
	});

	it("processes leading command text before a split bracketed paste marker", async () => {
		const editor = createEditor();
		const observedDrafts: string[] = [];
		editor.onPasteText = vi.fn(() => {
			observedDrafts.push(editor.getText());
			return false;
		});

		editor.handleInput("!command \x1b[20");
		expect(editor.getText()).toBe("");
		editor.handleInput("0~/tmp/one.png /tmp/two.png\x1b[201~ tail");
		await Bun.sleep(0);

		expect(observedDrafts).toEqual(["!command "]);
		expect(editor.getText()).toBe("!command /tmp/one.png /tmp/two.png tail");
	});

	it("follows live before dispatching an async consumed paste and replays later input afterward", async () => {
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		const trace: string[] = [];
		editor.handleInput("before ");
		editor.onViewportFollowLive = () => trace.push("follow");
		editor.onPasteText = () => {
			trace.push("paste");
			return pasteDecision.promise;
		};

		editor.handleInput("\x1b[200~/tmp/clipboard-2026-06-04-120441-CAC144E7.png\x1b[201~");
		editor.handleInput("after");

		expect(editor.getText()).toBe("before ");
		expect(trace).toEqual(["follow", "paste"]);

		pasteDecision.resolve(true);
		await Bun.sleep(0);

		expect(editor.getText()).toBe("before after");
		expect(trace).toEqual(["follow", "paste", "follow"]);
	});

	it("follows live before dispatching an async unconsumed paste and replays paste before later input", async () => {
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		const trace: string[] = [];
		editor.handleInput("before ");
		editor.onViewportFollowLive = () => trace.push("follow");
		editor.onPasteText = () => {
			trace.push("paste");
			return pasteDecision.promise;
		};

		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput("after");

		expect(editor.getText()).toBe("before ");
		expect(trace).toEqual(["follow", "paste"]);

		pasteDecision.resolve(false);
		await Bun.sleep(0);

		expect(editor.getText()).toBe("before middle after");
		expect(trace).toEqual(["follow", "paste", "follow"]);
	});

	it("aborts timed-out paste handling, restores exact input, and ignores late completion", async () => {
		vi.useFakeTimers();
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		const onPastePendingInputCleared = vi.fn();
		let pasteSignal: AbortSignal | undefined;
		let committed = false;
		editor.onPasteText = vi.fn(async (_text, context) => {
			pasteSignal = context.signal;
			await pasteDecision.promise;
			return context.commit(() => {
				committed = true;
				return true;
			});
		});
		editor.onPastePendingInputCleared = onPastePendingInputCleared;

		editor.handleInput("before ");
		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput("after");

		expect(editor.getText()).toBe("before ");
		vi.advanceTimersByTime(5_000);

		expect(pasteSignal?.aborted).toBe(true);
		expect(onPastePendingInputCleared).toHaveBeenCalledWith("timeout", 1);
		expect(editor.getText()).toBe("before middle after");

		pasteDecision.resolve(true);
		await Promise.resolve();
		expect(committed).toBe(false);
		expect(editor.getText()).toBe("before middle after");
	});

	it("aborts at the input queue bound and restores every bounded input event", async () => {
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		const onPastePendingInputCleared = vi.fn();
		let pasteSignal: AbortSignal | undefined;
		editor.onPasteText = vi.fn((_text, context) => {
			pasteSignal = context.signal;
			return pasteDecision.promise;
		});
		editor.onPastePendingInputCleared = onPastePendingInputCleared;

		editor.handleInput("before ");
		editor.handleInput("\x1b[200~middle \x1b[201~");
		const queued = Array.from({ length: 65 }, (_, index) => `queued-${index} `);
		for (const input of queued) editor.handleInput(input);

		expect(pasteSignal?.aborted).toBe(true);
		expect(onPastePendingInputCleared).toHaveBeenCalledWith("queue-limit", 65);
		expect(editor.getText()).toBe(`before middle ${queued.join("")}`);

		pasteDecision.resolve(true);
		await Bun.sleep(0);
		expect(editor.getText()).toBe(`before middle ${queued.join("")}`);
	});

	it("aborts before retaining a queued input event above the aggregate byte bound", async () => {
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		const onPastePendingInputCleared = vi.fn();
		let pasteSignal: AbortSignal | undefined;
		editor.onPasteText = vi.fn((_text, context) => {
			pasteSignal = context.signal;
			return pasteDecision.promise;
		});
		editor.onPastePendingInputCleared = onPastePendingInputCleared;
		const oversizedInput = "x".repeat(256 * 1024 + 1);

		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput(oversizedInput);

		expect(pasteSignal?.aborted).toBe(true);
		expect(onPastePendingInputCleared).toHaveBeenCalledWith("queue-limit", 1);
		expect(editor.getText()).toBe(`middle ${oversizedInput}`);
	});

	it("rejects oversized trailing input coalesced with the completed paste frame", () => {
		const editor = createEditor();
		const onPasteText = vi.fn(() => true);
		const onPastePendingInputCleared = vi.fn();
		editor.onPasteText = onPasteText;
		editor.onPastePendingInputCleared = onPastePendingInputCleared;
		const oversizedRemaining = "x".repeat(256 * 1024 + 1);

		editor.handleInput(`\x1b[200~middle \x1b[201~${oversizedRemaining}`);

		expect(onPasteText).not.toHaveBeenCalled();
		expect(onPastePendingInputCleared).toHaveBeenCalledWith("queue-limit", 1);
		expect(editor.getText()).toBe(`middle ${oversizedRemaining}`);
	});

	it("aborts pending async paste state when disposed and ignores late completion", async () => {
		const editor = createEditor();
		const pasteDecision = Promise.withResolvers<boolean>();
		let pasteSignal: AbortSignal | undefined;
		editor.onPasteText = vi.fn((_text, context) => {
			pasteSignal = context.signal;
			return pasteDecision.promise;
		});

		editor.handleInput("before ");
		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput("after");
		editor.dispose();

		expect(pasteSignal?.aborted).toBe(true);
		pasteDecision.resolve(false);
		await Bun.sleep(0);
		expect(editor.getText()).toBe("before ");
	});

	it("pauses the paste watchdog while waitForChoice waits past 5s and commits afterward", async () => {
		vi.useFakeTimers();
		const editor = createEditor();
		const choice = Promise.withResolvers<string>();
		const onPastePendingInputCleared = vi.fn();
		let pasteSignal: AbortSignal | undefined;
		const startChoice = vi.fn(() => choice.promise);
		editor.onPasteText = vi.fn(async (_text, context) => {
			pasteSignal = context.signal;
			const selection = await context.waitForChoice(startChoice);
			if (selection !== "attach") return false;
			return context.commit(() => {
				editor.insertText("attached ");
				return true;
			});
		});
		editor.onPastePendingInputCleared = onPastePendingInputCleared;

		editor.handleInput("before ");
		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput("after");

		expect(startChoice).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(30_000);
		expect(pasteSignal?.aborted).toBe(false);
		expect(onPastePendingInputCleared).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("before ");

		choice.resolve("attach");
		await flushMicrotasks();

		expect(editor.getText()).toBe("before attached after");
		expect(onPastePendingInputCleared).not.toHaveBeenCalled();
	});

	it.each(["resolved", "thrown"])("restores the watchdog after a %s selector", async result => {
		vi.useFakeTimers();
		const editor = createEditor();
		const choice = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		const work = Promise.withResolvers<boolean>();
		const cleared = vi.fn();
		editor.onPastePendingInputCleared = cleared;
		editor.onPasteText = async (_, context) => {
			try {
				await context.waitForChoice(() => {
					if (result === "thrown") throw new Error("selector failed");
					return choice.promise;
				});
			} catch (error) {
				expect(error).toMatchObject({ message: "selector failed" });
			}
			resumed.resolve();
			return work.promise;
		};
		editor.handleInput("\x1b[200~middle \x1b[201~");
		editor.handleInput("after");
		if (result === "resolved") vi.advanceTimersByTime(10000);
		choice.resolve();
		await resumed.promise;
		vi.advanceTimersByTime(4999);
		expect(cleared).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(cleared).toHaveBeenCalledWith("timeout", 1);
		expect(editor.getText()).toBe("middle after");
		work.resolve(true);
	});

	it("ignores a late choice result after cancellation and keeps a replacement paste paused", async () => {
		vi.useFakeTimers();
		const editor = createEditor();
		const firstChoice = Promise.withResolvers<boolean>();
		const secondChoice = Promise.withResolvers<boolean>();
		let firstSignal: AbortSignal | undefined;
		let secondSignal: AbortSignal | undefined;
		let firstCommitted = false;
		editor.onPasteText = vi.fn(async (text, context) => {
			if (text === "first ") {
				firstSignal = context.signal;
				await context.waitForChoice(() => firstChoice.promise);
				return context.commit(() => {
					firstCommitted = true;
					return true;
				});
			}
			secondSignal = context.signal;
			await context.waitForChoice(() => secondChoice.promise);
			return context.commit(() => true);
		});

		editor.handleInput("before ");
		editor.handleInput("\x1b[200~first \x1b[201~");
		vi.advanceTimersByTime(10_000);
		expect(firstSignal?.aborted).toBe(false);

		const queued = Array.from({ length: 65 }, (_, index) => `q${index} `);
		for (const input of queued) editor.handleInput(input);
		expect(firstSignal?.aborted).toBe(true);
		expect(editor.getText()).toBe(`before first ${queued.join("")}`);

		editor.handleInput("\x1b[200~second \x1b[201~");
		vi.advanceTimersByTime(10_000);
		expect(secondSignal?.aborted).toBe(false);

		firstChoice.resolve(true);
		await flushMicrotasks();
		expect(firstCommitted).toBe(false);
		expect(secondSignal?.aborted).toBe(false);

		vi.advanceTimersByTime(10_000);
		expect(secondSignal?.aborted).toBe(false);
		secondChoice.resolve(true);
		await flushMicrotasks();
		expect(editor.getText()).toBe(`before first ${queued.join("")}`);
	});

	it("does not re-arm the watchdog when a pending choice resolves after dispose", async () => {
		vi.useFakeTimers();
		const editor = createEditor();
		const choice = Promise.withResolvers<boolean>();
		const onPastePendingInputCleared = vi.fn();
		let pasteSignal: AbortSignal | undefined;
		let committed = false;
		editor.onPasteText = vi.fn(async (_text, context) => {
			pasteSignal = context.signal;
			await context.waitForChoice(() => choice.promise);
			return context.commit(() => {
				committed = true;
				return true;
			});
		});
		editor.onPastePendingInputCleared = onPastePendingInputCleared;

		editor.handleInput("\x1b[200~middle \x1b[201~");
		vi.advanceTimersByTime(10_000);
		expect(pasteSignal?.aborted).toBe(false);
		editor.dispose();
		expect(pasteSignal?.aborted).toBe(true);

		choice.resolve(true);
		await flushMicrotasks();
		vi.advanceTimersByTime(10_000);
		expect(committed).toBe(false);
		expect(onPastePendingInputCleared).not.toHaveBeenCalled();
	});
});
