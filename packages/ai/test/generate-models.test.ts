import { describe, expect, it } from "bun:test";
import {
	applyUltrafastTierModelPolicies,
	CODEX_GPT6_IDS,
	injectAlibabaTokenPlanModels,
	injectCodexGpt6Models,
	injectGemini4CarbonModels,
	injectImageGenerationModels,
	injectMuseSparkModels,
	restoreSeedLimits,
} from "../scripts/generate-models";
import { applyGeneratedModelPolicies, Effort } from "../src/model-thinking";
import modelsJson from "../src/models.json" with { type: "json" };
import { UNK_CONTEXT_WINDOW, UNK_MAX_TOKENS } from "../src/provider-models/openai-compat";
import type { Model } from "../src/types";

describe("injectCodexGpt6Models", () => {
	it("resets the seed row of every injected Codex GPT-6 model", () => {
		const models: Model[] = [];
		injectCodexGpt6Models(models);

		expect(new Set(models.map(model => model.id))).toEqual(new Set(CODEX_GPT6_IDS));
		const bundled = modelsJson["openai-codex"] as Record<string, { contextWindow: number }>;
		for (const id of CODEX_GPT6_IDS) expect(bundled[id]?.contextWindow).not.toBe(272_000);
	});

	it("adds the reviewed Codex fallbacks exactly once", () => {
		const models: Model[] = [];

		injectCodexGpt6Models(models);
		injectCodexGpt6Models(models);

		expect(models).toEqual([
			expect.objectContaining({
				id: "gpt-6.3-astra",
				name: "GPT-6.3 Astra",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
				priority: 1,
			}),
			expect.objectContaining({
				id: "gpt-6.2-astra",
				name: "GPT-6.2 Astra",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6.2-sol",
				name: "GPT-6.2 Sol",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6-astra",
				name: "GPT-6 Astra",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6-sol",
				name: "GPT-6 Sol",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6.1-sol",
				name: "GPT-6.1 Sol",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6.1-terra",
				name: "GPT-6.1 Terra",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
			expect.objectContaining({
				id: "gpt-6-luna",
				name: "GPT-6 Luna",
				api: "openai-codex-responses",
				provider: "openai-codex",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
				preferWebsockets: true,
			}),
		]);
		expect(models.filter(model => model.id === "gpt-6.2-astra")).toHaveLength(1);
		expect(models.filter(model => model.id === "gpt-6.3-astra")).toHaveLength(1);
		expect(models.find(model => model.id === "gpt-6.2-astra")).not.toHaveProperty("priority");
		expect(models.filter(model => model.id === "gpt-6.2-sol")).toHaveLength(1);
		expect(models.find(model => model.id === "gpt-6.2-sol")).not.toHaveProperty("priority");
		expect(models.find(model => model.id === "gpt-6-astra")).not.toHaveProperty("priority");
		expect(models.filter(model => model.id === "gpt-6-sol")).toHaveLength(1);
		expect(models.find(model => model.id === "gpt-6-sol")).not.toHaveProperty("priority");
		expect(models.filter(model => model.id === "gpt-6.1-sol")).toHaveLength(1);
		expect(models.find(model => model.id === "gpt-6.1-sol")).not.toHaveProperty("priority");
		expect(models.filter(model => model.id === "gpt-6.1-terra")).toHaveLength(1);
		expect(models.find(model => model.id === "gpt-6.1-terra")).not.toHaveProperty("priority");
	});

	it("preserves authenticated discovery metadata", () => {
		const discovered: Model<"openai-codex-responses"> = {
			id: "gpt-6-astra",
			name: "Newer discovery name",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 300_000,
			maxTokens: UNK_MAX_TOKENS,
		};
		const models: Model[] = [discovered];

		injectCodexGpt6Models(models);

		expect(models.find(model => model.id === "gpt-6-astra")).toEqual(discovered);
	});
});

describe("applyUltrafastTierModelPolicies", () => {
	const model = (provider: string, id: string): Model =>
		({
			id,
			name: id,
			api: "openai-responses",
			provider,
			baseUrl: "https://example.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_000,
			compat: { supportsReasoningEffort: true },
		}) as Model;

	it("preserves model-specific ultrafast support without enabling other tiers", () => {
		const models = [
			model("openai", "gpt-6-astra"),
			model("openai-codex", "gpt-6.1-sol"),
			model("github-copilot", "gpt-6-astra"),
			model("opencode-zen", "gpt-6.1-sol"),
			model("openai-codex", "gpt-6-sol"),
			model("openai", "gpt-6.2-astra"),
			model("openai-codex", "gpt-6.2-sol"),
			model("opencode-zen", "gpt-6.2-astra"),
			model("openrouter", "openai/gpt-6.2-sol"),
			model("openai", "gpt-6.3-astra"),
			model("openai-codex", "gpt-6.3-astra"),
			model("opencode-zen", "gpt-6.3-astra"),
		];
		models[2]!.compat = { ...models[2]!.compat, supportsServiceTier: true };
		models[3]!.compat = { ...models[3]!.compat, supportsServiceTier: true };
		models[7]!.compat = { ...models[7]!.compat, supportsServiceTier: true };

		applyUltrafastTierModelPolicies(models);

		expect(models[0]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[1]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[2]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[3]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[4]?.compat).toEqual({ supportsReasoningEffort: true });
		expect(models[5]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[6]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[7]?.compat).toEqual({ supportsReasoningEffort: true, supportsUltrafastTier: true });
		expect(models[8]?.compat).toEqual({ supportsReasoningEffort: true });
		for (const astra63 of models.slice(9)) {
			expect(astra63.compat).toEqual({ supportsReasoningEffort: true });
		}
	});

	it("does not infer ultrafast support for GPT-5.6 models", () => {
		const models = [
			model("openai", "gpt-5.6-sol"),
			model("openai-codex", "gpt-5.6-sol"),
			model("github-copilot", "gpt-5.6-sol"),
			model("opencode-zen", "gpt-5.6-sol"),
		];

		applyUltrafastTierModelPolicies(models);

		expect(models.map(candidate => candidate.compat?.supportsUltrafastTier)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});
});

describe("restoreSeedLimits", () => {
	const unknownCodexModel = (overrides: Partial<Model> = {}): Model =>
		({
			id: "gpt-6-astra",
			name: "GPT-6 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
			...overrides,
		}) as Model;
	const seed = new Map([["openai-codex/gpt-6-astra", { contextWindow: 272_000, maxTokens: 128_000 }]]);

	it("restores both limits when discovery leaves both unknown", () => {
		const [restored] = restoreSeedLimits([unknownCodexModel()], seed);
		expect(restored.contextWindow).toBe(272_000);
		expect(restored.maxTokens).toBe(128_000);
	});

	it("restores only the limit that is still unknown", () => {
		const [onlyMax] = restoreSeedLimits([unknownCodexModel({ contextWindow: 300_000 })], seed);
		expect(onlyMax.contextWindow).toBe(300_000);
		expect(onlyMax.maxTokens).toBe(128_000);
		const [onlyContext] = restoreSeedLimits([unknownCodexModel({ maxTokens: 64_000 })], seed);
		expect(onlyContext.contextWindow).toBe(272_000);
		expect(onlyContext.maxTokens).toBe(64_000);
	});
});

describe("injectImageGenerationModels", () => {
	const imageModelMetadata: Omit<Model, "id" | "name" | "api" | "provider" | "baseUrl"> = {
		reasoning: false,
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};

	it("adds typed image-output models once for OpenAI and Codex", () => {
		const models: Model[] = [];

		injectImageGenerationModels(models);
		injectImageGenerationModels(models);

		expect(models).toEqual([
			{
				...imageModelMetadata,
				id: "gpt-image-2",
				name: "GPT Image 2",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.5-sunburst",
				name: "GPT Image 2.5 Sunburst",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.5-flare",
				name: "GPT Image 2.5 Flare",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.6-sunburst",
				name: "GPT Image 2.6 Sunburst",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.6-flare",
				name: "GPT Image 2.6 Flare",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2",
				name: "GPT Image 2",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.5-sunburst",
				name: "GPT Image 2.5 Sunburst",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.5-flare",
				name: "GPT Image 2.5 Flare",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.6-sunburst",
				name: "GPT Image 2.6 Sunburst",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			},
			{
				...imageModelMetadata,
				id: "gpt-image-2.6-flare",
				name: "GPT Image 2.6 Flare",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			},
		]);
	});

	it("keeps later GPT Image rows mirroring the GPT Image 2 metadata", () => {
		const models: Model[] = [];

		injectImageGenerationModels(models);

		const metadataOf = (model: Model) => {
			const { id: _id, name: _name, ...metadata } = model;
			return metadata;
		};
		for (const provider of ["openai", "openai-codex"] as const) {
			const legacy = models.find(model => model.provider === provider && model.id === "gpt-image-2");
			if (!legacy) throw new Error(`expected gpt-image-2 under ${provider}`);
			for (const id of [
				"gpt-image-2.5-sunburst",
				"gpt-image-2.5-flare",
				"gpt-image-2.6-sunburst",
				"gpt-image-2.6-flare",
			] as const) {
				const candidate = models.find(model => model.provider === provider && model.id === id);
				if (!candidate) throw new Error(`expected ${id} under ${provider}`);
				expect(metadataOf(candidate)).toEqual(metadataOf(legacy));
			}
		}
	});

	it("preserves catalog entries that already exist", () => {
		const discovered: Model<"openai-responses"> = {
			id: "gpt-image-2.5-sunburst",
			name: "Discovered name",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.test/v1",
			reasoning: false,
			input: ["text"],
			output: ["text", "image"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		};
		const models: Model[] = [discovered];

		injectImageGenerationModels(models);

		const preservedDiscovered: Model<"openai-responses"> = {
			...discovered,
			output: ["image"],
		};
		expect(models.filter(model => model.provider === "openai" && model.id === "gpt-image-2.5-sunburst")).toEqual([
			preservedDiscovered,
		]);
		expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
			"openai/gpt-image-2.5-sunburst",
			"openai/gpt-image-2",
			"openai/gpt-image-2.5-flare",
			"openai/gpt-image-2.6-sunburst",
			"openai/gpt-image-2.6-flare",
			"openai-codex/gpt-image-2",
			"openai-codex/gpt-image-2.5-sunburst",
			"openai-codex/gpt-image-2.5-flare",
			"openai-codex/gpt-image-2.6-sunburst",
			"openai-codex/gpt-image-2.6-flare",
		]);
	});
	it("commits the GPT Image 2.6 rows with the injector shape", () => {
		const injected: Model[] = [];
		injectImageGenerationModels(injected);
		const catalog = modelsJson as unknown as Record<string, Record<string, Model>>;
		for (const provider of ["openai", "openai-codex"] as const) {
			for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"] as const) {
				const expected = injected.find(model => model.provider === provider && model.id === id);
				if (!expected) throw new Error(`expected ${id} under ${provider}`);
				expect(catalog[provider]?.[id]).toEqual(expected);
			}
		}
	});
});

describe("injectAlibabaTokenPlanModels", () => {
	it("adds the DeepSeek, GLM-5.3, and Qwen 3.8 Max fallbacks exactly once", () => {
		const models: Model[] = [];

		injectAlibabaTokenPlanModels(models);
		models[0]!.name = "raw discovery name";
		models[0]!.reasoning = false;
		models[1]!.name = "raw discovery name";
		models[1]!.reasoning = false;
		injectAlibabaTokenPlanModels(models);

		expect(models).toEqual([
			expect.objectContaining({
				id: "deepseek-v4-flash-0731",
				name: "DeepSeek V4 Flash 0731",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 384_000,
			}),
			expect.objectContaining({
				id: "deepseek-v4-pro-0813",
				name: "DeepSeek V4 Pro 0813",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 384_000,
			}),
			expect.objectContaining({
				id: "deepseek-v4.1-flash",
				name: "DeepSeek V4.1 Flash",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 384_000,
			}),
			expect.objectContaining({
				id: "deepseek-v4.1-flash-1017",
				name: "DeepSeek V4.1 Flash 1017",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 384_000,
			}),
			expect.objectContaining({
				id: "glm-5.3",
				name: "GLM-5.3",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 131_072,
			}),
			expect.objectContaining({
				id: "qwen3.8-max",
				name: "Qwen3.8 Max",
				api: "openai-responses",
				provider: "alibaba-token-plan",
				reasoning: true,
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			}),
			expect.objectContaining({
				id: "qwen3.8-max-preview",
				name: "Qwen3.8 Max Preview",
				api: "openai-responses",
				provider: "alibaba-token-plan",
				reasoning: true,
				input: ["text"],
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			}),
			expect.objectContaining({
				id: "qwen4-max",
				name: "Qwen4 Max",
				api: "openai-responses",
				provider: "alibaba-token-plan",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			}),
		]);
	});

	it("restores the Qwen preview Responses transport over discovered metadata", () => {
		const models: Model[] = [
			{
				id: "qwen3.8-max-preview",
				name: "Discovered preview",
				api: "openai-completions",
				provider: "alibaba-token-plan",
				baseUrl: "https://example.invalid",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
				contextWindow: 1,
				maxTokens: 1,
			},
		];

		injectAlibabaTokenPlanModels(models);

		expect(models[0]).toMatchObject({
			api: "openai-responses",
			input: ["text"],
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});
	});

	it("removes every legacy Qwen 3.8 Max alias before restoring the canonical model", () => {
		const legacy = (): Model<"openai-responses"> => ({
			id: "qwen-3.8-max",
			name: "Legacy Qwen",
			api: "openai-responses",
			provider: "alibaba-token-plan",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1,
			maxTokens: 1,
		});
		const models: Model[] = [legacy(), legacy(), { ...legacy(), id: "qwen3.8-max" }];

		injectAlibabaTokenPlanModels(models);

		expect(models.filter(model => model.provider === "alibaba-token-plan" && model.id === "qwen-3.8-max")).toEqual(
			[],
		);
		expect(
			models.filter(model => model.provider === "alibaba-token-plan" && model.id === "qwen3.8-max"),
		).toHaveLength(1);
	});
});

describe("injectMuseSparkModels", () => {
	it("adds and corrects the authoritative OpenRouter Muse Spark route exactly once", () => {
		const models: Model[] = [];

		injectMuseSparkModels(models);
		models[0]!.reasoning = false;
		models[0]!.contextWindow = 1;
		injectMuseSparkModels(models);

		expect(models).toEqual([
			expect.objectContaining({
				id: "meta/muse-spark-1.2",
				provider: "openrouter",
				api: "openai-completions",
				reasoning: true,
				contextWindow: 1_048_576,
				maxTokens: 131_072,
				input: ["text", "image"],
				thinking: {
					mode: "effort",
					minLevel: "minimal",
					maxLevel: "xhigh",
				},
			}),
		]);
	});
});

describe("pricing normalization", () => {
	it("validates that negative pricing is not used in bundled models", () => {
		const allModels: Model[] = [];

		for (const providerModels of Object.values(modelsJson as unknown as Record<string, Record<string, Model>>)) {
			for (const model of Object.values(providerModels)) {
				allModels.push(model);
			}
		}

		// Verify that no model has negative pricing
		for (const model of allModels) {
			expect(model.cost.input).toBeGreaterThanOrEqual(0);
			expect(model.cost.output).toBeGreaterThanOrEqual(0);
			expect(model.cost.cacheRead).toBeGreaterThanOrEqual(0);
			expect(model.cost.cacheWrite).toBeGreaterThanOrEqual(0);
		}

		// Specifically verify the jev-router has been fixed
		const jevRouter = allModels.find(m => m.provider === "openrouter" && m.id === "typesafe/jev-router");
		if (jevRouter) {
			expect(jevRouter.cost.input).toBe(0);
			expect(jevRouter.cost.output).toBe(0);
		}
	});
});

describe("injectGemini4CarbonModels", () => {
	it("bundles Carbon models for google and google-vertex providers", () => {
		const models: Model[] = [];
		injectGemini4CarbonModels(models);

		expect(models.length).toBe(2);
		expect(models.map(m => m.provider)).toEqual(["google", "google-vertex"]);
		expect(models.every(m => m.id === "gemini-4-carbon")).toBe(true);
	});

	it("commits the Gemini 4 Carbon rows with correct transport specifications", () => {
		const injected: Model[] = [];
		injectGemini4CarbonModels(injected);
		const catalog = modelsJson as unknown as Record<string, Record<string, Model>>;

		const specs = [
			{ provider: "google", maxTokens: 32768, baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
			{ provider: "google-vertex", maxTokens: 65536, baseUrl: "https://{location}-aiplatform.googleapis.com" },
		];

		for (const spec of specs) {
			const actual = catalog[spec.provider]?.["gemini-4-carbon"];

			expect(actual).toBeDefined();
			expect(actual?.maxTokens).toBe(spec.maxTokens);
			expect(actual?.baseUrl).toBe(spec.baseUrl);
			expect(actual?.contextWindow).toBe(1_048_576);
			expect(actual?.cost.input).toBe(2);
			expect(actual?.cost.output).toBe(10);
			expect(actual?.cost.cacheRead).toBe(0.1);
			expect(actual?.reasoning).toBe(true);
			expect(actual?.thinking).toMatchObject({ mode: "google-level", minLevel: "low", maxLevel: "high" });
			expect(actual?.input).toEqual(["text", "image", "video"]);
			expect(actual?.output).toEqual(["text"]);
		}
	});

	it("is idempotent and preserves discovered cost on re-injection", () => {
		const models: Model[] = [];
		injectGemini4CarbonModels(models);

		// Simulate discovery updating the cost
		const googleCarbon = models.find(m => m.provider === "google");
		if (googleCarbon) {
			googleCarbon.cost = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
		}

		// Re-inject should preserve the discovered cost
		injectGemini4CarbonModels(models);

		expect(googleCarbon?.cost.input).toBe(4);
		expect(googleCarbon?.cost.output).toBe(20);
		expect(googleCarbon?.cost.cacheRead).toBe(0.2);
		expect(models.length).toBe(2); // No duplicates
	});
});

describe("generated persistent reasoning catalog rows", () => {
	const sourceModel = (provider: "openai" | "openai-codex", baseUrl: string): Model =>
		({
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
			provider,
			baseUrl,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
			contextWindow: 1_050_000,
			maxTokens: 128_000,
		}) as Model;

	it("derives the bundled persistent levels from the generator policy source", () => {
		const generated = [sourceModel("openai", ""), sourceModel("openai-codex", "https://chatgpt.com/backend-api")];
		applyGeneratedModelPolicies(generated);

		const expectedLevels = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max, Effort.Persistent];
		for (const model of generated) {
			expect(model.thinking?.levels).toEqual(expectedLevels);
			const bundled = (modelsJson as Record<string, Record<string, Model>>)[model.provider]?.[model.id];
			expect(bundled?.thinking).toEqual(model.thinking);
		}
	});

	it("does not grant persistent on a custom endpoint without explicit opt-in", () => {
		const [custom] = [sourceModel("openai", "https://example.com/v1")];
		applyGeneratedModelPolicies([custom]);

		expect(custom.thinking?.levels ?? []).not.toContain(Effort.Persistent);
	});
});
