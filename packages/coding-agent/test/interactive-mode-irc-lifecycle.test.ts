import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

describe("InteractiveMode IRC startup/reset lifecycle", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-irc-lifecycle-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "starReminder.enabled": false } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		}

		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("registers the transcript directly and preserves it through a session reset", async () => {
		vi.spyOn(mode.ui, "start").mockImplementation(() => {});
		await mode.init();
		expect(mode.ui.children).toContain(mode.chatContainer);
		const root = [...mode.ui.children];
		mode.resetIrcSession();
		expect(mode.ui.children).toEqual(root);
	});

	it("resets history ownership and re-arms the one-shot live Hub hint", () => {
		const message = {
			observationId: "before-reset",
			kind: "incoming" as const,
			from: "peer",
			to: "you",
			text: "full body stays in Hub",
			timestamp: 0,
		};
		const arrival = { resolvedToggleKey: "Ctrl+I" };
		const render = () => Bun.stripANSI(mode.chatContainer.render(100).join("\n"));
		mode.ircLedger.observe(message);
		mode.addLiveIrcObservationToChat(message, arrival);
		mode.addLiveIrcObservationToChat({ ...message, observationId: "second" }, arrival);
		expect(render().match(/opens Agent Hub: IRC/g)).toHaveLength(1);
		expect(render()).not.toContain(message.text);

		mode.resetIrcSession();
		expect(mode.ircLedger.getHistoryRecords()).toEqual([]);
		expect(mode.ircLedger.observe(message)).toBeUndefined();
		mode.chatContainer.clear();
		mode.addLiveIrcObservationToChat({ ...message, observationId: "after-reset" }, arrival);
		expect(render()).toContain("Ctrl+I opens Agent Hub: IRC");
	});

	it("routes the IRC keybinding to Agent Hub before and after reset", async () => {
		vi.spyOn(mode.ui, "start").mockImplementation(() => {});
		await mode.init();
		const showHub = vi.spyOn(mode, "showSessionObserver").mockImplementation(() => {});
		mode.editor.handleInput("\x1bi");
		// Let the action registry release its asynchronous execution guard.
		await Bun.sleep(0);
		expect(showHub).toHaveBeenCalledWith("IRC");
		mode.resetIrcSession();
		showHub.mockClear();
		mode.editor.handleInput("\x1bi");
		await Promise.resolve();
		expect(showHub).toHaveBeenCalledWith("IRC");
	});
});
