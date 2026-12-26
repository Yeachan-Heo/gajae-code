import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentOptions } from "@gajae-code/agent-core";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import { Effort, getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import {
	commitDurableModelProfileOwnership,
	readDurableModelProfileOwnership,
} from "@gajae-code/coding-agent/config/model-profile-ownership";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { ModelSelectorValue } from "@gajae-code/coding-agent/config/model-selector-value";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import type { AgentStorage } from "@gajae-code/coding-agent/session/agent-storage";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { createSdkPreferenceControls } from "../src/sdk/preference-controls";

describe("AgentSession role model thinking behavior", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionSettings: Settings;
	let modelRegistry: ModelRegistry;
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-role-thinking-");
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		resetSettingsForTest();
		tempDir.removeSync();
	});

	function getAnthropicModelOrThrow(id: string) {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected anthropic model ${id} to exist`);
		return model;
	}

	async function createSession(options: {
		initialModelId?: string;
		initialThinkingLevel: Effort;
		configThinkingLevel?: ThinkingLevel;
		modelRoles: Record<string, ModelSelectorValue>;
	}) {
		const model = options.initialModelId ? getAnthropicModelOrThrow(options.initialModelId) : undefined;
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: options.initialThinkingLevel,
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));

		sessionSettings = Settings.isolated();
		for (const [role, modelRoleValue] of Object.entries(options.modelRoles)) {
			sessionSettings.setModelRole(role, modelRoleValue);
		}
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
			...(options.configThinkingLevel !== undefined ? { thinkingLevel: options.configThinkingLevel } : {}),
		});
	}

	it("syncs an explicit Off constructor thinking level to the agent disableReasoning flag", async () => {
		await createSession({
			initialThinkingLevel: Effort.High,
			configThinkingLevel: ThinkingLevel.Off,
			modelRoles: {},
		});

		expect(session.agent.disableReasoning).toBe(true);
	});

	it("counts provider-agnostic cycle roles without changing canonical affinity", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: "claude-sonnet-4-5",
				slow: "claude-sonnet-4-6",
			},
		});
		session.setActiveModelProfile("provider-agnostic-profile");
		modelRegistry.seedCanonicalVariant(session.sessionId, defaultModel);
		const before = modelRegistry.getSessionCanonicalVariant(session.sessionId);

		expect(session.getRoleModelCycleCandidateCount(["default", "slow"])).toBe(2);
		expect(modelRegistry.getSessionCanonicalVariant(session.sessionId)).toBe(before);
	});

	it("resolves a profile-owned role without changing canonical affinity", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const executorModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {},
		});
		sessionSettings.set("task.agentModelOverrides", { executor: "profile-alias" });
		vi.spyOn(modelRegistry, "getModelProfile").mockReturnValue({
			name: "executor-profile",
			requiredProviders: [],
			modelMapping: { executor: "profile-alias" },
			source: "user",
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([executorModel]);
		vi.spyOn(modelRegistry, "lookupAliasExists").mockReturnValue(true);
		const aliasLookup = vi.spyOn(modelRegistry, "resolveModelByLookupAlias").mockReturnValue(executorModel);
		session.setActiveModelProfile("executor-profile");
		modelRegistry.seedCanonicalVariant(session.sessionId, defaultModel);
		const before = modelRegistry.getSessionCanonicalVariant(session.sessionId);

		expect(session.resolveRoleModelWithThinking("executor").model?.id).toBe(executorModel.id);
		expect(aliasLookup).toHaveBeenCalled();
		expect(modelRegistry.getSessionCanonicalVariant(session.sessionId)).toBe(before);
	});

	it("keeps manual role aliases exact when a partial profile does not own the role", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { executor: "claude-sonnet-4-6" },
		});
		sessionSettings.set("task.agentModelOverrides", { executor: "claude-sonnet-4-6" });
		vi.spyOn(modelRegistry, "getModelProfile").mockReturnValue({
			name: "planner-only",
			requiredProviders: [],
			modelMapping: { planner: "claude-sonnet-4-5" },
			source: "user",
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([getAnthropicModelOrThrow("claude-sonnet-4-6")]);
		const aliasLookup = vi.spyOn(modelRegistry, "resolveModelByLookupAlias");
		session.setActiveModelProfile("planner-only");

		expect(session.resolveRoleModelWithThinking("executor").model?.id).toBe("claude-sonnet-4-6");
		expect(aliasLookup).not.toHaveBeenCalled();
	});

	it("keeps a manual default exact when a partial profile does not own default", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: "claude-sonnet-4-5" },
		});
		vi.spyOn(modelRegistry, "getModelProfile").mockReturnValue({
			name: "planner-only",
			requiredProviders: [],
			modelMapping: { planner: "claude-sonnet-4-6" },
			source: "user",
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel]);
		const aliasLookup = vi.spyOn(modelRegistry, "resolveModelByLookupAlias");
		session.setActiveModelProfile("planner-only");

		expect(session.resolveConfiguredDefaultModel()?.id).toBe(defaultModel.id);
		expect(aliasLookup).not.toHaveBeenCalled();
	});

	it("re-applies explicit role thinking each time that role is selected", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: `${slowModel.provider}/${slowModel.id}:off`,
			},
		});

		const firstSwitch = await session.cycleRoleModels(["default", "slow"]);
		expect(firstSwitch?.role).toBe("slow");
		expect(firstSwitch?.model.id).toBe(slowModel.id);
		expect(firstSwitch?.thinkingLevel).toBe("off");
		expect(session.thinkingLevel).toBe("off");

		session.setThinkingLevel(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);

		const secondSwitch = await session.cycleRoleModels(["default", "slow"]);
		expect(secondSwitch?.role).toBe("default");
		expect(secondSwitch?.model.id).toBe(defaultModel.id);
		expect(session.thinkingLevel).toBe(Effort.High);

		const thirdSwitch = await session.cycleRoleModels(["default", "slow"]);
		expect(thirdSwitch?.role).toBe("slow");
		expect(thirdSwitch?.model.id).toBe(slowModel.id);
		expect(thirdSwitch?.thinkingLevel).toBe("off");
		expect(session.thinkingLevel).toBe("off");
	});

	it("preserves current thinking when switching into default/no-suffix role", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.Low,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: `${slowModel.provider}/${slowModel.id}:high`,
			},
		});

		const toSlow = await session.cycleRoleModels(["default", "slow"]);
		expect(toSlow?.role).toBe("slow");
		expect(toSlow?.thinkingLevel).toBe(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);

		session.setThinkingLevel(Effort.Minimal);
		expect(session.thinkingLevel).toBe(Effort.Minimal);

		const toDefault = await session.cycleRoleModels(["default", "slow"]);
		expect(toDefault?.role).toBe("default");
		expect(toDefault?.model.id).toBe(defaultModel.id);
		expect(toDefault?.thinkingLevel).toBe(Effort.Minimal);
		expect(session.thinkingLevel).toBe(Effort.Minimal);
	});

	it.each([false, true])("preserves cycle roles and chains with durable profile=%s", async durableProfile => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const fallbackModel = getAnthropicModelOrThrow("claude-opus-4-5");
		const defaultChain = [
			`${defaultModel.provider}/${defaultModel.id}`,
			`${fallbackModel.provider}/${fallbackModel.id}:low`,
		];
		const slowChain = [
			`${slowModel.provider}/${slowModel.id}:off`,
			`${fallbackModel.provider}/${fallbackModel.id}:high`,
		];
		const roles = { default: defaultChain, slow: slowChain };
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: roles,
		});
		if (durableProfile) {
			await commitDurableModelProfileOwnership(sessionSettings, { kind: "profile", profile: "cycle-profile" });
			session.setActiveModelProfile("cycle-profile", true);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, slowModel, fallbackModel]);
			sessionSettings.override("modelRoles", {
				default: [defaultModel.id, `${fallbackModel.id}:low`],
				slow: [`${slowModel.id}:off`, `${fallbackModel.id}:high`],
			});
		}
		const owner = readDurableModelProfileOwnership(sessionSettings);

		const toSlow = await session.cycleRoleModels(["default", "slow"]);
		expect(toSlow).toMatchObject({ role: "slow", model: { id: slowModel.id }, thinkingLevel: "off" });
		expect(sessionSettings.getGlobal("modelRoles")).toEqual(roles);
		expect(sessionSettings.get("modelRoles")).toEqual(roles);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("slow");
		expect(session.sessionManager.buildSessionContext().models.default).toBe(`${slowModel.provider}/${slowModel.id}`);
		expect(session.getConfiguredModelChain("default")).toEqual(slowChain);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(readDurableModelProfileOwnership(sessionSettings)).toMatchObject({
			version: owner.version + (durableProfile ? 1 : 0),
			marker: { kind: durableProfile ? "cleared" : "inherit" },
		});

		session.setThinkingLevel(Effort.Minimal);
		const toDefault = await session.cycleRoleModels(["default", "slow"]);
		expect(toDefault).toMatchObject({
			role: "default",
			model: { id: defaultModel.id },
			thinkingLevel: Effort.Minimal,
		});
		expect(session.sessionManager.getLastModelChangeRole()).toBe("default");
		expect(session.getConfiguredModelChain("default")).toEqual(defaultChain);
		expect(sessionSettings.get("modelRoles")).toEqual(roles);
		expect(sessionSettings.getGlobal("modelRoles")).toEqual(roles);

		const backToSlow = await session.cycleRoleModels(["default", "slow"]);
		expect(backToSlow).toMatchObject({ role: "slow", model: { id: slowModel.id }, thinkingLevel: "off" });
		expect(session.getConfiguredModelChain("default")).toEqual(slowChain);
		expect(readDurableModelProfileOwnership(sessionSettings).version).toBe(owner.version + (durableProfile ? 1 : 0));
	});

	it("keeps a bare multi-provider role selector instead of re-pinning another provider", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const kimiCodeModel = getBundledModel("kimi-code", "kimi-k2.5")!;
		const openRouterModel = getBundledModel("openrouter", "moonshotai/kimi-k2.5")!;
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: `${kimiCodeModel.provider}/${kimiCodeModel.id}`,
			},
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, kimiCodeModel, openRouterModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(sessionSettings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => ["openrouter/moonshotai/kimi-k2.5"],
		} as unknown as AgentStorage);
		sessionSettings.override("modelRoles", { default: defaultModel.id, slow: "k2.5" });

		const result = await session.cycleRoleModels(["default", "slow"]);

		expect(result?.role).toBe("slow");
		expect(result?.model.provider).toBe("openrouter");
		// The usage-order preference selected OpenRouter, so publication must not pin
		// the role to the no-preference provider the durable selector names.
		expect(sessionSettings.get("modelRoles")?.slow).toBe("k2.5");
	});

	it("does not turn a comma-bearing discovered id into a different fallback chain", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const discovered = createMockModel({
			id: "foo,openai/gpt-image-1",
			provider: "custom",
		});
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: `${slowModel.provider}/${slowModel.id}:off`,
				extra: "foo",
			},
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, slowModel, discovered]);
		sessionSettings.override("modelRoles", {
			default: defaultModel.id,
			slow: `${slowModel.id}:off`,
			extra: "foo",
		});

		const result = await session.cycleRoleModels(["default", "slow"]);

		expect(result?.role).toBe("slow");
		expect(sessionSettings.get("modelRoles")?.extra).toBe("foo");
	});

	it("preserves a coalescing canonical role selector instead of pinning the cycle variant", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const opusModel = getAnthropicModelOrThrow("claude-opus-4-5");
		const kiroOpusModel = getBundledModel("kiro", "claude-opus-4-5")!;
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: "claude-opus-4-5",
			},
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, opusModel, kiroOpusModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		sessionSettings.override("modelRoles", { default: defaultModel.id, slow: "claude-opus-4-5" });

		const result = await session.cycleRoleModels(["default", "slow"]);

		expect(result?.role).toBe("slow");
		expect(sessionSettings.get("modelRoles")?.slow).toBe("claude-opus-4-5");
	});

	it("retains a runtime role selector when publication retargets a pi/default alias", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nextModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { slow: "pi/default" },
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, nextModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		sessionSettings.override("modelRoles", {
			default: `${defaultModel.provider}/${defaultModel.id}`,
			slow: `${defaultModel.provider}/${defaultModel.id}`,
			fast: `${nextModel.provider}/${nextModel.id}`,
		});

		const result = await session.cycleRoleModels(["default", "fast"]);

		expect(result?.role).toBe("fast");
		expect(result?.model.id).toBe(nextModel.id);
		expect(sessionSettings.getModelRole("slow")).toBe(`${defaultModel.provider}/${defaultModel.id}`);
		expect(session.resolveRoleModelWithThinking("slow").model?.id).toBe(defaultModel.id);
	});

	it("retains a runtime role selector when a durable alias carries a longer fallback chain", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nextModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const fallbackChain = `${defaultModel.provider}/${defaultModel.id},${nextModel.provider}/${nextModel.id}`;
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: fallbackChain, slow: "pi/default" },
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, nextModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		sessionSettings.override("modelRoles", {
			default: fallbackChain,
			slow: `${defaultModel.provider}/${defaultModel.id}`,
			fast: `${nextModel.provider}/${nextModel.id}`,
		});

		const result = await session.cycleRoleModels(["default", "fast"]);

		expect(result?.role).toBe("fast");
		expect(sessionSettings.getModelRole("slow")).toBe(`${defaultModel.provider}/${defaultModel.id}`);
	});

	it("retains a runtime role selector when non-profile resolution differs from forced alias intent", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nextModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const alphaModel = createMockModel({ id: "org/conflict-model", provider: "alpha" });
		const betaModel = createMockModel({ id: "org/conflict-model", provider: "beta" });
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				slow: "conflict-model",
			},
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, nextModel, alphaModel, betaModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "lookupAliasExists").mockReturnValue(true);
		vi.spyOn(modelRegistry, "resolveModelByLookupAlias").mockReturnValue(alphaModel);
		vi.spyOn(sessionSettings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => ["beta/org/conflict-model"],
		} as unknown as AgentStorage);
		sessionSettings.override("modelRoles", {
			default: defaultModel.id,
			slow: "alpha/org/conflict-model",
			fast: `${nextModel.provider}/${nextModel.id}`,
		});

		const result = await session.cycleRoleModels(["default", "fast"]);

		expect(result?.role).toBe("fast");
		expect(sessionSettings.getModelRole("slow")).toBe("alpha/org/conflict-model");
	});

	it("retains a runtime provider pin when sticky affinity disagrees with provider ranking", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nextModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const alphaModel = createMockModel({ id: "claude-sonnet-4-5", provider: "alpha" });
		const betaModel = createMockModel({ id: "claude-sonnet-4-5", provider: "beta" });
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { slow: "claude-sonnet-4-5" },
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, nextModel, alphaModel, betaModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		vi.spyOn(modelRegistry, "resolveCanonicalModel").mockImplementation((canonicalId, options) => {
			if (canonicalId !== "claude-sonnet-4-5") return undefined;
			return options?.sessionId === session.sessionId ? alphaModel : betaModel;
		});
		sessionSettings.override("modelRoles", {
			default: `${defaultModel.provider}/${defaultModel.id}`,
			slow: `${alphaModel.provider}/${alphaModel.id}`,
			fast: `${nextModel.provider}/${nextModel.id}`,
		});

		const result = await session.cycleRoleModels(["default", "fast"]);

		expect(result?.role).toBe("fast");
		expect(sessionSettings.getModelRole("slow")).toBe(`${alphaModel.provider}/${alphaModel.id}`);
		expect(session.resolveRoleModelWithThinking("slow").model?.provider).toBe("alpha");
	});

	it("retains a runtime role selector when an unresolved alias member is present", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const fastModel = getAnthropicModelOrThrow("claude-opus-4-5");
		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { slow: `${slowModel.provider}/${slowModel.id}` },
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([defaultModel, slowModel, fastModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		sessionSettings.override("modelRoles", {
			slow: ["pi/default", `${slowModel.provider}/${slowModel.id}`],
			fast: `${fastModel.provider}/${fastModel.id}`,
		});

		const result = await session.cycleRoleModels(["slow", "fast"]);

		expect(result?.role).toBe("fast");
		expect(sessionSettings.getModelRole("slow")).toEqual(["pi/default", `${slowModel.provider}/${slowModel.id}`]);
	});

	it("rejects a role cycle when a newer durable profile wins during credential lookup", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const roles = {
			default: `${defaultModel.provider}/${defaultModel.id}`,
			slow: `${slowModel.provider}/${slowModel.id}:off`,
		};
		await createSession({ initialModelId: defaultModel.id, initialThinkingLevel: Effort.High, modelRoles: roles });
		await commitDurableModelProfileOwnership(sessionSettings, { kind: "profile", profile: "cycle-profile" });
		session.setActiveModelProfile("cycle-profile", true);
		session.setThinkingLevel(Effort.High);
		const before = session.sessionManager.buildSessionContext();
		const credentialRequested = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		const apiKey = vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(() => {
			credentialRequested.resolve();
			return credential.promise;
		});
		try {
			const cycle = session.cycleRoleModels(["default", "slow"]);
			await credentialRequested.promise;
			const winner = await commitDurableModelProfileOwnership(sessionSettings, {
				kind: "profile",
				profile: "newer-profile",
			});
			credential.resolve("test-key");
			await expect(cycle).rejects.toMatchObject({ code: "model_profile_ownership_conflict" });
			expect(readDurableModelProfileOwnership(sessionSettings)).toEqual(winner);
			expect(sessionSettings.getGlobal("modelRoles")).toEqual(roles);
			expect(session.sessionManager.buildSessionContext()).toEqual(before);
			expect(session.model?.id).toBe(defaultModel.id);
			expect(session.thinkingLevel).toBe(Effort.High);
			expect(session.getActiveModelProfile()).toBe("cycle-profile");
		} finally {
			credential.resolve("test-key");
			apiKey.mockRestore();
		}
	});

	it("applies slow role thinking even when plan shares the same model", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const smolModel = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const slowPlanModel = getAnthropicModelOrThrow("claude-opus-4-5");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.Medium,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}`,
				smol: `${smolModel.provider}/${smolModel.id}:low`,
				slow: `${slowPlanModel.provider}/${slowPlanModel.id}:high`,
				plan: `${slowPlanModel.provider}/${slowPlanModel.id}:off`,
			},
		});

		const toSmol = await session.cycleRoleModels(["slow", "default", "smol"]);
		expect(toSmol?.role).toBe("smol");
		expect(toSmol?.thinkingLevel).toBe(Effort.Low);
		expect(session.thinkingLevel).toBe(Effort.Low);

		const toSlow = await session.cycleRoleModels(["slow", "default", "smol"]);
		expect(toSlow?.role).toBe("slow");
		expect(toSlow?.model.id).toBe(slowPlanModel.id);
		expect(toSlow?.thinkingLevel).toBe(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("preserves explicit role thinking when updating default model despite unresolved previous model", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const slowModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {
				default: "anthropic/nonexistent-model:off",
			},
		});

		await session.setModel(slowModel);

		expect(sessionSettings.getModelRole("default")).toBe(`${slowModel.provider}/${slowModel.id}:off`);
	});

	it("applies selected default role thinking to agent invocation state", async () => {
		const initialModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const selectedModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: initialModel.id,
			initialThinkingLevel: Effort.Low,
			modelRoles: {
				default: `${initialModel.provider}/${initialModel.id}:low`,
			},
		});

		await session.setModel(selectedModel, "default", {
			selector: `${selectedModel.provider}/${selectedModel.id}`,
			thinkingLevel: Effort.High,
		});

		expect(session.thinkingLevel).toBe(Effort.High);
		expect(sessionSettings.getModelRole("default")).toBe(`${selectedModel.provider}/${selectedModel.id}:high`);
		expect(session.agent.state.thinkingLevel).toBe(Effort.High);
	});

	it("treats an inherited level on the default role as no explicit level", async () => {
		const initialModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const nonReasoningModel = getAnthropicModelOrThrow("claude-3-haiku-20240307");
		expect(nonReasoningModel.reasoning).toBe(false);

		await createSession({
			initialModelId: initialModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${initialModel.provider}/${initialModel.id}:high` },
		});

		session.setThinkingLevel(Effort.High);
		// The model selector reports `inherit` when the chosen model cannot keep the current level.
		await session.setModel(nonReasoningModel, "default", {
			selector: `${nonReasoningModel.provider}/${nonReasoningModel.id}`,
			thinkingLevel: ThinkingLevel.Inherit,
		});

		expect(session.model?.id).toBe(nonReasoningModel.id);
		expect(session.thinkingLevel).toBe(ThinkingLevel.Off);
		expect(sessionSettings.getModelRole("default")).toBe(`${nonReasoningModel.provider}/${nonReasoningModel.id}`);
	});

	it("resolves an inherited default-role level to the selected reasoning model's level", async () => {
		const initialModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const selectedModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: initialModel.id,
			initialThinkingLevel: Effort.High,
			modelRoles: { default: `${initialModel.provider}/${initialModel.id}:high` },
		});

		session.setThinkingLevel(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.High);
		await session.setModel(selectedModel, "default", {
			selector: `${selectedModel.provider}/${selectedModel.id}`,
			thinkingLevel: ThinkingLevel.Inherit,
		});

		expect(session.model?.id).toBe(selectedModel.id);
		// No explicit level: the session keeps its current level when the new model supports it.
		expect(selectedModel.thinking?.defaultLevel).toBeUndefined();
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(sessionSettings.getModelRole("default")).toBe(`${selectedModel.provider}/${selectedModel.id}`);
	});

	it("resolves subagent model assignments from task.agentModelOverrides", async () => {
		const defaultModel = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const executorModel = getAnthropicModelOrThrow("claude-sonnet-4-6");

		await createSession({
			initialModelId: defaultModel.id,
			initialThinkingLevel: Effort.Low,
			modelRoles: {
				default: `${defaultModel.provider}/${defaultModel.id}:low`,
			},
		});
		sessionSettings.set("task.agentModelOverrides", {
			executor: `${executorModel.provider}/${executorModel.id}:high`,
		});

		const resolved = session.resolveRoleModelWithThinking("executor");

		expect(resolved.model?.id).toBe(executorModel.id);
		expect(resolved.thinkingLevel).toBe(Effort.High);
		expect(resolved.explicitThinkingLevel).toBe(true);
	});

	it("clamps unsupported selections from model metadata", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: undefined,
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth-non-xhigh.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-non-xhigh.yml"));

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		session.setThinkingLevel(Effort.XHigh);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.getAvailableThinkingLevels()).not.toContain("xhigh");
	});

	it("cycles through off before returning to effort levels", async () => {
		const model = getAnthropicModelOrThrow("claude-sonnet-4-5");

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth-cycle-thinking.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-cycle-thinking.yml"));

		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		expect(await session.cycleThinkingLevel()).toBe("off");
		expect(session.thinkingLevel).toBe("off");
		expect(await session.cycleThinkingLevel()).toBe(Effort.Minimal);
		expect(session.thinkingLevel).toBe(Effort.Minimal);
	});
	it("keeps a session thinking override across a suffixed default-chain re-resolution", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected openai/gpt-4o-mini");

		const streamFn: AgentOptions["streamFn"] = (model, context, options) =>
			createMockModel({ responses: [{ content: ["ok"] }] }).stream(model, context, options);
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
			streamFn,
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth-session-effort.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-session-effort.yml"));

		sessionSettings = Settings.isolated({
			"compaction.enabled": false,
			defaultThinkingLevel: Effort.High,
		});
		sessionSettings.setModelRole("default", `${primary.provider}/${primary.id}:high`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});
		session.setConfiguredModelChain(
			"default",
			[`${primary.provider}/${primary.id}:high`, `${fallback.provider}/${fallback.id}`],
			"test",
		);

		await session.setThinkingLevelForControl(Effort.XHigh, false);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
		expect(session.getThinkingScopeForControl()).toBe("session");

		await session.prompt("keep session xhigh through chain re-resolution");
		await session.waitForIdle();

		expect(session.thinkingLevel).toBe(Effort.XHigh);
		expect(session.getThinkingScopeForControl()).toBe("session");
	});

	it("does not mint session scope from a model-default append (issue #4695)", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const codex = getBundledModel("openai-codex", "gpt-5.5");
		if (!codex) throw new Error("Expected openai-codex/gpt-5.5");
		if (codex.thinking?.defaultLevel === undefined) throw new Error("gpt-5.5 expected to carry defaultLevel");

		const agent = new Agent({
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.High,
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth-model-default.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models-model-default.yml"));
		sessionSettings = Settings.isolated();
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: sessionSettings,
			modelRegistry,
		});

		expect(session.getThinkingScopeForControl()).toBe("global config");
		await session.setModelTemporary(codex);
		expect(session.thinkingLevel).toBe(codex.thinking.defaultLevel);
		expect(session.getThinkingScopeForControl()).toBe("global config");
	});

	it("treats a Shift+Tab cycle as operator session intent (issue #4695)", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.High,
			modelRoles: {},
		});
		const cycled = await session.cycleThinkingLevel();
		expect(cycled).toBeDefined();
		expect(session.getThinkingScopeForControl()).toBe("session");
	});

	it("binds a startup model without overwriting durable ownership or the configured default chain", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fallback = getAnthropicModelOrThrow("claude-sonnet-4-6");
		const finalFallback = getAnthropicModelOrThrow("claude-opus-4-5");
		const defaultChain = [
			`${fallback.provider}/${fallback.id}:low`,
			`${finalFallback.provider}/${finalFallback.id}:high`,
		];
		await createSession({
			initialThinkingLevel: Effort.Low,
			modelRoles: { default: defaultChain },
		});
		session.setConfiguredModelChain("default", defaultChain, "modelRoles");
		await commitDurableModelProfileOwnership(sessionSettings, { kind: "profile", profile: "owned-profile" });
		session.setActiveModelProfile("owned-profile", true);
		const ownershipBefore = await readDurableModelProfileOwnership(sessionSettings);
		const modelProfileBefore = sessionSettings.get("modelProfile.default");
		const rolesBefore = sessionSettings.getModelRole("default");
		const chainBefore = session.getConfiguredModelChain("default");
		const activeProfileBefore = session.getActiveModelProfile();
		const entriesBefore = session.sessionManager.getEntries().length;

		expect(await session.bindStartupModelForControl(fallback, undefined, ThinkingLevel.High)).toBe(true);
		expect(session.model?.id).toBe(fallback.id);
		expect(session.thinkingLevel).toBe(Effort.High);
		expect(await readDurableModelProfileOwnership(sessionSettings)).toEqual(ownershipBefore);
		expect(sessionSettings.get("modelProfile.default")).toBe(modelProfileBefore);
		expect(sessionSettings.getModelRole("default")).toEqual(rolesBefore);
		expect(session.getConfiguredModelChain("default")).toEqual(chainBefore);
		expect(session.getActiveModelProfile()).toBe(activeProfileBefore);
		expect(session.sessionManager.getEntries().length).toBe(entriesBefore);
		// The startup bind authorization is one-shot for this session.
		expect(await session.bindStartupModelForControl(primary)).toBe(false);
	});

	it("refuses startup binding after the session has selected a model", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fallback = getAnthropicModelOrThrow("claude-sonnet-4-6");
		await createSession({
			initialModelId: primary.id,
			initialThinkingLevel: Effort.Low,
			modelRoles: { default: `${fallback.provider}/${fallback.id}` },
		});
		expect(await session.bindStartupModelForControl(fallback)).toBe(false);
		expect(session.model?.id).toBe(primary.id);
	});

	it("refuses startup binding for a model outside the configured default role", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const fallback = getAnthropicModelOrThrow("claude-sonnet-4-6");
		await createSession({
			initialThinkingLevel: Effort.Low,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
		});
		expect(await session.bindStartupModelForControl(fallback)).toBe(false);
		expect(session.model).toBeUndefined();
	});

	it("refuses a project-configured default model excluded by enabledModels", async () => {
		const allowed = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const excluded = getBundledModel("openai", "gpt-4o-mini");
		if (!excluded) throw new Error("Expected bundled openai gpt-4o-mini");
		const workspace = path.join(tempDir.path(), "workspace");
		const agentDir = path.join(tempDir.path(), "agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({ enabledModels: [`${allowed.provider}/${allowed.id}`] }),
		);
		await Bun.write(
			path.join(workspace, ".gjc", "config.yml"),
			YAML.stringify({ modelRoles: { default: `${excluded.provider}/${excluded.id}` } }),
		);
		resetSettingsForTest();
		const settings = await Settings.init({ cwd: workspace, agentDir });
		sessionSettings = settings;
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "startup-bind-auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const agent = new Agent({
			initialState: {
				model: undefined,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Low,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		expect(settings.get("enabledModels")).toEqual([`${allowed.provider}/${allowed.id}`]);
		expect(settings.getModelRole("default")).toBe(`${excluded.provider}/${excluded.id}`);
		expect(await session.bindStartupModelForControl(excluded)).toBe(false);
		expect(session.model).toBeUndefined();
	});

	it("resolves the default-role effective model through enabledModels fallbacks", async () => {
		const allowed = getAnthropicModelOrThrow("claude-sonnet-4-5");
		const excluded = getBundledModel("openai", "gpt-4o-mini");
		if (!excluded) throw new Error("Expected bundled openai gpt-4o-mini");
		const workspace = path.join(tempDir.path(), "workspace");
		const agentDir = path.join(tempDir.path(), "agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({ enabledModels: [`${allowed.provider}/${allowed.id}`] }),
		);
		await Bun.write(
			path.join(workspace, ".gjc", "config.yml"),
			YAML.stringify({
				modelRoles: { default: [`${excluded.provider}/${excluded.id}`, `${allowed.provider}/${allowed.id}`] },
			}),
		);
		resetSettingsForTest();
		const settings = await Settings.init({ cwd: workspace, agentDir });
		sessionSettings = settings;
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "allowed-fallback-auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const agent = new Agent({
			initialState: {
				model: undefined,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Low,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		const controls = createSdkPreferenceControls(session);
		const defaultRole = controls
			.readRoles()
			.defaults.roles.find(role => role.role === "default" && role.target === "modelRoles");
		expect(defaultRole?.effective).toMatchObject({ provider: allowed.provider, modelId: allowed.id });
		expect(await session.bindStartupModelForControl(allowed)).toBe(true);
		expect(session.model?.id).toBe(allowed.id);
		controls.dispose();
	});

	it("releases startup binding admission and restores retryability when validation misses its deadline", async () => {
		const primary = getAnthropicModelOrThrow("claude-sonnet-4-5");
		await createSession({
			initialThinkingLevel: Effort.Low,
			modelRoles: { default: `${primary.provider}/${primary.id}` },
		});
		const originalGetApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		const firstValidation = Promise.withResolvers<string | undefined>();
		let calls = 0;
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, sessionId, options) => {
			calls += 1;
			if (calls === 1) return firstValidation.promise;
			return originalGetApiKey(model, sessionId, options);
		});
		const startedAt = Date.now();
		const result = await session.withSdkControlMutation(
			() => session.bindStartupModelForControl(primary, undefined, undefined, { deadline: Date.now() + 50 }),
			{ signal: AbortSignal.timeout(1_000) },
		);
		expect(result).toBe(false);
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		firstValidation.resolve("late-key");
		await Bun.sleep(0);
		expect(session.model).toBeUndefined();
		expect(await session.withSdkControlMutation(async () => "admitted")).toBe("admitted");
		expect(await session.bindStartupModelForControl(primary)).toBe(true);
		expect(session.model?.id).toBe(primary.id);
	});
});
