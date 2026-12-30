import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai";
import { materializeActiveModelProfileAssignments } from "@gajae-code/coding-agent/config/model-profile-activation";
import {
	MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS,
	MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY,
	MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY,
} from "@gajae-code/coding-agent/config/model-profile-ownership";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { applyStartupModelProfiles } from "../src/main";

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

	async function commitInterruptedMaterialization(input: {
		sessionId: string;
		previousChain: { entries: readonly string[]; origin: string; identity?: string; explicitHead: boolean };
		settings: Settings;
		model: Model;
		thinkingLevel: AgentSession["thinkingLevel"];
		nextDefault: Model;
	}): Promise<void> {
		const nextSelector = `${input.nextDefault.provider}/${input.nextDefault.id}`;
		input.settings.override("modelRoles", { default: nextSelector });
		const crashSession = {
			sessionId: input.sessionId,
			sessionManager: targetSession!.sessionManager,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			modelRegistry,
			getMaterializableModelProfile: () => "resume-materialization-profile",
			getActiveModelProfile: () => "resume-materialization-profile",
			getConfiguredModelChain: () => input.previousChain.entries,
			getConfiguredModelChainState: () => input.previousChain,
			setConfiguredModelChain: () => {
				throw new Error("simulated crash after durable settings commit");
			},
			dispose: async () => {},
		};
		await expect(
			materializeActiveModelProfileAssignments({
				session: crashSession,
				settings: input.settings,
				assignments: new Map([["default", nextSelector]]),
			}),
		).rejects.toMatchObject({ code: "model_profile_apply_committed" });
		input.settings.clearOverride("modelRoles");
		input.settings.clearOverride("task.agentModelOverrides");
	}

	function readRoleWriteGenerations(settings: Settings): Record<string, unknown> {
		const roleWrites = settings.getGlobal("modelProfile.roleWrites") as unknown as {
			schemaVersion?: unknown;
			generations?: Record<string, unknown>;
		};
		expect(roleWrites.schemaVersion).toBe(1);
		expect(roleWrites).not.toHaveProperty("materialization");
		return roleWrites.generations ?? {};
	}

	function expectDigestOnlyMaterializationEvidence(
		settings: Settings,
		sessionId: string,
		forbiddenSelectors: readonly string[],
	): void {
		const generations = readRoleWriteGenerations(settings);
		const evidenceKeys = Object.keys(generations).filter(
			key => !key.startsWith("modelRoles:") && !key.startsWith("task.agentModelOverrides:"),
		);
		expect(evidenceKeys.sort()).toEqual(
			[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY, MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY].sort(),
		);
		const digest = generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
		expect(typeof digest).toBe("number");
		expect(Number.isSafeInteger(digest)).toBe(true);
		expect(digest as number).toBeGreaterThanOrEqual(0);
		const serialized = JSON.stringify(settings.getGlobal("modelProfile.roleWrites"));
		expect(serialized).not.toContain(sessionId);
		for (const selector of forbiddenSelectors) expect(serialized).not.toContain(selector);
	}

	async function preparePersistedInterruptedMaterialization(input: {
		settings: Settings;
		model: Model;
		nextDefault: Model;
	}): Promise<string> {
		const targetFile = await createPersistedTarget(input.model, Settings.isolated({ "compaction.enabled": false }));
		targetSession!.setConfiguredModelChain("default", [`${input.model.provider}/${input.model.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings: input.settings,
			model: input.model,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: input.nextDefault,
		});
		return targetFile;
	}

	async function createSdkColdSession(sessionFile: string, settings: Settings): Promise<AgentSession> {
		const manager = await SessionManager.open(sessionFile);
		const created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			settings,
			sessionManager: manager,
			agentId: `resume-cold-${crypto.randomUUID()}`,
			agentRegistry: new AgentRegistry(),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: [],
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
		});
		return created.session;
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

	it("restores a saved profile marker and reports it unavailable during cross-file resume when its runtime layer cannot be rebuilt", async () => {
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
		expect(session.getActiveModelProfile()).toBe("codex-medium");
		expect(session.getUnavailableModelProfile()).toBe("codex-medium");
		expect(settings.getOverride("task.agentModelOverrides")?.executor).toEqual(expect.any(String));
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

	it.each([
		"keepSessionModel",
		"useCurrentDefault",
	] as const)("applies the configured profile on cold root startup with a preserved selection and %s", async resumeModelBehavior => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const opusSelector = `${opus.provider}/${opus.id}`;
		const profile: ModelProfileDefinition = {
			name: "cold-resume-profile",
			source: "user",
			requiredProviders: ["anthropic"],
			modelMapping: { default: opusSelector, executor: opusSelector },
		};
		vi.spyOn(modelRegistry, "refresh").mockResolvedValue(undefined);
		vi.spyOn(modelRegistry, "getModelProfiles").mockReturnValue(new Map([[profile.name, profile]]));
		vi.spyOn(modelRegistry, "getModelProfile").mockImplementation(name =>
			name === profile.name ? profile : undefined,
		);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"modelProfile.default": profile.name,
			"session.resumeModelBehavior": resumeModelBehavior,
			modelRoles: {},
		});
		const sessionFile = await createPersistedTarget(opus, settings);
		await targetSession!.setModelTemporary(sonnet, undefined, {
			cause: "user-selection",
			persistAsSessionDefault: true,
			preserveGlobalProfile: true,
		});
		await targetSession!.sessionManager.flush();
		session = await createSdkColdSession(sessionFile, settings);
		const savedChain = session.getConfiguredModelChainState("default");
		expect(savedChain).toMatchObject({ origin: "model_selection", preserveGlobalProfile: true });
		if (resumeModelBehavior === "keepSessionModel") expect(session.model?.id).toBe(sonnet.id);

		await applyStartupModelProfiles({ session, settings, modelRegistry, parsedArgs: {} });

		expect(session.getActiveModelProfile()).toBe(profile.name);
		expect(settings.getOverride("task.agentModelOverrides")?.executor).toBe(opusSelector);
		if (resumeModelBehavior === "keepSessionModel") {
			expect(session.model?.id).toBe(sonnet.id);
			expect(session.getConfiguredModelChainState("default")).toEqual(savedChain);

			// With no global default, /new must not adopt the only available model
			// merely because it was live when startup installed the runtime bindings.
			settings.unset("modelProfile.default");
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([sonnet]);
			vi.spyOn(modelRegistry, "getAll").mockReturnValue([sonnet]);
			const predecessor = session.sessionId;
			await expect(session.newSession()).rejects.toThrow("No usable model was resolved");
			expect(session.sessionId).not.toBe(predecessor);
			expect(session.sessionManager.getBranch().some(entry => entry.type === "model_change")).toBe(false);
			await expect(session.prompt("blocked")).rejects.toMatchObject({ code: "busy" });
		} else {
			expect(session.model?.id).toBe(opus.id);
			expect(session.getConfiguredModelChainState("default")?.origin).toBe("profile-activation");
		}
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
		targetSession!.sessionManager.appendConfiguredModelChain({
			role: "default",
			entries: [sonnetSelector],
			origin: "model_selection",
			identity: "session-local-preserved-global-profile",
			explicitHead: true,
			preserveGlobalProfile: true,
		});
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

	it("recovers a stale modelRoles chain left by an interrupted profile materialization", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		// Materialization commits durable role settings and its receipt before it
		// appends the matching session chain. The process dies in that window, so
		// the journal still records the pre-materialization default while
		// `modelRoles.default` is already new.
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});
		expectDigestOnlyMaterializationEvidence(settings, targetSession!.sessionManager.getSessionId(), [
			`${sonnet.provider}/${sonnet.id}`,
			`${opus.provider}/${opus.id}`,
		]);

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

	it("does not recover materialization evidence from a copied session file", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});
		const copyFile = path.join(tempDir.path(), "copied-session.jsonl");
		fs.copyFileSync(targetFile, copyFile);

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(copyFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});
	it("does not recover when the same previous chain value is reselected by a newer chain entry", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		// Reselect the same selector and origin, producing a new chain entry id.
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("preserves materialization evidence when a later unrelated role write rewrites the ledger", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});
		const beforeGenerations = readRoleWriteGenerations(settings);
		const receiptBefore = beforeGenerations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
		const criticGenerationBefore = Number(beforeGenerations["modelRoles:critic"] ?? 0);

		await settings.setGlobalModelRoleAndFlush("critic", `${haiku.provider}/${haiku.id}`);
		const generations = readRoleWriteGenerations(settings);
		expect(generations[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(receiptBefore);
		expect(generations["modelRoles:critic"]).toBe(criticGenerationBefore + 1);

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

	it("keeps the role-write ledger limit while preserving materialization evidence", async () => {
		const generations = Object.fromEntries(
			Array.from({ length: MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS }, (_, index) => [
				`modelRoles:role-${index}`,
				1,
			]),
		);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			modelRoles: { default: "provider/default", "role-0": "provider/initial" },
			"modelProfile.roleWrites": {
				schemaVersion: 1,
				generations: {
					...generations,
					[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]: 42,
					[MODEL_PROFILE_MATERIALIZATION_RECEIPT_GENERATION_KEY]: 0,
				},
			},
		});

		settings.setGlobalModelRole("critic", "provider/critic");
		const afterWrite = readRoleWriteGenerations(settings);
		expect(afterWrite[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(42);
		expect(afterWrite["modelRoles:critic"]).toBe(1);
		expect(Object.keys(afterWrite).length).toBeLessThanOrEqual(MAX_MODEL_PROFILE_ROLE_WRITE_GENERATIONS);
	});

	it("does not auto-repair a receiptless materialization shape without interruption evidence", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			modelRoles: { default: `${opus.provider}/${opus.id}` },
			"modelProfile.ownership": { schemaVersion: 1, version: 1, marker: { kind: "cleared" } },
			"modelProfile.roleWrites": { schemaVersion: 1, generations: { "modelRoles:default": 1 } },
		});

		const targetFile = await createPersistedTarget(sonnet, Settings.isolated({ "compaction.enabled": false }));
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		// A pre-receipt writer leaves the cleared ownership and changed default without
		// session-bound evidence; keepSessionModel must preserve the saved chain rather
		// than infer an interruption from the mismatch.
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("preserves a modelRoles chain on a normal keep save without materialization evidence", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		// A normal global default save is not an interrupted materialization.
		settings.setModelRole("default", `${opus.provider}/${opus.id}`);

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("excludes materialization evidence for another session", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		const otherSessionId = targetSession!.sessionManager.getSessionId();
		const otherChain = targetSession!.getConfiguredModelChainState("default")!;

		const targetFile = await (async () => {
			const persisted = new AgentSession({
				agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings,
				modelRegistry,
			});
			await persisted.setModel(sonnet, "default", { cause: "restore" });
			persisted.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
			const file = persisted.sessionFile;
			if (!file) throw new Error("Expected persisted target session");
			await persisted.sessionManager.ensureOnDisk();
			await persisted.sessionManager.flush();
			await persisted.dispose();
			return file;
		})();

		await commitInterruptedMaterialization({
			sessionId: otherSessionId,
			previousChain: otherChain,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("excludes materialization evidence after the default role changes later", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		settings.setModelRole("default", `${haiku.provider}/${haiku.id}`);
		expect(readRoleWriteGenerations(settings)).not.toHaveProperty(MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY);

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("invalidates materialization evidence when the default role is reselected with the same selector", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		const defaultGenerationBefore = Number(readRoleWriteGenerations(settings)["modelRoles:default"] ?? 0);
		await settings.setGlobalModelRoleAndFlush("default", `${opus.provider}/${opus.id}`);
		const generations = readRoleWriteGenerations(settings);
		expect(generations).not.toHaveProperty(MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY);
		expect(generations["modelRoles:default"]).toBe(defaultGenerationBefore + 1);

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(sonnet.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
	});

	it("excludes materialization evidence after the persisted chain changes later", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		targetSession!.setConfiguredModelChain("default", [`${haiku.provider}/${haiku.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(haiku.id);
		expect(session.getConfiguredModelChain?.("default")).toEqual([`${haiku.provider}/${haiku.id}`]);
	});

	it("commits materialization evidence to config.yml and preserves it across reload for an unrelated role write", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5")!;
		const configPath = path.join(tempDir.path(), "config.yml");
		await Bun.write(
			configPath,
			JSON.stringify({
				compaction: { enabled: false },
				modelRoles: { default: `${sonnet.provider}/${sonnet.id}` },
			}),
		);
		let persistedSettings: Settings | undefined;
		let reloadedSettings: Settings | undefined;
		let resumedSession: AgentSession | undefined;
		try {
			persistedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			const targetFile = await preparePersistedInterruptedMaterialization({
				settings: persistedSettings,
				model: sonnet,
				nextDefault: opus,
			});
			const committed = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			const receipt = committed.modelProfile?.roleWrites?.generations?.[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
			expect(receipt).toEqual(expect.any(Number));

			await persistedSettings.setGlobalModelRoleAndFlush("critic", `${haiku.provider}/${haiku.id}`);
			const afterRoleWrite = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			expect(afterRoleWrite.modelProfile?.roleWrites?.generations?.[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(
				receipt,
			);

			reloadedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			expect(readRoleWriteGenerations(reloadedSettings)[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(receipt);
			resumedSession = new AgentSession({
				agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: reloadedSettings,
				modelRegistry,
			});
			expect(await resumedSession.switchSession(targetFile)).toBe(true);
			expect(resumedSession.model?.id).toBe(opus.id);
			expect(resumedSession.getConfiguredModelChain?.("default")).toEqual([`${opus.provider}/${opus.id}`]);
		} finally {
			try {
				await resumedSession?.dispose();
			} finally {
				try {
					await reloadedSettings?.close();
				} finally {
					await persistedSettings?.close();
				}
			}
		}
	});

	it("invalidates materialization evidence in config.yml across reload when default is reselected", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const configPath = path.join(tempDir.path(), "config.yml");
		await Bun.write(
			configPath,
			JSON.stringify({
				compaction: { enabled: false },
				modelRoles: { default: `${sonnet.provider}/${sonnet.id}` },
			}),
		);
		let persistedSettings: Settings | undefined;
		let reloadedSettings: Settings | undefined;
		let resumedSession: AgentSession | undefined;
		try {
			persistedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			const targetFile = await preparePersistedInterruptedMaterialization({
				settings: persistedSettings,
				model: sonnet,
				nextDefault: opus,
			});
			const committed = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			expect(committed.modelProfile?.roleWrites?.generations).toHaveProperty(
				MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY,
			);

			await persistedSettings.setGlobalModelRoleAndFlush("default", `${opus.provider}/${opus.id}`);
			const afterReselection = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			expect(afterReselection.modelProfile?.roleWrites?.generations).not.toHaveProperty(
				MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY,
			);

			reloadedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			expect(readRoleWriteGenerations(reloadedSettings)).not.toHaveProperty(
				MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY,
			);
			resumedSession = new AgentSession({
				agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: reloadedSettings,
				modelRegistry,
			});
			expect(await resumedSession.switchSession(targetFile)).toBe(true);
			expect(resumedSession.model?.id).toBe(sonnet.id);
			expect(resumedSession.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
		} finally {
			try {
				await resumedSession?.dispose();
			} finally {
				try {
					await reloadedSettings?.close();
				} finally {
					await persistedSettings?.close();
				}
			}
		}
	});

	it("invalidates materialization evidence when an older writer bumps the default generation while preserving the digest", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const configPath = path.join(tempDir.path(), "config.yml");
		await Bun.write(
			configPath,
			JSON.stringify({
				compaction: { enabled: false },
				modelRoles: { default: `${sonnet.provider}/${sonnet.id}` },
			}),
		);
		let persistedSettings: Settings | undefined;
		let reloadedSettings: Settings | undefined;
		let resumedSession: AgentSession | undefined;
		try {
			persistedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			const targetFile = await preparePersistedInterruptedMaterialization({
				settings: persistedSettings,
				model: sonnet,
				nextDefault: opus,
			});
			const committed = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			const generations = committed.modelProfile?.roleWrites?.generations;
			const receipt = generations?.[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY];
			const defaultGeneration = generations?.["modelRoles:default"];
			expect(receipt).toEqual(expect.any(Number));
			expect(defaultGeneration).toEqual(expect.any(Number));

			// A base-version default write increments the default role generation but
			// preserves the opaque receipt digest because it predates the receipt.
			generations!["modelRoles:default"] = (defaultGeneration as number) + 1;
			await Bun.write(configPath, Bun.YAML.stringify(committed));
			const afterOldWrite = Bun.YAML.parse(await Bun.file(configPath).text()) as {
				modelProfile?: { roleWrites?: { generations?: Record<string, unknown> } };
			};
			expect(afterOldWrite.modelProfile?.roleWrites?.generations?.[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(
				receipt,
			);
			expect(afterOldWrite.modelProfile?.roleWrites?.generations?.["modelRoles:default"]).toBe(
				(defaultGeneration as number) + 1,
			);

			reloadedSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
			expect(readRoleWriteGenerations(reloadedSettings)[MODEL_PROFILE_MATERIALIZATION_RECEIPT_KEY]).toBe(receipt);
			resumedSession = new AgentSession({
				agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: reloadedSettings,
				modelRegistry,
			});
			expect(await resumedSession.switchSession(targetFile)).toBe(true);
			expect(resumedSession.model?.id).toBe(sonnet.id);
			expect(resumedSession.getConfiguredModelChain?.("default")).toEqual([`${sonnet.provider}/${sonnet.id}`]);
		} finally {
			try {
				await resumedSession?.dispose();
			} finally {
				try {
					await reloadedSettings?.close();
				} finally {
					await persistedSettings?.close();
				}
			}
		}
	});

	it("applies the same interrupted-materialization determination on SDK cold open", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		const cold = await createSdkColdSession(targetFile, settings);
		session = cold;
		expect(cold.model?.id).toBe(opus.id);
	});

	it("does not write on SDK cold open of a read-only snapshot", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false, "sessionMemory.mode": "off" });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});
		const before = await Bun.file(targetFile).text();
		const manager = await SessionManager.openReadOnlySnapshot(targetFile);
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-cold-ro-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			session = created.session;
			expect(session.model?.id).toBe(opus.id);
			expect(await Bun.file(targetFile).text()).toBe(before);
		} finally {
			await manager.close();
		}
	});

	it("does not write the recovered chain when the session manager is read-only", async () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const opus = getBundledModel("anthropic", "claude-opus-4-8")!;
		const settings = Settings.isolated({ "compaction.enabled": false });

		const targetFile = await createPersistedTarget(sonnet, settings);
		targetSession!.setConfiguredModelChain("default", [`${sonnet.provider}/${sonnet.id}`], "modelRoles");
		await targetSession!.sessionManager.ensureOnDisk();
		await targetSession!.sessionManager.flush();
		await commitInterruptedMaterialization({
			sessionId: targetSession!.sessionManager.getSessionId(),
			previousChain: targetSession!.getConfiguredModelChainState("default")!,
			settings,
			model: sonnet,
			thinkingLevel: targetSession!.thinkingLevel,
			nextDefault: opus,
		});

		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		vi.spyOn(session.sessionManager, "isReadOnlySnapshot").mockReturnValue(true);
		const setConfiguredChain = vi.spyOn(session, "setConfiguredModelChain");

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(session.model?.id).toBe(opus.id);
		expect(setConfiguredChain).not.toHaveBeenCalled();
	});
});
