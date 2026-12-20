import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { initTheme } from "../../../src/modes/theme/theme";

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
		it(`default settings leave no gap after tool output grows past the viewport and collapses (${isProcessTerminal ? "process" : "virtual"} terminal)`, async () => {
			const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
			const shellRows = Array.from({ length: 6 }, (_, i) => `shell-history-${i}`);
			terminal.write(`${shellRows.join("\r\n")}\r\n`);
			await terminal.flush();
			const tui = new TUI(terminal);
			const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
			const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
			const footer = fixed(["editor", "footer"]);
			tui.addChild(fixed(history));
			tui.addChild(tool);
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
				expect(tool.render(80).length).toBeGreaterThan(6);
				const streamingViewport = plain(terminal.getViewport());
				expect(streamingViewport.at(-2)).toBe("editor");
				expect(streamingViewport.at(-1)).toBe("footer");

				tool.updateResult({ content: [{ type: "text", text: "finished" }] }, false);
				tui.requestRender();
				await terminal.waitForRender();
				const completed = plain(tool.render(80));
				const viewport = plain(terminal.getViewport());
				expect(viewport).toEqual([...history, ...completed, "editor", "footer"].slice(-24));
				expect(viewport.at(-3)).not.toBe("");
				const scrollBuffer = plain(terminal.getScrollBuffer());
				expect(scrollBuffer.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);
				expect(scrollBuffer.filter(line => line.startsWith("history-"))).toEqual(history);
			} finally {
				tool.dispose();
				tui.stop();
			}
		});
	}
});
