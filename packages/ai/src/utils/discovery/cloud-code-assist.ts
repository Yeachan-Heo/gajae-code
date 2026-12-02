import { logger } from "@gajae-code/utils";
import * as z from "zod/v4";
import { isRetiredModelKey } from "../../model-retirements";
import { getAntigravityUserAgent, getGeminiCliUserAgent } from "../../providers/google-gemini-headers";
import type { Model } from "../../types";

/**
 * Returns the default Cloud Code Assist discovery User-Agent.
 * Can be overridden via PI_AI_ANTIGRAVITY_USER_AGENT environment variable.
 */
export function getDefaultCloudCodeAssistUserAgent(): string {
	return getAntigravityUserAgent();
}

/**
 * Alias for backwards compatibility with old naming conventions.
 */
export const getDefaultAntigravityUserAgent = getDefaultCloudCodeAssistUserAgent;

const DEFAULT_CLOUD_CODE_ASSIST_DISCOVERY_ENDPOINTS = [
	"https://daily-cloudcode-pa.googleapis.com",
	"https://daily-cloudcode-pa.sandbox.googleapis.com",
] as const;
const FETCH_AVAILABLE_MODELS_PATH = "/v1internal:fetchAvailableModels";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
const CLOUD_CODE_ASSIST_DISCOVERY_DENYLIST = new Set([
	"chat_20706",
	"chat_23310",
	"gemini-2.5-flash-thinking",
	"gemini-3-pro-low",
	"gemini-2.5-pro",
]);

/**
 * Raw model metadata returned by Cloud Code Assist's `fetchAvailableModels` endpoint.
 */
export interface CloudCodeAssistDiscoveryApiModel {
	displayName?: string;
	supportsImages?: boolean;
	supportsThinking?: boolean;
	thinkingBudget?: number;
	recommended?: boolean;
	maxTokens?: number;
	maxOutputTokens?: number;
	model?: string;
	apiProvider?: string;
	modelProvider?: string;
	isInternal?: boolean;
	supportsVideo?: boolean;
	/** Account-specific entitlement status */
	entitlement?: string;
	/** Whether the model is disabled for this account */
	disabled?: boolean;
	/** Per-account quota/tier information */
	quota?: string;
}

/**
 * Grouping metadata used by Cloud Code Assist to surface recommended model ids.
 */
export interface CloudCodeAssistDiscoveryAgentModelGroup {
	modelIds?: string[];
}

/**
 * Sort/group metadata used by Cloud Code Assist to surface recommended model ids.
 */
export interface CloudCodeAssistDiscoveryAgentModelSort {
	groups?: CloudCodeAssistDiscoveryAgentModelGroup[];
}

/**
 * Response payload returned by Cloud Code Assist's `fetchAvailableModels` endpoint.
 */
export interface CloudCodeAssistDiscoveryApiResponse {
	models?: Record<string, CloudCodeAssistDiscoveryApiModel>;
	agentModelSorts?: CloudCodeAssistDiscoveryAgentModelSort[];
}
const CloudCodeAssistDiscoveryApiModelSchema: z.ZodType<CloudCodeAssistDiscoveryApiModel> = z
	.object({
		displayName: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		supportsImages: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		supportsThinking: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		thinkingBudget: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		recommended: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		maxTokens: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		maxOutputTokens: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		model: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		apiProvider: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		modelProvider: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		isInternal: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		supportsVideo: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		entitlement: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		disabled: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		quota: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
	})
	.loose();
const CloudCodeAssistDiscoveryAgentModelGroupSchema: z.ZodType<CloudCodeAssistDiscoveryAgentModelGroup> = z
	.object({
		modelIds: z.preprocess(
			value =>
				Array.isArray(value)
					? value.filter((modelId): modelId is string => typeof modelId === "string")
					: undefined,
			z.array(z.string()).optional(),
		),
	})
	.loose();
const CloudCodeAssistDiscoveryAgentModelSortSchema: z.ZodType<CloudCodeAssistDiscoveryAgentModelSort> = z
	.object({
		groups: z.preprocess(
			value => (Array.isArray(value) ? value : undefined),
			z
				.array(z.unknown())
				.transform(groups =>
					groups.flatMap(group => {
						const parsedGroup = CloudCodeAssistDiscoveryAgentModelGroupSchema.safeParse(group);
						return parsedGroup.success ? [parsedGroup.data] : [];
					}),
				)
				.optional(),
		),
	})
	.loose();
const CloudCodeAssistDiscoveryApiResponseSchema: z.ZodType<CloudCodeAssistDiscoveryApiResponse> = z
	.object({
		models: z.preprocess(
			value => (typeof value === "object" && value !== null ? value : undefined),
			z
				.record(z.string(), z.unknown())
				.transform(models => {
					const normalized: Record<string, CloudCodeAssistDiscoveryApiModel> = {};
					for (const [modelId, modelValue] of Object.entries(models)) {
						if (typeof modelValue !== "object" || modelValue === null) {
							continue;
						}
						const parsedModel = CloudCodeAssistDiscoveryApiModelSchema.safeParse(modelValue);
						if (parsedModel.success) {
							normalized[modelId] = parsedModel.data;
						}
					}
					return normalized;
				})
				.optional(),
		),
		agentModelSorts: z.preprocess(
			value => (Array.isArray(value) ? value : undefined),
			z
				.array(z.unknown())
				.transform(sorts =>
					sorts.flatMap(sort => {
						const parsedSort = CloudCodeAssistDiscoveryAgentModelSortSchema.safeParse(sort);
						return parsedSort.success ? [parsedSort.data] : [];
					}),
				)
				.optional(),
		),
	})
	.loose();

/**
 * Options for fetching Cloud Code Assist discovery models.
 */
export interface FetchCloudCodeAssistDiscoveryModelsOptions {
	/** OAuth access token used as `Authorization: Bearer <token>`. */
	token: string;
	/** Optional endpoint override. Defaults to Cloud Code Assist fallback endpoints. */
	endpoint?: string;
	/** Optional Google Cloud project ID for tier-gated model discovery. */
	project?: string;
	/** Optional user agent override. */
	userAgent?: string;
	/** Optional abort signal for request cancellation. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetcher?: typeof fetch;
	/**
	 * Provider id the caller assigns to returned models. Scopes retired-selector
	 * filtering (e.g. `google-gemini-cli` reuses this helper and remaps rows).
	 * Default: `google-gemini-cli`.
	 */
	targetProvider?: "google-gemini-cli";
	/** Optional logger for debug diagnostics. */
	logger?: Pick<typeof logger, "debug">;
}

/**
 * Fetches discoverable Cloud Code Assist models and normalizes them into canonical model entries.
 *
 * Returns `null` on network/payload/auth failures.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchCloudCodeAssistDiscoveryModels(
	options: FetchCloudCodeAssistDiscoveryModelsOptions,
): Promise<Model<"google-gemini-cli">[] | null> {
	const fetcher = options.fetcher ?? fetch;
	const signal = options.signal ?? AbortSignal.timeout(5_000);
	const targetProvider = options.targetProvider ?? "google-gemini-cli";
	const userAgent = options.userAgent ?? getDefaultCloudCodeAssistUserAgent();
	const endpoints = options.endpoint
		? [trimTrailingSlashes(options.endpoint)]
		: DEFAULT_CLOUD_CODE_ASSIST_DISCOVERY_ENDPOINTS.map(trimTrailingSlashes);
	const debugLogger = options.logger ?? logger;

	for (const endpoint of endpoints) {
		const redactedEndpoint = redactCloudCodeAssistEndpoint(endpoint);
		let response: Response;
		try {
			const requestBody: Record<string, unknown> = {};
			if (options.project) {
				requestBody.project = options.project;
			}
			response = await fetcher(`${endpoint}${FETCH_AVAILABLE_MODELS_PATH}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.token}`,
					"Content-Type": "application/json",
					"User-Agent": userAgent,
				},
				body: JSON.stringify(requestBody),
				signal,
			});
		} catch {
			continue;
		}

		debugLogger.debug("Cloud Code Assist discovery endpoint response", {
			endpoint: redactedEndpoint,
			status: response.status,
			statusText: response.statusText,
		});

		if (!response.ok) {
			continue;
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			continue;
		}

		const parsed = parseCloudCodeAssistDiscoveryResponse(payload);
		if (!parsed) {
			continue;
		}

		const surfacedModelIds = new Set<string>();
		for (const sort of parsed.agentModelSorts ?? []) {
			for (const group of sort.groups ?? []) {
				for (const modelId of group.modelIds ?? []) {
					surfacedModelIds.add(modelId);
				}
			}
		}

		const debugEnabled = process.env.GJC_DEBUG_CLOUD_CODE_ASSIST_DISCOVERY === "1";
		const keptModelIds: string[] = [];
		const filteredByDenylist: string[] = [];
		const filteredByRetirement: string[] = [];
		const filteredByInternal: string[] = [];
		const filteredByDisabled: string[] = [];
		const keptModelDetails: Record<string, Partial<CloudCodeAssistDiscoveryApiModel>> = {};
		const filteredModelDetails: Record<string, Partial<CloudCodeAssistDiscoveryApiModel> & { reason: string }> = {};

		const models: Model<"google-gemini-cli">[] = [];
		const modelDropReasons: Record<string, string> = {};

		for (const [modelId, model] of Object.entries(parsed.models ?? {})) {
			let dropReason: string | undefined;

			if (CLOUD_CODE_ASSIST_DISCOVERY_DENYLIST.has(modelId)) {
				dropReason = "denylist";
			} else if (isRetiredModelKey(targetProvider, modelId)) {
				dropReason = "retired";
			} else if (model.disabled === true) {
				dropReason = "disabled";
			} else if (model.isInternal === true && !surfacedModelIds.has(modelId)) {
				dropReason = "isInternal-not-surfaced";
			}

			if (dropReason) {
				modelDropReasons[modelId] = dropReason;
				if (debugEnabled) {
					if (dropReason === "denylist") filteredByDenylist.push(modelId);
					else if (dropReason === "retired") filteredByRetirement.push(modelId);
					else if (dropReason === "disabled") filteredByDisabled.push(modelId);
					else filteredByInternal.push(modelId);
					filteredModelDetails[modelId] = {
						...model,
						reason:
							dropReason === "retired"
								? `retired-${targetProvider}`
								: dropReason === "isInternal-not-surfaced"
									? "internal-not-surfaced"
									: dropReason,
					};
				}
				continue;
			}

			if (debugEnabled) {
				keptModelIds.push(modelId);
				keptModelDetails[modelId] = {
					entitlement: model.entitlement,
					disabled: model.disabled,
					quota: model.quota,
				};
			}

			const supportsImages = model.supportsImages === true;
			models.push({
				id: modelId,
				name: model.displayName ? `${model.displayName} (Cloud Code Assist)` : modelId,
				api: "google-gemini-cli",
				provider: "google-gemini-cli" as const,
				baseUrl: endpoint,
				reasoning: model.supportsThinking === true,
				input: supportsImages ? ["text", "image"] : ["text"],
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
				},
				contextWindow: toPositiveNumber(model.maxTokens, DEFAULT_CONTEXT_WINDOW),
				maxTokens: toPositiveNumber(model.maxOutputTokens, DEFAULT_MAX_TOKENS),
			});
		}

		if (Object.keys(modelDropReasons).length > 0) {
			debugLogger.debug("Cloud Code Assist discovery dropped models", {
				endpoint: redactedEndpoint,
				dropReasons: modelDropReasons,
			});
		}

		debugLogger.debug("Cloud Code Assist discovery kept models", {
			endpoint: redactedEndpoint,
			keptModelIds: models.map(m => m.id),
		});

		models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

		if (debugEnabled) {
			const allRawModelIds = Object.keys(parsed.models ?? {}).sort();
			console.error("[GJC_DEBUG_CLOUD_CODE_ASSIST_DISCOVERY]");
			console.error(`  HTTP Status: ${response.status}`);
			console.error(`  User-Agent: ${userAgent}`);
			console.error(`  Endpoint: ${redactedEndpoint}`);
			console.error(`  Total raw models from response: ${allRawModelIds.length}`);
			console.error("\n  === KEPT MODELS ===");
			console.error(`  Count: ${keptModelIds.length}`);
			for (const modelId of keptModelIds) {
				const details = keptModelDetails[modelId];
				const attrs = [];
				if (details?.entitlement) attrs.push(`entitlement=${details.entitlement}`);
				if (details?.disabled === true) attrs.push("disabled=true");
				if (details?.quota) attrs.push(`quota=${details.quota}`);
				if (details?.isInternal === true) attrs.push("isInternal=true");
				const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
				console.error(`    ${modelId}${attrStr}`);
			}
			if (filteredByDenylist.length > 0) {
				console.error(`\n  === FILTERED BY DENYLIST ===`);
				console.error(`  Count: ${filteredByDenylist.length}`);
				for (const modelId of filteredByDenylist) {
					const details = filteredModelDetails[modelId];
					const attrs = [];
					if (details?.entitlement) attrs.push(`entitlement=${details.entitlement}`);
					if (details?.disabled === true) attrs.push("disabled=true");
					if (details?.quota) attrs.push(`quota=${details.quota}`);
					if (details?.isInternal === true) attrs.push("isInternal=true");
					const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
					console.error(`    ${modelId}${attrStr}`);
				}
			}
			if (filteredByRetirement.length > 0) {
				console.error(`\n  === FILTERED BY RETIREMENT (${targetProvider}) ===`);
				console.error(`  Count: ${filteredByRetirement.length}`);
				for (const modelId of filteredByRetirement) {
					const details = filteredModelDetails[modelId];
					const attrs = [];
					if (details?.entitlement) attrs.push(`entitlement=${details.entitlement}`);
					if (details?.disabled === true) attrs.push("disabled=true");
					if (details?.quota) attrs.push(`quota=${details.quota}`);
					if (details?.isInternal === true) attrs.push("isInternal=true");
					const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
					console.error(`    ${modelId}${attrStr}`);
				}
			}
			if (filteredByDisabled.length > 0) {
				console.error(`\n  === FILTERED (disabled) ===`);
				console.error(`  Count: ${filteredByDisabled.length}`);
				for (const modelId of filteredByDisabled) {
					const details = filteredModelDetails[modelId];
					const attrs = [];
					if (details?.entitlement) attrs.push(`entitlement=${details.entitlement}`);
					if (details?.disabled === true) attrs.push("disabled=true");
					if (details?.quota) attrs.push(`quota=${details.quota}`);
					if (details?.isInternal === true) attrs.push("isInternal=true");
					const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
					console.error(`    ${modelId}${attrStr}`);
				}
			}
			if (filteredByInternal.length > 0) {
				console.error(`\n  === FILTERED (internal, not surfaced) ===`);
				console.error(`  Count: ${filteredByInternal.length}`);
				for (const modelId of filteredByInternal) {
					const details = filteredModelDetails[modelId];
					const attrs = [];
					if (details?.entitlement) attrs.push(`entitlement=${details.entitlement}`);
					if (details?.disabled === true) attrs.push("disabled=true");
					if (details?.quota) attrs.push(`quota=${details.quota}`);
					if (details?.isInternal === true) attrs.push("isInternal=true");
					const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
					console.error(`    ${modelId}${attrStr}`);
				}
			}
			console.error(`\n  === SURFACE INFO ===`);
			console.error(`  agentModelSorts surfaced: ${surfacedModelIds.size}`);
			if (surfacedModelIds.size > 0) {
				console.error(`    ${Array.from(surfacedModelIds).sort().join(", ")}`);
			}
		}

		return models;
	}

	return null;
}

function parseCloudCodeAssistDiscoveryResponse(value: unknown): CloudCodeAssistDiscoveryApiResponse | null {
	const parsed = CloudCodeAssistDiscoveryApiResponseSchema.safeParse(value);
	if (!parsed.success) {
		return null;
	}
	return parsed.data;
}

function toPositiveNumber(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return fallback;
	}
	return value;
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}

/**
 * Returns the user agent to use for Cloud Code Assist discovery.
 * Respects PI_AI_ANTIGRAVITY_USER_AGENT environment variable for compatibility.
 */
export function getCloudCodeAssistDiscoveryUserAgent(): string {
	return process.env.PI_AI_ANTIGRAVITY_USER_AGENT ? getAntigravityUserAgent() : getGeminiCliUserAgent();
}

/**
 * Alias for backwards compatibility with old naming conventions.
 */
export const getAntigravityDiscoveryUserAgent = getCloudCodeAssistDiscoveryUserAgent;

function redactCloudCodeAssistEndpoint(value: string): string {
	try {
		return new URL(value).origin;
	} catch {
		return "invalid endpoint";
	}
}
