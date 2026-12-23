import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { computeIrcWorkLaneWidths } from "@gajae-code/coding-agent/modes/components/irc-sidebar";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { addChatChild } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { Component } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

describe("InteractiveMode live tool tail settlement", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode | undefined;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@interactive-mode-tool-shrink-");
		await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "starReminder.enabled": false, "startup.quiet": true },
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			agentId: "0-Main",
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
	});

	afterEach(async () => {
		mode?.stop();
		mode = undefined;
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	for (const sidebarVisible of [false, true]) {
		it(`keeps shell history and a contiguous viewport through live tool settlement (sidebar=${sidebarVisible})`, async () => {
			const width = 100;
			const terminal = new VirtualTerminal(width, 24, { isProcessTerminal: true });
			const shellRows = Array.from({ length: 6 }, (_, i) => `shell-history-${i}`);
			terminal.write(`${shellRows.join("\r\n")}\r\n`);
			await terminal.flush();

			mode = new InteractiveMode(session, "test");
			mode.ui.terminal = terminal;
			await mode.init();
			await terminal.waitForRender();
			if (sidebarVisible) {
				mode.toggleIrcSidebar();
				await terminal.waitForRender();
			}
			expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(sidebarVisible);

			const history = Array.from({ length: 36 }, (_, i) => `history-${i}`);
			const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, mode.ui);
			try {
				addChatChild(mode, fixed(history));
				addChatChild(mode, tool);
				mode.ui.requestRender();
				await terminal.waitForRender();

				tool.updateResult(
					{ content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `stream-${i}`).join("\n") }] },
					true,
				);
				mode.ui.requestRender();
				await terminal.waitForRender();
				const streamingScrollback = plain(terminal.getScrollBuffer()).slice(0, -terminal.rows);
				expect(streamingScrollback.some(line => line.includes("stream-"))).toBe(false);
				expect(streamingScrollback.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);

				tool.updateResult({ content: [{ type: "text", text: "finished" }] }, false);
				mode.ui.requestRender();
				await terminal.waitForRender();

				const leftWidth = computeIrcWorkLaneWidths(width, sidebarVisible).leftWidth;
				const viewport = plain(terminal.getViewport());
				const viewportLeft = viewport.map(line => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line));
				const history35Index = viewportLeft.indexOf("history-35");
				expect(history35Index).toBeGreaterThanOrEqual(0);
				const afterHistory = viewportLeft.slice(history35Index + 1);
				const nextContentIndex = afterHistory.findIndex(line => line.trim().length > 0);
				expect(nextContentIndex).toBe(1);
				expect(afterHistory[nextContentIndex]).toContain("✔ Bash");
				expect(viewportLeft.join("\n")).toContain("finished");
				expect(viewportLeft.some(line => line.includes("stream-"))).toBe(false);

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
			}
		});
	}

	for (const sidebarVisible of [false, true]) {
		it(`pins an unfinished bash start row ahead of growing answers and appends its result after them (sidebar=${sidebarVisible})`, async () => {
			const width = 100;
			const terminal = new VirtualTerminal(width, 24, { isProcessTerminal: true });
			const shellRows = Array.from({ length: 6 }, (_, i) => `shell-history-${i}`);
			terminal.write(`${shellRows.join("\r\n")}\r\n`);
			await terminal.flush();

			mode = new InteractiveMode(session, "test");
			mode.ui.terminal = terminal;
			await mode.init();
			await terminal.waitForRender();
			if (sidebarVisible) {
				mode.toggleIrcSidebar();
				await terminal.waitForRender();
			}
			expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(sidebarVisible);

			const leftWidth = computeIrcWorkLaneWidths(width, sidebarVisible).leftWidth;
			const left = (line: string) => (sidebarVisible ? line.slice(0, leftWidth).trimEnd() : line);
			const readCombined = () => {
				const scrollback = plain(terminal.getScrollBuffer()).slice(0, -terminal.rows).map(left);
				const viewport = plain(terminal.getViewport()).map(left);
				return { combined: [...scrollback, ...viewport] };
			};

			const answerLines = Array.from({ length: 60 }, (_, i) => `answer-${i}`);
			let answerCount = 0;
			const answer: Component = {
				render: () => answerLines.slice(0, answerCount),
				invalidate() {},
			};
			const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, mode.ui);
			try {
				addChatChild(mode, tool);
				addChatChild(mode, answer);

				for (let step = 1; step <= 6; step++) {
					const preview = Array.from({ length: 40 }, (_, i) => `partial-preview-${step}-${i}`).join("\n");
					tool.updateResult({ content: [{ type: "text", text: preview }] }, true);
					answerCount = step * 10;
					mode.ui.requestRender();
					await terminal.waitForRender();

					const { combined } = readCombined();
					expect(combined.filter(line => line.startsWith("answer-"))).toEqual(answerLines.slice(0, answerCount));
					expect(combined.some(line => line.includes("partial-preview-"))).toBe(false);
					expect(combined.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);
				}

				tool.updateResult({ content: [{ type: "text", text: "bash-finished-ok" }] }, false);
				mode.ui.requestRender();
				await terminal.waitForRender();

				const { combined } = readCombined();
				expect(combined.filter(line => line.startsWith("answer-"))).toEqual(answerLines);
				expect(combined.filter(line => line.startsWith("shell-history-"))).toEqual(shellRows);
				expect(combined.filter(line => line.includes("bash-finished-ok"))).toHaveLength(1);
				const resultIndex = combined.findIndex(line => line.includes("bash-finished-ok"));
				const lastAnswerIndex = combined.indexOf("answer-59");
				expect(lastAnswerIndex).toBeGreaterThanOrEqual(0);
				expect(resultIndex).toBeGreaterThan(lastAnswerIndex);
				expect(combined.some(line => line.includes("partial-preview-"))).toBe(false);
			} finally {
				tool.dispose();
			}
		});
	}
});
