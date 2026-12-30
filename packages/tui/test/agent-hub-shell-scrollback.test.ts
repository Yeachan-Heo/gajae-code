import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Terminal, TerminalAppearance } from "../src/terminal";
import { type Component, Container, CURSOR_MARKER, TUI, type TuiShellHost, type TuiShellView } from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

class FullWidthLine implements Component {
	constructor(private readonly ch: string = "─") {}
	render(width: number): string[] {
		return [this.ch.repeat(Math.max(1, width))];
	}
	invalidate() {}
}

class WrappedLines implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		const w = Math.max(1, width);
		const out: string[] = [];
		for (const line of this.lines) {
			let chunk = "";
			let used = 0;
			for (const ch of line) {
				const cw = Bun.stringWidth(ch);
				if (used > 0 && used + cw > w) {
					out.push(chunk);
					chunk = "";
					used = 0;
				}
				chunk += ch;
				used += cw;
			}
			out.push(chunk);
		}
		return out;
	}
	invalidate() {}
}

function combined(term: VirtualTerminal): string[] {
	const all = plain(term.getScrollBuffer());
	return [...all.slice(0, -term.rows), ...plain(term.getViewport())];
}

function markerProblems(term: VirtualTerminal, markers: string[]): string[] {
	const joined = combined(term).join("\n");
	const problems: string[] = [];
	let previousPosition = -1;
	for (const marker of markers) {
		const first = joined.indexOf(marker);
		const second = first < 0 ? -1 : joined.indexOf(marker, first + 1);
		if (first < 0) problems.push(`missing-${marker}`);
		else if (second >= 0) problems.push(`duplicate-${marker}`);
		else if (first < previousPosition) problems.push(`order-${marker}`);
		previousPosition = first;
	}
	return problems;
}

function makeShellHost(): TuiShellHost {
	return {
		view(width: number, height: number): TuiShellView {
			return {
				lines: Array.from({ length: height }, (_, i) => `chrome-${i}`.slice(0, width)),
				mainPane: { x: 0, y: 0, width, height },
			};
		},
		handleInput: () => false,
	};
}

async function waitForShellRender(term: VirtualTerminal | GhosttyHostTerminal): Promise<void> {
	await term.waitForRender();
}

class GhosttyPrimaryTerminal extends VirtualTerminal {
	override readonly resizeReflow: Terminal["resizeReflow"] = "all";
	readonly resizeAnchor = "bottom" as const;
	constructor(cols: number, rows: number) {
		super(cols, rows, { isProcessTerminal: true, reflowCursorLine: true });
	}
}

function cursorScreen(t: VirtualTerminal): { row: number; col: number } {
	const total = t.getScrollBuffer().length;
	const pos = t.getCursorPosition();
	return { row: Math.max(0, Math.min(t.rows - 1, pos.row - (total - t.rows))), col: pos.col };
}

async function ghosttyHeight(t: VirtualTerminal, newRows: number): Promise<void> {
	const oldRows = t.rows;
	if (newRows === oldRows) return;
	const cur = cursorScreen(t);
	const pos = t.getCursorPosition();
	if (newRows < oldRows) {
		const delta = oldRows - newRows;
		const viewport = t.getViewport().map(line => line.trimEnd());
		let blank = 0;
		for (let index = viewport.length - 1; index > cur.row && blank < delta && viewport[index] === ""; index--)
			blank++;
		const scroll = delta - blank;
		if (scroll > 0) {
			t.write(`\x1b[${oldRows};1H${"\n".repeat(scroll)}`);
			await t.flush();
		}
		const newRow = Math.max(0, Math.min(newRows - 1, cur.row - scroll));
		t.write(`\x1b[${newRow + 1};${pos.col + 1}H`);
		await t.flush();
		t.resize(t.columns, newRows);
		await t.flush();
		t.write(`\x1b[${newRow + 1};${pos.col + 1}H`);
		await t.flush();
	} else {
		t.resize(t.columns, newRows);
		await t.flush();
	}
}

async function ghosttyResize(t: VirtualTerminal, cols: number, rows: number): Promise<void> {
	const oldCols = t.columns;
	const oldRows = t.rows;
	if (cols === oldCols && rows === oldRows) return;
	if (cols < oldCols) {
		if (rows !== oldRows) await ghosttyHeight(t, rows);
		if (cols !== oldCols) {
			t.resize(cols, t.rows);
			await t.flush();
		}
	} else if (cols > oldCols) {
		t.resize(cols, t.rows);
		await t.flush();
		if (rows !== oldRows) await ghosttyHeight(t, rows);
	} else if (rows !== oldRows) {
		await ghosttyHeight(t, rows);
	}
}

// Host model for Herdr 0.9.5's libghostty-vt pane: the hidden primary screen is
// resized even while the alternate screen is active, and mode 1049 saves and
// restores the primary cursor through the reflow.
class GhosttyHostTerminal implements Terminal {
	readonly resizeReflow: Terminal["resizeReflow"] = "all";
	readonly reflowCursorLine = true;
	readonly resizePullsHistory = false;
	readonly resizeAnchor = "bottom" as const;
	readonly isProcessTerminal = true;
	readonly available = true;
	readonly kittyProtocolActive = false;
	readonly appearance: TerminalAppearance | undefined = undefined;
	readonly primary: GhosttyPrimaryTerminal;
	#requestedAlt = false;
	#screenAlt = false;
	#cols: number;
	#rows: number;
	#onInput?: (data: string) => void;
	#onResize?: () => void;
	#pendingResize: Promise<void> = Promise.resolve();
	#altWidthDelta: number;
	#deferPrimaryWidthRestore: boolean;
	#suppressAltResizeNotification: boolean;
	#restorePendingWrap: boolean;
	#restoreCursorRow?: number;

	constructor(
		cols: number,
		rows: number,
		options: {
			altWidthDelta?: number;
			deferPrimaryWidthRestore?: boolean;
			suppressAltResizeNotification?: boolean;
			restorePendingWrap?: boolean;
			restoreCursorRow?: number;
		} = {},
	) {
		this.primary = new GhosttyPrimaryTerminal(cols, rows);
		this.#cols = cols;
		this.#rows = rows;
		this.#altWidthDelta = options.altWidthDelta ?? 0;
		this.#deferPrimaryWidthRestore = options.deferPrimaryWidthRestore ?? false;
		this.#suppressAltResizeNotification = options.suppressAltResizeNotification ?? false;
		this.#restorePendingWrap = options.restorePendingWrap ?? false;
		this.#restoreCursorRow = options.restoreCursorRow;
	}
	get alternateScreenActive(): boolean {
		return this.#requestedAlt || this.#screenAlt;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.#onInput = onInput;
		this.#onResize = onResize;
	}
	stop(): void {
		this.#onInput = undefined;
		this.#onResize = undefined;
	}
	async drainInput(): Promise<void> {}
	setAlternateScreen(enabled: boolean, options?: { emit?: boolean }): void {
		this.#requestedAlt = enabled;
		if (options?.emit !== false) this.write(enabled ? "\x1b[?1049h" : "\x1b[?1049l");
	}
	write(data: string): void {
		let rest = data;
		while (rest.length > 0) {
			const enter = rest.indexOf("\x1b[?1049h");
			const leave = rest.indexOf("\x1b[?1049l");
			let next = -1;
			let mode: "enter" | "leave" | null = null;
			if (enter >= 0 && (leave < 0 || enter < leave)) {
				next = enter;
				mode = "enter";
			} else if (leave >= 0) {
				next = leave;
				mode = "leave";
			}
			if (next < 0) {
				if (!this.#screenAlt) this.primary.write(rest);
				break;
			}
			const segment = rest.slice(0, next);
			if (!this.#screenAlt && segment.length > 0) this.primary.write(segment);
			this.#screenAlt = mode === "enter";
			if (mode === "enter") {
				if (this.#altWidthDelta !== 0) {
					if (this.#suppressAltResizeNotification) {
						const onResize = this.#onResize;
						this.#onResize = undefined;
						this.resize(this.#cols + this.#altWidthDelta, this.#rows);
						this.#onResize = onResize;
					} else {
						this.resize(this.#cols + this.#altWidthDelta, this.#rows);
					}
				}
			} else if (this.#altWidthDelta !== 0) {
				this.primary.resize(this.#cols - this.#altWidthDelta, this.#rows);
				if (!this.#deferPrimaryWidthRestore) {
					this.#cols -= this.#altWidthDelta;
					this.#onResize?.();
				}
			}
			if (mode === "leave" && this.#restoreCursorRow !== undefined) {
				this.primary.write(`\x1b[${Math.max(1, Math.min(this.#rows, this.#restoreCursorRow))};1H`);
			}
			if (mode === "leave" && this.#restorePendingWrap) {
				// Leave the primary cursor on the bottom-right cell with wrap pending.
				this.primary.write(`\x1b[${this.#rows};${this.primary.columns}H─`);
			}
			rest = rest.slice(next + 8);
		}
	}
	restorePrimaryWidth(): void {
		if (this.#altWidthDelta === 0) return;
		const target = this.#cols - this.#altWidthDelta;
		if (this.primary.columns !== target) this.primary.resize(target, this.#rows);
		this.#cols = target;
		this.#onResize?.();
	}
	get columns(): number {
		return this.#cols;
	}
	get rows(): number {
		return this.#rows;
	}
	moveBy(lines: number): void {
		if (!this.#screenAlt) this.primary.moveBy(lines);
	}
	hideCursor(): void {
		if (!this.#screenAlt) this.primary.hideCursor();
	}
	showCursor(): void {
		if (!this.#screenAlt) this.primary.showCursor();
	}
	clearLine(): void {
		if (!this.#screenAlt) this.primary.clearLine();
	}
	clearFromCursor(): void {
		if (!this.#screenAlt) this.primary.clearFromCursor();
	}
	clearScreen(): void {
		if (!this.#screenAlt) this.primary.clearScreen();
	}
	setTitle(title: string): void {
		this.primary.setTitle(title);
	}
	setProgress(active: boolean): void {
		this.primary.setProgress(active);
	}
	onAppearanceChange(): void {}
	resize(cols: number, rows: number): void {
		const next = this.#pendingResize.then(() => ghosttyResize(this.primary, cols, rows));
		this.#pendingResize = next;
		this.#cols = cols;
		this.#rows = rows;
		this.#onResize?.();
	}
	sendInput(data: string): void {
		this.#onInput?.(data);
	}
	getViewport(): string[] {
		return this.primary.getViewport();
	}
	getScrollBuffer(): string[] {
		return this.primary.getScrollBuffer();
	}
	getCursorPosition(): { row: number; col: number } {
		return this.primary.getCursorPosition();
	}
	async waitForRender(): Promise<void> {
		await this.#pendingResize;
		await this.primary.waitForRender();
	}
	async flush(): Promise<void> {
		await this.#pendingResize;
		await this.primary.flush();
	}
}

function ghosttyCombined(term: GhosttyHostTerminal): string[] {
	const all = plain(term.getScrollBuffer());
	return [...all.slice(0, -term.rows), ...plain(term.getViewport())];
}

function ghosttyMarkerProblems(term: GhosttyHostTerminal, markers: string[]): string[] {
	const joined = ghosttyCombined(term).join("\n");
	const problems: string[] = [];
	let previousPosition = -1;
	for (const marker of markers) {
		const first = joined.indexOf(marker);
		const second = first < 0 ? -1 : joined.indexOf(marker, first + 1);
		if (first < 0) problems.push(`missing-${marker}`);
		else if (second >= 0) problems.push(`duplicate-${marker}`);
		else if (first < previousPosition) problems.push(`order-${marker}`);
		previousPosition = first;
	}
	return problems;
}

test("fixed-size shell cycles keep settled Main markers once and in order", async () => {
	const scenarios = [
		{ name: "growth", initial: 46, cardInitial: 1, cardAfter: 5, cycleCard: [1, 4] },
		{ name: "contraction", initial: 36, cardInitial: 8, cardAfter: 1, cycleCard: [6, 2] },
		{ name: "viewport-boundary contraction", initial: 30, cardInitial: 4, cardAfter: 1, cycleCard: [3, 1] },
	];
	for (const scenario of scenarios) {
		const term = new VirtualTerminal(117, 41, { isProcessTerminal: true });
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const card = new WrappedLines(Array.from({ length: scenario.cardInitial }, (_, i) => `CARD-line-${i}`));
		const fillerIds = Array.from({ length: scenario.initial }, (_, i) => `F${String(i).padStart(3, "0")}`);
		const filler = new WrappedLines(fillerIds.map(id => `M${id}E older main output`));
		const stream = new WrappedLines([]);
		chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
		chat.addChild(card);
		chat.addChild(filler);
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", "status-2", "status-3"]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers = [...fillerIds];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E RIVER 한글 wrap ${"a".repeat(60)}`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		const host = makeShellHost();
		ui.start();
		ui.requestRender();
		await waitForShellRender(term);
		push(5);
		await waitForShellRender(term);
		const failures: string[] = [];
		try {
			for (let cycle = 0; cycle < 4; cycle++) {
				ui.enterShell(host);
				await waitForShellRender(term);
				card.lines = Array.from(
					{ length: cycle % 2 === 0 ? scenario.cardAfter : scenario.cycleCard[cycle % 2]! },
					(_, i) => `CARD-line-${i}`,
				);
				status.lines =
					cycle % 2 === 0
						? ["status-new-0", "status-new-1", "status-new-2", "status-new-3", "status-new-4"]
						: ["status-new-0", "status-new-1", "status-new-2", "status-new-3"];
				push(2 + (cycle % 2));
				await waitForShellRender(term);
				ui.exitShell();
				await waitForShellRender(term);
				failures.push(
					...markerProblems(term, markers).map(problem => `${scenario.name}:cycle-${cycle}:exit:${problem}`),
				);
				push(3);
				await waitForShellRender(term);
				failures.push(
					...markerProblems(term, markers).map(problem => `${scenario.name}:cycle-${cycle}:post:${problem}`),
				);
			}
		} finally {
			ui.stop();
		}
		expect(failures).toEqual([]);
	}
}, 60_000);

test("reporter resize sequence keeps Main markers once and in order", async () => {
	const sequences: Array<{ name: string; sizes: Array<[number, number]> }> = [
		{
			name: "ends-at-original-size",
			sizes: [
				[52, 20],
				[47, 13],
				[119, 42],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
			],
		},
		{
			name: "ends-small",
			sizes: [
				[52, 20],
				[47, 13],
				[119, 42],
				[50, 19],
				[52, 20],
			],
		},
		{
			name: "ends-47x13",
			sizes: [
				[52, 20],
				[47, 13],
			],
		},
	];
	for (const sequence of sequences) {
		const term = new VirtualTerminal(117, 41, { isProcessTerminal: true });
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const card = new WrappedLines(["CARD-line-0", "CARD-line-1"]);
		const fillerIds = Array.from({ length: 40 }, (_, i) => `F${String(i).padStart(3, "0")}`);
		const stream = new WrappedLines([]);
		chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
		chat.addChild(card);
		chat.addChild(new WrappedLines(fillerIds.map(id => `M${id}E older main output`)));
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", "status-2", "status-3"]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers = [...fillerIds];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E RIVER 한글 wrap ${"a".repeat(60)}`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		const host = makeShellHost();
		ui.start();
		ui.requestRender();
		await waitForShellRender(term);
		push(5);
		await waitForShellRender(term);
		const failures: string[] = [];
		try {
			ui.enterShell(host);
			await waitForShellRender(term);
			card.lines = ["CARD-line-0"];
			status.lines = ["status-new-0", "status-new-1", "status-new-2", "status-new-3", "status-new-4"];
			push(2);
			await waitForShellRender(term);
			for (const [cols, rows] of sequence.sizes) {
				term.resize(cols, rows);
				ui.requestResizeRender();
				await waitForShellRender(term);
				push(2);
				await waitForShellRender(term);
			}
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:exit:${problem}`));
			push(3);
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:post:${problem}`));
			ui.enterShell(host);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:reopen:${problem}`));
		} finally {
			ui.stop();
		}
		expect(failures).toEqual([]);
	}
}, 60_000);

test("direct Herdr hidden-normal resize keeps Main markers once and in order", async () => {
	const term = new GhosttyHostTerminal(117, 41);
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const card = new WrappedLines(["CARD-line-0", "CARD-line-1"]);
	const fillerIds = Array.from({ length: 40 }, (_, i) => `F${String(i).padStart(3, "0")}`);
	const stream = new WrappedLines([]);
	chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(card);
	chat.addChild(new WrappedLines(fillerIds.map(id => `M${id}E older main output`)));
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", `${CURSOR_MARKER}[editor]`, "editor-border", "controls"]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers = [...fillerIds];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E RIVER 한글 wrap ${"a".repeat(60)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	const host = makeShellHost();
	const failures: string[] = [];
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	push(5);
	await waitForShellRender(term);
	try {
		ui.enterShell(host);
		await waitForShellRender(term);
		card.lines = ["CARD-line-0"];
		status.lines = ["status-new-0", `${CURSOR_MARKER}[editor]`, "editor-border", "controls", "controls-2"];
		push(2);
		await waitForShellRender(term);
		for (const [cols, rows] of [
			[52, 20],
			[47, 13],
			[119, 42],
			[50, 19],
			[117, 41],
			[50, 19],
			[117, 41],
			[50, 19],
			[117, 41],
		] as const) {
			term.resize(cols, rows);
			ui.requestResizeRender();
			await waitForShellRender(term);
			push(2);
			await waitForShellRender(term);
		}
		ui.exitShell();
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `exit:${problem}`));
		push(3);
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `post:${problem}`));
		for (let cycle = 0; cycle < 10; cycle++) {
			push(1);
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `cycle-${cycle}:closed:${problem}`));
			ui.enterShell(host);
			await waitForShellRender(term);
			push(2);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `cycle-${cycle}:${problem}`));
		}
	} finally {
		ui.stop();
	}
	expect(failures).toEqual([]);
}, 60_000);

test("direct Herdr resize then streaming shell cycles keeps the restored cursor pinned frontier", async () => {
	const term = new GhosttyHostTerminal(117, 41);
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const card = new WrappedLines(["CARD-line-0", "CARD-line-1"]);
	const fillerIds = Array.from({ length: 40 }, (_, i) => `F${String(i).padStart(3, "0")}`);
	const stream = new WrappedLines([]);
	chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(card);
	chat.addChild(new WrappedLines(fillerIds.map(id => `M${id}E older main output`)));
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", `${CURSOR_MARKER}[editor]`, "editor-border", "controls"]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers = [...fillerIds];
	let revision = 0n;
	const push = () => {
		const id = `S${String(markers.length).padStart(3, "0")}`;
		markers.push(id);
		stream.lines.push(`M${id}E RIVER-tick-${markers.length} 한글 wrap ${"a".repeat(80)}`);
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	const host = makeShellHost();
	const failures: string[] = [];
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	push();
	await waitForShellRender(term);
	let streaming = true;
	const timer = setInterval(() => {
		if (streaming) push();
	}, 8);
	try {
		ui.enterShell(host);
		await waitForShellRender(term);
		for (const [cols, rows] of [
			[52, 20],
			[47, 13],
			[119, 42],
			[50, 19],
			[117, 41],
			[50, 19],
			[117, 41],
			[50, 19],
			[117, 41],
		] as const) {
			term.resize(cols, rows);
			ui.requestResizeRender();
			await waitForShellRender(term);
			await Bun.sleep(5);
		}
		ui.exitShell();
		await waitForShellRender(term);
		for (let cycle = 0; cycle < 9; cycle++) {
			await Bun.sleep(20);
			ui.enterShell(host);
			await waitForShellRender(term);
			await Bun.sleep(20);
			ui.exitShell();
			await waitForShellRender(term);
		}
		streaming = false;
		clearInterval(timer);
		await Bun.sleep(10);
		ui.requestRender();
		await waitForShellRender(term);
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `settled:${problem}`));
	} finally {
		clearInterval(timer);
		ui.stop();
	}
	expect(failures).toEqual([]);
	const finalLines = plain(term.getScrollBuffer()).map(line => line.trimEnd());
	expect(finalLines.filter(line => line.trim() === "[editor]")).toHaveLength(1);
	expect(finalLines.filter(line => line.trim() === "status-0")).toHaveLength(1);
	const lastMarker = finalLines.findLastIndex(line => /RIVER-tick-\d+/.test(line));
	expect(finalLines.findIndex(line => line.trim() === "status-0")).toBeGreaterThan(lastMarker);
	expect(finalLines.findIndex(line => line.trim() === "[editor]")).toBeGreaterThan(lastMarker);
}, 60_000);

test("small shell Main pane keeps a transcript row above an overflowing pinned suffix", async () => {
	const term = new VirtualTerminal(47, 13, { isProcessTerminal: true });
	await term.flush();
	const ui = new TUI(term, true, { widthSettleMs: 0 });
	const transcript = new WrappedLines(["TRANSCRIPT-HISTORY", "TRANSCRIPT-LATEST-ROW"]);
	const chat = new Container();
	chat.addChild(transcript);
	const suffix = new WrappedLines([
		"status-0",
		"status-1",
		"editor-0",
		"editor-1",
		"editor-2",
		"editor-3",
		"editor-4",
		"editor-5",
	]);
	ui.addChild(chat);
	ui.addChild(suffix);
	ui.setViewportAnchorComponent(chat);
	ui.setBottomPinnedComponent(suffix);
	ui.setViewportOutputSource({ identity: "main", revision: 0n });
	const host: TuiShellHost = {
		view(width, height): TuiShellView {
			return {
				lines: Array.from({ length: height }, () => " ".repeat(width)),
				mainPane: { x: 0, y: 5, width, height: 6 },
			};
		},
		handleInput: () => false,
	};
	ui.start();
	ui.enterShell(host);
	ui.requestRender();
	await term.waitForRender();
	const view = plain(term.getViewport()).join("\n");
	ui.stop();
	expect(view).toContain("TRANSCRIPT-LATEST-ROW");
});

interface ResizeHostOptions {
	reflow: "all" | "clip";
	anchor?: "bottom";
}

class ReflowVirtualTerminal extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: ResizeHostOptions) {
		super(cols, rows, { isProcessTerminal: true, reflowCursorLine: options.reflow === "all" });
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

function paddedCardLines(id: string, body: string[], width: number): string[] {
	const blockWidth = Math.max(1, width - 2);
	const inner = Math.max(1, blockWidth - 3);
	const left = "┌───";
	const label = ` ${id} `;
	const top = `${left}${label}${"─".repeat(Math.max(0, blockWidth - 4 - label.length - 1))}┐`;
	const rows = [
		top,
		...body.map(line => `│ ${line.padEnd(inner).slice(0, inner)}│`),
		`└${"─".repeat(Math.max(0, blockWidth - 2))}┘`,
	];
	return rows.map(row => ` \x1b[48;5;236m${row.padEnd(blockWidth).slice(0, blockWidth)}\x1b[49m `);
}

test("shell exit retains width-refresh trailing-padding and height-growth fills", async () => {
	// Width refresh with styled padded cards must not wrap their trailing pad into blank rows.
	{
		const term = new ReflowVirtualTerminal(180, 24, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 5; index++) {
			const body = [`[card-${index}-cmd]`, `[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-more]`];
			expected.push(`card-${index}`, ...body);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: (width: number) => paddedCardLines(`card-${index}`, body, width),
			});
		}
		const footer = { render: () => ["status", "editor"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(footer);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(footer);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			term.resize(179, 24);
			ui.requestResizeRender();
			await term.waitForRender();
			ui.exitShell();
			await term.waitForRender();
			const narrowed = combined(term);
			expect(narrowed.filter(line => line.length === 0)).toEqual([]);
			const markers = narrowed
				.map(line => /\[card-\d+-[a-z]+\]|card-\d+/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
		} finally {
			ui.stop();
		}
	}
	// Height growth while the shell is open must restore a filled viewport on exit.
	{
		const term = new ReflowVirtualTerminal(90, 14, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		chat.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: 34 }, (_, i) => `ROW-${String(i).padStart(2, "0")}`),
		});
		const footer = { render: () => ["status", "editor"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(footer);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(footer);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			term.resize(90, 22);
			ui.requestResizeRender();
			await term.waitForRender();
			ui.exitShell();
			await term.waitForRender();
			const lines = combined(term);
			expect(lines.filter(line => /^ROW-\d/.test(line.trim())).length).toBeGreaterThanOrEqual(20);
			const first = lines.findIndex(line => /^ROW-/.test(line.trim()));
			const last = lines.findLastIndex(line => /^ROW-/.test(line.trim()));
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			expect(lines.slice(-term.rows).filter(line => /^ROW-\d/.test(line.trim())).length).toBeGreaterThanOrEqual(18);
		} finally {
			ui.stop();
		}
	}
}, 60_000);

test("shell exit keeps temporary selector chrome out of scrollback", async () => {
	for (const { preOpen, resize } of [
		{ preOpen: false, resize: null },
		{ preOpen: false, resize: [112, 26] as [number, number] },
		{ preOpen: false, resize: [120, 16] as [number, number] },
		{ preOpen: true, resize: null },
		{ preOpen: true, resize: [112, 26] as [number, number] },
	]) {
		const term = new ReflowVirtualTerminal(120, 24, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 14; index++) {
			const marker = `[b-${index}]`;
			expected.push(marker);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, marker, `b-bot-${index}`],
			});
		}
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
			invalidate() {},
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(status);
		ui.addChild(editor);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			if (preOpen) {
				editor.height = 12;
				ui.setTemporaryBottomChrome(true);
				ui.requestRender();
				await term.waitForRender();
			}
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			if (!preOpen) {
				editor.height = 12;
				ui.setTemporaryBottomChrome(true);
				ui.requestRender();
				await term.waitForRender();
			}
			if (resize) {
				term.resize(resize[0], resize[1]);
				ui.requestResizeRender();
				await term.waitForRender();
			}
			ui.exitShell();
			await term.waitForRender();
			const during = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const scrollback = during.slice(0, -term.rows);
			expect(scrollback.some(line => /\[editor-(?:[2-9]|1[01])\]/.test(line))).toBe(false);
			ui.setTemporaryBottomChrome(false);
			editor.height = 2;
			ui.requestRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const markers = lines
				.map(line => /\[b-\d+\]/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
			expect(lines.some(line => /\[editor-(?:[2-9]|1[01])\]/.test(line))).toBe(false);
		} finally {
			ui.stop();
		}
	}
}, 60_000);

test("fixed-size shell open while the transcript is shorter than the terminal keeps every Main line", async () => {
	const term = new GhosttyHostTerminal(117, 41);
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", "status-2", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E RIVER-tick-${markers.length} 한글 wrap ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	const host = makeShellHost();
	const failures: string[] = [];
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	push(5);
	await waitForShellRender(term);
	try {
		// Open while the frame is shorter than the terminal height.
		ui.enterShell(host);
		await waitForShellRender(term);
		// Stream well past the terminal height before the first close.
		push(70);
		await Bun.sleep(5);
		ui.exitShell();
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `first-close:${problem}`));
		for (let cycle = 0; cycle < 10; cycle++) {
			push(1);
			await waitForShellRender(term);
			ui.enterShell(host);
			await waitForShellRender(term);
			push(2);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `cycle-${cycle}:${problem}`));
		}
	} finally {
		ui.stop();
	}
	expect(failures).toEqual([]);
}, 60_000);

test("shell alternate-screen toggles are emitted outside synchronized output", async () => {
	const term = new VirtualTerminal(117, 41, { isProcessTerminal: true });
	const ui = new TUI(term, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines(["M001E payload"]);
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", "status-2", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	try {
		ui.enterShell(makeShellHost());
		await waitForShellRender(term);
		ui.exitShell();
		await waitForShellRender(term);
	} finally {
		ui.stop();
	}
	const output = term.getWriteLog().join("");
	const violations: string[] = [];
	let synchronized = false;
	for (const token of output.match(/\x1b\[\?(?:2026|1049)[hl]/g) ?? []) {
		if (token === "\x1b[?2026h") synchronized = true;
		else if (token === "\x1b[?2026l") synchronized = false;
		else if (synchronized) violations.push(token);
	}
	expect(violations).toEqual([]);
});

test("Herdr alternate-screen one-column width change keeps Main markers once and in order", async () => {
	const term = new GhosttyHostTerminal(117, 41, { altWidthDelta: 1, deferPrimaryWidthRestore: true });
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new FullWidthLine());
	chat.addChild(new FullWidthLine());
	chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(new FullWidthLine());
	chat.addChild(new FullWidthLine());
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", "status-2", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E RIVER-tick-${markers.length} 한글 wrap ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	const host = makeShellHost();
	const failures: string[] = [];
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	push(5);
	await waitForShellRender(term);
	try {
		ui.enterShell(host);
		await waitForShellRender(term);
		push(70);
		await Bun.sleep(5);
		ui.exitShell();
		await waitForShellRender(term);
		// Herdr restores the primary pane width after the first primary-screen render.
		term.restorePrimaryWidth();
		ui.requestResizeRender();
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `first-close:${problem}`));
		for (let cycle = 0; cycle < 9; cycle++) {
			push(1);
			await waitForShellRender(term);
			ui.enterShell(host);
			await waitForShellRender(term);
			push(2);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			term.restorePrimaryWidth();
			ui.requestResizeRender();
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `cycle-${cycle}:${problem}`));
		}
	} finally {
		ui.stop();
	}
	expect(failures).toEqual([]);
}, 60_000);

test("Herdr alternate-screen width change without a resize notification keeps Main markers once and in order", async () => {
	const term = new GhosttyHostTerminal(117, 41, {
		altWidthDelta: 1,
		deferPrimaryWidthRestore: true,
		suppressAltResizeNotification: true,
	});
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new FullWidthLine());
	chat.addChild(new FullWidthLine());
	chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(new FullWidthLine());
	chat.addChild(new FullWidthLine());
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", "status-2", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E RIVER-tick-${markers.length} 한글 wrap ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	const host = makeShellHost();
	const failures: string[] = [];
	ui.start();
	ui.requestRender();
	await waitForShellRender(term);
	push(5);
	await waitForShellRender(term);
	try {
		ui.enterShell(host);
		await waitForShellRender(term);
		push(70);
		await Bun.sleep(5);
		ui.exitShell();
		await waitForShellRender(term);
		// The primary width did not shrink before the first primary-screen render,
		// and the host never notified the app of its alternate-screen width change.
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `first-close:${problem}`));
		term.restorePrimaryWidth();
		ui.requestResizeRender();
		await waitForShellRender(term);
		failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `restored:${problem}`));
		for (let cycle = 0; cycle < 2; cycle++) {
			push(1);
			await waitForShellRender(term);
			ui.enterShell(host);
			await waitForShellRender(term);
			push(2);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			term.restorePrimaryWidth();
			ui.requestResizeRender();
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `cycle-${cycle}:${problem}`));
		}
	} finally {
		ui.stop();
	}
	expect(failures).toEqual([]);
}, 60_000);

test("Herdr fixed-size shell exit ignores host-restored cursor and pending-wrap state", async () => {
	for (const hostOptions of [{ restoreCursorRow: 3 }, { restorePendingWrap: true }]) {
		const term = new GhosttyHostTerminal(117, 41, hostOptions);
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
		const chat = new Container();
		const stream = new WrappedLines([]);
		chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", "status-2", `${CURSOR_MARKER}[editor]`]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers: string[] = [];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length + 1).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E RIVER-tick-${markers.length} row`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		const host = makeShellHost();
		const failures: string[] = [];
		ui.start();
		ui.requestRender();
		await waitForShellRender(term);
		push(5);
		await waitForShellRender(term);
		try {
			ui.enterShell(host);
			await waitForShellRender(term);
			push(3);
			await Bun.sleep(5);
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...ghosttyMarkerProblems(term, markers).map(problem => `exit:${problem}`));
			expect(term.getCursorPosition().row).toBe(term.getScrollBuffer().length - 1);
		} finally {
			ui.stop();
		}
		expect(failures).toEqual([]);
	}
}, 60_000);

const tmuxAvailable = Bun.spawnSync(["tmux", "-V"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

test.skipIf(!tmuxAvailable)(
	"real tmux preserves Main markers once and in order outside alternate screen",
	async () => {
		const suffix = `${process.pid}-${Date.now()}`;
		const session = `gjc-hub-${suffix}`;
		const socket = `gjc-hub-${suffix}`;
		const donePath = `/tmp/agent-hub-shell-tmux-done-${suffix}`;
		const repoRoot = path.resolve(import.meta.dir, "../../..");
		const fixture = path.join(import.meta.dir, "fixtures/agent-hub-shell-tmux-probe.ts");
		const command = `cd '${repoRoot}' && stty rows 41 cols 117 && '${process.execPath}' '${fixture}'`;
		const tmux = (args: string[], env?: Record<string, string | undefined>) =>
			Bun.spawnSync(["tmux", "-L", socket, ...args], env ? { env } : undefined);
		try {
			const started = tmux(["new-session", "-d", "-s", session, "-x", "117", "-y", "41", command], {
				...process.env,
				AGENT_HUB_TMUX_SESSION: session,
				AGENT_HUB_TMUX_DONE: donePath,
				AGENT_HUB_TMUX_SOCKET: socket,
			});
			expect(started.exitCode).toBe(0);
			let done = false;
			for (let i = 0; i < 400; i++) {
				if (fs.existsSync(donePath)) {
					done = true;
					break;
				}
				await Bun.sleep(50);
			}
			expect(done).toBe(true);
			await Bun.sleep(200);
			const pane = tmux(["capture-pane", "-p", "-t", `${session}:0`, "-S", "-"]);
			expect(pane.exitCode).toBe(0);
			const screen = pane.stdout.toString();
			const alternate = tmux(["display-message", "-p", "-t", `${session}:0`, "#{alternate_on}"]);
			expect(alternate.stdout.toString().trim()).toBe("0");
			const shellMarkers = Array.from({ length: 40 }, (_, i) => `SHELL-MARK-${String(i).padStart(2, "0")}`);
			const riverMarkers = Array.from({ length: 67 }, (_, i) => `RIVER-${String(i + 1).padStart(3, "0")}`);
			for (const marker of [...shellMarkers, ...riverMarkers]) {
				const first = screen.indexOf(marker);
				expect({ marker, first }).not.toEqual({ marker, first: -1 });
				expect({ marker, second: screen.indexOf(marker, first + 1) }).toEqual({ marker, second: -1 });
			}
			const positions = [...shellMarkers, ...riverMarkers].map(marker => screen.indexOf(marker));
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
		} finally {
			tmux(["kill-server"]);
			try {
				fs.unlinkSync(donePath);
			} catch {}
		}
	},
	60_000,
);

test("Herdr shell stop keeps all output with alternate width delta", async () => {
	for (const restoreFirst of [false, true]) {
		const term = new GhosttyHostTerminal(117, 41, { altWidthDelta: 1, deferPrimaryWidthRestore: true });
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
		const chat = new Container();
		const stream = new WrappedLines([]);
		chat.addChild(new FullWidthLine());
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", `${CURSOR_MARKER}[editor]`]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers: string[] = [];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length + 1).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E tick ${"a".repeat(80)}`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		push(5);
		await term.waitForRender();
		ui.enterShell(makeShellHost());
		await term.waitForRender();
		push(70);
		await Bun.sleep(5);
		ui.stop();
		if (restoreFirst) term.restorePrimaryWidth();
		await term.flush();
		expect(ghosttyMarkerProblems(term, markers)).toEqual([]);
	}
}, 60_000);

test("Herdr shell stop right after exit keeps all output", async () => {
	const term = new GhosttyHostTerminal(117, 41, { altWidthDelta: 1, deferPrimaryWidthRestore: true });
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new FullWidthLine());
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E tick ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	ui.start();
	ui.requestRender();
	await term.waitForRender();
	push(5);
	await term.waitForRender();
	ui.enterShell(makeShellHost());
	await term.waitForRender();
	push(70);
	await Bun.sleep(5);
	ui.exitShell();
	ui.stop();
	term.restorePrimaryWidth();
	await term.flush();
	expect(ghosttyMarkerProblems(term, markers)).toEqual([]);
}, 60_000);

test("Herdr shell reopen during exit keeps all output", async () => {
	const term = new GhosttyHostTerminal(117, 41, { altWidthDelta: 1, deferPrimaryWidthRestore: true });
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new FullWidthLine());
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E tick ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	ui.start();
	ui.requestRender();
	await term.waitForRender();
	push(5);
	await term.waitForRender();
	for (let cycle = 0; cycle < 4; cycle++) {
		ui.enterShell(makeShellHost());
		await term.waitForRender();
		push(cycle === 0 ? 70 : 3);
		await Bun.sleep(5);
		ui.exitShell();
		push(2);
		ui.enterShell(makeShellHost());
		await term.waitForRender();
		push(3);
		await Bun.sleep(20);
		ui.exitShell();
		term.restorePrimaryWidth();
		await Bun.sleep(30);
		await term.waitForRender();
		push(1);
		await term.waitForRender();
	}
	const problems = ghosttyMarkerProblems(term, markers);
	ui.stop();
	expect(problems).toEqual([]);
}, 60_000);

test("Herdr shell exit resumes output when the width never returns", async () => {
	const term = new GhosttyHostTerminal(117, 41, { altWidthDelta: 1, deferPrimaryWidthRestore: true });
	term.write("shell-history-0\r\nshell-history-1\r\n");
	await term.flush();
	const ui = new TUI(term as unknown as Terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	const stream = new WrappedLines([]);
	chat.addChild(new FullWidthLine());
	chat.addChild(stream);
	const status = new WrappedLines(["status-0", "status-1", `${CURSOR_MARKER}[editor]`]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	ui.setViewportOutputSource({ identity: "chat", revision: 0n });
	const markers: string[] = [];
	let revision = 0n;
	const push = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = `S${String(markers.length + 1).padStart(3, "0")}`;
			markers.push(id);
			stream.lines.push(`M${id}E tick ${"a".repeat(80)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	ui.start();
	ui.requestRender();
	await term.waitForRender();
	push(5);
	await term.waitForRender();
	ui.enterShell(makeShellHost());
	await term.waitForRender();
	push(3);
	await Bun.sleep(5);
	ui.exitShell();
	push(1);
	await Bun.sleep(400);
	await term.waitForRender();
	const text = ghosttyCombined(term).join("\n");
	ui.stop();
	expect(text).toContain(markers.at(-1)!);
}, 60_000);
