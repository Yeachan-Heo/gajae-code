import { supportsBedrockClaudePromptCaching } from "./bedrock-claude-cache-policy";
import {
	CODEX_GENERIC_CONTEXT_WINDOW,
	CODEX_GPT_5_6_CONTEXT_CAP,
	isCodexGpt56Tier,
	isCodexProductTransport,
} from "./context-cap-policy";
import { applyAnthropicModelPricing, applyOpenAIModelPricing } from "./model-pricing";
import {
	isAuditedOpenAIReasoningTransport,
	type OpenAIReasoningControl,
	parseDirectXaiReasoningEffortGeneration,
	resolveOpenAIReasoningControl,
} from "./openai-completions-compat";
import type { Api, Model as ApiModel, ThinkingConfig } from "./types";
import { isClaudeForcedToolChoiceIncapableModelId } from "./utils/tool-choice-capability";

/** User-facing thinking levels, ordered least to most intensive. */
export const enum Effort {
	Minimal = "minimal",
	Low = "low",
	Medium = "medium",
	High = "high",
	XHigh = "xhigh",
	Max = "max",
	/** Opt-in long-running mode; not a reasoning depth. */
	Persistent = "persistent",
}

export type StandardEffort = Exclude<Effort, Effort.Persistent>;

export const THINKING_EFFORTS: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
	Effort.Persistent,
];

/** Ordered reasoning depths; excludes opt-in modes such as Persistent. */
export const STANDARD_THINKING_EFFORTS: readonly StandardEffort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

const DEFAULT_REASONING_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const DEFAULT_REASONING_EFFORTS_WITH_XHIGH: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
];
const DEFAULT_REASONING_EFFORTS_WITH_MAX: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.Max,
];
const DEFAULT_REASONING_EFFORTS_WITH_XHIGH_AND_MAX: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];
// Haiku 5.5 supports low, medium, high, xhigh, and max on both Anthropic
// Messages and Bedrock Converse; neither contract lists minimal.
// https://platform.claude.com/docs/en/build-with-claude/effort#effort-levels
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html
const ANTHROPIC_HAIKU_5_5_EFFORTS: readonly Effort[] = [
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];
const GEMINI_3_PRO_EFFORTS: readonly Effort[] = [Effort.Low, Effort.High];
const GEMINI_3_FLASH_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
// Gemini 3.7 Flash dropped `minimal`; the official API returns an error for it.
// https://ai.google.dev/gemini-api/docs/models/gemini-3.7-flash
const GEMINI_3_7_FLASH_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High];
const GPT_5_2_PLUS_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const GPT_5_6_PLUS_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const GPT_5_5_DEFAULT_EFFORT = Effort.XHigh;
const KIMI_K3_EFFORTS: readonly Effort[] = [Effort.Low, Effort.High, Effort.Max];
const DEEPSEEK_V4_FLASH_0731_EFFORTS: readonly Effort[] = [Effort.Low, Effort.High, Effort.Max];
const ALIBABA_GLM_53_EFFORTS: readonly Effort[] = [Effort.Low, Effort.High, Effort.Max];
const ALIBABA_DEEPSEEK_V4_PINNED_IDS = new Set([
	"deepseek-v4-flash-0731",
	"deepseek-v4-pro-0813",
	"deepseek-v4.1-flash",
	"deepseek-v4.1-flash-1017",
]);
const ALIBABA_DEEPSEEK_V4_PINNED_NAMES: Record<string, string> = {
	"deepseek-v4-flash-0731": "DeepSeek V4 Flash 0731",
	"deepseek-v4-pro-0813": "DeepSeek V4 Pro 0813",
	"deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
	"deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
};
const GROK_4_5_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High];
const GROK_4_6_PLUS_EFFORTS: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const GROK_4_20_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const GROK_4_20_REASONING_MODEL_IDS = new Set([
	"grok-4.20-0309-reasoning",
	"grok-4.20-beta-latest-reasoning",
	"grok-4.20-multi-agent-beta-latest",
]);

const GPT_5_1_CODEX_MINI_EFFORTS: readonly Effort[] = [Effort.Medium, Effort.High];
const CLOUDFLARE_AI_GATEWAY_BASE_URL = "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic";

type SemVer = {
	major: number;
	minor: number;
	patch: number;
};

type GeminiKind = "pro" | "flash" | "argon" | "carbon";
type AnthropicKind = "opus" | "sonnet" | "fable" | "haiku";
type OpenAIVariant =
	| "astra"
	| "base"
	| "codex"
	| "codex-max"
	| "codex-mini"
	| "codex-spark"
	| "luna"
	| "mini"
	| "max"
	| "nano"
	| "sol"
	| "terra";

const CODEX_GPT_5_4_PRIORITY_BY_VARIANT: Partial<Record<OpenAIVariant, number>> = {
	base: 0,
	mini: 1,
	nano: 2,
};

const COPILOT_GENERATED_LIMITS: Record<string, { contextWindow: number; maxTokens: number }> = {
	"claude-opus-4.6": { contextWindow: 168000, maxTokens: 32000 },
	"gpt-5.2": { contextWindow: 272000, maxTokens: 128000 },
	"gpt-5.4": { contextWindow: 272000, maxTokens: 128000 },
	"gpt-5.4-mini": { contextWindow: 272000, maxTokens: 128000 },
	"grok-code-fast-1": { contextWindow: 192000, maxTokens: 64000 },
};

interface GeminiModel {
	family: "gemini";
	kind: GeminiKind;
	version: SemVer;
}

interface AnthropicModel {
	family: "anthropic";
	kind: AnthropicKind;
	version: SemVer;
}

interface OpenAIModel {
	family: "openai";
	variant: OpenAIVariant;
	version: SemVer;
}

interface UnknownModel {
	family: "unknown";
	id: string;
}

type ParsedModel = GeminiModel | AnthropicModel | OpenAIModel | UnknownModel;

/**
 * Static fallback model injected when Cloudflare AI Gateway discovery
 * returns no results. Ensures the provider always has at least one usable
 * model entry in the catalog.
 */
export const CLOUDFLARE_FALLBACK_MODEL: ApiModel<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Anthropic Sonnet 4.5",
	api: "anthropic-messages",
	provider: "cloudflare-ai-gateway",
	baseUrl: CLOUDFLARE_AI_GATEWAY_BASE_URL,
	reasoning: true,
	input: ["text", "image"],
	cost: {
		input: 3,
		output: 15,
		cacheRead: 0.3,
		cacheWrite: 3.75,
	},
	contextWindow: 200000,
	maxTokens: 64000,
};

const kEnrichedModel = Symbol("model-thinking.enrichedModel");
type ModelWithEnriched = ApiModel<Api> & { [kEnrichedModel]?: ApiModel<Api> };

export function isGroqCompoundReasoningUnsupported(model: Pick<ApiModel<Api>, "provider" | "id">): boolean {
	return model.provider === "groq" && (model.id === "groq/compound" || model.id === "groq/compound-mini");
}

/**
 * Bundled Copilot effort levels, derived from the CAPI catalog's advertised
 * `capabilities.supports.reasoning_effort` arrays. Models that only expose
 * fixed reasoning (or whose effort contract is unknown) are intentionally
 * absent so the selector offers only Off instead of guessing an effort.
 */
const COPILOT_BUNDLED_REASONING_EFFORTS: Readonly<Record<string, readonly Effort[]>> = {
	"claude-fable-5": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"claude-fable-5.1": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"claude-fable-5.2": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"gemini-2.5-pro": [Effort.Low, Effort.Medium, Effort.High],
	"gemini-3-flash-preview": [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
	"gemini-3-pro-preview": [Effort.Low, Effort.High],
	"gemini-3.1-pro-preview": [Effort.Low, Effort.Medium, Effort.High],
	"gemini-3.5-flash": [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
	"gemini-3.6-flash": [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
	"gemini-3.7-flash": [Effort.Low, Effort.Medium, Effort.High],
	"gemini-3.8-flash": [Effort.Low, Effort.Medium, Effort.High],
	"gemini-4-argon": [Effort.Low, Effort.Medium, Effort.High],
	"gpt-6-astra": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"gpt-6-luna": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"gpt-6-sol": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"gpt-6.1-sol": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"gpt-6.1-terra": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"grok-4.5": [Effort.Low, Effort.Medium, Effort.High],
	"grok-4.6": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
	"grok-4.7": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
	"kimi-k2.7-code": [Effort.Low, Effort.Medium, Effort.High],
	"kimi-k3": [Effort.Low, Effort.High, Effort.Max],
	"mai-code-1-flash-picker": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	"mai-code-1.1-flash": [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
};

export function getBundledCopilotReasoningEfforts(modelId: string): readonly Effort[] | undefined {
	return COPILOT_BUNDLED_REASONING_EFFORTS[modelId];
}

export function inferCopilotApi(modelId: string): Api {
	if (/^claude-(haiku|sonnet|opus|fable)-(?:4|5)([.-]|$)/.test(modelId)) {
		return "anthropic-messages";
	}
	if (/^gpt-(?:5|6)(?:[.-]|$)/.test(modelId) || modelId.startsWith("oswe")) {
		return "openai-responses";
	}
	return "openai-completions";
}

export type CopilotReasoningCapability =
	| { kind: "supported"; levels: readonly Effort[]; defaultLevel?: Effort }
	| { kind: "unsupported" }
	| { kind: "unknown" };

function isCopilotCatalogRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCopilotEffort(value: string): Effort | undefined {
	return (THINKING_EFFORTS as readonly string[]).includes(value) ? (value as Effort) : undefined;
}

function normalizeCopilotEffortList(value: unknown): readonly Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const values = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string") continue;
		const effort = parseCopilotEffort(item.trim().toLowerCase());
		if (effort && effort !== Effort.Persistent) values.add(effort);
	}
	return THINKING_EFFORTS.filter(effort => effort !== Effort.Persistent && values.has(effort));
}

function getCopilotDefaultEffort(entry: Record<string, unknown>): Effort | undefined {
	const raw = entry.default_reasoning_effort ?? entry.defaultReasoningEffort;
	if (typeof raw !== "string") return undefined;
	const effort = parseCopilotEffort(raw.trim().toLowerCase());
	return effort && effort !== Effort.Persistent ? effort : undefined;
}

export function parseCopilotReasoningCapability(entry: unknown): CopilotReasoningCapability {
	if (!isCopilotCatalogRecord(entry)) return { kind: "unknown" };
	const capabilities = isCopilotCatalogRecord(entry.capabilities) ? entry.capabilities : undefined;
	const supports = capabilities && isCopilotCatalogRecord(capabilities.supports) ? capabilities.supports : undefined;
	const candidates = [
		supports?.reasoning_effort,
		supports?.reasoningEffort,
		entry.supported_reasoning_efforts,
		entry.supportedReasoningEfforts,
		entry.reasoning_efforts,
	];
	let explicitlyUnsupported = false;
	for (const candidate of candidates) {
		if (candidate === undefined) continue;
		if (candidate === false) {
			explicitlyUnsupported = true;
			continue;
		}
		if (Array.isArray(candidate)) {
			const levels = normalizeCopilotEffortList(candidate);
			if (!levels || levels.length === 0) {
				explicitlyUnsupported = true;
				continue;
			}
			const defaultLevel = getCopilotDefaultEffort(entry);
			return {
				kind: "supported",
				levels,
				...(defaultLevel && levels.includes(defaultLevel) ? { defaultLevel } : {}),
			};
		}
	}
	return explicitlyUnsupported ? { kind: "unsupported" } : { kind: "unknown" };
}

function getCopilotThinkingFlag(entry: unknown): boolean | undefined {
	if (!isCopilotCatalogRecord(entry)) return undefined;
	const capabilities = isCopilotCatalogRecord(entry.capabilities) ? entry.capabilities : undefined;
	const supports = capabilities && isCopilotCatalogRecord(capabilities.supports) ? capabilities.supports : undefined;
	const flag = supports?.thinking;
	return typeof flag === "boolean" ? flag : undefined;
}

export function createCopilotThinkingConfig(
	levels: readonly Effort[],
	api: Api,
	defaultLevel?: Effort,
): ThinkingConfig | undefined {
	const sorted = THINKING_EFFORTS.filter(effort => effort !== Effort.Persistent && levels.includes(effort));
	if (sorted.length === 0) return undefined;
	const minLevel = sorted[0]!;
	const maxLevel = sorted[sorted.length - 1]!;
	const minIndex = THINKING_EFFORTS.indexOf(minLevel);
	const maxIndex = THINKING_EFFORTS.indexOf(maxLevel);
	const config: ThinkingConfig = {
		mode: api === "anthropic-messages" ? "anthropic-adaptive" : "effort",
		minLevel,
		maxLevel,
	};
	if (defaultLevel && sorted.includes(defaultLevel)) config.defaultLevel = defaultLevel;
	if (maxIndex - minIndex + 1 !== sorted.length) config.levels = sorted;
	return config;
}

export function resolveCopilotApiForEntry(modelId: string, entry: unknown): Api {
	const endpoints =
		isCopilotCatalogRecord(entry) && Array.isArray(entry.supported_endpoints)
			? entry.supported_endpoints.filter((value): value is string => typeof value === "string")
			: undefined;
	if (endpoints && endpoints.length > 0) {
		if (endpoints.includes("/responses") || endpoints.includes("ws:/responses")) return "openai-responses";
		if (endpoints.includes("/v1/messages") && /^claude-/.test(modelId)) return "anthropic-messages";
		if (endpoints.includes("/chat/completions")) return "openai-completions";
	}
	return inferCopilotApi(modelId);
}

function withCopilotCompat<TApi extends Api>(model: ApiModel<TApi>, update: Record<string, unknown>): ApiModel<TApi> {
	const compat = {
		...(model.compat as unknown as Record<string, unknown> | undefined),
		...update,
	} as unknown as ApiModel<TApi>["compat"];
	return { ...model, compat };
}

export function applyCopilotEntryCapabilities<TApi extends Api>(model: ApiModel<TApi>, entry: unknown): ApiModel<TApi> {
	const capability = parseCopilotReasoningCapability(entry);
	const thinkingFlag = getCopilotThinkingFlag(entry);
	let result = model;
	if (capability.kind === "supported") {
		result = { ...result, reasoning: true };
		const thinking = createCopilotThinkingConfig(capability.levels, result.api, capability.defaultLevel);
		if (thinking) result = { ...result, thinking };
		if (result.api === "openai-completions" || result.api === "openai-responses") {
			result = withCopilotCompat(result, { supportsReasoningEffort: true });
		}
		return result;
	}
	if (capability.kind === "unsupported") {
		if (thinkingFlag === true) result = { ...result, reasoning: true };
		else if (thinkingFlag === false) result = { ...result, reasoning: false };
		result = { ...result, thinking: undefined };
		if (result.api === "openai-completions" || result.api === "openai-responses") {
			result = withCopilotCompat(result, { supportsReasoningEffort: false });
		}
		return result;
	}
	if (thinkingFlag === false) result = { ...result, reasoning: false, thinking: undefined };
	else if (thinkingFlag === true) result = { ...result, reasoning: true };
	return result;
}

/**
 * Normalizes bundled GitHub Copilot models from the generated catalog: routes
 * models with dedicated Copilot endpoints to the right transport, and applies
 * the curated advertised effort levels instead of the catalog's blanket
 * openai-completions opt-out. Unsupported bundled models keep explicit
 * `supportsReasoningEffort: false` so they stay Off-only.
 */
export function applyBundledCopilotModelPolicy<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	if (model.provider !== "github-copilot") return model;
	let result = model;
	const inferredApi = inferCopilotApi(model.id);
	if (
		inferredApi !== model.api &&
		(inferredApi === "openai-responses" || inferredApi === "anthropic-messages") &&
		model.api === "openai-completions"
	) {
		result = { ...result, api: inferredApi as TApi };
		if (result.compat) {
			const { supportsStore, supportsDeveloperRole, supportsReasoningEffort, ...rest } = result.compat as Record<
				string,
				unknown
			>;
			if (Object.keys(rest).length === 0) delete result.compat;
			else result.compat = rest as unknown as typeof result.compat;
		}
	}
	const levels = getBundledCopilotReasoningEfforts(model.id);
	if (result.api === "openai-completions") {
		result = withCopilotCompat(result, {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: levels !== undefined,
		});
		if (levels) {
			result = {
				...result,
				reasoning: true,
				thinking: createCopilotThinkingConfig(levels, result.api),
			};
		}
	} else if (levels && result.reasoning) {
		result = { ...result, thinking: createCopilotThinkingConfig(levels, result.api) };
	}
	return result;
}

/**
 * Returns a copy of the model with canonical thinking metadata attached.
 *
 * This helper belongs to catalog enrichment only. Runtime consumers should
 * trust `model.thinking` and avoid inferring capabilities on demand.
 */
export function enrichModelThinking<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	const tagged = model as ModelWithEnriched;
	const cached = tagged[kEnrichedModel];
	if (cached !== undefined) {
		return cached as ApiModel<TApi>;
	}
	const normalizedThinking = getMiniMaxThinkingMode(model)
		? undefined
		: sanitizeThinkingConfigForModel(model, model.thinking);
	let result: ApiModel<TApi>;
	if (isGroqCompoundReasoningUnsupported(model)) {
		result =
			!model.reasoning && normalizedThinking === undefined
				? model
				: { ...model, reasoning: false, thinking: undefined };
	} else if (!model.reasoning || !modelSupportsReasoningControl(model)) {
		result =
			normalizedThinking === undefined && model.thinking === undefined ? model : { ...model, thinking: undefined };
	} else {
		const thinking = normalizedThinking ?? thinkingFromReasoningEffortMap(model) ?? inferModelThinking(model);
		result = thinkingsEqual(normalizedThinking, thinking) ? model : { ...model, thinking };
	}
	// Stash the enriched copy on a non-enumerable slot so callers that hand us
	// the same reference twice skip the work. `enumerable: false` is critical:
	// many call sites build derived models via `{ ...model, ...overrides }`,
	// which would otherwise copy this cache slot and trick us into returning
	// the *original* enriched model — silently discarding the overrides.
	Object.defineProperty(tagged, kEnrichedModel, {
		value: result,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	return result;
}

/**
 * Returns a copy of the model with thinking metadata recomputed from the
 * canonical rules, replacing any existing `thinking`.
 */
export function refreshModelThinking<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	const refreshed = refreshModelThinkingInternal(model);
	if (refreshed !== model) {
		return refreshed;
	}
	return model.thinking
		? {
				...model,
				thinking: {
					...model.thinking,
					...(model.thinking.levels ? { levels: [...model.thinking.levels] } : {}),
				},
			}
		: { ...model };
}

function clearModelThinking<TApi extends Api>(model: ApiModel<TApi>): ApiModel<TApi> {
	return model.thinking === undefined ? model : { ...model, thinking: undefined };
}

function refreshModelThinkingInternal<TApi extends Api>(
	model: ApiModel<TApi>,
	precomputedParsedModel?: ParsedModel,
): ApiModel<TApi> {
	if (isGroqCompoundReasoningUnsupported(model)) {
		return !model.reasoning && model.thinking === undefined
			? model
			: { ...model, reasoning: false, thinking: undefined };
	}
	if (!model.reasoning) {
		return clearModelThinking(model);
	}
	let openAIReasoningControl: OpenAIReasoningControl | undefined;
	if (model.api === "openai-completions") {
		const miniMaxMode = getMiniMaxThinkingMode(model);
		if (miniMaxMode) {
			if (miniMaxMode !== "toggle") {
				return clearModelThinking(model);
			}
		} else {
			const completionsModel = model as ApiModel<"openai-completions">;
			const explicitSupport = completionsModel.compat?.supportsReasoningEffort;
			if (
				explicitSupport === false ||
				(explicitSupport !== true && !isAuditedOpenAIReasoningTransport(completionsModel))
			) {
				return clearModelThinking(model);
			}
			openAIReasoningControl = resolveOpenAIReasoningControl(completionsModel);
			if (openAIReasoningControl.thinkingFormat === "openai" && !openAIReasoningControl.supportsReasoningEffort) {
				return clearModelThinking(model);
			}
		}
	} else if (!modelSupportsReasoningControl(model)) {
		return clearModelThinking(model);
	}
	// Endpoint-advertised effort maps carry authoritative levels. Preserve catalog-provided
	// thinking metadata instead of widening or narrowing it from provider/API defaults.
	if (model.api === "openai-completions") {
		const effortMap = (model as ApiModel<"openai-completions">).compat?.reasoningEffortMap;
		if (effortMap && Object.keys(effortMap).length > 0) {
			const normalizedThinking = sanitizeThinkingConfigForModel(model, model.thinking);
			if (normalizedThinking) {
				return normalizedThinking === model.thinking ? model : { ...model, thinking: normalizedThinking };
			}
			const mappedThinking = thinkingFromReasoningEffortMap(model);
			if (mappedThinking) {
				return thinkingsEqual(model.thinking, mappedThinking) ? model : { ...model, thinking: mappedThinking };
			}
		}
	}
	// Copilot's catalog advertises authoritative per-model effort levels. Preserve
	// the mapped thinking config instead of widening or narrowing it from generic
	// API defaults.
	if (model.provider === "github-copilot") {
		const normalizedThinking = sanitizeThinkingConfigForModel(model, model.thinking);
		if (normalizedThinking) {
			return normalizedThinking === model.thinking ? model : { ...model, thinking: normalizedThinking };
		}
	}
	// Fixed partner-doc catalogs: their declared levels are authoritative, and id-based inference
	// (e.g. Gemini 4 Neon/Hydrogen on the Interactions API reaching xhigh) would narrow them.
	if (model.api === "antigravity-acp" || model.api === "google-interactions") {
		const normalizedThinking = sanitizeThinkingConfigForModel(model, model.thinking);
		if (normalizedThinking) {
			return normalizedThinking === model.thinking ? model : { ...model, thinking: normalizedThinking };
		}
	}
	const nextThinking = inferModelThinking(model, precomputedParsedModel, openAIReasoningControl);
	return thinkingsEqual(model.thinking, nextThinking) ? model : { ...model, thinking: nextThinking };
}

/**
 * Native MiniMax thinking semantics, scoped to first-party regional routes.
 * M3 supports adaptive/disabled; M2.x always thinks, even when disabled is sent.
 * https://platform.minimax.io/docs/api-reference/text-openai-api#thinking-control
 * https://platform.minimax.io/docs/api-reference/text-anthropic-api#thinking-control
 */
export function getMiniMaxThinkingMode(
	model: ApiModel<Api>,
	resolvedBaseUrl?: string,
): "toggle" | "always-on" | undefined {
	const isDirectRoute =
		(model.api === "anthropic-messages" && (model.provider === "minimax" || model.provider === "minimax-cn")) ||
		(model.api === "openai-completions" &&
			(model.provider === "minimax-code" || model.provider === "minimax-code-cn"));
	if (!isDirectRoute) return undefined;
	// Provider identity survives baseUrl overrides. Only the normalized native
	// endpoint, not a provider label or a matching hostname suffix, proves this contract.
	try {
		const endpoint = new URL(resolvedBaseUrl ?? model.baseUrl);
		const host = model.provider.endsWith("-cn") ? "api.minimaxi.com" : "api.minimax.io";
		const path = endpoint.pathname.replace(/\/+$/, "");
		const validPath =
			model.api === "anthropic-messages" ? path === "/anthropic" || path === "/anthropic/v1" : path === "/v1";
		if (
			endpoint.origin !== `https://${host}` ||
			!validPath ||
			endpoint.username ||
			endpoint.password ||
			endpoint.search ||
			endpoint.hash
		)
			return undefined;
	} catch {
		return undefined;
	}
	if (model.id === "MiniMax-M3" || model.id === "MiniMax-M3[1m]") return "toggle";
	if (/^MiniMax-M2(?:[.\-[]|$)/.test(model.id)) return "always-on";
	return undefined;
}

/**
 * Returns whether the configured transport has an audited user-facing reasoning control.
 * Custom OpenAI-compatible endpoints must opt in with supportsReasoningEffort and,
 * for non-OpenAI request shapes, thinkingFormat. Native MiniMax switches are
 * separate from reasoning_effort, which those endpoints do not support.
 */
export function modelSupportsReasoningControl<TApi extends Api>(
	model: ApiModel<TApi>,
	resolvedBaseUrl?: string,
): boolean {
	if (!model.reasoning) return false;
	// MiniMax's native thinking switch is not OpenAI reasoning_effort. M2.x
	// always thinks; M3 supports adaptive/disabled, but no effort or budget.
	const miniMaxMode = getMiniMaxThinkingMode(model, resolvedBaseUrl);
	if (miniMaxMode) return miniMaxMode === "toggle";
	if (model.api === "openai-completions") {
		const completionsModel = model as ApiModel<"openai-completions">;
		const explicitSupport = completionsModel.compat?.supportsReasoningEffort;
		if (explicitSupport === false) return false;
		if (explicitSupport !== true && !isAuditedOpenAIReasoningTransport(completionsModel, resolvedBaseUrl))
			return false;
		const compat = resolveOpenAIReasoningControl(completionsModel, resolvedBaseUrl);
		return compat.thinkingFormat !== "openai" || compat.supportsReasoningEffort;
	}

	if (
		model.api === "openai-responses" ||
		model.api === "openai-codex-responses" ||
		model.api === "azure-openai-responses"
	) {
		const explicitSupport =
			model.compat !== undefined && "supportsReasoningEffort" in model.compat
				? model.compat.supportsReasoningEffort
				: undefined;
		return explicitSupport ?? isAuditedOpenAIReasoningTransport(model);
	}

	return true;
}

/**
 * Apply upstream metadata corrections to a mutable array of models.
 *
 * Each model is first normalized through `refreshModelThinking()` so generated
 * catalogs keep canonical thinking metadata and policy fixes in one pass.
 */
export function applyGeneratedModelPolicies(models: ApiModel<Api>[]): void {
	for (let index = 0; index < models.length; index++) {
		const source = models[index]!;
		const inputCost = nonNegativeFinitePrice(source.cost.input);
		const outputCost = nonNegativeFinitePrice(source.cost.output);
		const cacheReadCost = nonNegativeFinitePrice(source.cost.cacheRead);
		const cacheWriteCost = nonNegativeFinitePrice(source.cost.cacheWrite);
		if (
			inputCost !== source.cost.input ||
			outputCost !== source.cost.output ||
			cacheReadCost !== source.cost.cacheRead ||
			cacheWriteCost !== source.cost.cacheWrite
		) {
			source.cost = {
				input: inputCost,
				output: outputCost,
				cacheRead: cacheReadCost,
				cacheWrite: cacheWriteCost,
			};
		}
		if (source.provider === "xai" && (source.id === "grok-4.5" || source.id === "grok-4.6")) {
			source.reasoning = true;
		}
		if (source.provider === "alibaba-token-plan" && ALIBABA_DEEPSEEK_V4_PINNED_IDS.has(source.id)) {
			source.reasoning = true;
			source.name = ALIBABA_DEEPSEEK_V4_PINNED_NAMES[source.id] ?? source.name;
		}
		if (source.provider === "alibaba-token-plan" && source.id === "glm-5.3") {
			source.reasoning = true;
			source.name = "GLM-5.3";
		}
		if (getCanonicalModelId(source.id).toLowerCase() === "muse-spark-1.2") {
			source.reasoning = true;
		}
		if (source.provider === "omlx") {
			source.reasoning = true;
		}
		if (
			source.provider === "cursor" &&
			(source.id === "kimi-k3-low" || source.id === "kimi-k3-high" || source.id === "kimi-k3-max")
		) {
			// Cursor's GetUsableModels metadata omits numeric context limits for
			// this family. Keep the measured 1M fallback across regeneration.
			source.contextWindow = 1_048_576;
		}
		const parsedModel = parseKnownModel(source.id);
		const model = refreshModelThinkingInternal(source, parsedModel);
		applyGeneratedModelPolicy(model, parsedModel);
		models[index] = model;
	}
}

function nonNegativeFinitePrice(value: number): number {
	return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Link OpenAI model variants to their context promotion targets.
 *
 * When a model's context is exhausted, the agent can promote to a sibling
 * model with a larger context window on the same provider:
 * - `OpenAI code backend-spark` variants promote to `gpt-5.5`.
 *
 * `gpt-5.5` itself is a 1M-context model and is not demoted to `gpt-5.4`
 * (which has a smaller window), so it has no promotion target.
 */
export function linkOpenAIPromotionTargets(models: ApiModel<Api>[]): void {
	for (const candidate of models) {
		const parsedCandidate = parseKnownModel(candidate.id);
		if (parsedCandidate.family !== "openai") continue;
		let targetId: string | undefined;
		if (parsedCandidate.variant === "codex-spark") {
			targetId = "gpt-5.5";
		} else {
			continue;
		}
		const fallback = models.find(
			model => model.provider === candidate.provider && model.api === candidate.api && model.id === targetId,
		);
		if (!fallback) continue;
		candidate.contextPromotionTarget = `${fallback.provider}/${fallback.id}`;
	}
}

/**
 * Returns the supported thinking efforts declared on the model metadata.
 *
 * Catalog enrichment is responsible for normalizing bundled model metadata up front.
 * Runtime callers must treat explicit `model.thinking` on custom models as authoritative
 * so proxy-specific overrides from `models.yml` survive request construction.
 *
 * @throws Error when a reasoning-capable model is missing thinking metadata
 */
export function getSupportedEfforts<TApi extends Api>(model: ApiModel<TApi>): readonly Effort[] {
	if (!modelSupportsReasoningControl(model)) {
		return [];
	}
	if (!model.thinking) {
		throw new Error(`Model ${model.provider}/${model.id} is missing thinking metadata`);
	}
	return expandEffortRange(model.thinking);
}

/**
 * Clamps a requested thinking level against explicit model metadata.
 *
 * Non-reasoning models always resolve to `undefined`.
 */
export function clampThinkingLevelForModel<TApi extends Api>(
	model: ApiModel<TApi> | undefined,
	requested: Effort | undefined,
): Effort | undefined {
	if (!model) {
		return requested;
	}
	if (!modelSupportsReasoningControl(model) || requested === undefined) {
		return undefined;
	}
	if (model.api === "anthropic-messages" && model.provider === "anthropic") {
		const baseUrl = model.baseUrl;
		try {
			const url = new URL(baseUrl || "https://api.anthropic.com");
			if (url.protocol !== "https:" || url.hostname !== "api.anthropic.com") return undefined;
		} catch {
			return undefined;
		}
	}
	if (!model.thinking) {
		return undefined;
	}

	const levels = getSupportedEfforts(model);
	if (levels.includes(requested)) {
		return requested;
	}

	if (requested === Effort.Persistent) {
		const fallback = model.thinking.defaultLevel;
		return fallback !== undefined && levels.includes(fallback) ? fallback : undefined;
	}

	const requestedIndex = THINKING_EFFORTS.indexOf(requested);
	if (requestedIndex === -1) {
		return undefined;
	}

	// `persistent` is an opt-in mode, not a reasoning depth: an ordinary request
	// must never be clamped onto it just because the endpoint advertises nothing
	// else. Selecting it requires the explicit persistent choice above.
	const depths = levels.filter(effort => effort !== Effort.Persistent);
	if (depths.length === 0) {
		return undefined;
	}

	let clamped: Effort | undefined;
	for (const effort of depths) {
		if (THINKING_EFFORTS.indexOf(effort) > requestedIndex) {
			break;
		}
		clamped = effort;
	}

	return clamped ?? depths[0];
}

export function requireSupportedEffort<TApi extends Api>(model: ApiModel<TApi>, effort: Effort): Effort {
	if (!modelSupportsReasoningControl(model)) {
		throw new Error(`Model ${model.provider}/${model.id} does not support thinking`);
	}
	const levels = getSupportedEfforts(model);
	if (!levels.includes(effort)) {
		throw new Error(
			`Thinking effort ${effort} is not supported by ${model.provider}/${model.id}. Supported efforts: ${levels.join(", ")}`,
		);
	}
	return effort;
}

/** Maps a normalized thinking effort to Google's `thinkingLevel` enum values. */
export function mapEffortToGoogleThinkingLevel<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: Effort,
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" {
	switch (requireSupportedEffort(model, effort)) {
		case Effort.Minimal:
			return "MINIMAL";
		case Effort.Low:
			return "LOW";
		case Effort.Medium:
			return "MEDIUM";
		case Effort.High:
		case Effort.XHigh:
		case Effort.Max:
			return "HIGH";
		case Effort.Persistent:
			throw new Error("Google thinking levels do not support persistent mode");
	}
}

/** Maps a normalized thinking effort to Anthropic adaptive effort values. */
export function mapEffortToAnthropicAdaptiveEffort<TApi extends Api>(
	model: ApiModel<TApi>,
	effort: Effort,
): "low" | "medium" | "high" | "xhigh" | "max" {
	switch (requireSupportedEffort(model, effort)) {
		case Effort.Minimal:
		case Effort.Low:
			return "low";
		case Effort.Medium:
			return "medium";
		case Effort.High:
			return "high";
		case Effort.XHigh:
		case Effort.Max:
			return effort === Effort.XHigh ? "xhigh" : "max";
		case Effort.Persistent:
			throw new Error("Anthropic adaptive thinking does not support persistent mode");
	}
}

/**
 * Returns true for Anthropic models with Opus 4.7 API restrictions:
 * - Sampling parameters (temperature/top_p/top_k) return 400 error
 * - Thinking content is omitted by default (needs display: "summarized")
 */
export function hasOpus47ApiRestrictions(modelId: string): boolean {
	const parsed = parseAnthropicModel(getCanonicalModelId(modelId));
	if (!parsed) return false;
	return semverGte(parsed.version, "4.7") && parsed.kind === "opus";
}

function isAnthropicHaikuAdaptiveModel(modelId: string): boolean {
	const parsed = parseAnthropicModel(getCanonicalModelId(modelId));
	return parsed?.kind === "haiku" && semverGte(parsed.version, "5.0");
}

/**
 * Haiku 5+ enables adaptive thinking when the `thinking` field is omitted.
 * An explicit user-facing Off choice must therefore send `type: "disabled"`.
 */
export function requiresAnthropicThinkingDisableWhenOff(modelId: string): boolean {
	return isAnthropicHaikuAdaptiveModel(modelId);
}

/**
 * Fable 5.2+, Opus 5.5+, and Sonnet 5.6+ think whenever `thinking` is omitted and reject an
 * explicit `type: "disabled"`, so a user-facing Off choice cannot be honored. Selectors must
 * not offer Off for these models; requests keep omitting the provider-rejected field.
 */
export function isAnthropicThinkingAlwaysOn(modelId: string): boolean {
	const parsed = parseAnthropicModel(getCanonicalModelId(modelId));
	if (!parsed) return false;
	if (parsed.kind === "fable") return semverGte(parsed.version, "5.2");
	if (parsed.kind === "opus") return semverGte(parsed.version, "5.5");
	if (parsed.kind === "sonnet") return semverGte(parsed.version, "5.6");
	return false;
}

/**
 * Model-aware always-on predicate: Fable 5.2+, Opus 5.5+, Sonnet 5.6+, plus
 * MiniMax-M4 on its first-party Anthropic-compatible route.
 */
export function isAnthropicThinkingAlwaysOnModel(model: ApiModel<Api>): boolean {
	return isMiniMaxM4AnthropicModel(model) || isAnthropicThinkingAlwaysOn(model.id);
}

/** Whether a model is MiniMax M4 on its first-party Anthropic-compatible route. */
export function isMiniMaxM4AnthropicModel(model: ApiModel<Api>): boolean {
	if (
		(model.id !== "MiniMax-M4[1m]" && model.id !== "MiniMax-M4") ||
		model.api !== "anthropic-messages" ||
		model.provider !== "minimax"
	) {
		return false;
	}
	try {
		const endpoint = new URL(model.baseUrl);
		const path = endpoint.pathname.replace(/\/+$/, "");
		return (
			endpoint.origin === "https://api.minimax.io" &&
			(path === "/anthropic" || path === "/anthropic/v1") &&
			!endpoint.username &&
			!endpoint.password &&
			!endpoint.search &&
			!endpoint.hash
		);
	} catch {
		return false;
	}
}

function isAnthropicFableModel(modelId: string): boolean {
	return parseAnthropicModel(getCanonicalModelId(modelId))?.kind === "fable";
}

/**
 * Fable 5+, Haiku 5+, and Opus 4.7+ reject sampling parameters on the Anthropic Messages API.
 * https://platform.claude.com/docs/en/build-with-claude/thinking#sampling-parameters
 */
export function hasAnthropicModelSamplingRestrictions(modelId: string): boolean {
	return hasOpus47ApiRestrictions(modelId) || isAnthropicHaikuAdaptiveModel(modelId) || isAnthropicFableModel(modelId);
}

/**
 * Adaptive thinking `display` is supported starting with Anthropic Opus 4.7.
 * Older adaptive-thinking models (Opus 4.6, Sonnet 4.6+) reject the field.
 * Fable (5+) postdates Opus 4.7, accepts `display`, and defaults it to
 * "omitted" — thinking tokens are billed but no content streams back — so it
 * must opt in like Opus 4.7+ (issue #2791).
 * Haiku 5+ and Sonnet 5+ also accept `display` and default it to "omitted".
 *
 * Shares `hasOpus47ApiRestrictions` version parsing on purpose: the two
 * predicates describe the same API generation, and a private `claude-opus-(\d+)-(\d+)`
 * regex silently disagreed with it for single-component aliases (`claude-opus-5`
 * matched nothing while `claude-opus-5-20260101` matched), so the same model sent
 * a different thinking shape and beta set depending on which id string was used.
 * Bedrock region/inference-profile prefixes are handled by the canonical parser.
 */
export function supportsAnthropicAdaptiveThinkingDisplay(modelId: string): boolean {
	if (/claude-fable-\d/.test(modelId)) return true;
	const parsed = parseAnthropicModel(getCanonicalModelId(modelId));
	if (parsed?.kind === "sonnet" && semverGte(parsed.version, "5.0")) return true;
	return hasOpus47ApiRestrictions(modelId) || isAnthropicHaikuAdaptiveModel(modelId);
}

/**
 * On-demand compaction (`compaction: {type: "summarize"}`, beta `compact-2026-09-04`) is
 * documented for Fable 5+, Mythos, Opus 4.6+, Sonnet 4.6+, and Haiku 5.5+.
 * https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand
 */
export function supportsAnthropicOnDemandCompaction(modelId: string): boolean {
	const canonicalId = getCanonicalModelId(modelId);
	if (/claude-mythos-/.test(canonicalId)) return true;
	const parsed = parseAnthropicModel(canonicalId);
	if (!parsed) return false;
	switch (parsed.kind) {
		case "fable":
			return true;
		case "opus":
		case "sonnet":
			return semverGte(parsed.version, "4.6");
		case "haiku":
			return semverGte(parsed.version, "5.5");
	}
}

function anthropicModelHasRealXHighEffort<TApi extends Api>(model: ApiModel<TApi>): boolean {
	if (model.api !== "anthropic-messages") return false;
	const parsedModel = parseKnownModel(model.id);
	if (parsedModel.family !== "anthropic") return false;
	// Explicit capability predicate instead of a generic `kind === opus` gate:
	// Sonnet 5 officially exposes Anthropic's real xhigh and max presets on
	// the Messages API just like Opus 4.7+. Older Sonnet generations do not,
	// so the predicate stays fail-closed for them.
	if (parsedModel.kind === "opus") {
		return semverGte(parsedModel.version, "4.7");
	}
	if (parsedModel.kind === "sonnet") {
		return semverGte(parsedModel.version, "5.0");
	}
	return false;
}

function applyGeneratedModelPolicy(model: ApiModel<Api>, parsedModel: ParsedModel): void {
	applyOpenAIModelPricing(model);
	applyAnthropicModelPricing(model);
	const copilotLimits = model.provider === "github-copilot" ? COPILOT_GENERATED_LIMITS[model.id] : undefined;
	if (copilotLimits) {
		model.contextWindow = copilotLimits.contextWindow;
		model.maxTokens = copilotLimits.maxTokens;
	}

	if (
		model.api === "openai-completions" &&
		(model.provider === "minimax-code" || model.provider === "minimax-code-cn")
	) {
		model.compat = {
			...(model.compat ?? {}),
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			reasoningContentField: "reasoning_content",
		};
		delete model.compat.thinkingFormat;
	}
	if (model.provider === "omlx" && model.api === "openai-completions") {
		model.compat = {
			...(model.compat ?? {}),
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			thinkingFormat: "qwen-chat-template",
			reasoningContentField: "reasoning_content",
		};
	}
	model.name = scrubGeneratedModelName(model.name);
	// OpenCode's Google API uses its own route, not the OpenAI-compatible base.
	// https://opencode.ai/docs/console/harnesses/#base-urls
	if (model.provider === "opencode-go" && model.api === "google-generative-ai" && model.id === "gemini-4-argon") {
		model.baseUrl = "https://opencode.ai/inference/go/google/v1beta";
	}
	if (model.provider === "opencode-go" && model.id === "kimi-k3.1-pro") {
		model.thinking = {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		};
	}
	if (
		model.api === "openai-completions" &&
		model.provider === "opencode-go" &&
		(model.id === "deepseek-v4-flash" || model.id === "deepseek-v4-pro")
	) {
		model.compat = {
			...(model.compat ?? {}),
			supportsToolChoice: false,
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
		};
	}
	const applyPatchToolType = inferGeneratedApplyPatchToolType(model, parsedModel);
	if (applyPatchToolType) {
		model.applyPatchToolType = applyPatchToolType;
	} else {
		delete model.applyPatchToolType;
	}
	if (
		(model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") &&
		isClaudeForcedToolChoiceIncapableModelId(model.id)
	) {
		// Claude Mythos accepts tools but rejects forced tool use (Anthropic
		// 400: "tool_choice forces tool use is not compatible with this model").
		model.compat = { ...(model.compat ?? {}), toolChoiceSupport: "auto" } as typeof model.compat;
	}
	if (parsedModel.family === "anthropic") {
		applyAnthropicCatalogPolicy(model, parsedModel);
	}
	if (parsedModel.family === "openai") {
		applyOpenAICatalogPolicy(model, parsedModel);
	}
	if (model.provider === "amazon-bedrock" && model.api === "bedrock-converse-stream") {
		const cacheSupport = supportsBedrockClaudePromptCaching(model.id);
		if (cacheSupport === false) {
			model.cost.cacheRead = 0;
			model.cost.cacheWrite = 0;
		}
	}
	// GLM-5.2 (Zhipu/ZAI): ships a 1M lossless context window, but the bundled
	// catalog copied GLM-5.1's 200K and that stale value survives generate-models
	// (provider-scoped models bypass the models.dev refresh in applyGlobalModelsDevFallback).
	// Pin to the true 1M so context-cap / auto-compaction thresholds aren't tripped ~5x early.
	if (model.provider === "zai" && model.id === "glm-5.2") {
		model.contextWindow = 1_000_000;
	}
	// GLM-5.3 always thinks and exposes only low/high/max reasoning_effort.
	// https://z.ai/blog/glm-5.3#api-changes-in-glm-5-3
	if (model.provider === "zai" && model.id === "glm-5.3") {
		model.thinking = {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		};
	}
	// GLM-5.3-Flash keeps GLM-5.3's text contract: 1M context, 128K output, and
	// the same always-on low/high/max reasoning_effort. models.dev currently
	// lists it with null limits, so pin the contract the same way.
	// https://docs.z.ai/guides/llm/glm-5.3-flash ("Text parameters are
	// consistent with GLM-5.3, with support for a 1M-token context window.")
	if (model.provider === "zai" && model.id === "glm-5.3-flash") {
		model.contextWindow = 1_000_000;
		model.maxTokens = 131_072;
		model.thinking = {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		};
	}
	// Groq's agentic `compound` systems reject `reasoning_effort` outright
	// (400 "`reasoning_effort` is not supported with this model", verified
	// 2026-08-23), yet models.dev advertises them as reasoning models. Drop the
	// thinking config so GJC never sends the field.
	if (isGroqCompoundReasoningUnsupported(model)) {
		model.reasoning = false;
		delete model.thinking;
	}
	// Kilo's Ox Alpha catalog row advertises reasoning, vision, a 1,048,576-token
	// context, a 131,072-token output ceiling, and low/high/max variants. Its
	// OpenAI-compatible `/models` shape exposes those fields outside the generic
	// discovery parser, so pin the reviewed provider-specific contract here.
	if (model.provider === "kilo" && model.id === "stealth/ox-alpha") {
		model.reasoning = true;
		model.input = ["text", "image"];
		model.contextWindow = 1_048_576;
		model.maxTokens = 131_072;
		model.thinking = {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		};
	}
	if (model.provider === "alibaba-token-plan" && ALIBABA_DEEPSEEK_V4_PINNED_IDS.has(model.id)) {
		model.contextWindow = 1_000_000;
		model.maxTokens = 384_000;
		model.compat = {
			...(model.compat ?? {}),
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
		};
	}
	if (model.provider === "alibaba-token-plan" && model.id === "glm-5.3") {
		model.contextWindow = 1_000_000;
		model.maxTokens = 131_072;
		model.compat = {
			...(model.compat ?? {}),
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
		};
		model.thinking = {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		};
	}
	if (model.provider === "xai" && (model.id === "grok-4.5" || model.id === "grok-4.6")) {
		model.maxTokens = Math.min(model.maxTokens, 64_000);
	}
	// MiniMax's official Token Plan [1m] routes expose a 1M context window.
	// Scope the correction to the four first-class regional MiniMax routes
	// (canonical ids plus the Anthropic Token Plan `[1m]` ids); unrelated
	// catalog aliases and providers keep their own contracts.
	const isFirstPartyMiniMaxRoute =
		model.provider === "minimax" ||
		model.provider === "minimax-cn" ||
		model.provider === "minimax-code" ||
		model.provider === "minimax-code-cn";
	if (
		((model.id === "MiniMax-M3" || model.id === "MiniMax-M3[1m]") && isFirstPartyMiniMaxRoute) ||
		isMiniMaxM4AnthropicModel(model)
	) {
		model.contextWindow = 1_000_000;
	}
	if (isMiniMaxM4AnthropicModel(model)) {
		model.maxTokens = 256_000;
		model.cost = { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 };
		model.reasoning = true;
		model.input = ["text", "image"];
		model.compat = { ...model.compat, toolChoiceSupport: "auto" };
		model.thinking = {
			mode: "anthropic-adaptive",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
		};
	}
	// Google Gemini 4 Argon supports up to 65,536 output tokens across provider
	// aliases. Strip catalog provider prefixes and OpenRouter's batch suffix.
	// https://ai.google.dev/gemini-api/docs/models/gemini-4-argon
	const canonicalId = getCanonicalModelId(model.id)
		.toLowerCase()
		.replace(/:batch$/, "");
	if (canonicalId === "gemini-4-argon") {
		model.maxTokens = Math.min(model.maxTokens, 65_536);
	}
}

function scrubGeneratedModelName(name: string): string {
	if (!name.includes("Claude") && !name.includes("claude") && !name.includes("Codex") && !name.includes("codex")) {
		return name;
	}
	return name
		.replaceAll("Claude", "Anthropic")
		.replaceAll("claude", "anthropic")
		.replaceAll("Codex", "OpenAI code")
		.replaceAll("codex", "openai-code");
}

function applyAnthropicCatalogPolicy(model: ApiModel<Api>, parsedModel: AnthropicModel): void {
	// Anthropic model Opus 4.5: models.dev reports 3x the correct cache pricing.
	if (model.provider === "anthropic" && parsedModel.kind === "opus" && semverEqual(parsedModel.version, "4.5")) {
		model.cost.cacheRead = 0.5;
		model.cost.cacheWrite = 6.25;
	}

	// Bedrock Opus 4.6: upstream metadata is stale for cache pricing and context.
	if (model.provider === "amazon-bedrock" && parsedModel.kind === "opus" && semverEqual(parsedModel.version, "4.6")) {
		model.cost.cacheRead = 0.5;
		model.cost.cacheWrite = 6.25;
		model.contextWindow = 1000000;
		model.maxTokens = 128000;
	}
}

function inferGeneratedApplyPatchToolType(
	model: ApiModel<Api>,
	parsedModel: ParsedModel,
): ApiModel<Api>["applyPatchToolType"] {
	if (
		parsedModel.family !== "openai" ||
		(parsedModel.version.major !== 5 && !(parsedModel.version.major === 6 && parsedModel.variant === "astra"))
	) {
		return undefined;
	}
	if (model.provider === "openai" && model.api === "openai-responses") {
		return "freeform";
	}
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses") {
		return "freeform";
	}
	return undefined;
}

function applyGpt55ContextWindow(model: ApiModel<Api>, parsedModel: OpenAIModel): boolean {
	if (parsedModel.variant === "base" && semverEqual(parsedModel.version, "5.5")) {
		// JetBrains AI serves GPT through its own gateway, which enforces a probed
		// 922K prompt cap for every GPT model regardless of the first-party figure.
		// Its bundled value is measured, so leave it alone.
		if (model.provider === "jetbrains-junie") {
			return true;
		}
		// The first-party OpenAI GPT-5.5 model advertises a 1M total window, but
		// the OpenAI code backend request path still enforces the smaller prompt
		// budget. GJC's `contextWindow` is the usable prompt/input cap, not the
		// marketing total window; using 1M here delays compaction and makes the UI
		// promise space that `/responses/compact`/agent turns cannot actually use.
		model.contextWindow =
			model.provider === "openai-codex" || model.api === "openai-codex-responses"
				? CODEX_GENERIC_CONTEXT_WINDOW
				: 1_000_000;
		return true;
	}
	return false;
}
function applyGpt56ContextWindow(model: ApiModel<Api>): boolean {
	if (!isCodexGpt56Tier(model) || !isCodexProductTransport(model)) {
		return false;
	}
	// Force the enforced 372K window: the OpenAI code backend metadata still
	// under-reports the GPT-5.6 tier budget, and smaller observed values would
	// otherwise keep the tier at the old 272K cap. First-party OpenAI is untouched.
	model.contextWindow = CODEX_GPT_5_6_CONTEXT_CAP.enforced;
	return true;
}

function applyOpenAICatalogPolicy(model: ApiModel<Api>, parsedModel: OpenAIModel): void {
	if (applyGpt55ContextWindow(model, parsedModel)) {
		return;
	}
	if (applyGpt56ContextWindow(model)) {
		return;
	}
	// OpenAI code backend models: 400K figure includes output budget; input window is 272K.
	if (parsedModel.variant.startsWith("codex") && parsedModel.variant !== "codex-spark") {
		model.contextWindow = CODEX_GENERIC_CONTEXT_WINDOW;
		return;
	}
	// GPT-5.4 mini/nano use plain OpenAI IDs on the OpenAI code backend transport, but OpenAI code backend still
	// enforces the lower prompt budget for these variants. OpenAI code backend discovery can also
	// report inconsistent priorities for the GPT-5.4 family, so normalize by parsed
	// variant instead of special-casing raw model ids.
	if (model.api === "openai-codex-responses" && semverEqual(parsedModel.version, "5.4")) {
		const normalizedPriority = CODEX_GPT_5_4_PRIORITY_BY_VARIANT[parsedModel.variant];
		if (normalizedPriority !== undefined) {
			model.priority = normalizedPriority;
		}
		if (parsedModel.variant === "mini" || parsedModel.variant === "nano") {
			model.contextWindow = CODEX_GENERIC_CONTEXT_WINDOW;
		}
	}
}

function inferDefaultEffort<TApi extends Api>(model: ApiModel<TApi>, parsedModel: ParsedModel): Effort | undefined {
	if (model.provider === "kimi-code" && model.id === "k3") {
		return Effort.High;
	}
	if (
		parsedModel.family === "openai" &&
		model.provider === "openai-codex" &&
		semverEqual(parsedModel.version, "5.5")
	) {
		return GPT_5_5_DEFAULT_EFFORT;
	}
	if (model.provider === "omlx") {
		return Effort.Medium;
	}
	if (
		parsedModel.family === "anthropic" &&
		parsedModel.kind === "haiku" &&
		((model.provider === "anthropic" &&
			model.api === "anthropic-messages" &&
			semverGte(parsedModel.version, "5.0")) ||
			(model.provider === "amazon-bedrock" &&
				model.api === "bedrock-converse-stream" &&
				semverGte(parsedModel.version, "5.5")))
	) {
		// Haiku 5.5 defaults to medium adaptive effort instead of the global high.
		return Effort.Medium;
	}
	if (
		parsedModel.family === "anthropic" &&
		(parsedModel.kind === "opus" || parsedModel.kind === "sonnet") &&
		semverEqual(parsedModel.version, "5.6") &&
		((model.provider === "anthropic" && model.api === "anthropic-messages") ||
			(model.provider === "amazon-bedrock" && model.api === "bedrock-converse-stream"))
	) {
		// Claude Opus 5.6 and Sonnet 5.6 default to medium adaptive effort.
		return Effort.Medium;
	}
	return undefined;
}

function inferModelThinking<TApi extends Api>(
	model: ApiModel<TApi>,
	precomputedParsedModel?: ParsedModel,
	precomputedOpenAIReasoningControl?: OpenAIReasoningControl,
): ThinkingConfig {
	if (getMiniMaxThinkingMode(model) === "toggle") {
		// The existing persisted effort value represents the single enabled state;
		// UI consumers label it "on", and transports send no effort or budget.
		return { mode: "effort", minLevel: Effort.High, maxLevel: Effort.High };
	}
	const parsedModel = precomputedParsedModel ?? parseKnownModel(model.id);
	const efforts = inferSupportedEfforts(parsedModel, model, precomputedOpenAIReasoningControl);
	const depths = efforts.filter(effort => effort !== Effort.Persistent);
	const minLevel = depths[0];
	const maxLevel = depths.at(-1);
	if (!minLevel || !maxLevel) {
		throw new Error(`Model ${model.provider}/${model.id} resolved to an empty thinking range`);
	}
	const config: ThinkingConfig = {
		mode: inferThinkingControlMode(model, parsedModel),
		minLevel,
		maxLevel,
	};
	const defaultLevel = inferDefaultEffort(model, parsedModel);
	if (defaultLevel && efforts.includes(defaultLevel)) {
		config.defaultLevel = defaultLevel;
	}
	// Encode explicit levels only when the inferred set has gaps the min..max range cannot represent.
	const minIndex = THINKING_EFFORTS.indexOf(minLevel);
	const maxIndex = THINKING_EFFORTS.indexOf(maxLevel);
	if (efforts.includes(Effort.Persistent) || maxIndex - minIndex + 1 !== efforts.length) {
		config.levels = efforts;
	}
	return config;
}

function normalizeThinkingConfig(thinking: ThinkingConfig | undefined): ThinkingConfig | undefined {
	if (!thinking || expandEffortRange(thinking).length === 0) {
		return undefined;
	}
	return thinking;
}

function inferDefaultThinkingLevel(levels: readonly Effort[]): Effort | undefined {
	const depths = levels.filter(effort => effort !== Effort.Persistent);
	if (depths.length === 0) return undefined;
	return depths.includes(Effort.Medium) ? Effort.Medium : depths[Math.floor(depths.length / 2)];
}

/**
 * Normalizes explicit thinking metadata and drops the opt-in `persistent` mode
 * when the model cannot accept it. Also repairs a default that would otherwise
 * select an unavailable level.
 */
export function sanitizeThinkingConfigForModel<TApi extends Api>(
	model: ApiModel<TApi>,
	thinking: ThinkingConfig | undefined,
): ThinkingConfig | undefined {
	const normalized = normalizeThinkingConfig(thinking);
	if (!normalized) return undefined;
	const levels = expandEffortRange(normalized);
	const allowedLevels = modelSupportsPersistentReasoning(model)
		? levels
		: levels.filter(effort => effort !== Effort.Persistent);
	if (allowedLevels.length === 0) return undefined;
	let defaultLevel = normalized.defaultLevel;
	if (defaultLevel !== undefined && !allowedLevels.includes(defaultLevel)) {
		defaultLevel = inferDefaultThinkingLevel(allowedLevels);
	}
	const levelsChanged =
		allowedLevels.length !== levels.length || allowedLevels.some((effort, index) => effort !== levels[index]);
	if (!levelsChanged && defaultLevel === normalized.defaultLevel) return normalized;
	return {
		...normalized,
		minLevel: allowedLevels[0]!,
		maxLevel: allowedLevels[allowedLevels.length - 1]!,
		...(defaultLevel !== undefined ? { defaultLevel } : {}),
		...(levelsChanged ? { levels: allowedLevels } : {}),
	};
}

function thinkingFromReasoningEffortMap<TApi extends Api>(model: ApiModel<TApi>): ThinkingConfig | undefined {
	if (model.api !== "openai-completions") return undefined;
	const reasoningEffortMap = (model as ApiModel<"openai-completions">).compat?.reasoningEffortMap;
	if (!reasoningEffortMap) return undefined;
	const map = reasoningEffortMap as Record<string, unknown>;
	const supportsPersistent = modelSupportsPersistentReasoning(model);
	const levels = THINKING_EFFORTS.filter(effort => {
		if (effort === Effort.Persistent && !supportsPersistent) return false;
		const mapped = map[effort];
		return typeof mapped === "string" && mapped.trim().length > 0;
	});
	if (levels.length === 0) return undefined;
	const defaultLevel = inferDefaultThinkingLevel(levels);
	return {
		mode: "effort",
		minLevel: levels[0]!,
		maxLevel: levels[levels.length - 1]!,
		...(defaultLevel !== undefined ? { defaultLevel } : {}),
		levels: [...levels],
	};
}

function thinkingsEqual(left: ThinkingConfig | undefined, right: ThinkingConfig | undefined): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	if (
		left.mode !== right.mode ||
		left.minLevel !== right.minLevel ||
		left.maxLevel !== right.maxLevel ||
		left.defaultLevel !== right.defaultLevel
	)
		return false;
	const leftLevels = left.levels;
	const rightLevels = right.levels;
	if (leftLevels === rightLevels) return true;
	if (!leftLevels || !rightLevels) return false;
	if (leftLevels.length !== rightLevels.length) return false;
	return leftLevels.every((level, index) => level === rightLevels[index]);
}

function expandEffortRange(thinking: ThinkingConfig): readonly Effort[] {
	if (thinking.levels && thinking.levels.length > 0) {
		return thinking.levels;
	}
	const minIndex = THINKING_EFFORTS.indexOf(thinking.minLevel);
	const maxIndex = THINKING_EFFORTS.indexOf(thinking.maxLevel);
	if (minIndex === -1 || maxIndex === -1 || minIndex > maxIndex) {
		return [];
	}
	return THINKING_EFFORTS.slice(minIndex, maxIndex + 1);
}

function inferSupportedEfforts<TApi extends Api>(
	parsedModel: ParsedModel,
	model: ApiModel<TApi>,
	precomputedOpenAIReasoningControl?: OpenAIReasoningControl,
): readonly Effort[] {
	const grokGeneration = parseDirectXaiReasoningEffortGeneration(model);
	if (grokGeneration !== undefined) {
		if (grokGeneration.major === 4 && grokGeneration.minor >= 6 && !GROK_4_20_REASONING_MODEL_IDS.has(model.id)) {
			return GROK_4_6_PLUS_EFFORTS;
		}
		if (GROK_4_20_REASONING_MODEL_IDS.has(model.id)) {
			return GROK_4_20_EFFORTS;
		}
		return GROK_4_5_EFFORTS;
	}
	if (model.provider === "kimi-code" && model.id === "k3") {
		return KIMI_K3_EFFORTS;
	}
	if (model.provider === "alibaba-token-plan" && ALIBABA_DEEPSEEK_V4_PINNED_IDS.has(model.id)) {
		return DEEPSEEK_V4_FLASH_0731_EFFORTS;
	}
	if (model.provider === "alibaba-token-plan" && model.id === "glm-5.3") {
		return ALIBABA_GLM_53_EFFORTS;
	}
	if (model.provider === "glm-zcode" && (model.id === "glm-5.3" || model.id === "glm-5.3-flash")) {
		// The GLM Coding Plan serves these over the Anthropic Messages-compatible
		// endpoint, where thinking rides the budget ladder. The generic
		// anthropic-messages fallback stops at xhigh (32768 tokens), but the
		// endpoint accepts budgets up to 65536 and reasoning volume scales with
		// the budget (verified 2026-10-02), so expose the full ladder including max.
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH_AND_MAX;
	}
	let efforts: readonly Effort[];
	switch (parsedModel.family) {
		case "openai":
			efforts = inferOpenAISupportedEfforts(parsedModel);
			break;
		case "gemini":
			efforts = inferGeminiSupportedEfforts(parsedModel);
			break;
		case "anthropic":
			efforts = inferAnthropicSupportedEfforts(parsedModel, model, precomputedOpenAIReasoningControl);
			break;
		case "unknown":
			efforts = inferFallbackEfforts(model, precomputedOpenAIReasoningControl);
			break;
	}
	if (modelSupportsPersistentReasoning(model) && !efforts.includes(Effort.Persistent)) {
		return [...efforts, Effort.Persistent];
	}
	return efforts;
}

/**
 * Whether this model accepts the opt-in `persistent` reasoning mode.
 *
 * The experimental persistent field and hosted clock tool are only guaranteed on
 * the first-party endpoints that serve this model. A custom Responses-compatible
 * base URL may proxy them, but the model id alone does not establish it, so that
 * endpoint must opt in explicitly by mapping the `persistent` effort.
 */
export function modelSupportsPersistentReasoning(
	model: Pick<ApiModel<Api>, "id" | "provider" | "api"> & {
		baseUrl?: string;
		compat?: unknown;
		reasoning?: boolean;
	},
): boolean {
	if (model.reasoning === false) return false;
	if (getCanonicalModelId(model.id) !== "gpt-6.3-astra") return false;
	const supportedTransport =
		(model.provider === "openai" && model.api === "openai-responses") ||
		(model.provider === "openai-codex" && model.api === "openai-codex-responses");
	if (!supportedTransport) return false;
	if (isFirstPartyPersistentEndpoint(model)) return true;
	const map = (model.compat as { reasoningEffortMap?: Partial<Record<Effort, string>> } | undefined)
		?.reasoningEffortMap;
	const declared = map?.[Effort.Persistent];
	return typeof declared === "string" && declared.trim().length > 0;
}

/** The endpoints whose operators ship the experimental persistent contract. */
function isFirstPartyPersistentEndpoint(model: { provider: string; baseUrl?: string }): boolean {
	const baseUrl = model.baseUrl?.trim();
	// No override means the provider's own endpoint, which is first-party by definition.
	if (!baseUrl) return true;
	try {
		const url = new URL(baseUrl);
		if (url.hostname === "api.openai.com") return true;
		return (
			model.provider === "openai-codex" && url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api")
		);
	} catch {
		return false;
	}
}

function inferOpenAISupportedEfforts(model: OpenAIModel): readonly Effort[] {
	if (model.variant === "codex-mini" && semverEqual(model.version, "5.1")) {
		return GPT_5_1_CODEX_MINI_EFFORTS;
	}
	if (semverGte(model.version, "5.6")) {
		return GPT_5_6_PLUS_EFFORTS;
	}
	if (semverGte(model.version, "5.2")) {
		return GPT_5_2_PLUS_EFFORTS;
	}
	return DEFAULT_REASONING_EFFORTS;
}

function inferGeminiSupportedEfforts(model: GeminiModel): readonly Effort[] {
	if (!semverGte(model.version, "3.0")) {
		return DEFAULT_REASONING_EFFORTS;
	}
	if (model.kind === "pro") {
		return GEMINI_3_PRO_EFFORTS;
	}
	// Gemini 3.7+ Flash and Gemini 4 Argon accept low/medium/high only.
	// https://ai.google.dev/gemini-api/docs/models/gemini-4-argon
	if (semverGte(model.version, "3.7")) {
		return GEMINI_3_7_FLASH_EFFORTS;
	}
	return GEMINI_3_FLASH_EFFORTS;
}

function inferAnthropicSupportedEfforts<TApi extends Api>(
	parsedModel: AnthropicModel,
	model: ApiModel<TApi>,
	precomputedOpenAIReasoningControl?: OpenAIReasoningControl,
): readonly Effort[] {
	if (
		(model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") &&
		semverGte(parsedModel.version, "4.6")
	) {
		if (parsedModel.kind === "haiku" && semverGte(parsedModel.version, "5.5")) {
			return ANTHROPIC_HAIKU_5_5_EFFORTS;
		}
		if (parsedModel.kind === "fable") {
			// Fable 5.2+ on Anthropic Messages supports both xhigh and max per docs.
			// Fable 5.0 and 5.1 support only xhigh on Messages.
			// Bedrock Converse lacks xhigh but AWS documents `max` for Fable 5+.
			// https://platform.claude.com/docs/en/build-with-claude/effort#effort-levels
			// https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html
			if (model.api === "anthropic-messages") {
				return semverGte(parsedModel.version, "5.2")
					? DEFAULT_REASONING_EFFORTS_WITH_XHIGH_AND_MAX
					: DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
			}
			return DEFAULT_REASONING_EFFORTS_WITH_MAX;
		}
		if (anthropicModelHasRealXHighEffort(model)) {
			// Opus 4.7+ and Sonnet 5 expose both Anthropic's real xhigh and
			// max presets on the Messages API.
			return DEFAULT_REASONING_EFFORTS_WITH_XHIGH_AND_MAX;
		}
		if (parsedModel.kind === "opus") {
			// Opus 4.6 exposes max but not the newer xhigh literal.
			return DEFAULT_REASONING_EFFORTS_WITH_MAX;
		}
		return DEFAULT_REASONING_EFFORTS;
	}
	return inferFallbackEfforts(model, precomputedOpenAIReasoningControl);
}

function inferFallbackEfforts<TApi extends Api>(
	model: ApiModel<TApi>,
	precomputedOpenAIReasoningControl?: OpenAIReasoningControl,
): readonly Effort[] {
	// Meta documents Muse Spark 1.2 as accepting the full minimal..xhigh
	// reasoning range. Keep that capability provider-independent so runtime
	// model discovery/merge cannot downgrade the bundled OpenRouter entry to
	// the generic openai-completions ceiling of `high`.
	if (getCanonicalModelId(model.id).toLowerCase() === "muse-spark-1.2") {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	if (model.api === "anthropic-messages") {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	if (model.name.includes("deepseek-v4")) {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	if (model.api === "bedrock-converse-stream") {
		return DEFAULT_REASONING_EFFORTS;
	}
	if (model.api === "openai-completions") {
		if (model.provider === "omlx") {
			return [Effort.Low, Effort.Medium, Effort.High];
		}
		const compat =
			precomputedOpenAIReasoningControl ?? resolveOpenAIReasoningControl(model as ApiModel<"openai-completions">);
		if (compat.thinkingFormat === "openai" && compat.supportsReasoningEffort) {
			return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
		}
		return DEFAULT_REASONING_EFFORTS;
	}
	// OpenAI Responses APIs encode discrete effort levels, including xhigh.
	if (model.api === "openai-responses" || model.api === "openai-codex-responses") {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	return DEFAULT_REASONING_EFFORTS;
}

function inferThinkingControlMode<TApi extends Api>(
	model: ApiModel<TApi>,
	parsedModel: ParsedModel,
): ThinkingConfig["mode"] {
	switch (model.api) {
		case "google-generative-ai":
		case "google-vertex":
			return parsedModel.family === "gemini" && semverGte(parsedModel.version, "3.0") ? "google-level" : "budget";

		case "anthropic-messages":
			if (parsedModel.family === "anthropic") {
				if (semverGte(parsedModel.version, "4.6")) {
					return "anthropic-adaptive";
				}
				if (semverGte(parsedModel.version, "4.5")) {
					return "anthropic-budget-effort";
				}
			}
			return "budget";

		case "bedrock-converse-stream":
			if (parsedModel.family === "anthropic") {
				if (
					semverGte(parsedModel.version, "4.6") &&
					(parsedModel.kind === "opus" ||
						parsedModel.kind === "fable" ||
						parsedModel.kind === "haiku" ||
						(parsedModel.kind === "sonnet" && semverGte(parsedModel.version, "5.6")))
				) {
					return "anthropic-adaptive";
				}
				if (semverGte(parsedModel.version, "4.5")) {
					return "anthropic-budget-effort";
				}
			}
			return "budget";

		default:
			return "effort";
	}
}

function parseKnownModel(modelId: string): ParsedModel {
	const canonicalId = getCanonicalModelId(modelId);
	return (
		parseGeminiModel(canonicalId) ??
		parseAnthropicModel(canonicalId) ??
		parseOpenAIModel(canonicalId) ?? { family: "unknown", id: canonicalId }
	);
}

const GEMINI_SUFFIX = "-preview";
function parseGeminiModel(modelId: string): GeminiModel | null {
	if (!modelId.includes("gemini-")) return null;
	if (modelId.endsWith(GEMINI_SUFFIX)) {
		modelId = modelId.slice(0, -GEMINI_SUFFIX.length);
	}
	const match = /gemini-(\d+(?:\.\d+){0,2})-(pro|flash|argon|carbon)\b/.exec(modelId);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[1]);
	if (!version) {
		return null;
	}
	return { family: "gemini", kind: match[2] as GeminiKind, version };
}

function parseAnthropicModel(modelId: string): AnthropicModel | null {
	if (!modelId.includes("claude-")) return null;
	const match = /claude-(opus|sonnet|fable|haiku)-(\d{1,2}(?:[.-]\d{1,2}){0,2})\b/.exec(modelId);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[2]);
	if (!version) {
		return null;
	}
	// Haiku is recognized from generation 5 only. Haiku 4.5 predates the
	// adaptive-thinking policy and keeps the generic (unparsed) budget ladder.
	if (match[1] === "haiku" && !semverGte(version, "5.0")) {
		return null;
	}
	return { family: "anthropic", kind: match[1] as AnthropicKind, version };
}

/** Claude family and `[major, minor, patch]` version of a model id, using the thinking-policy parser. */
export function getAnthropicModelFamily(
	modelId: string,
): { kind: AnthropicKind; version: readonly [number, number, number] } | undefined {
	const parsed = parseAnthropicModel(getCanonicalModelId(modelId));
	if (!parsed) return undefined;
	return { kind: parsed.kind, version: [parsed.version.major, parsed.version.minor, parsed.version.patch] };
}

function parseOpenAIModel(modelId: string): OpenAIModel | null {
	if (!modelId.includes("gpt-")) return null;
	const match =
		/gpt-(\d+(?:\.\d+){0,2})(?:-(astra|codex-spark|codex-mini|codex-max|codex|luna|mini|max|nano|sol|terra))?$/.exec(
			modelId,
		);
	if (!match) {
		return null;
	}
	const version = parseSemVer(match[1]);
	if (!version) {
		return null;
	}
	return { family: "openai", variant: (match[2] as OpenAIVariant | undefined) ?? "base", version };
}

function createSemVer(major: number, minor: number, patch = 0): SemVer {
	return { major, minor, patch };
}

// extend this table if we need anything more than 9.10
const precomputeTable: Record<string, SemVer> = {};
for (let major = 0; major <= 9; major++) {
	for (let minor = 0; minor <= 10; minor++) {
		const version = createSemVer(major, minor, 0);
		precomputeTable[`${major}.${minor}`] = version;
		precomputeTable[`${major}-${minor}`] = version;
	}
	precomputeTable[`${major}`] = createSemVer(major, 0, 0);
}

function parseSemVer(version: string): SemVer | null {
	return precomputeTable[version] ?? null;
}

function semverGte(left: SemVer | string, right: SemVer | string): boolean {
	return compareSemVer(left, right) >= 0;
}

function semverEqual(left: SemVer | string, right: SemVer | string): boolean {
	return compareSemVer(left, right) === 0;
}

function compareSemVer(left: SemVer | string | null, right: SemVer | string | null): number {
	left = typeof left === "string" ? parseSemVer(left) : left;
	right = typeof right === "string" ? parseSemVer(right) : right;
	if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);

	if (left.major !== right.major) {
		return left.major - right.major;
	}
	if (left.minor !== right.minor) {
		return left.minor - right.minor;
	}
	return left.patch - right.patch;
}

function getCanonicalModelId(modelId: string): string {
	const p = modelId.lastIndexOf("/");
	return p !== -1 ? modelId.slice(p + 1) : modelId;
}
