import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

class LinesComponent implements Component {
	constructor(private lines: string[]) {}

	setLines(lines: string[]): void {
		this.lines = [...lines];
	}

	invalidate(): void {}

	render(): string[] {
		return this.lines;
	}

	getLines(): string[] {
		return this.lines;
	}
}

const seq = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const WIDTH = 40;
const HEIGHT = 12;

type Step = {
	transcript?: string[];
	tool?: number;
	editor?: number;
	live?: boolean;
	rebuild?: boolean;
};

const scenarios: Record<string, Step[]> = {
	"rewind then live tool": [{ transcript: seq("n", 20) }, { live: true, tool: 2 }],
	"big rewind then live tool": [{ transcript: seq("t", 15) }, { live: true, tool: 2 }],
	"rewind and live in the same frame": [{ transcript: seq("n", 20), live: true, tool: 2 }],
	"large live tool contracts": [{ live: true, tool: 20 }, { tool: 4 }],
	"live tool grows then contracts": [{ live: true, tool: 3 }, { tool: 9 }, { tool: 2 }],
	"composer grows and shrinks while live": [{ editor: 8 }, { live: true, tool: 2 }, { editor: 1 }],
	"composer shrinks then live tool contracts": [{ editor: 8 }, { editor: 1 }, { live: true, tool: 8 }, { tool: 2 }],
	"rebuilt rewind then live tool": [
		{ transcript: seq("n", 20), rebuild: true },
		{ live: true, tool: 2 },
	],
	"live tail rewinds to another transcript": [{ live: true, tool: 6 }, { transcript: seq("n", 20) }],
	"rewind, live tool, and composer resize": [
		{ transcript: seq("t", 20) },
		{ live: true, tool: 6 },
		{ editor: 6 },
		{ editor: 1 },
		{ tool: 3 },
	],
};

describe("live tail viewport stability", () => {
	const terminalEnvironmentKeys = [
		"TMUX",
		"TMUX_PANE",
		"PSMUX_SESSION",
		"STY",
		"ZELLIJ",
		"GJC_TMUX_LAUNCHED",
		"TERM",
	] as const;
	let previousTerminalEnvironment = new Map<string, string | undefined>();
	beforeEach(() => {
		previousTerminalEnvironment = new Map(terminalEnvironmentKeys.map(key => [key, process.env[key]]));
		for (const key of terminalEnvironmentKeys) delete process.env[key];
		process.env.TERM = "xterm-256color";
	});
	afterEach(() => {
		for (const key of terminalEnvironmentKeys) {
			const value = previousTerminalEnvironment.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	for (const isProcessTerminal of [false, true]) {
		for (const start of [40, 60]) {
			for (const [name, steps] of Object.entries(scenarios)) {
				it(`${name} (start=${start}, ${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
					const term = new VirtualTerminal(WIDTH, HEIGHT, { isProcessTerminal });
					const tui = new TUI(term);
					tui.setClearOnShrink(false);
					const transcript = new LinesComponent(seq("t", start));
					let toolCount = 0;
					let toolSettled = true;
					let spin = -1;
					const tool = Object.assign(new LinesComponent([]), {
						isTranscriptSettled: () => toolSettled,
					});
					const editor = new LinesComponent(["status", "draft"]);
					tui.addChild(transcript);
					tui.addChild(tool);
					tui.addChild(editor);
					tui.setBottomPinnedComponent(editor);

					const viewport = () => term.getViewport().map(line => line.trimEnd());
					const scrollBuffer = () => term.getScrollBuffer().map(line => line.trimEnd());
					const nativeHistory = () => {
						const buffer = scrollBuffer();
						return buffer.slice(0, Math.max(0, buffer.length - HEIGHT));
					};
					const expectedViewport = () =>
						[...transcript.getLines(), ...tool.getLines(), ...editor.getLines()]
							.map(line => line.trimEnd())
							.slice(-HEIGHT);
					const initialHistory = seq("t", Math.max(0, start + 2 - HEIGHT));
					let lastHistory = initialHistory;

					const assertStable = (label: string) => {
						const currentViewport = viewport();
						const expected = expectedViewport();
						expect({
							label,
							blanks: currentViewport.filter(line => line === ""),
						}).toEqual({ label, blanks: [] });
						expect({ label, viewport: currentViewport }).toEqual({ label, viewport: expected });

						const history = nativeHistory();
						const content = history.filter(line => line !== "");
						expect({
							label,
							preservedPrefix: history.slice(0, lastHistory.length),
						}).toEqual({ label, preservedPrefix: lastHistory });
						expect({
							label,
							duplicates: content.filter((line, index) => content.indexOf(line) !== index),
						}).toEqual({ label, duplicates: [] });
						expect({ label, historyGrew: history.length >= lastHistory.length }).toEqual({
							label,
							historyGrew: true,
						});
						lastHistory = history;
					};

					const paint = async (label: string, advanceSpin: boolean): Promise<string[]> => {
						if (toolCount > 0) {
							if (advanceSpin) spin += 1;
							tool.setLines([...seq("live", toolCount - 1), `spin-${spin}`]);
						} else {
							tool.setLines([]);
						}
						tui.requestRender();
						await term.waitForRender();
						assertStable(label);
						return viewport();
					};

					try {
						tui.start();
						await term.waitForRender();
						expect(nativeHistory()).toEqual(initialHistory);
						assertStable("initial");

						for (const [stepIndex, step] of steps.entries()) {
							if (step.transcript) transcript.setLines(step.transcript);
							if (step.tool !== undefined) toolCount = step.tool;
							if (step.editor !== undefined) {
								editor.setLines(["status", ...seq("draft", step.editor)]);
							}
							if (step.live !== undefined) toolSettled = !step.live;
							if (step.rebuild) tui.prepareViewportAnchorForTranscriptRebuild();

							const label = `step ${stepIndex}`;
							// The first frame after any contraction or resize must not be briefly blank.
							const first = await paint(`${label} first`, true);
							const repeat = await paint(`${label} repeat`, false);
							expect({ label, repeat }).toEqual({ label, repeat: first });
							const repeatAgain = await paint(`${label} repeat again`, false);
							expect({ label, repeatAgain }).toEqual({ label, repeatAgain: first });
							for (let spinIndex = 0; spinIndex < 3; spinIndex++) {
								const liveFrame = await paint(`${label} live ${spinIndex}`, true);
								expect({
									label,
									liveFrameWithoutSpin: liveFrame.filter(line => !line.startsWith("spin-")),
								}).toEqual({
									label,
									liveFrameWithoutSpin: first.filter(line => !line.startsWith("spin-")),
								});
							}
						}

						toolSettled = true;
						await paint("settled", true);
						for (const row of seq("app", 4)) {
							transcript.setLines([...transcript.getLines(), row]);
							await paint(`append ${row}`, false);
						}

						if (name === "large live tool contracts") {
							const transcriptRows = scrollBuffer().filter(
								line => line.startsWith("t-") || line.startsWith("app-"),
							);
							expect(transcriptRows).toEqual(transcript.getLines());
						}
					} finally {
						tui.stop();
					}
				});
			}
		}
	}
});
