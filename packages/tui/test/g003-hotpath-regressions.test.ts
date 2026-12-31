import { afterEach, describe, expect, it } from "bun:test";
import {
	__BoundedGenerationalCacheForTest,
	type Component,
	Container,
	Editor,
	getKeybindings,
	type Keybinding,
	type KeybindingDefinitions,
	KeybindingsManager,
	setKeybindings,
	setKittyProtocolActive,
	TUI,
	TUI_KEYBINDINGS,
} from "@gajae-code/tui";
import { defaultEditorTheme } from "./test-themes";
import { settle, VirtualTerminal } from "./virtual-terminal";

class CountingTranscript extends Container {
	renderCount = 0;

	override renderWithViewportAnchors(width: number) {
		this.renderCount += 1;
		return super.renderWithViewportAnchors(width);
	}
}

class InteractiveProbe implements Component {
	focused = false;
	value = "";

	invalidate(): void {}

	handleInput(data: string): void {
		this.value += data;
	}

	render(): string[] {
		return [`probe:${this.value}`];
	}
}

class StaticLine implements Component {
	constructor(private readonly text: string) {}

	invalidate(): void {}

	render(): string[] {
		return [this.text];
	}
}

describe("BoundedGenerationalCache", () => {
	it("enforces byte caps via rotation, rejects oversized entries, and disposes evicted items", () => {
		const disposed: Array<[string, string]> = [];
		// maxSize = 100 => halfMaxSize = 50, maxEntrySize = 40
		const cache = new __BoundedGenerationalCacheForTest<string>({
			maxSize: 100,
			maxEntrySize: 40,
			sizeCalculation: (value, key) => key.length + value.length,
			dispose: (value, key) => {
				disposed.push([key, value]);
			},
		});

		const v20 = "x".repeat(19); // key "a" (1) + 19 = 20 bytes
		cache.set("a", v20);
		cache.set("b", v20);
		expect(cache.size).toBe(2);
		expect(cache.calculatedSize).toBe(40);
		expect(disposed).toEqual([]);

		// Adding "c" (20 bytes) exceeds halfMaxSize (40 + 20 > 50): rotates a,b into previous
		cache.set("c", v20);
		cache.set("d", v20);
		expect(cache.size).toBe(4);
		expect(cache.calculatedSize).toBe(80);
		expect(disposed).toEqual([]);

		// Adding "e" rotates c,d into previous and evicts a,b from previous
		cache.set("e", v20);
		expect(cache.calculatedSize).toBeLessThanOrEqual(cache.maxSize);
		expect(cache.has("a")).toBe(false);
		expect(cache.has("b")).toBe(false);
		expect(cache.has("c")).toBe(true);
		expect(cache.has("d")).toBe(true);
		expect(cache.has("e")).toBe(true);
		expect(disposed).toEqual([
			["a", v20],
			["b", v20],
		]);

		// Oversized entry (> maxEntrySize = 40) is not stored and deletes/disposes any existing entry
		cache.set("e", "z".repeat(45));
		expect(cache.has("e")).toBe(false);
		expect(disposed).toEqual([
			["a", v20],
			["b", v20],
			["e", v20],
		]);
	});

	it("enforces entry cap via trimTo and subsequent generational rotations", () => {
		const disposed: Array<[string, string]> = [];
		const cache = new __BoundedGenerationalCacheForTest<string>({
			maxSize: 10_000,
			maxEntrySize: 100,
			sizeCalculation: (value, key) => key.length + value.length,
			dispose: (value, key) => {
				disposed.push([key, value]);
			},
		});

		// Set entry cap to 4 (halfEntryCap = 2)
		cache.trimTo(4);
		cache.set("k1", "v1");
		cache.set("k2", "v2");
		// Triggers rotation: k1,k2 -> previous; k3 -> current
		cache.set("k3", "v3");
		cache.set("k4", "v4");
		expect(cache.size).toBe(4);
		expect(disposed).toEqual([]);

		// Triggers second rotation: k1,k2 evicted and disposed
		cache.set("k5", "v5");
		expect(cache.size).toBe(3);
		expect(disposed).toEqual([
			["k1", "v1"],
			["k2", "v2"],
		]);

		// trimTo(1) evicts previous first, then current
		cache.trimTo(1);
		expect(cache.size).toBe(1);
		expect(disposed).toEqual([
			["k1", "v1"],
			["k2", "v2"],
			["k3", "v3"],
			["k4", "v4"],
		]);
	});

	it("promotes entries from previous generation on get and ensure without disposing them", () => {
		const disposed: Array<[string, string]> = [];
		const cache = new __BoundedGenerationalCacheForTest<string>({
			maxSize: 10_000,
			maxEntrySize: 100,
			sizeCalculation: (value, key) => key.length + value.length,
			dispose: (value, key) => {
				disposed.push([key, value]);
			},
		});

		cache.trimTo(4); // halfEntryCap = 2
		cache.set("a", "va");
		cache.set("b", "vb");
		// Rotate a,b -> previous
		cache.set("c", "vc");
		expect(disposed).toEqual([]);

		// Promote "a" back to current via get()
		expect(cache.get("a")).toBe("va");
		expect(disposed).toEqual([]);

		// Next insert triggers rotation: "b" (still in previous) is evicted; "a" survives in previous
		cache.set("d", "vd");
		expect(cache.has("a")).toBe(true);
		expect(cache.has("b")).toBe(false);
		expect(disposed).toEqual([["b", "vb"]]);

		// ensure() with the same value promotes from previous to current without disposing
		cache.ensure("a", "va");
		expect(disposed).toEqual([["b", "vb"]]);

		// Next rotation evicts "c" (still in previous) while "a" survives
		cache.set("e", "ve");
		expect(cache.has("a")).toBe(true);
		expect(cache.has("c")).toBe(false);
		expect(disposed).toEqual([
			["b", "vb"],
			["c", "vc"],
		]);
	});

	it("invokes dispose on overwrite, delete, and clear without double-disposing", () => {
		const disposed: Array<[string, string]> = [];
		const cache = new __BoundedGenerationalCacheForTest<string>({
			maxSize: 10_000,
			maxEntrySize: 100,
			sizeCalculation: (value, key) => key.length + value.length,
			dispose: (value, key) => {
				disposed.push([key, value]);
			},
		});
		cache.trimTo(4); // halfEntryCap = 2

		// Overwrite in current generation with same value does not dispose
		cache.set("k1", "v1");
		cache.set("k1", "v1");
		expect(disposed).toEqual([]);

		// Overwrite in current generation with different value disposes old value once
		cache.set("k1", "v2");
		expect(disposed).toEqual([["k1", "v1"]]);

		// Move k1 into previous generation, then overwrite it with v3
		cache.set("k2", "v2b");
		cache.set("k3", "v3b"); // rotates k1,k2 -> previous
		cache.set("k1", "v3"); // overwrites k1 from previous
		expect(disposed).toEqual([
			["k1", "v1"],
			["k1", "v2"],
		]);

		// Subsequent rotation must NOT double-dispose k1 (only k2 remains in previous)
		cache.set("k4", "v4");
		expect(disposed).toEqual([
			["k1", "v1"],
			["k1", "v2"],
			["k2", "v2b"],
		]);

		// delete() from previous (k3) and current (k4) invokes dispose; missing key returns false
		expect(cache.delete("missing")).toBe(false);
		expect(cache.delete("k3")).toBe(true);
		expect(cache.delete("k4")).toBe(true);
		expect(cache.delete("k4")).toBe(false);
		expect(disposed).toEqual([
			["k1", "v1"],
			["k1", "v2"],
			["k2", "v2b"],
			["k3", "v3b"],
			["k4", "v4"],
		]);

		// clear() disposes all remaining entries across both generations and resets sizes
		cache.set("k5", "v5");
		cache.clear();
		expect(cache.size).toBe(0);
		expect(cache.calculatedSize).toBe(0);
		expect(disposed).toEqual([
			["k1", "v1"],
			["k1", "v2"],
			["k2", "v2b"],
			["k3", "v3b"],
			["k4", "v4"],
			["k1", "v3"],
			["k5", "v5"],
		]);

		// Second clear() is a no-op
		cache.clear();
		expect(disposed).toHaveLength(7);
	});
});

describe("TUI.#isFocusedInViewportAnchor nested Container invalidation", () => {
	const previousViewport = Bun.env.PI_TUI_VIRTUAL_VIEWPORT;

	afterEach(() => {
		if (previousViewport === undefined) delete Bun.env.PI_TUI_VIRTUAL_VIEWPORT;
		else Bun.env.PI_TUI_VIRTUAL_VIEWPORT = previousViewport;
	});

	it("invalidates cached anchor membership when focused component moves into or out of a nested Container", async () => {
		delete Bun.env.PI_TUI_VIRTUAL_VIEWPORT;
		const term = new VirtualTerminal(80, 12);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const anchor = new CountingTranscript();
		const nested = new Container();
		const outside = new Container();
		const focused = new InteractiveProbe();
		const pinned = new StaticLine("pin");

		anchor.addChild(new StaticLine("anchor-header"));
		anchor.addChild(nested);
		outside.addChild(focused);

		tui.addChild(anchor);
		tui.addChild(outside);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(anchor);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "session:nested-anchor-focus", revision: 0n });
		tui.setFocus(focused);

		try {
			tui.start();
			await settle(term, 20);
			expect(anchor.renderCount).toBe(1);

			// 1. Focused component is outside anchor: populates cache with inside=false.
			// Keystroke takes layout render path, so anchor is NOT re-rendered.
			term.sendInput("a");
			await settle(term, 20);
			expect(focused.value).toBe("a");
			expect(anchor.renderCount).toBe(1);

			// 2. Move focused component into nested Container without mutating anchor's direct children.
			const anchorRevisionBefore = anchor.getRenderRevision();
			outside.detachChild(focused);
			nested.addChild(focused);
			expect(anchor.getRenderRevision()).toBe(anchorRevisionBefore);

			// Next keystroke must observe inside=true and take full render path, re-rendering anchor.
			term.sendInput("b");
			await settle(term, 20);
			expect(focused.value).toBe("ab");
			expect(anchor.renderCount).toBe(2);
			expect(term.getViewport().join("\n")).toContain("probe:ab");

			// 3. Detach focused component from nested Container without mutating anchor's direct children.
			nested.detachChild(focused);
			outside.addChild(focused);
			expect(anchor.getRenderRevision()).toBe(anchorRevisionBefore);

			// Next keystroke must observe inside=false and take layout render path (no anchor re-render).
			term.sendInput("c");
			await settle(term, 20);
			expect(focused.value).toBe("abc");
			expect(anchor.renderCount).toBe(2);
			expect(term.getViewport().join("\n")).toContain("probe:abc");

			// 4. Re-add via replaceChildren on nested Container and detach via detachAll.
			outside.detachChild(focused);
			nested.replaceChildren([focused]);
			expect(anchor.getRenderRevision()).toBe(anchorRevisionBefore);

			term.sendInput("d");
			await settle(term, 20);
			expect(focused.value).toBe("abcd");
			expect(anchor.renderCount).toBe(3);

			nested.detachAll();
			outside.addChild(focused);
			term.sendInput("e");
			await settle(term, 20);
			expect(focused.value).toBe("abcde");
			expect(anchor.renderCount).toBe(3);
		} finally {
			tui.stop();
		}
	});

	it("invalidates cached anchor membership for direct Container.children mutations", async () => {
		delete Bun.env.PI_TUI_VIRTUAL_VIEWPORT;
		const term = new VirtualTerminal(80, 12);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const anchor = new CountingTranscript();
		const nested = new Container();
		const outside = new Container();
		const focused = new InteractiveProbe();
		const pinned = new StaticLine("pin");

		anchor.addChild(new StaticLine("anchor-header"));
		anchor.addChild(nested);
		outside.addChild(focused);

		tui.addChild(anchor);
		tui.addChild(outside);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(anchor);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "session:direct-anchor-focus", revision: 0n });
		tui.setFocus(focused);

		try {
			tui.start();
			await settle(term, 20);
			expect(anchor.renderCount).toBe(1);

			term.sendInput("a");
			await settle(term, 20);
			expect(focused.value).toBe("a");
			expect(anchor.renderCount).toBe(1);

			// Direct nested-array reparenting into the anchor must invalidate the cached membership.
			const outsideIndex = outside.children.indexOf(focused);
			if (outsideIndex === -1) throw new Error("expected focused outside anchor");
			outside.children.splice(outsideIndex, 1);
			nested.children.push(focused);

			term.sendInput("b");
			await settle(term, 20);
			expect(focused.value).toBe("ab");
			expect(anchor.renderCount).toBe(2);
			expect(term.getViewport().join("\n")).toContain("probe:ab");

			// Direct splice/push reparenting back out must invalidate the cached membership again.
			const nestedIndex = nested.children.indexOf(focused);
			if (nestedIndex === -1) throw new Error("expected focused inside anchor");
			nested.children.splice(nestedIndex, 1);
			outside.children.push(focused);

			term.sendInput("c");
			await settle(term, 20);
			expect(focused.value).toBe("abc");
			expect(anchor.renderCount).toBe(2);
			expect(term.getViewport().join("\n")).toContain("probe:abc");

			// Replacing the child array directly is also a tracked structural mutation.
			nested.children = [focused];
			outside.children = [];
			term.sendInput("d");
			await settle(term, 20);
			expect(focused.value).toBe("abcd");
			expect(anchor.renderCount).toBe(3);
			expect(term.getViewport().join("\n")).toContain("probe:abcd");
		} finally {
			tui.stop();
		}
	});
});

describe("Editor undo stack cap and printable-ASCII fast-path parity", () => {
	const originalKeybindings = getKeybindings();

	afterEach(() => {
		setKeybindings(originalKeybindings);
	});

	it("caps the undo stack at 200 entries by evicting the oldest snapshots", () => {
		const editor = new Editor(defaultEditorTheme);
		const totalEdits = 210;
		const alphabet = "abcdefghijklmnopqrstuvwxyz";
		let expectedFull = "";
		for (let i = 0; i < totalEdits; i++) {
			const ch = alphabet[i % alphabet.length]!;
			editor.handleInput(ch);
			expectedFull += ch;
		}
		expect(editor.getText()).toBe(expectedFull);

		// Undo 205 times (more than the 200-entry cap); ctrl+_ is "\x1f"
		for (let i = 0; i < 205; i++) {
			editor.handleInput("\x1f");
		}
		// Exactly 200 edits were undone, leaving the oldest 10 characters whose snapshots were evicted
		expect(editor.getText()).toBe(expectedFull.slice(0, 10));
	});

	it("dispatches custom-bound printable ASCII keys while keeping unbound printable keys on the fast path", () => {
		const customKb = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.editor.cursorLineStart": "x",
			"tui.editor.cursorLineEnd": "shift+a",
			"tui.editor.deleteCharBackward": "space",
		});
		setKeybindings(customKb);

		const editor = new Editor(defaultEditorTheme);
		editor.handleInput("h");
		editor.handleInput("i");
		expect(editor.getText()).toBe("hi");

		// "x" is bound to cursorLineStart, so it moves cursor to col 0 instead of inserting "x"
		editor.handleInput("x");
		editor.handleInput("!");
		expect(editor.getText()).toBe("!hi");

		// "shift+a" ("A") is bound to cursorLineEnd, so it moves cursor to end instead of inserting "A"
		editor.handleInput("A");
		editor.handleInput("B"); // unbound uppercase inserts normally
		expect(editor.getText()).toBe("!hiB");

		// "space" (" ") is bound to deleteCharBackward, so it deletes "B" instead of inserting " "
		editor.handleInput(" ");
		expect(editor.getText()).toBe("!hi");
	});
});

describe("KeybindingsManager.hasAnyMatch parity", () => {
	afterEach(() => {
		setKittyProtocolActive(false);
	});

	function assertHasAnyMatchParity(
		kb: KeybindingsManager,
		definitions: KeybindingDefinitions,
		inputs: readonly string[],
	): void {
		const allIds = Object.keys(definitions) as Keybinding[];
		for (const data of inputs) {
			const expected = allIds.some(id => kb.matches(data, id));
			expect(kb.hasAnyMatch(data)).toBe(expected);
		}
	}

	it("matches matches() across printable ASCII, space, shift+a, ESC/Kitty sequences, and custom remappings", () => {
		const sampleInputs = [
			"",
			"a",
			"z",
			"A",
			"Z",
			" ",
			"?",
			"_",
			"\x01", // ctrl+a
			"\x08", // backspace / ctrl+backspace
			"\x1b", // escape
			"\x1b[A", // up
			"\x1b[B", // down
			"\x1b[97;5u", // kitty ctrl+a
			"\x1b[68;6u", // kitty shift+ctrl+d
			"\x1b[32;1u", // kitty space
			"\x1b[97;2u", // kitty shift+a
			"\x1b[63;2u", // kitty shift+?
			"\x1b[99;9u", // unbound kitty sequence
			"é", // non-ASCII single code unit
		];

		// Default TUI keybindings
		const defaultKb = new KeybindingsManager(TUI_KEYBINDINGS);
		assertHasAnyMatchParity(defaultKb, TUI_KEYBINDINGS, sampleInputs);
		expect(defaultKb.hasAnyMatch("a")).toBe(false);
		expect(defaultKb.hasAnyMatch(" ")).toBe(false);
		expect(defaultKb.hasAnyMatch("A")).toBe(false);
		expect(defaultKb.hasAnyMatch("\x1b[A")).toBe(true);

		// Custom bindings covering space, shift+a, lowercase printable, shifted symbol, and remapped ESC
		const remappedKb = new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.editor.cursorUp": "space",
			"tui.select.up": "shift+a",
			"tui.editor.cursorDown": "z",
			"tui.editor.undo": "?",
		});
		assertHasAnyMatchParity(remappedKb, TUI_KEYBINDINGS, sampleInputs);
		expect(remappedKb.hasAnyMatch(" ")).toBe(true);
		expect(remappedKb.hasAnyMatch("A")).toBe(true);
		expect(remappedKb.hasAnyMatch("a")).toBe(false);
		expect(remappedKb.hasAnyMatch("z")).toBe(true);
		expect(remappedKb.hasAnyMatch("?")).toBe(true);
		// "up" was remapped on both cursorUp and select.up, so "\x1b[A" is now unbound
		expect(remappedKb.hasAnyMatch("\x1b[A")).toBe(false);

		// Verify parity with Kitty keyboard protocol active as well
		setKittyProtocolActive(true);
		assertHasAnyMatchParity(defaultKb, TUI_KEYBINDINGS, sampleInputs);
		assertHasAnyMatchParity(remappedKb, TUI_KEYBINDINGS, sampleInputs);
	});
});
