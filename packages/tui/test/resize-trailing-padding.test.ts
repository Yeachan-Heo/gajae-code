import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

function cardLines(id: string, body: string[], width: number): string[] {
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
	// Matches an inline Bash/Read output block inside Box(paddingX=1):
	// the block paints and resets its background, and Box pads one plain
	// trailing cell without restoring the background.
	return rows.map(row => ` \x1b[48;5;236m${row.padEnd(blockWidth).slice(0, blockWidth)}\x1b[49m `);
}

function makeLines(lines: string[]) {
	return {
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: () => lines,
	};
}

function makeCard(id: string, body: string[]) {
	return {
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: (width: number) => cardLines(id, body, width),
	};
}

async function verifyWidthMinusOne(options: HostOptions, liveAppend: boolean) {
	const term = new Host(180, 24, options);
	const tui = new TUI(term, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const expected: string[] = [];
	const addCard = (index: number) => {
		const body = [`[card-${index}-cmd]`, `[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-more]`];
		expected.push(`card-${index}`, ...body);
		chat.addChild(makeCard(`card-${index}`, body));
	};
	const initialCount = liveAppend ? 2 : 5;
	for (let index = 0; index < initialCount; index++) addCard(index);
	const footer = { render: () => ["status", "editor"], invalidate() {} };
	tui.addChild(chat);
	tui.addChild(footer);
	tui.setViewportAnchorComponent(chat);
	tui.setBottomPinnedComponent(footer);
	tui.setViewportOutputSource({ identity: "chat", revision: 0n });
	try {
		tui.start();
		await term.waitForRender();
		if (liveAppend) {
			for (let index = initialCount; index < 7; index++) addCard(index);
			tui.requestRender();
			await term.waitForRender();
		}
		const collectMarkers = (lines: string[]) =>
			lines
				.map(line => /\[card-\d+-[a-z]+\]|card-\d+/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);

		term.resize(179, 24);
		await term.waitForRender();
		const narrowed = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(narrowed.filter(line => line.length === 0)).toEqual([]);
		expect(collectMarkers(narrowed)).toEqual(expected);

		term.resize(180, 24);
		await term.waitForRender();
		const restored = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(restored.filter(line => line.length === 0)).toEqual([]);
		expect(collectMarkers(restored)).toEqual(expected);
	} finally {
		tui.stop();
	}
}

describe("resize trailing padding", () => {
	it("does not wrap a plain trailing pad into blank rows on full render", async () => {
		await verifyWidthMinusOne({ reflow: "all", anchor: "bottom" }, false);
	});
	it("does not wrap a plain trailing pad into blank rows on live append", async () => {
		await verifyWidthMinusOne({ reflow: "all", anchor: "bottom" }, true);
	});
	it("keeps rows single-spaced for tmux and plain resize hosts", async () => {
		await verifyWidthMinusOne({ reflow: "all" }, false);
		await verifyWidthMinusOne({ reflow: undefined, reflowCursorLine: false }, false);
	});
	it("strips only unstyled trailing padding and preserves styled fills, links, and wide cells", async () => {
		const term = new Host(24, 14, { reflow: "all", anchor: "bottom" });
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		chat.addChild(
			makeLines([
				"\x1b[48;5;236mBG   \x1b[0m",
				"\x1b[7mSEL   \x1b[0m",
				"\x1b[4mUL   \x1b[0m",
				"\x1b[38;5;1mFG   \x1b[0m",
				"PLAIN   ",
				" \x1b[48;5;236mCARD\x1b[49m ",
				"\x1b]8;;https://example.com\x07LINK   \x1b]8;;\x07",
			]),
		);
		const footer = { render: () => ["status", "editor"], invalidate() {} };
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		let writes = "";
		try {
			tui.start();
			await term.waitForRender();
			writes = term.getWriteLog().join("");
		} finally {
			tui.stop();
		}
		expect(writes).toContain("48;5;236mBG   \x1b[0m");
		expect(writes).toContain("7mSEL   \x1b[0m");
		expect(writes).toContain("4mUL   \x1b[0m");
		expect(writes).toContain("LINK   \x1b]8;;");
		expect(writes).toContain("PLAIN\x1b[0m\r\n");
		expect(writes).not.toContain("CARD\x1b[49m ");
		expect(writes).not.toContain("FG   ");

		const edgeTerm = new Host(6, 8, { reflow: "all", anchor: "bottom" });
		const edgeTui = new TUI(edgeTerm, undefined, { widthSettleMs: 0 });
		const edgeChat = new Container();
		edgeChat.addChild(makeLines([" \x1b[48;5;236mA漢字\x1b[49m "]));
		edgeTui.addChild(edgeChat);
		edgeTui.addChild(footer);
		edgeTui.setViewportAnchorComponent(edgeChat);
		edgeTui.setBottomPinnedComponent(footer);
		edgeTui.setViewportOutputSource({ identity: "edge", revision: 0n });
		try {
			edgeTui.start();
			await edgeTerm.waitForRender();
			const lines = edgeTerm.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const firstContent = lines.findIndex(line => line.length > 0);
			expect(firstContent).toBeGreaterThanOrEqual(0);
			expect(lines.slice(firstContent).filter(line => line.length === 0)).toEqual([]);
			expect(lines.filter(Boolean)).toEqual([" A漢字", "status", "editor"]);
		} finally {
			edgeTui.stop();
		}
	});
});
