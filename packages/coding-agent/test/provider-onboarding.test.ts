import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Api,
	calculateCost,
	clampThinkingLevelForModel,
	closeModelCache,
	Effort,
	getSupportedEfforts,
	type Message,
	type Model,
	type ModelRefreshStrategy,
	readModelCache,
	writeModelCache,
} from "@gajae-code/ai";
import { streamAnthropic } from "@gajae-code/ai/providers/anthropic";
import { streamOpenAICompletions } from "@gajae-code/ai/providers/openai-completions";
import { streamOpenAIResponses } from "@gajae-code/ai/providers/openai-responses";
import { getAgentDbPath, getAgentDir, hookFetch, logger, Snowflake, setAgentDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { parseSetupArgs } from "../src/cli/setup-cli";
import {
	markProviderReloadPending,
	providerReloadMarker,
	providerReloadPending,
	retireProviderReloadMarker,
} from "../src/config/internal/provider-commit";
import { ModelDiscoveryManager, type ProviderDiscoveryCallbacks } from "../src/config/model-discovery-manager";
import { prepareModelProfileActivation } from "../src/config/model-profile-activation";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveModelFromString } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";
import type { ForkContextSeed } from "../src/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/session/auth-storage";
import {
	formatModelOnboardingGuidance,
	formatModelOnboardingInlineHint,
	formatNoCredentialOnboardingError,
	formatNoModelOnboardingError,
	formatNoModelsAvailableFallback,
} from "../src/setup/model-onboarding-guidance";
import {
	addApiCompatibleProvider,
	type DiscoveryCatalogRefresher,
	findProviderPreset,
	formatProviderPresetList,
	formatProviderSetupResult,
	parseModelList,
	parseProviderCompatibility,
	probeOpenAIModelsList,
	redactSecret,
	reloadAndRefreshDiscoveryCatalog,
	reloadAtCommit,
	validateModelApi,
	validateModelContextWindow,
	validateModelInput,
	validateModelMaxTokens,
	validateModelReasoningEfforts,
} from "../src/setup/provider-onboarding";
import { formatUnknownBuiltinSlashCommandDiagnostic } from "../src/slash-commands/builtin-registry";
import { trimForkContextSeedForModel } from "../src/task/executor";

let tempRoot: string | undefined;
const originalAgentDir = getAgentDir();

function cachedKunavoModel(id: string): Model<Api> {
	return {
		provider: "kunavo",
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://api.kunavo.com/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as Model<Api>;
}

async function tempModelsPath(): Promise<string> {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-provider-onboarding-"));
	// Literal `apiKey` values route through AuthStorage at getAgentDbPath(); without
	// this the tests write real credential rows into the developer's ~/.gjc/agent/agent.db.
	setAgentDir(path.join(tempRoot, "agent"));
	return path.join(tempRoot, "models.yml");
}

afterEach(async () => {
	setAgentDir(originalAgentDir);
	if (tempRoot) {
		closeModelCache(path.join(tempRoot, "models.db"));
		await fs.rm(tempRoot, { recursive: true, force: true });
		tempRoot = undefined;
	}
});

describe("provider onboarding recovery guidance", () => {
	it("offers manual models or discovery on every custom-provider recovery surface", () => {
		const command =
			"/provider add --compat <openai|anthropic> --provider <id> --base-url <url> --api-key-env <ENV> (--model <model> | --discover)";
		for (const guidance of [
			formatModelOnboardingGuidance(),
			formatModelOnboardingInlineHint(),
			formatNoModelOnboardingError(),
			formatNoCredentialOnboardingError("custom-provider"),
			formatNoModelsAvailableFallback(),
			formatUnknownBuiltinSlashCommandDiagnostic("provicer"),
		]) {
			expect(guidance).toContain(command);
		}
	});

	it("keeps the credential session through the targeted discovery refresh", async () => {
		const calls: Array<readonly [string, string, string | undefined]> = [];
		const registry: DiscoveryCatalogRefresher = {
			refresh: async (mode, credentialSessionId): Promise<void> => {
				calls.push(["refresh", mode, credentialSessionId]);
			},
			refreshProvider: async (providerId, strategy = "online", credentialSessionId): Promise<void> => {
				calls.push([providerId, strategy, credentialSessionId]);
			},
			getProviderDiscoveryState: (): { status: string } => ({ status: "ok" }),
		};

		expect(await reloadAndRefreshDiscoveryCatalog(registry, "gateway", "credential-session")).toBeNull();
		expect(calls).toEqual([
			["refresh", "offline", "credential-session"],
			["gateway", "online", "credential-session"],
		]);
	});

	it("warns when targeted refresh falls back to cached models", async () => {
		const registry: DiscoveryCatalogRefresher = {
			refresh: async () => undefined,
			refreshProvider: async () => undefined,
			getProviderDiscoveryState: (): { status: string; error?: string } => ({
				status: "cached",
				error: "HTTP 503",
			}),
		};

		expect(await reloadAndRefreshDiscoveryCatalog(registry, "gateway")).toContain("Live catalog unavailable");
	});
});

describe("provider onboarding commit reload barrier", () => {
	it("keeps the zero-argument hold barrier without fabricating generation evidence", async () => {
		const calls: Array<readonly [string, string | undefined]> = [];
		let completed = false;
		const registry: Pick<DiscoveryCatalogRefresher, "refresh"> = {
			refresh: async (mode, credentialSessionId, after, _signal, options) => {
				calls.push([mode, credentialSessionId]);
				expect(after).toBeInstanceOf(Promise);
				expect(options).toBeUndefined();
				await after;
				completed = true;
			},
		};
		const commit = reloadAtCommit(registry, "credential-session");
		commit.hold();

		expect(calls).toEqual([["offline", "credential-session"]]);
		expect(completed).toBe(false);

		let reloadCompleted = false;
		const reload = commit.reload().then(() => {
			reloadCompleted = true;
		});
		await Promise.resolve();
		expect(reloadCompleted).toBe(false);

		commit.release();
		await reload;
		expect(completed).toBe(true);
		expect(reloadCompleted).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it("never retires the current generation or another models config path marker", async () => {
		const modelsPath = await tempModelsPath();
		const root = path.dirname(modelsPath);
		const otherModelsPath = path.join(root, "other-models.yml");
		const otherStaged = path.join(root, "other-staged.yml");
		await Bun.write(otherStaged, "providers: {}\n");
		markProviderReloadPending(otherStaged).settled();
		const otherMarker = providerReloadMarker(otherStaged)!;
		fsSync.renameSync(otherStaged, otherModelsPath);

		const staged = path.join(root, "current-staged.yml");
		await Bun.write(staged, "providers: {}\n");
		markProviderReloadPending(staged).settled();
		const currentMarker = providerReloadMarker(staged)!;
		fsSync.renameSync(staged, modelsPath);

		expect(await retireProviderReloadMarker(modelsPath, currentMarker)).toBe(false);
		expect(await retireProviderReloadMarker(modelsPath, otherMarker)).toBe(false);
		expect(providerReloadPending(modelsPath)).toBe(true);
		expect(providerReloadPending(otherModelsPath)).toBe(true);
	});

	it("rejects an explicit invalid staged file instead of falling back to the barrier-only hold", async () => {
		const modelsPath = await tempModelsPath();
		const missingStaged = path.join(path.dirname(modelsPath), "missing-staged.yml");
		let refreshed = 0;
		const registry: Pick<DiscoveryCatalogRefresher, "refresh"> = {
			refresh: async () => {
				refreshed++;
			},
		};
		const commit = reloadAtCommit(registry);

		expect(() => commit.hold(missingStaged)).toThrow();
		expect(refreshed).toBe(0);
	});

	it("keeps the durable marker for staged-file holds until the queued publication commits", async () => {
		const modelsPath = await tempModelsPath();
		const staged = path.join(path.dirname(modelsPath), "models.yml.staged");
		await Bun.write(staged, "providers: {}\n");
		let publish: (() => void) | undefined;
		let sawMarker = false;
		const registry: Pick<DiscoveryCatalogRefresher, "refresh"> = {
			refresh: async (_mode, _credentialSessionId, after, _signal, options) => {
				sawMarker = providerReloadPending(staged);
				publish = options?.onCommitPublished;
				await after;
			},
		};
		const commit = reloadAtCommit(registry);
		commit.hold(staged);

		expect(sawMarker).toBe(true);
		expect(providerReloadPending(staged)).toBe(true);
		expect(publish).toBeTypeOf("function");

		publish?.();
		expect(providerReloadPending(staged)).toBe(false);

		commit.release();
		await commit.reload();
		expect(providerReloadPending(staged)).toBe(false);
	});
});

describe("provider onboarding setup core", () => {
	it("adds an OpenAI-compatible provider with redacted output", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "My-OAI",
			baseUrl: "https://api.example.com/v1",
			apiKeyEnv: "MY_OAI_KEY",
			models: ["gpt-example, gpt-second"],
			modelsPath,
		});

		expect(result.providerId).toBe("my-oai");
		expect(result.api).toBe("openai-responses");
		expect(result.modelIds).toEqual(["gpt-example", "gpt-second"]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).not.toContain("sk-secret-value");

		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { api: string; apiKey?: string; apiKeyEnv?: string; models: Array<{ id: string }> }>;
		};
		expect(parsed.providers["my-oai"]?.api).toBe("openai-responses");
		expect(parsed.providers["my-oai"]?.apiKey).toBeUndefined();
		expect(parsed.providers["my-oai"]?.apiKeyEnv).toBe("MY_OAI_KEY");
		expect(parsed.providers["my-oai"]?.models.map(model => model.id)).toEqual(["gpt-example", "gpt-second"]);
	});

	it("creates the models.yml parent directory on first provider add", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-provider-onboarding-"));
		const modelsPath = path.join(tempRoot, "Users", "example", ".gjc", "agent", "models.yml");

		await addApiCompatibleProvider({
			compatibility: "anthropic",
			providerId: "minimax",
			baseUrl: "https://api.minimax.io/anthropic",
			apiKeyEnv: "MINIMAX_APIKEY",
			models: ["MiniMax-M2.7-highspeed"],
			modelsPath,
		});

		expect(await Bun.file(modelsPath).exists()).toBe(true);
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { api: string; apiKeyEnv?: string; models: Array<{ id: string }> }>;
		};
		expect(parsed.providers.minimax?.api).toBe("anthropic-messages");
		expect(parsed.providers.minimax?.apiKeyEnv).toBe("MINIMAX_APIKEY");
		expect(parsed.providers.minimax?.models.map(model => model.id)).toEqual(["MiniMax-M2.7-highspeed"]);
	});

	it("accepts first-class Azure OpenAI and Bedrock provider config shapes", async () => {
		const modelsPath = await tempModelsPath();
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					"azure-openai": {
						baseUrl: "https://example-resource.openai.azure.com/openai/v1",
						apiKeyEnv: "AZURE_OPENAI_API_KEY",
						api: "azure-openai-responses",
						models: [{ id: "gpt-4.1" }],
					},
					"amazon-bedrock": {
						baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
						api: "bedrock-converse-stream",
						models: [{ id: "us.anthropic.claude-opus-4-6-v1" }],
					},
				},
			}),
		);

		const result = await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "glm-proxy",
			baseUrl: "https://api.z.ai/api/paas/v4",
			apiKeyEnv: "ZAI_API_KEY",
			models: ["glm-4.6"],
			modelsPath,
		});

		expect(result.providerId).toBe("glm-proxy");
	});

	it("adds MiniMax through the provider preset with OpenAI-compatible config", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "minimax",
			modelsPath,
		});

		expect(result.providerId).toBe("minimax-code");
		expect(result.api).toBe("openai-completions");
		expect(result.preset).toBe("minimax");
		expect(result.modelIds).toEqual(["MiniMax-M3"]);
		expect(formatProviderSetupResult(result)).toContain("MiniMax Coding Plan");

		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<
				string,
				{
					api: string;
					baseUrl: string;
					apiKeyEnv?: string;
					compat?: { supportsStore?: boolean; supportsDeveloperRole?: boolean; reasoningContentField?: string };
					models: Array<{ id: string }>;
				}
			>;
		};
		expect(parsed.providers["minimax-code"]?.api).toBe("openai-completions");
		expect(parsed.providers["minimax-code"]?.baseUrl).toBe("https://api.minimax.io/v1");
		expect(parsed.providers["minimax-code"]?.apiKeyEnv).toBe("MINIMAX_CODE_API_KEY");
		expect(parsed.providers["minimax-code"]?.compat?.supportsStore).toBe(false);
		expect(parsed.providers["minimax-code"]?.compat?.supportsDeveloperRole).toBe(false);
		expect(parsed.providers["minimax-code"]?.compat?.reasoningContentField).toBe("reasoning_content");
		expect(parsed.providers["minimax-code"]?.models.map(model => model.id)).toEqual(["MiniMax-M3"]);
	});

	it("adds Alibaba Token Plan through the provider preset with per-model API routing", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "alibaba-token-plan", modelsPath });

		expect(result.providerId).toBe("alibaba-token-plan");
		expect(result.api).toBe("openai-completions");
		expect(result.compatibility).toBe("openai");
		expect(result.preset).toBe("alibaba-token-plan");
		expect(result.presetName).toBe("Alibaba Token Plan");
		expect(result.modelIds).toEqual(["qwen4-max", "glm-5.3", "deepseek-v4.1-flash-1017", "deepseek-v4-pro"]);
		expect(result.credentialSource).toBe("env");

		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };
		expect(parsed.providers?.["alibaba-token-plan"]).toEqual({
			baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "ALIBABA_TOKEN_PLAN_API_KEY",
			compat: { supportsDeveloperRole: false },
			models: [
				{ id: "qwen4-max", api: "openai-responses" },
				{ id: "glm-5.3", api: "openai-completions" },
				{ id: "deepseek-v4.1-flash-1017", api: "openai-completions" },
				{ id: "deepseek-v4-pro", api: "openai-completions" },
			],
		});
		expect(findProviderPreset("alibaba")?.id).toBe("alibaba-token-plan");
		expect(findProviderPreset("token-plan")?.id).toBe("alibaba-token-plan");
		expect(formatProviderPresetList()).toContain("alibaba-token-plan");
		expect(JSON.stringify(findProviderPreset("alibaba-token-plan"))).not.toContain("apps/anthropic");
		expect(Object.keys(parsed.providers ?? {})).toEqual(["alibaba-token-plan"]);
		await expect(
			addApiCompatibleProvider({ preset: "alibaba-token-plan", models: ["custom"], modelsPath }),
		).rejects.toThrow("uses fixed model ids");
	});

	it("adds ClinePass with automatic models.dev catalog discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "clinepass", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{ baseUrl?: string; api?: string; apiKeyEnv?: string; discovery?: unknown; models?: Array<{ id: string }> }
			>;
		};

		expect(result.providerId).toBe("cline-pass");
		expect(result.presetName).toBe("ClinePass");
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.["cline-pass"]).toMatchObject({
			baseUrl: "https://api.cline.bot/api/v1",
			api: "openai-completions",
			apiKeyEnv: "CLINE_API_KEY",
			discovery: { type: "models-dev", modelsDevProvider: "cline-pass" },
		});
		expect(parsed.providers?.["cline-pass"]?.models).toBeUndefined();
		expect(findProviderPreset("cline")?.id).toBe("cline-pass");
		await expect(addApiCompatibleProvider({ preset: "cline-pass", models: ["custom"], modelsPath })).rejects.toThrow(
			"discovers models automatically",
		);
	});

	it("adds Command Code GOAT with automatic discovery and Claude prefix routing", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "goat",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{ baseUrl?: string; apiKeyEnv?: string; discovery?: unknown; models?: Array<{ id: string; api?: string }> }
			>;
		};
		const provider = parsed.providers?.["commandcode-goat"];

		expect(result.presetName).toBe("Command Code GOAT");
		expect(provider).toMatchObject({
			baseUrl: "https://api.commandcode.ai/provider/v1",
			apiKeyEnv: "CMD_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("command-code")?.id).toBe("commandcode-goat");
	});

	it("adds IO Intelligence with automatic discovery and the documented compat flags", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "ionet", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.ionet;

		expect(result.providerId).toBe("ionet");
		expect(result.presetName).toBe("IO Intelligence (io.net)");
		expect(provider).toMatchObject({
			baseUrl: "https://api.intelligence.io.solutions/api/v1",
			api: "openai-completions",
			apiKeyEnv: "IONET_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(provider?.compat).toMatchObject({
			maxTokensField: "max_tokens",
			reasoningContentField: "reasoning_content",
			extraBody: { tool_choice: "auto" },
		});
		expect(findProviderPreset("io-net")?.id).toBe("ionet");
		expect(findProviderPreset("io-intelligence")?.id).toBe("ionet");
	});

	it("adds Runcrate with automatic discovery and its reasoning field", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "runcrate", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.runcrate;

		expect(result.providerId).toBe("runcrate");
		expect(result.presetName).toBe("Runcrate");
		expect(provider).toMatchObject({
			baseUrl: "https://api.runcrate.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "RUNCRATE_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(provider?.compat).toMatchObject({ reasoningContentField: "reasoning_content" });
		expect(findProviderPreset("runcrate-ai")?.id).toBe("runcrate");
	});

	it("adds CloudGPU with automatic discovery, system-role instructions and its reasoning field", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "cloudgpu", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.cloudgpu;

		expect(result.providerId).toBe("cloudgpu");
		expect(result.presetName).toBe("CloudGPU");
		expect(provider).toMatchObject({
			baseUrl: "https://cloudgpu.app/v1",
			api: "openai-completions",
			apiKeyEnv: "CLOUDGPU_API_KEY",
			discovery: { type: "openai-models-list", outputModalities: ["text"], inputModalities: ["text"] },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(provider?.compat).toMatchObject({
			supportsDeveloperRole: false,
			reasoningContentField: "reasoning_content",
		});
		expect(findProviderPreset("cloudgpu")?.discovery).toEqual({
			type: "openai-models-list",
			outputModalities: ["text"],
			inputModalities: ["text"],
		});
		expect(findProviderPreset("cloudgpu-app")?.id).toBe("cloudgpu");
	});

	it("adds Cheaper Inference with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "cheaper-inference", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.["cheaper-inference"];

		expect(result.providerId).toBe("cheaper-inference");
		expect(result.presetName).toBe("Cheaper Inference");
		expect(provider).toMatchObject({
			baseUrl: "https://api.cheaperinference.com/v1",
			api: "openai-completions",
			apiKeyEnv: "CHEAPER_INFERENCE_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("cheaperinference")?.id).toBe("cheaper-inference");
	});

	it("adds TeamoRouter with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "teamorouter", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.teamorouter;

		expect(result.providerId).toBe("teamorouter");
		expect(result.presetName).toBe("TeamoRouter");
		expect(provider).toMatchObject({
			baseUrl: "https://api.teamorouter.com/v1",
			api: "openai-completions",
			apiKeyEnv: "TEAMOROUTER_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("teamo-router")?.id).toBe("teamorouter");
	});

	it("adds Atlara with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "atlara", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.atlara;

		expect(result.providerId).toBe("atlara");
		expect(result.presetName).toBe("Atlara");
		expect(provider).toMatchObject({
			baseUrl: "https://api.atlara.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "ATLARA_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("atlara-ai")?.id).toBe("atlara");
	});

	it("adds Straitly with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "straitly", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.straitly;

		expect(result.providerId).toBe("straitly");
		expect(result.presetName).toBe("Straitly");
		expect(provider).toMatchObject({
			baseUrl: "https://api.straitly.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "STRAITLY_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("straitly-ai")?.id).toBe("straitly");
	});

	it("adds BF16 with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "bf16", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.bf16;

		expect(result.providerId).toBe("bf16");
		expect(result.presetName).toBe("BF16");
		expect(provider).toMatchObject({
			baseUrl: "https://api.bf16.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "BF16_API_KEY",
			discovery: { type: "openai-models-list", outputModalities: ["text"] },
			compat: {
				supportsStore: false,
				supportsReasoningEffort: true,
				reasoningContentField: "reasoning_content",
			},
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("bf16-ai")?.id).toBe("bf16");
	});

	it("discovers BF16 catalog limits, modalities, pricing, reasoning, and streams stateless Chat Completions", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "bf16", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("bf16", "test-key");
		const catalogRows = [
			{
				id: "bf16/auto",
				object: "model",
				owned_by: "bf16",
				name: "Smart Router (Balanced verification index & latency)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
			},
			{
				id: "deepseek/deepseek-v4.1-flash-uncensored",
				object: "model",
				owned_by: "deepseek",
				name: "DeepSeek V4.1 Flash 1214 (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.00000024", completion: "0.0000009", input_cache_read: "0.000000045" },
			},
			{
				id: "deepseek/deepseek-v4.1-flash-uncensored-fast",
				object: "model",
				owned_by: "deepseek",
				name: "DeepSeek V4.1 Flash 1214 Fast (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.00000028", completion: "0.00000112", input_cache_read: "0.000000055" },
			},
			{
				id: "moonshotai/kimi-k3.1-pro-uncensored",
				object: "model",
				owned_by: "kimi",
				name: "Kimi K3.1 Pro (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.00000195", completion: "0.0000069", input_cache_read: "0.00000028" },
			},
			{
				id: "qwen/qwen4-35b-a3b-uncensored",
				object: "model",
				owned_by: "qwen",
				name: "Qwen4 35B-A3B (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.000000058", completion: "0.00000034", input_cache_read: "0.00000002" },
			},
			{
				id: "zai-org/glm-5.3-flash-uncensored",
				object: "model",
				owned_by: "glm",
				name: "GLM-5.3 Flash Vision (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.0000003", completion: "0.00000112", input_cache_read: "0.000000065" },
			},
			{
				id: "zai-org/glm-5.3-uncensored",
				object: "model",
				owned_by: "glm",
				name: "GLM-5.3 Flagship (Uncensored)",
				context_length: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text"],
				output_modalities: ["text"],
				supports_reasoning: true,
				pricing: { prompt: "0.00000135", completion: "0.0000042", input_cache_read: "0.00000025" },
			},
			{
				id: "bf16/non-text-output-fixture",
				object: "model",
				owned_by: "bf16",
				input_modalities: ["text"],
				output_modalities: ["image"],
			},
		];
		const requests: Record<string, unknown>[] = [];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url === "https://api.bf16.ai/v1/models") {
				return Response.json({ object: "list", data: catalogRows });
			}
			if (request.url !== "https://api.bf16.ai/v1/chat/completions") {
				throw new Error(`Unexpected URL: ${request.url}`);
			}
			requests.push((await request.json()) as Record<string, unknown>);
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"reasoning_content":"step 1"},"finish_reason":null}]}\n\n' +
					'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
					"data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider("bf16", "online");
			expect(registry.find("bf16", "bf16/non-text-output-fixture")).toBeUndefined();

			const expectedPricing: Record<
				string,
				{ input: number; output: number; cacheRead: number; cacheWrite: number }
			> = {
				"bf16/auto": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				"deepseek/deepseek-v4.1-flash-uncensored": { input: 0.24, output: 0.9, cacheRead: 0.045, cacheWrite: 0 },
				"deepseek/deepseek-v4.1-flash-uncensored-fast": {
					input: 0.28,
					output: 1.12,
					cacheRead: 0.055,
					cacheWrite: 0,
				},
				"moonshotai/kimi-k3.1-pro-uncensored": { input: 1.95, output: 6.9, cacheRead: 0.28, cacheWrite: 0 },
				"qwen/qwen4-35b-a3b-uncensored": { input: 0.058, output: 0.34, cacheRead: 0.02, cacheWrite: 0 },
				"zai-org/glm-5.3-flash-uncensored": { input: 0.3, output: 1.12, cacheRead: 0.065, cacheWrite: 0 },
				"zai-org/glm-5.3-uncensored": { input: 1.35, output: 4.2, cacheRead: 0.25, cacheWrite: 0 },
			};
			for (const [id, cost] of Object.entries(expectedPricing)) {
				const model = registry.find("bf16", id);
				expect(model).toMatchObject({
					api: "openai-completions",
					baseUrl: "https://api.bf16.ai/v1",
					contextWindow: 1_048_576,
					maxTokens: 131_072,
					maxTokensSource: "discovered",
					input: id === "zai-org/glm-5.3-uncensored" ? ["text"] : ["text", "image"],
					reasoning: true,
					cost,
				});
				expect(getSupportedEfforts(model!)).toContain(Effort.High);
			}

			const flagship = registry.find("bf16", "zai-org/glm-5.3-uncensored") as Model<"openai-completions">;
			const response = await streamOpenAICompletions(
				flagship,
				{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
				{ apiKey: "test-key", reasoning: Effort.High },
			).result();
			expect(response.stopReason).toBe("stop");
			expect(response.content).toMatchObject([
				{ type: "thinking", thinking: "step 1" },
				{ type: "text", text: "ok" },
			]);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({ model: "zai-org/glm-5.3-uncensored", reasoning_effort: "high" });
			expect(requests[0]).not.toHaveProperty("store");
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("adds airub with per-model API routing", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "airub", modelsPath });

		expect(result.providerId).toBe("airub");
		expect(result.api).toBe("openai-completions");
		expect(result.presetName).toBe("airub");
		expect(result.modelIds).toEqual([
			"gpt-5.5",
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-5.6-terra",
			"gpt-5.6-sol",
			"gpt-6-sol",
			"gpt-6.2-sol",
			"gpt-6.2-astra",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"claude-fable-5-2",
			"claude-opus-5",
			"claude-sonnet-5",
			"grok-4.7",
		]);

		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };
		expect(parsed.providers?.airub).toEqual({
			baseUrl: "https://api.airub.ru/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "AIRUB_API_KEY",
			compat: { supportsReasoningEffort: true },
			models: [
				{ id: "gpt-5.5", api: "openai-completions" },
				{ id: "gpt-5.4", api: "openai-responses" },
				{ id: "gpt-5.4-mini", api: "openai-completions" },
				{ id: "gpt-5.6-terra", api: "openai-completions" },
				{ id: "gpt-5.6-sol", api: "openai-completions" },
				{ id: "gpt-6-sol", api: "openai-completions" },
				{ id: "gpt-6.2-sol", api: "openai-completions" },
				{ id: "gpt-6.2-astra", api: "openai-responses" },
				{ id: "claude-opus-5-5", api: "openai-completions" },
				{ id: "claude-sonnet-5-5", api: "openai-completions" },
				{ id: "claude-haiku-5-5", api: "openai-completions" },
				{ id: "claude-fable-5-2", api: "openai-completions" },
				{ id: "claude-opus-5", api: "openai-completions" },
				{ id: "claude-sonnet-5", api: "openai-completions" },
				{ id: "grok-4.7", api: "openai-completions" },
			],
		});
		expect(findProviderPreset("airub-ru")?.id).toBe("airub");
		await expect(addApiCompatibleProvider({ preset: "airub", models: ["custom"], modelsPath })).rejects.toThrow(
			"uses fixed model ids",
		);
	});

	it("adds Standard Compute with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "standardcompute", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.standardcompute;

		expect(result.providerId).toBe("standardcompute");
		expect(result.presetName).toBe("Standard Compute");
		expect(provider).toMatchObject({
			baseUrl: "https://api.stdcmpt.com/v1",
			api: "openai-completions",
			apiKeyEnv: "STANDARDCOMPUTE_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("standard-compute")?.id).toBe("standardcompute");
	});

	it("adds MartLLM (formerly UberLLM) with text-only automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "uberllm", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.uberllm;

		expect(result.providerId).toBe("uberllm");
		expect(result.presetName).toBe("MartLLM");
		expect(provider).toMatchObject({
			baseUrl: "https://api.martllm.com/v1",
			api: "openai-completions",
			apiKeyEnv: "UBERLLM_API_KEY",
			discovery: { type: "openai-models-list", outputModalities: ["text"] },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("uberllm-dev")?.id).toBe("uberllm");
		expect(findProviderPreset("martllm")?.id).toBe("uberllm");
	});

	it("adds Requesty with a seeded vendor/model list", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "requesty", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.requesty;
		const seeded = [
			"openai/gpt-5.4",
			"openai/gpt-5.4-mini",
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-opus-5-5",
			"google/gemini-3.6-flash",
		];

		expect(result.providerId).toBe("requesty");
		expect(result.presetName).toBe("Requesty");
		expect(provider).toMatchObject({
			baseUrl: "https://router.requesty.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "REQUESTY_API_KEY",
		});
		expect(provider?.discovery).toBeUndefined();
		expect(result.modelIds).toEqual(seeded);
		expect(provider?.models?.map(model => model.id)).toEqual(seeded);
		expect(findProviderPreset("requesty-ai")?.id).toBe("requesty");
	});

	it("adds AIGROW with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "aigrow", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					compat?: unknown;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.aigrow;

		expect(result.providerId).toBe("aigrow");
		expect(result.presetName).toBe("AIGROW");
		expect(provider).toMatchObject({
			baseUrl: "https://aigrow.gg/v1",
			api: "openai-completions",
			apiKeyEnv: "AIGROW_API_KEY",
			discovery: { type: "openai-models-list", catalogFormat: "aigrow" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("aigrow-gg")?.id).toBe("aigrow");
	});

	it("keeps discovered AIGROW Claude models on Chat Completions and filters image-only rows", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "aigrow", apiKey: "test-aigrow-key", modelsPath });
		const authStorage = await AuthStorage.create(getAgentDbPath());
		using _hook = hookFetch(input => {
			if (String(input) === "https://aigrow.gg/v1/models") {
				return Response.json({
					data: [{ id: "claude-haiku-5.5" }, { id: "anthropic/claude-sonnet-5.5" }, { id: "gpt-image-2.6-flare" }],
				});
			}
			throw new Error(`Unexpected URL: ${String(input)}`);
		});
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refreshProvider("aigrow", "online");
			for (const id of ["claude-haiku-5.5", "anthropic/claude-sonnet-5.5"]) {
				expect(registry.find("aigrow", id)?.api).toBe("openai-completions");
			}
			expect(registry.find("aigrow", "gpt-image-2.6-flare")).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("adds Hopscotch with a seeded provider/model list and max_tokens", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "hopscotch", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					compat?: unknown;
					discovery?: unknown;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.hopscotch;
		const seeded = [
			"z-ai/glm-5.3",
			"moonshot-kimi/kimi-k3.1-pro",
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-opus-5-5",
		];

		expect(result.providerId).toBe("hopscotch");
		expect(result.presetName).toBe("Hopscotch");
		expect(provider).toMatchObject({
			baseUrl: "https://api.hopscotchlabs.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "HOPSCOTCH_API_KEY",
			compat: { maxTokensField: "max_tokens" },
		});
		expect(provider?.discovery).toBeUndefined();
		expect(result.modelIds).toEqual(seeded);
		expect(provider?.models?.map(model => model.id)).toEqual(seeded);
		expect(findProviderPreset("hopscotch-labs")?.id).toBe("hopscotch");
	});

	it("adds DropRouter with seeded text models and their listed context and output limits", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "droprouter", modelsPath });
		const seeded = ["deepseek-v4.1-flash", "glm-5.4", "kimi-k3.1-pro"];
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<string, { discovery?: unknown; models?: unknown }>;
		};
		const provider = parsed.providers?.droprouter;

		expect(result.providerId).toBe("droprouter");
		expect(result.presetName).toBe("DropRouter");
		expect(provider).toMatchObject({
			baseUrl: "https://droprouter.com/v1",
			api: "openai-completions",
			apiKeyEnv: "DROPROUTER_API_KEY",
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(provider?.discovery).toBeUndefined();
		expect(result.modelIds).toEqual(seeded);
		expect(provider?.models).toEqual(
			seeded.map(id => ({ id, input: ["text"], contextWindow: 128_000, maxTokens: 32_768 })),
		);
		expect(findProviderPreset("drop-router")?.id).toBe("droprouter");

		// The bundled references advertise larger windows and output caps; the gateway limits must win.
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("droprouter", "test-key");
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const message: Message = {
				role: "user",
				content: [{ type: "text", text: "parent context" }],
				attribution: "user",
				timestamp: 1,
			};
			const seed: ForkContextSeed = {
				messages: [message],
				agentMessages: [message],
				metadata: {
					sourceSessionId: "parent-session",
					parentMessageCount: 1,
					includedMessages: 1,
					skippedMessages: 0,
					approximateTokens: 1,
					maxMessages: 50,
					maxTokens: 10_000,
					skippedReasons: {},
				},
			};
			for (const id of seeded) {
				const model = registry.find("droprouter", id);
				expect(model).toMatchObject({ contextWindow: 128_000, maxTokens: 32_768, input: ["text"] });
				// The task-fork child ceiling must retain inherited messages at this preset's 128K window.
				const trimmed = trimForkContextSeedForModel(seed, model);
				expect(trimmed.messages).toHaveLength(1);
				expect(trimmed.metadata.maxTokens).toBeGreaterThan(0);
				expect(trimmed.metadata.skippedReasons["child-context-ceiling"]).toBeUndefined();
			}
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("adds HaryAI with seeded chat models, their limits and per-model API routing", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "haryai", modelsPath });
		const seeded = [
			{ id: "deepseek-flash", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 384_000 },
			{ id: "deepseek-v4-pro", input: ["text"], contextWindow: 1_048_576, maxTokens: 384_000 },
			{ id: "claude-opus-5-6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "claude-sonnet-5-6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "claude-haiku-5-5", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "gpt-6.2-sol", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000 },
		];
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<string, { discovery?: unknown; disableImplicitDiscovery?: unknown; models?: unknown }>;
		};
		const provider = parsed.providers?.haryai;

		expect(result.providerId).toBe("haryai");
		expect(result.presetName).toBe("HaryAI");
		expect(provider).toMatchObject({
			baseUrl: "https://api.haryai.com/v1",
			api: "openai-completions",
			apiKeyEnv: "HARYAI_API_KEY",
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(provider?.discovery).toBeUndefined();
		expect(provider?.disableImplicitDiscovery).toBe(true);
		expect(result.modelIds).toEqual(seeded.map(model => model.id));
		expect(provider?.models).toEqual(
			seeded.map(model => ({
				...model,
				api: model.id === "gpt-6.2-sol" ? "openai-responses" : "openai-completions",
			})),
		);

		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("haryai", "test-key");
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			expect(registry.mayDiscoverModels("haryai")).toBe(false);
			for (const model of seeded) {
				expect(registry.find("haryai", model.id)).toMatchObject({
					...model,
					baseUrl: "https://api.haryai.com/v1",
					api: model.id === "gpt-6.2-sol" ? "openai-responses" : "openai-completions",
				});
			}
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("sets up Nodecode Cyber v1 without discovering non-chat endpoints", async () => {
		const modelsPath = await tempModelsPath();
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		const previous = Bun.env.NODECODE_API_KEY;
		const sentinel = "test-nodecode-env-only";
		try {
			Bun.env.NODECODE_API_KEY = sentinel;
			const result = await addApiCompatibleProvider({ preset: "nodecode", modelsPath, authStorage: auth });
			expect(result.providerId).toBe("nodecode");
			expect(result.modelIds).toEqual(["nodecode-cyber-v1"]);
			expect(result.credentialSource).toBe("env");
			const saved = await Bun.file(modelsPath).text();
			expect(saved).not.toContain(sentinel);
			expect(auth.exportSnapshot().credentials).toEqual([]);
			const config = YAML.parse(saved) as { providers: Record<string, unknown> };
			expect(config.providers.nodecode).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://api.nodecode.ai/v1",
				apiKeyEnv: "NODECODE_API_KEY",
				disableImplicitDiscovery: true,
			});
			expect(config.providers.nodecode).not.toHaveProperty("apiKey");
		} finally {
			if (previous === undefined) delete Bun.env.NODECODE_API_KEY;
			else Bun.env.NODECODE_API_KEY = previous;
			auth.close();
		}
	});

	it("prices only Cyber v1 cache hits above 262144 input tokens at the long-context rate", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "nodecode", providerId: "my-nodecode", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		try {
			const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
			try {
				const model = registry.find("my-nodecode", "nodecode-cyber-v1");
				if (!model) throw new Error("Missing Nodecode chat model");
				const price = (input: number, target = model) =>
					calculateCost(target, {
						input,
						cacheRead: 262_000,
						cacheWrite: 0,
						output: 1000,
						totalTokens: input + 263_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					});
				expect(price(144).cacheRead).toBeCloseTo(0.002358, 9);
				expect(price(145).cacheRead).toBeCloseTo(0.009432, 9);
				expect(price(145).total).toBeCloseTo(0.009432 + 0.00004785 + 0.00132, 9);
				expect(price(145, { ...model, provider: "nodecode" }).cacheRead).toBeCloseTo(0.009432, 9);
				expect(price(145, { ...model, api: "openai-responses" }).cacheRead).toBeCloseTo(0.002358, 9);
				expect(price(145, { ...model, id: "other" }).cacheRead).toBeCloseTo(0.002358, 9);
				expect(price(145, { ...model, baseUrl: "https://example.test/v1" }).cacheRead).toBeCloseTo(0.002358, 9);
			} finally {
				await registry.dispose();
			}
		} finally {
			auth.close();
		}
	});

	it("loads the Nodecode chat limits and streams reasoning and tool calls through Chat Completions", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "nodecode", modelsPath });
		const previous = Bun.env.NODECODE_API_KEY;
		const requests: Request[] = [];
		using _hook = hookFetch(async (input, init) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			if (requests.length === 2) {
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n' +
						'data: {"choices":[],"usage":{"prompt_tokens":262145,"prompt_tokens_details":{"cached_tokens":262000},"completion_tokens":10,"total_tokens":262155}}\n\ndata: [DONE]\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"reasoning":"Checking"},"finish_reason":null}]}\n\n' +
					'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
					"data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		try {
			Bun.env.NODECODE_API_KEY = "test-nodecode-key";
			const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
			try {
				expect(registry.mayDiscoverModels("nodecode")).toBe(false);
				const model = registry.find("nodecode", "nodecode-cyber-v1");
				if (model?.api !== "openai-completions") throw new Error("Missing Nodecode chat model");
				expect(model).toMatchObject({
					input: ["text", "image"],
					reasoning: true,
					contextWindow: 1_048_576,
					maxTokens: 131_072,
					cost: { input: 0.33, output: 1.32, cacheRead: 0.009, cacheWrite: 0 },
				});
				const apiKey = await registry.getApiKey(model);
				expect(apiKey).toBe("test-nodecode-key");
				const image =
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
				const prompt: Message = {
					role: "user",
					content: [
						{ type: "text", text: "Check status" },
						{ type: "image", mimeType: "image/png", data: image },
					],
					timestamp: Date.now(),
				};
				const tools = [
					{ name: "status", description: "Check status", parameters: { type: "object", properties: {} } },
				];
				const response = await streamOpenAICompletions(
					model as Model<"openai-completions">,
					{
						messages: [prompt],
						tools,
					},
					{ apiKey, maxTokens: 512 },
				).result();
				expect(response.stopReason).toBe("toolUse");
				expect(response.content).toMatchObject([
					{ type: "thinking", thinking: "Checking" },
					{ type: "toolCall", name: "status", arguments: {} },
				]);
				expect(requests).toHaveLength(1);
				expect(requests[0].url).toBe("https://api.nodecode.ai/v1/chat/completions");
				expect(requests[0].headers.get("authorization")).toBe("Bearer test-nodecode-key");
				const body = await requests[0].json();
				expect(body).toMatchObject({ model: model.id, max_tokens: 512, stream: true });
				expect(body).not.toHaveProperty("store");
				expect(body).not.toHaveProperty("max_completion_tokens");
				expect(body).toMatchObject({
					tools: [{ type: "function", function: { name: "status" } }],
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: "Check status" },
								{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
							],
						},
					],
				});
				const followup = await streamOpenAICompletions(
					model as Model<"openai-completions">,
					{
						messages: [
							prompt,
							response,
							{
								role: "toolResult",
								toolName: "status",
								toolCallId: "call_1",
								content: [{ type: "text", text: "ok" }],
								isError: false,
								timestamp: Date.now(),
							},
						],
						tools,
					},
					{ apiKey, maxTokens: 512 },
				).result();
				expect(followup.stopReason).toBe("stop");
				expect(followup.usage).toMatchObject({ input: 145, cacheRead: 262_000, output: 10 });
				expect(followup.usage.cost.cacheRead).toBeCloseTo(0.009432, 9);
				expect(requests).toHaveLength(2);
				const next = await requests[1].json();
				expect(next).toMatchObject({
					messages: [
						{ role: "user" },
						{
							role: "assistant",
							reasoning: "Checking",
							tool_calls: [{ id: "call_1", function: { name: "status" } }],
						},
						{ role: "tool", tool_call_id: "call_1", content: "ok" },
					],
				});
			} finally {
				await registry.dispose();
			}
		} finally {
			if (previous === undefined) delete Bun.env.NODECODE_API_KEY;
			else Bun.env.NODECODE_API_KEY = previous;
			auth.close();
		}
	});

	it("keeps Infron model prefixes and limits discovery to the seeded chat models", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "infron-ai",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("setup must not probe the mixed-media catalog");
			},
		});
		const seeded = [
			{ id: "qwen/qwen3.6-plus", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 65_536 },
			{ id: "openai/gpt-4o-mini", input: ["text", "image"], contextWindow: 128_000, maxTokens: 16_384 },
		];
		expect(result.providerId).toBe("infron");
		expect(result.modelIds).toEqual(seeded.map(model => model.id));
		expect(result.credentialSource).toBe("env");
		const yaml = await Bun.file(modelsPath).text();
		const parsed = YAML.parse(yaml) as { providers?: Record<string, unknown> };
		expect(parsed.providers?.infron).toEqual({
			baseUrl: "https://llm.onerouter.pro/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "INFRON_API_KEY",
			disableImplicitDiscovery: true,
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
			models: seeded,
		});

		const requests: Request[] = [];
		using _hook = hookFetch(async (input, init) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		// Exercise env lookup without borrowing a developer's inherited key in E2E runs.
		const apiKeyEnv = `GJC_TEST_INFRON_${Snowflake.next()}`;
		await Bun.write(modelsPath, yaml.replace("INFRON_API_KEY", apiKeyEnv));
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		try {
			Bun.env[apiKeyEnv] = "test-infron-key";
			const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
			try {
				expect(registry.mayDiscoverModels("infron")).toBe(false);
				for (const expected of seeded) {
					const model = resolveModelFromString(
						`infron/${expected.id}`,
						registry.getAvailable(),
						undefined,
						registry,
					);
					if (model?.api !== "openai-completions") throw new Error("Missing Infron chat model");
					expect(model).toMatchObject({ ...expected, provider: "infron" });
					const apiKey = await registry.getApiKey(model);
					if (apiKey !== "test-infron-key") throw new Error("Expected the isolated Infron credential");
					const response = await streamOpenAICompletions(
						model as Model<"openai-completions">,
						{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
						{ apiKey, maxTokens: 512 },
					).result();
					expect(response.stopReason).toBe("stop");
					expect(requests).toHaveLength(1);
					const request = requests.pop()!;
					expect(request.url).toBe("https://llm.onerouter.pro/v1/chat/completions");
					expect(request.headers.get("authorization") === "Bearer test-infron-key").toBe(true);
					const body = await request.json();
					expect(body).toMatchObject({ model: expected.id, max_tokens: 512, stream: true });
					expect(body).not.toHaveProperty("store");
					expect(body).not.toHaveProperty("max_completion_tokens");
				}
			} finally {
				await registry.dispose();
			}
		} finally {
			delete Bun.env[apiKeyEnv];
			auth.close();
		}
	});

	it("adds TrustedRouter with seeded chat models and their limits", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "trustedrouter", modelsPath });
		const seeded = [
			{ id: "anthropic/claude-opus-5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "anthropic/claude-sonnet-5.6", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "anthropic/claude-haiku-5.5", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 },
			{ id: "openai/gpt-6.2-sol", input: ["text", "image"], contextWindow: 1_050_000, maxTokens: 128_000 },
			{ id: "google/gemini-4-neon", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
			{ id: "deepseek/deepseek-v4.1-flash", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 131_072 },
			{ id: "z-ai/glm-5.4", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 131_072 },
			{ id: "moonshotai/kimi-k3.1-pro", input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 131_072 },
		];
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<string, { discovery?: unknown; disableImplicitDiscovery?: unknown; models?: unknown }>;
		};
		const provider = parsed.providers?.trustedrouter;

		expect(result.providerId).toBe("trustedrouter");
		expect(result.presetName).toBe("TrustedRouter");
		expect(provider).toMatchObject({
			baseUrl: "https://api.trustedrouter.com/v1",
			api: "openai-completions",
			apiKeyEnv: "TRUSTEDROUTER_API_KEY",
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(provider?.discovery).toBeUndefined();
		expect(provider?.disableImplicitDiscovery).toBe(true);
		expect(result.modelIds).toEqual(seeded.map(model => model.id));
		expect(provider?.models).toEqual(seeded);
		expect(findProviderPreset("trusted-router")?.id).toBe("trustedrouter");

		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("trustedrouter", "test-key");
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			expect(registry.mayDiscoverModels("trustedrouter")).toBe(false);
			for (const model of seeded) {
				expect(registry.find("trustedrouter", model.id)).toMatchObject({
					...model,
					baseUrl: "https://api.trustedrouter.com/v1",
					api: "openai-completions",
				});
			}
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("adds QuickSilver Pro with seeded chat models and their limits", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "quicksilverpro", modelsPath });
		const image = ["text", "image"];
		const seeded = [
			{ id: "deepseek-v4.1-flash-1214", input: image, contextWindow: 1_048_576, maxTokens: 131_072 },
			{ id: "gpt-6.2-sol", input: image, contextWindow: 1_050_000, maxTokens: 128_000 },
			{ id: "glm-5.4", input: image, contextWindow: 1_048_576, maxTokens: 131_072 },
			{ id: "kimi-k3.1-pro", input: image, contextWindow: 1_048_576, maxTokens: 131_072 },
			{ id: "qwen4-max", input: image, contextWindow: 1_000_000, maxTokens: 131_072 },
		];
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					discovery?: unknown;
					disableImplicitDiscovery?: unknown;
					models?: unknown;
					modelOverrides?: unknown;
				}
			>;
		};
		const provider = parsed.providers?.quicksilverpro;

		expect(result.providerId).toBe("quicksilverpro");
		expect(result.presetName).toBe("QuickSilver Pro");
		expect(result.credentialSource).toBe("env");
		expect(provider).toMatchObject({
			baseUrl: "https://api.quicksilverpro.io/v1",
			api: "openai-completions",
			apiKeyEnv: "QUICKSILVERPRO_API_KEY",
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
			modelOverrides: { "deepseek-v4.1-flash-1214": { reasoning: true }, "glm-5.4": { reasoning: true } },
		});
		expect(provider?.discovery).toBeUndefined();
		expect(provider?.disableImplicitDiscovery).toBe(true);
		expect(result.modelIds).toEqual(seeded.map(model => model.id));
		expect(provider?.models).toEqual(seeded);
		expect(findProviderPreset("quicksilver-pro")?.id).toBe("quicksilverpro");

		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("quicksilverpro", "test-key");
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			expect(registry.mayDiscoverModels("quicksilverpro")).toBe(false);
			for (const model of seeded) {
				expect(registry.find("quicksilverpro", model.id)).toMatchObject({
					...model,
					baseUrl: "https://api.quicksilverpro.io/v1",
					api: "openai-completions",
				});
			}
			expect(registry.find("quicksilverpro", "deepseek-v4.1-flash-1214")).toMatchObject({ reasoning: true });
			expect(registry.find("quicksilverpro", "glm-5.4")).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
			});
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("replays QuickSilver DeepSeek reasoning_content on a tool-call continuation", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "quicksilverpro", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("quicksilverpro", "test-key");
		const requests: Record<string, unknown>[] = [];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url !== "https://api.quicksilverpro.io/v1/chat/completions") {
				throw new Error(`Unexpected URL: ${request.url}`);
			}
			requests.push((await request.json()) as Record<string, unknown>);
			if (requests.length === 1) {
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Checking"},"finish_reason":null}]}\n\n' +
						'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
						"data: [DONE]\n\n",
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n' +
					"data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const model = registry.find("quicksilverpro", "deepseek-v4.1-flash-1214");
			if (model?.api !== "openai-completions") throw new Error("Missing QuickSilver DeepSeek model");
			expect(model.reasoning).toBe(true);
			const tools = [
				{
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			];
			const options = { apiKey: "test-key", maxTokens: 512 };
			const prompt: Message = { role: "user", content: "Read a.txt", timestamp: Date.now() };
			const first = await streamOpenAICompletions(
				model as Model<"openai-completions">,
				{ messages: [prompt], tools },
				options,
			).result();
			expect(first.stopReason).toBe("toolUse");
			expect(first.content).toContainEqual({
				type: "thinking",
				thinking: "Checking",
				thinkingSignature: "reasoning_content",
			});
			const followup = await streamOpenAICompletions(
				model as Model<"openai-completions">,
				{
					messages: [
						prompt,
						first,
						{
							role: "toolResult",
							toolName: "read",
							toolCallId: "call_1",
							content: [{ type: "text", text: "ok" }],
							isError: false,
							timestamp: Date.now(),
						},
					],
					tools,
				},
				options,
			).result();
			expect(followup.stopReason).toBe("stop");
			expect(requests).toHaveLength(2);
			expect(requests[1]).toMatchObject({
				model: "deepseek-v4.1-flash-1214",
				messages: [
					{ role: "user" },
					{
						role: "assistant",
						reasoning_content: "Checking",
						tool_calls: [{ id: "call_1", function: { name: "read" } }],
					},
					{ role: "tool", tool_call_id: "call_1", content: "ok" },
				],
			});
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("prices QuickSilver gpt-6.2-sol at the GJC long-context tier above 272K input tokens", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "quicksilverpro", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("quicksilverpro", "test-key");
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const model = registry.find("quicksilverpro", "gpt-6.2-sol");
			if (!model) throw new Error("Missing QuickSilver GPT-6.2 Sol model");
			expect(model.longContextPricing).toEqual({
				threshold: 272_000,
				cost: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
			});
			const price = (input: number, output: number, cacheRead: number, cacheWrite: number) => {
				const usage = {
					input,
					output,
					cacheRead,
					cacheWrite,
					totalTokens: input + output + cacheRead + cacheWrite,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				calculateCost(model, usage);
				return usage.cost;
			};

			const atThreshold = price(200_000, 1_000, 72_000, 0);
			expect(atThreshold.input).toBeCloseTo(0.4, 9);
			expect(atThreshold.output).toBeCloseTo(0.01, 9);
			expect(atThreshold.cacheRead).toBeCloseTo(0.0072, 9);

			const aboveThreshold = price(200_000, 1_000, 72_000, 1);
			expect(aboveThreshold.input).toBeCloseTo(0.8, 9);
			expect(aboveThreshold.output).toBeCloseTo(0.015, 9);
			expect(aboveThreshold.cacheRead).toBeCloseTo(0.0144, 9);
			expect(aboveThreshold.cacheWrite).toBeCloseTo(0.000005, 9);
			expect(aboveThreshold.total).toBeCloseTo(0.829405, 9);
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("rejects preset context windows for unknown models or invalid sizes", () => {
		expect(() => validateModelContextWindow({ other: 1000 }, ["model"], "example")).toThrow("unknown model 'other'");
		for (const value of [0, -1, 1.5, Number.NaN]) {
			expect(() => validateModelContextWindow({ model: value }, ["model"], "example")).toThrow(
				"invalid modelContextWindow",
			);
		}
	});

	it("rejects preset output caps for unknown models or invalid sizes", () => {
		expect(() => validateModelMaxTokens({ other: 1000 }, ["model"], "example")).toThrow("unknown model 'other'");
		for (const value of [0, -1, 1.5, Number.NaN]) {
			expect(() => validateModelMaxTokens({ model: value }, ["model"], "example")).toThrow("invalid modelMaxTokens");
		}
	});

	it("rejects cached mixed rows from a generic models list when switching to Kunavo offline", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "my-gateway";
		await addApiCompatibleProvider({ preset: "kunavo", providerId: provider, modelsPath });
		const original = await Bun.file(modelsPath).text();
		const generic = YAML.parse(original) as { providers: Record<string, { discovery: unknown }> };
		generic.providers[provider]!.discovery = { type: "openai-models-list" };
		await Bun.write(modelsPath, JSON.stringify(generic));
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(provider, "test-key");
		let requests = 0;
		using _hook = hookFetch(() => {
			requests++;
			return Response.json({ data: [{ id: "video", kunavo: { endpoint: "video" } }] });
		});
		const open = () => new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const before = open();
			try {
				await before.refreshProvider(provider, "online");
				expect(before.find(provider, "video")).toBeDefined();
			} finally {
				await before.dispose();
			}
			await Bun.write(modelsPath, original);
			const after = open();
			try {
				await after.refreshProvider(provider, "offline");
				expect(after.find(provider, "video")).toBeUndefined();
				expect(requests).toBe(1);
			} finally {
				await after.dispose();
			}
		} finally {
			authStorage.close();
		}
	});

	it("drops retired Kunavo IDs when an offline refresh is queued behind an online update", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "kunavo";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(provider, "test-key");
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Response>();
		let calls = 0;
		using _hook = hookFetch(() => {
			if (++calls === 1) return Response.json({ data: [{ id: "old-chat", kunavo: { endpoint: "chat" } }] });
			started.resolve();
			return reply.promise;
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		const pending: Promise<void>[] = [];
		try {
			await registry.refreshProvider(provider, "online");
			const old = registry.find(provider, "old-chat");
			if (!old) throw new Error("Missing starting model");
			expect(await registry.hasCurrentModelEvidence(old, undefined)).toBe(true);
			pending.push(registry.refreshProvider(provider, "online"));
			await started.promise;
			pending.push(registry.refreshProvider(provider, "offline"));
			reply.resolve(Response.json({ data: [] }));
			await Promise.all(pending);
			expect(calls).toBe(2);
			expect(registry.getProviderDiscoveryState(provider)).toMatchObject({ status: "cached", models: [] });
			expect(registry.find(provider, "old-chat")).toBeUndefined();
			expect(await registry.hasCurrentModelEvidence(old, undefined)).toBe(false);
			expect(registry.getAvailable().some(model => model.provider === provider)).toBe(false);
		} finally {
			reply.resolve(Response.json({ data: [] }));
			await Promise.allSettled(pending);
			await registry.dispose();
			auth.close();
		}
	});

	it("uses the admitted Kunavo cache snapshot when another writer replaces the row before discovery", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "kunavo";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(provider, "test-key");
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			return Response.json({ data: [{ id: "old-chat", kunavo: { endpoint: "chat" } }] });
		});
		const cacheDbPath = path.join(path.dirname(modelsPath), "models.db");
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		let spy: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, "old-chat")).toBeDefined();
			const cached = readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
			if (cached?.dynamicModelProvenance === undefined) throw new Error("Missing cache provenance");
			const provenance = cached.dynamicModelProvenance;
			// Same-provenance admitted row that supersedes the previously published ID.
			writeModelCache(
				provider,
				Date.now(),
				[cachedKunavoModel("admitted-chat")],
				true,
				"",
				cacheDbPath,
				["admitted-chat"],
				provenance,
			);
			let replaced = false;
			const originalDiscover = ModelDiscoveryManager.prototype.discover;
			spy = vi.spyOn(ModelDiscoveryManager.prototype, "discover").mockImplementation(function (
				this: ModelDiscoveryManager<{ provider: string }>,
				target: { provider: string },
				strategy: ModelRefreshStrategy,
				callbacks: ProviderDiscoveryCallbacks<{ provider: string }>,
			) {
				if (!replaced) {
					replaced = true;
					// Cross-process replacement after admission but before discovery reads.
					writeModelCache(
						provider,
						Date.now(),
						[cachedKunavoModel("other-chat")],
						true,
						"",
						cacheDbPath,
						["other-chat"],
						`${provenance}-other`,
					);
				}
				return originalDiscover.call(this, target, strategy, callbacks);
			});
			await registry.refreshProvider(provider, "offline");
			expect(calls).toBe(1);
			expect(registry.find(provider, "old-chat")).toBeUndefined();
			expect(registry.find(provider, "admitted-chat")).toBeDefined();
			spy.mockRestore();
		} finally {
			spy?.mockRestore();
			await registry.dispose();
			auth.close();
		}
	});

	it.each([
		"replacement",
		"removal",
		"env replacement",
		"env removal",
	])("evicts Kunavo models after offline key %s without fetching", async action => {
		const modelsPath = await tempModelsPath();
		const provider = "kunavo";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		const previous = Bun.env.KUNAVO_API_KEY;
		let registry: ModelRegistry | undefined;
		try {
			if (action.startsWith("env")) Bun.env.KUNAVO_API_KEY = "first-test-key";
			else {
				delete Bun.env.KUNAVO_API_KEY;
				auth.setRuntimeApiKey(provider, "first-test-key");
			}
			let calls = 0;
			using _hook = hookFetch(() => {
				calls++;
				return Response.json({ data: [{ id: "first-chat", kunavo: { endpoint: "chat" } }] });
			});
			registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, "first-chat")).toBeDefined();
			if (action === "env removal") delete Bun.env.KUNAVO_API_KEY;
			else if (action === "env replacement") Bun.env.KUNAVO_API_KEY = "next-test-key";
			else if (action === "removal") auth.removeRuntimeApiKey(provider);
			else auth.setRuntimeApiKey(provider, "next-test-key");
			await registry.refreshProvider(provider, "offline");
			expect(calls).toBe(1);
			expect(registry.find(provider, "first-chat")).toBeUndefined();
			expect(registry.getProviderDiscoveryState(provider)?.models ?? []).toEqual([]);
		} finally {
			if (previous === undefined) delete Bun.env.KUNAVO_API_KEY;
			else Bun.env.KUNAVO_API_KEY = previous;
			await registry?.dispose();
			auth.close();
		}
	});

	it("saves Kunavo chat discovery with an environment reference and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "kunavo", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };
		expect(result.providerId).toBe("kunavo");
		expect(result.presetName).toBe("Kunavo");
		expect(result.modelIds).toEqual([]);
		expect(parsed.providers?.kunavo).toEqual({
			baseUrl: "https://api.kunavo.com/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "KUNAVO_API_KEY",
			discovery: { type: "openai-models-list", catalogFormat: "kunavo" },
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
	});

	it("preserves Kunavo chat discovery across restart when a rejected chat row accompanies media", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "kunavo";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(provider, "test-key");
		const chat = { id: "good-chat", kunavo: { endpoint: "chat" } };
		const media = { id: "video", kunavo: { endpoint: "video" } };
		let calls = 0;
		using _hook = hookFetch(() => {
			const data = ++calls === 1 ? [chat] : [media, { ...chat, id: "unsafe\nrow" }];
			return Response.json({ data });
		});
		const open = () => new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		let registry = open();
		try {
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, chat.id)).toBeDefined();
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, chat.id)).toBeDefined();
			expect(registry.getProviderDiscoveryState(provider)?.error).toContain("kunavo.endpoint");
			expect(registry.getProviderDiscoveryState(provider)).toMatchObject({ status: "cached", stale: true });
			await registry.dispose();
			registry = open();
			await registry.refreshProvider(provider, "offline");
			expect(registry.find(provider, chat.id)).toBeDefined();
			expect(calls).toBe(2);
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("retires Kunavo chats excluded by explicit modality filters with or without media", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "media-gateway";
		await addApiCompatibleProvider({ preset: "kunavo", providerId: provider, modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { discovery: Record<string, unknown> }>;
		};
		parsed.providers[provider]!.discovery.outputModalities = ["text"];
		await Bun.write(modelsPath, JSON.stringify(parsed));
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(provider, "test-key");
		const old = { id: "old-chat", output_modalities: ["text"], kunavo: { endpoint: "chat" } };
		const filtered = { id: "filtered", output_modalities: ["audio"], kunavo: { endpoint: "chat" } };
		const media = { id: "video", output_modalities: ["video"], kunavo: { endpoint: "video" } };
		let data = [old];
		using _hook = hookFetch(() => Response.json({ data }));
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			for (const rows of [[filtered], [filtered, media], [media]]) {
				data = [old];
				await registry.refreshProvider(provider, "online");
				expect(registry.find(provider, old.id)).toBeDefined();
				data = rows;
				await registry.refreshProvider(provider, "online");
				expect(registry.getAll().filter(model => model.provider === provider)).toEqual([]);
				expect(registry.getProviderDiscoveryState(provider)).toMatchObject({ status: "empty", stale: false });
				await registry.refreshProvider(provider, "offline");
				expect(registry.find(provider, old.id)).toBeUndefined();
			}
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it.each(["kunavo", "my-gateway"])("only publishes Kunavo chat rows under %s", async providerId => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "kunavo", providerId, modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(providerId, "test-key");
		const chat = {
			id: "claude-sonnet-4-6",
			owned_by: "anthropic",
			context_length: 200000,
			kunavo: { endpoint: "chat", max_output_tokens: 64000, capabilities: ["vision", "streaming"] },
		};
		const media = { id: "video", kunavo: { endpoint: "video" } };
		let data: unknown[] = [
			chat,
			{ id: "gpt-6-2-sol", kunavo: { endpoint: "chat", capabilities: ["thinking"] } },
			media,
			{ id: "missing-metadata", output_modalities: ["text"] },
			{ id: "wrong-type", kunavo: "chat" },
			{ id: "audio", kunavo: { endpoint: "audio_music" } },
			{ id: "unsafe\nrow", kunavo: { endpoint: "chat" } },
		];
		using _hook = hookFetch(input => {
			if (String(input) !== "https://api.kunavo.com/v1/models") throw new Error("Unexpected URL");
			return Response.json({ object: "list", data });
		});
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const ids = () =>
				registry
					.getAll()
					.filter(model => model.provider === providerId)
					.map(model => model.id)
					.sort();
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([chat.id, "gpt-6-2-sol"]);
			expect(registry.find(providerId, chat.id)).toMatchObject({
				api: "openai-completions",
				contextWindow: 200000,
				maxTokens: 64000,
			});
			expect(registry.find(providerId, chat.id)).toMatchObject({ input: ["text", "image"], reasoning: false });
			expect(registry.find(providerId, "gpt-6-2-sol")).toMatchObject({
				api: "openai-completions",
				input: ["text"],
				reasoning: true,
				compat: { supportsReasoningEffort: true },
			});
			data = [chat, media];
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([chat.id]);
			data = [media];
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([]);
			expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({ status: "empty", stale: false });
			// An explicit empty list must evict a previously usable chat model.
			data = [chat];
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([chat.id]);
			data = [];
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([]);
			expect(registry.find(providerId, chat.id)).toBeUndefined();
			expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({
				status: "empty",
				stale: false,
				models: [],
			});
			await registry.refreshProvider(providerId, "offline");
			expect(ids()).toEqual([]);
			data = [{ id: "missing-metadata" }];
			await registry.refreshProvider(providerId, "online");
			expect(registry.getProviderDiscoveryState(providerId)?.error).toContain("kunavo.endpoint");
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("sends Kunavo reasoning_effort for thinking GPT models and omits it for thinking Claude models", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "kunavo";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(provider, "test-key");
		const ids = ["gpt-6-2-sol", "claude-sonnet-5"];
		const requests: Record<string, unknown>[] = [];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url === "https://api.kunavo.com/v1/models") {
				return Response.json({
					data: ids.map(id => ({ id, kunavo: { endpoint: "chat", capabilities: ["thinking"] } })),
				});
			}
			if (request.url !== "https://api.kunavo.com/v1/chat/completions") throw new Error("Unexpected URL");
			requests.push((await request.json()) as Record<string, unknown>);
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider(provider, "online");
			for (const id of ids) {
				const model = registry.find(provider, id);
				if (model?.api !== "openai-completions") throw new Error(`Missing chat model ${id}`);
				expect(model.reasoning).toBe(true);
				if (id === "gpt-6-2-sol") expect(getSupportedEfforts(model)).toContain(Effort.High);
				else expect(getSupportedEfforts(model)).toEqual([]);
				const response = await streamOpenAICompletions(
					model as Model<"openai-completions">,
					{
						messages: [
							{ role: "developer", content: "Stable policy", timestamp: Date.now() },
							{ role: "user", content: "Hello", timestamp: Date.now() },
						],
					},
					{ apiKey: "test-key", reasoning: Effort.High },
				).result();
				expect(response.stopReason).toBe("stop");
			}
			expect(requests[0]).toMatchObject({ model: ids[0], reasoning_effort: "high" });
			expect(requests[1]).toMatchObject({ model: ids[1] });
			expect(requests[1]).not.toHaveProperty("reasoning_effort");
			for (const request of requests) {
				expect((request.messages as Array<{ role: string }>).map(message => message.role)).toEqual([
					"developer",
					"user",
				]);
			}
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("saves AI API discovery with an environment reference and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "aiapi-network",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };
		expect(result.presetName).toBe("AI API (aiapi.network)");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(parsed.providers?.["aiapi-network"]).toEqual({
			baseUrl: "https://api.aiapi.network/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "AI_API_KEY",
			discovery: {
				type: "openai-models-list",
				catalogFormat: "aiapi-network",
				apiByModelPrefix: { "gpt-5": "openai-responses", "gpt-6": "openai-responses" },
			},
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(findProviderPreset("aiapi")?.id).toBe("aiapi-network");
	});

	it.each(["aiapi-network", "my-gateway"])("publishes only usable AI API text rows under %s", async providerId => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "aiapi-network", providerId, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(providerId, "test-key");
		const price_usd = { input_per_1m: 0.5, cached_input_per_1m: 0.05, cache_write_per_1m: 0.6, output_per_1m: 2 };
		const long_prompt_prices = [
			{
				above_tokens: 160000,
				price_usd: { input_per_1m: 1.5, cached_input_per_1m: 0.15, cache_write_per_1m: 1.8, output_per_1m: 6 },
			},
			{
				above_tokens: 128000,
				price_usd: { input_per_1m: 1, cached_input_per_1m: 0.1, cache_write_per_1m: 1.2, output_per_1m: 4 },
			},
		];
		const text = { type: "text", context_length: 200000, max_output_tokens: 64000, price_usd };
		const chat = {
			...text,
			id: "deepseek-v4.1-flash",
			owned_by: "DeepSeek",
			features: ["tools", "reasoning"],
			long_prompt_prices,
		};
		const image = { id: "some-image-model", type: "image", price_usd: { per_unit: 0.01, unit: "image" } };
		let data: unknown[] = [
			chat,
			{ ...text, id: "gpt-6.1-terra", owned_by: "OpenAI", features: ["tools", "reasoning", "vision"] },
			{ ...text, id: "claude-sonnet-5.6", owned_by: "Anthropic", features: ["tools", "vision"] },
			{ ...text, id: "no-feature-list", price_usd: { input_per_1m: 1, output_per_1m: 3 } },
			{ ...chat, id: "no-tools", features: ["reasoning"] },
			{ ...chat, id: "no-price", price_usd: {} },
			{ ...chat, id: "no-type", type: undefined },
			{ ...chat, id: "unsafe\nrow" },
			image,
			{ id: "text-embedding-3-small", type: "embeddings", price_usd: { input_per_1m: 0.02 } },
		];
		using _hook = hookFetch((input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url !== "https://api.aiapi.network/v1/models") throw new Error("Unexpected URL");
			expect(request.headers.get("authorization")).toBe("Bearer test-key");
			return Response.json({ object: "list", data });
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		const ids = () =>
			registry
				.getAll()
				.filter(model => model.provider === providerId)
				.map(model => model.id)
				.sort();
		try {
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual(["claude-sonnet-5.6", chat.id, "gpt-6.1-terra"]);
			const deepseek = registry.find(providerId, chat.id)!;
			expect(deepseek).toMatchObject({
				api: "openai-completions",
				input: ["text"],
				reasoning: true,
				contextWindow: 200000,
				maxTokens: 64000,
				cost: { input: 0.5, output: 2, cacheRead: 0.05, cacheWrite: 0.6 },
			});
			expect(deepseek.longContextPricing).toEqual({
				threshold: 128000,
				cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.2 },
			});
			expect(deepseek.longContextPricingTiers?.map(tier => tier.threshold)).toEqual([128000, 160000]);
			const pricedCost = (input: number) =>
				calculateCost(deepseek, {
					input,
					cacheRead: 0,
					cacheWrite: 0,
					output: 1000,
					totalTokens: input + 1000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				});
			expect(pricedCost(128000).total).toBeCloseTo((128000 * 0.5 + 1000 * 2) / 1_000_000, 9);
			expect(pricedCost(128001).total).toBeCloseTo((128001 * 1 + 1000 * 4) / 1_000_000, 9);
			expect(pricedCost(160001).total).toBeCloseTo((160001 * 1.5 + 1000 * 6) / 1_000_000, 9);
			expect(getSupportedEfforts(deepseek)).toEqual([]);
			const terra = registry.find(providerId, "gpt-6.1-terra")!;
			expect(terra).toMatchObject({ api: "openai-responses", input: ["text", "image"], reasoning: true });
			expect(getSupportedEfforts(terra)).toContain(Effort.High);
			expect(registry.find(providerId, "claude-sonnet-5.6")).toMatchObject({
				api: "anthropic-messages",
				input: ["text", "image"],
				reasoning: false,
			});
			expect(registry.find(providerId, "no-feature-list")).toBeUndefined();

			// Rows with an unknown type or price cannot prove that the last good chat model is gone.
			for (const row of [{ id: "no-type" }, { ...chat, price_usd: {} }]) {
				data = [chat];
				await registry.refreshProvider(providerId, "online");
				data = [image, row];
				await registry.refreshProvider(providerId, "online");
				expect(ids()).toEqual([chat.id]);
				expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({ status: "cached", stale: true });
			}

			// A malformed row alongside valid rows cannot prune a previously discovered model.
			data = [chat];
			await registry.refreshProvider(providerId, "online");
			data = [
				{ ...text, id: "new-model", features: ["tools"], price_usd: { input_per_1m: 0.2, output_per_1m: 0.8 } },
				{ ...chat, id: "bad-price-row", price_usd: {} },
				{ ...chat, id: "unknown-type-row", type: "hologram" },
			];
			await registry.refreshProvider(providerId, "online");
			expect(ids()).toEqual([chat.id, "new-model"]);
			const cached = readModelCache<Api>(
				providerId,
				24 * 60 * 60 * 1000,
				Date.now,
				path.join(path.dirname(modelsPath), "models.db"),
			);
			expect(cached?.dynamicModelIds ?? []).toEqual(expect.arrayContaining([chat.id, "new-model"]));

			// An explicitly excluded previously admitted row stays withheld even when another row is malformed.
			for (const excludedRow of [
				{ ...chat, type: "image" },
				{ ...chat, features: ["reasoning"] },
			]) {
				data = [chat];
				await registry.refreshProvider(providerId, "online");
				data = [
					{ ...chat, id: "partial-model", price_usd: { input_per_1m: 0.2, output_per_1m: 0.8 } },
					excludedRow,
					{ ...chat, id: "malformed-row", price_usd: {} },
				];
				await registry.refreshProvider(providerId, "online");
				expect(ids()).toEqual(["partial-model"]);
				const partialCache = readModelCache<Api>(
					providerId,
					24 * 60 * 60 * 1000,
					Date.now,
					path.join(path.dirname(modelsPath), "models.db"),
				);
				expect(partialCache?.dynamicModelIds ?? []).not.toContain(chat.id);
				expect(partialCache?.withheldModelIds ?? []).toContain(chat.id);
			}

			for (const rows of [[image], []]) {
				data = [chat];
				await registry.refreshProvider(providerId, "online");
				expect(ids()).toEqual([chat.id]);
				data = rows;
				await registry.refreshProvider(providerId, "online");
				expect(ids()).toEqual([]);
				expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({ status: "empty", stale: false });
				await registry.refreshProvider(providerId, "offline");
				expect(ids()).toEqual([]);
			}
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("rejects cached mixed rows from a generic models list when switching to AI API offline", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "my-gateway";
		await addApiCompatibleProvider({ preset: "aiapi-network", providerId: provider, modelsPath });
		const original = await Bun.file(modelsPath).text();
		const generic = YAML.parse(original) as { providers: Record<string, { discovery: Record<string, unknown> }> };
		delete generic.providers[provider]!.discovery.catalogFormat;
		await Bun.write(modelsPath, JSON.stringify(generic));
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(provider, "test-key");
		let requests = 0;
		using _hook = hookFetch(() => {
			requests++;
			return Response.json({ data: [{ id: "some-image-model", type: "image" }] });
		});
		const open = () => new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		let registry = open();
		try {
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, "some-image-model")).toBeDefined();
			await registry.dispose();
			await Bun.write(modelsPath, original);
			registry = open();
			await registry.refreshProvider(provider, "offline");
			expect(registry.find(provider, "some-image-model")).toBeUndefined();
			expect(requests).toBe(1);
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("sends AI API tool calls on the transport of each model family", async () => {
		const modelsPath = await tempModelsPath();
		const provider = "aiapi-network";
		await addApiCompatibleProvider({ preset: provider, modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey(provider, "test-key");
		const row = { type: "text", features: ["tools", "reasoning"], price_usd: { input_per_1m: 1, output_per_1m: 2 } };
		const requests: { url: string; body: Record<string, unknown> }[] = [];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url === "https://api.aiapi.network/v1/models") {
				return Response.json({
					data: ["deepseek-v4.1-flash", "gpt-6.1-terra", "claude-sonnet-5.6"].map(id => ({ ...row, id })),
				});
			}
			requests.push({ url: request.url, body: (await request.json()) as Record<string, unknown> });
			const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read" };
			const args = '{"path":"a.txt"}';
			if (request.url.endsWith("/messages")) {
				const block = { type: "tool_use", id: "call_1", name: "read", input: {} };
				const usage = { input_tokens: 1, output_tokens: 1 };
				const events = [
					{ type: "message_start", message: { id: "msg_1", role: "assistant", content: [], usage } },
					{ type: "content_block_start", index: 0, content_block: block },
					{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
					{ type: "message_stop" },
				];
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			const events = request.url.endsWith("/responses")
				? [
						{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
						{ type: "response.output_item.done", output_index: 0, item: { ...call, arguments: args } },
						{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
					]
				: [
						{
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call_1",
												type: "function",
												function: { name: "read", arguments: args },
											},
										],
									},
									finish_reason: "tool_calls",
								},
							],
						},
					];
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "Content-Type": "text/event-stream" },
			});
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider(provider, "online");
			const context = {
				messages: [{ role: "user" as const, content: "Read a.txt", timestamp: Date.now() }],
				tools: [
					{
						name: "read",
						description: "Read a file",
						parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
					},
				],
			};
			const options = { apiKey: "test-key", reasoning: Effort.High, maxTokens: 512 };
			const chat = registry.find(provider, "deepseek-v4.1-flash") as Model<"openai-completions">;
			const gpt = registry.find(provider, "gpt-6.1-terra") as Model<"openai-responses">;
			const claude = registry.find(provider, "claude-sonnet-5.6") as Model<"anthropic-messages">;
			for (const response of [
				await streamOpenAICompletions(chat, context, options).result(),
				await streamOpenAIResponses(gpt, context, options).result(),
				await streamAnthropic(claude, context, { apiKey: "test-key", maxTokens: 512 }).result(),
			]) {
				expect(response.stopReason).toBe("toolUse");
				expect(response.content).toMatchObject([{ type: "toolCall", name: "read", arguments: { path: "a.txt" } }]);
			}
			expect(requests.map(request => request.url)).toEqual([
				"https://api.aiapi.network/v1/chat/completions",
				"https://api.aiapi.network/v1/responses",
				"https://api.aiapi.network/v1/messages",
			]);
			expect(requests[0]!.body).toMatchObject({ model: chat.id, max_tokens: 512 });
			expect(requests[0]!.body).not.toHaveProperty("reasoning_effort");
			expect(requests[1]!.body).toMatchObject({
				model: gpt.id,
				max_output_tokens: 512,
				reasoning: { effort: "high" },
			});
			expect(requests[2]!.body).toMatchObject({ model: claude.id, max_tokens: 512, tools: [{ name: "read" }] });
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("adds Xindu with automatic chat discovery, Claude prefix routing, and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "xindu",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const rawText = await Bun.file(modelsPath).text();
		const parsed = YAML.parse(rawText) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("xindu");
		expect(result.presetName).toBe("Xindu");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.xindu).toEqual({
			baseUrl: "https://xindu.xyz/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "XINDU_API_KEY",
			discovery: {
				type: "openai-models-list",
				apiByModelPrefix: {
					claude: "openai-completions",
					"anthropic/claude": "openai-completions",
				},
			},
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(findProviderPreset("xindu-xyz")?.id).toBe("xindu");
		await expect(addApiCompatibleProvider({ preset: "xindu", models: ["custom"], modelsPath })).rejects.toThrow(
			"discovers models automatically",
		);
	});

	it("adds Flatkey with automatic chat discovery and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "flatkey",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("flatkey");
		expect(result.presetName).toBe("Flatkey");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.flatkey).toEqual({
			baseUrl: "https://router.flatkey.ai/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "FLATKEY_API_KEY",
			discovery: {
				type: "openai-models-list",
				apiByModelPrefix: { claude: "openai-completions" },
			},
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(findProviderPreset("flatkey-ai")?.id).toBe("flatkey");
	});

	it("adds Voight with automatic discovery and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "voight",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("voight");
		expect(result.presetName).toBe("Voight");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.voight).toEqual({
			baseUrl: "https://gateway.voight.xyz/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "VOIGHT_API_KEY",
			discovery: { type: "openai-models-list" },
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(findProviderPreset("voight-xyz")?.id).toBe("voight");
	});

	it("adds OakLM with automatic discovery and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "oaklm",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("oaklm");
		expect(result.presetName).toBe("OakLM");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.oaklm).toEqual({
			baseUrl: "https://api.oaklm.com/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "OAKLM_API_KEY",
			discovery: { type: "openai-models-list" },
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
	});

	it("adds Wafer with automatic discovery and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "wafer",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("wafer");
		expect(result.presetName).toBe("Wafer");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(parsed.providers?.wafer).toEqual({
			baseUrl: "https://pass.wafer.ai/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "WAFER_API_KEY",
			discovery: { type: "openai-models-list" },
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
		});
		expect(findProviderPreset("wafer-ai")?.id).toBe("wafer");
	});

	it("adds GMI Cloud with automatic discovery and no pinned model IDs", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "gmicloud",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as { providers?: Record<string, unknown> };

		expect(result.providerId).toBe("gmicloud");
		expect(result.presetName).toBe("GMI Cloud");
		expect(result.modelIds).toEqual([]);
		expect(result.credentialSource).toBe("env");
		const provider = parsed.providers?.gmicloud as {
			compat?: Record<string, unknown>;
			modelOverrides?: Record<string, unknown>;
		};
		expect(provider).toMatchObject({
			baseUrl: "https://api.gmi-serving.com/v1",
			api: "openai-completions",
			auth: "apiKey",
			apiKeyEnv: "GMI_API_KEY",
			discovery: {
				type: "openai-models-list",
				apiByModelPrefix: {
					claude: "openai-completions",
					"anthropic/claude": "openai-completions",
					"openai/gpt-6.2": "openai-responses",
					"openai/gpt-6.3": "openai-responses",
				},
			},
			compat: { supportsStore: false, maxTokensField: "max_tokens" },
			modelOverrides: {
				"openai/gpt-5.5": {
					compat: { supportsDeveloperRole: true, maxTokensField: "max_completion_tokens" },
				},
				"stepfun-ai/Step-5": {
					reasoning: true,
					compat: {
						supportsReasoningEffort: true,
						reasoningEffortMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
					},
				},
			},
		});
		expect(provider.compat).toEqual({ supportsStore: false, maxTokensField: "max_tokens" });
		expect(provider.modelOverrides?.["Qwen/Qwen4-Max"]).toEqual({
			compat: { maxTokensField: "max_completion_tokens" },
		});
		expect(provider.modelOverrides?.["deepseek-ai/DeepSeek-V4.1-Flash"]).not.toMatchObject({
			compat: { maxTokensField: "max_completion_tokens" },
		});
		expect(findProviderPreset("gmi")?.id).toBe("gmicloud");
		expect(findProviderPreset("gmi-cloud")?.id).toBe("gmicloud");
	});

	it("discovers GMI Cloud models and sends authenticated streaming tool calls and errors", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "gmicloud", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("gmicloud", "test-key");
		const requests: { url: string; authorization: string | null; body?: Record<string, unknown> }[] = [];
		let rejectChat = false;
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const authorization = request.headers.get("authorization");
			if (request.url === "https://api.gmi-serving.com/v1/models") {
				requests.push({ url: request.url, authorization });
				return Response.json({
					object: "list",
					data: [
						{ id: "deepseek-ai/DeepSeek-R1", object: "model" },
						{ id: "meta-llama/Llama-3.3-70B-Instruct", object: "model" },
						{ id: "anthropic/claude-sonnet-4.6", object: "model" },
						{ id: "openai/gpt-5.5", object: "model" },
						{ id: "stepfun-ai/Step-5", object: "model" },
						{ id: "Qwen/Qwen4-Max", object: "model" },
					],
				});
			}
			if (request.url !== "https://api.gmi-serving.com/v1/chat/completions") {
				throw new Error(`Unexpected URL: ${request.url}`);
			}
			requests.push({ url: request.url, authorization, body: (await request.json()) as Record<string, unknown> });
			if (rejectChat) {
				return Response.json({ error: { message: "Invalid API key" } }, { status: 401 });
			}
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n' +
					'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
					"data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider("gmicloud", "online");
			const context = {
				systemPrompt: ["Be brief."],
				messages: [
					{ role: "developer" as const, content: "Follow the workspace rules.", timestamp: Date.now() },
					{ role: "user" as const, content: "Read a.txt", timestamp: Date.now() },
				],
				tools: [
					{
						name: "read",
						description: "Read a file",
						parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
					},
				],
			};
			const options = { apiKey: "test-key", reasoning: Effort.High, maxTokens: 512 };

			for (const id of [
				"deepseek-ai/DeepSeek-R1",
				"meta-llama/Llama-3.3-70B-Instruct",
				"anthropic/claude-sonnet-4.6",
				"openai/gpt-5.5",
				"stepfun-ai/Step-5",
				"Qwen/Qwen4-Max",
			]) {
				const model = registry.find("gmicloud", id) as Model<"openai-completions">;
				expect(model.api).toBe("openai-completions");
				const response = await streamOpenAICompletions(model, context, options).result();
				expect(response.stopReason).toBe("toolUse");
				expect(response.content).toMatchObject([
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
				]);
				const body = requests.at(-1)!.body!;
				const usesMaxCompletionTokens =
					id === "anthropic/claude-sonnet-4.6" || id === "openai/gpt-5.5" || id === "Qwen/Qwen4-Max";
				expect(body).toMatchObject(
					usesMaxCompletionTokens
						? { model: id, stream: true, max_completion_tokens: 512 }
						: { model: id, stream: true, max_tokens: 512 },
				);
				expect(body).not.toHaveProperty(usesMaxCompletionTokens ? "max_tokens" : "max_completion_tokens");
				expect(body.tools).toMatchObject([{ type: "function", function: { name: "read" } }]);
				const messages = body.messages as { role: string; content: unknown }[];
				expect(body).not.toHaveProperty("store");
				if (id === "openai/gpt-5.5") {
					expect(messages[0]?.role).toBe("developer");
					expect(messages).toContainEqual({
						role: "developer",
						content: "Follow the workspace rules.",
					});
					expect(body).not.toHaveProperty("reasoning_effort");
				} else if (id === "stepfun-ai/Step-5") {
					expect(messages[0]?.role).toBe("system");
					expect(messages).toContainEqual({ role: "user", content: "Follow the workspace rules." });
					expect(body.reasoning_effort).toBe("high");
				} else {
					expect(messages[0]?.role).toBe("system");
					expect(messages).toContainEqual({ role: "user", content: "Follow the workspace rules." });
					expect(body).not.toHaveProperty("reasoning_effort");
				}
			}

			rejectChat = true;
			const model = registry.find("gmicloud", "deepseek-ai/DeepSeek-R1") as Model<"openai-completions">;
			const failed = await streamOpenAICompletions(model, context, options).result();
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("Invalid API key");
			expect(requests.map(request => request.authorization)).toEqual(requests.map(() => "Bearer test-key"));
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("routes GMI Cloud GPT-6.2 and GPT-6.3 tool calls through the Responses API", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "gmicloud", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("gmicloud", "test-key");
		const ids = ["openai/gpt-6.2-sol", "openai/gpt-6.2-astra", "openai/gpt-6.3-astra"];
		const requests: { url: string; body: Record<string, unknown> }[] = [];
		const events = [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" },
			},
			{
				type: "response.function_call_arguments.delta",
				output_index: 0,
				item_id: "fc_1",
				delta: '{"path":"a.txt"}',
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "read",
					arguments: '{"path":"a.txt"}',
				},
			},
			{ type: "response.completed", response: { id: "resp_1", status: "completed" } },
		];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			if (request.url === "https://api.gmi-serving.com/v1/models") {
				return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
			}
			requests.push({ url: request.url, body: (await request.json()) as Record<string, unknown> });
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "Content-Type": "text/event-stream" },
			});
		});
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider("gmicloud", "online");
			for (const id of ids) {
				const model = registry.find("gmicloud", id) as Model<"openai-responses">;
				expect(model.api).toBe("openai-responses");
				const response = await streamOpenAIResponses(
					model,
					{
						messages: [{ role: "user", content: "Read a.txt", timestamp: Date.now() }],
						tools: [
							{
								name: "read",
								description: "Read a file",
								parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
							},
						],
					},
					{ apiKey: "test-key", reasoning: Effort.High, maxTokens: 512 },
				).result();
				expect(response.stopReason).toBe("toolUse");
				expect(response.content).toMatchObject([{ type: "toolCall", name: "read", arguments: { path: "a.txt" } }]);
				expect(requests.at(-1)!.url).toBe("https://api.gmi-serving.com/v1/responses");
				expect(requests.at(-1)!.body).toMatchObject({
					model: id,
					max_output_tokens: 512,
					reasoning: { effort: "high" },
					tools: [{ type: "function", name: "read" }],
				});
			}
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it("applies documented GMI Cloud model limits and effort levels", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "gmicloud", modelsPath });
		const auth = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		auth.setRuntimeApiKey("gmicloud", "test-key");
		const claudeIds = [
			"anthropic/claude-haiku-4.5",
			"anthropic/claude-opus-4.1",
			"anthropic/claude-opus-4.5",
			"anthropic/claude-opus-4.6",
			"anthropic/claude-opus-4.7",
			"anthropic/claude-sonnet-4",
			"anthropic/claude-sonnet-4.5",
			"anthropic/claude-sonnet-4.6",
		];
		using _hook = hookFetch(async () =>
			Response.json({
				object: "list",
				data: [...claudeIds, "MiniMaxAI/MiniMax-M4"].map(id => ({ id, object: "model" })),
			}),
		);
		const registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await registry.refreshProvider("gmicloud", "online");
			for (const id of claudeIds) {
				const model = registry.find("gmicloud", id) as Model<"openai-completions">;
				expect(model.api).toBe("openai-completions");
				expect(model.compat?.maxTokensField).toBe("max_completion_tokens");
			}
			expect(getSupportedEfforts(registry.find("gmicloud", "MiniMaxAI/MiniMax-M4")!)).toEqual([
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
				Effort.Max,
			]);
		} finally {
			await registry.dispose();
			auth.close();
		}
	});

	it.each([
		"xindu",
		"custom-xindu-gateway",
	])("filters mixed supported_endpoint_types catalogs and keeps Claude rows on Chat Completions under %s", async providerId => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "xindu", providerId, modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(providerId, "sk-xindu-test");
		let catalogData: unknown[] = [
			{ id: "gpt-5.4", object: "model", owned_by: "openai", supported_endpoint_types: ["openai"] },
			{
				id: "claude-sonnet-4-6",
				object: "model",
				owned_by: "anthropic",
				context_length: 200000,
				max_output_tokens: 64000,
				supported_endpoint_types: ["openai", "anthropic"],
			},
			{
				id: "anthropic/claude-opus-4-6",
				object: "model",
				owned_by: "anthropic",
				supported_endpoint_types: ["OPENAI-COMPLETIONS"],
			},
			{
				id: "claude-haiku-4-5",
				object: "model",
				owned_by: "anthropic",
				supported_endpoint_types: ["anthropic"],
			},
			{
				id: "claude-opus-4-7",
				object: "model",
				owned_by: "anthropic",
				supported_endpoint_types: ["openai-responses", "anthropic"],
			},
			{ id: "deepseek-v3.2", object: "model", owned_by: "deepseek", supported_endpoint_types: [] },
			{ id: "qwen3-coder", object: "model", owned_by: "alibaba" },
			{ id: "sora-2", object: "model", owned_by: "openai", supported_endpoint_types: ["openai-video"] },
			{ id: "mj-v6.1", object: "model", owned_by: "midjourney", supported_endpoint_types: ["midjourney"] },
			{ id: "suno-v4", object: "model", owned_by: "suno", supported_endpoint_types: ["suno"] },
			{ id: "bge-reranker-v2-m3", object: "model", owned_by: "baai", supported_endpoint_types: ["rerank"] },
			{
				id: "text-embedding-3-large",
				object: "model",
				owned_by: "openai",
				supported_endpoint_types: ["embeddings"],
			},
		];
		const seenDiscoveryRedirects: Array<RequestInit["redirect"]> = [];
		const completionBodies: Record<string, unknown>[] = [];
		using _hook = hookFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "https://xindu.xyz/v1/models") {
				seenDiscoveryRedirects.push(init?.redirect);
				return Response.json({ object: "list", data: catalogData });
			}
			if (url === "https://xindu.xyz/v1/chat/completions") {
				const request = input instanceof Request ? new Request(input, init) : new Request(url, init);
				completionBodies.push((await request.json()) as Record<string, unknown>);
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		});
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const discoveredIds = () =>
				registry
					.getAll()
					.filter(model => model.provider === providerId)
					.map(model => model.id)
					.sort();

			await registry.refreshProvider(providerId, "online");
			expect(seenDiscoveryRedirects[0]).toBe("manual");
			expect(discoveredIds()).toEqual([
				"anthropic/claude-opus-4-6",
				"claude-haiku-4-5",
				"claude-opus-4-7",
				"claude-sonnet-4-6",
				"deepseek-v3.2",
				"gpt-5.4",
				"qwen3-coder",
			]);

			const claudeDirect = registry.find(providerId, "claude-sonnet-4-6");
			const claudeNamespaced = registry.find(providerId, "anthropic/claude-opus-4-6");
			expect(claudeDirect).toMatchObject({
				api: "openai-completions",
				contextWindow: 200000,
				maxTokens: 64000,
			});
			expect(claudeNamespaced?.api).toBe("openai-completions");
			expect(registry.find(providerId, "claude-haiku-4-5")?.api).toBe("anthropic-messages");
			// A Claude row advertising Responses and Anthropic but not Chat Completions
			// must not keep the completions-prefix route: the OpenAI Completions adapter
			// posts to `/chat/completions`, which the row does not advertise.
			expect(registry.find(providerId, "claude-opus-4-7")?.api).toBe("anthropic-messages");
			expect(registry.find(providerId, "sora-2")).toBeUndefined();
			expect(registry.find(providerId, "mj-v6.1")).toBeUndefined();
			expect(registry.find(providerId, "text-embedding-3-large")).toBeUndefined();

			const streamResult = await streamOpenAICompletions(
				claudeDirect as Model<"openai-completions">,
				{
					messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
				},
				{ apiKey: "sk-xindu-test", maxTokens: 256 },
			).result();
			expect(streamResult.stopReason).toBe("stop");
			expect(completionBodies).toHaveLength(1);
			expect(completionBodies[0]).toMatchObject({
				model: "claude-sonnet-4-6",
				max_tokens: 256,
			});
			expect(completionBodies[0]).not.toHaveProperty("max_completion_tokens");
			expect(completionBodies[0]).not.toHaveProperty("store");

			// A catalog containing only valid media/embedding rows retires stale chat models cleanly.
			catalogData = [
				{ id: "sora-2", object: "model", owned_by: "openai", supported_endpoint_types: ["openai-video"] },
				{
					id: "text-embedding-3-large",
					object: "model",
					owned_by: "openai",
					supported_endpoint_types: ["embeddings"],
				},
			];
			await registry.refreshProvider(providerId, "online");
			expect(discoveredIds()).toEqual([]);
			expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({
				status: "empty",
				stale: false,
				models: [],
			});

			// A malformed/unsafe row alongside media must still surface a discovery error instead of silent empty success.
			catalogData = [
				{ id: "sora-2", object: "model", supported_endpoint_types: ["openai-video"] },
				{ id: "unsafe\nrow", object: "model", supported_endpoint_types: ["openai"] },
			];
			await registry.refreshProvider(providerId, "online");
			expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({
				status: "unavailable",
			});
			expect(registry.getProviderDiscoveryState(providerId)?.error).toContain("returned no models");
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("retires a dynamic chat row downgraded to embedding-only while other chat rows remain", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "xindu";
		await addApiCompatibleProvider({ preset: "xindu", providerId, modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(providerId, "sk-xindu-test");
		let catalogData: unknown[] = [
			{ id: "gpt-5.4", object: "model", supported_endpoint_types: ["openai"] },
			{ id: "deepseek-v3.2", object: "model" },
		];
		using _hook = hookFetch(input => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== "https://xindu.xyz/v1/models") throw new Error(`Unexpected URL: ${url}`);
			return Response.json({ object: "list", data: catalogData });
		});
		const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			const discoveredIds = () =>
				registry
					.getAll()
					.filter(model => model.provider === providerId)
					.map(model => model.id)
					.sort();
			await registry.refreshProvider(providerId, "online");
			expect(discoveredIds()).toEqual(["deepseek-v3.2", "gpt-5.4"]);

			// The refresh still publishes gpt-5.4 but explicitly advertises only an
			// embeddings endpoint for deepseek-v3.2. The previously discovered chat
			// row must be retired even though the catalog is not empty.
			catalogData = [
				{ id: "gpt-5.4", object: "model", supported_endpoint_types: ["openai"] },
				{ id: "deepseek-v3.2", object: "model", supported_endpoint_types: ["embeddings"] },
			];
			await registry.refreshProvider(providerId, "online");
			expect(discoveredIds()).toEqual(["gpt-5.4"]);
			expect(registry.getProviderDiscoveryState(providerId)).toMatchObject({ status: "ok", stale: false });
		} finally {
			await registry.dispose();
			authStorage.close();
		}
	});

	it("filters non-chat supported_endpoint_types and blocks cross-origin redirects in probeOpenAIModelsList", async () => {
		const seenRequests: Array<{ url: string; redirect?: RequestInit["redirect"]; auth: string | null }> = [];
		let redirectTarget: string | null = "/v1/models";

		using _hook = hookFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const headers = new Headers(init?.headers);
			seenRequests.push({
				url,
				redirect: init?.redirect,
				auth: headers.get("authorization"),
			});
			if (url === "https://gateway.example.com/legacy/v1/models" && redirectTarget) {
				return new Response(null, {
					status: 308,
					headers: { Location: redirectTarget },
				});
			}
			if (url === "https://gateway.example.com/v1/models") {
				return Response.json({
					object: "list",
					data: [
						{ id: "gpt-5.4", supported_endpoint_types: ["openai"] },
						{
							id: "claude-sonnet-4-6",
							owned_by: "anthropic",
							supported_endpoint_types: ["openai", "anthropic"],
						},
						{
							id: "claude-opus-4-6",
							owned_by: "anthropic",
							supported_endpoint_types: ["anthropic"],
						},
						{ id: "sora-2", supported_endpoint_types: ["openai-video"] },
						{ id: "mj-v6", supported_endpoint_types: ["midjourney"] },
						{ id: "text-embedding-3-large", supported_endpoint_types: ["embeddings"] },
					],
				});
			}
			throw new Error(`Unexpected request to ${url}`);
		});

		const sameOrigin = await probeOpenAIModelsList({
			baseUrl: "https://gateway.example.com/legacy",
			apiKey: "sk-probe-secret",
		});
		expect(sameOrigin.models).toEqual(["claude-opus-4-6", "claude-sonnet-4-6", "gpt-5.4"]);
		expect(seenRequests).toEqual([
			{
				url: "https://gateway.example.com/legacy/v1/models",
				redirect: "manual",
				auth: "Bearer sk-probe-secret",
			},
			{
				url: "https://gateway.example.com/v1/models",
				redirect: "manual",
				auth: "Bearer sk-probe-secret",
			},
		]);

		for (const blockedTarget of [
			"https://evil.example.com/v1/models",
			"http://gateway.example.com/v1/models",
			"https://gateway.example.com:8443/v1/models",
		]) {
			seenRequests.length = 0;
			redirectTarget = blockedTarget;
			let caught: Error | undefined;
			try {
				await probeOpenAIModelsList({
					baseUrl: "https://gateway.example.com/legacy",
					apiKey: "sk-probe-secret",
				});
			} catch (error) {
				caught = error as Error;
			}
			expect(caught?.message).toContain("cross-origin redirects are not allowed");
			expect(caught?.message).not.toContain("sk-probe-secret");
			expect(seenRequests).toHaveLength(1);
			expect(seenRequests[0]?.url).toBe("https://gateway.example.com/legacy/v1/models");
		}
	});

	it("adds LLMTR with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "llmtr", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.llmtr;

		expect(result.providerId).toBe("llmtr");
		expect(result.presetName).toBe("LLMTR");
		expect(provider).toMatchObject({
			baseUrl: "https://llmtr.com/v1",
			api: "openai-completions",
			apiKeyEnv: "LLMTR_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("llmtr-com")?.id).toBe("llmtr");
	});

	it("adds WorldRouter with automatic discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "worldrouter", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.worldrouter;

		expect(result.providerId).toBe("worldrouter");
		expect(result.presetName).toBe("WorldRouter");
		expect(provider).toMatchObject({
			baseUrl: "https://inference-api.worldrouter.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "WORLDROUTER_API_KEY",
			discovery: { type: "openai-models-list" },
		});
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
	});

	it("adds Morse with a seeded vendor/model list", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "morse", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{
						id: string;
						input?: string[];
						reasoning?: boolean;
						compat?: { reasoningEffortMap?: Record<string, string> };
					}>;
				}
			>;
		};
		const provider = parsed.providers?.morse;
		const seeded = [
			"deepseek/deepseek-v4.1-flash",
			"z-ai/glm-5.3",
			"deepseek-ai/deepseek-v4.1-flash-uncensored",
			"z-ai/glm-5.3-uncensored",
			"google/gemma-4-26b-a4b-uncensored",
			"moonshotai/kimi-k3.1-pro-uncensored",
		];

		expect(result.providerId).toBe("morse");
		expect(result.presetName).toBe("Morse");
		expect(provider).toMatchObject({
			baseUrl: "https://inference.trymorse.ai/v1",
			api: "openai-completions",
			apiKeyEnv: "MORSE_API_KEY",
			compat: {
				supportsStore: false,
				supportsDeveloperRole: true,
				supportsReasoningEffort: true,
				reasoningContentField: "reasoning_content",
			},
		});
		expect(provider?.discovery).toBeUndefined();
		expect(result.modelIds).toEqual(seeded);
		expect(provider?.models?.map(model => model.id)).toEqual(seeded);
		// Image input follows the catalog's `input_modalities` for the seeded ids.
		expect(provider?.models?.find(model => model.id === "google/gemma-4-26b-a4b-uncensored")?.input).toEqual([
			"text",
			"image",
		]);
		expect(provider?.models?.find(model => model.id === "z-ai/glm-5.3")?.input).toBeUndefined();
		expect(provider?.models?.find(model => model.id === "z-ai/glm-5.3")).toMatchObject({
			reasoning: true,
			compat: { reasoningEffortMap: { low: "low", high: "high", max: "max" } },
		});
		expect(
			provider?.models?.find(model => model.id === "deepseek/deepseek-v4.1-flash")?.compat?.reasoningEffortMap,
		).toEqual({ minimal: "none", low: "low", high: "high", max: "max" });
		expect(findProviderPreset("trymorse")?.id).toBe("morse");
	});

	it("loads the generated Morse config with catalog reasoning efforts and image input", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "morse", modelsPath });
		// Rows shaped like https://inference.trymorse.ai/v1/models: `reasoning_efforts`
		// is a list of strings, and `none` is the reasoning-off value.
		const catalog = [
			{
				id: "deepseek/deepseek-v4.1-flash",
				object: "model",
				type: "chat",
				input_modalities: ["text", "image"],
				reasoning_efforts: ["none", "low", "high", "max"],
			},
			{ id: "z-ai/glm-5.3", object: "model", type: "chat", reasoning_efforts: ["low", "high", "max"] },
			{
				id: "google/gemma-4-26b-a4b-uncensored",
				object: "model",
				type: "chat",
				input_modalities: ["text", "image"],
				reasoning_efforts: ["high"],
			},
			{
				id: "example/discovered-only",
				object: "model",
				type: "chat",
				input_modalities: ["text", "image"],
				reasoning_efforts: ["none", "low", "high"],
			},
		];
		const previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("morse", "test-key");
		try {
			using _hook = hookFetch(input => {
				const url = String(input);
				if (url !== "https://inference.trymorse.ai/v1/models") throw new Error(`Unexpected URL: ${url}`);
				return new Response(JSON.stringify({ object: "list", data: catalog }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refresh();
			const deepseek = registry.find("morse", "deepseek/deepseek-v4.1-flash");
			const glm = registry.find("morse", "z-ai/glm-5.3");
			const gemma = registry.find("morse", "google/gemma-4-26b-a4b-uncensored");
			const discoveredOnly = registry.find("morse", "example/discovered-only");
			if (!deepseek || !glm || !gemma || !discoveredOnly) throw new Error("Expected Morse models to load");

			// `none` is offered as the lowest level and sent as `none`.
			expect(getSupportedEfforts(deepseek)).toEqual([Effort.Minimal, Effort.Low, Effort.High, Effort.Max]);
			expect(deepseek.compat).toMatchObject({
				supportsReasoningEffort: true,
				reasoningEffortMap: { minimal: "none", low: "low", high: "high", max: "max" },
			});
			expect(getSupportedEfforts(glm)).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(getSupportedEfforts(gemma)).toEqual([Effort.High]);
			expect(getSupportedEfforts(discoveredOnly)).toEqual([Effort.Minimal, Effort.Low, Effort.High]);
			expect(clampThinkingLevelForModel(glm, Effort.Medium)).not.toBe(Effort.Medium);
			expect(gemma.input).toEqual(["text", "image"]);
			expect(glm.input).toEqual(["text"]);
		} finally {
			authStorage.close();
			if (previousPresetRegistryDisabled === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
			else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		}
	});

	it("keeps seeded Morse image input and fallback reasoning metadata when discovery fails", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "morse", modelsPath });
		const previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("morse", "test-key");
		try {
			using _hook = hookFetch(() => new Response("unavailable", { status: 503 }));
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refresh();
			const deepseek = registry.find("morse", "deepseek/deepseek-v4.1-flash");
			const glm = registry.find("morse", "z-ai/glm-5.3");
			const glmUncensored = registry.find("morse", "z-ai/glm-5.3-uncensored");
			const gemma = registry.find("morse", "google/gemma-4-26b-a4b-uncensored");
			const kimi = registry.find("morse", "moonshotai/kimi-k3.1-pro-uncensored");
			if (!deepseek || !glm || !glmUncensored || !gemma || !kimi) {
				throw new Error("Expected seeded Morse models to load");
			}
			expect(deepseek.input).toEqual(["text", "image"]);
			expect(gemma.input).toEqual(["text", "image"]);
			expect(kimi.input).toEqual(["text", "image"]);
			// Fallback effort levels match Morse's catalog instead of an unrelated bundled reference.
			expect(getSupportedEfforts(deepseek)).toEqual([Effort.Minimal, Effort.Low, Effort.High, Effort.Max]);
			expect(getSupportedEfforts(glm)).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(getSupportedEfforts(glmUncensored)).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(getSupportedEfforts(gemma)).toEqual([Effort.High]);
			expect(getSupportedEfforts(kimi)).toEqual([Effort.Minimal, Effort.Low, Effort.High, Effort.Max]);
			expect(clampThinkingLevelForModel(glm, Effort.Medium)).toBe(Effort.Low);
			expect(deepseek.compat).toMatchObject({
				reasoningEffortMap: { minimal: "none", low: "low", high: "high", max: "max" },
			});
		} finally {
			authStorage.close();
			if (previousPresetRegistryDisabled === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
			else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		}
	});

	it("keeps discovered Morse reasoning maps authoritative over seeded fallback metadata", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "morse", modelsPath });
		const catalog = [
			{
				id: "deepseek/deepseek-v4.1-flash",
				object: "model",
				type: "chat",
				reasoning_efforts: ["none", "low", "high"],
			},
			{ id: "z-ai/glm-5.3", object: "model", type: "chat", reasoning_efforts: ["low", "high"] },
		];
		const previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("morse", "test-key");
		try {
			using _hook = hookFetch(() =>
				Response.json({ object: "list", data: catalog }, { headers: { "Content-Type": "application/json" } }),
			);
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refresh();
			const deepseek = registry.find("morse", "deepseek/deepseek-v4.1-flash");
			const glm = registry.find("morse", "z-ai/glm-5.3");
			if (!deepseek || !glm) throw new Error("Expected Morse models to load");
			expect(getSupportedEfforts(deepseek)).toEqual([Effort.Minimal, Effort.Low, Effort.High]);
			expect(deepseek.compat).toMatchObject({
				reasoningEffortMap: { minimal: "none", low: "low", high: "high" },
			});
			expect(getSupportedEfforts(glm)).toEqual([Effort.Low, Effort.High]);
			expect(glm.compat).toMatchObject({ reasoningEffortMap: { low: "low", high: "high" } });
		} finally {
			authStorage.close();
			if (previousPresetRegistryDisabled === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
			else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		}
	});

	it("preserves the developer role on the Morse wire path", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "morse", modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("morse", "test-key");
		const ids = ["z-ai/glm-5.3", "example/discovered-only"];
		const requests: Record<string, unknown>[] = [];
		try {
			using _hook = hookFetch(async (input, init) => {
				const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
				if (request.url === "https://inference.trymorse.ai/v1/models") {
					return Response.json({
						object: "list",
						data: [
							{ id: ids[0], type: "chat", reasoning_efforts: ["low", "high", "max"] },
							{
								id: ids[1],
								type: "chat",
								input_modalities: ["text"],
								reasoning_efforts: ["low", "high"],
							},
						],
					});
				}
				if (request.url !== "https://inference.trymorse.ai/v1/chat/completions") {
					throw new Error(`Unexpected URL: ${request.url}`);
				}
				requests.push((await request.json()) as Record<string, unknown>);
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			});
			const registry = new ModelRegistry(authStorage, modelsPath, Settings.isolated(), { automaticRefresh: false });
			try {
				await registry.refreshProvider("morse", "online");
				for (const id of ids) {
					const model = registry.find("morse", id);
					if (model?.api !== "openai-completions") throw new Error(`Missing chat model ${id}`);
					const response = await streamOpenAICompletions(
						model as Model<"openai-completions">,
						{
							messages: [
								{ role: "developer", content: "Stable policy", timestamp: Date.now() },
								{ role: "user", content: "Hello", timestamp: Date.now() },
							],
						},
						{ apiKey: "test-key", reasoning: Effort.High },
					).result();
					expect(response.stopReason).toBe("stop");
				}
				expect(requests).toHaveLength(ids.length);
				for (const request of requests) {
					expect((request.messages as Array<{ role: string }>).map(message => message.role)).toEqual([
						"developer",
						"user",
					]);
				}
			} finally {
				await registry.dispose();
			}
		} finally {
			authStorage.close();
		}
	});

	it("adds Impact Relay with automatic discovery and Claude ids pinned to Chat Completions", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({ preset: "impact-relay", modelsPath });
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<
				string,
				{
					baseUrl?: string;
					api?: string;
					apiKeyEnv?: string;
					discovery?: unknown;
					compat?: Record<string, unknown>;
					models?: Array<{ id: string }>;
				}
			>;
		};
		const provider = parsed.providers?.["impact-relay"];

		expect(result.providerId).toBe("impact-relay");
		expect(result.presetName).toBe("Impact Relay");
		expect(provider).toMatchObject({
			baseUrl: "https://api.impact-relay.com/v1",
			api: "openai-completions",
			apiKeyEnv: "IMPACT_API_KEY",
			discovery: { type: "openai-models-list", apiByModelPrefix: { claude: "openai-completions" } },
		});
		expect(provider?.compat).toBeUndefined();
		expect(result.modelIds).toEqual([]);
		expect(formatProviderSetupResult(result)).toContain("Models: discovered automatically");
		expect(provider?.models).toBeUndefined();
		expect(findProviderPreset("impactrelay")?.id).toBe("impact-relay");
	});

	it.each(["impact-relay", "relay-alt"])("applies Impact Relay discovery under %s", async providerId => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "impact-relay", providerId, modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey(providerId, "test-key");
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url !== "https://api.impact-relay.com/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const pricing = {
				unit: "usd_per_1m_tokens",
				input: 0.1,
				output: 0.5,
				cached_input: 0.005,
				cache_write: 0.125,
			};
			// Row shapes copied from the live catalog: Claude rows carry
			// `owned_by: anthropic`, which auto-detection maps to Anthropic Messages.
			return new Response(
				JSON.stringify({
					object: "list",
					data: [
						{ id: "gpt-6.2-sol", object: "model", owned_by: "openai", pricing },
						{ id: "claude-sonnet-5-5", object: "model", owned_by: "anthropic", pricing },
						{
							id: "deepseek-v4.1-flash-free",
							object: "model",
							owned_by: "free",
							pricing: { unit: pricing.unit, input: 0, output: 0, cached_input: 0, cache_write: 0 },
						},
						{ id: "relay-vision-fixture", architecture: { input_modalities: ["text", "image"] }, pricing },
						{
							id: "relay-token-fixture",
							capabilities: ["vision"],
							pricing_per_token: {
								currency: "USD",
								prompt: "0.000001",
								completion: "0.000004",
								input_cache_read: "0.00000025",
								input_cache_write: "0.000002",
							},
						},
						{
							id: "relay-reasoning-fixture",
							capabilities: ["reasoning"],
							reasoning_efforts: ["low", "medium", "high"],
							pricing,
						},
						{ id: "relay-unpriced" },
						{ id: "relay-unknown-unit", pricing: { ...pricing, unit: "credits" } },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refreshProvider(providerId);

			expect(registry.find(providerId, "claude-sonnet-5-5")?.api).toBe("openai-completions");
			expect(registry.find(providerId, "gpt-6.2-sol")?.api).toBe("openai-completions");
			expect(registry.find(providerId, "deepseek-v4.1-flash-free")?.api).toBe("openai-completions");
			expect(registry.find(providerId, "deepseek-v4.1-flash-free")?.cost.input).toBe(0);
			expect(registry.find(providerId, "relay-vision-fixture")).toMatchObject({
				input: ["text", "image"],
				cost: { input: 0.1, output: 0.5, cacheRead: 0.005, cacheWrite: 0.125 },
			});
			expect(registry.find(providerId, "relay-token-fixture")).toMatchObject({
				input: ["text", "image"],
				cost: { input: 1, output: 4, cacheRead: 0.25, cacheWrite: 2 },
			});
			const reasoningModel = registry.find(providerId, "relay-reasoning-fixture");
			expect(reasoningModel).toMatchObject({
				reasoning: true,
				thinking: {
					mode: "effort",
					minLevel: Effort.Low,
					maxLevel: Effort.High,
					defaultLevel: Effort.Medium,
					levels: [Effort.Low, Effort.Medium, Effort.High],
				},
			});
			if (!reasoningModel) throw new Error("Expected unreferenced reasoning model to be discovered");
			expect(getSupportedEfforts(reasoningModel)).toEqual([Effort.Low, Effort.Medium, Effort.High]);
			const reasoningCompat = reasoningModel.compat as
				| { supportsReasoningEffort?: boolean; reasoningEffortMap?: Record<string, string> }
				| undefined;
			expect(reasoningCompat?.supportsReasoningEffort).toBe(true);
			expect(reasoningCompat?.reasoningEffortMap).toMatchObject({
				[Effort.Low]: "low",
				[Effort.Medium]: "medium",
				[Effort.High]: "high",
			});
			expect(registry.find(providerId, "relay-unpriced")).toBeUndefined();
			expect(registry.find(providerId, "relay-unknown-unit")).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("loads the generated Alibaba Token Plan config into ModelRegistry with per-model routing and exact profile efforts", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({ preset: "alibaba-token-plan", modelsPath });
		const authStorage = await AuthStorage.create(path.join(tempRoot!, "auth.db"));
		authStorage.setRuntimeApiKey("alibaba-token-plan", "test-key");
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			const qwen = registry.find("alibaba-token-plan", "qwen3.8-max-preview");
			const glm = registry.find("alibaba-token-plan", "glm-5.2");
			const deepseek = registry.find("alibaba-token-plan", "deepseek-v4-pro");
			if (!qwen || !glm || !deepseek) throw new Error("Expected Alibaba Token Plan models to load");

			expect(qwen.api).toBe("openai-responses");
			expect(glm.api).toBe("openai-completions");
			expect(deepseek.api).toBe("openai-completions");
			for (const model of [qwen, glm, deepseek]) {
				expect(model.reasoning).toBe(true);
				expect(getSupportedEfforts(model)).toEqual([
					Effort.Minimal,
					Effort.Low,
					Effort.Medium,
					Effort.High,
					Effort.XHigh,
				]);
				const compat = model.compat;
				expect(compat && "supportsDeveloperRole" in compat ? compat.supportsDeveloperRole : undefined).toBe(false);
			}
			expect(clampThinkingLevelForModel(qwen, Effort.XHigh)).toBe(Effort.XHigh);
			expect(clampThinkingLevelForModel(qwen, Effort.Medium)).toBe(Effort.Medium);
			expect(clampThinkingLevelForModel(qwen, Effort.Low)).toBe(Effort.Low);
			expect(clampThinkingLevelForModel(glm, Effort.High)).toBe(Effort.High);
			expect(clampThinkingLevelForModel(deepseek, Effort.XHigh)).toBe(Effort.XHigh);

			const sessionStub = {
				model: undefined,
				thinkingLevel: undefined,
				sessionId: "alibaba-token-plan-test",
				configuredModelChains: new Map<string, readonly string[]>(),
				getConfiguredModelChain(role: string) {
					return this.configuredModelChains.get(role);
				},
				setConfiguredModelChain(role: string, entries: readonly string[]) {
					this.configuredModelChains.set(role, [...entries]);
				},
			};
			for (const [profileName, agentModelOverrides] of [
				[
					"alibaba-token-plan-balanced",
					{
						executor: "alibaba-token-plan/deepseek-v4-pro:xhigh",
						planner: "alibaba-token-plan/glm-5.3:high",
						architect: "alibaba-token-plan/qwen4-max:xhigh",
						critic: "alibaba-token-plan/glm-5.3:high",
					},
				],
				[
					"alibaba-token-plan-qwenmaxxing",
					{
						executor: "alibaba-token-plan/qwen4-max:low",
						planner: "alibaba-token-plan/qwen4-max:medium",
						architect: "alibaba-token-plan/qwen4-max:xhigh",
						critic: "alibaba-token-plan/qwen4-max:xhigh",
					},
				],
			] as const) {
				const prepared = await prepareModelProfileActivation({
					session: sessionStub,
					modelRegistry: registry,
					settings: Settings.isolated(),
					profileName,
				});
				expect(
					`${prepared.defaultModel?.provider}/${prepared.defaultModel?.id}:${prepared.defaultThinkingLevel}`,
				).toBe("alibaba-token-plan/qwen4-max:medium");
				expect(prepared.agentModelOverrides).toEqual(agentModelOverrides);
			}
		} finally {
			authStorage.close();
		}
	});

	it("rejects modelApi with a key outside the preset models", () => {
		expect(() =>
			validateModelApi({ "unknown-model": "openai-responses" }, ["qwen3.8-max-preview", "glm-5.2"], "test-preset"),
		).toThrow("Provider preset 'test-preset' declares modelApi for unknown model 'unknown-model'.");
	});

	it("rejects modelInput outside the preset models or without text input", () => {
		expect(() => validateModelInput({ "unknown-model": ["text", "image"] }, ["glm-5.2"], "test-preset")).toThrow(
			"Provider preset 'test-preset' declares modelInput for unknown model 'unknown-model'.",
		);
		expect(() => validateModelInput({ "glm-5.2": ["image"] }, ["glm-5.2"], "test-preset")).toThrow(
			"Provider preset 'test-preset' declares invalid modelInput value 'image' for model 'glm-5.2'.",
		);
	});

	it("rejects modelReasoningEfforts outside the preset models or with an invalid effort map", () => {
		expect(() =>
			validateModelReasoningEfforts({ "unknown-model": { high: "high" } }, ["glm-5.2"], "test-preset"),
		).toThrow("Provider preset 'test-preset' declares modelReasoningEfforts for unknown model 'unknown-model'.");
		expect(() => validateModelReasoningEfforts({ "glm-5.2": { bogus: "high" } }, ["glm-5.2"], "test-preset")).toThrow(
			"Provider preset 'test-preset' declares invalid modelReasoningEfforts value '[object Object]' for model 'glm-5.2'.",
		);
		expect(() => validateModelReasoningEfforts({ "glm-5.2": {} }, ["glm-5.2"], "test-preset")).toThrow(
			"Provider preset 'test-preset' declares invalid modelReasoningEfforts value '[object Object]' for model 'glm-5.2'.",
		);
	});

	it("rejects modelApi with an invalid API value", () => {
		expect(() =>
			validateModelApi({ "qwen3.8-max-preview": "invalid-api" }, ["qwen3.8-max-preview"], "test-preset"),
		).toThrow(
			"Provider preset 'test-preset' declares invalid modelApi value 'invalid-api' for model 'qwen3.8-max-preview'.",
		);
	});

	it("adds GLM/zAI through preset aliases with OpenAI-compatible config", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "zai",
			modelsPath,
		});

		expect(result.providerId).toBe("glm-proxy");
		expect(result.api).toBe("openai-completions");
		expect(result.preset).toBe("glm");
		expect(result.modelIds).toEqual(["glm-4.6"]);
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<
				string,
				{
					api: string;
					baseUrl: string;
					apiKeyEnv?: string;
					compat?: { supportsDeveloperRole?: boolean; supportsReasoningEffort?: boolean; thinkingFormat?: string };
					models: Array<{ id: string }>;
				}
			>;
		};
		expect(parsed.providers["glm-proxy"]?.api).toBe("openai-completions");
		expect(parsed.providers["glm-proxy"]?.baseUrl).toBe("https://api.z.ai/api/paas/v4");
		expect(parsed.providers["glm-proxy"]?.apiKeyEnv).toBe("ZAI_API_KEY");
		expect(parsed.providers["glm-proxy"]?.compat?.supportsDeveloperRole).toBe(false);
		expect(parsed.providers["glm-proxy"]?.compat?.supportsReasoningEffort).toBe(false);
		expect(parsed.providers["glm-proxy"]?.compat?.thinkingFormat).toBe("zai");
		expect(parsed.providers["glm-proxy"]?.models.map(model => model.id)).toEqual(["glm-4.6"]);
	});

	it("adds an Anthropic-compatible provider without deleting unrelated providers", async () => {
		const modelsPath = await tempModelsPath();
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					existing: {
						baseUrl: "https://old.example/v1",
						apiKey: "old",
						api: "openai-responses",
						models: [{ id: "old-model" }],
					},
				},
			}),
		);

		await addApiCompatibleProvider({
			compatibility: "anthropic",
			providerId: "claude-proxy",
			baseUrl: "http://127.0.0.1:4000",
			apiKey: "anthropic-secret",
			models: ["claude-custom"],
			modelsPath,
		});

		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { api: string; models: Array<{ id: string }> }>;
		};
		expect(parsed.providers.existing?.api).toBe("openai-responses");
		expect(parsed.providers["claude-proxy"]?.api).toBe("anthropic-messages");
		expect(parsed.providers["claude-proxy"]?.models.map(model => model.id)).toEqual(["claude-custom"]);
	});

	it("stores literal keys in AuthStorage instead of models.yml", async () => {
		const modelsPath = await tempModelsPath();
		await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "literal-key-provider",
			baseUrl: "https://API.example.com:443/v1",
			apiKey: "literal-secret",
			models: ["example-model"],
			modelsPath,
		});
		const text = await Bun.file(modelsPath).text();
		expect(text).not.toContain("literal-secret");
		const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			expect(store.listAuthCredentials("literal-key-provider")[0]?.credential).toEqual({
				type: "api_key",
				key: "literal-secret",
				origin: "https://api.example.com",
			});
		} finally {
			store.close();
		}
	});

	it("stores literal keys in the canonical agent database with a custom models path", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-provider-onboarding-"));
		setAgentDir(path.join(tempRoot, "agent"));
		const modelsPath = path.join(tempRoot, "custom", "models.yml");
		await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "custom-path-provider",
			baseUrl: "https://api.example.com/v1",
			apiKey: "custom-path-secret",
			models: ["example-model"],
			modelsPath,
		});

		const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			expect(store.listAuthCredentials("custom-path-provider")[0]?.credential).toEqual({
				type: "api_key",
				key: "custom-path-secret",
				origin: "https://api.example.com",
			});
		} finally {
			store.close();
		}
		expect(await Bun.file(path.join(path.dirname(modelsPath), "agent.db")).exists()).toBe(false);
	});

	it("rejects remote plaintext HTTP and existing providers unless forced", async () => {
		const modelsPath = await tempModelsPath();
		await expect(
			addApiCompatibleProvider({
				compatibility: "openai",
				providerId: "remote-http",
				baseUrl: "http://api.example.test/v1",
				apiKeyEnv: "REMOTE_HTTP_KEY",
				models: ["gpt-example"],
				modelsPath,
			}),
		).rejects.toThrow("https");

		await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "local-http",
			baseUrl: "http://[::1]:4000/v1",
			apiKeyEnv: "LOCAL_HTTP_KEY",
			models: ["gpt-example"],
			modelsPath,
		});
		await expect(
			addApiCompatibleProvider({
				compatibility: "openai",
				providerId: "local-http",
				baseUrl: "http://127.0.0.1:5000/v1",
				apiKeyEnv: "LOCAL_HTTP_KEY",
				models: ["gpt-updated"],
				modelsPath,
			}),
		).rejects.toThrow("already exists");
		await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "local-http",
			baseUrl: "http://127.0.0.1:5000/v1",
			apiKeyEnv: "LOCAL_HTTP_KEY",
			models: ["gpt-updated"],
			modelsPath,
			force: true,
		});
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { baseUrl: string; apiKeyEnv: string; models: Array<{ id: string }> }>;
		};
		expect(parsed.providers["local-http"]?.baseUrl).toBe("http://127.0.0.1:5000/v1");
		expect(parsed.providers["local-http"]?.apiKeyEnv).toBe("LOCAL_HTTP_KEY");
		expect(parsed.providers["local-http"]?.models.map(model => model.id)).toEqual(["gpt-updated"]);
	});

	it("rejects conflicting compatibility when a provider preset is used", async () => {
		await expect(
			addApiCompatibleProvider({
				preset: "minimax",
				compatibility: "anthropic",
				modelsPath: await tempModelsPath(),
			}),
		).rejects.toThrow("minimax' is openai-compatible");
	});

	it("rejects provider preset attempts to override fixed base URL, model, or API key env", async () => {
		const modelsPath = await tempModelsPath();

		await expect(
			addApiCompatibleProvider({
				preset: "minimax",
				baseUrl: "https://example.invalid/v1",
				modelsPath,
			}),
		).rejects.toThrow("fixed base URL");
		await expect(
			addApiCompatibleProvider({
				preset: "minimax",
				models: ["custom-model"],
				modelsPath,
			}),
		).rejects.toThrow("fixed model ids");
		await expect(
			addApiCompatibleProvider({
				preset: "minimax",
				apiKeyEnv: "CUSTOM_KEY",
				modelsPath,
			}),
		).rejects.toThrow("MINIMAX_CODE_API_KEY");

		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});
	it("requires --base-url for parameterized proxy presets", async () => {
		const modelsPath = await tempModelsPath();
		await expect(
			addApiCompatibleProvider({
				preset: "litellm",
				modelsPath,
			}),
		).rejects.toThrow("requires --base-url");
		await expect(
			addApiCompatibleProvider({
				preset: "openai-compatible-proxy",
				modelsPath,
			}),
		).rejects.toThrow("requires --base-url");
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("adds a LiteLLM proxy preset with a user-supplied base URL and live discovery", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "litellm",
			baseUrl: "http://127.0.0.1:4000",
			apiKeyEnv: "LITELLM_API_KEY",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});

		expect(result.providerId).toBe("litellm");
		expect(result.preset).toBe("litellm");
		expect(result.baseUrl).toBe("http://127.0.0.1:4000");
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { baseUrl: string; apiKeyEnv: string; discovery?: { type: string } }>;
		};
		expect(parsed.providers.litellm?.baseUrl).toBe("http://127.0.0.1:4000");
		expect(parsed.providers.litellm?.apiKeyEnv).toBe("LITELLM_API_KEY");
		expect(parsed.providers.litellm?.discovery?.type).toBe("openai-models-list");
	});

	it("adds a generic OpenAI-compatible proxy preset with a user-supplied base URL", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "openai-proxy",
			baseUrl: "https://gateway.example.com/v1",
			apiKeyEnv: "GATEWAY_KEY",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});

		expect(result.providerId).toBe("openai-compatible-proxy");
		expect(result.preset).toBe("openai-compatible-proxy");
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { baseUrl: string; apiKeyEnv: string }>;
		};
		expect(parsed.providers["openai-compatible-proxy"]?.baseUrl).toBe("https://gateway.example.com/v1");
		expect(parsed.providers["openai-compatible-proxy"]?.apiKeyEnv).toBe("GATEWAY_KEY");
	});

	it("rejects provider preset attempts to pin models on parameterized proxy presets", async () => {
		const modelsPath = await tempModelsPath();
		await expect(
			addApiCompatibleProvider({
				preset: "litellm",
				baseUrl: "http://127.0.0.1:4000",
				models: ["gpt-example"],
				modelsPath,
			}),
		).rejects.toThrow("discovers models automatically");
		expect(await Bun.file(modelsPath).exists()).toBe(false);
	});

	it("allows overriding the API key env on parameterized proxy presets", async () => {
		const modelsPath = await tempModelsPath();
		const result = await addApiCompatibleProvider({
			preset: "litellm",
			baseUrl: "http://127.0.0.1:4000",
			apiKeyEnv: "MY_PROXY_KEY",
			modelsPath,
			probeDiscovery: async () => {
				throw new Error("preset adds must not probe live endpoints");
			},
		});

		expect(result.credentialSource).toBe("env");
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { apiKeyEnv: string }>;
		};
		expect(parsed.providers.litellm?.apiKeyEnv).toBe("MY_PROXY_KEY");
	});

	it("resolves parameterized proxy preset aliases", () => {
		expect(findProviderPreset("litellm-proxy")?.id).toBe("litellm");
		expect(findProviderPreset("openai-proxy")?.id).toBe("openai-compatible-proxy");
		expect(formatProviderPresetList()).toContain("litellm");
		expect(formatProviderPresetList()).toContain("openai-compatible-proxy");
	});

	it("keeps generic OpenAI-compatible custom provider setup available for custom values", async () => {
		const modelsPath = await tempModelsPath();

		const result = await addApiCompatibleProvider({
			compatibility: "openai",
			providerId: "custom-minimax",
			baseUrl: "https://example.invalid/v1",
			apiKeyEnv: "CUSTOM_KEY",
			models: ["custom-model"],
			modelsPath,
		});

		expect(result.providerId).toBe("custom-minimax");
		expect(result.modelIds).toEqual(["custom-model"]);
		const parsed = YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { baseUrl: string; apiKeyEnv?: string; models: Array<{ id: string }> }>;
		};
		expect(parsed.providers["custom-minimax"]?.baseUrl).toBe("https://example.invalid/v1");
		expect(parsed.providers["custom-minimax"]?.apiKeyEnv).toBe("CUSTOM_KEY");
		expect(parsed.providers["custom-minimax"]?.models.map(model => model.id)).toEqual(["custom-model"]);
	});

	it("validates compatibility, models, urls, and redacts short secrets", () => {
		expect(parseProviderCompatibility("oai")).toBe("openai");
		expect(parseProviderCompatibility("claude")).toBe("anthropic");
		expect(findProviderPreset("minimax-code")?.id).toBe("minimax");
		expect(findProviderPreset("zai")?.id).toBe("glm");
		expect(formatProviderPresetList()).toContain("minimax");
		expect(formatProviderPresetList()).toContain("glm");
		expect(parseModelList(["a,b", "a", " c "])).toEqual(["a", "b", "c"]);
		expect(redactSecret("short")).toBe("***");
		expect(redactSecret("sk-1234567890")).toBe("***");
		expect(redactSecret("sk-secret-1234")).toBe("***");
	});

	it("parses setup command provider preset option", () => {
		const parsed = parseSetupArgs(["setup", "provider", "--preset", "glm"]);

		expect(parsed?.component).toBe("provider");
		expect(parsed?.flags.preset).toBe("glm");
	});

	it("parses explicit setup command provider options", () => {
		const parsed = parseSetupArgs([
			"setup",
			"provider",
			"--compat",
			"openai",
			"--provider",
			"local-openai",
			"--base-url",
			"https://api.example.test/v1",
			"--api-key-env",
			"GJC_TEST_PROVIDER_KEY",
			"--model",
			"gpt-one",
			"--models",
			"gpt-two,gpt-three",
		]);

		expect(parsed?.component).toBe("provider");
		expect(parsed?.flags.compat).toBe("openai");
		expect(parsed?.flags.provider).toBe("local-openai");
		expect(parsed?.flags.apiKeyEnv).toBe("GJC_TEST_PROVIDER_KEY");
		expect(parsed?.flags.model).toEqual(["gpt-one", "gpt-two,gpt-three"]);
	});

	it("rejects raw API keys in setup provider arguments", () => {
		const exitSpy = vi
			.spyOn(process, "exit")
			.mockImplementation((code?: string | number | null | undefined): never => {
				throw new Error(`exit ${code}`);
			});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			expect(() =>
				parseSetupArgs([
					"setup",
					"provider",
					"--compat",
					"openai",
					"--provider",
					"raw-key",
					"--base-url",
					"https://api.example.test/v1",
					"--api-key",
					"sk-secret",
					"--model",
					"gpt",
				]),
			).toThrow("exit 1");
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Provider setup rejects raw --api-key values"));
		} finally {
			errorSpy.mockRestore();
			exitSpy.mockRestore();
		}
	});
});

describe("provider onboarding precommit cancellation", () => {
	it("rechecks cancellation after the locked config read before writing credentials or config", async () => {
		const modelsPath = await tempModelsPath();
		await Bun.write(modelsPath, "providers: {}\n");
		const controller = new AbortController();
		const parse = YAML.parse;
		let reads = 0;
		const parseSpy = vi.spyOn(YAML, "parse").mockImplementation((...args: Parameters<typeof YAML.parse>) => {
			const result = parse(...args);
			if (++reads === 2) controller.abort();
			return result;
		});
		const createSpy = vi.spyOn(AuthStorage, "create");
		try {
			await expect(
				addApiCompatibleProvider({
					compatibility: "openai",
					providerId: "cancelled-read",
					baseUrl: "https://example.com/v1",
					apiKey: "sk-new-secret",
					models: ["model"],
					modelsPath,
					discoverySignal: controller.signal,
				}),
			).rejects.toThrow("was cancelled");
			expect(reads).toBe(2);
			expect(createSpy).not.toHaveBeenCalled();
			expect(await Bun.file(modelsPath).text()).toBe("providers: {}\n");
		} finally {
			parseSpy.mockRestore();
			createSpy.mockRestore();
		}
	});

	for (const credentialSource of ["env", "literal"] as const) {
		it(`cancels ${credentialSource} setup after temp fsync without committing and restores credentials`, async () => {
			const modelsPath = await tempModelsPath();
			const original = "providers: {}\n";
			await Bun.write(modelsPath, original);
			const controller = new AbortController();
			const authStorage = await AuthStorage.create(getAgentDbPath());
			await authStorage.set("cancelled-sync", [
				{ type: "api_key", key: "sk-old-one" },
				{ type: "api_key", key: "sk-old-two" },
			]);
			const open = fs.open;
			const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]).endsWith(".tmp")) {
					const sync = handle.sync.bind(handle);
					vi.spyOn(handle, "sync").mockImplementation(async () => {
						await sync();
						controller.abort();
					});
				}
				return handle;
			});
			const renameSpy = vi.spyOn(fsSync, "renameSync");
			try {
				await expect(
					addApiCompatibleProvider({
						compatibility: "openai",
						providerId: "cancelled-sync",
						baseUrl: "https://example.com/v1",
						...(credentialSource === "env" ? { apiKeyEnv: "EXAMPLE_KEY" } : { apiKey: "sk-new-secret" }),
						models: ["model"],
						modelsPath,
						authStorage,
						discoverySignal: controller.signal,
					}),
				).rejects.toThrow("was cancelled");
				expect(renameSpy).not.toHaveBeenCalled();
				expect(await Bun.file(modelsPath).text()).toBe(original);
				expect(
					authStorage
						.exportSnapshot()
						.credentials.filter(entry => entry.provider === "cancelled-sync")
						.map(entry => entry.credential),
				).toEqual([
					{ type: "api_key", key: "sk-old-one" },
					{ type: "api_key", key: "sk-old-two" },
				]);
				expect((await fs.readdir(path.dirname(modelsPath))).filter(name => name.endsWith(".tmp"))).toEqual([]);
			} finally {
				openSpy.mockRestore();
				renameSpy.mockRestore();
				authStorage.close();
			}
		});
	}

	it("does not roll back credentials or report cancellation after config rename commits", async () => {
		const modelsPath = await tempModelsPath();
		const controller = new AbortController();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		const rename = fsSync.renameSync;
		const renameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation((...args: Parameters<typeof rename>) => {
			rename(...args);
			controller.abort();
		});
		try {
			const result = await addApiCompatibleProvider({
				compatibility: "openai",
				providerId: "committed",
				baseUrl: "https://example.com/v1",
				apiKey: "sk-committed",
				models: ["model"],
				modelsPath,
				authStorage,
				discoverySignal: controller.signal,
			});
			expect(controller.signal.aborted).toBe(true);
			expect(result.providerId).toBe("committed");
			expect(
				(YAML.parse(await Bun.file(modelsPath).text()) as { providers: Record<string, unknown> }).providers
					.committed,
			).toBeDefined();
			expect(await authStorage.peekApiKey("committed", { baseUrl: "https://example.com/v1" })).toBe("sk-committed");
		} finally {
			renameSpy.mockRestore();
			authStorage.close();
		}
	});

	it("does not mutate credentials when config commit fails", async () => {
		const modelsPath = await tempModelsPath();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		const snapshotSpy = vi.spyOn(authStorage, "exportSnapshot").mockReturnValue({
			generation: 1,
			generatedAt: 1,
			credentials: [
				{
					id: 7,
					provider: "unrestorable",
					identityKey: null,
					credential: {
						type: "oauth",
						access: "sk-oauth-secret",
						refresh: "__remote__",
						expires: 1,
						origin: "https://example.com",
					},
				},
			],
		});
		const setSpy = vi.spyOn(authStorage, "set");
		const removeSpy = vi.spyOn(authStorage, "remove");
		const originalCause = new Error("rename failed sk-new-secret");
		const renameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation(() => {
			throw originalCause;
		});
		const logSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
		try {
			const failure = await addApiCompatibleProvider({
				compatibility: "openai",
				providerId: "unrestorable",
				baseUrl: "https://example.com/v1",
				apiKey: "sk-new-secret",
				models: ["model"],
				modelsPath,
				authStorage,
				force: true,
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(Error);
			expect(failure).toBe(originalCause);
			expect(setSpy).not.toHaveBeenCalled();
			expect(removeSpy).not.toHaveBeenCalled();
			expect(await authStorage.peekApiKey("unrestorable")).toBeUndefined();
			expect(await Bun.file(modelsPath).exists()).toBe(false);
			expect(logSpy).not.toHaveBeenCalled();
		} finally {
			snapshotSpy.mockRestore();
			setSpy.mockRestore();
			removeSpy.mockRestore();
			renameSpy.mockRestore();
			logSpy.mockRestore();
			authStorage.close();
		}
	});
	it("refuses an orphaned legacy key before discovery and config publication", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "orphaned-provider";
		const baseUrl = "https://new.example.com/v1";
		const setup = { compatibility: "openai" as const, providerId, baseUrl, modelsPath, apiKeyEnv: "NEW_KEY" };
		const authStorage = await AuthStorage.create(getAgentDbPath());
		try {
			await authStorage.set(providerId, { type: "api_key", key: "sk-legacy-key" });
			const probeDiscovery = vi.fn(async () => ({ models: ["new-model"], endpoint: baseUrl }));
			await expect(addApiCompatibleProvider({ ...setup, discover: true, probeDiscovery })).rejects.toThrow(
				"Cannot verify the destination",
			);
			expect(probeDiscovery).not.toHaveBeenCalled();
			await expect(
				addApiCompatibleProvider({ ...setup, authStorage, force: true, models: ["new-model"] }),
			).rejects.toThrow("Cannot verify the destination");
			expect(await Bun.file(modelsPath).exists()).toBe(false);
			expect(await authStorage.peekApiKey(providerId)).toBe("sk-legacy-key");
		} finally {
			authStorage.close();
		}
	});
	it("refuses a stored credential move before discovery or replacement, but permits same-origin rotation", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "protected-provider";
		const setup = { compatibility: "openai" as const, providerId, modelsPath, models: ["old-model"] };
		await addApiCompatibleProvider({ ...setup, baseUrl: "https://old.example.com/v1", apiKeyEnv: "OLD_KEY" });
		const original = await Bun.file(modelsPath).text();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		try {
			await authStorage.set(providerId, { type: "api_key", key: "sk-old-secret" });
			const move = { ...setup, baseUrl: "https://new.example.com/v1", force: true };
			const probeDiscovery = vi.fn(async () => ({ models: ["new-model"], endpoint: move.baseUrl }));
			await expect(
				addApiCompatibleProvider({ ...move, models: [], discover: true, apiKeyEnv: "NEW_KEY", probeDiscovery }),
			).rejects.toThrow("across origins");
			expect(probeDiscovery).not.toHaveBeenCalled();
			await expect(addApiCompatibleProvider({ ...move, authStorage, apiKey: "sk-new-secret" })).rejects.toThrow(
				"across origins",
			);
			expect(await Bun.file(modelsPath).text()).toBe(original);
			expect(await authStorage.peekApiKey(providerId)).toBe("sk-old-secret");
			await addApiCompatibleProvider({
				...move,
				authStorage,
				baseUrl: "https://OLD.example.com:443/v2",
				apiKey: "sk-new-secret",
			});
			expect(await authStorage.peekApiKey(providerId, { baseUrl: "https://old.example.com/v2" })).toBe(
				"sk-new-secret",
			);
			expect(await authStorage.peekApiKey(providerId, { baseUrl: move.baseUrl })).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("tells broker-backed sessions to use a different provider id instead of local logout", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "broker-move";
		const oldBase = "https://old.broker-move.example/v1";
		const newBase = "https://new.broker-move.example/v1";
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					[providerId]: {
						baseUrl: oldBase,
						api: "openai-responses",
						models: [{ id: "old-model" }],
					},
				},
			}),
		);
		const brokerStore = {
			snapshotBacked: true,
			exportSnapshot: () => ({ generation: 1, generatedAt: Date.now(), credentials: [] }),
			set: async () => undefined,
			remove: async () => undefined,
			disableCredentialById: () => false,
			reload: async () => undefined,
		};
		const failure = await addApiCompatibleProvider({
			compatibility: "openai",
			providerId,
			baseUrl: newBase,
			apiKey: "sk-new-secret",
			models: ["new-model"],
			modelsPath,
			force: true,
			authStorage: brokerStore,
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		const message = failure instanceof Error ? failure.message : String(failure);
		expect(message).toContain("across origins");
		expect(message).toContain("Use a different provider id for the new address");
		expect(message).not.toContain("gjc accounts logout");
		expect(message).not.toContain("auth-broker logout");
		expect(await Bun.file(modelsPath).text()).toContain(oldBase);
	});

	it("tailors cross-origin refusal guidance to a runtime key instead of suggesting logout", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "runtime-move";
		const setup = { compatibility: "openai" as const, providerId, modelsPath, models: ["old-model"] };
		await addApiCompatibleProvider({ ...setup, baseUrl: "https://old.runtime.example/v1", apiKeyEnv: "OLD_KEY" });
		const authStorage = await AuthStorage.create(getAgentDbPath());
		try {
			authStorage.setRuntimeApiKey(providerId, "sk-runtime");
			const failure = await addApiCompatibleProvider({
				...setup,
				baseUrl: "https://new.runtime.example/v1",
				apiKey: "sk-new",
				force: true,
				authStorage,
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			const message = failure instanceof Error ? failure.message : String(failure);
			expect(message).toContain("across origins");
			expect(message).toContain("runtime API key override");
			expect(message).not.toContain("gjc accounts logout");
		} finally {
			authStorage.close();
		}
	});

	it("pins legacy stored credentials to the old origin before a confirmed move", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "legacy-move";
		const oldBase = "https://old.legacy.example/v1";
		const newBase = "https://new.legacy.example/v1";
		await Bun.write(
			modelsPath,
			YAML.stringify({
				providers: {
					[providerId]: {
						baseUrl: oldBase,
						api: "openai-responses",
						models: [{ id: "old-model" }],
					},
				},
			}),
		);
		const authStorage = await AuthStorage.create(getAgentDbPath());
		try {
			// Simulate a legacy row saved before origin bindings existed.
			await authStorage.set(providerId, { type: "api_key", key: "sk-legacy" });
			// A crash/failed rename after the credential fence must leave the old key bound
			// to the old endpoint, never usable at the new one.
			const renameSpy = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
				throw new Error("simulated crash after binding");
			});
			try {
				await expect(
					addApiCompatibleProvider({
						compatibility: "openai",
						providerId,
						baseUrl: newBase,
						keepStoredKey: true,
						models: ["new-model"],
						modelsPath,
						force: true,
						authStorage,
						refuseOverSignIn: true,
						beforeCommit: async () => undefined,
						commit: renameFn => renameFn(),
					}),
				).rejects.toThrow("simulated crash");
			} finally {
				renameSpy.mockRestore();
			}
			expect(await authStorage.peekApiKey(providerId, { baseUrl: oldBase })).toBe("sk-legacy");
			expect(await authStorage.peekApiKey(providerId, { baseUrl: newBase })).toBeUndefined();
			expect(
				authStorage.exportSnapshot().credentials.find(row => row.provider === providerId)?.credential.origin,
			).toBe("https://old.legacy.example");
			// A successful move with no new key keeps the binding on the old endpoint only.
			await addApiCompatibleProvider({
				compatibility: "openai",
				providerId,
				baseUrl: newBase,
				keepStoredKey: true,
				models: ["new-model"],
				modelsPath,
				force: true,
				authStorage,
				refuseOverSignIn: true,
				beforeCommit: async () => undefined,
				commit: renameFn => renameFn(),
			});
			expect(await authStorage.peekApiKey(providerId, { baseUrl: newBase })).toBeUndefined();
			expect(await authStorage.peekApiKey(providerId, { baseUrl: oldBase })).toBe("sk-legacy");
		} finally {
			authStorage.close();
		}
	});

	it("rechecks credentials inside the write lock immediately before renaming a moved provider", async () => {
		const modelsPath = await tempModelsPath();
		const providerId = "late-key";
		const setup = { compatibility: "openai" as const, providerId, modelsPath, models: ["model"] };
		await addApiCompatibleProvider({ ...setup, baseUrl: "https://old.example.com/v1", apiKeyEnv: "OLD_KEY" });
		const original = await Bun.file(modelsPath).text();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		try {
			const lock = authStorage.underCredentialWriteLock.bind(authStorage);
			vi.spyOn(authStorage, "underCredentialWriteLock").mockImplementation(<T>(fn: () => T): T => {
				authStorage.setRuntimeApiKey(providerId, "late-secret");
				return lock(fn);
			});
			await expect(
				addApiCompatibleProvider({
					...setup,
					baseUrl: "https://old.example.com:8443/v1",
					apiKey: "replacement",
					force: true,
					authStorage,
				}),
			).rejects.toThrow("across origins");
			expect(await Bun.file(modelsPath).text()).toBe(original);
		} finally {
			authStorage.close();
		}
	});

	it("restores config without rolling back credentials after a publish failure", async () => {
		const modelsPath = await tempModelsPath();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		await authStorage.set("publish-failure", { type: "api_key", key: "sk-old-secret" });
		const original = YAML.stringify({
			providers: {
				"publish-failure": {
					baseUrl: "https://old.example.com/v1",
					api: "openai-responses",
					models: [{ id: "old-model" }],
				},
			},
		});
		await Bun.write(modelsPath, original);
		const underlyingSet = authStorage.set.bind(authStorage);
		const setSpy = vi
			.spyOn(authStorage, "set")
			.mockImplementation(async (...args: Parameters<AuthStorage["set"]>) => {
				await underlyingSet(...args);
				throw new Error("broker echoed sk-new-secret");
			});
		try {
			await expect(
				addApiCompatibleProvider({
					compatibility: "openai",
					providerId: "publish-failure",
					baseUrl: "https://old.example.com/v2",
					apiKey: "sk-new-secret",
					models: ["new-model"],
					modelsPath,
					force: true,
					authStorage,
				}),
			).rejects.toThrow("could not publish credentials");
			expect(YAML.parse(await Bun.file(modelsPath).text())).toEqual(YAML.parse(original));
			expect(await authStorage.peekApiKey("publish-failure", { baseUrl: "https://old.example.com/v2" })).toBe(
				"sk-new-secret",
			);
			expect(setSpy).toHaveBeenCalledTimes(1);
		} finally {
			setSpy.mockRestore();
			authStorage.close();
		}
	});
	it("restores the previous config when credential publication is rejected", async () => {
		const modelsPath = await tempModelsPath();
		const authStorage = await AuthStorage.create(getAgentDbPath());
		await authStorage.set("publish-rejected", { type: "api_key", key: "sk-old-secret" });
		const original = YAML.stringify({
			providers: {
				"publish-rejected": {
					baseUrl: "https://old.example.com/v1",
					api: "openai-responses",
					models: [{ id: "old-model" }],
				},
			},
		});
		await Bun.write(modelsPath, original);
		const publishError = new Error("credential authority unavailable");
		const setSpy = vi.spyOn(authStorage, "set").mockRejectedValue(publishError);
		try {
			await expect(
				addApiCompatibleProvider({
					compatibility: "openai",
					providerId: "publish-rejected",
					baseUrl: "https://old.example.com/v2",
					apiKey: "sk-new-secret",
					models: ["new-model"],
					modelsPath,
					force: true,
					authStorage,
				}),
			).rejects.toThrow("could not publish credentials");
			expect(YAML.parse(await Bun.file(modelsPath).text())).toEqual(YAML.parse(original));
			expect(await authStorage.peekApiKey("publish-rejected")).toBe("sk-old-secret");
			expect(setSpy).toHaveBeenCalledTimes(1);
		} finally {
			setSpy.mockRestore();
			authStorage.close();
		}
	});
});
