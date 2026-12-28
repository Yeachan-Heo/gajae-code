import { describe, expect, it } from "bun:test";
import {
	Container,
	encodeKittyPlacement,
	encodeKittyPlacementDelete,
	extractKittyPlacementReferences,
	ImageProtocol,
	setTerminalImageProtocol,
	TERMINAL,
	TUI,
} from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

const FOOTER = ["status", "editor"];

function makeRows(width: number, count = 72): string[] {
	return Array.from({ length: count }, (_, index) => `R${String(index).padStart(2, "0")}:`.padEnd(width, "x"));
}

function wrapRows(lines: string[], width: number): string[] {
	return lines.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n"));
}

async function settleRender(term: VirtualTerminal): Promise<void> {
	await term.waitForRender();
	await Bun.sleep(40);
	await term.flush();
}

function scrollbackBlankCount(term: VirtualTerminal): number {
	return term
		.getScrollBuffer()
		.slice(0, -term.rows)
		.filter(line => line.trimEnd().length === 0).length;
}

function assertSafeNativeWrites(term: VirtualTerminal): void {
	const writes = term.getWriteLog().join("");
	expect(writes).not.toContain("\x1b[3J");
	for (const sequence of ["?47h", "?1047h", "?1049h"]) {
		expect(writes).not.toContain(`\x1b[${sequence}`);
	}
}

function createAnchoredTui(
	wide: number,
	height: number,
	options: { windowsMode?: boolean; textRows?: string[]; raw?: boolean } = {},
) {
	const term = new VirtualTerminal(wide, height, {
		isProcessTerminal: true,
		reflowCursorLine: false,
		...(options.windowsMode !== undefined ? { windowsMode: options.windowsMode } : {}),
	});
	const tui = new TUI(term, undefined, { widthSettleMs: 10 });
	const body = new Container();
	const textRows = options.textRows ?? makeRows(wide);
	const replyRows: string[] = [];
	body.addChild({
		render: (width: number) =>
			options.raw ? [...textRows, ...replyRows] : wrapRows([...textRows, ...replyRows], width),
		invalidate() {},
	});
	const pinned = { render: () => [...FOOTER], invalidate() {} };
	tui.addChild(body);
	tui.addChild(pinned);
	tui.setViewportAnchorComponent(body);
	tui.setBottomPinnedComponent(pinned);
	tui.setViewportOutputSource({ identity: "chat", revision: 1n });
	const expected = (): string => ["prior-shell", ...textRows, ...replyRows, ...FOOTER].join("");
	const joined = (): string =>
		term
			.getScrollBuffer()
			.map(line => line.trimEnd())
			.join("");
	return { term, tui, body, textRows, replyRows, expected, joined };
}

async function startAnchored(term: VirtualTerminal, tui: TUI): Promise<void> {
	term.write("prior-shell\r\n");
	await term.flush();
	tui.start();
	await settleRender(term);
}

describe("suspend and pane resize history handoff", () => {
	const cases = [
		[80, 40, 24, 22],
		[120, 60, 24, 22],
		[80, 79, 24, 23],
		[40, 17, 24, 22],
		[100, 60, 24, 18],
		[80, 40, 24, 28],
	] as const;

	for (const [wide, narrow, initialHeight, narrowHeight] of cases) {
		it(`keeps every committed row once across ${wide}×${initialHeight} → ${narrow}×${narrowHeight} → ${wide}×${initialHeight}`, async () => {
			const { term, tui, replyRows, expected, joined } = createAnchoredTui(wide, initialHeight);
			try {
				await startAnchored(term, tui);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);

				tui.suspend();
				await term.flush();
				term.resize(narrow, narrowHeight);
				const blankHistoryBeforeResume = scrollbackBlankCount(term);
				tui.start();
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);
				expect(scrollbackBlankCount(term)).toBe(blankHistoryBeforeResume);

				tui.suspend();
				await term.flush();
				term.resize(wide, initialHeight);
				tui.start();
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);

				replyRows.push(`R72:reply`.padEnd(wide, "y"));
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);

				replyRows.push(`R73:again`.padEnd(wide, "z"));
				tui.setViewportOutputSource({ identity: "chat", revision: 3n });
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);
				assertSafeNativeWrites(term);
			} finally {
				tui.stop();
			}
		});
	}

	it("keeps suspended transcript output and reply after resized handoff", async () => {
		const { term, tui, textRows, replyRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(joined()).toBe(expected());
			tui.suspend();
			await term.flush();
			textRows.push("while-suspended".padEnd(80, "w"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(40, 22);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			replyRows.push("R72:reply".padEnd(80, "y"));
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			assertSafeNativeWrites(term);
		} finally {
			tui.stop();
		}
	});

	it("preserves suspended inline PageUp and restores the full transcript on follow", async () => {
		const { term, tui, textRows, replyRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			tui.start();
			await settleRender(term);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(visible(term)[0]?.startsWith("R29:")).toBe(true);
			expect(
				term
					.getScrollBuffer()
					.slice(0, -22)
					.map(line => line.trimEnd())
					.join(""),
			).toBe(`prior-shell${textRows.slice(0, 50).join("")}`);

			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			replyRows.push("R72:reply".padEnd(80, "y"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			assertSafeNativeWrites(term);
		} finally {
			tui.stop();
		}
	});

	it("keeps history after PageUp then follow and a narrower taller suspended resume", async () => {
		const { term, tui, replyRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());

			tui.suspend();
			await term.flush();
			term.resize(40, 28);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			replyRows.push("R72:reply".padEnd(80, "y"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			assertSafeNativeWrites(term);
		} finally {
			tui.stop();
		}
	});

	it("paints every visible row after same-width height growth", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			tui.start();
			await settleRender(term);
			expect(visible(term)).toEqual([...makeRows(80).slice(46), ...FOOTER]);
			expect(joined()).toBe(expected());
			expect(term.getScrollBuffer()).toHaveLength(1 + 72 + 2);
		} finally {
			tui.stop();
		}
	});

	it("keeps native history unchanged across repeated unchanged-frame handoffs", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24, { textRows: makeRows(80, 22) });
		try {
			await startAnchored(term, tui);
			const history = ["prior-shell"];
			expect(
				term
					.getScrollBuffer()
					.slice(0, -24)
					.map(line => line.trimEnd()),
			).toEqual(history);
			for (let cycle = 0; cycle < 3; cycle++) {
				tui.suspend();
				await term.flush();
				tui.start();
				await settleRender(term);
				expect(
					term
						.getScrollBuffer()
						.slice(0, -24)
						.map(line => line.trimEnd()),
				).toEqual(history);
				expect(term.getScrollBuffer()).toHaveLength(25);
				expect(visible(term).slice(-2)).toEqual(FOOTER);
				expect(joined()).toBe(expected());
			}
		} finally {
			tui.stop();
		}
	});

	it("repaints the retained viewport after foreground terminal writes while suspended", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(joined()).toBe(expected());

			tui.suspend();
			await term.flush();
			// A short shell prompt must not acquire a suffix from the pinned editor.
			term.write("> ");
			await term.flush();
			expect(visible(term).at(-1)).toBe(">");
			term.write("echo foreground\r\nforeground\r\n");
			await term.flush();
			tui.start();
			await settleRender(term);
			const restored = [...makeRows(80), ...FOOTER].slice(-24).map(line => line.trimEnd());
			expect(visible(term)).toEqual(restored);
			expect(visible(term).join("\n")).not.toContain("foreground");
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			tui.requestRender();
			await settleRender(term);
			expect(visible(term)).toEqual(restored);
		} finally {
			tui.stop();
		}
	});

	it("starts retained overflow admission at the archived frontier after a shrink", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(joined()).toBe(expected());

			tui.suspend();
			await term.flush();
			for (let index = 72; index < 102; index++) {
				textRows.push(`R${String(index).padStart(2, "0")}:`.padEnd(80, "g"));
			}
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(80, 22);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual([...textRows, ...FOOTER].slice(-22).map(line => line.trimEnd()));
			expect(
				term
					.getScrollBuffer()
					.slice(0, -22)
					.map(line => line.trimEnd()),
			).toEqual(["prior-shell", ...textRows.slice(0, 82)].map(line => line.trimEnd()));
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("does not archive the old footer when retained replay crosses the body boundary", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			for (let index = 72; index < 95; index++) {
				textRows.push(`R${String(index).padStart(2, "0")}:`.padEnd(80, "g"));
			}
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual([...textRows.slice(73), ...FOOTER].map(line => line.trimEnd()));
			expect(
				term
					.getScrollBuffer()
					.slice(0, -24)
					.map(line => line.trimEnd()),
			).toEqual(["prior-shell", ...textRows.slice(0, 73)].map(line => line.trimEnd()));
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("admits captured rows instead of scrolling foreground-modified rows during retained replay", async () => {
		const { term, tui, textRows } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.write("\r\n\r\n");
			await term.flush();
			textRows.push("R72:appended".padEnd(80, "g"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(visible(term)).toEqual([...textRows, ...FOOTER].slice(-24).map(line => line.trimEnd()));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			const history = term
				.getScrollBuffer()
				.slice(0, -24)
				.map(line => line.trimEnd());
			expect(history.some(line => line.startsWith("R52:"))).toBe(false);
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("repaints the full boundary row when height growth pulls a partial committed row into view", async () => {
		const textRows = makeRows(80);
		textRows[49] = "AB";
		const { term, tui, joined } = createAnchoredTui(80, 24, { textRows });
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			textRows[49] = "ABX";
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(visible(term).some(line => line.trimEnd() === "ABX")).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("retains a partial admission boundary when live-tail height growth keeps it archived", async () => {
		const textRows = makeRows(80);
		textRows[49] = "AB";
		const { term, tui, body, joined } = createAnchoredTui(80, 24, { textRows });
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows[49] = "ABX";
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			term.resize(80, 28);
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			settled = true;
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("keeps a grown top-parked handoff tail bottom-aligned after a live resize", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			term.resize(80, 24);
			await settleRender(term);
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(visible(term).slice(-24)).toEqual([...makeRows(80), ...FOOTER].slice(-24).map(line => line.trimEnd()));
		} finally {
			tui.stop();
		}
	});

	it("preserves the pending manual handoff frontier across repeated suspensions", async () => {
		const { term, tui, replyRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();

			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			tui.start();
			await settleRender(term);
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			tui.suspend();
			await term.flush();
			term.resize(40, 16);
			tui.start();
			await settleRender(term);
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			replyRows.push("R72:reply".padEnd(80, "y"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			assertSafeNativeWrites(term);
		} finally {
			tui.stop();
		}
	});

	it("drops a pending manual handoff when replacing the transcript identity", async () => {
		const { term, tui, textRows, replyRows } = createAnchoredTui(48, 12);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			tui.start();
			await settleRender(term);

			tui.resetViewportAnchorIntent();
			const nextRows = makeRows(48).map(row => row.replace("R", "N"));
			textRows.splice(0, textRows.length, ...nextRows);
			replyRows.length = 0;
			tui.setViewportOutputSource({ identity: "other-chat", revision: 1n });
			tui.requestRender();
			await settleRender(term);

			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			replyRows.push("N72:extra".padEnd(48, "q"));
			tui.setViewportOutputSource({ identity: "other-chat", revision: 2n });
			tui.requestRender();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);

			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe([...nextRows, ...replyRows, ...FOOTER].join(""));
		} finally {
			tui.stop();
		}
	});

	it("preserves appended text after a supplementary Unicode boundary on resume", async () => {
		const textRows = makeRows(80);
		textRows[49] = "A😀";
		const { term, tui, expected, joined } = createAnchoredTui(80, 24, { textRows });
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows[49] = "A😀X";
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(term.getScrollBuffer().some(line => line.trimEnd() === "X")).toBe(true);
		} finally {
			tui.stop();
		}
	});

	it("preserves appended text after a supplementary Unicode boundary on manual follow", async () => {
		const textRows = makeRows(80);
		textRows[49] = "A😀";
		const { term, tui, expected, joined } = createAnchoredTui(80, 24, { textRows });
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			textRows[49] = "A😀X";
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(term.getScrollBuffer().some(line => line.trimEnd() === "X")).toBe(true);
		} finally {
			tui.stop();
		}
	});

	for (const [wide, narrow, initialHeight, narrowHeight] of [
		[80, 40, 24, 22],
		[120, 60, 24, 22],
	] as const) {
		it(`keeps row order with a clipping engine across ${wide}×${initialHeight} → ${narrow}×${narrowHeight}`, async () => {
			const { term, tui, replyRows, expected, joined } = createAnchoredTui(wide, initialHeight, {
				windowsMode: true,
			});
			try {
				await startAnchored(term, tui);
				expect(joined()).toBe(expected());
				tui.suspend();
				await term.flush();
				term.resize(narrow, narrowHeight);
				tui.start();
				await settleRender(term);
				const labels = Array.from(joined().matchAll(/R\d{2}:/g), match => match[0]);
				expect(labels).toEqual(makeRows(wide).map(row => row.slice(0, 4)));
				expect(visible(term).slice(-2)).toEqual(FOOTER);

				tui.suspend();
				await term.flush();
				term.resize(wide, initialHeight);
				tui.start();
				await settleRender(term);
				expect(joined()).toBe(expected());

				replyRows.push("R72:reply".padEnd(wide, "y"));
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);
				assertSafeNativeWrites(term);
			} finally {
				tui.stop();
			}
		});
	}

	it("does not scroll cleared viewport rows into history when the resumed tail overflows", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			const reflowed = wrapRows([...makeRows(80), ...FOOTER], 40);
			const beforeResume = term.getScrollBuffer().map(line => line.trimEnd());
			const blankHistoryBeforeResume = scrollbackBlankCount(term);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			// The last pinned row belongs to the foreground program until resume.
			// No other row, including the visible status row, may change.
			const restored = ["prior-shell", ...reflowed].map(line => line.trimEnd());
			expect(beforeResume).toEqual([...restored.slice(0, -1), ""]);
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual(restored);
			expect(scrollbackBlankCount(term)).toBe(blankHistoryBeforeResume);
		} finally {
			tui.stop();
		}
	});

	it("keeps committed blank frontier rows out of the resumed tail", async () => {
		const textRows = makeRows(80);
		textRows[48] = "   ";
		textRows[49] = "";
		const { term, tui, joined } = createAnchoredTui(80, 24, { textRows });
		try {
			await startAnchored(term, tui);
			const committed = ["prior-shell", ...textRows.map(line => line.trimEnd()), ...FOOTER];
			const expected = committed.join("");
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual(committed);
			tui.suspend();
			await term.flush();
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected);
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual(committed);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("preserves SGR and OSC 8 state on a partial-row resumed suffix", async () => {
		const textRows = makeRows(80);
		const style = "\x1b[38;5;39m";
		const linkOpen = "\x1b]8;;https://example.test\x07";
		const linkClose = "\x1b]8;;\x07";
		const styled = (text: string): string => `${style}${linkOpen}${text}${linkClose}\x1b[0m`;
		textRows[49] = styled("A😀");
		const { term, tui } = createAnchoredTui(80, 24, { textRows, raw: true });
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows[49] = styled("A😀B😀");
			term.clearWriteLog();
			tui.start();
			await settleRender(term);
			const writes = term.getWriteLog().join("");
			const suffixIndex = writes.indexOf("B😀");
			expect(suffixIndex).toBeGreaterThan(0);
			expect(writes.slice(0, suffixIndex)).toContain(style);
			expect(writes.slice(0, suffixIndex)).toContain(linkOpen);
			expect(writes.slice(suffixIndex)).toContain(linkClose);
			expect(writes.slice(suffixIndex)).toContain("\x1b[0m");
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe(["prior-shell", ...makeRows(80).slice(0, 49), "A😀B😀", ...makeRows(80).slice(50), ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("captures the native committed frontier when output grows during manual PageUp", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			for (let index = 72; index < 82; index++) {
				textRows.push(`R${String(index).padStart(2, "0")}:`.padEnd(80, "g"));
			}
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await settleRender(term);
			tui.suspend();
			await term.flush();
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	for (const action of ["repaint", "stop"] as const) {
		it(`tracks Kitty placements emitted by anchored resume for later ${action}`, async () => {
			const originalProtocol = TERMINAL.imageProtocol;
			setTerminalImageProtocol(ImageProtocol.Kitty);
			const placement = { imageId: 8801, placementId: 42, rows: 2 };
			const textRows = makeRows(80);
			textRows[70] = encodeKittyPlacement({ ...placement, columns: 4 });
			const { term, tui, textRows: rows } = createAnchoredTui(80, 24, { textRows, raw: true });
			let stopped = false;
			try {
				await startAnchored(term, tui);
				tui.suspend();
				await term.flush();
				term.clearWriteLog();
				tui.start();
				await settleRender(term);
				expect(extractKittyPlacementReferences(term.getWriteLog().join(""))).toEqual([placement]);
				term.clearWriteLog();
				if (action === "repaint") {
					rows[70] = "plain".padEnd(80, "x");
					tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					await settleRender(term);
				} else {
					tui.stop();
					stopped = true;
				}
				expect(term.getWriteLog().join("")).toContain(encodeKittyPlacementDelete(placement));
			} finally {
				if (!stopped) tui.stop();
				setTerminalImageProtocol(originalProtocol);
			}
		});
	}

	it("recovers the captured uncommitted tail when a committed row changes while suspended", async () => {
		const { term, tui, textRows } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows[0] = "CHANGED-0".padEnd(80, "c");
			term.resize(40, 22);
			const blankHistoryBeforeResume = scrollbackBlankCount(term);
			tui.start();
			await settleRender(term);
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe(["prior-shell", ...makeRows(80), ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(scrollbackBlankCount(term)).toBe(blankHistoryBeforeResume);
		} finally {
			tui.stop();
		}
	});

	for (const [width, height] of [
		[80, 28],
		[40, 28],
	] as const) {
		it(`paints every visible row after manual follow with ${width}×${height} growth`, async () => {
			const { term, tui, expected, joined } = createAnchoredTui(80, 24);
			try {
				await startAnchored(term, tui);
				expect(tui.scrollViewportPages(-1)).toBe(true);
				await term.flush();
				tui.suspend();
				await term.flush();
				term.resize(width, height);
				tui.start();
				await settleRender(term);
				expect(tui.followLiveViewport()).toBe(true);
				await term.flush();
				expect(joined()).toBe(expected());
				expect(visible(term)).toEqual(
					wrapRows([...makeRows(80), ...FOOTER], width)
						.slice(-height)
						.map(line => line.trimEnd()),
				);
				expect(visible(term).slice(-2)).toEqual(FOOTER);
			} finally {
				tui.stop();
			}
		});
	}
	it("keeps an unsettled live tail viewport-only across anchored resume and contraction", async () => {
		const { term, tui, body, expected, joined } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		const liveMarker = /^L\d{2}:/;
		const nativeHistory = () =>
			term
				.getScrollBuffer()
				.slice(0, -term.rows)
				.map(line => line.trimEnd());
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			settled = false;
			liveRows = Array.from({ length: 30 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(nativeHistory().some(line => liveMarker.test(line))).toBe(false);
			expect(visible(term).some(line => liveMarker.test(line))).toBe(true);
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			liveRows = liveRows.slice(0, 3);
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			await settleRender(term);
			expect(nativeHistory().some(line => liveMarker.test(line))).toBe(false);

			liveRows = [];
			settled = true;
			tui.setViewportOutputSource({ identity: "chat", revision: 4n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(nativeHistory().some(line => liveMarker.test(line))).toBe(false);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("advances the live-tail frontier past rows archived by a retained shrink", async () => {
		const { term, tui, body, expected, joined } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(80, 22);
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(visible(term).slice(-2)).toEqual(FOOTER);

			liveRows = [];
			settled = true;
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("remaps the pending manual handoff frontier before following a live tail", async () => {
		const { term, tui, body, textRows } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		const liveMarker = /^L\d{2}:/;
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);

			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			const history = term
				.getScrollBuffer()
				.slice(0, -term.rows)
				.map(line => line.trimEnd());
			expect(history.some(line => liveMarker.test(line))).toBe(false);
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
		} finally {
			tui.stop();
		}
	});

	it("preserves a partial-row prefix when following a live tail after a manual suspension", async () => {
		const textRows = makeRows(80);
		textRows[49] = "A😀";
		const { term, tui, body, joined } = createAnchoredTui(80, 24, { textRows });
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			textRows[49] = "A😀X";
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.some(line => line.startsWith("L00:")),
			).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("normalizes whitespace in a partial-row prefix when following a live tail after a manual suspension", async () => {
		const textRows = makeRows(80);
		textRows[49] = "A B";
		const { term, tui, body, joined } = createAnchoredTui(80, 24, { textRows });
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			textRows[49] = "A BX";
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(term.getScrollBuffer().some(line => line.trimEnd() === "X")).toBe(true);
			expect(
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.some(line => line.startsWith("L00:")),
			).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("restores pulled committed rows before following a live tail after a manual suspension", async () => {
		const { term, tui, body, textRows, joined } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.some(line => line.startsWith("L00:")),
			).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("does not re-admit pulled prefix rows on a clipping host after manual growth", async () => {
		const { term, tui, replyRows, expected, joined } = createAnchoredTui(80, 24, { windowsMode: true });
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			for (let index = 72; index < 80; index++) {
				replyRows.push(`R${String(index).padStart(2, "0")}:`.padEnd(80, "g"));
			}
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("remaps previously pulled committed rows across a subsequent width change", async () => {
		const { term, tui, body, textRows, joined } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			tui.start();
			await settleRender(term);
			tui.suspend();
			await term.flush();
			term.resize(40, 28);
			settled = false;
			liveRows = Array.from({ length: 8 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.start();
			await settleRender(term);
			expect(tui.followLiveViewport()).toBe(true);
			await settleRender(term);
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.some(line => line.startsWith("L00:")),
			).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("restores manual prefix rows across grow-then-shrink handoff before follow", async () => {
		const { term, tui, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();

			tui.suspend();
			await term.flush();
			term.resize(80, 28);
			tui.start();
			await settleRender(term);

			tui.suspend();
			await term.flush();
			term.resize(80, 26);
			tui.start();
			await settleRender(term);

			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual([...makeRows(80), ...FOOTER].slice(-26).map(line => line.trimEnd()));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("keeps a growing live tail viewport-only when height exposes its committed prefix", async () => {
		const { term, tui, body, textRows, joined } = createAnchoredTui(80, 24);
		let liveRows: string[] = [];
		let settled = true;
		body.addChild({
			render: (width: number) => wrapRows(liveRows, width),
			isTranscriptSettled: () => settled,
			invalidate() {},
		});
		const liveMarker = /^L\d{2}:/;
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			settled = false;
			liveRows = Array.from({ length: 30 }, (_, index) => `L${String(index).padStart(2, "0")}:`.padEnd(80, "z"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(80, 80);
			tui.start();
			await settleRender(term);
			const nativeHistory = term
				.getScrollBuffer()
				.slice(0, -term.rows)
				.map(line => line.trimEnd());
			expect(nativeHistory.some(line => liveMarker.test(line))).toBe(false);
			expect(nativeHistory).toEqual(["prior-shell", ...makeRows(80).slice(0, 24)].map(line => line.trimEnd()));
			expect(visible(term)).toEqual([...makeRows(80).slice(24), ...liveRows, ...FOOTER].map(line => line.trimEnd()));
			expect(joined()).toBe(["prior-shell", ...textRows, ...liveRows, ...FOOTER].join(""));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("repaints every visible row when fitting tail grows with suspended output", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows.push("R72:suspend-a".padEnd(80, "a"), "R73:suspend-b".padEnd(80, "b"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(80, 28);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual(
				[...makeRows(80), "R72:suspend-a".padEnd(80, "a"), "R73:suspend-b".padEnd(80, "b"), ...FOOTER]
					.slice(-28)
					.map(line => line.trimEnd()),
			);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});

	for (const windowsMode of [false, true]) {
		it(`does not archive blank viewport rows when suspended height shrinks${windowsMode ? " with a clipping engine" : ""}`, async () => {
			const { term, tui, expected, joined } = createAnchoredTui(80, 24, { windowsMode });
			try {
				await startAnchored(term, tui);
				const before = term.getScrollBuffer().map(line => line.trimEnd());
				tui.suspend();
				await term.flush();
				term.resize(80, 22);
				tui.start();
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(scrollbackBlankCount(term)).toBe(0);
				expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual(before);
				expect(visible(term).slice(-2)).toEqual(FOOTER);
			} finally {
				tui.stop();
			}
		});
	}

	it("repaints every visible row when a narrower taller resume carries suspended output", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			textRows.push("R72:suspend-narrow".padEnd(80, "n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(40, 28);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual(
				wrapRows([...makeRows(80), "R72:suspend-narrow".padEnd(80, "n"), ...FOOTER], 40)
					.slice(-28)
					.map(line => line.trimEnd()),
			);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("caps overflow growth restoration to available native history", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			for (let index = 72; index < 272; index++) {
				textRows.push(`R${String(index).padStart(3, "0")}:`.padEnd(80, "g"));
			}
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(80, 100);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(scrollbackBlankCount(term)).toBe(0);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("repaints committed viewport rows when widening at unchanged height", async () => {
		const { term, tui } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			tui.start();
			await settleRender(term);

			tui.suspend();
			await term.flush();
			term.resize(80, 22);
			tui.start();
			await settleRender(term);
			expect(visible(term)).toEqual([...makeRows(80), ...FOOTER].slice(-22).map(line => line.trimEnd()));
			expect(visible(term).slice(-2)).toEqual(FOOTER);
		} finally {
			tui.stop();
		}
	});

	it("repaints every visible row when widening and growing with suspended output", async () => {
		const { term, tui, textRows, expected, joined } = createAnchoredTui(80, 24);
		try {
			await startAnchored(term, tui);
			tui.suspend();
			await term.flush();
			term.resize(40, 22);
			tui.start();
			await settleRender(term);

			tui.suspend();
			await term.flush();
			textRows.push("R72:widen-grow".padEnd(80, "w"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			term.resize(80, 28);
			tui.start();
			await settleRender(term);
			expect(joined()).toBe(expected());
			expect(visible(term)).toEqual(
				[...makeRows(80), "R72:widen-grow".padEnd(80, "w"), ...FOOTER].slice(-28).map(line => line.trimEnd()),
			);
			expect(visible(term).slice(-2)).toEqual(FOOTER);
			expect(scrollbackBlankCount(term)).toBe(0);
		} finally {
			tui.stop();
		}
	});
});
