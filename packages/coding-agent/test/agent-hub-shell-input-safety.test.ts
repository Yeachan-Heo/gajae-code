import { beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task";
import { EventBus } from "../src/utils/event-bus";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

describe("Agent Hub shell input safety", () => {
	beforeAll(() => resetSettingsForTest());

	test("approval prompt on hidden Main receives no child-pane keys and is answerable on return", async () => {
		const dir = TempDir.createSync("@agent-hub-shell-input-safety-");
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
				initialState: { model, systemPrompt: ["Agent Hub shell input safety"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: registry,
		});
		const terminal = new VirtualTerminal(120, 30, { isProcessTerminal: true });
		await terminal.flush();
		const bus = new EventBus();
		const mode = new InteractiveMode(
			session,
			"hub-shell-input-safety-test",
			undefined,
			undefined,
			undefined,
			undefined,
			bus,
			{ platform: "linux" },
		);
		(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
		const stopped = false;
		try {
			await mode.init();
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
			await waitFor(() => mode.ui.shellActive && terminal.alternateScreenActive, "shell active on child");
			await terminal.waitForRender();
			expect(plain(terminal.getViewport()).join("\n")).not.toContain("Approve hidden action");

			let approval = "pending";
			const approvalPromise = mode
				.showHookConfirm("Approve hidden action", "Allow the hidden prompt?")
				.then(value => {
					approval = String(value);
					return value;
				});
			await terminal.waitForRender();
			const hiddenFrame = plain(terminal.getViewport()).join("\n");
			expect(hiddenFrame).toContain("Main needs input");
			expect(hiddenFrame).not.toContain("Approve hidden action");
			expect(hiddenFrame).toContain("Child 中文😀");

			for (const key of [
				"\r",
				"y",
				"\u001b",
				"\u001b[A",
				"\u001b[B",
				"\u001b[200~pasted-text\u001b[201~",
				"\u0003",
			]) {
				terminal.sendInput(key);
				await Bun.sleep(2);
				await terminal.waitForRender();
				expect(mode.ui.shellActive).toBe(true);
				expect(approval).toBe("pending");
				expect(mode.hookSelector).toBeDefined();
				expect(mode.editor.getText()).toBe("");
			}

			terminal.sendInput("\u001b");
			await terminal.waitForRender();
			const mainFrame = plain(terminal.getViewport()).join("\n");
			expect(mainFrame).toContain("Approve hidden action");
			expect(mainFrame).toContain("Allow the hidden prompt?");
			expect(mainFrame).not.toContain("Main needs input");
			expect(mode.editor.getText()).toBe("");

			terminal.sendInput("\u001b[B");
			await terminal.waitForRender();
			terminal.sendInput("\u001b[A");
			await terminal.waitForRender();
			terminal.sendInput("\r");
			await approvalPromise;
			await terminal.waitForRender();
			expect(approval).toBe("true");
			expect(mode.hookSelector).toBeUndefined();
			expect(mode.editor.getText()).toBe("");

			terminal.sendInput("\u0013");
			await terminal.waitForRender();
			expect(mode.ui.shellActive).toBe(true);
			terminal.sendInput("\u0013");
			await waitFor(() => !mode.ui.shellActive && !terminal.alternateScreenActive, "shell closed");
			await terminal.waitForRender();
			expect(plain(terminal.getViewport()).join("\n")).not.toContain("Approve hidden action");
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
