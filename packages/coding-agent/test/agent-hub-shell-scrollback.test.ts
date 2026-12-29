import { beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import type { Component } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import { addChatChild } from "../src/modes/utils/ui-helpers";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

describe("Agent Hub shell scrollback integration", () => {
	beforeAll(() => resetSettingsForTest());

	test("live Main pane output drains once after resizing and closing, and a synchronous stop still drains", async () => {
		const dir = TempDir.createSync("@agent-hub-shell-scrollback-");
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
				initialState: { model, systemPrompt: ["Agent Hub shell scrollback integration"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: registry,
		});
		const terminal = new VirtualTerminal(120, 30, { isProcessTerminal: true });
		terminal.write("shell-history-0\r\nshell-history-1\r\n");
		await terminal.flush();
		const mode = new InteractiveMode(
			session,
			"hub-shell-test",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ platform: "linux" },
		);
		(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
		let stopped = false;
		const combined = (): string[] => {
			const all = plain(terminal.getScrollBuffer());
			return [...all.slice(0, -terminal.rows), ...plain(terminal.getViewport())];
		};
		const waitForShell = (active: boolean) =>
			waitFor(() => mode.ui.shellActive === active && terminal.alternateScreenActive === active, `shell ${active}`);
		try {
			await mode.init();
			addChatChild(mode, fixed(Array.from({ length: 20 }, (_, index) => `hist-${index}`)));
			mode.ui.requestRender();
			await terminal.waitForRender();

			mode.showSessionObserver();
			await waitForShell(true);
			await terminal.waitForRender();
			expect(plain(terminal.getViewport()).join("\n")).toContain("Agent Hub");

			addChatChild(mode, fixed(Array.from({ length: 8 }, (_, index) => `whileopen-${index}`)));
			mode.ui.requestRender();
			await terminal.waitForRender();
			terminal.resize(140, 24);
			mode.ui.requestResizeRender();
			await terminal.waitForRender();
			addChatChild(mode, fixed(Array.from({ length: 4 }, (_, index) => `afterresize-${index}`)));
			mode.ui.requestRender();
			await terminal.waitForRender();

			terminal.sendInput("\u0013");
			await waitForShell(false);
			await terminal.waitForRender();
			const afterClose = combined();
			expect(afterClose.filter(line => line === "shell-history-0")).toHaveLength(1);
			expect(afterClose.filter(line => line === "shell-history-1")).toHaveLength(1);
			expect(afterClose.filter(line => line.includes("Agent Hub"))).toEqual([]);
			expect(afterClose.filter(line => line.startsWith("hist-"))).toEqual(
				Array.from({ length: 20 }, (_, index) => `hist-${index}`),
			);
			expect(afterClose.filter(line => line.startsWith("whileopen-"))).toEqual(
				Array.from({ length: 8 }, (_, index) => `whileopen-${index}`),
			);
			expect(afterClose.filter(line => line.startsWith("afterresize-"))).toEqual(
				Array.from({ length: 4 }, (_, index) => `afterresize-${index}`),
			);

			// Re-open, queue Main output, and stop while the shell is active: the
			// synchronous postmortem path must restore the screen and drain rows once.
			mode.showSessionObserver();
			await waitForShell(true);
			await terminal.waitForRender();
			addChatChild(mode, fixed(Array.from({ length: 3 }, (_, index) => `final-${index}`)));
			mode.ui.requestRender();
			mode.stop();
			stopped = true;
			await terminal.flush();
			const afterStop = combined();
			expect(afterStop.filter(line => line.includes("Agent Hub"))).toEqual([]);
			expect(afterStop.filter(line => line.startsWith("final-"))).toEqual(
				Array.from({ length: 3 }, (_, index) => `final-${index}`),
			);
		} finally {
			if (!stopped) mode.stop();
			await session.dispose();
			auth.close();
			registry.dispose();
			await dir.remove();
			resetSettingsForTest();
		}
	}, 60_000);
});
