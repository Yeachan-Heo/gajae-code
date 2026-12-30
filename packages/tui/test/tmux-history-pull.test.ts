import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

class TmuxPullHost extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizePullsHistory = true;
	constructor(cols: number, rows: number) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: false,
			pullHistoryOnHeightGrowth: true,
		});
		this.resizeReflow = "all";
	}
}

function displayWidth(char: string): number {
	const code = char.codePointAt(0) ?? 0;
	return code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3))
		? 2
		: 1;
}

function wrapDisplay(line: string, width: number): string[] {
	const rows: string[] = [];
	let row = "";
	let used = 0;
	for (const char of line) {
		const cell = displayWidth(char);
		if (used + cell > width && row.length > 0) {
			rows.push(row);
			row = "";
			used = 0;
		}
		row += char;
		used += cell;
	}
	if (row.length > 0 || rows.length === 0) rows.push(row);
	return rows;
}

function markerStats(term: VirtualTerminal, lineCount: number) {
	const all = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
	const viewport = all.slice(-term.rows);
	const seen = new Set<number>();
	let duplicates = 0;
	for (const line of all) {
		const match = /SRC-(\d{3})/.exec(line);
		if (!match) continue;
		const marker = Number(match[1]);
		if (seen.has(marker)) duplicates++;
		else seen.add(marker);
	}
	return {
		missing: Array.from({ length: lineCount }, (_, index) => index).filter(index => !seen.has(index)),
		duplicates,
		viewportBlanks: viewport.filter(line => line.length === 0).length,
	};
}

describe("tmux height-growth history pull", () => {
	it("keeps every streamed row after the recorded resize sequence", async () => {
		const term = new TmuxPullHost(117, 41);
		const tui = new TUI(term, true, { widthSettleMs: 0 });
		const body = new Container();
		body.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: 20 }, (_, index) => `history-${index}`),
		});
		const lines: string[] = [];
		const stream = {
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: (width: number) => lines.flatMap(line => wrapDisplay(line, width)),
		};
		body.addChild(stream);
		const footer = {
			render: () => ["[status]", "[top]", `${CURSOR_MARKER}[editor]`, "[border]"],
			invalidate() {},
		};
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "tmux-pull", revision: 0n });
		let revision = 0n;
		let previousHeight = 41;
		const resize = async (width: number, height: number) => {
			const logOffset = term.getWriteLog().join("").length;
			term.resize(width, height);
			await term.waitForRender();
			await term.waitForRender();
			if (height > previousHeight) {
				const emitted = term.getWriteLog().join("").slice(logOffset);
				expect(emitted).not.toContain("\r\x1bD");
			}
			previousHeight = height;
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
			for (let index = 0; index < 44; index++) {
				lines.push(` SRC-${String(index).padStart(3, "0")} 한국어스트림 ${"A".repeat(80)}`);
				revision += 1n;
				tui.setViewportOutputSource({ identity: "tmux-pull", revision });
				tui.requestRender();
				await term.waitForRender();
				while (scheduleIndex < schedule.length && schedule[scheduleIndex]![0] === index + 1) {
					const [, width, height] = schedule[scheduleIndex++]!;
					await resize(width, height);
				}
			}
			while (scheduleIndex < schedule.length) {
				const [, width, height] = schedule[scheduleIndex++]!;
				await resize(width, height);
			}
			const stats = markerStats(term, 44);
			expect(stats.missing).toEqual([]);
			expect(stats.duplicates).toBe(0);
			expect(stats.viewportBlanks).toBe(0);
		} finally {
			tui.stop();
			await term.flush();
		}
	});
});
