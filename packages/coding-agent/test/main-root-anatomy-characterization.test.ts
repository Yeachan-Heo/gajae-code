import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { HookSelectorComponent } from "@gajae-code/coding-agent/modes/components/hook-selector";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

describe("main root anatomy and dialog mount/focus characterization", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let terminal: VirtualTerminal;

	beforeAll(async () => {
		await initTheme(false, "unicode", false, "red-claw", "red-claw");
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@main-root-anatomy-");
		const overrides = {
			"startup.quiet": true,
			"mouse.enabled": false,
			"starReminder.enabled": false,
			"statusLine.preset": "custom",
			"statusLine.leftSegments": ["model"],
			"statusLine.rightSegments": [],
		} as const;
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides });
		authStorage = await AuthStorage.create(":memory:");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const settings = Settings.isolated();
		for (const [key, value] of Object.entries(overrides)) settings.set(key as never, value as never);
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Main root anatomy characterization"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		terminal = new VirtualTerminal(80, 16, { isProcessTerminal: true });
		mode = new InteractiveMode(session, "anatomy", undefined, undefined, undefined, undefined, undefined, {
			platform: "linux",
		});
		(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
		await mode.init();
		await terminal.waitForRender();
	});

	afterEach(async () => {
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		await tempDir?.remove();
		resetSettingsForTest();
	});

	test("root children keep the documented direct-child order, anchor, pinned boundary and initial focus", () => {
		expect(mode.ui.children).toEqual([
			mode.chatContainer,
			mode.pendingMessagesContainer,
			mode.statusContainer,
			mode.todoContainer,
			mode.btwContainer,
			mode.statusLine,
			mode.hookWidgetContainerAbove,
			mode.editorContainer,
			mode.petFloorContainer,
			mode.hookWidgetContainerBelow,
		]);
		expect(mode.ui.getViewportAnchorComponent()).toBe(mode.chatContainer);
		expect(mode.editorContainer.children).toEqual([mode.editor]);
		expect(mode.ui.getFocusedComponent()).toBe(mode.editor);
	});

	test("selector mounts into the composer slot, takes focus and restores editor focus on Escape", async () => {
		mode.showModelSelector();
		await waitFor(
			() => mode.editorContainer.children.length === 1 && mode.editorContainer.children[0] !== mode.editor,
			"model selector to mount",
		);
		const selector = mode.editorContainer.children[0];
		expect(mode.ui.getFocusedComponent()).not.toBe(mode.editor);
		expect(mode.ui.getFocusedComponent()).not.toBeNull();
		expect(selector).toBeDefined();
		terminal.sendInput("\u001b");
		await waitFor(
			() => mode.editorContainer.children.length === 1 && mode.editorContainer.children[0] === mode.editor,
			"model selector to unmount",
		);
		await waitFor(() => mode.ui.getFocusedComponent() === mode.editor, "editor focus to restore");
		expect(mode.editorContainer.children).toEqual([mode.editor]);
	});

	test("hook approval, input and editor dialogs mount in the composer slot, take focus and restore it", async () => {
		const approval = mode.showHookConfirm("Approve tool?", "Allow this action?");
		await waitFor(() => mode.editorContainer.children[0] instanceof HookSelectorComponent, "approval to mount");
		expect(mode.ui.getFocusedComponent()).toBe(mode.hookSelector ?? null);
		terminal.sendInput("\r");
		expect(await approval).toBe(true);
		await waitFor(() => mode.editorContainer.children[0] === mode.editor, "approval to unmount");
		await waitFor(() => mode.ui.getFocusedComponent() === mode.editor, "approval editor focus to restore");

		const input = mode.showHookInput("Label", "value");
		await waitFor(() => mode.editorContainer.children[0] === mode.hookInput, "hook input to mount");
		expect(mode.ui.getFocusedComponent()).toBe(mode.hookInput ?? null);
		mode.hookInput!.handleInput("x");
		mode.hookInput!.handleInput("\r");
		expect(await input).toBe("x");
		await waitFor(() => mode.editorContainer.children[0] === mode.editor, "hook input to unmount");
		await waitFor(() => mode.ui.getFocusedComponent() === mode.editor, "hook input editor focus to restore");

		const editor = mode.showHookEditor("Note", undefined, undefined, { promptStyle: true });
		await waitFor(() => mode.editorContainer.children[0] === mode.hookEditor, "hook editor to mount");
		expect(mode.ui.getFocusedComponent()).toBe(mode.hookEditor ?? null);
		mode.hookEditor!.handleInput("y");
		mode.hookEditor!.handleInput("\r");
		expect(await editor).toBe("y");
		await waitFor(() => mode.editorContainer.children[0] === mode.editor, "hook editor to unmount");
		await waitFor(() => mode.ui.getFocusedComponent() === mode.editor, "hook editor focus to restore");
	});
});
