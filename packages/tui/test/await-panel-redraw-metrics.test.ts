import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type Component, TUI } from "@gajae-code/tui";
import { renderMetrics } from "@gajae-code/tui/metrics";
import { settle, VirtualTerminal } from "./virtual-terminal";

/**
 * Deterministic `PI_TUI_METRICS` repro for the subagent-await UI perf work.
 *
 * The flicker/CPU problem is mechanical: when a streaming `subagent` await panel
 * sits ABOVE the viewport and its lines change, the TUI must full-repaint
 * (`tui.ts` `firstChanged < viewportTop`) — a full clear + whole-tree re-render.
 * Per-await 500ms churn turned this into a repaint storm that compounded with the
 * number of concurrent awaits and the transcript height.
 *
 * This test pins that cost model with the shared render metrics and proves the two
 * post-fix steady states are cheap:
 *  - PR1 (producer gating) stops idle emits, so the transcript above the viewport
 *    does not change -> zero `firstChanged < viewportTop` full redraws while idle.
 *  - In-viewport changes always patch differentially regardless.
 *
 * It is fully deterministic: no wall clock, `settle()` drives the nextTick render
 * coalescing, and assertions are on counts/causes, not durations.
 */
class MutableLines implements Component {
	#lines: string[];

	constructor(lines: string[]) {
		this.#lines = [...lines];
	}

	set(index: number, value: string): void {
		this.#lines[index] = value;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return this.#lines.map(line => line.slice(0, width));
	}
}

// Viewport of 8 rows over a 30-line transcript: lines 0..21 are above the viewport
// (earlier subagent await panels), lines 22..29 are visible.
const VIEWPORT_ROWS = 8;
const TRANSCRIPT_LINES = 30;
const ABOVE_VIEWPORT_LINE = 5;
const BOTTOM_LINE = TRANSCRIPT_LINES - 1;

// Host-detection variables that route above-viewport changes to a viewport repaint
// instead of a full redraw. Clear them all so the cost model holds inside tmux too.
const HOST_ENV_KEYS = [
	"TMUX",
	"TMUX_PANE",
	"STY",
	"ZELLIJ",
	"GJC_TMUX_LAUNCHED",
	"PSMUX_SESSION",
	"PI_TUI_LEGACY_MULTIPLEXER_FULL_RENDER",
	"TERM",
	"TERM_PROGRAM",
	"WT_SESSION",
	"PI_TUI_VIRTUAL_VIEWPORT",
] as const;

// TERM itself is a multiplexer signal (`tmux*`/`screen*`), so isolate it too and
// pin a plain terminal value for the cost model.
const ISOLATED_TERM = "xterm-256color";

function clearHostEnv(): Map<string, string | undefined> {
	const previous = new Map<string, string | undefined>();
	for (const key of HOST_ENV_KEYS) {
		previous.set(key, Bun.env[key]);
		delete Bun.env[key];
	}
	Bun.env.TERM = ISOLATED_TERM;
	return previous;
}

function restoreHostEnv(previous: Map<string, string | undefined>): void {
	for (const [key, value] of previous) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	previous.clear();
}

function setup(): { term: VirtualTerminal; tui: TUI; component: MutableLines } {
	const term = new VirtualTerminal(40, VIEWPORT_ROWS);
	const tui = new TUI(term);
	const component = new MutableLines(Array.from({ length: TRANSCRIPT_LINES }, (_v, i) => `line-${i}`));
	tui.addChild(component);
	return { term, tui, component };
}

describe("subagent await panel above-viewport redraw cost (PI_TUI_METRICS)", () => {
	let previousEnv = new Map<string, string | undefined>();
	let monotonicNow = 0;

	beforeEach(() => {
		// Force the non-multiplexer full-render path so the cost model is deterministic.
		// Keep the TUI render-throttle deterministic without sleeping a real frame per
		// render, so each `requestRender` + `settle` commits its own frame.
		monotonicNow = 0;
		vi.spyOn(performance, "now").mockImplementation(() => {
			monotonicNow += 20;
			return monotonicNow;
		});
		previousEnv = clearHostEnv();
		renderMetrics.enable();
		renderMetrics.reset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		renderMetrics.disable();
		renderMetrics.reset();
		restoreHostEnv(previousEnv);
	});

	it.each([
		"tmux-256color",
		"screen-256color",
	])("isolates the redraw cost model from a %s host TERM", async hostTerm => {
		Bun.env.TERM = hostTerm;
		const isolatedEnv = clearHostEnv();
		try {
			expect(Bun.env.TERM).toBe(ISOLATED_TERM);
			const { term, tui, component } = setup();
			try {
				tui.start();
				await settle(term);
				renderMetrics.reset();
				const baseFullRedraws = tui.fullRedraws;

				component.set(ABOVE_VIEWPORT_LINE, "await-panel tick");
				tui.requestRender();
				await settle(term);

				expect(tui.fullRedraws - baseFullRedraws).toBe(1);
				const snapshot = renderMetrics.snapshot();
				expect(snapshot.fullRedrawCauses["firstChanged < viewportTop"]).toBe(1);
			} finally {
				tui.stop();
			}
		} finally {
			restoreHostEnv(isolatedEnv);
		}
	});

	it("an above-viewport await-panel line change forces a full redraw on every tick (the cost the fix removes)", async () => {
		const { term, tui, component } = setup();
		try {
			tui.start();
			await settle(term);
			renderMetrics.reset();
			const baseFullRedraws = tui.fullRedraws;

			// Five idle await "ticks" that, pre-fix, mutated an above-viewport panel line.
			for (let i = 0; i < 5; i++) {
				component.set(ABOVE_VIEWPORT_LINE, `await-panel tick ${i}`);
				tui.requestRender();
				await settle(term);
			}

			expect(tui.fullRedraws - baseFullRedraws).toBe(5);
			const snapshot = renderMetrics.snapshot();
			expect(snapshot.fullRedrawCauses["firstChanged < viewportTop"]).toBe(5);
			// The render-tree helper timing is recorded — this is the measurement the
			// effort uses to validate the win.
			expect(snapshot.helperStats.renderTree?.count ?? 0).toBeGreaterThan(0);
		} finally {
			tui.stop();
		}
	});

	it("idle re-renders with no above-viewport change cause zero full redraws (PR1-gated steady state)", async () => {
		const { term, tui } = setup();
		try {
			tui.start();
			await settle(term);
			renderMetrics.reset();
			const baseFullRedraws = tui.fullRedraws;

			// PR1 gating means the await producer no longer emits while idle, so the
			// transcript lines above the viewport never change.
			for (let i = 0; i < 5; i++) {
				tui.requestRender();
				await settle(term);
			}

			expect(tui.fullRedraws - baseFullRedraws).toBe(0);
			const snapshot = renderMetrics.snapshot();
			expect(snapshot.fullRedrawCauses["firstChanged < viewportTop"] ?? 0).toBe(0);
			expect(snapshot.repaintStorms).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("an in-viewport (bottom) change patches differentially without a full redraw", async () => {
		const { term, tui, component } = setup();
		try {
			tui.start();
			await settle(term);
			renderMetrics.reset();
			const baseFullRedraws = tui.fullRedraws;

			for (let i = 0; i < 5; i++) {
				component.set(BOTTOM_LINE, `bottom ${i}`);
				tui.requestRender();
				await settle(term);
			}

			expect(tui.fullRedraws - baseFullRedraws).toBe(0);
			const snapshot = renderMetrics.snapshot();
			expect(snapshot.fullRedrawCauses["firstChanged < viewportTop"] ?? 0).toBe(0);
		} finally {
			tui.stop();
		}
	});
});
