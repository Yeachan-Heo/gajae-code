import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AssistantMessageEventStream,
	bindCredentialToOrigin,
	clearCustomApis,
	Effort,
	getCustomApi,
} from "@gajae-code/ai";
import { getCredentialBaseUrl } from "@gajae-code/ai/cli";
import { getOAuthProviders, unregisterOAuthProviders } from "@gajae-code/ai/utils/oauth";
import type { OAuthCredentials } from "@gajae-code/ai/utils/oauth/types";
import { ModelRegistry, type ProviderConfigInput } from "@gajae-code/coding-agent/config/model-registry";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import * as utils from "@gajae-code/utils";
import { Snowflake } from "@gajae-code/utils";

describe("ModelRegistry runtime provider registration", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;

	const sourceIds = ["ext://atomic", "ext://runtime", "ext://oauth"];

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-runtime-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
	});

	afterEach(() => {
		clearCustomApis();
		for (const sourceId of sourceIds) {
			unregisterOAuthProviders(sourceId);
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	const baseModel: NonNullable<ProviderConfigInput["models"]>[number] = {
		id: "runtime-model",
		name: "Runtime Model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};

	const streamSimple: NonNullable<ProviderConfigInput["streamSimple"]> = () =>
		({}) as unknown as AssistantMessageEventStream;

	function getProviderModels(registry: ModelRegistry, providerName: string) {
		return registry.getAll().filter(model => model.provider === providerName);
	}

	function expectProviderHeader(
		registry: ModelRegistry,
		providerName: string,
		headerName: string,
		expectedValue: string | undefined,
	): void {
		for (const model of getProviderModels(registry, providerName)) {
			expect(model.headers?.[headerName]).toBe(expectedValue);
		}
	}

	async function expectProviderHeaderAcrossRefresh(
		registry: ModelRegistry,
		providerName: string,
		headerName: string,
		expectedValue: string | undefined,
	): Promise<void> {
		expectProviderHeader(registry, providerName, headerName, expectedValue);
		await registry.refresh("offline");
		expectProviderHeader(registry, providerName, headerName, expectedValue);
		await registry.refreshProvider(providerName, "offline");
		expectProviderHeader(registry, providerName, headerName, expectedValue);
	}

	async function expectModelTransportAcrossRefresh(
		registry: ModelRegistry,
		providerName: string,
		modelId: string,
		baseUrl: string,
		headerName: string,
		headerValue: string | undefined,
	): Promise<void> {
		const model = registry.find(providerName, modelId);
		expect(model).toBeDefined();
		expect(model?.baseUrl).toBe(baseUrl);
		expect(model?.headers?.[headerName]).toBe(headerValue);
		await registry.refresh("offline");
		expect(registry.find(providerName, modelId)?.baseUrl).toBe(baseUrl);
		expect(registry.find(providerName, modelId)?.headers?.[headerName]).toBe(headerValue);
		await registry.refreshProvider(providerName, "offline");
		expect(registry.find(providerName, modelId)?.baseUrl).toBe(baseUrl);
		expect(registry.find(providerName, modelId)?.headers?.[headerName]).toBe(headerValue);
	}

	test("stored provider keys follow the request origin, not just the provider ID", async () => {
		const baseUrl = "https://api.example.test/v1";
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					bound: { baseUrl, api: "openai-responses", credential: "store", models: [{ id: "example" }] },
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			const model = registry.find("bound", "example");
			if (!model) throw new Error("Missing configured model");
			expect(registry.getCredentialBaseUrl("bound")).toBe(baseUrl);
			await authStorage.set("bound", bindCredentialToOrigin({ type: "api_key", key: "bound-secret" }, baseUrl));
			expect(await registry.getApiKey(model)).toBe("bound-secret");
			expect(await registry.getApiKey({ ...model, baseUrl: "https://other.example.test/v1" })).toBeUndefined();
			expect(await registry.getApiKeyForProvider("bound", undefined, `${baseUrl}/models`)).toBe("bound-secret");
		} finally {
			registry.dispose();
		}
	});

	test.each([true, false])("OAuth routing requires the registered origin (matches: %s)", async matches => {
		const provider = "oauth-provider";
		const baseUrl = "https://api.example.test/v1";
		const token = { type: "oauth" as const, access: "fixture", refresh: "refresh", expires: Date.now() + 600_000 };
		await authStorage.set(provider, bindCredentialToOrigin(token, matches ? baseUrl : "https://other.example.test"));
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const seen: string[] = [];
		try {
			const config: ProviderConfigInput = {
				baseUrl,
				api: "openai-completions",
				models: [baseModel],
				oauth: {
					name: "Custom OAuth",
					login: async () => token,
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels(models, credentials) {
						seen.push(credentials.access);
						return models.map(model =>
							model.provider === provider ? { ...model, baseUrl: `${baseUrl}/tenant` } : model,
						);
					},
				},
			};
			registry.registerProvider(provider, config, "ext://oauth");
			expect(seen).toEqual(matches ? [token.access] : []);
			expect(registry.find(provider, baseModel.id)?.baseUrl).toBe(matches ? `${baseUrl}/tenant` : baseUrl);
		} finally {
			registry.dispose();
		}
	});

	test("credential transfer follows the model origin before dispatch and never switches a sticky parent", async () => {
		const provider = "oauth-provider";
		const baseUrl = "https://api.example.test/v1";
		const otherUrl = "https://other.example.test/v1";
		const token = { type: "oauth" as const, access: "fixture", refresh: "refresh", expires: Date.now() + 600_000 };
		const keyUrl = "https://key.example.test/v1";
		const rows = await authStorage.setWithReceipt(provider, [
			bindCredentialToOrigin({ type: "api_key", key: "fixture-key" }, keyUrl),
			bindCredentialToOrigin({ ...token, email: "first@example.test" }, baseUrl),
			bindCredentialToOrigin(
				{ ...token, access: "other", refresh: "other-refresh", email: "other@example.test" },
				otherUrl,
			),
		]);
		const first = rows.find(row => row.credential.origin === new URL(baseUrl).origin);
		const other = rows.find(row => row.credential.origin === new URL(otherUrl).origin);
		if (!first || !other) throw new Error("Missing origin-bound OAuth rows");
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			registry.registerProvider(
				provider,
				{
					baseUrl,
					api: "openai-completions",
					models: [baseModel],
					oauth: {
						name: "Custom OAuth",
						login: async () => token,
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
					},
				},
				"ext://oauth",
			);
			const model = registry.find(provider, baseModel.id);
			if (!model) throw new Error("Missing runtime model");
			const alternate = { ...model, baseUrl: otherUrl };
			const session = "parent-session";
			expect(registry.getCredentialBaseUrl(provider)).toBe(baseUrl);
			expect(registry.getTransferableCredentialRowId(alternate, session)).toBe(other.id);
			expect(registry.getTransferableCredentialRowId(model, session)).toBe(first.id);
			const missing = { ...model, baseUrl: "https://missing.example.test" };
			expect(registry.getTransferableCredentialRowId(missing, session)).toBeUndefined();
			expect(authStorage.getSessionCredentialRowId(provider, session)).toBeUndefined();

			authStorage.switchSessionCredential(provider, session, { kind: "id", value: String(first.id) });
			expect(registry.getTransferableCredentialRowId(alternate, session)).toBeUndefined();
			expect(authStorage.getSessionCredentialRowId(provider, session)).toBe(first.id);
			expect(registry.getTransferableCredentialRowId(model, session)).toBe(first.id);

			const dispatched = await registry.getApiKeyWithCredentialRowId(model, "after-request");
			expect(dispatched.credentialRowId).toBe(first.id);
			expect(registry.getTransferableCredentialRowId(model, "after-request")).toBe(first.id);
			expect(
				registry.getTransferableCredentialRowId({ ...model, baseUrl: keyUrl }, "after-request"),
			).toBeUndefined();

			const mixed = await authStorage.setWithReceipt(provider, [
				bindCredentialToOrigin({ type: "api_key", key: "fixture-key" }, keyUrl),
				first.credential,
				bindCredentialToOrigin(
					{ ...token, access: "peer", refresh: "peer-refresh", email: "peer@example.test" },
					baseUrl,
				),
			]);
			const selected = mixed.find(
				row => row.credential.type === "oauth" && row.credential.email === "first@example.test",
			);
			if (!selected) throw new Error("Missing selected account");
			authStorage.switchSessionCredential(provider, session, { kind: "id", value: String(selected.id) });
			expect(registry.getTransferableCredentialRowId(model, session)).toBe(selected.id);
			expect(registry.getTransferableCredentialRowId({ ...model, baseUrl: keyUrl }, session)).toBeUndefined();
		} finally {
			registry.dispose();
		}
	});

	test("a bound child registers an OAuth provider without inspecting an unbound credential", async () => {
		const provider = "oauth-provider";
		const baseUrl = "https://api.example.test/v1";
		const token = { type: "oauth" as const, access: "fixture", refresh: "refresh", expires: Date.now() + 600_000 };
		await authStorage.set("anthropic", token);
		const rowId = authStorage.getEffectivePersistedCredentialRowId("anthropic", "parent-session");
		expect(rowId).toBeDefined();
		// This storage now behaves like a hosted child: one inherited persisted row,
		// no authority over any other provider's credentials.
		authStorage.requirePersistedCredentials("anthropic", rowId);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const seen: string[] = [];
		try {
			registry.registerProvider(
				provider,
				{
					baseUrl,
					api: "openai-completions",
					models: [baseModel],
					oauth: {
						name: "Custom OAuth",
						login: async () => token,
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
						modifyModels(models, credentials) {
							seen.push(credentials.access);
							return models;
						},
					},
				},
				"ext://oauth",
			);
			// Registration asks whether this provider has an OAuth credential; a child
			// outside the bind answers "none" instead of aborting its own startup.
			expect(seen).toEqual([]);
			expect(getProviderModels(registry, provider)).toHaveLength(1);
			// Credential-bearing resolution still refuses the unbound provider.
			await expect(registry.getApiKeyForProvider(provider)).rejects.toThrow("persisted auth login");
		} finally {
			registry.dispose();
		}
	});

	test("OpenAI enrollment follows transport defaults and trusted overrides", () => {
		const { $pickCredentialEnv, readEndpointConfiguration } = utils;
		for (const override of [undefined, "https://proxy.example.test/v1"]) {
			const endpoint = override ?? "https://api.openai.com/v1";
			const pick = spyOn(utils, "$pickCredentialEnv").mockImplementation((...keys) =>
				keys.includes("OPENAI_BASE_URL") ? override : $pickCredentialEnv(...keys),
			);
			const read = spyOn(utils, "readEndpointConfiguration").mockImplementation((configuration, key) =>
				key === "OPENAI_BASE_URL" ? override : readEndpointConfiguration(configuration, key),
			);
			try {
				const registry = new ModelRegistry(authStorage, modelsJsonPath);
				try {
					expect(registry.getCredentialBaseUrl("openai")).toBe(endpoint);
					const model = getProviderModels(registry, "openai")[0];
					if (!model) throw new Error("Missing OpenAI model");
					const original = model.baseUrl;
					try {
						model.baseUrl = "https://other.example.test";
						expect(registry.getCredentialBaseUrl("openai")).toBeUndefined();
					} finally {
						model.baseUrl = original;
					}
				} finally {
					registry.dispose();
				}
			} finally {
				read.mockRestore();
				pick.mockRestore();
			}
		}
	});

	test("account previews consider each model destination when enrollment has no single address", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			const model = getProviderModels(registry, "openai")[0];
			if (!model) throw new Error("Missing OpenAI model");
			const original = model.baseUrl;
			try {
				model.baseUrl = "https://other.example.test";
				await authStorage.set("openai", bindCredentialToOrigin({ type: "api_key", key: "test" }, model.baseUrl));
				expect(registry.getCredentialBaseUrl("openai")).toBeUndefined();
				expect(registry.getProspectiveCredentialRowIds("openai", "session").size).toBe(1);
				model.baseUrl = original;
				expect(registry.getProspectiveCredentialRowIds("openai", "session").size).toBe(0);
			} finally {
				model.baseUrl = original;
			}
		} finally {
			registry.dispose();
		}
	});

	test("Codex image defaults agree with the bundled login destination but not a different origin", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			expect(registry.getCredentialBaseUrl("openai-codex")).toBe("https://chatgpt.com/backend-api");
			const image = registry.find("openai-codex", "gpt-image-2");
			if (!image) throw new Error("Missing bundled image model");
			const original = image.baseUrl;
			try {
				image.baseUrl = "https://other.example.test";
				expect(registry.getCredentialBaseUrl("openai-codex")).toBeUndefined();
			} finally {
				image.baseUrl = original;
			}
		} finally {
			registry.dispose();
		}
	});

	test.each([
		["kagi", "https://kagi.com"],
		["parallel", "https://api.parallel.ai"],
		["tavily", "https://api.tavily.com"],
	])("%s binds search credentials without a bundled model", async (provider, origin) => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			expect(registry.getCredentialBaseUrl(provider)).toBe(origin);
			expect(registry.getCredentialBaseUrl("unknown-search")).toBeUndefined();
			await authStorage.set(provider, bindCredentialToOrigin({ type: "api_key", key: "search-test" }, origin));
			expect(await registry.getApiKeyForProvider(provider)).toBe("search-test");
			expect(await registry.getApiKeyForProvider(provider, undefined, "https://other.example.test")).toBeUndefined();
		} finally {
			registry.dispose();
		}
	});

	for (const [provider, variable, local] of [
		["lm-studio", "LM_STUDIO_BASE_URL", "http://127.0.0.1:1234/v1"],
		["ollama", "OLLAMA_BASE_URL", "http://127.0.0.1:11434"],
		["vllm", "VLLM_BASE_URL", "http://127.0.0.1:8000/v1"],
		["sglang", "SGLANG_BASE_URL", "http://127.0.0.1:30000/v1"],
	] as const) {
		test(`${provider} binds first sign-in to the discovery destination without a cached model`, async () => {
			const previous = Bun.env[variable];
			try {
				delete Bun.env[variable];
				for (const destination of [local, "https://discovery.example.test/v1"]) {
					if (destination !== local) Bun.env[variable] = destination;
					const registry = new ModelRegistry(authStorage, modelsJsonPath);
					try {
						expect(registry.getCredentialBaseUrl(provider)).toBe(destination);
						expect(getCredentialBaseUrl(provider)).toBe(destination);
						if (destination === local) {
							await authStorage.set(
								provider,
								bindCredentialToOrigin({ type: "api_key", key: "local-fixture" }, local),
							);
							expect(await registry.getApiKeyForProvider(provider)).toBe("local-fixture");
						} else {
							expect(await registry.getApiKeyForProvider(provider)).toBeUndefined();
						}
					} finally {
						registry.dispose();
					}
				}
			} finally {
				if (previous === undefined) delete Bun.env[variable];
				else Bun.env[variable] = previous;
			}
		});
	}

	test("Command Code sign-in and lookup agree before first model discovery", async () => {
		const provider = "commandcode-goat";
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			const baseUrl = registry.getCredentialBaseUrl(provider);
			expect(baseUrl).toBe("https://api.commandcode.ai/provider/v1");
			expect(getCredentialBaseUrl(provider)).toBe(baseUrl);
			if (!baseUrl) throw new Error("Missing Command Code login destination");
			await authStorage.set(provider, bindCredentialToOrigin({ type: "api_key", key: "fixture-key" }, baseUrl));
			expect(await registry.getApiKeyForProvider(provider)).toBe("fixture-key");
			expect(await registry.getApiKeyForProvider(provider, undefined, "https://other.example.test")).toBeUndefined();
		} finally {
			registry.dispose();
		}
	});

	test("Codex device login uses the storage provider destination without overriding explicit destinations", async () => {
		const baseUrl = "https://codex.example.test/v1";
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({ providers: { "openai-codex": { baseUrl, credential: "store" } } }),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		try {
			expect(registry.getCredentialBaseUrl("openai-codex-device")).toBe(baseUrl);
			await authStorage.set("openai-codex", bindCredentialToOrigin({ type: "api_key", key: "codex-key" }, baseUrl));
			expect(await registry.getApiKeyForProvider("openai-codex")).toBe("codex-key");
			expect(await registry.getApiKeyForProvider("openai-codex", undefined, "https://chatgpt.com")).toBeUndefined();
		} finally {
			registry.dispose();
		}
	});

	test("Codex discovery checks OAuth expiry and resolves keys against its backend, not the inference override", async () => {
		const backend = "https://chatgpt.com/backend-api";
		const baseUrl = "https://codex.example.test/v1";
		await Bun.write(modelsJsonPath, JSON.stringify({ providers: { "openai-codex": { baseUrl } } }));
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const refresh = spyOn(authStorage, "getApiKey").mockResolvedValue(undefined);
		const peek = spyOn(authStorage, "peekApiKey").mockResolvedValue(undefined);
		try {
			const token = { type: "oauth" as const, access: "access", refresh: "refresh", expires: Date.now() + 30_000 };
			await authStorage.set("openai-codex", bindCredentialToOrigin(token, baseUrl));
			await registry.refreshProvider("openai-codex", "online");
			expect(refresh).not.toHaveBeenCalled();
			expect(peek).toHaveBeenCalledWith("openai-codex", expect.objectContaining({ baseUrl: backend }));

			await authStorage.set("openai-codex", bindCredentialToOrigin(token, backend));
			await registry.refreshProvider("openai-codex", "online");
			expect(refresh).toHaveBeenCalledWith("openai-codex", undefined, expect.objectContaining({ baseUrl: backend }));
		} finally {
			peek.mockRestore();
			refresh.mockRestore();
			registry.dispose();
		}
	});

	test("loads custom provider API keys from typed apiKeyEnv without falling back to the env var name", async () => {
		const keyEnv = `GJC_TEST_PROVIDER_KEY_${Snowflake.next()}`;
		process.env[keyEnv] = "resolved-env-secret";
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					envProvider: {
						baseUrl: "https://api.example.test/v1",
						api: "openai-responses",
						apiKeyEnv: keyEnv,
						models: [{ id: "env-model" }],
					},
				},
			}),
		);
		try {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("envProvider", "env-model");
			expect(model).toBeDefined();
			expect(await registry.getApiKeyForProvider("envProvider")).toBe("resolved-env-secret");

			delete process.env[keyEnv];
			registry.dispose();
			authStorage.clearConfigApiKeys();
			const missingEnvRegistry = new ModelRegistry(authStorage, modelsJsonPath);
			expect(await missingEnvRegistry.getApiKeyForProvider("envProvider")).toBeUndefined();
		} finally {
			delete process.env[keyEnv];
		}
	});

	test("loads Bedrock models without apiKey because AWS credential chain supplies auth", async () => {
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"amazon-bedrock": {
						baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
						api: "bedrock-converse-stream",
						models: [{ id: "us.anthropic.claude-opus-4-6-v1" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("amazon-bedrock", "us.anthropic.claude-opus-4-6-v1");

		expect(registry.getError()).toBeUndefined();
		expect(model?.api).toBe("bedrock-converse-stream");
		expect(model?.baseUrl).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
	});

	test("exposes first-class Azure OpenAI catalog models", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const model = registry.find("azure-openai", "gpt-4.1");

		expect(model?.api).toBe("azure-openai-responses");
		expect(model?.provider).toBe("azure-openai");
	});
	test("validates provider config before mutating custom API state", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const beforeAnthropicCount = registry.getAll().filter(model => model.provider === "anthropic").length;

		const invalidConfig: ProviderConfigInput = {
			api: "custom-atomic-api",
			apiKey: "RUNTIME_KEY",
			streamSimple,
			models: [{ ...baseModel, id: "broken" }],
			// baseUrl intentionally missing to force validation failure
		};

		expect(() => registry.registerProvider("atomic-provider", invalidConfig, "ext://atomic")).toThrow(
			'Provider atomic-provider: "baseUrl" is required when defining custom models.',
		);
		expect(getCustomApi("custom-atomic-api")).toBeUndefined();

		const afterAnthropicCount = registry.getAll().filter(model => model.provider === "anthropic").length;
		expect(afterAnthropicCount).toBe(beforeAnthropicCount);
	});

	test("registerProvider applies headers-only overrides to existing provider models across refresh", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const providerName = "anthropic";
		const runtimeHeader = "X-Runtime-Provider-Header";

		expect(getProviderModels(registry, providerName).length).toBeGreaterThan(1);
		registry.registerProvider(providerName, { headers: { [runtimeHeader]: "runtime-header" } }, "ext://runtime");
		await expectProviderHeaderAcrossRefresh(registry, providerName, runtimeHeader, "runtime-header");

		registry.clearSourceRegistrations("ext://runtime");
		expectProviderHeader(registry, providerName, runtimeHeader, undefined);
	});

	test("registerProvider applies authHeader overrides to existing provider models across refresh", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const providerName = "anthropic";

		expect(getProviderModels(registry, providerName).length).toBeGreaterThan(1);
		registry.registerProvider(providerName, { apiKey: "RUNTIME_AUTH_KEY", authHeader: true }, "ext://runtime");
		await expectProviderHeaderAcrossRefresh(registry, providerName, "Authorization", "Bearer RUNTIME_AUTH_KEY");

		registry.clearSourceRegistrations("ext://runtime");
		expectProviderHeader(registry, providerName, "Authorization", undefined);
	});
	test("registerProvider applies provider-only responses affinity compat across refresh", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.registerProvider(
			"openai",
			{
				baseUrl: "https://openai-relay.example.com/v1",
				api: "openai-responses",
				compat: { supportsResponsesSessionAffinity: true },
			},
			"ext://runtime",
		);

		const readAffinity = () =>
			(registry.find("openai", "gpt-4o-mini")?.compat as { supportsResponsesSessionAffinity?: boolean } | undefined)
				?.supportsResponsesSessionAffinity;
		expect(readAffinity()).toBe(true);
		await registry.refresh("offline");
		expect(readAffinity()).toBe(true);
	});
	test("model-level false survives a later runtime provider compat override", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.registerProvider(
			"relay",
			{
				baseUrl: "https://relay.example.com/v1",
				api: "openai-responses",
				apiKey: "RUNTIME_KEY",
				models: [{ ...baseModel, compat: { supportsResponsesSessionAffinity: false } }],
			},
			"ext://runtime",
		);
		registry.registerProvider(
			"relay",
			{
				// Unknown provider IDs still require a genuinely custom base URL when
				// enabling affinity, even on a transport-only re-registration.
				baseUrl: "https://relay.example.com/v1",
				api: "openai-responses",
				compat: { supportsResponsesSessionAffinity: true },
			},
			"ext://runtime",
		);

		const readAffinity = () =>
			(registry.find("relay", "runtime-model")?.compat as { supportsResponsesSessionAffinity?: boolean } | undefined)
				?.supportsResponsesSessionAffinity;
		expect(readAffinity()).toBe(false);
		await registry.refresh("offline");
		expect(readAffinity()).toBe(false);
	});

	test("registerProvider preserves explicit thinking on runtime models", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "anthropic-messages",
			models: [
				{
					...baseModel,
					id: "runtime-thinking-model",
					reasoning: true,
					thinking: {
						mode: "anthropic-adaptive",
						minLevel: Effort.Minimal,
						maxLevel: Effort.High,
					},
				},
			],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		const model = registry.find("runtime-provider", "runtime-thinking-model");

		expect(model?.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		});
	});

	test("runtime thinking wins over custom thinking across catalog finalization", async () => {
		const customThinking = { mode: "anthropic-adaptive" as const, minLevel: Effort.Minimal, maxLevel: Effort.Medium };
		const runtimeThinking = { mode: "anthropic-adaptive" as const, minLevel: Effort.Low, maxLevel: Effort.High };
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"runtime-provider": {
						baseUrl: "https://custom.example.com/v1",
						api: "anthropic-messages",
						apiKey: "custom-key",
						models: [{ ...baseModel, reasoning: true, thinking: customThinking }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.find("runtime-provider", baseModel.id)?.thinking).toEqual(customThinking);
		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				api: "anthropic-messages",
				apiKey: "runtime-key",
				models: [{ ...baseModel, reasoning: true, thinking: runtimeThinking }],
			},
			"ext://runtime",
		);
		expect(registry.find("runtime-provider", baseModel.id)?.thinking).toEqual(runtimeThinking);
		await registry.refresh("offline");
		expect(registry.find("runtime-provider", baseModel.id)?.thinking).toEqual(runtimeThinking);
	});

	test("extension-registered models survive refresh('offline') cycle", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.find("runtime-provider", "runtime-model")).toBeDefined();

		await registry.refresh("offline");

		const model = registry.find("runtime-provider", "runtime-model");
		expect(model).toBeDefined();
		expect(model?.baseUrl).toBe("https://runtime.example.com/v1");
		expect(model?.api).toBe("openai-completions");
	});

	test("extension-registered models survive refresh('online') cycle", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "online-survivor" }],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.find("runtime-provider", "online-survivor")).toBeDefined();

		await registry.refresh("online");

		const model = registry.find("runtime-provider", "online-survivor");
		expect(model).toBeDefined();
		expect(model?.api).toBe("openai-completions");
	});

	test("headers-only runtime override preserves existing baseUrl across refresh", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const modelId = "runtime-headers-only-baseurl-survivor";
		const overrideBaseUrl = "https://runtime-baseurl.example.com/v1";
		const runtimeHeader = "X-Runtime-Headers-Only";

		registry.registerProvider(
			"runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [{ ...baseModel, id: modelId }],
			},
			"ext://runtime",
		);
		registry.registerProvider("runtime-provider", { baseUrl: overrideBaseUrl }, "ext://runtime");
		registry.registerProvider(
			"runtime-provider",
			{ headers: { [runtimeHeader]: "runtime-header" } },
			"ext://runtime",
		);

		await expectModelTransportAcrossRefresh(
			registry,
			"runtime-provider",
			modelId,
			overrideBaseUrl,
			runtimeHeader,
			"runtime-header",
		);
		registry.clearSourceRegistrations("ext://runtime");
		expect(registry.find("runtime-provider", modelId)).toBeUndefined();
	});

	test("runtime headers override modelOverrides headers across refresh cycles", async () => {
		const initialRegistry = new ModelRegistry(authStorage, modelsJsonPath);
		const targetModel = initialRegistry.getAll().find(model => model.provider === "anthropic");
		if (!targetModel) throw new Error("Expected bundled anthropic model");

		const modelId = targetModel.id;
		const sharedHeader = "X-Shared-Provider-Model-Header";
		const configHeaderValue = "config-header";
		const runtimeHeaderValue = "runtime-header";

		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					anthropic: { modelOverrides: { [modelId]: { headers: { [sharedHeader]: configHeaderValue } } } },
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.find("anthropic", modelId)?.headers?.[sharedHeader]).toBe(configHeaderValue);

		registry.registerProvider("anthropic", { headers: { [sharedHeader]: runtimeHeaderValue } }, "ext://runtime");
		await expectProviderHeaderAcrossRefresh(registry, "anthropic", sharedHeader, runtimeHeaderValue);

		registry.clearSourceRegistrations("ext://runtime");
		expect(registry.find("anthropic", modelId)?.headers?.[sharedHeader]).toBe(configHeaderValue);
	});

	test("extension-registered API keys survive refresh cycle for auth resolution", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		// Set up the env var that the apiKey config references
		process.env.TEST_RUNTIME_KEY = "test-value";

		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "TEST_RUNTIME_KEY",
			api: "openai-completions",
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(registry.authStorage.hasAuth("runtime-provider")).toBe(true);

		await registry.refresh("offline");

		// The fallback resolver should still find the API key after refresh
		expect(registry.authStorage.hasAuth("runtime-provider")).toBe(true);

		delete process.env.TEST_RUNTIME_KEY;
	});

	test("runtime literal credentials take precedence over colliding static apiKeyEnv credentials", async () => {
		const staticKeyEnv = `GJC_TEST_STATIC_COLLISION_KEY_${Snowflake.next()}`;
		process.env[staticKeyEnv] = "static-collision-key";
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"collision-provider": {
						baseUrl: "https://collision.example.com/v1",
						api: "openai-completions",
						apiKeyEnv: staticKeyEnv,
						authHeader: true,
						models: [{ ...baseModel, id: "collision-model" }],
					},
				},
			}),
		);

		try {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider(
				"collision-provider",
				{ apiKey: "runtime-literal-key", authHeader: true },
				"ext://runtime",
			);

			expect(await registry.getApiKeyForProvider("collision-provider")).toBe("runtime-literal-key");
			expect(registry.getAvailable().some(model => model.provider === "collision-provider")).toBe(true);
			expect(registry.find("collision-provider", "collision-model")?.headers?.Authorization).toBe(
				"Bearer runtime-literal-key",
			);

			registry.clearSourceRegistrations("ext://runtime");
			expect(await registry.getApiKeyForProvider("collision-provider")).toBe("static-collision-key");
			expect(registry.find("collision-provider", "collision-model")?.headers?.Authorization).toBe(
				"Bearer static-collision-key",
			);
		} finally {
			delete process.env[staticKeyEnv];
		}
	});

	test("runtime apiKeyEnv removal restores static credentials and generated headers", async () => {
		const staticKeyEnv = `GJC_TEST_STATIC_RESTORE_KEY_${Snowflake.next()}`;
		const runtimeKeyEnv = `GJC_TEST_RUNTIME_RESTORE_KEY_${Snowflake.next()}`;
		process.env[staticKeyEnv] = "static-restore-key";
		process.env[runtimeKeyEnv] = "runtime-restore-key";
		await Bun.write(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"restore-provider": {
						baseUrl: "https://restore.example.com/v1",
						api: "openai-completions",
						apiKeyEnv: staticKeyEnv,
						authHeader: true,
						models: [{ ...baseModel, id: "restore-model" }],
					},
				},
			}),
		);

		try {
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("restore-provider", { apiKey: runtimeKeyEnv, authHeader: true }, "ext://runtime");
			expect(await registry.getApiKeyForProvider("restore-provider")).toBe("runtime-restore-key");
			expect(registry.find("restore-provider", "restore-model")?.headers?.Authorization).toBe(
				"Bearer runtime-restore-key",
			);

			delete process.env[runtimeKeyEnv];
			expect(registry.getAvailable().some(model => model.provider === "restore-provider")).toBe(true);
			expect(await registry.getApiKeyForProvider("restore-provider")).toBe("static-restore-key");
			expect(registry.find("restore-provider", "restore-model")?.headers?.Authorization).toBe(
				"Bearer static-restore-key",
			);

			process.env[runtimeKeyEnv] = "runtime-restore-key-2";
			expect(await registry.getApiKeyForProvider("restore-provider")).toBe("runtime-restore-key-2");
			expect(registry.find("restore-provider", "restore-model")?.headers?.Authorization).toBe(
				"Bearer runtime-restore-key-2",
			);
		} finally {
			delete process.env[staticKeyEnv];
			delete process.env[runtimeKeyEnv];
		}
	});

	test("extension-registered custom API handler survives model refresh", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "custom-runtime-api",
			streamSimple,
			models: [baseModel],
		};

		registry.registerProvider("runtime-provider", config, "ext://runtime");
		expect(getCustomApi("custom-runtime-api")).toBeDefined();

		// Custom API registry is separate from model registry — verify it persists
		// Note: refresh clears+re-registers source registrations via sdk/session.ts,
		// but the custom API registry itself is not cleared by refresh()
		await registry.refresh("offline");

		expect(getCustomApi("custom-runtime-api")).toBeDefined();
	});

	test("re-registering a provider replaces overlays and keeps transport overrides stable", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const runtimeHeader = "X-ReRegister-Provider-Header";
		const overrideBaseUrl = "https://runtime-override.example.com/v1";
		const config1: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "model-v1", name: "Model V1" }],
		};
		const config2: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v2",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [{ ...baseModel, id: "model-v2", name: "Model V2" }],
		};

		registry.registerProvider("runtime-provider", config1, "ext://runtime");
		registry.registerProvider(
			"runtime-provider",
			{ baseUrl: overrideBaseUrl, headers: { [runtimeHeader]: "runtime-header" } },
			"ext://runtime",
		);
		registry.registerProvider("runtime-provider", config2, "ext://runtime");

		expect(registry.find("runtime-provider", "model-v1")).toBeUndefined();
		await expectModelTransportAcrossRefresh(
			registry,
			"runtime-provider",
			"model-v2",
			overrideBaseUrl,
			runtimeHeader,
			"runtime-header",
		);
	});

	test("provider source handoff does not retain previous source transport overrides", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const providerName = "shared-runtime-provider";
		const leakedHeader = "X-Old-Source-Header";
		const sourceBBaseUrl = "https://source-b.example.com/v1";

		registry.registerProvider(
			providerName,
			{
				baseUrl: "https://source-a.example.com/v1",
				apiKey: "KEY_A",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-a" }],
			},
			"ext://a",
		);
		registry.registerProvider(
			providerName,
			{ baseUrl: "https://override-a.example.com/v1", headers: { [leakedHeader]: "from-source-a" } },
			"ext://a",
		);
		registry.registerProvider(
			providerName,
			{
				baseUrl: sourceBBaseUrl,
				apiKey: "KEY_B",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-b" }],
			},
			"ext://b",
		);

		expect(registry.find(providerName, "model-a")).toBeUndefined();
		await expectModelTransportAcrossRefresh(
			registry,
			providerName,
			"model-b",
			sourceBBaseUrl,
			leakedHeader,
			undefined,
		);
	});

	test("transport-only source handoff clears previous source headers immediately", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const providerName = "anthropic";
		const sourceAHeader = "X-Source-A-Header";
		const sourceBHeader = "X-Source-B-Header";

		registry.registerProvider(providerName, { headers: { [sourceAHeader]: "from-source-a" } }, "ext://a");
		expectProviderHeader(registry, providerName, sourceAHeader, "from-source-a");

		registry.registerProvider(providerName, { headers: { [sourceBHeader]: "from-source-b" } }, "ext://b");
		await expectProviderHeaderAcrossRefresh(registry, providerName, sourceAHeader, undefined);
		expectProviderHeader(registry, providerName, sourceBHeader, "from-source-b");
	});

	test("multiple extension providers survive refresh independently", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		registry.registerProvider(
			"provider-a",
			{
				baseUrl: "https://a.example.com",
				apiKey: "KEY_A",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-a" }],
			},
			"ext://a",
		);
		registry.registerProvider(
			"provider-b",
			{
				baseUrl: "https://b.example.com",
				apiKey: "KEY_B",
				api: "openai-completions",
				models: [{ ...baseModel, id: "model-b" }],
			},
			"ext://b",
		);

		expect(registry.find("provider-a", "model-a")).toBeDefined();
		expect(registry.find("provider-b", "model-b")).toBeDefined();

		await registry.refresh("offline");

		expect(registry.find("provider-a", "model-a")).toBeDefined();
		expect(registry.find("provider-b", "model-b")).toBeDefined();
	});

	test("clearSourceRegistrations and syncExtensionSources remove source-scoped API and OAuth providers", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const oauthCredentials: OAuthCredentials = {
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		};

		const config: ProviderConfigInput = {
			api: "custom-oauth-api",
			streamSimple,
			oauth: {
				name: "Custom OAuth",
				login: async () => oauthCredentials,
				refreshToken: async credentials => credentials,
				getApiKey: credentials => credentials.access,
			},
		};

		registry.registerProvider("oauth-provider", config, "ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeDefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(true);

		registry.clearSourceRegistrations("ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeUndefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(false);

		registry.registerProvider("oauth-provider", config, "ext://oauth");
		expect(getCustomApi("custom-oauth-api")).toBeDefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(true);

		registry.syncExtensionSources([]);
		expect(getCustomApi("custom-oauth-api")).toBeUndefined();
		expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(false);
	});
});
