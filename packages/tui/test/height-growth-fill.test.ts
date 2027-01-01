import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
	windowsMode?: boolean;
	resizePullsHistory?: boolean;
	resizeRetainsHistory?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	readonly resizePullsHistory: boolean;
	readonly resizeRetainsHistory: boolean;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
			windowsMode: options.windowsMode === true,
			preserveShrinkRows: options.anchor === "bottom",
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
		this.resizePullsHistory = options.resizePullsHistory === true;
		this.resizeRetainsHistory = options.resizeRetainsHistory === true;
	}
}

const HOSTS: Array<[string, HostOptions]> = [
	["herdr", { reflow: "all", anchor: "bottom", reflowCursorLine: true, resizeRetainsHistory: true }],
	["full reflow", { reflow: "all", reflowCursorLine: false }],
	["plain", { reflow: "except-cursor", reflowCursorLine: false }],
	["clip", { reflow: "clip", reflowCursorLine: false, windowsMode: true }],
];

function markers(lines: string[]): number[] {
	return lines
		.map(line => /^\[b-(\d+)\]$/.exec(line)?.[1])
		.filter((value): value is string => value !== undefined)
		.map(Number);
}

async function runGrowth(
	hostName: string,
	options: HostOptions,
	cursor: "composer" | "bottom",
	resize: "height" | "width+height",
) {
	const term = new Host(80, 12, options);
	const tui = new TUI(term, true, { widthSettleMs: 0 });
	const body = new Container();
	body.addChild({
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: () => Array.from({ length: 48 }, (_, index) => `[b-${index}]`),
	});
	const footer = {
		render: () =>
			cursor === "composer"
				? ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"]
				: ["[status]", "[top]", "[editor]", `${CURSOR_MARKER}[border]`],
		invalidate() {},
	};
	tui.addChild(body);
	tui.addChild(footer);
	tui.setViewportAnchorComponent(body);
	tui.setBottomPinnedComponent(footer);
	tui.setViewportOutputSource({ identity: "chat", revision: 0n });
	try {
		tui.start();
		await term.waitForRender();
		if (resize === "height") term.resize(80, 20);
		else term.resize(100, 20);
		await term.waitForRender();
		await term.waitForRender();
		tui.requestRender();
		await term.waitForRender();
		const all = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		const viewport = term.getViewport().map(line => Bun.stripANSI(line).trimEnd());
		const found = markers(all);
		const seen = new Set(found);
		const duplicateCount = found.length - seen.size;
		const hostPulls = hostName !== "clip";
		const retainsHistory = options.resizeRetainsHistory === true;
		if (retainsHistory && cursor === "composer") {
			// Herdr keeps rows archived on a height cut in native history when the
			// cursor is not on the bottom row. Repainting them duplicates history.
			expect(duplicateCount).toBe(0);
			expect(viewport.filter(line => line.length === 0)).toEqual(Array(8).fill(""));
			expect(all.filter(line => line.length === 0).length).toBe(8);
		} else {
			expect(viewport.filter(line => line.length === 0)).toEqual([]);
			expect(all.filter(line => line.length === 0)).toEqual([]);
			expect(duplicateCount).toBeLessThanOrEqual(cursor === "composer" || !hostPulls ? 8 : 0);
		}
		expect(found.length).toBeGreaterThanOrEqual(48);
		expect(seen.size).toBe(48);
		if (cursor === "bottom" && hostPulls) {
			expect(found).toEqual(Array.from({ length: 48 }, (_, index) => index));
		}
		expect(found[found.length - 1]).toBe(47);
	} finally {
		tui.stop();
		await term.flush();
	}
}

describe("height growth viewport fill", () => {
	for (const [hostName, options] of HOSTS) {
		const retainsHistory = options.resizeRetainsHistory === true;
		for (const resize of ["height", "width+height"] as const) {
			const composerAction = retainsHistory
				? "keeps archived transcript rows blank when the visible composer cursor cannot pull"
				: "fills archived transcript rows when the visible composer cursor cannot pull";
			it(`${composerAction} (${hostName}, ${resize})`, async () => {
				await runGrowth(hostName, options, "composer", resize);
			});
			it(`pulls archived transcript rows with a bottom-parked cursor (${hostName}, ${resize})`, async () => {
				await runGrowth(hostName, options, "bottom", resize);
			});
		}
	}

	// tmux pulls history back itself, so a fill would leave a second copy in scrollback.
	for (const [width, name] of [
		[80, "height"],
		[100, "width+height"],
	] as const) {
		it(`does not repaint archived rows when the host pulls history (${name})`, async () => {
			const term = new Host(80, 12, { reflow: "all", reflowCursorLine: false, resizePullsHistory: true });
			const tui = new TUI(term, true, { widthSettleMs: 0 });
			const body = new Container();
			body.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => Array.from({ length: 48 }, (_, index) => `[b-${index}]`),
			});
			const footer = {
				render: () => ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"],
				invalidate() {},
			};
			tui.addChild(body);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 0n });
			try {
				tui.start();
				await term.waitForRender();
				term.resize(width, 20);
				await term.waitForRender();
				await term.waitForRender();
				tui.requestRender();
				await term.waitForRender();
				const found = markers(term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd()));
				expect(found).toEqual(Array.from({ length: 48 }, (_, index) => index));
			} finally {
				tui.stop();
				await term.flush();
			}
		});
	}

	it("keeps native history single-copy across a Herdr height shrink and regrowth", async () => {
		const term = new Host(117, 41, {
			reflow: "all",
			anchor: "bottom",
			reflowCursorLine: true,
			resizeRetainsHistory: true,
		});
		const tui = new TUI(term, true, { widthSettleMs: 0 });
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: 12 }, (_, index) => `history-${String(index).padStart(2, "0")}`),
		});
		const tickLines: string[] = [];
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => tickLines.slice(),
		});
		const footer = {
			render: () => ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"],
			invalidate() {},
		};
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "river", revision: 0n });
		let revision = 0n;
		const markerStats = () => {
			const all = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const markers = all
				.map(line => /RIVER-tick-(\d+)/.exec(line)?.[1])
				.filter((value): value is string => value !== undefined)
				.map(Number);
			const seen = new Set(markers);
			return {
				markers,
				duplicates: markers.length - seen.size,
				missing: Array.from({ length: 39 }, (_, index) => index + 1).filter(index => !seen.has(index)),
				blanks: all.filter(line => line.length === 0).length,
			};
		};
		const append = async (index: number) => {
			tickLines.push(`RIVER-tick-${String(index).padStart(3, "0")} 한국어스트림 한국어스트림 ${"A".repeat(60)}`);
			revision += 1n;
			tui.setViewportOutputSource({ identity: "river", revision });
			tui.requestRender();
			await term.waitForRender();
		};
		const resize = async (height: number) => {
			term.resize(117, height);
			await term.waitForRender();
			await term.waitForRender();
			tui.requestRender();
			await term.waitForRender();
		};
		try {
			tui.start();
			await term.waitForRender();
			for (let index = 1; index <= 35; index++) await append(index);
			await resize(26);
			for (let index = 36; index <= 39; index++) await append(index);
			const shrunk = markerStats();
			expect(shrunk.missing).toEqual([]);
			expect(shrunk.duplicates).toBe(0);
			await resize(41);
			const grown = markerStats();
			expect(grown.missing).toEqual([]);
			expect(grown.duplicates).toBe(0);
			expect(grown.blanks).toBeLessThanOrEqual(15);
		} finally {
			tui.stop();
			await term.flush();
		}
	});
});
