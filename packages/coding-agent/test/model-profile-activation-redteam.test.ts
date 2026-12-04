import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import { parseArgs } from "../src/cli/args";
import {
	activateModelProfile,
	applyPreparedModelProfileActivation,
	prepareModelProfileActivation,
} from "../src/config/model-profile-activation";
import type { ModelProfileDefinition } from "../src/config/model-profiles";
import type { ModelSelectorValue } from "../src/config/model-selector-value";
import { Settings } from "../src/config/settings";
import type { DefaultFallbackRuntimeState, PreparedProfileModelSelection } from "../src/session/agent-session";

const model = (provider: string, id: string): Model =>
	({ provider, id, name: id, api: "openai-responses", contextWindow: 1000, maxTokens: 1000 }) as Model;
const fallbackRuntimeState = {
	chain: {},
	controller: {},
	exhaustedLastTurn: false,
} as DefaultFallbackRuntimeState;

function fakeRegistry(options?: {
	missingProviders?: string[];
	usableAuthProviders?: string[];
	profiles?: ModelProfileDefinition[];
	models?: Model[];
}) {
	const profiles = new Map<string, ModelProfileDefinition>();
	for (const profile of options?.profiles ?? []) {
		profiles.set(profile.name, profile);
	}
	const missing = new Set(options?.missingProviders ?? []);
	const usableAuth = new Set(options?.usableAuthProviders ?? []);
	const models = options?.models ?? [
		model("provider-a", "default"),
		model("provider-a", "alternate"),
		model("provider-b", "executor"),
		model("provider-a", "architect"),
	];
	return {
		getModelProfile: (name: string) => profiles.get(name),
		getModelProfiles: () => new Map(profiles),
		getAvailableModelProfileNames: () => [...profiles.keys()].sort(),
		getApiKeyForProvider: async (provider: string) => (missing.has(provider) ? undefined : `key-${provider}`),
		hasUsableAuthForProvider: (provider: string) => usableAuth.has(provider),
		getAll: () => models,
		resolveCanonicalModel: () => undefined,
		getCanonicalVariants: () => [],
		getCanonicalId: () => undefined,
		isSelectorCircuitOpen: () => false,
	};
}

function fakeSession(initial = model("provider-a", "initial")) {
	let activeModelProfile: string | undefined;
	let preProfileModel: Model | undefined;
	const profileInstalledRoles = new Map<string, ModelSelectorValue | undefined>();
	const profileInstalledAgentOverrides = new Map<string, ModelSelectorValue | undefined>();
	const installedModelRoles = new Map<string, ModelSelectorValue>();
	const installedAgentModelOverrides = new Map<string, ModelSelectorValue>();
	const manualModelRoles = new Set<string>();
	const manualAgentModelOverrides = new Set<string>();
	const configuredAgentModelOverrides = new Set<string>();
	return {
		model: initial as Model | undefined,
		thinkingLevel: ThinkingLevel.Low as ThinkingLevel | undefined,
		sessionId: "session-1",
		committedModelSelections: [] as PreparedProfileModelSelection[],
		async prepareModelSelectionForProfileActivation(
			next: Model,
			thinkingLevel?: ThinkingLevel,
			signal?: AbortSignal,
		): Promise<PreparedProfileModelSelection> {
			signal?.throwIfAborted();
			return {
				sessionId: this.sessionId,
				model: next,
				thinkingLevel,
				committedThinkingLevel: thinkingLevel,
				previousModel: this.model,
				previousThinkingLevel: this.thinkingLevel,
				previousThinkingLevelMutationRevision: 0,
				previousEditMode: "hashline",
				signal,
			};
		},
		commitPreparedProfileModelSelection(selection: PreparedProfileModelSelection): void {
			selection.signal?.throwIfAborted();
			if (
				this.sessionId !== selection.sessionId ||
				this.model !== selection.previousModel ||
				this.thinkingLevel !== selection.previousThinkingLevel
			)
				throw new Error("Session changed while publishing profile");
			this.model = selection.model;
			this.thinkingLevel = selection.committedThinkingLevel;
			this.committedModelSelections.push(selection);
		},
		setModelTemporaryCalls: [] as Array<{ model: Model; thinkingLevel?: ThinkingLevel }>,
		configuredModelChains: new Map<string, readonly string[]>(),
		setConfiguredModelChainCalls: [] as Array<{ role: string; entries: readonly string[] }>,
		profileInstalledRoles,
		profileInstalledAgentOverrides,
		installedModelRoles,
		installedAgentModelOverrides,
		defaultFallbackRuntimeState: fallbackRuntimeState,
		defaultFallbackRuntimeRestoreCalls: 0,
		getConfiguredModelChain(role: string) {
			return this.configuredModelChains.get(role);
		},
		setConfiguredModelChain(role: string, entries: readonly string[]) {
			this.setConfiguredModelChainCalls.push({ role, entries: [...entries] });
			this.configuredModelChains.set(role, [...entries]);
		},
		setActiveModelProfile(name: string | undefined) {
			activeModelProfile = name;
		},
		getActiveModelProfile() {
			return activeModelProfile;
		},
		getProfileInstalledOverrideKeys() {
			return {
				modelRoles: [...profileInstalledRoles.keys()],
				agentModelOverrides: [...profileInstalledAgentOverrides.keys()],
			};
		},
		getProfileInstalledOverrideState() {
			return {
				modelRoles: new Map(profileInstalledRoles),
				agentModelOverrides: new Map(profileInstalledAgentOverrides),
				installedModelRoles: new Map(installedModelRoles),
				installedAgentModelOverrides: new Map(installedAgentModelOverrides),
				manualModelRoles: new Set(manualModelRoles),
				manualAgentModelOverrides: new Set(manualAgentModelOverrides),
				configuredAgentModelOverrides: new Set(configuredAgentModelOverrides),
				preProfileModel,
			};
		},
		restoreProfileInstalledOverrideState(state: {
			modelRoles: ReadonlyMap<string, ModelSelectorValue | undefined>;
			agentModelOverrides: ReadonlyMap<string, ModelSelectorValue | undefined>;
			installedModelRoles: ReadonlyMap<string, ModelSelectorValue>;
			installedAgentModelOverrides: ReadonlyMap<string, ModelSelectorValue>;
			manualModelRoles: ReadonlySet<string>;
			manualAgentModelOverrides: ReadonlySet<string>;
			configuredAgentModelOverrides: ReadonlySet<string>;
			preProfileModel: Model | undefined;
		}) {
			profileInstalledRoles.clear();
			for (const [role, value] of state.modelRoles) profileInstalledRoles.set(role, value);
			profileInstalledAgentOverrides.clear();
			for (const [role, value] of state.agentModelOverrides) profileInstalledAgentOverrides.set(role, value);
			installedModelRoles.clear();
			for (const [role, value] of state.installedModelRoles) installedModelRoles.set(role, value);
			installedAgentModelOverrides.clear();
			for (const [role, value] of state.installedAgentModelOverrides) installedAgentModelOverrides.set(role, value);
			manualModelRoles.clear();
			for (const role of state.manualModelRoles) manualModelRoles.add(role);
			manualAgentModelOverrides.clear();
			for (const role of state.manualAgentModelOverrides) manualAgentModelOverrides.add(role);
			configuredAgentModelOverrides.clear();
			for (const role of state.configuredAgentModelOverrides) configuredAgentModelOverrides.add(role);
			preProfileModel = state.preProfileModel;
		},
		noteProfileInstalledOverrides(
			modelRoles: readonly string[],
			agentModelOverrides: readonly string[],
			previousModel: Model | undefined,
			baseline?: {
				modelRoles: Readonly<Record<string, ModelSelectorValue>>;
				agentModelOverrides: Readonly<Record<string, ModelSelectorValue>>;
			},
			installed?: {
				modelRoles: Readonly<Record<string, ModelSelectorValue>>;
				agentModelOverrides: Readonly<Record<string, ModelSelectorValue>>;
			},
			manual?: { modelRoles: readonly string[]; agentModelOverrides: readonly string[] },
		) {
			preProfileModel ??= previousModel;
			for (const role of [...profileInstalledRoles.keys()]) {
				if (!modelRoles.includes(role)) {
					profileInstalledRoles.delete(role);
					installedModelRoles.delete(role);
				}
			}
			for (const role of [...profileInstalledAgentOverrides.keys()]) {
				if (!agentModelOverrides.includes(role)) {
					profileInstalledAgentOverrides.delete(role);
					installedAgentModelOverrides.delete(role);
				}
			}
			for (const role of modelRoles) {
				if (!profileInstalledRoles.has(role)) profileInstalledRoles.set(role, baseline?.modelRoles[role]);
			}
			for (const role of agentModelOverrides) {
				if (!profileInstalledAgentOverrides.has(role))
					profileInstalledAgentOverrides.set(role, baseline?.agentModelOverrides[role]);
			}
			for (const role of modelRoles) {
				const value = installed?.modelRoles[role];
				if (value !== undefined) installedModelRoles.set(role, value);
			}
			for (const role of agentModelOverrides) {
				const value = installed?.agentModelOverrides[role];
				if (value !== undefined) installedAgentModelOverrides.set(role, value);
			}
			manualModelRoles.clear();
			for (const role of manual?.modelRoles ?? []) manualModelRoles.add(role);
			manualAgentModelOverrides.clear();
			for (const role of manual?.agentModelOverrides ?? []) manualAgentModelOverrides.add(role);
		},
		getDefaultFallbackRuntimeState() {
			return this.defaultFallbackRuntimeState;
		},
		restoreDefaultFallbackRuntimeState(state: DefaultFallbackRuntimeState) {
			this.defaultFallbackRuntimeRestoreCalls += 1;
			this.defaultFallbackRuntimeState = state;
		},
		async setModelTemporary(next: Model, thinkingLevel?: ThinkingLevel) {
			this.setModelTemporaryCalls.push({ model: next, thinkingLevel });
			this.model = next;
			this.thinkingLevel = thinkingLevel;
		},
	};
}

function instrumentSettings(settings: Settings) {
	const setCalls: string[] = [];
	const overrideCalls: string[] = [];
	let flushCount = 0;
	const originalSet = settings.set.bind(settings);
	const originalOverride = settings.override.bind(settings);
	settings.set = ((path: never, value: never) => {
		setCalls.push(path);
		return originalSet(path, value);
	}) as typeof settings.set;
	settings.override = ((path: never, value: never) => {
		overrideCalls.push(path);
		return originalOverride(path, value);
	}) as typeof settings.override;
	settings.flush = async () => {
		flushCount += 1;
	};
	return {
		setCalls,
		overrideCalls,
		get flushCount() {
			return flushCount;
		},
	};
}

describe("model profile activation red-team", () => {
	test("fully unresolved custom non-default role fails atomically", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({
			"task.agentModelOverrides": { executor: "provider-a/original" },
			"modelProfile.default": "old-profile",
		});
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			profiles: [
				{
					name: "unresolved-role",
					requiredProviders: [],
					modelMapping: { default: "provider-a/default:high", executor: "provider-b/missing" },
					source: "user",
				},
			],
		});

		await expect(
			activateModelProfile({ session, modelRegistry: registry, settings, profileName: "unresolved-role" }),
		).rejects.toThrow(/executor selectors do not match any catalog model/);
		expect(session.model?.id).toBe("initial");
		expect(settings.get("task.agentModelOverrides")).toEqual({ executor: "provider-a/original" });
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual([]);
		expect(calls.flushCount).toBe(0);
	});

	test("live activation does not admit a model from an OAuth row when token resolution fails", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({ "modelProfile.default": "old-profile" });
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			missingProviders: ["provider-a"],
			usableAuthProviders: ["provider-a"],
			profiles: [
				{
					name: "live-oauth",
					requiredProviders: [],
					modelMapping: { default: "provider-a/default" },
					source: "user",
				},
			],
		});
		const attemptedProviders: string[] = [];
		const getApiKeyForProvider = registry.getApiKeyForProvider;
		registry.getApiKeyForProvider = async provider => {
			attemptedProviders.push(provider);
			return getApiKeyForProvider(provider);
		};

		await expect(
			activateModelProfile({ session, modelRegistry: registry, settings, profileName: "live-oauth" }),
		).rejects.toMatchObject({ code: "authentication_failed", providers: ["provider-a"], role: "default" });
		expect(attemptedProviders).toContain("provider-a");
		expect(session.model?.id).toBe("initial");
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual([]);
		expect(calls.flushCount).toBe(0);
	});

	test("registry profile rejects an unresolved qualified role even when its default resolves", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({ "modelProfile.default": "old-profile" });
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			profiles: [
				{
					name: "registry-unresolved-role",
					requiredProviders: ["provider-a"],
					modelMapping: { default: "provider-a/default", executor: "provider-b/missing" },
					source: "registry",
				},
			],
		});

		await expect(
			activateModelProfile({ session, modelRegistry: registry, settings, profileName: "registry-unresolved-role" }),
		).rejects.toThrow(/executor selectors do not match any catalog model/);
		expect(session.model?.id).toBe("initial");
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual([]);
	});

	test("ATOMICITY: one missing required provider hard-blocks naming only missing providers with zero mutation", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({
			"task.agentModelOverrides": { executor: "provider-a/original" },
			"modelProfile.default": "old-profile",
		});
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			missingProviders: ["provider-b"],
			profiles: [
				{
					name: "needs-two",
					requiredProviders: ["provider-a", "provider-b"],
					modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
					source: "user",
				},
			],
		});
		await expect(
			activateModelProfile({ session, modelRegistry: registry, settings, profileName: "needs-two" }),
		).rejects.toThrow(
			'Model profile "needs-two" requires credentials for: provider-b. Run /login and configure the missing provider(s), then retry.',
		);
		expect(session.model?.id).toBe("initial");
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.committedModelSelections).toEqual([]);
		expect(settings.get("task.agentModelOverrides")).toEqual({ executor: "provider-a/original" });
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual([]);
		expect(calls.flushCount).toBe(0);
	});

	test("AUTHZ: underdeclared mapped provider is a resolution-time candidate, not an activation gate", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({
			"task.agentModelOverrides": { executor: "provider-a/original" },
			"modelProfile.default": "old-profile",
		});
		instrumentSettings(settings);
		const registry = fakeRegistry({
			missingProviders: ["provider-b"],
			profiles: [
				{
					name: "underdeclared-provider",
					requiredProviders: ["provider-a"],
					modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
					source: "user",
				},
			],
		});
		const probes: string[] = [];
		const getApiKeyForProvider = registry.getApiKeyForProvider;
		registry.getApiKeyForProvider = async (provider: string) => {
			probes.push(provider);
			return getApiKeyForProvider(provider);
		};

		// Only explicitly declared requiredProviders hard-gate activation.
		// Mapped fallback providers (provider-b) are resolved entry-by-entry at
		// request time, so activation succeeds and the mapped selector is kept.
		await activateModelProfile({ session, modelRegistry: registry, settings, profileName: "underdeclared-provider" });
		expect(settings.get("task.agentModelOverrides").executor).toBe("provider-b/executor");
		expect(probes).toContain("provider-b");
	});

	test("AUTHZ: alternative credentials are probed and rewrite an unavailable mapped provider", async () => {
		const session = fakeSession();
		const settings = Settings.isolated();
		const registry = fakeRegistry({
			missingProviders: ["provider-b"],
			models: [model("provider-a", "default"), model("provider-c", "executor")],
			profiles: [
				{
					name: "alternative-mapped-provider",
					requiredProviders: ["provider-a"],
					alternativeProviderGroups: [["provider-b", "provider-c"]],
					modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
					source: "user",
				},
			],
		});

		await activateModelProfile({
			session,
			modelRegistry: registry,
			settings,
			profileName: "alternative-mapped-provider",
		});

		expect(settings.get("task.agentModelOverrides").executor).toBe("provider-c/executor");
	});

	test("AUTHZ: fallback proxy routing keeps a directly authenticated mapped provider direct", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({
			"modelProfile.proxyProvider": "litellm",
			"modelProfile.proxyMode": "fallback",
		});
		const profile: ModelProfileDefinition = {
			name: "registry-direct-mapped-provider",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
			source: "registry",
		};
		const registry = {
			...fakeRegistry({
				profiles: [profile],
				models: [
					model("provider-a", "default"),
					model("provider-b", "executor"),
					model("litellm", "provider-b/executor"),
				],
			}),
			// provider-a/b model user-declared custom providers here; declaring
			// them keeps the unknown-provider gate out of this proxy-routing test.
			getConfiguredProviderIds: () => ["litellm", "provider-a", "provider-b"],
			getApiKeyForProvider: async (provider: string) => `key-${provider}`,
		};

		await activateModelProfile({ session, modelRegistry: registry, settings, profileName: profile.name });

		expect(settings.get("task.agentModelOverrides").executor).toBe("provider-b/executor");
	});

	test("--default failure path does not persist or flush modelProfile.default", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({ "modelProfile.default": "old-profile" });
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			profiles: [
				{
					name: "bad-default",
					requiredProviders: [],
					modelMapping: { default: "provider-a/missing" },
					source: "user",
				},
			],
		});

		await expect(
			activateModelProfile(
				{ session, modelRegistry: registry, settings, profileName: "bad-default" },
				{ persistDefault: true },
			),
		).rejects.toThrow('Model profile "bad-default" default selector did not resolve: provider-a/missing');
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual([]);
		expect(calls.flushCount).toBe(0);
	});

	test("session-only activation does not persist model roles, agent overrides, default profile, or models config", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({
			modelRoles: { default: "provider-a/original-default" },
			"task.agentModelOverrides": { critic: "provider-a/original-critic" },
			"modelProfile.default": "old-profile",
		});
		const calls = instrumentSettings(settings);
		const registry = fakeRegistry({
			profiles: [
				{
					name: "session-only",
					requiredProviders: [],
					modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
					source: "user",
				},
			],
		});

		await activateModelProfile({ session, modelRegistry: registry, settings, profileName: "session-only" });
		expect(session.committedModelSelections).toHaveLength(1);
		expect(session.model).toMatchObject({ provider: "provider-a", id: "default" });
		expect(session.thinkingLevel).toBeUndefined();
		expect(session.configuredModelChains.get("default")).toEqual(["provider-a/default"]);
		expect(session.getActiveModelProfile()).toBe("session-only");
		expect(settings.get("modelRoles")).toEqual({ default: "provider-a/original-default" });
		expect(settings.get("task.agentModelOverrides")).toEqual({
			critic: "provider-a/original-critic",
			executor: "provider-b/executor",
		});
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(calls.setCalls).toEqual([]);
		expect(calls.overrideCalls).toEqual(["modelRoles", "task.agentModelOverrides"]);
		expect(calls.flushCount).toBe(0);
	});

	test("profile refresh restores dropped assignments and preserves unchanged fallback progress", async () => {
		const session = fakeSession(model("provider-a", "alternate"));
		const defaultChain = ["provider-a/default", "provider-a/alternate"];
		session.setConfiguredModelChain("default", defaultChain);
		session.setActiveModelProfile("editable");
		session.profileInstalledAgentOverrides.set("executor", "provider-a/original-executor");
		session.profileInstalledAgentOverrides.set("critic", "provider-a/architect");
		session.installedAgentModelOverrides.set("executor", "provider-b/executor");
		session.installedAgentModelOverrides.set("critic", "provider-a/architect");
		const settings = Settings.isolated({
			modelRoles: { planner: "provider-a/architect" },
			"task.agentModelOverrides": {
				executor: "provider-a/manual-executor",
				critic: "provider-a/architect",
			},
		});
		settings.override("task.agentModelOverrides", {
			executor: "provider-a/manual-executor",
			critic: "provider-a/architect",
		});
		const prepared = await prepareModelProfileActivation({
			session,
			modelRegistry: fakeRegistry({
				profiles: [
					{
						name: "editable",
						requiredProviders: [],
						modelMapping: {
							default: defaultChain,
							executor: "provider-b/executor",
							critic: "provider-b/executor",
						},
						source: "user",
					},
				],
			}),
			settings,
			profileName: "editable",
			preserveManualOverrides: true,
		});

		await applyPreparedModelProfileActivation(prepared, { preserveDefaultModelSelection: true });

		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/manual-executor",
			critic: "provider-b/executor",
		});
		expect(settings.get("modelRoles")).toEqual({ planner: "provider-a/architect" });
		expect(session.model?.id).toBe("alternate");
		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.committedModelSelections).toEqual([]);
		expect(session.configuredModelChains.get("default")).toEqual(defaultChain);
		expect(session.setConfiguredModelChainCalls).toHaveLength(1);
		expect(session.defaultFallbackRuntimeState).toBe(fallbackRuntimeState);
		expect(session.defaultFallbackRuntimeRestoreCalls).toBe(0);
		expect(session.profileInstalledAgentOverrides.has("executor")).toBe(false);
		expect(session.installedAgentModelOverrides.get("critic")).toBe("provider-b/executor");

		const explicitReselection = await prepareModelProfileActivation({
			session,
			modelRegistry: fakeRegistry({
				profiles: [
					{
						name: "editable",
						requiredProviders: [],
						modelMapping: { executor: "provider-b/executor" },
						source: "user",
					},
				],
			}),
			settings,
			profileName: "editable",
		});
		await applyPreparedModelProfileActivation(explicitReselection, { preserveDefaultModelSelection: true });
		expect(settings.get("task.agentModelOverrides").executor).toBe("provider-b/executor");
	});

	test("unknown profile name lists available names", async () => {
		const registry = fakeRegistry({
			profiles: [
				{ name: "zeta", requiredProviders: [], modelMapping: {}, source: "user" },
				{ name: "alpha", requiredProviders: [], modelMapping: {}, source: "user" },
			],
		});

		await expect(
			activateModelProfile({
				session: fakeSession(),
				modelRegistry: registry,
				settings: Settings.isolated(),
				profileName: "missing",
			}),
		).rejects.toThrow('Unknown model profile "missing". Available profiles: alpha, zeta');
	});

	test("precedence: default profile then --mpreset session override, explicit role flag wins for that role", async () => {
		const session = fakeSession();
		const settings = Settings.isolated({ "modelProfile.default": "default-profile" });
		const registry = fakeRegistry({
			profiles: [
				{
					name: "default-profile",
					requiredProviders: [],
					modelMapping: { default: "provider-a/default", executor: "provider-b/executor" },
					source: "user",
				},
				{
					name: "session-profile",
					requiredProviders: [],
					modelMapping: {
						default: "provider-a/alternate",
						executor: "provider-a/architect",
						architect: "provider-b/executor",
					},
					source: "user",
				},
			],
		});

		await activateModelProfile({
			session,
			modelRegistry: registry,
			settings,
			profileName: settings.get("modelProfile.default")!,
		});
		await activateModelProfile({ session, modelRegistry: registry, settings, profileName: "session-profile" });
		settings.override("task.agentModelOverrides", {
			...settings.get("task.agentModelOverrides"),
			executor: "explicit/executor",
		});

		expect(
			session.committedModelSelections.map(selection => `${selection.model.provider}/${selection.model.id}`),
		).toEqual(["provider-a/default", "provider-a/alternate"]);
		expect(session.model?.id).toBe("alternate");
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "explicit/executor",
			architect: "provider-b/executor",
		});
		expect(settings.get("modelProfile.default")).toBe("default-profile");
	});

	test("CLI rejects --default without --mpreset and parses both --mpreset forms", () => {
		expect(() => parseArgs(["--default"])).toThrow("--default requires --mpreset <name>");
		expect(parseArgs(["--mpreset=alpha"]).mpreset).toBe("alpha");
		expect(parseArgs(["--mpreset", "beta"]).mpreset).toBe("beta");
		expect(parseArgs(["--mpreset", "gamma", "--default"])).toMatchObject({ mpreset: "gamma", default: true });
	});
});
