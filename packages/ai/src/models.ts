import { readFileSync } from "node:fs";
import { $credentialEnv } from "@gajae-code/utils";
import { registerProviderSafetyStopModel } from "./adapter-internals/provider-safety-stop";
import {
	getAnthropicCacheWriteOneHourRate,
	getAnthropicModelCost,
	getNodecodeModelCost,
	getOpenAIModelCost,
} from "./model-pricing";
import { isRetiredModelKey } from "./model-retirements";
import { applyGeneratedModelPolicies, Effort } from "./model-thinking";
// `with { type: "file" }` is embedded by `bun build --compile` and resolves to
// the bunfs path inside standalone binaries (and to the on-disk path in dev).
// A plain `createRequire` of a `.json` listed as an extra compile entrypoint is
// NOT emitted into the bunfs, and its cwd-fallback masks the failure whenever
// the process runs inside a repo checkout — see PR body for the minimal repro.
import modelsJsonPath from "./models.json" with { type: "file" };
import type { Api, KnownProvider, LongContextPricing, Model, ModelCost, Usage } from "./types";

/**
 * Static bundled model registry loaded lazily from `models.json`.
 *
 * This module intentionally exposes compile-time defaults only.
 * It does not include runtime discovery, models.dev overlays, or on-disk cache state.
 *
 * For runtime-aware resolution, use `createModelManager()` / `resolveProviderModels()`.
 */
type BundledCatalog = typeof import("./models.json");

let bundledCatalog: BundledCatalog | undefined;
let bundledCatalogOwned = false;
let bundledCatalogRemaining = 0;
let bundledCatalogExhausted = false;
let providerNames: KnownProvider[] | undefined;
const providerModelRegistry: Map<string, Map<string, Model<Api>>> = new Map();

function getBundledCatalog(): BundledCatalog | undefined {
	// TS types a .json import as its contents; at runtime `with { type: "file" }`
	// yields the file path (bunfs path in compiled binaries, disk path in dev).
	if (bundledCatalog !== undefined) return bundledCatalog;
	if (bundledCatalogExhausted) return undefined;
	const resource = modelsJsonPath as unknown;
	if (typeof resource === "string") {
		bundledCatalog = JSON.parse(readFileSync(resource, "utf8")) as BundledCatalog;
		bundledCatalogOwned = true;
	} else if (resource !== null && typeof resource === "object") {
		bundledCatalog = resource as BundledCatalog;
		bundledCatalogOwned = false;
	} else {
		throw new Error("Bundled models catalog resource is invalid.");
	}
	const keys = Object.keys(bundledCatalog) as KnownProvider[];
	providerNames ??= keys;
	bundledCatalogRemaining = keys.length;
	return bundledCatalog;
}

function getProviderModels(provider: GeneratedProvider): Map<string, Model<Api>> | undefined {
	const cached = providerModelRegistry.get(provider);
	if (cached) return cached;
	const catalog = getBundledCatalog();
	if (!catalog) return undefined;
	const models = catalog[provider];
	if (!models) return undefined;
	const policyBatchIds: string[] = [];
	const policyBatch: Model<Api>[] = [];
	for (const [id, rawModel] of Object.entries(models)) {
		if (isRetiredModelKey(provider, id)) {
			continue;
		}
		let normalized = rawModel as Model<Api>;
		if (normalized.id === "minimax-m3" && normalized.name === "MiniMax M3") {
			normalized = { ...normalized, name: "MiniMax-M3" };
		}
		policyBatchIds.push(id);
		policyBatch.push(normalized);
	}
	// Release each raw provider slice from the parsed JSON tree once extracted so
	// the full ~2.6 MB raw catalog AST can be reclaimed after static model load.
	if (bundledCatalogOwned) {
		delete (catalog as Record<string, unknown>)[provider];
		bundledCatalogRemaining -= 1;
		if (bundledCatalogRemaining <= 0) {
			bundledCatalog = undefined;
			bundledCatalogExhausted = true;
		}
	}
	// MiniMax's Anthropic M Plan selector is newer than the generated catalog
	// seed and must remain available in offline/static model lists. Its 1M
	// context, 256K output cap, pricing, and effort levels are documented at
	// https://platform.minimax.io/docs/guides/text-generation and
	// https://platform.minimax.io/docs/pricing/overview.
	if (provider === "minimax" && !policyBatchIds.includes("MiniMax-M4[1m]")) {
		const miniMaxM4: Model<"anthropic-messages"> = {
			id: "MiniMax-M4[1m]",
			name: "MiniMax-M4[1m]",
			api: "anthropic-messages",
			provider: "minimax",
			baseUrl: "https://api.minimax.io/anthropic",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 256_000,
			thinking: {
				mode: "anthropic-adaptive",
				minLevel: Effort.Low,
				maxLevel: Effort.Max,
				defaultLevel: Effort.Max,
				levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			},
		};
		policyBatchIds.push(miniMaxM4.id);
		policyBatch.push(miniMaxM4);
	}
	if (policyBatch.length > 0) {
		applyGeneratedModelPolicies(policyBatch);
	}
	const providerModels = new Map<string, Model<Api>>();
	for (let i = 0; i < policyBatch.length; i++) {
		const bundledModel = policyBatch[i]!;
		registerProviderSafetyStopModel(bundledModel);
		providerModels.set(policyBatchIds[i]!, bundledModel);
	}
	providerModelRegistry.set(provider, providerModels);
	return providerModels;
}

export type GeneratedProvider = keyof BundledCatalog;

export function getBundledModel<TApi extends Api = Api>(provider: GeneratedProvider, modelId: string): Model<TApi> {
	const providerModels = getProviderModels(provider);
	return providerModels?.get(modelId) as Model<TApi>;
}

export function getBundledProviders(): KnownProvider[] {
	// Defensive copy: the old eager path returned a fresh Array.from(...), so
	// callers may freely mutate their result without corrupting enumeration.
	if (providerNames === undefined) {
		const catalog = getBundledCatalog();
		providerNames ??= catalog ? (Object.keys(catalog) as KnownProvider[]) : [];
	}
	return providerNames.slice();
}

export function getBundledModels(provider: GeneratedProvider): Model<Api>[] {
	const models = getProviderModels(provider);
	return models ? (Array.from(models.values()) as Model<Api>[]) : [];
}

/** OpenRouter and AI API prompt-length tiers come from discovery payloads, not canonical tables. */
function getDiscoveredLongContextCost<TApi extends Api>(
	model: Model<TApi>,
	inputTokens: number,
): ModelCost | undefined {
	if (model.longContextPricingTiers !== undefined) {
		let matched: LongContextPricing | undefined;
		for (const tier of model.longContextPricingTiers) {
			if (inputTokens > tier.threshold && (matched === undefined || tier.threshold > matched.threshold)) {
				matched = tier;
			}
		}
		return matched?.cost;
	}
	if (model.provider !== "openrouter" || !model.longContextPricing) return undefined;
	return inputTokens > model.longContextPricing.threshold ? model.longContextPricing.cost : undefined;
}

export function calculateCost<TApi extends Api>(model: Model<TApi>, usage: Usage): Usage["cost"] {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	const pricing =
		getAnthropicModelCost(model, inputTokens) ??
		getOpenAIModelCost(model, inputTokens) ??
		getNodecodeModelCost(model, inputTokens) ??
		getDiscoveredLongContextCost(model, inputTokens) ??
		model.cost;
	usage.cost.input = (pricing.input / 1000000) * usage.input;
	usage.cost.output = (pricing.output / 1000000) * usage.output;
	usage.cost.cacheRead = (pricing.cacheRead / 1000000) * usage.cacheRead;
	const oneHourRate = getAnthropicCacheWriteOneHourRate(model, inputTokens);
	// Bill the response's 1-hour cache-write tokens at the 1-hour rate; everything else
	// (5-minute writes and any unattributed remainder) uses the model's cacheWrite rate.
	const oneHourTokens =
		oneHourRate === undefined ? 0 : Math.min(Math.max(usage.cttl?.ephemeral1h ?? 0, 0), usage.cacheWrite);
	usage.cost.cacheWrite =
		(pricing.cacheWrite / 1000000) * (usage.cacheWrite - oneHourTokens) +
		((oneHourRate ?? 0) / 1000000) * oneHourTokens;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	return usage.cost;
}
/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual<TApi extends Api>(
	a: Model<TApi> | null | undefined,
	b: Model<TApi> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}

export function isImageOnlyModel(model: Pick<Model, "output">): boolean {
	return model.output?.length === 1 && model.output[0] === "image";
}

export const IMAGE_ONLY_CHAT_MESSAGE = "This model is image-only. Use it as the image role, not as the chat model.";

/**
 * APIs backed by agent-level providers — currently Devin over ACP. An
 * agent-level provider runs its own agent loop and owns the conversation
 * history, so it refuses GJC maintenance calls (`maintenanceCall` requests such
 * as compaction summaries, handoff generation, and branch summaries) instead of
 * spending billed agent quota on work it cannot answer as a text model.
 */
export const AGENT_LEVEL_PROVIDER_APIS: ReadonlySet<Api> = new Set<Api>(["devin-acp"]);

/**
 * Whether a model's provider can serve GJC maintenance calls at all. When this
 * is false for every model a maintenance action can reach, the call can only
 * report a guaranteed refusal, so callers should skip rather than surface it.
 */
export function modelSupportsMaintenanceCalls(model: Model<Api>): boolean {
	if (AGENT_LEVEL_PROVIDER_APIS.has(model.api)) return false;
	if (model.api === "antigravity-acp" && $credentialEnv("GJC_AGY_MODE")?.trim().toLowerCase() === "agent") {
		return false;
	}
	return true;
}
