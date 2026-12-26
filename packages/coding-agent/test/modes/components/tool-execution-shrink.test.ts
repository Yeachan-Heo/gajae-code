import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, Container, Text, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import {
	computeIrcWorkLaneWidths,
	type IrcSidebarTheme,
	IrcSplitViewComponent,
} from "../../../src/modes/components/irc-sidebar";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { IrcObservationLedger } from "../../../src/modes/irc-observation-ledger";
import { initTheme, theme } from "../../../src/modes/theme/theme";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

afterEach(() => resetSettingsForTest());

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

const sidebarTheme = {
	fg: (_color: "dim" | "accent", text: string) => text,
	bold: (text: string) => text,
	boxSharp: { vertical: "|" },
} satisfies IrcSidebarTheme;

describe("tool completion compacts the pinned TUI", () => {
	for (const toolName of ["bash", "custom-tool"]) {
		for (const isProcessTerminal of [false, true]) {
			for (const clearOnShrink of [false, true]) {
				it(`${toolName} streaming output shrinks ${clearOnShrink ? "compactly" : "without frontier gaps"} (${isProcessTerminal ? "process" : "virtual"}, clearOnShrink: ${clearOnShrink})`, async () => {
					const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
					const tui = new TUI(terminal);
					tui.setClearOnShrink(clearOnShrink);
					const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
					const tool = new ToolExecutionComponent(toolName, { command: "printf output" }, {}, undefined, tui);
					const footer = fixed(["editor", "footer"]);
					tui.addChild(fixed(history));
					tui.addChild(tool);
					tui.addChild(footer);
					tui.setBottomPinnedComponent(footer);
					try {
						tui.start();
						await terminal.waitForRender();
						const initialHeight = tool.render(80).length;
						tool.updateResult(
							{
								content: [
									{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") },
								],
							},
							true,
						);
						tui.requestRender();
						await terminal.waitForRender();
						const streamingHeight = tool.render(80).length;
						expect(streamingHeight).toBeGreaterThan(initialHeight);
						expect(
							terminal
								.getScrollBuffer()
								.slice(0, -24)
								.some(line => line.startsWith("history-")),
						).toBe(true);

						const redrawsBefore = tui.fullRedraws;
						terminal.clearWriteLog();
						tool.updateResult({ content: [{ type: "text", text: "finished" }] }, false);
						tui.requestRender();
						await terminal.waitForRender();
						const completed = plain(tool.render(80));
						expect(completed.length).toBeLessThan(streamingHeight);
						const viewport = plain(terminal.getViewport());
						expect(plain(terminal.getScrollBuffer()).filter(line => line.startsWith("history-"))).toEqual(
							history,
						);
						expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
						expect(viewport).toContain(completed.at(-1)!);
						if (clearOnShrink) {
							expect(terminal.getWriteLog().join("")).toContain("\u001b[3J");
							const redraws = tui.fullRedraws;
							tui.requestRender();
							await terminal.waitForRender();
							expect(tui.fullRedraws).toBe(redraws);
						} else {
							expect(terminal.getWriteLog().join("")).not.toContain("\u001b[3J");
							expect(tui.fullRedraws).toBe(redrawsBefore);
						}
						expect(viewport).toEqual([...history, ...completed, "editor", "footer"].slice(-24));
						expect(viewport.at(-3)).not.toBe("");
						const redraws = tui.fullRedraws;
						tui.requestRender();
						await terminal.waitForRender();
						expect(tui.fullRedraws).toBe(redraws);
					} finally {
						tool.dispose();
						tui.stop();
					}
				});
			}
		}
	}

	for (const isProcessTerminal of [false, true]) {
		it(`bounds long eval previews to the settled card without frontier gaps (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(100, 24, { isProcessTerminal });
			const tui = new TUI(terminal);
			const history = Array.from({ length: 36 }, (_, index) => `history-${index}`);
			const code = Array.from({ length: 15 }, (_, index) => `value_${index} = ${index}`).join("\n");
			const tool = new ToolExecutionComponent("eval", { cells: [{ language: "py", code }] }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(fixed(history));
			tui.addChild(tool);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			try {
				tui.start();
				await terminal.waitForRender();
				const pendingPreview = tool.renderTranscriptStatus(100, tool.render(100));
				tool.updateResult(
					{
						content: [],
						details: {
							cells: [{ index: 0, code, language: "py", output: "live-output", status: "running" }],
						},
					},
					true,
				);
				tui.requestRender();
				await terminal.waitForRender();
				const partialPreview = tool.renderTranscriptStatus(100, tool.render(100));

				tool.updateResult(
					{
						content: [],
						details: {
							cells: [{ index: 0, code, language: "py", output: "final-output", status: "complete" }],
						},
					},
					false,
				);
				tui.requestRender();
				await terminal.waitForRender();
				const completed = plain(tool.render(100));
				const viewport = plain(terminal.getViewport());
				expect(pendingPreview.length).toBeLessThanOrEqual(completed.length);
				expect(partialPreview.length).toBeLessThanOrEqual(completed.length);
				expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
				expect(viewport.at(-3)).not.toBe("");
				expect(viewport).toEqual([...history, ...completed, "editor", "footer"].slice(-24));
			} finally {
				tool.dispose();
				tui.stop();
			}
		});
	}

	it("keeps the vim pending preview height without duplicating history during partial updates", async () => {
		const terminal = new VirtualTerminal(100, 24, { isProcessTerminal: false });
		const tui = new TUI(terminal);
		const history = Array.from({ length: 36 }, (_, index) => `history-${index}`);
		const tool = new ToolExecutionComponent(
			"edit",
			{ file: "preview.txt", steps: [{ kbd: ["ggdGi"] }] },
			{},
			undefined,
			tui,
		);
		const footer = fixed(["editor", "footer"]);
		tui.addChild(fixed(history));
		tui.addChild(tool);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		try {
			tui.start();
			await terminal.waitForRender();
			const pendingPreview = tool.renderTranscriptStatus(100, tool.render(100));
			tool.updateResult(
				{
					content: [],
					details: {
						file: "preview.txt",
						mode: "NORMAL",
						cursor: { line: 1, col: 1 },
						totalLines: 20,
						modified: true,
						viewport: { start: 1, end: 5 },
						viewportLines: Array.from({ length: 5 }, (_, index) => ({
							line: index + 1,
							text: `line ${index + 1}`,
							isCursor: index === 0,
							isSelected: false,
						})),
					},
				},
				true,
			);
			tui.requestRender();
			await terminal.waitForRender();
			const partialPreview = tool.renderTranscriptStatus(100, tool.render(100));
			expect(partialPreview.length).toBe(pendingPreview.length);
			const partialText = Bun.stripANSI(partialPreview.join("\n"));
			expect(partialText).toContain(theme.boxSharp.bottomLeft);
			const viewport = plain(terminal.getViewport()).map(line => line.trimEnd());
			expect(viewport).toEqual(
				[...history, ...partialPreview.map(line => Bun.stripANSI(line).trimEnd()), "editor", "footer"].slice(-24),
			);
		} finally {
			tool.dispose();
			tui.stop();
		}
	});

	for (const sidebarVisible of [false, true]) {
		for (const isProcessTerminal of [false, true]) {
			it(`production transcript wrappers leave no gap after tool output grows past the viewport and collapses (sidebar=${sidebarVisible}, ${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
				const width = 100;
				const terminal = new VirtualTerminal(width, 24, { isProcessTerminal });
				const shellRows = Array.from({ length: 6 }, (_, i) => `shell-history-${i}`);
				terminal.write(`${shellRows.join("\r\n")}\r\n`);
				await terminal.flush();
				const tui = new TUI(terminal);
				const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
				const chatContainer = new Container();
				const split = new IrcSplitViewComponent(chatContainer, new IrcObservationLedger(), sidebarTheme);
				split.setVisible(sidebarVisible);
				const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
				const footer = fixed(["editor", "footer"]);
				const leftWidth = computeIrcWorkLaneWidths(width, sidebarVisible).leftWidth;
				chatContainer.addChild(fixed(history));
				chatContainer.addChild(tool);
				tui.addChild(split);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				try {
					tui.start();
					await terminal.waitForRender();
					tool.updateResult(
						{ content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") }] },
						true,
					);
					tui.requestRender();
					await terminal.waitForRender();
					expect(tool.render(leftWidth).length).toBeGreaterThan(6);
					const streamingViewport = plain(terminal.getViewport());
					expect(streamingViewport.at(-2)).toBe("editor");
					expect(streamingViewport.at(-1)).toBe("footer");
					const streamingBuffer = plain(terminal.getScrollBuffer());
					const streamingScrollback = streamingBuffer.slice(0, -24);
					expect(streamingScrollback.some(line => line.includes("stream-"))).toBe(false);
					expect(streamingScrollback.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);
					expect(
						streamingBuffer
							.map(line => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line))
							.filter(line => line.startsWith("history-")),
					).toEqual(history);

					tool.updateResult({ content: [{ type: "text", text: "finished" }] }, false);
					tui.requestRender();
					await terminal.waitForRender();
					const completed = plain(tool.render(leftWidth));
					const viewport = plain(terminal.getViewport()).map(line =>
						sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line,
					);
					expect(viewport).toEqual([...history, ...completed, "editor", "footer"].slice(-24));
					expect(viewport.at(-3)).not.toBe("");
					const scrollBuffer = plain(terminal.getScrollBuffer());
					expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);
					expect(
						scrollBuffer
							.map(line => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line))
							.filter(line => line.startsWith("history-")),
					).toEqual(history);
					expect(scrollBuffer.some(line => line.includes("stream-"))).toBe(false);
				} finally {
					tool.dispose();
					tui.stop();
				}
			});
		}
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps the full conversation and a running tool card in a nested container, then places the completed tool result in order (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const transcript = new Container();
			const shortConversation = Array.from({ length: 4 }, (_, i) => `short-${i}`);
			const followUp = Array.from({ length: 60 }, (_, i) => `reply-${i}`);
			const footer = fixed(["editor", "footer"]);
			transcript.addChild(fixed(shortConversation));
			tui.addChild(transcript);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const combined = (): string[] => [
				...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
				...plain(terminal.getViewport()),
			];
			const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
			try {
				tui.start();
				await terminal.waitForRender();
				expect(plain(terminal.getViewport()).filter(line => line.startsWith("short-"))).toEqual(shortConversation);

				transcript.addChild(fixed(followUp));
				transcript.addChild(tool);
				transcript.addChild(new Container());
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();

				const running = combined();
				expect(running).toEqual([...shortConversation, ...followUp, ...plain(tool.render(80)), "editor", "footer"]);
				expect(running.join("\n")).not.toContain("running…");

				tool.updateResult({ content: [{ type: "text", text: "bash-finished-ok" }] }, false);
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();

				const completed = plain(tool.render(80));
				const final = combined();
				expect(final).toEqual([...shortConversation, ...followUp, ...completed, "editor", "footer"]);
				expect(final.at(-3)).not.toBe("");
				expect(final.filter(line => line.includes("bash-finished-ok"))).toHaveLength(1);
				expect(final.join("\n")).not.toContain("running…");
			} finally {
				tool.dispose();
				tui.stop();
			}
		});
	}

	it("propagates unsettled transcript state through nested containers", () => {
		const unsettled: Component = {
			render: () => ["pending"],
			invalidate() {},
			isTranscriptSettled: () => false,
		};
		const inner = new Container();
		inner.addChild(unsettled);
		const outer = new Container();
		outer.addChild(inner);
		expect(outer.isTranscriptSettled()).toBe(false);
		inner.removeChild(unsettled);
		expect(outer.isTranscriptSettled()).toBe(true);
	});

	for (const isProcessTerminal of [false, true]) {
		it(`does not admit multi-card live-tail rows during a width-settle replay (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(100, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 20 });
			const history = Array.from({ length: 12 }, (_, i) => `history-${i}`);
			const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(fixed(history));
			tui.addChild(toolA);
			tui.addChild(toolB);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			try {
				tui.start();
				await terminal.waitForRender();
				const stream = (prefix: string) => Array.from({ length: 40 }, (_, i) => `${prefix}-stream-${i}`).join("\n");
				toolA.updateResult({ content: [{ type: "text", text: stream("a") }] }, true);
				toolB.updateResult({ content: [{ type: "text", text: stream("b") }] }, true);
				tui.requestRender();
				await terminal.waitForRender();
				expect(toolA.render(80).length + toolB.render(80).length).toBeGreaterThan(24);

				terminal.resize(120, 24);
				await terminal.waitForRender();
				await Bun.sleep(80);
				await terminal.waitForRender();
				const unsettledScrollback = plain(terminal.getScrollBuffer()).slice(0, -terminal.rows);
				expect(unsettledScrollback.some(line => line.includes("stream-"))).toBe(false);

				toolA.updateResult({ content: [{ type: "text", text: "done-a" }] }, false);
				toolB.updateResult({ content: [{ type: "text", text: "done-b" }] }, false);
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
				const settledScrollback = plain(terminal.getScrollBuffer()).slice(0, -terminal.rows);
				expect(settledScrollback.some(line => line.includes("stream-"))).toBe(false);
			} finally {
				toolA.dispose();
				toolB.dispose();
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`pins an unfinished tool while later cards and replies settle and appends its result last (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			const chat = new Container();
			const transcript = new Container();
			chat.addChild(transcript);
			transcript.addChild(toolA);
			transcript.addChild(toolB);
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			const combined = (): string[] => [
				...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
				...plain(terminal.getViewport()),
			];
			try {
				tui.start();
				await terminal.waitForRender();
				const stream = (prefix: string) => Array.from({ length: 6 }, (_, i) => `${prefix}-stream-${i}`).join("\n");
				toolA.updateResult({ content: [{ type: "text", text: stream("a") }] }, true);
				toolB.updateResult({ content: [{ type: "text", text: stream("b") }] }, true);
				await render();

				toolB.updateResult({ content: [{ type: "text", text: "result-b" }] }, false);
				await render();
				const reply = Array.from({ length: 60 }, (_, i) => `reply-${i}`);
				transcript.addChild(fixed(reply));
				await render();

				const before = combined();
				expect(
					before
						.filter(line => line.includes("result-b") || line.startsWith("reply-"))
						.map(line => (line.includes("result-b") ? "result-b" : line)),
				).toEqual(["result-b", ...reply]);
				expect(before.some(line => line.includes("a-stream-") || line.includes("b-stream-"))).toBe(false);

				toolA.updateResult({ content: [{ type: "text", text: "result-a" }] }, false);
				await render();

				const after = combined();
				expect(
					after
						.filter(line => line.includes("result-a") || line.includes("result-b") || line.startsWith("reply-"))
						.map(line =>
							line.includes("result-a") ? "result-a" : line.includes("result-b") ? "result-b" : line,
						),
				).toEqual(["result-b", ...reply, "result-a"]);
				expect(after.some(line => line.includes("a-stream-") || line.includes("b-stream-"))).toBe(false);
			} finally {
				toolA.dispose();
				toolB.dispose();
				tui.stop();
			}
		});
	}

	for (const priorCount of [0, 100]) {
		it(`keeps results and replies in order when folding a card during another tool (${priorCount} prior rows)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: true });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const footer = fixed(["editor", "footer"]);
			const chat = new Container();
			const transcript = new Container();
			chat.addChild(transcript);
			const toolA = new ToolExecutionComponent("bash", { command: "seq 1 100" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const prior = Array.from({ length: priorCount }, (_, i) => `prior-${i}`);
			transcript.addChild(fixed(prior));
			transcript.addChild(toolA);
			transcript.addChild(toolB);
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			const combined = (): string[] => [
				...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
				...plain(terminal.getViewport()),
			];
			try {
				tui.start();
				await terminal.waitForRender();
				toolA.updateResult(
					{
						content: [{ type: "text", text: Array.from({ length: 100 }, (_, i) => `${i + 1}`).join("\n") }],
					},
					false,
				);
				await render();

				toolA.setExpanded(true);
				await render();
				const expandedHeight = toolA.render(80).length;
				expect(expandedHeight).toBeGreaterThan(100);

				toolA.setExpanded(false);
				await render();
				expect(toolA.render(80).length).toBeLessThan(expandedHeight);
				const historyCount = terminal.getScrollBuffer().length;
				toolA.setExpanded(true);
				await render();
				expect(terminal.getScrollBuffer().length).toBe(historyCount);
				toolA.setExpanded(false);
				if (priorCount) terminal.resize(80, 25);
				await render();

				toolB.updateResult({ content: [{ type: "text", text: "result-b" }] }, false);
				await render();
				const beforeReply = combined();
				const beforeReplyViewport = plain(terminal.getViewport());
				expect(beforeReplyViewport.join("\n")).toContain("result-b");
				expect(beforeReply.filter(line => line.includes("result-b"))).toHaveLength(1);
				expect(beforeReplyViewport.slice(-2)).toEqual(["editor", "footer"]);
				expect(beforeReplyViewport.at(-3)).not.toBe("");

				const reply = Array.from({ length: 60 }, (_, i) => `reply-${i}`);
				transcript.addChild(fixed(reply));
				await render();
				const final = combined();
				expect(final.filter(line => line.startsWith("prior-"))).toEqual(prior);
				expect(final.filter(line => line.includes("result-b"))).toHaveLength(1);
				expect(final.filter(line => line.startsWith("reply-"))).toEqual(reply);
				expect(final.slice(-62)).toEqual([...reply, "editor", "footer"]);
			} finally {
				toolA.dispose();
				toolB.dispose();
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps both running tool labels visible when compacting adjacent live previews in the direct TUI (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
			const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("custom-tool", { command: "printf b" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(fixed(history));
			tui.addChild(toolA);
			tui.addChild(toolB);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			try {
				tui.start();
				await terminal.waitForRender();
				const stream = (prefix: string) => Array.from({ length: 40 }, (_, i) => `${prefix}-stream-${i}`).join("\n");
				toolA.updateResult({ content: [{ type: "text", text: stream("a") }] }, true);
				toolB.updateResult({ content: [{ type: "text", text: stream("b") }] }, true);
				await render();

				expect(toolA.render(80).length + toolB.render(80).length).toBeGreaterThan(tui.getLiveTranscriptRowBudget());
				const viewport = plain(terminal.getViewport());
				const viewportText = viewport.join("\n");
				expect(viewportText).not.toContain("running…");
				expect(viewportText).toContain("Bash");
				expect(viewportText).toContain("$ printf a");
				expect(viewportText).toContain("custom-tool");
				expect(viewport.filter(line => line.includes("Bash"))).toHaveLength(1);
				expect(viewport.filter(line => line.includes("custom-tool"))).toHaveLength(1);
				expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
				expect(viewportText).toContain("a-stream-39");
				const scrollBuffer = plain(terminal.getScrollBuffer());
				expect(scrollBuffer.filter(line => line.startsWith("history-"))).toEqual(history);
				expect(scrollBuffer.slice(0, -terminal.rows).some(line => line.includes("stream-"))).toBe(false);
			} finally {
				toolA.dispose();
				toolB.dispose();
				tui.stop();
			}
		});
	}

	it("keeps history unique when the middle of three running bash calls settles", async () => {
		const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: false });
		const tui = new TUI(terminal);
		const history = Array.from({ length: 36 }, (_, index) => `history-${index}`);
		const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
		const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
		const toolC = new ToolExecutionComponent("bash", { command: "printf c" }, {}, undefined, tui);
		const footer = fixed(["editor", "footer"]);
		tui.addChild(fixed(history));
		tui.addChild(toolA);
		tui.addChild(toolB);
		tui.addChild(toolC);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		try {
			tui.start();
			await terminal.waitForRender();
			expect(plain(terminal.getScrollBuffer()).filter(line => line.startsWith("history-"))).toEqual(history);
			toolA.updateResult({ content: [{ type: "text", text: "done-a" }] }, true);
			toolB.updateResult({ content: [{ type: "text", text: "done-b" }] }, false);
			toolC.updateResult({ content: [{ type: "text", text: "done-c" }] }, true);
			tui.requestRender();
			await terminal.waitForRender();
			const scrollBuffer = plain(terminal.getScrollBuffer());
			expect(scrollBuffer.filter(line => line.startsWith("history-"))).toEqual(history);
			const viewport = plain(terminal.getViewport());
			expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
			expect(viewport).not.toContain("history-27");
			expect(viewport).not.toContain("history-28");
		} finally {
			toolA.dispose();
			toolB.dispose();
			toolC.dispose();
			tui.stop();
		}
	});

	for (const sidebarVisible of [false, true]) {
		for (const isProcessTerminal of [false, true]) {
			it(`keeps both running tool labels visible when compacting adjacent live previews through a container and IRC split (sidebar=${sidebarVisible}, ${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
				const width = 100;
				const terminal = new VirtualTerminal(width, 24, { isProcessTerminal });
				const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
				const chatContainer = new Container();
				const split = new IrcSplitViewComponent(chatContainer, new IrcObservationLedger(), sidebarTheme);
				split.setVisible(sidebarVisible);
				const leftWidth = computeIrcWorkLaneWidths(width, sidebarVisible).leftWidth;
				const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
				const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
				const toolB = new ToolExecutionComponent("custom-tool", { command: "printf b" }, {}, undefined, tui);
				const footer = fixed(["editor", "footer"]);
				chatContainer.addChild(fixed(history));
				chatContainer.addChild(toolA);
				chatContainer.addChild(toolB);
				tui.addChild(split);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				const render = async () => {
					tui.requestRender();
					await terminal.waitForRender();
					await terminal.waitForRender();
				};
				const leftLane = (lines: string[]): string[] =>
					lines.map(line => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line));
				try {
					tui.start();
					await terminal.waitForRender();
					const stream = (prefix: string) =>
						Array.from({ length: 40 }, (_, i) => `${prefix}-stream-${i}`).join("\n");
					toolA.updateResult({ content: [{ type: "text", text: stream("a") }] }, true);
					toolB.updateResult({ content: [{ type: "text", text: stream("b") }] }, true);
					await render();

					expect(toolA.render(leftWidth).length + toolB.render(leftWidth).length).toBeGreaterThan(
						tui.getLiveTranscriptRowBudget(),
					);
					const viewport = leftLane(plain(terminal.getViewport()));
					const viewportText = viewport.join("\n");
					expect(viewportText).not.toContain("running…");
					expect(viewportText).toContain("Bash");
					expect(viewportText).toContain("$ printf a");
					expect(viewportText).toContain("custom-tool");
					expect(viewport.filter(line => line.includes("Bash"))).toHaveLength(1);
					expect(viewport.filter(line => line.includes("custom-tool"))).toHaveLength(1);
					expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
					const scrollBuffer = plain(terminal.getScrollBuffer());
					expect(
						scrollBuffer
							.map(line => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line))
							.filter(line => line.startsWith("history-")),
					).toEqual(history);
					expect(scrollBuffer.slice(0, -terminal.rows).some(line => line.includes("stream-"))).toBe(false);
					expect(viewportText).toContain("a-stream-39");
				} finally {
					toolA.dispose();
					toolB.dispose();
					tui.stop();
				}
			});
		}
	}

	for (const isProcessTerminal of [false, true]) {
		for (const intermediate of [false, true]) {
			it(`preserves chat when IRC grows vertically during deferral (process=${isProcessTerminal}, intermediate=${intermediate})`, async () => {
				const terminal = new VirtualTerminal(100, 24, { isProcessTerminal });
				const tui = new TUI(terminal);
				const chat = new Container();
				const ledger = new IrcObservationLedger();
				const split = new IrcSplitViewComponent(chat, ledger, sidebarTheme);
				split.setVisible(true);
				const history = Array.from({ length: 36 }, (_, i) => `chat-${i}`);
				const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
				chat.addChild(fixed(history));
				chat.addChild(tool);
				const footer = fixed(["editor", "footer"]);
				tui.addChild(split);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				const tokens = () => plain(terminal.getScrollBuffer()).flatMap(row => row.match(/chat-\d+/g) ?? []);
				try {
					tui.start();
					await terminal.waitForRender();
					expect(tokens()).toEqual(history);
					for (let i = 0; i < 30; i++)
						ledger.observe(
							{
								observationId: `irc-${i}`,
								kind: "incoming",
								from: "alice",
								to: "bob",
								text: `line ${i}`,
								timestamp: i + 1,
							},
							false,
						);
					if (intermediate) {
						tool.updateResult({ content: [{ type: "text", text: "partial\n".repeat(30) }] }, true);
						tui.requestRender();
						await terminal.waitForRender();
						expect(tokens()).toEqual(history);
					}
					chat.addChild(fixed(["chat-36"]));
					tui.requestRender();
					await terminal.waitForRender();
					expect(split.render(100).length).toBeGreaterThan(40);
					expect(tokens()).toEqual([...history, "chat-36"]);
				} finally {
					tool.dispose();
					tui.stop();
				}
			});
		}
		for (const transition of ["stay-open", "close", "close-on-completion"]) {
			it(`preserves wrapped history across live IRC reflow and settlement (${transition}, process=${isProcessTerminal})`, async () => {
				const width = 100;
				const terminal = new VirtualTerminal(width, 24, { isProcessTerminal });
				const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
				const chatContainer = new Container();
				const split = new IrcSplitViewComponent(chatContainer, new IrcObservationLedger(), sidebarTheme);
				split.setVisible(false);
				const history = Array.from(
					{ length: 30 },
					(_, i) => `chat-${String(i).padStart(2, "0")}-${"x".repeat(80)}`,
				);
				const historyText = new Text(history.join("\n"), 0, 0);
				const leftWidth = computeIrcWorkLaneWidths(width, true).leftWidth;
				expect(historyText.render(leftWidth).length).toBeGreaterThan(historyText.render(width).length);
				chatContainer.addChild(historyText);
				const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
				chatContainer.addChild(tool);
				const footer = fixed(["editor", "footer"]);
				tui.addChild(split);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				const render = async () => {
					tui.requestRender();
					await terminal.waitForRender();
					await terminal.waitForRender();
				};
				const tokens = (lines: string[]): string[] => lines.flatMap(line => line.match(/chat-\d{2}/g) ?? []);
				const scrollbackTokens = (): string[] => tokens(plain(terminal.getScrollBuffer()).slice(0, -terminal.rows));
				try {
					tui.start();
					await terminal.waitForRender();
					tool.updateResult(
						{
							content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") }],
						},
						true,
					);
					await render();
					const before = scrollbackTokens();
					expect(before.length).toBeGreaterThan(0);
					expect(new Set(before).size).toBe(before.length);

					split.setVisible(true);
					await render();
					// Narrowing the transcript displaces additional real content. Only
					// the prefix already committed before the toggle must stay unchanged.
					const opened = scrollbackTokens();
					expect(opened.slice(0, before.length)).toEqual(before);
					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(tokens(history));

					if (transition !== "stay-open") split.setVisible(false);
					if (transition === "close") {
						await render();
						expect(scrollbackTokens()).toEqual(opened);
					}
					tool.setExpanded(true);
					tool.updateResult({ content: [{ type: "text", text: "done\n".repeat(40) }] }, false);
					await render();
					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(tokens(history));
					expect(plain(terminal.getScrollBuffer()).some(line => line.includes("stream-"))).toBe(false);
				} finally {
					tool.dispose();
					tui.stop();
				}
			});
		}
	}
	for (const isProcessTerminal of [false, true]) {
		it(`preserves chat rows across suspend and width shrink before tool completion (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(100, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const history = Array.from({ length: 30 }, (_, i) => `chat-${String(i).padStart(2, "0")}-${"x".repeat(80)}`);
			const historyText = new Text(history.join("\n"), 0, 0);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(historyText);
			tui.addChild(toolB);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			const tokens = (lines: string[]): string[] => lines.flatMap(line => line.match(/chat-\d{2}/g) ?? []);
			try {
				tui.start();
				await terminal.waitForRender();
				toolB.updateResult(
					{
						content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") }],
					},
					true,
				);
				await render();
				const committedBefore = tokens(plain(terminal.getScrollBuffer()).slice(0, -terminal.rows));
				expect(committedBefore.length).toBeGreaterThan(0);

				tui.suspend();
				await terminal.flush();
				terminal.resize(60, 24);
				tui.start();
				await terminal.waitForRender();

				toolB.updateResult({ content: [{ type: "text", text: "done-b" }] }, false);
				await render();
				expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(tokens(history));
			} finally {
				toolB.dispose();
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps a root preview before empty settled siblings (process=${isProcessTerminal})`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal);
			const tool = new ToolExecutionComponent("bash", { command: "printf live-root" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(tool);
			tui.addChild(new Container());
			tui.addChild(fixed([]));
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			try {
				tui.start();
				await terminal.waitForRender();
				expect(plain(terminal.getViewport()).join("\n")).toContain("printf live-root");
			} finally {
				tool.dispose();
				tui.stop();
			}
		});
		for (const coalesced of [false, true, "stay-folded", "settle-together", "repeat-together", "blank-together"]) {
			it(`does not duplicate committed tool rows when folding across an IRC lane change (coalesced=${coalesced}, ${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
				const width = 100;
				const terminal = new VirtualTerminal(width, 24, { isProcessTerminal });
				const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
				const chatContainer = new Container();
				const split = new IrcSplitViewComponent(chatContainer, new IrcObservationLedger(), sidebarTheme);
				split.setVisible(false);
				const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
				const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
				const footer = fixed(["editor", "footer"]);
				chatContainer.addChild(new Text(`preceding-${"x".repeat(80)}`, 0, 0));
				chatContainer.addChild(toolA);
				const together = typeof coalesced === "string" && coalesced.endsWith("-together");
				const replies = Array.from({ length: 45 }, (_, i) => `between-${coalesced === "repeat-together" ? 0 : i}`);
				if (together) {
					toolA.setExpanded(true);
					chatContainer.addChild(
						fixed(coalesced === "blank-together" ? [...replies, ...Array(24).fill("")] : replies),
					);
				}
				chatContainer.addChild(toolB);
				tui.addChild(split);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				const toolAIds = Array.from({ length: 100 }, (_, i) => `tool-a-${String(i).padStart(3, "0")}`);
				const output = toolAIds.map(id => `${id}-${"x".repeat(75)}`).join("\n");
				if (together) toolA.updateResult({ content: [{ type: "text", text: output }] }, false);
				const render = async () => {
					tui.requestRender();
					await terminal.waitForRender();
					await terminal.waitForRender();
				};
				const tokens = (lines: string[]): string[] => lines.flatMap(line => line.match(/tool-a-\d{3}/g) ?? []);
				try {
					tui.start();
					await terminal.waitForRender();
					toolB.updateResult(
						{
							content: [
								{ type: "text", text: Array.from({ length: 40 }, (_, i) => `b-stream-${i}`).join("\n") },
							],
						},
						true,
					);
					if (!together) toolA.updateResult({ content: [{ type: "text", text: output }] }, false);
					await render();

					toolA.setExpanded(true);
					await render();
					expect(toolA.render(width).length).toBeGreaterThan(100);
					const nativeBefore = tokens(plain(terminal.getScrollBuffer()).slice(0, -terminal.rows));
					expect(nativeBefore.length).toBeGreaterThan(0);

					toolA.setExpanded(false);
					if (!coalesced) await render();
					split.setVisible(true);
					if (!together) await render();
					if (coalesced === "stay-folded" || together) {
						toolB.setExpanded(true);
						toolB.updateResult({ content: [{ type: "text", text: "result-b\n".repeat(50) }] }, false);
						await render();
						const buffer = plain(terminal.getScrollBuffer());
						expect(buffer.filter(line => line.includes("preceding-"))).toHaveLength(1);
						if (together) {
							expect(buffer.flatMap(line => line.match(/between-\d+/g) ?? [])).toEqual(replies);
						}
						const folded = tokens(plain(toolA.render(computeIrcWorkLaneWidths(width, true).leftWidth)));
						const expected = [...nativeBefore, ...folded.filter(id => !nativeBefore.includes(id))];
						expect(tokens(buffer.slice(0, -terminal.rows))).toEqual(expected);
						expect(tokens(buffer)).toEqual(expected);
						expect(buffer.filter(line => line.includes("result-b"))).toHaveLength(50);
						return;
					}
					toolA.setExpanded(true);
					await render();

					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(toolAIds);
					tui.suspend();
					await terminal.flush();
					terminal.resize(60, 24);
					tui.start();
					await terminal.waitForRender();
					toolB.updateResult({ content: [{ type: "text", text: "done-b" }] }, false);
					await render();
					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(toolAIds);
					expect(plain(terminal.getViewport()).join("\n")).toContain("done-b");
				} finally {
					toolA.dispose();
					toolB.dispose();
					tui.stop();
				}
			});
		}
	}
	for (const isProcessTerminal of [false, true]) {
		it(`does not duplicate chat rows when expanding an earlier folded tool during a live tail (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const chat = new Container();
			const transcript = new Container();
			chat.addChild(transcript);
			const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const chatRows = Array.from({ length: 40 }, (_, i) => `chat-${String(i).padStart(2, "0")}`);
			// Both the old and the shifted boundary can land on identical rows.
			chatRows.push(...Array.from({ length: 150 }, () => "chat-99"));
			transcript.addChild(toolA);
			transcript.addChild(fixed(chatRows));
			transcript.addChild(toolB);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			toolA.updateResult(
				{
					content: [
						{
							type: "text",
							text: Array.from({ length: 100 }, (_, i) => `a-${String(i).padStart(3, "0")}`).join("\n"),
						},
					],
				},
				false,
			);
			toolA.setExpanded(false);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			const tokens = (lines: string[]): string[] => lines.flatMap(line => line.match(/chat-\d+/g) ?? []);
			try {
				tui.start();
				await terminal.waitForRender();
				toolB.updateResult(
					{
						content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `b-stream-${i}`).join("\n") }],
					},
					true,
				);
				await render();

				toolA.setExpanded(true);
				await render();
				expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(chatRows);
			} finally {
				toolA.dispose();
				toolB.dispose();
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`does not duplicate committed framed rows when closing IRC during a live tail (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const width = 100;
			const terminal = new VirtualTerminal(width, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const chatContainer = new Container();
			const split = new IrcSplitViewComponent(chatContainer, new IrcObservationLedger(), sidebarTheme);
			split.setVisible(true);
			const narrowWidth = computeIrcWorkLaneWidths(width, true).leftWidth;
			const framed: Component = {
				render: renderWidth => (renderWidth <= narrowWidth ? ["│ PREFIX │", "│ SUFFIX │"] : ["│ PREFIXSUFFIX │"]),
				invalidate() {},
			};
			const followingRows = Array.from({ length: 20 }, (_, i) => `follow-${String(i).padStart(2, "0")}`);
			const tool = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			chatContainer.addChild(framed);
			chatContainer.addChild(fixed(followingRows));
			chatContainer.addChild(tool);
			tui.addChild(split);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			const tokens = (lines: string[]): string[] =>
				lines.flatMap(line => line.match(/PREFIX|SUFFIX|follow-\d+/g) ?? []);
			try {
				tui.start();
				await terminal.waitForRender();
				const fullTokens = ["PREFIX", "SUFFIX", ...followingRows];
				expect(tokens(plain(terminal.getScrollBuffer()).slice(0, -terminal.rows))).toEqual([
					"PREFIX",
					"SUFFIX",
					...followingRows.slice(0, 3),
				]);

				split.setVisible(false);
				await render();
				tool.updateResult({ content: [{ type: "text", text: "done-b" }] }, false);
				await render();

				expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(fullTokens);
			} finally {
				tool.dispose();
				tui.stop();
			}
		});
	}

	class FailingScrollTerminal extends VirtualTerminal {
		scrollWrites = 0;
		failOnScrollNumber = 0;
		failNextWriteAfterScrolls = 0;
		override write(data: string): void {
			if (this.failNextWriteAfterScrolls > 0 && this.scrollWrites === this.failNextWriteAfterScrolls) {
				this.failNextWriteAfterScrolls = 0;
				throw new Error("injected post-scroll render failure");
			}
			if (data.includes("\r\x1bD")) {
				this.scrollWrites += 1;
				if (this.scrollWrites === this.failOnScrollNumber) {
					throw new Error("injected settlement scroll failure");
				}
			}
			super.write(data);
		}
	}

	it("retries only the uncommitted settlement suffix after a recoverable write failure", async () => {
		const terminal = new FailingScrollTerminal(40, 8, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		let rows = 4;
		let settled = true;
		const transcript: Component = {
			render: () => Array.from({ length: rows }, (_, i) => `row-${i}`),
			invalidate() {},
			isTranscriptSettled: () => settled,
		};
		tui.addChild(transcript);
		try {
			tui.start();
			await terminal.waitForRender();
			rows = 12;
			settled = false;
			tui.requestRender();
			await terminal.waitForRender();

			terminal.failOnScrollNumber = terminal.scrollWrites + 2;
			rows = 20;
			settled = true;
			tui.requestRender();
			await terminal.waitForRender();
			expect(terminal.scrollWrites).toBeGreaterThanOrEqual(2);

			terminal.failOnScrollNumber = 0;
			tui.start();
			await terminal.waitForRender();
			tui.requestRender();
			await terminal.waitForRender();
			const scrollback = plain(terminal.getScrollBuffer())
				.slice(0, -terminal.rows)
				.filter(line => line.startsWith("row-"));
			expect(scrollback).toEqual(Array.from({ length: 12 }, (_, i) => `row-${i}`));
		} finally {
			tui.stop();
		}
	});

	it("preserves the committed frontier when a live tail starts after height growth", async () => {
		const terminal = new VirtualTerminal(40, 24, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		let rows = 100;
		let settled = true;
		const transcript: Component = {
			render: () => Array.from({ length: rows }, (_, i) => `row-${i}`),
			invalidate() {},
			isTranscriptSettled: () => settled,
		};
		tui.addChild(transcript);
		try {
			tui.start();
			await terminal.waitForRender();
			terminal.resize(40, 40);
			await terminal.waitForRender();
			const committedFrontier = plain(terminal.getScrollBuffer())
				.slice(0, -terminal.rows)
				.filter(line => line.startsWith("row-"));
			expect(committedFrontier.length).toBeGreaterThan(0);
			settled = false;
			tui.requestRender();
			await terminal.waitForRender();
			rows = 104;
			settled = true;
			tui.requestRender();
			await terminal.waitForRender();
			const scrollback = plain(terminal.getScrollBuffer())
				.slice(0, -terminal.rows)
				.filter(line => line.startsWith("row-"));
			expect(scrollback).toEqual(committedFrontier);
		} finally {
			tui.stop();
		}
	});

	it("does not duplicate committed settlement chunks after a repaint failure and restart", async () => {
		const terminal = new FailingScrollTerminal(40, 8, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		let rows = 4;
		let settled = true;
		const transcript: Component = {
			render: () => Array.from({ length: rows }, (_, i) => `row-${i}`),
			invalidate() {},
			isTranscriptSettled: () => settled,
		};
		tui.addChild(transcript);
		try {
			tui.start();
			await terminal.waitForRender();
			rows = 12;
			settled = false;
			tui.requestRender();
			await terminal.waitForRender();

			rows = 20;
			settled = true;
			terminal.failNextWriteAfterScrolls = terminal.scrollWrites + 2;
			tui.requestRender();
			await terminal.waitForRender();
			expect(terminal.scrollWrites).toBe(2);

			terminal.failNextWriteAfterScrolls = 0;
			tui.stop();
			tui.start();
			await terminal.waitForRender();
			tui.requestRender();
			await terminal.waitForRender();
			const scrollback = plain(terminal.getScrollBuffer())
				.slice(0, -terminal.rows)
				.filter(line => line.startsWith("row-"));
			expect(scrollback).toEqual(Array.from({ length: 12 }, (_, i) => `row-${i}`));
		} finally {
			tui.stop();
		}
	});

	for (const isProcessTerminal of [false, true]) {
		it(`keeps a suspended live tail screen-local and admits rows only after settlement (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(40, 8, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			let rows = 4;
			let settled = true;
			const transcript: Component = {
				render: () => Array.from({ length: rows }, (_, i) => `row-${i}`),
				invalidate() {},
				isTranscriptSettled: () => settled,
			};
			tui.addChild(transcript);
			try {
				tui.start();
				await terminal.waitForRender();
				rows = 20;
				settled = false;
				tui.requestRender();
				await terminal.waitForRender();
				const scrollback = () =>
					plain(terminal.getScrollBuffer())
						.slice(0, -terminal.rows)
						.filter(line => line.startsWith("row-"));
				expect(scrollback()).toEqual([]);

				terminal.clearWriteLog();
				tui.suspend();
				expect(terminal.getWriteLog().join("")).not.toContain("\r\n");
				expect(scrollback()).toEqual([]);

				tui.start();
				await terminal.waitForRender();
				expect(scrollback()).toEqual([]);

				settled = true;
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
				expect(scrollback()).toEqual(Array.from({ length: 12 }, (_, i) => `row-${i}`));
			} finally {
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps a short tool result visible after folding a durable 100-row result during another tool (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
			const footer = fixed(["editor", "footer"]);
			const chat = new Container();
			const transcript = new Container();
			chat.addChild(transcript);
			const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
			const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
			const toolC = new ToolExecutionComponent("bash", { command: "printf c" }, {}, undefined, tui);
			const aRows = Array.from({ length: 100 }, (_, i) => `a-${String(i).padStart(3, "0")}`);
			transcript.addChild(toolA);
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const render = async () => {
				tui.requestRender();
				await terminal.waitForRender();
				await terminal.waitForRender();
			};
			try {
				tui.start();
				await terminal.waitForRender();
				toolA.updateResult({ content: [{ type: "text", text: aRows.join("\n") }] }, false);
				toolA.setExpanded(true);
				await render();
				expect(toolA.render(80).length).toBeGreaterThan(100);
				expect(
					plain(terminal.getScrollBuffer())
						.slice(0, -terminal.rows)
						.some(line => line.includes("a-000")),
				).toBe(true);

				transcript.addChild(toolB);
				toolB.updateResult(
					{
						content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `b-stream-${i}`).join("\n") }],
					},
					true,
				);
				await render();
				toolA.setExpanded(false);
				await render();
				toolB.updateResult({ content: [{ type: "text", text: "result-b" }] }, false);
				await render();

				transcript.addChild(toolC);
				toolC.updateResult({ content: [{ type: "text", text: "short-c-preview" }] }, true);
				await render();
				toolC.updateResult({ content: [{ type: "text", text: "short-c-result" }] }, false);
				await render();

				const viewport = plain(terminal.getViewport());
				expect(viewport.slice(-2)).toEqual(["editor", "footer"]);
				const cRow = viewport.findIndex(line => line.includes("short-c-result"));
				expect(cRow).toBeGreaterThanOrEqual(0);
				expect(cRow).toBeLessThan(viewport.length - 2);
			} finally {
				toolA.dispose();
				toolB.dispose();
				toolC.dispose();
				tui.stop();
			}
		});
	}

	for (const isProcessTerminal of [false, true]) {
		for (const repeated of [false, true]) {
			it(`does not re-admit committed chat when one Ctrl+O expands folded Bash cards across the viewport boundary (${isProcessTerminal ? "process" : "virtual"} terminal, repeated=${repeated})`, async () => {
				const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
				const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
				const chat = new Container();
				const transcript = new Container();
				chat.addChild(transcript);
				const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
				const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
				const toolC = new ToolExecutionComponent("bash", { command: "printf c" }, {}, undefined, tui);
				const chatRows = Array.from({ length: 60 }, (_, i) => `chat-${String(i).padStart(2, "0")}`);
				if (repeated) chatRows.push(...Array.from({ length: 150 }, () => "chat-99"));
				const output = (prefix: string) =>
					Array.from({ length: 100 }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}`).join("\n");
				transcript.addChild(toolA);
				transcript.addChild(fixed(chatRows));
				transcript.addChild(toolB);
				transcript.addChild(toolC);
				tui.addChild(chat);
				const footer = fixed(["editor", "footer"]);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				toolA.updateResult({ content: [{ type: "text", text: output("a") }] }, false);
				toolB.updateResult({ content: [{ type: "text", text: output("b") }] }, false);
				toolA.setExpanded(false);
				toolB.setExpanded(false);
				const render = async () => {
					tui.requestRender();
					await terminal.waitForRender();
					await terminal.waitForRender();
				};
				const tokens = (lines: string[]): string[] => lines.flatMap(line => line.match(/chat-\d{2}/g) ?? []);
				try {
					tui.start();
					await terminal.waitForRender();
					toolC.updateResult(
						{
							content: [
								{ type: "text", text: Array.from({ length: 40 }, (_, i) => `c-stream-${i}`).join("\n") },
							],
						},
						true,
					);
					await render();
					const admitted = tokens(plain(terminal.getScrollBuffer()).slice(0, -terminal.rows));
					expect(admitted.length).toBeGreaterThan(0);
					expect(admitted.length).toBeLessThan(chatRows.length);
					expect(admitted).toEqual(chatRows.slice(0, admitted.length));

					// One Ctrl+O expands both folded cards in the same frame.
					toolA.setExpanded(true);
					toolB.setExpanded(true);
					await render();
					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual(chatRows);
				} finally {
					toolA.dispose();
					toolB.dispose();
					toolC.dispose();
					tui.stop();
				}
			});
		}
	}

	for (const isProcessTerminal of [false, true]) {
		it(`keeps fold evidence when folding and reopening a card during another tool with virtual viewport normalization off (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const previousVirtualViewport = Bun.env.PI_TUI_VIRTUAL_VIEWPORT;
			Bun.env.PI_TUI_VIRTUAL_VIEWPORT = "0";
			try {
				const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
				const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
				const footer = fixed(["editor", "footer"]);
				const chat = new Container();
				const transcript = new Container();
				chat.addChild(transcript);
				const toolA = new ToolExecutionComponent("bash", { command: "printf a" }, {}, undefined, tui);
				const toolB = new ToolExecutionComponent("bash", { command: "printf b" }, {}, undefined, tui);
				const aRows = Array.from({ length: 100 }, (_, i) => `a-${String(i).padStart(3, "0")}`);
				const chatRows = Array.from({ length: 60 }, (_, i) => `chat-${String(i).padStart(2, "0")}`);
				transcript.addChild(toolA);
				transcript.addChild(fixed(chatRows));
				transcript.addChild(toolB);
				tui.addChild(chat);
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				toolA.updateResult({ content: [{ type: "text", text: aRows.join("\n") }] }, false);
				toolA.setExpanded(true);
				const render = async () => {
					tui.requestRender();
					await terminal.waitForRender();
					await terminal.waitForRender();
				};
				const tokens = (lines: string[]): string[] =>
					lines.flatMap(line => line.match(/a-\d{3}|chat-\d{2}/g) ?? []);
				try {
					tui.start();
					await terminal.waitForRender();
					toolB.updateResult(
						{
							content: [
								{
									type: "text",
									text: Array.from({ length: 40 }, (_, i) => `b-stream-${i}`).join("\n"),
								},
							],
						},
						true,
					);
					await render();

					toolA.setExpanded(false);
					await render();
					toolA.setExpanded(true);
					await render();
					toolB.updateResult({ content: [{ type: "text", text: "result-b" }] }, false);
					await render();

					expect(tokens(plain(terminal.getScrollBuffer()))).toEqual([...aRows, ...chatRows]);
				} finally {
					toolA.dispose();
					toolB.dispose();
					tui.stop();
				}
			} finally {
				if (previousVirtualViewport === undefined) delete Bun.env.PI_TUI_VIRTUAL_VIEWPORT;
				else Bun.env.PI_TUI_VIRTUAL_VIEWPORT = previousVirtualViewport;
			}
		});
	}
});

describe("IRC split view viewport preview metadata", () => {
	it("distinguishes synthetic and explicit previews while preserving backing and tail alignment with IRC hidden or visible", () => {
		const width = 100;
		const syntheticLeaf: Component = {
			render: () => ["live-leaf-1", "live-leaf-2"],
			isTranscriptSettled: () => false,
			invalidate() {},
		};
		const syntheticContainer = new Container();
		syntheticContainer.addChild(fixed(["settled-history"]));
		syntheticContainer.addChild(syntheticLeaf);
		const explicitPreview: Component = {
			render: () => ["explicit-full"],
			isTranscriptSettled: () => false,
			renderTranscriptStatus: () => "explicit-compact",
			invalidate() {},
		};
		const explicitContainer = new Container();
		explicitContainer.addChild(explicitPreview);

		const mixed = new Container();
		mixed.addChild(syntheticContainer);
		mixed.addChild(explicitContainer);

		const cases: Array<{ label: string; pane: Component; backed: boolean; compactRows: number }> = [
			{ label: "simple leaf", pane: syntheticLeaf, backed: false, compactRows: 0 },
			{ label: "synthetic container", pane: syntheticContainer, backed: false, compactRows: 2 },
			{ label: "explicit preview container", pane: explicitContainer, backed: true, compactRows: 1 },
			{ label: "mixed previews", pane: mixed, backed: false, compactRows: 3 },
		];
		for (const { label, pane, backed, compactRows } of cases) {
			const split = new IrcSplitViewComponent(pane, new IrcObservationLedger(), sidebarTheme);
			const hidden = split.renderWithViewportAnchors(width);
			expect({
				label,
				backed: hidden.preview?.backed,
				alignTail: hidden.alignTail,
				rows: hidden.preview?.compact.length,
			}).toEqual({ label, backed, alignTail: true, rows: compactRows });

			split.setVisible(true);
			const visible = split.renderWithViewportAnchors(width);
			expect({
				label,
				backed: visible.preview?.backed,
				alignTail: visible.alignTail,
				rows: visible.preview?.compact.length,
			}).toEqual({ label, backed, alignTail: true, rows: compactRows });
		}
	});
});
