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
			it(`${toolName} streaming output shrinks without displacing transcript rows (${isProcessTerminal ? "process" : "virtual"})`, async () => {
				const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
				const tui = new TUI(terminal);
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
						{ content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") }] },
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

					tool.updateResult({ content: [{ type: "text", text: "finished" }] }, false);
					tui.requestRender();
					await terminal.waitForRender();
					const completed = plain(tool.render(80));
					expect(completed.length).toBeLessThan(streamingHeight);
					expect(plain(terminal.getViewport())).toEqual([...history, ...completed, "editor", "footer"].slice(-24));
					expect(plain(terminal.getScrollBuffer()).filter(line => line.startsWith("history-"))).toEqual(history);
					expect(plain(terminal.getViewport()).at(-3)).not.toBe("");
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
});
