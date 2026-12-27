import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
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

function assertSafeNativeWrites(term: VirtualTerminal): void {
	const writes = term.getWriteLog().join("");
	expect(writes).not.toContain("\x1b[3J");
	for (const sequence of ["?47h", "?1047h", "?1049h"]) {
		expect(writes).not.toContain(`\x1b[${sequence}`);
	}
}

function createAnchoredTui(wide: number, height: number, options: { windowsMode?: boolean } = {}) {
	const term = new VirtualTerminal(wide, height, {
		isProcessTerminal: true,
		reflowCursorLine: false,
		...(options.windowsMode !== undefined ? { windowsMode: options.windowsMode } : {}),
	});
	const tui = new TUI(term, undefined, { widthSettleMs: 10 });
	const body = new Container();
	const textRows = makeRows(wide);
	const replyRows: string[] = [];
	body.addChild({
		render: (width: number) => wrapRows([...textRows, ...replyRows], width),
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
	return { term, tui, textRows, replyRows, expected, joined };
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
				tui.start();
				await settleRender(term);
				expect(joined()).toBe(expected());
				expect(visible(term).slice(-2)).toEqual(FOOTER);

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
});
