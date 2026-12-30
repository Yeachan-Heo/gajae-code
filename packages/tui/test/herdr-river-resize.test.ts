import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
	windowsMode?: boolean;
	resizeRetainsHistory?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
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
		this.resizeRetainsHistory = options.resizeRetainsHistory === true;
	}
}

// Duplicate long-row counts are unchanged from dev c3505 under host reflow of
// already archived wrapped rows; the branch must keep those counts bounded and
// eliminate the viewport blanks present on dev after the resize sequence.
const HOSTS: Array<[string, HostOptions, number]> = [
	["herdr", { reflow: "all", anchor: "bottom", reflowCursorLine: true, resizeRetainsHistory: true }, 32],
	["tmux", { reflow: "all", reflowCursorLine: false }, 31],
	["plain", { reflow: "except-cursor", reflowCursorLine: false }, 31],
	["clip", { reflow: "clip", reflowCursorLine: false, windowsMode: true }, 2],
];

function riverStats(term: VirtualTerminal) {
	const all = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
	const viewport = all.slice(-term.rows);
	const markers = all
		.map(line => /RIVER-tick-(\d+)/.exec(line)?.[1])
		.filter((value): value is string => value !== undefined)
		.map(Number);
	const seen = new Set<number>();
	let duplicates = 0;
	for (const marker of markers) {
		if (seen.has(marker)) duplicates++;
		else seen.add(marker);
	}
	return {
		missing: Array.from({ length: 24 }, (_, index) => index).filter(index => !seen.has(index)).length,
		duplicates,
		viewportBlanks: viewport.filter(line => line.length === 0).length,
	};
}

async function runRiverResize(options: HostOptions, duplicateBaseline: number): Promise<void> {
	const term = new Host(117, 41, options);
	const tui = new TUI(term, true, { widthSettleMs: 0 });
	const body = new Container();
	body.addChild({
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: () => Array.from({ length: 20 }, (_, index) => `history-${index}`),
	});
	const tickLines: string[] = [];
	let settled = false;
	body.addChild({
		moveToTranscriptTail() {},
		isTranscriptSettled: () => settled,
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
	const resize = async (width: number, height: number) => {
		term.resize(width, height);
		await term.waitForRender();
		await term.waitForRender();
	};
	try {
		tui.start();
		await term.waitForRender();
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
		let scheduleIndex = 0;
		for (let index = 0; index < 24; index++) {
			tickLines.push(`RIVER-tick-${String(index).padStart(3, "0")} 한국어스트림 ${"A".repeat(80)}`);
			revision += 1n;
			tui.setViewportOutputSource({ identity: "river", revision });
			tui.requestRender();
			await term.waitForRender();
			await Bun.sleep(130);
			while (scheduleIndex < schedule.length && schedule[scheduleIndex]![0] === index + 1) {
				const [, width, height] = schedule[scheduleIndex++]!;
				await resize(width, height);
			}
		}
		while (scheduleIndex < schedule.length) {
			const [, width, height] = schedule[scheduleIndex++]!;
			await resize(width, height);
		}
		settled = true;
		tui.requestRender();
		await term.waitForRender();
		await term.waitForRender();
		const after = riverStats(term);
		const retainsHistory = options.resizeRetainsHistory === true;
		expect(after.missing).toBe(0);
		expect(after.duplicates).toBeLessThanOrEqual(duplicateBaseline);
		// Herdr keeps rows archived during shrink in native history when the
		// cursor is not on the bottom row; repainting them duplicates history.
		expect(after.viewportBlanks).toBe(retainsHistory ? 13 : 0);
	} finally {
		tui.stop();
		await term.flush();
	}
}

describe("long streaming rows across Herdr resize sequence", () => {
	for (const [name, options, duplicateBaseline] of HOSTS) {
		it(`keeps markers present and viewport full while host reflow duplicates stay at the dev baseline (${name})`, async () => {
			await runRiverResize(options, duplicateBaseline);
		});
	}
});
