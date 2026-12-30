#!/usr/bin/env bun

// Copilot model premium request multipliers by model identifier.
const COPILOT_PREMIUM_MULTIPLIERS: Record<string, number> = {
	"github-copilot/claude-haiku-4.5": 0.33,
	"github-copilot/claude-opus-4.6": 3,
	"github-copilot/gpt-4o": 0,
	"github-copilot/gpt-5.4-mini": 0.33,
	"github-copilot/grok-code-fast-1": 0.25,
};

import * as path from "node:path";
import { $env } from "@gajae-code/utils";
import { AuthStorage, type OAuthAccess, SqliteAuthCredentialStore } from "../src/auth-storage";
import { createModelManager } from "../src/model-manager";
import { RETIRED_MODEL_KEYS } from "../src/model-retirements";
import {
	applyGeneratedModelPolicies,
	CLOUDFLARE_FALLBACK_MODEL,
	Effort,
	linkOpenAIPromotionTargets,
	modelSupportsPersistentReasoning,
} from "../src/model-thinking";
import {
	allowsUnauthenticatedCatalogDiscovery,
	type CatalogDiscoveryConfig,
	type CatalogProviderDescriptor,
	isCatalogDescriptor,
	PROVIDER_DESCRIPTORS,
} from "../src/provider-models/descriptors";
import {
	applyReviewedGithubCopilotCapabilities,
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	type ModelsDevModel,
	mapModelsDevToModels,
	UNK_CONTEXT_WINDOW,
	UNK_MAX_TOKENS,
} from "../src/provider-models/openai-compat";
import { getGitLabDuoModels } from "../src/providers/gitlab-duo";
import { kiroApiStaticModels } from "../src/providers/kiro-api-key";
import { JWT_CLAIM_PATH } from "../src/providers/openai-codex/constants";
import type { Model, OpenAICompat } from "../src/types";
import { fetchCodexModels } from "../src/utils/discovery/codex";
import type { OAuthProvider } from "../src/utils/oauth/types";
import {
	type Catalog,
	commitCatalog,
	type EndpointRow,
	keyOf,
	parseModelSelection,
	renderSelection,
	selectionDescriptors,
	selectionRates,
	validateSelection,
} from "./selected-models";

const AZURE_OPENAI_CATALOG_MODEL_IDS = ["gpt-4.1", "gpt-4o", "gpt-4o-mini", "o3", "o3-mini"] as const;

function createAzureOpenAICatalogModels(seed: Catalog): Model<"azure-openai-responses">[] {
	return AZURE_OPENAI_CATALOG_MODEL_IDS.map(modelId => {
		const reference = seed.openai?.[modelId];
		return {
			...(reference ?? {
				name: modelId,
				reasoning: modelId.startsWith("o"),
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: UNK_CONTEXT_WINDOW,
				maxTokens: UNK_MAX_TOKENS,
			}),
			id: modelId,
			name: reference?.name ?? modelId,
			api: "azure-openai-responses",
			provider: "azure-openai",
			baseUrl: "",
		} as Model<"azure-openai-responses">;
	});
}

const packageRoot = path.join(import.meta.dir, "..");
// Keep retired selectors out of regenerated bundled catalogs.
const RETIRED_BUNDLED_MODEL_KEYS = new Set<string>(RETIRED_MODEL_KEYS);

function isRetiredBundledModel(model: Pick<Model, "provider" | "id">): boolean {
	return RETIRED_BUNDLED_MODEL_KEYS.has(`${model.provider}/${model.id}`);
}

/**
 * Keep the reviewed GPT-6 Codex rows available without authenticated discovery.
 * Astra mirrors OpenAI Codex 0.153.4's bundled model catalog; Sol and Luna ship
 * with the same Codex transport and envelope, whose 272K prompt budget is the
 * short-context boundary OpenAI publishes for the whole GPT-6 family
 * (https://developers.openai.com/api/docs/pricing). Generated policies apply the
 * public API pricing and freeform tool metadata.
 *
 * GPT-6.3 Astra is also listed in OpenAI's reviewed Codex catalog:
 * https://github.com/openai/codex/blob/068d87debb8c0a3af38a3d88c0baa9ecd7c20409/codex-rs/models-manager/models.json
 * Only the current flagship (GPT-6.3 Astra) carries `priority: 1`; every other
 * row stays in default catalog order so the flagship remains the first Codex
 * suggestion.
 */
const CODEX_GPT6_MODELS: readonly { id: string; name: string; priority?: number }[] = [
	{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", priority: 1 },
	{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
	{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
	{ id: "gpt-6-astra", name: "GPT-6 Astra" },
	{ id: "gpt-6-sol", name: "GPT-6 Sol" },
	{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
	{ id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
	{ id: "gpt-6-luna", name: "GPT-6 Luna" },
];

/** Codex GPT-6 ids that are re-injected with unknown limits; seed rows for them are reset. */
export const CODEX_GPT6_IDS: ReadonlySet<string> = new Set(CODEX_GPT6_MODELS.map(model => model.id));

export function injectCodexGpt6Models(models: Model[]): void {
	const gpt6 = (id: string, name: string, priority?: number): Model<"openai-codex-responses"> => ({
		id,
		name,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: UNK_CONTEXT_WINDOW,
		maxTokens: UNK_MAX_TOKENS,
		preferWebsockets: true,
		...(priority === undefined ? {} : { priority }),
	});
	for (const { id, name, priority } of CODEX_GPT6_MODELS) {
		const model = gpt6(id, name, priority);
		const exists = models.some(existing => existing.provider === model.provider && existing.id === model.id);
		if (!exists) models.push(model);
	}
}

const ULTRAFAST_TIER_MODEL_KEYS = new Set([
	"openai/gpt-6-astra",
	"openai/gpt-6.1-sol",
	"openai/gpt-6.2-astra",
	"openai/gpt-6.2-sol",
	"openai-codex/gpt-6-astra",
	"openai-codex/gpt-6.1-sol",
	"openai-codex/gpt-6.2-astra",
	"openai-codex/gpt-6.2-sol",
	"github-copilot/gpt-6-astra",
	"github-copilot/gpt-6.1-sol",
	"opencode-zen/gpt-6-astra",
	"opencode-zen/gpt-6.1-sol",
	"opencode-zen/gpt-6.2-astra",
	"opencode-zen/gpt-6.2-sol",
]);

const ULTRAFAST_ONLY_PROVIDERS = new Set(["github-copilot", "opencode-zen"]);

/** Preserve reviewed GPT-6 tier capabilities across dynamic catalog regeneration. */
export function applyUltrafastTierModelPolicies(models: Model[]): void {
	for (const model of models) {
		if (!ULTRAFAST_TIER_MODEL_KEYS.has(`${model.provider}/${model.id}`)) continue;
		const compat: OpenAICompat = { ...(model.compat as OpenAICompat | undefined) };
		if (ULTRAFAST_ONLY_PROVIDERS.has(model.provider)) delete compat.supportsServiceTier;
		model.compat = {
			...compat,
			supportsUltrafastTier: true,
		};
	}
}

/**
 * Dedicated image generation models registered under openai and openai-codex so
 * the image generation tool can route through a dedicated model instead of the
 * active chat model. These entries are image-only and should be excluded from
 * the chat model browser UI.
 */
const IMAGE_GENERATION_MODELS = [
	{ id: "gpt-image-2", name: "GPT Image 2" },
	{ id: "gpt-image-2.5-sunburst", name: "GPT Image 2.5 Sunburst" },
	{ id: "gpt-image-2.5-flare", name: "GPT Image 2.5 Flare" },
	{ id: "gpt-image-2.6-sunburst", name: "GPT Image 2.6 Sunburst" },
	{ id: "gpt-image-2.6-flare", name: "GPT Image 2.6 Flare" },
] as const;

function imageGenerationModelBase(id: string, name: string): Omit<Model, "api" | "provider" | "baseUrl"> {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

/**
 * Inject dedicated image generation models into providers that support them.
 * Replaces existing models with corrected output definitions to ensure they
 * are marked as image-only and excluded from ordinary chat selection.
 */
export function injectImageGenerationModels(models: Model[]): void {
	for (const { id, name } of IMAGE_GENERATION_MODELS) {
		const existingIndex = models.findIndex(m => m.provider === "openai" && m.id === id);
		if (existingIndex >= 0) {
			// Preserve discovered entry and only enforce image-only capability
			models[existingIndex].output = ["image"];
		} else {
			// Create synthetic entry for missing model
			const openAIImageModel: Model<"openai-responses"> = {
				...imageGenerationModelBase(id, name),
				api: "openai-responses",
				provider: "openai",
				baseUrl: "",
			};
			models.push(openAIImageModel);
		}
	}
	for (const { id, name } of IMAGE_GENERATION_MODELS) {
		const existingIndex = models.findIndex(m => m.provider === "openai-codex" && m.id === id);
		if (existingIndex >= 0) {
			// Preserve discovered entry and only enforce image-only capability
			models[existingIndex].output = ["image"];
		} else {
			// Create synthetic entry for missing model
			const codexImageModel: Model<"openai-codex-responses"> = {
				...imageGenerationModelBase(id, name),
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "",
			};
			models.push(codexImageModel);
		}
	}
}

/**
 * Keep the Alibaba Token Plan DeepSeek V4 Flash executor, V4.1 Flash,
 * V4 Pro 0813, GLM-5.3, and non-preview Qwen3.8 Max models available when
 * authenticated catalog discovery is unavailable during generation.
 *
 * Model IDs follow Alibaba Model Studio's published Token Plan names:
 * `deepseek-v4.1-flash`, `deepseek-v4-pro-0813`, and `glm-5.3` (the Token
 * Plan short id; Model Studio also lists `ZHIPU/GLM-5.3`). Context and
 * output envelopes copy the already-reviewed sibling rows:
 * DeepSeek V4 Flash/Pro 1M/384K, GLM-5.2 1M/128K.
 * https://www.alibabacloud.com/help/en/model-studio/models
 */
export function injectAlibabaTokenPlanModels(models: Model[]): void {
	const alibabaBaseUrl = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
	const completions = (
		id: string,
		name: string,
		contextWindow: number,
		maxTokens: number,
	): Model<"openai-completions"> => ({
		id,
		name,
		api: "openai-completions",
		provider: "alibaba-token-plan",
		baseUrl: alibabaBaseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		compat: { supportsDeveloperRole: false },
	});
	const responses = (id: string, name: string): Model<"openai-responses"> => ({
		id,
		name,
		api: "openai-responses",
		provider: "alibaba-token-plan",
		baseUrl: alibabaBaseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		compat: { supportsDeveloperRole: false },
	});
	const metadata: Model[] = [
		completions("deepseek-v4-flash-0731", "DeepSeek V4 Flash 0731", 1_000_000, 384_000),
		completions("deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813", 1_000_000, 384_000),
		completions("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1_000_000, 384_000),
		completions("deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017", 1_000_000, 384_000),
		completions("glm-5.3", "GLM-5.3", 1_000_000, 131_072),
		responses("qwen3.8-max", "Qwen3.8 Max"),
		responses("qwen3.8-max-preview", "Qwen3.8 Max Preview"),
		{ ...responses("qwen4-max", "Qwen4 Max"), input: ["text", "image"] },
	];
	for (let index = models.length - 1; index >= 0; index--) {
		const model = models[index]!;
		if (model.provider === "alibaba-token-plan" && model.id === "qwen-3.8-max") {
			models.splice(index, 1);
		}
	}
	for (const entry of metadata) {
		const existing = models.find(model => model.provider === "alibaba-token-plan" && model.id === entry.id);
		if (existing) {
			Object.assign(existing, entry);
		} else {
			models.push(entry);
		}
	}
}

/**
 * Keep Muse Spark 1.2 available through OpenRouter when live catalog
 * regeneration is unavailable or the bundled seed predates the release.
 *
 * Meta's model catalog and reasoning documentation are authoritative for the
 * model id, context window, and effort range. OpenRouter's public catalog is
 * authoritative for this provider route and pricing.
 */
export function injectMuseSparkModels(models: Model[]): void {
	const metadata: Model<"openai-completions"> = {
		id: "meta/muse-spark-1.2",
		name: "Meta: Muse Spark 1.2",
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		// GJC's current Model.input contract represents only text/image. Meta and
		// OpenRouter also accept video, audio, and PDF/file inputs for this model;
		// those modalities remain intentionally unadvertised until the shared model
		// contract and request pipelines can represent them end to end.
		input: ["text", "image"],
		cost: { input: 1.25, output: 4.25, cacheRead: 0.15, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		thinking: {
			mode: "effort",
			minLevel: Effort.Minimal,
			maxLevel: Effort.XHigh,
		},
	};
	const existing = models.find(model => model.provider === metadata.provider && model.id === metadata.id);
	if (existing) {
		Object.assign(existing, metadata);
	} else {
		models.push(metadata);
	}
}

/**
 * JetBrains AI (Junie) is not published on models.dev and exposes no model-list
 * endpoint, so its catalog is declared statically.
 *
 * The ids are the CLI's own authoritative list (`junie --model <invalid>` prints
 * it), cross-checked against the model constants compiled into the Junie CLI
 * 2470.4 jar. The CLI additionally offers bare `opus`/`sonnet`/`gpt`/`grok`
 * aliases, but those are client-side shorthands the gateway rejects with
 * `Model not found for tag`, so they are deliberately excluded.
 *
 * The gateway multiplexes transports by family, selected with the `X-LLM-Model`
 * routing header, all captured from live traffic:
 *   - Claude  -> `X-LLM-Model: anthropic`, Anthropic Messages on `/v1/messages`
 *   - GPT     -> `X-LLM-Model: openai`, Chat Completions on `/v1/chat/completions`,
 *                except `gpt-5.3-codex` which is Responses-only (Chat Completions
 *                rejects it with `OpenAI Completions Proxy API is not supported`)
 *   - Gemini  -> `X-LLM-Model: google`, proprietary Grazie translation protocol
 *   - Grok    -> `X-LLM-Model: grok`
 *
 * Claude and GPT are verified end to end against the live gateway. Gemini and
 * Grok are listed from the same authoritative source but their transports are
 * not implemented here, so they are intentionally NOT bundled — shipping a
 * catalog entry GJC cannot dispatch would fail at request time instead of being
 * absent from `/model`.
 *
 * `contextWindow` and `maxTokens` are the gateway's enforced ceilings, probed
 * directly rather than copied from Junie CLI's request values (the CLI sends much
 * smaller per-model budgets, which are its own policy, not the endpoint limit).
 * Claude rejects with `prompt is too long: N tokens > 1000000 maximum`; GPT with
 * `Input tokens exceed the configured limit of 922000 tokens`. Both families cap
 * output at 128000.
 */
export const JETBRAINS_JUNIE_BASE_URL = "https://ingrazzio-cloud-prod.labs.jb.gg";

/**
 * The OpenAI transports append a bare `/chat/completions` (or `/responses`) to
 * `baseUrl`, whereas the Anthropic transport supplies its own `/v1` prefix. The
 * gateway only serves the `/v1`-prefixed routes, so the GPT lane pins it here.
 */
const JETBRAINS_JUNIE_OPENAI_BASE_URL = `${JETBRAINS_JUNIE_BASE_URL}/v1`;

const JETBRAINS_JUNIE_ANTHROPIC_HEADERS: Record<string, string> = {
	"X-LLM-Model": "anthropic",
	"X-Keep-Path": "true",
};

const JETBRAINS_JUNIE_OPENAI_HEADERS: Record<string, string> = {
	"X-LLM-Model": "openai",
	"X-Keep-Path": "true",
};

/** Gateway-enforced output ceiling, probed against the live endpoint. */
const JETBRAINS_JUNIE_MAX_TOKENS = 128_000;
/** Gateway-enforced prompt ceiling for the Claude lane, probed live. */
const JETBRAINS_JUNIE_ANTHROPIC_CONTEXT_WINDOW = 1_000_000;
/** Gateway-enforced prompt ceiling for the GPT lane, probed live. */
const JETBRAINS_JUNIE_OPENAI_CONTEXT_WINDOW = 922_000;

export function injectJetBrainsJunieModels(models: Model[]): void {
	const claudeModels: Model<"anthropic-messages">[] = [
		{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Junie)" },
		{ id: "claude-sonnet-5", name: "Claude Sonnet 5 (Junie)" },
		{ id: "claude-opus-4-6", name: "Claude Opus 4.6 (Junie)" },
		{ id: "claude-opus-4-7", name: "Claude Opus 4.7 (Junie)" },
		{ id: "claude-opus-4-8", name: "Claude Opus 4.8 (Junie)" },
		{ id: "claude-opus-5", name: "Claude Opus 5 (Junie)" },
		{ id: "claude-fable-5", name: "Claude Fable 5 (Junie)" },
	].map(({ id, name }) => ({
		id,
		name,
		api: "anthropic-messages",
		provider: "jetbrains-junie",
		baseUrl: JETBRAINS_JUNIE_BASE_URL,
		reasoning: true,
		input: ["text", "image"],
		// JetBrains bills these through a JetBrains AI subscription, not per token.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: JETBRAINS_JUNIE_ANTHROPIC_CONTEXT_WINDOW,
		maxTokens: JETBRAINS_JUNIE_MAX_TOKENS,
		// `applyGeneratedModelPolicies` derives the adaptive thinking config from the model id.
		headers: JETBRAINS_JUNIE_ANTHROPIC_HEADERS,
	}));

	const gptCompletionsModels: Model<"openai-completions">[] = [
		{ id: "gpt-5-2025-08-07", name: "GPT-5 (Junie)" },
		{ id: "gpt-5.2-2025-12-11", name: "GPT-5.2 (Junie)" },
		{ id: "gpt-5.4", name: "GPT-5.4 (Junie)" },
		{ id: "gpt-5.5", name: "GPT-5.5 (Junie)" },
		{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna (Junie)" },
		{ id: "gpt-5.6-sol", name: "GPT-5.6 Sol (Junie)" },
		{ id: "gpt-5.6-terra", name: "GPT-5.6 Terra (Junie)" },
	].map(({ id, name }) => ({
		id,
		name,
		api: "openai-completions",
		provider: "jetbrains-junie",
		baseUrl: JETBRAINS_JUNIE_OPENAI_BASE_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: JETBRAINS_JUNIE_OPENAI_CONTEXT_WINDOW,
		maxTokens: JETBRAINS_JUNIE_MAX_TOKENS,
		headers: JETBRAINS_JUNIE_OPENAI_HEADERS,
	}));

	// Responses-only: the Chat Completions route rejects this id outright.
	const gptResponsesModels: Model<"openai-responses">[] = [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex (Junie)" }].map(
		({ id, name }) => ({
			id,
			name,
			api: "openai-responses",
			provider: "jetbrains-junie",
			baseUrl: JETBRAINS_JUNIE_OPENAI_BASE_URL,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: JETBRAINS_JUNIE_OPENAI_CONTEXT_WINDOW,
			maxTokens: JETBRAINS_JUNIE_MAX_TOKENS,
			headers: JETBRAINS_JUNIE_OPENAI_HEADERS,
		}),
	);

	const junieModels: Model[] = [...claudeModels, ...gptCompletionsModels, ...gptResponsesModels];

	for (const metadata of junieModels) {
		const existing = models.find(model => model.provider === "jetbrains-junie" && model.id === metadata.id);
		if (existing) {
			Object.assign(existing, metadata);
		} else {
			models.push(metadata);
		}
	}
}

/**
 * Bundle the static Kiro (Amazon Q Developer / CodeWhisperer) catalog so both
 * the AWS Builder ID OAuth path and the `ksk_` API-key path have selectable
 * models out of the box. Kiro has no public unauthenticated model-listing
 * endpoint, so this mirrors the same static catalog `kiroApiStaticModels()`
 * uses for the API-key discovery fallback (issue #5064).
 */
export function injectKiroModels(models: Model[]): void {
	const kiroModels = kiroApiStaticModels();
	for (const metadata of kiroModels) {
		const existing = models.find(model => model.provider === "kiro" && model.id === metadata.id);
		if (existing) {
			Object.assign(existing, metadata);
		} else {
			models.push(metadata);
		}
	}
}

/**
 * Bundle the Google AI Ultra plan catalog (port of pi#12614). The plan's Interactions API has no
 * model-list endpoint, so the partner docs require this fixed list. Usage is covered by the plan,
 * so the cost is zero. Thinking levels per the partner docs: Hydrogen and Neon low..xhigh, Carbon
 * low..high, Flash-Lite minimal..high; the selected effort is sent verbatim as `thinking_level`.
 */
export function injectGoogleAiUltraModels(models: Model[]): void {
	const ultra = (id: string, name: string, minLevel: Effort, maxLevel: Effort): Model<"google-interactions"> => ({
		id,
		name,
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		thinking: { mode: "effort", minLevel, maxLevel },
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
	const metadata: Model[] = [
		ultra("gemini-4-hydrogen", "Gemini 4 Hydrogen", Effort.Low, Effort.XHigh),
		ultra("gemini-4-neon", "Gemini 4 Neon", Effort.Low, Effort.XHigh),
		ultra("gemini-4-carbon", "Gemini 4 Carbon", Effort.Low, Effort.High),
		ultra("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", Effort.Minimal, Effort.High),
	];
	for (let index = models.length - 1; index >= 0; index--) {
		const model = models[index]!;
		if (model.provider === "google-ai-ultra" && !metadata.some(entry => entry.id === model.id)) {
			models.splice(index, 1);
		}
	}
	for (const entry of metadata) {
		const existing = models.find(model => model.provider === "google-ai-ultra" && model.id === entry.id);
		if (existing) {
			Object.assign(existing, entry);
		} else {
			models.push(entry);
		}
	}
}

/**
 * Bundle Gemini 4 Carbon models for google and google-vertex
 * providers with per-transport specifications (context window, maxTokens, baseUrl).
 *
 * All variants support thinking with levels low, medium, and high.
 * Per-transport limits from models.dev:
 * - google (google-generative-ai): maxTokens 32768
 * - google-vertex: maxTokens 65536
 */
export function injectGemini4CarbonModels(models: Model[]): void {
	const carbonBase = {
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		contextWindow: 1_048_576,
		cost: {
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 0,
		},
		input: ["text", "image" as const],
		output: ["text" as const],
		reasoning: true,
		thinking: {
			mode: "google-level" as const,
			minLevel: "low" as const,
			maxLevel: "high" as const,
		},
	};

	const carbonModels: Model[] = [
		{
			...carbonBase,
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			maxTokens: 32_768,
		} as Model<"google-generative-ai">,
		{
			...carbonBase,
			api: "google-vertex",
			provider: "google-vertex",
			baseUrl: "https://{location}-aiplatform.googleapis.com",
			maxTokens: 65_536,
		} as Model<"google-vertex">,
	];

	for (const metadata of carbonModels) {
		const existing = models.find(model => model.provider === metadata.provider && model.id === metadata.id);
		if (existing) {
			// Update transport/capability specs but preserve discovered cost from models.dev.
			// This ensures Dec 1+ price updates aren't overwritten by introductory rates.
			existing.api = metadata.api;
			existing.baseUrl = metadata.baseUrl;
			existing.maxTokens = metadata.maxTokens;
			existing.contextWindow = metadata.contextWindow;
			existing.input = metadata.input;
			existing.output = metadata.output;
			existing.reasoning = metadata.reasoning;
			existing.thinking = metadata.thinking;
			// Preserve cost from discovery if it exists; only set if absent
			if (!existing.cost || (existing.cost.input === 0 && existing.cost.output === 0)) {
				existing.cost = metadata.cost;
			}
		} else {
			models.push(metadata);
		}
	}
}

async function resolveProviderApiKey(providerId: string, catalog: CatalogDiscoveryConfig): Promise<string | undefined> {
	for (const envVar of catalog.envVars) {
		const value = $env[envVar as keyof typeof $env];
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}

	try {
		const store = await SqliteAuthCredentialStore.open();
		const authStorage = new AuthStorage(store);
		try {
			await authStorage.reload();
			const storedApiKey = await authStorage.getApiKey(providerId);
			if (storedApiKey) {
				return storedApiKey;
			}
			if (catalog.oauthProvider) {
				// AuthStorage.getApiKey refreshes through the broker-aware
				// single-flighted machinery, so a build-time invocation no
				// longer silently falls back to bundled models when an
				// expired-but-refreshable OAuth credential is on disk.
				const oauthKey = await authStorage.getApiKey(catalog.oauthProvider);
				if (oauthKey) {
					return oauthKey;
				}
			}
		} finally {
			store.close();
		}
	} catch {
		// Ignore missing/unreadable auth storage.
	}

	return undefined;
}

async function fetchProviderModelsFromCatalog(
	descriptor: CatalogProviderDescriptor,
	rows?: EndpointRow[],
): Promise<Model[]> {
	const apiKey = await resolveProviderApiKey(descriptor.providerId, descriptor.catalogDiscovery);

	if (!apiKey && !allowsUnauthenticatedCatalogDiscovery(descriptor)) {
		console.log(`No ${descriptor.catalogDiscovery.label} credentials found (env or agent.db), using fallback models`);
		return [];
	}

	try {
		console.log(`Fetching models from ${descriptor.catalogDiscovery.label} model manager...`);
		const manager = createModelManager(
			descriptor.createModelManagerOptions({
				apiKey,
				onCatalogRow: rows && ((id, row) => rows.push({ key: `${descriptor.providerId}/${id}`, ...row })),
			}),
		);
		const result = await manager.refresh("online");
		// An online refresh can still include cached and static rows.
		const fresh = rows ? new Set(result.fetched ? result.dynamicModelIds : []) : undefined;
		const models = result.models.filter(
			model => model.provider === descriptor.providerId && (!fresh || fresh.has(model.id)),
		);
		if (models.length === 0) {
			console.warn(`${descriptor.catalogDiscovery.label} discovery returned no models, using fallback models`);
			return [];
		}
		console.log(`Fetched ${models.length} models from ${descriptor.catalogDiscovery.label} model manager`);
		return models;
	} catch (error) {
		console.error(`Failed to fetch ${descriptor.catalogDiscovery.label} models:`, error);
		return [];
	}
}

async function loadModelsDevData(raw?: Map<Model, ModelsDevModel>): Promise<Model[]> {
	try {
		console.log("Fetching models from models.dev API...");
		const response = await fetch("https://models.dev/api.json");
		if (raw && !response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
		const data = await response.json();
		const models = mapModelsDevToModels(
			data as Record<string, unknown>,
			raw ? selectionDescriptors(raw) : MODELS_DEV_PROVIDER_DESCRIPTORS,
		);
		models.sort((a, b) => a.id.localeCompare(b.id));
		console.log(`Loaded ${models.length} tool-capable models from models.dev`);
		return models;
	} catch (error) {
		console.error("Failed to load models.dev data:", error);
		return [];
	}
}

function createGlobalModelsDevReferenceMap(modelsDevModels: readonly Model[]): Map<string, Model> {
	const references = new Map<string, Model>();
	for (const model of modelsDevModels) {
		const existing = references.get(model.id);
		if (!existing) {
			references.set(model.id, model);
			continue;
		}
		if (model.contextWindow > existing.contextWindow) {
			references.set(model.id, model);
			continue;
		}
		if (model.contextWindow === existing.contextWindow && model.maxTokens > existing.maxTokens) {
			references.set(model.id, model);
		}
	}
	return references;
}

function inheritModelsDevLimit(value: number, referenceValue: number, unspecifiedValue: number): number {
	return value === unspecifiedValue ? referenceValue : value;
}

export interface SeedLimitPreservation {
	contextWindow: number | undefined;
	maxTokens: number | undefined;
}

/**
 * Preserve known limits from seed models that will be excluded during regeneration.
 * This ensures that if discovery fails, we can restore known values instead of
 * persisting UNK markers that cause premature compaction and capacity understatement.
 */
function preserveSeedLimits(
	prevModelsJson: Record<string, Record<string, Model>>,
	codexGpt6Ids: ReadonlySet<string>,
): Map<string, SeedLimitPreservation> {
	const preserved = new Map<string, SeedLimitPreservation>();
	for (const models of Object.values(prevModelsJson)) {
		for (const model of Object.values(models)) {
			if (model.provider === "openai-codex" && codexGpt6Ids.has(model.id)) {
				const key = `${model.provider}/${model.id}`;
				preserved.set(key, {
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
				});
			}
		}
	}
	return preserved;
}

/**
 * Restore known seed limits for models that still have UNK markers after discovery.
 * This protects against transient external failures (unavailable models.dev, network issues)
 * that would otherwise overwrite resolved limits with unknown markers.
 */
export function restoreSeedLimits(models: Model[], seedLimits: Map<string, SeedLimitPreservation>): Model[] {
	return models.map(model => {
		const preserved = seedLimits.get(`${model.provider}/${model.id}`);
		if (!preserved) {
			return model;
		}
		// Each limit is restored independently: discovery can leave either or both unknown.
		const contextWindow =
			model.contextWindow === UNK_CONTEXT_WINDOW
				? (preserved.contextWindow ?? model.contextWindow)
				: model.contextWindow;
		const maxTokens = model.maxTokens === UNK_MAX_TOKENS ? (preserved.maxTokens ?? model.maxTokens) : model.maxTokens;
		if (contextWindow === model.contextWindow && maxTokens === model.maxTokens) {
			return model;
		}
		return { ...model, contextWindow, maxTokens };
	});
}

function applyGlobalModelsDevFallback(models: readonly Model[], modelsDevModels: readonly Model[]): Model[] {
	const providerScopedKeys = new Set(modelsDevModels.map(model => `${model.provider}/${model.id}`));
	const globalReferences = createGlobalModelsDevReferenceMap(modelsDevModels);
	return models.map(model => {
		if (providerScopedKeys.has(`${model.provider}/${model.id}`)) {
			return model;
		}
		const reference = globalReferences.get(model.id);
		if (!reference) {
			return model;
		}
		// For Codex models, inherit all metadata from models.dev to ensure consistency.
		// For provider-specific models (kiro, junie, etc.), only inherit limits to preserve
		// their own capability definitions and naming.
		if (model.provider === "openai-codex") {
			return {
				...model,
				name: reference.name,
				reasoning: reference.reasoning,
				input: reference.input,
				// Fill unknown endpoint limits from same-id models.dev references.
				contextWindow: inheritModelsDevLimit(model.contextWindow, reference.contextWindow, UNK_CONTEXT_WINDOW),
				maxTokens: inheritModelsDevLimit(model.maxTokens, reference.maxTokens, UNK_MAX_TOKENS),
			};
		}
		// For other providers, only fill unknown limits, preserving provider-specific metadata.
		return {
			...model,
			contextWindow: inheritModelsDevLimit(model.contextWindow, reference.contextWindow, UNK_CONTEXT_WINDOW),
			maxTokens: inheritModelsDevLimit(model.maxTokens, reference.maxTokens, UNK_MAX_TOKENS),
		};
	});
}

function applyPremiumMultiplierOverrides(models: readonly Model[]): Model[] {
	return models.map(model => {
		const premiumMultiplier = COPILOT_PREMIUM_MULTIPLIERS[`${model.provider}/${model.id}`];
		if (premiumMultiplier === undefined) {
			return model;
		}
		if (model.premiumMultiplier === premiumMultiplier) {
			return model;
		}
		return {
			...model,
			premiumMultiplier,
		};
	});
}
function hasBillableCost(cost: Model["cost"]): boolean {
	return cost.input !== 0 || cost.output !== 0 || cost.cacheRead !== 0 || cost.cacheWrite !== 0;
}

function applyCodexPricingFallback(models: readonly Model[]): Model[] {
	const openAIModels = new Map(
		models
			.filter(model => model.provider === "openai" && hasBillableCost(model.cost))
			.map(model => [model.id, model.cost]),
	);

	return models.map(model => {
		if (model.provider !== "openai-codex" || model.api !== "openai-codex-responses") {
			return model;
		}
		if (hasBillableCost(model.cost)) {
			return model;
		}

		const openAICost = openAIModels.get(model.id);
		if (!openAICost) {
			return model;
		}

		return {
			...model,
			cost: { ...openAICost },
		};
	});
}

// Catalog sources occasionally omit image input for recent Claude Opus variants
// (e.g. kilo/venice "-fast" entries) even though every Claude Opus model is
// vision-capable. Correct those so capability advertising stays consistent
// across providers. Runs after the dynamic merge so it survives regeneration.
//
// The list is an explicit allowlist of reviewed generations rather than a
// `claude-opus-*` prefix match: a future generation must be reviewed before we
// assert capabilities for it. `claude-opus-vision.test.ts` imports this list and
// fails when the catalog bundles a newer Opus generation than any declared here.
export const VISION_CORRECTED_CLAUDE_OPUS_GENERATIONS: readonly number[] = [4.8, 5, 5.5, 5.6];

/**
 * Known separator-less generation aliases. Upstream normally writes
 * `claude-opus-4-5`, but a few catalogs collapse it to `claude-opus-45`. This is
 * an explicit list so a future two-digit major (`claude-opus-10`) is read as
 * generation 10 rather than silently as 1.0.
 */
const COMPACT_CLAUDE_OPUS_ALIASES: Readonly<Record<string, number>> = {
	"41": 4.1,
	"45": 4.5,
	"46": 4.6,
	"47": 4.7,
	"48": 4.8,
};

/**
 * Extract the Claude Opus generation from a model id, ignoring provider
 * prefixes, region prefixes, and trailing aliases or date suffixes:
 * `claude-opus-4-8` and `anthropic.claude-opus-4-8` -> 4.8, `claude-opus-5-fast`
 * -> 5, `claude-opus-45` -> 4.5, `claude-opus-4-20250514` -> 4,
 * `claude-opus-10` -> 10. Returns undefined when the id is not a Claude Opus
 * model.
 */
export function claudeOpusGeneration(modelId: string): number | undefined {
	const match = modelId
		.toLowerCase()
		.replace(/\./g, "-")
		.match(/claude-opus-(\d+)(?:-(\d)(?![\d]))?/);
	if (!match) return undefined;
	const [, major, minor] = match;
	if (minor !== undefined) return Number(major) + Number(minor) / 10;
	return COMPACT_CLAUDE_OPUS_ALIASES[major] ?? Number(major);
}

function applyClaudeOpusVisionCorrections(models: readonly Model[]): Model[] {
	return models.map(model => {
		const generation = claudeOpusGeneration(model.id);
		if (generation === undefined || !VISION_CORRECTED_CLAUDE_OPUS_GENERATIONS.includes(generation)) {
			return model;
		}
		if (model.input.includes("image")) {
			return model;
		}
		return { ...model, input: [...model.input, "image"] };
	});
}

async function getOAuthAccessFromStorage(provider: OAuthProvider): Promise<OAuthAccess | null> {
	try {
		const store = await SqliteAuthCredentialStore.open();
		const authStorage = new AuthStorage(store);
		try {
			await authStorage.reload();
			// `getOAuthAccess` runs the full AuthStorage refresh pipeline so an
			// expired-but-refreshable credential gets rotated before discovery,
			// and identity metadata (accountId/projectId/email) flows through
			// for OpenAI code backend/Antigravity downstream calls.
			return (await authStorage.getOAuthAccess(provider)) ?? null;
		} finally {
			store.close();
		}
	} catch {
		return null;
	}
}

/**
 * Extract accountId from a OpenAI code backend JWT access token.
 */
function extractCodexAccountId(accessToken: string): string | null {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return null;
		const payload = parts[1] ?? "";
		const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf-8"));
		const accountId = decoded?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : null;
	} catch {
		return null;
	}
}

async function fetchCodexDiscoveryModels(): Promise<Model<"openai-codex-responses">[]> {
	const access = await getOAuthAccessFromStorage("openai-codex");
	if (!access) {
		return [];
	}
	try {
		console.log("Fetching models from OpenAI code API...");
		const accessToken = access.accessToken;
		const accountId = access.accountId ?? extractCodexAccountId(accessToken);
		const codexDiscovery = await fetchCodexModels({
			accessToken,
			accountId: accountId ?? undefined,
		});
		if (codexDiscovery === null) {
			console.warn("OpenAI code API fetch failed");
			return [];
		}
		if (codexDiscovery.models.length > 0) {
			console.log(`Fetched ${codexDiscovery.models.length} models from OpenAI code API`);
			return codexDiscovery.models;
		}
		return [];
	} catch (error) {
		console.error("Failed to fetch OpenAI code models:", error);
		return [];
	}
}

export async function generateModels(args: string[], catalogPath = path.join(packageRoot, "src/models.json")) {
	const only = parseModelSelection(args);
	const text = await Bun.file(catalogPath).text();
	const prevModelsJson: Catalog = JSON.parse(text);
	// Fetch models from dynamic sources
	const raw = new Map<Model, ModelsDevModel>();
	const endpointRows: EndpointRow[] = [];
	const modelsDevModels = await loadModelsDevData(only && raw);
	// In selected mode, never look up credentials for unrelated providers or for keys already supplied by models.dev.
	const pending = new Set(only);
	if (only) {
		for (const model of modelsDevModels) pending.delete(keyOf(model));
	}
	const providersToFetch = new Set([...pending].map(key => key.slice(0, key.indexOf("/"))));
	const needsDiscovery = (provider: string) => !only || providersToFetch.has(provider);
	const catalogProviderModels = (
		await Promise.all(
			PROVIDER_DESCRIPTORS.filter(isCatalogDescriptor)
				.filter(descriptor => needsDiscovery(descriptor.providerId))
				.map(descriptor => fetchProviderModelsFromCatalog(descriptor, only && endpointRows)),
		)
	).flat();
	// Static providers cannot supply a fresh key. Their existing rows still come from the seed.
	const staticModels = only ? [] : [...getGitLabDuoModels(), ...createAzureOpenAICatalogModels(prevModelsJson)];
	let allModels = applyGlobalModelsDevFallback(
		[...modelsDevModels, ...catalogProviderModels, ...staticModels],
		modelsDevModels,
	);

	if (!allModels.some(model => model.provider === "cloudflare-ai-gateway")) {
		allModels.push(CLOUDFLARE_FALLBACK_MODEL);
	}

	// Codex discovery supplies no prices of its own.
	const codexModels = only ? [] : await fetchCodexDiscoveryModels();
	if (codexModels.length > 0) {
		console.log(`Added ${codexModels.length} models from OpenAI code discovery`);
		allModels.push(...codexModels);
	}
	if (only) {
		validateSelection(only, raw, modelsDevModels, catalogProviderModels, endpointRows);
	}

	// Merge previous models.json entries as fallback for any provider/model
	// not fetched dynamically. This replaces all hardcoded fallback lists —
	// static-only providers (vertex), auth-gated providers when
	// credentials are unavailable, and ad-hoc model additions all persist
	// through the existing models.json seed.
	// Discovery-only providers (local inference servers) — never bundle static models.
	// Skip Codex gpt-6 models: they will be re-injected with UNK limits to inherit from models.dev.
	const discoveryOnlyProviders = new Set(["ollama", "sglang", "vllm"]);
	const codexGpt6Ids = CODEX_GPT6_IDS;
	const fetchedKeys = new Set(allModels.map(keyOf));

	// Preserve known limits from seed models that will be excluded, in case discovery fails
	const seedLimits = preserveSeedLimits(prevModelsJson, codexGpt6Ids);

	for (const models of Object.values(prevModelsJson)) {
		for (const model of Object.values(models)) {
			if (
				!fetchedKeys.has(`${model.provider}/${model.id}`) &&
				!discoveryOnlyProviders.has(model.provider) &&
				!isRetiredBundledModel(model) &&
				!(model.provider === "openai-codex" && codexGpt6Ids.has(model.id))
			) {
				allModels.push(model.provider === "openai" ? { ...model, baseUrl: "" } : model);
			}
		}
	}
	allModels = allModels.filter(model => !isRetiredBundledModel(model));

	allModels = applyGlobalModelsDevFallback(allModels, modelsDevModels);
	allModels = applyPremiumMultiplierOverrides(allModels);
	allModels = applyCodexPricingFallback(allModels);
	allModels = applyClaudeOpusVisionCorrections(allModels);
	injectCodexGpt6Models(allModels);
	injectAlibabaTokenPlanModels(allModels);
	injectJetBrainsJunieModels(allModels);
	injectKiroModels(allModels);
	injectGoogleAiUltraModels(allModels);
	injectGemini4CarbonModels(allModels);
	// Re-apply models.dev fallback after injections to inherit context/token limits
	// from models.dev for injected models that use UNK_CONTEXT_WINDOW and UNK_MAX_TOKENS.
	allModels = applyGlobalModelsDevFallback(allModels, modelsDevModels);
	// Restore known seed limits for Codex models that still have UNK markers after discovery.
	// This protects against transient failures (unavailable models.dev, network issues) that
	// would otherwise overwrite known limits with unknown markers.
	allModels = restoreSeedLimits(allModels, seedLimits);
	applyReviewedGithubCopilotCapabilities(allModels);
	applyGeneratedModelPolicies(allModels);
	// Persistent reasoning is an opt-in catalog capability derived by the policy
	// source. Fail generation if a supported first-party model omits the level.
	for (const model of allModels) {
		if (modelSupportsPersistentReasoning(model) && !model.thinking?.levels?.includes(Effort.Persistent)) {
			throw new Error(`Generated ${model.provider}/${model.id} is missing persistent thinking level`);
		}
	}
	// This provider-specific correction must run after generic policy inference,
	// which otherwise caps unknown OpenAI-compatible models at `high`.
	injectMuseSparkModels(allModels);
	linkOpenAIPromotionTargets(allModels);
	injectImageGenerationModels(allModels);
	applyUltrafastTierModelPolicies(allModels);

	// Group by provider and sort each provider's models
	const providers: Catalog = Object.create(null);
	for (const model of allModels) {
		if (discoveryOnlyProviders.has(model.provider)) continue;
		// The first source wins, including for literal IDs such as "constructor".
		providers[model.provider] ??= Object.create(null);
		providers[model.provider][model.id] ??= model;
	}

	if (only) {
		const rates = selectionRates(modelsDevModels, raw, catalogProviderModels, endpointRows);
		const output = renderSelection(text, providers, only, rates);
		if (output === text) {
			console.log("No new models selected.");
			return;
		}
		await commitCatalog(catalogPath, text, output);
		console.log("Added selected models to src/models.json");
		return;
	}

	// Sort providers alphabetically and models within each provider by ID
	const sortObj = <V>(o: Record<string, V>): Record<string, V> => {
		return Object.fromEntries(
			Object.entries(o)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([id, model]) => [id, model]),
		);
	};

	const MODELS: Record<string, Record<string, Model>> = sortObj(providers);
	for (const key in MODELS) {
		MODELS[key] = sortObj(MODELS[key]);
	}

	// Generate JSON file
	await commitCatalog(catalogPath, text, JSON.stringify(MODELS, null, "\t"));
	console.log("Generated src/models.json");

	// Print statistics
	const totalModels = allModels.length;
	const reasoningModels = allModels.filter(m => m.reasoning).length;

	console.log(`
Model Statistics:`);
	console.log(`  Total tool-capable models: ${totalModels}`);
	console.log(`  Reasoning-capable models: ${reasoningModels}`);

	for (const [provider, models] of Object.entries(MODELS)) {
		console.log(`  ${provider}: ${Object.keys(models).length} models`);
	}
}

if (import.meta.main) {
	generateModels(process.argv.slice(2)).catch(error => {
		console.error(error);
		process.exitCode = 1;
	});
}
