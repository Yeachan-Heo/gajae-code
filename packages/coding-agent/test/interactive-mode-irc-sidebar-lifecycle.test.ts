import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { IrcSplitViewComponent } from "../src/modes/components/irc-sidebar";
import { EventController } from "../src/modes/controllers/event-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function getSplitView(mode: InteractiveMode): IrcSplitViewComponent {
	const split = mode.ui.children.find(
		(child): child is IrcSplitViewComponent => child instanceof IrcSplitViewComponent,
	);
	if (!split) throw new Error("IRC split view component is not registered on the TUI");
	return split;
}

describe("InteractiveMode IRC sidebar startup/reset lifecycle", () => {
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

	it("syncs availability at startup so the toggle opens the split with no live settings change", async () => {
		// Persisted settings (as if restored from a prior session), both enabled.
		mode.settings.set("irc.enabled", true);
		mode.settings.set("irc.sidebar.enabled", true);

		// init() must sync availability from persisted settings — no live setter fires.
		await mode.init();
		const split = getSplitView(mode);
		expect(split.visible).toBe(false); // enabled-but-closed

		// Without the startup sync this toggle is inert (the "inert Alt+I" regression).
		mode.toggleIrcSidebar();
		expect(split.visible).toBe(true);

		// A session reset (fork / handoff / new) closes the split...
		mode.resetIrcSidebarSession();
		expect(split.visible).toBe(false);

		// ...and its availability re-sync keeps the toggle live afterward, again with
		// no live settings change.
		mode.toggleIrcSidebar();
		expect(split.visible).toBe(true);
	});

	it("re-derives availability on reset after a settings change with no live callback", async () => {
		// Start disabled so the startup sync leaves the sidebar unavailable.
		mode.settings.set("irc.enabled", true);
		mode.settings.set("irc.sidebar.enabled", false);
		await mode.init();
		const split = getSplitView(mode);

		mode.toggleIrcSidebar();
		expect(split.visible).toBe(false); // inert while disabled

		// Enable the setting WITHOUT the live selector callback: availability is now
		// stale-false even though both predicates read true.
		mode.settings.set("irc.sidebar.enabled", true);
		mode.toggleIrcSidebar();
		expect(split.visible).toBe(false); // still inert until a sync runs

		// resetIrcSidebarSession() re-derives availability from current settings; drop
		// its sync and the toggle stays inert here.
		mode.resetIrcSidebarSession();
		mode.toggleIrcSidebar();
		expect(split.visible).toBe(true);
	});

	it.each(["saved", "refused", "rollback"])("shows the active IRC transcript after /clear: %s", async outcome => {
		await session.agent.emitExternalEvent(
			{ type: "message_end", message: { role: "user", content: "old chat before clear", timestamp: Date.now() } },
			{ awaitCanonical: true },
		);
		mode.settings.set("irc.enabled", true);
		mode.settings.set("irc.sidebar.enabled", true);
		await mode.init();
		mode.renderInitialMessages();
		expect(mode.captureIrcArrivalSnapshot()).toMatchObject({ panelVisible: false, sidebarAvailable: true });
		const transcript = () => Bun.stripANSI(mode.chatContainer.render(100).join("\n"));
		expect(transcript()).toContain("old chat before clear");

		const replyStarted = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		using _reply = vi.spyOn(session, "runEphemeralTurn").mockImplementationOnce(async () => {
			replyStarted.resolve();
			await releaseReply.promise;
			return { replyText: "retained reply", assistantMessage: createAssistantMessage("retained reply") };
		});
		const flushStarted = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flush = session.sessionManager.flush.bind(session.sessionManager);
		using _flush = vi.spyOn(session.sessionManager, "flush").mockImplementationOnce(async () => {
			flushStarted.resolve();
			await releaseFlush.promise;
			if (outcome === "rollback") throw new AggregateError([], "clear refused before root");
			await flush();
		});
		const append = session.sessionManager.appendCustomMessageEntry.bind(session.sessionManager);
		using _append = vi.spyOn(session.sessionManager, "appendCustomMessageEntry").mockImplementation((...args) => {
			if (outcome === "refused" && args[0] === "irc:autoreply") throw new Error("transcript_busy");
			return append(...args);
		});
		using dispatch = vi.spyOn(EventController.prototype, "handleEvent");
		const liveReplyPainted = Promise.withResolvers<void>();
		const paint = mode.addLiveIrcObservationToChat.bind(mode);
		using _paint = vi.spyOn(mode, "addLiveIrcObservationToChat").mockImplementation((record, arrival) => {
			const components = paint(record, arrival);
			if (record.kind === "autoreply") liveReplyPainted.resolve();
			return components;
		});

		const exchange = session.respondAsBackground({ from: "peer", message: "retained question" });
		let clear: Promise<void> | undefined;
		try {
			await replyStarted.promise;
			clear = mode.handleContextClearCommand();
			await flushStarted.promise;
			releaseReply.resolve();
			expect(await exchange).toEqual({ replyText: "retained reply" });
			await liveReplyPainted.promise;
			expect(transcript()).toContain("retained question");
			expect(transcript()).toContain("retained reply");
			releaseFlush.resolve();
			if (outcome === "refused") await expect(clear).rejects.toThrow("Could not save 1 IRC exchange");
			else if (outcome === "rollback") await expect(clear).rejects.toThrow("clear refused before root");
			else await clear;
			await session.awaitSessionSettlement();
			await Promise.all(dispatch.mock.results.map(result => result.value));

			const rendered = transcript();
			expect(rendered.match(/retained question/g) ?? []).toHaveLength(1);
			expect(rendered.match(/retained reply/g) ?? []).toHaveLength(outcome === "refused" ? 0 : 1);
			expect(rendered.includes("old chat before clear")).toBe(outcome === "rollback");
			expect(rendered.includes("Context cleared")).toBe(outcome === "saved");
		} finally {
			releaseReply.resolve();
			releaseFlush.resolve();
			await Promise.allSettled([exchange, clear]);
		}
	});

	it("shows transcript-only IRC records after reopening a cleared session", async () => {
		const manager = session.sessionManager;
		const file = manager.getSessionFile()!;
		manager.appendContextClearEntry({ sessionId: session.sessionId });
		manager.appendCustomMessageEntry(
			"irc:incoming",
			"stored question",
			true,
			{
				observationId: "archived-question",
				from: "peer",
				message: "stored question",
				excludeFromContext: true,
			},
			"agent",
			"archived-question",
		);
		manager.appendCustomMessageEntry(
			"irc:autoreply",
			"stored reply",
			true,
			{
				observationId: "archived-reply",
				to: "peer",
				reply: "stored reply",
				excludeFromContext: true,
			},
			"agent",
			"archived-reply",
		);
		manager.appendCustomMessageEntry("irc:incoming", "legacy question", true);
		manager.appendCustomMessageEntry("irc:autoreply", [{ type: "text", text: "legacy reply" }], true);
		await manager.ensureOnDisk();
		expect(await session.newSession()).toBe(true);
		expect(await session.switchSession(file)).toBe(true);
		await mode.init();
		mode.renderInitialMessages();

		const rendered = Bun.stripANSI(mode.chatContainer.render(100).join("\n"));
		expect(rendered.match(/stored question/g) ?? []).toHaveLength(1);
		expect(rendered.match(/stored reply/g) ?? []).toHaveLength(1);
		expect(rendered.match(/legacy question/g) ?? []).toHaveLength(1);
		expect(rendered.match(/legacy reply/g) ?? []).toHaveLength(1);
		expect(mode.ircLedger.getRecord("archived-question")).toBeUndefined();
		expect(mode.ircLedger.getRecord("archived-reply")).toBeUndefined();
	});

	const disabledCombinations: Array<{ ircEnabled: boolean; sidebarEnabled: boolean }> = [
		{ ircEnabled: true, sidebarEnabled: false },
		{ ircEnabled: false, sidebarEnabled: true },
		{ ircEnabled: false, sidebarEnabled: false },
	];
	for (const { ircEnabled, sidebarEnabled } of disabledCombinations) {
		it(`keeps the split unavailable and the toggle inert (irc.enabled=${ircEnabled}, irc.sidebar.enabled=${sidebarEnabled})`, async () => {
			mode.settings.set("irc.enabled", ircEnabled);
			mode.settings.set("irc.sidebar.enabled", sidebarEnabled);
			await mode.init();
			const split = getSplitView(mode);

			expect(split.visible).toBe(false);
			mode.toggleIrcSidebar();
			expect(split.visible).toBe(false);

			// A reset must not resurrect an unavailable sidebar either.
			mode.resetIrcSidebarSession();
			mode.toggleIrcSidebar();
			expect(split.visible).toBe(false);
		});
	}
});
