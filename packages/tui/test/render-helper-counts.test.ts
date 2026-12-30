import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type Component, Container, Editor, Text, TUI } from "@gajae-code/tui";
import { Loader } from "@gajae-code/tui/components/loader";
import {
	encodeKittyPlacement,
	encodeKittyPlacementDelete,
	ImageProtocol,
	setTerminalImageProtocol,
	TERMINAL,
} from "@gajae-code/tui/terminal-capabilities";
import { visibleWidth } from "@gajae-code/tui/utils";
import { __stripTerminalEraseControlsForTest } from "../src/tui";
import { defaultEditorTheme } from "./test-themes";
import { settle, VirtualTerminal, visible } from "./virtual-terminal";

class MutableLinesComponent implements Component {
	#lines: string[];

	constructor(lines: string[]) {
		this.#lines = [...lines];
	}

	setLines(lines: string[]): void {
		this.#lines = [...lines];
	}

	invalidate(): void {}

	render(_width: number): string[] {
		return [...this.#lines];
	}
}

const RENDER_ENV_KEYS = [
	"PI_DEBUG_REDRAW",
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
	"GJC_TUI_IME_CURSOR",
] as const;

describe("TUI render helper counters", () => {
	const previousEnv = new Map<string, string | undefined>();
	let monotonicNow = 0;
	const behaviorTraces: Array<{ scenario: string; frames: unknown[] }> = [];

	beforeEach(() => {
		// VirtualTerminal's process-terminal flag does not override host detection.
		// Start each case on a plain host even when the test runner is inside tmux.
		for (const key of RENDER_ENV_KEYS) {
			previousEnv.set(key, Bun.env[key]);
			delete Bun.env[key];
		}
		Bun.env.TERM = "xterm-256color";
		Bun.env.GJC_TUI_IME_CURSOR = "0";
		monotonicNow = 0;
		TUI.resetRenderCountersForTest();
		vi.spyOn(performance, "now").mockImplementation(() => {
			monotonicNow += 20;
			return monotonicNow;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		TUI.resetRenderCountersForTest();
		for (const [key, value] of previousEnv) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		previousEnv.clear();
	});

	afterAll(async () => {
		if (behaviorTraces.length && Bun.env.GJC_WIDTH_SCAN_BEHAVIOR_REPORT)
			await Bun.write(Bun.env.GJC_WIDTH_SCAN_BEHAVIOR_REPORT, JSON.stringify(behaviorTraces, null, 2));
	});

	it("caches PI_DEBUG_REDRAW and does not append debug logs when disabled", async () => {
		const term = new VirtualTerminal(40, 8);
		const component = new MutableLinesComponent(["one", "two"]);
		const tui = new TUI(term);
		tui.addChild(component);

		try {
			tui.start();
			await settle(term);

			for (let i = 0; i < 5; i++) {
				component.setLines([`one-${i}`, "two"]);
				tui.requestRender(true, "debug-cache-test");
				await settle(term);
			}

			const counters = TUI.getRenderCountersForTest();
			expect(counters.debugRedrawEnvReads).toBeLessThanOrEqual(1);
			expect(counters.debugRedrawAppendWrites).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it("reuses normalized line widths in the differential truncation guard", async () => {
		const term = new VirtualTerminal(12, 8);
		const component = new MutableLinesComponent(Array.from({ length: 6 }, (_v, i) => `stable-${i}`));
		const tui = new TUI(term);
		tui.addChild(component);

		try {
			tui.start();
			await settle(term);
			TUI.resetRenderCountersForTest();

			const wideLines = Array.from({ length: 6 }, (_v, i) => `${"界".repeat(10)}-${i}`);
			component.setLines(wideLines);
			tui.requestRender(true, "width-reuse-test");
			await settle(term);

			const counters = TUI.getRenderCountersForTest();
			expect(counters.differentialGuardVisibleWidthCalls).toBe(0);
			const viewport = visible(term);
			expect(viewport[0]).toBe("界".repeat(6));
			expect(visibleWidth(viewport[0]!)).toBe(12);
		} finally {
			tui.stop();
		}
	});

	it("treats empty differential rows as zero-width without measuring them", async () => {
		const term = new VirtualTerminal(12, 8);
		const component = new MutableLinesComponent(["before", "", ""]);
		const tui = new TUI(term);
		tui.addChild(component);

		try {
			tui.start();
			await settle(term);
			TUI.resetRenderCountersForTest();

			component.setLines(["after", "", ""]);
			tui.requestRender(true, "empty-row-width-test");
			await settle(term);

			expect(TUI.getRenderCountersForTest().differentialGuardVisibleWidthCalls).toBe(0);
		} finally {
			tui.stop();
		}
	});

	it.each(["process terminal", "tmux"])("preserves wrapped CJK viewport and settled scrollback on %s", async host => {
		if (host === "tmux") Bun.env.TMUX = "/tmp/gjc-render-helper-tmux";
		const term = new VirtualTerminal(100, 12, { isProcessTerminal: host === "process terminal" });
		const tui = new TUI(term, false, { widthSettleMs: 100 });
		const prefixes = Array.from({ length: 24 }, (_, i) => `M${String(i).padStart(2, "0")}:`);
		for (const prefix of prefixes) tui.addChild(new Text(`\x1b[36m${prefix}${"漢".repeat(30)}\x1b[0m`, 0, 0));
		const wrapped = prefixes.flatMap(prefix => [prefix + "漢".repeat(18), "漢".repeat(12)]);
		const settledCommit = Promise.withResolvers<boolean>();
		const requestRender = tui.requestRenderWithGeneration.bind(tui);
		vi.spyOn(tui, "requestRenderWithGeneration").mockImplementation((force, source) => {
			const generation = requestRender(force, source);
			if (source === "resize.width-settled") {
				void tui.waitForRenderCommit(generation, 1_000).then(settledCommit.resolve);
			}
			return generation;
		});
		const settleTimeout = setTimeout(() => settledCommit.resolve(false), 1_000);
		try {
			tui.start();
			await committedFrame(tui, term, "setup");
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(Boolean),
			).toEqual(prefixes.map(prefix => prefix + "漢".repeat(30)));
			TUI.resetRenderCountersForTest();
			term.clearWriteLog();
			term.resize(40, 12);
			await committedFrame(tui, term, "resize");
			expect(TUI.getRenderCountersForTest().widthReflowVisibleWidthCalls).toBe(0);
			expect(TUI.getRenderCountersForTest().widthReflowScanRows).toBe(0);
			expect(visible(term).filter(Boolean)).toEqual(wrapped.slice(-12));
			expect(term.getViewportAnsi()).toContain("\x1b[36m");
			// Immediate viewport repaint retains durable history. The scheduled
			// repair must still replay every newly wrapped row once the width settles.
			const redraws = tui.fullRedraws;
			// An unrelated request can consume the next generation (and may coalesce
			// with repair). Wait for the actual settle request, not generation + 1.
			tui.requestRenderWithGeneration(false, "intermediate-layout");
			expect(await settledCommit.promise).toBe(true);
			await term.flush();
			expect(tui.fullRedraws).toBe(redraws + 1);
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(Boolean),
			).toEqual(wrapped);
			expect(visible(term).filter(Boolean)).toEqual(wrapped.slice(-12));
			expect(term.getViewportAnsi()).toContain("\x1b[36m");
			for (const line of term.getScrollBuffer()) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		} finally {
			clearTimeout(settleTimeout);
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});

	it("skips width-scan row visits on established non-forced live frames", async () => {
		const term = new VirtualTerminal(40, 8);
		const lines = Array.from({ length: 40 }, (_value, index) => `row-${index}`);
		const component = new MutableLinesComponent(lines);
		const editor = new Editor(defaultEditorTheme);
		editor.setBorderVisible(false);
		editor.setText("input");
		const tui = new TUI(term, false, { widthSettleMs: 0 });
		tui.addChild(component);
		tui.addChild(editor);
		tui.setFocus(editor);
		try {
			tui.start();
			await committedFrame(tui, term, "setup");
			for (const action of ["mutate", "append", "input", "same-size", "forced", "after-forced"]) {
				TUI.resetRenderCountersForTest();
				const marker = `tail-${action}`;
				if (action === "append") lines.push(marker);
				else lines[lines.length - 1] = marker;
				component.setLines(lines);
				if (action === "input") term.sendInput("A");
				if (action === "same-size") term.resize(40, 8);
				await committedFrame(tui, term, action, action === "forced");
				expect(visible(term)).toContain(marker);
				if (action === "input") {
					expect(editor.getText()).toBe("inputA");
					expect(visible(term)).toContain(`inputA${defaultEditorTheme.symbols.inputCursor}`);
				}
				expect(TUI.getRenderCountersForTest().widthReflowScanRows).toBe(0);
			}
		} finally {
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});

	for (const virtual of ["0", "1"]) {
		for (const overwide of [false, true]) {
			it(`preserves width-scan resize visits and image exclusion: virtual=${virtual} overwide=${overwide}`, async () => {
				Bun.env.PI_TUI_VIRTUAL_VIEWPORT = virtual;
				const previousProtocol = TERMINAL.imageProtocol;
				const image = `\x1b_Ga=T,f=32,s=1,v=1;AAAAAA==\x1b\\${"界".repeat(20)}`;
				const equal = `\x1b[31m${"界".repeat(6)}\x1b[0m`;
				const lines = [image, equal, overwide ? "界".repeat(7) : "fitting", "last"];
				const term = new VirtualTerminal(12, 12);
				const tui = new TUI(term, false, { widthSettleMs: 0 });
				try {
					setTerminalImageProtocol(ImageProtocol.Kitty);
					expect(TERMINAL.isImageLine(image)).toBe(true);
					expect(visibleWidth(image)).toBeGreaterThan(12);
					expect(visibleWidth(equal)).toBe(12);
					tui.addChild(new MutableLinesComponent(lines));
					tui.start();
					await committedFrame(tui, term, "setup");
					TUI.resetRenderCountersForTest();
					term.resize(14, 12);
					await committedFrame(tui, term, "resize");
					expect(TUI.getRenderCountersForTest().widthReflowScanRows).toBe(overwide ? 3 : lines.length);
					TUI.resetRenderCountersForTest();
					await committedFrame(tui, term, "forced", true);
					expect(TUI.getRenderCountersForTest().widthReflowScanRows).toBe(0);
				} finally {
					try {
						tui.stop();
						tui.dispose();
						term.reset();
					} finally {
						setTerminalImageProtocol(previousProtocol);
					}
				}
			});
		}

		for (const processHost of [false, true]) {
			it(`preserves width-scan behavior: virtual=${virtual} viewportHost=${processHost}`, async () => {
				Bun.env.PI_TUI_VIRTUAL_VIEWPORT = virtual;
				const term = new VirtualTerminal(40, 8, { isProcessTerminal: processHost });
				const lines = Array.from({ length: 60 }, (_value, index) => `row-${index.toString().padStart(2, "0")}`);
				const component = new MutableLinesComponent(lines);
				const tui = new TUI(term, false, { widthSettleMs: 0 });
				tui.addChild(component);
				const frames: unknown[] = [];
				const capture = async (label: string, force = false, resizeOnly = false) => {
					await committedFrame(tui, term, resizeOnly ? "resize" : label, force);
					frames.push(frameObservation(label, tui, term));
					term.clearWriteLog();
				};
				try {
					tui.start();
					await capture("setup");
					for (const label of ["mutation", "append", "same-size", "forced", "after-forced"]) {
						if (label === "append") lines.push(label);
						else lines[lines.length - 1] = label;
						component.setLines(lines);
						if (label === "same-size") term.resize(40, 8);
						await capture(label, label === "forced");
						expect(visible(term)).toContain(label);
					}
					for (const [width, height] of [
						[40, 10],
						[24, 10],
						[40, 10],
					] as const) {
						term.resize(width, height);
						await capture(`resize-${width}-${height}`, false, true);
						expect(visible(term)).toContain("after-forced");
					}
					for (const resizeFirst of [true, false]) {
						const marker = resizeFirst ? "once-resize-first" : "once-mutation-first";
						TUI.resetRenderCountersForTest();
						if (resizeFirst) term.resize(30, 10);
						lines.push(marker);
						component.setLines(lines);
						tui.requestRender(false, "mutation");
						if (!resizeFirst) term.resize(40, 10);
						await capture(marker);
						expect(TUI.getRenderCountersForTest().widthReflowVisibleWidthCalls).toBe(0);
						expect(TUI.getRenderCountersForTest().widthReflowScanRows).toBe(0);
						expect(term.getScrollBuffer().filter(line => line.trimEnd() === marker)).toHaveLength(1);
					}
					lines[0] = "界".repeat(30);
					lines.push("unproven-append");
					component.setLines(lines);
					term.resize(24, 10);
					await capture("unproven-reflow");
					expect(visible(term)).toContain("unproven-append");
					behaviorTraces.push({ scenario: `virtual=${virtual},viewportHost=${processHost}`, frames });
				} finally {
					tui.stop();
					tui.dispose();
					term.reset();
				}
			});
		}
	}

	it("preserves width-scan behavior for renderer-owned anchors and manual history", async () => {
		const term = new VirtualTerminal(40, 8, { isProcessTerminal: true });
		const tui = new TUI(term, false, { widthSettleMs: 0 });
		const transcript = new Container();
		const texts = Array.from(
			{ length: 60 },
			(_value, index) => new Text(`row-${index} alpha beta gamma delta`, 0, 0),
		);
		for (const [index, text] of texts.entries()) {
			transcript.addChild(text);
			transcript.setViewportAnchorSource(text, { id: `message-${index}` });
		}
		tui.addChild(transcript);
		tui.setViewportAnchorComponent(transcript);
		tui.setViewportOutputSource({ identity: "width-scan", revision: 0n });
		const frames: unknown[] = [];
		const capture = async (label: string, directPaint = false) => {
			if (directPaint) await term.flush();
			else await committedFrame(tui, term, label);
			frames.push({ directPaint, ...frameObservation(label, tui, term) });
			term.clearWriteLog();
		};
		try {
			tui.start();
			await capture("setup");
			expect(tui.getViewportAnchorSnapshot()?.anchors.some(anchor => anchor?.id === "message-59")).toBe(true);
			// Edge pinning makes the first-visible semantic observation the retained anchor.
			expect(tui.scrollViewportBy(-12, { pin: "edge" })).toBe(true);
			await capture("manual", true);
			const anchored = tui.getViewportObservation()?.semanticAnchor;
			expect(anchored).toMatchObject({ id: "message-40", graphemeStart: 0, cellStart: 0 });
			expect(tui.getViewportObservation()?.manualHistory).toBe(true);
			texts[59]!.setText("hidden live mutation");
			tui.setViewportOutputSource({ identity: "width-scan", revision: 1n });
			await capture("manual-mutation");
			expect(tui.getViewportObservation()?.semanticAnchor?.id).toBe(anchored?.id);
			term.resize(24, 8);
			await capture("manual-resize");
			const reflowed = tui.getViewportObservation()?.semanticAnchor;
			expect(reflowed?.id).toBe(anchored?.id);
			expect(reflowed!.graphemeStart).toBeLessThanOrEqual(anchored!.graphemeStart);
			expect(reflowed!.graphemeEnd).toBeGreaterThan(anchored!.graphemeStart);
			expect(tui.followLiveViewport()).toBe(true);
			await capture("follow-live", true);
			expect(tui.getViewportObservation()?.manualHistory).toBe(false);
			expect(visible(term)).toContain("hidden live mutation");
			behaviorTraces.push({ scenario: "semantic-anchors", frames });
		} finally {
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});

	it("updates the loader over a long transcript without measuring same-width reflow", async () => {
		const term = new VirtualTerminal(48, 12);
		const lines = Array.from({ length: 2_000 }, (_, i) => `\x1b[36m履歴 ${i} 漢字\x1b[0m`);
		const component = new MutableLinesComponent(lines);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const loader = new Loader(
			tui,
			text => text,
			text => text,
			"Working",
			["⠋"],
			{ renderScope: "layout" },
		);
		loader.stop();
		tui.addChild(component);
		tui.addChild(loader);
		tui.setBottomPinnedComponent(loader);

		try {
			tui.start();
			await committedFrame(tui, term, "setup");
			TUI.resetRenderCountersForTest();

			for (let frame = 0; frame < 8; frame++) {
				loader.setMessage(`Working ${frame}`);
				await committedFrame(tui, term, "loader");
				expect(visible(term).join("\n")).toContain(`⠋ Working ${frame}`);
				expect(visible(term).join("\n")).toContain("履歴 1999 漢字");
			}

			expect(TUI.getRenderCountersForTest().widthReflowVisibleWidthCalls).toBe(0);
		} finally {
			loader.stop();
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});

	it.each(
		[
			{ host: "plain terminal", isProcessTerminal: false, repaint: "full", tmux: undefined },
			{ host: "process terminal", isProcessTerminal: true, repaint: "viewport", tmux: undefined },
			{ host: "tmux", isProcessTerminal: false, repaint: "viewport", tmux: "/tmp/gjc-render-helper-tmux" },
		].flatMap(host =>
			[
				{ columns: 44, text: "漢".repeat(8), visibleText: "漢".repeat(8) },
				{ columns: 12, text: "漢".repeat(20), visibleText: "漢".repeat(6) },
			].map(scenario => ({ ...scenario, ...host })),
		),
	)("preserves $repaint resize output on $host at $columns columns", async ({
		columns,
		text,
		visibleText,
		isProcessTerminal,
		repaint,
		tmux,
	}) => {
		if (tmux !== undefined) Bun.env.TMUX = tmux;
		const term = new VirtualTerminal(48, 12, { isProcessTerminal });
		const component = new MutableLinesComponent(Array.from({ length: 80 }, () => `\x1b[36m${text}\x1b[0m`));
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		tui.addChild(component);

		try {
			tui.start();
			await committedFrame(tui, term, "setup");
			TUI.resetRenderCountersForTest();
			term.resize(columns, 12);
			await committedFrame(tui, term, "resize");

			const measurements = TUI.getRenderCountersForTest().widthReflowVisibleWidthCalls;
			// Viewport repaints skip the decision; plain hosts still consume the
			// scan, including the overwide CJK fixture at 12 columns.
			if (repaint === "viewport") expect(measurements).toBe(0);
			else expect(measurements).toBe(columns === 44 ? 80 : 1);
			expect(visible(term).filter(Boolean)).toContain(visibleText);
			expect(term.getViewportAnsi()).toContain("\x1b[36m");
			for (const line of visible(term)) expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
		} finally {
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});

	it.each([
		["none", null, false],
		["iterm2", ImageProtocol.Iterm2, false],
		["sixel", ImageProtocol.Sixel, false],
		["kitty", ImageProtocol.Kitty, true],
	] as const)("scans rendered rows for kitty placements only under protocol=%s", async (_label, protocol, scans) => {
		const previousProtocol = TERMINAL.imageProtocol;
		const placement = encodeKittyPlacement({ imageId: 7, placementId: 1, columns: 4, rows: 3 });
		const lines = [placement, "row-0", "row-1"];
		const component = new MutableLinesComponent(lines);
		const term = new VirtualTerminal(20, 6);
		const tui = new TUI(term, false, { widthSettleMs: 0 });
		try {
			setTerminalImageProtocol(protocol);
			tui.addChild(component);
			tui.start();
			await committedFrame(tui, term, "setup");
			TUI.resetRenderCountersForTest();
			component.setLines(lines.map((line, index) => (index === 1 ? "row-changed" : line)));
			await committedFrame(tui, term, "steady");
			const scanned = TUI.getRenderCountersForTest().kittyPlacementScanRows;
			if (scans) {
				expect(scanned).toBeGreaterThanOrEqual(lines.length);
				// The guard must skip the scan, not break what it returns.
				expect(term.getWriteLog().join("")).toContain(
					encodeKittyPlacementDelete({ imageId: 7, placementId: 1, rows: 3 }),
				);
			} else {
				expect(scanned).toBe(0);
			}
		} finally {
			try {
				tui.stop();
				tui.dispose();
				term.reset();
			} finally {
				setTerminalImageProtocol(previousProtocol);
			}
		}
	});

	it("matches char-by-char erase-control stripping across edge cases and randomized inputs", () => {
		const isParam = (c: number) => c >= 0x30 && c <= 0x3f;
		const isInter = (c: number) => c >= 0x20 && c <= 0x2f;
		const isFinal = (c: number) => c >= 0x40 && c <= 0x7e;
		const referenceStrip = (bytes: string): string => {
			let sanitized = "";
			let spanStart = 0;
			for (let index = 0; index < bytes.length; index += 1) {
				const value = bytes.charCodeAt(index);
				const isEscapeCsi = value === 0x1b && bytes.charCodeAt(index + 1) === 0x5b;
				const isEightBitCsi = value === 0x9b;
				if (value === 0x1b && index === bytes.length - 1) {
					sanitized += bytes.slice(spanStart, index);
					spanStart = bytes.length;
					break;
				}
				if (!isEscapeCsi && !isEightBitCsi) continue;
				const start = isEightBitCsi ? index + 1 : index + 2;
				let end: number | undefined;
				for (let j = start; j < bytes.length; j += 1) {
					const ch = bytes.charCodeAt(j);
					if (isFinal(ch)) {
						end = j;
						break;
					}
					if (!isParam(ch) && !isInter(ch)) break;
				}
				if (end === undefined) {
					let next = start;
					while (next < bytes.length && (isParam(bytes.charCodeAt(next)) || isInter(bytes.charCodeAt(next)))) {
						next += 1;
					}
					sanitized += bytes.slice(spanStart, index);
					spanStart = next;
					index = next - 1;
					continue;
				}
				const final = bytes.charCodeAt(end);
				if (final === 0x4a || final === 0x4b) {
					sanitized += bytes.slice(spanStart, index);
					spanStart = end + 1;
				}
				index = end;
			}
			return spanStart === 0 ? bytes : sanitized + bytes.slice(spanStart);
		};

		const cases = [
			"",
			"plain ascii line with no escapes",
			"\x1b[38;2;255;128;0mstyled text\x1b[0m",
			"before\x1b[2Jmiddle\x1b[0Kafter\x1b[K",
			"eight-bit \x9b2J and \x9bK and \x9b31mred\x9b0m",
			"trailing bare esc\x1b",
			"\x1b\x1b[2Jdouble-esc",
			"\x1b[1;2\x1b[2Jincomplete-then-erase",
			"\x9b1;2\x1b[31mok\x1b[0m",
			"\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\x1b[3J",
			"\x1b[1;2!",
			"\x9b",
			"\x1b[",
			"\x1b[2J\x9bK\x1b[3J\x1b",
		];
		for (const sample of cases) {
			expect(__stripTerminalEraseControlsForTest(sample)).toBe(referenceStrip(sample));
		}

		// Deterministic seeded fuzz over mixed fragments.
		const fragments = [
			"hello ",
			"한글",
			"\x1b[31m",
			"\x1b[0m",
			"\x1b[2J",
			"\x1b[K",
			"\x1b[1;2",
			"\x1b",
			"\x9b2J",
			"\x9bK",
			"\x9b32m",
			"\x9b1;",
			"\x1b]0;title\x07",
			"!",
		];
		let state = 0x12345678;
		const nextRand = () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state;
		};
		for (let trial = 0; trial < 200; trial += 1) {
			const parts = 1 + (nextRand() % 12);
			let input = "";
			for (let p = 0; p < parts; p += 1) {
				input += fragments[nextRand() % fragments.length]!;
			}
			expect(__stripTerminalEraseControlsForTest(input)).toBe(referenceStrip(input));
		}
	});

	it("memoizes erase-control stripping across unchanged prefix rows and detects in-place array mutation", async () => {
		const sharedArray = Array.from({ length: 400 }, (_, i) => `\x1b[36mrow-${i}\x1b[0m`);
		const mutatingComponent: Component = {
			invalidate() {},
			render() {
				// Deliberately returns the SAME mutable array reference on every render.
				return sharedArray;
			},
		};
		const footer = new MutableLinesComponent(["footer-0"]);
		const term = new VirtualTerminal(60, 20);
		const tui = new TUI(term, false, { widthSettleMs: 0 });
		try {
			tui.addChild(mutatingComponent);
			tui.addChild(footer);
			tui.start();
			TUI.resetRenderCountersForTest();
			await committedFrame(tui, term, "initial");
			expect(TUI.getRenderCountersForTest().eraseControlScanRows).toBe(401);

			// Changing only a sibling child performs zero erase-control scans on the unchanged 400-row child.
			TUI.resetRenderCountersForTest();
			footer.setLines(["footer-1"]);
			await committedFrame(tui, term, "steady-sibling");
			expect(TUI.getRenderCountersForTest().eraseControlScanRows).toBe(1);

			// Appending 2 streaming tail rows scans ONLY those 2 new rows.
			TUI.resetRenderCountersForTest();
			sharedArray.push("stream-400", "stream-401");
			await committedFrame(tui, term, "append");
			expect(TUI.getRenderCountersForTest().eraseControlScanRows).toBe(2);

			// Mutating an existing slot in-place with an erase control MUST be caught and stripped.
			TUI.resetRenderCountersForTest();
			sharedArray[399] = "danger\x1b[2Jclean";
			await committedFrame(tui, term, "mutate-in-place");
			expect(TUI.getRenderCountersForTest().eraseControlScanRows).toBe(1);
			const mutatedLine = tui.getRenderedLineForTest(399) ?? "";
			expect(mutatedLine).not.toContain("\x1b[2J");
			expect(Bun.stripANSI(mutatedLine)).toBe("dangerclean");
		} finally {
			tui.stop();
			tui.dispose();
			term.reset();
		}
	});
});

async function committedFrame(tui: TUI, term: VirtualTerminal, source: string, force = false): Promise<number> {
	const generation = tui.requestRenderWithGeneration(force, source);
	expect(await tui.waitForRenderCommit(generation, 1_000)).toBe(true);
	await term.flush();
	return generation;
}

function frameObservation(label: string, tui: TUI, term: VirtualTerminal) {
	return {
		label,
		writes: term.getWriteLog(),
		viewport: term.getViewport(),
		scrollback: term.getScrollBuffer(),
		observation: tui.getViewportObservation(),
		anchors: tui.getViewportAnchorSnapshot(),
	};
}
