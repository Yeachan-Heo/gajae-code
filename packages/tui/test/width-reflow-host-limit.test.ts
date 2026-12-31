import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

function cardLines(id: string, body: string[], width: number): string[] {
	const blockWidth = Math.max(1, width - 2);
	const inner = Math.max(1, blockWidth - 3);
	const label = ` ${id} `;
	const top = `┌───${label}${"─".repeat(Math.max(0, blockWidth - 4 - label.length - 1))}┐`;
	const rows = [
		top,
		...body.map(line => `│ ${line.padEnd(inner).slice(0, inner)}│`),
		`└${"─".repeat(Math.max(0, blockWidth - 2))}┘`,
	];
	return rows.map(row => ` \x1b[48;5;236m${row.padEnd(blockWidth).slice(0, blockWidth)}\x1b[49m `);
}

describe("host-owned width reflow limit", () => {
	it("host reflow archives wrapped full-width card rows before GJC can repaint", async () => {
		class Host extends VirtualTerminal {
			override readonly resizeReflow = "all" as const;
		}
		const term = new Host(180, 24, { isProcessTerminal: true, reflowCursorLine: true });
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 6; index++) {
			const body = [`[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-c]`, `[card-${index}-d]`];
			expected.push(...body);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: (width: number) => cardLines(`card-${index}`, body, width),
			});
		}
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			const before = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expect(before.length).toBe(39);

			term.resize(178, 24);
			const hostReflowed = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expect(hostReflowed.length).toBeGreaterThan(before.length);
			const markers = hostReflowed
				.map(line => /\[card-\d+-[a-d]\]/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
			expect(hostReflowed.filter(line => line.length === 0)).toEqual([]);

			await term.waitForRender();
			const afterPaint = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			// The archived rows stay in host history; a repaint can only overlap or
			// mask them, never remove them without clearing native scrollback.
			expect(afterPaint.slice(0, 38)).toEqual(hostReflowed.slice(0, 38));
		} finally {
			tui.stop();
		}
	});

	it("background-color erase only avoids wrapping lines with no glyph past the new margin", async () => {
		const literal = new VirtualTerminal(40, 5, { isProcessTerminal: true });
		literal.write(`\x1b[2J\x1b[H\x1b[3J`);
		literal.write(`\x1b[48;5;236m${"A".padEnd(37, " ")}Z\x1b[49m\r\nNEXT`);
		await literal.flush();
		literal.resize(30, 5);
		await literal.flush();
		expect(
			literal
				.getScrollBuffer()
				.slice(0, 3)
				.map(line => Bun.stripANSI(line).trimEnd()),
		).toEqual(["A", "       Z", "NEXT"]);

		const erased = new VirtualTerminal(40, 5, { isProcessTerminal: true });
		erased.write(`\x1b[2J\x1b[H\x1b[3J`);
		erased.write(`\x1b[48;5;236mABC\x1b[K\x1b[49m\r\nNEXT`);
		await erased.flush();
		erased.resize(20, 5);
		await erased.flush();
		expect(
			erased
				.getScrollBuffer()
				.slice(0, 3)
				.map(line => Bun.stripANSI(line).trimEnd()),
		).toEqual(["ABC", "NEXT", ""]);
	});
});
