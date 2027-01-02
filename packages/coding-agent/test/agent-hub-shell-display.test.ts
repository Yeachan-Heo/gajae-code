import { beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { type Component, Markdown, visibleWidth } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { defaultMarkdownTheme } from "../../tui/test/test-themes";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import { addChatChild } from "../src/modes/utils/ui-helpers";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task";
import { EventBus } from "../src/utils/event-bus";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function translatedCellWidth(line: string): number {
	const stripped = Bun.stripANSI(line);
	const emoji = stripped.match(/\p{Extended_Pictographic}/gu)?.length ?? 0;
	return visibleWidth(line) - emoji;
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

const sizes: Array<[number, number]> = [
	[160, 48],
	[120, 30],
	[100, 24],
	[80, 24],
	[70, 24],
	[40, 12],
	[20, 6],
];

describe("Agent Hub shell real interface display", () => {
	beforeAll(() => resetSettingsForTest());

	async function createMode(cols: number, rows: number) {
		const dir = TempDir.createSync("@agent-hub-shell-display-");
		const auth = await AuthStorage.create(":memory:");
		const settings = Settings.isolated();
		const overrides = {
			"startup.quiet": true,
			"mouse.enabled": false,
			"statusLine.preset": "custom",
			"statusLine.leftSegments": ["model"],
			"statusLine.rightSegments": [],
		} as const;
		await initTheme(false, "unicode", false, "red-claw", "red-claw");
		await Settings.init({ inMemory: true, cwd: dir.path(), overrides });
		for (const [key, value] of Object.entries(overrides)) settings.set(key as never, value as never);
		const registry = new ModelRegistry(auth);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in bundled models");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Agent Hub shell display"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: registry,
		});
		const terminal = new VirtualTerminal(cols, rows, { isProcessTerminal: true });
		await terminal.flush();
		const bus = new EventBus();
		const mode = new InteractiveMode(
			session,
			"hub-shell-display-test",
			undefined,
			undefined,
			undefined,
			undefined,
			bus,
			{ platform: "linux" },
		);
		(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
		return {
			dir,
			auth,
			registry,
			session,
			terminal,
			bus,
			mode,
			async dispose() {
				mode.stop();
				await session.dispose();
				auth.close();
				registry.dispose();
				await dir.remove();
				resetSettingsForTest();
			},
		};
	}

	test("renders aligned CJK/emoji panes, dialogs and selectors at all target sizes and restores the baseline screen", async () => {
		for (const [cols, rows] of sizes) {
			const fixture = await createMode(cols, rows);
			const { mode, terminal, bus } = fixture;
			try {
				await mode.init();
				const doc = new Markdown(
					"MAIN-TRANSCRIPT-中文😀-0\n\nCJK 段落中文😀对齐测试内容足够长以便在窄屏中换行并验证边框和列位置保持正确。\n\nEMOJI 😀🚀 中文 mixed text",
					0,
					0,
					defaultMarkdownTheme,
				);
				addChatChild(mode, doc);
				mode.ui.requestRender();
				await terminal.waitForRender();
				const baseline = plain(terminal.getViewport());

				bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id: "child-1",
					agent: "executor",
					agentSource: "bundled",
					description: "Child 中文😀",
					status: "started",
					index: 0,
				});
				await Bun.sleep(1);
				mode.showSessionObserver("Sessions", "child-1");
				await waitFor(
					() => mode.ui.shellActive && terminal.alternateScreenActive,
					`shell active at ${cols}x${rows}`,
				);
				await terminal.waitForRender();

				const childViewport = terminal.getViewport();
				expect(childViewport).toHaveLength(rows);
				for (const line of childViewport) {
					expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(cols);
				}
				const childFrame = plain(childViewport).join("\n");
				if (cols >= 40) expect(childFrame).toContain("Agent Hub");
				expect(childFrame).toContain("Child 中文😀");
				if (cols >= 100) expect(childFrame).toContain("Main Session");

				terminal.sendInput("\u001b");
				await terminal.waitForRender();
				terminal.sendInput("\u001b");
				await terminal.waitForRender();
				const mainViewport = terminal.getViewport();
				expect(mainViewport).toHaveLength(rows);
				for (const line of mainViewport) {
					expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(cols);
				}
				const mainFrame = plain(mainViewport).join("\n");
				expect(mainFrame.trim().length).toBeGreaterThan(0);
				if (cols >= 40) expect(mainFrame).toMatch(/MAIN-TRANSCRIPT|中文|EMOJI/);
				if (cols >= 100) expect(mainFrame).toContain("MAIN-TRANSCRIPT-中文😀-0");
				if (cols >= 100) {
					const separators = plain(mainViewport)
						.map(line => {
							const index = line.indexOf("│");
							return index > 0 ? visibleWidth(line.slice(0, index)) : -1;
						})
						.filter(index => index > 0);
					if (separators.length > 1) expect(new Set(separators).size).toBe(1);
				}

				// Extension overlay and model selector both render inside the shell main pane.
				let overlayResult: string | undefined;
				const overlayPromise = mode
					.showHookCustom<string>(
						(_tui, _theme, _keybindings, done) => {
							const component: Component = {
								render(width: number) {
									return [
										`╭${"─".repeat(Math.max(1, width - 2))}╮`,
										"│ EXTENSION-OVERLAY 中文😀",
										`╰${"─".repeat(Math.max(1, width - 2))}╯`,
									];
								},
								invalidate() {},
								handleInput(data: string) {
									if (data === "\u001b") done("closed");
								},
							};
							return component;
						},
						{ overlay: true },
					)
					.then(value => {
						overlayResult = value;
						return value;
					});
				await terminal.waitForRender();
				const overlayFrame = terminal.getViewport();
				for (const line of overlayFrame) {
					expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(cols);
				}
				const overlayText = plain(overlayFrame).join("\n");
				if (cols >= 40) expect(overlayText).toContain("Agent Hub");
				if (cols >= 40) expect(overlayText).toContain("EXTENSION-OVERLAY 中文😀");
				terminal.sendInput("\u001b");
				await overlayPromise;
				expect(overlayResult).toBe("closed");
				await terminal.waitForRender();
				expect(plain(terminal.getViewport()).join("\n")).not.toContain("EXTENSION-OVERLAY");

				mode.showModelSelector();
				await terminal.waitForRender();
				const selectorFrame = terminal.getViewport();
				for (const line of selectorFrame) {
					expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(cols);
				}
				if (cols >= 40) expect(plain(selectorFrame).join("\n")).toContain("Agent Hub");
				terminal.sendInput("\u001b");
				await terminal.waitForRender();

				// Ctrl+S from Main enters the sidebar, and the next Ctrl+S closes the shell.
				terminal.sendInput("\u0013");
				await terminal.waitForRender();
				expect(mode.ui.shellActive).toBe(true);
				terminal.sendInput("\u0013");
				await waitFor(
					() => !mode.ui.shellActive && !terminal.alternateScreenActive,
					`shell closed at ${cols}x${rows}`,
				);
				await terminal.waitForRender();
				const restored = plain(terminal.getViewport());
				expect(restored).toEqual(baseline);
				const combined = [...plain(terminal.getScrollBuffer()), ...restored].join("\n");
				expect(combined).not.toContain("Agent Hub");
				expect(combined).not.toContain("EXTENSION-OVERLAY");
			} finally {
				await fixture.dispose();
			}
		}
	}, 60_000);
});
