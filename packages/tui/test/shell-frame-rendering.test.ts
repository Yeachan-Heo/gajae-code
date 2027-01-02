import { describe, expect, test } from "bun:test";
import { renderMetrics } from "../src/metrics";
import { type Component, Container, CURSOR_MARKER, TUI, type TuiShellHost, type TuiShellView } from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

class MutableLine implements Component {
	#line: string;
	constructor(line: string) {
		this.#line = line;
	}
	set(line: string): void {
		this.#line = line;
	}
	render(): string[] {
		return [this.#line];
	}
	invalidate(): void {}
}

class EditorLine implements Component {
	#value = "composer-value";
	set(value: string): void {
		this.#value = value;
	}
	render(): string[] {
		return [`${this.#value}${CURSOR_MARKER}`];
	}
	invalidate(): void {}
}

function makeChrome(state: { spinner: string }, width: number, height: number): TuiShellView {
	const lines = Array.from({ length: height }, () => "");
	lines[0] = `HUB-HEADER ${state.spinner}`;
	lines[1] = `SHELL-TABS ${"─".repeat(Math.max(0, width - 12))}`;
	lines[2] = `BORDER-TOP ${"─".repeat(Math.max(0, width - 12))}`;
	const mainTop = 3;
	const mainHeight = Math.max(1, height - 7);
	const mainLeft = Math.min(28, Math.max(0, width - 30));
	for (let row = mainTop; row < mainTop + mainHeight; row++) {
		lines[row] = `ROSTER-ROW-${row}`;
	}
	lines[Math.max(0, height - 3)] = `HOST-HINT ${"─".repeat(Math.max(0, width - 12))}`;
	lines[Math.max(0, height - 2)] = "HOST-COMPOSER-FRAME";
	lines[Math.max(0, height - 1)] = "HOST-BOTTOM";
	return {
		lines,
		mainPane: { x: mainLeft, y: mainTop, width: Math.max(1, width - mainLeft), height: mainHeight },
	};
}

function frameWriteCount(term: VirtualTerminal): number {
	return term.getWriteLog().length;
}

function joinedWrites(term: VirtualTerminal): string {
	return term.getWriteLog().join("");
}

describe("shell frame coalescing and incremental rendering", () => {
	test("streaming, spinner, typing and scrolling rewrite only changed rows without clears", async () => {
		const term = new VirtualTerminal(120, 30, { isProcessTerminal: true });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const history = Array.from({ length: 20_000 }, (_, index) => `hist-${index}`);
		const tail = new MutableLine("stream-0");
		const status = fixed(["status-line"]);
		const editor = new EditorLine();
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		chat.addChild(fixed(history));
		chat.addChild(tail);
		chat.addChild(status);
		ui.addChild(editor);
		ui.setBottomPinnedComponent(editor);
		const chrome = { spinner: "spin-0" };
		const host: TuiShellHost = {
			view: (width, height) => makeChrome(chrome, width, height),
			handleInput: () => false,
		};
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		term.clearWriteLog();
		ui.enterShell(host);
		await term.flush();
		const enterWrites = term.getWriteLog();
		const enterFrame = enterWrites.join("");
		expect(enterWrites).toHaveLength(1);
		expect(enterFrame).toContain("\x1b[?1049h");
		expect((enterFrame.match(/\x1b\[2J/g) ?? []).length).toBe(1);
		expect(enterFrame).toContain("HUB-HEADER spin-0");
		expect(enterFrame).toContain("ROSTER-ROW-3");
		expect(enterFrame).toContain("stream-0");
		expect(enterFrame).toContain("composer-value");
		term.clearWriteLog();

		// Streaming tail update: one visible row, no unchanged chrome rows.
		tail.set("stream-1");
		ui.requestRender(false, "shell-stream");
		await term.waitForRender();
		const streamFrame = joinedWrites(term);
		expect(frameWriteCount(term)).toBe(1);
		expect(streamFrame).not.toContain("\x1b[2J");
		expect(streamFrame).toContain("stream-1");
		expect(streamFrame).not.toContain("HUB-HEADER");
		expect(streamFrame).not.toContain("SHELL-TABS");
		expect(streamFrame).not.toContain("HOST-HINT");
		expect(streamFrame).not.toContain("hist-19000");
		term.clearWriteLog();

		// Spinner update: only the header row.
		chrome.spinner = "spin-1";
		ui.requestRender();
		await term.waitForRender();
		const spinnerFrame = joinedWrites(term);
		expect(frameWriteCount(term)).toBe(1);
		expect(spinnerFrame).not.toContain("\x1b[2J");
		expect(spinnerFrame).toContain("HUB-HEADER spin-1");
		expect(spinnerFrame).not.toContain("stream-1");
		expect(spinnerFrame).not.toContain("composer-value");
		term.clearWriteLog();

		// Typing: only the composer row and cursor move.
		editor.set("composer-typed-value");
		ui.requestRender(false, "editor.input");
		await term.waitForRender();
		const typingFrame = joinedWrites(term);
		expect(frameWriteCount(term)).toBe(1);
		expect(typingFrame).not.toContain("\x1b[2J");
		expect(typingFrame).toContain("composer-typed-value");
		expect(typingFrame).not.toContain("HUB-HEADER");
		expect(typingFrame).not.toContain("SHELL-TABS");
		expect(typingFrame).not.toContain("stream-1");
		expect(typingFrame).not.toContain("status-line");
		term.clearWriteLog();

		// Main-pane scrolling: no clear and no full-screen rewrite.
		ui.scrollViewportPages(-1);
		await term.waitForRender();
		const scrollFrame = joinedWrites(term);
		expect(scrollFrame).not.toContain("\x1b[2J");
		expect(scrollFrame).not.toContain("HUB-HEADER");
		expect(scrollFrame).not.toContain("SHELL-TABS");
		expect(scrollFrame).toContain("hist-");
		term.clearWriteLog();
		ui.shellMainViewport.followLive();
		ui.requestRender(false, "shell-follow");
		await term.waitForRender();
		term.clearWriteLog();

		// A real resize clears exactly once; a subsequent stream update does not.
		term.resize(110, 28);
		ui.requestResizeRender();
		await term.flush();
		const resizeFrame = joinedWrites(term);
		expect((resizeFrame.match(/\x1b\[2J/g) ?? []).length).toBe(1);
		expect(resizeFrame).toContain("HUB-HEADER spin-1");
		term.clearWriteLog();
		ui.requestResizeRender();
		await term.flush();
		expect(joinedWrites(term)).toBe("");
		tail.set("stream-2");
		ui.requestRender(false, "shell-stream");
		await term.waitForRender();
		const postResizeFrame = joinedWrites(term);
		expect(postResizeFrame).not.toContain("\x1b[2J");
		expect(postResizeFrame).toContain("stream-2");
		term.clearWriteLog();

		// Coalescing: a burst in one turn emits one frame.
		tail.set("stream-a");
		ui.requestRender(false, "shell-stream");
		tail.set("stream-b");
		ui.requestRender(false, "shell-stream");
		tail.set("stream-c");
		ui.requestRender(false, "shell-stream");
		await term.waitForRender();
		expect(frameWriteCount(term)).toBe(1);
		const coalesced = joinedWrites(term);
		expect(coalesced).toContain("stream-c");
		expect(coalesced).not.toContain("stream-a");
		expect(coalesced).not.toContain("stream-b");
		term.clearWriteLog();

		// Input-priority bursts also coalesce.
		editor.set("first-draft");
		ui.requestRender(false, "editor.input");
		editor.set("second-draft");
		ui.requestRender(false, "editor.input");
		editor.set("final-draft");
		ui.requestRender(false, "editor.input");
		await term.waitForRender();
		expect(frameWriteCount(term)).toBe(1);
		const typedBurst = joinedWrites(term);
		expect(typedBurst).toContain("final-draft");
		expect(typedBurst).not.toContain("first-draft");
		expect(typedBurst).not.toContain("second-draft");
		ui.exitShell();
		await term.waitForRender();
		ui.stop();
	}, 60_000);

	test("incremental shell frames hold without synchronized output", async () => {
		const previous = Bun.env.GJC_TUI_SYNCHRONIZED_OUTPUT;
		Bun.env.GJC_TUI_SYNCHRONIZED_OUTPUT = "0";
		try {
			const term = new VirtualTerminal(100, 24, { isProcessTerminal: true });
			const ui = new TUI(term, true, { widthSettleMs: 0 });
			const chat = new Container();
			const tail = new MutableLine("stream-0");
			chat.addChild(fixed(Array.from({ length: 500 }, (_, index) => `hist-${index}`)));
			chat.addChild(tail);
			ui.addChild(chat);
			ui.setViewportAnchorComponent(chat);
			const chrome = { spinner: "spin-0" };
			const host: TuiShellHost = {
				view: (width, height) => makeChrome(chrome, width, height),
				handleInput: () => false,
			};
			ui.start();
			ui.requestRender();
			await term.waitForRender();
			term.clearWriteLog();
			ui.enterShell(host);
			await term.flush();
			const enter = joinedWrites(term);
			expect(enter).not.toContain("\x1b[?2026h");
			expect(enter).not.toContain("\x1b[?2026l");
			expect((enter.match(/\x1b\[2J/g) ?? []).length).toBe(1);
			term.clearWriteLog();
			tail.set("stream-1");
			ui.requestRender(false, "shell-stream");
			await term.waitForRender();
			const frame = joinedWrites(term);
			expect(frame).not.toContain("\x1b[?2026h");
			expect(frame).not.toContain("\x1b[2J");
			expect(frame).toContain("stream-1");
			expect(frame).not.toContain("HUB-HEADER");
			expect(frame).not.toContain("SHELL-TABS");
			term.clearWriteLog();
			chrome.spinner = "spin-1";
			ui.requestRender();
			await term.waitForRender();
			const spinnerFrame = joinedWrites(term);
			expect(spinnerFrame).not.toContain("\x1b[2J");
			expect(spinnerFrame).not.toContain("stream-1");
			expect(spinnerFrame).toContain("HUB-HEADER spin-1");
			ui.exitShell();
			await term.waitForRender();
			ui.stop();
		} finally {
			if (previous === undefined) delete Bun.env.GJC_TUI_SYNCHRONIZED_OUTPUT;
			else Bun.env.GJC_TUI_SYNCHRONIZED_OUTPUT = previous;
		}
	});

	test("20000-row transcript streaming and typing stay within a small frame byte and time budget", async () => {
		const term = new VirtualTerminal(120, 30, { isProcessTerminal: true });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const history = Array.from({ length: 20_000 }, (_, index) => `hist-${index}`);
		const tail = new MutableLine("stream-0");
		const editor = new EditorLine();
		chat.addChild(fixed(history));
		chat.addChild(tail);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(editor);
		ui.setBottomPinnedComponent(editor);
		const chrome = { spinner: "spin-0" };
		const host: TuiShellHost = {
			view: (width, height) => makeChrome(chrome, width, height),
			handleInput: () => false,
		};
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		ui.enterShell(host);
		await term.flush();
		await Bun.sleep(20);
		renderMetrics.reset();
		renderMetrics.enable();
		try {
			const streamBytes: number[] = [];
			for (let i = 1; i <= 10; i++) {
				term.clearWriteLog();
				tail.set(`stream-${i}`);
				ui.requestRender(false, "shell-stream");
				await Bun.sleep(25);
				const writes = term.getWriteLog();
				streamBytes.push(writes.join("").length);
				expect(writes.join("")).not.toContain("\x1b[2J");
			}
			const streamSnapshot = renderMetrics.snapshot();
			expect(Math.max(...streamBytes)).toBeLessThan(120 * 30 * 2);
			expect(streamSnapshot.renderDurations.meanMs).toBeLessThan(250);

			const typingBytes: number[] = [];
			for (let i = 1; i <= 10; i++) {
				term.clearWriteLog();
				editor.set(`composer-${i}`);
				ui.requestRender(false, "editor.input");
				await Bun.sleep(25);
				const writes = term.getWriteLog();
				typingBytes.push(writes.join("").length);
				expect(writes.join("")).not.toContain("\x1b[2J");
			}
			expect(Math.max(...typingBytes)).toBeLessThan(1000);
			ui.exitShell();
			await term.waitForRender();
			ui.stop();
		} finally {
			renderMetrics.disable();
		}
	}, 60_000);
});
