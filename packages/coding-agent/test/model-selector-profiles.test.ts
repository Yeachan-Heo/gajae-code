import { beforeAll, describe, expect, test, vi } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import { kNoAuth } from "@gajae-code/coding-agent/config/model-registry";
import { recordProviderAuthHealth } from "@gajae-code/coding-agent/config/provider-auth-health";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	ModelSelectorComponent,
	type ModelSelectorSelection,
} from "@gajae-code/coding-agent/modes/components/model-selector";
import { SelectorController } from "@gajae-code/coding-agent/modes/controllers/selector-controller";
import { setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { PreparedProfileModelSelection } from "@gajae-code/coding-agent/session/agent-session";
import type { TUI } from "@gajae-code/tui";
import { createMainRootStub } from "./helpers/main-root-stub";
import { loadTestTheme } from "./helpers/test-theme";

const model = (provider: string, id: string): Model =>
	({ provider, id, name: id, api: "openai-responses", contextWindow: 1000, maxTokens: 1000 }) as Model;

function normalizeRenderedText(text: string): string {
	return text
		.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function invertedBadge(label: string, color: Parameters<typeof theme.getFgAnsi>[0]): string {
	const bgAnsi = theme.getFgAnsi(color).replace(/\x1b\[38;/g, "\x1b[48;");
	return `${bgAnsi}\x1b[30m ${label} \x1b[39m\x1b[49m`;
}

let testTheme = await loadTestTheme();

const MODEL_CURSOR = "›";
const ROLE_DOWN = "\x1b[B";

function selectedRoleLine(selector: ModelSelectorComponent): string {
	return (
		Bun.stripANSI(selector.render(220).join("\n"))
			.split("\n")
			.find(line => line.includes(MODEL_CURSOR)) ?? ""
	);
}

function selectRoleRow(selector: ModelSelectorComponent, label: string): void {
	for (let index = 0; index < 80; index++) {
		if (selectedRoleLine(selector).includes(label)) return;
		selector.handleInput(ROLE_DOWN);
	}
	throw new Error(`role row ${label} not reachable`);
}

function selectAddRowForSelectedRole(selector: ModelSelectorComponent): void {
	for (let index = 0; index < 20; index++) {
		const line = selectedRoleLine(selector);
		if (line.includes("+ retry model") || line.includes("+ alternative")) return;
		selector.handleInput(ROLE_DOWN);
	}
	throw new Error("add-model row not reachable");
}

const defaultModel = model("provider-a", "default");
const alternateModel = model("provider-a", "alternate");
const aliasModel = model("provider-b", "org/flare-alias");
const providerBDefault = model("provider-b", "default");
const profile: ModelProfileDefinition = {
	name: "profile-a",
	displayName: "Profile Alpha",
	requiredProviders: ["provider-a"],
	modelMapping: { default: "provider-a/default:high", executor: "provider-a/alternate" },
	source: "user",
};
const profileB: ModelProfileDefinition = {
	name: "codex-eco",
	requiredProviders: ["provider-b"],
	modelMapping: { default: "provider-b/default" },
	source: "user",
};

function createRegistry(options: { missingCredentials?: boolean } = {}) {
	const profiles = new Map([
		[profile.name, profile],
		[profileB.name, profileB],
	]);
	return {
		refresh: vi.fn(async () => {}),
		refreshProvider: vi.fn(async () => {}),
		getError: () => undefined,
		getAvailable: () => [defaultModel, alternateModel, aliasModel, providerBDefault],
		getAll: () => [defaultModel, alternateModel, aliasModel, providerBDefault],
		hasConfiguredProviderAuth: () => false,
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		getCanonicalModels: () => [],
		getCanonicalModelSelections: () => [],
		resolveCanonicalModel: () => undefined,
		lookupAliasExists: (alias: string) => alias === "flare-alias",
		resolveModelByLookupAlias: vi.fn(
			(
				_alias: string,
				lookupOptions?: {
					candidates?: readonly Model[];
					sessionId?: string;
					credentialSessionId?: string;
				},
			) => lookupOptions?.candidates?.find(candidate => candidate === aliasModel),
		),
		getModelProfiles: () => new Map(profiles),
		getModelProfile: (name: string) => profiles.get(name),
		getAvailableModelProfileNames: () => [...profiles.keys()],
		getApiKeyForProvider: async () => (options.missingCredentials ? undefined : "key"),
		getApiKey: async (_model: Model, _credentialSessionId?: string) => "key",
	};
}

type TestModelRegistry = {
	getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
	getModelProfile: (name: string) => ModelProfileDefinition | undefined;
} & Record<string, unknown>;

function createSelector(
	onSelect: (selection: ModelSelectorSelection) => void,
	options: {
		temporaryOnly?: boolean;
		rolesFirst?: boolean;
		initialSearchInput?: string;
		settings?: Settings;
		currentModel?: Model;
		currentThinkingLevel?: ThinkingLevel;
		activeModelProfile?: string;
		configuredDefaultChain?: readonly string[];
		sessionDefaultChain?: readonly string[];
		registry?: TestModelRegistry;
		sessionId?: string;
		rows?: number;
	} = {},
) {
	const ui = { terminal: { columns: 110, rows: options.rows ?? 26 }, requestRender: vi.fn() } as unknown as TUI;
	return new ModelSelectorComponent(
		ui,
		options.currentModel,
		options.settings ?? Settings.isolated(),
		(options.registry ?? createRegistry()) as never,
		[],
		onSelect,
		() => {},
		{ ...options, sessionId: options.sessionId },
	);
}

test("rolesFirst opens on Roles and Escape cancels without a session assignment", async () => {
	setThemeInstance(testTheme);
	const select = vi.fn();
	const picker = createSelector(select, { rolesFirst: true });
	await Bun.sleep(0);
	const raw = picker.render(80).join("\n");
	const rendered = normalizeRenderedText(raw);
	expect(rendered).toContain("Roles");
	for (const tag of ["DEFAULT", "EXECUTOR", "ARCHITECT", "PLANNER", "CRITIC", "IMAGE"]) {
		expect(rendered).toContain(tag);
	}
	expect(raw).toContain(invertedBadge("DEFAULT  ", "success"));
	picker.handleInput("\x1b");
	expect(select).not.toHaveBeenCalled();
	picker.dispose();
});

function createControllerContext(options: { missingCredentials?: boolean } = {}) {
	const settings = Settings.isolated({
		"task.agentModelOverrides": { executor: "provider-a/original-executor" },
		"modelProfile.default": "old-profile",
	});
	const flush = vi.fn(async () => {});
	settings.flushOrThrow = flush as typeof settings.flushOrThrow;
	const setCalls: Array<{ path: string; value: unknown }> = [];
	const markUserModelSelection = vi.fn();
	const originalSet = settings.set.bind(settings);
	settings.set = ((path: never, value: never) => {
		setCalls.push({ path: path as string, value });
		return originalSet(path, value);
	}) as typeof settings.set;
	// "Set as default" writes through one atomic durable batch (ownership CAS plus the
	// default/thinking patches) instead of settings.set + flushOrThrow, so the durable
	// write has to be observed at the batch commit, not at the synchronous setter.
	const committedWrites: Array<{ path: string; value: unknown }> = [];
	const durableCommits = vi.fn();
	const originalCommitAtomicBatchWithCurrent = settings.commitAtomicBatchWithCurrent.bind(settings);
	settings.commitAtomicBatchWithCurrent = (async buildPatches => {
		return originalCommitAtomicBatchWithCurrent(async current => {
			const patches = await buildPatches(current);
			for (const patch of patches) {
				if (patch.op === "set") committedWrites.push({ path: patch.path, value: patch.value });
			}
			if (patches.length > 0) durableCommits();
			return patches;
		});
	}) as typeof settings.commitAtomicBatchWithCurrent;
	const session = {
		settings,
		model: alternateModel as Model | undefined,
		thinkingLevel: ThinkingLevel.Low as ThinkingLevel | undefined,
		sessionId: "session-1",
		scopedModels: [],
		messages: [],
		modelRegistry: createRegistry(options),
		markUserModelSelection,
		isFastForProvider: () => false,
		isFastForSubagentProvider: () => false,
		isFastModeActive: () => false,
		isUltrafastForProvider: () => false,
		isUltrafastForSubagentProvider: () => false,
		isUltrafastActive: () => false,
		async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
			return body();
		},
		configuredChains: {} as Record<string, readonly string[]>,
		getConfiguredModelChain(role: string): readonly string[] | undefined {
			return this.configuredChains[role];
		},
		getConfiguredModelChainState(_role: string):
			| {
					entries: readonly string[];
					origin: string;
					identity?: string;
					explicitHead: boolean;
			  }
			| undefined {
			return undefined;
		},
		setConfiguredModelChain(role: string, entries: readonly string[]) {
			this.configuredChains[role] = entries;
		},
		disposed: false,
		get sessionLifecycle() {
			return Object.freeze({ generation: 0, transitioning: false, disposed: this.disposed });
		},
		async dispose() {
			this.disposed = true;
		},
		activeModelProfile: undefined as string | undefined,
		activatedModelProfile: undefined as string | undefined,
		setActiveModelProfile(name: string | undefined, activatedByThisProcess = false) {
			this.activeModelProfile = name;
			this.activatedModelProfile = activatedByThisProcess ? name : undefined;
		},
		getActiveModelProfile(): string | undefined {
			return this.activeModelProfile;
		},
		getActivatedModelProfile(): string | undefined {
			return this.activatedModelProfile === this.activeModelProfile ? this.activeModelProfile : undefined;
		},
		resumeDefaultSelectors: [] as Array<string | undefined>,
		recordResumeDefaultModel(selector: string | undefined) {
			this.resumeDefaultSelectors.push(selector);
		},
		setThinkingLevel(level: ThinkingLevel | undefined) {
			this.thinkingLevel = level;
		},
		commitCalls: [] as PreparedProfileModelSelection[],
		async prepareModelSelectionForProfileActivation(
			next: Model,
			thinkingLevel?: ThinkingLevel,
			signal?: AbortSignal,
		): Promise<PreparedProfileModelSelection> {
			signal?.throwIfAborted();
			const apiKey = await this.modelRegistry.getApiKey(next, this.sessionId);
			if (!apiKey) throw new Error(`No API key for ${next.provider}/${next.id}`);
			return {
				sessionId: this.sessionId,
				model: next,
				thinkingLevel,
				committedThinkingLevel: thinkingLevel,
				previousModel: this.model,
				previousThinkingLevel: this.thinkingLevel,
				previousThinkingLevelMutationRevision: 0,
				previousEditMode: "replace",
				signal,
			};
		},
		commitPreparedProfileModelSelection(selection: PreparedProfileModelSelection) {
			selection.signal?.throwIfAborted();
			if (this.model !== selection.previousModel || this.thinkingLevel !== selection.previousThinkingLevel)
				throw new Error("Session changed while publishing profile");
			this.commitCalls.push(selection);
			this.model = selection.model;
			this.thinkingLevel = selection.committedThinkingLevel;
		},
		setModelTemporaryCalls: [] as Array<{ model: Model; thinkingLevel?: ThinkingLevel }>,
		async setModelTemporary(next: Model, thinkingLevel?: ThinkingLevel) {
			this.setModelTemporaryCalls.push({ model: next, thinkingLevel });
			this.model = next;
			this.thinkingLevel = thinkingLevel;
		},
	};
	const ctx = {
		ui: { setFocus: vi.fn(), requestRender: vi.fn(), requestLayoutRender: vi.fn() },
		editorContainer: { clear: vi.fn(), detachChild: vi.fn(), addChild: vi.fn() },
		editor: {},
		settings,
		session,
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		restoreComposer: vi.fn(),
	};
	(ctx as unknown as { mainRoot: unknown }).mainRoot = createMainRootStub({
		editor: ctx.editor,
		editorContainer: ctx.editorContainer,
		ui: ctx.ui,
		getRestoreComposer: () => ctx.restoreComposer,
	});
	return { ctx, settings, session, flush, setCalls, committedWrites, durableCommits };
}

async function selectFirstProfile(controller: SelectorController, setDefault = false): Promise<void> {
	controller.showModelSelector();
	const selector = (controller as unknown as { ctx: { editorContainer: { addChild: ReturnType<typeof vi.fn> } } }).ctx
		.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
	await Bun.sleep(10);
	setThemeInstance(testTheme);
	await selector.__testSelectProfile("profile-a", setDefault);
	await Bun.sleep(0);
}

describe("model selector profiles", () => {
	test("catalog changes rebuild the active preset landing instead of switching to model view", async () => {
		setThemeInstance(testTheme);
		const profiles = new Map<string, ModelProfileDefinition>([[profile.name, profile]]);
		const models = [defaultModel, alternateModel, aliasModel, providerBDefault];
		let catalogChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.getAvailable = () => models;
		registry.getModelProfiles = () => new Map(profiles);
		registry.getModelProfile = (name: string) => profiles.get(name);
		registry.getAvailableModelProfileNames = () => [...profiles.keys()];
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(0);
		profiles.set("registry-live", {
			name: "registry-live",
			displayName: "Registry Live",
			providerGroup: "REGISTRY LIVE",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default" },
			source: "registry",
		});
		models.push(model("provider-a", "fresh-registry-model"));
		catalogChanged?.();
		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Model presets");
		expect(rendered).toContain("REGISTRY LIVE");
		expect(rendered).not.toContain("Models (all)");
		selector.handleInput("f");
		await Bun.sleep(0);
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("fresh-registry-model");
	});

	test("catalog additions refresh preset authentication state", async () => {
		setThemeInstance(testTheme);
		const liveProfile: ModelProfileDefinition = {
			name: "registry-auth-refresh",
			displayName: "Auth Refresh",
			providerGroup: "LIVE CATALOG",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/fresh-model" },
			source: "registry",
		};
		const models = [model("provider-a", "existing-model")];
		let catalogChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getAvailable: () => Model[];
			getAll: () => Model[];
			getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.getAvailable = () => models;
		registry.getAll = () => models;
		registry.getModelProfiles = () => new Map([[liveProfile.name, liveProfile]]);
		registry.getModelProfile = (name: string) => (name === liveProfile.name ? liveProfile : undefined);
		registry.getApiKeyForProvider = async () => "provider-a-key";
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};

		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(10);
		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("✗ LIVE CATALOG");

		models.push(model("provider-a", "fresh-model"));
		catalogChanged?.();
		await Bun.sleep(10);
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("✓ LIVE CATALOG");
	});

	test("resolves a repeated preset selector once per authentication refresh", async () => {
		setThemeInstance(testTheme);
		const repeatedProfiles = new Map<string, ModelProfileDefinition>([
			[
				"repeated-a",
				{
					name: "repeated-a",
					requiredProviders: [],
					modelMapping: { default: "flare-alias", executor: "flare-alias" },
					source: "user",
				},
			],
			[
				"repeated-b",
				{
					name: "repeated-b",
					requiredProviders: [],
					modelMapping: { default: "flare-alias" },
					source: "user",
				},
			],
		]);
		let catalogChanged: (() => void) | undefined;
		let authGenerationChanged: (() => void) | undefined;
		let resolvedAliasModel = aliasModel;
		const registryBase = createRegistry();
		const resolveAlias = registryBase.resolveModelByLookupAlias;
		const getApiKeyForProvider = vi.fn(async () => "key" as const);
		registryBase.getApiKeyForProvider = getApiKeyForProvider;
		const registry = registryBase as unknown as TestModelRegistry & {
			onCatalogChanged: (listener: () => void) => () => void;
			authStorage: { onGenerationChanged: (listener: () => void) => () => void };
		};
		resolveAlias.mockImplementation((_alias, lookupOptions) =>
			lookupOptions?.candidates?.find(candidate => candidate === resolvedAliasModel),
		);
		registry.getModelProfiles = () => new Map(repeatedProfiles);
		registry.getModelProfile = (name: string) => repeatedProfiles.get(name);
		registry.getAvailableModelProfileNames = () => [...repeatedProfiles.keys()];
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		registry.authStorage = {
			onGenerationChanged: listener => {
				authGenerationChanged = listener;
				return () => {};
			},
		};

		createSelector(() => {}, { registry, sessionId: "profile-session" });
		await Bun.sleep(10);
		resolveAlias.mockClear();
		getApiKeyForProvider.mockClear();

		catalogChanged?.();

		expect(resolveAlias).toHaveBeenCalledTimes(1);
		expect(getApiKeyForProvider).toHaveBeenCalledWith("provider-b", "profile-session");

		await Bun.sleep(10);
		resolveAlias.mockClear();
		getApiKeyForProvider.mockClear();
		resolvedAliasModel = defaultModel;

		authGenerationChanged?.();

		expect(resolveAlias).toHaveBeenCalledTimes(1);
		expect(resolveAlias.mock.calls[0]?.[1]?.credentialSessionId).toBe("profile-session");
		expect(getApiKeyForProvider).toHaveBeenCalledWith("provider-a", "profile-session");
	});

	test("preset navigation reads the credential-scoped catalog independently of the number of role overrides", async () => {
		setThemeInstance(testTheme);
		const base = [defaultModel, alternateModel, aliasModel, providerBDefault];
		const scopedReadsPerKey = async (agentModelOverrides: Record<string, string>): Promise<number[]> => {
			const registry = createRegistry() as unknown as TestModelRegistry & {
				getAll: (credentialSessionId?: string) => Model[];
				onCatalogChanged: (listener: () => void) => () => void;
			};
			registry.onCatalogChanged = () => () => {};
			const getAll = vi.fn((credentialSessionId?: string) => (credentialSessionId === undefined ? base : [...base]));
			registry.getAll = getAll;
			// Role overrides make every preset-row build resolve selectors against the catalog.
			const settings = Settings.isolated({
				modelRoles: { default: "provider-a/default" },
				"task.agentModelOverrides": agentModelOverrides,
			});
			const selector = createSelector(() => {}, { registry, settings, sessionId: "nav-session" });
			await Bun.sleep(10);
			setThemeInstance(testTheme);
			const reads: number[] = [];
			for (const key of ["\x1b[B", "\x1b[B", "\x1b[A", "\x1b[B"]) {
				getAll.mockClear();
				selector.handleInput(key);
				selector.render(220);
				reads.push(getAll.mock.calls.filter(([sessionId]) => sessionId === "nav-session").length);
			}
			return reads;
		};

		const oneRole = await scopedReadsPerKey({ executor: "provider-a/alternate" });
		const fourRoles = await scopedReadsPerKey({
			executor: "provider-a/alternate",
			architect: "provider-a/alternate",
			planner: "provider-b/default",
			critic: "provider-a/default",
		});

		expect(oneRole.every(count => count > 0)).toBe(true);
		expect(fourRoles).toEqual(oneRole);
	});

	for (const proxyMode of ["fallback", "always"] as const) {
		for (const [provider, apiKey, available] of [
			["opencodex", kNoAuth, true],
			["opencodex", undefined, false],
			["opencodex", "unconfigured-key", false],
			["custom-proxy", kNoAuth, false],
		] as const) {
			test(`discovered proxy preset availability: ${proxyMode}, ${provider}, ${apiKey}`, async () => {
				setThemeInstance(testTheme);
				const discoveredProfile: ModelProfileDefinition = {
					name: "discovered-ocx",
					providerGroup: "DISCOVERED OCX",
					requiredProviders: ["anthropic"],
					modelMapping: { default: "anthropic/claude-opus-5" },
					source: "registry",
				};
				const proxyModel = { ...model(provider, "opencodex/claude-opus-5"), wireModelId: "claude-opus-5" };
				const registry = createRegistry() as unknown as TestModelRegistry;
				registry.getModelProfiles = () => new Map([[discoveredProfile.name, discoveredProfile]]);
				registry.getModelProfile = (name: string) =>
					name === discoveredProfile.name ? discoveredProfile : undefined;
				registry.getConfiguredProviderIds = () => [];
				registry.getAvailable = () => [proxyModel];
				registry.getAll = registry.getAvailable;
				registry.getApiKeyForProvider = async (id: string) => (id === provider ? apiKey : undefined);
				const selector = createSelector(() => {}, {
					registry,
					settings: Settings.isolated({
						"modelProfile.proxyProvider": provider,
						"modelProfile.proxyMode": proxyMode,
					}),
				});
				await Bun.sleep(10);
				const rendered = normalizeRenderedText(selector.render(220).join("\n"));
				expect(rendered).toContain(`${available ? "✓" : "✗"} DISCOVERED OCX`);
				selector.dispose();
			});
		}
	}

	test("renders a registry preset unavailable when its configured proxy lacks the model", async () => {
		setThemeInstance(testTheme);
		const proxyProfile: ModelProfileDefinition = {
			name: "registry-proxy-missing",
			displayName: "Proxy Missing",
			providerGroup: "REGISTRY",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3" },
			source: "registry",
		};
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
		};
		registry.getModelProfiles = () => new Map([[proxyProfile.name, proxyProfile]]);
		registry.getModelProfile = (name: string) => (name === proxyProfile.name ? proxyProfile : undefined);
		registry.getAvailable = () => [model("xai", "grok-4.3"), model("litellm", "other-model")];
		registry.getAll = registry.getAvailable;
		registry.getApiKeyForProvider = (async (provider: string) =>
			provider === "litellm" ? "proxy-key" : undefined) as typeof registry.getApiKeyForProvider;
		const selector = createSelector(() => {}, {
			registry,
			settings: Settings.isolated({ "modelProfile.proxyProvider": "litellm" }),
		});
		await Bun.sleep(10);
		expect(() => selector.render(220)).not.toThrow();
	});

	test("renders a registry preset unavailable when a qualified role is absent from the effective catalog", async () => {
		setThemeInstance(testTheme);
		const registryProfile: ModelProfileDefinition = {
			name: "registry-role-missing",
			displayName: "Registry Role Missing",
			providerGroup: "REGISTRY ROLE",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default", executor: "provider-a/missing" },
			source: "registry",
		};
		const registry = createRegistry() as unknown as TestModelRegistry;
		registry.getModelProfiles = () => new Map([[registryProfile.name, registryProfile]]);
		registry.getModelProfile = (name: string) => (name === registryProfile.name ? registryProfile : undefined);
		registry.getAvailable = () => [defaultModel];
		registry.getAll = registry.getAvailable;
		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(10);
		selector.handleInput("\x1b[C");
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));

		expect(rendered).toContain("✗ REGISTRY ROLE");
		expect(rendered).toContain("✗ Registry Role Missing");
	});

	test("renders presets safely when the configured proxy identifier is malformed", async () => {
		setThemeInstance(testTheme);
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
		};
		const registryProfile: ModelProfileDefinition = {
			name: "registry-direct",
			providerGroup: "REGISTRY",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default" },
			source: "registry",
		};
		registry.getModelProfiles = () => new Map([[registryProfile.name, registryProfile]]);
		registry.getModelProfile = (name: string) => (name === registryProfile.name ? registryProfile : undefined);
		const selector = createSelector(() => {}, {
			registry,
			settings: Settings.isolated({ "modelProfile.proxyProvider": "proxy/name" }),
		});
		await Bun.sleep(10);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("REGISTRY");
		expect(() => selector.render(220)).not.toThrow();
	});

	test("marks a registry preset unavailable when always-mode proxy auth is missing", async () => {
		setThemeInstance(testTheme);
		const registry = createRegistry() as unknown as TestModelRegistry;
		const alwaysProfile: ModelProfileDefinition = {
			name: "registry-always",
			providerGroup: "REGISTRY ALWAYS",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default" },
			source: "registry",
		};
		registry.getModelProfiles = () => new Map([[alwaysProfile.name, alwaysProfile]]);
		registry.getModelProfile = (name: string) => (name === alwaysProfile.name ? alwaysProfile : undefined);
		registry.getConfiguredProviderIds = () => ["litellm"];
		registry.getApiKeyForProvider = (async (provider: string) =>
			provider === "provider-a" ? "direct-key" : undefined) as typeof registry.getApiKeyForProvider;
		const selector = createSelector(() => {}, {
			registry,
			settings: Settings.isolated({
				"modelProfile.proxyProvider": "litellm",
				"modelProfile.proxyMode": "always",
			}),
		});
		await Bun.sleep(10);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("REGISTRY ALWAYS");
		expect(rendered).toContain("✗ REGISTRY ALWAYS");
	});

	test("keeps a registry preset available in fallback mode with direct auth and an unauthenticated proxy", async () => {
		setThemeInstance(testTheme);
		const fallbackProfile: ModelProfileDefinition = {
			name: "registry-fallback",
			displayName: "Registry Fallback",
			providerGroup: "REGISTRY FALLBACK",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default" },
			source: "registry",
		};
		const registry = createRegistry() as unknown as TestModelRegistry;
		registry.getModelProfiles = () => new Map([[fallbackProfile.name, fallbackProfile]]);
		registry.getModelProfile = (name: string) => (name === fallbackProfile.name ? fallbackProfile : undefined);
		registry.getConfiguredProviderIds = () => ["litellm"];
		registry.getApiKeyForProvider = (async (provider: string) =>
			provider === "provider-a" ? "direct-key" : undefined) as typeof registry.getApiKeyForProvider;
		const settings = Settings.isolated({
			"modelProfile.proxyProvider": "litellm",
			"modelProfile.proxyMode": "fallback",
		});
		const selector = createSelector(() => {}, {
			registry,
			settings,
		});
		await Bun.sleep(10);
		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("✓ REGISTRY FALLBACK");

		settings.set("modelProfile.proxyMode", "always");
		await Bun.sleep(10);
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("✗ REGISTRY FALLBACK");
	});

	test("fences preset actions and rebuilds availability when disabled providers change", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated();
		const profiles = new Map<string, ModelProfileDefinition>([[profile.name, profile]]);
		const refreshGate = Promise.withResolvers<"key">();
		let delayProviderAuth = false;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getApiKeyForProvider: (provider: string) => Promise<string>;
		};
		registry.getModelProfiles = () => new Map(profiles);
		registry.getModelProfile = (name: string) => profiles.get(name);
		registry.getAvailableModelProfileNames = () => [...profiles.keys()];
		registry.getAvailable = () =>
			settings.get("disabledProviders").includes("provider-a") ? [] : [defaultModel, alternateModel];
		registry.getApiKeyForProvider = async provider => {
			if (delayProviderAuth && provider === "provider-a") return refreshGate.promise;
			return "key";
		};

		const selector = createSelector(() => {}, { registry, settings });
		await Bun.sleep(10);
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("✓ CUSTOM");

		delayProviderAuth = true;
		settings.set("disabledProviders", ["provider-a"]);
		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("… CUSTOM");

		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Refreshing preset availability...");
		expect(rendered).not.toContain("No available model matches this preset");

		refreshGate.resolve("key");
		await Bun.sleep(10);
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("✗ CUSTOM");
	});

	beforeAll(async () => {
		testTheme = await loadTestTheme();
		setThemeInstance(testTheme);
	});

	test("renders preset landing above model rows", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Model presets");
		expect(rendered).toContain("CODEX");
		expect(rendered).toContain("CUSTOM");
		expect(rendered).not.toContain("profile-a");
		expect(rendered).toContain("Browse all models");
	});

	test("provider focus does not auto-expand until right arrow", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CODEX");
		expect(rendered).not.toContain("Codex Eco");

		selector.handleInput("\x1b[C");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Codex Eco");

		selector.handleInput("\x1b[D");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CODEX");
		expect(rendered).not.toContain("Codex Eco");
	});

	test("defers authenticated preset actions while availability refresh is pending", async () => {
		setThemeInstance(testTheme);
		const gate = Promise.withResolvers<"key">();
		const registry = createRegistry();
		registry.getApiKeyForProvider = async () => gate.promise;
		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(0);

		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("… CODEX");

		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Refreshing preset availability...");
		expect(rendered).not.toContain("No available model matches this preset");

		gate.resolve("key");
		await Bun.sleep(10);
		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Codex Eco");
	});

	test("defers preset actions while the initial static catalog refresh is pending", async () => {
		setThemeInstance(testTheme);
		const gate = Promise.withResolvers<void>();
		const registry = createRegistry() as unknown as TestModelRegistry & {
			refreshStatic: () => Promise<void>;
		};
		registry.refreshStatic = () => gate.promise;
		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(0);

		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("… CODEX");

		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Refreshing preset availability...");
		expect(rendered).not.toContain("Run /login provider-a");

		gate.resolve();
		await Bun.sleep(10);
		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Codex Eco");
	});

	test("up and down navigation stays on provider rows while collapsed", async () => {
		setThemeInstance(testTheme);
		const registry = createRegistry();
		const getAvailable = vi.fn(registry.getAvailable);
		registry.getAvailable = getAvailable;
		const selector = createSelector(() => {}, { registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		getAvailable.mockClear();

		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CODEX");
		expect(rendered).toContain("CUSTOM");
		expect(rendered).toContain("Browse all models");
		expect(rendered).not.toContain("Codex Eco");
		expect(rendered).not.toContain("profile-a");

		selector.handleInput("\x1b[B");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CUSTOM");
		expect(rendered).toContain("Browse all models");
		expect(rendered).not.toContain("Codex Eco");
		expect(rendered).not.toContain("profile-a");

		selector.handleInput("\x1b[A");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CODEX");
		expect(rendered).not.toContain("Codex Eco");
		expect(rendered).not.toContain("profile-a");
		expect(getAvailable).not.toHaveBeenCalled();
	});

	test("rebuilds preset availability after profiles change in place", async () => {
		setThemeInstance(testTheme);
		const profiles = new Map<string, ModelProfileDefinition>([[profile.name, profile]]);
		const registry = createRegistry();
		registry.getModelProfiles = () => new Map(profiles);
		registry.getModelProfile = (name: string) => profiles.get(name);
		let selected: ModelSelectorSelection | undefined;
		const selector = createSelector(
			selection => {
				selected = selection;
			},
			{ registry },
		);
		await Bun.sleep(10);

		const addedProfile: ModelProfileDefinition = {
			name: "added-profile",
			displayName: "Added Profile",
			providerGroup: "ADDED",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/default" },
			source: "user",
		};
		profiles.set(addedProfile.name, addedProfile);
		selector.refreshPresetProfiles(addedProfile.name);
		await Bun.sleep(10);

		selector.handleInput("\n");
		selector.handleInput("\n");
		expect(selected).toEqual({ kind: "profile", profileName: "added-profile", setDefault: false });
	});

	test("landing header shows the session's current preset, model, and role assignments", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, {
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			activeModelProfile: "profile-a",
			settings: Settings.isolated({
				"task.agentModelOverrides": { executor: "provider-a/alternate" },
			}),
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Current: preset Profile Alpha · provider-a/default (high)");
		expect(rendered).toContain("DEFAULT: provider-a/default (high)");
		expect(rendered).toContain("EXECUTOR: provider-a/alternate");
		expect(rendered).toContain("(current)");
	});

	test("active profile role badges resolve bare aliases without mutating canonical session affinity", async () => {
		setThemeInstance(testTheme);
		const registry = createRegistry();
		const selector = createSelector(() => {}, {
			currentModel: defaultModel,
			activeModelProfile: "profile-a",
			settings: Settings.isolated({
				"task.agentModelOverrides": { executor: "flare-alias" },
			}),
			registry,
			sessionId: "profile-session",
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("EXECUTOR: provider-b/org/flare-alias");
		const aliasCalls = registry.resolveModelByLookupAlias.mock.calls.filter(([alias]) => alias === "flare-alias");
		expect(aliasCalls.length).toBeGreaterThan(0);
		expect(aliasCalls.every(([, options]) => options?.sessionId === undefined)).toBe(true);
		expect(aliasCalls.some(([, options]) => options?.credentialSessionId === "profile-session")).toBe(true);
	});

	test("landing header reflects the active fallback model snapshot", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, {
			currentModel: alternateModel,
			currentThinkingLevel: ThinkingLevel.Low,
			activeModelProfile: "profile-a",
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Current: preset Profile Alpha · provider-a/alternate (low)");
		expect(rendered).not.toContain("Current: preset Profile Alpha · provider-a/default");
		expect(rendered).toContain("DEFAULT: provider-a/alternate (low)");
		expect(rendered).not.toContain("DEFAULT: provider-a/default");
	});

	test("enter toggles a usable provider group's expansion", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("CODEX");
		expect(rendered).not.toContain("Codex Eco");

		selector.handleInput("\r");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Codex Eco");

		selector.handleInput("\r");
		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).not.toContain("Codex Eco");
	});
	test("preset search keeps first typed character before subsequent input", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("c");
		selector.handleInput("l");
		selector.handleInput("a");

		expect(selector.getSearchInput().getValue()).toBe("cla");
	});

	test("initial search input appends new typing at the end", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, { initialSearchInput: "cla" });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("u");

		expect(selector.getSearchInput().getValue()).toBe("clau");
	});

	test("temporary-only mode hides Profiles", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, { temporaryOnly: true });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).not.toContain("Profiles");
		expect(rendered).not.toContain("profile-a");
	});

	test("active profile makes DEFAULT badge follow runtime model instead of stored default", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({ modelRoles: { default: "provider-a/alternate" } });
		const selector = createSelector(() => {}, {
			settings,
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			activeModelProfile: "profile-a",
			initialSearchInput: "provider-a",
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("provider-a/default DEFAULT (high)");
		expect(rendered).not.toContain("provider-a/alternate DEFAULT");
	});

	test("without active profile DEFAULT badge follows persisted default model", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({ modelRoles: { default: "provider-a/alternate" } });
		const selector = createSelector(() => {}, {
			settings,
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			initialSearchInput: "provider-a",
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("provider-a/alternate DEFAULT (inherit)");
		expect(rendered).not.toContain("provider-a/default DEFAULT");
	});

	test("direct fallback chains make the runtime fallback both Current and DEFAULT", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({
			modelRoles: { default: ["provider-a/default:high", "provider-a/alternate:low"] },
		});
		const selector = createSelector(() => {}, {
			settings,
			currentModel: alternateModel,
			currentThinkingLevel: ThinkingLevel.Low,
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Current: provider-a/alternate (low)");
		expect(rendered).toContain("DEFAULT: provider-a/alternate (low)");
		expect(rendered).not.toContain("DEFAULT: provider-a/default");
	});

	test("persisted session fallback chains make the active head both Current and DEFAULT", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({ modelRoles: { default: "provider-a/default:high" } });
		const selector = createSelector(() => {}, {
			settings,
			currentModel: alternateModel,
			currentThinkingLevel: ThinkingLevel.Low,
			configuredDefaultChain: ["provider-a/alternate:low", "provider-a/default:high"],
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Current: provider-a/alternate (low)");
		expect(rendered).toContain("DEFAULT: provider-a/alternate (low)");
		expect(rendered).not.toContain("DEFAULT: provider-a/default");
	});

	test("persisted session fallback chain fills /model roles without an active profile", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({ modelRoles: { default: "provider-a/default:high" } });
		const selector = createSelector(() => {}, {
			settings,
			rolesFirst: true,
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			sessionDefaultChain: ["provider-a/default:high", "provider-a/alternate:low"],
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const defaultRow = lines.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
		const joined = lines.join("\n");
		expect(joined).toContain("retry 1");
		expect(joined).toContain("provider-a/alternate (low)");
	});

	test("Apply for this session commits the profile selection without persisting the default", async () => {
		const { ctx, settings, session, committedWrites, durableCommits } = createControllerContext();
		const controller = new SelectorController(ctx as never);
		await selectFirstProfile(controller);

		expect(session.markUserModelSelection).toHaveBeenCalledTimes(1);
		// The session-only path publishes the prepared selection; it must not fall back
		// to the temporary-model escape hatch or write anything durable.
		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.commitCalls.map(call => call.model)).toEqual([defaultModel]);
		expect(session.commitCalls[0]?.committedThinkingLevel).toBe(ThinkingLevel.High);
		expect(session.model).toBe(defaultModel);
		expect(session.thinkingLevel).toBe(ThinkingLevel.High);
		expect(committedWrites).toEqual([]);
		expect(durableCommits).not.toHaveBeenCalled();
		expect(settings.get("task.agentModelOverrides")).toMatchObject({ executor: "provider-a/alternate" });
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile: Profile Alpha");
		expect(ctx.showStatus).not.toHaveBeenCalledWith("Model profile change queued until the agent is idle.");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("profile selection during a running turn closes the selector before activation settles", async () => {
		const { ctx, session } = createControllerContext();
		const idle = Promise.withResolvers<void>();
		Object.assign(session, {
			isAwaitingIdle: true,
			async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
				await idle.promise;
				return body();
			},
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const selection = selector.__testSelectProfile("profile-a", false);
		await Bun.sleep(0);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile change queued until the agent is idle.");
		expect(session.setModelTemporaryCalls).toEqual([]);

		idle.resolve();
		await selection;
		expect(session.model).toBe(defaultModel);
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile: Profile Alpha");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("post-prompt work without a streaming turn still shows the queued notice", async () => {
		const { ctx, session } = createControllerContext();
		const idle = Promise.withResolvers<void>();
		// The turn has stopped streaming, but an idle-flush delivery is still pending.
		Object.assign(session, {
			isStreaming: false,
			isAwaitingIdle: true,
			async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
				await idle.promise;
				return body();
			},
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const selection = selector.__testSelectProfile("profile-a", false);
		await Bun.sleep(0);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile change queued until the agent is idle.");

		idle.resolve();
		await selection;
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile: Profile Alpha");
	});

	test("queued profile activation failure is reported after the selector closes", async () => {
		const { ctx, settings, session } = createControllerContext({ missingCredentials: true });
		const idle = Promise.withResolvers<void>();
		Object.assign(session, {
			isAwaitingIdle: true,
			async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
				await idle.promise;
				return body();
			},
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const selection = selector.__testSelectProfile("profile-a", false);
		await Bun.sleep(0);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showError).not.toHaveBeenCalled();

		idle.resolve();
		await selection;
		expect(ctx.showError).toHaveBeenCalledWith(
			'Model profile "Profile Alpha" requires credentials for: provider-a. Run /login and configure the missing provider(s), then retry.',
		);
		expect(session.model).toBe(alternateModel);
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("admission refused while queued (session closing) surfaces an error after the selector closes", async () => {
		const { ctx, settings, session } = createControllerContext();
		const idle = Promise.withResolvers<void>();
		let bodyRan = false;
		Object.assign(session, {
			isAwaitingIdle: true,
			// The real session throws a busy error when admission closes during the wait.
			async withSdkControlMutation<T>(_body: () => Promise<T>): Promise<T> {
				await idle.promise;
				throw Object.assign(new Error("Session is closing."), { code: "busy" });
			},
		});
		const originalBody = session.setModelTemporary.bind(session);
		session.setModelTemporary = (async (...args: Parameters<typeof originalBody>) => {
			bodyRan = true;
			return originalBody(...args);
		}) as typeof session.setModelTemporary;
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const selection = selector.__testSelectProfile("profile-a", false);
		await Bun.sleep(0);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showStatus).toHaveBeenCalledWith("Model profile change queued until the agent is idle.");

		idle.resolve();
		await selection;
		expect(ctx.showError).toHaveBeenCalledWith("Session is closing.");
		expect(ctx.showStatus).not.toHaveBeenCalledWith("Model profile: Profile Alpha");
		expect(bodyRan).toBe(false);
		expect(session.model).toBe(alternateModel);
		expect(settings.get("modelProfile.default")).toBe("old-profile");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("queued notice is shown before activation is requested", async () => {
		const { ctx, session } = createControllerContext();
		const order: string[] = [];
		ctx.showStatus.mockImplementation((message: string) => {
			order.push(`status:${message}`);
		});
		Object.assign(session, {
			isAwaitingIdle: true,
			async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
				order.push("mutation");
				return body();
			},
		});
		ctx.restoreComposer.mockImplementation(() => {
			order.push("close");
		});
		const controller = new SelectorController(ctx as never);
		await selectFirstProfile(controller);

		expect(order.slice(0, 3)).toEqual([
			"close",
			"status:Model profile change queued until the agent is idle.",
			"mutation",
		]);
		expect(order.at(-1)).toBe("status:Model profile: Profile Alpha");
	});

	test("two profile picks queued behind one turn apply in selection order", async () => {
		const { ctx, session } = createControllerContext();
		const idle = Promise.withResolvers<void>();
		let tail = Promise.resolve();
		Object.assign(session, {
			isAwaitingIdle: true,
			// Mirrors the real session: wait for idle, then serialize through FIFO admission.
			async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
				await idle.promise;
				const run = tail.then(body);
				tail = run.then(
					() => undefined,
					() => undefined,
				);
				return run;
			},
		});
		const controller = new SelectorController(ctx as never);

		controller.showModelSelector();
		const first = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const firstSelection = first.__testSelectProfile("profile-a", false);
		await Bun.sleep(0);

		// The closed selector lets the user reopen /model and pick again before the turn ends.
		controller.showModelSelector();
		const second = ctx.editorContainer.addChild.mock.calls[1]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const secondSelection = second.__testSelectProfile("codex-eco", false);
		await Bun.sleep(0);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(2);
		expect(session.setModelTemporaryCalls).toEqual([]);

		idle.resolve();
		await Promise.all([firstSelection, secondSelection]);
		expect(session.commitCalls.map(call => call.model)).toEqual([defaultModel, providerBDefault]);
		expect(session.model).toBe(providerBDefault);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	test("Set as default persists modelProfile.default through one atomic commit", async () => {
		const { ctx, flush, setCalls, committedWrites, durableCommits } = createControllerContext();
		const controller = new SelectorController(ctx as never);
		await selectFirstProfile(controller, true);

		expect(ctx.showStatus).toHaveBeenCalledWith("Default model profile: Profile Alpha");
		// The durable write is a single atomic batch, never a setter plus a separate flush.
		expect(setCalls).not.toContainEqual({ path: "modelProfile.default", value: "profile-a" });
		expect(committedWrites).toContainEqual({ path: "modelProfile.default", value: "profile-a" });
		expect(committedWrites).toContainEqual({ path: "defaultThinkingLevel", value: ThinkingLevel.High });
		expect(durableCommits).toHaveBeenCalledTimes(1);
		expect(flush).not.toHaveBeenCalled();
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("credential failure shows error and leaves model and overrides unchanged", async () => {
		const { ctx, settings, session } = createControllerContext({ missingCredentials: true });
		const controller = new SelectorController(ctx as never);
		await selectFirstProfile(controller);

		expect(ctx.showError).toHaveBeenCalledWith(
			'Model profile "Profile Alpha" requires credentials for: provider-a. Run /login and configure the missing provider(s), then retry.',
		);
		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.model).toBe(alternateModel);
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(settings.get("task.agentModelOverrides")).toEqual({ executor: "provider-a/original-executor" });
		expect(settings.get("modelProfile.default")).toBe("old-profile");
	});

	test("settings Default Model Profile applies the profile live and persists it", async () => {
		const { ctx, session, flush, setCalls, committedWrites, durableCommits } = createControllerContext();
		const controller = new SelectorController(ctx as never);

		controller.handleSettingChange("modelProfile.default", "profile-a");
		await Bun.sleep(10);

		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.commitCalls.map(call => call.model)).toEqual([defaultModel]);
		expect(session.model?.id).toBe("default");
		expect(setCalls).not.toContainEqual({ path: "modelProfile.default", value: "profile-a" });
		expect(committedWrites).toContainEqual({ path: "modelProfile.default", value: "profile-a" });
		expect(committedWrites).toContainEqual({ path: "defaultThinkingLevel", value: ThinkingLevel.High });
		expect(durableCommits).toHaveBeenCalledTimes(1);
		expect(flush).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Default model profile: Profile Alpha");
	});

	test("settings Default Model Profile surfaces credential errors without switching", async () => {
		const { ctx, settings, session } = createControllerContext({ missingCredentials: true });
		const controller = new SelectorController(ctx as never);

		controller.handleSettingChange("modelProfile.default", "profile-a");
		await Bun.sleep(10);

		expect(ctx.showError).toHaveBeenCalledWith(
			'Model profile "Profile Alpha" requires credentials for: provider-a. Run /login and configure the missing provider(s), then retry.',
		);
		expect(session.setModelTemporaryCalls).toEqual([]);
		expect(session.model).toBe(alternateModel);
		expect(settings.get("modelProfile.default")).toBe("old-profile");
	});

	test("inline role edit under an active preset materializes effective roles and shows custom", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelProfile.default", "profile-a");
		settings.set("modelProfile.ownership", {
			schemaVersion: 1,
			version: 1,
			marker: { kind: "profile", profile: "profile-a" },
		} as never);
		settings.override("modelRoles", {});
		settings.override("task.agentModelOverrides", { executor: "provider-a/alternate" });
		session.setActiveModelProfile("profile-a", true);
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default:high"];
		const controller = new SelectorController(ctx as never);

		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		let rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Preset: Profile Alpha");
		expect(rendered).toContain("provider-a/alternate");

		// Add a retry inline to the preset-overridden executor row (the old global chain was empty).
		selectRoleRow(selector, "EXECUTOR");
		selectAddRowForSelectedRole(selector);
		selector.handleInput("\r");
		for (const char of "provider-a/default") selector.handleInput(char);
		selector.handleInput("\r");
		for (let i = 0; i < 100; i++) {
			const ownership = settings.getGlobal("modelProfile.ownership") as { marker?: { kind?: string } } | undefined;
			if (ownership?.marker?.kind === "cleared") break;
			await Bun.sleep(5);
		}
		await Bun.sleep(0);

		rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Preset: custom");
		expect(rendered).not.toContain("Preset: Profile Alpha");
		expect(rendered).toContain("retry 1");
		expect(rendered).toContain("provider-a/default");
		expect(settings.get("task.agentModelOverrides").executor).toEqual(["provider-a/alternate", "provider-a/default"]);
		expect(session.getActiveModelProfile()).toBeUndefined();
		expect(settings.getGlobal("modelProfile.default")).toBeUndefined();
	});

	test("inline default role edit under an active preset validates and materializes the session default chain", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-b/default" });
		settings.set("modelProfile.default", "profile-a");
		settings.set("modelProfile.ownership", {
			schemaVersion: 1,
			version: 1,
			marker: { kind: "profile", profile: "profile-a" },
		} as never);
		settings.override("modelRoles", {});
		session.setActiveModelProfile("profile-a", true);
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default:high"];
		const controller = new SelectorController(ctx as never);

		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		selectAddRowForSelectedRole(selector);
		selector.handleInput("\r");
		for (const char of "provider-a/alternate") selector.handleInput(char);
		selector.handleInput("\r");
		for (let i = 0; i < 100; i++) {
			const ownership = settings.getGlobal("modelProfile.ownership") as { marker?: { kind?: string } } | undefined;
			if (ownership?.marker?.kind === "cleared") break;
			await Bun.sleep(5);
		}
		await Bun.sleep(0);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).not.toContain("Save failed");
		expect(settings.get("modelRoles").default).toEqual(["provider-a/default:high", "provider-a/alternate"]);
		expect(session.getConfiguredModelChain("default")).toEqual(["provider-a/default:high", "provider-a/alternate"]);
	});

	test("fresh active preset renders its own role rows and thinking levels", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({
			modelRoles: { default: "provider-a/global-default:low", executor: "provider-a/global-executor" },
			"task.agentModelOverrides": { executor: "provider-a/global-executor" },
		});
		settings.override("task.agentModelOverrides", { executor: "provider-a/alternate" });
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			settings,
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			activeModelProfile: "profile-a",
			configuredDefaultChain: ["provider-a/default:high"],
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Preset: Profile Alpha");
		expect(rendered).toContain("provider-a/default (high)");
		expect(rendered).toContain("provider-a/alternate");
		expect(rendered).not.toContain("provider-a/global-default");
		expect(rendered).not.toContain("provider-a/global-executor");
	});

	test("switching the active preset refreshes label and rows without leaking the previous preset", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated();
		settings.override("task.agentModelOverrides", { executor: "provider-a/alternate" });
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			settings,
			currentModel: defaultModel,
			currentThinkingLevel: ThinkingLevel.High,
			activeModelProfile: "profile-a",
			configuredDefaultChain: ["provider-a/default:high"],
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("provider-a/alternate");

		settings.clearOverride("task.agentModelOverrides");
		selector.refreshRoleAssignments({
			activeModelProfile: "codex-eco",
			configuredDefaultChain: ["provider-b/default"],
			currentModel: providerBDefault,
			currentThinkingLevel: ThinkingLevel.Inherit,
		});
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Preset: Codex Eco");
		expect(rendered).toContain("provider-b/default");
		expect(rendered).not.toContain("provider-a/alternate");
		expect(rendered).toContain("Auto · inherits default");
	});

	test("direct /model <preset> state renders only the selected preset mapping", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			settings: Settings.isolated(),
			currentModel: providerBDefault,
			currentThinkingLevel: ThinkingLevel.Inherit,
			activeModelProfile: "codex-eco",
			configuredDefaultChain: ["provider-b/default"],
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("Preset: Codex Eco");
		expect(rendered).toContain("provider-b/default");
		expect(rendered).not.toContain("provider-a/alternate");
		expect(rendered).toContain("Auto · inherits default");
	});

	test("session-configured default chain drives /model roles without an active preset", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default:high", "provider-a/alternate:low"];
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const defaultRow = lines.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
		expect(defaultRow).not.toContain("provider-a/alternate");
		expect(lines.join("\n")).toContain("retry 1");
		expect(lines.join("\n")).toContain("provider-a/alternate (low)");
	});

	test("controller feeds session-merged agent overrides into model selector role rows", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("task.agentModelOverrides", { executor: "provider-a/alternate" });
		(session as unknown as { getAgentModelOverrides: () => Record<string, string> }).getAgentModelOverrides = () => ({
			executor: "provider-a/default:low",
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const executorRow = lines.find(line => line.includes("EXECUTOR"));
		expect(executorRow).toContain("provider-a/default (low)");
		expect(executorRow).not.toContain("provider-a/alternate");
	});

	test("legacy session chain keeps the configured fallback tail in /model roles", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: ["provider-a/default:high", "provider-a/alternate:low"] });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default"];
		(
			session as unknown as {
				getConfiguredModelChainState?: () => {
					entries: readonly string[];
					origin: string;
					explicitHead: boolean;
				};
			}
		).getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const joined = lines.join("\n");
		expect(joined).toContain("retry 1");
		expect(joined).toContain("provider-a/alternate (low)");
	});

	test("legacy session bare head preserves the configured thinking suffix in /model roles", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
	});

	test("startup-override bare chain recovers live thinking for /model display", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "startup-override",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
	});

	test("non-startup bare session head does not inherit the global or live thinking suffix", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/default:high" });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		session.configuredChains.default = ["provider-a/default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "modelRoles",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high, saved: inherit)");
		expect(defaultRow).not.toContain("provider-a/default (high)");
	});

	test("old bare startup-override head falls back to the same-base global suffix after a temporary switch", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/default:high" });
		session.model = alternateModel;
		session.thinkingLevel = ThinkingLevel.Low;
		session.configuredChains.default = ["provider-a/default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "startup-override",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
	});

	test("startup-override bare head ignores a mismatched live model thinking level", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = alternateModel;
		session.thinkingLevel = ThinkingLevel.Low;
		session.configuredChains.default = ["provider-a/default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default"],
			origin: "startup-override",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default");
		expect(defaultRow).not.toContain("(low)");
		expect(defaultRow).not.toContain("(high)");
	});

	test("temporary live model is labelled temporary alongside the saved session default", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = alternateModel;
		session.thinkingLevel = ThinkingLevel.Low;
		session.configuredChains.default = ["provider-a/default:high"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default:high"],
			origin: "modelRoles",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const defaultRow = selector
			.render(220)
			.map(line => normalizeRenderedText(line))
			.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/alternate (low, temporary, saved: provider-a/default (high))");
		expect(session.configuredChains.default).toEqual(["provider-a/default:high"]);
	});

	test("unavailable profile DEFAULT does not borrow the retry model label", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			activeModelProfile: profile.name,
			configuredDefaultChain: ["provider-a/missing", "provider-a/alternate:low"],
			currentModel: providerBDefault,
		});
		await Bun.sleep(10);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		expect(lines.find(line => line.includes("DEFAULT"))).toContain("provider-a/missing (unavailable)");
		expect(lines.find(line => line.includes("retry 1"))).toContain("provider-a/alternate (low)");
	});

	for (const temporary of [alternateModel, providerBDefault]) {
		test(`active profile keeps DEFAULT and retry rows when temporarily using ${temporary.provider}/${temporary.id}`, async () => {
			setThemeInstance(testTheme);
			const selector = createSelector(() => {}, {
				rolesFirst: true,
				activeModelProfile: profile.name,
				configuredDefaultChain: ["provider-a/default:high", "provider-a/alternate:low"],
				currentModel: temporary,
				currentThinkingLevel: ThinkingLevel.Low,
			});
			await Bun.sleep(10);
			const lines = selector.render(220).map(line => normalizeRenderedText(line));
			expect(lines.find(line => line.includes("DEFAULT"))).toContain("provider-a/default (high)");
			expect(lines.find(line => line.includes("retry 1"))).toContain("provider-a/alternate (low)");
		});
	}

	test("temporary model matching a saved fallback tail is labelled temporary rather than fallback", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = alternateModel;
		session.thinkingLevel = ThinkingLevel.Low;
		session.configuredChains.default = ["provider-a/default:high", "provider-a/alternate:low"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/default:high", "provider-a/alternate:low"],
			origin: "modelRoles",
			explicitHead: true,
		});
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const defaultRow = lines.find(line => line.includes("DEFAULT"));
		const retryRow = lines.find(line => line.includes("retry 1"));
		expect(defaultRow).toContain("provider-a/alternate (low, temporary, saved: provider-a/default (high))");
		expect(defaultRow).not.toContain("fallback");
		expect(session.configuredChains.default).toEqual(["provider-a/default:high", "provider-a/alternate:low"]);
		expect(retryRow).toContain("provider-a/alternate (low)");
	});

	test("saved session default model drives /model roles when no configured chain is present", async () => {
		setThemeInstance(testTheme);
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = defaultModel;
		session.thinkingLevel = ThinkingLevel.High;
		(
			session as unknown as { getSessionDefaultModelSelector?: () => string | undefined }
		).getSessionDefaultModelSelector = () => "provider-a/default:high";
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const lines = selector.render(220).map(line => normalizeRenderedText(line));
		const defaultRow = lines.find(line => line.includes("DEFAULT"));
		expect(defaultRow).toContain("provider-a/default (high)");
		expect(defaultRow).not.toContain("provider-a/alternate");
	});

	test("no active preset renders no preset label even when a saved default exists", async () => {
		setThemeInstance(testTheme);
		const { ctx } = createControllerContext();
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).not.toContain("Preset:");
		expect(rendered).not.toContain("old-profile");
		expect(rendered).toContain("provider-a/original-executor");
	});

	test("rolesFirst wide F2 preset preview keeps the action menu inside the frame and applies the selected scope", async () => {
		setThemeInstance(testTheme);
		const select = vi.fn();
		const selector = createSelector(select, { rolesFirst: true });
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const frameHeight = selector.render(110).length;
		const renderWide = () => normalizeRenderedText(selector.render(110).join("\n"));
		const footer = () => Bun.stripANSI(selector.render(110).at(-2) ?? "");
		const cursor = MODEL_CURSOR;
		const countOf = (text: string, needle: string) => text.split(needle).length - 1;

		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		expect(selector.__testViewMode()).toBe("presets");
		expect(selector.render(110).length).toBe(frameHeight);
		expect(renderWide()).toContain("Model presets");

		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");
		expect(renderWide()).toContain("Enter preview");
		expect(footer()).toContain("Esc back");

		selector.handleInput("\n");
		let rendered = renderWide();
		expect(selector.render(110).length).toBe(frameHeight);
		expect(rendered).toContain("Preset preview: Profile Alpha");
		expect(rendered).toContain("DEFAULT: provider-a/default");
		expect(rendered).toContain("EXECUTOR: provider-a/alternate");
		expect(footer()).toContain("Enter choose scope · d set default · Esc back");
		expect(countOf(rendered, "Enter choose scope")).toBe(1);
		expect(rendered).not.toContain("Apply for this session");
		expect(rendered).not.toContain("Select a model before creating a custom preset");
		expect(countOf(rendered, cursor)).toBe(0);

		selector.handleInput("\n");
		rendered = renderWide();
		expect(selector.render(110).length).toBe(frameHeight);
		expect(footer()).toContain("Enter select");
		expect(rendered).toContain("Apply for this session");
		expect(rendered).toContain("Set as default");
		expect(rendered).toContain("Rename");
		expect(rendered).toContain("Delete");
		expect(rendered).toContain("↑↓ move · Enter select · d set default · Esc back");
		expect(countOf(rendered, "d set default")).toBe(1);
		expect(countOf(rendered, cursor)).toBe(1);
		expect(rendered).toContain(`${cursor} Apply for this session`);

		selector.handleInput("\x1b[B");
		rendered = renderWide();
		expect(selector.render(110).length).toBe(frameHeight);
		expect(rendered).toContain(`${cursor} Set as default`);
		expect(rendered).not.toContain(`${cursor} Apply for this session`);
		expect(countOf(rendered, cursor)).toBe(1);

		selector.handleInput("\x1b");
		rendered = renderWide();
		expect(selector.render(110).length).toBe(frameHeight);
		expect(rendered).toContain("Preset preview: Profile Alpha");
		expect(rendered).not.toContain("Apply for this session");
		expect(countOf(rendered, "Enter choose scope")).toBe(1);

		selector.handleInput("\x1b");
		rendered = renderWide();
		expect(selector.render(110).length).toBe(frameHeight);
		expect(rendered).not.toContain("Preset preview:");
		expect(rendered).toContain("Profile Alpha");
		expect(rendered).toContain("CUSTOM");

		selector.handleInput("\n");
		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		expect(select).toHaveBeenCalledTimes(1);
		expect(select).toHaveBeenCalledWith({ kind: "profile", profileName: "profile-a", setDefault: true });
		selector.dispose();
	});

	test("rolesFirst wide preset landing marks unavailable presets without leaving presets view", async () => {
		setThemeInstance(testTheme);
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			registry: createRegistry({ missingCredentials: true }),
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const frameHeight = selector.render(110).length;

		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		let rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(selector.__testViewMode()).toBe("presets");
		expect(rendered).toContain("✗ CODEX");
		expect(rendered).toContain("✗ CUSTOM");
		expect(rendered).not.toContain("✓ CODEX");
		expect(rendered).not.toContain("✓ CUSTOM");
		expect(selector.render(110).length).toBe(frameHeight);

		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered).toContain("Run /login provider-a");
		expect(rendered).not.toContain("Preset preview:");
		expect(selector.render(110).length).toBe(frameHeight);
		selector.dispose();
	});

	test("browse provider Right, Enter and Escape refresh online-if-uncached like Tab while preview stays offline", async () => {
		for (const openKey of ["\x1b[C", "\r", "\x1b"]) {
			setThemeInstance(testTheme);
			const registry = createRegistry();
			const selector = createSelector(() => {}, {
				rolesFirst: true,
				registry,
				sessionId: "browse-provider-session",
			});
			await Bun.sleep(10);
			setThemeInstance(testTheme);

			selector.handleInput("\x1b[D");
			let previewedProvider = false;
			for (let step = 0; step < 12; step++) {
				const rendered = normalizeRenderedText(selector.render(110).join("\n"));
				if (rendered.includes("Models · PROVIDER A")) {
					previewedProvider = true;
					break;
				}
				selector.handleInput("\x1b[B");
			}
			expect(previewedProvider).toBe(true);
			expect(registry.refreshProvider).not.toHaveBeenCalled();

			selector.handleInput(openKey);
			await Bun.sleep(10);
			expect(registry.refreshProvider).toHaveBeenCalledTimes(1);
			expect(registry.refreshProvider).toHaveBeenCalledWith(
				"provider-a",
				"online-if-uncached",
				"browse-provider-session",
			);
			selector.dispose();
		}
	});

	test("returning from presets via Tab rematerializes a catalog changed while presets was open", async () => {
		setThemeInstance(testTheme);
		const freshModel = model("provider-a", "fresh-after-presets");
		let models = [defaultModel, alternateModel, aliasModel, providerBDefault];
		let catalogChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getAvailable: () => Model[];
			getAll: () => Model[];
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.getAvailable = () => models;
		registry.getAll = () => models;
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		expect(selector.__testViewMode()).toBe("presets");

		models = [defaultModel, freshModel, aliasModel, providerBDefault];
		catalogChanged?.();
		await Bun.sleep(0);

		selector.handleInput("\t");
		await Bun.sleep(10);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(selector.__testViewMode()).toBe("models");
		expect(rendered).toContain("fresh-after-presets");
		expect(rendered).not.toContain("provider-a/alternate");
		selector.dispose();
	});

	test("returning from presets via the browse rail rematerializes a catalog changed while presets was open", async () => {
		setThemeInstance(testTheme);
		const freshModel = model("provider-a", "fresh-via-browse");
		let models = [defaultModel, alternateModel, aliasModel, providerBDefault];
		let catalogChanged: (() => void) | undefined;
		const baseRegistry = createRegistry();
		const refreshProvider = baseRegistry.refreshProvider;
		const registry = baseRegistry as unknown as TestModelRegistry & {
			getAvailable: () => Model[];
			getAll: () => Model[];
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.getAvailable = () => models;
		registry.getAll = () => models;
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		expect(selector.__testViewMode()).toBe("presets");

		models = [defaultModel, freshModel, aliasModel, providerBDefault];
		catalogChanged?.();
		await Bun.sleep(0);

		selector.handleInput("\x1b[D");
		let previewedProvider = false;
		for (let step = 0; step < 12; step++) {
			const rendered = normalizeRenderedText(selector.render(110).join("\n"));
			if (rendered.includes("Models · PROVIDER A")) {
				previewedProvider = true;
				break;
			}
			selector.handleInput("\x1b[B");
			await Bun.sleep(0);
		}
		expect(previewedProvider).toBe(true);
		const rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered).toContain("fresh-via-browse");
		expect(rendered).not.toContain("provider-a/alternate");
		expect(refreshProvider).not.toHaveBeenCalled();
		selector.dispose();
	});

	test("F2 from an executor assignment into Presets and Image Role does not reuse the stale executor target", async () => {
		setThemeInstance(testTheme);
		const imageModel = {
			...model("provider-a", "image-1"),
			input: ["text", "image"],
			output: ["image"],
		} as Model;
		const select = vi.fn();
		const registry = createRegistry();
		registry.getAvailable = () => [defaultModel, alternateModel, imageModel, aliasModel, providerBDefault];
		registry.getAll = registry.getAvailable;
		const selector = createSelector(select, {
			rolesFirst: true,
			registry,
			settings: Settings.isolated({
				"task.agentModelOverrides": { executor: "provider-a/alternate" },
			}),
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		await Bun.sleep(0);
		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		expect(selector.__testViewMode()).toBe("presets");

		for (let step = 0; step < 12 && selector.__testSelectedPresetRowIdentity() !== "imageRole"; step++) {
			selector.handleInput("\x1b[B");
		}
		expect(selector.__testSelectedPresetRowIdentity()).toBe("imageRole");
		selector.handleInput("\n");
		await Bun.sleep(0);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(selector.__testViewMode()).toBe("models");
		expect(rendered).toContain("image-1");
		expect(rendered).not.toContain("provider-a/default");
		expect(rendered).not.toContain("Assign EXECUTOR");

		selector.handleInput("\r");
		await Bun.sleep(0);
		expect(select).not.toHaveBeenCalledWith(expect.objectContaining({ role: "executor" }));
		expect(select).not.toHaveBeenCalled();
		selector.dispose();
	});

	test("rolesFirst wide Browse dims unavailable providers and models and preserves dim ANSI across cursor moves", async () => {
		setThemeInstance(testTheme);
		const dimAnsi = theme.getFgAnsi("dim");
		const normalModel = { ...model("provider-normal", "normal-model"), name: "Normal Model Display" } as Model;
		const normalAlternate = {
			...model("provider-normal", "normal-alternate"),
			name: "Normal Alternate Display",
		} as Model;
		const failedModel = { ...model("provider-fail", "failed-model"), name: "Failed Model Display" } as Model;
		const failedAlternate = {
			...model("provider-fail", "failed-alternate"),
			name: "Failed Alternate Display",
		} as Model;
		const authStorage = {
			getGeneration: () => 1,
			hasAuth: (provider: string) => provider === "provider-normal" || provider === "provider-fail",
		} as unknown as Parameters<typeof recordProviderAuthHealth>[0];
		const models = [normalModel, normalAlternate, failedModel, failedAlternate];
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: Parameters<typeof recordProviderAuthHealth>[0];
			getAvailable: () => Model[];
			getAll: () => Model[];
			hasConfiguredProviderAuth: (provider: string) => boolean;
			getDiscoverableProviders: () => string[];
			getProviderDiscoveryState: () => undefined;
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.authStorage = authStorage;
		registry.getAvailable = () => models;
		registry.getAll = () => models;
		registry.hasConfiguredProviderAuth = provider =>
			provider === "provider-normal" || provider === "provider-fail" || provider === "local-llama";
		registry.getDiscoverableProviders = () => ["local-llama"];
		registry.getProviderDiscoveryState = () => undefined;
		registry.getApiKeyForProvider = async provider => {
			if (provider === "local-llama") return kNoAuth;
			if (provider === "provider-normal" || provider === "provider-fail") return "key";
			return undefined;
		};
		recordProviderAuthHealth(authStorage, "provider-normal", "valid");
		recordProviderAuthHealth(authStorage, "provider-fail", "invalid");

		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const renderRaw = (): string[] => {
			setThemeInstance(testTheme);
			return selector.render(110);
		};
		const splitRail = (rawLine: string): { rail: string; content: string } | undefined => {
			const separator = rawLine.indexOf("│");
			if (separator < 0) return undefined;
			return { rail: rawLine.slice(0, separator), content: rawLine.slice(separator + 1) };
		};
		const railFor = (label: string): string => {
			const line = renderRaw().find(candidate => {
				const rail = splitRail(candidate)?.rail;
				return rail !== undefined && Bun.stripANSI(rail).includes(label);
			});
			expect(line).toBeDefined();
			const rail = splitRail(line!)!.rail;
			return rail.slice(0, rail.indexOf(label) + label.length);
		};
		const modelRowFor = (id: string): string => {
			const line = renderRaw().find(candidate => {
				const content = splitRail(candidate)?.content;
				if (content === undefined) return false;
				const plain = Bun.stripANSI(content);
				return plain.includes(id) && !plain.includes("Model Name:");
			});
			expect(line).toBeDefined();
			return splitRail(line!)!.content;
		};
		const previewProvider = async (label: string): Promise<void> => {
			for (let step = 0; step < 24; step++) {
				const rendered = normalizeRenderedText(renderRaw().join("\n"));
				if (rendered.includes(`Models · ${label}`)) return;
				selector.handleInput("\x1b[B");
				await Bun.sleep(0);
			}
			throw new Error(`Did not preview provider ${label}`);
		};
		const selectedModelId = (ids: readonly string[]): string | undefined => {
			for (const line of renderRaw()) {
				const content = splitRail(line)?.content;
				if (content === undefined) continue;
				const plain = Bun.stripANSI(content);
				if (!plain.includes(MODEL_CURSOR)) continue;
				const id = ids.find(candidate => plain.includes(candidate));
				if (id) return id;
			}
			return undefined;
		};

		// Initial Browse render: configured credentialless local provider without model
		// candidates and an invalid-auth provider with catalog models are both dim.
		expect(railFor("PROVIDER NORMAL")).not.toContain(dimAnsi);
		expect(railFor("PROVIDER FAIL")).toContain(dimAnsi);
		expect(railFor("LOCAL LLAMA")).toContain(dimAnsi);

		selector.handleInput("\x1b[D");
		await previewProvider("PROVIDER FAIL");
		expect(railFor("PROVIDER FAIL")).toContain(dimAnsi);
		expect(railFor("PROVIDER NORMAL")).not.toContain(dimAnsi);
		expect(railFor("LOCAL LLAMA")).toContain(dimAnsi);
		expect(modelRowFor("failed-model")).toContain(dimAnsi);
		expect(modelRowFor("failed-alternate")).toContain(dimAnsi);

		// Moving the content cursor onto and between failed-auth models keeps their dim
		// styling while the provider rail row stays dim as the cursor moves.
		selector.handleInput("\x1b[C");
		await Bun.sleep(10);
		const firstFailedSelection = selectedModelId(["failed-model", "failed-alternate"]);
		expect(firstFailedSelection).toBeDefined();
		expect(modelRowFor(firstFailedSelection!)).toContain(dimAnsi);
		selector.handleInput("\x1b[B");
		await Bun.sleep(0);
		const secondFailedSelection = selectedModelId(["failed-model", "failed-alternate"]);
		expect(secondFailedSelection).toBeDefined();
		expect(secondFailedSelection).not.toBe(firstFailedSelection);
		expect(modelRowFor("failed-model")).toContain(dimAnsi);
		expect(modelRowFor("failed-alternate")).toContain(dimAnsi);
		expect(railFor("PROVIDER FAIL")).toContain(dimAnsi);

		selector.handleInput("\x1b[D");
		await Bun.sleep(0);
		await previewProvider("LOCAL LLAMA");
		expect(railFor("LOCAL LLAMA")).toContain(dimAnsi);
		expect(railFor("PROVIDER FAIL")).toContain(dimAnsi);
		expect(railFor("PROVIDER NORMAL")).not.toContain(dimAnsi);

		await previewProvider("PROVIDER NORMAL");
		expect(railFor("PROVIDER NORMAL")).not.toContain(dimAnsi);
		expect(railFor("PROVIDER FAIL")).toContain(dimAnsi);
		expect(railFor("LOCAL LLAMA")).toContain(dimAnsi);
		expect(modelRowFor("normal-model")).not.toContain(dimAnsi);
		expect(modelRowFor("normal-alternate")).not.toContain(dimAnsi);

		selector.handleInput("\x1b[C");
		await Bun.sleep(10);
		const firstNormalSelection = selectedModelId(["normal-model", "normal-alternate"]);
		expect(firstNormalSelection).toBeDefined();
		expect(modelRowFor(firstNormalSelection!)).not.toContain(dimAnsi);
		selector.handleInput("\x1b[B");
		await Bun.sleep(0);
		expect(modelRowFor("normal-model")).not.toContain(dimAnsi);
		expect(modelRowFor("normal-alternate")).not.toContain(dimAnsi);
		selector.dispose();
	});

	test("rolesFirst wide puts available providers above dim local providers", async () => {
		setThemeInstance(testTheme);
		const dimAnsi = theme.getFgAnsi("dim");
		const normalModel = model("provider-normal", "normal-model");
		const authStorage = {
			getGeneration: () => 1,
			hasAuth: (provider: string) => provider === "provider-normal",
		} as unknown as Parameters<typeof recordProviderAuthHealth>[0];
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: Parameters<typeof recordProviderAuthHealth>[0];
			getAvailable: () => Model[];
			getAll: () => Model[];
			hasConfiguredProviderAuth: (provider: string) => boolean;
			getDiscoverableProviders: () => string[];
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.authStorage = authStorage;
		registry.getAvailable = () => [normalModel];
		registry.getAll = () => [normalModel];
		registry.hasConfiguredProviderAuth = provider => provider === "provider-normal" || provider === "local-llama";
		registry.getDiscoverableProviders = () => ["local-llama"];
		registry.getApiKeyForProvider = async provider => {
			if (provider === "local-llama") return kNoAuth;
			if (provider === "provider-normal") return "key";
			return undefined;
		};
		recordProviderAuthHealth(authStorage, "provider-normal", "valid");

		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		const railLines = () =>
			selector.render(110).map(line => {
				const separator = line.indexOf("│");
				return separator < 0 ? "" : line.slice(0, separator);
			});
		const railIndex = (label: string): number => {
			const index = railLines().findIndex(line => Bun.stripANSI(line).includes(label));
			expect(index).toBeGreaterThanOrEqual(0);
			return index;
		};
		const railLabel = (label: string): string => railLines().find(line => Bun.stripANSI(line).includes(label)) ?? "";

		expect(railIndex("PROVIDER NORMAL")).toBeLessThan(railIndex("LOCAL LLAMA"));
		expect(railLabel("PROVIDER NORMAL")).toContain(`${theme.getFgAnsi("text")}PROVIDER NORMAL`);
		expect(railLabel("LOCAL LLAMA")).toContain(`${dimAnsi}LOCAL LLAMA`);
		selector.dispose();
	});

	test("All models ranks available models above unauthenticated defaults and search matches", async () => {
		setThemeInstance(testTheme);
		const normalTarget = model("provider-normal", "normal-target");
		const failedTarget = model("provider-fail", "target");
		const authStorage = {
			getGeneration: () => 1,
			hasAuth: (provider: string) => provider === "provider-normal" || provider === "provider-fail",
		} as unknown as Parameters<typeof recordProviderAuthHealth>[0];
		const models = [failedTarget, normalTarget];
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: Parameters<typeof recordProviderAuthHealth>[0];
			getAvailable: () => Model[];
			getAll: () => Model[];
			hasConfiguredProviderAuth: (provider: string) => boolean;
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.authStorage = authStorage;
		registry.getAvailable = () => models;
		registry.getAll = () => models;
		registry.hasConfiguredProviderAuth = provider => provider === "provider-normal" || provider === "provider-fail";
		registry.getApiKeyForProvider = async provider => (provider === "provider-normal" ? "key" : undefined);
		recordProviderAuthHealth(authStorage, "provider-normal", "valid");
		recordProviderAuthHealth(authStorage, "provider-fail", "invalid");
		const settings = Settings.isolated({ modelRoles: { default: "provider-fail/target" } });
		const selector = createSelector(() => {}, { rolesFirst: true, registry, settings });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1b[D");
		let previewedAllModels = false;
		for (let step = 0; step < 12; step++) {
			if (normalizeRenderedText(selector.render(110).join("\n")).includes("Models · All models")) {
				previewedAllModels = true;
				break;
			}
			selector.handleInput("\x1b[B");
			await Bun.sleep(0);
		}
		expect(previewedAllModels).toBe(true);

		const contentLines = (): string[] =>
			selector.render(110).map(line => {
				const separator = line.indexOf("│");
				return Bun.stripANSI(separator < 0 ? line : line.slice(separator + 1));
			});
		const rowIndex = (needle: string): number => contentLines().findIndex(line => line.includes(needle));
		const expectAvailableFirst = () => {
			const availableIndex = rowIndex("provider-normal/normal-target");
			const unavailableIndex = rowIndex("provider-fail/target");
			expect(availableIndex).toBeGreaterThanOrEqual(0);
			expect(unavailableIndex).toBeGreaterThanOrEqual(0);
			expect(availableIndex).toBeLessThan(unavailableIndex);
		};

		expectAvailableFirst();

		selector.handleInput("\x1b[C");
		await Bun.sleep(0);
		for (const char of "target") selector.handleInput(char);
		await Bun.sleep(0);
		expect(selector.getSearchInput().getValue()).toBe("target");
		expectAvailableFirst();
		selector.dispose();
	});

	test("rolesFirst preset groups and expanded profiles rank available entries first", async () => {
		setThemeInstance(testTheme);
		const unavailableCustom: ModelProfileDefinition = {
			name: "aaa-custom",
			displayName: "Custom Unavailable",
			providerGroup: "CUSTOM",
			requiredProviders: ["provider-b"],
			modelMapping: { default: "provider-b/default" },
			source: "user",
		};
		const profiles = new Map<string, ModelProfileDefinition>([
			[profile.name, profile],
			[profileB.name, profileB],
			[unavailableCustom.name, unavailableCustom],
		]);
		const registry = createRegistry() as unknown as TestModelRegistry & {
			getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
			getModelProfile: (name: string) => ModelProfileDefinition | undefined;
			getAvailableModelProfileNames: () => string[];
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.getModelProfiles = () => new Map(profiles);
		registry.getModelProfile = name => profiles.get(name);
		registry.getAvailableModelProfileNames = () => [...profiles.keys()];
		registry.getApiKeyForProvider = async provider => (provider === "provider-a" ? "key" : undefined);
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		expect(selector.__testViewMode()).toBe("presets");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		let rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered).toContain("✓ CUSTOM");
		expect(rendered).toContain("✗ CODEX");
		expect(rendered.indexOf("✓ CUSTOM")).toBeLessThan(rendered.indexOf("✗ CODEX"));

		selector.handleInput("\n");
		rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered.indexOf("✓ CUSTOM")).toBeLessThan(rendered.indexOf("✓ Profile Alpha"));
		expect(rendered.indexOf("✓ Profile Alpha")).toBeLessThan(rendered.indexOf("✗ Custom Unavailable"));
		expect(rendered.indexOf("✗ Custom Unavailable")).toBeLessThan(rendered.indexOf("✗ CODEX"));
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:aaa-custom");
		selector.dispose();
	});

	test("rolesFirst presets keeps the selected group when availability reorders groups", async () => {
		setThemeInstance(testTheme);
		const authenticatedProviders = new Set(["provider-a", "provider-b"]);
		let authGenerationChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: { onGenerationChanged: (listener: () => void) => () => void };
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.authStorage = {
			onGenerationChanged: listener => {
				authGenerationChanged = listener;
				return () => {};
			},
		};
		registry.getApiKeyForProvider = async provider => (authenticatedProviders.has(provider) ? "key" : undefined);
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		expect(selector.__testViewMode()).toBe("presets");
		let rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered).toContain("✓ CODEX");
		expect(rendered).toContain("✓ CUSTOM");

		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");

		authenticatedProviders.delete("provider-b");
		authGenerationChanged?.();
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered).toContain("✓ CUSTOM");
		expect(rendered).toContain("✗ CODEX");
		expect(rendered.indexOf("✓ CUSTOM")).toBeLessThan(rendered.indexOf("✗ CODEX"));
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		selector.dispose();
	});

	test("rolesFirst presets keeps the selected expanded profile when availability reorders profiles", async () => {
		setThemeInstance(testTheme);
		const unavailableCustom: ModelProfileDefinition = {
			name: "aaa-custom",
			displayName: "Custom Unavailable",
			providerGroup: "CUSTOM",
			requiredProviders: ["provider-b"],
			modelMapping: { default: "provider-b/default" },
			source: "user",
		};
		const profiles = new Map<string, ModelProfileDefinition>([
			[profile.name, profile],
			[unavailableCustom.name, unavailableCustom],
		]);
		const authenticatedProviders = new Set(["provider-a", "provider-b"]);
		let authGenerationChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: { onGenerationChanged: (listener: () => void) => () => void };
			getModelProfiles: () => ReadonlyMap<string, ModelProfileDefinition>;
			getModelProfile: (name: string) => ModelProfileDefinition | undefined;
			getAvailableModelProfileNames: () => string[];
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
		};
		registry.authStorage = {
			onGenerationChanged: listener => {
				authGenerationChanged = listener;
				return () => {};
			},
		};
		registry.getModelProfiles = () => new Map(profiles);
		registry.getModelProfile = name => profiles.get(name);
		registry.getAvailableModelProfileNames = () => [...profiles.keys()];
		registry.getApiKeyForProvider = async provider => (authenticatedProviders.has(provider) ? "key" : undefined);
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		expect(selector.__testViewMode()).toBe("presets");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");

		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:aaa-custom");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");

		authenticatedProviders.delete("provider-b");
		authGenerationChanged?.();
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(selector.render(110).join("\n"));
		expect(rendered.indexOf("✓ Profile Alpha")).toBeGreaterThanOrEqual(0);
		expect(rendered.indexOf("✗ Custom Unavailable")).toBeGreaterThanOrEqual(0);
		expect(rendered.indexOf("✓ Profile Alpha")).toBeLessThan(rendered.indexOf("✗ Custom Unavailable"));
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");
		selector.dispose();
	});

	test("rolesFirst wide All models keeps the selected model when availability reorders models", async () => {
		setThemeInstance(testTheme);
		let generationChanged: (() => void) | undefined;
		const normalModel = model("provider-normal", "normal-model");
		const failedModel = model("provider-fail", "failed-model");
		const authStorage = {
			onGenerationChanged(listener: () => void) {
				generationChanged = listener;
				return () => {};
			},
			getGeneration: () => 1,
			hasAuth: (provider: string) => provider === "provider-normal" || provider === "provider-fail",
		} as unknown as Parameters<typeof recordProviderAuthHealth>[0];
		let catalogChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: Parameters<typeof recordProviderAuthHealth>[0];
			getAvailable: () => Model[];
			getAll: () => Model[];
			hasConfiguredProviderAuth: (provider: string) => boolean;
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.authStorage = authStorage;
		registry.getAvailable = () => [normalModel, failedModel];
		registry.getAll = () => [normalModel, failedModel];
		registry.hasConfiguredProviderAuth = provider => provider === "provider-normal" || provider === "provider-fail";
		registry.getApiKeyForProvider = async provider => (provider === "provider-normal" ? "key" : undefined);
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		recordProviderAuthHealth(authStorage, "provider-normal", "valid");
		recordProviderAuthHealth(authStorage, "provider-fail", "valid");
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1b[D");
		let previewedAllModels = false;
		for (let step = 0; step < 12; step++) {
			if (normalizeRenderedText(selector.render(110).join("\n")).includes("Models · All models")) {
				previewedAllModels = true;
				break;
			}
			selector.handleInput("\x1b[B");
			await Bun.sleep(0);
		}
		expect(previewedAllModels).toBe(true);
		selector.handleInput("\x1b[C");
		await Bun.sleep(0);

		const contentLines = (): string[] =>
			selector.render(110).map(line => {
				const separator = line.indexOf("│");
				return Bun.stripANSI(separator < 0 ? line : line.slice(separator + 1));
			});
		const rowIndex = (needle: string): number => contentLines().findIndex(line => line.includes(needle));
		const selectedRowHas = (needle: string): boolean =>
			contentLines().some(line => line.includes(MODEL_CURSOR) && line.includes(needle));

		expect(rowIndex("provider-fail/failed-model")).toBeGreaterThanOrEqual(0);
		expect(rowIndex("provider-fail/failed-model")).toBeLessThan(rowIndex("provider-normal/normal-model"));
		expect(selectedRowHas("provider-fail/failed-model")).toBe(true);

		recordProviderAuthHealth(authStorage, "provider-fail", "invalid");
		catalogChanged?.();
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		expect(rowIndex("provider-normal/normal-model")).toBeGreaterThanOrEqual(0);
		expect(rowIndex("provider-normal/normal-model")).toBeLessThan(rowIndex("provider-fail/failed-model"));
		expect(selectedRowHas("provider-fail/failed-model")).toBe(true);

		// A refresh while Presets owns focus must reorder the rail without changing the remembered model.
		selector.handleInput("\x1b[Z");
		await Bun.sleep(10);
		expect(selector.__testViewMode()).toBe("presets");
		recordProviderAuthHealth(authStorage, "provider-fail", "valid");
		generationChanged?.();
		await Bun.sleep(10);
		const rail = selector.render(110).map(line => Bun.stripANSI(line).split("│")[0].trim());
		expect(rail.indexOf("PROVIDER FAIL")).toBeGreaterThanOrEqual(0);
		expect(rail.indexOf("PROVIDER FAIL")).toBeLessThan(rail.indexOf("PROVIDER NORMAL"));
		selector.handleInput("\t");
		expect(rowIndex("provider-fail/failed-model")).toBeLessThan(rowIndex("provider-normal/normal-model"));
		expect(selectedRowHas("provider-fail/failed-model")).toBe(true);
		selector.dispose();
	});

	test("rolesFirst wide keeps the active provider tab when availability reorders providers", async () => {
		setThemeInstance(testTheme);
		const normalModel = model("provider-normal", "normal-model");
		const failedModel = model("provider-fail", "failed-model");
		const authStorage = {
			getGeneration: () => 1,
			hasAuth: (provider: string) => provider === "provider-normal" || provider === "provider-fail",
		} as unknown as Parameters<typeof recordProviderAuthHealth>[0];
		let catalogChanged: (() => void) | undefined;
		const registry = createRegistry() as unknown as TestModelRegistry & {
			authStorage: Parameters<typeof recordProviderAuthHealth>[0];
			getAvailable: () => Model[];
			getAll: () => Model[];
			hasConfiguredProviderAuth: (provider: string) => boolean;
			getApiKeyForProvider: (provider: string) => Promise<string | undefined>;
			onCatalogChanged: (listener: () => void) => () => void;
		};
		registry.authStorage = authStorage;
		registry.getAvailable = () => [normalModel, failedModel];
		registry.getAll = () => [normalModel, failedModel];
		registry.hasConfiguredProviderAuth = provider => provider === "provider-normal" || provider === "provider-fail";
		registry.getApiKeyForProvider = async provider => (provider === "provider-normal" ? "key" : undefined);
		registry.onCatalogChanged = listener => {
			catalogChanged = listener;
			return () => {};
		};
		recordProviderAuthHealth(authStorage, "provider-normal", "valid");
		recordProviderAuthHealth(authStorage, "provider-fail", "valid");
		const selector = createSelector(() => {}, { rolesFirst: true, registry });
		await Bun.sleep(10);
		setThemeInstance(testTheme);

		selector.handleInput("\x1b[D");
		let previewedFailedProvider = false;
		for (let step = 0; step < 12; step++) {
			if (normalizeRenderedText(selector.render(110).join("\n")).includes("Models · PROVIDER FAIL")) {
				previewedFailedProvider = true;
				break;
			}
			selector.handleInput("\x1b[B");
			await Bun.sleep(0);
		}
		expect(previewedFailedProvider).toBe(true);

		recordProviderAuthHealth(authStorage, "provider-fail", "invalid");
		catalogChanged?.();
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		expect(normalizeRenderedText(selector.render(110).join("\n"))).toContain("Models · PROVIDER FAIL");
		const railLines = () =>
			selector.render(110).map(line => {
				const separator = line.indexOf("│");
				return separator < 0 ? "" : Bun.stripANSI(line.slice(0, separator));
			});
		const railIndex = (label: string): number => {
			const index = railLines().findIndex(line => line.includes(label));
			expect(index).toBeGreaterThanOrEqual(0);
			return index;
		};
		expect(railIndex("PROVIDER NORMAL")).toBeLessThan(railIndex("PROVIDER FAIL"));
		selector.dispose();
	});

	test("12-row preset preview keeps proposed role bindings visible with a current model and three assigned roles", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({
			"task.agentModelOverrides": {
				executor: "provider-b/default",
				architect: "provider-b/org/flare-alias",
				planner: "provider-a/alternate",
			},
		});
		const selector = createSelector(() => {}, {
			rolesFirst: true,
			rows: 12,
			settings,
			currentModel: defaultModel,
		});
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		selector.handleInput("\x1bOQ");
		await Bun.sleep(10);
		setThemeInstance(testTheme);
		const landing = normalizeRenderedText(selector.render(110).join("\n"));
		expect(landing).toContain("Current: provider-a/default");
		expect(landing).toContain("EXECUTOR: provider-b/default");
		expect(landing).toContain("ARCHITECT: provider-b/org/flare-alias");
		expect(landing).toContain("PLANNER: provider-a/alternate");

		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("group:CUSTOM");
		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");
		selector.handleInput("\n");

		const frame = selector.render(110);
		expect(frame.length).toBe(8);
		const rendered = normalizeRenderedText(frame.join("\n"));
		expect(rendered).toContain("Preset preview: Profile Alpha");
		expect(rendered).toContain("DEFAULT: provider-a/default");
		expect(rendered).toContain("EXECUTOR: provider-a/alternate");
		selector.dispose();
	});

	test("removing a preset while tabbed away or in its scope menu restores list input", async () => {
		for (const openScope of [false, true]) {
			setThemeInstance(testTheme);
			const profiles = new Map<string, ModelProfileDefinition>([
				[profile.name, profile],
				[profileB.name, profileB],
			]);
			let catalogChanged: (() => void) | undefined;
			const registry = createRegistry() as unknown as TestModelRegistry & {
				onCatalogChanged: (listener: () => void) => () => void;
			};
			registry.getModelProfiles = () => new Map(profiles);
			registry.getModelProfile = (name: string) => profiles.get(name);
			registry.getAvailableModelProfileNames = () => [...profiles.keys()];
			registry.onCatalogChanged = listener => {
				catalogChanged = listener;
				return () => {};
			};
			const select = vi.fn();
			const selector = createSelector(select, { rolesFirst: true, registry });
			await Bun.sleep(10);
			setThemeInstance(testTheme);
			selector.handleInput("\x1bOQ");
			await Bun.sleep(10);
			setThemeInstance(testTheme);
			selector.handleInput("\x1b[B");
			selector.handleInput("\n");
			selector.handleInput("\x1b[B");
			expect(selector.__testSelectedPresetRowIdentity()).toBe("profile:CUSTOM:profile-a");
			selector.handleInput("\n");
			let rendered = normalizeRenderedText(selector.render(110).join("\n"));
			expect(rendered).toContain("Preset preview: Profile Alpha");
			if (openScope) {
				selector.handleInput("\n");
				rendered = normalizeRenderedText(selector.render(110).join("\n"));
				expect(rendered).toContain("Apply for this session");
			} else {
				selector.handleInput("\t");
				expect(selector.__testViewMode()).toBe("models");
			}
			profiles.delete(profile.name);
			catalogChanged?.();
			await Bun.sleep(0);
			setThemeInstance(testTheme);
			if (!openScope) selector.handleInput("\x1b[Z");
			await Bun.sleep(10);
			setThemeInstance(testTheme);
			expect(selector.__testViewMode()).toBe("presets");
			rendered = normalizeRenderedText(selector.render(110).join("\n"));
			expect(rendered).not.toContain("Preset preview: Profile Alpha");
			expect(selector.__testSelectedPresetRowIdentity()).toBe("imageRole");
			selector.handleInput("\n");
			expect(selector.__testViewMode()).toBe("models");
			expect(select).not.toHaveBeenCalled();
			selector.dispose();
		}
	});
});
