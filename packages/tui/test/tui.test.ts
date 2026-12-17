import { expect, it } from "bun:test";
import { TUI } from "../src/tui";
import { emittedLineWidths, visibleWidth } from "../src/utils";
import { settle, VirtualTerminal } from "./virtual-terminal";

it("measures emitted rows like scalar widths after truncation", () => {
	const rows = ["", "ascii", "a\tb", "가", "\x1b[31m界\x1b[0m", "\x1b]8;;https://example.org\x07link\x1b]8;;\x07"];
	expect(emittedLineWidths(rows)).toEqual(rows.map(visibleWidth));
});

it("keeps duplicate cold rows aligned with cached rows and later overflows", async () => {
	const term = new VirtualTerminal(8, 8);
	const tui = new TUI(term);
	let rows = ["語", "123456789"];
	tui.addChild({ render: () => [...rows], invalidate() {} });
	try {
		tui.start();
		await settle(term, 50);
		rows = ["界", "語", "界", "123456789", "紅".repeat(6), "\x1b[31mabcdefghi\x1b[0m"];
		tui.requestRender();
		await settle(term, 50);
		expect(
			term
				.getViewport()
				.slice(0, rows.length)
				.map(row => row.trimEnd()),
		).toEqual(["界", "語", "界", "12345678", "紅紅紅紅", "abcdefgh"]);
	} finally {
		tui.stop();
	}
});
