import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
	windowsMode?: boolean;
	resizePullsHistory?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	readonly resizePullsHistory: boolean;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
			windowsMode: options.windowsMode === true,
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
		this.resizePullsHistory = options.resizePullsHistory === true;
	}
}

const HOSTS: Array<[string, HostOptions]> = [
	["herdr", { reflow: "all", anchor: "bottom", reflowCursorLine: true }],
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
		expect(viewport.filter(line => line.length === 0)).toEqual([]);
		expect(all.filter(line => line.length === 0)).toEqual([]);
		expect(found.length).toBeGreaterThanOrEqual(48);
		expect(seen.size).toBe(48);
		expect(duplicateCount).toBeLessThanOrEqual(cursor === "composer" || !hostPulls ? 8 : 0);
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
		for (const resize of ["height", "width+height"] as const) {
			it(`fills archived transcript rows when the visible composer cursor cannot pull (${hostName}, ${resize})`, async () => {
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
});
