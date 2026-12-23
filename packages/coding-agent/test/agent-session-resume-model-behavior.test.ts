import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

// Coverage for `session.resumeModelBehavior`: by default (`keepSessionModel`),
// resuming a session restores the model the session last used, even if the
// global default model has since changed. With `useCurrentDefault`, resume
// instead picks up whatever `modelRoles.default` currently resolves to.
describe("AgentSession switchSession resumeModelBehavior", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let targetSession: AgentSession | undefined;
	let modelRegistry: ModelRegistry;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-resume-model-behavior-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (targetSession) {
			await targetSession.dispose();
			targetSession = undefined;
		}
		if (session) {
			await session.dispose();
		}
		authStorage.close();
		tempDir.removeSync();
	});

	async function createPersistedTarget(model: Model, settings: Settings): Promise<string> {
		targetSession = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		// Record the saved model without a concrete user selection: that transaction
		// clears the shared `modelProfile.default` these resume scenarios rely on.
		await targetSession.setModel(model, "default", { cause: "restore" });
		targetSession.agent.appendMessage({ role: "user", content: "saved resume message", timestamp: Date.now() });
		targetSession.setConfiguredModelChain("default", [`${model.provider}/${model.id}`], "legacy_session");
		const sessionFile = targetSession.sessionFile;
		if (!sessionFile) throw new Error("Expected persisted target session");
		await targetSession.sessionManager.ensureOnDisk();
		await targetSession.sessionManager.flush();
		return sessionFile;
	}

	it("keeps the session's saved model by default when the global default changes", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } });
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });

		await session.setModel(sonnet);
		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await session.sessionManager.flush();

		// Global default changes after the session was recorded.
		settings.setModelRole("default", "anthropic/claude-opus-4-8");

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
	});

	it("adopts the currently configured default model when resumeModelBehavior is useCurrentDefault", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } });
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });

		await session.setModel(sonnet);
		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await session.sessionManager.flush();

		settings.setModelRole("default", "anthropic/claude-opus-4-8");
		settings.set("session.resumeModelBehavior", "useCurrentDefault");

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(opus.id);
	});

	it("retains a session-only active profile when useCurrentDefault reloads its runtime defaults", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } });
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });

		await session.setModel(sonnet);
		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		await session.sessionManager.flush();

		settings.override("modelRoles", { default: "anthropic/claude-opus-4-8" });
		settings.set("session.resumeModelBehavior", "useCurrentDefault");
		session.setActiveModelProfile("codex-medium");

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(opus.id);
		expect(session.getActiveModelProfile()).toBe("codex-medium");
	});
	it("clears predecessor session-only profile roles and uninstalled durable markers before a cross-file current default", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "useCurrentDefault",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		settings.override("modelRoles", { default: `${opus.provider}/${opus.id}` });
		settings.override("task.agentModelOverrides", { executor: `${opus.provider}/${opus.id}` });
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getOverride("modelRoles")).toEqual({});
		expect(settings.get("modelRoles")).toEqual({ default: `${sonnet.provider}/${sonnet.id}` });
		expect(settings.getOverride("task.agentModelOverrides")).toEqual({});
		expect(settings.get("task.agentModelOverrides")?.executor).toBeUndefined();

		// A later durable default change must win instead of being shadowed by the
		// cleaned-up profile's former runtime value.
		settings.setGlobalModelRole("default", `${opus.provider}/${opus.id}`);
		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(opus.id);
	});

	it("keeps durable roles and existing durable agent overrides responsive after cross-file profile cleanup", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sonnetSelector = `${sonnet.provider}/${sonnet.id}`;
		const opusSelector = `${opus.provider}/${opus.id}`;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "useCurrentDefault",
			modelRoles: { image: sonnetSelector, reviewer: sonnetSelector },
			"task.agentModelOverrides": { executor: sonnetSelector, critic: sonnetSelector },
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		// The profile installs `image` and `executor` over durable baselines, while
		// `reviewer` and `critic` are durable keys it never installed.
		settings.override("modelRoles", { default: opusSelector, image: opusSelector });
		settings.override("task.agentModelOverrides", { executor: opusSelector });
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default", "image"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getOverride("modelRoles")).toEqual({});
		expect(settings.getOverride("task.agentModelOverrides")).toEqual({});
		expect(settings.get("modelRoles").reviewer).toBe(sonnetSelector);
		expect(settings.get("modelRoles").image).toBe(sonnetSelector);
		expect(settings.get("task.agentModelOverrides").executor).toBe(sonnetSelector);
		expect(settings.get("task.agentModelOverrides").critic).toBe(sonnetSelector);

		// Later durable edits must not be shadowed by stale profile runtime values.
		settings.setGlobalModelRole("reviewer", opusSelector);
		settings.setGlobalModelRole("image", opusSelector);
		settings.set("task.agentModelOverrides", { executor: opusSelector, critic: opusSelector });
		expect(settings.get("modelRoles").reviewer).toBe(opusSelector);
		expect(settings.get("modelRoles").image).toBe(opusSelector);
		expect(session.resolveRoleModelWithThinking("reviewer").model?.id).toBe(opus.id);
		expect(settings.get("task.agentModelOverrides").executor).toBe(opusSelector);
		expect(settings.get("task.agentModelOverrides").critic).toBe(opusSelector);
		expect(session.getAgentModelOverrides()).toEqual({ executor: opusSelector, critic: opusSelector });
	});

	it("preserves runtime and registry-owned role layers across cross-file profile cleanup", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sonnetSelector = `${sonnet.provider}/${sonnet.id}`;
		const opusSelector = `${opus.provider}/${opus.id}`;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "useCurrentDefault",
			modelRoles: { summarizer: sonnetSelector },
			"task.agentModelOverrides": { planner: sonnetSelector },
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		vi.spyOn(modelRegistry, "getConfiguredModelBindings").mockReturnValue({
			modelRoles: { image: opusSelector },
			agentModelOverrides: { architect: opusSelector },
		});
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		settings.override("modelRoles", {
			default: opusSelector,
			designer: opusSelector,
			image: opusSelector,
			reviewer: sonnetSelector,
		});
		settings.override("task.agentModelOverrides", {
			executor: opusSelector,
			architect: opusSelector,
			critic: sonnetSelector,
		});
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default", "designer", "image"], ["executor", "architect"], sonnet, {
			modelRoles: { designer: sonnetSelector },
			agentModelOverrides: { executor: sonnetSelector },
		});

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getOverride("modelRoles")).toEqual({
			designer: sonnetSelector,
			image: opusSelector,
			reviewer: sonnetSelector,
		});
		expect(settings.getOverride("task.agentModelOverrides")).toEqual({
			executor: sonnetSelector,
			architect: opusSelector,
			critic: sonnetSelector,
		});
		expect(settings.get("modelRoles").summarizer).toBe(sonnetSelector);
		expect(settings.get("task.agentModelOverrides").planner).toBe(sonnetSelector);

		// Runtime and registry-owned layers stay authoritative, while durable-only
		// keys continue to follow later durable edits.
		settings.setGlobalModelRole("summarizer", opusSelector);
		settings.setGlobalModelRole("designer", opusSelector);
		settings.set("task.agentModelOverrides", { planner: opusSelector, executor: opusSelector });
		expect(settings.get("modelRoles").summarizer).toBe(opusSelector);
		expect(settings.get("modelRoles").designer).toBe(sonnetSelector);
		expect(settings.get("task.agentModelOverrides").planner).toBe(opusSelector);
		expect(settings.get("task.agentModelOverrides").executor).toBe(sonnetSelector);
	});

	it("clears a saved profile marker when its runtime layer is removed during cross-file resume", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[`${sonnet.provider}/${sonnet.id}`],
			"profile-activation",
			"codex-medium",
		);
		await targetSession!.sessionManager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		settings.override("modelRoles", { default: `${opus.provider}/${opus.id}` });
		settings.override("task.agentModelOverrides", { executor: `${opus.provider}/${opus.id}` });
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getOverride("task.agentModelOverrides")).toEqual({});
	});

	it("retains a matching durable profile's runtime role layer across a cross-file resume", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "useCurrentDefault",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const modelRoles = { default: `${sonnet.provider}/${sonnet.id}`, planner: `${opus.provider}/${opus.id}` };
		const agentModelOverrides = { executor: `${opus.provider}/${opus.id}` };
		settings.override("modelRoles", modelRoles);
		settings.override("task.agentModelOverrides", agentModelOverrides);
		session.setActiveModelProfile("opus-codex");
		session.noteProfileInstalledOverrides(["default", "planner"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.getActiveModelProfile()).toBe("opus-codex");
		expect(settings.getOverride("modelRoles")).toEqual(modelRoles);
		expect(settings.getOverride("task.agentModelOverrides")).toEqual(agentModelOverrides);
	});

	it("retains a matching durable profile's runtime role layer across a preserved-selection cross-file resume", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sonnetSelector = `${sonnet.provider}/${sonnet.id}`;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[sonnetSelector],
			"model_selection",
			"session-local-preserved-global-profile",
		);
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const modelRoles = { default: sonnetSelector, planner: `${opus.provider}/${opus.id}` };
		const agentModelOverrides = { executor: `${opus.provider}/${opus.id}` };
		settings.override("modelRoles", modelRoles);
		settings.override("task.agentModelOverrides", agentModelOverrides);
		session.setActiveModelProfile("opus-codex");
		session.noteProfileInstalledOverrides(["default", "planner"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getActiveModelProfile()).toBe("opus-codex");
		expect(settings.getOverride("modelRoles")).toEqual(modelRoles);
		expect(settings.getOverride("task.agentModelOverrides")).toEqual(agentModelOverrides);
	});

	it("restores predecessor profile state when target current-default resolution fails", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"session.resumeModelBehavior": "useCurrentDefault",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const modelRolesOverride = { default: `${opus.provider}/${opus.id}` };
		const agentOverridesOverride = { executor: `${opus.provider}/${opus.id}` };
		settings.override("modelRoles", modelRolesOverride);
		settings.override("task.agentModelOverrides", agentOverridesOverride);
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default"], ["executor"], sonnet);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([]);

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(session.getActiveModelProfile()).toBe("codex-medium");
		expect(settings.getOverride("modelRoles")).toEqual(modelRolesOverride);
		expect(settings.getOverride("task.agentModelOverrides")).toEqual(agentOverridesOverride);
		expect(session.getProfileInstalledOverrideKeys()).toEqual({
			modelRoles: ["default"],
			agentModelOverrides: ["executor"],
		});
	});

	it("does not recover the durable preset when useCurrentDefault cannot resolve the live default", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol")!;
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "codex-medium",
			"session.resumeModelBehavior": "useCurrentDefault",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		settings.setModelRole("default", "unknown-provider/unknown-model");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([codex]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([codex]);
		const notice = vi.spyOn(session, "emitNotice");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(session.getDefaultFallbackRuntimeState().chain).not.toMatchObject({
			origin: "runtime",
			identity: "codex-medium",
		});
		expect(notice).not.toHaveBeenCalledWith(
			"warning",
			"Saved session model is no longer registered; restored the durable default preset instead.",
			"fallback",
		);
	});

	it("preserves an unknown identity-bearing saved chain and recovered runtime fallback across different-file cleanup", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const codex = getBundledModel("openai-codex", "gpt-6.2-sol")!;
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "codex-medium",
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[`${sonnet.provider}/${sonnet.id}`],
			"profile-activation",
			"removed-profile",
		);
		await targetSession!.sessionManager.ensureOnDisk();

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const getAvailable = vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([codex]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([codex]);
		const setConfiguredChain = vi.spyOn(session, "setConfiguredModelChain");
		const ensureOnDisk = vi.spyOn(session.sessionManager, "ensureOnDisk");
		const notice = vi.spyOn(session, "emitNotice");

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.model?.id).toBe(codex.id);
		expect(session.getConfiguredModelChainState("default")).toEqual({
			entries: [`${sonnet.provider}/${sonnet.id}`],
			origin: "profile-activation",
			identity: "removed-profile",
			explicitHead: true,
		});
		expect(session.getDefaultFallbackRuntimeState().chain).toMatchObject({
			entries: [`${codex.provider}/${codex.id}:low`],
			origin: "runtime",
			identity: "codex-medium",
		});
		expect(setConfiguredChain).not.toHaveBeenCalled();
		expect(notice).toHaveBeenCalledWith(
			"warning",
			"Saved session model is no longer registered; restored the durable default preset instead.",
			"fallback",
		);
		const commitOrder = ensureOnDisk.mock.invocationCallOrder.at(-1);
		const warningOrder = notice.mock.invocationCallOrder.at(-1);
		if (commitOrder === undefined || warningOrder === undefined) throw new Error("Expected commit and warning calls");
		expect(commitOrder).toBeLessThan(warningOrder);

		const recoveredRuntimeState = session.getDefaultFallbackRuntimeState();
		await targetSession!.dispose();
		targetSession = undefined;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const failedSessionFile = await createPersistedTarget(opus, settings);
		getAvailable.mockReturnValue([]);

		expect(await session.switchSession(failedSessionFile)).toBe(false);
		expect(session.getDefaultFallbackRuntimeState()).toEqual(recoveredRuntimeState);
	});

	it.each([
		"user",
		"registry",
	] as const)("rolls back without durable fallback when the %s durable profile has an unresolved qualified executor", async source => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol")!;
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const profile: ModelProfileDefinition = {
			name: `${source}-resume-unresolved-executor`,
			requiredProviders: ["openai-codex"],
			modelMapping: {
				default: `${codex.provider}/${codex.id}`,
				executor: "openai-codex/missing-executor",
			},
			source,
		};
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": profile.name,
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[`${sonnet.provider}/${sonnet.id}`],
			"profile-activation",
			"removed-profile",
		);
		await targetSession!.sessionManager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([codex]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([codex]);
		vi.spyOn(modelRegistry, "getModelProfiles").mockReturnValue(new Map([[profile.name, profile]]));
		vi.spyOn(modelRegistry, "getModelProfile").mockImplementation(name =>
			name === profile.name ? profile : undefined,
		);
		const notice = vi.spyOn(session, "emitNotice");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getDefaultFallbackRuntimeState().chain).not.toMatchObject({
			origin: "runtime",
			identity: profile.name,
		});
		expect(notice).not.toHaveBeenCalledWith(
			"warning",
			"Saved session model is no longer registered; restored the durable default preset instead.",
			"fallback",
		);
		expect(notice).toHaveBeenCalledWith(
			"error",
			expect.stringContaining("durable default preset resolution failed"),
			"fallback",
		);
		expect(notice).not.toHaveBeenCalledWith("error", expect.stringContaining("missing-executor"), "fallback");
	});

	it("fails without rewriting the saved chain when the durable default is unavailable", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "codex-medium",
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[`${sonnet.provider}/${sonnet.id}`],
			"profile-activation",
			"removed-profile",
		);
		await targetSession!.sessionManager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([]);
		const setConfiguredChain = vi.spyOn(session, "setConfiguredModelChain");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(targetSession!.getConfiguredModelChainState("default")).toEqual({
			entries: [`${sonnet.provider}/${sonnet.id}`],
			origin: "profile-activation",
			identity: "removed-profile",
			explicitHead: true,
		});
		expect(setConfiguredChain).not.toHaveBeenCalled();
	});

	it("does not silently substitute when no durable default is configured", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain(
			"default",
			[`${sonnet.provider}/${sonnet.id}`],
			"profile-activation",
			"removed-profile",
		);
		await targetSession!.sessionManager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([]);
		const notice = vi.spyOn(session, "emitNotice");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(session.model?.id).toBe(sonnet.id);
		expect(notice).not.toHaveBeenCalledWith(
			"warning",
			"Saved session model is no longer registered; restored the durable default preset instead.",
			"fallback",
		);
		expect(notice).toHaveBeenCalledWith(
			"error",
			expect.stringContaining("Could not restore session model"),
			"fallback",
		);
		expect(targetSession!.getConfiguredModelChainState("default")).toEqual({
			entries: [`${sonnet.provider}/${sonnet.id}`],
			origin: "profile-activation",
			identity: "removed-profile",
			explicitHead: true,
		});
	});

	it("does not recover a saved selector that still exists in the full catalog", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "codex-medium",
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		// The saved configured selector is stale, but the concrete last-used
		// model remains registered. Recovery must not replace it with the durable
		// profile merely because the selector alias disappeared.
		targetSession!.setConfiguredModelChain("default", ["removed/alias"], "legacy_session");
		await targetSession!.sessionManager.ensureOnDisk();

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([sonnet]);
		const recover = vi.spyOn(modelRegistry, "getModelProfile");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(recover).not.toHaveBeenCalled();
	});

	it("does not recover a bare saved alias that remains registered but unavailable", async () => {
		const registeredAlias = {
			...getBundledModel("anthropic", "claude-sonnet-4-5")!,
			provider: "disabled-provider",
			id: "catalog/registered-alias",
		};
		const removedModel = getBundledModel("anthropic", "claude-opus-4-8")!;
		const codex = getBundledModel("openai-codex", "gpt-5.6-sol")!;
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const profile: ModelProfileDefinition = {
			name: "bare-alias-durable-default",
			requiredProviders: ["openai-codex"],
			modelMapping: { default: `${codex.provider}/${codex.id}` },
			source: "user",
		};
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": profile.name,
			"session.resumeModelBehavior": "keepSessionModel",
		});
		const sessionFile = await createPersistedTarget(removedModel, settings);
		targetSession!.setConfiguredModelChain("default", ["Registered-Alias"], "profile-activation", profile.name);
		await targetSession!.sessionManager.ensureOnDisk();
		session = new AgentSession({
			agent: new Agent({ initialState: { model: removedModel, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([codex]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([registeredAlias, codex]);
		vi.spyOn(modelRegistry, "getModelProfiles").mockReturnValue(new Map([[profile.name, profile]]));
		vi.spyOn(modelRegistry, "getModelProfile").mockImplementation(name =>
			name === profile.name ? profile : undefined,
		);
		vi.spyOn(modelRegistry, "lookupAliasExists").mockReturnValue(true);
		vi.spyOn(modelRegistry, "resolveModelByLookupAlias").mockReturnValue(undefined);
		const notice = vi.spyOn(session, "emitNotice");

		expect(await session.switchSession(sessionFile)).toBe(false);
		expect(notice).not.toHaveBeenCalledWith(
			"warning",
			"Saved session model is no longer registered; restored the durable default preset instead.",
			"fallback",
		);
	});

	it("restore shares one thinking-level rule: no stray thinking_level_change, recompute from defaultThinkingLevel", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const settings = Settings.isolated({ "compaction.enabled": false, defaultThinkingLevel: Effort.Medium });

		// Session A persists a default chain whose selector carries an explicit
		// `:low` suffix. Its branch has no thinking_level_change entry of its own.
		const sessionA = new AgentSession({
			agent: new Agent({
				initialState: {
					model: sonnet,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.High,
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		sessionA.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}:low`], "test");
		const sessionFileA = sessionA.sessionManager.getSessionFile();
		if (!sessionFileA) throw new Error("Expected session file");
		await sessionA.sessionManager.ensureOnDisk();
		await sessionA.sessionManager.flush();
		await sessionA.dispose();

		// A different session restores A's file.
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: sonnet,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.Minimal,
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const setThinkingLevel = vi.spyOn(AgentSession.prototype, "setThinkingLevel");
		const appendThinkingLevelChange = vi.spyOn(SessionManager.prototype, "appendThinkingLevelChange");

		expect(await session.switchSession(sessionFileA)).toBe(true);

		// Restore applies one rule at all chain-resolution sites: the unconditional
		// recompute from defaultThinkingLevel. The resolved `:low` suffix must not
		// be written through setThinkingLevel — that appended a stray
		// thinking_level_change entry, flipped the recompute's hasThinkingEntry,
		// and restored the wrong level (observed: `minimal` instead of `medium`).
		expect(setThinkingLevel).not.toHaveBeenCalled();
		expect(appendThinkingLevelChange).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("drops a stale modelRoles chain left by an interrupted profile materialization", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		// Materialization commits durable role settings before it appends the matching
		// session chain. The process dies in that window, so the journal still records
		// the pre-materialization default while `modelRoles.default` is already new.
		settings.setModelRole("default", `${opus.provider}/${opus.id}`);

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(opus.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${opus.provider}/${opus.id}`]);
	});

	it("restores prior role ownership tokens after a same-valued failed profile rollback and drops session-only roles on the next session", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sonnetSelector = `${sonnet.provider}/${sonnet.id}`;
		const opusSelector = `${opus.provider}/${opus.id}`;
		const ownerProfile: ModelProfileDefinition = {
			name: "same-value-session-only-role-owner",
			source: "user",
			requiredProviders: ["anthropic"],
			modelMapping: {
				default: sonnetSelector,
				executor: sonnetSelector,
			},
		};
		const failingProfile: ModelProfileDefinition = {
			name: "same-value-failing-refresh-profile",
			source: "user",
			requiredProviders: ["anthropic"],
			modelMapping: {
				default: opusSelector,
				executor: sonnetSelector,
			},
		};
		vi.spyOn(modelRegistry, "getModelProfiles").mockReturnValue(
			new Map([
				[ownerProfile.name, ownerProfile],
				[failingProfile.name, failingProfile],
			]),
		);
		vi.spyOn(modelRegistry, "getModelProfile").mockImplementation(name =>
			name === ownerProfile.name ? ownerProfile : name === failingProfile.name ? failingProfile : undefined,
		);
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		await session.setDefaultModelProfileForControl(ownerProfile.name, { persistDefault: false });
		expect(session.getActiveModelProfile()).toBe(ownerProfile.name);
		const beforeModelRoles = structuredClone(settings.getOverride("modelRoles"));
		const beforeAgentOverrides = structuredClone(settings.getOverride("task.agentModelOverrides"));
		expect(session.model?.id).toBe(sonnet.id);
		expect(beforeAgentOverrides?.executor).toBe(sonnetSelector);
		const beforeModelRoleEntryRevisions = new Map<string, symbol | undefined>(
			Object.keys(beforeModelRoles ?? {}).map(
				role => [role, settings.getOverrideEntryRevision("modelRoles", role)] as const,
			),
		);
		const beforeAgentEntryRevisions = new Map<string, symbol | undefined>(
			Object.keys(beforeAgentOverrides ?? {}).map(
				role => [role, settings.getOverrideEntryRevision("task.agentModelOverrides", role)] as const,
			),
		);

		vi.spyOn(session, "finishPreparedProfileModelSelection").mockRejectedValueOnce(
			new Error("strict refresh failed"),
		);
		await expect(
			session.setDefaultModelProfileForControl(failingProfile.name, { persistDefault: false }),
		).rejects.toThrow("strict refresh failed");

		expect(session.getActiveModelProfile()).toBe(ownerProfile.name);
		expect(settings.getOverride("modelRoles")).toEqual(beforeModelRoles);
		expect(settings.getOverride("task.agentModelOverrides")).toEqual(beforeAgentOverrides);
		for (const [role, revision] of beforeModelRoleEntryRevisions) {
			expect(settings.getOverrideEntryRevision("modelRoles", role)).toBe(revision);
		}
		for (const [role, revision] of beforeAgentEntryRevisions) {
			expect(settings.getOverrideEntryRevision("task.agentModelOverrides", role)).toBe(revision);
		}

		expect(await session.newSession()).toBe(true);
		expect(settings.getOverride("modelRoles")?.default).toBeUndefined();
		expect(settings.get("modelRoles").default).toBeUndefined();
		expect(settings.getOverride("task.agentModelOverrides")?.executor).toBeUndefined();
		expect(settings.get("task.agentModelOverrides").executor).toBeUndefined();
	});

	it("keeps sibling role entry tokens when cross-file resume cleanup drops a session-only profile", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const sonnetSelector = `${sonnet.provider}/${sonnet.id}`;
		const opusSelector = `${opus.provider}/${opus.id}`;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": "opus-codex",
			"session.resumeModelBehavior": "useCurrentDefault",
		});
		const sessionFile = await createPersistedTarget(sonnet, settings);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		settings.override(
			"modelRoles",
			{ default: sonnetSelector, reviewer: opusSelector },
			Symbol("profile-role-revision"),
			{ claimedKeys: ["default"] },
		);
		settings.override(
			"task.agentModelOverrides",
			{ executor: sonnetSelector, planner: opusSelector },
			Symbol("profile-agent-revision"),
			{ claimedKeys: ["executor"] },
		);
		const reviewerRevision = settings.getOverrideEntryRevision("modelRoles", "reviewer");
		const plannerRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(reviewerRevision).toBeDefined();
		expect(plannerRevision).toBeDefined();
		session.setActiveModelProfile("codex-medium");
		session.noteProfileInstalledOverrides(["default"], ["executor"], sonnet);

		expect(await session.switchSession(sessionFile)).toBe(true);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getOverride("modelRoles")).toEqual({ reviewer: opusSelector });
		expect(settings.getOverride("task.agentModelOverrides")).toEqual({ planner: opusSelector });
		expect(settings.getOverrideEntryRevision("modelRoles", "reviewer")).toBe(reviewerRevision);
		expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(plannerRevision);
	});
});
