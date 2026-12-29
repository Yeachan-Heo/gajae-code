import { describe, expect, test } from "bun:test";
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

function makeChrome(state: { spinner: string }, width: number, height: number): TuiShellView {
	const lines = Array.from({ length: height }, () => "");
	lines[0] = `HOST-HEADER ${state.spinner}`;
	lines[1] = `SHELL-TABS ${"─".repeat(Math.max(0, width - 12))}`;
	lines[2] = `BORDER-TOP ${"─".repeat(Math.max(0, width - 12))}`;
	const mainTop = 3;
	const mainHeight = Math.max(1, height - 7);
	const mainLeft = Math.min(28, Math.max(0, width - 30));
	for (let row = mainTop; row < mainTop + mainHeight; row++) lines[row] = `ROSTER-ROW-${row}`;
	lines[Math.max(0, height - 3)] = `HOST-HINT ${"─".repeat(Math.max(0, width - 12))}`;
	lines[Math.max(0, height - 2)] = "HOST-COMPOSER-FRAME";
	lines[Math.max(0, height - 1)] = "HOST-BOTTOM";
	return {
		lines,
		mainPane: { x: mainLeft, y: mainTop, width: Math.max(1, width - mainLeft), height: mainHeight },
	};
}

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function expectAltFrameNonEmpty(viewport: string[], context: string): void {
	const text = viewport.join("\n");
	expect(text, `${context}: header`).toContain("HOST-HEADER");
	expect(text, `${context}: roster`).toContain("ROSTER-ROW-3");
	expect(text, `${context}: main pane`).toContain("main-line-");
	expect(text, `${context}: composer`).toContain("composer-marker");
}

function expectNormalFrameNonEmpty(viewport: string[], context: string): void {
	const text = viewport.join("\n");
	expect(text.trim().length, `${context}: normal screen blank`).toBeGreaterThan(0);
	expect(text, `${context}: normal content`).toMatch(/normal-main-|main-line-|cycle-|composer-marker/);
}

describe("shell lifecycle intermediate frames never go blank", () => {
	test("first enter, streaming updates and exit keep roster, main and composer populated on every frame", async () => {
		const term = new VirtualTerminal(100, 24, { isProcessTerminal: true });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const tail = new MutableLine("main-line-0");
		const composer = fixed([`composer-marker${CURSOR_MARKER}`]);
		chat.addChild(fixed(Array.from({ length: 40 }, (_, index) => `main-line-${index}`)));
		chat.addChild(tail);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(composer);
		ui.setBottomPinnedComponent(composer);
		const chrome = { spinner: "spin-0" };
		const host: TuiShellHost = {
			view: (width, height) => makeChrome(chrome, width, height),
			handleInput: () => false,
		};
		const mirror = new VirtualTerminal(100, 24, { isProcessTerminal: true });
		mirror.write(
			Array.from({ length: 24 }, (_, index) =>
				index === 0 ? "normal-main-0" : index === 23 ? "normal-composer-marker" : `normal-main-${index}`,
			).join("\r\n"),
		);
		await mirror.flush();
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		term.clearWriteLog();

		const checkNewWrites = async (alt: boolean, context: string): Promise<void> => {
			const writes = term.getWriteLog();
			term.clearWriteLog();
			for (let index = 0; index < writes.length; index++) {
				mirror.write(writes[index]!);
				await mirror.flush();
				const afterAlt = mirror.alternateScreenActive;
				const viewport = plain(mirror.getViewport());
				if (alt && afterAlt) expectAltFrameNonEmpty(viewport, `${context}#${index}`);
				if (alt && !afterAlt) expectNormalFrameNonEmpty(viewport, `${context}#${index}-normal`);
				if (!alt) expectNormalFrameNonEmpty(viewport, `${context}#${index}`);
			}
		};

		ui.enterShell(host);
		await term.flush();
		expect(term.getWriteLog()).toHaveLength(1);
		await checkNewWrites(true, "enter");
		tail.set("main-line-41");
		ui.requestRender(false, "shell-stream");
		await term.waitForRender();
		await checkNewWrites(true, "stream");
		chrome.spinner = "spin-1";
		ui.requestRender();
		await term.waitForRender();
		await checkNewWrites(true, "spinner");
		ui.exitShell({ sync: true });
		await term.flush();
		await checkNewWrites(false, "exit");
		await term.waitForRender();
		expectNormalFrameNonEmpty(plain(term.getViewport()), "post-exit viewport");
		ui.stop();
	});

	test("fast repeated open and close never exposes an empty alternate or normal frame", async () => {
		const term = new VirtualTerminal(90, 22, { isProcessTerminal: true });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const tail = new MutableLine("main-line-0");
		const composer = fixed([`composer-marker${CURSOR_MARKER}`]);
		chat.addChild(fixed(Array.from({ length: 30 }, (_, index) => `main-line-${index}`)));
		chat.addChild(tail);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(composer);
		ui.setBottomPinnedComponent(composer);
		const chrome = { spinner: "spin-0" };
		const host: TuiShellHost = {
			view: (width, height) => makeChrome(chrome, width, height),
			handleInput: () => false,
		};
		const mirror = new VirtualTerminal(90, 22, { isProcessTerminal: true });
		mirror.write(
			Array.from({ length: 22 }, (_, index) =>
				index === 0 ? "normal-main-0" : index === 21 ? "normal-composer-marker" : `normal-main-${index}`,
			).join("\r\n"),
		);
		await mirror.flush();
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		term.clearWriteLog();
		for (let cycle = 0; cycle < 5; cycle++) {
			ui.enterShell(host);
			tail.set(`cycle-${cycle}`);
			ui.exitShell({ sync: true });
		}
		await term.waitForRender();
		const writes = term.getWriteLog();
		expect(writes.length).toBeGreaterThan(0);
		for (let index = 0; index < writes.length; index++) {
			mirror.write(writes[index]!);
			await mirror.flush();
			const viewport = plain(mirror.getViewport());
			if (mirror.alternateScreenActive) expectAltFrameNonEmpty(viewport, `cycle-frame#${index}`);
			else expectNormalFrameNonEmpty(viewport, `cycle-frame#${index}`);
		}
		expectNormalFrameNonEmpty(plain(term.getViewport()), "post-cycle normal viewport");
		ui.stop();
	});

	test("resize bursts render complete frames after each size change", async () => {
		const term = new VirtualTerminal(100, 24, { isProcessTerminal: true });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		chat.addChild(fixed(Array.from({ length: 40 }, (_, index) => `main-line-${index}`)));
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(fixed([`composer-marker${CURSOR_MARKER}`]));
		ui.setBottomPinnedComponent(ui.children[1]!);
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
		term.clearWriteLog();
		const sizes: Array<[number, number]> = [
			[96, 23],
			[88, 22],
			[120, 30],
			[100, 24],
		];
		for (const [columns, rows] of sizes) {
			term.resize(columns, rows);
			ui.requestResizeRender();
			await term.flush();
			const writes = term.getWriteLog();
			term.clearWriteLog();
			expect(writes.length).toBeGreaterThan(0);
			expect(writes.join("")).toContain("\x1b[2J");
			const viewport = plain(term.getViewport());
			expectAltFrameNonEmpty(viewport, `${columns}x${rows}`);
		}
		ui.exitShell();
		await term.waitForRender();
		ui.stop();
	});
});
