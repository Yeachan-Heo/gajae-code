import { expect, it } from "bun:test";
import { TUI } from "../src/tui";
import { settle, VirtualTerminal, visible } from "./virtual-terminal";

it("evicts by retained bytes before the frame count limit and re-renders evicted rows", async () => {
	const term = new VirtualTerminal(8, 36);
	const tui = new TUI(term);
	const suffix = "x".repeat(40_000);
	const rows = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, "0")}${suffix}`);
	tui.addChild({ render: () => [...rows], invalidate() {} });
	try {
		tui.start();
		await settle(term, 50);
		const stats = tui.getLineRenderCacheStats();
		expect(stats.normalizationSize).toBeGreaterThan(0);
		expect(stats.normalizationSize).toBeLessThan(rows.length);
		expect(stats.truncationSize).toBeGreaterThan(0);
		expect(stats.truncationSize).toBeLessThan(rows.length);
		expect(stats.retainedBytes).toBeLessThanOrEqual(stats.byteLimit);
		expect(visible(term).slice(0, rows.length)).toEqual(rows.map(row => row.slice(0, 8)));

		rows.reverse();
		tui.requestRender();
		await settle(term, 50);
		expect(visible(term).slice(0, rows.length)).toEqual(rows.map(row => row.slice(0, 8)));
		expect(tui.getLineRenderCacheStats().retainedBytes).toBeLessThanOrEqual(stats.byteLimit);
	} finally {
		tui.stop();
	}
});

it("renders oversized rows without retaining their normalization or truncation keys", async () => {
	const term = new VirtualTerminal(8, 4);
	const tui = new TUI(term);
	const row = "x".repeat(150_000);
	tui.addChild({ render: () => [row, row], invalidate() {} });
	try {
		tui.start();
		await settle(term, 50);
		expect(visible(term).slice(0, 2)).toEqual(["xxxxxxxx", "xxxxxxxx"]);
		const stats = tui.getLineRenderCacheStats();
		expect(stats.normalizationSize).toBe(0);
		expect(stats.truncationSize).toBe(0);
		// Only the short emitted width key remains.
		expect(stats.retainedBytes).toBeLessThan(1024);
	} finally {
		tui.stop();
	}
});
