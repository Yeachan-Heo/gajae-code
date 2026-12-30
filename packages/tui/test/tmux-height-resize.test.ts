import { describe, expect, it } from "bun:test";
import {
	__clipUncommittedLaneRowForTest,
	__mapHostHistoryToFrameForTest,
	Container,
	CURSOR_MARKER,
	type HostResizeState,
	TUI,
} from "@gajae-code/tui";
import { TmuxTerminal } from "./tmux-terminal";

function wrappedSourceLines(count: number, _width: number): string[] {
	const lines: string[] = [];
	for (let index = 0; index < count; index++) {
		lines.push(` SRC-${String(index).padStart(3, "0")} 한국어스트림 ${"A".repeat(80)}`);
	}
	return lines;
}

interface MarkerRun {
	marker: number;
	payload: number;
}

function markerRuns(lines: string[]): MarkerRun[] {
	const runs: MarkerRun[] = [];
	let current: MarkerRun | undefined;
	for (const raw of lines) {
		const line = Bun.stripANSI(raw).trim();
		const header = /^SRC-(\d{3}) 한국어스트림(?: (A+))?$/.exec(line);
		if (header) {
			current = { marker: Number(header[1]), payload: header[2]?.length ?? 0 };
			runs.push(current);
			continue;
		}
		if (current && /^A+$/.test(line)) {
			current.payload += line.length;
			continue;
		}
		current = undefined;
	}
	return runs;
}

function expectCompleteOnce(terminal: TmuxTerminal, count: number): void {
	const all = terminal.getScrollBuffer();
	const runs = markerRuns(all);
	const complete = runs.filter(run => run.payload === 80);
	const seen = new Map<number, number>();
	for (const run of complete) seen.set(run.marker, (seen.get(run.marker) ?? 0) + 1);
	const missing = Array.from({ length: count }, (_, index) => index).filter(index => !seen.has(index));
	const repeated = [...seen].filter(([, occurrences]) => occurrences > 1);
	const corrupted = runs.filter(run => run.payload !== 80).map(run => [run.marker, run.payload]);
	const viewport = terminal.getViewport();
	const blankViewportRows = viewport.filter(line => Bun.stripANSI(line).trim().length === 0).length;
	expect({ missing, repeated, corrupted, blankViewportRows }).toEqual({
		missing: [],
		repeated: [],
		corrupted: [],
		blankViewportRows: 0,
	});
}

function seedOpaqueShellHistory(terminal: TmuxTerminal): void {
	terminal.write(
		"bash-5.1$ cd /home/bellman/Data/gajaeway/lanes/7475692d68696464656e2d70616e652d7331343035 && HOME=/tmp/run/home GJC_CODING_AGENT_DIR=/tmp/run/agent GJC_UI_LANGUAGE=en bun packages/coding-agent/src/cli.ts --model local-fake/fake-model --no-title --no-mcp --no-lsp --no-rules --no-session --no-pty 'stream now'; echo GJC_EXITED\r\n" +
			"GJC warming workspace\r\n\r\n\r\n Warning: Configuration watching could not start because directory ownership and privacy could not be verified.\r\n\r\n user\r\n\r\n stream now\r\n\r\n\r\n gajae\r\n",
	);
}

async function createTui(
	columns: number,
	rows: number,
	lineCount: () => number,
	opaque = false,
	onBodyRender?: (count: number) => void,
) {
	const terminal = new TmuxTerminal(columns, rows);
	if (opaque) seedOpaqueShellHistory(terminal);
	const tui = new TUI(terminal, true, {
		widthSettleMs: 0,
		queryHostResize: async ({ signal }) => {
			if (!(await terminal.drainOutput(signal))) return undefined;
			return terminal.hostResizeState();
		},
	});
	const body = new Container();
	body.addChild({
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render(width: number) {
			const count = lineCount();
			onBodyRender?.(count);
			return [
				" Warning: header",
				" user",
				"",
				" stream now",
				"",
				" gajae",
				...wrappedSourceLines(count, width),
				...(count <= 3 ? ["", " ⠼ Working…"] : []),
			];
		},
	});
	const footer = {
		invalidate() {},
		render: () => ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"],
	};
	tui.addChild(body);
	tui.addChild(footer);
	tui.setViewportAnchorComponent(body);
	tui.setBottomPinnedComponent(footer);
	tui.setViewportOutputSource({ identity: "chat", revision: 0n });
	return { terminal, tui };
}

type HistoryMapItem = (width: number) => string[];
const mapWrap = (text: string, width: number): string[] => {
	const rows: string[] = [];
	for (let index = 0; index < text.length; index += width) rows.push(text.slice(index, index + width));
	return rows;
};
const mapPlain =
	(text: string): HistoryMapItem =>
	width =>
		mapWrap(text, width);
const mapCard =
	(title: string, body: string[]): HistoryMapItem =>
	width => {
		const inner = Math.max(1, width - 4);
		return [
			"┌─ " + title + " " + "─".repeat(Math.max(0, width - title.length - 5)) + "┐",
			...body.flatMap(row => mapWrap(row, inner)).map(row => "│ " + row.padEnd(inner) + " │"),
			"└" + "─".repeat(Math.max(0, width - 2)) + "┘",
		];
	};
const mapReflow = (rows: string[], width: number): string[] =>
	rows.flatMap(row => {
		const trimmed = row.trimEnd();
		return trimmed.length ? mapWrap(trimmed, width) : [""];
	});
function runHostMapCase(
	label: string,
	items: HistoryMapItem[],
	fromWidth: number,
	toWidth: number,
	height = 41,
	fallbackFrontier?: number,
) {
	const oldRows = items.flatMap(item => item(fromWidth));
	const newRows = items.flatMap(item => item(toWidth));
	const physical = mapReflow(oldRows, toWidth);
	const historySize = Math.max(0, physical.length - height);
	const history = physical.slice(0, historySize).slice(-256);
	let accumulated = 0;
	let itemIndex = 0;
	while (itemIndex < items.length) {
		const itemRows = mapReflow(items[itemIndex]!(fromWidth), toWidth).length;
		if (accumulated + itemRows > historySize) break;
		accumulated += itemRows;
		itemIndex++;
	}
	let low = 0;
	for (let index = 0; index < itemIndex; index++) low += items[index]!(toWidth).length;
	const high = low + (items[itemIndex]?.(toWidth).length ?? 0);
	const mapped = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length, {
		previousLines: oldRows,
		historySize,
		height,
		fallbackFrontier,
	});
	expect({
		label,
		frontier: mapped.frontier,
		repeated: mapped.frontier < low,
		skipped: mapped.frontier > high,
	}).toEqual({
		label,
		frontier: mapped.frontier,
		repeated: false,
		skipped: false,
	});
	return mapped;
}
const mapIndexes = Array.from({ length: 60 }, (_, index) => index);
const mapLong = (index: number) => `line ${index} ` + "abcdefghij".repeat(9) + ` end${index}`;

describe("tmux host history mapping", () => {
	it("maps bordered cards when the pane width changes", () => {
		for (const [from, to] of [
			[117, 52],
			[52, 117],
			[117, 100],
		] as const) {
			runHostMapCase(
				`unique long ${from}->${to}`,
				mapIndexes.map(index => mapCard(`Bash ${index}`, [mapLong(index), mapLong(index + 1000)])),
				from,
				to,
			);
			runHostMapCase(
				`unique short ${from}->${to}`,
				mapIndexes.map(index => mapCard(`Read ${index}`, [`file-${index}.ts`])),
				from,
				to,
			);
		}
	});

	it("maps identical bordered cards to the repeated occurrence near the expected history boundary", () => {
		for (const [from, to] of [
			[117, 52],
			[52, 117],
			[117, 100],
		] as const) {
			runHostMapCase(
				`identical ${from}->${to}`,
				mapIndexes.map(() => mapCard("Bash", ["$ bun test", "ok"])),
				from,
				to,
			);
		}
	});

	it("maps CJK bordered cards and repeated CJK rows after width changes", () => {
		for (const [from, to] of [
			[117, 52],
			[52, 117],
			[117, 100],
		] as const) {
			runHostMapCase(
				`CJK unique ${from}->${to}`,
				mapIndexes.map(index => mapCard(`셸 ${index}`, [`한국어 줄 ${index} 테스트 내용`, `日本語 ${index} 검증`])),
				from,
				to,
			);
			runHostMapCase(
				`CJK identical ${from}->${to}`,
				mapIndexes.map(() => mapCard("셸", ["한국어 테스트", "日本語 検証"])),
				from,
				to,
			);
		}
	});

	it("keeps the earlier frontier instead of returning zero for a rebuilt transcript", () => {
		const oldRows = mapIndexes.flatMap(index => mapCard(`Old ${index}`, [`old body ${index}`])(117));
		const newRows = mapIndexes.flatMap(index => mapPlain(`new transcript row ${index}`)(100));
		const history = mapReflow(oldRows, 100).slice(0, 80);
		const mapped = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length, {
			previousLines: oldRows,
			historySize: 80,
			height: 41,
			fallbackFrontier: 17,
		});
		expect(mapped.uncertain).toBe(true);
		expect(mapped.frontier).toBe(17);

		const noContext = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length);
		expect(noContext.frontier).toBeGreaterThan(0);
	});

	it("keeps the earlier frontier when only a prefix of reflowed history matches", () => {
		const newRows = mapIndexes.flatMap(index =>
			mapPlain(`new transcript row ${index} ` + "abcdefghij".repeat(8))(100),
		);
		const history = [...newRows.slice(0, 2), "stale reflow row ".repeat(120)];
		const mapped = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length, {
			previousLines: newRows,
			historySize: 80,
			height: 41,
			fallbackFrontier: 17,
		});
		expect(mapped.uncertain).toBe(true);
		expect(mapped.frontier).toBe(17);
	});

	it("resets the frontier to zero when tmux reports authoritative empty history", () => {
		const newRows = mapIndexes.flatMap(index => mapPlain(`new transcript row ${index}`)(100));
		const mapped = __mapHostHistoryToFrameForTest(newRows, [], 0, newRows.length, {
			previousLines: newRows,
			previousFrontier: 17,
			historySize: 0,
			height: 41,
			fallbackFrontier: 17,
		});
		expect(mapped).toEqual({ frontier: 0 });
	});

	it("keeps the known frontier when repeated rows have different lengths", () => {
		const newRows = [...Array.from({ length: 10 }, () => "x"), ...Array.from({ length: 10 }, () => "x".repeat(40))];
		const history = Array.from({ length: 10 }, () => "x");
		const mapped = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length, {
			previousLines: newRows,
			previousFrontier: 10,
			historySize: 10,
			height: 10,
			fallbackFrontier: 10,
		});
		expect(mapped).toEqual({ frontier: 10, uncertain: true });
	});

	it("keeps the uncertain frontier when the history-match search is truncated", () => {
		const newRows = Array.from({ length: 1020 }, () => "x");
		const history = Array.from({ length: 256 }, () => "x");
		const mapped = __mapHostHistoryToFrameForTest(newRows, history, 0, newRows.length, {
			historySize: 1000,
			height: 20,
			previousFrontier: 1000,
		});
		expect(mapped).toEqual({ frontier: 1000, uncertain: true });
	});

	it("clips mapped card header prefixes using the lane content representation", () => {
		const frame = ["┌─ Bash card title ─┐"];
		const mapped = __mapHostHistoryToFrameForTest(frame, ["┌─ Bash ca"], 0, frame.length);
		expect(mapped).toEqual({ frontier: 0, prefix: "Bashca" });
		const clipped = __clipUncommittedLaneRowForTest(frame[0]!, 40, 40, mapped.prefix!);
		expect(clipped).toBe("rd title ─┐");
	});

	it("clips raw lane prefixes that retain box-drawing characters", () => {
		expect(__clipUncommittedLaneRowForTest("ab─cdef", 40, 40, "ab─")).toBe("cdef");
		expect(__clipUncommittedLaneRowForTest("┌─ Bash card title ─┐", 40, 40, "┌─Bashca")).toBe("rd title ─┐");
		expect(__clipUncommittedLaneRowForTest("│abcdef│", 40, 40, "│ab")).toBe("cdef│");
	});
});

describe("tmux resize history accounting", () => {
	it("keeps every wrapped source row across a height-only shrink and grow", async () => {
		let lines = 0;
		const { terminal, tui } = await createTui(117, 41, () => lines, true);
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 3;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(117, 26);
			await terminal.waitForRender();
			for (let line = 4; line <= 36; line++) {
				lines = line;
				tui.requestRender();
				await terminal.waitForRender();
			}
			terminal.resize(117, 41);
			await terminal.waitForRender();
			lines = 140;
			tui.requestRender();
			await terminal.waitForRender();
			expectCompleteOnce(terminal, 140);
		} finally {
			tui.stop();
		}
	});
	it("keeps wrapped rows across the resize stream schedule", async () => {
		const schedule: Array<[number, number, number]> = [
			[3, 52, 20],
			[6, 47, 13],
			[9, 119, 42],
			[12, 50, 19],
			[13, 117, 41],
			[15, 50, 19],
			[16, 117, 41],
			[18, 50, 19],
			[19, 117, 41],
		];
		let lines = 0;
		const { terminal, tui } = await createTui(117, 41, () => lines, true);
		try {
			tui.start();
			await terminal.waitForRender();
			let rendered = 0;
			const advanceTo = async (target: number) => {
				while (rendered < target) {
					rendered += 1;
					lines = rendered;
					tui.requestRender();
					await terminal.waitForRender();
				}
			};
			for (const [line, columns, rows] of schedule) {
				await advanceTo(line);
				terminal.resize(columns, rows);
				await terminal.waitForRender();
			}
			await advanceTo(140);
			expectCompleteOnce(terminal, 140);
		} finally {
			tui.stop();
		}
	});

	it("repairs an old-width frame written after the host resized but before SIGWINCH", async () => {
		let lines = 0;
		let terminal!: TmuxTerminal;
		let resized = false;
		const created = await createTui(
			117,
			41,
			() => lines,
			true,
			count => {
				if (!resized && count === 30) {
					resized = true;
					// The host resizes while the application is rendering at 117x41.
					terminal.resizeGridOnly(117, 26);
				}
			},
		);
		terminal = created.terminal;
		const { tui } = created;
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 3;
			tui.requestRender();
			await terminal.waitForRender();
			lines = 30;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.notifyResize(117, 26);
			tui.requestRender();
			await terminal.waitForRender();
			lines = 140;
			tui.requestRender();
			await terminal.waitForRender();
			expectCompleteOnce(terminal, 140);
		} finally {
			tui.stop();
		}
	});

	it("does not write an old-width frame while the tmux grid has resized but the child tty has not", async () => {
		let lines = 0;
		const terminal = new TmuxTerminal(117, 41);
		seedOpaqueShellHistory(terminal);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: width => [
				...Array.from({ length: lines }, (_, index) => ` SRC-${String(index).padStart(3, "0")}`),
				` FRAME-${width}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "pre-sigwinch", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 3;
			tui.requestRender();
			await terminal.waitForRender();
			// A normal resize arms the probe window for the rest of the drag.
			terminal.resize(100, 41);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			// tmux has already applied the next pane grid, but the child PTY still
			// reports 100x41 and SIGWINCH has not been delivered yet.
			terminal.resizeGridOnly(52, 20);
			lines = 18;
			tui.requestRender();
			await terminal.waitForRender();
			const early = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			expect(early.some(line => line === "FRAME-52")).toBe(true);
			expect(early.some(line => line === "FRAME-100")).toBe(false);
			expect(terminal.columns).toBe(100);
			terminal.notifyResize(52, 20);
			tui.requestRender();
			await terminal.waitForRender();
			lines = 40;
			tui.requestRender();
			await terminal.waitForRender();
			const text = terminal
				.getScrollBuffer()
				.map(line => Bun.stripANSI(line).trim())
				.join("\n");
			const seen = Array.from({ length: 40 }, (_, index) => {
				const marker = `SRC-${String(index).padStart(3, "0")}`;
				return text.split(marker).length - 1;
			});
			expect(seen).toEqual(Array.from({ length: 40 }, () => 1));
		} finally {
			tui.stop();
		}
	});

	it("fills pulled transcript rows in the viewport on height growth with composer cursor", async () => {
		const terminal = new TmuxTerminal(80, 12);
		terminal.write("\x1b[2J\x1b[H");
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: 48 }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = {
			invalidate() {},
			render: () => ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"],
		};
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "review-fixture", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(80, 20);
			await terminal.waitForRender();
			tui.requestRender();
			await terminal.waitForRender();
			const viewport = terminal.getViewport().map(line => Bun.stripANSI(line).trim());
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			const bodyRows = all.filter(line => /^BODY-\d{3}$/.test(line));
			expect(bodyRows).toHaveLength(48);
			expect(new Set(bodyRows).size).toBe(48);
			expect(viewport.slice(0, 16)).toEqual(
				Array.from({ length: 16 }, (_, index) => `BODY-${String(32 + index).padStart(3, "0")}`),
			);
			expect(viewport.filter(line => line.length === 0)).toEqual([]);
		} finally {
			tui.stop();
		}
	});

	it("puts spare rows above the pinned composer instead of between history and continuation", async () => {
		let preview = true;
		const terminal = new TmuxTerminal(80, 20);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => [
				" header",
				...Array.from({ length: 31 }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
				...(preview ? ["", " Working…"] : []),
			],
		});
		const footerRows = ["[status]", "[top]", "[editor]", "[border]"];
		const footer = { invalidate() {}, render: () => footerRows };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "spare-rows", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			preview = false;
			tui.requestRender();
			await terminal.waitForRender();
			const viewport = terminal.getViewport().map(line => Bun.stripANSI(line).trim());
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			const bodies = all.filter(line => /^BODY-\d{3}$/u.test(line));
			expect(bodies).toHaveLength(31);
			expect(new Set(bodies).size).toBe(31);
			expect(viewport.slice(0, 14)).toEqual(
				Array.from({ length: 14 }, (_, index) => `BODY-${String(17 + index).padStart(3, "0")}`),
			);
			expect(viewport.slice(14, 16)).toEqual(["", ""]);
			expect(viewport.slice(16)).toEqual(footerRows);
		} finally {
			tui.stop();
		}
	});

	it("resynchronizes past a cut history row without repeating later rows", async () => {
		let lines = 0;
		let corruptHistory = false;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				const state = terminal.hostResizeState();
				if (corruptHistory && state.historyLines.length >= 6) {
					state.historyLines = state.historyLines.slice();
					state.historyLines[state.historyLines.length - 3] = " CORRUPT-CUT";
				}
				return state;
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "cut-history", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 40;
			tui.requestRender();
			await terminal.waitForRender();
			corruptHistory = true;
			terminal.resize(80, 16);
			await Bun.sleep(60);
			await terminal.waitForRender();
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			const bodies = all.filter(line => /^BODY-\d{3}$/u.test(line));
			expect(bodies).toHaveLength(40);
			expect(new Set(bodies).size).toBe(40);
		} finally {
			tui.stop();
		}
	});

	it("falls back promptly when the host resize query times out", async () => {
		let lines = 0;
		let queries = 0;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: () => {
				queries++;
				return new Promise(() => {});
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-timeout", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 40;
			tui.requestRender();
			await terminal.waitForRender();
			const started = performance.now();
			terminal.resize(80, 20);
			await Bun.sleep(240);
			await terminal.waitForRender();
			const elapsed = performance.now() - started;
			expect(queries).toBe(1);
			expect(elapsed).toBeLessThan(450);
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			expect(all.filter(line => /^BODY-\d{3}$/u.test(line)).length).toBe(40);
			expect(
				terminal
					.getViewport()
					.map(line => Bun.stripANSI(line).trim())
					.slice(-4),
			).toEqual(["[status]", "[top]", "[editor]", "[border]"]);
		} finally {
			tui.stop();
		}
	});

	it("re-queries after a resize burst and settles on the final geometry", async () => {
		let lines = 0;
		let queries = 0;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				queries++;
				const state = terminal.hostResizeState();
				await Bun.sleep(30);
				if (signal.aborted) return undefined;
				return state;
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-burst", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 40;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(80, 20);
			await Bun.sleep(10);
			terminal.resize(80, 24);
			await Bun.sleep(200);
			await terminal.waitForRender();
			expect(queries).toBeGreaterThanOrEqual(2);
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			const bodies = all.filter(line => /^BODY-\d{3}$/u.test(line));
			expect(bodies).toHaveLength(40);
			expect(new Set(bodies).size).toBe(40);
			expect(terminal.getViewport()).toHaveLength(24);
		} finally {
			tui.stop();
		}
	});

	it("flushes held output and cancels the wait on stop", async () => {
		let lines = 0;
		const { promise: queryStarted, resolve: started } = Promise.withResolvers<void>();
		let signalSeen: AbortSignal | undefined;
		const terminal = new TmuxTerminal(80, 12);
		const written: string[] = [];
		const originalWrite = terminal.write.bind(terminal);
		terminal.write = data => {
			written.push(data);
			originalWrite(data);
		};
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: ({ signal }) => {
				signalSeen = signal;
				started();
				return new Promise(() => {});
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-stop", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 20;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(80, 20);
			await queryStarted;
			const ack = await tui.submitTerminalOutput({
				operation: { type: "queued-output", bytes: new TextEncoder().encode("HELD-STOP") },
			});
			expect(ack.status).toBe("written");
			expect(written.some(data => data.includes("HELD-STOP"))).toBe(false);
			tui.stop();
			expect(signalSeen?.aborted).toBe(true);
			expect(written.some(data => data.includes("HELD-STOP"))).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("flushes held output when the host resize query rejects", async () => {
		let lines = 0;
		const { promise: queryStarted, resolve: started } = Promise.withResolvers<void>();
		let rejectQuery!: (error: Error) => void;
		const terminal = new TmuxTerminal(80, 12);
		const written: string[] = [];
		const originalWrite = terminal.write.bind(terminal);
		terminal.write = data => {
			written.push(data);
			originalWrite(data);
		};
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: () => {
				started();
				const query = Promise.withResolvers<HostResizeState | undefined>();
				rejectQuery = query.reject;
				return query.promise;
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-crash", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 20;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(80, 20);
			await queryStarted;
			const ack = await tui.submitTerminalOutput({
				operation: { type: "queued-output", bytes: new TextEncoder().encode("HELD-CRASH") },
			});
			expect(ack.status).toBe("written");
			expect(written.some(data => data.includes("HELD-CRASH"))).toBe(false);
			rejectQuery(new Error("query crash"));
			await Bun.sleep(30);
			expect(written.some(data => data.includes("HELD-CRASH"))).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("accepts typing during the resize wait and renders it after the query settles", async () => {
		let lines = 0;
		let typed = "";
		const { promise: queryStarted, resolve: started } = Promise.withResolvers<void>();
		let releaseQuery!: () => void;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: ({ signal }) => {
				started();
				const query = Promise.withResolvers<HostResizeState | undefined>();
				releaseQuery = () => {
					if (signal.aborted) query.resolve(undefined);
					else query.resolve(terminal.hostResizeState());
				};
				return query.promise;
			},
		});
		const focus = {
			invalidate() {},
			render: () => ["[focus]"],
			handleInput: (data: string) => {
				typed += data;
				tui.requestRender();
			},
		};
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => [
				...Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
				` TYPED-${typed}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-typing", revision: 0n });
		tui.setFocus(focus);
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 20;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(80, 20);
			await queryStarted;
			terminal.emitInput("x");
			expect(typed).toBe("x");
			releaseQuery();
			await Bun.sleep(50);
			await terminal.waitForRender();
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			expect(all.some(line => line.includes("TYPED-x"))).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("does not probe tmux across many streamed frames without a resize", async () => {
		let lines = 0;
		let probes = 0;
		let typed = "";
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				probes++;
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const focus = {
			invalidate() {},
			render: () => ["[focus]"],
			handleInput: (data: string) => {
				typed += data;
				tui.requestRender();
			},
		};
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => [
				...Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
				` TYPED-${typed}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "probe-idle", revision: 0n });
		tui.setFocus(focus);
		try {
			tui.start();
			await terminal.waitForRender();
			for (let frame = 0; frame < 30; frame++) {
				lines += 1;
				tui.requestRender();
				if (frame % 5 === 0) terminal.emitInput("x");
				await Bun.sleep(20);
			}
			await Bun.sleep(550);
			expect(probes).toBe(0);
			expect(typed.length).toBeGreaterThan(0);
		} finally {
			tui.stop();
		}
	});

	it("probes at most once per written frame during a drag and stops after the window", async () => {
		let lines = 0;
		let probes = 0;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				probes++;
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "probe-drag", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 5;
			tui.requestRender();
			await terminal.waitForRender();
			const probesBefore = probes;
			const writesBefore = terminal.writeCount;
			for (let frame = 0; frame < 8; frame++) {
				if (frame % 2 === 0) terminal.resize(frame === 0 ? 60 : 52 + frame, 20);
				lines += 1;
				tui.requestRender();
				await terminal.waitForRender();
			}
			const dragProbes = probes - probesBefore;
			const dragWrites = terminal.writeCount - writesBefore;
			expect(dragProbes).toBeGreaterThan(0);
			expect(dragProbes).toBeLessThanOrEqual(dragWrites);
			await Bun.sleep(550);
			const afterWindow = probes;
			for (let frame = 0; frame < 6; frame++) {
				lines += 1;
				tui.requestRender();
				await terminal.waitForRender();
			}
			expect(probes).toBe(afterWindow);
		} finally {
			tui.stop();
		}
	});

	it("falls back and keeps typing responsive when the geometry probe fails", async () => {
		let lines = 0;
		let typed = "";
		let probeCalls = 0;
		let queries = 0;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				queries++;
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				probeCalls++;
				throw new Error("missing tmux geometry probe");
			},
		});
		const focus = {
			invalidate() {},
			render: () => ["[focus]"],
			handleInput: (data: string) => {
				typed += data;
				tui.requestRender();
			},
		};
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => [
				...Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
				` TYPED-${typed}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "probe-fallback", revision: 0n });
		tui.setFocus(focus);
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 20;
			tui.requestRender();
			await terminal.waitForRender();
			// No resize: even the geometry callback is not touched.
			expect(probeCalls).toBe(0);
			terminal.resize(80, 20);
			await terminal.waitForRender();
			// The failed probe backs off instead of blocking every frame.
			expect(probeCalls).toBe(1);
			terminal.emitInput("x");
			expect(typed).toBe("x");
			await terminal.waitForRender();
			expect(probeCalls).toBe(1);
			expect(queries).toBe(1);
			const all = terminal.getScrollBuffer().map(line => Bun.stripANSI(line).trim());
			expect(all.some(line => line.includes("TYPED-x"))).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("does not query the host when the terminal size is unchanged", async () => {
		let lines = 0;
		let queries = 0;
		const terminal = new TmuxTerminal(80, 12);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				queries++;
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: lines }, (_, index) => ` BODY-${String(index).padStart(3, "0")}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "query-unchanged", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 20;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.notifyResize(80, 12);
			await Bun.sleep(30);
			expect(queries).toBe(0);
			terminal.resize(80, 20);
			await Bun.sleep(30);
			expect(queries).toBe(1);
		} finally {
			tui.stop();
		}
	});

	it("moves an authoritative override to a third pane size seen only by the probe", async () => {
		let lines = 0;
		const terminal = new TmuxTerminal(117, 41);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: width => [
				...Array.from({ length: lines }, (_, index) => ` SRC-${String(index).padStart(3, "0")}`),
				` FRAME-${width}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "third-size", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 3;
			tui.requestRender();
			await terminal.waitForRender();
			// Arm the drag window, then jump to 52x20 before SIGWINCH updates the tty.
			terminal.resize(100, 41);
			await terminal.waitForRender();
			terminal.resizeGridOnly(52, 20);
			lines = 8;
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			expect(terminal.getScrollBuffer().some(line => Bun.stripANSI(line).trim() === "FRAME-52")).toBe(true);
			// The pane jumps straight to a third size before the tty sees 52x20.
			terminal.resizeGridOnly(47, 13);
			lines = 12;
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			expect(terminal.columns).toBe(100);
			expect(terminal.getViewport().some(line => Bun.stripANSI(line).trim() === "FRAME-47")).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("does not keep an override when probes are in backoff and the tty adopts a third size", async () => {
		let lines = 0;
		let failProbe = false;
		let probes = 0;
		const terminal = new TmuxTerminal(117, 41);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				probes++;
				if (failProbe) throw new Error("tmux probe unavailable");
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: width => [
				...Array.from({ length: lines }, (_, index) => ` SRC-${String(index).padStart(3, "0")}`),
				` FRAME-${width}`,
			],
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "backoff-third-size", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 3;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(100, 41);
			await terminal.waitForRender();
			terminal.resizeGridOnly(52, 20);
			lines = 8;
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			expect(terminal.getScrollBuffer().some(line => Bun.stripANSI(line).trim() === "FRAME-52")).toBe(true);
			failProbe = true;
			// The tty finally adopts the third size while the probe is in backoff.
			terminal.resize(47, 13);
			lines = 12;
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			expect(terminal.getViewport().some(line => Bun.stripANSI(line).trim() === "FRAME-47")).toBe(true);
			const probesAfterResize = probes;
			lines = 13;
			tui.requestRender();
			await terminal.waitForRender();
			expect(probes).toBe(probesAfterResize);
			expect(terminal.getViewport().some(line => Bun.stripANSI(line).trim() === "FRAME-47")).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("flushes settled rows without scheduling a render when stop interrupts a resize", async () => {
		const terminal = new TmuxTerminal(80, 24);
		let queries = 0;
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				queries++;
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 10; index++) {
			const marker = `[b-${index}]`;
			expected.push(marker);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, marker, `b-bot-${index}`],
			});
		}
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "stop-resize", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			terminal.resize(70, 24);
			await terminal.waitForRender();
			editor.height = 24;
			tui.setTemporaryBottomChrome(true);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			// tmux applies a further grid change before SIGWINCH while GJC exits.
			terminal.resizeGridOnly(47, 8);
			const queriesBefore = queries;
			let renderRequests = 0;
			const requestRender = tui.requestRender.bind(tui);
			tui.requestRender = (...args: Parameters<typeof requestRender>) => {
				renderRequests++;
				requestRender(...args);
			};
			tui.stop();
			const writesAfterStop = terminal.writeCount;
			await Bun.sleep(60);
			expect(queries).toBe(queriesBefore);
			expect(renderRequests).toBe(0);
			expect(terminal.writeCount).toBe(writesAfterStop);
			const joined = terminal
				.getScrollBuffer()
				.map(line => Bun.stripANSI(line).trim())
				.join("\n");
			for (const marker of expected) {
				expect(joined.split(marker).length - 1).toBe(1);
			}
		} finally {
			if (tui.isRunning) tui.stop();
		}
	});

	it("does not record a skipped manual follow frame while geometry is stale", async () => {
		let lines = 0;
		const terminal = new TmuxTerminal(80, 20);
		const tui = new TUI(terminal, true, {
			widthSettleMs: 0,
			queryHostResize: async ({ signal }) => {
				if (!(await terminal.drainOutput(signal))) return undefined;
				return terminal.hostResizeState();
			},
			queryHostResizeGeometry: () => {
				const state = terminal.hostResizeState(0);
				return { columns: state.columns, rows: state.rows };
			},
		});
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: width =>
				Array.from({ length: lines }, (_, index) => ` SRC-${String(index).padStart(3, "0")}-${width}`),
		});
		const footer = { invalidate() {}, render: () => ["[status]", "[top]", "[editor]", "[border]"] };
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "follow-skip", revision: 0n });
		try {
			tui.start();
			await terminal.waitForRender();
			lines = 18;
			tui.requestRender();
			await terminal.waitForRender();
			terminal.resize(70, 20);
			await terminal.waitForRender();
			expect(tui.scrollViewportBy(-2)).toBe(true);
			await terminal.waitForRender();
			terminal.resizeGridOnly(52, 20);
			expect(tui.followLiveViewport()).toBe(false);
			terminal.notifyResize(52, 20);
			await terminal.waitForRender();
			await terminal.waitForRender();
			expect(tui.followLiveViewport()).toBe(true);
			await terminal.waitForRender();
		} finally {
			tui.stop();
		}
	});
});
