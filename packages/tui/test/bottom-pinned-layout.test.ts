import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, Container, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

class LinesComponent implements Component {
	constructor(private readonly lines: string[]) {}

	invalidate(): void {}

	render(_width: number): string[] {
		return this.lines;
	}
}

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
		return this.#lines;
	}
}

describe("TUI bottom-pinned layout", () => {
	const seedShellHistory = async (term: VirtualTerminal, prefix = "shell-history"): Promise<string[]> => {
		const rows = Array.from({ length: 4 }, (_, index) => `${prefix}-${index}`);
		term.write(`${rows.join("\r\n")}\r\n`);
		await term.flush();
		return rows;
	};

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
		for (const live of [false, true]) {
			it(`fills the gap when only the pinned suffix shrinks without recommitting rows (${isProcessTerminal ? "process" : "virtual"} terminal, live tail: ${live})`, async () => {
				const term = new VirtualTerminal(40, 12, { isProcessTerminal });
				const seedRows = await seedShellHistory(term);
				const tui = new TUI(term);
				tui.setClearOnShrink(false);
				const rows = Array.from({ length: 30 }, (_, index) => `transcript-${index}`);
				const transcript = new MutableLinesComponent(rows);
				const tool = new MutableLinesComponent([]) as MutableLinesComponent & { isTranscriptSettled(): boolean };
				let settled = true;
				tool.isTranscriptSettled = () => settled;
				const editor = new MutableLinesComponent(["status", "draft"]);
				tui.addChild(transcript);
				tui.addChild(tool);
				tui.addChild(editor);
				tui.setBottomPinnedComponent(editor);
				const paint = async () => {
					tui.requestRender();
					await term.waitForRender();
				};
				// Rows above the viewport are native scrollback; each may be admitted only once.
				const expectConsistent = (label: string) => {
					const buffer = term.getScrollBuffer().map(line => line.trimEnd());
					const viewport = term.getViewport().map(line => line.trimEnd());
					const history = buffer.slice(0, buffer.length - viewport.length);
					const committed = history.filter(line => /^(transcript|tool)-/.test(line));
					expect({ label, blanks: viewport.filter(line => line === "").length }).toEqual({ label, blanks: 0 });
					expect({ label, committed }).toEqual({ label, committed: [...new Set(committed)] });
					expect(history.filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
				};
				try {
					tui.start();
					await term.waitForRender();
					for (const height of [8, 5, 9]) {
						editor.setLines(["status", ...Array.from({ length: height }, (_, index) => `draft-${index}`)]);
						await paint();
						expectConsistent(`grown ${height}`);
						editor.setLines(["status", `typed-${height}`]);
						await paint();
						expectConsistent(`shrunk ${height}`);
						expect(term.getViewport().map(line => line.trimEnd())).toEqual([
							...rows.slice(-10),
							"status",
							`typed-${height}`,
						]);
					}
					if (live) {
						settled = false;
						for (const count of [2, 6, 9]) {
							tool.setLines(Array.from({ length: count }, (_, index) => `tool-${index}`));
							await paint();
							expectConsistent(`live ${count}`);
							if (count === 6) {
								editor.setLines(["status", "draft-1", "draft-2", "draft-3", "draft-4"]);
								await paint();
								expectConsistent("draft grown during tool execution");
								editor.setLines(["status", "draft"]);
								await paint();
								expectConsistent("draft cleared during tool execution");
							}
						}
						settled = true;
						await paint();
						expectConsistent("settled");
					}
					for (let count = 1; count <= 20; count++) {
						transcript.setLines(rows);
						tool.setLines([
							...(live ? Array.from({ length: 9 }, (_, index) => `tool-${index}`) : []),
							...Array.from({ length: count }, (_, index) => `transcript-new-${index}`),
						]);
						await paint();
						expectConsistent(`appended ${count}`);
					}
					const all = term.getScrollBuffer().map(line => line.trimEnd());
					expect(all.filter(line => line.startsWith("transcript-") || line.startsWith("tool-"))).toEqual([
						...rows,
						...(live ? Array.from({ length: 9 }, (_, index) => `tool-${index}`) : []),
						...Array.from({ length: 20 }, (_, index) => `transcript-new-${index}`),
					]);
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const concurrent of [0, 2]) {
		it(`tracks a shrinking header across draft refill and append (${concurrent} concurrent rows)`, async () => {
			const term = new VirtualTerminal(40, 12);
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const header = new MutableLinesComponent(["header"]);
			const rows = Array.from({ length: 30 }, (_, index) => `t-${index}`);
			const editor = new MutableLinesComponent(["status", "draft"]);
			const transcript = new MutableLinesComponent(rows);
			tui.addChild(header);
			tui.addChild(transcript);
			tui.addChild(editor);
			tui.setBottomPinnedComponent(editor);
			try {
				tui.start();
				await term.waitForRender();
				for (const [headers, drafts] of [
					[5, 1],
					[5, 8],
					[5, 1],
					[3, 1],
					[3, 8],
				] as const) {
					if (headers === 3) transcript.setLines([...rows, ...["t-30", "t-31"].slice(0, concurrent)]);
					header.setLines(Array.from({ length: headers }, (_, i) => `header-${i}`));
					editor.setLines(["status", ...Array.from({ length: drafts }, (_, i) => `draft-${i}`)]);
					tui.requestRender();
					await term.waitForRender();
				}
				const expected = [...rows, ...["t-30", "t-31"].slice(0, concurrent), "t-next"];
				transcript.setLines(expected);
				tui.requestRender();
				await term.waitForRender();
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("t-")),
				).toEqual(expected);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [before, after] of [
		[1, 9],
		[5, 3],
	] as const) {
		it(`preserves scrollback across a ${before} to ${after} row header resize and tool settlement`, async () => {
			const term = new VirtualTerminal(40, 12);
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const headers = (n: number) => Array.from({ length: n }, (_, i) => `header-${i}`);
			const header = new MutableLinesComponent(headers(before));
			const rows = Array.from({ length: 30 }, (_, i) => `t-${i}`);
			const editor = new MutableLinesComponent(["status", "draft"]);
			let settled = true;
			const tool = Object.assign(new MutableLinesComponent([]), { isTranscriptSettled: () => settled });
			tui.addChild(header);
			tui.addChild(new LinesComponent(rows));
			tui.addChild(tool);
			tui.addChild(editor);
			tui.setBottomPinnedComponent(editor);
			const paint = async () => {
				tui.requestRender();
				await term.waitForRender();
			};
			try {
				tui.start();
				await term.waitForRender();
				editor.setLines(["status", ...headers(9)]);
				await paint();
				editor.setLines(["status", "draft"]);
				await paint();
				if (before < after) {
					settled = false;
					tool.setLines(["live1", "live2"]);
					await paint();
				}
				header.setLines(headers(after));
				await paint();
				settled = false;
				tool.setLines(headers(9));
				await paint();
				settled = true;
				tool.setLines(headers(11));
				await paint();
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("t-")),
				).toEqual(rows);
			} finally {
				tui.stop();
			}
		});
	}

	// Six refilled rows plus the pending row put the viewport exactly at the committed frontier.
	for (const refilled of [0, 6]) {
		it(`does not recommit rows displaced by an expanding header (${refilled} rows refilled after the pinned suffix shrank)`, async () => {
			const term = new VirtualTerminal(40, 12);
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const rows = Array.from({ length: 30 }, (_, index) => `transcript-${index}`);
			const header = new MutableLinesComponent(["header"]);
			const transcript = new MutableLinesComponent(rows);
			const editor = new MutableLinesComponent(["status", "draft"]);
			tui.addChild(header);
			tui.addChild(transcript);
			tui.addChild(editor);
			tui.setBottomPinnedComponent(editor);
			const paint = async () => {
				tui.requestRender();
				await term.waitForRender();
			};
			try {
				tui.start();
				await term.waitForRender();
				editor.setLines(["status", ...Array.from({ length: 8 }, (_, index) => `draft-${index}`)]);
				await paint();
				editor.setLines(["status", "draft"]);
				await paint();
				const refilledRows = [
					...rows,
					...Array.from({ length: refilled }, (_, index) => `transcript-${30 + index}`),
				];
				transcript.setLines([...refilledRows, "pending"]);
				await paint();
				header.setLines(Array.from({ length: 15 }, (_, index) => `header-${index}`));
				transcript.setLines([...rows, ...Array.from({ length: 12 }, (_, index) => `transcript-${30 + index}`)]);
				await paint();
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-")),
				).toEqual(Array.from({ length: 42 }, (_, index) => `transcript-${index}`));
			} finally {
				tui.stop();
			}
		});
	}

	it("pads short content so the pinned component reaches the bottom row", async () => {
		const term = new VirtualTerminal(40, 8);
		const tui = new TUI(term);
		const header = new LinesComponent(["forge"]);
		const pinned = new LinesComponent(["status", "composer"]);

		tui.addChild(header);
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);

		try {
			tui.start();
			await term.waitForRender();

			const viewport = term.getViewport().map(line => line.trimEnd());
			expect(viewport[0]).toBe("forge");
			expect(viewport.slice(1, 6)).toEqual(["", "", "", "", ""]);
			expect(viewport[6]).toBe("status");
			expect(viewport[7]).toBe("composer");
		} finally {
			tui.stop();
		}
	});

	it("does not insert spacer rows when content already exceeds the viewport", async () => {
		const term = new VirtualTerminal(40, 4);
		const tui = new TUI(term);
		const header = new LinesComponent(["line-0", "line-1", "line-2"]);
		const pinned = new LinesComponent(["status", "composer"]);

		tui.addChild(header);
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);

		try {
			tui.start();
			await term.waitForRender();

			const viewport = term.getViewport().map(line => line.trimEnd());
			expect(viewport).toEqual(["line-1", "line-2", "status", "composer"]);
		} finally {
			tui.stop();
		}
	});

	for (const clearOnShrink of [undefined, false] as const) {
		for (const contraction of ["partial", "stranded"] as const) {
			for (const isProcessTerminal of [false, true]) {
				it(`preserves shell history on a ${contraction} contraction (${isProcessTerminal ? "process" : "virtual"} terminal, clearOnShrink: ${clearOnShrink ?? "unset"})`, async () => {
					const term = new VirtualTerminal(40, 6, { isProcessTerminal });
					const seedRows = await seedShellHistory(term);
					const tui = new TUI(term);
					if (clearOnShrink === false) tui.setClearOnShrink(false);
					const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
					const transcript = new MutableLinesComponent(["transcript-0"]);
					const working = new MutableLinesComponent(["working-0"]);
					const status = new LinesComponent(["status"]);
					tui.addChild(transcript);
					tui.addChild(working);
					tui.addChild(status);
					tui.setBottomPinnedComponent(status);

					try {
						tui.start();
						await term.waitForRender();
						transcript.setLines(rows);
						working.setLines(
							Array.from({ length: contraction === "partial" ? 3 : 12 }, (_, index) => `working-${index}`),
						);
						tui.requestRender();
						await term.waitForRender();
						const redrawsBefore = tui.fullRedraws;
						term.clearWriteLog();

						working.setLines([]);
						tui.requestRender();
						await term.waitForRender();

						expect(tui.fullRedraws).toBe(redrawsBefore);
						expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
						const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
						expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
						const transcriptRows = scrollBuffer.filter(line => line.startsWith("transcript-"));
						const viewport = term.getViewport().map(line => line.trimEnd());
						expect(viewport.at(-1)).toBe("status");
						if (contraction === "partial") {
							expect(transcriptRows).toEqual(rows);
							expect(viewport).toEqual(["transcript-12", "transcript-13", "", "", "", "status"]);
						} else {
							// The stranded contraction repaints the tail into the live viewport instead of
							// leaving it blank; those rows remain in the native scrollback too.
							expect(transcriptRows).toEqual([...rows, ...rows.slice(-5)]);
							expect(viewport).toEqual([
								"transcript-9",
								"transcript-10",
								"transcript-11",
								"transcript-12",
								"transcript-13",
								"status",
							]);
						}
					} finally {
						tui.stop();
					}
				});
			}
		}
	}

	it("preserves shell history on ordinary pinned height growth", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const seedRows = await seedShellHistory(term);
		const tui = new TUI(term);
		const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
		const status = new LinesComponent(["status"]);
		tui.addChild(new LinesComponent(rows));
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);

		try {
			tui.start();
			await term.waitForRender();
			const redrawsBefore = tui.fullRedraws;
			term.clearWriteLog();
			term.resize(40, 8);
			await term.waitForRender();
			expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
			expect(tui.fullRedraws).toBe(redrawsBefore);
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("shell-history-")),
			).toEqual(seedRows);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
		} finally {
			tui.stop();
		}
	});

	it("keeps shell history when an overlay blocks contraction compaction", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const seedRows = await seedShellHistory(term);
		const tui = new TUI(term);
		tui.setClearOnShrink(true);
		const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
		const transcript = new MutableLinesComponent(["transcript-0"]);
		const working = new MutableLinesComponent(["working-0"]);
		const status = new LinesComponent(["status"]);
		tui.addChild(transcript);
		tui.addChild(working);
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);
		const overlay = tui.showOverlay(new LinesComponent(["overlay"]), { anchor: "center" });

		try {
			tui.start();
			await term.waitForRender();
			transcript.setLines(rows);
			working.setLines(["working-0", "working-1", "working-2"]);
			tui.requestRender();
			await term.waitForRender();
			const redrawsBefore = tui.fullRedraws;
			term.clearWriteLog();

			working.setLines([]);
			tui.requestRender();
			await term.waitForRender();

			expect(tui.fullRedraws).toBe(redrawsBefore);
			expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
			const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
			expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
			expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(rows);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
		} finally {
			overlay.hide();
			tui.stop();
		}
	});

	it("does not clear scrollback on height growth after opt-out or re-opt-in without a new compact replay", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(true);
		const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
		const transcript = new MutableLinesComponent(["transcript-0"]);
		const working = new MutableLinesComponent(["working-0"]);
		const status = new LinesComponent(["status"]);
		tui.addChild(transcript);
		tui.addChild(working);
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);

		try {
			tui.start();
			await term.waitForRender();
			transcript.setLines(rows);
			working.setLines(["working-0", "working-1", "working-2"]);
			tui.requestRender();
			await term.waitForRender();
			working.setLines([]);
			tui.requestRender();
			await term.waitForRender();
			expect(term.getViewport().map(line => line.trimEnd())).toEqual([
				"transcript-9",
				"transcript-10",
				"transcript-11",
				"transcript-12",
				"transcript-13",
				"status",
			]);

			tui.setClearOnShrink(false);
			const redrawsBefore = tui.fullRedraws;
			term.clearWriteLog();
			term.resize(40, 8);
			await term.waitForRender();
			expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
			expect(tui.fullRedraws).toBe(redrawsBefore);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");

			tui.setClearOnShrink(true);
			const redrawsBeforeReenable = tui.fullRedraws;
			term.clearWriteLog();
			term.resize(40, 10);
			await term.waitForRender();
			expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
			expect(tui.fullRedraws).toBe(redrawsBeforeReenable);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
		} finally {
			tui.stop();
		}
	});

	it("preserves shell history when clearOnShrink is enabled without a new compact replay", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const seedRows = await seedShellHistory(term);
		const tui = new TUI(term);
		const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
		const transcript = new MutableLinesComponent(["transcript-0"]);
		const working = new MutableLinesComponent(["working-0"]);
		const status = new LinesComponent(["status"]);
		tui.addChild(transcript);
		tui.addChild(working);
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);

		try {
			tui.start();
			await term.waitForRender();
			transcript.setLines(rows);
			working.setLines(["working-0", "working-1", "working-2"]);
			tui.requestRender();
			await term.waitForRender();
			working.setLines([]);
			tui.requestRender();
			await term.waitForRender();
			tui.setClearOnShrink(true);
			const redrawsBefore = tui.fullRedraws;
			term.clearWriteLog();
			term.resize(40, 8);
			await term.waitForRender();
			expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
			expect(tui.fullRedraws).toBe(redrawsBefore);
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("shell-history-")),
			).toEqual(seedRows);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
		} finally {
			tui.stop();
		}
	});

	for (const isProcessTerminal of [false, true]) {
		it(`clearOnShrink compaction replaces native scrollback including pre-TUI shell history (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const seedRows = await seedShellHistory(term);
			const tui = new TUI(term);
			tui.setClearOnShrink(true);
			const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
			const transcript = new MutableLinesComponent(["transcript-0"]);
			const working = new MutableLinesComponent(["working-0"]);
			const status = new LinesComponent(["status"]);
			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();
				transcript.setLines(rows);
				working.setLines(["working-0", "working-1", "working-2"]);
				tui.requestRender();
				await term.waitForRender();
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("shell-history-")),
				).toEqual(seedRows);
				term.clearWriteLog();
				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				expect(term.getWriteLog().join("")).toContain("\u001b[3J");
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-9",
					"transcript-10",
					"transcript-11",
					"transcript-12",
					"transcript-13",
					"status",
				]);
				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual([]);
				expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(rows);
				expect(scrollBuffer.some(line => line.startsWith("working-"))).toBe(false);
			} finally {
				tui.stop();
			}
		});
	}

	for (const clearOnShrink of [false, true]) {
		for (const pullsHistory of [false, true]) {
			it(`keeps shell output across restart and height growth (clearOnShrink: ${clearOnShrink}, pulls history: ${pullsHistory})`, async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
				const tui = new TUI(term);
				tui.setClearOnShrink(clearOnShrink);
				const rows = Array.from({ length: 14 }, (_, index) => `transcript-${index}`);
				const transcript = new MutableLinesComponent(rows);
				const working = new MutableLinesComponent(["working-0", "working-1"]);
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();

					tui.suspend();
					const shellRows = Array.from({ length: 10 }, (_, index) => `shell-output-${index}`);
					term.write(`${shellRows.join("\r\n")}\r\n`);
					await term.flush();
					tui.start();
					await term.waitForRender();
					const shellBefore = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("shell-output-"));
					expect(shellBefore.length).toBeGreaterThan(0);

					if (!pullsHistory) {
						term.write("\u001b[H");
						await term.flush();
					}
					const transcriptBefore = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-"));
					const redrawsBefore = tui.fullRedraws;
					term.clearWriteLog();
					term.resize(40, 8);
					if (!pullsHistory) term.write("\u001b[6;1H");
					await term.waitForRender();

					expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
					expect(tui.fullRedraws).toBe(redrawsBefore);
					const transcriptAfter = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-"));
					if (clearOnShrink) {
						for (const row of rows) expect(transcriptAfter).toContain(row);
					} else {
						expect(transcriptAfter).toEqual(transcriptBefore);
					}
					const shellAfter = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("shell-output-"));
					expect(new Set(shellAfter).size).toBe(shellAfter.length);
					expect(shellAfter.every(row => shellBefore.includes(row))).toBe(true);
					if (!pullsHistory) expect(shellAfter).toEqual(shellBefore);
					expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const isProcessTerminal of [false, true]) {
		it(`does not backfill offscreen manual output on follow-live with clearOnShrink enabled (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			tui.setClearOnShrink(true);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0", "working-1", "working-2"]);
			const status = new LinesComponent(["status"]);
			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();
				transcript.setLines(Array.from({ length: 14 }, (_, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();
				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();
				expect(tui.scrollViewportPages(-1)).toBe(true);
				await term.flush();

				working.setLines(Array.from({ length: 8 }, (_, index) => `manual-${index}`));
				tui.requestRender();
				await term.waitForRender();
				expect(tui.followLiveViewport()).toBe(true);
				await term.flush();
				const followedViewport = term.getViewport().map(line => line.trimEnd());
				expect(followedViewport).toEqual(["manual-3", "manual-4", "manual-5", "manual-6", "manual-7", "status"]);
				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(scrollBuffer.filter(line => line.startsWith("manual-"))).toEqual([
					"manual-3",
					"manual-4",
					"manual-5",
					"manual-6",
					"manual-7",
				]);
				expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 9 }, (_, index) => `transcript-${index}`),
				);

				if (isProcessTerminal) {
					const redrawsBefore = tui.fullRedraws;
					term.clearWriteLog();
					term.resize(40, 8);
					await term.waitForRender();
					expect(term.getWriteLog().join("")).not.toContain("\u001b[3J");
					expect(tui.fullRedraws).toBe(redrawsBefore);
				}
			} finally {
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps contracted output below committed scrollback (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working"]);
			const status = new LinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();

				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 14 }, (_value, index) => `transcript-${index}`),
				);
				const contractedViewport = term.getViewport().map(line => line.trimEnd());
				expect(contractedViewport.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 4 }, (_value, index) => `transcript-${index + 10}`),
				);
				expect(contractedViewport.slice(-2)).toEqual(["", "status"]);

				term.resize(40, 8);
				await term.waitForRender();

				const resizedScrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(resizedScrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 14 }, (_value, index) => `transcript-${index}`),
				);
				const resizedViewport = term.getViewport().map(line => line.trimEnd());
				if (isProcessTerminal) {
					expect(resizedViewport.filter(line => line.startsWith("transcript-"))).toEqual(
						Array.from({ length: 4 }, (_value, index) => `transcript-${index + 10}`),
					);
				} else {
					expect(resizedViewport.filter(line => line.startsWith("transcript-"))).toEqual(
						Array.from({ length: 7 }, (_value, index) => `transcript-${index + 7}`),
					);
				}
				expect(resizedViewport.at(-1)).toBe("status");

				transcript.setLines(Array.from({ length: 15 }, (_value, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();

				const grownScrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(grownScrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 15 }, (_value, index) => `transcript-${index}`),
				);
				const grownViewport = term.getViewport().map(line => line.trimEnd());
				expect(grownViewport).toContain("transcript-14");
				expect(grownViewport.at(-1)).toBe("status");
			} finally {
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`replays contracted output without spacer rows when clearOnShrink is enabled (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			tui.setClearOnShrink(true);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0", "working-1", "working-2"]);
			const status = new LinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();

				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-9",
					"transcript-10",
					"transcript-11",
					"transcript-12",
					"transcript-13",
					"status",
				]);
				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual(
					Array.from({ length: 14 }, (_value, index) => `transcript-${index}`),
				);
				expect(scrollBuffer.some(line => line.startsWith("working-"))).toBe(false);
			} finally {
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`compacts a fully stranded contraction without clearing scrollback when clearOnShrink is off (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const seedRows = await seedShellHistory(term);
			const tui = new TUI(term);
			const nativeHistory = (): string[] =>
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.map(line => line.trimEnd());
			const nativeTranscriptRows = (): string[] => nativeHistory().filter(line => line.startsWith("transcript-"));
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0"]);
			const status = new LinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
				working.setLines(Array.from({ length: 12 }, (_value, index) => `working-${index}`));
				tui.requestRender();
				await term.waitForRender();
				expect(term.getViewport().every(line => !line.startsWith("transcript-"))).toBe(true);
				const redrawsBefore = tui.fullRedraws;
				term.clearWriteLog();

				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				expect(tui.fullRedraws).toBe(redrawsBefore);
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-9",
					"transcript-10",
					"transcript-11",
					"transcript-12",
					"transcript-13",
					"status",
				]);
				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				const rows = Array.from({ length: 14 }, (_value, index) => `transcript-${index}`);
				expect(scrollBuffer.filter(line => line.startsWith("transcript-"))).toEqual([...rows, ...rows.slice(-5)]);
				expect(nativeTranscriptRows()).toEqual(rows);
				expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);

				transcript.setLines([...rows, "transcript-14"]);
				tui.requestRender();
				await term.waitForRender();
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-10",
					"transcript-11",
					"transcript-12",
					"transcript-13",
					"transcript-14",
					"status",
				]);
				expect(nativeTranscriptRows()).toEqual(rows);

				const displacedRows = Array.from({ length: 19 }, (_value, index) => `transcript-${index}`);
				transcript.setLines(displacedRows);
				tui.requestRender();
				await term.waitForRender();
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-14",
					"transcript-15",
					"transcript-16",
					"transcript-17",
					"transcript-18",
					"status",
				]);
				expect(nativeTranscriptRows()).toEqual(rows);
				expect(term.getScrollBuffer().filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");

				transcript.setLines([...displacedRows, "transcript-19"]);
				tui.requestRender();
				await term.waitForRender();
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-15",
					"transcript-16",
					"transcript-17",
					"transcript-18",
					"transcript-19",
					"status",
				]);
				expect(nativeTranscriptRows()).toEqual([...rows, "transcript-14"]);
				expect(term.getScrollBuffer().filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
			} finally {
				tui.stop();
			}
		});

		const checkMixedStrandedContraction = async (anchored: boolean) => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const seedRows = await seedShellHistory(term);
			const tui = new TUI(term);
			const nativeTranscriptRows = (): string[] =>
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("transcript-"));
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0"]);
			const status = new LinesComponent(["status"]);

			const updateSource = (revision: bigint) => {
				if (anchored) tui.setViewportOutputSource({ identity: "session:mixed-stranded-contraction", revision });
			};
			if (anchored) {
				const chatContainer = new Container();
				chatContainer.addChild(transcript);
				tui.addChild(chatContainer);
				tui.setViewportAnchorComponent(chatContainer);
			} else {
				tui.addChild(transcript);
			}
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);
			updateSource(0n);

			try {
				tui.start();
				await term.waitForRender();

				const initialRows = Array.from({ length: 14 }, (_value, index) => `transcript-${index}`);
				transcript.setLines(initialRows);
				updateSource(1n);
				working.setLines(Array.from({ length: 12 }, (_value, index) => `working-${index}`));
				tui.requestRender();
				await term.waitForRender();
				expect(nativeTranscriptRows()).toEqual(initialRows);

				const redrawsBefore = tui.fullRedraws;
				term.clearWriteLog();
				const insertedRows = Array.from({ length: 21 }, (_value, index) => `transcript-${index}`);
				transcript.setLines(insertedRows);
				updateSource(2n);
				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();
				expect(tui.fullRedraws).toBe(redrawsBefore);
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-16",
					"transcript-17",
					"transcript-18",
					"transcript-19",
					"transcript-20",
					"status",
				]);
				expect(nativeTranscriptRows()).toEqual(initialRows);

				transcript.setLines(Array.from({ length: 27 }, (_value, index) => `transcript-${index}`));
				updateSource(3n);
				tui.requestRender();
				await term.waitForRender();
				expect(term.getViewport().map(line => line.trimEnd())).toEqual([
					"transcript-22",
					"transcript-23",
					"transcript-24",
					"transcript-25",
					"transcript-26",
					"status",
				]);
				expect(nativeTranscriptRows()).toEqual(
					Array.from({ length: 22 }, (_value, index) => `transcript-${index}`),
				);
				expect(term.getScrollBuffer().filter(line => line.startsWith("shell-history-"))).toEqual(seedRows);
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
			} finally {
				tui.stop();
			}
		};
		for (const anchored of [false, true]) {
			const layout = anchored ? "anchored chat" : "unanchored";
			it(`admits transcript rows inserted during a mixed stranded contraction (${isProcessTerminal ? "process" : "virtual"} terminal, ${layout})`, () =>
				checkMixedStrandedContraction(anchored));
		}

		it(`routes a restart append suffix through the stranded resume frontier (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0"]);
			const status = new MutableLinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
				working.setLines(Array.from({ length: 12 }, (_value, index) => `working-${index}`));
				tui.requestRender();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 21 }, (_value, index) => `transcript-${index}`));
				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				tui.suspend();
				status.setLines(["status", "extra-0", "extra-1", "extra-2"]);
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 22 }, (_value, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();

				const nativeTranscriptRows = term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("transcript-"));
				for (const row of ["transcript-17", "transcript-18", "transcript-19"]) {
					expect(nativeTranscriptRows.filter(line => line === row)).toHaveLength(1);
				}
			} finally {
				tui.stop();
			}
		});

		it(`keeps a historical output collapse from re-emitting its committed suffix (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const status = new LinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				const initialRows = Array.from({ length: 40 }, (_value, index) => `transcript-${index}`);
				transcript.setLines(initialRows);
				tui.requestRender();
				await term.waitForRender();
				const committedRows = initialRows.slice(0, 35);
				expect(
					term
						.getScrollBuffer()
						.slice(0, -term.rows)
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-")),
				).toEqual(committedRows);

				const redrawsBefore = tui.fullRedraws;
				const collapsedRows = [...initialRows.slice(0, 5), ...initialRows.slice(15)];
				transcript.setLines(collapsedRows);
				tui.requestRender();
				await term.waitForRender();
				expect(tui.fullRedraws).toBe(redrawsBefore);

				for (let count = 1; count <= 10; count += 1) {
					transcript.setLines([
						...collapsedRows,
						...Array.from({ length: count }, (_value, index) => `new-${index}`),
					]);
					tui.requestRender();
					await term.waitForRender();
				}

				const nativeRows = term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("transcript-") || line.startsWith("new-"));
				expect(new Set(nativeRows).size).toBe(nativeRows.length);
				expect(nativeRows).toEqual([
					...committedRows,
					...Array.from({ length: 5 }, (_value, index) => `new-${index}`),
				]);
			} finally {
				tui.stop();
			}
		});

		it(`keeps frontier spacer rows when transcript rows stay visible after a contraction (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal });
			const tui = new TUI(term);
			const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
			const working = new MutableLinesComponent(["working-0", "working-1", "working-2"]);
			const status = new LinesComponent(["status"]);

			tui.addChild(transcript);
			tui.addChild(working);
			tui.addChild(status);
			tui.setBottomPinnedComponent(status);

			try {
				tui.start();
				await term.waitForRender();

				transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
				tui.requestRender();
				await term.waitForRender();
				const redrawsBeforeContraction = tui.fullRedraws;

				working.setLines([]);
				tui.requestRender();
				await term.waitForRender();

				expect(tui.fullRedraws).toBe(redrawsBeforeContraction);
				const viewport = term.getViewport().map(line => line.trimEnd());
				expect(viewport[0]).toBe("transcript-12");
				expect(viewport[1]).toBe("transcript-13");
				expect(viewport.at(-1)).toBe("status");
			} finally {
				tui.stop();
			}
		});

		for (const pinnedRows of [6, 8]) {
			it(`keeps the frontier when a ${pinnedRows}-row pinned suffix fills the viewport after a contraction (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
				const working = new MutableLinesComponent(["working-0"]);
				const status = new LinesComponent(Array.from({ length: pinnedRows }, (_value, index) => `status-${index}`));

				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();

					transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
					working.setLines(Array.from({ length: 12 }, (_value, index) => `working-${index}`));
					tui.requestRender();
					await term.waitForRender();
					const viewportBeforeContraction = term.getViewport().map(line => line.trimEnd());
					const redrawsBeforeContraction = tui.fullRedraws;
					term.clearWriteLog();

					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();

					expect(term.getViewport().map(line => line.trimEnd())).toEqual(viewportBeforeContraction);
					if (isProcessTerminal) {
						// Retained-scrollback hosts keep the committed frontier: no replay, no history erase.
						expect(tui.fullRedraws).toBe(redrawsBeforeContraction);
						expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
						expect(term.getScrollBuffer().some(line => line.startsWith("working-0"))).toBe(true);
					}
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const isProcessTerminal of [false, true]) {
		describe(`frontier preservation with ${isProcessTerminal ? "process" : "virtual"} terminal`, () => {
			it("preserves the committed frontier when following live after manual-history output", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
				const working = new MutableLinesComponent(Array.from({ length: 3 }, (_value, index) => `working-${index}`));
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
					tui.requestRender();
					await term.waitForRender();

					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();
					const committedRows = Array.from({ length: 14 }, (_value, index) => `transcript-${index}`);
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(committedRows);

					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					working.setLines(["later-0"]);
					tui.requestRender();
					await term.waitForRender();

					expect(tui.followLiveViewport()).toBe(true);
					await term.flush();
					const followedViewport = term.getViewport().map(line => line.trimEnd());
					if (isProcessTerminal) {
						expect(followedViewport).toEqual(["transcript-12", "transcript-13", "later-0", "", "", "status"]);
					} else {
						expect(followedViewport.at(-1)).toBe("status");
						expect(followedViewport.filter(line => line === "later-0")).toHaveLength(1);
					}

					working.setLines(["later-0", "later-1"]);
					tui.requestRender();
					await term.waitForRender();
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(committedRows);
					const appendedViewport = term.getViewport().map(line => line.trimEnd());
					if (isProcessTerminal) {
						expect(appendedViewport).toEqual([
							"transcript-12",
							"transcript-13",
							"later-0",
							"later-1",
							"",
							"status",
						]);
					} else {
						expect(appendedViewport.at(-1)).toBe("status");
						expect(appendedViewport.filter(line => line === "later-0")).toHaveLength(1);
						expect(appendedViewport.filter(line => line === "later-1")).toHaveLength(1);
					}
				} finally {
					tui.stop();
				}
			});

			it("retains the manual resume frontier across temporary suspend and start", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
				const working = new MutableLinesComponent(Array.from({ length: 3 }, (_value, index) => `working-${index}`));
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
					tui.requestRender();
					await term.waitForRender();
					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();
					const committedRows = Array.from({ length: 14 }, (_value, index) => `transcript-${index}`);
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(committedRows);

					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					working.setLines(["later-0"]);
					tui.requestRender();
					await term.waitForRender();
					const manualRowsBeforeStop = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-"));
					const manualViewportBeforeStop = term.getViewport().map(line => line.trimEnd());
					tui.suspend();
					await term.flush();
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(manualRowsBeforeStop);
					expect(term.getViewport().at(-1)?.trimEnd()).toBe("");
					working.setLines(["later-0", "later-1"]);
					tui.start();
					await term.waitForRender();
					expect(term.getViewport().map(line => line.trimEnd())).toEqual(manualViewportBeforeStop);

					expect(tui.followLiveViewport()).toBe(true);
					await term.flush();
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(committedRows);
					const followedViewport = term.getViewport().map(line => line.trimEnd());
					if (isProcessTerminal) {
						expect(followedViewport).toEqual([
							"transcript-12",
							"transcript-13",
							"later-0",
							"later-1",
							"",
							"status",
						]);
					} else {
						expect(followedViewport.at(-1)).toBe("status");
						expect(followedViewport.filter(line => line === "later-0")).toHaveLength(1);
						expect(followedViewport.filter(line => line === "later-1")).toHaveLength(1);
					}

					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(line => line.startsWith("transcript-")),
					).toEqual(committedRows);
					expect(term.getViewport().at(-1)?.trimEnd()).toBe("status");
				} finally {
					tui.stop();
				}
			});

			it.each([
				0, 1,
			])("admits anchored transcript rows once after working rows collapse into leading padding (%i inserted)", async inserted => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const rows = Array.from({ length: 9 + inserted }, (_, index) => `transcript-${index}`);
				const transcript = new MutableLinesComponent(rows.slice(0, 3));
				const chatContainer = new Container();
				chatContainer.addChild(transcript);
				const working = new MutableLinesComponent(
					Array.from({ length: inserted ? 12 : 5 }, (_, index) => `working-${index}`),
				);
				const status = new LinesComponent(["status"]);
				tui.addChild(chatContainer);
				tui.addChild(working);
				tui.addChild(status);
				tui.setViewportAnchorComponent(chatContainer);
				tui.setBottomPinnedComponent(status);
				const identity = "session:anchored-padding-growth";
				tui.setViewportOutputSource({ identity, revision: 0n });
				const nativeRows = () =>
					term
						.getScrollBuffer()
						.slice(0, -term.rows)
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-"));

				try {
					tui.start();
					await term.waitForRender();
					expect(nativeRows()).toEqual(rows.slice(0, 3));

					working.setLines([]);
					if (inserted) {
						transcript.setLines(rows.slice(0, 4));
						tui.setViewportOutputSource({ identity, revision: 1n });
					}
					tui.requestRender();
					await term.waitForRender();
					expect(term.getViewport().map(line => line.trimEnd())).toEqual([
						...Array<string>(2 - inserted).fill(""),
						...rows.slice(0, 3 + inserted),
						"status",
					]);

					transcript.setLines(rows);
					tui.setViewportOutputSource({ identity, revision: 2n });
					tui.requestRender();
					await term.waitForRender();
					expect(nativeRows()).toEqual(rows.slice(0, 4 + inserted));
					expect(term.getViewport().map(line => line.trimEnd())).toEqual([...rows.slice(4 + inserted), "status"]);
				} finally {
					tui.stop();
				}
			});

			it("recomputes frontier spacer geometry after layout growth", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term, undefined, { widthSettleMs: 0 });
				const transcript = new Container();
				transcript.replaceChildren(
					Array.from({ length: 3 }, (_value, index) => new MutableLinesComponent([`transcript-${index}`])),
				);
				const working = new MutableLinesComponent(Array.from({ length: 5 }, (_value, index) => `working-${index}`));
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setViewportAnchorComponent(transcript);
				tui.setBottomPinnedComponent(status);
				tui.setViewportOutputSource({ identity: "session:frontier-spacer-layout", revision: 0n });

				try {
					tui.start();
					await term.waitForRender();
					transcript.replaceChildren(
						Array.from({ length: 14 }, (_value, index) => new MutableLinesComponent([`transcript-${index}`])),
					);
					tui.setViewportOutputSource({ identity: "session:frontier-spacer-layout", revision: 1n });
					tui.requestRender();
					await term.waitForRender();

					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();
					working.setLines(Array.from({ length: 5 }, (_value, index) => `working-${index}`));
					tui.requestLayoutRender("frontier-spacer-layout-growth");
					await term.waitForRender();

					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					const viewport = term.getViewport().map(line => line.trimEnd());
					expect(viewport.at(-1)).toBe("status");
					expect(viewport.some(line => line.startsWith("transcript-"))).toBe(true);
				} finally {
					tui.stop();
				}
			});

			it("shows a short replacement transcript instead of the old session frontier", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(Array.from({ length: 18 }, (_value, index) => `old-${index}`));
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					tui.resetViewportAnchorIntent();
					transcript.setLines(["replacement-0", "replacement-1"]);
					tui.requestRender();
					await term.waitForRender();

					const viewport = term.getViewport().map(line => line.trimEnd());
					expect(viewport).toContain("replacement-0");
					expect(viewport).toContain("replacement-1");
					expect(viewport.some(line => line.startsWith("old-"))).toBe(false);
					expect(viewport.at(-1)).toBe("status");
				} finally {
					tui.stop();
				}
			});

			it("shows a rebuilt summary instead of preserving a stale live frontier", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(
					Array.from({ length: 18 }, (_value, index) => `history-${index}`),
				);
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					tui.prepareViewportAnchorForTranscriptRebuild();
					transcript.setLines(["summary-0", "summary-1", "summary-2"]);
					tui.requestRender();
					await term.waitForRender();

					const viewport = term.getViewport().map(line => line.trimEnd());
					expect(viewport).toContain("summary-0");
					expect(viewport).toContain("summary-2");
					expect(viewport.at(-1)).toBe("status");
				} finally {
					tui.stop();
				}
			});

			it("preserves the live frontier during a same-width forced redraw", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(["transcript-0", "transcript-1", "transcript-2"]);
				const working = new MutableLinesComponent(["working"]);
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					transcript.setLines(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
					tui.requestRender();
					await term.waitForRender();
					working.setLines([]);
					tui.requestRender(true, "test.forced-contraction");
					await term.waitForRender();

					const scrollRows = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(line => line.startsWith("transcript-"));
					expect(scrollRows).toEqual(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`));
					const viewport = term.getViewport().map(line => line.trimEnd());
					if (isProcessTerminal) {
						expect(viewport.filter(line => line.startsWith("transcript-"))).toEqual(
							Array.from({ length: 4 }, (_value, index) => `transcript-${index + 10}`),
						);
					}
					expect(viewport.at(-1)).toBe("status");
				} finally {
					tui.stop();
				}
			});

			it("keeps manual transcript capacity separate from frontier spacers", async () => {
				const term = new VirtualTerminal(40, 6, { isProcessTerminal });
				const tui = new TUI(term);
				const transcript = new MutableLinesComponent(
					Array.from({ length: 6 }, (_value, index) => `transcript-${index}`),
				);
				const working = new MutableLinesComponent(
					Array.from({ length: 20 }, (_value, index) => `working-${index}`),
				);
				const status = new LinesComponent(["status"]);
				tui.addChild(transcript);
				tui.addChild(working);
				tui.addChild(status);
				tui.setBottomPinnedComponent(status);

				try {
					tui.start();
					await term.waitForRender();
					working.setLines([]);
					tui.requestRender();
					await term.waitForRender();

					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					const viewport = term.getViewport().map(line => line.trimEnd());
					expect(viewport.filter(line => line.startsWith("transcript-"))).not.toHaveLength(0);
					expect(viewport.at(-1)).toBe("status");
				} finally {
					tui.stop();
				}
			});
		});
	}

	it("keeps a bottom-cursor 24->18 height shrink from duplicating rows across partial and settled updates", async () => {
		const term = new VirtualTerminal(40, 24, { isProcessTerminal: true });
		const tui = new TUI(term);
		const conversation = Array.from({ length: 100 }, (_, index) => `conversation-${index}`);
		const settledRows = ["result-0", "result-1", "result-2", "result-3"];
		let phase: "idle" | "running" | "settled" = "idle";
		let partialVersion = 0;
		const running: Component = {
			render: () =>
				phase === "settled"
					? settledRows
					: phase === "running"
						? Array.from({ length: 6 }, (_, index) => `partial-${partialVersion}-${index}`)
						: [],
			renderTranscriptStatus: () => `running-${partialVersion}`,
			isTranscriptSettled: () => phase !== "running",
			invalidate() {},
		};
		const status = new LinesComponent([`${CURSOR_MARKER}status`]);
		tui.addChild(new LinesComponent(conversation));
		tui.addChild(running);
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);
		const nativeAndScreenRows = () =>
			[...term.getScrollBuffer().slice(0, -term.rows), ...term.getViewport()].map(line => line.trimEnd());

		try {
			tui.start();
			await term.waitForRender();

			phase = "running";
			tui.requestRender();
			await term.waitForRender();

			term.resize(40, 18);
			await term.waitForRender();

			partialVersion = 1;
			tui.requestRender();
			await term.waitForRender();
			expect(nativeAndScreenRows()).toEqual([...conversation, "running-1", "status"]);

			phase = "settled";
			tui.requestRender();
			await term.waitForRender();
			expect(nativeAndScreenRows()).toEqual([...conversation, ...settledRows, "status"]);
		} finally {
			tui.stop();
		}
	});

	for (const isProcessTerminal of [false, true]) {
		it(`keeps committed history unique when a live preview settles shorter and rows append (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const term = new VirtualTerminal(60, 8, { isProcessTerminal });
			const tui = new TUI(term);
			const history = Array.from({ length: 10 }, (_, index) => `history-${index}`);
			let settled = false;
			let runningRows = 8;
			const appended: string[] = [];
			const live: Component = {
				render: () =>
					settled
						? ["result-0", ...appended]
						: Array.from({ length: runningRows }, (_, index) => `running-${index}`),
				renderTranscriptStatus: () =>
					Array.from({ length: Math.min(6, runningRows) }, (_, index) => `compact-${index}`),
				isTranscriptSettled: () => settled,
				invalidate() {},
			};
			const footer = new LinesComponent(["editor", "footer"]);
			tui.addChild(new LinesComponent(history));
			tui.addChild(live);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const nativeAndScreenRows = () =>
				[...term.getScrollBuffer().slice(0, -term.rows), ...term.getViewport()].map(line => line.trimEnd());
			try {
				tui.start();
				await term.waitForRender();
				expect(nativeAndScreenRows().filter(line => line.startsWith("history-"))).toEqual(history);

				runningRows = 1;
				tui.requestRender();
				await term.waitForRender();
				expect(nativeAndScreenRows().filter(line => line.startsWith("history-"))).toEqual(history);
				expect(term.getViewport().map(line => line.trimEnd())).toContain("running-0");
				runningRows = 8;
				tui.requestRender();
				await term.waitForRender();

				settled = true;
				tui.requestRender();
				await term.waitForRender();
				expect(nativeAndScreenRows().filter(line => line.startsWith("result-"))).toEqual(["result-0"]);

				for (let index = 1; index <= 3; index++) {
					appended.push(`result-${index}`);
					tui.requestRender();
					await term.waitForRender();
				}
				const rows = nativeAndScreenRows();
				expect(rows.filter(line => line.startsWith("history-"))).toEqual(history);
				expect(rows.filter(line => line.startsWith("result-"))).toEqual([
					"result-0",
					"result-1",
					"result-2",
					"result-3",
				]);
				expect(rows.slice(-2)).toEqual(["editor", "footer"]);
			} finally {
				tui.stop();
			}
		});
	}

	it("leaves a blank handoff row after manual history on permanent stop", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.addChild(new MutableLinesComponent(Array.from({ length: 14 }, (_value, index) => `transcript-${index}`)));
		const status = new LinesComponent(["status"]);
		tui.addChild(status);
		tui.setBottomPinnedComponent(status);

		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			const transcriptRowsBeforeStop = term
				.getScrollBuffer()
				.map(line => line.trimEnd())
				.filter(line => line.startsWith("transcript-"));
			tui.stop();
			await term.flush();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(line => line.startsWith("transcript-")),
			).toEqual(transcriptRowsBeforeStop);
			expect(term.getViewport().at(-1)?.trimEnd()).toBe("");
		} finally {
			tui.stop();
		}
	});

	describe("with the GJC psmux launch marker", () => {
		let origTmux: string | undefined;
		let origTmuxPane: string | undefined;
		let origLaunched: string | undefined;

		beforeEach(() => {
			origTmux = process.env.TMUX;
			origTmuxPane = process.env.TMUX_PANE;
			origLaunched = process.env.GJC_TMUX_LAUNCHED;
			delete process.env.TMUX;
			delete process.env.TMUX_PANE;
			process.env.GJC_TMUX_LAUNCHED = "1";
		});

		afterEach(() => {
			if (origTmux === undefined) delete process.env.TMUX;
			else process.env.TMUX = origTmux;
			if (origTmuxPane === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = origTmuxPane;
			if (origLaunched === undefined) delete process.env.GJC_TMUX_LAUNCHED;
			else process.env.GJC_TMUX_LAUNCHED = origLaunched;
		});

		it("keeps live rows when an adjacent unsettled preview has no compact rows", async () => {
			const term = new VirtualTerminal(40, 8, { isProcessTerminal: false });
			const tui = new TUI(term);
			const history = Array.from({ length: 20 }, (_, index) => `history-${index}`);
			const compacted: Component = {
				render: () => ["full-first"],
				renderTranscriptStatus: () => ["compact-first"],
				isTranscriptSettled: () => false,
				invalidate() {},
			};
			const unbacked: Component = {
				render: () => ["live-second-1", "live-second-2"],
				isTranscriptSettled: () => false,
				invalidate() {},
			};
			const footer = new LinesComponent(["status"]);
			tui.addChild(new LinesComponent(history));
			tui.addChild(compacted);
			tui.addChild(unbacked);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);

			try {
				tui.start();
				await term.waitForRender();
				tui.requestRender();
				await term.waitForRender();

				const viewport = term.getViewport().map(line => line.trimEnd());
				expect(viewport).toContain("full-first");
				expect(viewport).toContain("live-second-1");
				expect(viewport).toContain("live-second-2");
				expect(viewport.join("\n")).not.toContain("compact-first");
			} finally {
				tui.stop();
			}
		});

		it("caps combined live previews to the unpinned viewport before first render", async () => {
			const term = new VirtualTerminal(80, 8, { isProcessTerminal: false });
			const tui = new TUI(term);
			const live = (label: string): Component => {
				const rows = Array.from({ length: 5 }, (_, index) => `full-${label}-${index + 1}`);
				const compact = Array.from({ length: 5 }, (_, index) => `preview-${label}-${index + 1}`);
				return {
					render: () => rows,
					renderTranscriptStatus: () => compact,
					isTranscriptSettled: () => false,
					invalidate() {},
				};
			};
			const footer = new LinesComponent(["editor", "footer"]);
			tui.addChild(live("a"));
			tui.addChild(live("b"));
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);

			try {
				tui.start();
				await term.waitForRender();
				const committed = term.getScrollBuffer().slice(0, -8);
				expect(committed).toEqual([]);
				const viewport = term.getViewport().map(line => line.trimEnd());
				expect(viewport).toHaveLength(8);
				expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
				expect(viewport.join("\n")).toContain("preview-b-5");
			} finally {
				tui.stop();
			}
		});

		it("compacts a neighboring preview when an unsettled component has no status hook", async () => {
			const term = new VirtualTerminal(60, 8, { isProcessTerminal: false });
			const tui = new TUI(term);
			const history = Array.from({ length: 10 }, (_, index) => `history-${index}`);
			const live: Component = {
				render: () => ["live-unbacked"],
				isTranscriptSettled: () => false,
				invalidate() {},
			};
			const compacted: Component = {
				render: () => Array.from({ length: 8 }, (_, index) => `full-preview-${index}`),
				renderTranscriptStatus: () => ["compact-preview"],
				isTranscriptSettled: () => false,
				invalidate() {},
			};
			const footer = new LinesComponent(["editor", "footer"]);
			tui.addChild(new LinesComponent(history));
			tui.addChild(live);
			tui.addChild(compacted);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);

			try {
				tui.start();
				await term.waitForRender();
				const scrollBuffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(scrollBuffer.slice(0, -8)).toEqual(history.slice(0, 6));
				const viewportText = term.getViewport().join("\n");
				expect(viewportText).toContain("live-unbacked");
				expect(viewportText).toContain("compact-preview");
				expect(viewportText).not.toContain("full-preview");
			} finally {
				tui.stop();
			}
		});

		it("keeps the pinned group on the last row after a viewport resize", async () => {
			const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
			const tui = new TUI(term);
			const header = new LinesComponent(["forge"]);
			const pinned = new LinesComponent(["status", "composer"]);

			tui.addChild(header);
			tui.addChild(pinned);
			tui.setBottomPinnedComponent(pinned);

			try {
				tui.start();
				await term.waitForRender();

				term.clearWriteLog();
				term.resize(40, 9);
				await term.waitForRender();

				const viewport = term.getViewport().map(line => line.trimEnd());
				expect(viewport[0]).toBe("forge");
				expect(viewport.slice(1, 7)).toEqual(["", "", "", "", "", ""]);
				expect(viewport[7]).toBe("status");
				expect(viewport[8]).toBe("composer");
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
			} finally {
				tui.stop();
			}
		});
	});
});
