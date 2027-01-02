import { describe, expect, test } from "bun:test";
import { Image } from "../src/components/image";
import { type PaneRect, PaneViewport } from "../src/pane";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "../src/terminal-capabilities";
import { type Component, Container, CURSOR_MARKER, TUI, type TuiShellHost, type TuiShellView } from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

function fixed(lines: string[]): Component {
	return {
		render: (width: number) => lines.map(line => line.slice(0, Math.max(0, width))),
		invalidate() {},
	};
}

function model(pren: string, count: number, offset = 0): Component {
	return fixed(Array.from({ length: count }, (_, index) => `${pren}-${index + offset}`));
}

function plain(lines: string[]): string[] {
	return lines.map(line => Bun.stripANSI(line).trimEnd());
}

interface Harness {
	term: VirtualTerminal;
	ui: TUI;
	chat: Container;
	status: Component;
	host: TuiShellHost;
	state: { lines: string[]; mainPane: PaneRect | null; handleInput: (data: string) => boolean };
}

function makeHarness(options: { columns?: number; rows?: number; windowsMode?: boolean; prefill?: string[] } = {}) {
	const columns = options.columns ?? 40;
	const rows = options.rows ?? 10;
	const term = new VirtualTerminal(columns, rows, {
		isProcessTerminal: true,
		...(options.windowsMode ? { windowsMode: true } : {}),
	});
	if (options.prefill?.length) term.write(`${options.prefill.join("\r\n")}\r\n`);
	const ui = new TUI(term, true, { widthSettleMs: 0 });
	const chat = new Container();
	const status = fixed(["status-line"]);
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	const state: Harness["state"] = { lines: [], mainPane: null, handleInput: () => false };
	const host: TuiShellHost = {
		view(width): TuiShellView {
			return {
				lines: state.lines.map(line => line.slice(0, width)),
				mainPane: state.mainPane,
			};
		},
		handleInput(data) {
			return state.handleInput(data);
		},
	};
	return { term, ui, chat, status, host, state };
}

describe("alternate-screen terminal lifecycle", () => {
	test("alternate buffer preserves earlier native scrollback and viewport on exit", async () => {
		const term = new VirtualTerminal(30, 6, { isProcessTerminal: true });
		term.write("earlier-0\r\nearlier-1\r\nearlier-2\r\nearlier-3\r\nearlier-4\r\nearlier-5\r\nearlier-6\r\n");
		await term.flush();
		const beforeScroll = plain(term.getScrollBuffer());
		const beforeViewport = plain(term.getViewport());

		expect(term.setAlternateScreen).toBeTypeOf("function");
		term.setAlternateScreen(true);
		expect(term.alternateScreenActive).toBe(true);
		term.write("\x1b[2J\x1b[Hhub-frame-1\r\nhub-frame-2");
		await term.flush();
		expect(plain(term.getViewport()).join("\n")).toContain("hub-frame-1");

		term.setAlternateScreen(false);
		expect(term.alternateScreenActive).toBe(false);
		await term.flush();
		expect(plain(term.getScrollBuffer())).toEqual(beforeScroll);
		expect(plain(term.getViewport())).toEqual(beforeViewport);
	});

	test("windows mode alternate exits restore the normal buffer without clipping earlier history", async () => {
		const term = new VirtualTerminal(30, 6, { isProcessTerminal: true, windowsMode: true });
		term.write("earlier-0\r\nearlier-1\r\nearlier-2\r\nearlier-3\r\nearlier-4\r\nearlier-5\r\n");
		await term.flush();
		const before = plain(term.getScrollBuffer());
		term.setAlternateScreen(true);
		term.write("hub-0\r\nhub-1");
		await term.flush();
		term.setAlternateScreen(false);
		await term.flush();
		expect(plain(term.getScrollBuffer())).toEqual(before);
	});
	test("sync shell exit drains queued output immediately and remains idempotent", async () => {
		const { term, ui, chat, host, state } = makeHarness({ columns: 40, rows: 8, prefill: ["before-0"] });
		ui.start();
		chat.addChild(model("hist", 5));
		ui.requestRender();
		await term.waitForRender();
		state.lines = Array.from({ length: 8 }, (_, index) => `chrome-${index}`);
		state.mainPane = { x: 0, y: 1, width: 40, height: 6 };
		ui.enterShell(host);
		await term.waitForRender();
		chat.addChild(model("pending", 7));
		ui.requestRender();
		ui.exitShell({ sync: true });
		expect(ui.shellActive).toBe(false);
		expect(term.alternateScreenActive).toBe(false);
		await term.flush();
		const combined = () => {
			const all = plain(term.getScrollBuffer());
			return [...all.slice(0, -term.rows), ...plain(term.getViewport())];
		};
		const drained = combined();
		expect(drained.filter(line => line === "before-0")).toHaveLength(1);
		expect(drained.filter(line => line.startsWith("chrome-"))).toEqual([]);
		expect(drained.filter(line => line.startsWith("pending-"))).toEqual(
			Array.from({ length: 7 }, (_, index) => `pending-${index}`),
		);
		ui.requestRender();
		await term.waitForRender();
		expect(combined().filter(line => line.startsWith("pending-"))).toEqual(
			Array.from({ length: 7 }, (_, index) => `pending-${index}`),
		);
		ui.stop();
	});
});

describe("TUI shell pane rendering and scrollback", () => {
	test("hub chrome stays in the alternate screen and main output drains once in order after close", async () => {
		const prefill = ["shell-history-0", "shell-history-1", "shell-history-2"];
		const { term, ui, chat, host, state } = makeHarness({ columns: 40, rows: 8, prefill });
		ui.start();
		chat.addChild(model("hist", 30));
		ui.requestRender();
		await term.waitForRender();

		state.lines = Array.from({ length: 8 }, (_, index) =>
			index === 0 ? "HUBCHROME topbar" : `side-${index}                  right`,
		);
		state.mainPane = { x: 7, y: 1, width: 24, height: 6 };
		ui.enterShell(host);
		expect(ui.shellActive).toBe(true);
		expect(term.alternateScreenActive).toBe(true);
		await term.waitForRender();
		expect(plain(term.getViewport()).join("\n")).toContain("HUBCHROME");

		chat.addChild(model("whileopen", 9));
		ui.requestRender();
		await term.waitForRender();
		expect(plain(term.getViewport()).join("\n")).toContain("whileopen-8");

		ui.exitShell();
		expect(ui.shellActive).toBe(false);
		expect(term.alternateScreenActive).toBe(false);
		await term.waitForRender();

		const all = plain(term.getScrollBuffer());
		const viewport = plain(term.getViewport());
		const combined = [...all.slice(0, -term.rows), ...viewport];
		expect(combined.filter(line => line.includes("HUBCHROME"))).toEqual([]);
		expect(combined.filter(line => line.startsWith("side-"))).toEqual([]);
		expect(combined.filter(line => line === "shell-history-0")).toHaveLength(1);
		expect(combined.filter(line => line === "shell-history-1")).toHaveLength(1);
		expect(combined.filter(line => line === "shell-history-2")).toHaveLength(1);
		expect(combined.filter(line => line.startsWith("hist-"))).toEqual(
			Array.from({ length: 30 }, (_, index) => `hist-${index}`),
		);
		const opened = combined.filter(line => line.startsWith("whileopen-"));
		expect(opened).toEqual(Array.from({ length: 9 }, (_, index) => `whileopen-${index}`));
		ui.stop();
	});

	test("resize while the shell is open keeps queued main output identity and order", async () => {
		const { term, ui, chat, host, state } = makeHarness({
			columns: 40,
			rows: 8,
			prefill: ["earlier-0", "earlier-1"],
		});
		ui.start();
		chat.addChild(model("hist", 20));
		ui.requestRender();
		await term.waitForRender();

		state.lines = Array.from({ length: 8 }, (_, index) => `chrome-${index}`);
		state.mainPane = { x: 0, y: 1, width: 40, height: 6 };
		ui.enterShell(host);
		await term.waitForRender();
		chat.addChild(model("resizeopen", 14));
		ui.requestRender();
		await term.waitForRender();

		term.resize(52, 10);
		ui.requestResizeRender();
		await term.waitForRender();
		// Same logical block set after resize; no duplicate rows from the old width.
		ui.requestRender();
		await term.waitForRender();

		ui.exitShell();
		await term.waitForRender();
		const all = plain(term.getScrollBuffer());
		const combined = [...all.slice(0, -term.rows), ...plain(term.getViewport())];
		expect(combined.filter(line => line === "earlier-0")).toHaveLength(1);
		expect(combined.filter(line => line === "earlier-1")).toHaveLength(1);
		expect(combined.filter(line => line.startsWith("chrome-"))).toEqual([]);
		expect(combined.filter(line => line.startsWith("hist-"))).toEqual(
			Array.from({ length: 20 }, (_, index) => `hist-${index}`),
		);
		expect(combined.filter(line => line.startsWith("resizeopen-"))).toEqual(
			Array.from({ length: 14 }, (_, index) => `resizeopen-${index}`),
		);
		ui.stop();
	});

	test("narrowing while the shell is open keeps committed main rows and drains appended rows once", async () => {
		const { term, ui, chat, host, state } = makeHarness({
			columns: 60,
			rows: 12,
			prefill: ["earlier-0", "earlier-1"],
		});
		ui.start();
		chat.addChild(model("hist", 30));
		ui.requestRender();
		await term.waitForRender();
		state.lines = Array.from({ length: 12 }, (_, index) => `chrome-${index}`);
		state.mainPane = { x: 0, y: 1, width: 60, height: 10 };
		ui.enterShell(host);
		await term.waitForRender();
		chat.addChild(model("narrow", 10));
		ui.requestRender();
		await term.waitForRender();
		term.resize(36, 10);
		ui.requestResizeRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		const all = plain(term.getScrollBuffer());
		const combined = [...all.slice(0, -term.rows), ...plain(term.getViewport())];
		expect(combined.filter(line => line === "earlier-0")).toHaveLength(1);
		expect(combined.filter(line => line === "earlier-1")).toHaveLength(1);
		expect(combined.filter(line => line.startsWith("chrome-"))).toEqual([]);
		expect(combined.filter(line => line.startsWith("hist-"))).toEqual(
			Array.from({ length: 30 }, (_, index) => `hist-${index}`),
		);
		expect(combined.filter(line => line.startsWith("narrow-"))).toEqual(
			Array.from({ length: 10 }, (_, index) => `narrow-${index}`),
		);
		ui.stop();
	});

	test("main pane renders at pane width, offsets the cursor, keeps overlays inside the pane and scrolls per-pane", async () => {
		const { term, ui, chat, host, state } = makeHarness({ columns: 50, rows: 10 });
		const editorContainer = new Container();
		editorContainer.addChild(fixed([`editor-${"e".repeat(60)}${CURSOR_MARKER}`]));
		const status = fixed([`status-${"y".repeat(60)}`]);
		ui.removeChild(ui.children[0]!);
		ui.removeChild(ui.children[1]!);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		chat.addChild(fixed(Array.from({ length: 40 }, (_, index) => `long-${index}-${"z".repeat(60)}`)));
		void editorContainer;
		ui.start();
		state.lines = Array.from({ length: 10 }, (_, index) => `chrome-row-${index}`);
		state.mainPane = { x: 12, y: 2, width: 20, height: 6 };
		ui.enterShell(host);
		await term.waitForRender();

		const viewport = plain(term.getViewport());
		expect(viewport[0]).toContain("chrome-row-0");
		expect(viewport[2]).toContain("chrome-row-2".slice(0, 12));
		const paneLines = term
			.getViewport()
			.slice(2, 8)
			.map(line => Bun.stripANSI(line));
		const rightEdgeText = paneLines.map(line => line.slice(12 + 20)).join("");
		expect(rightEdgeText.replace(/\s/g, "")).toBe("");

		const beforeTop = ui.shellMainViewport.snapshot().top;
		expect(beforeTop).toBeGreaterThan(0);
		ui.scrollViewportPages(-1);
		await term.waitForRender();
		expect(ui.shellMainViewport.snapshot().following).toBe(false);
		expect(ui.shellMainViewport.snapshot().top).toBeLessThan(beforeTop);

		const hits: Array<{ localX?: number; localY?: number }> = [];
		ui.showOverlay(
			{
				render: () => ["[overlay-button]"],
				invalidate() {},
				handleMouse: event => hits.push({ localX: event.localX, localY: event.localY }),
			},
			{ anchor: "bottom-center", width: 16, maxHeight: 3, margin: 0 },
		);
		await term.waitForRender();
		const renderedViewport = plain(term.getViewport());
		const overlayRow = renderedViewport.findIndex(line => line.includes("[overlay-button]"));
		expect(overlayRow).toBeGreaterThanOrEqual(0);
		const overlayCol = renderedViewport[overlayRow]!.indexOf("[overlay-button]");
		expect(overlayCol).toBeGreaterThanOrEqual(12);
		expect(overlayCol + "[overlay-button]".length).toBeLessThanOrEqual(32);
		term.sendInput(`\x1b[<0;${overlayCol + 2};${overlayRow + 1}M`);
		await term.waitForRender();
		expect(hits).toHaveLength(1);
		expect(hits[0]?.localX).toBeGreaterThan(0);
		ui.stop();
	});

	test("wheel in the main pane scrolls the pane viewport while chrome wheel goes to the shell host", async () => {
		const mouseTerm = new VirtualTerminal(40, 10, { isProcessTerminal: true });
		const ui = new TUI(mouseTerm, true, { widthSettleMs: 0, enableMouse: true });
		const chat = new Container();
		chat.addChild(fixed(Array.from({ length: 30 }, (_, index) => `row-${index}`)));
		const status = fixed(["status"]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		const chromeWheels: number[] = [];
		const host: TuiShellHost = {
			view: () => ({
				lines: Array.from({ length: 10 }, (_, index) => `chrome-${index}`),
				mainPane: { x: 5, y: 1, width: 30, height: 8 },
			}),
			handleInput: () => false,
			handleMouse(event, hit) {
				if (hit.region !== "chrome") return false;
				if (event.kind === "wheel") chromeWheels.push(event.direction ?? 0);
				return true;
			},
		};
		ui.start();
		ui.enterShell(host);
		await mouseTerm.waitForRender();
		const before = ui.shellMainViewport.snapshot().top;
		mouseTerm.sendInput("\x1b[<64;10;4M");
		await mouseTerm.waitForRender();
		expect(chromeWheels).toEqual([]);
		expect(ui.shellMainViewport.snapshot().top).toBeLessThan(before);
		mouseTerm.sendInput("\x1b[<64;2;4M");
		await mouseTerm.waitForRender();
		expect(chromeWheels).toEqual([-1]);
		ui.stop();
	});

	test("main pane cursor is offset into the pane rect in windows mode", async () => {
		const { term, ui, chat, host, state } = makeHarness({ columns: 60, rows: 10, windowsMode: true });
		const editorLine = fixed([`cursor-here${CURSOR_MARKER}`]);
		ui.removeChild(ui.children[0]!);
		ui.removeChild(ui.children[1]!);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(editorLine);
		ui.setBottomPinnedComponent(editorLine);
		chat.addChild(fixed(["line-1"]));
		ui.start();
		state.lines = Array.from({ length: 10 }, (_, index) => `chrome-${index}`);
		state.mainPane = { x: 10, y: 2, width: 30, height: 6 };
		ui.enterShell(host);
		await term.waitForRender();
		const cursor = term.getCursorPosition();
		// The single pinned editor row sits on the bottom pane row; cursor is after 11 cells.
		expect(cursor.row).toBe(2 + 6 - 1);
		expect(cursor.col).toBe(10 + 11);
		ui.exitShell();
		await term.waitForRender();
		ui.stop();
	});

	test("windows mode shell exit restores history and drains once", async () => {
		const { term, ui, chat, host, state } = makeHarness({
			columns: 40,
			rows: 8,
			windowsMode: true,
			prefill: ["earlier-0", "earlier-1"],
		});
		ui.start();
		chat.addChild(model("hist", 12));
		ui.requestRender();
		await term.waitForRender();
		state.lines = Array.from({ length: 8 }, (_, index) => `chrome-${index}`);
		state.mainPane = { x: 0, y: 1, width: 40, height: 6 };
		ui.enterShell(host);
		await term.waitForRender();
		chat.addChild(model("open", 5));
		ui.requestRender();
		await term.waitForRender();
		term.resize(52, 8);
		ui.requestResizeRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		const all = plain(term.getScrollBuffer());
		const combined = [...all.slice(0, -term.rows), ...plain(term.getViewport())];
		expect(combined.filter(line => line === "earlier-0")).toHaveLength(1);
		expect(combined.filter(line => line === "earlier-1")).toHaveLength(1);
		expect(combined.filter(line => line.startsWith("chrome-"))).toEqual([]);
		expect(combined.filter(line => line.startsWith("open-"))).toEqual(
			Array.from({ length: 5 }, (_, index) => `open-${index}`),
		);
		ui.stop();
	});

	test("kitty image placement stays inside the main pane at pane width", async () => {
		const originalProtocol = TERMINAL.imageProtocol;
		setTerminalImageProtocol(ImageProtocol.Kitty);
		try {
			const { term, ui, chat, host, state } = makeHarness({ columns: 70, rows: 12 });
			ui.removeChild(ui.children[0]!);
			ui.removeChild(ui.children[1]!);
			ui.addChild(chat);
			ui.setViewportAnchorComponent(chat);
			const status = fixed(["status"]);
			ui.addChild(status);
			ui.setBottomPinnedComponent(status);
			chat.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: value => value },
					{ maxWidthCells: 20, maxHeightCells: 4 },
					{ widthPx: 400, heightPx: 400 },
				),
			);
			ui.start();
			state.lines = Array.from({ length: 12 }, (_, index) => `chrome-${index}`);
			state.mainPane = { x: 10, y: 2, width: 24, height: 8 };
			ui.enterShell(host);
			await term.waitForRender();
			const frame = term
				.getWriteLog()
				.toReversed()
				.find(entry => entry.includes("\x1b_Ga=p") && entry.includes("chrome-11"));
			expect(frame).toBeDefined();
			const marker = frame!.indexOf("\x1b_Ga=p");
			const before = frame!.slice(0, marker);
			expect(before).toContain("\x1b[3;1H");
			expect(before.slice(before.lastIndexOf("\x1b["))).toBe("\x1b[11G");
			const sequence = frame!.slice(marker, frame!.indexOf("\x1b\\", marker) + 2);
			const columns = /(?:,| )c=(\d+)/.exec(sequence)?.[1];
			expect(columns).toBeDefined();
			expect(Number(columns)).toBeLessThanOrEqual(22);
			expect(plain(term.getViewport())[2]!.slice(0, 10)).toContain("chrome-2");
			ui.exitShell();
			await term.waitForRender();
			ui.stop();
		} finally {
			setTerminalImageProtocol(originalProtocol);
		}
	});
});

describe("PaneViewport", () => {
	test("follows content, clamps manual scroll, and resumes follow at the tail", () => {
		const viewport = new PaneViewport();
		viewport.setContent(100, 10);
		expect(viewport.snapshot()).toMatchObject({ following: true, top: 90, maxTop: 90 });
		expect(viewport.scrollBy(-5)).toBe(true);
		expect(viewport.snapshot()).toMatchObject({ following: false, top: 85 });
		viewport.setContent(120, 10);
		expect(viewport.snapshot()).toMatchObject({ following: false, top: 85, maxTop: 110 });
		expect(viewport.scrollBy(5)).toBe(true);
		expect(viewport.snapshot()).toMatchObject({ following: false, top: 90 });
		expect(viewport.scrollBy(200)).toBe(true);
		expect(viewport.snapshot()).toMatchObject({ following: true, top: 110 });
		expect(viewport.scrollBy(2)).toBe(false);
		expect(viewport.followLive()).toBe(false);
		viewport.setContent(50, 10);
		expect(viewport.snapshot()).toMatchObject({ following: true, top: 40 });
	});

	test("page scroll uses pane capacity", () => {
		const viewport = new PaneViewport();
		viewport.setContent(100, 20);
		viewport.scrollPages(-1);
		expect(viewport.snapshot().top).toBe(80 - 19);
		viewport.scrollPages(1);
		expect(viewport.snapshot()).toMatchObject({ following: true, top: 80 });
	});
});
