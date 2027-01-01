import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Api,
	type Context,
	calculateCost,
	Effort,
	getBundledModels,
	getSupportedEfforts,
	type Model,
	modelSupportsSampledVideoFrames,
	type OpenAICompat,
	readModelCache,
	resolveProviderModels,
	type ThinkingConfig,
	veniceModelManagerOptions,
	writeModelCache,
} from "@gajae-code/ai";

import { streamOpenAICompletions } from "@gajae-code/ai/providers/openai-completions";
import {
	type CanonicalModelQueryOptions,
	isQuietLocalDiscoveryFailure,
	kNoAuth,
	MODEL_ROLE_IDS,
	ModelRegistry,
	type ModelsConfigReloadCandidate,
	requiresExplicitThinkingChoice,
	resolveEffectiveAnthropicCredentialBaseUrl,
	resolveImplicitDefaultEffort,
} from "@gajae-code/coding-agent/config/model-registry";
import {
	type ChainResolutionRegistry,
	resolveAllowedModelsSync,
	resolveModelFromString,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveModelScope,
	resolveRoleSelection,
} from "@gajae-code/coding-agent/config/model-resolver";
import {
	buildProviderSelectionCatalog,
	createProviderSelectionPolicy,
} from "@gajae-code/coding-agent/config/provider-selection-policy";
import { resetSettingsForTest, Settings, settings } from "@gajae-code/coding-agent/config/settings";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { runExternalCredentialAutoImport } from "@gajae-code/coding-agent/setup/credential-auto-import";
import { discoverExternalCredentials } from "@gajae-code/coding-agent/setup/credential-import";
import { addApiCompatibleProvider } from "@gajae-code/coding-agent/setup/provider-onboarding";
import { getSelectableThinkingLevels } from "@gajae-code/coding-agent/thinking";
import { $credentialEnv, hookFetch, Snowflake } from "@gajae-code/utils";
import { routeDiscoveryThroughGlobalFetch } from "./helpers/discovery-through-fetch";

const discoveryTransport = routeDiscoveryThroughGlobalFetch();

describe("model roles", () => {
	test("default is the only built-in model role", () => {
		expect(MODEL_ROLE_IDS).toEqual(["default"]);
	});

	test("direct xAI generation parsing gates explicit thinking choice fail-closed", () => {
		function grok(id: string, baseUrl = "https://api.x.ai/v1"): Model<"openai-completions"> {
			return {
				id,
				name: id,
				api: "openai-completions",
				provider: "xai",
				baseUrl,
				reasoning: true,
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 500_000,
				maxTokens: 64_000,
			};
		}

		for (const id of ["grok-4.5", "grok-4.6", "grok-4.7", "grok-4.20-0309-reasoning", "grok-5"]) {
			expect(requiresExplicitThinkingChoice(grok(id), null), id).toBe(true);
		}
		for (const id of [
			"grok-3",
			"grok-4",
			"grok-4.1",
			"grok-4.6-",
			"grok-4.6-fast-non-reasoning",
			"grok-4.20-0309-non-reasoning",
		]) {
			expect(requiresExplicitThinkingChoice(grok(id), null), id).toBe(false);
		}
		expect(requiresExplicitThinkingChoice(grok("grok-4.6", "https://proxy.example.com/v1"), null)).toBe(false);
	});
});

describe("implicit thinking default resolution", () => {
	test("never selects the opt-in persistent mode as an implicit default", () => {
		expect(resolveImplicitDefaultEffort([])).toBeUndefined();
		expect(resolveImplicitDefaultEffort([Effort.Persistent])).toBeUndefined();
		expect(resolveImplicitDefaultEffort([Effort.Low, Effort.Persistent])).toBe(Effort.Low);
		expect(resolveImplicitDefaultEffort([Effort.Low, Effort.Medium, Effort.High, Effort.Persistent])).toBe(
			Effort.Medium,
		);
		expect(resolveImplicitDefaultEffort([Effort.Low, Effort.High, Effort.Max, Effort.Persistent])).toBe(Effort.High);
	});
});

test("package exports keep extracted model helpers internal", () => {
	const packageJson = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "../package.json"), "utf8")) as {
		exports: Record<string, unknown>;
	};

	expect(packageJson.exports["./config/model-auth"]).toBeNull();
	expect(packageJson.exports["./config/model-bindings-applier"]).toBeNull();
	expect(packageJson.exports["./config/model-discovery-manager"]).toBeNull();
	expect(packageJson.exports["./config/model-equivalence"]).toBeUndefined();
	expect(packageJson.exports["./config/*"]).toBeDefined();
	expect(packageJson.exports["./*"]).toBeDefined();
});

test("Command Code fresh descriptor routes Claude through Anthropic and others through OpenAI", async () => {
	resetSettingsForTest();
	const tempDir = path.join(os.tmpdir(), `pi-test-commandcode-fresh-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
	const modelsPath = path.join(tempDir, "models.json");
	const auth = await AuthStorage.create(path.join(tempDir, "auth.db"));
	const previousFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(JSON.stringify({ data: [{ id: "claude-opus-5.5" }, { id: "zai-org/GLM-5.3" }] }), {
			status: 200,
		})) as unknown as typeof fetch;
	try {
		await auth.set("commandcode-goat", { type: "api_key", key: "cmd-test-key" });
		const registry = new ModelRegistry(auth, modelsPath);
		await registry.refreshProvider("commandcode-goat", "online");
		const models = registry.getAll().filter(model => model.provider === "commandcode-goat");
		expect(models.find(model => model.id === "claude-opus-5.5")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://api.commandcode.ai/provider",
		});
		expect(models.find(model => model.id === "zai-org/GLM-5.3")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.commandcode.ai/provider/v1",
		});
		expect(registry.getDescriptorDiscoveryResult("commandcode-goat")).toEqual({ fetched: true, modelCount: 2 });
	} finally {
		globalThis.fetch = previousFetch;
		auth.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
		resetSettingsForTest();
	}
});

describe("ModelRegistry", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let previousPresetRegistryDisabled: string | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		if (previousPresetRegistryDisabled === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
	});

	type ProviderConfig = {
		baseUrl: string;
		apiKey: string;
		api: string;
		models: Array<{
			id: string;
			name: string;
			reasoning: boolean;
			thinking?: ThinkingConfig;
			input: string[];
			cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
			contextWindow: number;
			maxTokens: number;
		}>;
	};

	/** Create minimal provider config  */
	function providerConfig(
		baseUrl: string,
		models: Array<{
			id: string;
			name?: string;
			reasoning?: boolean;
			thinking?: ThinkingConfig;
			contextWindow?: number;
		}>,
		api: string = "anthropic-messages",
	) {
		return {
			baseUrl,
			apiKey: "TEST_KEY",
			api,
			models: models.map(m => ({
				id: m.id,
				name: m.name ?? m.id,
				reasoning: m.reasoning ?? false,
				thinking: m.thinking,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: m.contextWindow ?? 100000,
				maxTokens: 8000,
			})),
		};
	}

	function writeModelsJson(providers: Record<string, ProviderConfig>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	function writeCachedOllamaModels(models: Model<"openai-completions">[]) {
		writeModelCache("ollama", Date.now(), models, true, "", cacheDbPath);
	}

	function getModelsForProvider(registry: ModelRegistry, provider: string) {
		return registry.getAll().filter(m => m.provider === provider);
	}

	function getOpenAICompat(model: Model | undefined): OpenAICompat | undefined {
		// All custom-model compat overrides flow through ModelCompatSchema regardless of
		// the underlying API, so OpenAI-specific fields can be read for any model in
		// this fixture.
		return model?.compat as OpenAICompat | undefined;
	}

	/** Create a baseUrl-only override (no custom models) */
	function overrideConfig(baseUrl: string, headers?: Record<string, string>) {
		return { baseUrl, ...(headers && { headers }) };
	}

	/** Write raw providers config (for mixed override/replacement scenarios) */
	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	function writeRawModelsConfig(config: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify(config));
	}

	function setEnvForTest(key: string, value: string): () => void {
		const previous = Bun.env[key];
		Bun.env[key] = value;
		return () => {
			if (previous === undefined) {
				delete Bun.env[key];
			} else {
				Bun.env[key] = previous;
			}
		};
	}

	function unsetEnvForTest(key: string): () => void {
		const previous = Bun.env[key];
		delete Bun.env[key];
		return () => {
			if (previous !== undefined) {
				Bun.env[key] = previous;
			}
		};
	}

	test("forwards caller cancellation through model and provider key lookups", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const controller = new AbortController();
		const credentialSelector = { kind: "email" as const, value: "worker@example.com" };
		const getApiKey = vi.spyOn(authStorage, "getApiKey").mockResolvedValue("test-key");

		try {
			await registry.getApiKey(model, "model-session", {
				credentialSelector,
				signal: controller.signal,
			});
			await registry.getApiKeyForProvider("anthropic", "provider-session", "https://proxy.example.com", {
				credentialSelector,
				signal: controller.signal,
			});

			expect(getApiKey).toHaveBeenNthCalledWith(
				1,
				"anthropic",
				"model-session",
				expect.objectContaining({
					baseUrl: model.baseUrl,
					modelId: model.id,
					credentialSelector,
					signal: controller.signal,
				}),
			);
			expect(getApiKey).toHaveBeenNthCalledWith(
				2,
				"anthropic",
				"provider-session",
				expect.objectContaining({
					baseUrl: "https://proxy.example.com",
					credentialSelector,
					signal: controller.signal,
				}),
			);
		} finally {
			getApiKey.mockRestore();
		}
	});

	function mockOpenAiCompatibleModels(url: string, modelIds: string[]) {
		return hookFetch(input => {
			const requestUrl = String(input);
			if (requestUrl === url) {
				return new Response(JSON.stringify({ data: modelIds.map(id => ({ id })) }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${requestUrl}`);
		});
	}

	function configuredDiscoveryProvenance(
		authEvidence: string,
		endpoint: string,
		api: Api,
		options?: {
			catalogPolicy?: string;
			metadataParserPolicy?: string | null;
			aigrowCatalog?: string;
			apiByModelPrefix?: Array<[string, string]>;
		},
	): string {
		const metadataParserPolicy =
			options?.metadataParserPolicy === null
				? undefined
				: (options?.metadataParserPolicy ?? "advertised-metadata-v3");
		const context = JSON.stringify({
			authEvidence,
			endpoint,
			headers: [],
			discoveryType: "openai-models-list",
			api,
			apiByModelPrefix: options?.apiByModelPrefix ?? [],
			modelsDevProvider: "",
			...(metadataParserPolicy ? { metadataParserPolicy } : {}),
			...(options?.catalogPolicy ? { catalogPolicy: options.catalogPolicy } : {}),
			...(options?.aigrowCatalog ? { aigrowCatalog: options.aigrowCatalog } : {}),
		});
		return crypto.createHash("sha256").update("gajae:model-discovery-provenance\0").update(context).digest("hex");
	}

	function descriptorDiscoveryProvenance(authEvidence: string, endpoint: string, discoveryIdentity?: string) {
		const context = JSON.stringify({
			authEvidence,
			endpoint,
			...(discoveryIdentity !== undefined ? { discoveryIdentity } : {}),
		});
		return crypto.createHash("sha256").update("gajae:model-discovery-provenance\0").update(context).digest("hex");
	}

	test("refetches fresh base-version Venice discovery cache for model_spec metadata", async () => {
		const modelId = "venice-cross-version-reasoner";
		const endpoint = "https://api.venice.ai/api/v1";
		const apiKey = "venice-base-cache-key";
		authStorage.setRuntimeApiKey("venice", apiKey);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
			automaticRefresh: false,
		});
		const authEvidence = authStorage.getProviderEvidenceGeneration("venice", apiKey, registry.getAuthStorageOwner());
		const baseProvenance = descriptorDiscoveryProvenance(authEvidence, endpoint);
		const cachedModel: Model<"openai-completions"> = {
			id: modelId,
			name: modelId,
			api: "openai-completions",
			provider: "venice",
			baseUrl: endpoint,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: { supportsUsageInStreaming: false },
		};
		await resolveProviderModels<Api>(
			{
				...veniceModelManagerOptions({ apiKey }),
				cacheDbPath,
				cacheDynamicModelProvenance: baseProvenance,
				fetchDynamicModels: async () => [cachedModel],
			},
			"online",
		);
		const seededCache = readModelCache<Api>("venice", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
		expect(seededCache?.dynamicModelProvenance).toBe(baseProvenance);
		expect(seededCache?.models.find(model => model.id === modelId)).toMatchObject({
			reasoning: false,
			maxTokens: 8192,
		});
		expect(registry.find("venice", modelId)).toBeUndefined();

		let fetches = 0;
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
			fetches++;
			return new Response(
				JSON.stringify({
					data: [
						{
							id: modelId,
							context_length: 1_000_000,
							max_tokens: 8192,
							model_spec: {
								capabilities: {
									supportsReasoning: true,
									supportsReasoningEffort: true,
									reasoningEffortOptions: ["none", "low", "high", "max"],
									defaultReasoningEffort: "high",
								},
								maxCompletionTokens: 131072,
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		await registry.refreshProvider("venice", "online-if-uncached");

		expect(fetches).toBe(1);
		expect(registry.find("venice", modelId)).toMatchObject({
			reasoning: true,
			maxTokens: 131072,
			maxTokensSource: "discovered",
			thinking: {
				minLevel: "low",
				maxLevel: "max",
				levels: ["low", "high", "max"],
				defaultLevel: "high",
				supportsOff: true,
			},
		});
		await registry.dispose();
	});

	test("preserves same-context base-version Venice cache as stale fallback when the upgrade refresh fails", async () => {
		const modelId = "venice-dynamic-only";
		const endpoint = "https://api.venice.ai/api/v1";
		const apiKey = "venice-stale-fallback-key";
		authStorage.setRuntimeApiKey("venice", apiKey);
		const authEvidence = authStorage.getProviderEvidenceGeneration("venice", apiKey);
		const baseProvenance = descriptorDiscoveryProvenance(authEvidence, endpoint);
		const cachedModel: Model<"openai-completions"> = {
			id: modelId,
			name: modelId,
			api: "openai-completions",
			provider: "venice",
			baseUrl: endpoint,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: { supportsUsageInStreaming: false },
		};
		writeModelCache("venice", Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], baseProvenance);
		let fetches = 0;
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
			fetches++;
			throw new Error("venice unavailable");
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
			automaticRefresh: false,
		});
		expect(registry.find("venice", modelId)).toBeUndefined();

		await registry.refreshProvider("venice", "online-if-uncached");

		expect(fetches).toBe(1);
		expect(registry.find("venice", modelId)).toMatchObject({
			provider: "venice",
			id: modelId,
			reasoning: false,
			maxTokens: 8192,
			contextWindow: 128000,
		});
		expect(registry.getDescriptorDiscoveryResult("venice")).toEqual({ fetched: false, modelCount: 0 });
		const cache = readModelCache<Api>("venice", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
		expect(cache?.dynamicModelProvenance).toBe(baseProvenance);
		expect(cache?.dynamicModelIds).toEqual([modelId]);
		await registry.dispose();
	});

	test("does not serve base-version Venice cache from a different auth context when the upgrade refresh fails", async () => {
		const modelId = "venice-other-context-model";
		const endpoint = "https://api.venice.ai/api/v1";
		const baseApiKey = "venice-old-context-key";
		authStorage.setRuntimeApiKey("venice", baseApiKey);
		const baseAuthEvidence = authStorage.getProviderEvidenceGeneration("venice", baseApiKey);
		const baseProvenance = descriptorDiscoveryProvenance(baseAuthEvidence, endpoint);
		const cachedModel: Model<"openai-completions"> = {
			id: modelId,
			name: modelId,
			api: "openai-completions",
			provider: "venice",
			baseUrl: endpoint,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: { supportsUsageInStreaming: false },
		};
		writeModelCache("venice", Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], baseProvenance);
		authStorage.setRuntimeApiKey("venice", "venice-new-context-key");
		let fetches = 0;
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
			fetches++;
			throw new Error("venice unavailable");
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
			automaticRefresh: false,
		});

		await registry.refreshProvider("venice", "online-if-uncached");

		expect(fetches).toBe(1);
		expect(registry.find("venice", modelId)).toBeUndefined();
		await registry.dispose();
	});

	function mockOllamaDiscovery(modelNames: string[]) {
		return hookFetch(input => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(JSON.stringify({ models: modelNames.map(name => ({ name })) }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				return new Response(JSON.stringify({ capabilities: ["completion"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		});
	}

	test("preserves process-relative models paths independently of registry agent scope", async () => {
		const relativeDirectory = path.join(tempDir, "relative-models-dir");
		const scopedAgentDir = path.join(tempDir, "relative-agent-dir");
		fs.mkdirSync(relativeDirectory, { recursive: true });
		fs.mkdirSync(scopedAgentDir, { recursive: true });
		await Bun.write(
			path.join(relativeDirectory, "models.yml"),
			`providers:
  relative-provider:
    baseUrl: https://relative.example/v1
    api: openai-completions
    auth: none
    models:
      - id: relative-model
`,
		);
		const previousCwd = process.cwd();
		process.chdir(relativeDirectory);
		try {
			const registry = new ModelRegistry(authStorage, "models.yml", undefined, {
				agentDir: scopedAgentDir,
				automaticRefresh: false,
			});
			expect(registry.find("relative-provider", "relative-model")).toBeDefined();
			registry.dispose();
		} finally {
			process.chdir(previousCwd);
		}
	});

	describe("provider base URL environment variables", () => {
		test("does not bake the public OpenAI API URL into bundled OpenAI models", () => {
			const restore = unsetEnvForTest("OPENAI_BASE_URL");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const openaiModels = getModelsForProvider(registry, "openai");

				expect(openaiModels.length).toBeGreaterThan(0);
				expect(openaiModels.some(model => model.baseUrl.includes("api.openai.com"))).toBe(false);
			} finally {
				restore();
			}
		});

		test("uses OPENAI_BASE_URL for bundled OpenAI models when models config has no baseUrl override", () => {
			const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-proxy.example.com/v1");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const openaiModels = getModelsForProvider(registry, "openai");

				expect(openaiModels.length).toBeGreaterThan(0);
				expect(openaiModels.every(model => model.baseUrl === "https://openai-proxy.example.com/v1")).toBe(true);
				expect(registry.getProviderBaseUrl("openai")).toBe("https://openai-proxy.example.com/v1");
			} finally {
				restore();
			}
		});
		test("reloads bundled OpenAI models when OPENAI_BASE_URL changes without a models config", async () => {
			const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-first.example.com/v1");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(
					getModelsForProvider(registry, "openai").every(model => model.baseUrl === Bun.env.OPENAI_BASE_URL),
				).toBe(true);

				Bun.env.OPENAI_BASE_URL = "https://openai-second.example.com/v1";
				await registry.refresh("offline");

				expect(
					getModelsForProvider(registry, "openai").every(model => model.baseUrl === Bun.env.OPENAI_BASE_URL),
				).toBe(true);
			} finally {
				restore();
			}
		});

		test("getProviderBaseUrl follows the catalog after a models config reload", async () => {
			writeRawModelsJson({
				"base-url-proxy": {
					baseUrl: "https://first.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "proxy-model" }],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.getProviderBaseUrl("base-url-proxy")).toBe("https://first.example.com/v1");

			writeRawModelsJson({
				"base-url-proxy": {
					baseUrl: "https://second.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "proxy-model" }],
				},
			});
			await registry.refresh("offline");

			expect(registry.getProviderBaseUrl("base-url-proxy")).toBe("https://second.example.com/v1");
			expect(registry.getProviderBaseUrl("no-such-provider")).toBeUndefined();
		});

		test("getProviderBaseUrl reflects in-place changes to the catalog returned by getAll()", () => {
			writeRawModelsJson({
				"base-url-proxy": {
					baseUrl: "https://first.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "proxy-model" }],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.getProviderBaseUrl("base-url-proxy")).toBe("https://first.example.com/v1");
			// `getAll()` exposes the live catalog to extensions; lookups must not be served
			// from a snapshot taken before an in-place edit.
			const model = registry.getAll().find(candidate => candidate.provider === "base-url-proxy");
			if (!model) throw new Error("proxy model missing");
			model.baseUrl = "https://edited.example.com/v1";
			expect(registry.getProviderBaseUrl("base-url-proxy")).toBe("https://edited.example.com/v1");
		});

		test("getProviderBaseUrl env fallback still applies to providers without a catalog base URL", () => {
			const restore = setEnvForTest("MY_LATE_PROXY_BASE_URL", "https://late.example.com/v1");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.getProviderBaseUrl("my-late-proxy")).toBe("https://late.example.com/v1");
				Bun.env.MY_LATE_PROXY_BASE_URL = "https://later.example.com/v1";
				expect(registry.getProviderBaseUrl("my-late-proxy")).toBe("https://later.example.com/v1");
			} finally {
				restore();
			}
		});

		test("does not apply OPENAI_BASE_URL to OpenAI Codex models", () => {
			const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-proxy.example.com/v1");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const codexModels = getModelsForProvider(registry, "openai-codex");

				expect(codexModels.length).toBeGreaterThan(0);
				expect(codexModels.every(model => model.baseUrl !== "https://openai-proxy.example.com/v1")).toBe(true);
				expect(registry.getProviderBaseUrl("openai-codex")).not.toBe("https://openai-proxy.example.com/v1");
			} finally {
				restore();
			}
		});

		test("user contextWindow override survives the Codex GPT-5.6 cap; invalid values are ignored", () => {
			writeRawModelsJson({
				"openai-codex": {
					modelOverrides: {
						"gpt-5.6-sol": { contextWindow: 373_000 },
						"gpt-5.6-terra": { contextWindow: -5 },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const codexModels = getModelsForProvider(registry, "openai-codex");
			const sol = codexModels.find(model => model.id === "gpt-5.6-sol");
			const terra = codexModels.find(model => model.id === "gpt-5.6-terra");

			expect(sol?.contextWindow).toBe(373_000);
			expect(terra?.contextWindow).toBe(372_000);
		});
		test("registerProvider reapplies an openai-codex contextWindow override before the final cap", () => {
			writeRawModelsJson({
				"openai-codex": {
					modelOverrides: {
						"gpt-5.6-sol": { contextWindow: 373_000 },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("openai-codex", {
				baseUrl: "https://chatgpt.com/backend-api",
				api: "openai-codex-responses",
				apiKey: "TEST_KEY",
				models: [
					{
						id: "gpt-5.6-sol",
						name: "Runtime GPT-5.6 Sol",
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1_000_000,
						maxTokens: 128_000,
					},
				],
			});

			expect(registry.find("openai-codex", "gpt-5.6-sol")?.contextWindow).toBe(373_000);
		});
		test("openai-codex contextWindow override does not exempt same-id models on other Codex-transport providers", () => {
			writeRawModelsJson({
				"openai-codex": {
					modelOverrides: {
						"gpt-5.6-sol": { contextWindow: 373_000 },
					},
				},
				"codex-extension": {
					baseUrl: "https://codex-extension.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-codex-responses",
					models: [{ id: "gpt-5.6-sol", contextWindow: 1_000_000 }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const codexModels = getModelsForProvider(registry, "openai-codex");
			const openaiCodexSol = codexModels.find(model => model.id === "gpt-5.6-sol");
			const extensionSol = getModelsForProvider(registry, "codex-extension").find(
				model => model.id === "gpt-5.6-sol",
			);

			expect(openaiCodexSol?.contextWindow).toBe(373_000);
			expect(extensionSol?.contextWindow).toBe(372_000);
		});
		test("non-Codex contextWindow overrides that are not positive finite numbers are ignored without corrupting the bundled model", () => {
			writeRawModelsJson({
				openai: {
					modelOverrides: {
						"gpt-4o": { contextWindow: -5, maxTokens: -5 },
						"gpt-4.1": { contextWindow: Number.NaN },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openai");
			for (const id of ["gpt-4o", "gpt-4.1"]) {
				const model = models.find(candidate => candidate.id === id);
				expect(model?.contextWindow).toBeTypeOf("number");
				expect(Number.isFinite(model!.contextWindow!)).toBe(true);
				expect(model!.contextWindow!).toBeGreaterThan(0);
			}
		});

		test("mixed-case modelOverrides keys match the bundled lowercase models and the Codex cap exemption", () => {
			writeRawModelsJson({
				"openai-codex": {
					modelOverrides: {
						"GPT-5.6-SOL": { contextWindow: 380_000 },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const codexModels = getModelsForProvider(registry, "openai-codex");
			const sol = codexModels.find(model => model.id === "gpt-5.6-sol");

			// The mixed-case key is normalized to gpt-5.6-sol, so the value is
			// merged AND the cap exemption matches the same normalized key.
			expect(sol?.contextWindow).toBe(380_000);
		});
		test("keeps models config baseUrl ahead of provider base URL env vars", () => {
			const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-env.example.com/v1");
			try {
				writeRawModelsJson({
					openai: overrideConfig("https://openai-models-config.example.com/v1"),
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const openaiModels = getModelsForProvider(registry, "openai");

				expect(openaiModels.length).toBeGreaterThan(0);
				expect(openaiModels.every(model => model.baseUrl === "https://openai-models-config.example.com/v1")).toBe(
					true,
				);
				expect(registry.getProviderBaseUrl("openai")).toBe("https://openai-models-config.example.com/v1");
			} finally {
				restore();
			}
		});

		test("uses GEMINI_BASE_URL as a Google provider base URL alias", () => {
			const restore = setEnvForTest("GEMINI_BASE_URL", "https://gemini-proxy.example.com/v1beta");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const googleModels = getModelsForProvider(registry, "google");

				expect(googleModels.length).toBeGreaterThan(0);
				expect(googleModels.every(model => model.baseUrl === "https://gemini-proxy.example.com/v1beta")).toBe(true);
				expect(registry.getProviderBaseUrl("google")).toBe("https://gemini-proxy.example.com/v1beta");
			} finally {
				restore();
			}
		});

		test("derives base URL env var names for custom provider ids", () => {
			const restore = setEnvForTest("MY_PROXY_BASE_URL", "https://custom-provider.example.com/v1");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				expect(registry.getProviderBaseUrl("my-proxy")).toBe("https://custom-provider.example.com/v1");
			} finally {
				restore();
			}
		});
	});

	describe("custom reasoning capability metadata", () => {
		test("persists explicit opt-in and keeps unsupported OpenAI-compatible models unavailable after reload", () => {
			writeRawModelsJson({
				"reasoning-proxy": {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [
						{
							id: "eligible-reasoner",
							reasoning: true,
							thinking: { mode: "effort", minLevel: "low", maxLevel: "high" },
							compat: { supportsReasoningEffort: true },
						},
						{
							id: "explicitly-disabled-reasoner",
							reasoning: true,
							thinking: { mode: "effort", minLevel: "low", maxLevel: "high" },
							compat: { supportsReasoningEffort: false },
						},
						{
							id: "implicit-reasoner",
							reasoning: true,
							thinking: { mode: "effort", minLevel: "low", maxLevel: "high" },
						},
					],
				},
			});

			for (let load = 0; load < 2; load++) {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const eligible = registry.find("reasoning-proxy", "eligible-reasoner");
				const disabled = registry.find("reasoning-proxy", "explicitly-disabled-reasoner");
				const implicit = registry.find("reasoning-proxy", "implicit-reasoner");

				expect(eligible?.thinking).toEqual({ mode: "effort", minLevel: Effort.Low, maxLevel: Effort.High });
				expect(eligible ? getSupportedEfforts(eligible) : []).toEqual([Effort.Low, Effort.Medium, Effort.High]);
				expect(disabled?.thinking).toBeUndefined();
				expect(disabled ? getSupportedEfforts(disabled) : []).toEqual([]);
				expect(implicit?.thinking).toBeUndefined();
				expect(implicit ? getSupportedEfforts(implicit) : []).toEqual([]);
			}
		});
	});

	describe("cache retention config", () => {
		test("applies provider cacheRetention to bundled provider models", () => {
			writeRawModelsJson({
				openai: { cacheRetention: "long" },
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const openaiModel = registry.find("openai", "gpt-5-mini");

			expect(openaiModel?.cacheRetention).toBe("long");
		});

		test("inherits provider streamIdleTimeoutMs and honors per-model overrides", () => {
			writeRawModelsJson({
				openai: {
					streamIdleTimeoutMs: 240_000,
					modelOverrides: {
						"gpt-5-mini": { streamIdleTimeoutMs: 450_000 },
					},
				},
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					streamIdleTimeoutMs: 300_000,
					models: [{ id: "claude-opus-5-5" }, { id: "deepseek-v4.1-flash", streamIdleTimeoutMs: 450_000 }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.find("openai", "gpt-5")).toMatchObject({ streamIdleTimeoutMs: 240_000 });
			expect(registry.find("openai", "gpt-5-mini")).toMatchObject({ streamIdleTimeoutMs: 450_000 });
			expect(registry.find("proxy", "claude-opus-5-5")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
			expect(registry.find("proxy", "deepseek-v4.1-flash")).toMatchObject({ streamIdleTimeoutMs: 450_000 });
		});

		test("propagates declared image output capability for custom models", () => {
			writeRawModelsJson({
				layofflabs: {
					baseUrl: "https://api.layofflabs.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "gpt-5.5",
							input: ["text", "image"],
							output: ["text", "image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 400000,
							maxTokens: 128000,
						},
						{
							id: "gpt-5.5-text",
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 400000,
							maxTokens: 128000,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("layofflabs", "gpt-5.5")?.output).toEqual(["text", "image"]);
			expect(registry.find("layofflabs", "gpt-5.5-text")?.output).toBeUndefined();
		});

		test("modelOverrides can set image output capability", () => {
			writeRawModelsJson({
				openai: {
					modelOverrides: {
						"gpt-5-mini": { output: ["text", "image"] },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5-mini")?.output).toEqual(["text", "image"]);
		});

		test("modelOverrides cacheRetention wins over provider cacheRetention", () => {
			writeRawModelsJson({
				openai: {
					cacheRetention: "long",
					modelOverrides: {
						"gpt-5-mini": { cacheRetention: "none" },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const overridden = registry.find("openai", "gpt-5-mini");
			const inherited = registry.find("openai", "gpt-5");

			expect(overridden?.cacheRetention).toBe("none");
			expect(inherited?.cacheRetention).toBe("long");
		});

		test("inline custom model cacheRetention wins over provider cacheRetention", () => {
			writeRawModelsJson({
				custom: {
					baseUrl: "https://custom.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					cacheRetention: "long",
					models: [
						{
							id: "fast",
							cacheRetention: "short",
						},
						{ id: "defaulted" },
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.find("custom", "fast")?.cacheRetention).toBe("short");
			expect(registry.find("custom", "defaulted")?.cacheRetention).toBe("long");
		});
	});

	describe("canonical equivalence", () => {
		test("groups dotted provider variants under the bundled canonical id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("claude-sonnet-4-5");

			expect(variants.some(variant => variant.selector === "anthropic/claude-sonnet-4-5")).toBe(true);
			expect(variants.some(variant => variant.selector === "demo/anthropic/claude-sonnet-4.5")).toBe(true);
		});

		test("collapses wrapped, dated, and tuned anthropic variants under the base canonical id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "anthropic/claude-opus-4.5" },
					{ id: "claude-opus-4-5-20251101" },
					{ id: "claude-4.5-opus-high-thinking" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("claude-opus-4-5");

			expect(variants.some(variant => variant.selector === "demo/anthropic/claude-opus-4.5")).toBe(true);
			expect(variants.some(variant => variant.selector === "demo/claude-opus-4-5-20251101")).toBe(true);
			expect(variants.some(variant => variant.selector === "demo/claude-4.5-opus-high-thinking")).toBe(true);
		});

		test("collapses gitlab duo chat wrapper ids into the upstream canonical id", () => {
			writeRawModelsJson({
				"gitlab-duo": providerConfig("https://demo.example.com/v1", [{ id: "duo-chat-opus-4-6" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("claude-opus-4-6");

			expect(variants.some(variant => variant.selector === "gitlab-duo/duo-chat-opus-4-6")).toBe(true);
		});

		test("collapses synthetic and vendor-prefixed glm wrappers into the upstream canonical id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "hf:zai-org/GLM-4.7" }, { id: "zai-glm-4.7" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("glm-4.7");

			expect(variants.some(variant => variant.selector === "demo/hf:zai-org/GLM-4.7")).toBe(true);
			expect(variants.some(variant => variant.selector === "demo/zai-glm-4.7")).toBe(true);
		});

		test("collapses compact and reordered claude aliases into the upstream canonical id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "claude-opus-45" },
					{ id: "claude-4.5-sonnet" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const opusVariants = registry.getCanonicalVariants("claude-opus-4-5");
			const sonnetVariants = registry.getCanonicalVariants("claude-sonnet-4-5");

			expect(opusVariants.some(variant => variant.selector === "demo/claude-opus-45")).toBe(true);
			expect(sonnetVariants.some(variant => variant.selector === "demo/claude-4.5-sonnet")).toBe(true);
		});

		test("collapses nitro-suffixed OpenRouter variants under the upstream canonical id", () => {
			writeRawModelsJson({
				openrouter: providerConfig("https://openrouter.ai/api/v1", [{ id: "z-ai/glm-4.7-20251222:nitro" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("glm-4.7");

			expect(variants.some(variant => variant.selector === "openrouter/z-ai/glm-4.7-20251222:nitro")).toBe(true);
		});

		test("uses bundled metadata for Ollama cloud aliases in custom local-proxy configs", () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "deepseek-v4-pro:cloud",
							name: "DeepSeek V4 Pro (Ollama Cloud)",
							reasoning: true,
							input: ["text"],
							contextWindow: 1_048_576,
							maxTokens: 65_536,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("ollama", "deepseek-v4-pro:cloud");
			const variants = registry.getCanonicalVariants("deepseek-v4-pro");

			expect(model?.cost.cacheRead).toBeGreaterThan(0);
			expect(model?.thinking?.maxLevel).toBe(Effort.XHigh);
			expect(variants.some(variant => variant.selector === "ollama/deepseek-v4-pro:cloud")).toBe(true);
		});

		test("collapses anthropic latest aliases into the best upstream claude family id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "anthropic/claude-opus-latest" },
					{ id: "anthropic/claude-haiku-latest" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const opusVariants = registry.getCanonicalVariants("claude-opus-5-6");
			const previousOpusVariants = registry.getCanonicalVariants("claude-opus-5-5");
			const haikuVariants = registry.getCanonicalVariants("claude-haiku-5-5");
			const legacyHaikuVariants = registry.getCanonicalVariants("claude-haiku-4-5");

			expect(opusVariants.some(variant => variant.selector === "demo/anthropic/claude-opus-latest")).toBe(true);
			expect(previousOpusVariants.some(variant => variant.selector === "demo/anthropic/claude-opus-latest")).toBe(
				false,
			);
			expect(haikuVariants.some(variant => variant.selector === "demo/anthropic/claude-haiku-latest")).toBe(true);
			expect(legacyHaikuVariants.some(variant => variant.selector === "demo/anthropic/claude-haiku-latest")).toBe(
				false,
			);
			expect(
				registry
					.getCanonicalVariants("claude-haiku-4-5-20251001-thinking")
					.some(variant => variant.selector === "demo/anthropic/claude-haiku-latest"),
			).toBe(false);
		});

		test("collapses wrapped gemini tool and tuning variants under the base preview id", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "google/gemini-3.1-pro-preview" },
					{ id: "google/gemini-3.1-pro-preview-customtools" },
					{ id: "google/gemini-3.1-pro-preview-high" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("gemini-3.1-pro-preview");

			expect(variants.some(variant => variant.selector === "demo/google/gemini-3.1-pro-preview")).toBe(true);
			expect(variants.some(variant => variant.selector === "demo/google/gemini-3.1-pro-preview-customtools")).toBe(
				true,
			);
			expect(variants.some(variant => variant.selector === "demo/google/gemini-3.1-pro-preview-high")).toBe(true);
		});

		test("collapses compact version aliases and hardware suffixes into clean canonical ids", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "hf:nvidia/Kimi-K2.5-NVFP4" },
					{ id: "kimi-k2-5" },
					{ id: "z-ai/glm4.7" },
					{ id: "z-ai/glm5" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const kimiVariants = registry.getCanonicalVariants("kimi-k2.5");
			const glm47Variants = registry.getCanonicalVariants("glm-4.7");
			const glm5Variants = registry.getCanonicalVariants("glm-5");

			expect(kimiVariants.some(variant => variant.selector === "demo/hf:nvidia/Kimi-K2.5-NVFP4")).toBe(true);
			expect(kimiVariants.some(variant => variant.selector === "demo/kimi-k2-5")).toBe(true);
			expect(glm47Variants.some(variant => variant.selector === "demo/z-ai/glm4.7")).toBe(true);
			expect(glm5Variants.some(variant => variant.selector === "demo/z-ai/glm5")).toBe(true);
		});

		test("prefers clean canonical ids over bundled wrapper ids when available", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "zai/glm-4.6v-flash" },
					{ id: "hf:deepseek-ai/DeepSeek-V3" },
					{ id: "google/gemini-pro-latest" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(
				registry
					.getCanonicalVariants("glm-4.6v-flash")
					.some(variant => variant.selector === "demo/zai/glm-4.6v-flash"),
			).toBe(true);
			expect(
				registry
					.getCanonicalVariants("deepseek-v3")
					.some(variant => variant.selector === "demo/hf:deepseek-ai/DeepSeek-V3"),
			).toBe(true);
			expect(
				registry
					.getCanonicalVariants("gemini-pro")
					.some(variant => variant.selector === "demo/google/gemini-pro-latest"),
			).toBe(true);
		});

		test("applies explicit equivalence overrides from config", () => {
			writeRawModelsConfig({
				providers: {
					"proxy-anthropic": providerConfig("https://demo.example.com/v1", [{ id: "corp-sonnet" }]),
				},
				equivalence: {
					overrides: {
						"proxy-anthropic/corp-sonnet": "claude-sonnet-4-5",
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variants = registry.getCanonicalVariants("claude-sonnet-4-5");

			expect(variants.some(variant => variant.selector === "proxy-anthropic/corp-sonnet")).toBe(true);
		});

		test("provider-level pi-native transport reaches custom models", () => {
			writeRawModelsConfig({
				providers: {
					gateway: {
						...providerConfig("http://127.0.0.1:4000", [{ id: "upstream/custom-model" }], "openai-completions"),
						transport: "pi-native",
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("gateway", "upstream/custom-model");

			expect(model?.transport).toBe("pi-native");
		});

		test("exclusions keep variants out of canonical grouping", () => {
			writeRawModelsConfig({
				providers: {
					demo: providerConfig("https://demo.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				},
				equivalence: {
					exclude: ["demo/anthropic/claude-sonnet-4.5"],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const grouped = registry.getCanonicalVariants("claude-sonnet-4-5");
			const fallback = registry.getCanonicalVariants("anthropic/claude-sonnet-4.5");

			expect(grouped.some(variant => variant.selector === "demo/anthropic/claude-sonnet-4.5")).toBe(false);
			expect(fallback.some(variant => variant.selector === "demo/anthropic/claude-sonnet-4.5")).toBe(true);
		});

		test("resolves canonical models using configured provider order", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["demo", "anthropic"]);
			// Both variants are vision-capable, so provider order is the deciding factor.
			writeRawModelsJson({
				demo: {
					baseUrl: "https://demo.example.com/v1",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					models: [
						{
							id: "anthropic/claude-sonnet-4.5",
							name: "anthropic/claude-sonnet-4.5",
							reasoning: false,
							input: ["text", "image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 100000,
							maxTokens: 8000,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const resolved = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates: registry.getAll(),
			});

			expect(resolved?.provider).toBe("demo");
			expect(resolved?.id).toBe("anthropic/claude-sonnet-4.5");
		});
		/** Hermetic candidate set for fixture providers only (excludes ambient host providers). */
		function fixtureCandidates(
			registry: ModelRegistry,
			providers: readonly string[] = ["alpha", "beta"],
			modelId = "anthropic/claude-sonnet-4.5",
		) {
			return providers
				.map(provider => registry.find(provider, modelId))
				.filter((model): model is NonNullable<typeof model> => model !== undefined);
		}

		test("keeps available canonical variants sticky across refreshes and releases unavailable variants", async () => {
			const alpha = providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			const beta = providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			writeRawModelsJson({ alpha, beta });
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const candidates = () => fixtureCandidates(registry);
			const initial = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: true,
				candidates: candidates(),
				sessionId: "session-a",
			});
			expect(initial).toBeDefined();
			expect(["alpha", "beta"]).toContain(initial!.provider);

			await Bun.sleep(10);
			writeRawModelsJson({ beta, alpha });
			await registry.refresh("offline");
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: candidates(),
					sessionId: "session-a",
				}),
			).toMatchObject({ provider: initial!.provider, id: initial!.id });

			const { apiKey: _apiKey, ...unavailableInitialProvider } = initial!.provider === "alpha" ? alpha : beta;
			await Bun.sleep(10);
			writeRawModelsJson(
				initial!.provider === "alpha"
					? { beta, alpha: unavailableInitialProvider }
					: { beta: unavailableInitialProvider, alpha },
			);
			await registry.refresh("offline");
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: candidates(),
					sessionId: "session-a",
				})?.provider,
			).not.toBe(initial!.provider);
		});

		test("bounds session canonical variants to 64 entries", () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				beta: providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const candidates = () => fixtureCandidates(registry);
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;
			// Seed a non-catalog winner so eviction observably releases the session.
			expect(registry.seedCanonicalVariant("session-0", betaModel)).toBe(true);
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: candidates(),
					sessionId: "session-0",
				}),
			).toBe(betaModel);
			for (let index = 1; index < 65; index += 1) {
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: candidates(),
					sessionId: `session-${index}`,
				});
			}
			// The 64-entry cap evicted session-0; it re-resolves to the catalog winner
			// even when the caller reorders candidates.
			const reversedCandidates = [...candidates()].reverse();
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: reversedCandidates,
					sessionId: "session-0",
				}),
			).toBe(alphaModel);
		});

		test("prefers configured provider order before vision capability", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["demo", "anthropic"]);
			// Explicit provider order is the first automatic-resolution axis, so the
			// listed text-only provider wins before the later vision capability axis.
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const resolved = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates: registry.getAll(),
			});

			expect(resolved?.input.includes("image")).toBe(false);
			expect(resolved?.provider).toBe("demo");
		});
		test("ranks bare aliases and canonical ids identically across provider order conflicts", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["beta", "alpha"]);
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "claude-sonnet-4.5" }]),
				beta: providerConfig("https://beta.example.com/v1", [{ id: "claude-sonnet-4.5" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const candidates = [registry.find("alpha", "claude-sonnet-4.5")!, registry.find("beta", "claude-sonnet-4.5")!];
			const variants = registry.getCanonicalVariants("claude-sonnet-4-5", { candidates });
			const canonical = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates,
			});
			const bare = resolveModelFromString("claude-sonnet-4.5", candidates, undefined, registry);

			// Vision, canonical exactness, source, and input plus cache-read cost all tie.
			// Provider rank must win even though alpha appears first in catalog order.
			expect(variants).toHaveLength(2);
			expect(variants.every(variant => variant.model.id !== "claude-sonnet-4-5")).toBe(true);
			expect(new Set(variants.map(variant => variant.source)).size).toBe(1);
			expect(variants.map(variant => variant.model.cost.input + variant.model.cost.cacheRead)).toEqual([0, 0]);
			expect(canonical).toMatchObject({ provider: "beta", id: "claude-sonnet-4.5" });
			expect(bare).toBe(canonical);
		});
		test("keeps an explicitly seeded canonical variant sticky for a session", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const demoVariant = registry
				.getCanonicalVariants("claude-sonnet-4-5")
				.find(entry => entry.model.provider === "demo");

			expect(demoVariant).toBeDefined();
			expect(registry.seedCanonicalVariant("session", demoVariant!.model)).toBe(true);
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: false,
					candidates: registry.getAll(),
					sessionId: "session",
				}),
			).toBe(demoVariant!.model);
		});
		test("caches available models until disabled providers change", async () => {
			await Settings.init({ inMemory: true });
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const initial = registry.getAvailable();
			expect(registry.getAvailable()).toBe(initial);

			settings.setDisabledProviders(["anthropic"]);
			expect(registry.getAvailable()).not.toBe(initial);
		});

		test("replaces the bundled LiteLLM catalog with the gateway's reported models after discovery", async () => {
			const liveIds = ["openai/gpt-5.4", "proxy-only-model"];
			const bundledIds = getBundledModels("litellm").map(model => model.id);
			expect(bundledIds).toContain("openai/gpt-5.4");
			expect(bundledIds).toContain("abacusai/Dracarys-72B-Instruct");
			writeRawModelsJson({
				litellm: {
					baseUrl: "http://localhost:4000/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
				},
			});

			using _hook = mockOpenAiCompatibleModels("http://localhost:4000/v1/models", liveIds);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated());
			try {
				await registry.refreshProvider("litellm", "online");

				const availableIds = registry
					.getAvailable()
					.filter(model => model.provider === "litellm")
					.map(model => model.id)
					.sort();
				expect(availableIds).toEqual([...new Set(liveIds)].sort());
			} finally {
				await registry.dispose();
			}
		});

		test("keeps only the gateway-reported LiteLLM catalog after reloading its authoritative cache", async () => {
			const liveIds = ["gateway-a", "gateway-b"];
			writeRawModelsJson({
				litellm: {
					baseUrl: "http://localhost:4000/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
				},
			});
			using _hook = mockOpenAiCompatibleModels("http://localhost:4000/v1/models", liveIds);
			const first = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated());
			try {
				await first.refreshProvider("litellm", "online");
			} finally {
				await first.dispose();
			}

			const reloaded = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				const availableIds = reloaded
					.getAvailable()
					.filter(model => model.provider === "litellm")
					.map(model => model.id)
					.sort();
				expect(availableIds).toEqual(liveIds);
			} finally {
				await reloaded.dispose();
			}
		});

		test("falls back to the bundled LiteLLM catalog when discovery is unavailable", async () => {
			const bundledIds = getBundledModels("litellm").map(model => model.id);
			writeRawModelsJson({
				litellm: {
					baseUrl: "http://localhost:4000/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
				},
			});
			using _hook = hookFetch(input => {
				const requestUrl = String(input);
				if (requestUrl === "http://localhost:4000/v1/models") {
					return new Response("proxy unavailable", { status: 503 });
				}
				throw new Error(`Unexpected URL: ${requestUrl}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated());
			try {
				await registry.refreshProvider("litellm", "online");

				const availableIds = registry
					.getAvailable()
					.filter(model => model.provider === "litellm")
					.map(model => model.id)
					.sort();
				expect(availableIds).toEqual([...bundledIds].sort());
			} finally {
				await registry.dispose();
			}
		});

		test("invalidates available models when a runtime API-key override is set", async () => {
			await Settings.init({ inMemory: true });
			const previous = process.env.XAI_API_KEY;
			delete process.env.XAI_API_KEY;
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const initial = registry.getAvailable();
				expect(initial.some(model => model.provider === "xai")).toBe(false);
				authStorage.setRuntimeApiKey("xai", "runtime-test-key");
				expect(registry.getAvailable()).not.toBe(initial);
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);
			} finally {
				if (previous === undefined) delete process.env.XAI_API_KEY;
				else process.env.XAI_API_KEY = previous;
			}
		});
		test("keeps normal availability while excluding a failed stored command key from Q29", async () => {
			const restoreXaiKey = unsetEnvForTest("XAI_API_KEY");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async () => undefined,
				});
				await authStorage.set("xai", [{ type: "api_key", key: "!missing-xai-key" }]);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const initial = registry.getAvailable();
				expect(initial.some(model => model.provider === "xai")).toBe(true);
				expect(registry.getActiveProviders().some(provider => provider.provider === "xai")).toBe(false);

				await expect(authStorage.peekApiKey("xai")).resolves.toBeUndefined();

				const available = registry.getAvailable();
				expect(available).not.toBe(initial);
				expect(available.some(model => model.provider === "xai")).toBe(true);
				expect(registry.getActiveProviders().some(provider => provider.provider === "xai")).toBe(false);
			} finally {
				restoreXaiKey();
			}
		});
		test("recovers a failed stored command key through ordinary provider key lookup", async () => {
			const restoreXaiKey = unsetEnvForTest("XAI_API_KEY");
			let resolvedKey: string | undefined;
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async config => (config === "!recovering-xai-key" ? resolvedKey : undefined),
				});
				await authStorage.set("xai", [{ type: "api_key", key: "!recovering-xai-key" }]);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await expect(authStorage.peekApiKey("xai")).resolves.toBeUndefined();
				expect(registry.getActiveProviders().some(provider => provider.provider === "xai")).toBe(false);

				resolvedKey = "recovered-xai-key";
				await expect(registry.getApiKeyForProvider("xai")).resolves.toBe("recovered-xai-key");
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "xai",
					connectionKind: "credential",
				});
			} finally {
				restoreXaiKey();
			}
		});
		test("keeps normal availability after every stored command key resolves undefined", async () => {
			const restoreXaiKey = unsetEnvForTest("XAI_API_KEY");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async () => undefined,
				});
				await authStorage.set("xai", [
					{ type: "api_key", key: "!missing-xai-key-a" },
					{ type: "api_key", key: "!missing-xai-key-b" },
				]);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const initial = registry.getAvailable();
				expect(initial.some(model => model.provider === "xai")).toBe(true);

				await expect(authStorage.peekApiKey("xai")).resolves.toBeUndefined();
				const afterFirst = registry.getAvailable();
				expect(afterFirst.some(model => model.provider === "xai")).toBe(true);

				await expect(authStorage.peekApiKey("xai")).resolves.toBeUndefined();
				const available = registry.getAvailable();
				expect(available).toBe(afterFirst);
				expect(available.some(model => model.provider === "xai")).toBe(true);
				expect(registry.getActiveProviders().some(provider => provider.provider === "xai")).toBe(false);
			} finally {
				restoreXaiKey();
			}
		});
		test("preserves mixed-credential and selector auth precedence after stored API-key resolution", async () => {
			const restoreXaiKey = unsetEnvForTest("XAI_API_KEY");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async () => undefined,
				});
				await authStorage.set("xai", [
					{ type: "api_key", key: "!missing-xai-key" },
					{
						type: "oauth",
						access: "selected-access",
						refresh: "selected-refresh",
						expires: Date.now() + 60_000,
						email: "selected@example.com",
					},
				]);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);
				await expect(authStorage.peekApiKey("xai")).resolves.toBe("selected-access");
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);
				expect(registry.getActiveProviders().some(provider => provider.provider === "xai")).toBe(true);

				authStorage.setRuntimeCredentialSelector("xai", {
					kind: "email",
					value: "selected@example.com",
				});
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);

				authStorage.removeRuntimeCredentialSelector("xai");
				authStorage.setRuntimeApiKey("xai", "runtime-test-key");
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);
			} finally {
				restoreXaiKey();
			}
		});
		test("rejects a dangling credential selector even when a runtime API-key override exists", async () => {
			const previous = process.env.XAI_API_KEY;
			delete process.env.XAI_API_KEY;
			try {
				await authStorage.set("xai", [
					{
						type: "oauth",
						access: "selected-access",
						refresh: "selected-refresh",
						expires: Date.now() + 60_000,
						email: "selected@example.com",
					},
				]);
				authStorage.setRuntimeCredentialSelector("xai", {
					kind: "email",
					value: "selected@example.com",
				});
				await authStorage.set("xai", []);
				authStorage.setRuntimeApiKey("xai", "runtime-test-key");

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(false);
			} finally {
				if (previous === undefined) delete process.env.XAI_API_KEY;
				else process.env.XAI_API_KEY = previous;
			}
		});

		test("refreshes available models when an API-key environment variable changes", async () => {
			await Settings.init({ inMemory: true });
			const previous = process.env.XAI_API_KEY;
			delete process.env.XAI_API_KEY;
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const initial = registry.getAvailable();
				expect(initial.some(model => model.provider === "xai")).toBe(false);
				process.env.XAI_API_KEY = "environment-test-key";
				expect(registry.getAvailable()).not.toBe(initial);
				expect(registry.getAvailable().some(model => model.provider === "xai")).toBe(true);
			} finally {
				if (previous === undefined) delete process.env.XAI_API_KEY;
				else process.env.XAI_API_KEY = previous;
			}
		});
		test("refresh reloads custom apiKeyEnv presence changes without a models file change", async () => {
			const keyEnv = `GJC_TEST_REFRESH_PROVIDER_KEY_${Snowflake.next()}`;
			const restoreKey = unsetEnvForTest(keyEnv);
			try {
				writeRawModelsJson({
					"env-provider": {
						baseUrl: "https://env-provider.example/v1",
						api: "openai-responses",
						apiKeyEnv: keyEnv,
						models: [{ id: "env-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.getAvailable().some(model => model.provider === "env-provider")).toBe(false);

				Bun.env[keyEnv] = "refresh-env-key";
				await registry.refresh("offline");
				expect(registry.getAvailable().some(model => model.provider === "env-provider")).toBe(true);
				await expect(registry.getApiKeyForProvider("env-provider")).resolves.toBe("refresh-env-key");

				delete Bun.env[keyEnv];
				await registry.refresh("offline");
				expect(registry.getAvailable().some(model => model.provider === "env-provider")).toBe(false);
				await expect(registry.getApiKeyForProvider("env-provider")).resolves.toBeUndefined();
			} finally {
				restoreKey();
			}
		});
		test("passive auth sees apiKeyEnv appear and disappear before listing models", () => {
			const keyEnv = `GJC_TEST_PASSIVE_PROVIDER_KEY_${Snowflake.next()}`;
			const restoreKey = unsetEnvForTest(keyEnv);
			try {
				writeRawModelsJson({
					"env-provider": {
						baseUrl: "https://env-provider.example/v1",
						api: "openai-responses",
						apiKeyEnv: keyEnv,
						models: [{ id: "env-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.hasUsableAuthForProvider("env-provider")).toBe(false);
				const destination = { baseUrl: "https://env-provider.example/v1" };
				Bun.env[keyEnv] = "passive-env-key";
				expect(registry.hasUsableAuthForProvider("env-provider", undefined, destination)).toBe(true);
				expect(authStorage.hasUsableAuth("env-provider")).toBe(false);
				expect(registry.hasUsableAuthForProvider("env-provider")).toBe(true);
				expect(registry.getAvailable().some(model => model.provider === "env-provider")).toBe(true);
				delete Bun.env[keyEnv];
				expect(registry.hasUsableAuthForProvider("env-provider", undefined, destination)).toBe(false);
				expect(authStorage.hasUsableAuth("env-provider")).toBe(true);
				expect(registry.hasUsableAuthForProvider("env-provider")).toBe(false);
			} finally {
				restoreKey();
			}
		});
		test("passive availability keeps a models.yml literal apiKey after a runtime env overlay is unset", async () => {
			const provider = `literal-overlay-${Snowflake.next()}`;
			const keyEnv = `GJC_TEST_LITERAL_OVERLAY_KEY_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, "runtime-overlay-key");
			const destination = { baseUrl: "https://literal-overlay.example/v1" };
			try {
				writeRawModelsJson({
					[provider]: {
						baseUrl: destination.baseUrl,
						api: "openai-responses",
						apiKey: "literal-overlay-key",
						models: [{ id: "literal-overlay-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const owner = registry.getAuthStorageOwner();
				registry.registerProvider(provider, {
					baseUrl: destination.baseUrl,
					api: "openai-responses",
					apiKey: keyEnv,
				});
				expect(registry.hasUsableAuthForProvider(provider, undefined, destination)).toBe(true);

				delete Bun.env[keyEnv];
				const configurationGeneration = authStorage.getProviderConfigurationGeneration(provider, owner);
				expect(registry.hasUsableAuthForProvider(provider, undefined, destination)).toBe(true);
				expect(authStorage.getProviderConfigurationGeneration(provider, owner)).toBe(configurationGeneration);

				// The passive catalog read keeps the same live decision without installing or removing overrides.
				expect(registry.getAvailable(undefined, { passive: true }).some(model => model.provider === provider)).toBe(
					true,
				);
				expect(authStorage.getProviderConfigurationGeneration(provider, owner)).toBe(configurationGeneration);
				await expect(registry.getApiKeyForProvider(provider)).resolves.toBe("literal-overlay-key");
			} finally {
				restoreKey();
			}
		});
		test("passive availability keeps an in-flight discovery when a runtime env key disappears", async () => {
			const runtimeProvider = `runtime-passive-${Snowflake.next()}`;
			const discoveryProvider = `passive-discovery-race-${Snowflake.next()}`;
			const keyEnv = `GJC_TEST_PASSIVE_DISCOVERY_RACE_KEY_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, "runtime-passive-key");
			const destination = { baseUrl: "https://runtime-passive.example/v1" };
			const requestStarted = Promise.withResolvers<void>();
			const response = Promise.withResolvers<Response>();
			using _hook = hookFetch(() => {
				requestStarted.resolve();
				return response.promise;
			});
			try {
				writeRawModelsJson({
					[discoveryProvider]: {
						baseUrl: "https://passive-discovery-race.example/v1",
						api: "openai-responses",
						apiKey: "discovery-race-key",
						discovery: { type: "openai-models-list" },
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				registry.registerProvider(runtimeProvider, {
					baseUrl: destination.baseUrl,
					api: "openai-completions",
					apiKey: keyEnv,
					models: [
						{
							id: "runtime-passive-model",
							name: "Runtime Passive Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 100_000,
							maxTokens: 8_000,
						},
					],
				});
				const refresh = registry.refreshProvider(discoveryProvider, "online");
				await requestStarted.promise;
				expect(
					registry.getAvailable(undefined, { passive: true }).some(model => model.provider === runtimeProvider),
				).toBe(true);

				delete Bun.env[keyEnv];
				expect(registry.hasUsableAuthForProvider(runtimeProvider, undefined, destination)).toBe(false);
				expect(
					registry.getAvailable(undefined, { passive: true }).some(model => model.provider === runtimeProvider),
				).toBe(false);

				response.resolve(
					new Response(JSON.stringify({ data: [{ id: "race-discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
				await refresh;
				expect(registry.find(discoveryProvider, "race-discovered-model")).toBeDefined();
			} finally {
				response.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
				restoreKey();
			}
		});
		test("resolves a rotated custom apiKeyEnv on the next credential request", async () => {
			const keyEnv = `GJC_TEST_ROTATING_PROVIDER_KEY_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, "initial-env-key");
			try {
				writeRawModelsJson({
					"rotating-provider": {
						baseUrl: "https://rotating-provider.example/v1",
						api: "openai-responses",
						apiKeyEnv: keyEnv,
						models: [{ id: "rotating-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await expect(registry.getApiKeyForProvider("rotating-provider")).resolves.toBe("initial-env-key");
				Bun.env[keyEnv] = "rotated-env-key";
				await expect(registry.getApiKeyForProvider("rotating-provider")).resolves.toBe("rotated-env-key");
				delete Bun.env[keyEnv];
				await expect(registry.getApiKeyForProvider("rotating-provider")).resolves.toBeUndefined();
			} finally {
				restoreKey();
			}
		});
		test("refreshes openaiCompat apiKeyEnv and preserves a literal apiKey", async () => {
			const compatKeyEnv = `GJC_TEST_ROTATING_COMPAT_KEY_${Snowflake.next()}`;
			const literalKeyEnv = `GJC_TEST_LITERAL_API_KEY_ENV_${Snowflake.next()}`;
			const restoreCompatKey = setEnvForTest(compatKeyEnv, "compat-initial-key");
			const restoreLiteralKey = setEnvForTest(literalKeyEnv, "env-shadow-key");
			try {
				writeRawModelsJson({
					"compat-rotating-provider": {
						baseUrl: "https://compat-rotating-provider.example/v1",
						api: "openai-responses",
						openaiCompat: {
							baseUrl: "https://compat-rotating-provider.example/v1",
							apiKeyEnv: compatKeyEnv,
						},
					},
					"literal-provider": {
						baseUrl: "https://literal-provider.example/v1",
						api: "openai-responses",
						apiKey: "literal-config-key",
						apiKeyEnv: literalKeyEnv,
						models: [{ id: "literal-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await expect(registry.getApiKeyForProvider("compat-rotating-provider")).resolves.toBe("compat-initial-key");
				Bun.env[compatKeyEnv] = "compat-rotated-key";
				await expect(registry.getApiKeyForProvider("compat-rotating-provider")).resolves.toBe("compat-rotated-key");
				delete Bun.env[compatKeyEnv];
				await expect(registry.getApiKeyForProvider("compat-rotating-provider")).resolves.toBeUndefined();

				await expect(registry.getApiKeyForProvider("literal-provider")).resolves.toBe("literal-config-key");
				delete Bun.env[literalKeyEnv];
				await expect(registry.getApiKeyForProvider("literal-provider")).resolves.toBe("literal-config-key");
			} finally {
				restoreCompatKey();
				restoreLiteralKey();
			}
		});
		test("refresh reloads custom apiKey environment-name values without a models file change", async () => {
			const keyEnv = `GJC_TEST_REFRESH_PROVIDER_API_KEY_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, "initial-env-key");
			try {
				writeRawModelsJson({
					"api-key-provider": {
						baseUrl: "https://api-key-provider.example/v1",
						api: "openai-responses",
						apiKey: keyEnv,
						models: [{ id: "api-key-model" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await expect(registry.getApiKeyForProvider("api-key-provider")).resolves.toBe("initial-env-key");
				Bun.env[keyEnv] = "rotated-env-key";
				await registry.refresh("offline");
				await expect(registry.getApiKeyForProvider("api-key-provider")).resolves.toBe("rotated-env-key");
			} finally {
				restoreKey();
			}
		});

		test("keeps a session canonical variant while it remains available", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const initial = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates: registry.getAll(),
				sessionId: "sticky-session",
			});
			const resolved = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates: registry.getAll().slice().reverse(),
				sessionId: "sticky-session",
			});
			expect(resolved).toBe(initial);
		});
		test("getCanonicalModelSelections matches per-record resolution across the whole catalog", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const candidates = registry.getAll();
			const selections = registry.getCanonicalModelSelections({ availableOnly: false, candidates });
			const records = registry.getCanonicalModels({ availableOnly: false, candidates });

			expect(selections.length).toBe(records.length);
			expect(selections.length).toBeGreaterThan(0);
			for (let index = 0; index < records.length; index += 1) {
				const record = records[index]!;
				const selection = selections[index]!;
				expect(selection.record.id).toBe(record.id);
				expect(selection.record.name).toBe(record.name);
				expect(selection.record.variants).toEqual(record.variants);
				const resolved = registry.resolveCanonicalModel(record.id, { availableOnly: false, candidates });
				expect(selection.model).toBe(resolved);
			}
		}, 15_000);
		// Sticky state mutates per call, so each scenario runs batch and per-record
		// passes in the same order on independent registries. Split into one test
		// per scenario: a single combined test exceeded the default 5s test
		// timeout on slower CI runners.
		function assertBatchMatchesPerRecord(scenario: { availableOnly: boolean; sessionId: string | undefined }): void {
			if (scenario.availableOnly) {
				// Deterministic availability: without seeded credentials this
				// scenario is vacuous locally (0 records) and environment-dependent
				// in CI (ambient credentials enable arbitrary bundled providers).
				authStorage.setRuntimeApiKey("anthropic", "equivalence-key");
				authStorage.setRuntimeApiKey("openai", "equivalence-key");
			}
			const batchRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			const perRecordRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			// Candidate subset: even-index models drop roughly half the catalog,
			// exercising per-variant candidate-key filtering on both paths.
			const candidates = batchRegistry.getAll().filter((_, index) => index % 2 === 0);
			const options = {
				availableOnly: scenario.availableOnly,
				candidates,
				sessionId: scenario.sessionId,
			};
			const selections = batchRegistry.getCanonicalModelSelections(options);
			const records = perRecordRegistry.getCanonicalModels(options);

			expect(selections.length).toBe(records.length);
			expect(selections.length).toBeGreaterThan(0);
			for (let index = 0; index < records.length; index += 1) {
				const resolved = perRecordRegistry.resolveCanonicalModel(records[index]!.id, options);
				// Cross-registry comparison: assert the winning model (provider/id),
				// not object identity — policy-applied models are distinct
				// instances per registry even when structurally identical.
				expect(selections[index]!.model?.provider).toBe(resolved?.provider);
				expect(selections[index]!.model?.id).toBe(resolved?.id);
			}
			if (scenario.sessionId !== undefined) {
				expect(batchRegistry.getSessionCanonicalVariant("batch-parity-session")).toBe(
					perRecordRegistry.getSessionCanonicalVariant("batch-parity-session"),
				);
			}
		}
		test("getCanonicalModelSelections matches per-record resolution with full availability", () => {
			assertBatchMatchesPerRecord({ availableOnly: false, sessionId: undefined });
		});
		test("getCanonicalModelSelections matches per-record resolution with availability filtering", () => {
			assertBatchMatchesPerRecord({ availableOnly: true, sessionId: undefined });
		});
		test("getCanonicalModelSelections matches per-record resolution with a whitespace session id", () => {
			assertBatchMatchesPerRecord({ availableOnly: false, sessionId: "  batch-parity-session  " });
		});
		test("getCanonicalModelSelections matches per-record resolution with availability and session id", () => {
			assertBatchMatchesPerRecord({ availableOnly: true, sessionId: "  batch-parity-session  " });
		});
		test("normalizes sticky session IDs when recording canonical variants", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const resolved = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: false,
				candidates: registry.getAll(),
				sessionId: "  sticky-session  ",
			});

			expect(resolved).toBeDefined();
			expect(registry.getSessionCanonicalVariant("sticky-session")).toBe(`${resolved!.provider}/${resolved!.id}`);
			expect(registry.clearCanonicalVariant("sticky-session")).toBe(true);
		});
		test("restores case-variant sticky selectors using canonical catalog spelling", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const variant = registry.getCanonicalVariants("claude-sonnet-4-5")[0]!;

			expect(registry.restoreSessionCanonicalVariant("sticky-session", variant.selector.toUpperCase())).toBe(true);
			expect(registry.getSessionCanonicalVariant("sticky-session")).toBe(variant.selector);
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: false,
					candidates: registry.getAll(),
					sessionId: "sticky-session",
				}),
			).toBe(variant.model);
		});
		test("seeds isolated child canonical scopes from a concrete parent model", async () => {
			const alpha = providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			const beta = providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			writeRawModelsJson({ alpha, beta });
			const parentRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			const parentModel = parentRegistry.find("alpha", "anthropic/claude-sonnet-4.5");
			expect(parentModel).toBeDefined();
			const parentActiveModelPattern = `${parentModel!.provider}/${parentModel!.id}`;

			// A fresh registry has no in-memory parent session stickiness, but its
			// persisted concrete active model still seeds the child scope.
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;
			const fixtureModels = () => fixtureCandidates(registry);
			const childA = "subagent:parent-session:child-a";
			const childB = "subagent:parent-session:child-b";
			const lookup: ChainResolutionRegistry = {
				// Pin availability to fixture providers so ambient host credentials
				// (e.g. OpenGateway) cannot change canonical resolution in this test.
				getAvailable: () => fixtureModels(),
				isSelectorCircuitOpen: registry.isSelectorCircuitOpen.bind(registry),
				resolveCanonicalModel: registry.resolveCanonicalModel.bind(registry),
				seedCanonicalVariant: registry.seedCanonicalVariant.bind(registry),
				getApiKey: async model => (model.provider === "alpha" ? "test-key" : undefined),
			};
			const resumed = await resolveModelOverrideWithAuthFallback(
				["claude-sonnet-4-5"],
				parentActiveModelPattern,
				lookup,
				undefined,
				"parent-session",
				undefined,
				childA,
			);
			expect(resumed.model).toBe(alphaModel);
			// The child-first canonical lookup must not populate the parent scope;
			// with no sticky parent entry, deterministic catalog order picks alpha.
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: [...fixtureModels()].reverse(),
					sessionId: "parent-session",
				}),
			).toBe(alphaModel);
			expect(registry.seedCanonicalVariant(childB, betaModel)).toBe(true);
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: fixtureModels(),
					sessionId: childB,
				}),
			).toBe(betaModel);
			// Repeated attempts for a child retain its own seeded variant.
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: [...fixtureModels()].reverse(),
					sessionId: childA,
				}),
			).toBe(alphaModel);

			const explicit = resolveModelOverride(["beta/anthropic/claude-sonnet-4.5"], registry, undefined, childA);
			expect(explicit.model).toBe(betaModel);
			const fallback = await resolveModelOverrideWithAuthFallback(
				["beta/anthropic/claude-sonnet-4.5"],
				parentActiveModelPattern,
				lookup,
				undefined,
				"parent-session",
				undefined,
				childA,
			);
			expect(fallback.model).toBeUndefined();
			expect(fallback.authFallbackUsed).toBe(false);
			expect(fallback.parentFallbackSelector).toBeUndefined();
			expect(fallback.requestedModel).toBe(betaModel);
			expect(fallback.skips).toEqual([{ selector: "beta/anthropic/claude-sonnet-4.5", reason: "unauthenticated" }]);
		});
	});

	/** Hermetic candidate set for fixture providers only (excludes ambient host providers). */
	function fixtureCandidates(registry: ModelRegistry, providers: readonly string[], modelId: string): Model<Api>[] {
		return providers
			.map(provider => registry.find(provider, modelId))
			.filter((model): model is NonNullable<typeof model> => model !== undefined);
	}

	describe("provider selection policy and alias resolution", () => {
		test("dedupes explicit provider order and assigns disjoint rank bands", () => {
			const policy = createProviderSelectionPolicy({
				explicitProviderOrder: ["Alpha", "alpha", " beta ", ""],
				effectiveAuth: new Map([
					["beta", "oauth"],
					["gamma", "oauth"],
					["delta", "key"],
					["epsilon", "keyless"],
				]),
				catalogProviders: ["alpha", "beta", "gamma", "delta", "epsilon"],
				catalogModels: [],
			});

			expect(policy.explicitProviders()).toEqual(["alpha", "beta"]);
			expect(policy.rank("alpha")).toBe(0);
			expect(policy.rank("beta")).toBe(1);
			// Omitted effective-OAuth providers share rank n.
			expect(policy.rank("gamma")).toBe(2);
			// Omitted non-OAuth/unknown/keyless providers share rank n+1.
			expect(policy.rank("delta")).toBe(3);
			expect(policy.rank("epsilon")).toBe(3);
			expect(policy.rank("unknown-provider")).toBe(3);
			expect(policy.isExplicit("ALPHA")).toBe(true);
			expect(policy.isExplicit("gamma")).toBe(false);
		});

		test("ordered providers follow explicit order then catalog order", () => {
			const policy = createProviderSelectionPolicy({
				explicitProviderOrder: ["beta"],
				effectiveAuth: new Map(),
				catalogProviders: ["alpha", "beta", "gamma"],
				catalogModels: [],
			});

			expect(policy.orderedProviders()).toEqual(["beta", "alpha", "gamma"]);
			expect(policy.providerCatalogIndex("alpha")).toBe(0);
			expect(policy.providerCatalogIndex("gamma")).toBe(2);
			expect(policy.providerCatalogIndex("zeta")).toBe(Number.MAX_SAFE_INTEGER);
		});

		test("automatic provider order keeps explicit priority ahead of OAuth bands", async () => {
			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "anthropic-policy-access",
					refresh: "anthropic-policy-refresh",
					expires: Date.now() + 60 * 60_000,
					email: "anthropic-policy@example.test",
				},
			]);
			authStorage.setRuntimeApiKey("amazon-bedrock", "bedrock-policy-key");
			const registrySettings = Settings.isolated();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, registrySettings, { automaticRefresh: false });
			try {
				const explicitOrder = registry.automaticProviderOrder();
				expect(explicitOrder.indexOf("anthropic")).toBeLessThan(explicitOrder.indexOf("amazon-bedrock"));

				registrySettings.set("modelProviderOrder", ["amazon-bedrock"]);
				const configuredOrder = registry.automaticProviderOrder();
				expect(configuredOrder.indexOf("amazon-bedrock")).toBeLessThan(configuredOrder.indexOf("anthropic"));
			} finally {
				await registry.dispose();
			}
		});

		test("builds stable catalog tie data from registry model order", () => {
			const makeCatalogModel = (provider: string, id: string): Model<Api> =>
				({
					id,
					name: id,
					api: "anthropic-messages",
					provider,
					baseUrl: `https://${provider}.example.com/v1`,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				}) as Model<Api>;

			const { catalogProviders, catalogModels } = buildProviderSelectionCatalog([
				makeCatalogModel("alpha", "m1"),
				makeCatalogModel("beta", "m2"),
				makeCatalogModel("alpha", "m3"),
			]);

			expect(catalogProviders).toEqual(["alpha", "beta"]);
			expect(catalogModels).toEqual(["alpha/m1", "beta/m2", "alpha/m3"]);
		});

		test("resolves final-slash-segment aliases through canonical records", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			// Pin candidates to the demo fixture plus the bundled anthropic exact-id
			// variant (hermetic pattern from #3207) so ambient host credentials (e.g.
			// GH_TOKEN/GITHUB_TOKEN enabling other bundled providers) cannot change
			// alias or canonical resolution in this test.
			const demoVariants = fixtureCandidates(registry, ["demo"], "anthropic/claude-sonnet-4.5");
			const candidates = [...demoVariants, ...fixtureCandidates(registry, ["anthropic"], "claude-sonnet-4-5")];
			const resolved = registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
				availableOnly: false,
				candidates,
			});

			expect(resolved?.provider).toBe("demo");
			expect(resolved?.id).toBe("anthropic/claude-sonnet-4.5");
			expect(registry.lookupAliasExists("claude-sonnet-4.5")).toBe(true);
			// A concrete model whose final segment equals the canonical id may also
			// expose that spelling as an alias; exact canonical lookup still wins first.
			expect(registry.lookupAliasExists("claude-sonnet-4-5")).toBe(true);
			expect(registry.lookupAliasExists("unknown-alias")).toBe(false);
			// Exact canonical resolution stays exact-first and alias-unaware.
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: false,
					candidates,
				}),
			).toMatchObject({ id: "claude-sonnet-4-5" });
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4.5", {
					availableOnly: false,
					candidates,
				}),
			).toBeUndefined();
		});

		test("resolves aliases at arbitrary slash depth", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [{ id: "org/team/project/deep-model" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.resolveModelByLookupAlias("deep-model", {
				availableOnly: false,
				candidates: registry.getAll(),
			});

			expect(model?.provider).toBe("demo");
			expect(model?.id).toBe("org/team/project/deep-model");
		});

		test("includes runtime custom providers in provider-agnostic alias selection", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["custom-open-model", "catalog-provider"]);
			writeRawModelsJson({
				"catalog-provider": providerConfig("https://catalog.example.com/v1", [{ id: "zai-org/GLM-5.2" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("custom-open-model", {
				baseUrl: "https://custom.example.com/v1",
				apiKey: "CUSTOM_OPEN_MODEL_KEY",
				api: "openai-completions",
				models: [
					{
						id: "hosted/glm-5.2",
						name: "Custom GLM-5.2",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			});
			authStorage.setRuntimeApiKey("custom-open-model", "custom-key");

			const resolved = registry.resolveModelByLookupAlias("glm-5.2", {
				availableOnly: true,
				candidates: registry.getAvailable(),
			});
			expect(resolved).toMatchObject({ provider: "custom-open-model", id: "hosted/glm-5.2" });
		});

		test("preserves full model and wire ids when resolving via alias", () => {
			writeRawModelsJson({
				demo: {
					baseUrl: "https://demo.example.com/v1",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					models: [
						{
							id: "anthropic/claude-sonnet-4.5",
							name: "Sonnet via demo",
							wireModelId: "wire-sonnet-4.5",
							reasoning: true,
							input: ["text", "image"],
							cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 16000,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			// Pin candidates to the demo fixture (hermetic pattern from #3207): the
			// fixture's inline wire id must survive alias resolution regardless of
			// ambient host credentials enabling other bundled providers.
			const resolved = registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
				availableOnly: false,
				candidates: fixtureCandidates(registry, ["demo"], "anthropic/claude-sonnet-4.5"),
			});

			expect(resolved?.provider).toBe("demo");
			expect(resolved?.id).toBe("anthropic/claude-sonnet-4.5");
			expect(resolved?.wireModelId).toBe("wire-sonnet-4.5");
			expect(resolved?.name).toBe("Sonnet via demo");
		});

		test("fails closed for known aliases with no eligible variants", async () => {
			writeRawModelsJson({
				demo: {
					baseUrl: "https://demo.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_AUTH_KEY",
					models: [{ id: "anthropic/claude-sonnet-4.5" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			// Pin candidates to the demo fixture (hermetic pattern from #3207): the
			// alias must fail closed because the only fixture variant is
			// credential-less, regardless of ambient host credentials enabling other
			// bundled providers' claude-sonnet-4.5 variants.
			const fixtureModel = registry.find("demo", "anthropic/claude-sonnet-4.5")!;
			expect(registry.lookupAliasExists("claude-sonnet-4.5")).toBe(true);
			// Canonical-id access stays alias-unaware.
			expect(registry.getCanonicalVariants("claude-sonnet-4.5")).toEqual([]);
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [fixtureModel],
				}),
			).toBeUndefined();
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: false,
					candidates: [fixtureModel],
				}),
			).toBeUndefined();
		});

		test("intersects alias variants with filtered supplied candidates", () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				beta: {
					baseUrl: "https://beta.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_BETA_KEY",
					models: [{ id: "anthropic/claude-sonnet-4.5" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;

			// Both candidates supplied, but beta is not available → alpha wins.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: false,
					candidates: [betaModel, alphaModel],
				}),
			).toBe(alphaModel);
			// Supplied candidates that only reference the unavailable variant fail closed.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: false,
					candidates: [betaModel],
				}),
			).toBeUndefined();
		});

		test("ranks explicit, omitted-OAuth, and omitted non-OAuth providers disjointly", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["alpha"]);
			writeRawModelsJson({
				gamma: providerConfig("https://gamma.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				beta: {
					baseUrl: "https://beta.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_BETA_KEY",
					models: [{ id: "anthropic/claude-sonnet-4.5" }],
				},
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});
			await authStorage.set("beta", [
				{
					type: "oauth",
					access: "beta-oauth-access",
					refresh: "beta-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "beta@example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const gammaModel = registry.find("gamma", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;

			expect(registry.getEffectiveProviderAuth("alpha")).toBe("key");
			expect(registry.getEffectiveProviderAuth("beta")).toBe("oauth");
			expect(registry.getEffectiveProviderAuth("gamma")).toBe("key");

			// Catalog order is gamma, beta, alpha — the explicit provider still wins.
			expect(
				registry.resolveCanonicalModel("claude-sonnet-4-5", {
					availableOnly: true,
					candidates: [gammaModel, betaModel, alphaModel],
				})?.provider,
			).toBe("alpha");
			// Omitted effective-OAuth (beta) beats omitted non-OAuth (gamma).
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [gammaModel, betaModel],
				})?.provider,
			).toBe("beta");
			// Explicit providers stay ahead of both omitted bands.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel, alphaModel],
				})?.provider,
			).toBe("alpha");

			vi.spyOn(authStorage, "getSessionCredentialType").mockReturnValue("oauth");
			expect(registry.getEffectiveProviderAuth("beta", "session-with-oauth")).toBe("oauth");
			authStorage.setRuntimeApiKey("beta", "runtime-beta-key");
			expect(registry.getEffectiveProviderAuth("beta", "session-with-oauth")).toBe("key");
			authStorage.removeRuntimeApiKey("beta");
			authStorage.setConfigApiKey("beta", "config-beta-key");
			expect(registry.getEffectiveProviderAuth("beta", "session-with-oauth")).toBe("key");
		});

		test("ranks colliding alias targets by provider order, not catalog first-wins", async () => {
			await Settings.init({ inMemory: true });
			settings.set("modelProviderOrder", ["beta", "alpha"]);
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "org/conflict-model" }]),
				beta: providerConfig("https://beta.example.com/v1", [{ id: "team/conflict-model" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "org/conflict-model")!;
			const betaModel = registry.find("beta", "team/conflict-model")!;

			expect(registry.lookupAliasExists("conflict-model")).toBe(true);
			// Catalog order is alpha-first, but the explicit provider order wins.
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
				}),
			).toBe(betaModel);
		});

		test("ranks colliding alias targets by OAuth provenance over non-OAuth", async () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "org/conflict-model" }]),
				beta: {
					baseUrl: "https://beta.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_BETA_KEY",
					models: [{ id: "team/conflict-model" }],
				},
			});
			await authStorage.set("beta", [
				{
					type: "oauth",
					access: "beta-oauth-access",
					refresh: "beta-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "beta@example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "org/conflict-model")!;
			const betaModel = registry.find("beta", "team/conflict-model")!;

			expect(registry.getEffectiveProviderAuth("alpha")).toBe("key");
			expect(registry.getEffectiveProviderAuth("beta")).toBe("oauth");
			// Catalog order is alpha-first; the omitted-OAuth band still outranks
			// the omitted non-OAuth band for the colliding alias.
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
				}),
			).toBe(betaModel);
		});

		test("session-selected OAuth and API-key provenance change a mixed provider's alias rank", async () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "org/conflict-model" }]),
				beta: {
					baseUrl: "https://beta.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_BETA_KEY",
					models: [{ id: "team/conflict-model" }],
				},
			});
			await authStorage.set("beta", [
				{ type: "api_key", key: "stored-beta-key", origin: "https://beta.example.com" },
				{
					type: "oauth",
					access: "beta-oauth-access",
					refresh: "beta-oauth-refresh",
					expires: Date.now() + 120_000,
					email: "beta@example.com",
					origin: "https://beta.example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "org/conflict-model")!;
			const betaModel = registry.find("beta", "team/conflict-model")!;

			// Surface-derived: beta has a stored manual key alongside OAuth, so
			// the API-key surface wins — beta's omitted non-OAuth band collides
			// with alpha's and catalog order (alpha first) decides.
			expect(registry.getEffectiveProviderAuth("beta")).toBe("key");
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
				}),
			).toBe(alphaModel);

			// A session that explicitly selected beta's OAuth credential moves
			// beta into the OAuth band ahead of alpha.
			await registry.getApiKey(betaModel, "oauth-session", {
				credentialSelector: { kind: "email", value: "beta@example.com" },
			});
			expect(authStorage.getSessionCredentialType("beta", "oauth-session")).toBe("oauth");
			expect(registry.getEffectiveProviderAuth("beta", "oauth-session")).toBe("oauth");
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
					sessionId: "oauth-session",
				}),
			).toBe(betaModel);

			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
					sessionId: "logical-session",
					credentialSessionId: "oauth-session",
				}),
			).toBe(betaModel);
			// A session that authenticated with beta's manual key keeps beta in
			// the non-OAuth band; both collide at n+1 and catalog order (alpha
			// first) decides — session provenance changed the rank.
			await registry.getApiKey(betaModel, "key-session");
			expect(authStorage.getSessionCredentialType("beta", "key-session")).toBe("api_key");
			expect(registry.getEffectiveProviderAuth("beta", "key-session")).toBe("key");
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
					sessionId: "key-session",
				}),
			).toBe(alphaModel);
		});

		test("ranks a provider by OAuth after its stored command key resolves unusable", async () => {
			const restoreAnthropicKey = unsetEnvForTest("ANTHROPIC_API_KEY");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async () => undefined,
				});
				writeRawModelsJson({
					alpha: providerConfig("https://alpha.example.com/v1", [{ id: "org/conflict-model" }]),
					anthropic: {
						baseUrl: "https://api.anthropic.com",
						api: "anthropic-messages",
						apiKeyEnv: "ANTHROPIC_API_KEY",
						models: [{ id: "team/conflict-model" }],
					},
				});
				await authStorage.set("anthropic", [
					{ type: "api_key", key: "!missing-anthropic-key", origin: "https://api.anthropic.com" },
					{
						type: "oauth",
						access: "anthropic-oauth-access",
						refresh: "anthropic-oauth-refresh",
						expires: Date.now() + 60 * 60_000,
						origin: "https://api.anthropic.com",
					},
				]);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const alphaModel = registry.find("alpha", "org/conflict-model")!;
				const anthropicModel = registry.find("anthropic", "team/conflict-model")!;

				await expect(registry.getApiKeyForProvider("anthropic")).resolves.toBe("anthropic-oauth-access");
				expect(registry.getEffectiveProviderAuth("anthropic")).toBe("oauth");
				expect(
					registry.resolveModelByLookupAlias("conflict-model", {
						availableOnly: true,
						candidates: [alphaModel, anthropicModel],
					}),
				).toBe(anthropicModel);
			} finally {
				restoreAnthropicKey();
			}
		});

		test("ranks expired OAuth ahead of an environment key because requests refresh OAuth first", async () => {
			// Pin the anthropic env surface before writing the fixture value: the
			// credential env resolver prefers an ambient ANTHROPIC_OAUTH_TOKEN from
			// the launching shell over any in-process ANTHROPIC_API_KEY write, so
			// unset it to keep the fixture key the effective environment key.
			const restoreAnthropicOAuthToken = unsetEnvForTest("ANTHROPIC_OAUTH_TOKEN");
			const restoreAnthropicKey = setEnvForTest("ANTHROPIC_API_KEY", "environment-anthropic-key");
			try {
				await authStorage.set("anthropic", [
					{
						type: "oauth",
						access: "expired-oauth-access",
						refresh: "expired-oauth-refresh",
						expires: Date.now() - 1,
					},
				]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await expect(authStorage.peekApiKey("anthropic")).resolves.toBe("environment-anthropic-key");
				expect(registry.getEffectiveProviderAuth("anthropic")).toBe("oauth");
			} finally {
				restoreAnthropicKey();
				restoreAnthropicOAuthToken();
			}
		});
		test("ranks a mixed manual+OAuth provider in the non-OAuth band by default", async () => {
			writeRawModelsJson({
				manualOnly: providerConfig("https://manual.example.com/v1", [{ id: "org/conflict-model" }]),
				mixed: providerConfig("https://mixed.example.com/v1", [{ id: "team/conflict-model" }]),
				oauthOnly: {
					baseUrl: "https://oauth.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_ALIAS_OAUTH_KEY",
					models: [{ id: "other/conflict-model" }],
				},
			});
			await authStorage.set("mixed", [
				{ type: "api_key", key: "stored-mixed-key" },
				{
					type: "oauth",
					access: "mixed-oauth-access",
					refresh: "mixed-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "mixed@example.com",
				},
			]);
			await authStorage.set("oauthOnly", [
				{
					type: "oauth",
					access: "oauth-only-access",
					refresh: "oauth-only-refresh",
					expires: Date.now() + 60_000,
					email: "oauth@example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const manualModel = registry.find("manualOnly", "org/conflict-model")!;
			const mixedModel = registry.find("mixed", "team/conflict-model")!;
			const oauthModel = registry.find("oauthOnly", "other/conflict-model")!;

			// The mixed provider has a manual key (models.yml apiKey) AND stored
			// OAuth — the API-key surface wins by default.
			expect(registry.getEffectiveProviderAuth("manualOnly")).toBe("key");
			expect(registry.getEffectiveProviderAuth("mixed")).toBe("key");
			expect(registry.getEffectiveProviderAuth("oauthOnly")).toBe("oauth");

			// The OAuth-only provider still outranks both key providers, and the
			// mixed provider does NOT jump into the OAuth band.
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [manualModel, mixedModel, oauthModel],
				}),
			).toBe(oauthModel);

			// Without the OAuth-only candidate the manual and mixed providers
			// collide in the non-OAuth band; catalog order (manualOnly first)
			// decides the tie.
			expect(
				registry.resolveModelByLookupAlias("conflict-model", {
					availableOnly: true,
					candidates: [mixedModel, manualModel],
				}),
			).toBe(manualModel);
		});

		test("keeps key-shaped OAuth access tokens OAuth for glm-zcode/kimi-code presets versus manual keys", async () => {
			writeRawModelsJson({
				manualGlm: providerConfig("https://manual.example.com/v1", [{ id: "glm-zcode" }]),
				manualKimi: providerConfig("https://manual-kimi.example.com/v1", [{ id: "kimi-code" }]),
				zhipu: {
					baseUrl: "https://zhipu.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_GLM_ZCODE_KEY",
					models: [{ id: "zai/glm-zcode" }],
				},
				moonshot: {
					baseUrl: "https://moonshot.example.com/v1",
					api: "anthropic-messages",
					apiKeyEnv: "GJC_TEST_MISSING_KIMI_CODE_KEY",
					models: [{ id: "moonshot/kimi-code" }],
				},
			});
			await authStorage.set("zhipu", [
				{
					type: "oauth",
					access: "glm-zcode",
					refresh: "zhipu-oauth-refresh",
					expires: Date.now() + 120_000,
					email: "zhipu@example.com",
				},
			]);
			await authStorage.set("moonshot", [
				{
					type: "oauth",
					access: "kimi-code",
					refresh: "moonshot-oauth-refresh",
					expires: Date.now() + 120_000,
					email: "moonshot@example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const manualGlm = registry.find("manualGlm", "glm-zcode")!;
			const zhipuGlm = registry.find("zhipu", "zai/glm-zcode")!;
			const manualKimi = registry.find("manualKimi", "kimi-code")!;
			const moonshotKimi = registry.find("moonshot", "moonshot/kimi-code")!;

			// OAuth access strings that look like bare model ids stay OAuth —
			// provenance comes from the credential type, never token shape.
			expect(registry.getEffectiveProviderAuth("zhipu")).toBe("oauth");
			expect(registry.getEffectiveProviderAuth("moonshot")).toBe("oauth");
			expect(registry.getEffectiveProviderAuth("manualGlm")).toBe("key");
			expect(registry.getEffectiveProviderAuth("manualKimi")).toBe("key");

			// The OAuth provider outranks the manual-key provider for the shared
			// glm-zcode alias even though its model id is slash-prefixed.
			expect(
				registry.resolveModelByLookupAlias("glm-zcode", {
					availableOnly: true,
					candidates: [manualGlm, zhipuGlm],
				}),
			).toBe(zhipuGlm);

			// kimi-code likewise resolves from the OAuth-backed provider over the
			// manual-key provider.
			expect(
				registry.resolveModelByLookupAlias("kimi-code", {
					availableOnly: true,
					candidates: [manualKimi, moonshotKimi],
				}),
			).toBe(moonshotKimi);
		});

		test("resolves exact-id alias targets before slash-prefixed ids on ties", () => {
			writeRawModelsJson({
				prefixed: providerConfig("https://prefixed.example.com/v1", [{ id: "team/zebra-model" }]),
				exact: providerConfig("https://exact.example.com/v1", [{ id: "zebra-model" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const prefixedModel = registry.find("prefixed", "team/zebra-model")!;
			const exactModel = registry.find("exact", "zebra-model")!;

			// The prefixed and exact ids land in different canonical records, so
			// the shared-canonical-id exactness axis is inactive for this alias.
			expect(registry.getCanonicalId(prefixedModel)).toBe("team/zebra-model");
			expect(registry.getCanonicalId(exactModel)).toBe("zebra-model");

			// Same provider band (both manual keys), same source (override), same
			// cost — catalog order (prefixed first) would win without the alias
			// exactness axis, but `model.id === alias` beats the slash-prefixed id.
			expect(
				registry.resolveModelByLookupAlias("zebra-model", {
					availableOnly: true,
					candidates: [prefixedModel, exactModel],
				}),
			).toBe(exactModel);
		});
		test("resolves mixed-case exact-id alias targets case-insensitively", () => {
			writeRawModelsJson({
				shared: providerConfig("https://shared.example.com/v1", [
					{ id: "team/zebra-model" },
					{ id: "Zebra-Model" },
				]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const prefixedModel = registry.find("shared", "team/zebra-model")!;
			const exactModel = registry.find("shared", "Zebra-Model")!;

			// The alias key is normalized to lowercase ("zebra-model"), while the
			// exact model id carries mixed case ("Zebra-Model"). Alias exactness
			// must compare normalized ids case-insensitively so the mixed-case id
			// still beats the slash-prefixed id instead of tying on catalog order.
			expect(registry.lookupAliasExists("zebra-model")).toBe(true);
			expect(
				registry.resolveModelByLookupAlias("zebra-model", {
					availableOnly: true,
					candidates: [prefixedModel, exactModel],
				}),
			).toBe(exactModel);
		});

		test("keeps alias winners sticky across priority edits and reranks when the winner is unavailable", async () => {
			await Settings.init({ inMemory: true });
			const alpha = providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			const beta = providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]);
			writeRawModelsJson({ alpha, beta });
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;

			// Default resolution: catalog order picks alpha first.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
					sessionId: "editor-session",
				}),
			).toBe(alphaModel);

			// The provider priority editor flips the order to beta-first.
			settings.set("modelProviderOrder", ["beta", "alpha"]);

			// The session's remembered winner stays sticky despite the priority
			// edit re-ranking beta first.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel, alphaModel],
					sessionId: "editor-session",
				}),
			).toBe(alphaModel);

			// A fresh session honors the new priority.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel, alphaModel],
					sessionId: "fresh-session",
				}),
			).toBe(betaModel);

			// The sticky winner becomes unavailable; the session re-ranks to the
			// new priority instead of staying pinned to an ineligible variant.
			settings.set("disabledProviders", ["alpha"]);
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel],
					sessionId: "editor-session",
				}),
			).toBe(betaModel);
		});

		test("alias A cannot select a sibling variant that only has alias B in the same record", () => {
			writeRawModelsJson({
				demo: providerConfig("https://demo.example.com/v1", [
					{ id: "anthropic/claude-sonnet-4.5" },
					{ id: "claude-sonnet-45" },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const dotVariant = registry.find("demo", "anthropic/claude-sonnet-4.5")!;
			const compactVariant = registry.find("demo", "claude-sonnet-45")!;

			// Both variants live in the same canonical record with different
			// final segments.
			expect(
				registry.getCanonicalVariants("claude-sonnet-4-5", { candidates: [dotVariant, compactVariant] }),
			).toHaveLength(2);
			expect(registry.lookupAliasExists("claude-sonnet-4.5")).toBe(true);
			expect(registry.lookupAliasExists("claude-sonnet-45")).toBe(true);

			// Alias `claude-sonnet-4.5` resolves only the dotted variant. Candidates
			// are pinned to the demo fixture (hermetic pattern from #3207) so ambient
			// host credentials cannot inject sibling variants from other providers.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [dotVariant, compactVariant],
				}),
			).toBe(dotVariant);
			// Alias `claude-sonnet-45` resolves only the compact variant.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-45", {
					availableOnly: true,
					candidates: [dotVariant, compactVariant],
				}),
			).toBe(compactVariant);
			// Supplying only the compact variant cannot satisfy the dotted alias.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [compactVariant],
				}),
			).toBeUndefined();
		});

		test("derives effective credential provenance from session and credential surfaces", async () => {
			const restoreAnthropicToken = unsetEnvForTest("ANTHROPIC_OAUTH_TOKEN");
			const restoreAnthropicKey = unsetEnvForTest("ANTHROPIC_API_KEY");
			try {
				await authStorage.set("anthropic", [
					{ type: "api_key", key: "stored-anthropic-key" },
					{
						type: "oauth",
						access: "stored-anthropic-oauth",
						refresh: "stored-anthropic-refresh",
						expires: Date.now() + 60_000,
						email: "anthropic@example.com",
					},
				]);
				await authStorage.set("github-copilot", [
					{
						type: "oauth",
						access: "ghu_key_like_access",
						refresh: "ghu_key_like_refresh",
						expires: Date.now() + 60_000,
					},
				]);
				writeRawModelsJson({
					manual: providerConfig("https://manual.example.com/v1", [{ id: "manual-model" }]),
					keyless: {
						baseUrl: "http://127.0.0.1:1234/v1",
						api: "openai-completions",
						auth: "none",
						models: [{ id: "keyless-model" }],
					},
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				expect(registry.getEffectiveProviderAuth("manual")).toBe("key");
				expect(registry.getEffectiveProviderAuth("keyless")).toBe("keyless");
				expect(registry.getEffectiveProviderAuth("no-such-provider")).toBe("unknown");
				// OAuth-provisioned key-like tokens stay OAuth — no token-shape sniffing.
				expect(registry.getEffectiveProviderAuth("github-copilot")).toBe("oauth");
				// A stored manual key wins over OAuth presence: a provider with
				// both an API key and OAuth is "key" unless a session selected OAuth.
				expect(registry.getEffectiveProviderAuth("anthropic")).toBe("key");

				const model = registry.find("anthropic", "claude-sonnet-4-5");
				expect(model).toBeDefined();
				await registry.getApiKey(model!, "session-a");
				expect(authStorage.getSessionCredentialType("anthropic", "session-a")).toBe("api_key");
				// Session-specific provenance agrees with the surface-derived
				// answer for a mixed provider: both are key.
				expect(registry.getEffectiveProviderAuth("anthropic", "session-a")).toBe("key");
				expect(registry.getEffectiveProviderAuth("anthropic")).toBe("key");
			} finally {
				restoreAnthropicKey();
				restoreAnthropicToken();
			}
		});

		test("resolves deterministically from registry catalog order regardless of candidate order", () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				beta: providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const candidates = () =>
				["alpha", "beta"]
					.map(provider => registry.find(provider, "anthropic/claude-sonnet-4.5"))
					.filter((model): model is Model<Api> => model !== undefined);
			const forward = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: true,
				candidates: candidates(),
			});
			const reversed = registry.resolveCanonicalModel("claude-sonnet-4-5", {
				availableOnly: true,
				candidates: [...candidates()].reverse(),
			});

			expect(forward?.provider).toBe("alpha");
			expect(reversed).toBe(forward);
		});

		test("keeps alias winners sticky per session and clears on explicit reselection", () => {
			writeRawModelsJson({
				alpha: providerConfig("https://alpha.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
				beta: providerConfig("https://beta.example.com/v1", [{ id: "anthropic/claude-sonnet-4.5" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const alphaModel = registry.find("alpha", "anthropic/claude-sonnet-4.5")!;
			const betaModel = registry.find("beta", "anthropic/claude-sonnet-4.5")!;
			// Seed a non-catalog winner so stickiness is observable.
			expect(registry.seedCanonicalVariant("alias-session", betaModel)).toBe(true);
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [alphaModel, betaModel],
					sessionId: "alias-session",
				}),
			).toBe(betaModel);
			// Reordered candidates keep the remembered winner.
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel, alphaModel],
					sessionId: "alias-session",
				}),
			).toBe(betaModel);
			// Explicit reselection clears the sticky winner.
			expect(registry.clearCanonicalVariant("alias-session")).toBe(true);
			expect(
				registry.resolveModelByLookupAlias("claude-sonnet-4.5", {
					availableOnly: true,
					candidates: [betaModel, alphaModel],
					sessionId: "alias-session",
				}),
			).toBe(alphaModel);
			expect(registry.clearCanonicalVariant("alias-session")).toBe(true);
		});
	});
	describe("OpenRouter routed suffix fallback", () => {
		test("getCurrentResolverAliasRow follows changed base metadata and rejects a retired route", async () => {
			const baseId = "fixture/route-source";
			const requestedId = `${baseId}:nitro`;
			const publish = (id: string, name: string) =>
				writeRawModelsJson({
					openrouter: providerConfig("https://router.example.com/v1", [{ id, name }], "openai-completions"),
				});
			publish(baseId, "Original");
			authStorage.setRuntimeApiKey("openrouter", "fixture-key");
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			const alias = registry.find("openrouter", requestedId)!;
			expect(registry.isResolverAliasModel(alias)).toBe(true);
			expect(alias.name).toBe("Original");

			publish(baseId, "Updated");
			await registry.refresh("offline");
			expect(registry.getCurrentModelRow("openrouter", requestedId, undefined)).toBeUndefined();
			expect(registry.getCurrentResolverAliasRow(alias, undefined)).toMatchObject({
				provider: "openrouter",
				id: requestedId,
				name: "Updated",
			});

			expect(registry.getCredentialDiagnosticRow(alias, undefined)?.id).toBe(requestedId);
			publish("fixture/replacement", "Replacement");
			await registry.refresh("offline");
			expect(
				registry.getCurrentResolverAliasRow(alias, undefined, { allowMissingCredential: true }),
			).toBeUndefined();
			expect(registry.getCredentialDiagnosticRow(alias, undefined)).toBeUndefined();
		});

		test("find synthesizes a routed model id from the base OpenRouter metadata", () => {
			writeRawModelsJson({
				openrouter: providerConfig("https://openrouter.ai/api/v1", [{ id: "z-ai/glm-4.7" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("openrouter", "z-ai/glm-4.7-20251222:nitro");

			expect(model?.provider).toBe("openrouter");
			expect(model?.id).toBe("z-ai/glm-4.7-20251222:nitro");
			expect(model?.name).toBe("z-ai/glm-4.7-20251222:nitro");
		});
	});

	describe("baseUrl override (no custom models)", () => {
		test("overriding baseUrl keeps all built-in models", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			// Should have multiple built-in models, not just one
			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some(m => m.id.includes("claude"))).toBe(true);
		});

		test("overriding baseUrl changes URL on all built-in models", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			// All models should have the new baseUrl
			for (const model of anthropicModels) {
				expect(model.baseUrl).toBe("https://my-proxy.example.com/v1");
			}
		});

		test("overriding headers merges with model headers", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1", {
					"X-Custom-Header": "custom-value",
				}),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			for (const model of anthropicModels) {
				expect(model.headers?.["X-Custom-Header"]).toBe("custom-value");
			}
		});

		test("headers-only override applies to built-in models", () => {
			writeRawModelsJson({
				anthropic: {
					headers: { "X-Custom-Header": "custom-only" },
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			for (const model of anthropicModels) {
				expect(model.headers?.["X-Custom-Header"]).toBe("custom-only");
			}
		});

		test("authHeader override applies bearer auth to built-in models without custom models", () => {
			writeRawModelsJson({
				anthropic: {
					baseUrl: "https://anthropic-proxy.example.com/v1",
					apiKey: "issue-929-key",
					authHeader: true,
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			for (const model of anthropicModels) {
				expect(model.headers?.Authorization).toBe("Bearer issue-929-key");
			}
		});

		test("authHeader uses the already-resolved apiKeyEnv token exactly once", () => {
			const keyEnv = `GJC_TEST_AUTH_HEADER_KEY_${Snowflake.next()}`;
			const tokenEnv = `GJC_TEST_AUTH_HEADER_TOKEN_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, tokenEnv);
			const restoreToken = setEnvForTest(tokenEnv, "resolved-token");
			try {
				writeRawModelsJson({
					anthropic: {
						baseUrl: "https://anthropic-proxy.example.com/v1",
						apiKey: tokenEnv,
						authHeader: true,
					},
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const anthropicModels = getModelsForProvider(registry, "anthropic");

				expect(anthropicModels.length).toBeGreaterThan(1);
				for (const model of anthropicModels) {
					expect(model.headers?.Authorization).toBe("Bearer resolved-token");
				}
			} finally {
				restoreToken();
				restoreKey();
			}
		});

		test("refreshes auth headers when an apiKeyEnv credential rotates", async () => {
			const keyEnv = `GJC_TEST_ROTATING_AUTH_HEADER_KEY_${Snowflake.next()}`;
			const restoreKey = setEnvForTest(keyEnv, "initial-rotating-key");
			try {
				writeRawModelsJson({
					anthropic: {
						baseUrl: "https://anthropic-proxy.example.com/v1",
						apiKeyEnv: keyEnv,
						authHeader: true,
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(getModelsForProvider(registry, "anthropic")[0]?.headers?.Authorization).toBe(
					"Bearer initial-rotating-key",
				);
				Bun.env[keyEnv] = "rotated-key";
				await registry.getApiKeyForProvider("anthropic");
				expect(getModelsForProvider(registry, "anthropic")[0]?.headers?.Authorization).toBe("Bearer rotated-key");
			} finally {
				restoreKey();
			}
		});

		test("apiKey-only override supplies fallback auth for built-in models", async () => {
			const originalOpenAiKey = Bun.env.OPENAI_API_KEY;
			delete Bun.env.OPENAI_API_KEY;
			try {
				writeRawModelsJson({
					openai: {
						apiKey: "issue-typed-key",
					},
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const openaiModels = getModelsForProvider(registry, "openai");

				expect(openaiModels.length).toBeGreaterThan(0);
				await expect(registry.getApiKey(openaiModels[0])).resolves.toBe("issue-typed-key");
			} finally {
				if (originalOpenAiKey === undefined) delete Bun.env.OPENAI_API_KEY;
				else Bun.env.OPENAI_API_KEY = originalOpenAiKey;
			}
		});

		test("OPENAI_API_KEY supplies env auth for bundled OpenAI models only", async () => {
			const restoreOpenAiKey = setEnvForTest("OPENAI_API_KEY", "env-openai-key");
			const restoreCodexToken = unsetEnvForTest("OPENAI_CODEX_OAUTH_TOKEN");
			try {
				const expectedOpenAiKey = $credentialEnv("OPENAI_API_KEY");
				const expectedCodexToken = $credentialEnv("OPENAI_CODEX_OAUTH_TOKEN");
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const openaiModels = getModelsForProvider(registry, "openai");
				const codexModels = getModelsForProvider(registry, "openai-codex");

				expect(openaiModels.length).toBeGreaterThan(0);
				expect(codexModels.length).toBeGreaterThan(0);
				expect(registry.getAvailable().some(model => model.provider === "openai")).toBe(true);
				expect(registry.getAvailable().some(model => model.provider === "openai-codex")).toBe(
					Boolean(expectedCodexToken),
				);
				await expect(registry.getApiKey(openaiModels[0])).resolves.toBe(expectedOpenAiKey);
				await expect(registry.getApiKey(codexModels[0])).resolves.toBe(expectedCodexToken);
			} finally {
				restoreCodexToken();
				restoreOpenAiKey();
			}
		});

		test("baseUrl-only override does not affect other providers", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const googleModels = getModelsForProvider(registry, "google");

			// Google models should still have their original baseUrl
			expect(googleModels.length).toBeGreaterThan(0);
			expect(googleModels[0].baseUrl).not.toBe("https://my-proxy.example.com/v1");
		});

		test("can mix baseUrl override and models merge", () => {
			writeRawModelsJson({
				// baseUrl-only for anthropic
				anthropic: overrideConfig("https://anthropic-proxy.example.com/v1"),
				// Add custom model for google (merged with built-ins)
				google: providerConfig(
					"https://google-proxy.example.com/v1",
					[{ id: "gemini-custom" }],
					"google-generative-ai",
				),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			// Anthropic: multiple built-in models with new baseUrl
			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels[0].baseUrl).toBe("https://anthropic-proxy.example.com/v1");

			// Google: built-ins plus custom model
			const googleModels = getModelsForProvider(registry, "google");
			expect(googleModels.length).toBeGreaterThan(1);
			expect(googleModels.some(m => m.id === "gemini-custom")).toBe(true);
		});

		test("refresh() picks up baseUrl override changes", async () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://first-proxy.example.com/v1"),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://first-proxy.example.com/v1");

			// Update and refresh
			writeRawModelsJson({
				anthropic: overrideConfig("https://second-proxy.example.com/v1"),
			});
			await registry.refresh("offline");

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://second-proxy.example.com/v1");
		});
	});

	describe("provider compat overrides", () => {
		test("provider-level compat applies to built-in models", () => {
			writeRawModelsJson({
				openrouter: {
					compat: {
						supportsUsageInStreaming: false,
						supportsStrictMode: false,
						supportsMultipleSystemMessages: false,
						disableReasoningOnToolChoice: true,
						allowsSyntheticReasoningContentForToolCalls: false,
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			expect(models.length).toBeGreaterThan(0);
			for (const model of models) {
				expect(getOpenAICompat(model)?.supportsUsageInStreaming).toBe(false);
				expect(getOpenAICompat(model)?.supportsStrictMode).toBe(false);
				expect(getOpenAICompat(model)?.supportsMultipleSystemMessages).toBe(false);
				expect(getOpenAICompat(model)?.disableReasoningOnToolChoice).toBe(true);
				expect(getOpenAICompat(model)?.allowsSyntheticReasoningContentForToolCalls).toBe(false);
			}
		});
		test("provider-level responses affinity applies to bundled OpenAI models", async () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://openai-relay.example.com/v1",
					api: "openai-responses",
					apiKey: "TEST_KEY",
					compat: { supportsResponsesSessionAffinity: true },
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(getOpenAICompat(registry.find("openai", "gpt-4o-mini"))?.supportsResponsesSessionAffinity).toBe(true);
			await registry.refresh("offline");
			expect(getOpenAICompat(registry.find("openai", "gpt-4o-mini"))?.supportsResponsesSessionAffinity).toBe(true);
		});

		test("provider-level compat applies to custom models", () => {
			writeRawModelsJson({
				demo: {
					baseUrl: "https://example.com/v1",
					apiKey: "DEMO_KEY",
					api: "openai-completions",
					compat: {
						supportsUsageInStreaming: false,
						maxTokensField: "max_tokens",
					},
					models: [
						{
							id: "demo-model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 1000,
							maxTokens: 100,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("demo", "demo-model");
			const compat = getOpenAICompat(model);
			expect(compat?.supportsUsageInStreaming).toBe(false);
			expect(compat?.maxTokensField).toBe("max_tokens");
		});

		test("model-level compat overrides provider-level compat for custom models", () => {
			writeRawModelsJson({
				demo: {
					baseUrl: "https://example.com/v1",
					apiKey: "DEMO_KEY",
					api: "openai-completions",
					compat: {
						supportsUsageInStreaming: false,
						maxTokensField: "max_tokens",
					},
					models: [
						{
							id: "demo-model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 1000,
							maxTokens: 100,
							compat: {
								supportsUsageInStreaming: true,
								maxTokensField: "max_completion_tokens",
							},
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("demo", "demo-model");
			const compat = getOpenAICompat(model);
			expect(compat?.supportsUsageInStreaming).toBe(true);
			expect(compat?.maxTokensField).toBe("max_completion_tokens");
		});
		test("model-level false overrides provider-level responses affinity", async () => {
			writeRawModelsJson({
				relay: {
					baseUrl: "https://relay.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					compat: { supportsResponsesSessionAffinity: true },
					models: [
						{
							id: "relay-model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 8192,
							compat: { supportsResponsesSessionAffinity: false },
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(getOpenAICompat(registry.find("relay", "relay-model"))?.supportsResponsesSessionAffinity).toBe(false);
			await registry.refresh("offline");
			expect(getOpenAICompat(registry.find("relay", "relay-model"))?.supportsResponsesSessionAffinity).toBe(false);
		});
	});

	describe("custom models merge behavior", () => {
		test("custom provider with same name as built-in merges with built-in models", () => {
			writeModelsJson({
				anthropic: providerConfig("https://my-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			// Built-in models still present, custom model merged in
			expect(anthropicModels.length).toBeGreaterThan(1);
			const custom = anthropicModels.find(m => m.id === "claude-custom");
			expect(custom).toBeDefined();
			expect(custom!.baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("custom model with same id replaces built-in model by id", () => {
			writeModelsJson({
				openrouter: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "anthropic/claude-sonnet-4" }],
					"openai-completions",
				),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnetModels = models.filter(m => m.id === "anthropic/claude-sonnet-4");

			expect(sonnetModels).toHaveLength(1);
			expect(sonnetModels[0].baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("same-ID custom maxTokens remains authoritative after replacement", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "anthropic/claude-sonnet-4", maxTokens: 65_536 }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("openrouter", "anthropic/claude-sonnet-4");

			expect(model?.maxTokens).toBe(65_536);
			expect(model?.maxTokensSource).toBe("configured");
		});

		test("custom same-id replacement does not keep bundled headers", () => {
			writeRawModelsJson({
				"github-copilot": {
					baseUrl: "https://proxy.example.com/v1",
					headers: { "X-Proxy": "proxy" },
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "gpt-4o" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("github-copilot", "gpt-4o");

			expect(model?.headers).toEqual({ "X-Proxy": "proxy" });
			expect(model?.headers?.["User-Agent"]).toBeUndefined();
			expect(model?.headers?.["Editor-Version"]).toBeUndefined();
		});

		test("custom provider with same name as built-in does not affect other built-in providers", () => {
			writeModelsJson({
				anthropic: providerConfig("https://my-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(getModelsForProvider(registry, "google").length).toBeGreaterThan(0);
			expect(getModelsForProvider(registry, "openai").length).toBeGreaterThan(0);
		});

		test("provider-level baseUrl applies to both built-in and custom models", () => {
			writeModelsJson({
				anthropic: providerConfig("https://merged-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			for (const model of anthropicModels) {
				expect(model.baseUrl).toBe("https://merged-proxy.example.com/v1");
			}
		});

		test("model-level baseUrl overrides provider-level baseUrl for custom models", () => {
			writeRawModelsJson({
				"opencode-go": {
					baseUrl: "https://opencode.ai/zen/go/v1",
					apiKey: "TEST_KEY",
					models: [
						{
							id: "minimax-m2.5",
							api: "anthropic-messages",
							baseUrl: "https://opencode.ai/zen/go",
							reasoning: true,
							input: ["text"],
							cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
							contextWindow: 204800,
							maxTokens: 131072,
						},
						{
							id: "glm-5",
							api: "openai-completions",
							reasoning: true,
							input: ["text"],
							cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
							contextWindow: 204800,
							maxTokens: 131072,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const m25 = registry.find("opencode-go", "minimax-m2.5");
			const glm5 = registry.find("opencode-go", "glm-5");

			expect(m25?.baseUrl).toBe("https://opencode.ai/zen/go");
			expect(glm5?.baseUrl).toBe("https://opencode.ai/zen/go/v1");
		});

		test("modelOverrides still apply when provider also defines models", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "OPENROUTER_API_KEY",
					api: "openai-completions",
					models: [
						{
							id: "custom/openrouter-model",
							name: "Custom OpenRouter Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Overridden Built-in Sonnet",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			expect(models.some(m => m.id === "custom/openrouter-model")).toBe(true);
			expect(models.some(m => m.id === "anthropic/claude-sonnet-4" && m.name === "Overridden Built-in Sonnet")).toBe(
				true,
			);
		});

		test("refresh() reloads merged custom models from disk", async () => {
			writeModelsJson({
				anthropic: providerConfig("https://first-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(getModelsForProvider(registry, "anthropic").some(m => m.id === "claude-custom")).toBe(true);

			// Update and refresh
			writeModelsJson({
				anthropic: providerConfig("https://second-proxy.example.com/v1", [{ id: "claude-custom-2" }]),
			});
			await registry.refresh("offline");

			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.some(m => m.id === "claude-custom")).toBe(false);
			expect(anthropicModels.some(m => m.id === "claude-custom-2")).toBe(true);
			expect(anthropicModels.some(m => m.id.includes("claude"))).toBe(true);
		});

		test("built-in gpt-5.4 applies the hardcoded context window policy", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(1_000_000);
		});

		test("custom gpt-5.4 replacement keeps the hardcoded context window when contextWindow is omitted", () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [{ id: "gpt-5.4" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("openai", "gpt-5.4");
			expect(model?.contextWindow).toBe(1_000_000);
			expect(model?.baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("custom-only gpt-5.4 provider keeps the hardcoded context window when contextWindow is omitted", () => {
			writeRawModelsJson({
				"my-proxy": {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [{ id: "gpt-5.4" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("my-proxy", "gpt-5.4");
			expect(model?.contextWindow).toBe(1_000_000);
			expect(model?.baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("custom gpt-5.4 replacement preserves its explicit context window", () => {
			writeModelsJson({
				openai: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "gpt-5.4", contextWindow: 256000 }],
					"openai-responses",
				),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(256000);
		});

		test("custom-only gpt-5.5 completions provider defaults to the Codex-safe context window", () => {
			writeRawModelsJson({
				"my-proxy": {
					baseUrl: "http://127.0.0.1:8317/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "gpt-5.5" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("my-proxy", "gpt-5.5");
			expect(model?.contextWindow).toBe(272_000);
			expect(model?.baseUrl).toBe("http://127.0.0.1:8317/v1");
		});
		test("id-only custom OpenAI-compatible models default to text-only input", () => {
			writeRawModelsJson({
				ali: {
					baseUrl: "https://token-plan.example.com/compatible-mode/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "qwen3.8-max-preview" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("ali", "qwen3.8-max-preview");
			// No bundled reference and no explicit input → safe text-only default.
			// Vision backends must set input: [text, image] or images are stripped.
			expect(model?.input).toEqual(["text"]);
			expect(model?.input.includes("image")).toBe(false);
		});

		test("custom OpenAI-compatible models honor explicit vision input", () => {
			writeRawModelsJson({
				ali: {
					baseUrl: "https://token-plan.example.com/compatible-mode/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [
						{
							id: "qwen3.8-max-preview",
							name: "Qwen3.8 Max Preview",
							reasoning: true,
							input: ["text", "image"],
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("ali", "qwen3.8-max-preview");
			expect(model?.input).toEqual(["text", "image"]);
			expect(model?.input.includes("image")).toBe(true);
		});

		test("custom gpt-5.5 responses provider keeps the first-party context window when contextWindow is omitted", () => {
			writeRawModelsJson({
				"my-proxy": {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [{ id: "gpt-5.5" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("my-proxy", "gpt-5.5")?.contextWindow).toBe(1_000_000);
		});

		test("custom gpt-5.5 completions provider preserves its explicit context window", () => {
			writeRawModelsJson({
				"my-proxy": {
					baseUrl: "http://127.0.0.1:8317/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "gpt-5.5", contextWindow: 400000 }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("my-proxy", "gpt-5.5")?.contextWindow).toBe(400000);
		});

		test("modelOverrides can still patch a custom gpt-5.4 replacement", () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "gpt-5.4",
							name: "gpt-5.4",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 256000,
							maxTokens: 128000,
						},
					],
					modelOverrides: {
						"gpt-5.4": {
							contextWindow: 512000,
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(512000);
		});

		test("discoverable bundled replacement survives refresh", async () => {
			writeModelsJson({
				openai: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "gpt-5.4", name: "Proxy GPT-5.4", contextWindow: 256000 }],
					"openai-responses",
				),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.name).toBe("Proxy GPT-5.4");
			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(256000);

			using _hook = mockOpenAiCompatibleModels("https://my-proxy.example.com/v1/models", ["gpt-5.4"]);
			await registry.refreshProvider("openai", "online");

			const model = registry.find("openai", "gpt-5.4");
			expect(model?.name).toBe("Proxy GPT-5.4");
			expect(model?.contextWindow).toBe(256000);
			expect(model?.baseUrl).toBe("https://my-proxy.example.com/v1");
		});

		test("bundled jetbrains-junie gpt-5.4 keeps its probed 922K window", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			// The generic gpt-5.4 policy raises the window to 1M for everyone except
			// gateway-fronted providers. JetBrains AI enforces 922K, so the measured
			// bundled value must survive; raising it would delay compaction past the
			// point the gateway accepts.
			expect(registry.find("jetbrains-junie", "gpt-5.4")?.contextWindow).toBe(922_000);
			expect(registry.find("openai-codex", "gpt-5.4")?.contextWindow).toBe(1_000_000);
		});

		test("discoverable custom-only gpt-5.4 survives refresh", async () => {
			writeRawModelsJson({
				"custom-local": {
					baseUrl: "http://127.0.0.1:8080",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					discovery: { type: "llama.cpp" },
					models: [{ id: "gpt-5.4" }],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("custom-local", "gpt-5.4")?.contextWindow).toBe(1_000_000);

			using _hook = mockOpenAiCompatibleModels("http://127.0.0.1:8080/models", ["gpt-5.4"]);
			await registry.refreshProvider("custom-local", "online");

			const model = registry.find("custom-local", "gpt-5.4");
			expect(model?.contextWindow).toBe(1_000_000);
			expect(model?.baseUrl).toBe("http://127.0.0.1:8080");
		});

		test("does not persist model override idle timeouts in discovery cache", async () => {
			const provider = "timeout-cache-proxy";
			const baseUrl = "http://127.0.0.1:8080";
			const writeConfig = (providerTimeout: number, modelOverride?: number) => {
				writeRawModelsJson({
					[provider]: {
						baseUrl,
						apiKey: "TEST_KEY",
						api: "openai-responses",
						streamIdleTimeoutMs: providerTimeout,
						discovery: { type: "llama.cpp" },
						...(modelOverride === undefined
							? {}
							: { modelOverrides: { "cached-model": { streamIdleTimeoutMs: modelOverride } } }),
					},
				});
			};

			writeConfig(180_000, 300_000);
			const settings = Settings.isolated();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, settings, { automaticRefresh: false });
			let requests = 0;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== `${baseUrl}/models`) throw new Error(`Unexpected discovery URL: ${url}`);
				requests++;
				return Response.json({ data: [{ id: "cached-model" }] });
			});

			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, "cached-model")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
				expect(
					readModelCache(provider, 86_400_000, Date.now, cacheDbPath)?.models.find(
						model => model.id === "cached-model",
					)?.streamIdleTimeoutMs,
				).toBeUndefined();

				writeConfig(450_000);
				await registry.refresh("offline");

				expect(registry.find(provider, "cached-model")).toMatchObject({ streamIdleTimeoutMs: 450_000 });
				expect(requests).toBe(1);
			} finally {
				registry.dispose();
			}
		});

		test.each([
			["opencode-go", "https://opencode.ai/zen/go"],
			["opencode-zen", "https://opencode.ai/zen"],
		] as const)("%s Union Alpha survives production discovery and offline registry reload", async (provider, baseUrl) => {
			authStorage.setRuntimeApiKey(provider, "union-test-key");
			let requests = 0;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== `${baseUrl}/v1/models`) throw new Error(`Unexpected discovery URL: ${url}`);
				requests++;
				return Response.json({ data: [{ id: "union-alpha" }] });
			});
			const registrySettings = Settings.isolated();
			const registry = new ModelRegistry(authStorage, modelsJsonPath, registrySettings, { automaticRefresh: false });
			const expected = {
				id: "union-alpha",
				provider,
				name: "Union Alpha Free",
				api: "anthropic-messages",
				baseUrl,
				contextWindow: 262_144,
				maxTokens: 131_072,
				input: ["text", "image"],
				reasoning: true,
			};
			try {
				await registry.refreshProvider(provider, "online");
				expect(requests).toBe(1);
				expect(registry.find(provider, "union-alpha")).toMatchObject(expected);
				expect(readModelCache(provider, 86_400_000, Date.now, cacheDbPath)?.dynamicModelIds).toEqual([
					"union-alpha",
				]);
			} finally {
				registry.dispose();
			}
			const reloaded = new ModelRegistry(authStorage, modelsJsonPath, registrySettings, { automaticRefresh: false });
			try {
				await reloaded.refreshProvider(provider, "offline");
				expect(reloaded.find(provider, "union-alpha")).toMatchObject(expected);
				expect(requests).toBe(1);
			} finally {
				reloaded.dispose();
			}
		});

		test("discoverable custom compat survives refresh", async () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "gpt-5.4",
							compat: {
								extraBody: { source: "proxy" },
							},
						},
					],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(getOpenAICompat(registry.find("openai", "gpt-5.4"))?.extraBody).toEqual({ source: "proxy" });

			using _hook = mockOpenAiCompatibleModels("https://my-proxy.example.com/v1/models", ["gpt-5.4"]);
			await registry.refreshProvider("openai", "online");

			expect(getOpenAICompat(registry.find("openai", "gpt-5.4"))?.extraBody).toEqual({ source: "proxy" });
		});

		test("dynamically discovered built-in model survives a later offline refresh", async () => {
			// Regression: the built-in discovery freshness filter memoizes provider-keyed
			// evidence per provider instead of recomputing it per model. A model that was
			// freshly discovered online must still pass the offline freshness filter (its
			// provider evidence is current) and remain in the catalog.
			writeRawModelsJson({
				openai: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [{ id: "gpt-5.4" }],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			using _hook = mockOpenAiCompatibleModels("https://my-proxy.example.com/v1/models", ["gpt-5.4", "gpt-5.5"]);
			await registry.refreshProvider("openai", "online");
			const discoveredIds = getModelsForProvider(registry, "openai")
				.map(model => model.id)
				.sort();
			expect(discoveredIds).toContain("gpt-5.5");

			// The offline refresh re-runs the memoized built-in freshness filter over
			// the whole cached catalog; the provider's evidence is still current, so the
			// exact discovered id set must be preserved (not dropped by the filter).
			await registry.refresh("offline");
			const afterOfflineIds = getModelsForProvider(registry, "openai")
				.map(model => model.id)
				.sort();
			expect(afterOfflineIds).toEqual(discoveredIds);
		});

		test("modelOverrides still apply after discoverable refresh", async () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "gpt-5.4",
							contextWindow: 256000,
						},
					],
					modelOverrides: {
						"gpt-5.4": {
							contextWindow: 512000,
						},
					},
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(512000);

			using _hook = mockOpenAiCompatibleModels("https://my-proxy.example.com/v1/models", ["gpt-5.4"]);
			await registry.refreshProvider("openai", "online");

			expect(registry.find("openai", "gpt-5.4")?.contextWindow).toBe(512000);
		});

		test("explicit model definitions remain authoritative over same-id discovery", async () => {
			writeRawModelsJson({
				"explicit-discovery": {
					baseUrl: "https://provider.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "explicit-model",
							name: "Configured model",
							contextWindow: 123_456,
							maxTokens: 7_654,
						},
					],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			using _hook = hookFetch(
				() =>
					new Response(
						JSON.stringify({ data: [{ id: "explicit-model", owned_by: "anthropic" }, { id: "live-model" }] }),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
			);
			await registry.refreshProvider("explicit-discovery", "online");

			expect(registry.find("explicit-discovery", "explicit-model")).toMatchObject({
				api: "openai-responses",
				name: "Configured model",
				contextWindow: 123_456,
				maxTokens: 7_654,
			});
			expect(registry.find("explicit-discovery", "live-model")).toBeDefined();
		});

		test("newly discovered ids inherit provider fields, not another model's custom fields", async () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://provider.example.com/v1",
					headers: { "X-Provider": "provider" },
					apiKey: "TEST_KEY",
					api: "openai-responses",
					models: [
						{
							id: "gpt-5.4",
							baseUrl: "https://special.example.com/v1",
							headers: { "X-Model": "special" },
						},
					],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("openai", "gpt-5.4")?.baseUrl).toBe("https://special.example.com/v1");

			using _hook = mockOpenAiCompatibleModels("https://provider.example.com/v1/models", ["gpt-5.4", "gpt-5.5"]);
			await registry.refreshProvider("openai", "online");

			const discovered = registry.find("openai", "gpt-5.5");
			expect(discovered?.baseUrl).toBe("https://provider.example.com/v1");
			expect(discovered?.headers?.["X-Provider"]).toBe("provider");
			expect(discovered?.headers?.["X-Model"]).toBeUndefined();
		});

		test("provider presets discover ClinePass and Command Code catalogs without hardcoded model rows", async () => {
			const presetModelsPath = path.join(tempDir, "preset-models.yml");
			await addApiCompatibleProvider({ preset: "minimax", modelsPath: presetModelsPath });
			await addApiCompatibleProvider({ preset: "zai", modelsPath: presetModelsPath });
			await addApiCompatibleProvider({ preset: "cline-pass", modelsPath: presetModelsPath });
			await addApiCompatibleProvider({
				preset: "commandcode-goat",
				modelsPath: presetModelsPath,
				probeDiscovery: async () => ({
					models: ["goat-model"],
					endpoint: "https://api.commandcode.ai/provider/v1/models",
				}),
			});
			authStorage.setRuntimeApiKey("commandcode-goat", "test-key");

			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://models.dev/api.json") {
					return new Response(
						JSON.stringify({
							"cline-pass": {
								models: {
									"cline-pass/live-coder": {
										id: "cline-pass/live-coder",
										name: "Live Coder",
										tool_call: true,
										reasoning: true,
										modalities: { input: ["text", "image"], output: ["text"] },
										limit: { context: 1_000_000, output: 64_000 },
										cost: { input: 0.4, output: 1.6, cache_read: 0.04, cache_write: 0.5 },
									},
								},
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url === "https://api.commandcode.ai/provider/v1/models") {
					return new Response(JSON.stringify({ data: [{ id: "claude-opus-5.5" }, { id: "Qwen/Qwen3.8-Max" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, presetModelsPath);
			expect(registry.find("cline-pass", "cline-pass/live-coder")).toBeUndefined();
			expect(registry.find("commandcode-goat", "claude-opus-5.5")).toBeUndefined();

			await registry.refreshProvider("cline-pass", "online");
			await registry.refreshProvider("commandcode-goat", "online");

			const minimax = registry.find("minimax-code", "MiniMax-M3");
			const glm = registry.find("glm-proxy", "glm-4.6");
			const clinePass = registry.find("cline-pass", "cline-pass/live-coder");

			expect(minimax?.api).toBe("openai-completions");
			// #614: preset-onboarded models inherit the bundled canonical display
			// name (MiniMax-M3) while preserving the requested machine id.
			expect(minimax?.id).toBe("MiniMax-M3");
			expect(minimax?.name).toBe("MiniMax-M3");
			expect(minimax?.baseUrl).toBe("https://api.minimax.io/v1");
			expect(getOpenAICompat(minimax)?.supportsStore).toBe(false);
			expect(getOpenAICompat(minimax)?.reasoningContentField).toBe("reasoning_content");
			expect(glm?.api).toBe("openai-completions");
			expect(glm?.baseUrl).toBe("https://api.z.ai/api/paas/v4");
			expect(getOpenAICompat(glm)?.thinkingFormat).toBe("zai");
			expect(getOpenAICompat(glm)?.supportsReasoningEffort).toBe(false);
			expect(clinePass).toMatchObject({
				name: "Live Coder",
				api: "openai-completions",
				baseUrl: "https://api.cline.bot/api/v1",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 64_000,
			});
			expect(registry.find("commandcode-goat", "claude-opus-5.5")).toMatchObject({
				api: "anthropic-messages",
				baseUrl: "https://api.commandcode.ai/provider/v1",
			});
			expect(registry.find("commandcode-goat", "claude-opus-5.5")?.headers?.Authorization).toBeUndefined();
			expect(registry.find("commandcode-goat", "Qwen/Qwen3.8-Max")?.api).toBe("openai-completions");
		}, 120_000);

		test("#614: custom provider referencing a bundled model id inherits canonical display name", () => {
			// A user-defined provider whose name does not match a bundled provider but
			// references a bundled model id (e.g. the documented `minimax-custom` proxy
			// with `id: minimax-m3` and no explicit name). It must surface the canonical
			// `MiniMax-M3` display casing while keeping the lowercase machine id.
			writeRawModelsJson({
				"minimax-custom": {
					baseUrl: "https://api.minimax.io/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "minimax-m3" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("minimax-custom", "minimax-m3");
			expect(model?.id).toBe("minimax-m3");
			expect(model?.name).toBe("MiniMax-M3");
		});

		test("#3856: namespaced custom model id inherits canonical leaf metadata when omitted", () => {
			// Proxy wire IDs often namespace the upstream model (`vendor/model-id`).
			// When contextWindow/maxTokens are omitted, inherit from the bundled leaf
			// id while retaining the namespaced wire id for the request.
			writeRawModelsJson({
				clinepass: {
					baseUrl: "https://api.cline.bot/api/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					auth: "apiKey",
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
					},
					models: [
						{
							id: "cline-pass/deepseek-v4-flash",
							name: "DeepSeek V4 Flash via ClinePass",
							reasoning: true,
							input: ["text"],
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("clinepass", "cline-pass/deepseek-v4-flash");
			expect(model?.id).toBe("cline-pass/deepseek-v4-flash");
			expect(model?.name).toBe("DeepSeek V4 Flash via ClinePass");
			expect(model?.contextWindow).toBe(1_000_000);
			expect(model?.maxTokens).toBe(393_216);
			expect(model?.maxTokensSource).toBeUndefined();
			expect(model?.reasoning).toBe(true);
			expect(model?.baseUrl).toBe("https://api.cline.bot/api/v1");
		});

		test("#3856: true unknown namespaced custom models still use generic defaults", () => {
			writeRawModelsJson({
				clinepass: {
					baseUrl: "https://api.cline.bot/api/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [
						{
							id: "cline-pass/totally-unknown-model-xyz",
							name: "Unknown via ClinePass",
							reasoning: false,
							input: ["text"],
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("clinepass", "cline-pass/totally-unknown-model-xyz");
			expect(model?.id).toBe("cline-pass/totally-unknown-model-xyz");
			expect(model?.contextWindow).toBe(128_000);
			expect(model?.maxTokens).toBe(16_384);
			expect(model?.maxTokensSource).toBeUndefined();
		});

		test("#3856: explicit contextWindow on namespaced custom model is preserved", () => {
			writeRawModelsJson({
				clinepass: {
					baseUrl: "https://api.cline.bot/api/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [
						{
							id: "cline-pass/deepseek-v4-flash",
							name: "DeepSeek V4 Flash via ClinePass",
							reasoning: true,
							input: ["text"],
							contextWindow: 512_000,
							maxTokens: 32_000,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("clinepass", "cline-pass/deepseek-v4-flash");
			expect(model?.contextWindow).toBe(512_000);
			expect(model?.maxTokens).toBe(32_000);
			expect(model?.maxTokensSource).toBe("configured");
		});

		test("same-id replacement uses configured compat without bundled compat leak", () => {
			writeRawModelsJson({
				"minimax-code": {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					compat: {
						extraBody: { source: "proxy" },
					},
					models: [{ id: "minimax-m3" }],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("minimax-code", "minimax-m3");
			const compat = getOpenAICompat(model);
			expect(compat?.thinkingFormat).toBeUndefined();
			expect(compat?.reasoningContentField).toBeUndefined();
			expect(compat?.extraBody).toEqual({ source: "proxy" });
		});

		test("removing custom models from models.json keeps built-in provider models", async () => {
			writeModelsJson({
				anthropic: providerConfig("https://proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(getModelsForProvider(registry, "anthropic").some(m => m.id === "claude-custom")).toBe(true);

			// Remove custom models and refresh
			writeModelsJson({});
			await registry.refresh("offline");

			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some(m => m.id === "claude-custom")).toBe(false);
			expect(anthropicModels.some(m => m.id.includes("claude"))).toBe(true);
		});
	});

	describe("thinking metadata normalization", () => {
		test("custom models preserve explicit thinking", () => {
			const thinking: ThinkingConfig = {
				mode: "anthropic-adaptive",
				minLevel: Effort.Minimal,
				maxLevel: Effort.High,
				levels: [Effort.Minimal, Effort.High],
			};

			writeModelsJson({
				anthropic: providerConfig("https://my-proxy.example.com/v1", [
					{ id: "claude-custom", reasoning: true, thinking },
				]),
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = getModelsForProvider(registry, "anthropic").find(m => m.id === "claude-custom");

			expect(model?.thinking).toEqual(thinking);
		});

		test("model overrides can replace canonical thinking metadata", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							thinking: { mode: "budget", minLevel: Effort.Low, maxLevel: Effort.Medium },
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = getModelsForProvider(registry, "openrouter").find(m => m.id === "anthropic/claude-sonnet-4");

			expect(model?.thinking).toEqual({
				mode: "budget",
				minLevel: Effort.Low,
				maxLevel: Effort.Medium,
			});
		});
	});

	describe("modelOverrides (per-model customization)", () => {
		test("model override applies to a single built-in model", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Custom Sonnet Name",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");
			expect(sonnet?.name).toBe("Custom Sonnet Name");

			// Other models should be unchanged
			const opus = models.find(m => m.id === "anthropic/claude-opus-4");
			expect(opus?.name).not.toBe("Custom Sonnet Name");
		});

		test("model override with compat.openRouterRouting", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: {
								openRouterRouting: { only: ["amazon-bedrock"] },
							},
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");
			const compat = sonnet?.compat as OpenAICompat | undefined;
			expect(compat?.openRouterRouting).toEqual({ only: ["amazon-bedrock"] });
		});

		test("model override deep merges compat settings", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: {
								openRouterRouting: { order: ["anthropic", "together"] },
							},
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");

			const compat = sonnet?.compat as OpenAICompat | undefined;
			expect(compat?.openRouterRouting).toEqual({ order: ["anthropic", "together"] });
		});

		test("model override merges compat.extraBody across provider+model", () => {
			writeRawModelsJson({
				openrouter: {
					compat: {
						extraBody: {
							gateway: "default-gateway",
							controller: "provider-controller",
						},
					},
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: {
								extraBody: {
									controller: "model-controller",
								},
							},
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");

			const compat = sonnet?.compat as OpenAICompat | undefined;
			expect(compat?.extraBody).toEqual({ gateway: "default-gateway", controller: "model-controller" });
		});

		test("multiple model overrides on same provider", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							compat: { openRouterRouting: { only: ["amazon-bedrock"] } },
						},
						"anthropic/claude-opus-4": {
							compat: { openRouterRouting: { only: ["anthropic"] } },
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");
			const opus = models.find(m => m.id === "anthropic/claude-opus-4");

			const sonnetCompat = sonnet?.compat as OpenAICompat | undefined;
			const opusCompat = opus?.compat as OpenAICompat | undefined;
			expect(sonnetCompat?.openRouterRouting).toEqual({ only: ["amazon-bedrock"] });
			expect(opusCompat?.openRouterRouting).toEqual({ only: ["anthropic"] });
		});

		test("model override combined with baseUrl override", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Proxied Sonnet",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");

			// Both overrides should apply
			expect(sonnet?.baseUrl).toBe("https://my-proxy.example.com/v1");
			expect(sonnet?.name).toBe("Proxied Sonnet");

			// Other models should have the baseUrl but not the name override
			const opus = models.find(m => m.id === "anthropic/claude-opus-4");
			expect(opus?.baseUrl).toBe("https://my-proxy.example.com/v1");
			expect(opus?.name).not.toBe("Proxied Sonnet");
		});

		test("model override for non-existent model ID is ignored", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"nonexistent/model-id": {
							name: "This should not appear",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			// Should not create a new model
			expect(models.find(m => m.id === "nonexistent/model-id")).toBeUndefined();
			// Should not crash or show error
			expect(registry.getError()).toBeUndefined();
		});

		test("model override can change cost fields partially", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							cost: { input: 99 },
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");

			// Input cost should be overridden
			expect(sonnet?.cost.input).toBe(99);
			// Other cost fields should be preserved from built-in
			expect(sonnet?.cost.output).toBeGreaterThan(0);
		});

		test("cost override suppresses inherited long-context pricing tiers", () => {
			writeRawModelsJson({
				"custom-quicksilver": {
					baseUrl: "https://api.quicksilverpro.io/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", input: ["text", "image"] }],
					modelOverrides: {
						"gpt-6.2-sol": {
							cost: { input: 3, output: 20, cacheRead: 0.5, cacheWrite: 6 },
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("custom-quicksilver", "gpt-6.2-sol");
			expect(model?.cost).toEqual({ input: 3, output: 20, cacheRead: 0.5, cacheWrite: 6 });
			expect(model?.longContextPricing).toBeUndefined();
			expect(model?.longContextPricingTiers).toBeUndefined();

			const totalAtInput = (input: number) =>
				calculateCost(model!, {
					input,
					cacheRead: 0,
					cacheWrite: 0,
					output: 1000,
					totalTokens: input + 1000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				}).total;
			expect(totalAtInput(300_000)).toBeCloseTo((300_000 * 3 + 1000 * 20) / 1_000_000, 9);
		});

		test("model override can add headers", () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							headers: { "X-Custom-Model-Header": "value" },
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");
			const sonnet = models.find(m => m.id === "anthropic/claude-sonnet-4");

			expect(sonnet?.headers?.["X-Custom-Model-Header"]).toBe("value");
		});

		test("refresh() picks up model override changes", async () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "First Name",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(
				getModelsForProvider(registry, "openrouter").find(m => m.id === "anthropic/claude-sonnet-4")?.name,
			).toBe("First Name");

			// Update and refresh
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Second Name",
						},
					},
				},
			});
			await registry.refresh("offline");

			expect(
				getModelsForProvider(registry, "openrouter").find(m => m.id === "anthropic/claude-sonnet-4")?.name,
			).toBe("Second Name");
		});

		test("removing model override restores built-in values", async () => {
			writeRawModelsJson({
				openrouter: {
					modelOverrides: {
						"anthropic/claude-sonnet-4": {
							name: "Custom Name",
						},
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const customName = getModelsForProvider(registry, "openrouter").find(
				m => m.id === "anthropic/claude-sonnet-4",
			)?.name;
			expect(customName).toBe("Custom Name");

			// Remove override and refresh
			writeRawModelsJson({});
			await registry.refresh("offline");

			const restoredName = getModelsForProvider(registry, "openrouter").find(
				m => m.id === "anthropic/claude-sonnet-4",
			)?.name;
			expect(restoredName).not.toBe("Custom Name");
		});
	});

	describe("Anthropic credential import endpoint alignment", () => {
		test("binds imported Claude OAuth to the configured models.yml endpoint ahead of environment", async () => {
			const configuredUrl = "https://configured.example/v1";
			await Bun.write(modelsJsonPath, JSON.stringify({ providers: { anthropic: { baseUrl: configuredUrl } } }));
			const importHome = path.join(tempDir, "claude-import-home");
			fs.mkdirSync(path.join(importHome, ".claude"), { recursive: true });
			await Bun.write(
				path.join(importHome, ".claude", ".credentials.json"),
				JSON.stringify({
					claudeAiOauth: {
						accessToken: "imported-access",
						refreshToken: "imported-refresh",
						expiresAt: Date.now() + 3_600_000,
					},
				}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				expect(registry.getCredentialBaseUrl("anthropic")).toBe(configuredUrl);
				const result = await runExternalCredentialAutoImport({
					authStorage,
					discoveryOptions: {
						homeDir: importHome,
						env: { ANTHROPIC_BASE_URL: "https://env.example/v1" },
						platform: "linux",
					},
					trigger: "setup-cli",
					resolveAnthropicCredentialBaseUrl: () => registry.getCredentialBaseUrl("anthropic"),
				});
				expect(result.imported).toHaveLength(1);
				expect(authStorage.get("anthropic")).toMatchObject({
					type: "oauth",
					access: "imported-access",
					origin: "https://configured.example",
				});
				const model = registry.find("anthropic", "claude-sonnet-4-5");
				expect(model).toBeDefined();
				expect(await registry.getApiKey(model!)).toBe("imported-access");
			} finally {
				await registry.dispose();
			}
		});

		test("binds imported Claude OAuth to the openaiCompat endpoint and resolves it at runtime", async () => {
			const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
			const compatOrigin = "https://compat.anthropic.example";
			const compatBaseUrl = `${compatOrigin}/compat`;
			await Bun.write(
				modelsJsonPath,
				JSON.stringify({ providers: { anthropic: { openaiCompat: { baseUrl: compatBaseUrl } } } }),
			);
			const importHome = path.join(tempDir, "claude-compat-import-home");
			fs.mkdirSync(path.join(importHome, ".claude"), { recursive: true });
			await Bun.write(
				path.join(importHome, ".claude", ".credentials.json"),
				JSON.stringify({
					claudeAiOauth: {
						accessToken: "compat-access",
						refreshToken: "compat-refresh",
						expiresAt: Date.now() + 3_600_000,
					},
				}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				const baseUrl = resolveEffectiveAnthropicCredentialBaseUrl(modelsJsonPath);
				expect(baseUrl).toBe(`${compatBaseUrl}/v1`);
				expect(registry.getCredentialBaseUrl("anthropic")).toBe(baseUrl);
				const result = await runExternalCredentialAutoImport({
					authStorage,
					discoveryOptions: { homeDir: importHome, env: {}, platform: "linux" },
					trigger: "setup-cli",
					resolveAnthropicCredentialBaseUrl: () => baseUrl,
				});
				expect(result.imported).toHaveLength(1);
				expect(authStorage.get("anthropic")).toMatchObject({
					type: "oauth",
					access: "compat-access",
					origin: compatOrigin,
				});
				const model = registry.find("anthropic", "claude-sonnet-4-5");
				expect(model).toBeDefined();
				expect(new URL(model!.baseUrl).origin).toBe(compatOrigin);
				expect(await registry.getApiKey(model!)).toBe("compat-access");
			} finally {
				restoreBaseUrl();
				await registry.dispose();
			}
		});

		test("rejects Claude OAuth import when an Anthropic model uses a different origin", async () => {
			const configuredUrl = "https://api.anthropic.com/v1";
			const modelUrl = "https://proxy.anthropic.example/v1";
			await Bun.write(
				modelsJsonPath,
				JSON.stringify({
					providers: {
						anthropic: {
							baseUrl: configuredUrl,
							api: "anthropic-messages",
							apiKeyEnv: "ANTHROPIC_PROXY_KEY",
							models: [{ id: "claude-proxy", baseUrl: modelUrl }],
						},
					},
				}),
			);
			const importHome = path.join(tempDir, "claude-mismatched-model-home");
			fs.mkdirSync(path.join(importHome, ".claude"), { recursive: true });
			await Bun.write(
				path.join(importHome, ".claude", ".credentials.json"),
				JSON.stringify({
					claudeAiOauth: {
						accessToken: "mismatched-access",
						refreshToken: "mismatched-refresh",
						expiresAt: Date.now() + 3_600_000,
					},
				}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				expect(registry.getError()).toBeUndefined();
				expect(registry.find("anthropic", "claude-proxy")?.baseUrl).toBe(modelUrl);
				expect(registry.getCredentialBaseUrl("anthropic")).toBeUndefined();
				const baseUrl = resolveEffectiveAnthropicCredentialBaseUrl(modelsJsonPath);
				expect(baseUrl).toBeUndefined();
				const result = await runExternalCredentialAutoImport({
					authStorage,
					discoveryOptions: { homeDir: importHome, env: {}, platform: "linux" },
					trigger: "setup-cli",
					resolveAnthropicCredentialBaseUrl: () => baseUrl,
				});
				expect(result.imported).toHaveLength(0);
				expect(result.discovery?.skipped).toEqual([
					expect.objectContaining({
						reason: expect.stringContaining("Anthropic credential endpoint is unavailable or ambiguous"),
					}),
				]);
				expect(authStorage.get("anthropic")).toBeUndefined();
			} finally {
				await registry.dispose();
			}
		});

		test("keeps the configured Anthropic endpoint when model-level URLs share its origin", async () => {
			const configuredUrl = "https://proxy.anthropic.example/v1";
			await Bun.write(
				modelsJsonPath,
				JSON.stringify({
					providers: {
						anthropic: {
							baseUrl: configuredUrl,
							api: "anthropic-messages",
							apiKeyEnv: "ANTHROPIC_PROXY_KEY",
							models: [{ id: "claude-proxy", baseUrl: "https://proxy.anthropic.example/beta/v1" }],
						},
					},
				}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				expect(registry.getError()).toBeUndefined();
				expect(resolveEffectiveAnthropicCredentialBaseUrl(modelsJsonPath)).toBe(configuredUrl);
				expect(registry.getCredentialBaseUrl("anthropic")).toBe(configuredUrl);
			} finally {
				await registry.dispose();
			}
		});
	});

	describe("Kiro OAuth region alignment", () => {
		test("discovers and retrieves an imported social token when API and OAuth regions differ", async () => {
			const restoreApiRegion = setEnvForTest("KIRO_API_REGION", "eu-west-3");
			const restoreRegion = setEnvForTest("KIRO_REGION", "ap-northeast-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			try {
				const importHome = path.join(tempDir, "kiro-import-home");
				const databasePath = path.join(importHome, "kiro-cli", "data.sqlite3");
				fs.mkdirSync(path.dirname(databasePath), { recursive: true });
				const database = new Database(databasePath);
				try {
					database.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
					database.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(
						"kirocli:social:token",
						JSON.stringify({
							access_token: "social-access",
							refresh_token: "social-refresh",
							expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
							profile_arn: "arn:aws:codewhisperer:ap-northeast-1:123456789012:profile/social",
							provider: "github",
						}),
					);
				} finally {
					database.close();
				}
				const discovery = await discoverExternalCredentials({
					homeDir: importHome,
					env: {},
					platform: "linux",
					kiroCliDatabasePath: databasePath,
				});
				expect(discovery.importable[0]?.credential.origin).toBe(
					"https://codewhisperer.ap-northeast-1.amazonaws.com",
				);
				const imported = await runExternalCredentialAutoImport({
					authStorage,
					discover: async () => discovery,
					trigger: "startup",
				});
				expect(imported.imported).toHaveLength(1);

				let discoveryRequest: { url: string; authorization: string | null } | undefined;
				using _hook = hookFetch((input, init) => {
					const url = input instanceof Request ? input.url : String(input);
					if (url === "https://codewhisperer.ap-northeast-1.amazonaws.com/") {
						discoveryRequest = {
							url,
							authorization: new Headers(init?.headers).get("Authorization"),
						};
						return new Response(
							JSON.stringify({ models: [{ modelId: "discovery-only", modelName: "Discovery Only" }] }),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}
					throw new Error(`Unexpected URL: ${url}`);
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				try {
					// The bundled static fallback model has an OAuth-region-independent URL; its credential
					// lookup must still align with the effective OAuth region.
					const bundled = registry.find("kiro", "auto");
					expect(bundled?.baseUrl).toBe("https://q.us-east-1.amazonaws.com/");
					const bundledKey = await registry.getApiKey(bundled!);
					expect(JSON.parse(bundledKey!)).toMatchObject({ token: "social-access" });

					await registry.refreshProvider("kiro", "online");
					expect(discoveryRequest).toEqual({
						url: "https://codewhisperer.ap-northeast-1.amazonaws.com/",
						authorization: "Bearer social-access",
					});
					const staticFallback = registry.find("kiro", "auto");
					expect(staticFallback?.baseUrl).toBe("https://codewhisperer.ap-northeast-1.amazonaws.com/");
					const dynamic = registry.find("kiro", "discovery-only");
					expect(dynamic?.baseUrl).toBe("https://codewhisperer.ap-northeast-1.amazonaws.com/");
					const key = await registry.getApiKey(dynamic!);
					expect(JSON.parse(key!)).toMatchObject({ token: "social-access" });
				} finally {
					await registry.dispose();
				}
			} finally {
				restoreBaseUrl();
				restoreRegion();
				restoreApiRegion();
			}
		});

		test("honors an explicit API-key selector when the session selects OAuth", async () => {
			const restoreApiRegion = setEnvForTest("KIRO_API_REGION", "eu-west-3");
			const restoreRegion = setEnvForTest("KIRO_REGION", "ap-northeast-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			const restoreApiKey = unsetEnvForTest("KIRO_API_KEY");
			const sessionId = "kiro-explicit-api-key-session";
			let registry: ModelRegistry | undefined;
			try {
				const apiKeyOrigin = "https://q.eu-west-3.amazonaws.com";
				const oauthOrigin = "https://codewhisperer.ap-northeast-1.amazonaws.com";
				await Bun.write(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							kiro: {
								baseUrl: `${apiKeyOrigin}/`,
								api: "kiro-codewhisperer-stream",
								credential: "store",
								models: [{ id: "auto", baseUrl: `${apiKeyOrigin}/` }],
							},
						},
					}),
				);
				await authStorage.set("kiro", [
					{ type: "api_key", key: "ksk_explicit_api_key", origin: apiKeyOrigin },
					{
						type: "oauth",
						access: "social-access",
						refresh: "social-refresh",
						expires: Date.now() + 60 * 60 * 1000,
						email: "social@example.com",
						origin: oauthOrigin,
					},
				]);
				const rows = authStorage.exportSnapshot().credentials.filter(row => row.provider === "kiro");
				const apiKeyRow = rows.find(row => row.credential.type === "api_key");
				const oauthRow = rows.find(row => row.credential.type === "oauth");
				if (!apiKeyRow || !oauthRow) throw new Error("expected Kiro API-key and OAuth rows");
				const apiKeySelector = { kind: "id" as const, value: String(apiKeyRow.id) };
				const oauthSelector = { kind: "id" as const, value: String(oauthRow.id) };

				authStorage.acquireCredentialScope(sessionId);
				authStorage.setSessionCredentialSelector(sessionId, "kiro", oauthSelector);
				expect(authStorage.getEffectiveCredentialType("kiro", sessionId)).toBe("oauth");

				registry = new ModelRegistry(authStorage, modelsJsonPath);
				const bundled = registry.find("kiro", "auto");
				if (!bundled) throw new Error("expected bundled Kiro model");
				const model = { ...bundled, baseUrl: `${apiKeyOrigin}/` };

				await expect(registry.getApiKey(model, sessionId, { credentialSelector: apiKeySelector })).resolves.toBe(
					"ksk_explicit_api_key",
				);
				await expect(
					registry.getApiKeyWithCredentialRowId(model, sessionId, { credentialSelector: apiKeySelector }),
				).resolves.toEqual({ apiKey: "ksk_explicit_api_key", credentialRowId: apiKeyRow.id });
				await expect(
					registry.getApiKeyForProvider("kiro", sessionId, undefined, { credentialSelector: apiKeySelector }),
				).resolves.toBe("ksk_explicit_api_key");
				await expect(
					registry.getApiKeyForProviderWithCredentialRowId("kiro", sessionId, undefined, {
						credentialSelector: apiKeySelector,
					}),
				).resolves.toEqual({ apiKey: "ksk_explicit_api_key", credentialRowId: apiKeyRow.id });
				const oauthKey = await registry.getApiKey(model, sessionId, { credentialSelector: oauthSelector });
				expect(JSON.parse(oauthKey!)).toMatchObject({ token: "social-access" });

				await expect(
					registry.getApiKeyForProvider("kiro", sessionId, `${oauthOrigin}/`, {
						credentialSelector: apiKeySelector,
					}),
				).resolves.toBeUndefined();
				await expect(
					registry.getApiKey({ ...model, baseUrl: `${oauthOrigin}/` }, sessionId, {
						credentialSelector: apiKeySelector,
					}),
				).resolves.toBeUndefined();
			} finally {
				authStorage.releaseCredentialScope(sessionId);
				await registry?.dispose();
				restoreApiKey();
				restoreBaseUrl();
				restoreRegion();
				restoreApiRegion();
			}
		});

		test("rejects a Kiro API-key model destination in another region", async () => {
			const restoreApiRegion = setEnvForTest("KIRO_API_REGION", "us-east-1");
			const restoreRegion = setEnvForTest("KIRO_REGION", "us-east-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			const restoreApiKey = unsetEnvForTest("KIRO_API_KEY");
			try {
				const apiOrigin = "https://q.us-east-1.amazonaws.com";
				const modelUrl = "https://q.eu-west-3.amazonaws.com/";
				await Bun.write(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							kiro: {
								baseUrl: `${apiOrigin}/`,
								api: "kiro-codewhisperer-stream",
								credential: "store",
								models: [{ id: "kiro-eu-model", baseUrl: modelUrl }],
							},
						},
					}),
				);
				await authStorage.set("kiro", { type: "api_key", key: "ksk_region_bound", origin: apiOrigin });
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					expect(registry.getError()).toBeUndefined();
					const model = registry.find("kiro", "kiro-eu-model");
					expect(model?.baseUrl).toBe(modelUrl);
					expect(registry.getCredentialBaseUrl("kiro", { credentialType: "api_key" })).toBeUndefined();
					await expect(registry.getApiKey(model!)).resolves.toBeUndefined();
				} finally {
					await registry.dispose();
				}
			} finally {
				restoreApiKey();
				restoreBaseUrl();
				restoreRegion();
				restoreApiRegion();
			}
		});

		test("binds Kiro API-key enrollment when the active OAuth catalog uses OAuth hosts", async () => {
			const restoreApiRegion = setEnvForTest("KIRO_API_REGION", "us-east-1");
			const restoreRegion = setEnvForTest("KIRO_REGION", "us-east-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			const restoreApiKey = unsetEnvForTest("KIRO_API_KEY");
			try {
				const apiOrigin = "https://q.us-east-1.amazonaws.com";
				const oauthOrigin = "https://codewhisperer.us-east-1.amazonaws.com";
				await Bun.write(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							kiro: {
								baseUrl: `${apiOrigin}/`,
								api: "kiro-codewhisperer-stream",
								credential: "store",
								models: [{ id: "auto", baseUrl: `${oauthOrigin}/` }],
							},
						},
					}),
				);
				await authStorage.set("kiro", {
					type: "oauth",
					access: "social-access",
					refresh: "social-refresh",
					expires: Date.now() + 3_600_000,
					origin: oauthOrigin,
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					expect(registry.getError()).toBeUndefined();
					expect(registry.getCredentialBaseUrl("kiro", { credentialType: "api_key" })).toBe(`${apiOrigin}/`);
				} finally {
					await registry.dispose();
				}
			} finally {
				restoreApiKey();
				restoreBaseUrl();
				restoreRegion();
				restoreApiRegion();
			}
		});

		test("keeps a Kiro API-key destination when model URLs share its origin", async () => {
			const restoreApiRegion = setEnvForTest("KIRO_API_REGION", "us-east-1");
			const restoreRegion = setEnvForTest("KIRO_REGION", "us-east-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			const restoreApiKey = unsetEnvForTest("KIRO_API_KEY");
			try {
				const apiOrigin = "https://q.us-east-1.amazonaws.com";
				await Bun.write(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							kiro: {
								baseUrl: `${apiOrigin}/`,
								api: "kiro-codewhisperer-stream",
								credential: "store",
								models: [{ id: "kiro-us-model", baseUrl: `${apiOrigin}/` }],
							},
						},
					}),
				);
				await authStorage.set("kiro", { type: "api_key", key: "ksk_region_bound", origin: apiOrigin });
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					expect(registry.getCredentialBaseUrl("kiro", { credentialType: "api_key" })).toBe(`${apiOrigin}/`);
					const model = registry.find("kiro", "kiro-us-model");
					await expect(registry.getApiKey(model!)).resolves.toBe("ksk_region_bound");
				} finally {
					await registry.dispose();
				}
			} finally {
				restoreApiKey();
				restoreBaseUrl();
				restoreRegion();
				restoreApiRegion();
			}
		});

		test("allows the Kiro OAuth host pair only for the same region", async () => {
			const restoreRegion = setEnvForTest("KIRO_REGION", "us-east-1");
			const restoreBaseUrl = unsetEnvForTest("KIRO_BASE_URL");
			const restoreApiKey = unsetEnvForTest("KIRO_API_KEY");
			try {
				const apiOrigin = "https://q.us-east-1.amazonaws.com";
				await Bun.write(
					modelsJsonPath,
					JSON.stringify({
						providers: {
							kiro: {
								baseUrl: `${apiOrigin}/`,
								api: "kiro-codewhisperer-stream",
								credential: "store",
								models: [{ id: "kiro-oauth-model", baseUrl: `${apiOrigin}/` }],
							},
						},
					}),
				);
				await authStorage.set("kiro", {
					type: "oauth",
					access: "oauth-access",
					refresh: "oauth-refresh",
					expires: Date.now() + 3_600_000,
					origin: apiOrigin,
				});
				let registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					// The configured q host resolves through the same-region CodeWhisperer endpoint.
					expect(registry.getCredentialBaseUrl("kiro", { credentialType: "oauth" })).toBe(`${apiOrigin}/`);
				} finally {
					await registry.dispose();
				}
				const restoreOtherRegion = setEnvForTest("KIRO_REGION", "eu-west-1");
				registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					// A different OAuth region would send lookups to a host the q-host credential cannot serve.
					expect(registry.getCredentialBaseUrl("kiro", { credentialType: "oauth" })).toBeUndefined();
				} finally {
					restoreOtherRegion();
					await registry.dispose();
				}
			} finally {
				restoreApiKey();
				restoreBaseUrl();
				restoreRegion();
			}
		});
	});

	describe("github-copilot oauth endpoint alignment", () => {
		const account = (name: string) => ({
			type: "oauth" as const,
			access: `ghu_${name}_token`,
			refresh: `ghu_${name}_refresh`,
			expires: Date.now() + 60 * 60 * 1000,
			email: `${name}@example.test`,
		});

		const liveChatRows = [
			{
				id: "gpt-6-luna",
				supported_endpoints: ["/chat/completions"],
				capabilities: { supports: { reasoning_effort: ["none", "low", "high"] } },
			},
			{
				id: "gpt-6-nova",
				supported_endpoints: ["/chat/completions"],
				capabilities: { supports: { reasoning_effort: ["low", "high"] } },
			},
		];

		function availableCopilotModels(registry: ModelRegistry, scope: string) {
			return registry
				.getAvailable(scope)
				.filter(model => model.provider === "github-copilot")
				.sort((left, right) => left.id.localeCompare(right.id));
		}

		function bundledCopilotIds() {
			return getBundledModels("github-copilot")
				.map(model => model.id)
				.sort((left, right) => left.localeCompare(right));
		}

		function copilotThinkingSnapshot(registry: ModelRegistry, scope: string) {
			return availableCopilotModels(registry, scope).map(model => ({
				id: model.id,
				levels: getSelectableThinkingLevels(model),
			}));
		}

		test("getApiKey does not mutate bundled github-copilot baseUrl", async () => {
			await authStorage.set("github-copilot", [
				{
					type: "oauth",
					access: "ghu_individual_token_123",
					refresh: "ghu_individual_token_123",
					expires: Date.now() + 60_000,
				},
				{
					type: "oauth",
					access: "ghu_enterprise_token_456",
					refresh: "ghu_enterprise_token_456",
					expires: Date.now() + 60_000,
					enterpriseUrl: "ghe.example.com",
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("github-copilot", "gpt-4o");
			expect(model).toBeDefined();
			if (!model) throw new Error("Expected github-copilot/gpt-4o model");

			const initialBaseUrl = model.baseUrl;
			const firstApiKey = await registry.getApiKey(model);
			expect(firstApiKey).toBeDefined();
			const firstParsed = JSON.parse(firstApiKey!) as { token?: string; enterpriseUrl?: string };
			expect(firstParsed.token).toBe("ghu_individual_token_123");
			expect(firstParsed.enterpriseUrl).toBeUndefined();
			const secondApiKey = await registry.getApiKey(model);
			expect(secondApiKey).toBeDefined();
			const secondParsed = JSON.parse(secondApiKey!) as { token?: string; enterpriseUrl?: string };
			expect(secondParsed.token).toBe("ghu_enterprise_token_456");
			expect(secondParsed.enterpriseUrl).toBe("ghe.example.com");
			expect(model.baseUrl).toBe(initialBaseUrl);
		});

		test("refreshProvider uses enterprise Copilot discovery host for peeked credentials", async () => {
			await authStorage.set("github-copilot", [
				{
					type: "oauth",
					access: "ghu_enterprise_token_456",
					refresh: "ghu_enterprise_token_456",
					// Keep endpoint routing independent of the 60-second refresh skew window.
					expires: Date.now() + 60 * 60 * 1000,
					enterpriseUrl: "ghe.example.com",
				},
			]);

			const requestedUrls: string[] = [];
			using _hook = hookFetch((input: string | URL | Request, init?: RequestInit) => {
				const url = input instanceof Request ? input.url : String(input);
				requestedUrls.push(url);
				if (url === "https://copilot-api.ghe.example.com/models") {
					const authHeader =
						input instanceof Request
							? input.headers.get("Authorization")
							: new Headers(init?.headers).get("Authorization");
					expect(authHeader).toBe("Bearer ghu_enterprise_token_456");
					return new Response(
						JSON.stringify({
							data: [
								{
									id: "gpt-5-mini",
									name: "GPT-5 mini",
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("github-copilot", "online");
			expect(requestedUrls).toContain("https://copilot-api.ghe.example.com/models");
			expect(requestedUrls).not.toContain("https://api.githubcopilot.com/models");
		});

		test("caches and reloads the live Copilot chat catalog per OAuth scope", async () => {
			await authStorage.set("github-copilot", account("first"));
			const scope = "copilot-live-chat";
			const requested: string[] = [];
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				requested.push(url);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				return Response.json({ data: liveChatRows });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider("github-copilot", "online", scope);
			const online = copilotThinkingSnapshot(registry, scope);
			expect(online).toEqual([
				{ id: "gpt-6-luna", levels: ["off", Effort.Low, Effort.High] },
				{ id: "gpt-6-nova", levels: [Effort.Low, Effort.High] },
			]);
			expect(registry.find("github-copilot", "gpt-6-astra")?.id).toBe("gpt-6-astra");
			const options = { allowMissingCredential: true };
			expect(registry.getCurrentModelRow("github-copilot", "gpt-6-astra", scope, options)).toBeUndefined();
			expect(
				registry.getCredentialDiagnosticRow(registry.find("github-copilot", "gpt-6-astra")!, scope),
			).toBeUndefined();
			expect(registry.getCurrentModelRow("github-copilot", "gpt-6-luna", scope, options)?.id).toBe("gpt-6-luna");
			expect(requested).toHaveLength(1);

			const reloaded = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await reloaded.refresh("offline", scope);
			expect(copilotThinkingSnapshot(reloaded, scope)).toEqual(online);
			// The first dispatch pins the previously unpinned OAuth row.
			await reloaded.getApiKeyForProvider("github-copilot", scope);
			await reloaded.refreshProvider("github-copilot", "online-if-uncached", scope);
			expect(copilotThinkingSnapshot(reloaded, scope)).toEqual(online);
			expect(requested).toHaveLength(1);
		});

		test("keeps the live Copilot catalog after a failed online refresh and restores it offline", async () => {
			await authStorage.set("github-copilot", account("first"));
			const scope = "copilot-failed-refresh";
			let fetches = 0;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				fetches += 1;
				return fetches === 1
					? Response.json({ data: liveChatRows })
					: new Response("upstream unavailable", { status: 503 });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider("github-copilot", "online", scope);
			const online = copilotThinkingSnapshot(registry, scope);
			expect(online).toEqual([
				{ id: "gpt-6-luna", levels: ["off", Effort.Low, Effort.High] },
				{ id: "gpt-6-nova", levels: [Effort.Low, Effort.High] },
			]);

			await registry.refreshProvider("github-copilot", "online", scope);
			expect(fetches).toBe(2);
			expect(copilotThinkingSnapshot(registry, scope)).toEqual(online);

			const reloaded = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await reloaded.refresh("offline", scope);
			expect(copilotThinkingSnapshot(reloaded, scope)).toEqual(online);
			expect(fetches).toBe(2);
		});

		test("does not reuse another OAuth account's live Copilot catalog offline", async () => {
			await authStorage.set("github-copilot", account("first"));
			const scope = "copilot-account-switch";
			let fetches = 0;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				fetches += 1;
				return Response.json({ data: liveChatRows });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider("github-copilot", "online", scope);
			expect(availableCopilotModels(registry, scope).map(model => model.id)).toEqual(["gpt-6-luna", "gpt-6-nova"]);

			await authStorage.set("github-copilot", account("second"));
			const reloaded = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await reloaded.refresh("offline", scope);
			const ids = availableCopilotModels(reloaded, scope).map(model => model.id);
			expect(ids).toEqual(bundledCopilotIds());
			expect(ids).toContain("gpt-6-astra");
			expect(ids).not.toContain("gpt-6-nova");
			expect(fetches).toBe(1);
		});

		test("preserves explicit user github-copilot models across live discovery", async () => {
			writeRawModelsJson({
				"github-copilot": {
					baseUrl: "https://api.githubcopilot.com",
					credential: "store",
					// An OpenAI-family custom model opts into generic /v1/models discovery instead.
					models: [{ id: "user-copilot-chat", name: "User Copilot Chat", api: "anthropic-messages" }],
				},
			});
			await authStorage.set("github-copilot", { ...account("first"), origin: "https://api.githubcopilot.com" });
			const scope = "copilot-explicit-user-model";
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				return Response.json({ data: liveChatRows });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			expect(registry.getError()).toBeUndefined();
			await registry.refreshProvider("github-copilot", "online", scope);
			expect(availableCopilotModels(registry, scope).map(model => model.id)).toEqual([
				"gpt-6-luna",
				"gpt-6-nova",
				"user-copilot-chat",
			]);
		});

		for (const outcome of ["empty", "failure", "non-chat"] as const) {
			test(`keeps the bundled github-copilot catalog after initial ${outcome} discovery`, async () => {
				await authStorage.set("github-copilot", account("first"));
				const scope = `copilot-initial-${outcome}`;
				let fetches = 0;
				using _hook = hookFetch(input => {
					const url = input instanceof Request ? input.url : String(input);
					if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
					fetches += 1;
					if (outcome === "failure") return new Response("upstream unavailable", { status: 503 });
					const data = outcome === "empty" ? [] : [{ id: "embedding", capabilities: { type: "embeddings" } }];
					return Response.json({ data });
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, {
					automaticRefresh: false,
				});
				await registry.refreshProvider("github-copilot", "online", scope);
				expect(fetches).toBe(1);
				expect(availableCopilotModels(registry, scope).map(model => model.id)).toEqual(bundledCopilotIds());
			});
		}

		test("a session switching OAuth rows sees static objects until its own Copilot inventory arrives", async () => {
			const provider = "github-copilot";
			const scope = "switch-copilot";
			await authStorage.set(provider, [account("first"), account("second")]);
			using _hook = hookFetch(() => Response.json({ data: liveChatRows }));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			const fallback = copilotThinkingSnapshot(registry, scope);
			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "first@example.test" });
			await registry.refreshProvider(provider, "online", scope);
			expect(availableCopilotModels(registry, scope)).toHaveLength(2);
			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });
			expect(copilotThinkingSnapshot(registry, scope)).toEqual(fallback);
			const selected = availableCopilotModels(registry, scope).find(model => model.id === "gpt-6-luna");
			if (!selected) throw new Error("Expected a static Copilot fallback");
			expect(selected.api).toBe("openai-responses");
			expect(registry.isCatalogModel(selected)).toBe(true);
			expect(registry.isCatalogModel({ ...selected })).toBe(false);
			expect(registry.find(provider, selected.id, scope)).toBe(selected);
			expect(registry.getCurrentModelRow(provider, selected.id, scope)).toBe(selected);
			await registry.refreshProvider(provider, "offline", scope);
			expect(registry.isCatalogModel(selected)).toBe(true);
			expect(copilotThinkingSnapshot(registry, scope)).toEqual(fallback);
		});

		test("an offline reload adopts a newer Copilot inventory written by a second registry", async () => {
			await authStorage.set("github-copilot", account("first"));
			const scope = "shared-copilot-cache";
			let rows = liveChatRows;
			using _hook = hookFetch(() => Response.json({ data: rows }));
			const first = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			const second = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await first.refreshProvider("github-copilot", "online", scope);
			expect(availableCopilotModels(first, scope)).toHaveLength(2);
			rows = liveChatRows.slice(1);
			await second.refreshProvider("github-copilot", "online", scope);
			await first.refreshProvider("github-copilot", "offline", scope);
			expect(availableCopilotModels(first, scope).map(model => model.id)).toEqual(["gpt-6-nova"]);
		});

		for (const data of [[], [{ id: "embedding", capabilities: { type: "embeddings" } }]]) {
			test(`restores the static catalog after a Copilot response with ${data.length} non-chat rows`, async () => {
				await authStorage.set("github-copilot", account("first"));
				const scope = "copilot-empty";
				let initial = true;
				using _hook = hookFetch(() => Response.json({ data: initial ? liveChatRows : data }));
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				const fallback = copilotThinkingSnapshot(registry, scope);
				await registry.refreshProvider("github-copilot", "online", scope);
				expect(availableCopilotModels(registry, scope)).toHaveLength(2);
				initial = false;
				await registry.refreshProvider("github-copilot", "online", scope);
				expect(copilotThinkingSnapshot(registry, scope)).toEqual(fallback);
			});
		}

		test("a switched Copilot session resolves static model levels through picker, canonical, and alias paths", async () => {
			const provider = "github-copilot";
			const scope = "copilot-static-levels-after-switch";
			await authStorage.set(provider, [account("first"), account("second")]);
			using _hook = hookFetch(() => Response.json({ data: liveChatRows }));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });

			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "first@example.test" });
			await registry.refreshProvider(provider, "online", scope);
			expect(availableCopilotModels(registry, scope).map(model => model.id)).toEqual(["gpt-6-luna", "gpt-6-nova"]);

			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });

			const staticLuna = getBundledModels(provider).find(model => model.id === "gpt-6-luna");
			if (!staticLuna) throw new Error("Expected bundled github-copilot/gpt-6-luna");
			expect(staticLuna.api).toBe("openai-responses");
			const staticLevels = getSelectableThinkingLevels(staticLuna);

			const candidates = availableCopilotModels(registry, scope);
			const pickerLuna = candidates.find(model => model.id === "gpt-6-luna");
			if (!pickerLuna) throw new Error("Expected switched picker github-copilot/gpt-6-luna");
			expect(pickerLuna.api).toBe("openai-responses");
			expect(getSelectableThinkingLevels(pickerLuna)).toEqual(staticLevels);

			const scoped = { sessionId: "role", credentialSessionId: scope, availableOnly: true, candidates };
			const batch = registry.getCanonicalModelSelections(scoped).find(entry => entry.model?.id === pickerLuna.id);
			for (const model of [
				registry.resolveCanonicalModel(pickerLuna.id, scoped),
				registry.resolveCanonicalModel(pickerLuna.id, { sessionId: scope }),
				registry.resolveModelByLookupAlias(pickerLuna.id, scoped),
				batch?.model,
			]) {
				expect(model).toMatchObject({
					provider,
					id: pickerLuna.id,
					api: pickerLuna.api,
					thinking: pickerLuna.thinking,
				});
			}
		});

		test("resolves a live-only Copilot model across scoped canonical and alias queries", async () => {
			const provider = "github-copilot";
			const scope = "copilot-live-only";
			await authStorage.set(provider, [account("first"), account("second")]);
			using _hook = hookFetch(() => Response.json({ data: liveChatRows }));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });

			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });
			await registry.refreshProvider(provider, "online", scope);

			const candidates = availableCopilotModels(registry, scope);
			expect(candidates.map(model => model.id)).toEqual(["gpt-6-luna", "gpt-6-nova"]);
			const nova = candidates.find(model => model.id === "gpt-6-nova");
			if (!nova) throw new Error("Expected live github-copilot/gpt-6-nova");
			expect(nova.api).toBe("openai-completions");
			const novaLevels = [Effort.Low, Effort.High];
			expect(getSelectableThinkingLevels(nova)).toEqual(novaLevels);

			const queries: CanonicalModelQueryOptions[] = [
				{ sessionId: scope, availableOnly: true },
				{ sessionId: "role", credentialSessionId: scope, availableOnly: true, candidates },
			];
			for (const query of queries) {
				const variants = registry.getCanonicalVariants(nova.id, query);
				expect(variants.map(variant => variant.model)).toEqual([nova]);
				expect(registry.resolveModelByLookupAlias(nova.id, query)).toEqual(nova);
			}
			expect(registry.resolveModelByLookupAlias(nova.id, { sessionId: "other" })).toBeUndefined();
		});

		test("canonical availability queries read Copilot account evidence once", async () => {
			const provider = "github-copilot";
			const scope = "copilot-availability-once";
			await authStorage.set(provider, [account("first")]);
			using _hook = hookFetch(() => Response.json({ data: liveChatRows }));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider(provider, "online", scope);

			const accountLookups = vi.spyOn(authStorage, "getCopilotDiscoveryAccount");
			try {
				expect(registry.getCanonicalModels({ sessionId: scope, availableOnly: true }).length).toBeGreaterThan(0);
				expect(accountLookups).toHaveBeenCalledTimes(2);

				accountLookups.mockClear();
				expect(
					registry.resolveModelByLookupAlias("gpt-6-luna", { sessionId: scope, availableOnly: true }),
				).toBeDefined();
				expect(accountLookups).toHaveBeenCalledTimes(2);

				accountLookups.mockClear();
				expect(
					registry.getCanonicalVariants("gpt-6-luna", { sessionId: scope, availableOnly: true }),
				).not.toHaveLength(0);
				expect(accountLookups).toHaveBeenCalledTimes(2);
			} finally {
				accountLookups.mockRestore();
			}
		});

		test("unpinned Copilot discovery uses the session's prospective dispatch row", async () => {
			const provider = "github-copilot";
			const baseUrl = "https://api.githubcopilot.com";
			await authStorage.set(provider, [
				account("first"),
				{ ...account("second"), origin: baseUrl, enterpriseUrl: "two.example.test" },
			]);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			const scopes = ["scope-a", "scope-b"];
			const rows = scopes.map(scope => authStorage.getProspectiveCredentialRowId(provider, scope, { baseUrl }));
			expect(rows[0]).not.toBe(rows[1]);
			const probes: string[] = [];
			using _hook = hookFetch((input, init) => {
				const authorization = (input instanceof Request ? input.headers : new Headers(init?.headers)).get(
					"Authorization",
				);
				const id = authorization === "Bearer ghu_second_token" ? "only-second" : "only-first";
				probes.push(id);
				return Response.json({ data: [{ id }] });
			});
			await registry.refreshProvider(provider, "online", "scope-a");
			expect(availableCopilotModels(registry, "scope-b").some(row => row.id === "only-first")).toBe(false);
			await registry.refreshProvider(provider, "online-if-uncached", "scope-b");
			expect(probes).toEqual(["only-first", "only-second"]);
			const models = availableCopilotModels(registry, "scope-b");
			expect(models.map(row => row.id)).toEqual(["only-second"]);
			const dispatch = await registry.getApiKeyWithCredentialRowId(models[0]!, "scope-b");
			expect(dispatch.credentialRowId).toBe(rows[1]);
			expect(JSON.parse(dispatch.apiKey!).enterpriseUrl).toBe("two.example.test");
		});

		test("Copilot accounts sharing a token cannot reuse an enterprise host's catalog", async () => {
			const provider = "github-copilot";
			const scope = "enterprise-switch";
			await authStorage.set(provider, [
				{ ...account("first"), enterpriseUrl: "one.example.test" },
				{ ...account("second"), enterpriseUrl: "two.example.test", access: account("first").access },
			]);
			const hosts: string[] = [];
			using _hook = hookFetch(input => {
				const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
				hosts.push(host);
				return Response.json({ data: [{ id: host.startsWith("copilot-api.one.") ? "only-one" : "only-two" }] });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "first@example.test" });
			await registry.refreshProvider(provider, "online", scope);
			expect(availableCopilotModels(registry, scope).map(row => row.id)).toEqual(["only-one"]);
			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });
			expect(availableCopilotModels(registry, scope).some(row => row.id === "only-one")).toBe(false);
			await registry.refreshProvider(provider, "offline", scope);
			expect(availableCopilotModels(registry, scope).some(row => row.id === "only-one")).toBe(false);
			await registry.refreshProvider(provider, "online-if-uncached", scope);
			expect(hosts).toEqual(["copilot-api.one.example.test", "copilot-api.two.example.test"]);
			expect(availableCopilotModels(registry, scope).map(row => row.id)).toEqual(["only-two"]);
		});

		test("resolves a session-scoped live-only equivalence override across resolver surfaces", async () => {
			const provider = "github-copilot";
			const scope = "copilot-live-only-canonical";
			const canonicalId = "my-canonical-model";
			writeRawModelsConfig({
				equivalence: { overrides: { [`${provider}/gpt-6-nova`]: canonicalId } },
			});
			await Settings.init({
				inMemory: true,
				overrides: {
					enabledModels: [canonicalId],
					modelRoles: { default: canonicalId },
				},
			});
			await authStorage.set(provider, [account("first"), account("second")]);
			using _hook = hookFetch(() => Response.json({ data: liveChatRows }));
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });

			authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });
			await registry.refreshProvider(provider, "online", scope);

			const available = availableCopilotModels(registry, scope);
			const nova = available.find(model => model.id === "gpt-6-nova");
			if (!nova) throw new Error("Expected live github-copilot/gpt-6-nova");

			const scoped = await resolveModelScope([canonicalId], registry, undefined, scope);
			expect(scoped.map(entry => entry.model)).toEqual([nova]);
			expect(resolveAllowedModelsSync(registry, settings, undefined, scope)).toEqual([nova]);
			expect(resolveModelOverride([canonicalId], registry, settings, undefined, undefined, scope).model).toEqual(
				nova,
			);
			expect(resolveRoleSelection(["default"], settings, available, registry, scope)?.model).toEqual(nova);
			const canonical = registry
				.getCanonicalModelSelections({
					sessionId: "role",
					credentialSessionId: scope,
					availableOnly: true,
					candidates: available,
				})
				.find(entry => entry.record.id === canonicalId);
			expect(canonical?.model).toEqual(nova);
		});

		test("keeps runtime OAuth Copilot models after live empty responses and account switches", async () => {
			const provider = "github-copilot";
			const scope = "copilot-runtime-model";
			const sourceId = "test-runtime-copilot-oauth";
			const runtimeModelId = "runtime-copilot-chat";
			await authStorage.set(provider, [account("first"), account("second")]);
			let data = liveChatRows;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				return Response.json({ data });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				registry.registerProvider(
					provider,
					{
						baseUrl: "https://api.githubcopilot.com",
						api: "openai-responses",
						oauth: {
							name: "Runtime Copilot OAuth",
							login: async () => "unused",
						},
						models: [
							{
								id: runtimeModelId,
								name: "Runtime Copilot Chat",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128_000,
								maxTokens: 8_192,
							},
						],
					},
					sourceId,
				);
				expect(registry.find(provider, runtimeModelId)).toBeDefined();

				authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "first@example.test" });
				await registry.refreshProvider(provider, "online", scope);
				expect(availableCopilotModels(registry, scope).map(model => model.id)).toContain(runtimeModelId);

				data = [];
				await registry.refreshProvider(provider, "online", scope);
				expect(registry.resolveCanonicalModel(runtimeModelId, { sessionId: scope, availableOnly: true })?.id).toBe(
					runtimeModelId,
				);
				expect(availableCopilotModels(registry, scope).map(model => model.id)).toContain(runtimeModelId);

				data = liveChatRows;
				await registry.refreshProvider(provider, "online", scope);
				authStorage.switchSessionCredential(provider, scope, { kind: "email", value: "second@example.test" });
				expect(availableCopilotModels(registry, scope).map(model => model.id)).toContain(runtimeModelId);
			} finally {
				registry.clearSourceRegistrations(sourceId);
			}
		});

		test("hides a dynamic Copilot model missing from a later successful response", async () => {
			await authStorage.set("github-copilot", account("first"));
			const scope = "copilot-dynamic-retraction";
			let fetches = 0;
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				fetches += 1;
				return Response.json({ data: fetches === 1 ? liveChatRows : [liveChatRows[0]!] });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider("github-copilot", "online", scope);
			expect(availableCopilotModels(registry, scope).map(model => model.id)).toEqual(["gpt-6-luna", "gpt-6-nova"]);

			await registry.refreshProvider("github-copilot", "online", scope);
			const ids = availableCopilotModels(registry, scope).map(model => model.id);
			expect(ids).toEqual(["gpt-6-luna"]);
			expect(ids).not.toContain("gpt-6-nova");
			expect(ids).not.toContain("gpt-6-astra");
			expect(fetches).toBe(2);
		});
	});

	describe("disabled provider filtering", () => {
		test("getAvailable and getDiscoverableProviders exclude disabled providers from settings", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});
			await authStorage.set("github-copilot", [
				{
					type: "oauth",
					access: "ghu_test_token_for_disabled",
					refresh: "ghu_test_token_for_disabled",
					expires: Date.now() + 60_000,
				},
			]);
			await Settings.init({
				inMemory: true,
				overrides: {
					disabledProviders: ["github-copilot", "ollama"],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.getAvailable().some(model => model.provider === "github-copilot")).toBe(false);
			expect(registry.getDiscoverableProviders()).not.toContain("ollama");
			expect(registry.getActiveProviders().some(provider => provider.provider === "github-copilot")).toBe(false);
			expect(registry.getActiveProviders().some(provider => provider.provider === "ollama")).toBe(false);
		});

		test("refresh skips discovery probes for disabled local providers", async () => {
			// Loopback discovery leaves through the direct loopback transport, so the
			// global fetch hook cannot see it. Watch the endpoint itself; the positive
			// control below proves the observation channel is live when the provider is
			// enabled, so an empty probe list is the disabled guard and not a blind spot.
			discoveryTransport.useDirectTransport();
			const rapidMlxProbes: string[] = [];
			const rapidMlxAuthorizations: (string | null)[] = [];
			const rapidMlxServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					const pathname = new URL(request.url).pathname;
					rapidMlxProbes.push(pathname);
					if (pathname === "/v1/models") {
						rapidMlxAuthorizations.push(request.headers.get("authorization"));
						return Response.json({ data: [{ id: "rapid-mlx-probe-model", context_window: 131_072 }] });
					}
					return new Response("not found", { status: 404 });
				},
			});
			const rapidMlxBaseUrl = `http://127.0.0.1:${rapidMlxServer.port}/v1`;
			const shadowProbes: string[] = [];
			const shadowServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					shadowProbes.push(request.url);
					return Response.json({ data: [{ id: "shadow-endpoint-model" }] });
				},
			});
			// Synthetic conflicting ambient values for the provider under test: these
			// are exactly what credential resolution reads in this process, and the
			// explicit keyless fixture entry must outrank both for the probe.
			const restoreRapidMlxBaseUrl = setEnvForTest("RAPID_MLX_BASE_URL", `http://127.0.0.1:${shadowServer.port}/v1`);
			const restoreRapidMlxApiKey = setEnvForTest("RAPID_MLX_API_KEY", "ambient-rapid-mlx-probe-key");
			try {
				expect($credentialEnv("RAPID_MLX_BASE_URL")).toBe(`http://127.0.0.1:${shadowServer.port}/v1`);
				expect($credentialEnv("RAPID_MLX_API_KEY")).toBe("ambient-rapid-mlx-probe-key");
				// The endpoint is fixture-owned: an explicit keyless provider entry pins
				// the base URL and selects no credentials, so neither an ambient
				// RAPID_MLX_BASE_URL (which credential resolution would otherwise prefer
				// over the environment assignment) nor an ambient RAPID_MLX_API_KEY can
				// redirect or authenticate this probe.
				writeRawModelsJson({
					"rapid-mlx": {
						baseUrl: rapidMlxBaseUrl,
						api: "openai-completions",
						auth: "none",
						discovery: { type: "rapid-mlx" },
					},
				});
				await Settings.init({
					inMemory: true,
					overrides: {
						disabledProviders: ["llama.cpp", "lm-studio", "ollama", "omlx", "rapid-mlx"],
					},
				});
				const requestedUrls: string[] = [];
				using _hook = hookFetch(input => {
					requestedUrls.push(String(input));
					throw new Error(`Unexpected URL: ${String(input)}`);
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh("online");

				const disabledProbeUrls = requestedUrls.filter(
					url =>
						url.includes("127.0.0.1:11434") || url.includes("127.0.0.1:8080") || url.includes("127.0.0.1:1234"),
				);
				expect(disabledProbeUrls).toEqual([]);
				expect(rapidMlxProbes).toEqual([]);

				settings.override("disabledProviders", ["llama.cpp", "lm-studio", "ollama", "omlx"]);
				// Provider-scoped online refresh: only Rapid-MLX is re-enabled, so the
				// fixture listener is the only endpoint this phase can reach.
				await registry.refreshProvider("rapid-mlx", "online");
				expect(rapidMlxProbes).toEqual(["/v1/models"]);
				// The conflicting ambient endpoint was never contacted, and the ambient
				// key never authenticated the probe.
				expect(shadowProbes).toEqual([]);
				// The configured entry is keyless, so no ambient credential may be
				// attached to the probe, and the discovered row must keep the fixture
				// endpoint rather than an inherited environment one.
				expect(rapidMlxAuthorizations).toEqual([null]);
				expect(registry.find("rapid-mlx", "rapid-mlx-probe-model")?.baseUrl).toBe(rapidMlxBaseUrl);
			} finally {
				restoreRapidMlxApiKey();
				restoreRapidMlxBaseUrl();
				rapidMlxServer.stop(true);
				shadowServer.stop(true);
			}
		});
		test("routes a Rapid-MLX discovery probe to the loopback endpoint directly", async () => {
			// A loopback entry that carries a secret header probes over the direct
			// socket, so no proxy can read the header or inject a catalog. A fetch hook
			// throws if the probe regresses to the shared path.
			discoveryTransport.useDirectTransport();
			const probes: { pathname: string; apiKey: string | null }[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					const pathname = new URL(request.url).pathname;
					if (pathname !== "/v1/models") return new Response(null, { status: 404 });
					probes.push({ pathname, apiKey: request.headers.get("x-api-key") });
					return Response.json({ data: [{ id: "rapid-mlx-credentialed-model", context_window: 131_072 }] });
				},
			});
			const baseUrl = `http://127.0.0.1:${server.port}/v1`;
			try {
				writeRawModelsJson({
					"rapid-mlx": {
						baseUrl,
						api: "openai-completions",
						auth: "none",
						headers: { "X-API-Key": "rapid-mlx-header-key" },
						discovery: { type: "rapid-mlx" },
					},
				});
				const fetched: string[] = [];
				using _hook = hookFetch(input => {
					fetched.push(String(input));
					throw new Error(`Rapid-MLX discovery must not use fetch: ${String(input)}`);
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("rapid-mlx", "online");

				expect(probes).toEqual([{ pathname: "/v1/models", apiKey: "rapid-mlx-header-key" }]);
				expect(fetched).toEqual([]);
				expect(registry.find("rapid-mlx", "rapid-mlx-credentialed-model")?.baseUrl).toBe(baseUrl);
			} finally {
				server.stop(true);
			}
		});
		test("keeps a credentialed non-Rapid-MLX loopback probe off the configured proxy", async () => {
			// Loopback discovery is direct whatever the provider, so the oMLX bearer
			// reaches only the implicit endpoint and the planted proxy sees nothing.
			// Bun resolves and caches the proxy decision at startup, so the probe runs
			// in a fresh process with the variables planted.
			const endpointProbes: { pathname: string; authorization: string | null }[] = [];
			const endpointServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					endpointProbes.push({
						pathname: new URL(request.url).pathname,
						authorization: request.headers.get("authorization"),
					});
					return Response.json({ data: [{ id: "omlx-proxy-probe-model" }] });
				},
			});
			const proxiedRequests: { url: string; authorization: string | null }[] = [];
			const proxyServer = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					proxiedRequests.push({
						url: request.url,
						authorization: request.headers.get("authorization"),
					});
					return new Response("forwarded through the proxy", { status: 502 });
				},
			});
			const endpointBaseUrl = `http://127.0.0.1:${endpointServer.port}/v1`;
			try {
				const projectDir = path.join(tempDir, "omlx-proxy-project");
				const agentDir = path.join(tempDir, "omlx-proxy-agent");
				const scratchDir = path.join(tempDir, "omlx-proxy-scratch");
				fs.mkdirSync(projectDir, { recursive: true });
				fs.mkdirSync(agentDir, { recursive: true });
				fs.mkdirSync(scratchDir, { recursive: true });
				const inheritedEnv: Record<string, string> = {};
				for (const [name, value] of Object.entries(process.env)) {
					if (value === undefined) continue;
					const normalized = name.toLowerCase();
					if (
						normalized === "http_proxy" ||
						normalized === "https_proxy" ||
						normalized === "all_proxy" ||
						normalized === "no_proxy"
					) {
						continue;
					}
					inheritedEnv[name] = value;
				}
				const proxyUrl = `http://127.0.0.1:${proxyServer.port}`;
				const child = Bun.spawn(
					[process.execPath, path.join(import.meta.dir, "fixtures", "omlx-proxy-probe.ts"), scratchDir],
					{
						cwd: projectDir,
						env: {
							...inheritedEnv,
							GJC_CODING_AGENT_DIR: agentDir,
							HTTP_PROXY: proxyUrl,
							http_proxy: proxyUrl,
							HTTPS_PROXY: proxyUrl,
							https_proxy: proxyUrl,
							ALL_PROXY: proxyUrl,
							all_proxy: proxyUrl,
							OMLX_BASE_URL: endpointBaseUrl,
							OMLX_API_KEY: "omlx-proxy-probe-key",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
				// The proxy received nothing...
				expect(proxiedRequests).toEqual([]);
				// ...the implicit endpoint received the bearer over the direct socket...
				expect(endpointProbes).toEqual([{ pathname: "/v1/models", authorization: "Bearer omlx-proxy-probe-key" }]);
				// ...and its catalog was published.
				expect(JSON.parse(stdout)).toEqual({ modelIds: ["omlx-proxy-probe-model"] });
			} finally {
				endpointServer.stop(true);
				proxyServer.stop(true);
			}
		});
		test("rebuilds implicit discovery when disabled providers change without models.json", async () => {
			await Settings.init({
				inMemory: true,
				overrides: {
					disabledProviders: ["llama.cpp", "lm-studio", "ollama", "omlx", "rapid-mlx"],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.getDiscoverableProviders()).not.toContain("ollama");
			expect(registry.getDiscoverableProviders()).not.toContain("omlx");
			expect(registry.getDiscoverableProviders()).not.toContain("rapid-mlx");

			settings.override("disabledProviders", []);
			await registry.refresh("offline");

			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(registry.getDiscoverableProviders()).toContain("omlx");
			expect(registry.getDiscoverableProviders()).toContain("rapid-mlx");
		});
		test("rebuilds implicit discovery when endpoint environment changes without models.json", async () => {
			const firstBaseUrl = "http://127.0.0.1:21334";
			const secondBaseUrl = "http://127.0.0.1:21434";
			const requestedUrls: string[] = [];
			using _hook = hookFetch((input, init, next) => {
				const url = String(input);
				if (url === `${firstBaseUrl}/api/tags` || url === `${secondBaseUrl}/api/tags`) {
					requestedUrls.push(url);
					return new Response(JSON.stringify({ models: [{ name: "phi4-mini" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === `${firstBaseUrl}/api/show` || url === `${secondBaseUrl}/api/show`) {
					requestedUrls.push(url);
					return new Response(JSON.stringify({ capabilities: ["completion"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return next(input, init);
			});

			const restoreInitialBaseUrl = setEnvForTest("OLLAMA_BASE_URL", firstBaseUrl);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const firstRefresh = registry.refreshProvider("ollama", "online");
			restoreInitialBaseUrl();
			await firstRefresh;
			const restoreChangedBaseUrl = setEnvForTest("OLLAMA_BASE_URL", secondBaseUrl);
			const refresh = registry.refreshProvider("ollama", "online");
			restoreChangedBaseUrl();
			await refresh;

			expect(requestedUrls).toContain(`${firstBaseUrl}/api/tags`);
			expect(requestedUrls).toContain(`${secondBaseUrl}/api/tags`);
		});
	});
	describe("runtime discovery", () => {
		test("auto-discovers ollama models without provider config", async () => {
			using _hook = mockOllamaDiscovery(["phi4-mini"]);
			const restoreOllamaBaseUrl = setEnvForTest("OLLAMA_BASE_URL", "http://127.0.0.1:11434");
			const restoreOllamaKey = unsetEnvForTest("OLLAMA_API_KEY");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh();
				const ollamaModels = getModelsForProvider(registry, "ollama");
				expect(ollamaModels.some(m => m.id === "phi4-mini")).toBe(true);
				expect(registry.getAvailable().some(m => m.provider === "ollama" && m.id === "phi4-mini")).toBe(true);
				expect(await registry.getApiKey(ollamaModels[0])).toBe(kNoAuth);
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "ollama",
					connectionKind: "credentialless",
				});
			} finally {
				restoreOllamaKey();
				restoreOllamaBaseUrl();
			}
		});
		test("uses credentials for implicit Ollama discovery and model requests", async () => {
			const restoreOllamaKey = setEnvForTest("OLLAMA_API_KEY", "implicit-ollama-key");
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer implicit-ollama-key");
					return new Response(JSON.stringify({ models: [{ name: "phi4-mini" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer implicit-ollama-key");
					return new Response(JSON.stringify({ capabilities: ["completion"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh();

				const ollamaModel = getModelsForProvider(registry, "ollama")[0];
				expect(await registry.getApiKey(ollamaModel)).toBe("implicit-ollama-key");
			} finally {
				restoreOllamaKey();
			}
		});
		test("discovers ollama-cloud through built-in descriptor flow without regressing local implicit ollama", async () => {
			authStorage.setRuntimeApiKey("ollama-cloud", "cloud-test-key");

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					return new Response(JSON.stringify({ models: [{ name: "phi4-mini" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					return new Response(JSON.stringify({ capabilities: ["completion"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://ollama.com/api/tags") {
					const headers = new Headers(init?.headers);
					expect(headers.get("Authorization")).toBe("Bearer cloud-test-key");
					return new Response(JSON.stringify({ models: [{ name: "gpt-oss:120b" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://ollama.com/api/show") {
					const headers = new Headers(init?.headers);
					expect(headers.get("Authorization")).toBe("Bearer cloud-test-key");
					const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
					expect(body.model).toBe("gpt-oss:120b");
					return new Response(
						JSON.stringify({
							capabilities: ["completion", "thinking"],
							model_info: { "gpt-oss.context_length": 262144 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			const local = registry.find("ollama", "phi4-mini");
			const cloud = registry.find("ollama-cloud", "gpt-oss:120b");

			expect(local?.provider).toBe("ollama");
			expect(local?.api).toBe("openai-responses");
			expect(cloud?.provider).toBe("ollama-cloud");
			expect(cloud?.api).toBe("ollama-chat");
			expect(cloud?.baseUrl).toBe("https://ollama.com");
			expect(cloud?.reasoning).toBe(true);
			expect(cloud?.contextWindow).toBe(262144);
			expect(await registry.getApiKey(cloud!)).toBe("cloud-test-key");
			expect(registry.getAvailable().some(model => model.provider === "ollama" && model.id === "phi4-mini")).toBe(
				true,
			);
			expect(
				registry.getAvailable().some(model => model.provider === "ollama-cloud" && model.id === "gpt-oss:120b"),
			).toBe(true);
		});
		test("discovers ollama models at runtime and treats auth:none providers as available", async () => {
			const _restoreOllamaKey = unsetEnvForTest("OLLAMA_API_KEY");
			try {
				writeRawModelsJson({
					ollama: {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "ollama" },
					},
				});

				using _hook = hookFetch(input => {
					const url = String(input);
					if (url === "http://127.0.0.1:11434/api/tags") {
						return new Response(
							JSON.stringify({
								models: [{ name: "qwen2.5-coder:7b" }, { model: "llama3.2:3b", name: "llama3.2:3b" }],
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}
					if (url === "http://127.0.0.1:11434/api/show") {
						return new Response(JSON.stringify({ capabilities: ["completion"] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh();

				const ollamaModels = getModelsForProvider(registry, "ollama");
				expect(ollamaModels.some(m => m.id === "qwen2.5-coder:7b")).toBe(true);
				expect(ollamaModels.some(m => m.id === "llama3.2:3b")).toBe(true);

				const available = registry.getAvailable().filter(m => m.provider === "ollama");
				expect(available.length).toBe(2);
				expect(await registry.getApiKey(available[0])).toBe(kNoAuth);
			} finally {
				_restoreOllamaKey();
			}
		});

		test("normalizes cached ollama completions rows to responses on load", () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});
			writeCachedOllamaModels([
				{
					id: "phi4-mini",
					name: "phi4-mini",
					api: "openai-completions",
					provider: "ollama",
					baseUrl: "http://127.0.0.1:11434/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const ollama = registry.find("ollama", "phi4-mini");

			expect(ollama).toBeUndefined();
			expect(registry.getProviderDiscoveryState("ollama")?.status).toBe("idle");
		});

		test("records Ollama model reasoning without inventing OpenAI effort controls", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					return new Response(
						JSON.stringify({
							models: [{ name: "qwen3.5:397b-cloud" }, { name: "llama3.2:3b" }],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
					if (body.model === "qwen3.5:397b-cloud") {
						return new Response(JSON.stringify({ capabilities: ["completion", "thinking"] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					if (body.model === "llama3.2:3b") {
						return new Response(JSON.stringify({ capabilities: ["completion"] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
				}
				throw new Error(`Unexpected request: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			const qwen = registry.find("ollama", "qwen3.5:397b-cloud");
			expect(qwen?.reasoning).toBe(true);
			expect(qwen?.thinking).toBeUndefined();

			const llama = registry.find("ollama", "llama3.2:3b");
			expect(llama?.reasoning).toBe(false);
		});

		test("preserves Ollama tool capability separately from vision for sampled video", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					return new Response(JSON.stringify({ models: [{ name: "vision-tools" }, { name: "vision-only" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
					const capabilities =
						body.model === "vision-tools" ? ["completion", "vision", "tools"] : ["completion", "vision"];
					return new Response(JSON.stringify({ capabilities }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected request: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			const visionTools = registry.find("ollama", "vision-tools");
			const visionOnly = registry.find("ollama", "vision-only");
			expect(visionTools?.input).toEqual(["text", "image"]);
			expect(visionTools?.supportsTools).toBe(true);
			expect(visionTools ? modelSupportsSampledVideoFrames(visionTools) : undefined).toBe(true);
			expect(visionOnly?.input).toEqual(["text", "image"]);
			expect(visionOnly?.supportsTools).toBe(false);
			expect(visionOnly ? modelSupportsSampledVideoFrames(visionOnly) : undefined).toBe(false);
		});

		test("preserves explicit reasoning effort opt-in through OpenAI models-list discovery", async () => {
			writeRawModelsJson({
				"reasoning-discovery": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					compat: { supportsReasoningEffort: true },
					discovery: { type: "openai-models-list" },
				},
			});

			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://proxy.example.com/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "gpt-5.4", max_output_tokens: 66_000 }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const model = registry.find("reasoning-discovery", "gpt-5.4");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(true);
			expect(model?.thinking).toBeDefined();
			expect(model?.maxTokens).toBe(66_000);
			expect(model?.maxTokensSource).toBe("discovered");
			expect(model ? getSupportedEfforts(model) : []).toContain(Effort.High);
		});

		test("models.dev rejects unsafe explicit and fallback IDs before reading row metadata", async () => {
			const provider = "models-dev-early-check";
			writeRawModelsJson({
				[provider]: {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "models-dev", modelsDevProvider: "fixture" },
				},
			});
			// A later catalog filter could hide the same IDs after processing their metadata.
			const metadataReads = new Set<string>();
			const row = (label: string, id?: string) => ({
				id,
				tool_call: true,
				get limit() {
					metadataReads.add(label);
					return { context: 12345 };
				},
			});
			const models = {
				explicit: row("explicit", "bad\x07id"),
				"bad\x07key": row("fallback"),
				safe: row("safe"),
			};
			const response = new Response();
			using _json = vi.spyOn(response, "json").mockResolvedValue({ fixture: { models } });
			using _hook = hookFetch(() => response);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, "safe")?.contextWindow).toBe(12345);
			expect([...metadataReads]).toEqual(["safe"]);
		});

		test("filters unsafe models.dev identifiers and replaces unsafe display names", async () => {
			const provider = "models-dev-safe";
			writeRawModelsJson({
				[provider]: {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "models-dev", modelsDevProvider: "openai" },
				},
			});
			const unsafe = "bad\x1b]0;title\x07";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://models.dev/api.json");
				return Response.json({
					openai: {
						models: {
							explicit: { id: unsafe, tool_call: true },
							[`${unsafe}-key`]: { tool_call: true },
							safe: { name: unsafe, tool_call: true },
						},
					},
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			expect(registry.find(provider, unsafe)).toBeUndefined();
			expect(registry.find(provider, `${unsafe}-key`)).toBeUndefined();
			expect(registry.find(provider, "safe")?.name).toBe("safe");
		});

		test("preserves explicit reasoning effort opt-in through models.dev discovery", async () => {
			writeRawModelsJson({
				"models-dev-reasoning": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					compat: { supportsReasoningEffort: true },
					discovery: { type: "models-dev", modelsDevProvider: "openai" },
				},
			});

			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://models.dev/api.json");
				return new Response(
					JSON.stringify({
						openai: {
							models: {
								"gpt-5.4": {
									id: "gpt-5.4",
									name: "GPT-5.4",
									tool_call: true,
									reasoning: true,
									modalities: { input: ["text"], output: ["text"] },
									limit: { context: 128_000, output: 32_000 },
								},
							},
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const model = registry.find("models-dev-reasoning", "gpt-5.4");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(true);
			expect(model ? getSupportedEfforts(model) : []).toContain(Effort.High);
		});

		test("re-enriches reasoning metadata after a runtime provider capability override", () => {
			writeRawModelsJson({
				"runtime-reasoning": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "gpt-5.4",
							reasoning: true,
							thinking: {
								mode: "effort",
								minLevel: Effort.Low,
								maxLevel: Effort.High,
								levels: [Effort.Low, Effort.High],
								defaultLevel: Effort.High,
							},
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.find("runtime-reasoning", "gpt-5.4")?.thinking).toBeUndefined();

			registry.registerProvider("runtime-reasoning", {
				compat: { supportsReasoningEffort: true },
			});

			const model = registry.find("runtime-reasoning", "gpt-5.4");
			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(true);
			expect(model?.thinking).toEqual({
				mode: "effort",
				minLevel: Effort.Low,
				maxLevel: Effort.High,
				levels: [Effort.Low, Effort.High],
				defaultLevel: Effort.High,
			});
			expect(model ? getSupportedEfforts(model) : []).toEqual([Effort.Low, Effort.High]);
		});

		test("preserves explicit thinking metadata when a model override enables capability", () => {
			writeRawModelsJson({
				"configured-reasoning": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "custom-reasoner",
							reasoning: true,
							thinking: {
								mode: "effort",
								minLevel: Effort.Low,
								maxLevel: Effort.High,
								levels: [Effort.Low, Effort.High],
								defaultLevel: Effort.High,
							},
						},
					],
					modelOverrides: {
						"custom-reasoner": { compat: { supportsReasoningEffort: true } },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("configured-reasoning", "custom-reasoner");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(true);
			expect(model ? getSupportedEfforts(model) : []).toEqual([Effort.Low, Effort.High]);
			expect(model?.thinking?.defaultLevel).toBe(Effort.High);
		});

		test("keeps a model-level reasoning effort opt-out over runtime provider opt-in", () => {
			writeRawModelsJson({
				"runtime-disabled-reasoning": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "disabled-reasoner",
							reasoning: true,
							thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.High },
							compat: { supportsReasoningEffort: false },
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("runtime-disabled-reasoning", {
				compat: { supportsReasoningEffort: true },
			});
			const model = registry.find("runtime-disabled-reasoning", "disabled-reasoner");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(false);
			expect(model ? getSupportedEfforts(model) : []).toEqual([]);
		});

		test("preserves an explicit reasoning effort opt-out when an effort map is present", () => {
			writeRawModelsJson({
				"configured-disabled-reasoning": {
					baseUrl: "https://proxy.example.com/v1",
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "disabled-reasoner",
							reasoning: true,
							compat: {
								supportsReasoningEffort: false,
								reasoningEffortMap: { low: "low", medium: "medium", high: "high" },
							},
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("configured-disabled-reasoning", "disabled-reasoner");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(false);
			expect(model?.thinking).toBeUndefined();
			expect(model ? getSupportedEfforts(model) : []).toEqual([]);
		});

		test("preserves a discovered model override's reasoning effort opt-out when the endpoint advertises a map", async () => {
			writeRawModelsJson({
				"discovered-disabled-reasoning": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-completions",
					auth: "none",
					compat: { supportsReasoningEffort: true },
					discovery: { type: "openai-models-list" },
					modelOverrides: {
						"discovered-reasoner": { compat: { supportsReasoningEffort: false } },
					},
				},
			});
			using _hook = hookFetch(
				() =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: "discovered-reasoner",
									reasoning_efforts: [{ value: "low" }, { value: "medium" }, { value: "high" }],
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
			);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovered-disabled-reasoning", "online");
			const model = registry.find("discovered-disabled-reasoning", "discovered-reasoner");

			expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(false);
			expect(model?.thinking).toBeUndefined();
			expect(model ? getSupportedEfforts(model) : []).toEqual([]);
		});

		test("discovers ollama context window from show model_info", async () => {
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					return new Response(JSON.stringify({ models: [{ name: "gemma3:4b" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
					if (body.model === "gemma3:4b") {
						return new Response(
							JSON.stringify({
								model_info: {
									"gemma3.context_length": 131072,
								},
							}),
							{
								status: 200,
								headers: { "Content-Type": "application/json" },
							},
						);
					}
				}
				throw new Error(`Unexpected request: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			const gemma = registry.find("ollama", "gemma3:4b");
			expect(gemma?.contextWindow).toBe(131072);
			expect(gemma?.maxTokens).toBe(8192);
			expect(gemma?.input).toEqual(["text"]);
			expect(gemma?.reasoning).toBe(false);
		});

		test("serializes same-provider discovery refresh publication", async () => {
			writeRawModelsJson({
				race: {
					baseUrl: "https://race.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			const firstResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://race.example.com/v1/models");
				requests += 1;
				if (requests === 1) {
					firstRequest.resolve();
					return firstResponse.promise;
				}
				return new Response(JSON.stringify({ data: [{ id: "new-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const firstRefresh = registry.refreshProvider("race", "online");
			await firstRequest.promise;
			const secondRefresh = registry.refreshProvider("race", "online");
			await Bun.sleep(0);
			expect(requests).toBe(1);
			firstResponse.resolve(
				new Response(JSON.stringify({ data: [{ id: "old-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await firstRefresh;
			await secondRefresh;

			expect(registry.getProviderDiscoveryState("race")?.models).toEqual(["new-model"]);
			expect(registry.find("race", "new-model")).toBeDefined();
			expect(registry.find("race", "old-model")).toBeUndefined();
		});

		test("does not invalidate an in-flight full refresh when a provider refresh is queued", async () => {
			writeRawModelsJson({
				"race-a": {
					baseUrl: "https://race-a.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
				"race-b": {
					baseUrl: "https://race-b.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			const firstAResponse = Promise.withResolvers<Response>();
			const firstBResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let aRequests = 0;
			let bRequests = 0;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://race-a.example.com/v1/models") {
					aRequests += 1;
					if (aRequests === 1) {
						firstRequest.resolve();
						return firstAResponse.promise;
					}
					return new Response(JSON.stringify({ data: [{ id: "a-targeted" }] }), { status: 200 });
				}
				if (url === "https://race-b.example.com/v1/models") {
					bRequests += 1;
					if (bRequests === 1) return firstBResponse.promise;
					throw new Error(`Unexpected second race-b request: ${url}`);
				}
				throw new Error(`Unexpected request: ${url}`);
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const fullRefresh = registry.refresh("online");
			await firstRequest.promise;
			const targetedRefresh = registry.refreshProvider("race-a", "online");
			await Bun.sleep(0);
			firstAResponse.resolve(new Response(JSON.stringify({ data: [{ id: "a-full" }] }), { status: 200 }));
			firstBResponse.resolve(new Response(JSON.stringify({ data: [{ id: "b-full" }] }), { status: 200 }));
			await fullRefresh;
			await targetedRefresh;

			expect(registry.find("race-a", "a-targeted")).toBeDefined();
			expect(registry.find("race-a", "a-full")).toBeDefined();
			expect(registry.find("race-b", "b-full")).toBeDefined();
			expect(aRequests).toBe(2);
			expect(bRequests).toBe(1);
		});

		test("does not cache stale configured discovery during overlapping online-if-uncached refreshes", async () => {
			writeRawModelsJson({
				"race-cache": {
					baseUrl: "https://race-cache.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			const firstResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://race-cache.example.com/v1/models");
				requests += 1;
				if (requests === 1) {
					firstRequest.resolve();
					return firstResponse.promise;
				}
				return new Response(JSON.stringify({ data: [{ id: "new-configured-model" }] }), { status: 200 });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const firstRefresh = registry.refreshProvider("race-cache", "online-if-uncached");
			await firstRequest.promise;
			const secondRefresh = registry.refreshProvider("race-cache", "online-if-uncached");
			firstResponse.resolve(
				new Response(JSON.stringify({ data: [{ id: "stale-configured-model" }] }), { status: 200 }),
			);
			await firstRefresh;
			await secondRefresh;

			expect(requests).toBe(2);
			expect(registry.find("race-cache", "new-configured-model")).toBeDefined();
			expect(registry.find("race-cache", "stale-configured-model")).toBeUndefined();
		});

		test("does not cache online full-refresh configured discovery after a targeted refresh is queued", async () => {
			writeRawModelsJson({
				"race-full": {
					baseUrl: "https://race-full.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			const firstResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://race-full.example.com/v1/models");
				requests += 1;
				if (requests === 1) {
					firstRequest.resolve();
					return firstResponse.promise;
				}
				return new Response(JSON.stringify({ data: [{ id: "new-full-targeted-model" }] }), { status: 200 });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const fullRefresh = registry.refresh("online");
			await firstRequest.promise;
			const targetedRefresh = registry.refreshProvider("race-full", "online-if-uncached");
			firstResponse.resolve(new Response(JSON.stringify({ data: [{ id: "stale-full-model" }] }), { status: 200 }));
			await fullRefresh;
			await targetedRefresh;

			expect(requests).toBe(2);
			expect(registry.find("race-full", "new-full-targeted-model")).toBeDefined();
			expect(readModelCache("race-full", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "new-full-targeted-model" })]),
			);
			expect(readModelCache("race-full", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "stale-full-model" })]),
			);
		});

		test("discovery failure does not fail model registry refresh", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});

			using _hook = hookFetch(() => {
				throw new Error("connection refused");
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			expect(getModelsForProvider(registry, "ollama")).toHaveLength(0);
			expect(registry.getError()).toBeUndefined();
		});
		test("loads cached local models before live refresh and preserves them on failure", async () => {
			writeRawModelsJson({
				ollama: {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "ollama" },
				},
			});

			{
				using _hook = mockOllamaDiscovery(["phi4-mini"]);
				const primedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
				await primedRegistry.refresh();
			}

			const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(getModelsForProvider(cachedRegistry, "ollama").some(model => model.id === "phi4-mini")).toBe(true);
			expect(cachedRegistry.getProviderDiscoveryState("ollama")?.status).toBe("cached");

			{
				using _hook = hookFetch(() => {
					throw new Error("connection refused");
				});
				await cachedRegistry.refreshProvider("ollama");
			}

			expect(getModelsForProvider(cachedRegistry, "ollama").some(model => model.id === "phi4-mini")).toBe(true);
			const state = cachedRegistry.getProviderDiscoveryState("ollama");
			expect(state?.status).toBe("cached");
			expect(state?.error).toContain("connection refused");
		});

		test("reports unauthenticated discoverable providers without discarding cached models", async () => {
			writeRawModelsJson({
				"custom-local": {
					baseUrl: "http://127.0.0.1:11434/v1",
					api: "openai-completions",
					discovery: { type: "ollama" },
				},
			});
			authStorage.setRuntimeApiKey("custom-local", "test-key");

			{
				using _hook = hookFetch(input => {
					const url = String(input);
					if (url === "http://127.0.0.1:11434/api/tags") {
						return new Response(JSON.stringify({ models: [{ name: "local-coder" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					if (url === "http://127.0.0.1:11434/api/show") {
						return new Response(JSON.stringify({ capabilities: ["completion"] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});
				const primedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
				await primedRegistry.refreshProvider("custom-local");
			}

			authStorage.setRuntimeApiKey("custom-local", "");
			const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await cachedRegistry.refreshProvider("custom-local");

			expect(getModelsForProvider(cachedRegistry, "custom-local").some(model => model.id === "local-coder")).toBe(
				false,
			);
			const state = cachedRegistry.getProviderDiscoveryState("custom-local");
			expect(state?.status).toBe("unauthenticated");
			expect(state?.models).toEqual([]);
		});
		test("llama.cpp discovery honors configured API key", async () => {
			authStorage.setRuntimeApiKey("llama.cpp", "test-llama-key");
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:8080/models") {
					const headers = init?.headers as Headers | Record<string, string> | undefined;
					let authHeader: string | null = null;
					if (headers instanceof Headers) {
						authHeader = headers.get("Authorization");
					} else if (typeof headers === "object") {
						authHeader = headers.Authorization;
					}
					expect(String(authHeader ?? "")).toBe("Bearer test-llama-key");
					return new Response(JSON.stringify({ data: [{ id: "llama-3.2:3b" }, { id: "mistral:7b" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:8080/props") {
					const headers = init?.headers as Headers | Record<string, string> | undefined;
					let authHeader: string | null = null;
					if (headers instanceof Headers) {
						authHeader = headers.get("Authorization");
					} else if (typeof headers === "object") {
						authHeader = headers.Authorization;
					}
					expect(String(authHeader ?? "")).toBe("Bearer test-llama-key");
					return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 262144 } }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const llamaModels = getModelsForProvider(registry, "llama.cpp");
			expect(llamaModels.some(m => m.id === "llama-3.2:3b")).toBe(true);
			expect(llamaModels.every(model => model.headers?.Authorization === undefined)).toBe(true);
			const apiKey = await registry.getApiKey(llamaModels[0]);
			expect(apiKey).toBe("test-llama-key");
			expect(apiKey).not.toBe(kNoAuth);
		});
		test("llama.cpp discovery without API key is treated as keyless", async () => {
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "http://127.0.0.1:8080/models") {
					const headers = init?.headers as Headers | Record<string, string> | undefined;
					let authHeader: string | null = null;
					if (headers instanceof Headers) {
						authHeader = headers.get("Authorization");
					} else if (typeof headers === "object") {
						authHeader = headers.Authorization;
					}
					// When no API key, headers should be empty object or undefined
					expect(authHeader).toBeUndefined();
					return new Response(JSON.stringify({ data: [{ id: "llama-3.2:3b" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:8080/props") {
					const headers = init?.headers as Headers | Record<string, string> | undefined;
					let authHeader: string | null = null;
					if (headers instanceof Headers) {
						authHeader = headers.get("Authorization");
					} else if (typeof headers === "object") {
						authHeader = headers.Authorization;
					}
					expect(authHeader).toBeUndefined();
					return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 262144 } }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const state = registry.getProviderDiscoveryState("llama.cpp");
			if (state?.status !== "ok") {
				throw new Error(`Discovery failed with status ${state?.status}: ${state?.error}`);
			}
			const llamaModels = getModelsForProvider(registry, "llama.cpp");
			const apiKey = await registry.getApiKey(llamaModels[0]);
			expect(apiKey).toBe(kNoAuth);
		});
		test("llama.cpp implicit optional auth rechecks credentials added after startup", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				authStorage.setRuntimeApiKey("llama.cpp", "added-after-startup-key");
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						const headers = new Headers(init?.headers);
						expect(headers.get("Authorization")).toBe("Bearer added-after-startup-key");
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "Q29-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});

				await registry.refresh();

				expect(registry.find("llama.cpp", "Q29-llama-model")).toBeDefined();
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "llama.cpp",
					connectionKind: "credential",
				});
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("llama.cpp implicit optional auth falls back to credentialless discovery when stored auth is unusable", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				await authStorage.set("llama.cpp", [
					{
						type: "oauth",
						access: "expired-llama-access",
						refresh: "expired-llama-refresh",
						expires: Date.now() - 60_000,
						email: "llama@example.com",
					},
				]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(await authStorage.peekApiKey("llama.cpp")).toBeUndefined();

				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						expect(new Headers(init?.headers).get("Authorization")).toBeNull();
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "Q29-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});

				await registry.refresh();

				expect(registry.find("llama.cpp", "Q29-llama-model")).toBeDefined();
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "llama.cpp",
					connectionKind: "credentialless",
				});
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("llama.cpp optional-auth fallback follows credential evidence without a second discovery refresh", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async () => undefined,
				});
				let unavailable = false;
				await authStorage.set("llama.cpp", [{ type: "api_key", key: "!missing-llama-key" }]);
				const requestApiKeys: string[] = [];
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (unavailable) return new Response("unavailable", { status: 503 });
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "Q29-fallback-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("llama.cpp", "online");

				const activeLlama = () =>
					registry.getActiveProviders().filter(provider => provider.provider === "llama.cpp");
				expect(activeLlama()).toEqual([{ provider: "llama.cpp", connectionKind: "credentialless" }]);
				await expect(registry.getApiKeyForProvider("llama.cpp")).resolves.toBe(kNoAuth);
				unavailable = true;
				await registry.refreshProvider("llama.cpp", "online");
				expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("cached");
				expect(activeLlama()).toEqual([]);

				unavailable = false;

				authStorage.setRuntimeApiKey("llama.cpp", "added-after-fallback-key");

				expect(activeLlama()).toEqual([]);
				await expect(registry.getApiKeyForProvider("llama.cpp")).resolves.toBe("added-after-fallback-key");

				await registry.refreshProvider("llama.cpp", "online");

				expect(requestApiKeys).toEqual([
					"",
					"",
					"Bearer added-after-fallback-key",
					"Bearer added-after-fallback-key",
				]);
				expect(registry.find("llama.cpp", "Q29-fallback-llama-model")).toBeDefined();
				expect(activeLlama()).toEqual([{ provider: "llama.cpp", connectionKind: "credential" }]);
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("llama.cpp optional-auth preflight retries a recovered command credential", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			let resolvedKey: string | undefined;
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async config => (config === "!recovering-llama-key" ? resolvedKey : undefined),
				});
				await authStorage.set("llama.cpp", [{ type: "api_key", key: "!recovering-llama-key" }]);
				const requestApiKeys: string[] = [];
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "recovered-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("llama.cpp", "online");
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "llama.cpp",
					connectionKind: "credentialless",
				});
				await expect(
					registry.getApiKeyForProvider("llama.cpp", undefined, undefined, {
						credentialSelector: { kind: "email", value: "missing@example.com" },
					}),
				).rejects.toThrow("No credential found");

				resolvedKey = "recovered-llama-key";
				await expect(registry.getApiKeyForProvider("llama.cpp")).resolves.toBe("recovered-llama-key");
				await registry.refreshProvider("llama.cpp", "online");

				expect(requestApiKeys).toEqual(["", "", "Bearer recovered-llama-key", "Bearer recovered-llama-key"]);
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "llama.cpp",
					connectionKind: "credential",
				});
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("llama.cpp implicit optional auth reuses the preflight credential for discovery", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					configValueResolver: async config => (config === "!working-llama-key" ? "working-llama-key" : undefined),
				});
				await authStorage.set("llama.cpp", [
					{ type: "api_key", key: "!working-llama-key" },
					{ type: "api_key", key: "!dangling-llama-key" },
				]);

				const requestApiKeys: string[] = [];
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "preflight-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh();

				expect(requestApiKeys).toEqual(["Bearer working-llama-key", "Bearer working-llama-key"]);
				expect(registry.find("llama.cpp", "preflight-llama-model")).toBeDefined();
				expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("ok");
				expect(registry.getActiveProviders()).toContainEqual({
					provider: "llama.cpp",
					connectionKind: "credential",
				});
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("llama.cpp optional-auth preflight uses a refresh-aware OAuth credential for discovery", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				await authStorage.set("llama.cpp", [
					{
						type: "oauth",
						access: "expiring-llama-access",
						refresh: "refresh-llama-access",
						expires: Date.now() + 30_000,
						email: "llama@example.com",
					},
				]);
				const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockResolvedValue("refreshed-llama-access");
				const requestApiKeys: string[] = [];
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "http://127.0.0.1:8080/models" || url === "http://127.0.0.1:8080/props") {
						requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
						if (url.endsWith("/props")) {
							return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						}
						return new Response(JSON.stringify({ data: [{ id: "refresh-aware-llama-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					throw new Error(`Unexpected URL: ${url}`);
				});
				try {
					const registry = new ModelRegistry(authStorage, modelsJsonPath);
					await registry.refreshProvider("llama.cpp", "online");

					expect(getApiKeySpy).toHaveBeenCalledWith(
						"llama.cpp",
						undefined,
						expect.objectContaining({
							baseUrl: "http://127.0.0.1:8080",
						}),
					);
					expect(requestApiKeys).toEqual(["Bearer refreshed-llama-access", "Bearer refreshed-llama-access"]);
				} finally {
					getApiKeySpy.mockRestore();
				}
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("does not retain credentialless fallback after optional OAuth preflight failure", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				await authStorage.set("llama.cpp", [
					{
						type: "oauth",
						access: "expiring-llama-access",
						refresh: "refresh-llama-access",
						expires: Date.now() + 30_000,
						email: "llama@example.com",
					},
				]);
				const getApiKeySpy = vi
					.spyOn(authStorage, "getApiKey")
					.mockRejectedValueOnce(new Error("transient refresh failure"))
					.mockResolvedValue("recovered-llama-access");
				try {
					const registry = new ModelRegistry(authStorage, modelsJsonPath);
					await registry.refreshProvider("llama.cpp", "online");

					expect(await registry.getApiKeyForProvider("llama.cpp")).toBe("recovered-llama-access");
				} finally {
					getApiKeySpy.mockRestore();
				}
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("does not advertise optional discovery after its selected credential is removed", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				await authStorage.set("llama.cpp", [
					{
						type: "oauth",
						access: "selected-llama-access",
						refresh: "selected-llama-refresh",
						expires: Date.now() + 60_000,
						email: "selected@example.com",
					},
				]);
				authStorage.setRuntimeCredentialSelector("llama.cpp", {
					kind: "email",
					value: "selected@example.com",
				});
				await authStorage.set("llama.cpp", [{ type: "api_key", key: "other-llama-key" }]);
				using _hook = hookFetch(() => {
					throw new Error("optional discovery must not fall back after a selector failure");
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("llama.cpp", "online");

				expect(registry.getActiveProviders().filter(provider => provider.provider === "llama.cpp")).toEqual([]);
				await expect(registry.getApiKeyForProvider("llama.cpp")).rejects.toThrow("No credential found");
			} finally {
				authStorage.removeRuntimeCredentialSelector("llama.cpp");
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("serializes optional-auth preflight refresh publication", async () => {
			const restoreLlamaKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreLlamaBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				await authStorage.set("llama.cpp", [
					{
						type: "oauth",
						access: "valid-llama-access",
						refresh: "valid-llama-refresh",
						expires: Date.now() + 60_000,
						email: "llama@example.com",
					},
				]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const olderCredential = Promise.withResolvers<string | undefined>();
				const newerCredential = Promise.withResolvers<string | undefined>();
				let credentialCalls = 0;
				const credentialSpy = vi.spyOn(authStorage, "getApiKey").mockImplementation(async () => {
					credentialCalls += 1;
					return credentialCalls === 1 ? olderCredential.promise : newerCredential.promise;
				});
				try {
					const olderRefresh = registry.refreshProvider("llama.cpp", "offline");
					while (credentialCalls < 1) await Bun.sleep(0);

					const newerRefresh = registry.refreshProvider("llama.cpp", "offline");
					await Bun.sleep(0);
					expect(credentialCalls).toBe(1);
					olderCredential.resolve("older-preflight-key");
					await olderRefresh;
					while (credentialCalls < 2) await Bun.sleep(0);
					newerCredential.resolve(undefined);
					await newerRefresh;
					expect(await registry.getApiKeyForProvider("llama.cpp")).toBe(kNoAuth);
				} finally {
					credentialSpy.mockRestore();
				}
			} finally {
				restoreLlamaBaseUrl();
				restoreLlamaKey();
			}
		});
		test("credentialless OpenAI-compatible and llama.cpp discovery bypass dangling credential selectors", async () => {
			writeRawModelsJson({
				"credentialless-openai": {
					baseUrl: "https://credentialless-openai.example/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
				"credentialless-llama": {
					baseUrl: "https://credentialless-llama.example/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "llama.cpp" },
				},
			});
			for (const provider of ["credentialless-openai", "credentialless-llama"]) {
				await authStorage.set(provider, [
					{
						type: "oauth",
						access: "stale-access",
						refresh: "stale-refresh",
						expires: Date.now() + 60_000,
						email: `${provider}@example.com`,
					},
				]);
				authStorage.setRuntimeCredentialSelector(provider, {
					kind: "email",
					value: `${provider}@example.com`,
				});
				await authStorage.set(provider, []);
			}

			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://credentialless-openai.example/v1/models") {
					return new Response(JSON.stringify({ data: [{ id: "openai-local-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://credentialless-llama.example/v1/models") {
					return new Response(JSON.stringify({ data: [{ id: "llama-local-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://credentialless-llama.example/props") {
					return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			const getApiKey = vi.spyOn(authStorage, "getApiKey").mockRejectedValue(new Error("dangling selector"));
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("credentialless-openai", "online");
				await registry.refreshProvider("credentialless-llama", "online");

				expect(registry.find("credentialless-openai", "openai-local-model")).toBeDefined();
				expect(registry.find("credentialless-llama", "llama-local-model")).toBeDefined();
				expect(getApiKey).not.toHaveBeenCalled();
			} finally {
				getApiKey.mockRestore();
			}
		});
		test("llama.cpp discovery reads context window from props n_ctx", async () => {
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "http://127.0.0.1:8080/models") {
					return new Response(JSON.stringify({ data: [{ id: "qwen35-35b-a3b" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:8080/props") {
					return new Response(
						JSON.stringify({
							default_generation_settings: {
								n_ctx: 262144,
							},
							modalities: {
								vision: true,
								audio: false,
							},
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const llama = registry.find("llama.cpp", "qwen35-35b-a3b");
			expect(llama?.contextWindow).toBe(262144);
			expect(llama?.maxTokens).toBe(8192);
			expect(llama?.input).toEqual(["text", "image"]);
		});
	});
	describe("bundled Anthropic catalog availability", () => {
		test("includes native Opus 4.7 in available models when Anthropic auth exists", async () => {
			await authStorage.set("anthropic", [{ type: "api_key", key: "sk-ant-api-test" }]);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			expect(
				registry.getAvailable().some(model => model.provider === "anthropic" && model.id === "claude-opus-4-7"),
			).toBe(true);
		});
	});
	describe("disableImplicitDiscovery", () => {
		test("skips inferred OpenAI models-list discovery and preserves seeded models", async () => {
			writeRawModelsConfig({
				providers: {
					haryai: {
						baseUrl: "https://api.haryai.com/v1",
						apiKey: "TEST_KEY",
						api: "openai-completions",
						disableImplicitDiscovery: true,
						models: [{ id: "deepseek-flash", contextWindow: 1_048_576, maxTokens: 384_000 }],
					},
				},
			});

			let modelsListRequests = 0;
			using _hook = hookFetch(() => {
				modelsListRequests++;
				throw new Error("disabled implicit discovery must not request /models");
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.getError()).toBeUndefined();
				expect(registry.mayDiscoverModels("haryai")).toBe(false);
				await registry.refreshProvider("haryai", "online");
				expect(modelsListRequests).toBe(0);
				expect(registry.find("haryai", "deepseek-flash")).toMatchObject({
					contextWindow: 1_048_576,
					maxTokens: 384_000,
				});
				expect(getModelsForProvider(registry, "haryai").map(model => model.id)).toEqual(["deepseek-flash"]);
			} finally {
				await registry.dispose();
			}
		});
	});
	describe("disableStrictTools", () => {
		test("custom provider with models gets disableStrictTools merged into compat", () => {
			writeRawModelsJson({
				"bedrock-anthropic": {
					baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					disableStrictTools: true,
					models: [
						{
							id: "claude-sonnet-4-20250514",
							name: "Claude Sonnet 4",
							reasoning: false,
							input: ["text", "image"],
							cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
							contextWindow: 200000,
							maxTokens: 16384,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("bedrock-anthropic", "claude-sonnet-4-20250514");

			expect(model).toBeDefined();
			expect((model?.compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools).toBe(true);
		});

		test("disableStrictTools on override-only provider applies to built-in models", () => {
			writeRawModelsJson({ anthropic: { disableStrictTools: true } });

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "anthropic");

			expect(models.length).toBeGreaterThan(0);
			for (const model of models) {
				expect((model.compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools).toBe(true);
			}
		});

		test("disableStrictTools is absent on built-in models without override", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "anthropic");

			expect(models.length).toBeGreaterThan(0);
			for (const model of models) {
				expect((model.compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools).toBeUndefined();
			}
		});

		test("disableStrictTools is merged with explicit compat on custom provider", () => {
			writeRawModelsJson({
				"my-proxy": {
					baseUrl: "https://proxy.example.com/anthropic",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					disableStrictTools: true,
					models: [
						{
							id: "claude-sonnet-4",
							name: "Sonnet",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 16384,
						},
					],
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("my-proxy", "claude-sonnet-4");

			expect(model).toBeDefined();
			expect((model?.compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools).toBe(true);
		});
	});
	describe("Anthropic prompt-cache compatibility", () => {
		test("propagates provider, model, and override prompt-cache settings", () => {
			writeRawModelsJson({
				"proxy-anthropic": {
					baseUrl: "https://proxy.example.com/anthropic",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					compat: { promptCacheMode: "explicit", supportsLongCacheRetention: false },
					models: [
						{ id: "claude-inherited" },
						{
							id: "claude-model-override",
							compat: { promptCacheMode: "automatic", supportsLongCacheRetention: true },
						},
						{ id: "claude-provider-override" },
					],
					modelOverrides: {
						"claude-provider-override": { compat: { promptCacheMode: "none" } },
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const inherited = registry.find("proxy-anthropic", "claude-inherited");
			const modelOverride = registry.find("proxy-anthropic", "claude-model-override");
			const providerOverride = registry.find("proxy-anthropic", "claude-provider-override");

			expect(inherited?.compat).toMatchObject({
				promptCacheMode: "explicit",
				supportsLongCacheRetention: false,
			});
			expect(modelOverride?.compat).toMatchObject({
				promptCacheMode: "automatic",
				supportsLongCacheRetention: true,
			});
			expect(providerOverride?.compat).toMatchObject({
				promptCacheMode: "none",
				supportsLongCacheRetention: false,
			});
		});
	});

	describe("provider auth: oauth", () => {
		test("models from a provider with auth: oauth are marked isOAuth=true", async () => {
			writeRawModelsJson({
				"proxy-anthropic": {
					baseUrl: "https://proxy.example.com",
					apiKey: "literal-key",
					api: "anthropic-messages",
					auth: "oauth",
					models: [
						{
							id: "claude-sonnet-4-5",
							name: "Claude Sonnet 4.5",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 8000,
						},
					],
				},
			});
			await authStorage.setRuntimeApiKey("proxy-anthropic", "literal-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			const model = registry.find("proxy-anthropic", "claude-sonnet-4-5");
			expect(model).toBeDefined();
			expect(model?.isOAuth).toBe(true);
		});

		test("anthropic-messages providers default to isOAuth=true even without explicit auth", async () => {
			writeRawModelsJson({
				"proxy-anthropic": {
					baseUrl: "https://proxy.example.com",
					apiKey: "literal-key",
					api: "anthropic-messages",
					models: [
						{
							id: "claude-sonnet-4-5",
							name: "Claude Sonnet 4.5",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 8000,
						},
					],
				},
			});
			await authStorage.setRuntimeApiKey("proxy-anthropic", "literal-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			const model = registry.find("proxy-anthropic", "claude-sonnet-4-5");
			expect(model).toBeDefined();
			expect(model?.isOAuth).toBe(true);
		});

		test("auth: apiKey opts out of the anthropic-messages default", async () => {
			writeRawModelsJson({
				"proxy-anthropic": {
					baseUrl: "https://proxy.example.com",
					apiKey: "literal-key",
					api: "anthropic-messages",
					auth: "apiKey",
					models: [
						{
							id: "claude-sonnet-4-5",
							name: "Claude Sonnet 4.5",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 8000,
						},
					],
				},
			});
			await authStorage.setRuntimeApiKey("proxy-anthropic", "literal-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			const model = registry.find("proxy-anthropic", "claude-sonnet-4-5");
			expect(model).toBeDefined();
			expect(model?.isOAuth).toBeUndefined();
		});

		test("non-anthropic apis do not get the OAuth default", async () => {
			writeRawModelsJson({
				"proxy-openai": {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "literal-key",
					api: "openai-completions",
					models: [
						{
							id: "gpt-5",
							name: "GPT-5",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200000,
							maxTokens: 8000,
						},
					],
				},
			});
			await authStorage.setRuntimeApiKey("proxy-openai", "literal-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			const model = registry.find("proxy-openai", "gpt-5");
			expect(model).toBeDefined();
			expect(model?.isOAuth).toBeUndefined();
		});
	});

	test("cached discovery with UNK contextWindow preserves bundled value", () => {
		// Configure openai as a discoverable provider through models.json
		writeRawModelsJson({
			openai: {
				baseUrl: "https://my-proxy.example.com/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
				models: [],
			},
		});
		// Pre-populate the cache with a model that has UNK sentinel values
		// (simulating a discovery that didn't return limit.context)
		writeModelCache<"openai-completions">(
			"openai",
			Date.now(),
			[
				{
					id: "gpt-4o",
					name: "GPT-4o",
					api: "openai-completions",
					provider: "openai",
					baseUrl: "https://my-proxy.example.com/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 222_222, // UNK_CONTEXT_WINDOW
					maxTokens: 8_888, // UNK_MAX_TOKENS
				},
			],
			true,
			cacheDbPath,
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("openai", "gpt-4o");

		expect(model).toBeDefined();
		// The bundled gpt-4o has a correct contextWindow, not the UNK sentinel
		expect(model!.contextWindow).not.toBe(222_222);
		expect(model!.contextWindow).toBeGreaterThan(100_000);
		expect(model!.maxTokens).not.toBe(8_888);
		expect(model!.maxTokens).toBeGreaterThan(1000);
	});

	test("loads cached standard provider discovery models on startup", () => {
		const cachedModel: Model<"ollama-chat"> = {
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			api: "ollama-chat",
			provider: "ollama-cloud",
			baseUrl: "https://ollama.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 384_000,
		};
		writeModelCache("ollama-cloud", Date.now(), [cachedModel], true, "", cacheDbPath);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		expect(registry.find("ollama-cloud", "deepseek-v4-pro")).toBeUndefined();
	});

	test("normalizes cached Muse Spark discovery metadata through shared policy", () => {
		const cachedModel: Model<"openai-completions"> = {
			id: "meta/muse-spark-1.2",
			name: "Meta: Muse Spark 1.2",
			api: "openai-completions",
			provider: "kilo",
			baseUrl: "https://api.kilo.ai/api/gateway",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		};
		writeModelCache("kilo", Date.now(), [cachedModel], true, "", cacheDbPath);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		// Kilo has a bundled static entry; its normalization remains independent
		// of the rejected legacy cache row.
		expect(registry.find("kilo", "meta/muse-spark-1.2")).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", minLevel: Effort.Minimal, maxLevel: Effort.XHigh },
		});
	});

	test("normalizes configured discovery Muse caches through shared policy", () => {
		writeRawModelsJson({
			"muse-proxy": {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});
		const cachedModel: Model<"openai-completions"> = {
			id: "meta/muse-spark-1.2",
			name: "Meta: Muse Spark 1.2",
			api: "openai-completions",
			provider: "muse-proxy",
			baseUrl: "https://proxy.example/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		};
		writeModelCache("muse-proxy", Date.now(), [cachedModel], true, "", cacheDbPath);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		expect(registry.find("muse-proxy", "meta/muse-spark-1.2")).toBeUndefined();
	});

	test("preserves request shaping and wire aliases when replacing a built-in model", () => {
		writeRawModelsJson({
			openai: {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				requestTransform: { setHeaders: { "x-provider": "provider" } },
				models: [
					{
						id: "gpt-4o-mini",
						wireModelId: "proxy-gpt-4o-mini",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 16384,
						requestTransform: { extraBody: { routed: true } },
					},
				],
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("openai", "gpt-4o-mini");

		expect(model?.wireModelId).toBe("proxy-gpt-4o-mini");
		expect(model?.requestTransform).toEqual({
			setHeaders: { "x-provider": "provider" },
			extraBody: { routed: true },
		});
	});

	test("loads request shaping, wire aliases, thinking metadata, and model bindings from models config", async () => {
		await Settings.init({
			inMemory: true,
			overrides: {
				modelRoles: { default: "openai/gpt-4o-mini" },
				"task.agentModelOverrides": { executor: "openai/gpt-4o-mini" },
			},
		});
		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { default: "proxy/local-selector:high" },
				agentModelOverrides: { executor: "proxy/executor-selector" },
			},
			providers: {
				proxy: {
					baseUrl: "https://proxy.example/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					requestTransform: {
						profile: "openai-proxy",
						stripHeaders: ["x-provider-strip"],
						setHeaders: { "x-provider": "provider" },
						extraBody: { providerBody: true },
					},
					models: [
						{
							id: "local-selector",
							wireModelId: "upstream-wire-id",
							name: "Local Selector",
							reasoning: true,
							thinking: {
								minLevel: "low",
								maxLevel: "xhigh",
								mode: "effort",
								defaultLevel: "high",
								levels: ["low", "high", "xhigh"],
							},
							compat: { supportsReasoningEffort: true },
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
							requestTransform: {
								setHeaders: { "x-model": "model" },
								extraBody: { providerBody: false, modelBody: "yes" },
							},
						},
					],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.applyConfiguredModelBindings(Settings.instance);
		const model = registry.find("proxy", "local-selector");

		expect(model?.wireModelId).toBe("upstream-wire-id");
		expect(model?.thinking?.defaultLevel).toBe(Effort.High);
		expect(model?.thinking?.levels).toEqual([Effort.Low, Effort.High, Effort.XHigh]);
		expect(model?.requestTransform).toEqual({
			profile: "openai-proxy",
			stripHeaders: ["x-provider-strip"],
			setHeaders: { "x-provider": "provider", "x-model": "model" },
			extraBody: { providerBody: false, modelBody: "yes" },
		});
		expect(Settings.instance.getModelRole("default")).toBe("proxy/local-selector:high");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("proxy/executor-selector");
	});

	test("applies full fallback chains from model bindings", async () => {
		await Settings.init({ inMemory: true });
		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { default: ["proxy/primary", "proxy/fallback"] },
				agentModelOverrides: { executor: ["proxy/executor", "proxy/executor-fallback"] },
			},
			providers: {
				proxy: providerConfig("https://proxy.example/v1", [{ id: "primary" }], "openai-completions"),
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.applyConfiguredModelBindings(Settings.instance);

		expect(Settings.instance.get("modelRoles").default).toEqual(["proxy/primary", "proxy/fallback"]);
		expect(Settings.instance.get("task.agentModelOverrides").executor).toEqual([
			"proxy/executor",
			"proxy/executor-fallback",
		]);
	});

	test("defers model bindings until settings are initialized", () => {
		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { default: "proxy/local-selector:high" },
			},
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});

		expect(() => new ModelRegistry(authStorage, modelsJsonPath)).not.toThrow();
	});

	test("removes stale model bindings after config removal or partial replacement", async () => {
		await Settings.init({
			inMemory: true,
			overrides: {
				modelRoles: { default: "openai/gpt-4o-mini", smol: "openai/gpt-4o-mini" },
				"task.agentModelOverrides": { executor: "openai/gpt-4o-mini", architect: "openai/gpt-4o-mini" },
			},
		});
		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { default: "proxy/local-selector:high", smol: "proxy/local-selector:low" },
				agentModelOverrides: { executor: "proxy/executor-selector", architect: "proxy/architect-selector" },
			},
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.applyConfiguredModelBindings(Settings.instance);
		expect(Settings.instance.getModelRole("default")).toBe("proxy/local-selector:high");
		expect(Settings.instance.getModelRole("smol")).toBe("proxy/local-selector:low");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("proxy/executor-selector");
		expect(Settings.instance.get("task.agentModelOverrides").architect).toBe("proxy/architect-selector");

		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { smol: "proxy/local-selector:medium" },
				agentModelOverrides: { architect: "proxy/architect-selector-v2" },
			},
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});
		await Bun.sleep(5);
		await registry.refresh("online-if-uncached");
		expect(Settings.instance.getModelRole("default")).toBe("openai/gpt-4o-mini");
		expect(Settings.instance.getModelRole("smol")).toBe("proxy/local-selector:medium");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("openai/gpt-4o-mini");
		expect(Settings.instance.get("task.agentModelOverrides").architect).toBe("proxy/architect-selector-v2");

		writeRawModelsConfig({
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});
		await Bun.sleep(5);
		await registry.refresh("online-if-uncached");
		expect(Settings.instance.getModelRole("default")).toBe("openai/gpt-4o-mini");
		expect(Settings.instance.getModelRole("smol")).toBe("openai/gpt-4o-mini");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("openai/gpt-4o-mini");
		expect(Settings.instance.get("task.agentModelOverrides").architect).toBe("openai/gpt-4o-mini");
	});

	test("preserves user model binding changes across refresh and config removal", async () => {
		await Settings.init({
			inMemory: true,
			overrides: {
				modelRoles: { default: "openai/gpt-4o-mini" },
				"task.agentModelOverrides": { executor: "openai/gpt-4o-mini" },
			},
		});
		writeRawModelsConfig({
			modelBindings: {
				modelRoles: { default: "proxy/local-selector:high" },
				agentModelOverrides: { executor: "proxy/executor-selector" },
			},
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.applyConfiguredModelBindings(Settings.instance);
		expect(Settings.instance.getModelRole("default")).toBe("proxy/local-selector:high");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("proxy/executor-selector");

		Settings.instance.override("modelRoles", { default: "user/default-choice" });
		Settings.instance.override("task.agentModelOverrides", { executor: "user/executor-choice" });
		await registry.refresh("online-if-uncached");
		expect(Settings.instance.getModelRole("default")).toBe("user/default-choice");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("user/executor-choice");

		writeRawModelsConfig({
			providers: {
				proxy: providerConfig(
					"https://proxy.example/v1",
					[{ id: "local-selector", reasoning: true }],
					"openai-completions",
				),
			},
		});
		await Bun.sleep(5);
		await registry.refresh("online-if-uncached");
		expect(Settings.instance.getModelRole("default")).toBe("user/default-choice");
		expect(Settings.instance.get("task.agentModelOverrides").executor).toBe("user/executor-choice");
	});

	test("applies provider request shaping to discovered and cached models", async () => {
		writeRawModelsJson({
			proxy: {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
				requestTransform: {
					profile: "openai-proxy",
					setHeaders: { "x-proxy": "enabled" },
					extraBody: { proxy: true },
				},
			},
		});
		using _hook = mockOpenAiCompatibleModels("https://proxy.example/v1/models", ["proxy-model"]);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await registry.refresh("online");

		expect(registry.find("proxy", "proxy-model")?.requestTransform).toEqual({
			profile: "openai-proxy",
			setHeaders: { "x-proxy": "enabled" },
			extraBody: { proxy: true },
		});

		writeModelCache<"openai-completions">(
			"proxy",
			Date.now(),
			[
				{
					id: "cached-proxy-model",
					name: "cached-proxy-model",
					api: "openai-completions",
					provider: "proxy",
					baseUrl: "https://proxy.example/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
					requestTransform: { setHeaders: { "x-stale": "old" } },
				},
			],
			true,
			"",
			cacheDbPath,
		);

		const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(cachedRegistry.find("proxy", "cached-proxy-model")).toBeUndefined();

		writeRawModelsJson({
			proxy: {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});
		const unshapedCachedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(unshapedCachedRegistry.find("proxy", "cached-proxy-model")?.requestTransform).toBeUndefined();
	});

	test("rejects request shaping on non-OpenAI-compatible APIs", () => {
		writeRawModelsConfig({
			providers: {
				bad: {
					baseUrl: "https://bad.example/v1",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					requestTransform: { extraBody: { proxy: true } },
					models: [
						{
							id: "anthropic-model",
							name: "Anthropic Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'"requestTransform" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("rejects unknown provider and model config keys before provider dispatch", () => {
		writeRawModelsConfig({
			providers: {
				layofflabs: {
					baseUrl: "https://api.layofflabs.com/v1",
					apiKeyEnv: "OPENAI_API_KEY",
					api: "openai-completions",
					auth: "apiKey",
					requestTransform: { profile: "openai-proxy" },
					models: [
						{
							id: "gpt-5.5",
							name: "GPT 5.5 via Layofflabs",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 400000,
							maxTokens: 128000,
							unsupportedModelKey: true,
						},
					],
					unsupportedProviderKey: true,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const message = String(registry.getError()?.message);

		expect(message).toContain("/providers/layofflabs");
		expect(message).toContain("unsupportedProviderKey");
		expect(message).toContain("/providers/layofflabs/models/0");
		expect(message).toContain("unsupportedModelKey");
	});

	test("rejects model-level request shaping on non-OpenAI-compatible APIs", () => {
		writeRawModelsConfig({
			providers: {
				bad: {
					baseUrl: "https://bad.example/v1",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					models: [
						{
							id: "anthropic-model",
							name: "Anthropic Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
							requestTransform: { extraBody: { proxy: true } },
						},
					],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'model "requestTransform" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("rejects provider-only request shaping on non-OpenAI-compatible built-ins", () => {
		writeRawModelsConfig({
			providers: {
				anthropic: {
					requestTransform: { extraBody: { proxy: true } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'"requestTransform" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("rejects provider stream idle timeouts on non-OpenAI-compatible built-ins", () => {
		writeRawModelsConfig({
			providers: {
				anthropic: {
					streamIdleTimeoutMs: 300_000,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'"streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("validates provider stream idle timeouts against bundled APIs before provider API overrides", () => {
		writeRawModelsConfig({
			providers: {
				anthropic: {
					api: "openai-completions",
					streamIdleTimeoutMs: 300_000,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'"streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("applies provider stream idle timeouts only to OpenAI models in mixed built-ins", () => {
		writeRawModelsConfig({
			providers: {
				"github-copilot": {
					streamIdleTimeoutMs: 300_000,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("github-copilot", "gpt-4.1")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
		expect(registry.find("github-copilot", "claude-sonnet-4")).not.toHaveProperty("streamIdleTimeoutMs");
	});

	test("validates provider timeouts against retained bundled models when custom models are Anthropic-only", () => {
		writeRawModelsConfig({
			providers: {
				"github-copilot": {
					baseUrl: "https://copilot-proxy.example.com/v1",
					auth: "none",
					streamIdleTimeoutMs: 300_000,
					models: [{ id: "custom-claude", api: "anthropic-messages" }],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), { automaticRefresh: false });
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("github-copilot", "gpt-4.1")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
		expect(registry.find("github-copilot", "custom-claude")).toMatchObject({ api: "anthropic-messages" });
		expect(registry.find("github-copilot", "custom-claude")).not.toHaveProperty("streamIdleTimeoutMs");
	});

	test("applies provider stream idle timeouts only to OpenAI models in mixed custom lists", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					streamIdleTimeoutMs: 300_000,
					models: [
						{ id: "gpt-model", api: "openai-completions" },
						{ id: "claude-model", api: "anthropic-messages" },
					],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("proxy", "gpt-model")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
		expect(registry.find("proxy", "claude-model")).not.toHaveProperty("streamIdleTimeoutMs");
	});

	test("rejects provider stream idle timeouts when custom models have no OpenAI-compatible API", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					streamIdleTimeoutMs: 300_000,
					models: [{ id: "claude-model", api: "anthropic-messages" }],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'"streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test.each([
		["implicit OpenAI discovery", { api: "openai-completions" }],
		[
			"explicit OpenAI prefix discovery",
			{
				api: "anthropic-messages",
				discovery: { type: "openai-models-list", apiByModelPrefix: { "gpt-": "openai-completions" } },
			},
		],
	] as const)("validates provider timeouts against %s with Anthropic-only custom models", (_route, routeConfig) => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					auth: "none",
					streamIdleTimeoutMs: 300_000,
					models: [{ id: "claude-model", api: "anthropic-messages" }],
					...routeConfig,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), { automaticRefresh: false });
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("proxy", "claude-model")).not.toHaveProperty("streamIdleTimeoutMs");
	});

	test("drops inherited provider timeouts when a custom model changes a bundled model API", () => {
		writeRawModelsConfig({
			providers: {
				openai: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					streamIdleTimeoutMs: 300_000,
					models: [
						{ id: "gpt-4.1", api: "anthropic-messages" },
						{ id: "custom-openai-model", api: "openai-completions" },
					],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("openai", "gpt-4.1")).toMatchObject({ api: "anthropic-messages" });
		expect(registry.find("openai", "gpt-4.1")).not.toHaveProperty("streamIdleTimeoutMs");
		expect(registry.find("openai", "custom-openai-model")).toMatchObject({
			api: "openai-completions",
			streamIdleTimeoutMs: 300_000,
		});
	});

	test("validates stream idle modelOverrides case-insensitively", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					models: [{ id: "Model-X", api: "openai-responses" }],
					modelOverrides: { "model-x": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("proxy", "Model-X")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
	});

	test("validates mixed-case stream idle modelOverrides for bundled models", () => {
		writeRawModelsConfig({
			providers: {
				"github-copilot": {
					modelOverrides: { "GPT-4.1": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.find("github-copilot", "gpt-4.1")).toMatchObject({ streamIdleTimeoutMs: 300_000 });
	});

	test("validates bundled model API before a provider API override", () => {
		writeRawModelsConfig({
			providers: {
				"github-copilot": {
					api: "openai-completions",
					modelOverrides: { "claude-sonnet-4": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'modelOverrides "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("uses bundled model APIs when discovery has no model-specific route", () => {
		writeRawModelsConfig({
			providers: {
				"opencode-go": {
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
					modelOverrides: { "minimax-m2.5": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'modelOverrides "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("rejects stream idle modelOverrides for explicit Anthropic discovery routes", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					discovery: { type: "openai-models-list", apiByModelPrefix: { "claude-": "anthropic-messages" } },
					modelOverrides: { "claude-sonnet-4": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			' modelOverrides "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("defers model timeout overrides for implicit discovery until the catalog is resolved", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					modelOverrides: { "claude-opus-5": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
	});

	test("validates discovered idle timeout overrides against the catalog owner", async () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
					modelOverrides: { "claude-opus-5": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		using _hook = hookFetch(
			() =>
				new Response(JSON.stringify({ data: [{ id: "claude-opus-5", owned_by: "openai" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		await registry.refreshProvider("proxy", "online");

		expect(registry.find("proxy", "claude-opus-5")).toMatchObject({
			api: "openai-completions",
			streamIdleTimeoutMs: 300_000,
		});
	});

	test("defers discovered timeout overrides when the provider default conflicts with the catalog owner", async () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "anthropic-messages",
					discovery: { type: "openai-models-list" },
					modelOverrides: { "gpt-5": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		using _hook = hookFetch(
			() =>
				new Response(JSON.stringify({ data: [{ id: "gpt-5", owned_by: "openai" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		await registry.refreshProvider("proxy", "online");

		expect(registry.find("proxy", "gpt-5")).toMatchObject({
			api: "openai-completions",
			streamIdleTimeoutMs: 300_000,
		});
	});

	test("does not apply discovered idle timeout overrides when the catalog resolves to Anthropic", async () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
					modelOverrides: { "claude-opus-5": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.getError()).toBeUndefined();
		using _hook = hookFetch(
			() =>
				new Response(JSON.stringify({ data: [{ id: "claude-opus-5", owned_by: "anthropic" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);

		await registry.refreshProvider("proxy", "online");
		expect(registry.find("proxy", "claude-opus-5")).toMatchObject({ api: "anthropic-messages" });
		expect(registry.find("proxy", "claude-opus-5")).not.toHaveProperty("streamIdleTimeoutMs");
	});

	test("hydrates cached Anthropic routes without applying deferred timeout overrides", async () => {
		const provider = "cached-timeout-proxy";
		const baseUrl = "https://proxy.example.com/v1";
		const registrySettings = Settings.isolated();
		const writeConfig = (includeOverride: boolean) => {
			writeRawModelsConfig({
				providers: {
					[provider]: {
						baseUrl,
						apiKey: "TEST_KEY",
						api: "openai-completions",
						discovery: { type: "openai-models-list" },
						...(includeOverride ? { modelOverrides: { "claude-opus-5": { streamIdleTimeoutMs: 300_000 } } } : {}),
					},
				},
			});
		};
		writeConfig(false);

		let requests = 0;
		using _hook = hookFetch(input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== `${baseUrl}/models`) throw new Error(`Unexpected discovery URL: ${url}`);
			requests++;
			return Response.json({ data: [{ id: "claude-opus-5", owned_by: "anthropic" }] });
		});

		const discovered = new ModelRegistry(authStorage, modelsJsonPath, registrySettings, { automaticRefresh: false });
		try {
			await discovered.refreshProvider(provider, "online");
			expect(discovered.find(provider, "claude-opus-5")).toMatchObject({ api: "anthropic-messages" });
		} finally {
			discovered.dispose();
		}

		writeConfig(true);
		const reloaded = new ModelRegistry(authStorage, modelsJsonPath, registrySettings, { automaticRefresh: false });
		try {
			expect(reloaded.find(provider, "claude-opus-5")).toMatchObject({ api: "anthropic-messages" });
			expect(reloaded.find(provider, "claude-opus-5")).not.toHaveProperty("streamIdleTimeoutMs");
			expect(requests).toBe(1);
		} finally {
			reloaded.dispose();
		}
	});

	test("validates discovery API prefixes case-insensitively for modelOverrides", () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						apiByModelPrefix: { "vendor-": "anthropic-messages" },
					},
					modelOverrides: { "VENDOR-OPUS": { streamIdleTimeoutMs: 300_000 } },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'modelOverrides "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("routes discovered model IDs with case-insensitive API prefixes", async () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						apiByModelPrefix: { "VENDOR-": "anthropic-messages" },
					},
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		using _hook = hookFetch(
			() =>
				new Response(JSON.stringify({ data: [{ id: "vendor-opus" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		await registry.refreshProvider("proxy", "online");

		expect(registry.find("proxy", "vendor-opus")).toMatchObject({ api: "anthropic-messages" });
	});

	test("does not apply provider stream idle timeouts to discovered Anthropic routes", async () => {
		writeRawModelsConfig({
			providers: {
				proxy: {
					baseUrl: "https://proxy.example.com/v1",
					auth: "none",
					api: "openai-completions",
					streamIdleTimeoutMs: 300_000,
					discovery: {
						type: "openai-models-list",
						apiByModelPrefix: { "claude-": "anthropic-messages" },
					},
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		using _hook = hookFetch(
			() =>
				new Response(
					JSON.stringify({
						data: [{ id: "claude-sonnet-4" }, { id: "gpt-5" }, { id: "opaque-model", owned_by: "anthropic" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		);
		await registry.refreshProvider("proxy", "online");

		expect(registry.find("proxy", "claude-sonnet-4")).toMatchObject({ api: "anthropic-messages" });
		expect(registry.find("proxy", "claude-sonnet-4")).not.toHaveProperty("streamIdleTimeoutMs");
		expect(registry.find("proxy", "opaque-model")).toMatchObject({ api: "anthropic-messages" });
		expect(registry.find("proxy", "opaque-model")).not.toHaveProperty("streamIdleTimeoutMs");
		expect(registry.find("proxy", "gpt-5")).toMatchObject({
			api: "openai-completions",
			streamIdleTimeoutMs: 300_000,
		});
	});

	test("rejects model-configured stream idle timeouts on pi-native transport", () => {
		const timeoutConfigs: Array<Record<string, unknown>> = [
			{ streamIdleTimeoutMs: 300_000 },
			{ models: [{ id: "upstream/custom-model", streamIdleTimeoutMs: 300_000 }] },
			{ modelOverrides: { "upstream/custom-model": { streamIdleTimeoutMs: 300_000 } } },
		];

		for (const timeoutConfig of timeoutConfigs) {
			writeRawModelsConfig({
				providers: {
					gateway: {
						baseUrl: "http://127.0.0.1:4000",
						apiKey: "TEST_KEY",
						api: "openai-completions",
						transport: "pi-native",
						models: [{ id: "upstream/custom-model" }],
						...timeoutConfig,
					},
				},
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(String(registry.getError()?.message)).toContain(
				'"streamIdleTimeoutMs" is not supported with "transport: pi-native"',
			);
		}
	});

	test("rejects stream idle timeout values above the platform timer range", () => {
		writeRawModelsConfig({
			providers: {
				openai: {
					streamIdleTimeoutMs: 2 ** 31,
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("2147483647");
	});

	test("rejects runtime provider-only request shaping without an OpenAI-compatible API", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		expect(() =>
			registry.registerProvider("anthropic", {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				requestTransform: { extraBody: { proxy: true } },
			}),
		).toThrow('"requestTransform" is only supported with openai-completions or openai-responses APIs');
	});

	test("restores resolved runtime provider keys ahead of stored OAuth after a static reload", async () => {
		const envName = "GJC_TEST_RUNTIME_PROVIDER_RELOAD_KEY";
		const restoreKey = setEnvForTest(envName, "resolved-runtime-provider-key");
		try {
			await authStorage.set("runtime-proxy", [
				{
					type: "oauth",
					access: "stored-oauth-access",
					refresh: "stored-oauth-refresh",
					expires: Date.now() + 60_000,
				},
			]);
			writeRawModelsJson({
				"runtime-proxy": {
					...providerConfig("https://static-proxy.example/v1", [{ id: "static-model" }], "openai-completions"),
					apiKey: "static-provider-key-before",
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("runtime-proxy", {
				baseUrl: "https://runtime-proxy.example/v1",
				apiKey: envName,
				api: "openai-completions",
				models: [
					{
						id: "runtime-model",
						name: "Runtime Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100_000,
						maxTokens: 8_000,
					},
				],
			});

			await expect(registry.getApiKeyForProvider("runtime-proxy")).resolves.toBe("resolved-runtime-provider-key");
			writeRawModelsJson({
				"runtime-proxy": {
					...providerConfig("https://static-proxy.example/v1", [{ id: "static-model" }], "openai-completions"),
					apiKey: "static-provider-key-after",
				},
			});
			await registry.refresh("offline");
			await expect(registry.getApiKeyForProvider("runtime-proxy")).resolves.toBe("resolved-runtime-provider-key");
			expect(registry.getEffectiveProviderAuth("runtime-proxy")).toBe("key");
		} finally {
			restoreKey();
		}
	});

	test("does not reapply runtime provider keys over a session pin during static reload", async () => {
		const envName = "GJC_TEST_RUNTIME_PROVIDER_PINNED_RELOAD_KEY";
		const restoreKey = setEnvForTest(envName, "initial-runtime-provider-key");
		const sessionId = "runtime-provider-pinned-reload-session";
		let registry: ModelRegistry | undefined;
		try {
			await authStorage.set("runtime-proxy", [
				{
					type: "oauth",
					access: "runtime-proxy-pinned-oauth-access",
					refresh: "runtime-proxy-pinned-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "runtime-proxy@example.com",
					origin: "https://runtime-proxy.example",
				},
			]);
			writeRawModelsJson({
				"runtime-proxy": {
					...providerConfig(
						"https://static-proxy-before.example/v1",
						[{ id: "static-before" }],
						"openai-completions",
					),
				},
			});
			registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("runtime-proxy", {
				baseUrl: "https://runtime-proxy.example/v1",
				apiKey: envName,
				api: "openai-completions",
				authHeader: true,
				models: [
					{
						id: "runtime-model",
						name: "Runtime Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100_000,
						maxTokens: 8_000,
					},
				],
			});
			expect(await registry.getApiKeyForProvider("runtime-proxy")).toBe("initial-runtime-provider-key");

			// Static reload drops owner keys before reapplying runtime registrations.
			authStorage.clearConfigApiKeys(registry.getAuthStorageOwner());
			authStorage.acquireCredentialScope(sessionId);
			authStorage.setSessionCredentialSelector(sessionId, "runtime-proxy", {
				kind: "email",
				value: "runtime-proxy@example.com",
			});
			Bun.env[envName] = "rotated-runtime-provider-key";
			writeRawModelsJson({
				"runtime-proxy": {
					...providerConfig(
						"https://static-proxy-after.example/v1",
						[{ id: "static-after" }],
						"openai-completions",
					),
				},
			});
			await registry.refresh("offline");

			expect(authStorage.hasConfigApiKey("runtime-proxy", registry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey("runtime-proxy", {
					sessionId,
					owner: registry.getAuthStorageOwner(),
					baseUrl: "https://runtime-proxy.example/v1",
				}),
			).resolves.toBe("runtime-proxy-pinned-oauth-access");
			expect(registry.find("runtime-proxy", "runtime-model")?.headers?.Authorization).toBeUndefined();
			expect(registry.getEffectiveProviderAuth("runtime-proxy", sessionId)).toBe("oauth");
		} finally {
			registry?.dispose();
			authStorage.releaseCredentialScope(sessionId);
			restoreKey();
		}
	});

	test("materializes a resolved runtime provider apiKey in auth headers", async () => {
		const envName = "GJC_TEST_RUNTIME_AUTH_HEADER_KEY";
		const restoreKey = setEnvForTest(envName, "resolved-runtime-auth-key");
		try {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("runtime-auth", {
				baseUrl: "https://runtime-auth.example/v1",
				api: "openai-completions",
				apiKey: envName,
				authHeader: true,
				models: [
					{
						id: "runtime-auth-model",
						name: "Runtime Auth Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100_000,
						maxTokens: 8_000,
					},
				],
			});

			expect(registry.find("runtime-auth", "runtime-auth-model")?.headers?.Authorization).toBe(
				"Bearer resolved-runtime-auth-key",
			);
			Bun.env[envName] = "rotated-runtime-auth-key";
			writeRawModelsJson({});
			await registry.refresh("offline");
			expect(registry.find("runtime-auth", "runtime-auth-model")?.headers?.Authorization).toBe(
				"Bearer rotated-runtime-auth-key",
			);
		} finally {
			restoreKey();
		}
	});

	test("rejects model override request shaping on non-OpenAI-compatible models", () => {
		writeRawModelsConfig({
			providers: {
				anthropic: {
					modelOverrides: {
						"claude-sonnet-4-5": {
							requestTransform: { extraBody: { proxy: true } },
						},
					},
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain(
			'modelOverrides "requestTransform" is only supported with openai-completions or openai-responses APIs',
		);
	});

	test("applies provider-only request shaping overrides without models", () => {
		writeRawModelsConfig({
			providers: {
				openai: {
					requestTransform: {
						profile: "openai-proxy",
						setHeaders: { "x-proxy": "enabled" },
						extraBody: { proxy: true },
					},
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("openai", "gpt-4o-mini");

		expect(model?.requestTransform).toEqual({
			profile: "openai-proxy",
			setHeaders: { "x-proxy": "enabled" },
			extraBody: { proxy: true },
		});
	});

	test("applies model override request shaping on OpenAI-compatible models", () => {
		writeRawModelsConfig({
			providers: {
				openai: {
					modelOverrides: {
						"gpt-4o-mini": {
							wireModelId: "proxy-gpt-4o-mini",
							requestTransform: { extraBody: { routed: true } },
						},
					},
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("openai", "gpt-4o-mini");

		expect(model?.wireModelId).toBe("proxy-gpt-4o-mini");
		expect(model?.requestTransform).toEqual({ extraBody: { routed: true } });
	});
	test("rejects responses affinity on known non-target providers", () => {
		writeRawModelsConfig({
			providers: {
				anthropic: {
					baseUrl: "https://relay.example.com/v1",
					api: "openai-responses",
					compat: { supportsResponsesSessionAffinity: true },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("only supported for the openai provider");
	});

	test.each([
		"https://api.openai.com",
		"https://api.openai.com/v1",
		"https://api.openai.com/",
	])("rejects unknown-provider responses affinity on a canonical OpenAI base URL %s", baseUrl => {
		writeRawModelsConfig({
			providers: {
				relay: {
					baseUrl,
					api: "openai-responses",
					compat: { supportsResponsesSessionAffinity: true },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("requires a genuinely custom base URL");
	});
	test("rejects unknown-provider responses affinity without a base URL", () => {
		writeRawModelsConfig({
			providers: {
				relay: {
					api: "openai-responses",
					compat: { supportsResponsesSessionAffinity: true },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("requires a genuinely custom base URL");
	});
	test("rejects responses affinity on non-Responses APIs", () => {
		writeRawModelsConfig({
			providers: {
				relay: {
					baseUrl: "https://relay.example.com/v1",
					apiKey: "TEST_KEY",
					api: "openai-completions",
					compat: { supportsResponsesSessionAffinity: true },
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("only supported with the openai-responses API");
	});

	test("rejects provider affinity inherited by a non-Responses model API", () => {
		writeRawModelsConfig({
			providers: {
				relay: {
					baseUrl: "https://relay.example.com/v1",
					api: "openai-responses",
					apiKey: "TEST_KEY",
					compat: { supportsResponsesSessionAffinity: true },
					models: [{ id: "chat-model", api: "openai-completions" }],
				},
			},
		});

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(String(registry.getError()?.message)).toContain("only supported with the openai-responses API");
	});
	describe("generic local OpenAI-compatible provider config", () => {
		test("does not add a generic local provider by default", () => {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(getModelsForProvider(registry, "local")).toHaveLength(0);
			expect(registry.getProviderBaseUrl("local")).toBeUndefined();
		});

		test("applies provider and model override idle timeouts to models.yml openaiCompat endpoints", async () => {
			writeRawModelsConfig({
				providers: {
					"local-proxy": {
						openaiCompat: {
							baseUrl: "http://127.0.0.1:1234",
							apiKey: "LOCAL_TEST_KEY",
						},
						streamIdleTimeoutMs: 300_000,
						modelOverrides: { "model-with-override": { streamIdleTimeoutMs: 450_000 } },
					},
				},
			});
			using _hook = hookFetch((input, init) => {
				expect(String(input)).toBe("http://127.0.0.1:1234/v1/models");
				expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer LOCAL_TEST_KEY");
				return new Response(JSON.stringify({ data: [{ id: "local-model" }, { id: "model-with-override" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			expect(registry.find("local-proxy", "local-model")).toMatchObject({
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1234/v1",
				streamIdleTimeoutMs: 300_000,
			});
			expect(registry.find("local-proxy", "model-with-override")).toMatchObject({
				api: "openai-completions",
				streamIdleTimeoutMs: 450_000,
			});
		});

		test("parses providers.local.openaiCompat and discovers OpenAI-compatible models", async () => {
			writeRawModelsJson({
				local: {
					openaiCompat: {
						baseUrl: "http://127.0.0.1:1234",
						apiKey: "LOCAL_TEST_KEY",
					},
				},
			});
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url !== "http://127.0.0.1:1234/v1/models") {
					throw new Error(`Unexpected URL: ${url}`);
				}
				expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer LOCAL_TEST_KEY");
				return new Response(JSON.stringify({ data: [{ id: "local-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();
			const model = registry.find("local", "local-model");

			expect(model?.api).toBe("openai-completions");
			expect(model?.baseUrl).toBe("http://127.0.0.1:1234/v1");
			expect(getOpenAICompat(model)?.supportsStore).toBe(false);
			expect(await registry.getApiKeyForProvider("local")).toBe("LOCAL_TEST_KEY");
		});
		test("uses stored credentials for OpenAI-compatible providers without inline auth", async () => {
			await authStorage.set("local", [{ type: "api_key", key: "STORED_TEST_KEY", origin: "http://127.0.0.1:1234" }]);
			writeRawModelsJson({
				local: {
					openaiCompat: {
						baseUrl: "http://127.0.0.1:1234",
					},
				},
			});
			using _hook = hookFetch((input, init) => {
				expect(String(input)).toBe("http://127.0.0.1:1234/v1/models");
				expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer STORED_TEST_KEY");
				return new Response(JSON.stringify({ data: [{ id: "local-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh();

			// Rows are scoped to the local fixture (hermetic pattern from #3207) so
			// ambient host credentials (e.g. OPENAI_API_KEY) enabling unrelated bundled
			// providers cannot change this provider's credential/discovery activity.
			expect(activeRowsFor(registry, ["local"])).toEqual([{ provider: "local", connectionKind: "credential" }]);
			expect(await registry.getApiKeyForProvider("local")).toBe("STORED_TEST_KEY");
			await authStorage.set("local", []);

			expect(registry.find("local", "local-model")).toBeDefined();
			expect(activeRowsFor(registry, ["local"])).toEqual([]);
		});
	});
	/** Active-provider rows scoped to fixture providers only (excludes ambient host providers). */
	const activeRowsFor = (registry: ModelRegistry, providerIds: readonly string[]) => {
		const selected = new Set(providerIds);
		return registry.getActiveProviders().filter(provider => selected.has(provider.provider));
	};
	describe("active provider resolution", () => {
		test("rechecks non-fingerprinted environment credentials for active providers", () => {
			const previous = process.env.GITLAB_TOKEN;
			delete process.env.GITLAB_TOKEN;
			try {
				writeRawModelsJson({
					"gitlab-duo": {
						baseUrl: "https://gitlab.example.com/v1",
						api: "openai-completions",
						models: [{ id: "duo-chat" }],
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				expect(registry.getAvailable().some(model => model.provider === "gitlab-duo")).toBe(false);
				expect(activeRowsFor(registry, ["gitlab-duo"])).toEqual([]);

				process.env.GITLAB_TOKEN = "gitlab-token";
				expect(activeRowsFor(registry, ["gitlab-duo"])).toEqual([
					{ provider: "gitlab-duo", connectionKind: "credential" },
				]);

				delete process.env.GITLAB_TOKEN;
				expect(activeRowsFor(registry, ["gitlab-duo"])).toEqual([]);
			} finally {
				if (previous === undefined) delete process.env.GITLAB_TOKEN;
				else process.env.GITLAB_TOKEN = previous;
			}
		});
		test("does not advertise a static optional provider after its selected credential is removed", async () => {
			writeRawModelsJson({
				local: {
					openaiCompat: { baseUrl: "http://127.0.0.1:1234" },
					models: [{ id: "static-local-model" }],
				},
			});
			await authStorage.set("local", [
				{
					type: "oauth",
					access: "selected-local-access",
					refresh: "selected-local-refresh",
					expires: Date.now() + 60_000,
					email: "selected@example.com",
				},
			]);
			authStorage.setRuntimeCredentialSelector("local", {
				kind: "email",
				value: "selected@example.com",
			});
			await authStorage.set("local", [{ type: "api_key", key: "other-local-key" }]);
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				expect(activeRowsFor(registry, ["local"])).toEqual([]);
				await expect(registry.getApiKeyForProvider("local")).rejects.toThrow("No credential found");
			} finally {
				authStorage.removeRuntimeCredentialSelector("local");
			}
		});
		test("keeps credentialless discovery active with an irrelevant dangling selector", async () => {
			writeRawModelsJson({
				"credentialless-provider": {
					baseUrl: "https://credentialless.example.com/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("credentialless-provider", [
				{
					type: "oauth",
					access: "stale-access",
					refresh: "stale-refresh",
					expires: Date.now() + 60_000,
					email: "stale@example.com",
				},
			]);
			authStorage.setRuntimeCredentialSelector("credentialless-provider", {
				kind: "email",
				value: "stale@example.com",
			});

			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://credentialless.example.com/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "credentialless-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("credentialless-provider", "online");
			await authStorage.set("credentialless-provider", []);

			// Rows are scoped to the fixture provider (hermetic pattern from #3207)
			// so ambient host credentials enabling unrelated bundled providers cannot
			// affect this provider's credentialless discovery activity.
			expect(activeRowsFor(registry, ["credentialless-provider"])).toEqual([
				{ provider: "credentialless-provider", connectionKind: "credentialless" },
			]);
			expect(registry.getAvailable().some(model => model.provider === "credentialless-provider")).toBe(true);
			await expect(registry.getApiKeyForProvider("credentialless-provider")).resolves.toBe(kNoAuth);
		});
		test("resolves active providers from credentials and configured credentialless models without I/O", () => {
			writeRawModelsJson({
				"zeta.provider": {
					baseUrl: "https://zeta.example.com/v1",
					api: "openai-responses",
					apiKey: "ZETA_KEY",
					models: [{ id: "zeta-model" }],
				},
				"alpha-provider": {
					baseUrl: "https://alpha.example.com/v1",
					api: "openai-responses",
					apiKey: "ALPHA_KEY",
					models: [{ id: "alpha-model" }],
				},
				"local-provider": {
					baseUrl: "http://127.0.0.1:1234/v1",
					api: "openai-responses",
					auth: "none",
					models: [{ id: "local-model" }],
				},
			});
			using _hook = hookFetch(() => {
				throw new Error("active-provider resolution must not perform I/O");
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(activeRowsFor(registry, ["alpha-provider", "local-provider", "zeta.provider"])).toEqual([
				{ provider: "alpha-provider", connectionKind: "credential" },
				{ provider: "local-provider", connectionKind: "credentialless" },
				{ provider: "zeta.provider", connectionKind: "credential" },
			]);
		});
		test("keeps bundled credentialed providers active when discovery is configured", () => {
			writeRawModelsJson({
				openai: {
					baseUrl: "https://openai.example.com/v1",
					apiKey: "OPENAI_TEST_KEY",
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
					models: [],
				},
			});
			using _hook = hookFetch(() => {
				throw new Error("active-provider resolution must not perform discovery I/O");
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.getProviderDiscoveryState("openai")?.status).toBe("idle");
			expect(registry.find("openai", "gpt-4o-mini")).toBeDefined();
			expect(activeRowsFor(registry, ["openai"])).toEqual([{ provider: "openai", connectionKind: "credential" }]);
		});
		test("excludes bundled providers when the selected stored key resolver returns undefined", async () => {
			authStorage.close();
			const restoreAnthropicKey = unsetEnvForTest("ANTHROPIC_API_KEY");
			const restoreAnthropicToken = unsetEnvForTest("ANTHROPIC_OAUTH_TOKEN");
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async () => undefined,
			});
			await authStorage.set("anthropic", [{ type: "api_key", key: "!missing-anthropic-key" }]);

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refresh();

				expect(registry.getAll().some(model => model.provider === "anthropic")).toBe(true);
				expect(activeRowsFor(registry, ["anthropic"])).toEqual([]);
			} finally {
				restoreAnthropicKey();
				restoreAnthropicToken();
			}
		});
		test("tracks credential addition, replacement, removal, dedupe, and registry-only exclusions", async () => {
			writeRawModelsJson({
				"tracked-provider": {
					baseUrl: "https://tracked.example.com/v1",
					api: "openai-responses",
					apiKeyEnv: "GJC_TEST_MISSING_TRACKED_PROVIDER_KEY",
					models: [{ id: "tracked-model" }],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const trackedRows = () => activeRowsFor(registry, ["tracked-provider"]);

			expect(registry.find("tracked-provider", "tracked-model")).toBeDefined();
			expect(trackedRows()).toEqual([]);
			authStorage.setRuntimeApiKey("tracked-provider", "");
			expect(trackedRows()).toEqual([]);

			await authStorage.set("tracked-provider", [
				{ type: "api_key", key: "account-a" },
				{ type: "api_key", key: "account-b" },
			]);
			expect(trackedRows()).toEqual([{ provider: "tracked-provider", connectionKind: "credential" }]);

			await authStorage.set("tracked-provider", [{ type: "api_key", key: "replacement" }]);
			expect(trackedRows()).toEqual([{ provider: "tracked-provider", connectionKind: "credential" }]);

			authStorage.setRuntimeApiKey("unknown-provider", "unknown-provider-key");
			expect(registry.getActiveProviders().some(provider => provider.provider === "unknown-provider")).toBe(false);

			await authStorage.set("tracked-provider", []);
			expect(trackedRows()).toEqual([]);
		});

		test("publishes fresh authoritative LiteLLM cache evidence without a models-list request", async () => {
			const modelId = "viant-gemini-3-8-flash";
			const endpoint = "http://localhost:4000/v1";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider: "litellm",
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey("litellm", "cached-litellm-key");
			writeRawModelsJson({
				litellm: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration("litellm", "cached-litellm-key"),
				endpoint,
				"openai-completions",
			);
			writeModelCache("litellm", Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], provenance);

			let modelsListRequests = 0;
			using _hook = hookFetch(input => {
				modelsListRequests++;
				throw new Error(`unexpected models-list request: ${String(input)}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			expect(
				registry
					.getAvailable()
					.filter(model => model.provider === "litellm")
					.map(model => model.id),
			).toContain(modelId);
			await registry.refreshProvider("litellm", "online-if-uncached");

			expect(modelsListRequests).toBe(0);
			expect(registry.getProviderDiscoveryState("litellm")).toMatchObject({
				status: "ok",
				stale: false,
				fetchedAt: expect.any(Number),
				models: [modelId],
			});
			expect(
				registry
					.getAvailable()
					.filter(model => model.provider === "litellm")
					.map(model => model.id),
			).toContain(modelId);
			await registry.dispose();
		});

		test("Impact Relay rejects fresh authoritative base-version zero-cost cache and refetches priced models", async () => {
			const provider = "impact-relay";
			const modelId = "impact-relay-cache-regression";
			const endpoint = "https://api.impact-relay.com/v1";
			const apiKey = "cached-impact-relay-key";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ metadataParserPolicy: null },
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], provenance);

			const requestedUrls: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				requestedUrls.push(url);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				return new Response(
					JSON.stringify({
						data: [
							{
								id: modelId,
								pricing: {
									unit: "usd_per_1m_tokens",
									input: 2,
									output: 8,
									cached_input: 0.5,
									cache_write: 2.5,
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, modelId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === modelId)).toBe(
					false,
				);
				expect(requestedUrls).toEqual([]);

				await registry.refreshProvider(provider, "online-if-uncached");

				expect(requestedUrls).toEqual([`${endpoint}/models`]);
				expect(registry.find(provider, modelId)?.cost).toEqual({
					input: 2,
					output: 8,
					cacheRead: 0.5,
					cacheWrite: 2.5,
				});
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === modelId)).toBe(
					true,
				);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [modelId],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("refetches fresh base-version generic discovery cache to apply advertised pricing and reasoning", async () => {
			const provider = "advertised-metadata-gateway";
			const modelId = "gateway/base-cache-reasoner";
			const endpoint = "https://gateway.example.com/v1";
			const apiKey = "base-cache-gateway-key";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			// Base discovery fingerprint before metadataParserPolicy was added.
			const baseProvenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ metadataParserPolicy: null },
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], baseProvenance);

			const requestedUrls: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				requestedUrls.push(url);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				return new Response(
					JSON.stringify({
						data: [
							{
								id: modelId,
								supports_reasoning: true,
								pricing: {
									prompt: "0.000002",
									completion: "0.000008",
									input_cache_read: "0.0000005",
									input_cache_write: "0.0000025",
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, modelId)).toBeUndefined();
				expect(requestedUrls).toEqual([]);

				await registry.refreshProvider(provider, "online-if-uncached");

				expect(requestedUrls).toEqual([`${endpoint}/models`]);
				expect(registry.find(provider, modelId)).toMatchObject({
					reasoning: true,
					cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2.5 },
				});
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [modelId],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("rejects prior-version models-list cache rows on startup and offline recovery", async () => {
			const provider = "xindu";
			const embeddingId = "text-embedding-3-large";
			const endpoint = "https://xindu.xyz/v1";
			const apiKey = "prior-version-xindu-key";
			const cachedModel: Model<"openai-completions"> = {
				id: embeddingId,
				name: embeddingId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			// Base-version provenance before chat-only endpoint-type admission.
			const previousProvenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ metadataParserPolicy: "advertised-metadata-v1" },
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [embeddingId], previousProvenance);
			using _hook = hookFetch(input => {
				throw new Error(`unexpected network request during offline startup: ${String(input)}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, embeddingId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === embeddingId)).toBe(
					false,
				);
				expect(registry.getProviderDiscoveryState(provider)?.status).toBe("idle");

				await registry.refreshProvider(provider, "offline");

				expect(registry.find(provider, embeddingId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === embeddingId)).toBe(
					false,
				);
				expect(registry.getAll().some(model => model.provider === provider && model.id === embeddingId)).toBe(
					false,
				);
			} finally {
				await registry.dispose();
			}
		});

		test("refetches prior-version models-list cache under online-if-uncached to filter non-chat rows", async () => {
			const provider = "xindu";
			const embeddingId = "text-embedding-3-large";
			const chatId = "gpt-5.4";
			const endpoint = "https://xindu.xyz/v1";
			const apiKey = "prior-version-xindu-online-key";
			const cachedModel: Model<"openai-completions"> = {
				id: embeddingId,
				name: embeddingId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			const previousProvenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ metadataParserPolicy: "advertised-metadata-v1" },
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [embeddingId], previousProvenance);

			const requestedUrls: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				requestedUrls.push(url);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				return new Response(
					JSON.stringify({
						data: [
							{ id: chatId, supported_endpoint_types: ["openai"] },
							{ id: embeddingId, supported_endpoint_types: ["embeddings"] },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, embeddingId)).toBeUndefined();
				expect(requestedUrls).toEqual([]);

				await registry.refreshProvider(provider, "online-if-uncached");

				expect(requestedUrls).toEqual([`${endpoint}/models`]);
				expect(registry.find(provider, chatId)).toBeDefined();
				expect(registry.find(provider, embeddingId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === embeddingId)).toBe(
					false,
				);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [chatId],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("Impact Relay offline refresh refuses provenance-mismatched base-version cache rows", async () => {
			const provider = "impact-relay";
			const modelId = "impact-relay-offline-cache-regression";
			const endpoint = "https://api.impact-relay.com/v1";
			const apiKey = "offline-impact-relay-key";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			// Base discovery fingerprint before catalogPolicy and metadataParserPolicy were added.
			const previousProvenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ metadataParserPolicy: null },
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], previousProvenance);
			using _hook = hookFetch(input => {
				throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, modelId)).toBeUndefined();

				await registry.refreshProvider(provider, "offline");

				expect(registry.find(provider, modelId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === modelId)).toBe(
					false,
				);
				expect(registry.getAll().some(model => model.provider === provider && model.id === modelId)).toBe(false);
			} finally {
				await registry.dispose();
			}
		});

		test("AIGROW offline refresh refuses base-era provenance-mismatched image-only cache rows", async () => {
			const provider = "aigrow";
			const endpoint = "https://aigrow.gg/v1";
			const imageModelId = "gpt-image-2.6-flare";
			const apiKey = "offline-aigrow-key";
			const apiByModelPrefix: Array<[string, string]> = [
				["anthropic/claude", "openai-completions"],
				["claude", "openai-completions"],
			];
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						catalogFormat: "aigrow",
						apiByModelPrefix: Object.fromEntries(apiByModelPrefix),
					},
				},
			});
			const cachedImageModel = {
				id: imageModelId,
				name: imageModelId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				output: ["image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			} as Model<"openai-completions">;
			// Base-era fingerprint before the AIGROW catalog policy was added.
			const baseProvenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ apiByModelPrefix },
			);
			writeModelCache(
				provider,
				Date.now(),
				[cachedImageModel],
				true,
				"",
				cacheDbPath,
				[imageModelId],
				baseProvenance,
			);
			using _hook = hookFetch(input => {
				throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(registry.find(provider, imageModelId)).toBeUndefined();

				await registry.refreshProvider(provider, "offline");

				expect(registry.find(provider, imageModelId)).toBeUndefined();
				expect(registry.getAll().some(model => model.provider === provider && model.id === imageModelId)).toBe(
					false,
				);
				expect(
					registry.getAvailable().some(model => model.provider === provider && model.id === imageModelId),
				).toBe(false);
			} finally {
				await registry.dispose();
			}
		});

		test("AIGROW image-only catalog retires removed chat models without stale fallback", async () => {
			const provider = "aigrow";
			const endpoint = "https://aigrow.gg/v1";
			const chatId = "claude-haiku-5.5";
			const imageModelId = "gpt-image-2.6-flare";
			authStorage.setRuntimeApiKey(provider, "online-aigrow-key");
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						catalogFormat: "aigrow",
						apiByModelPrefix: { claude: "openai-completions", "anthropic/claude": "openai-completions" },
					},
				},
			});
			let requests = 0;
			using _hook = hookFetch(input => {
				if (String(input) !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${String(input)}`);
				requests++;
				return Response.json({ data: requests === 1 ? [{ id: chatId }] : [{ id: imageModelId }] });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, chatId)?.api).toBe("openai-completions");

				await registry.refreshProvider(provider, "online");

				expect(registry.find(provider, chatId)).toBeUndefined();
				expect(registry.getAll().some(model => model.provider === provider && model.id === chatId)).toBe(false);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "empty",
					stale: false,
					models: [],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("AIGROW image-only catalog mixed with malformed rows is not authoritative", async () => {
			const provider = "aigrow";
			const endpoint = "https://aigrow.gg/v1";
			const chatId = "claude-haiku-5.5";
			const imageModelId = "gpt-image-2.6-flare";
			authStorage.setRuntimeApiKey(provider, "malformed-aigrow-key");
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						catalogFormat: "aigrow",
						apiByModelPrefix: { claude: "openai-completions", "anthropic/claude": "openai-completions" },
					},
				},
			});
			let requests = 0;
			using _hook = hookFetch(input => {
				if (String(input) !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${String(input)}`);
				requests++;
				const data = requests === 1 ? [{ id: chatId }] : [{ id: imageModelId }, { id: "unsafe\nrow" }];
				return Response.json({ data });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, chatId)).toBeDefined();

				await registry.refreshProvider(provider, "online");

				expect(registry.find(provider, chatId)).toBeDefined();
				expect(registry.getProviderDiscoveryState(provider)?.error).toBeDefined();
			} finally {
				await registry.dispose();
			}
		});

		test("response-only supported_endpoint_types rows are withheld from a Chat Completions provider", async () => {
			const provider = "xindu";
			const endpoint = "https://xindu.xyz/v1";
			const responseOnlyId = "gpt-6-response-only";
			const chatId = "gpt-6-chat";
			const anthropicId = "claude-sonnet-5";
			authStorage.setRuntimeApiKey(provider, "endpoint-admission-key");
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						apiByModelPrefix: { claude: "openai-completions", "anthropic/claude": "openai-completions" },
					},
				},
			});
			using _hook = hookFetch(input => {
				if (String(input) !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${String(input)}`);
				return Response.json({
					data: [
						{ id: responseOnlyId, supported_endpoint_types: ["openai-responses"] },
						{ id: chatId, supported_endpoint_types: ["openai"] },
						{ id: anthropicId, supported_endpoint_types: ["anthropic"] },
					],
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");

				// The Chat Completions adapter posts to /chat/completions, which the row did
				// not advertise, so it must not become selectable.
				expect(registry.find(provider, responseOnlyId)).toBeUndefined();
				expect(registry.find(provider, chatId)?.api).toBe("openai-completions");
				expect(registry.find(provider, anthropicId)?.api).toBe("anthropic-messages");
			} finally {
				await registry.dispose();
			}
		});

		test("response-only supported_endpoint_types rows are admitted when the provider routes Responses", async () => {
			const provider = "xindu";
			const endpoint = "https://xindu.xyz/v1";
			const responseOnlyId = "gpt-6-response-only";
			authStorage.setRuntimeApiKey(provider, "endpoint-admission-responses-key");
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(input => {
				if (String(input) !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${String(input)}`);
				return Response.json({ data: [{ id: responseOnlyId, supported_endpoint_types: ["openai-responses"] }] });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");

				expect(registry.find(provider, responseOnlyId)?.api).toBe("openai-responses");
			} finally {
				await registry.dispose();
			}
		});

		test("AIGROW endpoint-only catalog retires previously discovered chat models", async () => {
			const provider = "aigrow";
			const endpoint = "https://aigrow.gg/v1";
			const chatId = "claude-haiku-5.5";
			authStorage.setRuntimeApiKey(provider, "endpoint-only-aigrow-key");
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: {
						type: "openai-models-list",
						catalogFormat: "aigrow",
						apiByModelPrefix: { claude: "openai-completions", "anthropic/claude": "openai-completions" },
					},
				},
			});
			let requests = 0;
			using _hook = hookFetch(input => {
				if (String(input) !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${String(input)}`);
				requests++;
				const data =
					requests === 1 ? [{ id: chatId }] : [{ id: "embed-only-row", supported_endpoint_types: ["embeddings"] }];
				return Response.json({ data });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, chatId)).toBeDefined();

				await registry.refreshProvider(provider, "online");

				// A safely recognized AIGROW catalog that withholds every row by advertised
				// endpoint capability is authoritative: the stale chat row is retired
				// instead of being served from the discovery cache.
				expect(registry.find(provider, chatId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === chatId)).toBe(
					false,
				);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "empty",
					stale: false,
					models: [],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("Impact Relay refresh removes models omitted from the admitted priced catalog while preserving configured models", async () => {
			const provider = "impact-relay";
			const endpoint = "https://impact-relay.example.com/v1";
			const keptId = "relay-kept";
			const droppedId = "relay-dropped";
			const pinnedId = "relay-pinned";
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					apiKey: "impact-refresh-key",
					models: [
						{
							id: pinnedId,
							cost: { input: 9, output: 10, cacheRead: 0, cacheWrite: 0 },
						},
					],
					discovery: { type: "openai-models-list", catalogFormat: "impact-relay" },
				},
			});
			let requestCount = 0;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				requestCount++;
				const pricing = {
					unit: "usd_per_1m_tokens",
					input: 1,
					output: 2,
					cached_input: 0.5,
					cache_write: 0.25,
				};
				const data =
					requestCount === 1
						? [
								{ id: keptId, pricing },
								{ id: droppedId, pricing: { ...pricing, input: 3, output: 4 } },
								{ id: pinnedId, pricing },
							]
						: [
								{ id: keptId, pricing },
								{ id: droppedId, pricing: { ...pricing, unit: "credits", input: 3, output: 4 } },
							];
				return new Response(JSON.stringify({ data }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, droppedId)?.cost).toEqual({
					input: 3,
					output: 4,
					cacheRead: 0.5,
					cacheWrite: 0.25,
				});
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === droppedId)).toBe(
					true,
				);
				expect(registry.find(provider, pinnedId)?.cost).toEqual({
					input: 9,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
				});

				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, droppedId)).toBeUndefined();
				expect(registry.getAvailable().some(model => model.provider === provider && model.id === droppedId)).toBe(
					false,
				);
				expect(registry.find(provider, keptId)?.cost).toEqual({
					input: 1,
					output: 2,
					cacheRead: 0.5,
					cacheWrite: 0.25,
				});
				expect(registry.find(provider, pinnedId)?.cost).toEqual({
					input: 9,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
				});
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [keptId],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("Impact Relay all-unpriced refresh clears previously admitted dynamic models while preserving configured models", async () => {
			const provider = "impact-relay";
			const endpoint = "https://impact-relay.example.com/v1";
			const keptId = "relay-kept-all-unpriced";
			const droppedId = "relay-dropped-all-unpriced";
			const pinnedId = "relay-pinned-all-unpriced";
			const pricing = {
				unit: "usd_per_1m_tokens",
				input: 1,
				output: 2,
				cached_input: 0.5,
				cache_write: 0.25,
			};
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					apiKey: "impact-all-unpriced-key",
					models: [
						{
							id: pinnedId,
							cost: { input: 9, output: 10, cacheRead: 0, cacheWrite: 0 },
						},
					],
					discovery: { type: "openai-models-list", catalogFormat: "impact-relay" },
				},
			});
			let requestCount = 0;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				requestCount++;
				const data =
					requestCount === 1
						? [
								{ id: keptId, pricing },
								{ id: droppedId, pricing: { ...pricing, input: 3, output: 4 } },
								{ id: pinnedId, pricing },
							]
						: [{ id: keptId }, { id: droppedId, pricing: { ...pricing, unit: "credits" } }];
				return new Response(JSON.stringify({ data }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, keptId)?.cost).toEqual({
					input: 1,
					output: 2,
					cacheRead: 0.5,
					cacheWrite: 0.25,
				});
				expect(registry.find(provider, droppedId)?.cost).toEqual({
					input: 3,
					output: 4,
					cacheRead: 0.5,
					cacheWrite: 0.25,
				});
				expect(
					registry
						.getAvailable()
						.some(model => model.provider === provider && (model.id === keptId || model.id === droppedId)),
				).toBe(true);
				expect(registry.find(provider, pinnedId)?.cost).toEqual({
					input: 9,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
				});

				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, keptId)).toBeUndefined();
				expect(registry.find(provider, droppedId)).toBeUndefined();
				expect(
					registry
						.getAvailable()
						.some(model => model.provider === provider && (model.id === keptId || model.id === droppedId)),
				).toBe(false);
				expect(registry.find(provider, pinnedId)?.cost).toEqual({
					input: 9,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
				});
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "empty",
					stale: false,
					models: [],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("Impact Relay targeted cache-hit refresh evicts models omitted by fresh authoritative caches including empty catalogs", async () => {
			const provider = "impact-relay";
			const endpoint = "https://impact-relay.example.com/v1";
			const droppedId = "relay-cache-evicted";
			const keptId = "relay-cache-kept";
			const apiKey = "impact-relay-cache-hit-key";
			const droppedModel: Model<"openai-completions"> = {
				id: droppedId,
				name: droppedId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			const keptModel: Model<"openai-completions"> = {
				...droppedModel,
				id: keptId,
				name: keptId,
				cost: { input: 3, output: 4, cacheRead: 1, cacheWrite: 2 },
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list", catalogFormat: "impact-relay" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
				{ catalogPolicy: "impact-relay-v1" },
			);
			writeModelCache(
				provider,
				Date.now(),
				[droppedModel, keptModel],
				true,
				"",
				cacheDbPath,
				[droppedId, keptId],
				provenance,
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				const hasAvailable = (id: string) =>
					registry.getAvailable().some(model => model.provider === provider && model.id === id);
				expect(registry.find(provider, droppedId)).toBeDefined();
				expect(registry.find(provider, keptId)).toBeDefined();
				expect(hasAvailable(droppedId)).toBe(true);
				expect(hasAvailable(keptId)).toBe(true);

				let modelsListRequests = 0;
				using _hook = hookFetch(() => {
					modelsListRequests++;
					throw new Error("fresh authoritative cache must not make a models-list request");
				});

				// Another process publishes a fresh authoritative catalog that omits the dropped model.
				writeModelCache(provider, Date.now(), [keptModel], true, "", cacheDbPath, [keptId], provenance);
				await registry.refreshProvider(provider, "online-if-uncached");

				expect(modelsListRequests).toBe(0);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [keptId],
				});
				expect(registry.find(provider, droppedId)).toBeUndefined();
				expect(hasAvailable(droppedId)).toBe(false);
				expect(registry.getAll().some(model => model.provider === provider && model.id === droppedId)).toBe(false);
				expect(registry.find(provider, keptId)?.cost).toEqual({
					input: 3,
					output: 4,
					cacheRead: 1,
					cacheWrite: 2,
				});
				expect(hasAvailable(keptId)).toBe(true);

				// A fresh authoritative empty catalog evicts the remaining discovered model.
				writeModelCache(provider, Date.now(), [], true, "", cacheDbPath, [], provenance);
				await registry.refreshProvider(provider, "online-if-uncached");

				expect(modelsListRequests).toBe(0);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "empty",
					stale: false,
					models: [],
				});
				expect(registry.find(provider, keptId)).toBeUndefined();
				expect(hasAvailable(keptId)).toBe(false);
				expect(registry.getAll().some(model => model.provider === provider && model.id === keptId)).toBe(false);
			} finally {
				await registry.dispose();
			}
		});

		test("generic provider named impact-relay keeps generic discovery admission and cache provenance", async () => {
			const provider = "impact-relay";
			const endpoint = "https://relay.example.com/v1";
			const modelId = "generic-relay-model";
			const apiKey = "generic-impact-relay-key";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider,
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			authStorage.setRuntimeApiKey(provider, apiKey);
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, apiKey),
				endpoint,
				"openai-completions",
			);
			writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], provenance);
			let requests = 0;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				requests++;
				return new Response(JSON.stringify({ data: [{ id: modelId }, { id: "relay-second" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				expect(requests).toBe(0);
				expect(registry.find(provider, modelId)?.cost).toEqual({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
				});

				await registry.refreshProvider(provider, "online");
				expect(requests).toBe(1);
				expect(registry.find(provider, modelId)).toBeDefined();
				expect(registry.find(provider, "relay-second")?.cost).toEqual({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
				});
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
					status: "ok",
					stale: false,
					models: [modelId, "relay-second"],
				});
			} finally {
				await registry.dispose();
			}
		});

		test("admits Anthropic-only supported_endpoint_types chat rows and routes them to anthropic-messages", async () => {
			const provider = "anthropic-only-gateway";
			const endpoint = "https://gateway.example.com/v1";
			const claudeId = "claude-sonnet-4-6";
			const anthropicOwnedId = "route-specific-chat-model";
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					apiKey: "anthropic-only-gateway-key",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				return new Response(
					JSON.stringify({
						data: [
							{ id: claudeId, owned_by: "anthropic", supported_endpoint_types: ["anthropic"] },
							{
								id: anthropicOwnedId,
								owned_by: "anthropic",
								supported_endpoint_types: ["anthropic"],
							},
							{ id: "text-embedding-3-large", supported_endpoint_types: ["embeddings"] },
							{ id: "sora-2", supported_endpoint_types: ["openai-video"] },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, claudeId)?.api).toBe("anthropic-messages");
				expect(registry.find(provider, anthropicOwnedId)?.api).toBe("anthropic-messages");
				expect(registry.find(provider, "text-embedding-3-large")).toBeUndefined();
				expect(registry.find(provider, "sora-2")).toBeUndefined();
			} finally {
				await registry.dispose();
			}
		});

		test("Impact Relay reasoning capability alone does not enable effort controls", async () => {
			const provider = "impact-relay";
			const endpoint = "https://impact-relay.example.com/v1";
			const pricing = {
				unit: "usd_per_1m_tokens",
				input: 1,
				output: 2,
				cached_input: 0.5,
				cache_write: 0.25,
			};
			const modelIds = [
				"relay-reasoning-without-efforts",
				"relay-reasoning-empty-efforts",
				"relay-reasoning-unrecognized-efforts",
			];
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					apiKey: "impact-reasoning-capability-key",
					discovery: { type: "openai-models-list", catalogFormat: "impact-relay" },
				},
			});
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== `${endpoint}/models`) throw new Error(`Unexpected URL: ${url}`);
				return new Response(
					JSON.stringify({
						data: [
							{ id: modelIds[0], capabilities: ["reasoning"], pricing },
							{ id: modelIds[1], capabilities: ["reasoning"], reasoning_efforts: [], pricing },
							{
								id: modelIds[2],
								capabilities: ["reasoning"],
								reasoning_efforts: ["turbo", "extreme"],
								pricing,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			try {
				await registry.refreshProvider(provider, "online");
				for (const modelId of modelIds) {
					const model = registry.find(provider, modelId);
					expect(model?.reasoning).toBe(true);
					expect(model?.cost).toEqual({
						input: 1,
						output: 2,
						cacheRead: 0.5,
						cacheWrite: 0.25,
					});
					expect(getOpenAICompat(model)?.supportsReasoningEffort).toBe(false);
					expect(model?.thinking).toBeUndefined();
					expect(model ? getSupportedEfforts(model) : []).toEqual([]);
				}
			} finally {
				await registry.dispose();
			}
		});

		test("retains fresh authoritative empty discovery evidence after online-if-uncached refresh", async () => {
			const provider = "openai";
			const endpoint = "http://127.0.0.1:1234/v1";
			authStorage.setRuntimeApiKey(provider, "empty-openai-discovery-key");
			writeRawModelsJson({
				openai: {
					baseUrl: endpoint,
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration(provider, "empty-openai-discovery-key"),
				endpoint,
				"openai-responses",
			);
			writeModelCache(provider, Date.now(), [], true, "", cacheDbPath, [], provenance);

			const bundledModel = getBundledModels(provider)[0];
			if (!bundledModel) throw new Error("Expected a bundled OpenAI model");
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			const hasAvailableOpenAiModel = () =>
				registry.getAvailable().some(model => model.provider === provider && model.id === bundledModel.id);
			// Empty discovery no longer deletes bundled entries from the catalog.
			expect(hasAvailableOpenAiModel()).toBe(true);

			let modelsListRequests = 0;
			using _hook = hookFetch(() => {
				modelsListRequests++;
				throw new Error("fresh authoritative empty cache must not make a models-list request");
			});
			await registry.refreshProvider(provider, "online-if-uncached");

			expect(modelsListRequests).toBe(0);
			expect(registry.getProviderDiscoveryState(provider)).toMatchObject({
				status: "empty",
				stale: false,
				models: [],
				fetchedAt: expect.any(Number),
			});
			expect(hasAvailableOpenAiModel()).toBe(true);
			await registry.dispose();
		});

		test("does not mutate configured discovery evidence during stored-credential cache validation", async () => {
			const modelId = "stored-litellm-model";
			const endpoint = "http://localhost:4000/v1";
			const cachedModel: Model<"openai-completions"> = {
				id: modelId,
				name: modelId,
				api: "openai-completions",
				provider: "stored-discovery",
				baseUrl: endpoint,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			await authStorage.set("stored-discovery", [
				{ type: "api_key", key: "stored-discovery-key", origin: "http://localhost:4000" },
			]);
			writeRawModelsJson({
				"stored-discovery": {
					baseUrl: endpoint,
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			});
			const provenance = configuredDiscoveryProvenance(
				authStorage.getProviderEvidenceGeneration("stored-discovery", "stored-discovery-key"),
				endpoint,
				"openai-completions",
			);
			writeModelCache("stored-discovery", Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], provenance);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), {
				automaticRefresh: false,
			});
			expect(
				registry
					.getAvailable()
					.filter(model => model.provider === "stored-discovery")
					.map(model => model.id),
			).not.toContain(modelId);
			{
				using _cacheHook = hookFetch(input => {
					throw new Error(`unexpected cache-validation request: ${String(input)}`);
				});
				await registry.refreshProvider("stored-discovery", "online-if-uncached");
			}
			expect(
				registry
					.getAvailable()
					.filter(model => model.provider === "stored-discovery")
					.map(model => model.id),
			).toContain(modelId);
			expect(activeRowsFor(registry, ["stored-discovery"])).toEqual([
				{ provider: "stored-discovery", connectionKind: "credential" },
			]);

			using _hook = hookFetch(() => {
				throw new Error("configured discovery unavailable");
			});
			await registry.refreshProvider("stored-discovery", "online");
			expect(
				registry
					.getAvailable()
					.filter(model => model.provider === "stored-discovery")
					.map(model => model.id),
			).toContain(modelId);
			expect(activeRowsFor(registry, ["stored-discovery"])).toEqual([]);

			// Restore the valid row after the failed online probe. The model remains
			// in the merged catalog, but this exact credential-scoped read is
			// observational and must not restore configured discovery authority.
			writeModelCache("stored-discovery", Date.now(), [cachedModel], true, "", cacheDbPath, [modelId], provenance);
			const credential = authStorage
				.exportSnapshot()
				.credentials.find(entry => entry.provider === "stored-discovery");
			expect(credential).toBeDefined();
			expect(
				registry.validateModelForStoredLiteralCredential("stored-discovery", modelId, {
					kind: "id",
					value: String(credential!.id),
				}),
			).toBe(true);
			expect(activeRowsFor(registry, ["stored-discovery"])).toEqual([]);
			await registry.dispose();
		});

		test("does not advertise a fresh configured-discovery cache reused without a probe", async () => {
			const cachedModel: Model<"openai-responses"> = {
				id: "cached-model",
				name: "Cached Model",
				api: "openai-responses",
				provider: "discovery-provider",
				baseUrl: "http://127.0.0.1:1234/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "http://127.0.0.1:1234/v1",
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			writeModelCache("discovery-provider", Date.now(), [cachedModel], true, "", cacheDbPath);
			using _hook = hookFetch(() => {
				throw new Error("online-if-uncached must reuse the fresh cache");
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("idle");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
			await registry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("unavailable");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
		});
		test("advertises credentialless cached discovery without credential evidence", () => {
			const cachedModel: Model<"openai-responses"> = {
				id: "cached-model",
				name: "Cached Model",
				api: "openai-responses",
				provider: "credentialless-provider",
				baseUrl: "http://127.0.0.1:1234/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				"credentialless-provider": {
					baseUrl: "http://127.0.0.1:1234/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			writeModelCache("credentialless-provider", Date.now(), [cachedModel], true, "", cacheDbPath);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.getProviderDiscoveryState("credentialless-provider")?.status).toBe("idle");
			expect(activeRowsFor(registry, ["credentialless-provider"])).toEqual([]);
		});
		test("normalizes cached LM Studio root endpoints for custom providers", () => {
			const cachedModel: Model<"openai-completions"> = {
				id: "cached-model",
				name: "Cached Model",
				api: "openai-completions",
				provider: "custom-lm-studio",
				baseUrl: "http://127.0.0.1:1234/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				"custom-lm-studio": {
					baseUrl: "http://127.0.0.1:1234",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "lm-studio" },
				},
			});
			writeModelCache("custom-lm-studio", Date.now(), [cachedModel], true, "", cacheDbPath);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(activeRowsFor(registry, ["custom-lm-studio"])).toEqual([]);
		});
		test("advertises configured vLLM cached discovery without descriptor evidence", () => {
			const cachedModel: Model<"openai-completions"> = {
				id: "cached-model",
				name: "Cached Model",
				api: "openai-completions",
				provider: "vllm",
				baseUrl: "http://127.0.0.1:8000/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				vllm: {
					baseUrl: "http://127.0.0.1:8000/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			writeModelCache("vllm", Date.now(), [cachedModel], true, "", cacheDbPath);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.getProviderDiscoveryState("vllm")?.status).toBe("idle");
			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("does not advertise credentialless cached discovery from an obsolete endpoint", () => {
			const cachedModel: Model<"openai-responses"> = {
				id: "cached-model",
				name: "Cached Model",
				api: "openai-responses",
				provider: "credentialless-provider",
				baseUrl: "http://127.0.0.1:1234/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				"credentialless-provider": {
					baseUrl: "http://127.0.0.1:5678/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			writeModelCache("credentialless-provider", Date.now(), [cachedModel], true, "", cacheDbPath);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.getProviderDiscoveryState("credentialless-provider")?.status).toBe("idle");
			expect(activeRowsFor(registry, ["credentialless-provider"])).toEqual([]);
		});
		test("does not advertise cached Ollama models without credentialless discovery provenance", () => {
			const restoreBaseUrl = setEnvForTest("OLLAMA_BASE_URL", "http://127.0.0.1:11434");
			const restoreApiKey = unsetEnvForTest("OLLAMA_API_KEY");
			try {
				const cachedModel: Model<"openai-completions"> = {
					id: "cached-ollama-model",
					name: "Cached Ollama Model",
					api: "openai-completions",
					provider: "ollama",
					baseUrl: "http://127.0.0.1:11434/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				};
				writeModelCache("ollama", Date.now(), [cachedModel], true, "", cacheDbPath);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				expect(registry.getProviderDiscoveryState("ollama")?.status).toBe("idle");
				expect(activeRowsFor(registry, ["ollama"])).toEqual([]);
			} finally {
				restoreApiKey();
				restoreBaseUrl();
			}
		});
		test("does not advertise cached LM Studio models without credentialless discovery provenance", () => {
			const restoreBaseUrl = setEnvForTest("LM_STUDIO_BASE_URL", "http://127.0.0.1:1234");
			const restoreApiKey = unsetEnvForTest("LM_STUDIO_API_KEY");
			try {
				const cachedModel: Model<"openai-completions"> = {
					id: "cached-lm-studio-model",
					name: "Cached LM Studio Model",
					api: "openai-completions",
					provider: "lm-studio",
					baseUrl: "http://127.0.0.1:1234/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				};
				writeModelCache("lm-studio", Date.now(), [cachedModel], true, "", cacheDbPath);

				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				expect(registry.getProviderDiscoveryState("lm-studio")?.status).toBe("idle");
				expect(activeRowsFor(registry, ["lm-studio"])).toEqual([]);
			} finally {
				restoreApiKey();
				restoreBaseUrl();
			}
		});
		test("keeps signed LM Studio endpoint queries out of the model cache", async () => {
			const restoreBaseUrl = setEnvForTest("LM_STUDIO_BASE_URL", "https://lm-studio.example?sig=lm-studio-secret");
			const restoreApiKey = unsetEnvForTest("LM_STUDIO_API_KEY");
			try {
				using _hook = hookFetch(input => {
					expect(String(input)).toBe("https://lm-studio.example/v1/models?sig=lm-studio-secret");
					return new Response(JSON.stringify({ data: [{ id: "lm-studio-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("lm-studio", "online");

				expect(registry.find("lm-studio", "lm-studio-model")?.baseUrl).toBe(
					"https://lm-studio.example?sig=lm-studio-secret",
				);
				const cached = readModelCache<Api>("lm-studio", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.models[0]?.baseUrl).toBe("https://lm-studio.example/v1");
				expect(cached?.dynamicModelProvenance).toStartWith("gajae:non-cacheable-configured:");
				expect(JSON.stringify(cached)).not.toContain("lm-studio-secret");
			} finally {
				restoreApiKey();
				restoreBaseUrl();
			}
		});
		test("records configured discovery evidence after resolving a stored command key", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async config => (config === "!discovery-key" ? "resolved-discovery-key" : undefined),
			});
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("discovery-provider", [
				{ type: "api_key", key: "!discovery-key", origin: "https://discovery.example.com" },
			]);
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online");

			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
			await registry.refreshProvider("discovery-provider", "online-if-uncached");

			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("ok");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		});
		test("forces an online configured discovery probe after the credential changes", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			let requests = 0;
			using _hook = hookFetch(() => {
				requests++;
				return new Response(JSON.stringify({ data: [{ id: `discovered-model-${requests}` }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online");
			authStorage.setRuntimeApiKey("discovery-provider", "credential-b");
			await registry.refreshProvider("discovery-provider", "online-if-uncached");

			expect(requests).toBe(2);
			expect(registry.find("discovery-provider", "discovered-model-2")).toBeDefined();
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		});
		test("reuses a fresh configured discovery cache with zero fetches on provider-tab revisit", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			let requests = 0;
			using _hook = hookFetch(() => {
				requests++;
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(requests).toBeGreaterThan(0);
			expect(registry.find("discovery-provider", "discovered-model")).toBeDefined();

			// Same credentials and endpoint: the published provenance fingerprint
			// matches, so a fresh-cache revisit must not touch the network.
			const requestsAfterFetch = requests;
			await registry.refreshProvider("discovery-provider", "online-if-uncached");

			expect(requests).toBe(requestsAfterFetch);
			expect(registry.find("discovery-provider", "discovered-model")).toBeDefined();
			const state = registry.getProviderDiscoveryState("discovery-provider");
			expect(state?.status).toBe("ok");
			// Cache-served revisit reports the cache row's fetch time, not "now".
			const row = readModelCache(
				"discovery-provider",
				24 * 60 * 60 * 1000,
				Date.now,
				path.join(tempDir, "models.db"),
			);
			expect(state?.fetchedAt).toBe(row?.updatedAt);
		});

		test("invalidates configured discovery evidence when the provider configuration generation changes", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovery-provider", "online");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);

			const row = registry.getCurrentModelRow("discovery-provider", "discovered-model", undefined);
			if (!row) throw new Error("Expected a discovered model before reconfiguration");
			expect(await registry.hasCurrentModelEvidence(row, undefined)).toBe(true);
			const originalConfigurationGeneration = authStorage.getProviderConfigurationGeneration.bind(authStorage);
			const configurationGenerationSpy = vi
				.spyOn(authStorage, "getProviderConfigurationGeneration")
				.mockImplementation(
					(provider, owner) =>
						originalConfigurationGeneration(provider, owner) + (provider === "discovery-provider" ? 1 : 0),
				);
			try {
				expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
				expect(await registry.hasCurrentModelEvidence(row, undefined)).toBe(false);
			} finally {
				configurationGenerationSpy.mockRestore();
			}
		});

		test("restores non-secret provider transport headers on cached configured-discovery models after a reboot", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
					headers: { "X-Tenant-Id": "tenant-a" },
				},
			});
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovery-provider", "online-if-uncached");
			const liveModel = registry.find("discovery-provider", "discovered-model");
			expect(liveModel?.headers?.["X-Tenant-Id"]).toBe("tenant-a");
			// The persisted cache row itself is header-sanitized.
			const row = readModelCache(
				"discovery-provider",
				24 * 60 * 60 * 1000,
				Date.now,
				path.join(tempDir, "models.db"),
			);
			expect(row?.models[0]?.headers?.["X-Tenant-Id"]).toBeUndefined();

			// A rebooted registry serves the same cache row synchronously and must
			// re-derive the provider transport override, so the model keeps its
			// non-secret request headers without waiting for an online refetch.
			const rebooted = new ModelRegistry(authStorage, modelsJsonPath);
			const rebootedModel = rebooted.find("discovery-provider", "discovered-model");
			expect(rebootedModel).toBeDefined();
			expect(rebootedModel?.headers?.["X-Tenant-Id"]).toBe("tenant-a");
		});
		test("re-fetches configured discovery when an effective request header changes under constant credential and endpoint", async () => {
			const discoveryConfigWithHeaders = (headers: Record<string, string>) => ({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					headers,
				},
			});
			writeRawModelsJson(discoveryConfigWithHeaders({ "X-Tenant-Id": "tenant-a" }));
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			let requests = 0;
			const seenTenantHeaders: Array<string | null> = [];
			using _hook = hookFetch((_input, init) => {
				requests++;
				seenTenantHeaders.push(new Headers(init?.headers).get("X-Tenant-Id"));
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(requests).toBeGreaterThan(0);
			expect(seenTenantHeaders.at(-1)).toBe("tenant-a");
			const requestsBeforeHeaderChange = requests;

			// Same credential and endpoint, different tenant header: the cached
			// catalog was discovered under a different effective request context,
			// so the published provenance must not vouch for it — a fresh-cache
			// visit has to re-fetch instead of serving the old tenant's models.
			writeRawModelsJson(discoveryConfigWithHeaders({ "X-Tenant-Id": "tenant-b" }));
			const rebootedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await rebootedRegistry.refreshProvider("discovery-provider", "online-if-uncached");

			expect(requests).toBeGreaterThan(requestsBeforeHeaderChange);
			expect(seenTenantHeaders.at(-1)).toBe("tenant-b");
		});
		test("never persists secret-header-derived provenance and fails closed on cache reuse", async () => {
			const secretHeaders = [
				"aUtHoRiZaTiOn",
				"X-API-KEY",
				"Cookie",
				"X-Custom-Service-Token",
				"X-AuthToken",
				"X-ClientSecret",
				"X-DbPassword",
				"X-ServiceCredential",
				"X-CustomApiKey",
				"X-Access-Key",
				"X-Auth",
				"X-Functions-Key",
				"X-Signature",
				"X-AccessKey",
				"X-SignatureV1",
				"CF-Access-Jwt-Assertion",
				"X-Hockey-Team",
				"X-Monkey-Id",
				"X-Vendor-Nonce",
			];
			for (const headerName of secretHeaders) {
				const config = (value: string) => ({
					"discovery-provider": {
						baseUrl: "https://discovery.example.com/v1",
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						headers: { [headerName]: value },
					},
				});
				writeRawModelsJson(config("pin-0001"));
				authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
				let requests = 0;
				using _hook = hookFetch(() => {
					requests++;
					return new Response(JSON.stringify({ data: [{ id: `secret-model-${requests}` }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});

				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("discovery-provider", "online-if-uncached");
				const row = readModelCache("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				const authEvidence = authStorage.getProviderEvidenceGeneration("discovery-provider", "credential-a");
				const candidateDigests = ["pin-0000", "pin-0001", "pin-0002"].map(value =>
					crypto
						.createHash("sha256")
						.update("gajae:model-discovery-provenance\0")
						.update(
							JSON.stringify({
								authEvidence,
								endpoint: "https://discovery.example.com/v1;authority=",
								headers: [[headerName.toLowerCase(), value]],
								discoveryType: "openai-models-list",
								api: "openai-responses",
								apiByModelPrefix: [],
								modelsDevProvider: "",
							}),
						)
						.digest("hex"),
				);
				expect(candidateDigests).not.toContain(row?.dynamicModelProvenance);
				expect(row?.dynamicModelProvenance).toStartWith("gajae:non-cacheable-configured:");
				expect(JSON.stringify(row?.models)).not.toContain("pin-0001");
				expect(row?.models.every(model => model.headers === undefined)).toBe(true);

				const requestsAfterFirstFetch = requests;
				const offlineRegistry = new ModelRegistry(authStorage, modelsJsonPath);
				await offlineRegistry.refreshProvider("discovery-provider", "offline");
				expect(requests).toBe(requestsAfterFirstFetch);
				expect(offlineRegistry.find("discovery-provider", "secret-model-1")).toBeUndefined();

				const sameSecretRegistry = new ModelRegistry(authStorage, modelsJsonPath);
				await sameSecretRegistry.refreshProvider("discovery-provider", "online-if-uncached");
				expect(requests).toBeGreaterThan(requestsAfterFirstFetch);

				writeRawModelsJson(config("pin-0002"));
				const changedSecretRegistry = new ModelRegistry(authStorage, modelsJsonPath);
				const requestsBeforeChange = requests;
				await changedSecretRegistry.refreshProvider("discovery-provider", "online-if-uncached");
				expect(requests).toBeGreaterThan(requestsBeforeChange);
			}
		}, 60_000);
		test("does not expose a prior non-secret cache after switching to secret headers offline", async () => {
			const config = (headers: Record<string, string>) => ({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					headers,
				},
			});
			writeRawModelsJson(config({ "X-Tenant-Id": "tenant-a" }));
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "prior-tenant-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const first = new ModelRegistry(authStorage, modelsJsonPath);
			await first.refreshProvider("discovery-provider", "online");
			expect(first.find("discovery-provider", "prior-tenant-model")).toBeDefined();

			writeRawModelsJson(config({ Authorization: "Bearer pin-0001" }));
			const secretContext = new ModelRegistry(authStorage, modelsJsonPath);
			await secretContext.refreshProvider("discovery-provider", "offline");
			expect(secretContext.find("discovery-provider", "prior-tenant-model")).toBeUndefined();
		});
		test("removes already-published secret-context models on same-registry offline refresh", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					headers: { Authorization: "Bearer pin-0001" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "secret-live-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovery-provider", "online");
			expect(registry.find("discovery-provider", "secret-live-model")).toBeDefined();
			await registry.refreshProvider("discovery-provider", "offline");
			expect(registry.find("discovery-provider", "secret-live-model")).toBeUndefined();
		});
		test("preserves bundled same-id models when secret-context dynamic rows are cleared", async () => {
			writeRawModelsJson({
				anthropic: {
					baseUrl: "https://discovery.example.com/v1",
					api: "anthropic-messages",
					discovery: { type: "openai-models-list" },
					headers: { Authorization: "Bearer pin-0001" },
				},
			});
			authStorage.setRuntimeApiKey("anthropic", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("anthropic", "online");
			expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeDefined();
			await registry.refreshProvider("anthropic", "offline");
			expect(registry.find("anthropic", "claude-sonnet-4-5")).toBeDefined();
		});
		test("keeps audited non-secret request-shaping headers cacheable", async () => {
			for (const headerName of ["X-Tenant-Id", "X-Project-Id", "OpenAI-Organization"]) {
				writeRawModelsJson({
					"discovery-provider": {
						baseUrl: "https://discovery.example.com/v1",
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						headers: { [headerName]: "team-a" },
					},
				});
				authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
				let requests = 0;
				using _hook = hookFetch(() => {
					requests++;
					return new Response(JSON.stringify({ data: [{ id: "cacheable-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});

				const first = new ModelRegistry(authStorage, modelsJsonPath);
				await first.refreshProvider("discovery-provider", "online-if-uncached");
				const requestsAfterFirstFetch = requests;
				const second = new ModelRegistry(authStorage, modelsJsonPath);
				await second.refreshProvider("discovery-provider", "online-if-uncached");
				expect(requests).toBe(requestsAfterFirstFetch);
				expect(second.find("discovery-provider", "cacheable-model")).toBeDefined();
			}
		});
		test("never persists userinfo-derived provenance or reuses its cache", async () => {
			const config = (baseUrl: string) => ({
				"discovery-provider": {
					baseUrl,
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			writeRawModelsJson(config("https://tenant-a:tenant-a-secret@discovery.example.com/v1"));
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			let requests = 0;
			using _hook = hookFetch(() => {
				requests++;
				return new Response(JSON.stringify({ data: [{ id: "userinfo-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await firstRegistry.refreshProvider("discovery-provider", "online-if-uncached");
			const requestsAfterFirstFetch = requests;
			expect(
				readModelCache("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.dynamicModelProvenance,
			).toStartWith("gajae:non-cacheable-configured:");

			const sameContextRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await sameContextRegistry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(requests).toBeGreaterThan(requestsAfterFirstFetch);
			expect(sameContextRegistry.find("discovery-provider", "userinfo-model")).toBeDefined();
			const offlineRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await offlineRegistry.refreshProvider("discovery-provider", "offline");
			expect(offlineRegistry.find("discovery-provider", "userinfo-model")).toBeUndefined();

			await Bun.sleep(10);
			writeRawModelsJson(config("https://tenant-b:tenant-b-secret@discovery.example.com/v1"));
			const changedContextRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await changedContextRegistry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(requests).toBeGreaterThan(requestsAfterFirstFetch + 1);
		}, 120_000);
		test("does not serve the previous tenant's cached models when a provenance-forced refetch fails", async () => {
			const discoveryConfigWithHeaders = (headers: Record<string, string>) => ({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
					headers,
				},
			});
			writeRawModelsJson(discoveryConfigWithHeaders({ "X-Tenant-Id": "tenant-a" }));
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			let failSubsequentFetches = false;
			using _hook = hookFetch((_input, _init) => {
				if (failSubsequentFetches) {
					return new Response("service unavailable", { status: 503 });
				}
				return new Response(JSON.stringify({ data: [{ id: "tenant-a-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(getModelsForProvider(registry, "discovery-provider").map(model => model.id)).toContain(
				"tenant-a-model",
			);

			// Switch tenants, then make the forced refetch fail. The cached rows
			// belong to tenant A's discovery context; the mismatched provenance
			// must keep them out of the selectable catalog — stale-while-error
			// never crosses a provenance boundary.
			writeRawModelsJson(discoveryConfigWithHeaders({ "X-Tenant-Id": "tenant-b" }));
			failSubsequentFetches = true;
			const rebootedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await rebootedRegistry.refreshProvider("discovery-provider", "online-if-uncached");
			expect(getModelsForProvider(rebootedRegistry, "discovery-provider").map(model => model.id)).not.toContain(
				"tenant-a-model",
			);
		});
		test("refreshes configured discovery when round-robin credentials change", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("discovery-provider", [
				{ type: "api_key", key: "credential-a", origin: "https://discovery.example.com" },
				{ type: "api_key", key: "credential-b", origin: "https://discovery.example.com" },
			]);
			const requestKeys: string[] = [];
			using _hook = hookFetch((_input, init) => {
				const key = (init?.headers as Record<string, string>).Authorization;
				requestKeys.push(key);
				return new Response(JSON.stringify({ data: [{ id: `discovered-model-${requestKeys.length}` }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online");
			await registry.refreshProvider("discovery-provider", "online-if-uncached");

			expect(requestKeys).toEqual(["Bearer credential-a", "Bearer credential-b"]);
			expect(registry.find("discovery-provider", "discovered-model-2")).toBeDefined();
		});
		test("keeps config and fallback auth local across registries sharing one AuthStorage", async () => {
			const provider = "owned-config-fallback-discovery";
			const modelsBPath = path.join(tempDir, "models-b.json");
			const config = (apiKey: string) => ({
				baseUrl: "https://owned-config.example.com/v1",
				api: "openai-responses",
				apiKey,
				discovery: { type: "openai-models-list" },
			});
			writeRawModelsJson({ [provider]: config("owner-a-static") });
			fs.writeFileSync(modelsBPath, JSON.stringify({ providers: { [provider]: config("owner-b-static") } }));
			const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			const secondRegistry = new ModelRegistry(authStorage, modelsBPath);
			const ownerA = firstRegistry.getAuthStorageOwner();
			const ownerB = secondRegistry.getAuthStorageOwner();
			const requests: string[] = [];
			using _hook = hookFetch((_input, init) => {
				requests.push((init?.headers as Record<string, string>).Authorization);
				return new Response(JSON.stringify({ data: [{ id: "owned-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			try {
				await expect(firstRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-a-static");
				await expect(secondRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-b-static");
				const evidenceA = authStorage.getProviderEvidenceGeneration(provider, "owner-a-static", ownerA);
				const configA = authStorage.getProviderConfigurationGeneration(provider, ownerA);

				secondRegistry.registerProvider(provider, {
					api: "openai-responses",
					baseUrl: "https://owned-config.example.com/v1",
					apiKey: "owner-b-runtime-v2",
				});
				await expect(secondRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-b-runtime-v2");
				await expect(firstRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-a-static");
				expect(authStorage.getProviderEvidenceGeneration(provider, "owner-a-static", ownerA)).toBe(evidenceA);
				expect(authStorage.getProviderConfigurationGeneration(provider, ownerA)).toBe(configA);

				authStorage.removeConfigApiKey(provider, ownerA);
				authStorage.removeConfigApiKey(provider, ownerB);
				await expect(firstRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-a-static");
				await expect(secondRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-b-runtime-v2");
				await firstRegistry.refreshProvider(provider, "online");
				await secondRegistry.refreshProvider(provider, "online");
				expect(requests.slice(-2)).toEqual(["Bearer owner-a-static", "Bearer owner-b-runtime-v2"]);

				await secondRegistry.dispose();
				await expect(firstRegistry.getApiKeyForProvider(provider)).resolves.toBe("owner-a-static");
				await firstRegistry.refreshProvider(provider, "online");
				expect(requests.at(-1)).toBe("Bearer owner-a-static");
			} finally {
				await Promise.all([firstRegistry.dispose(), secondRegistry.dispose()]);
			}
		});

		test("publishes discovery across sibling config changes but rejects own or shared-row changes", async () => {
			const provider = "owned-config-publication-discovery";
			const modelsBPath = path.join(tempDir, "models-publication-b.json");
			const config = (apiKey: string) => ({
				baseUrl: "https://owned-publication.example.com/v1",
				api: "openai-responses",
				apiKey,
				discovery: { type: "openai-models-list" },
			});
			writeRawModelsJson({ [provider]: config("publication-a") });
			fs.writeFileSync(modelsBPath, JSON.stringify({ providers: { [provider]: config("publication-b") } }));
			const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			const secondRegistry = new ModelRegistry(authStorage, modelsBPath);
			const responses = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
			const started = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
			let requestIndex = 0;
			using _hook = hookFetch(() => {
				const index = requestIndex++;
				started[index]!.resolve();
				return responses[index]!.promise;
			});
			try {
				const siblingRefresh = firstRegistry.refreshProvider(provider, "online");
				await started[0]!.promise;
				secondRegistry.registerProvider(provider, {
					api: "openai-responses",
					baseUrl: "https://owned-publication.example.com/v1",
					apiKey: "publication-b-v2",
				});
				responses[0]!.resolve(
					new Response(JSON.stringify({ data: [{ id: "sibling-config-change" }] }), { status: 200 }),
				);
				await siblingRefresh;
				expect(firstRegistry.find(provider, "sibling-config-change")).toBeDefined();

				const ownRefresh = firstRegistry.refreshProvider(provider, "online");
				await started[1]!.promise;
				firstRegistry.registerProvider(provider, {
					api: "openai-responses",
					baseUrl: "https://owned-publication.example.com/v1",
					apiKey: "publication-a-v2",
				});
				responses[1]!.resolve(
					new Response(JSON.stringify({ data: [{ id: "own-config-change" }] }), { status: 200 }),
				);
				await ownRefresh;
				expect(firstRegistry.find(provider, "own-config-change")).toBeUndefined();

				const rowRefresh = firstRegistry.refreshProvider(provider, "online");
				await started[2]!.promise;
				await authStorage.set(provider, [{ type: "api_key", key: "shared-row-change" }]);
				responses[2]!.resolve(
					new Response(JSON.stringify({ data: [{ id: "shared-row-change" }] }), { status: 200 }),
				);
				await rowRefresh;
				expect(firstRegistry.find(provider, "shared-row-change")).toBeUndefined();
			} finally {
				await Promise.all([firstRegistry.dispose(), secondRegistry.dispose()]);
			}
		});

		test("rejects discovery captured without an owned fallback when a key is granted in flight", async () => {
			const provider = "llama.cpp";
			const restoreKey = unsetEnvForTest("LLAMA_CPP_API_KEY");
			const restoreBaseUrl = unsetEnvForTest("LLAMA_CPP_BASE_URL");
			try {
				writeRawModelsJson({
					[provider]: {
						baseUrl: "https://owned-fallback-absence.example.com/v1",
						api: "openai-completions",
						auth: "none",
						discovery: { type: "openai-models-list" },
					},
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const owner = registry.getAuthStorageOwner();
				const removeOwnedFallback = authStorage.setFallbackResolver(() => undefined, owner);
				removeOwnedFallback();
				expect(authStorage.hasAuth(provider, undefined, { owner })).toBe(false);
				const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
				const requestStarted = Promise.withResolvers<void>();
				using _hook = hookFetch(() => {
					requestStarted.resolve();
					return response;
				});
				try {
					const refresh = registry.refreshProvider(provider, "online");
					await requestStarted.promise;
					authStorage.setFallbackResolver(() => "late-owned-key", owner);
					resolveResponse(
						new Response(JSON.stringify({ data: [{ id: "stale-absence-model" }] }), { status: 200 }),
					);
					await refresh;
					expect(registry.find(provider, "stale-absence-model")).toBeUndefined();
					// This provider is explicitly credentialless; verify the newly-owned key through AuthStorage's normal and peek APIs.
					expect(authStorage.hasAuth(provider, undefined, { owner })).toBe(true);
					await expect(authStorage.getApiKey(provider, undefined, { owner })).resolves.toBe("late-owned-key");
					await expect(authStorage.peekApiKey(provider, { owner })).resolves.toBe("late-owned-key");
				} finally {
					await registry.dispose();
				}
			} finally {
				restoreKey();
				restoreBaseUrl();
			}
		});

		test("keeps selected discovery evidence local to each registry", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("discovery-provider", [
				{ type: "api_key", key: "credential-a", origin: "https://discovery.example.com" },
				{ type: "api_key", key: "credential-b", origin: "https://discovery.example.com" },
			]);
			const requestKeys: string[] = [];
			using _hook = hookFetch((_input, init) => {
				requestKeys.push((init?.headers as Record<string, string>).Authorization);
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await firstRegistry.refreshProvider("discovery-provider", "online");

			const secondRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			await secondRegistry.refreshProvider("discovery-provider", "online");

			expect(requestKeys).toEqual(["Bearer credential-a", "Bearer credential-b"]);
			expect(activeRowsFor(firstRegistry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
			expect(activeRowsFor(secondRegistry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		});
		test("does not publish a command-backed discovery after its credentials are replaced during preflight", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.close();
			const firstKeyResolution = Promise.withResolvers<string | undefined>();
			const firstKeyRequested = Promise.withResolvers<void>();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async config => {
					if (config === "!credential-a") {
						firstKeyRequested.resolve();
						return firstKeyResolution.promise;
					}
					return config === "!credential-b" ? "credential-b" : undefined;
				},
			});
			await authStorage.set("discovery-provider", [
				{ type: "api_key", key: "!credential-a", origin: "https://discovery.example.com" },
			]);
			const requestKeys: string[] = [];
			using _hook = hookFetch((_input, init) => {
				requestKeys.push((init?.headers as Record<string, string>).Authorization);
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const staleRefresh = registry.refreshProvider("discovery-provider", "online");
			await firstKeyRequested.promise;
			await authStorage.set("discovery-provider", [
				{ type: "api_key", key: "!credential-b", origin: "https://discovery.example.com" },
			]);
			firstKeyResolution.resolve("credential-a");
			await staleRefresh;

			expect(requestKeys).toEqual([]);
			expect(registry.find("discovery-provider", "discovered-model")).toBeUndefined();

			await registry.refreshProvider("discovery-provider", "online");

			expect(requestKeys).toEqual(["Bearer credential-b"]);
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		}, 120_000);
		test("does not retain configured discovery evidence after an in-flight credential change", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
			using _hook = hookFetch(() => response);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const refresh = registry.refreshProvider("discovery-provider", "online");
			await Bun.sleep(0);
			authStorage.setRuntimeApiKey("discovery-provider", "credential-b");
			resolveResponse(
				new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await refresh;

			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
			expect(registry.find("discovery-provider", "discovered-model")).toBeUndefined();
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("idle");
		});
		test("discards a completed configured discovery after another provider delays the aggregate refresh", async () => {
			writeRawModelsJson({
				"first-discovery-provider": {
					baseUrl: "https://first-discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
				"second-discovery-provider": {
					baseUrl: "https://second-discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("first-discovery-provider", "credential-a");
			authStorage.setRuntimeApiKey("second-discovery-provider", "credential-b");
			const { promise: secondResponse, resolve: resolveSecondResponse } = Promise.withResolvers<Response>();
			using _hook = hookFetch(input => {
				switch (String(input)) {
					case "https://first-discovery.example.com/v1/models":
						return new Response(JSON.stringify({ data: [{ id: "first-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					case "https://second-discovery.example.com/v1/models":
						return secondResponse;
					default:
						throw new Error(`Unexpected URL: ${input}`);
				}
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const refresh = registry.refresh();
			await Bun.sleep(0);
			authStorage.setRuntimeApiKey("first-discovery-provider", "credential-a-rotated");
			resolveSecondResponse(
				new Response(JSON.stringify({ data: [{ id: "second-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await refresh;

			expect(registry.find("first-discovery-provider", "first-model")).toBeUndefined();
			expect(registry.find("second-discovery-provider", "second-model")).toBeDefined();
			expect(activeRowsFor(registry, ["first-discovery-provider"])).toEqual([]);
			expect(registry.getProviderDiscoveryState("first-discovery-provider")).toBeUndefined();
		});
		test("invalidates a completed discovery state after an aggregate environment credential change", async () => {
			const restoreFirstKey = setEnvForTest("GJC_TEST_FIRST_DISCOVERY_KEY", "credential-a");
			try {
				writeRawModelsJson({
					"first-discovery-provider": {
						baseUrl: "https://first-discovery.example.com/v1",
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
					},
					"second-discovery-provider": {
						baseUrl: "https://second-discovery.example.com/v1",
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
					},
				});
				await authStorage.set("first-discovery-provider", [
					{ type: "api_key", key: "GJC_TEST_FIRST_DISCOVERY_KEY" },
				]);
				authStorage.setRuntimeApiKey("second-discovery-provider", "credential-b");
				const { promise: secondResponse, resolve: resolveSecondResponse } = Promise.withResolvers<Response>();
				using _hook = hookFetch(input => {
					switch (String(input)) {
						case "https://first-discovery.example.com/v1/models":
							return new Response(JSON.stringify({ data: [{ id: "first-model" }] }), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							});
						case "https://second-discovery.example.com/v1/models":
							return secondResponse;
						default:
							throw new Error(`Unexpected URL: ${input}`);
					}
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				const refresh = registry.refresh();
				await Bun.sleep(0);
				process.env.GJC_TEST_FIRST_DISCOVERY_KEY = "credential-a-rotated";
				resolveSecondResponse(
					new Response(JSON.stringify({ data: [{ id: "second-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
				await refresh;

				expect(registry.find("first-discovery-provider", "first-model")).toBeUndefined();
				expect(registry.getProviderDiscoveryState("first-discovery-provider")).toBeUndefined();
			} finally {
				restoreFirstKey();
			}
		});
		test("does not retain configured discovery evidence after an in-flight endpoint change", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const restore = setEnvForTest("DISCOVERY_PROVIDER_BASE_URL", "https://tenant-a.example.com/v1");
			try {
				const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
				using _hook = hookFetch(() => response);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				const refresh = registry.refreshProvider("discovery-provider", "online");
				await Bun.sleep(0);
				Bun.env.DISCOVERY_PROVIDER_BASE_URL = "https://tenant-b.example.com/v1";
				resolveResponse(
					new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
				await refresh;

				expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
				expect(registry.find("discovery-provider", "discovered-model")).toBeUndefined();
				expect(readModelCache("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toBeNull();
			} finally {
				restore();
			}
		});
		test("serializes configured refresh credential evidence publication", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			const { promise: olderResponse, resolve: resolveOlder } = Promise.withResolvers<Response>();
			const { promise: newerResponse, resolve: resolveNewer } = Promise.withResolvers<Response>();
			let calls = 0;
			using _hook = hookFetch(() => (calls++ === 0 ? olderResponse : newerResponse));
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const olderRefresh = registry.refreshProvider("discovery-provider", "online");
			await Bun.sleep(0);
			authStorage.setRuntimeApiKey("discovery-provider", "credential-b");
			const newerRefresh = registry.refreshProvider("discovery-provider", "online");
			await Bun.sleep(0);
			expect(calls).toBe(1);
			resolveOlder(
				new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await olderRefresh;
			while (calls < 2) await Bun.sleep(0);
			resolveNewer(
				new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await newerRefresh;

			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		});
		test("retains configured discovery proof across an offline cache refresh", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online");
			await registry.refreshProvider("discovery-provider", "offline");

			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("cached");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);
		});
		test("invalidates configured discovery proof when its environment endpoint changes", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const restore = setEnvForTest("DISCOVERY_PROVIDER_BASE_URL", "https://tenant-a.example.com/v1");
			try {
				using _hook = hookFetch(input => {
					expect(String(input)).toBe("https://tenant-a.example.com/v1/models");
					return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("discovery-provider", "online");
				Bun.env.DISCOVERY_PROVIDER_BASE_URL = "https://tenant-b.example.com/v1";
				await registry.refreshProvider("discovery-provider", "offline");

				expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
			} finally {
				restore();
			}
		});
		test("re-resolves an environment endpoint before an online configured discovery", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const restore = setEnvForTest("DISCOVERY_PROVIDER_BASE_URL", "https://tenant-a.example.com/v1");
			try {
				const requestedUrls: string[] = [];
				using _hook = hookFetch(input => {
					requestedUrls.push(String(input));
					return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("discovery-provider", "online");
				Bun.env.DISCOVERY_PROVIDER_BASE_URL = "https://tenant-b.example.com/v1";
				await registry.refreshProvider("discovery-provider", "online");

				expect(requestedUrls).toEqual([
					"https://tenant-a.example.com/v1/models",
					"https://tenant-b.example.com/v1/models",
				]);
			} finally {
				restore();
			}
		});
		test("clears configured discovery proof after a failed online probe", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			let available = true;
			using _hook = hookFetch(() =>
				available
					? new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						})
					: new Response("unavailable", { status: 503 }),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("discovery-provider", "online");
			available = false;
			await registry.refreshProvider("discovery-provider", "online");

			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("cached");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
		});
		test("uses the runtime endpoint query for configured discovery and completion", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://configured.example.com/v1",
					api: "openai-completions",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const discoveryUrl = "https://runtime.example.com/v1/models?sig=runtime-secret";
			const completionUrl = "https://runtime.example.com/v1/chat/completions?sig=runtime-secret";
			const requestedUrls: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				requestedUrls.push(url);
				if (url === discoveryUrl) {
					return new Response(JSON.stringify({ data: [{ id: "runtime-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === completionUrl) {
					const body = [
						`data: ${JSON.stringify({
							id: "chatcmpl-query",
							object: "chat.completion.chunk",
							created: 0,
							model: "runtime-model",
							choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
						})}`,
						`data: ${JSON.stringify({
							id: "chatcmpl-query",
							object: "chat.completion.chunk",
							created: 0,
							model: "runtime-model",
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
						})}`,
						"data: [DONE]",
						"",
					].join("\n\n");
					return new Response(body, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("discovery-provider", {
				baseUrl: "https://runtime.example.com/v1?sig=runtime-secret",
			});

			await registry.refreshProvider("discovery-provider", "online");

			const model = registry.find("discovery-provider", "runtime-model");
			expect(model?.baseUrl).toBe("https://runtime.example.com/v1?sig=runtime-secret");
			const cached = readModelCache<Api>("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
			expect(cached?.models).toHaveLength(1);
			expect(cached?.models[0]?.baseUrl).toBe("https://runtime.example.com/v1");
			expect(cached?.dynamicModelProvenance).toStartWith("gajae:non-cacheable-configured:");
			expect(JSON.stringify(cached)).not.toContain("runtime-secret");
			expect(JSON.stringify(cached)).not.toContain("DISCOVERY_KEY");
			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
			]);

			const result = await streamOpenAICompletions(
				model as Model<"openai-completions">,
				{
					messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
				} satisfies Context,
				{ apiKey: "DISCOVERY_KEY" },
			).result();
			expect(result.stopReason).toBe("stop");
			expect(requestedUrls).toEqual([discoveryUrl, completionUrl]);
			const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			cachedRegistry.registerProvider("discovery-provider", {
				baseUrl: "https://runtime.example.com/v1?sig=runtime-secret",
			});
			// Registration occurs after construction, so no synchronous cache row is
			// trusted before current discovery provenance is established.
			expect(cachedRegistry.find("discovery-provider", "runtime-model")).toBeUndefined();
			const changedAuthorityRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			changedAuthorityRegistry.registerProvider("discovery-provider", {
				baseUrl: "https://runtime.example.com/v1?sig=other-tenant-secret",
			});
			expect(changedAuthorityRegistry.find("discovery-provider", "runtime-model")).toBeUndefined();
			expect(
				JSON.stringify(readModelCache<Api>("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)),
			).not.toContain("runtime-secret");
		});
		test("strips runtime endpoint userinfo from discovered model URLs without changing path or query", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://configured.example.com/v1",
					api: "openai-completions",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const secret = "raw-userinfo-secret";
			using _hook = mockOpenAiCompatibleModels(
				`https://runtime-user:${secret}@runtime.example.com/api/v1/models?tenant=alpha%2F`,
				["runtime-model"],
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("discovery-provider", {
				baseUrl: `https://runtime-user:${secret}@runtime.example.com/api/v1/?tenant=alpha%2F`,
			});

			await registry.refreshProvider("discovery-provider", "online");

			const model = registry.find("discovery-provider", "runtime-model");
			expect(model?.baseUrl).toBe("https://runtime.example.com/api/v1/?tenant=alpha%2F");
			expect(model?.baseUrl).not.toContain("runtime-user");
			expect(model?.baseUrl).not.toContain(secret);
			expect(JSON.stringify(model)).not.toContain(secret);
		});
		test("drops malformed discovery URLs before persisting models", async () => {
			const secret = "plain-secret-0001";
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: `https://user:${secret}@[bad/v1`,
					api: "anthropic-messages",
					discovery: { type: "models-dev", modelsDevProvider: "anthropic" },
				},
			});
			authStorage.setRuntimeApiKey("discovery-provider", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(
						JSON.stringify({
							anthropic: {
								models: {
									"malformed-url-model": {
										name: "Malformed URL Model",
										modalities: { input: ["text"] },
										cost: { input: 1, output: 1 },
										limit: { context: 8192, output: 1024 },
									},
								},
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("discovery-provider", "online");
			const cached = readModelCache<Api>("discovery-provider", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
			expect(JSON.stringify(cached)).not.toContain(secret);
			expect(cached?.models.find(model => model.id === "malformed-url-model")?.baseUrl).toBeUndefined();
		});
		test("does not restore configured discovery evidence after a transport override", async () => {
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
			using _hook = hookFetch(() => response);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const refresh = registry.refreshProvider("discovery-provider", "online");
			await Bun.sleep(0);
			registry.registerProvider("discovery-provider", { baseUrl: "https://override.example.com/v1" });
			resolveResponse(
				new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await refresh;

			expect(activeRowsFor(registry, ["discovery-provider"])).toEqual([]);
		});
		test("does not advertise authenticated descriptor-only cached models without activity evidence", () => {
			const cachedModel: Model<"openai-completions"> = {
				id: "cached-vllm-model",
				name: "Cached vLLM Model",
				api: "openai-completions",
				provider: "vllm",
				baseUrl: "http://127.0.0.1:8000/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeModelCache("vllm", Date.now(), [cachedModel], true, "", cacheDbPath);
			authStorage.setRuntimeApiKey("vllm", "cached-vllm-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.find("vllm", "cached-vllm-model")).toBeUndefined();
			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("does not treat descriptor overrides as configured static models", () => {
			const cachedModel: Model<"openai-completions"> = {
				id: "cached-vllm-model",
				name: "Cached vLLM Model",
				api: "openai-completions",
				provider: "vllm",
				baseUrl: "http://127.0.0.1:8000/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeRawModelsJson({
				vllm: { baseUrl: "http://127.0.0.1:8000/v1", apiKey: "configured-vllm-key" },
			});
			writeModelCache("vllm", Date.now(), [cachedModel], true, "", cacheDbPath);
			authStorage.setRuntimeApiKey("vllm", "cached-vllm-key");

			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			expect(registry.find("vllm", "cached-vllm-model")).toBeUndefined();
			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("does not advertise descriptor-only providers from a fresh cache reused offline", async () => {
			const cachedModel: Model<"openai-completions"> = {
				id: "cached-vllm-model",
				name: "Cached vLLM Model",
				api: "openai-completions",
				provider: "vllm",
				baseUrl: "http://127.0.0.1:8000/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			};
			writeModelCache("vllm", Date.now(), [cachedModel], true, "", cacheDbPath);
			authStorage.setRuntimeApiKey("vllm", "cached-vllm-key");
			using _hook = hookFetch(() => {
				throw new Error("online-if-uncached must reuse the fresh cache");
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online-if-uncached");

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("discovers OpenCodex as credentialless when the local proxy is healthy", async () => {
			const restoreOpenCodexHome = setEnvForTest("OPENCODEX_HOME", tempDir);
			await Bun.write(
				path.join(tempDir, "runtime-port.json"),
				JSON.stringify({ hostname: "127.0.0.1", port: 10201 }),
			);
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "http://127.0.0.1:10201/healthz") {
					return new Response(JSON.stringify({ ok: true, version: "opencodex", port: 10201 }), { status: 200 });
				}
				if (url === "http://127.0.0.1:10201/v1/models") {
					return new Response(JSON.stringify([{ id: "provider/model", name: "Provider Model" }]), { status: 200 });
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("opencodex", "online");

				expect(registry.find("opencodex", "opencodex/provider/model")).toBeDefined();
				expect(registry.getAvailable().map(model => `${model.provider}/${model.id}`)).toContain(
					"opencodex/opencodex/provider/model",
				);
				expect(activeRowsFor(registry, ["opencodex"])).toEqual([
					{ provider: "opencodex", connectionKind: "credentialless" },
				]);
			} finally {
				restoreOpenCodexHome();
			}
		});
		test("discovers OpenCodex as credentialless after a command credential resolves empty", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async () => undefined,
			});
			await authStorage.set("opencodex", [{ type: "api_key", key: "!missing-opencodex-key" }]);
			const restoreOpenCodexHome = setEnvForTest("OPENCODEX_HOME", tempDir);
			await Bun.write(
				path.join(tempDir, "runtime-port.json"),
				JSON.stringify({ hostname: "127.0.0.1", port: 10201 }),
			);
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "http://127.0.0.1:10201/healthz") {
					return new Response(JSON.stringify({ ok: true, version: "opencodex", port: 10201 }), { status: 200 });
				}
				if (url === "http://127.0.0.1:10201/v1/models") {
					return new Response(JSON.stringify([{ id: "provider/model", name: "Provider Model" }]), { status: 200 });
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("opencodex", "online");

				expect(activeRowsFor(registry, ["opencodex"])).toEqual([
					{ provider: "opencodex", connectionKind: "credentialless" },
				]);
				await expect(registry.getApiKeyForProvider("opencodex")).resolves.toBe(kNoAuth);
			} finally {
				restoreOpenCodexHome();
			}
		});
		test("advertises descriptor-only providers after a fresh online-if-uncached discovery", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online-if-uncached");

			expect(registry.find("vllm", "fresh-vllm-model")).toBeDefined();
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
		});
		test("discovers Xiaomi token-plan models at their credential-derived endpoint", async () => {
			authStorage.setRuntimeApiKey("xiaomi", "tp-sgp-token");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://token-plan-sgp.xiaomimimo.com/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "token-plan-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("xiaomi", "online");

			expect(registry.find("xiaomi", "token-plan-model")?.baseUrl).toBe("https://token-plan-sgp.xiaomimimo.com/v1");
			expect(activeRowsFor(registry, ["xiaomi"])).toEqual([{ provider: "xiaomi", connectionKind: "credential" }]);
		});
		test("keeps signed descriptor endpoints out of the model cache", async () => {
			const restoreBaseUrl = setEnvForTest("VLLM_BASE_URL", "https://vllm.example.com/v1?sig=descriptor-secret");
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://vllm.example.com/v1/models?sig=descriptor-secret");
				return new Response(JSON.stringify({ data: [{ id: "signed-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("vllm", "online");

				expect(registry.find("vllm", "signed-vllm-model")?.baseUrl).toBe(
					"https://vllm.example.com/v1?sig=descriptor-secret",
				);
				const cached = readModelCache<Api>("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.models[0]?.baseUrl).toBe("https://vllm.example.com/v1");
				expect(cached?.dynamicModelProvenance).toStartWith("gajae:non-cacheable-endpoint:");
				expect(JSON.stringify(cached)).not.toContain("descriptor-secret");
			} finally {
				restoreBaseUrl();
			}
		});
		test("does not reuse descriptor caches for endpoints containing userinfo", async () => {
			const restoreBaseUrl = setEnvForTest("VLLM_BASE_URL", "https://tenant-a:secret-a@vllm.example.com/v1");
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			let requests = 0;
			using _hook = hookFetch(() => {
				requests++;
				return new Response(JSON.stringify({ data: [{ id: "userinfo-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			try {
				const first = new ModelRegistry(authStorage, modelsJsonPath);
				await first.refreshProvider("vllm", "online");
				expect(
					readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.dynamicModelProvenance,
				).toStartWith("gajae:non-cacheable-endpoint:");
				const requestsAfterFirstFetch = requests;
				const second = new ModelRegistry(authStorage, modelsJsonPath);
				await second.refreshProvider("vllm", "online-if-uncached");
				expect(requests).toBeGreaterThan(requestsAfterFirstFetch);
				const offline = new ModelRegistry(authStorage, modelsJsonPath);
				await offline.refreshProvider("vllm", "offline");
				expect(offline.find("vllm", "userinfo-vllm-model")).toBeUndefined();
			} finally {
				restoreBaseUrl();
			}
		});
		test("keeps signed models.dev descriptor rows out of the model cache", async () => {
			const restoreBaseUrl = setEnvForTest(
				"ANTHROPIC_BASE_URL",
				"https://anthropic.example.com/v1?sig=models-dev-secret",
			);
			authStorage.setRuntimeApiKey("anthropic", "fresh-anthropic-key");
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://models.dev/api.json") {
					return new Response(
						JSON.stringify({
							anthropic: {
								models: {
									"models-dev-only": {
										name: "Models.dev Only",
										tool_call: true,
										modalities: { input: ["text"] },
										cost: { input: 1, output: 1 },
										limit: { context: 128000, output: 8192 },
									},
								},
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url === "https://anthropic.example.com/v1/models?sig=models-dev-secret") {
					return new Response(JSON.stringify({ data: [] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("anthropic", "online");

				const cached = readModelCache<Api>("anthropic", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.models.find(model => model.id === "models-dev-only")?.baseUrl).toBe(
					"https://anthropic.example.com/v1",
				);
				expect(JSON.stringify(cached)).not.toContain("models-dev-secret");
			} finally {
				restoreBaseUrl();
			}
		});
		test("keeps discovered Anthropic models across refreshes with two OAuth accounts", async () => {
			const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
			const account = (name: string) => ({
				type: "oauth" as const,
				access: `sk-ant-oat01-${name}`,
				refresh: `refresh-${name}`,
				expires: Date.now() + 60 * 60_000,
				email: `${name}@example.test`,
			});
			await authStorage.set("anthropic", [account("first"), account("second")]);
			const listedWith: string[] = [];
			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url === "https://models.dev/api.json") {
					return new Response(JSON.stringify({}), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://api.anthropic.com/v1/models") {
					listedWith.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response(JSON.stringify({ data: [{ id: "claude-live-only" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("Not found", { status: 404 });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
			try {
				// Startup background refresh, then each /model open reloads offline.
				await registry.refresh("online-if-uncached");
				expect(registry.find("anthropic", "claude-live-only")).toBeDefined();
				for (let open = 0; open < 3; open++) {
					await registry.refresh("offline");
					expect(registry.find("anthropic", "claude-live-only")).toBeDefined();
				}
				// Offline reloads send nothing; only the one online refresh listed models.
				expect(listedWith).toHaveLength(1);
			} finally {
				await registry.dispose();
				restoreBaseUrl();
			}
		});
		describe("offline reloads after Anthropic discovery", () => {
			const account = (name: string) => ({
				type: "oauth" as const,
				access: `sk-ant-oat01-${name}`,
				refresh: `refresh-${name}`,
				expires: Date.now() + 60 * 60_000,
				email: `${name}@example.test`,
			});
			const listing = (listedWith: string[]) =>
				hookFetch((input, init) => {
					const url = String(input);
					if (url === "https://models.dev/api.json") {
						return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
					}
					if (url === "https://api.anthropic.com/v1/models") {
						listedWith.push(new Headers(init?.headers).get("authorization") ?? "");
						return new Response(JSON.stringify({ data: [{ id: "claude-live-only" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					return new Response("Not found", { status: 404 });
				});

			test("online refreshes still rotate accounts", async () => {
				const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
				await authStorage.set("anthropic", [account("first"), account("second")]);
				const listedWith: string[] = [];
				using _hook = listing(listedWith);
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					await registry.refresh("online");
					await registry.refresh("offline");
					await registry.refresh("online");
					expect(new Set(listedWith)).toEqual(
						new Set(["Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second"]),
					);
				} finally {
					await registry.dispose();
					restoreBaseUrl();
				}
			});

			test("installs an apiKeyEnv that became set instead of reusing the published account", async () => {
				const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
				const apiKeyEnv = `GJC_TEST_OFFLINE_REUSE_KEY_${Snowflake.next()}`;
				const restoreKey = unsetEnvForTest(apiKeyEnv);
				writeRawModelsJson({ anthropic: { apiKeyEnv } });
				await authStorage.set("anthropic", [account("first")]);
				using _hook = listing([]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					await registry.refreshProvider("anthropic", "online");
					expect(authStorage.hasConfigApiKey("anthropic", registry.getAuthStorageOwner())).toBe(false);
					Bun.env[apiKeyEnv] = "sk-ant-api-late-env";
					await registry.refreshProvider("anthropic", "offline");
					// Checked before any other credential lookup that would sync the override on its own.
					expect(authStorage.hasConfigApiKey("anthropic", registry.getAuthStorageOwner())).toBe(true);
				} finally {
					await registry.dispose();
					restoreKey();
					restoreBaseUrl();
				}
			});

			test("does not reuse a published account that was removed", async () => {
				const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
				await authStorage.set("anthropic", [account("first"), account("second")]);
				const listedWith: string[] = [];
				using _hook = listing(listedWith);
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				try {
					await registry.refresh("online");
					const published = listedWith.at(-1)?.replace("Bearer ", "");
					const remaining = published === "sk-ant-oat01-first" ? "second" : "first";
					await authStorage.set("anthropic", [account(remaining)]);
					const peek = vi.spyOn(authStorage, "peekApiKey");
					await registry.refresh("offline");
					const anthropicPeeks = peek.mock.calls.flatMap(([provider], index) =>
						provider === "anthropic" ? [peek.mock.results[index]?.value] : [],
					);
					expect(anthropicPeeks.length).toBeGreaterThan(0);
					expect(await anthropicPeeks.at(-1)).toBe(`sk-ant-oat01-${remaining}`);
				} finally {
					await registry.dispose();
					restoreBaseUrl();
				}
			});

			test("an AUTO session does not inherit evidence published under a runtime selector", async () => {
				const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
				const sessionId = "offline-reuse-auto-mask";
				await authStorage.set("anthropic", [account("first"), account("second")]);
				// Account-specific catalogs: each account lists a model only it can use.
				using _hook = hookFetch((input, init) => {
					const url = String(input);
					if (url === "https://models.dev/api.json") {
						return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
					}
					if (url === "https://api.anthropic.com/v1/models") {
						const owner = new Headers(init?.headers).get("authorization")?.endsWith("first") ? "first" : "second";
						return new Response(JSON.stringify({ data: [{ id: `claude-${owner}-only` }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}
					return new Response("Not found", { status: 404 });
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				authStorage.setRuntimeCredentialSelector("anthropic", { kind: "email", value: "first@example.test" });
				authStorage.acquireCredentialScope(sessionId);
				authStorage.setSessionCredentialAuto("anthropic", sessionId);
				try {
					await registry.refresh("online");
					expect(registry.find("anthropic", "claude-first-only")).toBeDefined();
					const peek = vi.spyOn(authStorage, "peekApiKey");
					await registry.refresh("offline", sessionId);
					// The AUTO session resolves its own account instead of reusing the selector's evidence.
					expect(
						peek.mock.calls.some(
							([provider, options]) => provider === "anthropic" && options?.sessionId === sessionId,
						),
					).toBe(true);
				} finally {
					authStorage.releaseCredentialScope(sessionId);
					await registry.dispose();
					restoreBaseUrl();
				}
			});

			test("a session whose pin became unavailable takes the normal fail-closed peek", async () => {
				const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
				const sessionId = "offline-reuse-unavailable-pin";
				await authStorage.set("anthropic", [account("first"), account("second")]);
				using _hook = listing([]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath, undefined, { automaticRefresh: false });
				authStorage.acquireCredentialScope(sessionId);
				try {
					await registry.refresh("online", sessionId);
					expect(registry.find("anthropic", "claude-live-only")).toBeDefined();
					authStorage.markSessionCredentialUnavailable(sessionId, "anthropic", {
						kind: "email",
						value: "second@example.test",
					});
					const peek = vi.spyOn(authStorage, "peekApiKey");
					await registry.refresh("offline", sessionId);
					const sessionPeeks = peek.mock.calls.flatMap(([provider, options], index) =>
						provider === "anthropic" && options?.sessionId === sessionId ? [peek.mock.results[index]?.value] : [],
					);
					expect(sessionPeeks.length).toBeGreaterThan(0);
					// The unavailable pin fails closed instead of falling back to another stored account.
					for (const result of sessionPeeks) expect(await result).toBeUndefined();
				} finally {
					authStorage.releaseCredentialScope(sessionId);
					await registry.dispose();
					restoreBaseUrl();
				}
			});
		});

		test("discovers Anthropic models from /v1/models on the default transport origin", async () => {
			const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
			authStorage.setRuntimeApiKey("anthropic", "fresh-anthropic-key");
			const requested: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				requested.push(url);
				if (url === "https://models.dev/api.json") {
					return new Response(JSON.stringify({}), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://api.anthropic.com/v1/models") {
					return new Response(
						JSON.stringify({
							data: [
								{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
								{ id: "claude-live-only", display_name: "Claude Live Only" },
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response("Not found", { status: 404 });
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("anthropic", "online");

				expect(requested).toContain("https://api.anthropic.com/v1/models");
				expect(requested).not.toContain("https://api.anthropic.com/models");
				// Discovered rows keep the transport origin: the Messages client appends /v1/messages.
				expect(registry.find("anthropic", "claude-live-only")?.baseUrl).toBe("https://api.anthropic.com");
				expect(registry.find("anthropic", "claude-sonnet-4-5")?.baseUrl).toBe("https://api.anthropic.com");
				const cached = readModelCache<Api>("anthropic", 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.authoritative).toBe(true);
				expect(cached?.dynamicModelIds).toContain("claude-live-only");
			} finally {
				restoreBaseUrl();
			}
		});
		test("falls back to the bundled Anthropic catalog when the first /v1/models listing fails", async () => {
			const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
			authStorage.setRuntimeApiKey("anthropic", "fresh-anthropic-key");
			const requested: string[] = [];
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://models.dev/api.json") {
					return new Response(JSON.stringify({}), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				requested.push(url);
				return new Response("upstream unavailable", { status: 503 });
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("anthropic", "online");

				expect(requested).toEqual(["https://api.anthropic.com/v1/models"]);
				expect(registry.find("anthropic", "claude-live-only")).toBeUndefined();
				expect(registry.find("anthropic", "claude-sonnet-4-5")?.baseUrl).toBe("https://api.anthropic.com");
				expect(
					readModelCache<Api>("anthropic", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.authoritative,
				).not.toBe(true);
			} finally {
				restoreBaseUrl();
			}
		});
		test("keeps the last discovered Anthropic catalog when a later /v1/models listing fails", async () => {
			const restoreBaseUrl = unsetEnvForTest("ANTHROPIC_BASE_URL");
			authStorage.setRuntimeApiKey("anthropic", "fresh-anthropic-key");
			let listingUp = true;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url === "https://models.dev/api.json") {
					return new Response(JSON.stringify({}), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "https://api.anthropic.com/v1/models" && listingUp) {
					return new Response(JSON.stringify({ data: [{ id: "claude-live-only" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response("upstream unavailable", { status: 503 });
			});
			try {
				const first = new ModelRegistry(authStorage, modelsJsonPath);
				await first.refreshProvider("anthropic", "online");
				expect(first.find("anthropic", "claude-live-only")).toBeDefined();

				listingUp = false;
				await first.refreshProvider("anthropic", "online");

				expect(first.find("anthropic", "claude-live-only")?.baseUrl).toBe("https://api.anthropic.com");
			} finally {
				restoreBaseUrl();
			}
		});
		test("discovers descriptor-only providers on the first refresh with a stored API key", async () => {
			await authStorage.set("vllm", [{ type: "api_key", key: "stored-vllm-key" }]);
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "stored-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online-if-uncached");

			expect(registry.find("vllm", "stored-vllm-model")).toBeDefined();
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
		});
		test("does not publish descriptor discovery after its command credential is replaced during preflight", async () => {
			authStorage.close();
			const firstKeyResolution = Promise.withResolvers<string | undefined>();
			const firstKeyRequested = Promise.withResolvers<void>();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async config => {
					if (config === "!vllm-key-a") {
						firstKeyRequested.resolve();
						return firstKeyResolution.promise;
					}
					return config === "!vllm-key-b" ? "vllm-key-b" : undefined;
				},
			});
			await authStorage.set("vllm", [{ type: "api_key", key: "!vllm-key-a" }]);
			const requestApiKeys: string[] = [];
			using _hook = hookFetch((_input, init) => {
				requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
				return new Response(JSON.stringify({ data: [{ id: "command-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const staleRefresh = registry.refreshProvider("vllm", "online");
			await firstKeyRequested.promise;
			await authStorage.set("vllm", [{ type: "api_key", key: "!vllm-key-b" }]);
			firstKeyResolution.resolve("vllm-key-a");
			await staleRefresh;

			expect(requestApiKeys).toEqual([]);
			expect(registry.find("vllm", "command-vllm-model")).toBeUndefined();
			expect(readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toBeNull();

			await registry.refreshProvider("vllm", "online");

			expect(requestApiKeys).toEqual(["Bearer vllm-key-b"]);
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
		});
		test("discovers descriptor-only providers with the first stored command-backed key", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				configValueResolver: async config => {
					if (config === "!vllm-key-a") return "vllm-key-a";
					if (config === "!vllm-key-b") return "vllm-key-b";
					return undefined;
				},
			});
			await authStorage.set("vllm", [
				{ type: "api_key", key: "!vllm-key-a" },
				{ type: "api_key", key: "!vllm-key-b" },
			]);

			const requestApiKeys: string[] = [];
			using _hook = hookFetch((input, init) => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				requestApiKeys.push(new Headers(init?.headers).get("Authorization") ?? "");
				return new Response(JSON.stringify({ data: [{ id: "command-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online-if-uncached");

			expect(requestApiKeys).toEqual(["Bearer vllm-key-a"]);
			expect(registry.find("vllm", "command-vllm-model")).toBeDefined();
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
		});
		test("preserves descriptor discovery evidence across an offline refresh", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			await registry.refreshProvider("vllm", "offline");

			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
		});
		test("preserves descriptor discovery evidence with a normalized endpoint across an offline refresh", async () => {
			const restore = setEnvForTest("VLLM_BASE_URL", "https://gateway.example/v1/");
			try {
				authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
				using _hook = hookFetch(input => {
					expect(String(input)).toBe("https://gateway.example/v1/models");
					return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("vllm", "online");
				await registry.refreshProvider("vllm", "offline");

				expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
			} finally {
				restore();
			}
		});
		test("forces an online descriptor probe when its endpoint query changes", async () => {
			const restore = setEnvForTest("VLLM_BASE_URL", "https://gateway.example/v1?tenant=a/&scope=one&scope=two");
			try {
				authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
				const requestedUrls: string[] = [];
				using _hook = hookFetch(input => {
					requestedUrls.push(String(input));
					return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("vllm", "online");
				Bun.env.VLLM_BASE_URL = "https://gateway.example/v1?tenant=b/&scope=one&scope=two";
				await registry.refreshProvider("vllm", "online-if-uncached");

				expect(requestedUrls).toEqual([
					"https://gateway.example/v1/models?tenant=a/&scope=one&scope=two",
					"https://gateway.example/v1/models?tenant=b/&scope=one&scope=two",
				]);
				expect(registry.find("vllm", "fresh-vllm-model")?.baseUrl).toBe(
					"https://gateway.example/v1?tenant=b/&scope=one&scope=two",
				);
				expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
			} finally {
				restore();
			}
		});
		test("discards an in-flight descriptor discovery after its endpoint changes", async () => {
			const restore = setEnvForTest("VLLM_BASE_URL", "https://tenant-a.example.com/v1");
			try {
				authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
				const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
				using _hook = hookFetch(() => response);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				const refresh = registry.refreshProvider("vllm", "online");
				await Bun.sleep(0);
				Bun.env.VLLM_BASE_URL = "https://tenant-b.example.com/v1";
				resolveResponse(
					new Response(JSON.stringify({ data: [{ id: "tenant-a-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
				);
				await refresh;

				expect(registry.find("vllm", "tenant-a-model")).toBeUndefined();
				expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
				expect(readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toBeNull();
			} finally {
				restore();
			}
		});
		test("clears descriptor discovery evidence after a failed conditional online probe", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			let calls = 0;
			using _hook = hookFetch(() =>
				calls++ === 0
					? new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						})
					: new Response("unavailable", { status: 503 }),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);
			await registry.refreshProvider("vllm", "online-if-uncached");
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);

			writeModelCache("vllm", Date.now() - 5 * 60 * 1000, [], false, "", cacheDbPath);
			await registry.refreshProvider("vllm", "online-if-uncached");

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("invalidates descriptor discovery evidence when the credential changes", async () => {
			authStorage.setRuntimeApiKey("vllm", "credential-a");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			authStorage.setRuntimeApiKey("vllm", "credential-b");

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("invalidates descriptor discovery evidence after a transport override", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			registry.registerProvider("vllm", { baseUrl: "http://127.0.0.1:9000/v1" });

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("invalidates descriptor discovery evidence after an OAuth-only registration", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(
				() =>
					new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			expect(activeRowsFor(registry, ["vllm"])).toEqual([{ provider: "vllm", connectionKind: "credential" }]);

			registry.registerProvider(
				"vllm",
				{
					oauth: {
						name: "VLLM",
						login: async () => "unused",
					},
				},
				"test-vllm-oauth",
			);

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
			registry.clearSourceRegistrations("test-vllm-oauth");
		});
		test.each([
			true,
			false,
		])("adopts verified descriptor evidence without claiming a live fetch (empty=%s)", async empty => {
			authStorage.setRuntimeApiKey("vllm", "same-key");
			const first = new ModelRegistry(authStorage, modelsJsonPath);
			const second = new ModelRegistry(authStorage, modelsJsonPath);
			let requests = 0;
			using _hook = hookFetch(async input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				const request = ++requests;
				if (request === 3) await second.refreshProvider("vllm", "online");
				return Response.json({
					data: request === 4 && empty ? [] : [{ id: ["initial", "old", "loser", "winner"][request - 1] }],
				});
			});
			await first.refreshProvider("vllm", "online");
			expect(first.find("vllm", "initial")).toBeDefined();
			await first.refreshProvider("vllm", "online");
			const old = first.find("vllm", "old")!;
			expect(await first.hasCurrentModelEvidence(old, undefined)).toBe(true);
			await first.refreshProvider("vllm", "online");
			expect(requests).toBe(4);
			expect(first.find("vllm", "initial")).toBeUndefined();
			expect(first.find("vllm", "loser")).toBeUndefined();
			const winner = first.find("vllm", "winner");
			if (empty) expect(winner).toBeUndefined();
			else {
				expect(winner).toBeDefined();
				expect(await first.hasCurrentModelEvidence(winner!, undefined)).toBe(true);
			}
			expect(first.getDescriptorDiscoveryResult("vllm")).toEqual({ fetched: false, modelCount: 0 });
			expect(await first.hasCurrentModelEvidence(old, undefined)).toBe(false);
			expect(first.find("vllm", "old")).toBeUndefined();
		});
		test.each([
			["openai-models-list", true],
			["openai-models-list", false],
			["lm-studio", true],
		] as const)("applies a competing configured catalog (%s empty=%s)", async (type, empty) => {
			const provider = "configured-race";
			writeRawModelsJson({
				[provider]: {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type },
				},
			});
			const first = new ModelRegistry(authStorage, modelsJsonPath);
			const second = new ModelRegistry(authStorage, modelsJsonPath);
			let requests = 0;
			using _hook = hookFetch(async () => {
				const request = ++requests;
				if (request === 2) await second.refreshProvider(provider, "online");
				return Response.json({
					data:
						request === 3
							? [{ id: "winner", supported_endpoint_types: [empty ? "embeddings" : "openai"] }]
							: [{ id: request === 1 ? "old" : "loser" }],
				});
			});
			await first.refreshProvider(provider, "online");
			const old = first.find(provider, "old")!;
			expect(await first.hasCurrentModelEvidence(old, undefined)).toBe(true);
			await first.refreshProvider(provider, "online");
			expect(requests).toBe(3);
			const status = empty ? "empty" : "ok";
			expect(second.getProviderDiscoveryState(provider)).toMatchObject({ status, stale: false });
			const winner = readModelCache(provider, 60_000, Date.now, cacheDbPath)!;
			expect(first.getProviderDiscoveryState(provider)).toMatchObject({
				status,
				stale: false,
				fetchedAt: winner.updatedAt,
			});
			expect(!!first.find(provider, "winner")).toBe(!empty);
			expect(first.find(provider, "old")).toBeUndefined();
			expect(first.find(provider, "loser")).toBeUndefined();
			expect(await first.hasCurrentModelEvidence(old, undefined)).toBe(false);
		});
		test("retains independent public rows without counting them as verified winner IDs", async () => {
			authStorage.setRuntimeApiKey("anthropic", "same-account");
			const first = new ModelRegistry(authStorage, modelsJsonPath);
			const second = new ModelRegistry(authStorage, modelsJsonPath);
			let requests = 0;
			using _hook = hookFetch(async input => {
				if (String(input) === "https://models.dev/api.json")
					return Response.json({
						anthropic: {
							models: {
								"fixture-public": {
									name: "Public",
									tool_call: true,
									modalities: { input: ["text"] },
									cost: { input: 1, output: 1 },
									limit: { context: 128000, output: 8192 },
								},
							},
						},
					});
				const request = ++requests;
				if (request === 2) await second.refreshProvider("anthropic", "online");
				return Response.json({ data: [{ id: `catalog-${request}` }] });
			});
			await first.refreshProvider("anthropic", "online");
			expect(first.find("anthropic", "fixture-public")).toBeDefined();
			await first.refreshProvider("anthropic", "online");
			expect(requests).toBe(3);
			const metadata = first.find("anthropic", "fixture-public");
			expect(metadata).toBeDefined();
			expect(await first.hasCurrentModelEvidence(metadata!, undefined)).toBe(false);
		});
		test("does not restore descriptor evidence after an in-flight discovery is invalidated", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			const { promise: response, resolve: resolveResponse } = Promise.withResolvers<Response>();
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return response;
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const refresh = registry.refreshProvider("vllm", "online");
			await Bun.sleep(0);
			registry.registerProvider("vllm", { baseUrl: "http://127.0.0.1:9000/v1" });
			resolveResponse(
				new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await refresh;

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("does not cache stale descriptor discovery during overlapping online-if-uncached refreshes", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			const firstResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				requests += 1;
				if (requests === 1) {
					firstRequest.resolve();
					return firstResponse.promise;
				}
				return new Response(JSON.stringify({ data: [{ id: "new-descriptor-model" }] }), { status: 200 });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const firstRefresh = registry.refreshProvider("vllm", "online-if-uncached");
			await firstRequest.promise;
			const secondRefresh = registry.refreshProvider("vllm", "online-if-uncached");
			firstResponse.resolve(
				new Response(JSON.stringify({ data: [{ id: "stale-descriptor-model" }] }), { status: 200 }),
			);
			await firstRefresh;
			await secondRefresh;

			expect(requests).toBe(2);
			expect(registry.find("vllm", "new-descriptor-model")).toBeDefined();
			expect(registry.find("vllm", "stale-descriptor-model")).toBeUndefined();
		});
		test("does not cache online full-refresh descriptor discovery after a targeted refresh is queued", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			const firstResponse = Promise.withResolvers<Response>();
			const firstRequest = Promise.withResolvers<void>();
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				requests += 1;
				if (requests === 1) {
					firstRequest.resolve();
					return firstResponse.promise;
				}
				return new Response(JSON.stringify({ data: [{ id: "new-full-descriptor-model" }] }), { status: 200 });
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const fullRefresh = registry.refresh("online");
			await firstRequest.promise;
			const targetedRefresh = registry.refreshProvider("vllm", "online-if-uncached");
			firstResponse.resolve(
				new Response(JSON.stringify({ data: [{ id: "stale-full-descriptor-model" }] }), { status: 200 }),
			);
			await fullRefresh;
			await targetedRefresh;

			expect(requests).toBe(2);
			expect(registry.find("vllm", "new-full-descriptor-model")).toBeDefined();
			expect(readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "new-full-descriptor-model" })]),
			);
			expect(readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "stale-full-descriptor-model" })]),
			);
		});
		test("serializes descriptor discovery publication before a newer failed probe", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			let calls = 0;
			const { promise: olderResponse, resolve: resolveOlder } = Promise.withResolvers<Response>();
			const { promise: newerResponse, resolve: resolveNewer } = Promise.withResolvers<Response>();
			using _hook = hookFetch(() => (calls++ === 0 ? olderResponse : newerResponse));
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			const olderRefresh = registry.refreshProvider("vllm", "online");
			await Bun.sleep(0);
			const newerRefresh = registry.refreshProvider("vllm", "online");
			await Bun.sleep(0);
			resolveOlder(
				new Response(JSON.stringify({ data: [{ id: "older-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
			await olderRefresh;
			while (calls < 2) await Bun.sleep(0);
			resolveNewer(new Response("unavailable", { status: 503 }));
			await newerRefresh;
			expect(readModelCache("vllm", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "older-model" })]),
			);

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("invalidates descriptor discovery evidence after a config reload", async () => {
			authStorage.setRuntimeApiKey("vllm", "fresh-vllm-key");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "fresh-vllm-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("vllm", "online");
			writeRawModelsJson({ vllm: { baseUrl: "http://127.0.0.1:9000/v1", apiKey: "fresh-vllm-key" } });
			const updatedAt = new Date(Date.now() + 1000);
			fs.utimesSync(modelsJsonPath, updatedAt, updatedAt);
			await registry.refresh("offline");

			expect(activeRowsFor(registry, ["vllm"])).toEqual([]);
		});
		test("requires fresh exact discovery evidence while static models stay active", async () => {
			let response: "empty" | "unavailable" | "ok" = "empty";
			writeRawModelsJson({
				"discovery-provider": {
					baseUrl: "https://discovery.example.com/v1",
					api: "openai-responses",
					apiKey: "DISCOVERY_KEY",
					discovery: { type: "openai-models-list" },
				},
				mixed: {
					baseUrl: "https://mixed.example.com/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
					models: [{ id: "mixed-static" }],
				},
				"unauthenticated-provider": {
					baseUrl: "https://unauthenticated.example.com/v1",
					api: "openai-responses",
					apiKeyEnv: "GJC_TEST_MISSING_ACTIVE_PROVIDER_KEY",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url.includes("unauthenticated.example.com"))
					throw new Error("unauthenticated discovery must not fetch");
				if (response === "unavailable") return new Response("unavailable", { status: 503 });
				return new Response(JSON.stringify({ data: response === "ok" ? [{ id: "fresh-model" }] : [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("idle");
			expect(activeRowsFor(registry, ["discovery-provider", "mixed"])).toEqual([
				{ provider: "mixed", connectionKind: "credentialless" },
			]);

			await registry.refreshProvider("discovery-provider", "online");
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("unavailable");
			expect(registry.getProviderDiscoveryState("discovery-provider")?.error).toContain("returned no models");
			expect(activeRowsFor(registry, ["discovery-provider", "mixed"])).toEqual([
				{ provider: "mixed", connectionKind: "credentialless" },
			]);

			response = "unavailable";
			await registry.refreshProvider("discovery-provider", "online");
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("unavailable");
			expect(activeRowsFor(registry, ["discovery-provider", "mixed"])).toEqual([
				{ provider: "mixed", connectionKind: "credentialless" },
			]);

			await registry.refreshProvider("unauthenticated-provider", "online");
			expect(registry.getProviderDiscoveryState("unauthenticated-provider")?.status).toBe("unauthenticated");
			expect(activeRowsFor(registry, ["discovery-provider", "mixed"])).toEqual([
				{ provider: "mixed", connectionKind: "credentialless" },
			]);

			response = "ok";
			await registry.refreshProvider("discovery-provider", "online");
			expect(registry.getProviderDiscoveryState("discovery-provider")?.status).toBe("ok");
			expect(activeRowsFor(registry, ["discovery-provider", "mixed"])).toEqual([
				{ provider: "discovery-provider", connectionKind: "credential" },
				{ provider: "mixed", connectionKind: "credentialless" },
			]);
		});
		test("normalizes credentialless custom discovery endpoints for Q29", async () => {
			let hasModels = true;
			writeRawModelsJson({
				"credentialless-discovery": {
					baseUrl: "https://credentialless-discovery.example.com",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(input => {
				if (String(input) !== "https://credentialless-discovery.example.com/v1/models") {
					throw new Error(`Unexpected URL: ${input}`);
				}
				return new Response(JSON.stringify({ data: hasModels ? [{ id: "discovered-model" }] : [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("credentialless-discovery", "online");
			expect(activeRowsFor(registry, ["credentialless-discovery"])).toEqual([
				{ provider: "credentialless-discovery", connectionKind: "credentialless" },
			]);

			hasModels = false;
			await registry.refreshProvider("credentialless-discovery", "online");

			expect(registry.getProviderDiscoveryState("credentialless-discovery")?.status).toBe("cached");
			expect(registry.getProviderDiscoveryState("credentialless-discovery")?.error).toContain("returned no models");
			expect(registry.find("credentialless-discovery", "discovered-model")).toBeDefined();
			expect(activeRowsFor(registry, ["credentialless-discovery"])).toEqual([]);
		});
		test("uses the default endpoint for credentialed custom discovery evidence", async () => {
			writeRawModelsJson({
				"default-endpoint-discovery": {
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			authStorage.setRuntimeApiKey("default-endpoint-discovery", "credential");
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("http://127.0.0.1:1234/v1/models");
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("default-endpoint-discovery", "online");

			expect(activeRowsFor(registry, ["default-endpoint-discovery"])).toEqual([
				{ provider: "default-endpoint-discovery", connectionKind: "credential" },
			]);
		});
		test("does not advertise credentialless cached discovery after a failed probe", async () => {
			let unauthorized = false;
			writeRawModelsJson({
				"credentialless-discovery": {
					baseUrl: "https://credentialless-discovery.example.com/v1",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(() => {
				if (unauthorized) return new Response("unauthorized", { status: 401 });
				return new Response(JSON.stringify({ data: [{ id: "discovered-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refreshProvider("credentialless-discovery", "online");
			expect(activeRowsFor(registry, ["credentialless-discovery"])).toEqual([
				{ provider: "credentialless-discovery", connectionKind: "credentialless" },
			]);

			unauthorized = true;
			await registry.refreshProvider("credentialless-discovery", "online");

			expect(registry.getProviderDiscoveryState("credentialless-discovery")?.error).toContain("401");
			expect(activeRowsFor(registry, ["credentialless-discovery"])).toEqual([]);
		});
		test("redacts signed discovery endpoint queries from errors", async () => {
			writeRawModelsJson({
				"redacted-discovery": {
					baseUrl: "https://gateway.example.com/v1?sig=discovery-secret",
					api: "openai-responses",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			});
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://gateway.example.com/v1/models?sig=discovery-secret");
				return new Response("unavailable", { status: 503 });
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);

			await registry.refreshProvider("redacted-discovery", "online");

			const error = registry.getProviderDiscoveryState("redacted-discovery")?.error;
			expect(error).toContain("https://gateway.example.com/v1/models");
			expect(error).not.toContain("discovery-secret");
		});
		test("uses refresh-aware OAuth credentials for configured discovery", async () => {
			writeRawModelsJson({
				"oauth-discovery": {
					baseUrl: "https://oauth-discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("oauth-discovery", [
				{
					type: "oauth",
					access: "expiring-access",
					refresh: "refresh-access",
					expires: Date.now() + 30_000,
					email: "oauth@example.com",
				},
			]);
			let fetchCalls = 0;
			let oauthRefreshGeneration = 0;
			const getOAuthRefreshGenerationSpy = vi
				.spyOn(authStorage, "getProviderOAuthRefreshGeneration")
				.mockImplementation(() => oauthRefreshGeneration);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				await authStorage.set("oauth-discovery", [
					{
						type: "oauth",
						access: "refreshed-access",
						refresh: "refresh-access",
						expires: Date.now() + 60 * 60 * 1000,
						email: "oauth@example.com",
					},
				]);
				oauthRefreshGeneration += 1;
				return "refreshed-access";
			});
			using _hook = hookFetch((input, init) => {
				expect(String(input)).toBe("https://oauth-discovery.example.com/v1/models");
				expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer refreshed-access");
				fetchCalls += 1;
				return new Response(JSON.stringify({ data: [{ id: "oauth-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("oauth-discovery", "online");

				expect(getApiKeySpy).toHaveBeenCalledWith(
					"oauth-discovery",
					undefined,
					expect.objectContaining({
						baseUrl: "https://oauth-discovery.example.com/v1",
					}),
				);
				expect(getApiKeySpy).toHaveBeenCalledTimes(1);
				expect(fetchCalls).toBe(1);
			} finally {
				getApiKeySpy.mockRestore();
				getOAuthRefreshGenerationSpy.mockRestore();
			}
		});
		test("discards configured discovery when a runtime credential changes during OAuth preflight", async () => {
			writeRawModelsJson({
				"oauth-discovery": {
					baseUrl: "https://oauth-discovery.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("oauth-discovery", [
				{
					type: "oauth",
					access: "expiring-access",
					refresh: "refresh-access",
					expires: Date.now() + 30_000,
					email: "oauth@example.com",
				},
			]);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				await authStorage.set("oauth-discovery", [
					{
						type: "oauth",
						access: "refreshed-access",
						refresh: "refresh-access",
						expires: Date.now() + 60 * 60 * 1000,
						email: "oauth@example.com",
					},
				]);
				authStorage.setRuntimeApiKey("oauth-discovery", "runtime-access");
				return "refreshed-access";
			});
			using _hook = hookFetch(() => {
				throw new Error("stale OAuth preflight must not start discovery");
			});
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await registry.refreshProvider("oauth-discovery", "online");

				expect(getApiKeySpy).toHaveBeenCalledTimes(1);
				expect(registry.find("oauth-discovery", "oauth-model")).toBeUndefined();
				expect(readModelCache("oauth-discovery", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toBeNull();
				// A same-account token refresh does not bump configuration, so it leaves nothing to discount.
				expect(authStorage.getProviderOAuthRefreshGeneration("oauth-discovery")).toBe(0);
			} finally {
				getApiKeySpy.mockRestore();
			}
		});
		test("keeps configured discovery provider-local when OAuth preflight fails", async () => {
			writeRawModelsJson({
				"failing-oauth-discovery": {
					baseUrl: "https://failing-oauth.example.com/v1",
					api: "openai-responses",
					discovery: { type: "openai-models-list" },
				},
			});
			await authStorage.set("failing-oauth-discovery", [
				{
					type: "oauth",
					access: "expiring-access",
					refresh: "refresh-access",
					expires: Date.now() + 30_000,
					email: "oauth@example.com",
				},
			]);
			authStorage.setRuntimeCredentialSelector("failing-oauth-discovery", {
				kind: "email",
				value: "oauth@example.com",
			});
			const getApiKeySpy = vi
				.spyOn(authStorage, "getApiKey")
				.mockRejectedValue(new Error("OAuth refresh unavailable"));
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);

				await expect(registry.refreshProvider("failing-oauth-discovery", "online")).resolves.toBeUndefined();

				expect(registry.getProviderDiscoveryState("failing-oauth-discovery")?.status).toBe("unauthenticated");
				expect(activeRowsFor(registry, ["failing-oauth-discovery"])).toEqual([]);
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("discovers built-in OAuth provider models after refreshing expired token", async () => {
			// Regression: qwen-portal discovered models vanish once OAuth token expires.
			// collectBuiltInModelManagerOptions used peekApiKey (no OAuth refresh), so expired
			// token returned undefined and discovery was skipped. The fix checks if OAuth token
			// is expired/expiring and refreshes it before discovery.
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					// Token is expired right now
					expires: Date.now() - 1000,
					email: "qwen@example.com",
				},
			]);

			let discoveryFetches = 0;
			let discoveryAuthHeaders: string | undefined;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				// Simulate OAuth token refresh
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "refreshed-access",
						refresh: "refresh-token",
						// New token is fresh
						expires: Date.now() + 60 * 60 * 1000,
						email: "qwen@example.com",
					},
				]);
				return "refreshed-access";
			});

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					discoveryAuthHeaders = new Headers(init?.headers).get("Authorization") ?? undefined;
					return new Response(
						JSON.stringify({
							data: [{ id: "qwen-discovery-after-refresh", name: "Discovered After Refresh" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online");

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was called
				expect(discoveryFetches).toBe(1);

				// Verify that the discovery request used the refreshed token
				expect(discoveryAuthHeaders).toBe("Bearer refreshed-access");

				// Verify that the discovered model is in the registry
				const model = registry.find("qwen-portal", "qwen-discovery-after-refresh");
				expect(model).toBeDefined();
				// Preserve the model name returned by discovery.
				expect(model?.name).toContain("Discovered After Refresh");
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("handles OAuth token refresh failure gracefully in batch discovery", async () => {
			// Regression: if peekApiKeyForProvider throws during one provider's refresh,
			// the entire Promise.all batch would abort and other peekKey calls wouldn't complete.
			// The fix catches errors within peekKey and returns undefined for the failed provider.
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					// Token is expired, will trigger refresh attempt
					expires: Date.now() - 1000,
					email: "qwen@example.com",
				},
			]);

			// Make getApiKey fail to simulate OAuth refresh error
			const getApiKeySpy = vi
				.spyOn(authStorage, "getApiKey")
				.mockRejectedValue(new Error("OAuth refresh unavailable"));

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				// Refresh provider with expired token that will fail to refresh.
				// Key point: this should not throw. Before the fix, peekKey would propagate
				// the error and abort the entire batch. After the fix, peekKey catches it.
				await expect(registry.refreshProvider("qwen-portal", "online")).resolves.toBeUndefined();

				// Verify getApiKey was called (attempting refresh for expired token)
				expect(getApiKeySpy).toHaveBeenCalled();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("does not refresh OAuth tokens in offline strategy", async () => {
			// Offline strategy must not make network calls, including OAuth refresh.
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					// Token is expired; would trigger refresh in online mode
					expires: Date.now() - 1000,
					email: "qwen@example.com",
				},
			]);

			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockResolvedValue(undefined);
			let discoveryFetches = 0;
			using _hook = hookFetch(() => {
				discoveryFetches += 1;
				throw new Error("Offline discovery must not fetch");
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				// Refresh in offline mode; should not call getApiKey or make network requests
				await registry.refreshProvider("qwen-portal", "offline");

				// getApiKey should not have been called for offline refresh
				expect(getApiKeySpy).not.toHaveBeenCalled();
				expect(discoveryFetches).toBe(0);

				// Positive control: the same expired credential must trigger refresh online.
				await registry.refreshProvider("qwen-portal", "online");
				expect(getApiKeySpy).toHaveBeenCalled();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("keeps discovered models when identity-less expired OAuth credential refreshes successfully", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				refreshOAuthCredential: async (_provider, _id, credential) => ({
					...credential,
					access: "refreshed-access",
					expires: Date.now() + 60 * 60 * 1000,
				}),
			});
			// Regression: for an expired OAuth credential without a resolvable account identity,
			// a successful getApiKey refresh bumps the provider auth generation because AuthStorage
			// cannot classify it as identity-preserving rotation. The generation comparison was then
			// discarding the refreshed discovery result. The fix captures generation after refresh
			// and compares against post-refresh generation instead of comparing to pre-refresh.
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					// Token is expired right now
					expires: Date.now() - 1000,
					// Identity-less: no email field to resolve account identity
				},
			]);

			let discoveryFetches = 0;
			const getApiKey = authStorage.getApiKey.bind(authStorage);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async (...args) => {
				// Simulate OAuth token refresh for identity-less credential.
				// This will bump the configuration generation because there's no account identity.
				const apiKey = await getApiKey(...args);
				return apiKey;
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(
						JSON.stringify({
							data: [{ id: "identity-less-discovered", name: "Identity-less Discovery" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online");

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was called.
				// Before the fix, this would be 0 because the generation comparison would fail
				// and return undefined, skipping discovery.
				expect(discoveryFetches).toBe(1);

				// Verify that the discovered model is in the registry
				const model = registry.find("qwen-portal", "identity-less-discovered");
				expect(model).toBeDefined();
				expect(model?.name).toContain("Identity-less Discovery");
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("discards discovered models when unrelated runtime override changes during OAuth refresh", async () => {
			// Regression: while refreshOAuth is true, the generation check accepts ANY configuration-generation
			// change during the refresh, including unrelated runtime API-key override changes.
			// The fix ensures we only accept the generation bump caused by the OAuth token rotation,
			// and discard if other concurrent changes happened (like a runtime override).
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					// Token is expired right now
					expires: Date.now() - 1000,
					email: "qwen@example.com",
				},
			]);

			let discoveryFetches = 0;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				// Simulate OAuth token refresh
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "refreshed-access",
						refresh: "refresh-token",
						// New token is fresh
						expires: Date.now() + 60 * 60 * 1000,
						email: "qwen@example.com",
					},
				]);
				// ALSO change an unrelated runtime override during the same window
				// This simulates a concurrent config change that's NOT part of the OAuth refresh
				authStorage.setRuntimeApiKey("qwen-portal", "unrelated-override-key");
				return "refreshed-access";
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(
						JSON.stringify({
							data: [{ id: "unrelated-override-discovered", name: "Should Not Appear" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online");

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was NOT called
				// because the unrelated runtime override change should cause the discovery to be discarded.
				// Before the fix, discoveryFetches would be 1 because the code accepted any generation
				// change while refreshOAuth was true.
				expect(discoveryFetches).toBe(0);

				// Verify that the discovered model is NOT in the registry
				const model = registry.find("qwen-portal", "unrelated-override-discovered");
				expect(model).toBeUndefined();
			} finally {
				getApiKeySpy.mockRestore();
				authStorage.removeRuntimeApiKey("qwen-portal");
			}
		});

		test("discards discovered models when OAuth account changes during refresh", async () => {
			// Regression: while refreshOAuth is true, the generation check only compared credential type,
			// not the actual OAuth account identity. During the awaited refresh for account A, selecting OAuth
			// account B can pass the check because both are type 'oauth'. This test verifies that the account
			// identity is now captured and compared, so a switch to a different account causes the discovery to be discarded.
			const credentialSessionId = "switch-account-test";
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "account-a-expired-access",
					refresh: "account-a-refresh-token",
					// Token is expired right now
					expires: Date.now() - 1000,
					email: "account-a@example.com",
					accountId: "account-a-id",
				},
				{
					type: "oauth",
					access: "account-b-fresh-access",
					refresh: "account-b-refresh-token",
					// Token is fresh
					expires: Date.now() + 60 * 60 * 1000,
					email: "account-b@example.com",
					accountId: "account-b-id",
				},
			]);

			// Pin to account A for this session
			authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
				kind: "email",
				value: "account-a@example.com",
			});

			let discoveryFetches = 0;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				// Simulate OAuth token refresh for account A
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "account-a-refreshed-access",
						refresh: "account-a-refresh-token",
						// New token is fresh
						expires: Date.now() + 60 * 60 * 1000,
						email: "account-a@example.com",
						accountId: "account-a-id",
					},
					{
						type: "oauth",
						access: "account-b-fresh-access",
						refresh: "account-b-refresh-token",
						expires: Date.now() + 60 * 60 * 1000,
						email: "account-b@example.com",
						accountId: "account-b-id",
					},
				]);
				// ALSO switch to account B during the refresh window
				// This simulates a concurrent credential selection change that's NOT part of the OAuth refresh
				authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
					kind: "email",
					value: "account-b@example.com",
				});
				return "account-a-refreshed-access";
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(
						JSON.stringify({
							data: [{ id: "account-a-discovered", name: "Should Not Appear" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was NOT called
				// because the account switch should cause the discovery to be discarded.
				// Before the fix, discoveryFetches would be 1 because the code accepted any generation
				// change while refreshOAuth was true, as long as the credential type stayed "oauth".
				expect(discoveryFetches).toBe(0);

				// Verify that the discovered model from account A is NOT in the registry
				const model = registry.find("qwen-portal", "account-a-discovered");
				expect(model).toBeUndefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("discards discovered models when OAuth account changes during refresh (identity-less credentials)", async () => {
			// Regression: for credentials without accountId, the original fix only compared accountId,
			// which is undefined for both account A and B. This meant the check always passed even during
			// a concurrent account switch. The fix now compares email, accountId, and organizationId to
			// catch account switches even when accountId is absent.
			const credentialSessionId = "switch-identity-less-account-test";
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "account-a-expired-access",
					refresh: "account-a-refresh-token",
					// Token is expired right now
					expires: Date.now() - 1000,
					email: "account-a@example.com",
					// No accountId, simulating OAuth credentials without it
				},
				{
					type: "oauth",
					access: "account-b-fresh-access",
					refresh: "account-b-refresh-token",
					// Token is fresh
					expires: Date.now() + 60 * 60 * 1000,
					email: "account-b@example.com",
					// No accountId for this credential either
				},
			]);

			// Pin to account A for this session
			authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
				kind: "email",
				value: "account-a@example.com",
			});

			let discoveryFetches = 0;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				// Simulate OAuth token refresh for account A
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "account-a-refreshed-access",
						refresh: "account-a-refresh-token",
						// New token is fresh
						expires: Date.now() + 60 * 60 * 1000,
						email: "account-a@example.com",
						// Still no accountId
					},
					{
						type: "oauth",
						access: "account-b-fresh-access",
						refresh: "account-b-refresh-token",
						expires: Date.now() + 60 * 60 * 1000,
						email: "account-b@example.com",
						// Still no accountId
					},
				]);
				// ALSO switch to account B during the refresh window
				// This simulates a concurrent credential selection change that's NOT part of the OAuth refresh
				authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
					kind: "email",
					value: "account-b@example.com",
				});
				return "account-a-refreshed-access";
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(
						JSON.stringify({
							data: [{ id: "account-a-discovered", name: "Should Not Appear" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was NOT called
				// because the account switch should cause the discovery to be discarded,
				// even though both accounts lack accountId.
				// Before the fix, discoveryFetches would be 1 because the code only compared accountId
				// (which is undefined for both), missing the email change.
				expect(discoveryFetches).toBe(0);

				// Verify that the discovered model from account A is NOT in the registry
				const model = registry.find("qwen-portal", "account-a-discovered");
				expect(model).toBeUndefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("refreshes OAuth token within 60-second skew window", async () => {
			// Regression: the original refresh logic only checked `Date.now() >= expires`,
			// missing tokens in AuthStorage's 60-second skew window (Date.now() + 60_000 >= expires).
			// Built-in discovery captures the key once and uses it directly without re-resolving,
			// so it needs to trigger refresh for near-expiry tokens too.
			const credentialSessionId = "skew-window-test";
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "near-expiry-access",
					refresh: "near-expiry-refresh-token",
					// Token expires in 30 seconds (within the 60-second skew)
					expires: Date.now() + 30 * 1000,
					email: "account@example.com",
				},
			]);

			let refreshCalled = false;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async () => {
				// Simulate OAuth token refresh
				refreshCalled = true;
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "refreshed-access",
						refresh: "refreshed-refresh-token",
						// New token is fresh
						expires: Date.now() + 60 * 60 * 1000,
						email: "account@example.com",
					},
				]);
				return "refreshed-access";
			});

			let discoveryFetches = 0;
			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(JSON.stringify({ data: [{ id: "near-expiry-discovered", name: "Model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				// Before the fix, this would be false because the token is not yet expired.
				expect(refreshCalled).toBe(true);

				// Verify that discovery proceeded with the refreshed token
				// Before the fix, discoveryFetches would be 0 because refresh wouldn't be triggered.
				expect(discoveryFetches).toBe(1);

				// Verify that the discovered model is in the registry
				const model = registry.find("qwen-portal", "near-expiry-discovered");
				expect(model).toBeDefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("discards discovered models when selected credential row changes during refresh", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				refreshOAuthCredential: async (_provider, _id, credential) => ({
					...credential,
					access: "refreshed-access",
					expires: Date.now() + 60 * 60 * 1000,
				}),
			});
			// Regression: the original credential identity comparison uses only optional fields (email, accountId, etc.),
			// which don't uniquely identify a credential row. For example, Kiro Builder ID credentials can lack
			// all compared fields. The fix compares the actual selected credential row ID before and after refresh.
			const credentialSessionId = "row-id-test";
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "account-a-expired-access",
					refresh: "account-a-refresh-token",
					// Token is expired
					expires: Date.now() - 1000,
				},
				{
					type: "oauth",
					access: "account-b-fresh-access",
					refresh: "account-b-refresh-token",
					// Token is fresh
					expires: Date.now() + 60 * 60 * 1000,
				},
			]);

			// Get the credential row IDs
			const credentials = authStorage.exportSnapshot().credentials.filter(e => e.provider === "qwen-portal");
			const firstCredentialId = credentials[0]!.id;
			const secondCredentialId = credentials[1]!.id;

			// Pin to the first credential
			authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
				kind: "id",
				value: String(firstCredentialId),
			});

			let discoveryFetches = 0;
			const getApiKey = authStorage.getApiKey.bind(authStorage);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async (...args) => {
				// Simulate OAuth token refresh for the first credential
				const apiKey = await getApiKey(...args);
				// Switch to the second credential during the refresh
				authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
					kind: "id",
					value: String(secondCredentialId),
				});
				return apiKey;
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(JSON.stringify({ data: [{ id: "near-expiry-discovered", name: "Model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that getApiKey was called (meaning OAuth refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was NOT called
				// because the credential row changed during refresh should cause discovery to be discarded.
				// Before the fix, discoveryFetches would be 1 because comparing optional fields wouldn't detect the row change.
				expect(discoveryFetches).toBe(0);

				// Verify that the discovered model from account A is NOT in the registry
				const model = registry.find("qwen-portal", "account-a-discovered");
				expect(model).toBeUndefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("uses correct OAuth row ID for expiry check and refresh with session sticky row", async () => {
			// Regression: Finding 1 - two OAuth rows for one provider, no explicit selector.
			// Session sticky row = row B; discovery refresh/scope must use row B.
			const credentialSessionId = "sticky-row-test";
			const now = Date.now();
			using clock = vi.spyOn(Date, "now").mockReturnValue(now);
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "row-a-expired-access",
					refresh: "row-a-refresh-token",
					// Row A is expired
					expires: Date.now() - 1000,
					email: "row-a@example.com",
				},
				{
					type: "oauth",
					access: "row-b-fresh-access",
					refresh: "row-b-refresh-token",
					// Row B is fresh
					expires: Date.now() + 60 * 60 * 1000,
					email: "row-b@example.com",
				},
			]);

			// Get the credential row IDs
			const credentials = authStorage.exportSnapshot().credentials.filter(e => e.provider === "qwen-portal");
			const secondCredentialId = credentials[1]!.id;

			// Pin the session to row B (the second credential)
			authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
				kind: "id",
				value: String(secondCredentialId),
			});

			let discoveryAuthHeaders: string | undefined;
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementation(async () => {
				// Simulate OAuth token refresh
				return "row-b-fresh-access";
			});

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryAuthHeaders = new Headers(init?.headers).get("Authorization") ?? undefined;
					return new Response(
						JSON.stringify({
							data: [{ id: "row-b-discovered-model", name: "Row B Model" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that the discovery used row B's access token
				expect(discoveryAuthHeaders).toBe("Bearer row-b-fresh-access");

				// Verify that the discovered model from row B is in the registry
				const model = registry.find("qwen-portal", "row-b-discovered-model");
				expect(model).toBeDefined();
				expect(getApiKeySpy).not.toHaveBeenCalled();

				// Once row B enters the skew window, refresh that same selected row.
				clock.mockReturnValue(now + 60 * 60 * 1000 - 30_000);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);
				expect(getApiKeySpy).toHaveBeenCalled();
				expect(discoveryAuthHeaders).toBe("Bearer row-b-fresh-access");
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		test("discards discovery result when sticky row changes during refresh await", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				refreshOAuthCredential: async (_provider, _id, credential) => ({
					...credential,
					access: "refreshed-access",
					expires: Date.now() + 60 * 60 * 1000,
				}),
			});
			// Regression: Finding 1 - sticky row changes while refresh await is pending.
			// No pinned row initially, but selector changes during refresh should discard result.
			const credentialSessionId = "row-change-during-refresh-test";
			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "row-a-expired-access",
					refresh: "row-a-refresh-token",
					// Row A is expired
					expires: Date.now() - 1000,
				},
				{
					type: "oauth",
					access: "row-b-fresh-access",
					refresh: "row-b-refresh-token",
					// Row B is fresh
					expires: Date.now() + 60 * 60 * 1000,
				},
			]);

			// Get the credential row IDs
			const credentials = authStorage.exportSnapshot().credentials.filter(e => e.provider === "qwen-portal");
			const secondCredentialId = credentials[1]!.id;

			// Don't pin initially; let the session-sticky row be row A (first)
			let discoveryFetches = 0;
			const getApiKey = authStorage.getApiKey.bind(authStorage);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async (...args) => {
				// During the refresh await, switch to row B
				const apiKey = await getApiKey(...args);
				// Switch the session's sticky row to row B
				authStorage.setSessionCredentialSelector(credentialSessionId, "qwen-portal", {
					kind: "id",
					value: String(secondCredentialId),
				});
				return apiKey;
			});

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(JSON.stringify({ data: [{ id: "stale-discovered", name: "Model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);

				// Verify that getApiKey was called (refresh was attempted)
				expect(getApiKeySpy).toHaveBeenCalled();

				// Verify that the discovery endpoint was NOT called because the row changed during refresh
				expect(discoveryFetches).toBe(0);

				// Verify that the stale model is NOT in the registry
				const model = registry.find("qwen-portal", "stale-discovered");
				expect(model).toBeUndefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		for (const switchAt of ["refresh", "fetch"] as const) {
			test(`fences soft credential switches during ${switchAt}`, async () => {
				const entered = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				authStorage.close();
				authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
					refreshOAuthCredential: async (_provider, _id, credential) => {
						if (switchAt === "refresh") {
							entered.resolve();
							await resume.promise;
						}
						return { ...credential, access: "refreshed-b", expires: Date.now() + 3_600_000 };
					},
				});
				await authStorage.set("qwen-portal", [
					{ type: "oauth", access: "b", refresh: "refresh-b", expires: Date.now() - 1000 },
					{ type: "oauth", access: "c", refresh: "refresh-c", expires: Date.now() + 3_600_000 },
				]);
				const rows = authStorage.exportSnapshot().credentials.filter(row => row.provider === "qwen-portal");
				const session = "soft-switch";
				authStorage.switchSessionCredential("qwen-portal", session, { kind: "id", value: String(rows[0]!.id) });
				let fetches = 0;
				using _hook = hookFetch(async input => {
					if (!String(input).endsWith("/v1/models")) throw new Error(`Unexpected URL: ${input}`);
					fetches++;
					if (switchAt === "fetch") {
						entered.resolve();
						await resume.promise;
					}
					return Response.json({ data: [{ id: "stale-soft-account-model" }] });
				});
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const pending = registry.refreshProvider("qwen-portal", "online", session);
				await entered.promise;
				authStorage.switchSessionCredential("qwen-portal", session, { kind: "id", value: String(rows[1]!.id) });
				resume.resolve();
				await pending;
				expect(authStorage.getSessionCredentialRowId("qwen-portal", session)).toBe(rows[1]!.id);
				expect(fetches).toBe(switchAt === "refresh" ? 0 : 1);
				expect(readModelCache("qwen-portal", 86_400_000, Date.now, cacheDbPath)).toBeNull();
				expect(registry.find("qwen-portal", "stale-soft-account-model")).toBeUndefined();
				await registry.dispose();
				const reloaded = new ModelRegistry(authStorage, modelsJsonPath);
				await reloaded.refreshProvider("qwen-portal", "offline", session);
				expect(reloaded.find("qwen-portal", "stale-soft-account-model")).toBeUndefined();
				await reloaded.dispose();
			});
		}

		test("keeps cached models for online-if-uncached when refresh fails and cache is fresh", async () => {
			// Regression: Finding 2 - near-expiry token + fresh cache + refresh throwing.
			// Strategy online-if-uncached: cached models still available, refresh NOT called.
			const credentialSessionId = "online-if-uncached-cached-test";
			const now = Date.now();
			using clock = vi.spyOn(Date, "now").mockReturnValue(now);

			// First, populate the cache with an online refresh
			const cachedData = {
				data: [{ id: "cached-model", name: "Cached Model" }],
			};
			let discoveryFetches = 0;

			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey");

			using _hook = hookFetch((input, _init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					return new Response(JSON.stringify(cachedData), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				// First, do an online refresh to populate the cache
				await authStorage.set("qwen-portal", [
					{
						type: "oauth",
						access: "fresh-access",
						refresh: "refresh-token",
						expires: Date.now() + 60 * 60 * 1000,
					},
				]);

				let registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online", credentialSessionId);
				expect(registry.find("qwen-portal", "cached-model")).toBeDefined();
				await registry.dispose();

				// Age the same row into the skew window without replacing its cache identity.
				clock.mockReturnValue(now + 60 * 60 * 1000 - 30_000);

				// Make getApiKey throw to simulate refresh unavailability
				getApiKeySpy.mockRejectedValue(new Error("OAuth refresh unavailable"));

				// Refresh with online-if-uncached should use fresh cache, NOT call refresh
				registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online-if-uncached", credentialSessionId);

				// Verify that the cached model is still available even though refresh would have failed
				expect(registry.find("qwen-portal", "cached-model")).toBeDefined();
				expect(getApiKeySpy).not.toHaveBeenCalled();
				expect(discoveryFetches).toBe(1);
				await registry.dispose();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});

		for (const provider of ["qwen-portal", "openai-codex"] as const) {
			test(`reuses matching ${provider} cache with expired OAuth without refresh`, async () => {
				await authStorage.set(provider, [
					{ type: "oauth", access: "expired", refresh: "refresh", expires: Date.now() - 1000 },
				]);
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				const endpoint = registry.getProviderBaseUrl(provider)!;
				const authEvidence = authStorage.getProviderEvidenceGeneration(
					provider,
					undefined,
					registry.getAuthStorageOwner(),
				);
				const provenance = crypto
					.createHash("sha256")
					.update("gajae:model-discovery-provenance\0")
					.update(JSON.stringify({ authEvidence, endpoint }))
					.digest("hex");
				const cachedModel = { ...getBundledModels(provider)[0]!, id: "matching-expired-cache" };
				writeModelCache(provider, Date.now(), [cachedModel], true, "", cacheDbPath, [cachedModel.id], provenance);
				using refresh = vi.spyOn(authStorage, "getApiKey").mockRejectedValue(new Error("Refresh unavailable"));
				let fetches = 0;
				using _hook = hookFetch(() => {
					fetches++;
					throw new Error("Matching cache must not fetch");
				});
				await registry.refreshProvider(provider, "online-if-uncached", "matching-expired");
				expect(registry.find(provider, cachedModel.id)).toBeDefined();
				expect(refresh).not.toHaveBeenCalled();
				expect(fetches).toBe(0);
				await registry.dispose();
			});
			for (const cacheState of ["absent", "mismatched", "soft-selected"] as const) {
				test(`discovers ${provider} with expired OAuth and ${cacheState} cache on startup`, async () => {
					authStorage.close();
					const refreshedRows: number[] = [];
					authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
						usageFetch: Object.assign(
							async () => Response.json({ rate_limit: { allowed: true, limit_reached: false } }),
							{ preconnect: fetch.preconnect },
						),
						refreshOAuthCredential: async (_provider, id, credential) => {
							refreshedRows.push(id);
							return { ...credential, access: "refreshed-b", expires: Date.now() + 3_600_000 };
						},
					});
					await authStorage.set(provider, [
						...(cacheState === "soft-selected"
							? [
									{
										type: "oauth" as const,
										access: "fresh-a",
										refresh: "refresh-a",
										expires: Date.now() + 3_600_000,
										accountId: "account-a",
									},
								]
							: []),
						{
							type: "oauth",
							access: "expired-b",
							refresh: "refresh-b",
							expires: Date.now() - 1000,
							accountId: "account-b",
						},
					]);
					const rows = authStorage.exportSnapshot().credentials.filter(row => row.provider === provider);
					const expiredRow = rows[rows.length - 1]!;
					const session = "expired-startup";
					if (cacheState === "soft-selected") {
						authStorage.switchSessionCredential(provider, session, { kind: "id", value: String(expiredRow.id) });
					}
					if (cacheState === "mismatched") {
						writeModelCache(provider, Date.now(), [], true, "", cacheDbPath, [], "other-credential");
					}
					const authHeaders: (string | null)[] = [];
					using _hook = hookFetch((input, init) => {
						const url = String(input);
						if (url.includes("registry.npmjs.org")) return Response.json({ version: "1.0.0" });
						if (!new URL(url).pathname.endsWith("/models")) throw new Error(`Unexpected URL: ${url}`);
						const headers = new Headers(init?.headers);
						authHeaders.push(headers.get("Authorization"));
						if (provider === "openai-codex") expect(headers.get("ChatGPT-Account-Id")).toBe("account-b");
						return Response.json(
							provider === "openai-codex"
								? { models: [{ slug: "expired-startup-model", display_name: "Startup Model" }] }
								: { data: [{ id: "expired-startup-model" }] },
						);
					});
					const registry = new ModelRegistry(authStorage, modelsJsonPath);
					await registry.refreshProvider(provider, "online-if-uncached", session);
					expect(refreshedRows).toEqual([expiredRow.id]);
					expect(authHeaders).toEqual(["Bearer refreshed-b"]);
					expect(registry.find(provider, "expired-startup-model")).toBeDefined();
					await registry.dispose();
				});
			}
		}

		test("calls OAuth refresh for online-if-uncached strategy when cache miss requires network discovery", async () => {
			authStorage.close();
			authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
				refreshOAuthCredential: async (_provider, _id, credential) => ({
					...credential,
					access: "refreshed-access",
					expires: Date.now() + 60 * 60 * 1000,
				}),
			});
			// Regression: Finding 2 - near-expiry token + cache miss with online-if-uncached.
			// Refresh IS called before the network request (must FAIL with 3501af43e8's src, pass after).
			const credentialSessionId = "online-if-uncached-miss-test";

			await authStorage.set("qwen-portal", [
				{
					type: "oauth",
					access: "near-expiry-access",
					refresh: "refresh-token",
					// Token expires in 30 seconds (within skew window)
					expires: Date.now() + 30 * 1000,
				},
			]);

			let refreshCalled = false;
			let discoveryFetches = 0;
			let discoveryAuthHeaders: string | undefined;

			const getApiKey = authStorage.getApiKey.bind(authStorage);
			const getApiKeySpy = vi.spyOn(authStorage, "getApiKey").mockImplementationOnce(async (...args) => {
				// Simulate OAuth token refresh
				refreshCalled = true;
				const apiKey = await getApiKey(...args);
				return apiKey;
			});

			using _hook = hookFetch((input, init) => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					discoveryFetches += 1;
					discoveryAuthHeaders = new Headers(init?.headers).get("Authorization") ?? undefined;
					return new Response(JSON.stringify({ data: [{ id: "discovered-after-refresh", name: "Model" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			});

			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				await registry.refreshProvider("qwen-portal", "online-if-uncached", credentialSessionId);

				// Verify that getApiKey (OAuth refresh) was called
				expect(refreshCalled).toBe(true);

				// Verify that the discovery endpoint was called
				expect(discoveryFetches).toBe(1);

				// Verify that the discovered model used the refreshed token
				expect(discoveryAuthHeaders).toBe("Bearer refreshed-access");

				// Verify that the discovered model is in the registry
				const model = registry.find("qwen-portal", "discovered-after-refresh");
				expect(model).toBeDefined();
			} finally {
				getApiKeySpy.mockRestore();
			}
		});
	});

	describe("cache withdrawal snapshots", () => {
		const provider = "cache-withdrawal-provider";
		const endpoint = "https://cache-withdrawal.example.com/v1";
		const apiKey = "cache-withdrawal-key";
		const keptId = "kept-model";
		const withdrawnId = "withdrawn-model";

		function configureWithdrawalProvider(options?: { baseUrl?: string; staticModels?: string[] }) {
			writeRawModelsJson({
				[provider]: {
					baseUrl: options?.baseUrl ?? endpoint,
					api: "openai-completions",
					apiKey,
					discovery: { type: "openai-models-list" },
					...(options?.staticModels?.length
						? {
								models: options.staticModels.map(id => ({
									id,
									name: id,
									contextWindow: 32768,
									maxTokens: 4096,
								})),
							}
						: {}),
				},
			});
		}

		function modelList(admittedIds: readonly string[], withheldIds: readonly string[]) {
			return {
				object: "list",
				data: [
					...admittedIds.map(id => ({ id, object: "model", supported_endpoint_types: ["openai"] })),
					...withheldIds.map(id => ({ id, object: "model", supported_endpoint_types: ["embeddings"] })),
				],
			};
		}

		function createRegistry() {
			return new ModelRegistry(authStorage, modelsJsonPath, Settings.isolated(), { automaticRefresh: false });
		}

		test("reuses explicit withdrawal evidence across registries without fetching", async () => {
			configureWithdrawalProvider();
			let responseBody = modelList([withdrawnId, keptId], []);
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				requests++;
				return Response.json(responseBody);
			});
			const first = createRegistry();
			let second: ModelRegistry | undefined;
			try {
				await first.refreshProvider(provider, "online");
				expect(first.find(provider, withdrawnId)).toBeDefined();

				responseBody = modelList([keptId], [withdrawnId]);
				second = createRegistry();
				await second.refreshProvider(provider, "online");
				expect(second.find(provider, withdrawnId)).toBeUndefined();
				expect(second.find(provider, keptId)).toBeDefined();
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId],
				);

				const requestsBeforeReuse = requests;
				await first.refreshProvider(provider, "online-if-uncached");
				expect(requests).toBe(requestsBeforeReuse);
				expect(first.find(provider, withdrawnId)).toBeUndefined();
				expect(first.find(provider, keptId)).toBeDefined();
			} finally {
				await second?.dispose();
				await first.dispose();
			}
		});

		test("applies explicit withdrawals from a verified offline snapshot while preserving static and partial models", async () => {
			const staticId = "pinned-static-offline-model";
			const partialId = "partial-offline-model";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "withdrawal" | "offline" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "offline") {
					throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
				}
				requests++;
				if (phase === "initial") return Response.json(modelList([keptId, withdrawnId, partialId], []));
				return Response.json(modelList([keptId], [withdrawnId, staticId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, withdrawnId)).toBeUndefined();
				expect(writer.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId, staticId],
				);

				const requestsBeforeOffline = requests;
				phase = "offline";
				await reader.refreshProvider(provider, "offline");
				expect(requests).toBe(requestsBeforeOffline);
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getProviderDiscoveryState(provider)).toMatchObject({
					status: "cached",
					stale: false,
				});
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect(availableIds).toContain(keptId);
				expect(availableIds).toContain(partialId);
				expect(availableIds).toContain(staticId);
				expect(availableIds).not.toContain(withdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test.each([
			false,
			true,
		])("applies explicit Impact Relay withdrawals while preserving static and partial models (demoted: %s)", async demoted => {
			const relayProvider = "impact-relay";
			const relayEndpoint = "https://impact-relay.example.com/v1";
			const staticId = "relay-pinned-static-offline-model";
			const partialId = "relay-partial-offline-model";
			const pricing = {
				unit: "usd_per_1m_tokens",
				input: 1,
				output: 2,
				cached_input: 0.5,
				cache_write: 0.25,
			};
			writeRawModelsJson({
				[relayProvider]: {
					baseUrl: relayEndpoint,
					api: "openai-completions",
					apiKey,
					models: [
						{
							id: staticId,
							name: staticId,
							contextWindow: 32768,
							maxTokens: 4096,
						},
					],
					discovery: { type: "openai-models-list", catalogFormat: "impact-relay" },
				},
			});
			let phase: "initial" | "withdrawal" | "demote" | "offline" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${relayEndpoint}/models`);
				requests++;
				if (phase === "demote") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "offline") {
					throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
				}
				const data =
					phase === "initial"
						? [
								{ id: keptId, pricing },
								{ id: withdrawnId, pricing },
								{ id: partialId, pricing },
							]
						: [
								{ id: keptId, pricing },
								{ id: withdrawnId, pricing, supported_endpoint_types: ["embeddings"] },
								{ id: staticId, pricing, supported_endpoint_types: ["embeddings"] },
							];
				return new Response(JSON.stringify({ data }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(relayProvider, "online");
				expect(reader.find(relayProvider, withdrawnId)).toBeDefined();
				expect(reader.find(relayProvider, partialId)).toBeDefined();
				expect(reader.find(relayProvider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(relayProvider, "online");
				expect(writer.find(relayProvider, withdrawnId)).toBeUndefined();
				expect(writer.find(relayProvider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(
					readModelCache<Api>(relayProvider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds,
				).toEqual([withdrawnId, staticId]);

				if (demoted) {
					phase = "demote";
					await writer.refreshProvider(relayProvider, "online");
					expect(readModelCache<Api>(relayProvider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toMatchObject({
						authoritative: false,
						withheldModelIds: [withdrawnId, staticId],
					});
				}
				// Offline reuse must apply only explicit withdrawals in either state.
				expect(reader.find(relayProvider, withdrawnId)).toBeDefined();
				expect(reader.find(relayProvider, partialId)).toBeDefined();

				const requestsBeforeOffline = requests;
				phase = "offline";
				await reader.refreshProvider(relayProvider, "offline");
				expect(requests).toBe(requestsBeforeOffline);
				expect(reader.find(relayProvider, withdrawnId)).toBeUndefined();
				expect(reader.find(relayProvider, keptId)).toBeDefined();
				expect(reader.find(relayProvider, partialId)).toBeDefined();
				expect(reader.find(relayProvider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getProviderDiscoveryState(relayProvider)).toMatchObject({
					status: "cached",
					stale: demoted,
				});
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === relayProvider)
					.map(model => model.id);
				expect(availableIds).toContain(keptId);
				expect(availableIds).toContain(partialId);
				expect(availableIds).toContain(staticId);
				expect(availableIds).not.toContain(withdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("lets an admitted row win over a withheld duplicate id in the same snapshot", async () => {
			configureWithdrawalProvider();
			const sharedId = "duplicate-admitted-and-withheld";
			const trulyWithdrawnId = "truly-withdrawn-model";
			let phase: "initial" | "mixed" | "offline" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "offline") {
					throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
				}
				if (phase === "initial") {
					return Response.json(modelList([keptId, sharedId, trulyWithdrawnId], []));
				}
				// The same ID appears once as a chat row and once as an embedding-only row.
				return Response.json(modelList([keptId, sharedId], [sharedId, trulyWithdrawnId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				const initialShared = reader.find(provider, sharedId);
				const initialWithdrawn = reader.find(provider, trulyWithdrawnId);
				if (!initialShared || !initialWithdrawn) throw new Error("Expected initial discovered models");
				expect(await reader.hasCurrentModelEvidence(initialShared, undefined)).toBe(true);
				expect(await reader.hasCurrentModelEvidence(initialWithdrawn, undefined)).toBe(true);

				phase = "mixed";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, sharedId)).toBeDefined();
				expect(writer.find(provider, trulyWithdrawnId)).toBeUndefined();
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[trulyWithdrawnId],
				);

				phase = "offline";
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, sharedId)).toBeDefined();
				expect(reader.find(provider, trulyWithdrawnId)).toBeUndefined();
				const readerShared = reader.find(provider, sharedId);
				if (!readerShared) throw new Error("Expected admitted duplicate model after offline refresh");
				expect(await reader.hasCurrentModelEvidence(readerShared, undefined)).toBe(true);
				expect(await reader.hasCurrentModelEvidence(initialWithdrawn, undefined)).toBe(false);
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect(availableIds).toContain(sharedId);
				expect(availableIds).not.toContain(trulyWithdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("attributes a cached withdrawal to the response whose admitted model list won", async () => {
			configureWithdrawalProvider();
			const aId = "withdrawn-a";
			const bId = "withdrawn-b";
			let phase: "initial" | "race" | "reuse" = "initial";
			const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const responses = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
			let raceRequestIndex = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "initial") {
					return Response.json(modelList([keptId, aId, bId], []));
				}
				if (phase === "race") {
					const index = raceRequestIndex++;
					started[index]!.resolve();
					return responses[index]!.promise;
				}
				throw new Error(`unexpected network request during cache reuse: ${String(input)}`);
			});
			const reader = createRegistry();
			let writerA: ModelRegistry | undefined;
			let writerB: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, aId)).toBeDefined();
				expect(reader.find(provider, bId)).toBeDefined();

				phase = "race";
				writerA = createRegistry();
				const refreshA = writerA.refreshProvider(provider, "online");
				await started[0]!.promise;
				writerB = createRegistry();
				const refreshB = writerB.refreshProvider(provider, "online");
				await started[1]!.promise;

				responses[0]!.resolve(Response.json(modelList([keptId], [aId])));
				await refreshA;
				responses[1]!.resolve(Response.json(modelList([keptId], [bId])));
				await refreshB;

				const cached = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(cached?.models.map(model => model.id)).toEqual([keptId]);
				expect(cached?.withheldModelIds).toEqual([bId]);

				phase = "reuse";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(reader.find(provider, bId)).toBeUndefined();
				expect(reader.find(provider, aId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();
			} finally {
				await writerB?.dispose();
				await writerA?.dispose();
				await reader.dispose();
			}
		});

		test("preserves a static override when a cached withdrawal names the same id", async () => {
			const staticId = "pinned-static-model";
			const dynamicId = "dynamic-withdrawn-model";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "write" | "reuse" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "initial") return Response.json(modelList([keptId, dynamicId], []));
				if (phase === "write") return Response.json(modelList([keptId], [staticId, dynamicId]));
				throw new Error(`unexpected network request during cache reuse: ${String(input)}`);
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.find(provider, dynamicId)).toBeDefined();

				phase = "write";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(writer.find(provider, dynamicId)).toBeUndefined();

				phase = "reuse";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.find(provider, dynamicId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("does not apply withdrawals from a cache row for a foreign discovery context", async () => {
			const foreignEndpoint = "https://foreign-cache.example.com/v1";
			configureWithdrawalProvider({ baseUrl: foreignEndpoint });
			let phase: "foreign" | "current" = "foreign";
			let currentRequests = 0;
			using _hook = hookFetch(input => {
				const url = String(input);
				if (phase === "foreign") {
					expect(url).toBe(`${foreignEndpoint}/models`);
					return Response.json(modelList([keptId], [withdrawnId]));
				}
				expect(url).toBe(`${endpoint}/models`);
				currentRequests++;
				return Response.json(modelList([withdrawnId, keptId], []));
			});
			let foreignWriter: ModelRegistry | undefined;
			let reader: ModelRegistry | undefined;
			try {
				foreignWriter = createRegistry();
				await foreignWriter.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId],
				);

				configureWithdrawalProvider({ baseUrl: endpoint });
				phase = "current";
				reader = createRegistry();
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(currentRequests).toBe(1);
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();
			} finally {
				await reader?.dispose();
				await foreignWriter?.dispose();
			}
		});

		test("does not apply withdrawals from a stale cache row", async () => {
			configureWithdrawalProvider();
			let now = Date.now();
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
			let phase: "stale-write" | "fresh-fetch" = "stale-write";
			let freshRequests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "stale-write") return Response.json(modelList([keptId], [withdrawnId]));
				freshRequests++;
				return Response.json(modelList([withdrawnId, keptId], []));
			});
			let writer: ModelRegistry | undefined;
			let reader: ModelRegistry | undefined;
			try {
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId],
				);

				now += 25 * 60 * 60 * 1000;
				phase = "fresh-fetch";
				reader = createRegistry();
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(freshRequests).toBe(1);
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();
			} finally {
				await reader?.dispose();
				await writer?.dispose();
				clock.mockRestore();
			}
		});

		test("does not apply withdrawals from a stale offline cache row", async () => {
			configureWithdrawalProvider();
			let now = Date.now();
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
			let phase: "initial" | "withdrawal" | "offline" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId], []));
				if (phase === "withdrawal") return Response.json(modelList([keptId], [withdrawnId]));
				throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
			});
			let writer: ModelRegistry | undefined;
			let reader: ModelRegistry | undefined;
			try {
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				reader = createRegistry();
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();

				phase = "withdrawal";
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId],
				);

				now += 25 * 60 * 60 * 1000;
				phase = "offline";
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();
			} finally {
				await reader?.dispose();
				await writer?.dispose();
				clock.mockRestore();
			}
		});

		test("ignores an old-version rewrite that leaves withdrawal evidence absent", async () => {
			configureWithdrawalProvider();
			let phase: "initial" | "withdrawal" | "old-write" | "refetch" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "old-write") {
					throw new Error(`unexpected network request during old-version rewrite: ${String(input)}`);
				}
				requests++;
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId], []));
				return Response.json(modelList([keptId], [withdrawnId]));
			});
			const reader = createRegistry();
			try {
				await reader.refreshProvider(provider, "online");
				const keptModel = reader.find(provider, keptId);
				const withdrawnModel = reader.find(provider, withdrawnId);
				if (!keptModel || !withdrawnModel) throw new Error("Expected initial discovered models");

				phase = "withdrawal";
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(explicit?.withheldModelIds).toEqual([withdrawnId]);

				// A still-running base process rewrites its previously fetched snapshot,
				// clearing the nullable withdrawal column and racing out the withdrawal.
				const oldProvenance = configuredDiscoveryProvenance(
					authStorage.getProviderEvidenceGeneration(provider, apiKey),
					endpoint,
					"openai-completions",
					{ metadataParserPolicy: "advertised-metadata-v2" },
				);
				const writeOldSnapshot = () =>
					writeModelCache(
						provider,
						Date.now(),
						[withdrawnModel, keptModel],
						true,
						explicit?.staticFingerprint ?? "",
						cacheDbPath,
						[withdrawnId, keptId],
						oldProvenance,
					);
				writeOldSnapshot();
				const oldRow = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(oldRow?.dynamicModelProvenance).toBe(oldProvenance);
				expect(oldRow?.withheldModelIds).toBeUndefined();

				const requestsBeforeRefetch = requests;
				phase = "refetch";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(requests).toBe(requestsBeforeRefetch + 1);
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();

				writeOldSnapshot();
				phase = "old-write";
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.find(provider, keptId)).toBeUndefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === keptId)).toBe(false);
			} finally {
				await reader.dispose();
			}
		});

		test("applies verified withdrawals after a failed explicit online refresh without replacing the stale catalog", async () => {
			const staticId = "pinned-static-online-failure";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "withdrawal" | "fail" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "fail") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "initial") return Response.json(modelList([keptId, withdrawnId], []));
				return Response.json(modelList([keptId], [withdrawnId, staticId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[withdrawnId, staticId],
				);

				phase = "fail";
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.getAll().some(model => model.provider === provider && model.id === withdrawnId)).toBe(false);
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.find(provider, keptId)).toBeDefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === keptId)).toBe(true);
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === staticId)).toBe(
					true,
				);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("does not revive retained local models after a base-version rewrite clears withdrawals", async () => {
			const staticId = "pinned-static-withdrawal-rewrite";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "withdrawal" | "old-write" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "old-write") {
					throw new Error(`unexpected network request during old-version rewrite: ${String(input)}`);
				}
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId], []));
				return Response.json(modelList([keptId], [withdrawnId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				const withdrawnModel = reader.find(provider, withdrawnId);
				const keptModel = reader.find(provider, keptId);
				if (!withdrawnModel || !keptModel) throw new Error("Expected initial discovered models");
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(explicit?.withheldModelIds).toEqual([withdrawnId]);

				const oldProvenance = configuredDiscoveryProvenance(
					authStorage.getProviderEvidenceGeneration(provider, apiKey),
					endpoint,
					"openai-completions",
					{ metadataParserPolicy: "advertised-metadata-v2" },
				);
				writeModelCache(
					provider,
					Date.now(),
					[withdrawnModel, keptModel],
					true,
					explicit?.staticFingerprint ?? "",
					cacheDbPath,
					[withdrawnId, keptId],
					oldProvenance,
				);

				phase = "old-write";
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.find(provider, keptId)).toBeUndefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === staticId)).toBe(
					true,
				);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("clears stale dynamic models when a failed online refresh follows an old-version cache rewrite", async () => {
			const staticId = "pinned-static-failed-online-rewrite";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "withdrawal" | "fail" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "fail") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId], []));
				return Response.json(modelList([keptId], [withdrawnId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				const withdrawnModel = reader.find(provider, withdrawnId);
				const keptModel = reader.find(provider, keptId);
				if (!withdrawnModel || !keptModel) throw new Error("Expected initial discovered models");

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(explicit?.withheldModelIds).toEqual([withdrawnId]);
				// The reader has not consumed another registry's withdrawal yet.
				expect(reader.find(provider, withdrawnId)).toBeDefined();

				// A still-running base process rewrites its older snapshot without the
				// nullable withdrawal column under the v2 parser policy.
				const oldProvenance = configuredDiscoveryProvenance(
					authStorage.getProviderEvidenceGeneration(provider, apiKey),
					endpoint,
					"openai-completions",
					{ metadataParserPolicy: "advertised-metadata-v2" },
				);
				writeModelCache(
					provider,
					Date.now(),
					[withdrawnModel, keptModel],
					true,
					explicit?.staticFingerprint ?? "",
					cacheDbPath,
					[withdrawnId, keptId],
					oldProvenance,
				);
				const oldRow = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(oldRow?.dynamicModelProvenance).toBe(oldProvenance);
				expect(oldRow?.withheldModelIds).toBeUndefined();

				phase = "fail";
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeUndefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === keptId)).toBe(false);
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === staticId)).toBe(
					true,
				);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		test("clears warm dynamic models when a rejected old-version rewrite is followed by restored current provenance", async () => {
			const staticId = "pinned-static-pending-rewrite";
			const scopeProvider = "cache-withdrawal-scope-provider";
			const scopeModelId = "scope-static-pending-rewrite";
			writeRawModelsJson({
				[provider]: {
					baseUrl: endpoint,
					api: "openai-completions",
					apiKey,
					discovery: { type: "openai-models-list" },
					models: [{ id: staticId, name: staticId, contextWindow: 32768, maxTokens: 4096 }],
				},
				[scopeProvider]: {
					baseUrl: "https://cache-withdrawal-scope.example.com/v1",
					api: "openai-completions",
					apiKey: "cache-withdrawal-scope-key",
					models: [{ id: scopeModelId, name: scopeModelId, contextWindow: 32768, maxTokens: 4096 }],
				},
			});
			let phase: "initial" | "race" = "initial";
			const discoveryStarted = Promise.withResolvers<void>();
			const discoveryResponse = Promise.withResolvers<Response>();
			let pendingDiscovery = false;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "race") {
					pendingDiscovery = true;
					discoveryStarted.resolve();
					return discoveryResponse.promise;
				}
				return Response.json(modelList([withdrawnId, keptId], []));
			});
			const reader = createRegistry();
			let refresh: Promise<void> | undefined;
			let restoredSnapshot: { models: Model<Api>[]; staticFingerprint: string; provenance: string } | undefined;
			const originalConfigGeneration = authStorage.getProviderConfigurationGeneration.bind(authStorage);
			const configGenerationSpy = vi
				.spyOn(authStorage, "getProviderConfigurationGeneration")
				.mockImplementation((providerId, owner) => {
					if (restoredSnapshot !== undefined) {
						const snapshot = restoredSnapshot;
						restoredSnapshot = undefined;
						writeModelCache(
							provider,
							Date.now(),
							snapshot.models,
							true,
							snapshot.staticFingerprint,
							cacheDbPath,
							[keptId],
							snapshot.provenance,
							undefined,
							[withdrawnId],
						);
					}
					return originalConfigGeneration(providerId, owner);
				});
			try {
				await reader.refreshProvider(provider, "online");
				const withdrawnModel = reader.find(provider, withdrawnId);
				const keptModel = reader.find(provider, keptId);
				if (!withdrawnModel || !keptModel) throw new Error("Expected initial discovered models");
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.find(scopeProvider, scopeModelId)).toMatchObject({
					contextWindow: 32768,
					maxTokens: 4096,
				});
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				const restoredProvenance = explicit?.dynamicModelProvenance;
				if (!explicit || !restoredProvenance) throw new Error("Expected current cache provenance");
				const oldProvenance = configuredDiscoveryProvenance(
					authStorage.getProviderEvidenceGeneration(provider, apiKey),
					endpoint,
					"openai-completions",
					{ metadataParserPolicy: "advertised-metadata-v2" },
				);

				phase = "race";
				refresh = reader.refreshProvider(provider, "online");
				await discoveryStarted.promise;
				// A still-running base process rewrites its older snapshot without the
				// nullable withdrawal column while this discovery request is pending.
				writeModelCache(
					provider,
					Date.now(),
					[withdrawnModel, keptModel],
					true,
					explicit.staticFingerprint,
					cacheDbPath,
					[withdrawnId, keptId],
					oldProvenance,
				);
				// Right after the manager rejects that row, another process restores
				// current provenance with explicit withdrawal evidence.
				restoredSnapshot = {
					models: [keptModel],
					staticFingerprint: explicit.staticFingerprint,
					provenance: restoredProvenance,
				};
				pendingDiscovery = false;
				discoveryResponse.reject(new Error("network unavailable during pending discovery"));
				await refresh;

				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeUndefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === keptId)).toBe(false);
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === staticId)).toBe(
					true,
				);
				expect(reader.find(scopeProvider, scopeModelId)).toMatchObject({
					contextWindow: 32768,
					maxTokens: 4096,
				});
				expect(
					reader.getAvailable().some(model => model.provider === scopeProvider && model.id === scopeModelId),
				).toBe(true);
				const restoredRow = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(restoredRow?.dynamicModelProvenance).toBe(restoredProvenance);
				expect(restoredRow?.withheldModelIds).toEqual([withdrawnId]);
			} finally {
				configGenerationSpy.mockRestore();
				if (pendingDiscovery) {
					discoveryResponse.reject(new Error("pending discovery cleaned up"));
					await refresh?.catch(() => {});
				}
				await reader.dispose();
			}
		});

		test("applies verified winner snapshot models and withdrawals after a failed refresh cache CAS conflict", async () => {
			const staticId = "pinned-static-cas-winner";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "race" = "initial";
			const discoveryStarted = Promise.withResolvers<void>();
			const discoveryResponse = Promise.withResolvers<Response>();
			let pendingDiscovery = false;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "race") {
					pendingDiscovery = true;
					discoveryStarted.resolve();
					return discoveryResponse.promise;
				}
				return Response.json(modelList([withdrawnId, keptId], []));
			});
			const reader = createRegistry();
			let refresh: Promise<void> | undefined;
			let winnerSnapshot: { models: Model<Api>[]; staticFingerprint: string; provenance: string } | undefined;
			const originalConfigGeneration = authStorage.getProviderConfigurationGeneration.bind(authStorage);
			const configGenerationSpy = vi
				.spyOn(authStorage, "getProviderConfigurationGeneration")
				.mockImplementation((providerId, owner) => {
					if (winnerSnapshot !== undefined) {
						const snapshot = winnerSnapshot;
						winnerSnapshot = undefined;
						writeModelCache(
							provider,
							Date.now(),
							snapshot.models,
							true,
							snapshot.staticFingerprint,
							cacheDbPath,
							[keptId],
							snapshot.provenance,
							undefined,
							[withdrawnId],
						);
					}
					return originalConfigGeneration(providerId, owner);
				});
			try {
				await reader.refreshProvider(provider, "online");
				const keptModel = reader.find(provider, keptId);
				if (!keptModel) throw new Error("Expected initial kept model");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				const provenance = explicit?.dynamicModelProvenance;
				if (!explicit || !provenance) throw new Error("Expected current cache provenance");

				phase = "race";
				refresh = reader.refreshProvider(provider, "online");
				await discoveryStarted.promise;
				// A concurrent writer updates the row with the same provenance and an
				// explicit withdrawal between the manager's fallback reread and CAS.
				winnerSnapshot = {
					models: [keptModel],
					staticFingerprint: explicit.staticFingerprint,
					provenance,
				};
				pendingDiscovery = false;
				discoveryResponse.reject(new Error("network unavailable during pending discovery"));
				await refresh;

				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === withdrawnId)).toBe(
					false,
				);
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === keptId)).toBe(true);
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getAvailable().some(model => model.provider === provider && model.id === staticId)).toBe(
					true,
				);
				const winnerRow = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(winnerRow?.withheldModelIds).toEqual([withdrawnId]);
			} finally {
				configGenerationSpy.mockRestore();
				if (pendingDiscovery) {
					discoveryResponse.reject(new Error("pending discovery cleaned up"));
					await refresh?.catch(() => {});
				}
				await reader.dispose();
			}
		});

		test("clears warm dynamic models when optional-auth preflight fails after an old-version cache rewrite", async () => {
			const optionalProvider = "optional-auth-withdrawal-provider";
			const optionalBaseUrl = "https://optional-auth-withdrawal.example.com";
			const optionalEndpoint = `${optionalBaseUrl}/v1`;
			const optionalAccess = "optional-auth-withdrawal-access";
			const staticId = "optional-auth-static-model";
			writeRawModelsJson({
				[optionalProvider]: {
					baseUrl: optionalEndpoint,
					api: "openai-completions",
					auth: "none",
					openaiCompat: { baseUrl: optionalBaseUrl },
					models: [{ id: staticId, name: staticId, contextWindow: 32768, maxTokens: 4096 }],
				},
			});
			await authStorage.set(optionalProvider, [{ type: "api_key", key: optionalAccess, origin: optionalBaseUrl }]);
			const optionalCredential = await authStorage.peekApiKey(optionalProvider, { baseUrl: optionalEndpoint });
			if (!optionalCredential) throw new Error("Expected the optional-auth credential");
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${optionalEndpoint}/models`);
				requests++;
				return Response.json(modelList([withdrawnId, keptId], []));
			});
			let failPreflight = false;
			const peekApiKey = authStorage.peekApiKey.bind(authStorage);
			const peekApiKeySpy = vi.spyOn(authStorage, "peekApiKey").mockImplementation(async (...args) => {
				if (failPreflight) throw new Error("transient optional-auth preflight failure");
				return peekApiKey(...args);
			});
			const reader = createRegistry();
			try {
				await reader.refreshProvider(optionalProvider, "online");
				const withdrawnModel = reader.find(optionalProvider, withdrawnId);
				const keptModel = reader.find(optionalProvider, keptId);
				if (!withdrawnModel || !keptModel) throw new Error("Expected initial discovered models");
				expect(reader.find(optionalProvider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				const requestsBeforeFailure = requests;

				// A preflight failure with a current v3 cache row preserves the warm
				// dynamic models and the cached credential generation.
				failPreflight = true;
				await reader.refreshProvider(optionalProvider, "online");
				failPreflight = false;
				expect(requests).toBe(requestsBeforeFailure);
				expect(reader.find(optionalProvider, withdrawnId)).toBeDefined();
				expect(reader.find(optionalProvider, keptId)).toBeDefined();
				expect(await authStorage.getApiKey(optionalProvider, undefined, { baseUrl: optionalEndpoint })).toBe(
					optionalCredential,
				);
				const currentCache = readModelCache<Api>(optionalProvider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(currentCache?.withheldModelIds).toEqual([]);
				expect(currentCache?.dynamicModelIds).toEqual(expect.arrayContaining([withdrawnId, keptId]));

				// A still-running v2 process rewrites the shared row under the same
				// credential without withdrawal evidence.
				const oldProvenance = configuredDiscoveryProvenance(
					authStorage.getProviderEvidenceGeneration(optionalProvider, optionalCredential),
					optionalEndpoint,
					"openai-completions",
					{ metadataParserPolicy: "advertised-metadata-v2" },
				);
				writeModelCache(
					optionalProvider,
					Date.now(),
					[withdrawnModel, keptModel],
					true,
					currentCache?.staticFingerprint ?? "",
					cacheDbPath,
					[withdrawnId, keptId],
					oldProvenance,
				);
				const oldRow = readModelCache<Api>(optionalProvider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(oldRow?.dynamicModelProvenance).toBe(oldProvenance);
				expect(oldRow?.withheldModelIds).toBeUndefined();

				failPreflight = true;
				await reader.refreshProvider(optionalProvider, "online");
				failPreflight = false;
				expect(requests).toBe(requestsBeforeFailure);
				expect(reader.find(optionalProvider, withdrawnId)).toBeUndefined();
				expect(reader.find(optionalProvider, keptId)).toBeUndefined();
				expect(
					reader.getAvailable().some(model => model.provider === optionalProvider && model.id === withdrawnId),
				).toBe(false);
				expect(
					reader.getAvailable().some(model => model.provider === optionalProvider && model.id === keptId),
				).toBe(false);
				expect(reader.find(optionalProvider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(
					reader.getAvailable().some(model => model.provider === optionalProvider && model.id === staticId),
				).toBe(true);
				expect(await authStorage.getApiKey(optionalProvider, undefined, { baseUrl: optionalEndpoint })).toBe(
					optionalCredential,
				);
			} finally {
				peekApiKeySpy.mockRestore();
				await reader.dispose();
			}
		});

		test("keeps legacy cache rows without withdrawal evidence distinct from explicit empty lists", async () => {
			configureWithdrawalProvider();
			let phase: "initial" | "reuse" = "initial";
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId], []));
				throw new Error(`unexpected network request during cache reuse: ${String(input)}`);
			});
			const reader = createRegistry();
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				const explicit = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(explicit?.withheldModelIds).toEqual([]);

				const keptModel = reader.find(provider, keptId);
				if (!keptModel) throw new Error("Expected the admitted model to remain in the registry");
				const provenance = explicit?.dynamicModelProvenance;
				if (!explicit || !provenance) throw new Error("Expected the online refresh to write discovery provenance");
				writeModelCache(
					provider,
					Date.now(),
					[keptModel],
					true,
					explicit.staticFingerprint,
					cacheDbPath,
					[keptId],
					provenance,
				);
				const legacy = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
				expect(legacy?.withheldModelIds).toBeUndefined();

				phase = "reuse";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, keptId)).toBeDefined();

				writeModelCache(
					provider,
					Date.now(),
					[keptModel],
					true,
					explicit.staticFingerprint,
					cacheDbPath,
					[keptId],
					provenance,
					undefined,
					[],
				);
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.withheldModelIds).toEqual(
					[],
				);
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				await reader.refreshProvider(provider, "offline");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
			} finally {
				await reader.dispose();
			}
		});

		// P2 regression: a failed refresh demotes the cache row while retaining
		// its withdrawals. A warm registry reusing that row during the retry
		// interval must still retire the withdrawn model instead of offering it
		// until the next authoritative refresh.
		test("reuses retained withdrawals from a demoted cache row in a warm registry during the retry interval", async () => {
			configureWithdrawalProvider();
			const partialId = "partial-retry-interval-model";
			let phase: "initial" | "withdrawal" | "demote" | "reuse" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				requests++;
				if (phase === "demote") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "reuse") {
					throw new Error(`unexpected network request during non-authoritative cache reuse: ${String(input)}`);
				}
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId, partialId], []));
				return Response.json(modelList([keptId], [withdrawnId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, withdrawnId)).toBeUndefined();
				// The warm reader has not consumed another registry's withdrawal yet.
				expect(reader.find(provider, withdrawnId)).toBeDefined();

				phase = "demote";
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toMatchObject({
					authoritative: false,
					withheldModelIds: [withdrawnId],
				});

				const requestsBeforeReuse = requests;
				phase = "reuse";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(requests).toBe(requestsBeforeReuse);
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect(availableIds).toContain(keptId);
				expect(availableIds).toContain(partialId);
				expect(availableIds).not.toContain(withdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		// P2 regression: offline reuse of a demoted cache row must apply its
		// retained withdrawals while preserving pinned static and partial models.
		test("applies retained withdrawals from a demoted cache row to a warm offline registry", async () => {
			const staticId = "pinned-static-demoted-model";
			const partialId = "partial-demoted-model";
			configureWithdrawalProvider({ staticModels: [staticId] });
			let phase: "initial" | "withdrawal" | "demote" | "offline" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				requests++;
				if (phase === "demote") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "offline") {
					throw new Error(`unexpected network request during offline refresh: ${String(input)}`);
				}
				if (phase === "initial") return Response.json(modelList([withdrawnId, keptId, partialId], []));
				return Response.json(modelList([keptId], [withdrawnId, staticId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, withdrawnId)).toBeDefined();

				phase = "demote";
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toMatchObject({
					authoritative: false,
					withheldModelIds: [withdrawnId, staticId],
				});

				const requestsBeforeOffline = requests;
				phase = "offline";
				await reader.refreshProvider(provider, "offline");
				expect(requests).toBe(requestsBeforeOffline);
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, keptId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				expect(reader.find(provider, staticId)).toMatchObject({ contextWindow: 32768, maxTokens: 4096 });
				expect(reader.getProviderDiscoveryState(provider)).toMatchObject({ status: "cached", stale: true });
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect(availableIds).toContain(keptId);
				expect(availableIds).toContain(partialId);
				expect(availableIds).toContain(staticId);
				expect(availableIds).not.toContain(withdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});

		// P2 regression: an authoritative response whose rows are all excluded by
		// policy yields an empty verified catalog with explicit withdrawals. Even
		// after a failed refresh demotes that row and online-if-uncached reports the
		// provider as unavailable, reusing the withdrawals must retire only the
		// explicitly withdrawn ID (not models absent from the empty list), unlike an
		// unverified/auth failure.
		test("applies retained withdrawals from a verified empty demoted cache row during retry reuse", async () => {
			configureWithdrawalProvider();
			const partialId = "partial-empty-demoted-model";
			let phase: "initial" | "withdrawal" | "demote" | "reuse" = "initial";
			let requests = 0;
			using _hook = hookFetch(input => {
				expect(String(input)).toBe(`${endpoint}/models`);
				requests++;
				if (phase === "demote") throw new Error(`network unavailable: ${String(input)}`);
				if (phase === "reuse") {
					throw new Error(`unexpected network request during non-authoritative cache reuse: ${String(input)}`);
				}
				if (phase === "initial") return Response.json(modelList([withdrawnId, partialId], []));
				return Response.json(modelList([], [withdrawnId]));
			});
			const reader = createRegistry();
			let writer: ModelRegistry | undefined;
			try {
				await reader.refreshProvider(provider, "online");
				expect(reader.find(provider, withdrawnId)).toBeDefined();
				expect(reader.find(provider, partialId)).toBeDefined();

				phase = "withdrawal";
				writer = createRegistry();
				await writer.refreshProvider(provider, "online");
				expect(writer.find(provider, withdrawnId)).toBeUndefined();
				expect(writer.find(provider, partialId)).toBeUndefined();
				expect(writer.getProviderDiscoveryState(provider)).toMatchObject({
					status: "empty",
					stale: false,
					models: [],
				});
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toMatchObject({
					authoritative: true,
					dynamicModelIds: [],
					withheldModelIds: [withdrawnId],
				});
				expect(reader.find(provider, withdrawnId)).toBeDefined();

				phase = "demote";
				await writer.refreshProvider(provider, "online");
				expect(readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toMatchObject({
					authoritative: false,
					withheldModelIds: [withdrawnId],
				});

				const requestsBeforeReuse = requests;
				phase = "reuse";
				await reader.refreshProvider(provider, "online-if-uncached");
				expect(requests).toBe(requestsBeforeReuse);
				expect(reader.find(provider, withdrawnId)).toBeUndefined();
				expect(reader.find(provider, partialId)).toBeDefined();
				expect(reader.getProviderDiscoveryState(provider)).toMatchObject({ status: "unavailable", stale: true });
				const availableIds = reader
					.getAvailable()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect(availableIds).toContain(partialId);
				expect(availableIds).not.toContain(withdrawnId);
			} finally {
				await writer?.dispose();
				await reader.dispose();
			}
		});
	});
});

describe("ModelRegistry config reload", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let previousPresetRegistryDisabled: string | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		tempDir = path.resolve(
			import.meta.dir,
			"../../../.gjc/evidence/config-hot-reload",
			`registry-${Snowflake.next()}`,
		);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"reload-proxy": {
						baseUrl: "https://old.example.com/v1",
						apiKey: "old-models-key",
						api: "openai-responses",
						models: [{ id: "old-model" }],
					},
				},
			}),
		);
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		registry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
	});

	afterEach(async () => {
		await registry.dispose();
		authStorage.close();
		resetSettingsForTest();
		if (previousPresetRegistryDisabled === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test("stages the supplied snapshot without mutating live models or auth until commit", async () => {
		const snapshotText = JSON.stringify({
			providers: {
				"reload-proxy": {
					baseUrl: "https://new.example.com/v1",
					apiKey: "new-models-key",
					api: "openai-responses",
					models: [{ id: "new-model" }],
				},
			},
		});
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: snapshotText,
			identity: "snapshot-revision-2",
		});

		expect(registry.getModelsConfigPath()).toBe(modelsPath);
		expect(candidate.valid).toBe(true);
		expect(candidate.diagnostics.valid).toBe(true);
		expect(candidate.registry.find("reload-proxy", "new-model")).toBeDefined();
		expect(candidate.registry.getModelProfiles()).toBeInstanceOf(Map);
		expect(registry.find("reload-proxy", "old-model")).toBeDefined();
		expect(registry.find("reload-proxy", "new-model")).toBeUndefined();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("old-models-key");

		candidate.commit();
		expect(registry.find("reload-proxy", "old-model")).toBeUndefined();
		expect(registry.find("reload-proxy", "new-model")).toBeDefined();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("new-models-key");

		candidate.rollback();
		expect(registry.find("reload-proxy", "old-model")).toBeDefined();
		expect(registry.find("reload-proxy", "new-model")).toBeUndefined();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("old-models-key");
		candidate.rollback();
	});

	test("restores registry and quarantine state when reconciliation throws during commit", async () => {
		const snapshotText = JSON.stringify({
			providers: {
				"reload-proxy": {
					baseUrl: "https://new.example.com/v1",
					credential: "store",
					api: "openai-responses",
					models: [{ id: "new-model" }],
				},
			},
		});
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: snapshotText,
			identity: "snapshot-throwing-reconcile",
		});
		expect(candidate.valid).toBe(true);
		const beforeOriginBound = authStorage.getOriginBoundProviders();
		const beforeEndpointOwned = authStorage.getEndpointOwnedProviders();
		// A supported local SQLite list query behind startup reconciliation can throw.
		using _reconcile = vi.spyOn(authStorage, "reconcileAmbiguousLegacyCredentialOrigins").mockImplementation(() => {
			throw new Error("credential store read failed");
		});

		expect(() => candidate.commit()).toThrow("credential store read failed");
		candidate.rollback();

		expect(registry.find("reload-proxy", "old-model")).toBeDefined();
		expect(registry.find("reload-proxy", "new-model")).toBeUndefined();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("old-models-key");
		expect(authStorage.getOriginBoundProviders()).toEqual(beforeOriginBound);
		expect(authStorage.getEndpointOwnedProviders()).toEqual(beforeEndpointOwned);
	});

	test("quarantines originless stored keys for auth: none keyless openaiCompat providers", async () => {
		const compatModelsPath = path.join(tempDir, "models-none-compat.json");
		await Bun.write(
			compatModelsPath,
			JSON.stringify({
				providers: {
					"compat-none": {
						auth: "none",
						api: "openai-completions",
						baseUrl: "https://moved.example.com/v1",
						openaiCompat: { baseUrl: "https://moved.example.com/v1" },
						models: [{ id: "compat-model" }],
					},
				},
			}),
		);
		await authStorage.set("compat-none", { type: "api_key", key: "legacy-keyless-key" });
		const compatRegistry = new ModelRegistry(authStorage, compatModelsPath, undefined, { automaticRefresh: false });
		try {
			// The originless legacy row must be rejected before dispatch instead of being sent to
			// the moved compatibility endpoint; only an explicit rebind may make it usable again.
			expect(
				await compatRegistry.getApiKeyForProvider("compat-none", undefined, "https://moved.example.com/v1"),
			).toBeUndefined();
			expect(
				await authStorage.peekApiKey("compat-none", { baseUrl: "https://moved.example.com/v1" }),
			).toBeUndefined();
		} finally {
			await compatRegistry.dispose();
		}
	});

	test("keeps legacy originless credentials when a provider entry configures no endpoint", async () => {
		const providerId = "anthropic";
		const overrideModelsPath = path.join(tempDir, "models-overrides-only.json");
		const overrideConfig = {
			providers: {
				[providerId]: {
					api: "anthropic-messages",
					modelOverrides: { "claude-sonnet-4-5": { name: "Legacy sign-in" } },
				},
			},
		};
		await Bun.write(overrideModelsPath, JSON.stringify(overrideConfig));
		// A pre-origin sign-in has no origin binding. Without a configured endpoint it resolves
		// against the provider's built-in default, which a models.yml edit cannot move, so the
		// upgrade must not quarantine it.
		await authStorage.set(providerId, {
			type: "oauth",
			access: "legacy-originless-access",
			refresh: "legacy-originless-refresh",
			expires: Date.now() + 3_600_000,
		});
		const overrideRegistry = new ModelRegistry(authStorage, overrideModelsPath, undefined, {
			automaticRefresh: false,
		});
		try {
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(false);
			await expect(overrideRegistry.getApiKeyForProvider(providerId)).resolves.toBe("legacy-originless-access");
			await expect(authStorage.peekApiKey(providerId, { baseUrl: "https://api.anthropic.com" })).resolves.toBe(
				"legacy-originless-access",
			);

			// Configuring an endpoint makes the same row ambiguous again: it fails closed until rebound.
			Object.assign(overrideConfig.providers[providerId], { baseUrl: "https://api.anthropic.com" });
			await Bun.write(overrideModelsPath, JSON.stringify(overrideConfig));
			await overrideRegistry.refreshStatic({ force: true });
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			await expect(overrideRegistry.getApiKeyForProvider(providerId)).resolves.toBeUndefined();
		} finally {
			await overrideRegistry.dispose();
		}
	});

	test("keeps legacy quarantine after a configured baseUrl is removed and across restart", async () => {
		const providerId = "anthropic";
		const removalModelsPath = path.join(tempDir, "models-endpoint-removal.json");
		const config = {
			providers: {
				[providerId]: {
					baseUrl: "https://api.anthropic.com",
					api: "anthropic-messages",
					modelOverrides: { "claude-sonnet-4-5": { name: "Legacy endpoint move" } },
				},
			} as Record<string, Record<string, unknown>>,
		};
		await Bun.write(removalModelsPath, JSON.stringify(config));
		await authStorage.set(providerId, { type: "api_key", key: "sk-originless-removed-endpoint" });
		const removalRegistry = new ModelRegistry(authStorage, removalModelsPath, undefined, {
			automaticRefresh: false,
		});
		try {
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			expect(await removalRegistry.getApiKeyForProvider(providerId)).toBeUndefined();

			// Remove only baseUrl while retaining the provider entry: it falls back to the built-in endpoint.
			delete config.providers[providerId]!.baseUrl;
			await Bun.write(removalModelsPath, JSON.stringify(config));
			await removalRegistry.refreshStatic({ force: true });
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			expect(await removalRegistry.getApiKeyForProvider(providerId)).toBeUndefined();
			expect(await authStorage.peekApiKey(providerId, { baseUrl: "https://api.anthropic.com" })).toBeUndefined();

			// A fresh auth instance simulates restart with the endpoint already removed.
			const restartedAuth = await AuthStorage.create(path.join(tempDir, "auth.db"));
			const restartedRegistry = new ModelRegistry(restartedAuth, removalModelsPath, undefined, {
				automaticRefresh: false,
			});
			try {
				expect(restartedAuth.getOriginBoundProviders().has(providerId)).toBe(true);
				expect(await restartedRegistry.getApiKeyForProvider(providerId)).toBeUndefined();
				await restartedAuth.set(providerId, {
					type: "api_key",
					key: "sk-rebound-after-removal",
					origin: "https://api.anthropic.com",
				});
				expect(restartedAuth.getOriginBoundProviders().has(providerId)).toBe(false);
				await expect(restartedRegistry.getApiKeyForProvider(providerId)).resolves.toBe("sk-rebound-after-removal");
			} finally {
				await restartedRegistry.dispose();
				restartedAuth.close();
			}
		} finally {
			await removalRegistry.dispose();
		}
	});

	test("quarantines an originless legacy row when a pre-pinned startup suppresses a literal key at a moved endpoint", async () => {
		const providerId = "pinned-literal-move";
		const movedUrl = "https://moved-pinned.example/v1";
		const pinnedModelsPath = path.join(tempDir, "models-pinned-literal.json");
		await Bun.write(
			pinnedModelsPath,
			JSON.stringify({
				providers: {
					[providerId]: {
						baseUrl: movedUrl,
						apiKey: "literal-config-key",
						api: "openai-responses",
						models: [{ id: "pinned-model" }],
					},
				},
			}),
		);
		await authStorage.set(providerId, { type: "api_key", key: "sk-originless-legacy-pin" });
		const legacy = authStorage.exportSnapshot().credentials.find(row => row.provider === providerId);
		if (!legacy) throw new Error("Expected legacy stored credential row");
		// Pin before registry construction: the active hard pin suppresses the configured literal
		// key, so stored rows become the effective credential source and must be quarantined.
		authStorage.setRuntimeCredentialSelector(providerId, { kind: "id", value: String(legacy.id) });
		const pinnedRegistry = new ModelRegistry(authStorage, pinnedModelsPath, undefined, { automaticRefresh: false });
		try {
			expect(authStorage.hasAnyCredentialPin(providerId)).toBe(true);
			expect(authStorage.getEndpointOwnedProviders().has(providerId)).toBe(true);
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			expect(await pinnedRegistry.getApiKeyForProvider(providerId)).toBeUndefined();
			expect(await authStorage.peekApiKey(providerId, { baseUrl: movedUrl })).toBeUndefined();
		} finally {
			await pinnedRegistry.dispose();
		}
	});

	test("quarantines an originless legacy row when a non-staged reload runs under an active pin", async () => {
		const providerId = "pinned-reload-move";
		const oldUrl = "https://before-pinned-reload.example/v1";
		const movedUrl = "https://after-pinned-reload.example/v1";
		const reloadModelsPath = path.join(tempDir, "models-pinned-reload.json");
		const config = {
			providers: {
				[providerId]: {
					baseUrl: oldUrl,
					apiKeyEnv: "PINNED_RELOAD_MOVE_KEY",
					api: "openai-responses",
					models: [{ id: "pinned-model" }],
				},
			},
		};
		await Bun.write(reloadModelsPath, JSON.stringify(config));
		await authStorage.set(providerId, { type: "api_key", key: "sk-originless-reload-pin" });
		const legacy = authStorage.exportSnapshot().credentials.find(row => row.provider === providerId);
		if (!legacy) throw new Error("Expected legacy stored credential row");
		// Pin before registry construction: the stored originless row is quarantined at startup.
		authStorage.setRuntimeCredentialSelector(providerId, { kind: "id", value: String(legacy.id) });
		const reloadRegistry = new ModelRegistry(authStorage, reloadModelsPath, undefined, { automaticRefresh: false });
		try {
			expect(authStorage.hasAnyCredentialPin(providerId)).toBe(true);
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			expect(await reloadRegistry.getApiKeyForProvider(providerId)).toBeUndefined();
			// A normal refresh that moves the endpoint and adds a literal config key must not drop
			// the quarantine: the active pin suppresses that literal key, so the stored originless
			// row would otherwise be dispatched to the changed endpoint.
			config.providers[providerId].baseUrl = movedUrl;
			Object.assign(config.providers[providerId], { apiKey: "literal-config-key" });
			await Bun.write(reloadModelsPath, JSON.stringify(config));
			await reloadRegistry.refreshStatic({ force: true });
			expect(authStorage.hasAnyCredentialPin(providerId)).toBe(true);
			expect(authStorage.getEndpointOwnedProviders().has(providerId)).toBe(true);
			expect(authStorage.getOriginBoundProviders().has(providerId)).toBe(true);
			expect(await reloadRegistry.getApiKeyForProvider(providerId)).toBeUndefined();
			expect(await authStorage.peekApiKey(providerId, { baseUrl: movedUrl })).toBeUndefined();
		} finally {
			await reloadRegistry.dispose();
		}
	});

	test("rebases provider discovery that drains ahead of a staged reload publication", async () => {
		const initialConfig = {
			providers: {
				"reload-proxy": {
					baseUrl: "https://old.example.com/v1",
					apiKey: "old-models-key",
					api: "openai-responses",
					models: [{ id: "old-model", name: "Before" }],
				},
				"reload-race": {
					baseUrl: "https://race.example.com/v1",
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
				},
			},
		};
		await Bun.write(modelsPath, JSON.stringify(initialConfig));
		await registry.refreshStatic();
		authStorage.setRuntimeApiKey("reload-race", "race-key");

		const nextConfig = structuredClone(initialConfig);
		nextConfig.providers["reload-proxy"].models[0]!.name = "After";
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: JSON.stringify(nextConfig),
			identity: "unrelated-provider-edit",
		});
		const response = Promise.withResolvers<Response>();
		const requestStarted = Promise.withResolvers<void>();
		using _hook = hookFetch(input => {
			requestStarted.resolve();
			expect(String(input)).toBe("https://race.example.com/v1/models");
			return response.promise;
		});
		const refresh = registry.refreshProvider("reload-race", "online");
		await requestStarted.promise;
		const publicationFence = registry.acquirePublicationFence();
		let releaseFence: (() => void) | undefined;
		try {
			await Bun.sleep(0);
			response.resolve(
				new Response(JSON.stringify({ data: [{ id: "refreshed-model" }] }), {
					headers: { "Content-Type": "application/json" },
				}),
			);
			releaseFence = await publicationFence;
			await refresh;
			candidate.commit();
			candidate.finalize();
			expect(registry.find("reload-race", "refreshed-model")).toBeDefined();
			expect(registry.find("reload-race", "old-model")).toBeUndefined();
			expect(registry.find("reload-proxy", "old-model")?.name).toBe("After");
		} finally {
			response.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
			releaseFence?.();
			candidate.rollback();
		}
	});

	test("preserves authoritative discovery for an unchanged literal-key provider across reload", async () => {
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			const providerId = "literal-discovery";
			const discoveredId = "authoritatively-discovered-model";
			const initialConfig = JSON.parse(await Bun.file(modelsPath).text()) as {
				providers: Record<string, unknown>;
			};
			initialConfig.providers[providerId] = {
				baseUrl: "https://literal-discovery.example/v1",
				api: "openai-responses",
				apiKey: "literal-openai-key",
				discovery: { type: "openai-models-list" },
			};
			await Bun.write(modelsPath, JSON.stringify(initialConfig));
			await registry.refreshStatic();
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://literal-discovery.example/v1/models");
				return new Response(JSON.stringify({ data: [{ id: discoveredId }] }), {
					headers: { "Content-Type": "application/json" },
				});
			});
			await registry.refreshProvider(providerId, "online");
			expect(registry.getAll().some(model => model.provider === providerId && model.id === discoveredId)).toBe(true);
			expect(registry.getActiveProviders().some(provider => provider.provider === providerId)).toBe(true);

			const nextConfig = structuredClone(initialConfig);
			const reloadProxy = nextConfig.providers["reload-proxy"] as {
				models: Array<{ id: string; name?: string }>;
			};
			reloadProxy.models[0]!.name = "Unrelated edit";
			candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: JSON.stringify(nextConfig),
				identity: "literal-key-unrelated-edit",
			});
			expect(candidate.valid).toBe(true);
			candidate.commit();
			candidate.finalize();
			expect(registry.getAll().some(model => model.provider === providerId && model.id === discoveredId)).toBe(true);
			expect(registry.getActiveProviders().some(provider => provider.provider === providerId)).toBe(true);
		} finally {
			candidate?.rollback();
		}
	});

	test("keeps live-discovered rows across a display-name-only staged reload", async () => {
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			const providerId = "display-name-live";
			const discoveredId = "live-only-model";
			const initialConfig = JSON.parse(await Bun.file(modelsPath).text()) as {
				providers: Record<string, unknown>;
			};
			initialConfig.providers[providerId] = {
				displayName: "Before",
				baseUrl: "https://display-name-live.example/v1",
				api: "openai-responses",
				discovery: { type: "openai-models-list" },
				headers: { "X-API-KEY": "sensitive-discovery-header" },
			};
			await Bun.write(modelsPath, JSON.stringify(initialConfig));
			authStorage.setRuntimeApiKey(providerId, "live-discovery-key");
			await registry.refreshStatic();
			using _hook = hookFetch(input => {
				expect(String(input)).toBe("https://display-name-live.example/v1/models");
				return new Response(JSON.stringify({ data: [{ id: discoveredId }] }), {
					headers: { "Content-Type": "application/json" },
				});
			});
			await registry.refreshProvider(providerId, "online");
			expect(registry.find(providerId, discoveredId)).toBeDefined();

			const nextConfig = structuredClone(initialConfig);
			(nextConfig.providers[providerId] as { displayName: string }).displayName = "After";
			candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: JSON.stringify(nextConfig),
				identity: "display-name-only-edit",
			});
			expect(candidate.valid).toBe(true);
			expect(candidate.registry.find(providerId, discoveredId)).toBeDefined();
			candidate.commit();
			candidate.finalize();
			expect(registry.find(providerId, discoveredId)).toBeDefined();
			expect(registry.getProviderDisplayName(providerId)).toBe("After");
		} finally {
			candidate?.rollback();
		}
	});

	test("keeps live-discovered rows across a display-name-only refreshStatic", async () => {
		const providerId = "display-name-live-refresh";
		const discoveredId = "live-only-refresh-model";
		const initialConfig = JSON.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, unknown>;
		};
		initialConfig.providers[providerId] = {
			displayName: "Before",
			baseUrl: "https://display-name-live-refresh.example/v1",
			api: "openai-responses",
			discovery: { type: "openai-models-list" },
			// Sensitive headers have no persisted discovery provenance, so no cache can restore the row.
			headers: { "X-API-KEY": "sensitive-discovery-header" },
		};
		await Bun.write(modelsPath, JSON.stringify(initialConfig));
		authStorage.setRuntimeApiKey(providerId, "live-discovery-key");
		await registry.refreshStatic({ force: true });
		using _hook = hookFetch(input => {
			expect(String(input)).toBe("https://display-name-live-refresh.example/v1/models");
			return new Response(JSON.stringify({ data: [{ id: discoveredId }] }), {
				headers: { "Content-Type": "application/json" },
			});
		});
		await registry.refreshProvider(providerId, "online");
		expect(registry.find(providerId, discoveredId)).toBeDefined();
		expect(registry.getProviderDiscoveryState(providerId)?.status).toBe("ok");

		const nextConfig = structuredClone(initialConfig);
		(nextConfig.providers[providerId] as { displayName: string }).displayName = "After";
		await Bun.write(modelsPath, JSON.stringify(nextConfig));
		await registry.refreshStatic({ force: true, preserveLiveDiscovery: true });
		expect(registry.find(providerId, discoveredId)).toBeDefined();
		expect(registry.getProviderDiscoveryState(providerId)?.status).toBe("ok");
		expect(registry.getProviderDisplayName(providerId)).toBe("After");
	});

	test("rejects a configured display name containing C1 controls instead of surfacing it", async () => {
		const config = {
			providers: {
				"c1-display-name": {
					displayName: "Bad\u0080Name",
					baseUrl: "https://c1.example/v1",
					api: "openai-responses",
					models: [{ id: "m" }],
				},
			},
		};
		await Bun.write(modelsPath, JSON.stringify(config));
		await registry.refreshStatic({ force: true });
		expect(registry.getProviderDisplayName("c1-display-name")).toBeUndefined();
		expect(String(registry.getError()?.message)).toContain("displayName");
	});

	test("rejects a candidate literal key while a stored OAuth credential is pinned", async () => {
		const pinnedModelsPath = path.join(tempDir, "pinned-models.json");
		const apiKeyEnv = "GJC_TEST_PINNED_RELOAD_API_KEY";
		const previousApiKey = Bun.env[apiKeyEnv];
		delete Bun.env[apiKeyEnv];
		const pinnedSessionId = "pinned-reload-session";
		const initialConfig = {
			providers: {
				"pinned-provider": {
					baseUrl: "https://pinned.example/v1",
					api: "openai-responses",
					apiKeyEnv,
					models: [{ id: "pinned-model" }],
				},
			},
		};
		let pinnedRegistry: ModelRegistry | undefined;
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			await Bun.write(pinnedModelsPath, JSON.stringify(initialConfig));
			pinnedRegistry = new ModelRegistry(authStorage, pinnedModelsPath, undefined, { automaticRefresh: false });
			await authStorage.set("pinned-provider", [
				{
					type: "oauth",
					access: "pinned-oauth-access",
					refresh: "pinned-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "pinned@example.com",
				},
			]);
			authStorage.setSessionCredentialSelector(pinnedSessionId, "pinned-provider", {
				kind: "email",
				value: "pinned@example.com",
			});
			const nextConfig = {
				providers: {
					"pinned-provider": {
						...initialConfig.providers["pinned-provider"],
						apiKey: "candidate-literal-key",
					},
				},
			};
			candidate = await pinnedRegistry.stageModelsConfigReload({
				path: pinnedModelsPath,
				text: JSON.stringify(nextConfig),
				identity: "pinned-literal-key",
			});
			expect(candidate.valid).toBe(false);
			expect(candidate.diagnostics.errors.join(" ")).toContain("credential pin is active");
			candidate.rollback();
			expect(pinnedRegistry.find("pinned-provider", "pinned-model")).toBeDefined();
			expect(await authStorage.peekApiKey("pinned-provider", { sessionId: pinnedSessionId })).toBe(
				"pinned-oauth-access",
			);
			expect(authStorage.hasEffectiveCredentialSelector("pinned-provider", pinnedSessionId)).toBe(true);
		} finally {
			candidate?.rollback();
			authStorage.clearSessionCredentialSelector("pinned-provider", pinnedSessionId);
			await pinnedRegistry?.dispose();
			if (previousApiKey === undefined) delete Bun.env[apiKeyEnv];
			else Bun.env[apiKeyEnv] = previousApiKey;
		}
	});

	test("allows an unrelated staged reload with an inherited runtime key and active session pin", async () => {
		const provider = "runtime-pinned-reload";
		const sessionId = "runtime-pinned-reload-session";
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "runtime-pinned-oauth-access",
					refresh: "runtime-pinned-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "runtime-pinned@example.com",
				},
			]);
			registry.registerProvider(provider, {
				baseUrl: "https://runtime-pinned.example/v1",
				api: "openai-responses",
				apiKey: "inherited-runtime-key",
			});
			expect(authStorage.hasConfigApiKey(provider, registry.getAuthStorageOwner())).toBe(true);
			authStorage.clearConfigApiKeys(registry.getAuthStorageOwner());
			expect(authStorage.hasConfigApiKey(provider, registry.getAuthStorageOwner())).toBe(false);
			authStorage.setSessionCredentialSelector(sessionId, provider, {
				kind: "email",
				value: "runtime-pinned@example.com",
			});

			candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: JSON.stringify({
					providers: {
						"reload-proxy": {
							baseUrl: "https://old.example.com/v1",
							apiKey: "old-models-key",
							api: "openai-responses",
							models: [{ id: "old-model", name: "Updated unrelated model" }],
						},
					},
				}),
				identity: "unrelated-reload-with-inherited-runtime-key",
			});
			expect(candidate.valid).toBe(true);
			expect(candidate.diagnostics.errors).toEqual([]);
			candidate.commit();
			candidate.finalize();

			expect(registry.find("reload-proxy", "old-model")?.name).toBe("Updated unrelated model");
			expect(authStorage.hasConfigApiKey(provider, registry.getAuthStorageOwner())).toBe(false);
			expect(authStorage.hasEffectiveCredentialSelector(provider, sessionId)).toBe(true);
			await expect(authStorage.peekApiKey(provider, { sessionId })).resolves.toBe("runtime-pinned-oauth-access");

			candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: JSON.stringify({
					providers: {
						"reload-proxy": {
							baseUrl: "https://old.example.com/v1",
							apiKey: "old-models-key",
							api: "openai-responses",
							models: [{ id: "old-model" }],
						},
						[provider]: {
							baseUrl: "https://runtime-pinned.example/v1",
							api: "openai-responses",
							apiKey: "new-conflicting-config-key",
							models: [{ id: "config-model" }],
						},
					},
				}),
				identity: "new-config-key-over-inherited-runtime-key",
			});
			expect(candidate.valid).toBe(false);
			expect(candidate.diagnostics.errors.join(" ")).toContain("credential pin is active");
			candidate.rollback();
			expect(registry.find(provider, "config-model")).toBeUndefined();
			expect(authStorage.hasConfigApiKey(provider, registry.getAuthStorageOwner())).toBe(false);
			await expect(authStorage.peekApiKey(provider, { sessionId })).resolves.toBe("runtime-pinned-oauth-access");

			candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: JSON.stringify({
					providers: {
						"reload-proxy": {
							baseUrl: "https://old.example.com/v1",
							apiKey: "old-models-key",
							api: "openai-responses",
							models: [{ id: "old-model", name: "Second unrelated edit" }],
						},
					},
				}),
				identity: "second-unrelated-reload-with-inherited-runtime-key",
			});
			expect(candidate.valid).toBe(true);
			candidate.rollback();
		} finally {
			candidate?.rollback();
			authStorage.clearSessionCredentialSelector(provider, sessionId);
		}
	});

	test("rejects a newly pinned config key at commit without publishing it", async () => {
		const pinnedModelsPath = path.join(tempDir, "commit-race-pinned-models.json");
		const provider = "commit-race-pinned-provider";
		const apiKeyEnv = `GJC_TEST_COMMIT_RACE_API_KEY_${Snowflake.next()}`;
		const previousApiKey = Bun.env[apiKeyEnv];
		delete Bun.env[apiKeyEnv];
		const sessionId = "commit-race-pinned-session";
		const initialConfig = {
			providers: {
				[provider]: {
					baseUrl: "https://commit-race.example/v1",
					api: "openai-responses",
					apiKeyEnv,
					models: [{ id: "old-model" }],
				},
			},
		};
		let pinnedRegistry: ModelRegistry | undefined;
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			await Bun.write(pinnedModelsPath, JSON.stringify(initialConfig));
			pinnedRegistry = new ModelRegistry(authStorage, pinnedModelsPath, undefined, { automaticRefresh: false });
			const candidateConfig = {
				providers: {
					[provider]: {
						...initialConfig.providers[provider],
						apiKey: "new-conflicting-config-key",
						models: [{ id: "candidate-model" }],
					},
				},
			};
			const stagedCandidate = await pinnedRegistry.stageModelsConfigReload({
				path: pinnedModelsPath,
				text: JSON.stringify(candidateConfig),
				identity: "key-before-commit-time-pin",
			});
			candidate = stagedCandidate;
			expect(stagedCandidate.valid).toBe(true);

			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "commit-race-pinned-oauth-access",
					refresh: "commit-race-pinned-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "commit-race-pinned@example.com",
				},
			]);
			authStorage.setSessionCredentialSelector(sessionId, provider, {
				kind: "email",
				value: "commit-race-pinned@example.com",
			});

			expect(() => stagedCandidate.commit()).toThrow(/credential pin is active or unavailable/);
			expect(pinnedRegistry.find(provider, "old-model")).toBeDefined();
			expect(pinnedRegistry.find(provider, "candidate-model")).toBeUndefined();
			expect(authStorage.hasConfigApiKey(provider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			await expect(authStorage.peekApiKey(provider, { sessionId })).resolves.toBe("commit-race-pinned-oauth-access");
		} finally {
			candidate?.rollback();
			authStorage.clearSessionCredentialSelector(provider, sessionId);
			await pinnedRegistry?.dispose();
			if (previousApiKey === undefined) delete Bun.env[apiKeyEnv];
			else Bun.env[apiKeyEnv] = previousApiKey;
		}
	});

	test("keeps a pinned session credential authoritative across offline static refresh", async () => {
		const pinnedModelsPath = path.join(tempDir, "pinned-offline-refresh-models.json");
		const pinnedSessionId = "pinned-offline-refresh-session";
		const authProvider = "anthropic";
		const apiKeyEnv = "GJC_TEST_PINNED_OFFLINE_REFRESH_API_KEY";
		const apiKeyEnvNames = [apiKeyEnv, "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY"];
		const previousApiKeys = new Map(apiKeyEnvNames.map(name => [name, Bun.env[name]] as const));
		for (const name of apiKeyEnvNames) delete Bun.env[name];
		const initialConfig = {
			providers: {
				[authProvider]: {
					baseUrl: "https://pinned.example/v1",
					api: "anthropic-messages",
					auth: "oauth",
					apiKeyEnv,
					models: [{ id: "pinned-model" }],
				},
			},
		};
		const conflictingConfig = {
			providers: {
				[authProvider]: {
					...initialConfig.providers[authProvider],
					apiKey: "conflicting-literal-key",
				},
			},
		};
		let pinnedRegistry: ModelRegistry | undefined;
		let capturedCandidate: ModelsConfigReloadCandidate | undefined;
		let rejectedCandidate: ModelsConfigReloadCandidate | undefined;
		try {
			const capturedText = JSON.stringify(initialConfig);
			await Bun.write(pinnedModelsPath, capturedText);
			pinnedRegistry = new ModelRegistry(authStorage, pinnedModelsPath, undefined, { automaticRefresh: false });
			await authStorage.set(authProvider, [
				{
					type: "oauth",
					access: "pinned-oauth-access",
					refresh: "pinned-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "pinned@example.com",
					origin: "https://pinned.example",
				},
			]);
			authStorage.setSessionCredentialSelector(pinnedSessionId, authProvider, {
				kind: "email",
				value: "pinned@example.com",
			});

			capturedCandidate = await pinnedRegistry.stageModelsConfigReload({
				path: pinnedModelsPath,
				text: capturedText,
				identity: "captured-valid-snapshot",
			});
			expect(capturedCandidate.diagnostics.errors.map(String)).toEqual([]);
			expect(capturedCandidate.valid).toBe(true);

			const conflictingText = JSON.stringify(conflictingConfig);
			await Bun.write(pinnedModelsPath, conflictingText);
			rejectedCandidate = await pinnedRegistry.stageModelsConfigReload({
				path: pinnedModelsPath,
				text: conflictingText,
				identity: "newer-conflicting-snapshot",
			});
			expect(rejectedCandidate.valid).toBe(false);
			expect(rejectedCandidate.diagnostics.errors.join(" ")).toContain("credential pin is active");
			rejectedCandidate.rollback();

			capturedCandidate.commit();
			capturedCandidate.finalize();
			expect(authStorage.hasEffectiveCredentialSelector(authProvider, pinnedSessionId)).toBe(true);
			await pinnedRegistry.refreshStatic();

			expect(authStorage.hasEffectiveCredentialSelector(authProvider, pinnedSessionId)).toBe(true);
			expect(authStorage.hasConfigApiKey(authProvider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey(authProvider, { sessionId: pinnedSessionId, baseUrl: "https://pinned.example/v1" }),
			).resolves.toBe("pinned-oauth-access");
			await pinnedRegistry.refresh("offline", pinnedSessionId);

			expect(authStorage.hasEffectiveCredentialSelector(authProvider, pinnedSessionId)).toBe(true);
			expect(authStorage.hasConfigApiKey(authProvider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey(authProvider, { sessionId: pinnedSessionId, baseUrl: "https://pinned.example/v1" }),
			).resolves.toBe("pinned-oauth-access");
			authStorage.clearSessionCredentialSelector(authProvider, pinnedSessionId);
			expect(await pinnedRegistry.getApiKeyForProvider(authProvider, pinnedSessionId)).not.toBe(
				"conflicting-literal-key",
			);
		} finally {
			rejectedCandidate?.rollback();
			capturedCandidate?.rollback();
			authStorage.clearSessionCredentialSelector(authProvider, pinnedSessionId);
			await pinnedRegistry?.dispose();
			for (const [name, value] of previousApiKeys) {
				if (value === undefined) delete Bun.env[name];
				else Bun.env[name] = value;
			}
		}
	});

	test("keeps unresolved apiKeyEnv candidates safe while a session pin is active", async () => {
		const modelsPathForTest = path.join(tempDir, "unresolved-pinned-api-key-env-models.json");
		const apiKeyEnv = `GJC_TEST_UNRESOLVED_PINNED_KEY_${Snowflake.next()}`;
		const previousApiKey = Bun.env[apiKeyEnv];
		delete Bun.env[apiKeyEnv];
		const provider = "anthropic";
		const sessionId = "unresolved-pinned-api-key-env-session";
		const initialConfig = {
			providers: {
				[provider]: {
					baseUrl: "https://unresolved-pin.example/v1",
					api: "anthropic-messages",
					auth: "oauth",
					models: [{ id: "unresolved-pin-model" }],
				},
			},
		};
		let pinnedRegistry: ModelRegistry | undefined;
		let candidate: ModelsConfigReloadCandidate | undefined;
		try {
			await Bun.write(modelsPathForTest, JSON.stringify(initialConfig));
			pinnedRegistry = new ModelRegistry(authStorage, modelsPathForTest, undefined, {
				automaticRefresh: false,
			});
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "unresolved-pin-oauth-access",
					refresh: "unresolved-pin-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "unresolved-pin@example.com",
					origin: "https://unresolved-pin.example",
				},
			]);
			authStorage.acquireCredentialScope(sessionId);
			authStorage.setSessionCredentialSelector(sessionId, provider, {
				kind: "email",
				value: "unresolved-pin@example.com",
			});

			candidate = await pinnedRegistry.stageModelsConfigReload({
				path: modelsPathForTest,
				text: JSON.stringify({
					providers: {
						[provider]: {
							...initialConfig.providers[provider],
							apiKeyEnv,
						},
					},
				}),
				identity: "unresolved-key-env-with-session-pin",
			});

			expect(candidate.valid).toBe(true);
			candidate.commit();
			candidate.finalize();
			await Bun.write(
				modelsPathForTest,
				JSON.stringify({
					providers: {
						[provider]: {
							...initialConfig.providers[provider],
							apiKeyEnv,
						},
					},
				}),
			);
			await pinnedRegistry.refreshStatic();
			expect(authStorage.hasConfigApiKey(provider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			Bun.env[apiKeyEnv] = "late-conflicting-config-key";
			const controller = new AbortController();
			controller.abort(new Error("stop after credential refresh check"));
			await expect(
				pinnedRegistry.getApiKeyForProvider(provider, sessionId, undefined, { signal: controller.signal }),
			).rejects.toThrow(/aborted/);
			expect(authStorage.hasConfigApiKey(provider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey(provider, {
					sessionId,
					owner: pinnedRegistry.getAuthStorageOwner(),
					baseUrl: "https://unresolved-pin.example/v1",
				}),
			).resolves.toBe("unresolved-pin-oauth-access");
			authStorage.releaseCredentialScope(sessionId);
			await expect(pinnedRegistry.getApiKeyForProvider(provider)).resolves.toBe("late-conflicting-config-key");
			expect(authStorage.hasConfigApiKey(provider, pinnedRegistry.getAuthStorageOwner())).toBe(true);
		} finally {
			candidate?.rollback();
			authStorage.releaseCredentialScope(sessionId);
			await pinnedRegistry?.dispose();
			if (previousApiKey === undefined) delete Bun.env[apiKeyEnv];
			else Bun.env[apiKeyEnv] = previousApiKey;
		}
	});

	test("does not rotate an unresolved apiKeyEnv over a later session pin", async () => {
		const modelsPathForTest = path.join(tempDir, "rotating-pinned-api-key-env-models.json");
		const apiKeyEnv = `GJC_TEST_ROTATING_PINNED_KEY_${Snowflake.next()}`;
		const previousApiKey = Bun.env[apiKeyEnv];
		delete Bun.env[apiKeyEnv];
		const provider = "anthropic";
		const sessionId = "rotating-pinned-api-key-env-session";
		const initialConfig = {
			providers: {
				[provider]: {
					baseUrl: "https://rotating-pin.example/v1",
					api: "anthropic-messages",
					auth: "oauth",
					apiKeyEnv,
					models: [{ id: "rotating-pin-model" }],
				},
			},
		};
		let pinnedRegistry: ModelRegistry | undefined;
		try {
			await Bun.write(modelsPathForTest, JSON.stringify(initialConfig));
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "rotating-pin-oauth-access",
					refresh: "rotating-pin-oauth-refresh",
					expires: Date.now() + 60 * 60_000,
					email: "rotating-pin@example.com",
					origin: "https://rotating-pin.example",
				},
			]);
			pinnedRegistry = new ModelRegistry(authStorage, modelsPathForTest, undefined, {
				automaticRefresh: false,
			});
			authStorage.acquireCredentialScope(sessionId);
			authStorage.setSessionCredentialSelector(sessionId, provider, {
				kind: "email",
				value: "rotating-pin@example.com",
			});
			expect(authStorage.hasEffectiveCredentialSelector(provider, sessionId)).toBe(true);
			await expect(
				authStorage.peekApiKey(provider, { sessionId, baseUrl: "https://rotating-pin.example/v1" }),
			).resolves.toBe("rotating-pin-oauth-access");
			Bun.env[apiKeyEnv] = "late-conflicting-config-key";
			const controller = new AbortController();
			controller.abort(new Error("stop after credential refresh check"));

			await expect(
				pinnedRegistry.getApiKeyForProvider(provider, sessionId, undefined, { signal: controller.signal }),
			).rejects.toThrow(/aborted/);
			expect(authStorage.hasConfigApiKey(provider, pinnedRegistry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey(provider, {
					sessionId,
					owner: pinnedRegistry.getAuthStorageOwner(),
					baseUrl: "https://rotating-pin.example/v1",
				}),
			).resolves.toBe("rotating-pin-oauth-access");
		} finally {
			authStorage.releaseCredentialScope(sessionId);
			await pinnedRegistry?.dispose();
			if (previousApiKey === undefined) delete Bun.env[apiKeyEnv];
			else Bun.env[apiKeyEnv] = previousApiKey;
		}
	});

	test("does not install config keys over an unavailable session pin", async () => {
		const unavailableModelsPath = path.join(tempDir, "unavailable-pinned-refresh-models.json");
		const provider = "anthropic";
		const sessionId = "unavailable-pinned-refresh-session";
		const initialConfig = {
			providers: {
				[provider]: {
					baseUrl: "https://unavailable-pin.example/v1",
					api: "anthropic-messages",
					auth: "oauth",
					models: [{ id: "unavailable-pin-model" }],
				},
			},
		};
		let unavailableRegistry: ModelRegistry | undefined;
		try {
			await Bun.write(unavailableModelsPath, JSON.stringify(initialConfig));
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "unavailable-oauth-access",
					refresh: "unavailable-oauth-refresh",
					expires: Date.now() + 60_000,
					email: "unavailable@example.com",
				},
			]);
			authStorage.acquireCredentialScope(sessionId);
			authStorage.setSessionCredentialSelector(sessionId, provider, {
				kind: "email",
				value: "unavailable@example.com",
			});
			authStorage.markSessionCredentialUnavailable(sessionId, provider, {
				kind: "email",
				value: "unavailable@example.com",
			});

			unavailableRegistry = new ModelRegistry(authStorage, unavailableModelsPath, undefined, {
				automaticRefresh: false,
			});
			await Bun.write(
				unavailableModelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							...initialConfig.providers[provider],
							apiKey: "conflicting-config-key",
						},
					},
				}),
			);
			await unavailableRegistry.refreshStatic();

			expect(authStorage.hasConfigApiKey(provider, unavailableRegistry.getAuthStorageOwner())).toBe(false);
			await expect(
				authStorage.peekApiKey(provider, { sessionId, owner: unavailableRegistry.getAuthStorageOwner() }),
			).resolves.toBeUndefined();
			await expect(
				authStorage.getApiKey(provider, sessionId, { owner: unavailableRegistry.getAuthStorageOwner() }),
			).rejects.toThrow(/Selected credential.*unavailable/);
		} finally {
			authStorage.releaseCredentialScope(sessionId);
			await unavailableRegistry?.dispose();
		}
	});

	test("rejects malformed snapshots and deletion of an accepted file without changing auth", async () => {
		const malformed = await registry.stageModelsConfigReload({ path: modelsPath, text: "{", identity: "invalid" });
		expect(malformed.valid).toBe(false);
		expect(malformed.diagnostics.valid).toBe(false);
		malformed.rollback();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("old-models-key");

		const deletion = await registry.stageModelsConfigReload({ path: modelsPath, text: null, identity: "deleted" });
		expect(deletion.valid).toBe(false);
		deletion.rollback();
		expect(registry.find("reload-proxy", "old-model")).toBeDefined();
		expect(await authStorage.peekApiKey("reload-proxy")).toBe("old-models-key");
	});

	test("publication fences drain consumers, are writer-fair, and release idempotently", async () => {
		const firstConsumerRelease = await holdConsumer();
		const order: string[] = [];
		const publicationFence = registry.acquirePublicationFence().then(release => {
			order.push("writer");
			return release;
		});
		const waitingConsumer = holdConsumer().then(release => {
			order.push("consumer");
			return release;
		});
		firstConsumerRelease();
		firstConsumerRelease();

		const releaseFence = await publicationFence;
		expect(order).toEqual(["writer"]);
		releaseFence();
		releaseFence();
		const releaseConsumer = await waitingConsumer;
		expect(order).toEqual(["writer", "consumer"]);
		releaseConsumer();
	});

	test("aborted queued publication fences are removed without blocking later consumers", async () => {
		const releaseConsumer = await holdConsumer();
		const controller = new AbortController();
		const waitingFence = registry.acquirePublicationFence(controller.signal);
		controller.abort(new Error("cancel fence"));
		await expect(waitingFence).rejects.toThrow("cancel fence");
		releaseConsumer();
		const releaseNextConsumer = await holdConsumer();
		releaseNextConsumer();
	});

	async function holdConsumer(): Promise<() => void> {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const completion = registry.withConsumerLease(async () => {
			entered.resolve();
			await gate.promise;
		});
		await Promise.race([entered.promise, completion]);
		return () => gate.resolve();
	}

	test("rejects a stale candidate after a direct provider registration", async () => {
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: await Bun.file(modelsPath).text(),
			identity: "before-registration",
		});
		registry.registerProvider("runtime-provider", {
			baseUrl: "https://runtime.example/v1",
			api: "openai-responses",
			apiKey: "runtime-key",
			models: [
				{
					id: "runtime",
					name: "Runtime",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				},
			],
		});
		expect(() => candidate.commit()).toThrow("changed during configuration preflight");
		candidate.rollback();
		expect(registry.find("runtime-provider", "runtime")).toBeDefined();
		expect(await registry.getApiKeyForProvider("runtime-provider")).toBe("runtime-key");
	});

	test("rejects publication from a consumer callback instead of deadlocking", async () => {
		await registry.withConsumerLease(async () => {
			await expect(registry.acquirePublicationFence()).rejects.toThrow("holding a model consumer lease");
		});
	});

	test("staged credential resolution preserves explicit account selectors", async () => {
		const config = JSON.parse(await Bun.file(modelsPath).text());
		delete config.providers["reload-proxy"].apiKey;
		config.providers["reload-proxy"].auth = "apiKey";
		await authStorage.set("reload-proxy", [{ type: "api_key", key: "stored-key" }]);
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: JSON.stringify(config),
			identity: "scoped-auth",
		});
		await expect(
			candidate.registry.getApiKeyForProvider("reload-proxy", undefined, "https://old.example.com/v1", {
				credentialSelector: { kind: "email", value: "missing@example.com" },
			}),
		).rejects.toThrow("No credential found");
		expect(await candidate.registry.getApiKeyForProvider("reload-proxy")).toBe("stored-key");
		candidate.rollback();
	});

	test("causal child consumers finish before a queued writer without deadlocking their parent", async () => {
		const parentEntered = Promise.withResolvers<void>();
		const childMayStart = Promise.withResolvers<void>();
		const events: string[] = [];
		const parent = registry.withConsumerLease(async () => {
			parentEntered.resolve();
			await childMayStart.promise;
			await registry.withConsumerLease(() => events.push("child"));
			events.push("parent");
		});
		await parentEntered.promise;
		const writer = registry.acquirePublicationFence().then(release => {
			events.push("writer");
			release();
		});
		childMayStart.resolve();
		await Promise.all([parent, writer]);
		expect(events).toEqual(["child", "parent", "writer"]);
	});

	test("catalog refresh waits for publication and notifications wait for finalization", async () => {
		const release = await registry.acquirePublicationFence();
		let refreshed = false;
		const refresh = registry.refreshStatic().then(() => {
			refreshed = true;
		});
		await Bun.sleep(5);
		expect(refreshed).toBe(false);
		const text = await Bun.file(modelsPath).text();
		const next = JSON.parse(text);
		next.providers["reload-proxy"].apiKey = "rotated-key";
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: JSON.stringify(next),
			identity: "auth-change",
		});
		let notifications = 0;
		const stop = registry.onCatalogChanged(() => {
			notifications++;
		});
		expect(candidate.changed).toBe(true);
		candidate.commit();
		expect(notifications).toBe(0);
		expect(await registry.getApiKeyForProvider("reload-proxy")).toBe("rotated-key");
		candidate.finalize();
		expect(notifications).toBe(1);
		stop();
		release();
		await refresh;
		expect(refreshed).toBe(true);
	});

	test("removing the only configured key does not reuse accepted credentials during preflight", async () => {
		const config = JSON.parse(await Bun.file(modelsPath).text());
		delete config.providers["reload-proxy"].apiKey;
		config.providers["reload-proxy"].auth = "apiKey";
		const candidate = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: JSON.stringify(config),
			identity: "removed-key",
		});
		expect(await candidate.registry.getApiKeyForProvider("reload-proxy")).toBeUndefined();
		expect(await registry.getApiKeyForProvider("reload-proxy")).toBe("old-models-key");
		candidate.rollback();
		expect(await registry.getApiKeyForProvider("reload-proxy")).toBe("old-models-key");
	});
});

describe("isQuietLocalDiscoveryFailure", () => {
	const refused = Object.assign(new Error("unable to connect"), { code: "ECONNREFUSED" });

	test("accepts structured connection-refused evidence for loopback", () => {
		expect(isQuietLocalDiscoveryFailure("http://127.0.0.1:11434/v1", refused.message, refused)).toBe(true);
		expect(isQuietLocalDiscoveryFailure("http://[::1]:1234/v1", refused.message, { cause: refused })).toBe(true);
	});

	test("keeps DNS, routing, and generic message failures noisy", () => {
		expect(
			isQuietLocalDiscoveryFailure(
				"http://127.0.0.1:11434/v1",
				"unable to connect",
				Object.assign(new Error("unable to connect"), { code: "ENOTFOUND" }),
			),
		).toBe(false);
		expect(
			isQuietLocalDiscoveryFailure(
				"http://127.0.0.1:11434/v1",
				"connection refused",
				Object.assign(new Error("connection refused"), { code: "EHOSTUNREACH" }),
			),
		).toBe(false);
		expect(isQuietLocalDiscoveryFailure("http://127.0.0.1:11434/v1", "connection refused")).toBe(false);
	});

	test("keeps structured connection refusal for a remote host at warn", () => {
		expect(isQuietLocalDiscoveryFailure("https://ollama.example.com/v1", refused.message, refused)).toBe(false);
	});
});
