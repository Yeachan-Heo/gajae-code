import { $credentialEnv } from "@gajae-code/utils";
import type { ModelManagerOptions } from "../model-manager";
import { Effort, getAnthropicModelFamily, STANDARD_THINKING_EFFORTS, THINKING_EFFORTS } from "../model-thinking";
import { getBundledModels } from "../models";
import { OPENGATEWAY_BASE_URL } from "../providers/opengateway-base-url";
import type { Api, FetchImpl, Model, ModelInput, Provider, ThinkingConfig } from "../types";
import { isAnthropicOAuthToken, isRecord, toBoolean, toNumber, toPositiveNumber } from "../utils";
import {
	fetchOpenAICompatibleModels,
	type OpenAICompatibleModelMapperContext,
	type OpenAICompatibleModelRecord,
	resolveLoopbackOpenAIBaseUrl,
} from "../utils/discovery/openai-compatible";
import { toFireworksPublicModelId } from "../utils/fireworks-model-id";
import { createLoopbackDirectFetch, fetchDiscovery, isDirectLoopbackEndpointUrl } from "../utils/loopback-transport";
import { getGitHubCopilotBaseUrl, OPENCODE_HEADERS, parseGitHubCopilotApiKey } from "../utils/oauth/github-copilot";
import { isClaudeForcedToolChoiceIncapableModelId } from "../utils/tool-choice-capability";
import { createBundledReferenceMap, createReferenceResolver } from "./bundled-references";

const MODELS_DEV_URL = "https://models.dev/api.json";
/** Anthropic transport origin; the Messages client appends `/v1/messages` itself. */
const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const ANTHROPIC_OAUTH_BETA =
	"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05";

export interface ModelsDevModel {
	id?: string;
	name?: string;
	tool_call?: boolean;
	reasoning?: boolean;
	limit?: {
		context?: number;
		output?: number;
	};
	cost?: {
		input?: number;
		output?: number;
		cache_read?: number;
		cache_write?: number;
	};
	modalities?: {
		input?: string[];
	};
	status?: string;
	provider?: { npm?: string };
}

function toModelName(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : fallback;
}

function toInputCapabilities(value: unknown): ModelInput[] {
	if (!Array.isArray(value)) {
		return ["text"];
	}
	const input: ModelInput[] = ["text"];
	if (value.some(item => item === "image")) input.push("image");
	if (value.some(item => item === "video")) input.push("video");
	return input;
}

/**
 * models.dev serves one catalog document describing every provider, and a
 * discovery pass resolves several providers from it. Downloads are coalesced
 * per fetch implementation so one pass transfers the catalog once instead of
 * once per provider; the window is short enough that a later refresh still
 * observes catalog updates.
 */
const MODELS_DEV_PAYLOAD_TTL_MS = 60_000;
const modelsDevPayloadCache = new WeakMap<typeof fetch, { at: number; payload: Promise<unknown> }>();

export async function fetchModelsDevPayload(fetchImpl: typeof fetch = fetch): Promise<unknown> {
	const now = Date.now();
	const cached = modelsDevPayloadCache.get(fetchImpl);
	if (cached && now - cached.at < MODELS_DEV_PAYLOAD_TTL_MS) return cached.payload;
	const payload = (async () => {
		const response = await fetchImpl(MODELS_DEV_URL, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) {
			throw new Error(`models.dev fetch failed: ${response.status}`);
		}
		return (await response.json()) as unknown;
	})();
	const entry = { at: now, payload };
	modelsDevPayloadCache.set(fetchImpl, entry);
	try {
		return await payload;
	} catch (error) {
		if (modelsDevPayloadCache.get(fetchImpl) === entry) modelsDevPayloadCache.delete(fetchImpl);
		throw error;
	}
}

function anthropicToolChoiceCompat(modelId: string): Pick<Model<"anthropic-messages">, "compat"> {
	return isClaudeForcedToolChoiceIncapableModelId(modelId) ? { compat: { toolChoiceSupport: "auto" } } : {};
}
function mapAnthropicModelsDev(payload: unknown, baseUrl: string): Model<"anthropic-messages">[] {
	if (!isRecord(payload)) {
		return [];
	}
	const anthropicPayload = payload.anthropic;
	if (!isRecord(anthropicPayload)) {
		return [];
	}
	const modelsValue = anthropicPayload.models;
	if (!isRecord(modelsValue)) {
		return [];
	}

	const models: Model<"anthropic-messages">[] = [];
	for (const [modelId, rawModel] of Object.entries(modelsValue)) {
		if (!isRecord(rawModel)) {
			continue;
		}
		const model = rawModel as ModelsDevModel;
		if (model.tool_call !== true) {
			continue;
		}
		models.push({
			id: modelId,
			name: toModelName(model.name, modelId),
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl,
			reasoning: model.reasoning === true,
			input: toInputCapabilities(model.modalities?.input),
			cost: {
				input: toNumber(model.cost?.input) ?? 0,
				output: toNumber(model.cost?.output) ?? 0,
				cacheRead: toNumber(model.cost?.cache_read) ?? 0,
				cacheWrite: toNumber(model.cost?.cache_write) ?? 0,
			},
			contextWindow: toPositiveNumber(model.limit?.context, UNK_CONTEXT_WINDOW),
			maxTokens: toPositiveNumber(model.limit?.output, UNK_MAX_TOKENS),
			...anthropicToolChoiceCompat(modelId),
		});
	}

	models.sort((left, right) => left.id.localeCompare(right.id));
	return models;
}

function buildAnthropicDiscoveryHeaders(apiKey: string): Record<string, string> {
	const oauthToken = isAnthropicOAuthToken(apiKey);
	const headers: Record<string, string> = {
		"anthropic-version": "2023-06-01",
		"anthropic-dangerous-direct-browser-access": "true",
	};
	if (oauthToken) {
		// Claude Code identity betas are OAuth-only; API-key requests carrying them are
		// classified as Claude Code usage and excluded from API credit grants.
		headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
		headers.Authorization = `Bearer ${apiKey}`;
	} else {
		headers["x-api-key"] = apiKey;
	}
	return headers;
}

function buildAnthropicReferenceMap(
	modelsDevModels: readonly Model<"anthropic-messages">[],
): Map<string, Model<"anthropic-messages">> {
	const merged = new Map<string, Model<"anthropic-messages">>();
	for (const model of modelsDevModels) {
		merged.set(model.id, model);
	}
	// Anthropic /v1/models does not carry token limits, so bundled metadata stays canonical
	// for known models while models.dev only fills gaps for newly discovered ids.
	const bundledModels = getBundledModels("anthropic").filter(
		(model): model is Model<"anthropic-messages"> => model.api === "anthropic-messages",
	);
	for (const model of bundledModels) {
		merged.set(model.id, {
			...model,
			compat: { ...(model.compat ?? {}), ...anthropicToolChoiceCompat(model.id).compat },
		});
	}
	return merged;
}

/**
 * Catalog sibling for a Claude id that has no reference yet (a model opened on the
 * account before the bundled catalog or models.dev lists it): the same family at the
 * newest version not above the discovered one, preferring undated ids. Its capabilities
 * stand in until a real reference exists; `thinking` is dropped so enrichment derives
 * the levels from the discovered id itself, and the id-specific tool-choice compat is
 * recomputed for the discovered id.
 *
 * Only plain `claude-<family>-<version>[-<YYYYMMDD>]` ids take part, on both sides: a
 * product variant (`-fast`, extended context, ...) has its own price and limits, so it
 * neither lends to nor borrows from the plain line. Id-specific pricing tiers are not
 * copied either; pricing policy reapplies them by exact id.
 */
function findAnthropicFamilyReference(
	modelId: string,
	references: ReadonlyMap<string, Model<"anthropic-messages">>,
): Model<"anthropic-messages"> | undefined {
	if (!PLAIN_CLAUDE_MODEL_ID.test(modelId)) return undefined;
	const family = getAnthropicModelFamily(modelId);
	if (!family) return undefined;
	let best: { model: Model<"anthropic-messages">; version: readonly [number, number, number] } | undefined;
	for (const candidate of references.values()) {
		if (!PLAIN_CLAUDE_MODEL_ID.test(candidate.id)) continue;
		const candidateFamily = getAnthropicModelFamily(candidate.id);
		if (!candidate.reasoning || candidateFamily?.kind !== family.kind) continue;
		if (compareVersionTuples(candidateFamily.version, family.version) > 0) continue;
		const order = best ? compareVersionTuples(candidateFamily.version, best.version) : 1;
		if (
			order > 0 ||
			(order === 0 &&
				best &&
				(candidate.id.length < best.model.id.length ||
					(candidate.id.length === best.model.id.length && candidate.id < best.model.id)))
		) {
			best = { model: candidate, version: candidateFamily.version };
		}
	}
	if (!best) return undefined;
	const { thinking: _thinking, longContextPricing: _tiers, compat, ...capabilities } = best.model;
	const { toolChoiceSupport: _siblingToolChoice, ...siblingCompat } = compat ?? {};
	const ownCompat = { ...siblingCompat, ...anthropicToolChoiceCompat(modelId).compat };
	return Object.keys(ownCompat).length > 0 ? { ...capabilities, compat: ownCompat } : capabilities;
}

function compareVersionTuples(left: readonly number[], right: readonly number[]): number {
	for (let index = 0; index < 3; index++) {
		const delta = (left[index] ?? 0) - (right[index] ?? 0);
		if (delta !== 0) return delta;
	}
	return 0;
}

/** A Claude release id with no product-variant suffix; an optional snapshot date is allowed. */
const PLAIN_CLAUDE_MODEL_ID = /^claude-(?:opus|sonnet|fable|haiku)-\d{1,2}(?:[.-]\d{1,2}){0,2}(?:-\d{8})?$/;

function mapWithBundledReference<TApi extends Api>(
	entry: OpenAICompatibleModelRecord,
	defaults: Model<TApi>,
	reference: Model<TApi> | undefined,
): Model<TApi> {
	const name = toModelName(entry.name, reference?.name ?? defaults.name);
	if (!reference) {
		return {
			...defaults,
			name,
		};
	}
	return {
		...reference,
		id: defaults.id,
		name,
		baseUrl: defaults.baseUrl,
		contextWindow: toPositiveNumber(entry.context_length, reference.contextWindow),
		maxTokens: toPositiveNumber(entry.max_completion_tokens, reference.maxTokens),
	};
}

function getNestedModelValue(entry: OpenAICompatibleModelRecord, path: readonly string[]): unknown {
	let current: unknown = entry;
	for (const segment of path) {
		if (!isRecord(current)) {
			return undefined;
		}
		current = current[segment];
	}
	return current;
}

function firstPositiveModelNumber(fallback: number, ...candidates: readonly unknown[]): number {
	for (const candidate of candidates) {
		const value = toNumber(candidate);
		if (value !== undefined && value > 0) {
			return value;
		}
	}
	return fallback;
}

function mapLmStudioModel(
	entry: OpenAICompatibleModelRecord,
	defaults: Model<"openai-completions">,
	reference: Model<"openai-completions"> | undefined,
): Model<"openai-completions"> {
	const model = mapWithBundledReference(entry, defaults, reference);
	return {
		...model,
		contextWindow: firstPositiveModelNumber(
			model.contextWindow,
			entry.context_length,
			entry.max_context_length,
			getNestedModelValue(entry, ["meta", "n_ctx"]),
			getNestedModelValue(entry, ["details", "context_length"]),
			getNestedModelValue(entry, ["details", "n_ctx"]),
			getNestedModelValue(entry, ["meta", "n_ctx_train"]),
		),
		maxTokens: firstPositiveModelNumber(
			model.maxTokens,
			entry.max_completion_tokens,
			entry.max_tokens,
			entry.max_output_tokens,
			getNestedModelValue(entry, ["details", "max_completion_tokens"]),
			getNestedModelValue(entry, ["details", "max_tokens"]),
			getNestedModelValue(entry, ["meta", "max_completion_tokens"]),
			getNestedModelValue(entry, ["meta", "max_tokens"]),
		),
	};
}
function normalizeAnthropicBaseUrl(baseUrl: string | undefined, fallback: string): string {
	const value = baseUrl?.trim();
	if (!value) {
		return fallback;
	}
	// Trim trailing slashes from the path only: a slash inside a signed query is data.
	const suffixStart = value.search(/[?#]/);
	const path = suffixStart === -1 ? value : value.slice(0, suffixStart);
	const suffix = suffixStart === -1 ? "" : value.slice(suffixStart);
	return `${path.replace(/\/+$/g, "")}${suffix}`;
}

/**
 * Anthropic model bases are transport origins (the client appends `/v1/messages`),
 * while discovery lists `/v1/models`. Append `/v1` to the path, keeping any query.
 */
function toAnthropicDiscoveryBaseUrl(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		const pathname = parsed.pathname.replace(/\/+$/g, "");
		if (!pathname.endsWith("/v1")) parsed.pathname = `${pathname}/v1`;
		return parsed.toString();
	} catch {
		return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
	}
}

function normalizeOllamaBaseUrl(baseUrl?: string): string {
	const value = baseUrl?.trim();
	if (!value) {
		return "http://127.0.0.1:11434/v1";
	}
	const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
	return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

function toOllamaNativeBaseUrl(baseUrl: string): string {
	return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
}

async function fetchOllamaNativeModels(
	baseUrl: string,
	resolveMetadata: (modelId: string) => Promise<OllamaResolvedMetadata>,
): Promise<Model<"openai-responses">[] | null> {
	const nativeBaseUrl = toOllamaNativeBaseUrl(baseUrl);
	let response: Response;
	try {
		response = await fetchDiscovery(`${nativeBaseUrl}/api/tags`, {
			method: "GET",
			headers: { Accept: "application/json" },
		});
	} catch {
		return null;
	}
	if (!response.ok) {
		return null;
	}
	const payload = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
	const entries = payload.models ?? [];
	const resolved = await Promise.all(
		entries.map(async (entry): Promise<Model<"openai-responses"> | null> => {
			const id = entry.model ?? entry.name;
			if (!id) return null;
			const metadata = await resolveMetadata(id);
			return {
				id,
				name: entry.name ?? id,
				api: "openai-responses",
				provider: "ollama",
				baseUrl,
				reasoning: metadata.reasoning ?? false,
				thinking: metadata.thinking,
				input: metadata.input ?? ["text"],
				supportsTools: metadata.supportsTools === true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: metadata.contextWindow,
				maxTokens: metadata.maxTokens,
			};
		}),
	);
	const models: Model<"openai-responses">[] = resolved.filter((m): m is Model<"openai-responses"> => m !== null);
	return models.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Fallback context window for Ollama models when `/api/show` is unavailable
 * or omits a `model_info.<arch>.context_length` field. Matches the size
 * Ollama's cloud catalog reports for stock models.
 */
const OLLAMA_FALLBACK_CONTEXT_WINDOW = 128_000;
/** Cap max output tokens at a value that matches GJC's other openai-responses defaults. */
const OLLAMA_DEFAULT_MAX_TOKENS = 8192;

interface OllamaResolvedMetadata {
	contextWindow: number;
	maxTokens: number;
	capabilities?: string[];
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: ("text" | "image")[];
	supportsTools?: boolean;
}

interface OllamaShowMetadata {
	contextWindow?: number;
	maxTokens?: number;
	capabilities?: string[];
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: ("text" | "image")[];
	supportsTools?: boolean;
}

function getOllamaContextWindow(modelInfo: Record<string, unknown> | undefined): number | undefined {
	if (!modelInfo) {
		return undefined;
	}
	for (const [key, value] of Object.entries(modelInfo)) {
		if (typeof value !== "number" || value <= 0) {
			continue;
		}
		if (key.endsWith(".context_length") || key.endsWith(".num_ctx") || key.endsWith(".context_window")) {
			return value;
		}
	}
}

function getOllamaCapabilities(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter((item): item is string => typeof item === "string");
}

function getOllamaThinkingConfig(capabilities: string[] | undefined): ThinkingConfig | undefined {
	if (!capabilities?.includes("thinking")) {
		return undefined;
	}
	return {
		mode: "effort",
		minLevel: Effort.Minimal,
		maxLevel: Effort.High,
	};
}

/**
 * Query Ollama's `/api/show` endpoint for a single model and pull native
 * context and capability metadata from the response. Returns `undefined` when
 * the endpoint is unavailable so callers can layer their own fallback.
 */
async function fetchOllamaShowMetadata(
	nativeBaseUrl: string,
	modelId: string,
): Promise<OllamaShowMetadata | undefined> {
	try {
		const response = await fetchDiscovery(`${nativeBaseUrl}/api/show`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ model: modelId }),
		});
		if (!response.ok) {
			return undefined;
		}
		const payload = (await response.json()) as { capabilities?: unknown; model_info?: Record<string, unknown> };
		const capabilities = getOllamaCapabilities(payload.capabilities);
		const contextWindow = getOllamaContextWindow(payload.model_info);
		return {
			contextWindow,
			maxTokens: contextWindow ? OLLAMA_DEFAULT_MAX_TOKENS : undefined,
			capabilities,
			reasoning: capabilities ? capabilities.includes("thinking") : undefined,
			thinking: getOllamaThinkingConfig(capabilities),
			input: capabilities
				? capabilities.includes("vision")
					? (["text", "image"] as Array<"text" | "image">)
					: (["text"] as Array<"text">)
				: undefined,
			supportsTools: capabilities ? capabilities.includes("tools") : undefined,
		};
	} catch {
		// fall through; caller decides on the fallback
	}
	return undefined;
}

/**
 * Build a resolver that fetches `/api/show` metadata per model id and caches
 * the result in-memory for the lifetime of the manager. Successful lookups are
 * cached so repeated `fetchDynamicModels` calls do not refetch; failed
 * lookups stay uncached so a later refresh can recover.
 */
function createOllamaMetadataResolver(nativeBaseUrl: string): (modelId: string) => Promise<OllamaResolvedMetadata> {
	const cache = new Map<string, Promise<OllamaResolvedMetadata>>();
	return modelId => {
		const cached = cache.get(modelId);
		if (cached) return cached;
		const pending = (async () => {
			const metadata = await fetchOllamaShowMetadata(nativeBaseUrl, modelId);
			if (!metadata) {
				cache.delete(modelId);
				return {
					contextWindow: OLLAMA_FALLBACK_CONTEXT_WINDOW,
					maxTokens: OLLAMA_DEFAULT_MAX_TOKENS,
					supportsTools: false,
				};
			}
			return {
				...metadata,
				contextWindow: metadata.contextWindow ?? OLLAMA_FALLBACK_CONTEXT_WINDOW,
				maxTokens: metadata.maxTokens ?? OLLAMA_DEFAULT_MAX_TOKENS,
			};
		})();
		cache.set(modelId, pending);
		void pending.catch(() => cache.delete(modelId));
		return pending;
	};
}

const OPENAI_NON_RESPONSES_PREFIXES = [
	"text-embedding",
	"whisper-",
	"tts-",
	"omni-moderation",
	"omni-transcribe",
	"omni-speech",
	"gpt-image-",
	"gpt-realtime",
] as const;

function isLikelyOpenAIResponsesModelId(id: string, references: Map<string, Model<"openai-responses">>): boolean {
	const trimmed = id.trim();
	if (!trimmed) {
		return false;
	}
	if (references.has(trimmed)) {
		return true;
	}
	const normalized = trimmed.toLowerCase();
	if (OPENAI_NON_RESPONSES_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
		return false;
	}
	if (normalized.includes("embedding")) {
		return false;
	}
	return (
		normalized.startsWith("gpt-") ||
		normalized.startsWith("o1") ||
		normalized.startsWith("o3") ||
		normalized.startsWith("o4") ||
		normalized.startsWith("chatgpt")
	);
}

const NANO_GPT_NON_TEXT_MODEL_TOKENS = [
	"embedding",
	"image",
	"vision",
	"audio",
	"speech",
	"transcribe",
	"moderation",
	"realtime",
	"whisper",
	"tts",
] as const;

/** Regex matching NanoGPT `:thinking` suffixed model IDs (with or without a level). */
const NANO_GPT_THINKING_SUFFIX_RE = /:thinking(:[^:]+)?$/;

function isLikelyNanoGptTextModelId(id: string): boolean {
	const normalized = id.trim().toLowerCase();
	if (!normalized) {
		return false;
	}
	if (NANO_GPT_THINKING_SUFFIX_RE.test(normalized)) {
		return false;
	}
	return !NANO_GPT_NON_TEXT_MODEL_TOKENS.some(token => normalized.includes(token));
}

type SimpleProviderConfig = { apiKey?: string; baseUrl?: string };

function createSimpleOpenAICompletionsOptions(
	providerId: Parameters<typeof getBundledModels>[0],
	defaultBaseUrl: string,
	config?: SimpleProviderConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? defaultBaseUrl;
	const references = createBundledReferenceMap<"openai-completions">(providerId);
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: providerId,
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						return mapWithBundledReference(entry, defaults, reference);
					},
				}),
		}),
	};
}

function createSimpleAnthropicProviderOptions(
	providerId: Parameters<typeof getBundledModels>[0],
	defaultBaseUrlFallback: string,
	config?: SimpleProviderConfig,
): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeAnthropicBaseUrl(config?.baseUrl, defaultBaseUrlFallback);
	const discoveryBaseUrl = toAnthropicDiscoveryBaseUrl(baseUrl);
	const references = createBundledReferenceMap<"anthropic-messages">(providerId);
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "anthropic-messages",
					provider: providerId,
					baseUrl: discoveryBaseUrl,
					headers: buildAnthropicDiscoveryHeaders(apiKey),
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						const model = mapWithBundledReference(entry, defaults, reference);
						return {
							...model,
							name: toModelName(entry.display_name, model.name),
							baseUrl,
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 1. OpenAI
// ---------------------------------------------------------------------------

export interface OpenAIModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/** Base URL for the OpenAI model manager, from trusted env only (`$env` merges the caller's `cwd/.env`). */
function resolveOpenAIModelManagerBaseUrl(config?: OpenAIModelManagerConfig): string {
	return config?.baseUrl?.trim() || $credentialEnv("OPENAI_BASE_URL") || OPENAI_DEFAULT_BASE_URL;
}

/** Test seam: the model-manager base URL as resolved from trusted env. */
export function resolveOpenAIModelManagerBaseUrlForTest(config?: OpenAIModelManagerConfig): string {
	return resolveOpenAIModelManagerBaseUrl(config);
}

export function openaiModelManagerOptions(config?: OpenAIModelManagerConfig): ModelManagerOptions<"openai-responses"> {
	const apiKey = config?.apiKey;
	const baseUrl = resolveOpenAIModelManagerBaseUrl(config);
	const references = createBundledReferenceMap<"openai-responses">("openai");
	return {
		providerId: "openai",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-responses",
					provider: "openai",
					baseUrl,
					apiKey,
					filterModel: (_entry, model) => isLikelyOpenAIResponsesModelId(model.id, references),
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						return mapWithBundledReference(entry, defaults, reference);
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 2. Groq
// ---------------------------------------------------------------------------

export interface GroqModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function groqModelManagerOptions(config?: GroqModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("groq", "https://api.groq.com/openai/v1", config);
}

// ---------------------------------------------------------------------------
// 3. Cerebras
// ---------------------------------------------------------------------------

export interface CerebrasModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function cerebrasModelManagerOptions(
	config?: CerebrasModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("cerebras", "https://api.cerebras.ai/v1", config);
}

// ---------------------------------------------------------------------------
// 4. Hugging Face
// ---------------------------------------------------------------------------

export interface HuggingfaceModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function huggingfaceModelManagerOptions(
	config?: HuggingfaceModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("huggingface", "https://router.huggingface.co/v1", config);
}

// ---------------------------------------------------------------------------
// 5. NVIDIA
// ---------------------------------------------------------------------------

export interface NvidiaModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function nvidiaModelManagerOptions(
	config?: NvidiaModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("nvidia", "https://integrate.api.nvidia.com/v1", config);
}

// ---------------------------------------------------------------------------
// 6. xAI
// ---------------------------------------------------------------------------

export interface XaiModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function xaiModelManagerOptions(config?: XaiModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("xai", "https://api.x.ai/v1", config);
}

// ---------------------------------------------------------------------------
// 6.5 DeepSeek
// ---------------------------------------------------------------------------

export interface DeepSeekModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function deepseekModelManagerOptions(
	config?: DeepSeekModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("deepseek", "https://api.deepseek.com", config);
}

export interface DeepInfraModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function deepinfraModelManagerOptions(
	config?: DeepInfraModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("deepinfra", "https://api.deepinfra.com/v1/openai", config);
}
// ---------------------------------------------------------------------------
// 7.5 Fireworks
// ---------------------------------------------------------------------------

export interface FireworksModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

function toFireworksModelName(entry: OpenAICompatibleModelRecord, fallback: string): string {
	const name = toModelName(entry.name, "");
	if (name) return name;
	const id = typeof entry.id === "string" ? entry.id : fallback;
	const shortName = id.split("/").at(-1) ?? fallback;
	if (fallback !== id && fallback !== shortName) return fallback;
	return shortName
		.split("-")
		.filter(Boolean)
		.map(part => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function createModelsDevReferenceMap<TApi extends Api>(models: readonly Model<Api>[]): Map<string, Model<TApi>> {
	const references = new Map<string, Model<TApi>>();
	for (const model of models) {
		const candidate = model as Model<TApi>;
		const existing = references.get(candidate.id);
		if (!existing) {
			references.set(candidate.id, candidate);
			continue;
		}
		if (candidate.contextWindow > existing.contextWindow) {
			references.set(candidate.id, candidate);
			continue;
		}
		if (candidate.contextWindow === existing.contextWindow && candidate.maxTokens > existing.maxTokens) {
			references.set(candidate.id, candidate);
		}
	}
	return references;
}

async function loadModelsDevReferences<TApi extends Api>(): Promise<Map<string, Model<TApi>>> {
	try {
		const payload = await fetchModelsDevPayload();
		return createModelsDevReferenceMap<TApi>(
			mapModelsDevToModels(payload as Record<string, unknown>, MODELS_DEV_PROVIDER_DESCRIPTORS),
		);
	} catch {
		return new Map<string, Model<TApi>>();
	}
}
export function fireworksModelManagerOptions(
	config?: FireworksModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.fireworks.ai/inference/v1";
	const bundledReferences = createReferenceResolver(createBundledReferenceMap<"openai-completions">("fireworks"));
	return {
		providerId: "fireworks",
		...(apiKey && {
			fetchDynamicModels: async () => {
				const modelsDevReferences = await loadModelsDevReferences<"openai-completions">();
				return fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "fireworks",
					baseUrl,
					apiKey,
					filterModel: entry =>
						toBoolean(entry.supports_chat) === true && toBoolean(entry.supports_tools) === true,
					mapModel: (entry, defaults) => {
						const publicModelId = toFireworksPublicModelId(defaults.id);
						const reference = modelsDevReferences.get(publicModelId) ?? bundledReferences(publicModelId);
						const model = mapWithBundledReference(entry, defaults, reference);
						return {
							...model,
							id: publicModelId,
							api: "openai-completions",
							provider: "fireworks",
							baseUrl,
							name: toFireworksModelName(entry, model.name),
							input: toBoolean(entry.supports_image_input) === true ? ["text", "image"] : ["text"],
							contextWindow: toPositiveNumber(entry.context_length, model.contextWindow),
							maxTokens: toPositiveNumber(entry.max_completion_tokens, model.maxTokens),
						};
					},
				});
			},
		}),
	};
}

// ---------------------------------------------------------------------------
// 7.6 Fire Pass (Fireworks Kimi K2.6 Turbo subscription)
// ---------------------------------------------------------------------------

export interface FirepassModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/**
 * Fire Pass is a Fireworks subscription product that exposes a single router
 * model (Kimi K2.6 Turbo) under `accounts/fireworks/routers/kimi-k2p6-turbo`.
 * The dedicated `fpk_…` keys do not authorize `/v1/models`, so this manager
 * never performs dynamic discovery — the bundled catalog entry is canonical.
 * See https://docs.fireworks.ai/firepass.
 */
export function firepassModelManagerOptions(
	_config?: FirepassModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return {
		providerId: "firepass",
	};
}

// ---------------------------------------------------------------------------
// 7. Mistral
// ---------------------------------------------------------------------------

export interface FuguModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function fuguModelManagerOptions(config?: FuguModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("fugu", config?.baseUrl ?? "https://api.sakana.ai/v1", config);
}

export interface MistralModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function mistralModelManagerOptions(
	config?: MistralModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("mistral", "https://api.mistral.ai/v1", config);
}

// ---------------------------------------------------------------------------
// 8. OpenCode
// ---------------------------------------------------------------------------

export interface OpenCodeModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

function openCodeModelManagerOptions(
	providerId: "opencode-go" | "opencode-zen",
	defaultBaseUrl: string,
	config?: OpenCodeModelManagerConfig,
): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? defaultBaseUrl;
	const references = createBundledReferenceMap<Api>(providerId);
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: providerId,
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const model = mapWithBundledReference(entry, defaults, references.get(defaults.id));
						// Discovery uses /v1/models, but the Anthropic client appends
						// /v1/messages itself. Preserve the configured origin, not /v1/v1.
						if (model.api === "anthropic-messages") {
							model.baseUrl = model.baseUrl.replace(/\/v1\/?$/u, "");
						}
						return providerId === "opencode-go" ? applyOpenCodeGoOfficialMetadata(model) : model;
					},
				}),
		}),
	};
}

export function opencodeZenModelManagerOptions(config?: OpenCodeModelManagerConfig): ModelManagerOptions<Api> {
	return openCodeModelManagerOptions("opencode-zen", "https://opencode.ai/zen/v1", config);
}

export function opencodeGoModelManagerOptions(config?: OpenCodeModelManagerConfig): ModelManagerOptions<Api> {
	return openCodeModelManagerOptions("opencode-go", "https://opencode.ai/zen/go/v1", config);
}

export function commandCodeModelManagerOptions(config?: OpenCodeModelManagerConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const openAiBaseUrl = config?.baseUrl ?? "https://api.commandcode.ai/provider/v1";
	const anthropicBaseUrl = openAiBaseUrl.replace(/\/v1\/?$/u, "");
	return {
		providerId: "commandcode-goat",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "commandcode-goat",
					baseUrl: openAiBaseUrl,
					apiKey,
					mapModel: (_entry, defaults) => {
						const isClaude = /(?:^|\/)claude(?:[\w.-]|$)/iu.test(defaults.id);
						if (isClaude) {
							return {
								...defaults,
								api: "anthropic-messages",
								baseUrl: anthropicBaseUrl,
							};
						}
						return {
							...defaults,
							api: "openai-completions",
							compat: {
								...defaults.compat,
								supportsStore: false,
								supportsDeveloperRole: false,
								supportsReasoningEffort: false,
								maxTokensField: "max_tokens",
								reasoningContentField: "reasoning_content",
							},
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 9. Ollama
// ---------------------------------------------------------------------------

export interface OllamaModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function ollamaModelManagerOptions(config?: OllamaModelManagerConfig): ModelManagerOptions<"openai-responses"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeOllamaBaseUrl(config?.baseUrl);
	const nativeBaseUrl = toOllamaNativeBaseUrl(baseUrl);
	const references = createBundledReferenceMap<"openai-responses">("ollama" as Parameters<typeof getBundledModels>[0]);
	const resolveMetadata = createOllamaMetadataResolver(nativeBaseUrl);
	return {
		providerId: "ollama",
		fetchDynamicModels: async () => {
			const openAiCompatible = await fetchOpenAICompatibleModels({
				api: "openai-responses",
				provider: "ollama",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = references.get(defaults.id);
					if (!reference) {
						return {
							...defaults,
							name: toModelName(entry.name, defaults.name),
							contextWindow: OLLAMA_FALLBACK_CONTEXT_WINDOW,
							maxTokens: OLLAMA_DEFAULT_MAX_TOKENS,
						};
					}
					return mapWithBundledReference(entry, defaults, reference);
				},
			});
			if (openAiCompatible && openAiCompatible.length > 0) {
				await Promise.all(
					openAiCompatible.map(async model => {
						const metadata = await resolveMetadata(model.id);
						model.contextWindow = metadata.contextWindow;
						if (metadata.reasoning !== undefined) {
							model.reasoning = metadata.reasoning;
							model.thinking = metadata.thinking;
						}
						if (metadata.input) {
							model.input = metadata.input;
						}
						model.supportsTools = metadata.supportsTools === true;
					}),
				);
				return openAiCompatible;
			}
			const nativeFallback = await fetchOllamaNativeModels(baseUrl, resolveMetadata);
			if (nativeFallback && nativeFallback.length > 0) {
				return nativeFallback;
			}
			return openAiCompatible;
		},
	};
}

// ---------------------------------------------------------------------------
// 10. OpenRouter
// ---------------------------------------------------------------------------

/** Evidence from one eligible endpoint row, before ID deduplication and bundled fallback. */
export interface CatalogRow {
	input: unknown;
	output: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	contextWindow: unknown;
	maxTokens: unknown;
}

export interface CatalogRowSource {
	onCatalogRow?: (id: string, row: CatalogRow) => void;
}

export interface OpenRouterModelManagerConfig extends CatalogRowSource {
	apiKey?: string;
	baseUrl?: string;
}

export function openrouterModelManagerOptions(
	config?: OpenRouterModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://openrouter.ai/api/v1";
	return {
		providerId: "openrouter",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "openrouter",
				baseUrl,
				apiKey,
				filterModel: (entry, model) => {
					const params = entry.supported_parameters;
					if (!Array.isArray(params) || !params.includes("tools")) return false;
					const pricing = isRecord(entry.pricing) ? entry.pricing : undefined;
					config?.onCatalogRow?.(model.id, {
						input: pricing?.prompt,
						output: pricing?.completion,
						cacheRead: pricing?.input_cache_read,
						cacheWrite: pricing?.input_cache_write,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
					});
					return true;
				},
				mapModel: (
					entry: OpenAICompatibleModelRecord,
					defaults: Model<"openai-completions">,
					_context: OpenAICompatibleModelMapperContext<"openai-completions">,
				): Model<"openai-completions"> => {
					const pricing = entry.pricing as Record<string, unknown> | undefined;
					const params = Array.isArray(entry.supported_parameters) ? (entry.supported_parameters as string[]) : [];
					const modality = String((entry.architecture as Record<string, unknown> | undefined)?.modality ?? "");
					const topProvider = entry.top_provider as Record<string, unknown> | undefined;

					const supportsToolChoice = params.includes("tool_choice");

					const model: Model<"openai-completions"> = {
						...defaults,
						reasoning: params.includes("reasoning"),
						input: modality.includes("image") ? ["text", "image"] : ["text"],
						cost: {
							input: parseFloat(String(pricing?.prompt ?? "0")) * 1_000_000,
							output: parseFloat(String(pricing?.completion ?? "0")) * 1_000_000,
							cacheRead: parseFloat(String(pricing?.input_cache_read ?? "0")) * 1_000_000,
							cacheWrite: parseFloat(String(pricing?.input_cache_write ?? "0")) * 1_000_000,
						},
						contextWindow:
							typeof entry.context_length === "number" ? entry.context_length : defaults.contextWindow,
						maxTokens:
							typeof topProvider?.max_completion_tokens === "number"
								? topProvider.max_completion_tokens
								: defaults.maxTokens,
						...(!supportsToolChoice && {
							compat: { supportsToolChoice: false },
						}),
					};

					// OpenRouter publishes long-context rates as pricing.overrides[{ min_prompt_tokens, ...rates }].
					const tier = Array.isArray(pricing?.overrides)
						? (pricing.overrides as Array<Record<string, unknown>>).find(
								override => typeof override?.min_prompt_tokens === "number" && override.min_prompt_tokens > 0,
							)
						: undefined;
					if (tier) {
						const rate = (key: string, fallback: number) =>
							tier[key] === undefined ? fallback : parseFloat(String(tier[key])) * 1_000_000;
						model.longContextPricing = {
							threshold: tier.min_prompt_tokens as number,
							cost: {
								input: rate("prompt", model.cost.input),
								output: rate("completion", model.cost.output),
								cacheRead: rate("input_cache_read", model.cost.cacheRead),
								cacheWrite: rate("input_cache_write", model.cost.cacheWrite),
							},
						};
					}

					return model;
				},
			}),
	};
}

const ZENMUX_OPENAI_BASE_URL = "https://zenmux.ai/api/v1";
const ZENMUX_ANTHROPIC_BASE_URL = "https://zenmux.ai/api/anthropic";

function normalizeZenMuxOpenAiBaseUrl(baseUrl?: string): string {
	const value = baseUrl?.trim();
	if (!value) {
		return ZENMUX_OPENAI_BASE_URL;
	}
	return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toZenMuxAnthropicBaseUrl(openAiBaseUrl: string): string {
	try {
		const parsed = new URL(openAiBaseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/api/v1")
			? `${trimmedPath.slice(0, -"/api/v1".length)}/api/anthropic`
			: "/api/anthropic";
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return ZENMUX_ANTHROPIC_BASE_URL;
	}
}

function isZenMuxAnthropicModel(entry: OpenAICompatibleModelRecord, modelId: string): boolean {
	if (typeof entry.owned_by === "string" && entry.owned_by.toLowerCase() === "anthropic") {
		return true;
	}
	return modelId.toLowerCase().startsWith("anthropic/");
}

function getZenMuxPricingValue(pricings: Record<string, unknown> | undefined, key: string): number | undefined {
	const bucket = pricings?.[key];
	if (!Array.isArray(bucket)) {
		return undefined;
	}
	for (const item of bucket) {
		if (!isRecord(item)) {
			continue;
		}
		const value = toNumber(item.value);
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

function getZenMuxCacheWritePrice(pricings: Record<string, unknown> | undefined): number | undefined {
	const oneHour = getZenMuxPricingValue(pricings, "input_cache_write_1_h");
	if (oneHour !== undefined && oneHour > 0) {
		return oneHour;
	}
	const fiveMinute = getZenMuxPricingValue(pricings, "input_cache_write_5_min");
	if (fiveMinute !== undefined && fiveMinute > 0) {
		return fiveMinute;
	}
	return getZenMuxPricingValue(pricings, "input_cache_write") ?? (oneHour === 0 || fiveMinute === 0 ? 0 : undefined);
}

// ---------------------------------------------------------------------------
// 10.5 ZenMux
// ---------------------------------------------------------------------------

export interface ZenMuxModelManagerConfig extends CatalogRowSource {
	apiKey?: string;
	baseUrl?: string;
}

export function zenmuxModelManagerOptions(config?: ZenMuxModelManagerConfig): ModelManagerOptions<Api> {
	const apiKey = config?.apiKey;
	const openAiBaseUrl = normalizeZenMuxOpenAiBaseUrl(config?.baseUrl);
	const anthropicBaseUrl = toZenMuxAnthropicBaseUrl(openAiBaseUrl);
	return {
		providerId: "zenmux",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "zenmux",
					baseUrl: openAiBaseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const pricings = isRecord(entry.pricings) ? entry.pricings : undefined;
						const input = getZenMuxPricingValue(pricings, "prompt");
						const output = getZenMuxPricingValue(pricings, "completion");
						const contextWindow = toPositiveNumber(entry.context_length, defaults.contextWindow);
						const maxTokens = toPositiveNumber(entry.max_completion_tokens, defaults.maxTokens);
						const cacheRead = getZenMuxPricingValue(pricings, "input_cache_read");
						const cacheWrite = getZenMuxCacheWritePrice(pricings);
						config?.onCatalogRow?.(defaults.id, {
							input,
							output,
							cacheRead,
							cacheWrite,
							contextWindow,
							maxTokens,
						});
						const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
						const isAnthropicModel = isZenMuxAnthropicModel(entry, defaults.id);
						return {
							...defaults,
							name: toModelName(entry.display_name, defaults.name),
							api: isAnthropicModel ? "anthropic-messages" : "openai-completions",
							baseUrl: isAnthropicModel ? anthropicBaseUrl : openAiBaseUrl,
							reasoning: capabilities?.reasoning === true || defaults.reasoning,
							input: toInputCapabilities(entry.input_modalities),
							cost: {
								input: input ?? 0,
								output: output ?? 0,
								cacheRead: cacheRead ?? 0,
								cacheWrite: cacheWrite ?? 0,
							},
							contextWindow,
							maxTokens,
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 10.5.1 OpenGateway by Sionic AI
// ---------------------------------------------------------------------------

export interface OpenGatewayModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/** OpenGateway serves accelerated deployments of an upstream model as `<upstream id>-ultrafast`. */
const OPENGATEWAY_ULTRAFAST_SUFFIX = "-ultrafast";

/**
 * OpenGateway by Sionic AI — an OpenAI-compatible gateway that fronts OpenAI,
 * Anthropic, Google, DeepSeek, Z.ai, Moonshot and Qwen models behind one API key.
 * Models are discovered from the OpenAI-compatible `/v1/models` endpoint, which
 * reports no capability metadata, so capabilities come from the bundled catalog:
 * the OpenGateway entry first, then the same upstream id from any bundled
 * provider, with `-ultrafast` deployments resolved to their upstream model.
 */
export function opengatewayModelManagerOptions(
	config?: OpenGatewayModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? OPENGATEWAY_BASE_URL;
	const resolveReference = createReferenceResolver(createBundledReferenceMap<"openai-completions">("opengateway"));
	return {
		providerId: "opengateway",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "opengateway",
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const reference =
							resolveReference(defaults.id) ??
							(defaults.id.endsWith(OPENGATEWAY_ULTRAFAST_SUFFIX)
								? resolveReference(defaults.id.slice(0, -OPENGATEWAY_ULTRAFAST_SUFFIX.length))
								: undefined);
						const mapped = mapWithBundledReference(entry, defaults, reference);
						return {
							...mapped,
							contextWindow: toPositiveNumber(entry.context_window, mapped.contextWindow),
							maxTokens: toPositiveNumber(entry.max_output_tokens, mapped.maxTokens),
							api: "openai-completions",
							provider: "opengateway",
							baseUrl,
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 10.5.2 BizRouter
// ---------------------------------------------------------------------------

const BIZROUTER_BASE_URL = "https://api.bizrouter.ai/v1";

function toBizRouterPrice(value: unknown, fallback: number): number {
	const parsed = toNumber(value);
	return parsed === undefined || parsed < 0 ? fallback : parsed;
}

export interface BizRouterModelManagerConfig extends CatalogRowSource {
	apiKey?: string;
	baseUrl?: string;
}

export function bizrouterModelManagerOptions(
	config?: BizRouterModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? BIZROUTER_BASE_URL;
	const references = createBundledReferenceMap<"openai-completions">("bizrouter");
	return {
		providerId: "bizrouter",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "bizrouter",
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						config?.onCatalogRow?.(defaults.id, {
							input: entry.input_price_per_1m_usd,
							output: entry.output_price_per_1m_usd,
							contextWindow: entry.context_length,
							maxTokens: entry.max_output_tokens,
						});
						const mapped = mapWithBundledReference(entry, defaults, references.get(defaults.id));
						return {
							...mapped,
							name: toModelName(entry.display_name, mapped.name),
							contextWindow: toPositiveNumber(entry.context_length, mapped.contextWindow),
							maxTokens: toPositiveNumber(entry.max_output_tokens, mapped.maxTokens),
							input: toInputCapabilities(entry.input_modalities),
							cost: {
								input: toBizRouterPrice(entry.input_price_per_1m_usd, mapped.cost.input),
								output: toBizRouterPrice(entry.output_price_per_1m_usd, mapped.cost.output),
								cacheRead: mapped.cost.cacheRead,
								cacheWrite: mapped.cost.cacheWrite,
							},
							api: "openai-completions",
							provider: "bizrouter",
							baseUrl,
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 10.5.3 Mara Cloud
// ---------------------------------------------------------------------------

export interface MaraModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/**
 * Mara Cloud — an OpenAI-compatible enterprise AI inference platform. Models
 * are discovered from the OpenAI-compatible `/v1/models` endpoint.
 */
export function maraModelManagerOptions(config?: MaraModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("mara", "https://api.cloud.mara.com/v1", config);
}
// ---------------------------------------------------------------------------
// 10.6 Kilo Gateway
// ---------------------------------------------------------------------------

export interface KiloModelManagerConfig extends CatalogRowSource {
	apiKey?: string;
	baseUrl?: string;
}

export function kiloModelManagerOptions(config?: KiloModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.kilo.ai/api/gateway";
	return {
		providerId: "kilo",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "kilo",
				baseUrl,
				apiKey,
				// Kilo serves the OpenRouter catalog shape: nested limits/modalities and
				// per-token USD string prices (GJC costs are per million tokens).
				mapModel: (entry, defaults) => {
					const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
					const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
					const pricing = isRecord(entry.pricing) ? entry.pricing : undefined;
					const contextWindow = toPositiveNumber(entry.context_length, defaults.contextWindow);
					const maxTokens = toPositiveNumber(topProvider?.max_completion_tokens, defaults.maxTokens);
					config?.onCatalogRow?.(defaults.id, {
						input: pricing?.prompt,
						output: pricing?.completion,
						cacheRead: pricing?.input_cache_read,
						cacheWrite: pricing?.input_cache_write,
						contextWindow,
						maxTokens,
					});
					const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : [];
					const perMillion = (value: unknown): number => {
						const perToken = toNumber(value);
						return perToken !== undefined && perToken >= 0 ? perToken * 1_000_000 : 0;
					};
					return {
						...defaults,
						reasoning: params.includes("reasoning"),
						input: toInputCapabilities(architecture?.input_modalities),
						cost: {
							input: perMillion(pricing?.prompt),
							output: perMillion(pricing?.completion),
							cacheRead: perMillion(pricing?.input_cache_read),
							cacheWrite: perMillion(pricing?.input_cache_write),
						},
						contextWindow,
						maxTokens,
					};
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// Alibaba Token Plan
// ---------------------------------------------------------------------------

export interface AlibabaTokenPlanModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function alibabaTokenPlanModelManagerOptions(
	config?: AlibabaTokenPlanModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
	const references = createBundledReferenceMap<"openai-completions">("alibaba-token-plan");
	return {
		providerId: "alibaba-token-plan",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "alibaba-token-plan",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = references.get(defaults.id);
					return mapWithBundledReference(entry, defaults, reference);
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 11. Vercel AI Gateway
// ---------------------------------------------------------------------------

export interface VercelAiGatewayModelManagerConfig extends CatalogRowSource {
	apiKey?: string;
	baseUrl?: string;
}

function normalizeVercelAiGatewayBaseUrls(rawBaseUrl: string | undefined): { baseUrl: string; catalogBaseUrl: string } {
	const baseUrl = (rawBaseUrl === undefined ? "https://ai-gateway.vercel.sh" : rawBaseUrl.trim()).replace(/\/+$/, "");
	const catalogBaseUrl = baseUrl === "" || baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;

	return {
		baseUrl: baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl,
		catalogBaseUrl,
	};
}

export function vercelAiGatewayModelManagerOptions(
	config?: VercelAiGatewayModelManagerConfig,
): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const { baseUrl, catalogBaseUrl } = normalizeVercelAiGatewayBaseUrls(config?.baseUrl);
	return {
		providerId: "vercel-ai-gateway",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "anthropic-messages",
				provider: "vercel-ai-gateway",
				baseUrl: catalogBaseUrl,
				apiKey,
				filterModel: (entry, model) => {
					const tags = entry.tags;
					if (!Array.isArray(tags) || !tags.includes("tool-use")) return false;
					const pricing = isRecord(entry.pricing) ? entry.pricing : undefined;
					config?.onCatalogRow?.(model.id, {
						input: pricing?.input,
						output: pricing?.output,
						cacheRead: pricing?.input_cache_read,
						cacheWrite: pricing?.input_cache_write,
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
					});
					return true;
				},
				mapModel: (
					entry: OpenAICompatibleModelRecord,
					defaults: Model<"anthropic-messages">,
					_context: OpenAICompatibleModelMapperContext<"anthropic-messages">,
				): Model<"anthropic-messages"> => {
					const pricing = entry.pricing as Record<string, unknown> | undefined;
					const tags = Array.isArray(entry.tags) ? (entry.tags as string[]) : [];

					return {
						...defaults,
						baseUrl,
						reasoning: tags.includes("reasoning"),
						input: tags.includes("vision") ? ["text", "image"] : ["text"],
						cost: {
							input: (toNumber(pricing?.input) ?? 0) * 1_000_000,
							output: (toNumber(pricing?.output) ?? 0) * 1_000_000,
							cacheRead: (toNumber(pricing?.input_cache_read) ?? 0) * 1_000_000,
							cacheWrite: (toNumber(pricing?.input_cache_write) ?? 0) * 1_000_000,
						},
						contextWindow:
							typeof entry.context_window === "number" ? entry.context_window : defaults.contextWindow,
						maxTokens: typeof entry.max_tokens === "number" ? entry.max_tokens : defaults.maxTokens,
					};
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 12. Kimi Code
// ---------------------------------------------------------------------------

export interface KimiCodeModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function kimiCodeModelManagerOptions(
	config?: KimiCodeModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.kimi.com/coding/v1";
	return {
		providerId: "kimi-code",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "kimi-code",
					baseUrl,
					apiKey,
					headers: {
						"User-Agent": "KimiCLI/1.0",
						"X-Msh-Platform": "kimi_cli",
					},
					mapModel: (
						entry: OpenAICompatibleModelRecord,
						defaults: Model<"openai-completions">,
						_context: OpenAICompatibleModelMapperContext<"openai-completions">,
					): Model<"openai-completions"> => {
						const id = defaults.id;
						return {
							...defaults,
							name: typeof entry.display_name === "string" ? entry.display_name : defaults.name,
							reasoning: entry.supports_reasoning === true || id.includes("thinking"),
							input: entry.supports_image_in === true || id.includes("k2.5") ? ["text", "image"] : ["text"],
							contextWindow: typeof entry.context_length === "number" ? entry.context_length : 262144,
							maxTokens: 32000,
							compat: {
								thinkingFormat: "zai",
								reasoningContentField: "reasoning_content",
								supportsDeveloperRole: false,
							},
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 12.5. LM Studio
// ---------------------------------------------------------------------------

export interface LmStudioModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function lmStudioModelManagerOptions(
	config?: LmStudioModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? Bun.env.LM_STUDIO_BASE_URL ?? "http://127.0.0.1:1234/v1";
	const references = createBundledReferenceMap<"openai-completions">("lm-studio" as any);
	return {
		providerId: "lm-studio",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "lm-studio",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = references.get(defaults.id);
					return mapLmStudioModel(entry, defaults, reference);
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 12.6. oMLX (Apple Silicon MLX Local Server)
// ---------------------------------------------------------------------------

export interface OmlxModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function omlxModelManagerOptions(config?: OmlxModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = resolveLoopbackOpenAIBaseUrl(config?.baseUrl ?? Bun.env.OMLX_BASE_URL, "http://127.0.0.1:8080/v1");
	return {
		providerId: "omlx",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "omlx",
				baseUrl,
				apiKey,
				mapModel: (_entry, defaults) => ({
					...defaults,
					reasoning: true,
					thinking: {
						mode: "effort",
						minLevel: Effort.Low,
						maxLevel: Effort.High,
						defaultLevel: Effort.Medium,
						levels: [Effort.Low, Effort.Medium, Effort.High],
					},
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: true,
						thinkingFormat: "qwen-chat-template",
						reasoningContentField: "reasoning_content",
					},
				}),
			}),
	};
}

// ---------------------------------------------------------------------------
// 12.7. Rapid-MLX (Apple Silicon MLX Local Server)
// ---------------------------------------------------------------------------

export interface RapidMlxModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function rapidMlxModelManagerOptions(
	config?: RapidMlxModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = resolveLoopbackOpenAIBaseUrl(
		config?.baseUrl ?? $credentialEnv("RAPID_MLX_BASE_URL"),
		"http://localhost:8000/v1",
	);
	// Every Rapid-MLX call — keyed or keyless — leaves through the shared
	// loopback transport: Bun applies HTTP(S)_PROXY/ALL_PROXY to loopback
	// requests and caches that decision per process, so no environment check
	// here can prove where `fetch` would send the bearer. A keyless probe needs
	// the same protection, otherwise the proxy could answer `/models` and inject
	// the catalog.
	return {
		providerId: "rapid-mlx",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "rapid-mlx",
				baseUrl,
				apiKey,
				// The endpoint is always loopback (rewritten above), so a stalled
				// server must not hold registry refresh for the full remote timeout,
				// and a redirect must not forward RAPID_MLX_API_KEY off-host. Mirrors
				// the local vLLM/SGLang discovery hardening.
				fetch: (input, init) => {
					const signal = init?.signal
						? AbortSignal.any([init.signal, AbortSignal.timeout(500)])
						: AbortSignal.timeout(500);
					return createLoopbackDirectFetch(fetch)(input, { ...init, redirect: "error", signal });
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 13. Synthetic
// ---------------------------------------------------------------------------

export interface SyntheticModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function syntheticModelManagerOptions(
	config?: SyntheticModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.synthetic.new/openai/v1";
	const references = new Map(
		(getBundledModels("synthetic") as Model<"openai-completions">[]).map(model => [model.id, model]),
	);
	return {
		providerId: "synthetic",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "synthetic",
					baseUrl,
					apiKey,
					mapModel: (
						entry: OpenAICompatibleModelRecord,
						defaults: Model<"openai-completions">,
						_context: OpenAICompatibleModelMapperContext<"openai-completions">,
					): Model<"openai-completions"> => {
						const reference = references.get(defaults.id);
						const referenceSupportsImage = reference?.input.includes("image") ?? false;
						return {
							...(reference ? { ...reference, id: defaults.id, baseUrl } : defaults),
							name: toModelName(entry.name, reference?.name ?? defaults.name),
							reasoning: entry.supports_reasoning === true || (reference?.reasoning ?? false),
							input: entry.supports_vision === true || referenceSupportsImage ? ["text", "image"] : ["text"],
							contextWindow: toPositiveNumber(
								entry.context_length,
								reference?.contextWindow ?? defaults.contextWindow,
							),
							maxTokens: toPositiveNumber(entry.max_tokens, reference?.maxTokens ?? 8192),
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 14. Venice
// ---------------------------------------------------------------------------

export interface VeniceModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

function veniceThinking(spec: unknown): ThinkingConfig | undefined {
	if (!isRecord(spec) || !isRecord(spec.capabilities)) return undefined;
	const { supportsReasoning, supportsReasoningEffort, reasoningEffortOptions, defaultReasoningEffort } =
		spec.capabilities;
	if (supportsReasoning !== true || supportsReasoningEffort !== true || !Array.isArray(reasoningEffortOptions))
		return undefined;
	// Venice lists discrete depths (e.g. low/high/max). "none" is a switch, not a depth.
	const levels = STANDARD_THINKING_EFFORTS.filter(level => reasoningEffortOptions.includes(level));
	if (!levels.length) return undefined;
	const supportsOff = reasoningEffortOptions.includes("none");
	return {
		mode: "effort",
		minLevel: levels[0]!,
		maxLevel: levels[levels.length - 1]!,
		levels,
		defaultLevel: levels.find(level => level === defaultReasoningEffort),
		supportsOff,
		...(defaultReasoningEffort === "none" && supportsOff ? { defaultOff: true } : {}),
	};
}

function veniceModelReference(
	entry: OpenAICompatibleModelRecord,
	defaults: Model<"openai-completions">,
	bundled: Model<"openai-completions"> | undefined,
): Model<"openai-completions"> | undefined {
	const thinking = veniceThinking(entry.model_spec);
	const limit = getNestedModelValue(entry, ["model_spec", "maxCompletionTokens"]);
	const hasLimit = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0;
	if (!thinking && !hasLimit) return bundled;
	const model = bundled ?? defaults;
	return {
		...model,
		...(hasLimit && { maxTokens: limit, maxTokensSource: "discovered" as const }),
		...(thinking && {
			reasoning: true,
			thinking,
			compat: {
				...model.compat,
				supportsReasoningEffort: true,
				// Advertised wire values take precedence over family defaults (e.g. DeepSeek low -> high).
				reasoningEffortMap: Object.fromEntries((thinking.levels ?? []).map(level => [level, level])),
			},
		}),
	};
}

export function veniceModelManagerOptions(
	config?: VeniceModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.venice.ai/api/v1";
	const references = createBundledReferenceMap<"openai-completions">("venice");
	return {
		providerId: "venice",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "venice",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = veniceModelReference(entry, defaults, references.get(defaults.id));
					const model = mapWithBundledReference(entry, defaults, reference);
					const spec = entry.model_spec;
					const capabilities = isRecord(spec) ? spec.capabilities : undefined;
					const supportsVision = isRecord(capabilities) && capabilities.supportsVision === true;
					return {
						...model,
						input: supportsVision ? ["text", "image"] : model.input,
						compat: { ...model.compat, supportsUsageInStreaming: false },
					};
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 15. Together
// ---------------------------------------------------------------------------

export interface TogetherModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function togetherModelManagerOptions(
	config?: TogetherModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("together", "https://api.together.xyz/v1", config);
}

// ---------------------------------------------------------------------------
// 16. Moonshot
// ---------------------------------------------------------------------------

export interface MoonshotModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function moonshotModelManagerOptions(
	config?: MoonshotModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://api.moonshot.ai/v1";
	const references = createBundledReferenceMap<"openai-completions">("moonshot");
	return {
		providerId: "moonshot",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "moonshot",
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const reference = references.get(defaults.id);
						const model = mapWithBundledReference(entry, defaults, reference);
						const id = model.id.toLowerCase();
						const isThinking = id.includes("thinking");
						const isVision = id.includes("vision") || id.includes("vl") || id.includes("k2.5");
						return {
							...model,
							reasoning: isThinking || model.reasoning,
							input: isVision ? ["text", "image"] : model.input,
						};
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 17. Qwen Portal
// ---------------------------------------------------------------------------

export interface QwenPortalModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function qwenPortalModelManagerOptions(
	config?: QwenPortalModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("qwen-portal", "https://portal.qwen.ai/v1", config);
}

// ---------------------------------------------------------------------------
// 18. Qianfan
// ---------------------------------------------------------------------------

export interface QianfanModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function qianfanModelManagerOptions(
	config?: QianfanModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	return createSimpleOpenAICompletionsOptions("qianfan", "https://qianfan.baidubce.com/v2", config);
}

// ---------------------------------------------------------------------------
// 19. Cloudflare AI Gateway
// ---------------------------------------------------------------------------

export interface CloudflareAiGatewayModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function cloudflareAiGatewayModelManagerOptions(
	config?: CloudflareAiGatewayModelManagerConfig,
): ModelManagerOptions<"anthropic-messages"> {
	return createSimpleAnthropicProviderOptions(
		"cloudflare-ai-gateway",
		"https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic",
		config,
	);
}

// ---------------------------------------------------------------------------
// 20. Xiaomi
// ---------------------------------------------------------------------------
/** Region codes for Xiaomi Token Plan clusters exposed as separate login providers. */
export type XiaomiTokenPlanRegion = "sgp" | "ams" | "cn";

/** Configures Xiaomi standard or regional Token Plan OpenAI-compatible model discovery. */
export interface XiaomiModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
	fetch?: FetchImpl;
	providerId?: Provider;
	tokenPlanRegion?: XiaomiTokenPlanRegion;
}
const XIAOMI_TOKEN_PLAN_BASE_URLS: Record<XiaomiTokenPlanRegion, string> = {
	sgp: "https://token-plan-sgp.xiaomimimo.com/v1",
	ams: "https://token-plan-ams.xiaomimimo.com/v1",
	cn: "https://token-plan-cn.xiaomimimo.com/v1",
};

const XIAOMI_TOKEN_PLAN_FALLBACK_BASE_URLS = [
	XIAOMI_TOKEN_PLAN_BASE_URLS.sgp,
	XIAOMI_TOKEN_PLAN_BASE_URLS.ams,
	XIAOMI_TOKEN_PLAN_BASE_URLS.cn,
];

function inferXiaomiTokenPlanRegion(providerId: Provider): XiaomiTokenPlanRegion | undefined {
	if (providerId === "xiaomi-token-plan-sgp") return "sgp";
	if (providerId === "xiaomi-token-plan-ams") return "ams";
	if (providerId === "xiaomi-token-plan-cn") return "cn";
	return undefined;
}

/** Builds a Xiaomi model manager, preserving Token Plan region provider ids during discovery. */
export function xiaomiModelManagerOptions(
	config?: XiaomiModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const providerId = config?.providerId ?? "xiaomi";
	const tokenPlanRegion = config?.tokenPlanRegion ?? inferXiaomiTokenPlanRegion(providerId);
	const tokenPlanBaseUrls = tokenPlanRegion
		? [XIAOMI_TOKEN_PLAN_BASE_URLS[tokenPlanRegion]]
		: XIAOMI_TOKEN_PLAN_FALLBACK_BASE_URLS;
	const XIAOMI_STANDARD_BASE_URL = "https://api.xiaomimimo.com/v1";
	const isTokenPlanProvider = tokenPlanRegion !== undefined || providerId.startsWith("xiaomi-token-plan-");
	const isTokenPlanKey = isTokenPlanProvider || apiKey?.startsWith("tp-");
	// Token-plan keys always use a TP cluster; config?.baseUrl (from catalog)
	// would incorrectly pin to the standard endpoint (api.xiaomimimo.com).
	const baseUrl = isTokenPlanKey ? tokenPlanBaseUrls[0] : (config?.baseUrl ?? XIAOMI_STANDARD_BASE_URL);
	const references = createBundledReferenceMap<"openai-completions">("xiaomi");
	const throwOnAuthStatus = (response: Response): Error | undefined => {
		if (response.status === 401 || response.status === 403) {
			return new Error(`Authentication failed (${response.status}) for ${response.url}`);
		}
		return undefined;
	};
	const fetchModels = (url: string) =>
		fetchOpenAICompatibleModels({
			api: "openai-completions",
			provider: providerId,
			baseUrl: url,
			apiKey,
			filterModel: (_entry, model) => !model.id.includes("-tts"),
			mapModel: (entry, defaults) => {
				const reference = references.get(defaults.id);
				const model = mapWithBundledReference(entry, defaults, reference);
				return {
					...model,
					api: "openai-completions",
					provider: providerId,
					baseUrl: defaults.baseUrl,
					name: toModelName(entry.display_name, model.name),
				};
			},
			fetch: config?.fetch,
			throwOnStatus: throwOnAuthStatus,
		});
	return {
		providerId,
		...(apiKey && {
			fetchDynamicModels: async () => {
				if (!isTokenPlanKey) {
					return fetchModels(baseUrl);
				}
				for (const url of tokenPlanBaseUrls) {
					try {
						const result = await fetchModels(url);
						if (result) return result;
					} catch (error) {
						// Auth errors (401/403) should fail fast, not retry other regions
						const message = error instanceof Error ? error.message : String(error);
						if (message.includes("Authentication failed")) throw error;
						// Network/timeout errors: try next URL
					}
				}
				return null;
			},
		}),
	};
}

// ---------------------------------------------------------------------------
// 21. LiteLLM
// ---------------------------------------------------------------------------

export interface LiteLLMModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function litellmModelManagerOptions(
	config?: LiteLLMModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "http://localhost:4000/v1";
	const references = createBundledReferenceMap<"openai-completions">("litellm");
	return {
		providerId: "litellm",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "litellm",
				baseUrl,
				apiKey,
				mapModel: (entry, defaults) => {
					const reference = references.get(defaults.id);
					return mapWithBundledReference(entry, defaults, reference);
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 22. vLLM
// ---------------------------------------------------------------------------

export interface VllmModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/**
 * Rapid-MLX-native `/v1/models` fields. The bare OpenAI shape is shared with
 * vLLM and SGLang, which can also serve loopback port 8000, so the response
 * alone cannot name the implementation. Rapid-MLX publishes these runtime-fact
 * fields (and, because its model card does not drop nulls, `reasoning_parser`
 * is present even when it is null); vLLM and SGLang never do. Presence,
 * including a null value, is the identity signal, and it is checked in both
 * directions: Rapid-MLX refuses a vLLM-shaped catalog, and the vLLM/SGLang
 * implicit probes refuse a Rapid-MLX-shaped one, so one endpoint cannot be
 * published under both providers.
 */
const RAPID_MLX_NATIVE_MODEL_FIELDS = [
	"context_window",
	"reasoning_parser",
	"tool_call_parser",
	"recommended_sampling",
	"is_hybrid",
	"is_moe",
] as const;

export function isRapidMlxCatalogRecord(entry: Record<string, unknown>): boolean {
	return RAPID_MLX_NATIVE_MODEL_FIELDS.some(field => Object.hasOwn(entry, field));
}

const VLLM_BASE_URL = "http://127.0.0.1:8000/v1";
const SGLANG_BASE_URL = "http://127.0.0.1:30000/v1";

export function localInferenceDefaultBaseUrl(provider: string): string | undefined {
	if (provider === "vllm") return VLLM_BASE_URL;
	if (provider === "sglang") return SGLANG_BASE_URL;
	return undefined;
}

export function vllmModelManagerOptions(config?: VllmModelManagerConfig): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? VLLM_BASE_URL;
	// The same classifier as the direct transport, so *.localhost and `localhost.` count too.
	const isLoopback = isDirectLoopbackEndpointUrl(baseUrl);
	const references = createBundledReferenceMap<"openai-completions">("vllm" as Parameters<typeof getBundledModels>[0]);
	return {
		providerId: "vllm",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "vllm",
				baseUrl,
				apiKey,
				// A Rapid-MLX server answers the same shape on the same loopback
				// ports. Publishing its rows here would label one endpoint as both
				// providers; an operator-named vllm entry bypasses this implicit
				// descriptor, exactly like the Rapid-MLX operator-selected policy.
				filterModel: entry => !(isLoopback && isRapidMlxCatalogRecord(entry)),
				fetch: (input, init) =>
					fetchDiscovery(input, {
						...init,
						redirect: "error",
						signal:
							isLoopback && init?.signal
								? AbortSignal.any([init.signal, AbortSignal.timeout(500)])
								: init?.signal,
					}),
				mapModel: (entry, defaults) => {
					const model = mapWithBundledReference(entry, defaults, references.get(defaults.id));
					const contextWindow = toNumber(entry.max_model_len);
					return {
						...model,
						contextWindow:
							contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0
								? contextWindow
								: model.contextWindow,
					};
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 22.5. SGLang
// ---------------------------------------------------------------------------

export interface SglangModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function sglangModelManagerOptions(
	config?: SglangModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? SGLANG_BASE_URL;
	// The same classifier as the direct transport, so *.localhost and `localhost.` count too.
	const isLoopback = isDirectLoopbackEndpointUrl(baseUrl);
	const references = createBundledReferenceMap<"openai-completions">(
		"sglang" as Parameters<typeof getBundledModels>[0],
	);
	return {
		providerId: "sglang",
		fetchDynamicModels: () =>
			fetchOpenAICompatibleModels({
				api: "openai-completions",
				provider: "sglang",
				baseUrl,
				apiKey,
				// See vLLM: the reciprocal of the Rapid-MLX identity guard.
				filterModel: entry => !(isLoopback && isRapidMlxCatalogRecord(entry)),
				fetch: (input, init) =>
					fetchDiscovery(input, {
						...init,
						redirect: "error",
						signal:
							isLoopback && init?.signal
								? AbortSignal.any([init.signal, AbortSignal.timeout(500)])
								: init?.signal,
					}),
				mapModel: (entry, defaults) => {
					const model = mapWithBundledReference(entry, defaults, references.get(defaults.id));
					const contextWindow = toNumber(entry.max_model_len);
					return {
						...model,
						contextWindow:
							contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0
								? contextWindow
								: model.contextWindow,
					};
				},
			}),
	};
}

// ---------------------------------------------------------------------------
// 23. NanoGPT
// ---------------------------------------------------------------------------

export interface NanoGptModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function nanoGptModelManagerOptions(
	config?: NanoGptModelManagerConfig,
): ModelManagerOptions<"openai-completions"> {
	const apiKey = config?.apiKey;
	const baseUrl = config?.baseUrl ?? "https://nano-gpt.com/api/v1";
	const resolveReference = createReferenceResolver(
		createBundledReferenceMap<"openai-completions">("nanogpt" as Parameters<typeof getBundledModels>[0]),
	);
	return {
		providerId: "nanogpt",
		...(apiKey && {
			fetchDynamicModels: async () => {
				// Track base IDs that have :thinking variants so we can mark them reasoning-capable.
				const thinkingBaseIds = new Set<string>();
				const models = await fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "nanogpt",
					baseUrl,
					apiKey,
					mapModel: (entry, defaults) => {
						const reference = resolveReference(defaults.id);
						const mapped = mapWithBundledReference(entry, defaults, reference);
						return { ...mapped, api: "openai-completions", provider: "nanogpt" };
					},
					filterModel: (_entry, model) => {
						const match = NANO_GPT_THINKING_SUFFIX_RE.exec(model.id);
						if (match) {
							thinkingBaseIds.add(model.id.slice(0, match.index));
							return false;
						}
						return isLikelyNanoGptTextModelId(model.id);
					},
				});
				if (!models) return null;
				// Mark base models as reasoning-capable when a :thinking variant existed.
				for (const model of models) {
					if (!model.reasoning && thinkingBaseIds.has(model.id)) {
						(model as { reasoning: boolean }).reasoning = true;
					}
				}
				return models;
			},
		}),
	};
}

// ---------------------------------------------------------------------------
// 24. GitHub Copilot
// ---------------------------------------------------------------------------

export interface GithubCopilotModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

/** Reviewed Copilot `/models` capabilities for the bundled rows with live evidence. */
export const GITHUB_COPILOT_REVIEWED_REASONING_MODELS = {
	"claude-fable-5.1": {
		supported_endpoints: ["/v1/messages", "/chat/completions"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	"gpt-6-astra": {
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	"gpt-6-luna": {
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] } },
	},
	"gpt-6-sol": {
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] } },
	},
	"gpt-6.1-sol": {
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	"gpt-6.1-terra": {
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	"grok-4.7": {
		supported_endpoints: ["/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] } },
	},
} as const;

interface CopilotAdvertisedCapability {
	api: Api;
	advertisedEndpoints: boolean;
	reasoningSupported: boolean;
	efforts: Effort[];
	supportsOff: boolean;
}

const COPILOT_EFFORT_VALUES: ReadonlyMap<string, Effort> = new Map([
	["minimal", Effort.Minimal],
	["low", Effort.Low],
	["medium", Effort.Medium],
	["high", Effort.High],
	["xhigh", Effort.XHigh],
	["max", Effort.Max],
	["persistent", Effort.Persistent],
]);

const COPILOT_ANTHROPIC_COMPAT_KEYS = new Set([
	"toolChoiceSupport",
	"disableStrictTools",
	"disableAdaptiveThinking",
	"supportsEagerToolInputStreaming",
	"supportsToolChoice",
	"supportsForcedToolChoice",
	"supportsLongCacheRetention",
	"promptCacheMode",
]);

function inferCopilotApi(modelId: string): Api {
	if (/^claude-(haiku|sonnet|opus)-(?:4|5)([.-]|$)/.test(modelId)) {
		return "anthropic-messages";
	}
	if (modelId.startsWith("gpt-5") || modelId.startsWith("oswe")) {
		return "openai-responses";
	}
	return "openai-completions";
}

function readCopilotSupportedEndpoints(entry: OpenAICompatibleModelRecord): string[] | undefined {
	if (!Array.isArray(entry.supported_endpoints)) return undefined;
	const endpoints = entry.supported_endpoints
		.filter((value): value is string => typeof value === "string")
		.map(value => value.trim().toLowerCase())
		.filter(Boolean);
	return endpoints.length > 0 ? endpoints : undefined;
}

function copilotApiFromEndpoints(endpoints: readonly string[]): Api | undefined {
	if (endpoints.some(endpoint => endpoint === "/responses" || endpoint.endsWith("/responses"))) {
		return "openai-responses";
	}
	if (endpoints.some(endpoint => endpoint === "/v1/messages" || endpoint.endsWith("/messages"))) {
		return "anthropic-messages";
	}
	if (endpoints.some(endpoint => endpoint === "/chat/completions" || endpoint.endsWith("/chat/completions"))) {
		return "openai-completions";
	}
	return undefined;
}

function readCopilotReasoningCapability(entry: OpenAICompatibleModelRecord):
	| {
			efforts: Effort[];
			supportsOff: boolean;
	  }
	| undefined {
	const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
	const supports = capabilities && isRecord(capabilities.supports) ? capabilities.supports : undefined;
	if (!supports) return undefined;
	const hasSnake = Object.hasOwn(supports, "reasoning_effort");
	const hasCamel = Object.hasOwn(supports, "reasoningEffort");
	if (!hasSnake && !hasCamel) return undefined;
	const raw = hasSnake ? supports.reasoning_effort : supports.reasoningEffort;
	if (!Array.isArray(raw)) {
		// Boolean or malformed capabilities advertise no usable level; fail closed.
		return { efforts: [], supportsOff: false };
	}
	const advertised = new Set<Effort>();
	let supportsOff = false;
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const value = item.trim().toLowerCase();
		if (!value) continue;
		if (value === "none" || value === "off") {
			supportsOff = true;
			continue;
		}
		const effort = COPILOT_EFFORT_VALUES.get(value);
		if (effort) advertised.add(effort);
	}
	return {
		efforts: THINKING_EFFORTS.filter(effort => advertised.has(effort)),
		supportsOff,
	};
}

function resolveCopilotEntryCapability(
	modelId: string,
	entry: OpenAICompatibleModelRecord,
): CopilotAdvertisedCapability {
	const endpoints = readCopilotSupportedEndpoints(entry);
	const advertisedApi = endpoints ? copilotApiFromEndpoints(endpoints) : undefined;
	const api = advertisedApi ?? inferCopilotApi(modelId);
	const reasoning = readCopilotReasoningCapability(entry);
	const efforts = reasoning?.efforts ?? [];
	const reasoningSupported = efforts.some(effort => effort !== Effort.Persistent);
	return {
		api,
		advertisedEndpoints: advertisedApi !== undefined,
		reasoningSupported,
		efforts,
		supportsOff: reasoning !== undefined && reasoningSupported && reasoning.supportsOff,
	};
}

function copilotThinkingMode(api: Api, modelId: string): ThinkingConfig["mode"] {
	if (api !== "anthropic-messages") return "effort";
	const family = getAnthropicModelFamily(modelId);
	if (!family) return "budget";
	const [major, minor] = family.version;
	if (major > 4 || (major === 4 && minor >= 6)) return "anthropic-adaptive";
	if (major === 4 && minor >= 5) return "anthropic-budget-effort";
	return "budget";
}

function buildCopilotThinking(
	api: Api,
	modelId: string,
	efforts: readonly Effort[],
	supportsOff: boolean,
): ThinkingConfig {
	const depths = efforts.filter(effort => effort !== Effort.Persistent);
	return {
		mode: copilotThinkingMode(api, modelId),
		minLevel: depths[0]!,
		maxLevel: depths[depths.length - 1]!,
		levels: [...efforts],
		supportsOff,
	};
}

function buildCopilotCompat(
	api: Api,
	existing: Model<Api>["compat"] | undefined,
	capability: CopilotAdvertisedCapability,
): Model<Api>["compat"] | undefined {
	if (api === "anthropic-messages") {
		if (!isRecord(existing)) return undefined;
		const filtered: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(existing)) {
			if (COPILOT_ANTHROPIC_COMPAT_KEYS.has(key)) filtered[key] = value;
		}
		return Object.keys(filtered).length > 0 ? (filtered as Model<Api>["compat"]) : undefined;
	}
	const base: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
	if (api === "openai-completions") {
		base.supportsStore = false;
		base.supportsDeveloperRole = false;
	}
	base.supportsReasoningEffort = capability.reasoningSupported;
	return base as Model<Api>["compat"];
}

function applyCopilotReasoning(model: Model<Api>, capability: CopilotAdvertisedCapability): void {
	// A live row without an effort list must not inherit bundled reasoning controls.
	model.reasoning = capability.reasoningSupported;
	if (model.reasoning) {
		model.thinking = buildCopilotThinking(model.api, model.id, capability.efforts, capability.supportsOff);
	} else {
		delete model.thinking;
	}
	const compat = buildCopilotCompat(model.api, model.compat, capability);
	if (compat) (model as { compat?: unknown }).compat = compat;
	else delete (model as { compat?: unknown }).compat;
}

/** Apply the reviewed Copilot capabilities to bundled catalog rows during generation. */
export function applyReviewedGithubCopilotCapabilities(models: Model[]): void {
	for (const model of models) {
		if (model.provider !== "github-copilot") continue;
		const spec = (GITHUB_COPILOT_REVIEWED_REASONING_MODELS as Record<string, unknown>)[model.id];
		if (!spec) continue;
		const capability = resolveCopilotEntryCapability(model.id, spec as OpenAICompatibleModelRecord);
		model.api = capability.api;
		applyCopilotReasoning(model, capability);
	}
}

function extractCopilotLimits(entry: OpenAICompatibleModelRecord): {
	maxPromptTokens?: number;
	maxContextWindowTokens?: number;
	maxOutputTokens?: number;
	maxNonStreamingOutputTokens?: number;
} {
	if (!isRecord(entry.capabilities)) {
		return {};
	}
	const limitsValue = entry.capabilities.limits;
	if (!isRecord(limitsValue)) {
		return {};
	}
	return {
		maxPromptTokens: toNumber(limitsValue.max_prompt_tokens),
		maxContextWindowTokens: toNumber(limitsValue.max_context_window_tokens),
		maxOutputTokens: toNumber(limitsValue.max_output_tokens),
		maxNonStreamingOutputTokens: toNumber(limitsValue.max_non_streaming_output_tokens),
	};
}

export function githubCopilotModelManagerOptions(config?: GithubCopilotModelManagerConfig): ModelManagerOptions<Api> {
	const rawApiKey = config?.apiKey;
	const configuredBaseUrl = config?.baseUrl ?? "https://api.githubcopilot.com";
	const parsedApiKey = rawApiKey ? parseGitHubCopilotApiKey(rawApiKey) : undefined;
	const apiKey = parsedApiKey?.accessToken;
	const baseUrl =
		parsedApiKey?.enterpriseUrl && configuredBaseUrl.includes("githubcopilot.com")
			? getGitHubCopilotBaseUrl(parsedApiKey.enterpriseUrl)
			: configuredBaseUrl;
	const providerRefs = createBundledReferenceMap<Api>("github-copilot");
	const resolveReference = createReferenceResolver(providerRefs);
	return {
		providerId: "github-copilot",
		...(apiKey && {
			fetchDynamicModels: () =>
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: "github-copilot",
					baseUrl,
					apiKey,
					headers: OPENCODE_HEADERS,
					filterModel: entry => {
						const type = isRecord(entry.capabilities) ? entry.capabilities.type : undefined;
						return type === undefined || type === "chat";
					},
					mapModel: (
						entry: OpenAICompatibleModelRecord,
						defaults: Model<Api>,
						_context: OpenAICompatibleModelMapperContext<Api>,
					): Model<Api> => {
						const reference = resolveReference(defaults.id);
						const copilotLimits = extractCopilotLimits(entry);
						// Copilot exposes token limits under capabilities.limits.*.
						// max_prompt_tokens is the prompt capacity (what GJC calls contextWindow).
						// max_context_window_tokens is the total window (prompt + output budget)
						// and must NOT be used for contextWindow — it inflates the limit and
						// breaks compaction thresholds, overflow detection, and promotion.
						// The OpenAI-compatible root-level `context_length` field mirrors the
						// total window (e.g. 400k for gpt-5.4), so Copilot's max_prompt_tokens
						// (the true prompt budget) must take precedence whenever it is present.
						const contextWindowFallback = toPositiveNumber(
							entry.context_length,
							reference?.contextWindow ?? defaults.contextWindow,
						);
						const contextWindow = toPositiveNumber(
							copilotLimits.maxPromptTokens,
							reference ? Math.min(contextWindowFallback, reference.contextWindow) : contextWindowFallback,
						);
						const maxTokens = toPositiveNumber(
							entry.max_completion_tokens,
							toPositiveNumber(
								copilotLimits.maxOutputTokens,
								toPositiveNumber(
									copilotLimits.maxNonStreamingOutputTokens,
									reference?.maxTokens ?? defaults.maxTokens,
								),
							),
						);
						const name =
							typeof entry.name === "string" && entry.name.trim().length > 0
								? entry.name
								: (reference?.name ?? defaults.name);
						const capability = resolveCopilotEntryCapability(defaults.id, entry);
						const api = capability.advertisedEndpoints
							? capability.api
							: (providerRefs.get(defaults.id)?.api ?? capability.api);
						const model: Model<Api> = reference
							? {
									...reference,
									api,
									provider: "github-copilot",
									baseUrl,
									name,
									contextWindow,
									maxTokens,
									headers: { ...OPENCODE_HEADERS, ...(providerRefs.get(defaults.id)?.headers ?? {}) },
								}
							: {
									...defaults,
									api,
									baseUrl,
									name,
									contextWindow,
									maxTokens,
									headers: { ...OPENCODE_HEADERS },
								};
						applyCopilotReasoning(model, capability);
						model.advertisedCapabilities = true;
						return model;
					},
				}),
		}),
	};
}

// ---------------------------------------------------------------------------
// 24. Anthropic
// ---------------------------------------------------------------------------

export interface AnthropicModelManagerConfig {
	apiKey?: string;
	baseUrl?: string;
}

export function anthropicModelManagerOptions(
	config?: AnthropicModelManagerConfig,
): ModelManagerOptions<"anthropic-messages"> {
	const apiKey = config?.apiKey;
	const baseUrl = normalizeAnthropicBaseUrl(config?.baseUrl, ANTHROPIC_BASE_URL);
	const discoveryBaseUrl = toAnthropicDiscoveryBaseUrl(baseUrl);
	return {
		providerId: "anthropic",
		modelsDev: {
			fetch: fetchModelsDevPayload,
			map: payload => mapAnthropicModelsDev(payload, baseUrl),
		},
		...(apiKey && {
			fetchDynamicModels: async () => {
				const modelsDevModels = await fetchModelsDevPayload()
					.then(payload => mapAnthropicModelsDev(payload, baseUrl))
					.catch(() => []);
				const references = buildAnthropicReferenceMap(modelsDevModels);
				const models = await fetchOpenAICompatibleModels({
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: discoveryBaseUrl,
					headers: buildAnthropicDiscoveryHeaders(apiKey),
					mapModel: (
						entry: OpenAICompatibleModelRecord,
						defaults: Model<"anthropic-messages">,
						_context: OpenAICompatibleModelMapperContext<"anthropic-messages">,
					): Model<"anthropic-messages"> => {
						const discoveredName = typeof entry.display_name === "string" ? entry.display_name : defaults.name;
						const reference =
							references.get(defaults.id) ?? findAnthropicFamilyReference(defaults.id, references);
						if (!reference) {
							return {
								...defaults,
								name: discoveredName,
								baseUrl,
							};
						}
						return {
							...reference,
							id: defaults.id,
							name: discoveredName,
							api: "anthropic-messages",
							provider: "anthropic",
							baseUrl,
						};
					},
				});
				if (models === null) return null;
				return models;
			},
		}),
	};
}

// ---------------------------------------------------------------------------
// Models.dev provider descriptors for generate-models.ts
// ---------------------------------------------------------------------------

export const UNK_CONTEXT_WINDOW = 222_222;
export const UNK_MAX_TOKENS = 8_888;

/** Describes how to map models.dev API data for a single provider. */
export interface ModelsDevProviderDescriptor {
	/** Key in the models.dev API response JSON (e.g., "anthropic", "amazon-bedrock") */
	modelsDevKey: string;
	/** Provider ID in our system */
	providerId: string;
	/** Default API type for this provider's models */
	api: Api;
	/** Default base URL */
	baseUrl: string;
	/** Default context window fallback (default: UNKNNOWN_CONTEXT_WINDOW) */
	defaultContextWindow?: number;
	/** Default max tokens fallback (default: UNKNNOWN_MAX_TOKENS) */
	defaultMaxTokens?: number;
	/** Optional compat overrides applied to every model from this provider */
	compat?: Model<Api>["compat"];
	/** Optional static headers applied to every model */
	headers?: Record<string, string>;
	/**
	 * Optional filter: return false to skip a model.
	 * Called with (modelId, rawModel). Default: skip if tool_call !== true.
	 */
	filterModel?: (modelId: string, model: ModelsDevModel) => boolean;
	/**
	 * Optional transform: modify the mapped model before it's added.
	 * Can return null to skip the model, or an array to emit multiple models.
	 */
	transformModel?: (model: Model<Api>, modelId: string, raw: ModelsDevModel) => Model<Api> | Model<Api>[] | null;
	/** Optional static rows appended after mapped models. Used only for official provider catalogs missing from models.dev. */
	appendModels?: readonly Model<Api>[];
	/**
	 * Optional: override the API type per-model.
	 * Called with (modelId, raw). Return the API type to use.
	 * If not provided, uses the `api` field.
	 */
	resolveApi?: (modelId: string, raw: ModelsDevModel) => { api: Api; baseUrl: string } | null;
}

/** Generic mapper that converts models.dev data using provider descriptors. */
export function mapModelsDevToModels(
	data: Record<string, unknown>,
	descriptors: readonly ModelsDevProviderDescriptor[],
): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const desc of descriptors) {
		const providerData = (data as Record<string, Record<string, unknown>>)[desc.modelsDevKey];
		if (isRecord(providerData) && isRecord(providerData.models)) {
			for (const [modelId, rawModel] of Object.entries(providerData.models)) {
				if (!isRecord(rawModel)) continue;
				const m = rawModel as ModelsDevModel;

				// Default filter: tool_call must be true
				if (desc.filterModel) {
					if (!desc.filterModel(modelId, m)) continue;
				} else {
					if (m.tool_call !== true) continue;
				}

				// Resolve API and baseUrl (may be per-model for providers like OpenCode)
				const resolved = desc.resolveApi?.(modelId, m) ?? { api: desc.api, baseUrl: desc.baseUrl };
				if (!resolved) continue;

				const mapped: Model<Api> = {
					id: modelId,
					name: toModelName(m.name, modelId),
					api: resolved.api,
					provider: desc.providerId as Model<Api>["provider"],
					baseUrl: resolved.baseUrl,
					reasoning: m.reasoning === true,
					input: toInputCapabilities(m.modalities?.input),
					cost: {
						input: toNumber(m.cost?.input) ?? 0,
						output: toNumber(m.cost?.output) ?? 0,
						cacheRead: toNumber(m.cost?.cache_read) ?? 0,
						cacheWrite: toNumber(m.cost?.cache_write) ?? 0,
					},
					contextWindow: toPositiveNumber(m.limit?.context, desc.defaultContextWindow ?? UNK_CONTEXT_WINDOW),
					maxTokens: toPositiveNumber(m.limit?.output, desc.defaultMaxTokens ?? UNK_MAX_TOKENS),
					...(desc.compat && { compat: desc.compat }),
					...(desc.headers && { headers: { ...desc.headers } }),
				};

				// Apply per-model transform
				if (desc.transformModel) {
					const result = desc.transformModel(mapped, modelId, m);
					if (result === null) continue;
					if (Array.isArray(result)) {
						models.push(...result);
					} else {
						models.push(result);
					}
				} else {
					models.push(mapped);
				}
			}
		}
		if (desc.appendModels) {
			models.push(...desc.appendModels);
		}
	}
	return models;
}

// Bedrock cross-region prefix helpers
const BEDROCK_GLOBAL_PREFIXES = [
	"anthropic.claude-haiku-4-5",
	"anthropic.claude-sonnet-4",
	"anthropic.claude-opus-4-5",
	"amazon.nova-2-lite",
	"cohere.embed-v4",
	"twelvelabs.pegasus-1-2",
];

const BEDROCK_US_PREFIXES = [
	"amazon.nova-lite",
	"amazon.nova-micro",
	"amazon.nova-premier",
	"amazon.nova-pro",
	"anthropic.claude-3-7-sonnet",
	"anthropic.claude-opus-4-1",
	"anthropic.claude-opus-4-20250514",
	"deepseek.r1",
	"meta.llama3-2",
	"meta.llama3-3",
	"meta.llama4",
];

function bedrockCrossRegionId(id: string): string {
	if (BEDROCK_GLOBAL_PREFIXES.some(p => id.startsWith(p))) return `global.${id}`;
	if (BEDROCK_US_PREFIXES.some(p => id.startsWith(p))) return `us.${id}`;
	return id;
}

// Anthropic Bedrock models whose AWS model card lists no EU Geo inference profile
// (only `us.` Geo and `global.`); synthesizing `eu.` ids for them yields unsupported ids.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-fable-5-2.html
const BEDROCK_NO_EU_PROFILE_MODEL_IDS = new Set(["anthropic.claude-fable-5-1", "anthropic.claude-fable-5-2"]);

// Bedrock Anthropic models AWS documents only as us./global. inference profiles: emit those
// two profile ids and no bare id, since the request path sends a bare id unchanged.
const BEDROCK_PROFILE_ONLY_MODEL_IDS = new Set(["anthropic.claude-fable-5-2"]);

export function hasBedrockEuInferenceProfile(modelId: string): boolean {
	return modelId.startsWith("anthropic.claude-") && !BEDROCK_NO_EU_PROFILE_MODEL_IDS.has(modelId);
}

function isBedrockProfileOnlyModel(modelId: string): boolean {
	return BEDROCK_PROFILE_ONLY_MODEL_IDS.has(modelId);
}

interface ApiResolutionRule {
	matches: (modelId: string, raw: ModelsDevModel) => boolean;
	resolved: { api: Api; baseUrl: string };
}

function resolveApiByRules(
	modelId: string,
	raw: ModelsDevModel,
	rules: readonly ApiResolutionRule[],
	fallback: { api: Api; baseUrl: string },
): { api: Api; baseUrl: string } {
	for (const rule of rules) {
		if (rule.matches(modelId, raw)) return rule.resolved;
	}
	return fallback;
}

function createOpenCodeApiResolution(
	basePath: string,
	idOverrides: Readonly<Record<string, Api>> = {},
): {
	defaultResolution: { api: Api; baseUrl: string };
	rules: ApiResolutionRule[];
} {
	const completionsBaseUrl = `${basePath}/v1`;
	// Per-API base URLs on the OpenCode-style endpoint:
	// - openai-completions / openai-responses / google-generative-ai → /v1
	// - anthropic-messages → bare basePath (the Anthropic client appends /v1/messages)
	const baseUrlForApi = (api: Api): string => (api === "anthropic-messages" ? basePath : completionsBaseUrl);
	const overrideRules: ApiResolutionRule[] = Object.entries(idOverrides).map(([id, api]) => ({
		matches: modelId => modelId === id,
		resolved: { api, baseUrl: baseUrlForApi(api) },
	}));
	return {
		defaultResolution: { api: "openai-completions", baseUrl: completionsBaseUrl },
		rules: [
			// Per-id overrides take precedence over npm-based heuristics so we can
			// correct upstream metadata mismatches (see OPENCODE_GO_API_RESOLUTION).
			...overrideRules,
			{
				matches: (_modelId, raw) => raw.provider?.npm === "@ai-sdk/openai",
				resolved: { api: "openai-responses", baseUrl: completionsBaseUrl },
			},
			{
				matches: (_modelId, raw) => raw.provider?.npm === "@ai-sdk/anthropic",
				resolved: { api: "anthropic-messages", baseUrl: basePath },
			},
			{
				matches: (_modelId, raw) => raw.provider?.npm === "@ai-sdk/google",
				resolved: { api: "google-generative-ai", baseUrl: completionsBaseUrl },
			},
		],
	};
}

const OPENCODE_GO_BASE_PATH = "https://opencode.ai/zen/go";
const OPENCODE_ZEN_API_RESOLUTION = createOpenCodeApiResolution("https://opencode.ai/zen", {
	"union-alpha": "anthropic-messages",
});
const OPENCODE_GO_CHAT_COMPLETIONS_MODEL_IDS = [
	"deepseek-v4-flash",
	"deepseek-v4-flash-vision-exp",
	"deepseek-v4-pro",
	"glm-5.1",
	"glm-5.2",
	"glm-5.3-flash",
	"kimi-k2.6",
	"kimi-k2.7-code",
	"hy4-preview",
	"longcat-2.0",
	"mimo-v2.5",
	"mimo-v2.5-pro",
] as const;
const OPENCODE_GO_MESSAGES_MODEL_IDS = [
	"minimax-m2.5",
	"minimax-m2.7",
	"minimax-m3",
	"qwen3.6-plus",
	"qwen3.7-max",
	"qwen3.7-plus",
	"qwen3.8-flash",
	"union-alpha",
] as const;
const OPENCODE_GO_API_OVERRIDES: Readonly<Record<string, Api>> = {
	...Object.fromEntries(OPENCODE_GO_CHAT_COMPLETIONS_MODEL_IDS.map(id => [id, "openai-completions"])),
	...Object.fromEntries(OPENCODE_GO_MESSAGES_MODEL_IDS.map(id => [id, "anthropic-messages"])),
	"muse-spark-1.3-contributor": "openai-responses",
} as Record<string, Api>;
// OpenCode Go has a provider-specific endpoint table at
// https://opencode.ai/docs/go/#endpoints. Keep routing aligned with that table:
// GLM/Kimi/DeepSeek/MiMo rows use /v1/chat/completions, while MiniMax and
// current Qwen Plus/Max rows use /v1/messages via the Anthropic client.
const OPENCODE_GO_API_RESOLUTION = createOpenCodeApiResolution(OPENCODE_GO_BASE_PATH, OPENCODE_GO_API_OVERRIDES);

const COPILOT_BASE_URL = "https://api.githubcopilot.com";

const COPILOT_DEFAULT_RESOLUTION = {
	api: "openai-completions",
	baseUrl: COPILOT_BASE_URL,
} as const satisfies { api: Api; baseUrl: string };

const COPILOT_API_RESOLUTION_RULES: readonly ApiResolutionRule[] = [
	{
		matches: modelId => /^claude-(haiku|sonnet|opus)-(?:4|5)([.-]|$)/.test(modelId),
		resolved: { api: "anthropic-messages", baseUrl: COPILOT_BASE_URL },
	},
	{
		matches: modelId => modelId.startsWith("gpt-5") || modelId.startsWith("oswe"),
		resolved: { api: "openai-responses", baseUrl: COPILOT_BASE_URL },
	},
];

function simpleModelsDevDescriptor(
	modelsDevKey: string,
	providerId: string,
	api: Api,
	baseUrl: string,
	options: Omit<ModelsDevProviderDescriptor, "modelsDevKey" | "providerId" | "api" | "baseUrl"> = {},
): ModelsDevProviderDescriptor {
	return {
		modelsDevKey,
		providerId,
		api,
		baseUrl,
		...options,
	};
}

function openAiCompletionsDescriptor(
	modelsDevKey: string,
	providerId: string,
	baseUrl: string,
	options: Omit<ModelsDevProviderDescriptor, "modelsDevKey" | "providerId" | "api" | "baseUrl"> = {},
): ModelsDevProviderDescriptor {
	return simpleModelsDevDescriptor(modelsDevKey, providerId, "openai-completions", baseUrl, options);
}

function anthropicMessagesDescriptor(
	modelsDevKey: string,
	providerId: string,
	baseUrl: string,
	options: Omit<ModelsDevProviderDescriptor, "modelsDevKey" | "providerId" | "api" | "baseUrl"> = {},
): ModelsDevProviderDescriptor {
	return simpleModelsDevDescriptor(modelsDevKey, providerId, "anthropic-messages", baseUrl, options);
}

const MODELS_DEV_PROVIDER_DESCRIPTORS_BEDROCK: readonly ModelsDevProviderDescriptor[] = [
	// --- Amazon Bedrock ---
	{
		modelsDevKey: "amazon-bedrock",
		providerId: "amazon-bedrock",
		api: "bedrock-converse-stream",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		filterModel: (id, m) => {
			if (m.tool_call !== true) return false;
			if (id.startsWith("ai21.jamba")) return false;
			if (id.startsWith("amazon.titan-text-express") || id.startsWith("mistral.mistral-7b-instruct-v0"))
				return false;
			return true;
		},
		transformModel: (model, modelId, m) => {
			// Profile-only models: emit the us. and global. ids, never the uninvokable bare id.
			if (isBedrockProfileOnlyModel(modelId)) {
				const usModel: Model<Api> = {
					...model,
					id: `us.${modelId}`,
					name: toModelName(m.name, `us.${modelId}`),
				};
				const globalModel: Model<Api> = {
					...model,
					id: `global.${modelId}`,
					name: toModelName(m.name, `global.${modelId}`),
				};
				return [usModel, globalModel];
			}
			const crossRegionId = bedrockCrossRegionId(modelId);
			const bedrockModel: Model<Api> = {
				...model,
				id: crossRegionId,
				name: toModelName(m.name, crossRegionId),
			};
			// Also emit EU variants for Anthropic models that have an EU Geo inference profile
			if (hasBedrockEuInferenceProfile(modelId)) {
				return [
					bedrockModel,
					{
						...bedrockModel,
						id: `eu.${modelId}`,
						name: `${toModelName(m.name, modelId)} (EU)`,
					},
				];
			}
			return bedrockModel;
		},
	},
];

const MODELS_DEV_PROVIDER_DESCRIPTORS_CORE: readonly ModelsDevProviderDescriptor[] = [
	// --- Anthropic ---
	anthropicMessagesDescriptor("anthropic", "anthropic", "https://api.anthropic.com", {
		filterModel: (id, m) => {
			if (m.tool_call !== true) return false;
			if (
				id.startsWith("claude-3-5-haiku") ||
				id.startsWith("claude-3-7-sonnet") ||
				id === "claude-3-opus-20240229" ||
				id === "claude-3-sonnet-20240229"
			)
				return false;
			return true;
		},
	}),
	// --- Google ---
	simpleModelsDevDescriptor(
		"google",
		"google",
		"google-generative-ai",
		"https://generativelanguage.googleapis.com/v1beta",
	),
	// --- OpenAI ---
	simpleModelsDevDescriptor("openai", "openai", "openai-responses", ""),
	// --- Groq ---
	openAiCompletionsDescriptor("groq", "groq", "https://api.groq.com/openai/v1"),
	// --- Cerebras ---
	openAiCompletionsDescriptor("cerebras", "cerebras", "https://api.cerebras.ai/v1"),
	// --- Together ---
	openAiCompletionsDescriptor("together", "together", "https://api.together.xyz/v1"),
	// --- NVIDIA ---
	openAiCompletionsDescriptor("nvidia", "nvidia", "https://integrate.api.nvidia.com/v1", {
		defaultContextWindow: 131072,
	}),
	// --- xAI ---
	openAiCompletionsDescriptor("xai", "xai", "https://api.x.ai/v1"),
	// --- DeepSeek ---
	openAiCompletionsDescriptor("deepseek", "deepseek", "https://api.deepseek.com", {
		// Only ship the v4 family as built-ins; older deepseek-chat / deepseek-reasoner
		// ids are kept off the catalog until the issue thread asks for them.
		filterModel: (id, m) => m.tool_call === true && id.startsWith("deepseek-v4"),
		compat: {
			// DeepSeek V4 only accepts `high`/`max`; map lower GJC levels upward so
			// subagent "minimal" turns stay in documented thinking mode instead of
			// sending unsupported effort strings.
			supportsDeveloperRole: false,
			supportsReasoningEffort: true,
			reasoningEffortMap: { minimal: "high", low: "high", medium: "high", high: "high", xhigh: "max", max: "max" },
			maxTokensField: "max_tokens",
			// DeepSeek V4 thinking mode rejects the `tool_choice` control parameter.
			// Tool calls still work without it; the API defaults to auto when tools exist.
			supportsToolChoice: false,
			// DeepSeek V4's OpenAI format docs enable thinking with both the toggle and
			// reasoning_effort. Keep the toggle explicit for built-in models.
			extraBody: { thinking: { type: "enabled" } },
			// DeepSeek emits chain-of-thought via `reasoning_content` and requires it
			// to round-trip on assistant tool-call messages so the model can resume
			// from prior thinking (interleaved.field=reasoning_content on models.dev,
			// matches the kimi/openrouter handling already in detectCompat).
			reasoningContentField: "reasoning_content",
			requiresReasoningContentForToolCalls: true,
			requiresAssistantContentForToolCalls: true,
		},
	}),
	// --- DeepInfra ---
	openAiCompletionsDescriptor("deepinfra", "deepinfra", "https://api.deepinfra.com/v1/openai"),
];

const MODELS_DEV_PROVIDER_DESCRIPTORS_CODING_PLANS: readonly ModelsDevProviderDescriptor[] = [
	// --- zAI ---
	anthropicMessagesDescriptor("zai-coding-plan", "zai", "https://api.z.ai/api/anthropic"),
	// --- GLM ZCode (unofficial Z.AI OAuth) ---
	anthropicMessagesDescriptor(
		"glm-zcode-coding-plan",
		"glm-zcode",
		process.env.ZCODE_PLAN_ANTHROPIC_BASE_URL ?? "https://api.z.ai/api/anthropic",
	),
	// --- Xiaomi ---
	openAiCompletionsDescriptor("xiaomi", "xiaomi", "https://api.xiaomimimo.com/v1", {
		defaultContextWindow: 262144,
		defaultMaxTokens: 8192,
		compat: {
			supportsStore: false,
			thinkingFormat: "zai",
		},
	}),
	openAiCompletionsDescriptor("xiaomi", "xiaomi-token-plan-sgp", "https://token-plan-sgp.xiaomimimo.com/v1", {
		defaultContextWindow: 262144,
		defaultMaxTokens: 8192,
		compat: {
			supportsStore: false,
			thinkingFormat: "zai",
		},
	}),
	openAiCompletionsDescriptor("xiaomi", "xiaomi-token-plan-ams", "https://token-plan-ams.xiaomimimo.com/v1", {
		defaultContextWindow: 262144,
		defaultMaxTokens: 8192,
		compat: {
			supportsStore: false,
			thinkingFormat: "zai",
		},
	}),
	openAiCompletionsDescriptor("xiaomi", "xiaomi-token-plan-cn", "https://token-plan-cn.xiaomimimo.com/v1", {
		defaultContextWindow: 262144,
		defaultMaxTokens: 8192,
		compat: {
			supportsStore: false,
			thinkingFormat: "zai",
		},
	}),
	// --- MiniMax Coding Plan ---
	openAiCompletionsDescriptor("minimax-coding-plan", "minimax-code", "https://api.minimax.io/v1", {
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			reasoningContentField: "reasoning_content",
		},
	}),
	openAiCompletionsDescriptor("minimax-cn-coding-plan", "minimax-code-cn", "https://api.minimaxi.com/v1", {
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			reasoningContentField: "reasoning_content",
		},
	}),
	// --- Alibaba Token Plan ---
	openAiCompletionsDescriptor(
		"alibaba-token-plan",
		"alibaba-token-plan",
		"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
		{
			compat: {
				supportsDeveloperRole: false,
			},
		},
	),
];

const filterActiveToolCallModels = (_id: string, m: ModelsDevModel): boolean => {
	if (m.tool_call !== true) return false;
	if (m.status === "deprecated") return false;
	return true;
};

interface OpenCodeGoOfficialModelMetadata {
	name: string;
	contextWindow: number;
	maxTokens: number;
	input: ("text" | "image")[];
	reasoning: boolean;
	cost: Model["cost"];
}

const OPENCODE_GO_OFFICIAL_MODELS: Readonly<Record<string, OpenCodeGoOfficialModelMetadata>> = {
	"union-alpha": {
		name: "Union Alpha Free",
		contextWindow: 262_144,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	"deepseek-v4-flash": {
		name: "DeepSeek V4 Flash",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
	},
	"deepseek-v4-pro": {
		name: "DeepSeek V4 Pro",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		input: ["text"],
		reasoning: true,
		cost: { input: 1.74, output: 3.48, cacheRead: 0.0145, cacheWrite: 0 },
	},
	"glm-5": {
		name: "GLM-5",
		contextWindow: 204_800,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
	},
	"glm-5.1": {
		name: "GLM-5.1",
		contextWindow: 200_000,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	},
	"glm-5.2": {
		name: "GLM-5.2",
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	},
	"kimi-k2.5": {
		name: "Kimi K2.5",
		contextWindow: 262_144,
		maxTokens: 262_144,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.3, output: 1.9, cacheRead: 0, cacheWrite: 0 },
	},
	"kimi-k2.6": {
		name: "Kimi K2.6",
		contextWindow: 262_144,
		maxTokens: 262_144,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.95, output: 4, cacheRead: 0.2, cacheWrite: 0 },
	},
	"kimi-k2.7-code": {
		name: "Kimi K2.7 Code",
		contextWindow: 262_144,
		maxTokens: 262_144,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 },
	},
	"kimi-k3": {
		name: "Kimi K3 (2x usage)",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
	},
	"minimax-m2.5": {
		name: "MiniMax M2.5",
		contextWindow: 204_800,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
	},
	"minimax-m2.7": {
		name: "MiniMax M2.7",
		contextWindow: 204_800,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
	},
	"minimax-m3": {
		name: "MiniMax M3",
		contextWindow: 512_000,
		maxTokens: 128_000,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
	},
	"qwen3.5-plus": {
		name: "Qwen3.5 Plus",
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.4, output: 2.4, cacheRead: 0, cacheWrite: 0 },
	},
	"qwen3.6-plus": {
		name: "Qwen3.6 Plus",
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2.5 },
	},
	"qwen3.7-max": {
		name: "Qwen3.7 Max",
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		input: ["text"],
		reasoning: true,
		cost: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 },
	},
	"qwen3.7-plus": {
		name: "Qwen3.7 Plus",
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 1.2, output: 4.8, cacheRead: 0.12, cacheWrite: 1.5 },
	},
	"mimo-v2-omni": {
		name: "MiMo-V2-Omni",
		contextWindow: 262_144,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.4, output: 2, cacheRead: 0.08, cacheWrite: 0 },
	},
	"mimo-v2-pro": {
		name: "MiMo-V2-Pro",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 1, output: 3, cacheRead: 0.2, cacheWrite: 0 },
	},
	"mimo-v2.5": {
		name: "MiMo-V2.5",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
	},
	"mimo-v2.5-pro": {
		name: "MiMo-V2.5-Pro",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 1.74, output: 3.48, cacheRead: 0.0145, cacheWrite: 0 },
	},
	"hy3-preview": {
		name: "Hy3 preview",
		contextWindow: 256_000,
		maxTokens: 64_000,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.066, output: 0.26, cacheRead: 0.029, cacheWrite: 0 },
	},
	"deepseek-v4-flash-vision-exp": {
		name: "DeepSeek V4 Flash Vision Exp",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
	},
	"glm-5.3-flash": {
		name: "GLM-5.3-Flash (2x usage)",
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
	},
	"grok-4.6": {
		name: "Grok 4.6",
		contextWindow: 500_000,
		maxTokens: 500_000,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
	},
	"hy4-preview": {
		name: "Hy4 preview",
		contextWindow: 1_024_000,
		maxTokens: 64_000,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.834, output: 2.501, cacheRead: 0.042, cacheWrite: 0 },
	},
	"longcat-2.0": {
		name: "LongCat-2.0",
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		input: ["text"],
		reasoning: true,
		cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
	},
	"muse-spark-1.2-contributor": {
		name: "Muse Spark 1.2 Contributor",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	},
	// Provisional models.dev contract, not a published Meta 1.3 specification:
	// providers/opencode-go/models/muse-spark-1.3-contributor.toml
	// blob df9405a4823feeaa5705558807515bdd2d930da2 explicitly inherits 1.2 capabilities.
	// Its minimal..xhigh efforts match existing Responses inference. Advertise
	// only GJC's supported text/image inputs; pricing is from opencode.ai/docs/go.
	"muse-spark-1.3-contributor": {
		name: "Muse Spark 1.3 Contributor",
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
	},
	"qwen3.8-flash": {
		name: "Qwen3.8 Flash",
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
	},
};

function applyOpenCodeGoOfficialMetadata<TApi extends Api>(model: Model<TApi>): Model<TApi> {
	const metadata = OPENCODE_GO_OFFICIAL_MODELS[model.id];
	if (!metadata) return model;
	return {
		...model,
		name: metadata.name,
		reasoning: metadata.reasoning,
		input: [...metadata.input],
		cost: { ...metadata.cost },
		contextWindow: metadata.contextWindow,
		maxTokens: metadata.maxTokens,
	};
}

function createOpenCodeGoOfficialModels(): Model<Api>[] {
	return Object.entries(OPENCODE_GO_OFFICIAL_MODELS).map(([id, metadata]) => {
		const resolved = resolveApiByRules(
			id,
			{},
			OPENCODE_GO_API_RESOLUTION.rules,
			OPENCODE_GO_API_RESOLUTION.defaultResolution,
		);
		return {
			id,
			name: metadata.name,
			api: resolved.api,
			provider: "opencode-go",
			baseUrl: resolved.baseUrl,
			reasoning: metadata.reasoning,
			input: [...metadata.input],
			cost: { ...metadata.cost },
			contextWindow: metadata.contextWindow,
			maxTokens: metadata.maxTokens,
		};
	});
}

const MODELS_DEV_PROVIDER_DESCRIPTORS_SPECIALIZED: readonly ModelsDevProviderDescriptor[] = [
	// --- Cloudflare AI Gateway ---
	anthropicMessagesDescriptor(
		"cloudflare-ai-gateway",
		"cloudflare-ai-gateway",
		"https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic",
	),
	// --- Mistral ---
	openAiCompletionsDescriptor("mistral", "mistral", "https://api.mistral.ai/v1"),
	// --- OpenCode Zen ---
	openAiCompletionsDescriptor("opencode", "opencode-zen", "https://opencode.ai/zen/v1", {
		filterModel: filterActiveToolCallModels,
		resolveApi: (modelId, raw) =>
			resolveApiByRules(
				modelId,
				raw,
				OPENCODE_ZEN_API_RESOLUTION.rules,
				OPENCODE_ZEN_API_RESOLUTION.defaultResolution,
			),
	}),
	// --- OpenCode Go ---
	openAiCompletionsDescriptor("opencode-go", "opencode-go", "https://opencode.ai/zen/go/v1", {
		filterModel: filterActiveToolCallModels,
		resolveApi: (modelId, raw) =>
			resolveApiByRules(
				modelId,
				raw,
				OPENCODE_GO_API_RESOLUTION.rules,
				OPENCODE_GO_API_RESOLUTION.defaultResolution,
			),
		transformModel: model => applyOpenCodeGoOfficialMetadata(model),
		appendModels: createOpenCodeGoOfficialModels(),
	}),
	// --- GitHub Copilot ---
	openAiCompletionsDescriptor("github-copilot", "github-copilot", COPILOT_BASE_URL, {
		defaultContextWindow: 128000,
		defaultMaxTokens: 8192,
		headers: { ...OPENCODE_HEADERS },
		filterModel: filterActiveToolCallModels,
		resolveApi: (modelId, raw) =>
			resolveApiByRules(modelId, raw, COPILOT_API_RESOLUTION_RULES, COPILOT_DEFAULT_RESOLUTION),
		transformModel: model => {
			// compat only applies to openai-completions models
			if (model.api === "openai-completions") {
				return {
					...model,
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				};
			}
			return model;
		},
	}),
	// --- MiniMax (Anthropic) ---
	anthropicMessagesDescriptor("minimax", "minimax", "https://api.minimax.io/anthropic"),
	anthropicMessagesDescriptor("minimax-cn", "minimax-cn", "https://api.minimaxi.com/anthropic"),
	// --- Qwen Portal ---
	openAiCompletionsDescriptor("qwen-portal", "qwen-portal", "https://portal.qwen.ai/v1", {
		defaultContextWindow: 128000,
		defaultMaxTokens: 8192,
	}),

	// --- ZenMux ---
	openAiCompletionsDescriptor("zenmux", "zenmux", ZENMUX_OPENAI_BASE_URL, {
		filterModel: filterActiveToolCallModels,
		resolveApi: modelId => {
			if (modelId.startsWith("anthropic/")) {
				return { api: "anthropic-messages" as const, baseUrl: ZENMUX_ANTHROPIC_BASE_URL };
			}
			return { api: "openai-completions" as const, baseUrl: ZENMUX_OPENAI_BASE_URL };
		},
	}),
];
/** All provider descriptors for models.dev data mapping in generate-models.ts. */
export const MODELS_DEV_PROVIDER_DESCRIPTORS: readonly ModelsDevProviderDescriptor[] = [
	...MODELS_DEV_PROVIDER_DESCRIPTORS_BEDROCK,
	...MODELS_DEV_PROVIDER_DESCRIPTORS_CORE,
	...MODELS_DEV_PROVIDER_DESCRIPTORS_CODING_PLANS,
	...MODELS_DEV_PROVIDER_DESCRIPTORS_SPECIALIZED,
];
