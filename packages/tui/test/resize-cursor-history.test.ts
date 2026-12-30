import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

const filledRow = (line: string, width: number) => `\x1b[44m${line.padEnd(width)}\x1b[0m`;

function createScene(width: number, height: number) {
	const term = new VirtualTerminal(width, height, { isProcessTerminal: true });
	const tui = new TUI(term, undefined, { widthSettleMs: 10 });
	const body = new Container();
	const messages = Array.from({ length: 48 }, (_, i) => `message-${String(i).padStart(2, "0")}`);
	const wrapped = new Set([13, 14, 15, 18, 19, 20, 27, 28, 29, 35, 36, 37]);
	body.addChild({
		render: frameWidth => messages.map((text, index) => (wrapped.has(index) ? filledRow(text, frameWidth) : text)),
		invalidate() {},
	});
	const footer = {
		focused: false,
		invalidate() {},
		render(frameWidth: number) {
			const border = "─".repeat(Math.max(0, frameWidth - 2));
			return [
				filledRow("status", frameWidth),
				`╭${border}╮`,
				`│${this.focused ? CURSOR_MARKER : ""}editor${" ".repeat(Math.max(0, frameWidth - 8))}│`,
				`╰${border}╯`,
			];
		},
	};
	tui.addChild(body);
	tui.addChild(footer);
	tui.setViewportAnchorComponent(body);
	tui.setBottomPinnedComponent(footer);
	tui.setViewportOutputSource({ identity: "chat", revision: 1n });
	tui.setFocus(footer);
	const lines = () => term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
	const expectOnce = () => {
		const rows = lines();
		const indices = messages.map(text => rows.findIndex(line => line.includes(text)));
		expect(indices.every(index => index >= 0)).toBe(true);
		expect(indices).toEqual([...indices].sort((a, b) => a - b));
		for (const text of messages) expect(rows.filter(line => line.includes(text))).toHaveLength(1);
	};
	return { term, tui, messages, lines, expectOnce };
}

const RESIZE_SEQUENCE = [
	[100, 30],
	[148, 41],
	[100, 30],
	[100, 50],
	[148, 41],
	[100, 41],
	[148, 41],
	[148, 30],
	[148, 41],
] as const;

describe("cursor-anchored resize history", () => {
	it("keeps every message once across shrink, grow, repeated and combined resizes", async () => {
		const { term, tui, expectOnce } = createScene(148, 41);
		try {
			tui.start();
			await term.waitForRender();
			expectOnce();
			for (const [width, height] of RESIZE_SEQUENCE) {
				term.resize(width, height);
				await term.waitForRender();
				await Bun.sleep(40);
				await term.flush();
				expectOnce();
			}
		} finally {
			tui.stop();
		}
	});

	for (const [name, sequence] of [
		[
			"width-only",
			[
				[100, 41],
				[148, 41],
			],
		],
		[
			"height-only",
			[
				[148, 30],
				[148, 41],
			],
		],
	] as const) {
		it(`keeps every message once across a ${name} shrink and restore`, async () => {
			const { term, tui, expectOnce } = createScene(148, 41);
			try {
				tui.start();
				await term.waitForRender();
				expectOnce();
				for (const [width, height] of sequence) {
					term.resize(width, height);
					await term.waitForRender();
					await Bun.sleep(40);
					await term.flush();
					expectOnce();
				}
			} finally {
				tui.stop();
			}
		});
	}

	it("preserves the archived history and visible page across resizes while scrolled up", async () => {
		const { term, tui, messages, lines, expectOnce } = createScene(148, 41);
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			const archived = lines().slice(0, -41);
			expect(archived).toEqual(messages.slice(0, 11));
			for (const [width, height] of RESIZE_SEQUENCE) {
				term.resize(width, height);
				await term.waitForRender();
				await Bun.sleep(40);
				await term.flush();
				expect(lines().slice(0, -height)).toEqual(archived);
				const visibleMessages = term
					.getViewport()
					.map(line => /message-\d\d/.exec(Bun.stripANSI(line))?.[0])
					.filter((text): text is string => text !== undefined);
				expect(visibleMessages).toEqual(messages.slice(0, height - 4));
			}
			if (tui.manualViewportActive) expect(tui.followLiveViewport()).toBe(true);
			await term.waitForRender();
			await term.flush();
			expectOnce();
		} finally {
			tui.stop();
		}
	});
});
