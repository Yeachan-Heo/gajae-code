import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type Component, CURSOR_MARKER, renderMetrics, Text, TUI } from "@gajae-code/tui";
import {
	__textHelperPerfCounters,
	Ellipsis,
	extractSegments,
	invalidateTabWidthCache,
	sliceWithWidth,
	truncateLinesToWidth,
	truncateToWidth,
	visibleWidth,
	visibleWidthRaw,
	visibleWidths,
} from "@gajae-code/tui/utils";
import { getDefaultTabWidth, setDefaultTabWidth } from "@gajae-code/utils";
import { VirtualTerminal } from "./virtual-terminal";

const originalTabWidth = getDefaultTabWidth();

afterEach(() => {
	setDefaultTabWidth(originalTabWidth);
	invalidateTabWidthCache();
	__textHelperPerfCounters.reset();
});
class LinesComponent implements Component {
	constructor(private readonly lines: string[]) {}
	invalidate(): void {}
	render(): string[] {
		return this.lines;
	}
}
describe("text utils", () => {
	it("computes visible width for ANSI and tabs", () => {
		const text = `\x1b[31mhi\tthere\x1b[0m`;
		expect(visibleWidth(text)).toBe(2 + 3 + 5);
	});

	it("ignores cursor markers in visible width and truncation", () => {
		expect(visibleWidth(`ab${CURSOR_MARKER}cd`)).toBe(4);
		expect(visibleWidths([`ab${CURSOR_MARKER}cd`, `x${CURSOR_MARKER}`])).toEqual([4, 1]);
		const line = `> ${"x".repeat(78)}${CURSOR_MARKER}`;
		const truncated = truncateToWidth(line, 80);
		expect(truncated).toContain(CURSOR_MARKER);
		expect(truncated.includes("…")).toBe(false);
		expect(visibleWidth(truncated)).toBe(80);
		const padded = truncateToWidth(`ab${CURSOR_MARKER}cd`, 8, Ellipsis.Unicode, true);
		expect(padded).toBe(`ab${CURSOR_MARKER}cd    `);
		expect(visibleWidth(padded)).toBe(8);
	});

	it("ignores OSC hyperlinks in visible width", () => {
		const text = "\x1b]8;;https://example.com\x07link\x1b]8;;\x07";
		expect(visibleWidth(text)).toBe(4);
	});

	it("captures the padded fragments that make long URLs unsafe to copy from tmux", () => {
		const url = `https://example.test/oauth/authorize/${"x".repeat(90)}`;
		const rows = new Text(url, 1, 0).render(24).filter(row => visibleWidth(row) > 0);
		const captured = rows.join("\n");

		expect(rows.length).toBeGreaterThan(1);
		expect(rows.map(visibleWidth)).toEqual(rows.map(() => 24));
		expect(rows.slice(0, -1).every(row => row.endsWith(" "))).toBe(true);
		expect(captured).not.toBe(url);
		expect(captured.replaceAll(" ", "").replaceAll("\n", "")).toBe(url);
		expect(rows.join("")).not.toBe(url);
		expect(rows.join("").replaceAll(" ", "")).toBe(url);
	});

	it("truncates ANSI text with ellipsis", () => {
		const text = "\x1b[31mhello world\x1b[0m";
		const result = truncateToWidth(text, 6);
		expect(result.includes("\x1b[0m…")).toBe(true);
		expect(visibleWidth(result)).toBe(6);
	});

	it("slices visible columns while preserving ANSI", () => {
		const text = "\x1b[31mhello\x1b[0m world";
		const result = sliceWithWidth(text, 1, 4, true);
		expect(result.text.startsWith("\x1b[31mello")).toBe(true);
		expect(result.width).toBe(4);
	});

	it("extracts segments with inherited styling", () => {
		const text = "\x1b[31mhello world\x1b[0m";
		const result = extractSegments(text, 3, 6, 5, true);
		expect(result.before).toContain("hel");
		expect(result.after.startsWith("\x1b[31m")).toBe(true);
		expect(result.afterWidth).toBeGreaterThan(0);
	});

	it("batched helpers match single-string helpers across terminal text cases", () => {
		const lines = [
			"",
			"plain ascii",
			"a\tb",
			"\x1b[31mred text that truncates\x1b[0m",
			"한글 jamo 한",
			"ไทยคำลาวຄໍາ",
			"emoji 👩‍💻 wide",
		];

		expect(truncateLinesToWidth(lines, 8, Ellipsis.Omit)).toEqual(
			lines.map(line => truncateToWidth(line, 8, Ellipsis.Omit)),
		);
		expect(visibleWidths(lines)).toEqual(lines.map(line => visibleWidth(line)));
	});

	it("records batched visible-width work when render metrics are enabled", () => {
		const wasEnabled = renderMetrics.enabled;
		renderMetrics.reset();
		renderMetrics.enable();
		try {
			expect(visibleWidths(["한글", "❤️", "👍🏽"])).toEqual([4, 2, 2]);
			const helper = renderMetrics.snapshot().helperStats["text.visibleWidths"];
			expect(helper?.count).toBe(1);
			expect(helper?.totalMs).toBeGreaterThanOrEqual(0);
		} finally {
			renderMetrics.reset();
			if (!wasEnabled) renderMetrics.disable();
		}
	});

	it("invalidates the cached tab width automatically", () => {
		setDefaultTabWidth(2);
		expect(visibleWidth("a\tb")).toBe(4);
		setDefaultTabWidth(5);
		expect(visibleWidth("a\tb")).toBe(7);
		expect(visibleWidths(["a\tb"])).toEqual([7]);
	});

	it("normalizes transcript frames with batched native calls instead of per-line truncation calls", async () => {
		const term = new VirtualTerminal(16, 100);
		const tui = new TUI(term);
		tui.start();
		tui.addChild(
			new LinesComponent(
				Array.from(
					{ length: 80 },
					(_, i) => `unicode-${i}-한글-ไทย-ลาว-\x1b[31mcolored tail that must truncate\x1b[0m`,
				),
			),
		);
		__textHelperPerfCounters.reset();
		tui.requestRender(true, "batch-count-test");
		await term.waitForRender();
		expect(__textHelperPerfCounters.visibleWidthsCalls).toBe(1);
		expect(__textHelperPerfCounters.truncateLinesToWidthCalls).toBe(1);
		expect(__textHelperPerfCounters.truncateToWidthCalls).toBe(0);
		tui.stop();
	});

	it("skips NFC normalization in visibleWidthRaw for ASCII strings with ANSI/control codes while preserving non-ASCII NFC width", () => {
		const normalizeSpy = spyOn(String.prototype, "normalize");
		try {
			const asciiWithControls = [
				"\x1b[38;2;120;180;240mstyled ascii\x1b[0m",
				"\x1b]8;;https://example.test/path\x07hyperlink\x1b]8;;\x07",
				"\x1b_AGJC_COPY:nonce:src:payload\x1b\\visible",
				"\x1b[31mhi\tthere\x1b[0m",
				"ctrl\x00del\x7fend",
			];
			const expectedAsciiWidths = [12, 9, 7, 10, 10];
			expect(asciiWithControls.map(line => visibleWidthRaw(line))).toEqual(expectedAsciiWidths);
			expect(normalizeSpy).not.toHaveBeenCalled();

			// Decomposed non-ASCII combining marks and Hangul jamo must still normalize to NFC.
			expect(visibleWidthRaw("e\u0301")).toBe(1);
			expect(visibleWidthRaw("\x1b[32m각\x1b[0m")).toBe(2);
			expect(normalizeSpy).toHaveBeenCalledTimes(2);
		} finally {
			normalizeSpy.mockRestore();
		}
	});
});
