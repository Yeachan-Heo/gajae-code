import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type Api,
	type AssistantMessageEventStream,
	type AuthApiKeyOptions,
	type AuthCredentialSelector,
	type AuthCredentialSnapshotEntry,
	applyFinalCodexGpt56ContextCap,
	applyGeneratedModelPolicies,
	type CacheEntry,
	type CacheRetention,
	CODEX_GPT_5_6_CONTEXT_CAP,
	type Context,
	codexContextOverrideKey,
	createModelManager,
	createTrustedStrippedModelClone,
	Effort,
	enrichModelThinking,
	getBundledModels,
	getBundledProviders,
	getEnvApiKey,
	getMiniMaxThinkingMode,
	isCodexGpt56Tier,
	isKnownProvider,
	isStoredApiKeyCredentialForProvider,
	type LongContextPricing,
	localInferenceDefaultBaseUrl,
	MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION,
	type Model,
	type ModelManagerOptions,
	type ModelMaxTokensSource,
	type ModelRefreshStrategy,
	type ModelRequestTransform,
	modelSupportsPersistentReasoning,
	modelSupportsReasoningControl,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	readModelCache,
	registerCustomApi,
	resolveOAuthStorageProvider,
	type SimpleStreamOptions,
	sanitizeThinkingConfigForModel,
	type ThinkingConfig,
	UNK_CONTEXT_WINDOW,
	UNK_MAX_TOKENS,
	unregisterCustomApis,
} from "@gajae-code/ai/core";
import { fetchModelsDevPayload, isRapidMlxCatalogRecord } from "@gajae-code/ai/provider-models/openai-compat";
import {
	isKiroOriginBaseUrl,
	kiroApiBaseUrl,
	kiroApiRegion,
	kiroOAuthBaseUrl,
	kiroOAuthRegion,
	parseKiroOriginBaseUrl,
} from "@gajae-code/ai/providers/kiro-api-key";
import { resolveOpenAIProviderBaseUrl } from "@gajae-code/ai/providers/openai-base-url";
import { CODEX_BASE_URL } from "@gajae-code/ai/providers/openai-codex/constants";
import { isDirectXaiReasoningEffortModel } from "@gajae-code/ai/providers/openai-completions-compat";

import {
	detectDiscoveredApiFamily,
	isSafeCatalogModelId,
	MODELS_LIST_REQUEST_TIMEOUT_MS,
	readBoundedModelsJson,
	resolveLoopbackOpenAIBaseUrl,
} from "@gajae-code/ai/utils/discovery/openai-compatible";
import { fetchDiscovery, isDirectLoopbackEndpointUrl } from "@gajae-code/ai/utils/loopback-transport";
// Internal-only: registerFinalizedModelClone is not part of the public @gajae-code/ai surface
import { registerFinalizedModelClone } from "@gajae-code/ai/utils/trusted-model-clone";
import { JSONC, YAML } from "bun";

// Sentinels for local-only OAuth tokens — declared inline to avoid loading provider
// modules at startup. Must match the provider OAuth modules.
const DEFAULT_LOCAL_TOKEN = "lm-studio-local";
const VLLM_DEFAULT_LOCAL_TOKEN = "vllm-local";

function isVllmNoAuthToken(provider: string, apiKey: string | undefined): boolean {
	return provider === "vllm" && apiKey === VLLM_DEFAULT_LOCAL_TOKEN;
}

function normalizeVllmApiKey(provider: string, apiKey: string | undefined): string | undefined {
	return isVllmNoAuthToken(provider, apiKey) ? getEnvApiKey(provider) : apiKey;
}

import { registerOAuthProvider, unregisterOAuthProviders } from "@gajae-code/ai/utils/oauth";
import { getGitHubCopilotBaseUrl, parseGitHubCopilotApiKey } from "@gajae-code/ai/utils/oauth/github-copilot";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@gajae-code/ai/utils/oauth/types";
import { $pickCredentialEnv, $rotatingCredentialEnv, getAgentDir, isRecord, logger } from "@gajae-code/utils";
import {
	getResolverAliasSource,
	parseModelString,
	resolveProviderModelReference,
	splitSelectorThinkingSuffix,
} from "../config/model-resolver";
import { isValidThemeColor, type ThemeColor } from "../modes/theme/theme";
import {
	type ActiveProviderDescriptor,
	ActiveProviderResolutionError,
	projectActiveProviderDescriptors,
} from "../sdk/providers";
import type { AuthStorage, OAuthCredential } from "../session/auth-storage";
import { writeExplicitOwnerOnlyTextSync } from "../session/session-storage";
import providerPresets from "../setup/provider-presets.json";
import type { ActiveSearchModelContext, WebSearchMode } from "../web/search/types";
import { type BillingPath, deriveBillingPath } from "./billing-path";
import { absoluteConfigPath, ConfigError, ConfigFile, type LoadResult } from "./config-file";
import { FileLockAcquireError, isPersistentLockFailure, withFileLock } from "./file-lock";
import {
	admitsDiscoveredEndpointTypes,
	advertisedEndpointTypesRequireAnthropic,
	fetchOpenAIModelsDiscovery,
} from "./internal/openai-models-discovery";
import {
	pendingProviderGeneration,
	prepareProviderReloadRecovery,
	providerReloadPending,
} from "./internal/provider-commit";
import { isAuthenticated, isAuthenticatedOrKeyless, kNoAuth } from "./model-auth";
import { type ConfiguredModelBindings, ModelBindingsApplier } from "./model-bindings-applier";
import { ModelDiscoveryManager, type ProviderDiscoveryState } from "./model-discovery-manager";
import {
	type AcceptedModelPresetRegistry,
	loadAcceptedModelPresetProfiles,
	type ModelPresetRegistryDependencies,
	type ModelPresetRegistryRefreshResult,
	refreshModelPresetRegistry,
	refreshModelPresetRegistryInBackground,
} from "./model-preset-registry";
import {
	ModelProfileReplacementRequiredError,
	readDurableModelProfileOwnership,
	readDurableModelProfileOwnershipFromRaw,
	UnresolvedModelProfileOwnershipError,
} from "./model-profile-ownership";

export type { ProviderDiscoveryState, ProviderDiscoveryStatus } from "./model-discovery-manager";

import {
	buildCanonicalModelIndex,
	type CanonicalModelIndex,
	type CanonicalModelRecord,
	type CanonicalModelVariant,
	compareEquivalentModelVariants,
	formatCanonicalVariantSelector,
	type ModelEquivalenceConfig,
} from "./model-equivalence";
import {
	aggregateModelProfileRequiredProviders,
	type ModelProfileDefinition,
	mergeModelProfiles,
} from "./model-profiles";
import { normalizeModelSelectorValue } from "./model-selector-value";
import {
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	type ModelOverride,
	type ModelProfileConfig,
	type ModelsConfig,
	ModelsConfigSchema,
	PROVIDER_CREDENTIAL_STORE,
	ProfileDefinitionSchema,
	type ProviderAuthMode,
	type ProviderDiscovery,
	type ProviderStoreCredential,
} from "./models-config-schema";
import {
	buildProviderSelectionCatalog,
	createProviderSelectionPolicy,
	type EffectiveProviderAuth,
	type ProviderSelectionPolicy,
	projectCatalogProviderOrder,
} from "./provider-selection-policy";
import { type Settings, settings } from "./settings";

export type { BillingPath, BillingPathKind } from "./billing-path";
export type { EffectiveProviderAuth, ProviderSelectionPolicy } from "./provider-selection-policy";
export type { CanonicalModelIndex, CanonicalModelRecord, CanonicalModelVariant, ModelEquivalenceConfig };

export { isAuthenticated, kNoAuth };

const MAX_SESSION_CANONICAL_VARIANTS = 64;
const GENERATED_AUTH_HEADER = Symbol("generated-auth-header");

/**
 * Configured providers whose runtime can resolve a stored credential for their configured
 * endpoint: `credential: store`, `apiKeyEnv` indirections (a stored API key outranks the env
 * value), OAuth providers, and providers with no literal config key. `auth: none` providers are
 * included when they route through the keyless `openaiCompat` proxy: that path is optional-auth,
 * so a stored row is resolved for the configured compatibility endpoint when one exists.
 *
 * An entry that sets no endpoint is not endpoint-owned: its stored rows resolve against the
 * provider's built-in default origin, which a models.yml edit cannot move. Only a configured
 * `baseUrl` (or `openaiCompat.baseUrl`) can make an originless row ambiguous, so entries that
 * carry nothing but `modelOverrides`, `headers`, `compat`, or `cacheRetention` must keep their
 * legacy sign-ins usable after an upgrade (#8202).
 */
function endpointOwnedCredentialProviderIds(
	providers: ModelsConfig["providers"],
	credentialPinSuppressesConfigKey: (provider: string) => boolean = () => false,
): string[] {
	return Object.entries(providers ?? {})
		.filter(([provider, config]) => {
			// A literal config key always returns before stored rows are consulted, unless an
			// active credential pin suppresses it during startup/reload resolution.
			if ((config.apiKey || config.openaiCompat?.apiKey) && !credentialPinSuppressesConfigKey(provider)) {
				return false;
			}
			// An endpoint move always writes a `baseUrl`, so an entry without one cannot be the
			// aftermath of an interrupted move: its originless rows belong to the default endpoint.
			if (config.baseUrl === undefined && config.openaiCompat?.baseUrl === undefined) return false;
			if (config.auth !== "none") return true;
			// The keyless `openaiCompat` path adds the provider to optional auth, so an originless
			// stored row would be dispatched to the compatibility endpoint. An `openaiCompat.apiKeyEnv`
			// may resolve to nothing, which lands the provider on the same optional-auth path, so
			// eligibility cannot be decided from the literal key alone.
			return config.openaiCompat !== undefined;
		})
		.map(([provider]) => provider);
}

type ConfiguredProviderConfig = NonNullable<ModelsConfig["providers"]>[string];

/**
 * Provider config without the presentation-only `displayName`: a name-only edit
 * must not classify the provider as changed and drop its live discovery rows.
 */
function providerContinuityConfig(
	provider: ConfiguredProviderConfig | undefined,
): ConfiguredProviderConfig | undefined {
	if (!provider) return provider;
	const { displayName: _displayName, ...rest } = provider;
	return rest;
}
function firstPositiveDiscoveryNumber(...values: readonly unknown[]): number | undefined {
	for (const value of values) {
		const number =
			typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
		if (Number.isSafeInteger(number) && number > 0) return number;
	}
	return undefined;
}
function redactDiscoveryUrl(value: string | URL): string {
	try {
		const url = typeof value === "string" ? new URL(value) : value;
		return `${url.origin}${url.pathname}`;
	} catch {
		return "(invalid URL)";
	}
}

/**
 * Scrub resolved credential material from a discovery failure before it is
 * published to discovery state, cache provenance, or the logger. An Error that
 * carries no secret is returned untouched. Otherwise its message, stack and
 * cause are redacted in place to preserve class/identity; when the error does
 * not allow that (an `AbortSignal.timeout` DOMException has a read-only
 * `message`, a frozen Error rejects every write), a redacted plain-Error copy
 * that keeps `name` and transport codes is returned instead (#8192).
 */
export function scrubDiscoveryError(error: unknown, secrets: ReadonlyArray<string | undefined>): unknown {
	const redact = (text: string): string => {
		let scrubbed = text;
		for (const secret of secrets) {
			if (secret) scrubbed = scrubbed.split(secret).join("[redacted]");
		}
		return scrubbed;
	};
	if (error instanceof Error) {
		const scrubbed = new Map<Error, Error>();
		const scrubError = (current: Error): Error => {
			const known = scrubbed.get(current);
			if (known) return known;
			scrubbed.set(current, current);
			const message = redact(current.message);
			const stack = typeof current.stack === "string" ? redact(current.stack) : current.stack;
			const cause =
				current.cause instanceof Error
					? scrubError(current.cause)
					: typeof current.cause === "string"
						? redact(current.cause)
						: current.cause;
			if (message === current.message && stack === current.stack && cause === current.cause) return current;
			try {
				if (message !== current.message) current.message = message;
				if (stack !== current.stack) current.stack = stack;
				if (cause !== current.cause) current.cause = cause;
				return current;
			} catch {
				const copy = new Error(message, cause === undefined ? undefined : { cause });
				copy.name = current.name;
				copy.stack = stack;
				for (const field of ["code", "errno", "errorCode", "transportCode"]) {
					const value: unknown = Reflect.get(current, field);
					if (value !== undefined) Reflect.set(copy, field, value);
				}
				scrubbed.set(current, copy);
				return copy;
			}
		};
		return scrubError(error);
	}
	if (typeof error === "string") return redact(error);
	return error;
}

/** Whether a structured transport code proves that no listener accepted the connection. */
function isConnectionRefusedDiscoveryCode(value: unknown): boolean {
	if (typeof value === "string") {
		const normalized = value.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();
		return (
			normalized === "ECONNREFUSED" || normalized === "CONNECTIONREFUSED" || normalized === "ERRCONNECTIONREFUSED"
		);
	}
	if (typeof value !== "number" || !Number.isInteger(value)) return false;
	// ECONNREFUSED errno values used by the supported runtimes/OSes.
	return value === 61 || value === -61 || value === 111 || value === -111 || value === 10061 || value === -10061;
}

function isConnectionRefusedDiscoveryEvidence(error: unknown): boolean {
	const seen = new Set<unknown>();
	const queue: unknown[] = [error];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === null || typeof current !== "object" || seen.has(current)) continue;
		seen.add(current);
		for (const field of ["code", "errno", "errorCode", "transportCode"]) {
			let value: unknown;
			try {
				value = Reflect.get(current, field);
			} catch {
				value = undefined;
			}
			if (isConnectionRefusedDiscoveryCode(value)) return true;
		}
		for (const field of ["cause", "error", "transport"]) {
			let nested: unknown;
			try {
				nested = Reflect.get(current, field);
			} catch {
				nested = undefined;
			}
			if (nested !== undefined) queue.push(nested);
		}
	}
	return false;
}

/** Whether `hostname` (as `URL.hostname` reports it) names this machine's loopback. */
function isLoopbackDiscoveryHost(hostname: string): boolean {
	if (hostname === "localhost" || hostname === "[::1]" || hostname === "::1") return true;
	return /^127(?:\.\d{1,3}){3}$/u.test(hostname);
}

/**
 * A loopback discovery endpoint that is proven to have no listener is the normal state of
 * a machine without a local model server. Structured transport evidence is required when
 * available; DNS, routing, proxy, TLS, and HTTP failures remain warnings.
 */
export function isQuietLocalDiscoveryFailure(baseUrl: string, _warning: string, evidence?: unknown): boolean {
	let host: string;
	try {
		host = new URL(baseUrl).hostname;
	} catch {
		return false;
	}
	return isLoopbackDiscoveryHost(host) && evidence !== undefined && isConnectionRefusedDiscoveryEvidence(evidence);
}
function stripUrlQuery(value: string): string {
	const queryStart = value.indexOf("?");
	if (queryStart < 0) return value;
	const fragmentStart = value.indexOf("#", queryStart);
	return value.slice(0, queryStart) + (fragmentStart < 0 ? "" : value.slice(fragmentStart));
}

function envAvailabilityFingerprint(configuredNames?: ReadonlySet<string>): string {
	const names = new Set(
		Object.keys(process.env).filter(
			name =>
				/(?:_API_KEY|_OAUTH_TOKEN|_ACCESS_TOKEN)$/.test(name) ||
				/^(?:GH_TOKEN|GITHUB_TOKEN|HF_TOKEN|COPILOT_GITHUB_TOKEN)$/.test(name),
		),
	);
	for (const name of configuredNames ?? []) names.add(name);
	return [...names]
		.sort((left, right) => left.localeCompare(right))
		.map(name => `${name}=${process.env[name] ?? ""}`)
		.join("\u0000");
}

export type ModelRole = "default";

export interface ModelRoleInfo {
	tag?: string;
	name: string;
	color?: ThemeColor;
}

export const MODEL_ROLES: Record<ModelRole, ModelRoleInfo> = {
	default: { tag: "DEFAULT", name: "Default", color: "success" },
};

export const MODEL_ROLE_IDS: ModelRole[] = ["default"];
export const MODEL_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const MODEL_PROFILE_NAME_PATTERN_DESCRIPTION = "lowercase letters, numbers, dots, underscores, or hyphens";
export type GjcModelAssignmentTargetId = (typeof GJC_MODEL_ASSIGNMENT_TARGET_IDS)[number];

export interface GjcModelAssignmentTargetInfo extends ModelRoleInfo {
	id: GjcModelAssignmentTargetId;
	settingsPath: "modelRoles" | "task.agentModelOverrides";
}

export { GJC_MODEL_ASSIGNMENT_TARGET_IDS };

export const GJC_MODEL_ASSIGNMENT_TARGETS: Record<GjcModelAssignmentTargetId, GjcModelAssignmentTargetInfo> = {
	default: { id: "default", tag: "DEFAULT", name: "Default", color: "success", settingsPath: "modelRoles" },
	executor: {
		id: "executor",
		tag: "EXECUTOR",
		name: "Executor",
		color: "accent",
		settingsPath: "task.agentModelOverrides",
	},
	architect: {
		id: "architect",
		tag: "ARCHITECT",
		name: "Architect",
		color: "muted",
		settingsPath: "task.agentModelOverrides",
	},
	planner: {
		id: "planner",
		tag: "PLANNER",
		name: "Planner",
		color: "warning",
		settingsPath: "task.agentModelOverrides",
	},
	critic: { id: "critic", tag: "CRITIC", name: "Critic", color: "error", settingsPath: "task.agentModelOverrides" },
	image: { id: "image", tag: "IMAGE", name: "Image", color: "accent", settingsPath: "modelRoles" },
};

export function requiresExplicitThinkingChoice(model: Model, role: GjcModelAssignmentTargetId | null): boolean {
	if (!modelSupportsReasoningControl(model)) return false;
	if (getMiniMaxThinkingMode(model) === "toggle") return true;
	if (model.provider === "openai" || model.provider === "openai-codex" || isDirectXaiReasoningEffortModel(model))
		return true;
	if (role === null) return false;
	if (role === "default") return true;
	return GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath === "task.agentModelOverrides";
}

/** Alias for ModelRoleInfo - used for both built-in and custom roles */
export type RoleInfo = ModelRoleInfo;

/**
 * Return the canonical set of known roles for selector/carousel UI.
 *
 * Built-ins always come first. Configured cycle order, model assignments, and
 * tag metadata can introduce additional custom roles without requiring duplicate
 * entries across settings.
 */
export function getKnownRoleIds(settings: Settings): string[] {
	const roles = [...MODEL_ROLE_IDS] as string[];
	const seen = new Set<string>(roles);
	const addRole = (role: string) => {
		if (seen.has(role)) return;
		seen.add(role);
		roles.push(role);
	};

	// Settings implementations and legacy configs may omit these collections entirely.
	for (const role of settings.get("cycleOrder") ?? []) addRole(role);
	for (const role of Object.keys(settings.get("modelRoles") ?? {})) addRole(role);
	for (const role of Object.keys(settings.get("modelTags") ?? {})) addRole(role);

	return roles;
}

/**
 * Get role info for a role name (built-in or custom).
 * Configured metadata overrides built-in defaults when present.
 */
export function getRoleInfo(role: string, settings: Settings): RoleInfo {
	const builtIn = role in MODEL_ROLES ? MODEL_ROLES[role as ModelRole] : undefined;
	const configured = settings.get("modelTags")?.[role];

	if (configured) {
		return {
			tag: builtIn?.tag,
			name: configured.name || builtIn?.name || role,
			color: configured.color && isValidThemeColor(configured.color) ? configured.color : builtIn?.color,
		};
	}

	if (builtIn) return builtIn;

	return { name: role, color: "muted" };
}

type ProviderValidationMode = "models-config" | "runtime-register";

const OPENAI_REQUEST_TRANSFORM_APIS = new Set<Api>(["openai-completions", "openai-responses"]);

const OPENAI_FAMILY_APIS = new Set<Api>([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

/** Whether an api uses an OpenAI-shaped request/response transport. */
function isOpenAIFamilyApi(api: Api): boolean {
	return OPENAI_FAMILY_APIS.has(api);
}

/** Apis whose adapter posts to `/responses` rather than `/chat/completions`. */
const OPENAI_RESPONSES_APIS: ReadonlySet<Api> = new Set<Api>([
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

function isOpenAIResponsesApi(api: Api): boolean {
	return OPENAI_RESPONSES_APIS.has(api);
}

/**
 * The most frequent OpenAI-family api among statically-configured models, used
 * as the default api for auto-enabled `/v1/models` discovery on a custom
 * provider that sets `api` only per model. Returns `undefined` when no
 * configured model uses an OpenAI-family api (e.g. an Anthropic-only base),
 * which suppresses auto-discovery for that provider.
 */
function dominantOpenAIFamilyModelApi(models: readonly { api?: string }[] | undefined): Api | undefined {
	if (!models || models.length === 0) return undefined;
	const counts = new Map<Api, number>();
	for (const model of models) {
		const api = model.api as Api | undefined;
		if (api === undefined || !isOpenAIFamilyApi(api)) continue;
		counts.set(api, (counts.get(api) ?? 0) + 1);
	}
	let best: Api | undefined;
	let bestCount = 0;
	for (const [api, count] of counts) {
		if (count > bestCount) {
			best = api;
			bestCount = count;
		}
	}
	return best;
}

function getKnownProviderApis(providerName: string): Set<Api> {
	const apis = new Set<Api>();
	for (const model of getBundledModels(providerName as Parameters<typeof getBundledModels>[0])) {
		apis.add((model as Model<Api>).api);
	}
	return apis;
}

function isRequestTransformApi(api: Api): boolean {
	return OPENAI_REQUEST_TRANSFORM_APIS.has(api);
}

function assertRequestTransformSupportedForKnownProvider(providerName: string, source: string): void {
	const apis = getKnownProviderApis(providerName);
	if (apis.size === 0) {
		throw new Error(
			`Provider ${providerName}: ${source} requires an OpenAI-compatible "api" when the provider is not built in.`,
		);
	}
	for (const api of apis) {
		if (!isRequestTransformApi(api)) {
			throw new Error(
				`Provider ${providerName}: ${source} is only supported with openai-completions or openai-responses APIs.`,
			);
		}
	}
}

function assertStreamIdleTimeoutSupportedForKnownProvider(providerName: string, source: string): void {
	const apis = getKnownProviderApis(providerName);
	if (apis.size === 0) {
		throw new Error(
			`Provider ${providerName}: ${source} requires an OpenAI-compatible "api" when the provider is not built in.`,
		);
	}
	if (![...apis].some(isRequestTransformApi)) {
		throw new Error(
			`Provider ${providerName}: ${source} is only supported with openai-completions or openai-responses APIs.`,
		);
	}
}

function assertRequestTransformSupportedForModelApi(
	providerName: string,
	modelId: string,
	api: Api,
	source: string,
): void {
	if (!isRequestTransformApi(api)) {
		throw new Error(
			`Provider ${providerName}, model ${modelId}: ${source} is only supported with openai-completions or openai-responses APIs.`,
		);
	}
}

function getKnownProviderModelApi(providerName: string, modelId: string): Api | undefined {
	return getBundledModels(providerName as Parameters<typeof getBundledModels>[0]).find(
		model => model.id.toLowerCase() === modelId.toLowerCase(),
	)?.api as Api | undefined;
}

/**
 * A catalog that mixes chat rows with image, audio, video, embedding, or
 * transcription rows can opt into `discovery.outputModalities` and
 * `discovery.inputModalities`. Each set list admits only rows whose advertised
 * modalities all fall inside it, so a non-chat entry never becomes a
 * chat-completion model. Rows that omit the filtered field are skipped,
 * because they cannot be classified. An unset list does not filter.
 */
function admitsAdvertisedModalities(allowed: readonly string[] | undefined, advertised: unknown): boolean {
	if (allowed === undefined) return true;
	return (
		Array.isArray(advertised) &&
		advertised.length > 0 &&
		advertised.every(modality => typeof modality === "string" && allowed.includes(modality))
	);
}

function advertisedDiscoveryModalities(
	item: Record<string, unknown>,
	key: "input_modalities" | "output_modalities",
): unknown {
	if (Array.isArray(item[key])) return item[key];
	if (isRecord(item.capabilities) && Array.isArray(item.capabilities[key])) return item.capabilities[key];
	// OpenRouter-style catalogs (including Straitly) nest modality lists under
	// `architecture` instead of publishing them at the row root.
	if (isRecord(item.architecture) && Array.isArray(item.architecture[key])) return item.architecture[key];
	return undefined;
}

function admitsDiscoveredCatalogModalities(discovery: ProviderDiscovery, item: Record<string, unknown>): boolean {
	return (
		admitsAdvertisedModalities(
			discovery.outputModalities,
			advertisedDiscoveryModalities(item, "output_modalities"),
		) &&
		admitsAdvertisedModalities(discovery.inputModalities, advertisedDiscoveryModalities(item, "input_modalities"))
	);
}

/**
 * Input modalities a models-list row advertises, either at the top level
 * (`input_modalities`), under `capabilities.input_modalities`, or under
 * `architecture.input_modalities`. Returns undefined when the row advertises
 * nothing usable, so the caller can fall back to reference metadata.
 */
function advertisedDiscoveryInput(item: Record<string, unknown>): Model<Api>["input"] | undefined {
	const advertised = advertisedDiscoveryModalities(item, "input_modalities");
	if (
		!Array.isArray(advertised) ||
		advertised.length === 0 ||
		!advertised.every(modality => typeof modality === "string")
	) {
		return undefined;
	}
	return advertised.includes("image") ? ["text", "image"] : ["text"];
}

/**
 * Boolean reasoning capability a models-list row advertises at the top level
 * (`supports_reasoning`) or under `capabilities.supports_reasoning`. Returns
 * undefined when omitted so the caller can fall back to reference metadata.
 */
function advertisedDiscoveryReasoning(item: Record<string, unknown>): boolean | undefined {
	if (typeof item.supports_reasoning === "boolean") return item.supports_reasoning;
	if (isRecord(item.capabilities) && typeof item.capabilities.supports_reasoning === "boolean") {
		return item.capabilities.supports_reasoning;
	}
	return undefined;
}

function parseNonNegativeDiscoveryRate(value: unknown): number | undefined {
	let numeric: number;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(trimmed)) return undefined;
		numeric = Number(trimmed);
	} else if (typeof value === "number") {
		numeric = value;
	} else {
		return undefined;
	}
	return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

function scalePerTokenRateToPerMillion(perToken: number): number | undefined {
	if (perToken === 0) return 0;
	const scaled = Number((perToken * 1_000_000).toPrecision(12));
	return Number.isFinite(scaled) && scaled >= 0 ? scaled : undefined;
}

/**
 * OpenRouter-style per-token USD pricing on a models-list row
 * (`pricing.prompt`, `pricing.completion`, optional `pricing.input_cache_read`
 * and `pricing.input_cache_write`), scaled to USD per 1M tokens. Payloads that
 * declare an explicit `unit` or a non-USD `currency` are ignored so
 * provider-specific rate schemas are not misinterpreted.
 */
function advertisedDiscoveryCost(item: Record<string, unknown>): Model<Api>["cost"] | undefined {
	const pricing = item.pricing;
	if (!isRecord(pricing)) return undefined;
	if (pricing.unit !== undefined) return undefined;
	if (pricing.currency !== undefined && pricing.currency !== "USD") return undefined;
	const prompt = parseNonNegativeDiscoveryRate(pricing.prompt);
	const completion = parseNonNegativeDiscoveryRate(pricing.completion);
	if (prompt === undefined || completion === undefined) return undefined;
	const cacheReadRaw =
		pricing.input_cache_read === undefined || pricing.input_cache_read === null
			? 0
			: parseNonNegativeDiscoveryRate(pricing.input_cache_read);
	const cacheWriteRaw =
		pricing.input_cache_write === undefined || pricing.input_cache_write === null
			? 0
			: parseNonNegativeDiscoveryRate(pricing.input_cache_write);
	if (cacheReadRaw === undefined || cacheWriteRaw === undefined) return undefined;
	const input = scalePerTokenRateToPerMillion(prompt);
	const output = scalePerTokenRateToPerMillion(completion);
	const cacheRead = scalePerTokenRateToPerMillion(cacheReadRaw);
	const cacheWrite = scalePerTokenRateToPerMillion(cacheWriteRaw);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		return undefined;
	}
	return { input, output, cacheRead, cacheWrite };
}

/** Row types of the AI API (aiapi.network) catalog. Only `text` rows answer chat requests. */
const AIAPI_CATALOG_TYPES: ReadonlySet<string> = new Set(["text", "image", "video", "audio", "embeddings"]);

/**
 * Account rates in USD per 1M tokens on an AI API (aiapi.network) row. Cached
 * input and cache writes are billed at the input rate when the row omits them.
 */
function aiapiRates(price: unknown): Model<Api>["cost"] | undefined {
	if (!isRecord(price)) return undefined;
	const input = parseNonNegativeDiscoveryRate(price.input_per_1m);
	const output = parseNonNegativeDiscoveryRate(price.output_per_1m);
	const cacheRead = parseNonNegativeDiscoveryRate(price.cached_input_per_1m ?? price.input_per_1m);
	const cacheWrite = parseNonNegativeDiscoveryRate(price.cache_write_per_1m ?? price.input_per_1m);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		return undefined;
	}
	return { input, output, cacheRead, cacheWrite };
}

/**
 * Parse the AI API row's base account rates and `long_prompt_prices` tiers.
 * Returns undefined when the base row or any published tier is malformed so the
 * row is rejected rather than silently dropping long-prompt pricing.
 */
function aiapiPricing(
	item: Record<string, unknown>,
): { cost: Model<Api>["cost"]; tiers: LongContextPricing[] } | undefined {
	const cost = aiapiRates(item.price_usd);
	if (!cost) return undefined;
	const tiers: LongContextPricing[] = [];
	if (item.long_prompt_prices !== undefined) {
		if (!Array.isArray(item.long_prompt_prices)) return undefined;
		for (const entry of item.long_prompt_prices) {
			if (!isRecord(entry)) return undefined;
			const threshold = entry.above_tokens;
			if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold < 0) return undefined;
			const tierCost = aiapiRates(entry.price_usd);
			if (!tierCost) return undefined;
			tiers.push({ threshold, cost: tierCost });
		}
		tiers.sort((left, right) => left.threshold - right.threshold);
	}
	return { cost, tiers };
}

function impactRelayCapabilities(item: Record<string, unknown>): string[] {
	if (!Array.isArray(item.capabilities)) return [];
	return item.capabilities
		.filter((capability): capability is string => typeof capability === "string")
		.map(capability => capability.trim().toLowerCase())
		.filter(Boolean);
}

function impactRelayAdvertisesReasoning(item: Record<string, unknown>): boolean {
	return impactRelayCapabilities(item).includes("reasoning");
}

function impactRelayInput(item: Record<string, unknown>): Model<Api>["input"] | undefined {
	const architecture = isRecord(item.architecture) ? advertisedDiscoveryInput(item.architecture) : undefined;
	return architecture ?? (impactRelayCapabilities(item).includes("vision") ? ["text", "image"] : undefined);
}

function impactRelayCost(item: Record<string, unknown>): Model<Api>["cost"] | undefined {
	function rates(values: unknown[], scale: number): Model<Api>["cost"] | undefined {
		const prices = values.map(value => {
			if (typeof value === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
			return typeof value === "number" ? value * scale : Number.NaN;
		});
		if (!prices.every(price => Number.isFinite(price) && price >= 0)) return undefined;
		const [input, output, cacheRead, cacheWrite] = prices;
		return { input, output, cacheRead, cacheWrite };
	}
	const million = item.pricing;
	if (isRecord(million) && million.unit === "usd_per_1m_tokens") {
		const cost = rates([million.input, million.output, million.cached_input, million.cache_write], 1);
		if (cost) return cost;
	}
	const token = item.pricing_per_token;
	if (isRecord(token) && token.currency === "USD") {
		return rates([token.prompt, token.completion, token.input_cache_read, token.input_cache_write], 1_000_000);
	}
	return undefined;
}

function resolveModelApiOverrideFromDiscovery(
	providerApi: Api,
	discovery: ProviderDiscovery,
	modelId: string,
	entry?: { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown },
	allowModelIdDetection = true,
): Api | undefined {
	// Explicit per-prefix routing always wins over model-id detection, except
	// when the catalog advertises only Anthropic endpoints for the row.
	const normalizedModelId = modelId.toLowerCase();
	let matchedPrefixLength = -1;
	let prefixApi: Api | undefined;
	for (const [prefix, routedApi] of Object.entries(discovery.apiByModelPrefix ?? {})) {
		const normalizedPrefix = prefix.toLowerCase();
		if (normalizedModelId.startsWith(normalizedPrefix) && normalizedPrefix.length > matchedPrefixLength) {
			prefixApi = routedApi;
			matchedPrefixLength = normalizedPrefix.length;
		}
	}
	if (prefixApi !== undefined) {
		if (prefixApi === "openai-completions" && entry !== undefined && advertisedEndpointTypesRequireAnthropic(entry)) {
			return "anthropic-messages";
		}
		return prefixApi;
	}
	// Kunavo serves every admitted row on the same transport, even when owned_by is anthropic.
	if (discovery.catalogFormat === "kunavo") return providerApi;

	// An OpenAI-shaped models list can advertise Anthropic models that must use
	// the Anthropic transport even when the provider's default is OpenAI-family.
	if (discovery.type === "openai-models-list") {
		let candidateEntry = entry;
		if (candidateEntry === undefined && allowModelIdDetection) {
			candidateEntry = { id: modelId };
		}
		const detected = candidateEntry === undefined ? undefined : detectDiscoveredApiFamily(candidateEntry);
		if (detected === "anthropic-messages") return "anthropic-messages";
		if (detected === "openai-completions") {
			return isOpenAIFamilyApi(providerApi) ? providerApi : "openai-completions";
		}
	}
	return undefined;
}

function resolveModelApiFromDiscovery(
	providerApi: Api,
	discovery: ProviderDiscovery,
	modelId: string,
	entry?: { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown },
): Api {
	return resolveModelApiOverrideFromDiscovery(providerApi, discovery, modelId, entry) ?? providerApi;
}

function isCanonicalOpenAIAffinityBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const url = new URL(baseUrl);
		return (
			url.origin === "https://api.openai.com" &&
			url.username === "" &&
			url.password === "" &&
			(url.pathname === "/" || url.pathname === "/v1") &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

function assertResponsesSessionAffinitySupported(
	providerName: string,
	api: Api | undefined,
	baseUrl: string | undefined,
	source: string,
): void {
	if (isKnownProvider(providerName) && providerName !== "openai") {
		throw new Error(
			`Provider ${providerName}: ${source} is only supported for the openai provider or unknown user-defined provider IDs.`,
		);
	}
	if (api !== "openai-responses") {
		throw new Error(`Provider ${providerName}: ${source} is only supported with the openai-responses API.`);
	}
	if (!isKnownProvider(providerName) && (!baseUrl?.trim() || isCanonicalOpenAIAffinityBaseUrl(baseUrl))) {
		throw new Error(
			`Provider ${providerName}: ${source} requires a genuinely custom base URL for unknown provider IDs.`,
		);
	}
}

interface ProviderValidationModel {
	id: string;
	baseUrl?: string;
	api?: Api;
	contextWindow?: number;
	maxTokens?: number;
	compat?: Model<Api>["compat"];
	requestTransform?: ModelRequestTransform;
	streamIdleTimeoutMs?: number;
}

interface ProviderValidationConfig {
	baseUrl?: string;
	headers?: Record<string, string>;
	apiKey?: string;
	apiKeyEnv?: string;
	credential?: ProviderStoreCredential;
	api?: Api;
	transport?: Model<Api>["transport"];
	auth?: ProviderAuthMode;
	oauthConfigured?: boolean;
	discovery?: ProviderDiscovery;
	disableImplicitDiscovery?: boolean;
	compat?: Model<Api>["compat"];
	requestTransform?: ModelRequestTransform;
	disableStrictTools?: boolean;
	cacheRetention?: CacheRetention;
	streamIdleTimeoutMs?: number;
	openaiCompat?: { baseUrl: string; apiKey?: string; apiKeyEnv?: string };
	modelOverrides?: Record<string, unknown>;
	models: ProviderValidationModel[];
}

function usesAwsCredentialChain(api: Api | undefined): boolean {
	return api === "bedrock-converse-stream";
}

function validateProviderConfiguration(
	providerName: string,
	config: ProviderValidationConfig,
	mode: ProviderValidationMode,
): void {
	const hasProviderApi = !!config.api;
	const configuredApi = config.api ?? (config.openaiCompat ? "openai-completions" : undefined);
	const models = config.models;
	if (config.credential === PROVIDER_CREDENTIAL_STORE) {
		if (config.apiKey) {
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "apiKey"; "credential: store" already declares the credential.`,
			);
		}
		if (config.apiKeyEnv) {
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "apiKeyEnv"; "credential: store" already declares the credential.`,
			);
		}
		if (config.auth === "oauth") {
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "auth: oauth"; the store declaration already supplies an API key credential.`,
			);
		}
		if (config.auth === "none") {
			throw new Error(
				`Provider ${providerName}: "credential: store" requires authentication and cannot be combined with "auth: none".`,
			);
		}
		if (config.openaiCompat?.apiKey) {
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "openaiCompat.apiKey"; the local OpenAI-compatible descriptor declares its own credential.`,
			);
		}
		if (config.openaiCompat?.apiKeyEnv) {
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "openaiCompat.apiKeyEnv"; the local OpenAI-compatible descriptor declares its own credential.`,
			);
		}
		if (config.openaiCompat) {
			// The compat descriptor marks the provider keyless/optional-auth, so a
			// declared stored credential would not be enforced and requests could go
			// out unauthenticated when the row is missing.
			throw new Error(
				`Provider ${providerName}: "credential: store" cannot be combined with "openaiCompat"; the local OpenAI-compatible descriptor marks the provider keyless, so the stored credential would not be enforced.`,
			);
		}
		if (usesAwsCredentialChain(config.api) || models.some(model => usesAwsCredentialChain(model.api))) {
			throw new Error(
				`Provider ${providerName}: "credential: store" is not supported with "api: bedrock-converse-stream" at provider or model level; that API resolves credentials from its AWS credential chain.`,
			);
		}
	}
	if (
		config.transport === "pi-native" &&
		(config.streamIdleTimeoutMs !== undefined ||
			models.some(model => model.streamIdleTimeoutMs !== undefined) ||
			Object.values(config.modelOverrides ?? {}).some(
				override => (override as ModelOverride).streamIdleTimeoutMs !== undefined,
			))
	) {
		throw new Error(
			`Provider ${providerName}: "streamIdleTimeoutMs" is not supported with "transport: pi-native"; configure it on the auth-gateway's upstream model.`,
		);
	}

	if (models.length === 0) {
		if (mode === "models-config") {
			const hasModelOverrides = config.modelOverrides && Object.keys(config.modelOverrides).length > 0;
			if (
				!config.baseUrl &&
				!config.headers &&
				!config.compat &&
				!config.apiKey &&
				!config.apiKeyEnv &&
				config.credential !== PROVIDER_CREDENTIAL_STORE &&
				!config.disableStrictTools &&
				!config.requestTransform &&
				!config.cacheRetention &&
				config.streamIdleTimeoutMs === undefined &&
				!config.openaiCompat &&
				!config.disableImplicitDiscovery &&
				!hasModelOverrides &&
				!config.discovery
			) {
				throw new Error(
					`Provider ${providerName}: must specify "baseUrl", "headers", "apiKey", "compat", "requestTransform", "cacheRetention", "streamIdleTimeoutMs", "disableStrictTools", "disableImplicitDiscovery", "modelOverrides", "discovery", "openaiCompat", "credential: store", or "models"`,
				);
			}
		}
	} else {
		if (!config.baseUrl) {
			throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
		}
		const usesProviderCredentialChain = usesAwsCredentialChain(config.api);
		const requiresAuth =
			mode === "runtime-register"
				? !usesProviderCredentialChain && !config.apiKey && !config.oauthConfigured
				: !usesProviderCredentialChain &&
					!config.apiKey &&
					!config.apiKeyEnv &&
					config.credential !== PROVIDER_CREDENTIAL_STORE &&
					(config.auth ?? "apiKey") !== "none";
		if (requiresAuth) {
			throw new Error(
				mode === "runtime-register"
					? `Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`
					: `Provider ${providerName}: custom models need a credential source, but none is configured. ` +
							`"auth" only selects the scheme ("auth: apiKey" does not supply a key). ` +
							`Fix by adding "apiKeyEnv: <ENV_VAR>" (recommended) or "apiKey: <literal-key>", ` +
							`or set "auth: none" if the endpoint is genuinely unauthenticated. ` +
							`A key already stored by an earlier provider setup or "auth login" is declared with "credential: store".`,
			);
		}
	}

	if (mode === "models-config" && config.discovery && !config.api) {
		throw new Error(`Provider ${providerName}: "api" is required when discovery is enabled at provider level.`);
	}
	const configCompat = config.compat;
	if (
		configCompat &&
		"supportsResponsesSessionAffinity" in configCompat &&
		configCompat.supportsResponsesSessionAffinity !== undefined
	) {
		const source = '"compat.supportsResponsesSessionAffinity"';
		if (models.length > 0) {
			for (const model of models) {
				assertResponsesSessionAffinitySupported(
					providerName,
					model.api ?? config.api ?? getKnownProviderModelApi(providerName, model.id),
					model.baseUrl ?? config.baseUrl,
					source,
				);
			}
		} else if (config.api) {
			assertResponsesSessionAffinitySupported(providerName, config.api, config.baseUrl, source);
		} else {
			const knownApis = getKnownProviderApis(providerName);
			if (knownApis.size === 0) {
				assertResponsesSessionAffinitySupported(providerName, undefined, config.baseUrl, source);
			}
			for (const api of knownApis) {
				assertResponsesSessionAffinitySupported(providerName, api, config.baseUrl, source);
			}
		}
	}
	for (const [modelId, rawOverride] of Object.entries(config.modelOverrides ?? {})) {
		const override = rawOverride as ModelOverride;
		const configuredModel = models.find(model => model.id.toLowerCase() === modelId.toLowerCase());
		const discoveryProviderApi =
			(config.api as Api | undefined) ??
			dominantOpenAIFamilyModelApi(models) ??
			(config.openaiCompat ? "openai-completions" : undefined);
		const implicitDiscoveryBaseUrl = config.baseUrl ?? resolveProviderBaseUrlFromEnv(providerName);
		const implicitDiscovery: ProviderDiscovery | undefined =
			!config.discovery &&
			!config.disableImplicitDiscovery &&
			(config.openaiCompat !== undefined ||
				(providerName !== "vllm" &&
					providerName !== "sglang" &&
					discoveryProviderApi !== undefined &&
					isOpenAIFamilyApi(discoveryProviderApi) &&
					implicitDiscoveryBaseUrl !== undefined))
				? { type: "openai-models-list" }
				: undefined;
		const effectiveDiscovery = config.discovery ?? implicitDiscovery;
		const discoveryApi =
			configuredModel || !effectiveDiscovery || !discoveryProviderApi
				? undefined
				: resolveModelApiOverrideFromDiscovery(discoveryProviderApi, effectiveDiscovery, modelId);
		const discoveryTimeoutApi =
			configuredModel || !effectiveDiscovery || !discoveryProviderApi
				? undefined
				: resolveModelApiOverrideFromDiscovery(discoveryProviderApi, effectiveDiscovery, modelId, undefined, false);
		const bundledModelApi = getKnownProviderModelApi(providerName, modelId);
		// An OpenAI models-list row may override both its ID-based family and the
		// provider default via `owned_by`. Defer ambiguous timeout validation until
		// discovery supplies that metadata; applying the override validates the
		// resolved model API before it can take effect.
		const deferTimeoutValidation =
			!configuredModel &&
			effectiveDiscovery?.type === "openai-models-list" &&
			discoveryTimeoutApi === undefined &&
			bundledModelApi === undefined;
		const effectiveApi =
			configuredModel?.api ??
			(configuredModel ? config.api : undefined) ??
			discoveryApi ??
			bundledModelApi ??
			config.api;
		const effectiveTimeoutApi =
			configuredModel?.api ??
			(configuredModel ? config.api : undefined) ??
			discoveryTimeoutApi ??
			bundledModelApi ??
			(deferTimeoutValidation
				? undefined
				: (config.api ?? (config.openaiCompat ? "openai-completions" : undefined)));
		if (override.compat?.supportsResponsesSessionAffinity !== undefined) {
			assertResponsesSessionAffinitySupported(
				providerName,
				effectiveApi,
				config.baseUrl,
				`modelOverrides ${modelId} "compat.supportsResponsesSessionAffinity"`,
			);
		}
		if (override.streamIdleTimeoutMs !== undefined) {
			if (effectiveTimeoutApi) {
				assertRequestTransformSupportedForModelApi(
					providerName,
					modelId,
					effectiveTimeoutApi,
					'modelOverrides "streamIdleTimeoutMs"',
				);
			} else if (!deferTimeoutValidation) {
				assertRequestTransformSupportedForKnownProvider(
					providerName,
					`modelOverrides ${modelId} "streamIdleTimeoutMs"`,
				);
			}
		}
		if (!override.requestTransform) continue;
		if (effectiveApi) {
			assertRequestTransformSupportedForModelApi(
				providerName,
				modelId,
				effectiveApi,
				'modelOverrides "requestTransform"',
			);
		} else {
			assertRequestTransformSupportedForKnownProvider(providerName, 'modelOverrides "requestTransform"');
		}
	}
	if (config.requestTransform) {
		if (config.api && !isRequestTransformApi(config.api)) {
			throw new Error(
				`Provider ${providerName}: "requestTransform" is only supported with openai-completions or openai-responses APIs.`,
			);
		}
		if (!config.api && models.length === 0) {
			assertRequestTransformSupportedForKnownProvider(providerName, '"requestTransform"');
		}
	}
	if (config.streamIdleTimeoutMs !== undefined) {
		const bundledApis = getKnownProviderApis(providerName);
		const hasCompatibleBundledApi = [...bundledApis].some(isRequestTransformApi);
		const hasCompatibleModelApi = models.some(model => {
			const api = model.api ?? config.api;
			return api !== undefined && isRequestTransformApi(api);
		});
		const hasCompatibleDiscoveryApi =
			config.openaiCompat !== undefined ||
			(config.discovery !== undefined &&
				((configuredApi !== undefined && isRequestTransformApi(configuredApi)) ||
					Object.values(config.discovery.apiByModelPrefix ?? {}).some(isRequestTransformApi)));
		const implicitDiscoveryApi =
			(config.api as Api | undefined) ??
			dominantOpenAIFamilyModelApi(models) ??
			(config.openaiCompat ? "openai-completions" : undefined);
		const implicitDiscoveryBaseUrl = config.baseUrl ?? resolveProviderBaseUrlFromEnv(providerName);
		const hasCompatibleImplicitDiscoveryApi =
			!config.discovery &&
			!config.disableImplicitDiscovery &&
			(config.openaiCompat !== undefined ||
				(providerName !== "vllm" &&
					providerName !== "sglang" &&
					implicitDiscoveryApi !== undefined &&
					isOpenAIFamilyApi(implicitDiscoveryApi) &&
					implicitDiscoveryBaseUrl !== undefined));
		const hasCompatibleDiscoveryRoute = hasCompatibleDiscoveryApi || hasCompatibleImplicitDiscoveryApi;
		if (models.length > 0) {
			if (!hasCompatibleModelApi && !hasCompatibleBundledApi && !hasCompatibleDiscoveryRoute) {
				throw new Error(
					`Provider ${providerName}: "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs.`,
				);
			}
		} else {
			if (!hasCompatibleBundledApi && !hasCompatibleDiscoveryRoute) {
				if (bundledApis.size > 0) {
					assertStreamIdleTimeoutSupportedForKnownProvider(providerName, '"streamIdleTimeoutMs"');
				} else if (configuredApi) {
					if (!isRequestTransformApi(configuredApi)) {
						throw new Error(
							`Provider ${providerName}: "streamIdleTimeoutMs" is only supported with openai-completions or openai-responses APIs.`,
						);
					}
				} else {
					assertStreamIdleTimeoutSupportedForKnownProvider(providerName, '"streamIdleTimeoutMs"');
				}
			}
		}
	}

	for (const modelDef of models) {
		if (!hasProviderApi && !modelDef.api) {
			throw new Error(
				mode === "runtime-register"
					? `Provider ${providerName}, model ${modelDef.id}: no "api" specified.`
					: `Provider ${providerName}, model ${modelDef.id}: no "api" specified. Set at provider or model level.`,
			);
		}
		if (!modelDef.id) {
			throw new Error(`Provider ${providerName}: model missing "id"`);
		}
		const effectiveApi = modelDef.api ?? config.api;
		if (modelDef.streamIdleTimeoutMs !== undefined && effectiveApi) {
			assertRequestTransformSupportedForModelApi(
				providerName,
				modelDef.id,
				effectiveApi,
				'model "streamIdleTimeoutMs"',
			);
		}
		const modelCompat = modelDef.compat;
		if (modelCompat && "supportsResponsesSessionAffinity" in modelCompat) {
			assertResponsesSessionAffinitySupported(
				providerName,
				effectiveApi,
				modelDef.baseUrl ?? config.baseUrl,
				`model ${modelDef.id} "compat.supportsResponsesSessionAffinity"`,
			);
		}
		if (config.requestTransform && effectiveApi) {
			assertRequestTransformSupportedForModelApi(
				providerName,
				modelDef.id,
				effectiveApi,
				'provider "requestTransform"',
			);
		}
		if (modelDef.requestTransform && effectiveApi) {
			assertRequestTransformSupportedForModelApi(
				providerName,
				modelDef.id,
				effectiveApi,
				'model "requestTransform"',
			);
		}
		if (mode === "models-config") {
			if (modelDef.contextWindow !== undefined && modelDef.contextWindow <= 0) {
				throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid contextWindow`);
			}
			if (modelDef.maxTokens !== undefined && modelDef.maxTokens <= 0) {
				throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid maxTokens`);
			}
		}
	}
}

export function validateModelsConfig(config: ModelsConfig): void {
	for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
		validateProviderConfiguration(
			providerName,
			{
				baseUrl: providerConfig.baseUrl,
				headers: providerConfig.headers,
				apiKey: providerConfig.apiKey,
				apiKeyEnv: providerConfig.apiKeyEnv,
				credential: providerConfig.credential,
				api: providerConfig.api as Api | undefined,
				transport: providerConfig.transport,
				auth: (providerConfig.auth ?? "apiKey") as ProviderAuthMode,
				discovery: providerConfig.discovery as ProviderDiscovery | undefined,
				disableImplicitDiscovery: providerConfig.disableImplicitDiscovery,
				compat: providerConfig.compat,
				requestTransform: providerConfig.requestTransform,
				disableStrictTools: providerConfig.disableStrictTools,
				cacheRetention: providerConfig.cacheRetention,
				streamIdleTimeoutMs: providerConfig.streamIdleTimeoutMs,
				openaiCompat: providerConfig.openaiCompat,
				modelOverrides: providerConfig.modelOverrides,
				models: (providerConfig.models ?? []) as ProviderValidationModel[],
			},
			"models-config",
		);
	}
}

// Importing the registry must not migrate the default agent directory during preflight.
export const ModelsConfigFile = new ConfigFile<ModelsConfig>(
	"models",
	ModelsConfigSchema,
	undefined,
	"on-load",
).withValidation("models", validateModelsConfig);

function parseModelsConfigSnapshot(snapshot: { path: string; text: string | null }): LoadResult<ModelsConfig> {
	if (snapshot.text === null) return { status: "not-found" };
	try {
		const content = snapshot.text.trim();
		let raw: unknown;
		if (snapshot.path.endsWith(".json") || snapshot.path.endsWith(".jsonc")) {
			raw = JSONC.parse(content);
		} else if (snapshot.path.endsWith(".yml") || snapshot.path.endsWith(".yaml")) {
			raw = YAML.parse(content);
		} else {
			throw new Error(`Invalid config file path: ${snapshot.path}`);
		}
		const parsed = ModelsConfigSchema.safeParse(raw);
		if (!parsed.success) {
			return {
				status: "error",
				error: new ConfigError(
					"models",
					parsed.error.issues.slice(0, 50).map(issue => ({
						instancePath: issue.path.length === 0 ? "" : `/${issue.path.map(String).join("/")}`,
						message: issue.message,
					})),
				),
			};
		}
		try {
			validateModelsConfig(parsed.data);
		} catch (error) {
			return {
				status: "error",
				error:
					error instanceof ConfigError
						? error
						: new ConfigError("models", undefined, { err: error, stage: "Validate(models)" }),
			};
		}
		return { status: "ok", value: parsed.data };
	} catch (error) {
		return {
			status: "error",
			error: new ConfigError("models", undefined, { err: error, stage: "Unexpected" }),
		};
	}
}

/**
 * Resolve the effective Anthropic credential destination from the models config
 * (explicit provider baseUrl precedence) with the trusted environment and bundled default fallback.
 * Model-level Anthropic endpoints must share that destination's origin, matching
 * `ModelRegistry.getCredentialBaseUrl()`; otherwise no provider-wide credential can serve them.
 */
export function resolveEffectiveAnthropicCredentialBaseUrl(modelsPath?: string): string | undefined {
	const configFile = ModelsConfigFile.relocate(
		modelsPath ? absoluteConfigPath(modelsPath) : path.join(getAgentDir(), "models.yml"),
		"readonly",
	);
	const loaded = configFile.tryLoad();
	const anthropicConfig = loaded.status === "ok" ? loaded.value.providers?.anthropic : undefined;
	const configuredBaseUrl = anthropicConfig?.baseUrl?.trim();
	const compatBaseUrl = anthropicConfig?.openaiCompat?.baseUrl?.trim();
	const effectiveBaseUrl =
		configuredBaseUrl ??
		(compatBaseUrl ? normalizeLocalOpenAICompatBaseUrl(compatBaseUrl) : undefined) ??
		resolveProviderBaseUrlFromEnv("anthropic") ??
		"https://api.anthropic.com";
	if (anthropicConfig?.models?.length) {
		try {
			const base = new URL(effectiveBaseUrl);
			for (const model of anthropicConfig.models) {
				if (model.baseUrl === undefined) continue;
				const destination = new URL(model.baseUrl);
				if (destination.protocol !== base.protocol || destination.origin !== base.origin) return undefined;
			}
		} catch {
			return undefined;
		}
	}
	return effectiveBaseUrl;
}

/** Provider override config (baseUrl, headers, apiKey, compat, transport) without custom models */
interface ProviderOverride {
	api?: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	apiKey?: string;
	authHeader?: boolean;
	compat?: Model<Api>["compat"];
	transport?: Model<Api>["transport"];
	requestTransform?: ModelRequestTransform;
	cacheRetention?: CacheRetention;
	streamIdleTimeoutMs?: number;
	isOAuth?: boolean;
}

function hasMatchingRegistryTransport(left: Model<Api>, right: Model<Api> | ProviderOverride): boolean {
	return (
		left.baseUrl === right.baseUrl &&
		isDeepStrictEqual(left.headers, right.headers) &&
		left.transport === right.transport &&
		isDeepStrictEqual(left.requestTransform, right.requestTransform) &&
		left.cacheRetention === right.cacheRetention &&
		left.isOAuth === right.isOAuth
	);
}

function commonRegistryTransportCompat(models: readonly Model<Api>[]): Model<Api>["compat"] | undefined {
	if (models.length === 0) return undefined;
	const records = models.map(model => model.compat as Record<string, unknown> | undefined);
	const keys = new Set(records.flatMap(record => (record ? Object.keys(record) : [])));
	const common: Record<string, unknown> = {};
	for (const key of keys) {
		const value = records[0]?.[key];
		if (records.every(record => record !== undefined && isDeepStrictEqual(record[key], value))) common[key] = value;
	}
	return Object.keys(common).length > 0 ? (common as Model<Api>["compat"]) : undefined;
}

function registryModelMetadataWithoutApiSpecificFields(model: Model<Api>): Partial<Model<Api>> {
	const metadata: Partial<Model<Api>> = {
		name: model.name,
		cost: model.cost,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
	if (model.streamIdleTimeoutMs !== undefined) metadata.streamIdleTimeoutMs = model.streamIdleTimeoutMs;
	if (model.longContextPricing !== undefined) metadata.longContextPricing = model.longContextPricing;
	if (model.longContextPricingTiers !== undefined) metadata.longContextPricingTiers = model.longContextPricingTiers;
	if (model.premiumMultiplier !== undefined) metadata.premiumMultiplier = model.premiumMultiplier;
	if (model.priority !== undefined) metadata.priority = model.priority;
	if (model.contextPromotionTarget !== undefined) metadata.contextPromotionTarget = model.contextPromotionTarget;
	return metadata;
}

/**
 * Lowercased lookup keys for a model catalog, so selector resolution is a set
 * lookup instead of a scan that re-lowercases every model id per selector.
 */
export interface RegistrySelectorIndex {
	/** `id` and `provider/id`. */
	exact: ReadonlySet<string>;
	/** `id` alone. */
	ids: ReadonlySet<string>;
	/** Model ids per provider, for parsed `provider/id` selectors (nested, so no delimiter can collide). */
	providerIds: ReadonlyMap<string, ReadonlySet<string>>;
	/** Every `/`-delimited suffix of each id (`a/b/c` → `b/c`, `c`). */
	idSuffixes: ReadonlySet<string>;
}

export function createRegistrySelectorIndex(models: readonly Model<Api>[]): RegistrySelectorIndex {
	const exact = new Set<string>();
	const ids = new Set<string>();
	const providerIds = new Map<string, Set<string>>();
	const idSuffixes = new Set<string>();
	for (const model of models) {
		const id = model.id.toLowerCase();
		const provider = model.provider.toLowerCase();
		ids.add(id);
		exact.add(id);
		exact.add(`${provider}/${id}`);
		let providerModelIds = providerIds.get(provider);
		if (!providerModelIds) {
			providerModelIds = new Set<string>();
			providerIds.set(provider, providerModelIds);
		}
		providerModelIds.add(id);
		for (let slash = id.indexOf("/"); slash !== -1; slash = id.indexOf("/", slash + 1)) {
			idSuffixes.add(id.slice(slash + 1));
		}
	}
	return { exact, ids, providerIds, idSuffixes };
}

export function registrySelectorResolvesToModel(selector: string, index: RegistrySelectorIndex): boolean {
	const normalizedSelector = selector.trim().toLowerCase();
	if (index.exact.has(normalizedSelector)) return true;
	const suffix = splitSelectorThinkingSuffix(normalizedSelector);
	const baseSelector = suffix.thinkingLevel === undefined ? normalizedSelector : suffix.selector;
	const parsed = parseModelString(baseSelector);
	if (parsed) return index.providerIds.get(parsed.provider)?.has(parsed.id) ?? false;
	return index.ids.has(baseSelector) || index.idSuffixes.has(baseSelector);
}

function filterMaterializedRegistryProfiles(
	profiles: ReadonlyMap<string, ModelProfileDefinition>,
	models: readonly Model<Api>[],
	dynamicProviders: ReadonlySet<string>,
): Map<string, ModelProfileDefinition> {
	const filtered = new Map<string, ModelProfileDefinition>();
	const index = createRegistrySelectorIndex(models);
	for (const [name, profile] of profiles) {
		if (
			profile.source === "registry" &&
			Object.values(profile.modelMapping).some(selectorValue => {
				const selectors = normalizeModelSelectorValue(selectorValue);
				return (
					selectors.length > 0 &&
					!selectors.some(selector => {
						if (registrySelectorResolvesToModel(selector, index)) return true;
						const suffix = splitSelectorThinkingSuffix(selector);
						const parsed = parseModelString(suffix.thinkingLevel ? suffix.selector : selector);
						return parsed !== undefined && dynamicProviders.has(parsed.provider);
					})
				);
			})
		) {
			continue;
		}
		filtered.set(name, profile);
	}
	return filtered;
}
type SpecialProviderDescriptor = {
	providerId: string;
	discoveryBaseUrl: string;
	resolveKey: (value: string | undefined) => string | undefined;
	resolveProjectId?: (key: string, rawValue: string | undefined) => string | undefined;
	createOptions: (key: string | undefined, projectId?: string) => ModelManagerOptions<Api>;
};

const PROVIDER_BASE_URL_ENV_ALIASES: Record<string, readonly string[]> = {
	anthropic: ["ANTHROPIC_BASE_URL"],
	google: ["GOOGLE_BASE_URL", "GEMINI_BASE_URL"],
	"google-vertex": ["GOOGLE_VERTEX_BASE_URL", "GOOGLE_BASE_URL", "GEMINI_BASE_URL"],
	openai: ["OPENAI_BASE_URL"],
};

export function modelCredentialBaseUrl(model: Model<Api>): string {
	if (model.provider === "openai" && model.baseUrl === "") return resolveOpenAIProviderBaseUrl("", "api_key");
	return model.baseUrl;
}

function getProviderBaseUrlEnvKeys(provider: string): string[] {
	const normalized = provider
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
	const providerKey = normalized ? `${normalized}_BASE_URL` : undefined;
	const keys = [...(PROVIDER_BASE_URL_ENV_ALIASES[provider] ?? [])];
	if (providerKey && !keys.includes(providerKey)) {
		keys.push(providerKey);
	}
	return keys;
}

/**
 * Provider base URL from the environment, trusted sources only.
 *
 * The result is baked into the provider override and reaches `model.baseUrl`,
 * which the provider resolvers use as the request endpoint that carries the
 * provider credential. `$env` (and therefore `$pickenv`) merges the caller's
 * `cwd/.env`, so reading it there would let repository content redirect
 * authenticated traffic for any provider — including re-admitting a redirect
 * that the provider-level resolvers already reject. Resolve it the same way
 * provider credentials are: launching shell plus GJC/user-owned `.env` files,
 * never the project `.env`.
 */
function resolveProviderBaseUrlFromEnv(provider: string): string | undefined {
	const baseUrl = $pickCredentialEnv(...getProviderBaseUrlEnvKeys(provider));
	if (provider === "rapid-mlx" && baseUrl) return resolveLoopbackOpenAIBaseUrl(baseUrl, "http://localhost:8000/v1");
	return provider === "omlx" && baseUrl ? resolveLoopbackOpenAIBaseUrl(baseUrl, "http://127.0.0.1:8080/v1") : baseUrl;
}

function normalizeLocalOpenAICompatBaseUrl(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		const trimmed = baseUrl.replace(/\/+$/g, "");
		return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
	}
}

/**
 * Merge a freshly discovered model with the matching bundled/configured entry
 * (or a runtime provider override when no bundled entry exists).
 *
 * `baseUrl` resolution priority:
 *   1. User-set `providerOverride.baseUrl` (explicit override in models.json)
 *   2. Discovered baseUrl (xiaomi `tp-` token-plan keys resolve to
 *      `token-plan-sgp.xiaomimimo.com` at discovery time)
 *   3. Existing bundled baseUrl (the host baked into `models.json`)
 *
 * Without (1), the user's override would lose to discovery; without (2)
 * preferred over (3), the bundled `api.xiaomimimo.com` would shadow the
 * tp- token-plan host and produce 401s on the first stream call.
 * See `xiaomi-tp-discovery-merge.test.ts` and the `refresh()` baseUrl-override
 * regression in `model-registry.test.ts`.
 */
export function mergeDiscoveredModel<TApi extends Api>(
	model: Model<TApi>,
	existing: Model<Api> | undefined,
	providerOverride?: Pick<
		ProviderOverride,
		"baseUrl" | "headers" | "transport" | "requestTransform" | "cacheRetention" | "streamIdleTimeoutMs"
	>,
): Model<TApi> {
	if (existing) {
		const streamIdleTimeoutMs =
			model.streamIdleTimeoutMs ??
			(isRequestTransformApi(model.api)
				? (existing.streamIdleTimeoutMs ?? providerOverride?.streamIdleTimeoutMs)
				: undefined);
		return {
			...model,
			baseUrl: providerOverride?.baseUrl ?? model.baseUrl ?? existing.baseUrl,
			headers: mergeCaseInsensitiveHeaders(existing.headers, model.headers),
			requestTransform: mergeRequestTransform(
				mergeRequestTransform(existing.requestTransform, model.requestTransform),
				providerOverride?.requestTransform,
			),
			cacheRetention: model.cacheRetention ?? existing.cacheRetention ?? providerOverride?.cacheRetention,
			...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
		};
	}
	if (providerOverride) {
		const streamIdleTimeoutMs =
			model.streamIdleTimeoutMs ??
			(isRequestTransformApi(model.api) ? providerOverride.streamIdleTimeoutMs : undefined);
		return {
			...model,
			baseUrl: providerOverride.baseUrl ?? model.baseUrl,
			headers: mergeCaseInsensitiveHeaders(model.headers, providerOverride.headers),
			...(providerOverride.transport !== undefined ? { transport: providerOverride.transport } : {}),
			requestTransform: mergeRequestTransform(model.requestTransform, providerOverride.requestTransform),
			...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
		};
	}
	return model;
}

interface DiscoveryProviderConfig {
	provider: string;
	api: Api;
	baseUrl?: string;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	requestTransform?: ModelRequestTransform;
	cacheRetention?: CacheRetention;
	discovery: ProviderDiscovery;
	optional?: boolean;
	/** Set only by the registry's own implicit Rapid-MLX probe, never by models.json. */
	implicitProbe?: boolean;
}

const REUSABLE_DISCOVERY_HEADER_NAMES = new Set([
	"accept",
	"content-type",
	"openai-organization",
	"openai-project",
	"x-organization-id",
	"x-project-id",
	"x-routing-id",
	"x-tenant-id",
	"x-workspace-id",
]);

function isSensitiveDiscoveryHeader(name: string): boolean {
	// Persist values only for a small, audited set of request-shaping headers.
	// Unknown headers fail closed because their semantics cannot be inferred from
	// their names (for example, CF-Access-Jwt-Assertion carries a credential).
	return !REUSABLE_DISCOVERY_HEADER_NAMES.has(name.toLowerCase());
}

/**
 * Whether this Rapid-MLX probe describes an endpoint the operator selected or
 * one the registry volunteered to probe.
 *
 * The implicit probe requires a Rapid-MLX-native field before publishing a row,
 * while an explicit `discovery.type: rapid-mlx` entry is trusted as written. The
 * admission policy is part of the cache provenance below: a row admitted under
 * one policy (notably bare vLLM rows admitted by an operator's explicit
 * selection) must not be reused by the other, because cache reuse skips the
 * admission check entirely.
 */
function rapidMlxAdmissionPolicy(providerConfig: DiscoveryProviderConfig): "identity-required" | "operator-selected" {
	return providerConfig.implicitProbe === true ? "identity-required" : "operator-selected";
}

function isImpactRelayEndpoint(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const url = new URL(baseUrl);
		const pathname = url.pathname.replace(/\/+$/g, "");
		return (
			url.origin === "https://api.impact-relay.com" &&
			url.username === "" &&
			url.password === "" &&
			(pathname === "" || pathname === "/v1") &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

function usesImpactRelayCatalog(providerConfig: DiscoveryProviderConfig): boolean {
	// Explicit catalogFormat survives provider renames. A manually configured
	// canonical endpoint is accepted too, but the provider ID alone is not
	// evidence of the Impact Relay catalog format.
	return providerConfig.discovery.catalogFormat === "impact-relay" || isImpactRelayEndpoint(providerConfig.baseUrl);
}

// v2 adds chat-only endpoint-type admission to the models-list parser. Live
// discovery filters wire rows, but cached Models cannot be re-admitted, so
// bumping the policy invalidates base-version caches that may contain
// media- or embedding-only rows.
// v3 adds withdrawal evidence to the cache reuse contract. A still-running v2
// process can rewrite the shared row without `withheld_model_ids` under the
// same provider identity, so v2 provenance must not be mistaken for current
// withdrawal-aware evidence by fresh or authoritative cache reuse.
const MODELS_LIST_METADATA_PARSER_VERSION = "advertised-metadata-v3";
/**
 * Parser policies of the releases that stored API keys without an endpoint: none up to v0.23, then v2
 * in v0.24.0 and v0.24.1. Used only to recognize the catalogs those releases saved.
 */
const LEGACY_MODELS_LIST_METADATA_PARSER_VERSIONS = [null, "advertised-metadata-v2"] as const;

function usesModelsListDiscovery(providerConfig: DiscoveryProviderConfig): boolean {
	const type = providerConfig.discovery.type;
	return (
		type === "openai-models-list" ||
		type === "lm-studio" ||
		type === "omlx" ||
		type === "rapid-mlx" ||
		type === "vllm" ||
		type === "sglang"
	);
}

// Catalog formats whose wire rows need policy-only admission signals: a cached
// Model cannot be re-admitted, so offline refreshes must prove current provenance
// and authoritative refreshes replace the provider's discovered catalog.
function usesStrictCatalogFormat(providerConfig: DiscoveryProviderConfig): boolean {
	const format = providerConfig.discovery.catalogFormat;
	return format === "kunavo" || format === "aigrow" || format === "aiapi-network";
}

// Providers whose bundled catalog is only a fallback for a configured gateway:
// once authoritative `/models` discovery reports a catalog, models the gateway did
// not report are hidden. Explicit configured/runtime/registry models stay.
const BUNDLED_FALLBACK_DISCOVERY_PROVIDERS: ReadonlySet<string> = new Set(["litellm"]);

/**
 * Credential-safe fingerprint of the effective configured-discovery request
 * identity: non-secret credential evidence, normalized endpoint, effective
 * request headers (config plus runtime overrides, lowercased and sorted), and
 * the semantic request-shape fields (discovery type, provider api, per-prefix
 * api routing, models.dev catalog key). A
 * published cache row is only trusted while this fingerprint is unchanged, so
 * a tenant/project header change (or any other request-shape change)
 * invalidates the authoritative catalog instead of silently serving the old
 * context's models. Configurations containing secret-bearing headers are not
 * fingerprinted or persisted at all because an unsalted digest would permit
 * offline guessing of low-entropy values.
 */
function fingerprintConfiguredDiscoveryRequestShape(
	providerConfig: DiscoveryProviderConfig,
	authEvidence: string,
	endpoint: string,
	metadataParserPolicy: string | null = MODELS_LIST_METADATA_PARSER_VERSION,
): string | undefined {
	const sortEntries = (record: Record<string, string> | undefined) =>
		Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	try {
		const parsed = new URL(providerConfig.baseUrl ?? "");
		if (parsed.username || parsed.password || parsed.search) return undefined;
	} catch {
		return undefined;
	}
	if (Object.keys(providerConfig.headers ?? {}).some(isSensitiveDiscoveryHeader)) return undefined;
	// Generic models-list parsers and admission (advertised pricing,
	// supports_reasoning, endpoint types, and modalities) run on wire rows only,
	// and a cached Model cannot be re-derived, so version the parser policy to
	// invalidate base-version caches on upgrade.
	const usesModelsListMetadata = usesModelsListDiscovery(providerConfig);
	const context = JSON.stringify({
		authEvidence,
		endpoint,
		headers: sortEntries(providerConfig.headers).map(([name, value]) => [name.toLowerCase(), value]),
		discoveryType: providerConfig.discovery.type,
		api: providerConfig.api,
		apiByModelPrefix: sortEntries(providerConfig.discovery.apiByModelPrefix),
		modelsDevProvider: providerConfig.discovery.modelsDevProvider ?? "",
		...(usesModelsListMetadata && metadataParserPolicy !== null ? { metadataParserPolicy } : {}),
		// Older relay catalogs used reference or zero prices and skipped relay image detection.
		...(usesImpactRelayCatalog(providerConfig) ? { catalogPolicy: "impact-relay-v1" } : {}),
		...(providerConfig.discovery.catalogFormat === "kunavo" ? { kunavoCatalog: "chat-v2" } : {}),
		...(providerConfig.discovery.catalogFormat === "aigrow" ? { aigrowCatalog: "text-v1" } : {}),
		...(providerConfig.discovery.catalogFormat === "aiapi-network" ? { aiapiCatalog: "text-v1" } : {}),
		...(providerConfig.discovery.outputModalities
			? { outputModalities: [...providerConfig.discovery.outputModalities].sort() }
			: {}),
		...(providerConfig.discovery.inputModalities
			? { inputModalities: [...providerConfig.discovery.inputModalities].sort() }
			: {}),
		// Rapid-MLX publication depends on the admission policy above; keep it in
		// the key so a cache written under one policy is not reusable under the
		// other without re-running admission.
		...(providerConfig.discovery.type === "rapid-mlx"
			? { rapidMlxAdmission: rapidMlxAdmissionPolicy(providerConfig) }
			: {}),
	});
	return crypto.createHash("sha256").update("gajae:model-discovery-provenance\0").update(context).digest("hex");
}

/**
 * Descriptor discovery provenance predates the reciprocal Rapid-MLX identity
 * guard. A cached vLLM/SGLang catalog written before it could carry rows the
 * current admission rule refuses, and cache reuse skips admission, so tag the
 * provenance and invalidate those rows once on the first refresh after upgrade.
 */
const RAPID_MLX_IDENTITY_GUARD_VERSION = "rapid-mlx-identity-v1";

function localIdentityGuardVersion(providerId: string, endpoint: string): string | undefined {
	if (providerId !== "vllm" && providerId !== "sglang") return undefined;
	try {
		if (!isDirectLoopbackEndpointUrl(new URL(endpoint))) return undefined;
	} catch {
		return undefined;
	}
	return RAPID_MLX_IDENTITY_GUARD_VERSION;
}

/**
 * Base-version Venice provenance (before `venice-discovery-metadata-v1`).
 * This is only used to admit a same-context prior cache row as stale fallback
 * when the upgrade refresh fails; it is never written or treated as current.
 */
function fingerprintLegacyVeniceDiscoveryProvenance(
	authEvidence: string,
	endpoint: string,
	projectId?: string,
): string | undefined {
	try {
		const parsed = new URL(endpoint);
		if (parsed.username || parsed.password || parsed.search) return undefined;
	} catch {
		return undefined;
	}
	return crypto
		.createHash("sha256")
		.update("gajae:model-discovery-provenance\0")
		.update(
			JSON.stringify({
				authEvidence,
				endpoint,
				...(projectId !== undefined ? { projectId } : {}),
			}),
		)
		.digest("hex");
}

function fingerprintDescriptorDiscoveryProvenance(
	providerId: string,
	authEvidence: string,
	endpoint: string,
	projectId?: string,
	copilotAccount?: { rowId: number; host: string },
): string | undefined {
	try {
		const parsed = new URL(endpoint);
		if (parsed.username || parsed.password || parsed.search) return undefined;
	} catch {
		return undefined;
	}
	// Previous Copilot snapshots may contain non-chat rows and inherited efforts.
	// Base Venice snapshots predate model_spec reasoning and completion-limit mapping.
	const discoveryIdentity =
		providerId === "github-copilot"
			? "copilot-chat-inventory-v1"
			: providerId === "venice"
				? "venice-discovery-metadata-v1"
				: undefined;
	const localIdentityGuard = localIdentityGuardVersion(providerId, endpoint);
	return crypto
		.createHash("sha256")
		.update("gajae:model-discovery-provenance\0")
		.update(
			JSON.stringify({
				authEvidence,
				endpoint,
				...(projectId !== undefined ? { projectId } : {}),
				...(discoveryIdentity !== undefined ? { discoveryIdentity, copilotAccount } : {}),
				...(localIdentityGuard !== undefined ? { localIdentityGuard } : {}),
			}),
		)
		.digest("hex");
}

export interface CanonicalModelQueryOptions {
	availableOnly?: boolean;
	candidates?: readonly Model<Api>[];
	/** Stable session identity used to keep a canonical variant sticky within a session. */
	sessionId?: string;
	/** Credential-selection session used to classify effective provider auth. Defaults to sessionId. */
	credentialSessionId?: string;
}

/** One canonical record with its winning variant resolved, from a batch query. */
export interface CanonicalModelSelection {
	record: CanonicalModelRecord;
	model: Model<Api> | undefined;
}

/** Result of loading custom models from models.json */
interface CustomModelsResult {
	models?: CustomModelOverlay[];
	overrides?: Map<string, ProviderOverride>;
	modelOverrides?: Map<string, Map<string, ModelOverride>>;
	keylessProviders?: Set<string>;
	discoverableProviders?: DiscoveryProviderConfig[];
	configuredProviders?: Set<string>;
	equivalence?: ModelEquivalenceConfig;
	modelBindings?: NonNullable<ModelsConfig["modelBindings"]>;
	profiles?: ModelsConfig["profiles"];
	error?: ConfigError;
	found: boolean;
}

type OllamaDiscoveredModelMetadata = {
	reasoning: boolean;
	input: ("text" | "image")[];
	supportsTools: boolean;
	contextWindow?: number;
};

type LlamaCppDiscoveredServerMetadata = {
	contextWindow?: number;
	input?: ("text" | "image")[];
};

/**
 * Resolve an API key config value to an actual key.
 * Checks environment variable first, then treats as literal.
 */
export function resolveApiKeyConfig(keyConfig: string): string | undefined {
	const envValue = Bun.env[keyConfig];
	if (envValue) return envValue;
	return keyConfig;
}

function resolveApiKeyEnvConfig(envKey: string | undefined): string | undefined {
	if (!envKey) return undefined;
	return $rotatingCredentialEnv(envKey);
}

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

function extractOllamaContextWindow(payload: Record<string, unknown>): number | undefined {
	const modelInfo = payload.model_info;
	if (isRecord(modelInfo)) {
		for (const [key, value] of Object.entries(modelInfo)) {
			if (key === "context_length" || key.endsWith(".context_length")) {
				const contextWindow = toPositiveNumberOrUndefined(value);
				if (contextWindow !== undefined) {
					return contextWindow;
				}
			}
		}
	}

	const parameters = payload.parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const match = parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*(?:$|\n)/m);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractLlamaCppContextWindow(payload: Record<string, unknown>): number | undefined {
	const generationSettings = payload.default_generation_settings;
	if (isRecord(generationSettings)) {
		const contextWindow = toPositiveNumberOrUndefined(generationSettings.n_ctx);
		if (contextWindow !== undefined) {
			return contextWindow;
		}
	}
	return toPositiveNumberOrUndefined(payload.n_ctx);
}

function extractLlamaCppInputCapabilities(payload: Record<string, unknown>): ("text" | "image")[] | undefined {
	const modalities = payload.modalities;
	if (!isRecord(modalities)) {
		return undefined;
	}
	return modalities.vision === true ? ["text", "image"] : ["text"];
}

function getOAuthCredentialsForProvider(authStorage: AuthStorage, provider: string): OAuthCredential[] {
	const providerEntry = authStorage.getAll()[resolveOAuthStorageProvider(provider)];
	if (!providerEntry) return [];
	const entries = Array.isArray(providerEntry) ? providerEntry : [providerEntry];
	return entries.filter((entry): entry is OAuthCredential => entry.type === "oauth");
}

/** Internal pure parser shared by discovery; exported for regression coverage. */
export function extractGoogleOAuthProjectId(value: string | undefined, accessToken: string): string | undefined {
	if (!value) return undefined;
	try {
		const parsed = JSON.parse(value) as { token?: unknown; projectId?: unknown; project_id?: unknown };
		if (typeof parsed.token !== "string" || parsed.token.trim() !== accessToken) return undefined;
		const projectId = typeof parsed.projectId === "string" ? parsed.projectId : parsed.project_id;
		return typeof projectId === "string" ? projectId.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

function resolveOAuthAccountIdForAccessToken(
	authStorage: AuthStorage,
	provider: string,
	accessToken: string,
	sessionId?: string,
	owner?: object,
): string | undefined {
	if (authStorage.getEffectiveCredentialType(provider, sessionId, owner ? { owner } : undefined) !== "oauth") {
		return undefined;
	}
	const oauthCredentials = getOAuthCredentialsForProvider(authStorage, provider);
	const matchingCredential = oauthCredentials.find(credential => credential.access === accessToken);
	if (matchingCredential) {
		return matchingCredential.accountId;
	}
	if (oauthCredentials.length === 1) {
		return oauthCredentials[0].accountId;
	}
	return undefined;
}

function mergeCompat<TBase extends object, TOverride extends object>(
	baseCompat: TBase | null | undefined,
	overrideCompat: TOverride | null | undefined,
): (TBase & TOverride) | TBase | TOverride | undefined {
	if (!baseCompat) return overrideCompat ?? undefined;
	if (!overrideCompat) return baseCompat;

	const merged: Record<string, unknown> = { ...(baseCompat as Record<string, unknown>) };
	for (const [key, overrideValue] of Object.entries(overrideCompat)) {
		const baseValue = (baseCompat as Record<string, unknown>)[key];
		merged[key] =
			isRecord(baseValue) && isRecord(overrideValue) ? mergeCompat(baseValue, overrideValue) : overrideValue;
	}
	return merged as TBase & TOverride;
}

function hasReasoningEffortMap(
	compat: Model<Api>["compat"] | undefined,
): compat is Model<Api>["compat"] & { reasoningEffortMap: Record<string, string> } {
	if (!isRecord(compat) || !("reasoningEffortMap" in compat) || !isRecord(compat.reasoningEffortMap)) return false;
	return Object.keys(compat.reasoningEffortMap).length > 0;
}

function omitReasoningEffortMap(compat: Model<Api>["compat"] | undefined): Model<Api>["compat"] | undefined {
	if (!isRecord(compat) || !("reasoningEffortMap" in compat)) return compat;
	const { reasoningEffortMap: _reasoningEffortMap, ...rest } = compat as Record<string, unknown>;
	return rest as Model<Api>["compat"];
}

function replaceReasoningEffortMap(
	compat: Model<Api>["compat"] | undefined,
	reasoningEffortMap: Record<string, string>,
): NonNullable<Model<Api>["compat"]> {
	const withoutMap = omitReasoningEffortMap(compat);
	return { ...(isRecord(withoutMap) ? withoutMap : {}), reasoningEffortMap } as NonNullable<Model<Api>["compat"]>;
}

function mergeProviderCompat(
	baseCompat: Model<Api>["compat"],
	overrideCompat: Model<Api>["compat"],
): Model<Api>["compat"] {
	const merged = mergeCompat(baseCompat, overrideCompat);
	// An explicit model-level opt-out must win over a provider-level opt-in.
	const baseAffinity =
		baseCompat && "supportsResponsesSessionAffinity" in baseCompat
			? baseCompat.supportsResponsesSessionAffinity
			: undefined;
	const overrideAffinity =
		overrideCompat && "supportsResponsesSessionAffinity" in overrideCompat
			? overrideCompat.supportsResponsesSessionAffinity
			: undefined;
	let protectedMerged = merged;
	if (baseAffinity === false && overrideAffinity !== undefined) {
		protectedMerged = { ...protectedMerged, supportsResponsesSessionAffinity: false };
	}
	const baseReasoningEffort =
		baseCompat && "supportsReasoningEffort" in baseCompat ? baseCompat.supportsReasoningEffort : undefined;
	const overrideReasoningEffort =
		overrideCompat && "supportsReasoningEffort" in overrideCompat
			? overrideCompat.supportsReasoningEffort
			: undefined;
	if (baseReasoningEffort === false && overrideReasoningEffort !== undefined) {
		protectedMerged = { ...protectedMerged, supportsReasoningEffort: false };
	}
	return protectedMerged;
}

function mergeRequestTransform(
	base: ModelRequestTransform | undefined,
	override: ModelRequestTransform | undefined,
): ModelRequestTransform | undefined {
	if (!base) return override ? { ...override } : undefined;
	if (!override) return { ...base };
	return {
		...base,
		...override,
		stripHeaders: override.stripHeaders ?? base.stripHeaders,
		setHeaders: override.setHeaders ? { ...(base.setHeaders ?? {}), ...override.setHeaders } : base.setHeaders,
		extraBody:
			base.extraBody || override.extraBody
				? { ...(base.extraBody ?? {}), ...(override.extraBody ?? {}) }
				: undefined,
	};
}

function applyModelOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const result = { ...model };
	if (override.name !== undefined) result.name = override.name;
	if (override.reasoning !== undefined) result.reasoning = override.reasoning;
	if (override.thinking !== undefined) result.thinking = override.thinking as ThinkingConfig;
	if (override.input !== undefined) result.input = override.input;
	if (override.output !== undefined) result.output = override.output as ("text" | "image")[];
	if (override.cacheRetention !== undefined) result.cacheRetention = override.cacheRetention;
	if (override.streamIdleTimeoutMs !== undefined) {
		if (isRequestTransformApi(model.api)) {
			result.streamIdleTimeoutMs = override.streamIdleTimeoutMs;
		} else {
			// Discovery ownership can reveal an incompatible route after config
			// validation, including while hydrating a cached model at startup.
			// Reject only this override so the otherwise-valid model stays usable.
			logger.warn("model stream idle timeout override ignored for incompatible API", {
				model: model.id,
				provider: model.provider,
				api: model.api,
			});
		}
	}
	const contextWindowOverride = toPositiveNumberOrUndefined(override.contextWindow);
	if (contextWindowOverride !== undefined) {
		result.contextWindow = contextWindowOverride;
	} else if (override.contextWindow !== undefined && !isCodexGpt56Tier({ id: model.id })) {
		// Codex-tier invalid overrides are diagnosed in #collectCodexContextWindowOverrides;
		// every other provider is diagnosed here so an ignored override is never silent.
		logger.warn("model context-window override ignored: value must be a positive finite number", {
			model: model.id,
			provider: model.provider,
			override: override.contextWindow,
		});
	}
	if (override.maxTokens !== undefined && Number.isSafeInteger(override.maxTokens) && override.maxTokens > 0) {
		result.maxTokens = override.maxTokens;
		result.maxTokensSource = "configured";
	}
	if (override.contextPromotionTarget !== undefined) result.contextPromotionTarget = override.contextPromotionTarget;
	if (override.wireModelId !== undefined) result.wireModelId = override.wireModelId;
	result.requestTransform = mergeRequestTransform(model.requestTransform, override.requestTransform);
	if (override.premiumMultiplier !== undefined) result.premiumMultiplier = override.premiumMultiplier;
	if (override.cost) {
		result.cost = {
			input: override.cost.input ?? model.cost.input,
			output: override.cost.output ?? model.cost.output,
			cacheRead: override.cost.cacheRead ?? model.cost.cacheRead,
			cacheWrite: override.cost.cacheWrite ?? model.cost.cacheWrite,
		};
		// Explicit base rates replace inherited reference/discovery tiers; keeping them
		// would bill above-threshold requests at rates the override never configured.
		result.longContextPricing = undefined;
		result.longContextPricingTiers = undefined;
	}
	if (override.headers) {
		result.headers = { ...model.headers, ...override.headers };
		const explicitAuthKey = Object.keys(override.headers).find(key => key.toLowerCase() === "authorization");
		if (explicitAuthKey !== undefined) {
			const explicitAuthValue = override.headers[explicitAuthKey];
			deleteHeaderCaseInsensitive(result.headers, "Authorization");
			result.headers[explicitAuthKey] = explicitAuthValue;
			delete (result.headers as Record<string, string> & { [GENERATED_AUTH_HEADER]?: boolean })[
				GENERATED_AUTH_HEADER
			];
		}
	}
	result.compat = mergeCompat(model.compat, override.compat);
	// Preserve endpoint-provided reasoning effort maps; skip enrichModelThinking inference
	const hasEndpointReasoningMap =
		isRecord(result.compat) &&
		"reasoningEffortMap" in result.compat &&
		result.compat.reasoningEffortMap &&
		Object.keys(result.compat.reasoningEffortMap as Record<string, unknown>).length > 0;
	return hasEndpointReasoningMap ? result : enrichModelThinking(result);
}
/**
 * Normalizes `modelOverrides` keys to lowercase so override matching is
 * case-insensitive everywhere (the Codex cap exemption is keyed by
 * `codexContextOverrideKey`, which lowercases both sides). Without this,
 * a mixed-case config key is exempted from the cap without its value ever
 * being merged into the model.
 */
function normalizeModelOverrideKeys(
	modelOverrides: Map<string, Map<string, ModelOverride>>,
): Map<string, Map<string, ModelOverride>> {
	const normalized = new Map<string, Map<string, ModelOverride>>();
	for (const [provider, perModel] of modelOverrides) {
		const perProvider = new Map<string, ModelOverride>();
		for (const [modelId, override] of perModel) {
			perProvider.set(modelId.toLowerCase(), override);
		}
		normalized.set(provider.toLowerCase(), perProvider);
	}
	return normalized;
}

interface CustomModelDefinitionLike {
	id: string;
	name?: string;
	api?: Api;
	baseUrl?: string;
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: Model<Api>["input"];
	output?: ("text" | "image")[];
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	contextPromotionTarget?: string;
	premiumMultiplier?: number;
	wireModelId?: string;
	requestTransform?: ModelRequestTransform;
	cacheRetention?: CacheRetention;
	streamIdleTimeoutMs?: number;
}

interface CustomModelBuildOptions {
	useDefaults: boolean;
}

type CustomModelOverlay = {
	id: string;
	provider: string;
	api: Api;
	baseUrl: string;
	name?: string;
	reasoning?: boolean;
	thinking?: ThinkingConfig;
	input?: Model<Api>["input"];
	output?: ("text" | "image")[];
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow?: number;
	maxTokens?: number;
	maxTokensSource?: ModelMaxTokensSource;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	contextPromotionTarget?: string;
	premiumMultiplier?: number;
	wireModelId?: string;
	requestTransform?: ModelRequestTransform;
	cacheRetention?: CacheRetention;
	streamIdleTimeoutMs?: number;
	transport?: Model<Api>["transport"];
	isOAuth?: boolean;
};

/** Overlay-declared thinking keyed by exact provider, then exact model id. */
type DeclaredThinkingIndex = Map<string, Map<string, ThinkingConfig>>;

function mergeCustomModelHeaders(
	providerHeaders: Record<string, string> | undefined,
	modelHeaders: Record<string, string> | undefined,
	authHeader: boolean | undefined,
	apiKeyConfig: string | undefined,
): Record<string, string> | undefined {
	const merged = mergeCaseInsensitiveHeaders(providerHeaders, modelHeaders);
	return mergeAuthHeader(merged, authHeader, apiKeyConfig);
}

function mergeCaseInsensitiveHeaders(
	baseHeaders: Record<string, string> | undefined,
	overrideHeaders: Record<string, string> | undefined,
): (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined {
	const merged: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseHeaders ?? {})) {
		if (key.toLowerCase() === "authorization") deleteHeaderCaseInsensitive(merged, "Authorization");
		merged[key] = value;
	}
	for (const [key, value] of Object.entries(overrideHeaders ?? {})) {
		if (key.toLowerCase() === "authorization") deleteHeaderCaseInsensitive(merged, "Authorization");
		merged[key] = value;
	}
	const baseGenerated = (baseHeaders as (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined)?.[
		GENERATED_AUTH_HEADER
	];
	const overrideGenerated = (
		overrideHeaders as (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined
	)?.[GENERATED_AUTH_HEADER];
	const survivingGenerated =
		headerValue(overrideHeaders, "Authorization") !== undefined ? overrideGenerated : baseGenerated;
	if (survivingGenerated !== undefined && headerValue(merged, "Authorization") === survivingGenerated) {
		(merged as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[GENERATED_AUTH_HEADER] =
			survivingGenerated;
	}
	return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeAuthHeader(
	headers: Record<string, string> | undefined,
	authHeader: boolean | undefined,
	apiKeyConfig: string | undefined,
): Record<string, string> | undefined {
	const nextHeaders = headers && Object.keys(headers).length > 0 ? { ...headers } : undefined;
	if (!authHeader || !apiKeyConfig || headerValue(nextHeaders, "Authorization") !== undefined) {
		return nextHeaders;
	}
	return apiKeyConfig
		? ({
				...nextHeaders,
				Authorization: `Bearer ${apiKeyConfig}`,
				[GENERATED_AUTH_HEADER]: `Bearer ${apiKeyConfig}`,
			} as Record<string, string>)
		: nextHeaders;
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
	const lowerName = name.toLowerCase();
	const key = Object.keys(headers ?? {}).find(candidate => candidate.toLowerCase() === lowerName);
	return key === undefined ? undefined : headers?.[key];
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
	const lowerName = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lowerName) delete headers[key];
	}
}

function ownsOnlyGeneratedAuthorization(headers: Record<string, string>, generated: string | undefined): boolean {
	if (generated === undefined) return false;
	const entries = Object.entries(headers).filter(([key]) => key.toLowerCase() === "authorization");
	return entries.length === 1 && entries[0]![1] === generated;
}

function deleteAuthorizationValue(headers: Record<string, string>, value: string): void {
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === "authorization" && headers[key] === value) delete headers[key];
	}
}

/**
 * Decide whether a custom-yaml model should force OAuth-style request shaping.
 * - Explicit `auth: oauth` → force on.
 * - Explicit `auth: apiKey` / `auth: none` → leave unset (auto-detect by key prefix).
 * - No `auth` specified and `api: anthropic-messages` → default on. Custom Anthropic
 *   endpoints are typically Anthropic-code-style proxies (e.g. CLIProxyAPI) that expect
 *   the cloaked request shape regardless of how the proxy itself is authenticated.
 * - Otherwise → unset.
 */
function resolveCustomModelIsOAuth(api: Api, providerAuth: ProviderAuthMode | undefined): boolean | undefined {
	if (providerAuth === "oauth") return true;
	if (providerAuth !== undefined) return undefined;
	if (api === "anthropic-messages") return true;
	return undefined;
}

function buildCustomModelOverlay(
	providerName: string,
	providerBaseUrl: string,
	providerApi: Api | undefined,
	providerHeaders: Record<string, string> | undefined,
	providerApiKey: string | undefined,
	authHeader: boolean | undefined,
	providerCompat: Model<Api>["compat"] | undefined,
	providerRequestTransform: ModelRequestTransform | undefined,
	providerAuth: ProviderAuthMode | undefined,
	providerCacheRetention: CacheRetention | undefined,
	providerTransport: Model<Api>["transport"] | undefined,
	modelDef: CustomModelDefinitionLike,
	providerStreamIdleTimeoutMs?: number,
): CustomModelOverlay | undefined {
	const api = modelDef.api ?? providerApi;
	if (!api) return undefined;
	const streamIdleTimeoutMs = isRequestTransformApi(api)
		? (modelDef.streamIdleTimeoutMs ?? providerStreamIdleTimeoutMs)
		: undefined;
	return {
		id: modelDef.id,
		provider: providerName,
		api,
		baseUrl: modelDef.baseUrl ?? providerBaseUrl,
		name: modelDef.name,
		reasoning: modelDef.reasoning,
		thinking: modelDef.thinking as ThinkingConfig | undefined,
		input: modelDef.input,
		output: modelDef.output as ("text" | "image")[] | undefined,
		cost: modelDef.cost,
		contextWindow: modelDef.contextWindow,
		maxTokens: modelDef.maxTokens,
		maxTokensSource:
			modelDef.maxTokens !== undefined && Number.isSafeInteger(modelDef.maxTokens) && modelDef.maxTokens > 0
				? "configured"
				: undefined,
		headers: mergeCustomModelHeaders(providerHeaders, modelDef.headers, authHeader, providerApiKey),
		compat: mergeCompat(providerCompat, modelDef.compat),
		requestTransform: mergeRequestTransform(providerRequestTransform, modelDef.requestTransform),
		wireModelId: modelDef.wireModelId,
		contextPromotionTarget: modelDef.contextPromotionTarget,
		premiumMultiplier: modelDef.premiumMultiplier,
		cacheRetention: modelDef.cacheRetention ?? providerCacheRetention,
		...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
		transport: providerTransport,
		isOAuth: resolveCustomModelIsOAuth(api, providerAuth),
	};
}

// Custom provider entries often front a known upstream model through a local proxy.
// Use bundled metadata for missing pricing/capability fields, but keep the custom transport.
function shouldReplaceCustomReference(existing: Model<Api> | undefined, candidate: Model<Api>): boolean {
	if (!existing) return true;
	if (candidate.contextWindow !== existing.contextWindow) {
		return candidate.contextWindow > existing.contextWindow;
	}
	if (candidate.maxTokens !== existing.maxTokens) {
		return candidate.maxTokens > existing.maxTokens;
	}
	const existingHasCachePricing = existing.cost.cacheRead > 0 || existing.cost.cacheWrite > 0;
	const candidateHasCachePricing = candidate.cost.cacheRead > 0 || candidate.cost.cacheWrite > 0;
	if (candidateHasCachePricing !== existingHasCachePricing) {
		return candidateHasCachePricing;
	}
	return existing.provider !== "openai" && candidate.provider === "openai";
}

function buildCustomReferenceMap(): Map<string, Model<Api>> {
	const references = new Map<string, Model<Api>>();
	for (const provider of getBundledProviders()) {
		for (const model of getBundledModels(provider as Parameters<typeof getBundledModels>[0])) {
			const candidate = model as Model<Api>;
			if (shouldReplaceCustomReference(references.get(candidate.id), candidate)) {
				references.set(candidate.id, candidate);
			}
		}
	}
	return references;
}

let customReferenceMap: Map<string, Model<Api>> | undefined;

function getCustomReferenceMap(): Map<string, Model<Api>> {
	customReferenceMap ??= buildCustomReferenceMap();
	return customReferenceMap;
}

function getCustomReferenceCandidateIds(modelId: string): string[] {
	const candidates = new Set<string>();
	const trimmedId = modelId.trim();
	const minimaxM = /^minimax-m(\d+(?:\.\d+)*)$/i.exec(trimmedId);
	const queue = minimaxM ? [`MiniMax-M${minimaxM[1]}`, trimmedId] : [trimmedId];
	if (minimaxM) {
		// First-class MiniMax catalogs expose canonical `MiniMax-M*` ids only,
		// but custom providers may still use lowercase wire ids. Normalize to
		// the canonical display casing so metadata inheritance keeps working.
	}
	// Namespaced wire IDs (e.g. `cline-pass/deepseek-v4-flash`) keep the full id for
	// the API request, but should still try the leaf segment against bundled
	// references so capability metadata is not silently replaced by 128K/16K defaults.
	// Only an exact leaf match in the reference map inherits; unknown leaves stay defaulted.
	const slashIndex = trimmedId.lastIndexOf("/");
	if (slashIndex >= 0 && slashIndex < trimmedId.length - 1) {
		const leafId = trimmedId.slice(slashIndex + 1).trim();
		if (leafId && leafId !== trimmedId) {
			queue.push(leafId);
		}
	}
	for (let index = 0; index < queue.length; index += 1) {
		const candidate = queue[index]?.trim();
		if (!candidate || candidates.has(candidate)) continue;
		candidates.add(candidate);

		for (const suffix of [":cloud", "-cloud"] as const) {
			if (candidate.toLowerCase().endsWith(suffix)) {
				queue.push(candidate.slice(0, -suffix.length));
			}
		}

		const colonToDash = candidate.replace(/:/g, "-");
		if (colonToDash !== candidate) {
			queue.push(colonToDash);
		}
	}
	return [...candidates];
}

function resolveCustomModelReference(modelId: string): Model<Api> | undefined {
	for (const candidate of getCustomReferenceCandidateIds(modelId)) {
		const reference = getCustomReferenceMap().get(candidate);
		if (reference) return reference;
	}
	return undefined;
}

function applyStandaloneCustomModelPolicies(model: CustomModelOverlay): CustomModelOverlay {
	if (model.contextWindow !== undefined) {
		return model;
	}
	if (model.id === "gpt-5.4" && model.provider !== "github-copilot") {
		return { ...model, contextWindow: 1_000_000 };
	}
	// Custom GPT-5.5 endpoints that are not first-party `openai-responses` are
	// typically Codex passthrough proxies (e.g. CLIProxyAPI fronting
	// chatgpt.com/backend-api/codex), where the request path enforces the 272K
	// prompt budget even though the model advertises a 1M total window.
	// Without this default the bundled reference resolves to 1M, compaction
	// never fires in time, and requests die with context_length_exceeded.
	if (model.id === "gpt-5.5" && model.api !== "openai-responses") {
		return { ...model, contextWindow: 272_000 };
	}
	return model;
}

function finalizeCustomModel(model: CustomModelOverlay, options: CustomModelBuildOptions): Model<Api> {
	const resolvedModel = options.useDefaults ? applyStandaloneCustomModelPolicies(model) : model;
	const reference = options.useDefaults ? resolveCustomModelReference(resolvedModel.id) : undefined;
	const cost =
		resolvedModel.cost ??
		reference?.cost ??
		(options.useDefaults ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : undefined);
	const input = resolvedModel.input ?? reference?.input ?? (options.useDefaults ? ["text"] : undefined);
	const output = resolvedModel.output ?? reference?.output;
	const longContextPricing = resolvedModel.cost === undefined ? reference?.longContextPricing : undefined;
	const longContextPricingTiers =
		resolvedModel.cost === undefined
			? (reference?.longContextPricingTiers ?? (longContextPricing ? [longContextPricing] : undefined))
			: undefined;
	const modelReasoningEffortMap = hasReasoningEffortMap(resolvedModel.compat);
	const referenceCompat = modelReasoningEffortMap ? omitReasoningEffortMap(reference?.compat) : reference?.compat;
	return enrichModelThinking({
		id: resolvedModel.id,
		name: resolvedModel.name ?? reference?.name ?? (options.useDefaults ? resolvedModel.id : undefined),
		api: resolvedModel.api,
		provider: resolvedModel.provider,
		baseUrl: resolvedModel.baseUrl,
		reasoning:
			resolvedModel.reasoning ??
			(modelReasoningEffortMap ? true : (reference?.reasoning ?? (options.useDefaults ? false : undefined))),
		thinking: resolvedModel.thinking ?? (modelReasoningEffortMap ? undefined : reference?.thinking),
		input: input as Model<Api>["input"],
		output: output as ("text" | "image")[] | undefined,
		cost,
		longContextPricing,
		longContextPricingTiers,
		contextWindow:
			resolvedModel.contextWindow ?? reference?.contextWindow ?? (options.useDefaults ? 128000 : undefined),
		maxTokens: resolvedModel.maxTokens ?? reference?.maxTokens ?? (options.useDefaults ? 16384 : undefined),
		maxTokensSource:
			resolvedModel.maxTokensSource ?? (reference?.maxTokensSource === "configured" ? "configured" : undefined),
		headers: resolvedModel.headers,
		compat: mergeCompat(referenceCompat, resolvedModel.compat),
		contextPromotionTarget: resolvedModel.contextPromotionTarget,
		wireModelId: resolvedModel.wireModelId,
		requestTransform: resolvedModel.requestTransform,
		cacheRetention: resolvedModel.cacheRetention ?? reference?.cacheRetention,
		...(resolvedModel.streamIdleTimeoutMs !== undefined
			? { streamIdleTimeoutMs: resolvedModel.streamIdleTimeoutMs }
			: {}),
		transport: resolvedModel.transport,
		premiumMultiplier: resolvedModel.premiumMultiplier,
		isOAuth: resolvedModel.isOAuth,
	} as Model<Api>);
}

interface SelectorCircuit {
	openUntil: number;
	consecutiveOpens: number;
	cooldownMs: number;
	/** Half-open probe lease: only `owner` may route to the selector until `leaseUntil`. */
	probe: { owner: string; leaseUntil: number } | undefined;
}

function normalizeSuppressedSelector(selector: string): string {
	const trimmed = selector.trim();
	if (!trimmed) return trimmed;
	const parsed = parseModelString(trimmed);
	if (!parsed) return trimmed;
	return `${parsed.provider}/${parsed.id}`;
}

/**
 * Picks the implicit default effort from discovered or configured levels.
 *
 * `persistent` is an opt-in long-running mode, not a reasoning depth, so it is
 * never selected implicitly: a persistent-only endpoint leaves the default
 * unset and startup stays on the ordinary path until the user asks for it.
 */
export function resolveImplicitDefaultEffort(supportedEfforts: readonly Effort[]): Effort | undefined {
	const depths = supportedEfforts.filter(effort => effort !== Effort.Persistent);
	if (depths.length === 0) return undefined;
	return depths.includes(Effort.Medium) ? Effort.Medium : depths[Math.floor(depths.length / 2)];
}

function getDisabledProviderIdsFromSettings(settingsReader: Pick<Settings, "get"> = settings): Set<string> {
	try {
		return new Set(settingsReader.get("disabledProviders"));
	} catch {
		return new Set();
	}
}

function getConfiguredProviderOrderFromSettings(settingsReader: Pick<Settings, "getGlobal"> = settings): string[] {
	try {
		const configured = settingsReader.getGlobal("modelProviderOrder");
		return Array.isArray(configured) ? configured.filter((value): value is string => typeof value === "string") : [];
	} catch {
		return [];
	}
}
interface ProviderActivityEvidence {
	staticModelIds: ReadonlySet<string>;
	staticConfigured: boolean;
	discoveryConfigured: boolean;
	implicitDiscovery: boolean;
	descriptorBacked: boolean;
	descriptorFresh: boolean;
	descriptorModelIds: ReadonlySet<string>;
	authGeneration: string;
	endpoint: string;
}

interface ConfiguredDiscoveryEvidence {
	authGeneration: string;
	configurationGeneration: number;
	endpoint: string;
	modelIds: ReadonlySet<string>;
}

interface PreservedProviderDiscovery {
	models: Model<Api>[];
	discoveryState: ProviderDiscoveryState | undefined;
	configuredEvidence: ConfiguredDiscoveryEvidence | undefined;
	descriptorEvidence:
		| {
				fresh: boolean;
				modelIds: ReadonlySet<string>;
				authGeneration: string;
				endpoint: string;
				projectId?: string;
		  }
		| undefined;
	descriptorGeneration: number | undefined;
	descriptorFetchResult: { endpoint: string; modelIds: readonly string[] } | undefined;
	providerEvidenceApiKey: string | undefined;
	credentiallessFallback: string | undefined;
	optionalAuthPreflightGeneration: number | undefined;
	activity: ProviderActivityEvidence | undefined;
}

interface ModelManagerDiscoveryOptions {
	options: ModelManagerOptions<Api>;
	authGeneration: string;
	apiKey: string | undefined;
	endpoint: string;
	endpointContainsUserinfo: boolean;
	projectId?: string;
	isCurrentContext?: () => boolean;
	credentialRowId?: number;
	credentialSessionId?: string;
}

interface BuiltInProviderDiscoveryResult {
	models: Model<Api>[];
	complete: boolean;
}

interface GoogleSessionDiscoveryCatalog {
	models: Model<Api>[];
}

interface ConfiguredDiscoveryResult {
	provider: string;
	current: boolean;
	models: Model<Api>[];
	authGeneration: string;
	configurationGeneration: number;
	endpoint: string;
	fetched: boolean;
	adoptedVerifiedCatalog?: boolean;
	clearPublishedModelIds?: readonly string[];
	withheldDiscoveredModelIds?: readonly string[];
}

type ProviderRefreshFence = (
	| { providerId: string; generation: number }
	| { generations: ReadonlyMap<string, number> }
) & {
	/** Non-target role discovery may use existing credentials but not renew them. */
	refreshOAuth?: boolean;
	recoveryProviders?: ReadonlySet<string>;
	sessionOnlyRecovery?: boolean;
	/** Only the setup commit records which configured listings still need an online probe. */
	incompleteListings?: Set<string>;
	/** Setup completion requires an actual current response, even if settings now skip the probe. */
	requiredSetupListing?: string;
};
/** A queued commit reload; `settled` never rejects, a failure is recorded instead. */
type SavedModelCommit = {
	readonly generation: number;
	pending: boolean;
	failed: boolean;
	readonly settled: Promise<void>;
};

interface StagedConfigApiKey {
	readonly apiKey: string;
	readonly envSourced: boolean;
	// The staged AuthStorage adapter needs only the first two fields; registry-owned entries
	// also track whether the key came from config, runtime registration, or both.
	readonly configSourced?: boolean;
	readonly runtimeSourced?: boolean;
	/** A literal models.yml apiKey remains applicable even when a runtime env overlay goes away. */
	readonly staticLiteral?: boolean;
}

interface StagedAuthStorageState {
	readonly authStorage: AuthStorage;
	readonly configApiKeys: Map<object, Map<string, StagedConfigApiKey>>;
}

function createStagedAuthStorage(base: AuthStorage): StagedAuthStorageState {
	const configApiKeys = new Map<object, Map<string, StagedConfigApiKey>>();
	const fallbackResolvers = new Map<object, (provider: string) => string | undefined>();
	const lookupOwner = {};
	const getConfigApiKey = (provider: string, owner: object | undefined) =>
		(owner && configApiKeys.get(owner)?.get(resolveOAuthStorageProvider(provider))) || undefined;
	const peekApiKey = async (
		provider: string,
		options?: AuthApiKeyOptions & { sessionId?: string },
	): Promise<string | undefined> => {
		if (base.hasRuntimeApiKey(provider)) return base.peekApiKey(provider, options);
		const configured = getConfigApiKey(provider, options?.owner);
		if (
			configured &&
			base.resolveEffectiveCredentialSelector(provider, options?.sessionId, options?.credentialSelector)
		) {
			throw new Error(
				`Credential selector cannot be used for ${provider} while a config API key override is active`,
			);
		}
		if (configured && !configured.envSourced) return configured.apiKey;
		if (configured?.envSourced) {
			const credentialType = base.getEffectiveCredentialType(provider, options?.sessionId, {
				owner: lookupOwner,
				credentialSelector: options?.credentialSelector,
			});
			if (credentialType !== "api_key") return configured.apiKey;
		}
		const storedKey = await base.peekApiKey(provider, { ...options, owner: lookupOwner });
		if (storedKey !== undefined) return storedKey;
		if (configured?.envSourced) return configured.apiKey;
		return (options?.owner && fallbackResolvers.get(options.owner)?.(provider)) ?? undefined;
	};
	const staged = new Proxy(base, {
		get(target, property) {
			if (property === "setConfigApiKey") {
				return (provider: string, apiKey: string, options: { envSourced?: boolean; owner?: object } = {}) => {
					if (!options.owner) return;
					const keys = configApiKeys.get(options.owner) ?? new Map<string, StagedConfigApiKey>();
					keys.set(resolveOAuthStorageProvider(provider), {
						apiKey,
						envSourced: options.envSourced === true,
					});
					configApiKeys.set(options.owner, keys);
				};
			}
			if (property === "removeConfigApiKey") {
				return (provider: string, owner?: object) => {
					if (owner) configApiKeys.get(owner)?.delete(resolveOAuthStorageProvider(provider));
				};
			}
			if (property === "clearConfigApiKeys") {
				return (owner?: object) => {
					if (owner) configApiKeys.delete(owner);
					else configApiKeys.clear();
				};
			}
			if (property === "setFallbackResolver") {
				return (resolver: (provider: string) => string | undefined, owner?: object) => {
					if (!owner) return () => {};
					fallbackResolvers.set(owner, resolver);
					return () => {
						if (fallbackResolvers.get(owner) === resolver) fallbackResolvers.delete(owner);
					};
				};
			}
			if (property === "onGenerationChanged") return () => () => {};
			if (property === "peekApiKey") return peekApiKey;
			if (property === "getApiKey")
				return (provider: string, sessionId?: string, options?: AuthApiKeyOptions) =>
					peekApiKey(provider, { ...options, sessionId });
			if (property === "hasConfigApiKey") {
				return (provider: string, owner?: object) =>
					getConfigApiKey(provider, owner) !== undefined || base.hasConfigApiKey(provider, lookupOwner);
			}
			if (property === "hasAuth") {
				return (provider: string, sessionId?: string, options?: { owner?: object }) => {
					const configured = getConfigApiKey(provider, options?.owner);
					if (configured && base.resolveEffectiveCredentialSelector(provider, sessionId)) return false;
					return configured !== undefined || base.hasAuth(provider, sessionId, { owner: lookupOwner });
				};
			}
			if (property === "hasUsableAuth") {
				return (
					provider: string,
					options?: { owner?: object; sessionId?: string; credentialSelector?: AuthCredentialSelector },
				) => {
					const configured = getConfigApiKey(provider, options?.owner);
					if (
						configured &&
						base.resolveEffectiveCredentialSelector(provider, options?.sessionId, options?.credentialSelector)
					) {
						return false;
					}
					return (
						configured !== undefined ||
						base.hasUsableAuth(provider, {
							owner: lookupOwner,
							sessionId: options?.sessionId,
							credentialSelector: options?.credentialSelector,
						})
					);
				};
			}
			if (property === "getEffectiveCredentialType") {
				return (
					provider: string,
					sessionId?: string,
					options?: { owner?: object; credentialSelector?: AuthCredentialSelector },
				) => {
					if (base.hasRuntimeApiKey(provider))
						return base.getEffectiveCredentialType(provider, sessionId, options);
					const configured = getConfigApiKey(provider, options?.owner);
					if (
						configured &&
						base.resolveEffectiveCredentialSelector(provider, sessionId, options?.credentialSelector)
					) {
						return undefined;
					}
					if (
						configured &&
						!(configured.envSourced && base.getSessionCredentialType(provider, sessionId) === "api_key")
					) {
						return "api_key";
					}
					return base.getEffectiveCredentialType(provider, sessionId, {
						owner: lookupOwner,
						credentialSelector: options?.credentialSelector,
					});
				};
			}
			if (property === "getProviderEvidenceGeneration") {
				return (provider: string, resolvedApiKey?: string, owner?: object) => {
					const configured = getConfigApiKey(provider, owner);
					const effectiveApiKey = base.hasRuntimeApiKey(provider)
						? resolvedApiKey
						: configured && !configured.envSourced
							? configured.apiKey
							: (resolvedApiKey ?? configured?.apiKey);
					return base.getProviderEvidenceGeneration(
						provider,
						effectiveApiKey,
						lookupOwner,
						configured ? { apiKey: configured.apiKey } : undefined,
					);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as AuthStorage;
	return { authStorage: staged, configApiKeys };
}

export interface ModelsConfigReloadCandidate {
	readonly valid: boolean;
	readonly changed: boolean;
	readonly diagnostics: { readonly valid: boolean; readonly errors: readonly unknown[] };
	readonly registry: ModelRegistry;
	isCurrent(): boolean;
	commit(): void;
	rollback(): void;
	finalize(): void;
}

export interface ModelRegistryDependencies extends ModelPresetRegistryDependencies {
	readonlyModelsConfig?: boolean;
	/** Static catalog reads only; this does not make refresh/auth/provider operations read-only. */
	readModelCache?: typeof readModelCache;
	/** Bound on a config commit's reload waiting for its write and active saved-model restores or dispatches. */
	commitReloadWaitTimeoutMs?: number;
}

const DEFAULT_COMMIT_RELOAD_WAIT_TIMEOUT_MS = 30_000;
const COMMIT_RELOAD_CANCELLED_MESSAGE =
	"Provider configuration reload was cancelled while waiting for active saved-model restores or dispatches to release; the saved configuration was not published to the model catalog. Retry after active requests finish.";

interface ModelRegistryInternalOptions {
	readonly configFile: ConfigFile<ModelsConfig>;
	readonly configSource: LoadResult<ModelsConfig>;
	readonly runtimeSource: ModelRegistry;
	readonly acceptedPresets: AcceptedModelPresetRegistry;
}

interface RegistryLeaseWaiter {
	readonly kind: "consumer" | "publication";
	readonly signal?: AbortSignal;
	readonly resolve: (release: () => void) => void;
	readonly reject: (reason: unknown) => void;
	settled: boolean;
	abort?: () => void;
}

const sharedFinalizedModels = new WeakMap<Model<Api>, Model<Api>>();

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
interface ModelsConfigContentKey {
	present: boolean;
	rows: string;
	profiles: string;
}

// Bounds the key of a document whose aliases repeat large scalars (an alias bomb), in UTF-16 code units.
const MODELS_CONFIG_KEY_BUDGET = 32 * 1024 * 1024;

interface ModelsConfigKeyState {
	objects: Map<object, number>;
	parts: string[];
	units: number;
}

// Charges each emitted token once, before it is kept.
function emitModelsConfigKeyToken(state: ModelsConfigKeyState, token: string): void {
	state.units += token.length;
	if (state.units > MODELS_CONFIG_KEY_BUDGET) throw new RangeError("Models config key budget exceeded");
	state.parts.push(token);
}

// Length-prefixed, so the raw string is kept as is: no escaped copy is allocated.
function emitModelsConfigKeyString(state: ModelsConfigKeyState, value: string): void {
	emitModelsConfigKeyToken(state, `s${value.length}:`);
	emitModelsConfigKeyToken(state, value);
}

// Serializes a parsed YAML value without losing what JSON would merge: map keys keep document order
// (later case-variant overrides win), non-finite numbers and -0 stay distinct from null and 0, and a
// node an alias repeats encodes as a reference to its first visit, so sharing and cycles both count.
function encodeModelsConfigValue(value: unknown, state: ModelsConfigKeyState): void {
	switch (typeof value) {
		case "undefined":
			emitModelsConfigKeyToken(state, "u");
			return;
		case "string":
			emitModelsConfigKeyString(state, value);
			return;
		case "number":
			emitModelsConfigKeyToken(state, Object.is(value, -0) ? "n-0" : `n${value}`);
			return;
		case "boolean":
			emitModelsConfigKeyToken(state, value ? "t" : "f");
			return;
		case "object": {
			if (value === null) {
				emitModelsConfigKeyToken(state, "null");
				return;
			}
			const seen = state.objects.get(value);
			if (seen !== undefined) {
				emitModelsConfigKeyToken(state, `@${seen}`);
				return;
			}
			state.objects.set(value, state.objects.size);
			if (value instanceof Date) {
				emitModelsConfigKeyToken(state, `d${value.getTime()}`);
				return;
			}
			if (Array.isArray(value)) {
				emitModelsConfigKeyToken(state, "[");
				value.forEach((item, index) => {
					if (index > 0) emitModelsConfigKeyToken(state, ",");
					encodeModelsConfigValue(item, state);
				});
				emitModelsConfigKeyToken(state, "]");
				return;
			}
			const prototype = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null)
				throw new TypeError("Unsupported models config value");
			emitModelsConfigKeyToken(state, "{");
			let first = true;
			for (const [key, item] of Object.entries(value)) {
				if (!first) emitModelsConfigKeyToken(state, ",");
				first = false;
				emitModelsConfigKeyString(state, key);
				encodeModelsConfigValue(item, state);
			}
			emitModelsConfigKeyToken(state, "}");
			return;
		}
		default:
			throw new TypeError("Unsupported models config value");
	}
}

function encodeModelsConfigKey(value: unknown): string {
	const state: ModelsConfigKeyState = { objects: new Map(), parts: [], units: 0 };
	encodeModelsConfigValue(value, state);
	return state.parts.join("");
}

// `rows` holds the catalog inputs: a missing file loads the same rows as an empty document.
// Undefined when the value has no supported encoding, exceeds the key budget, or nests past the
// stack: callers then rebuild.
function modelsConfigContentKey(
	value: ModelsConfig | undefined,
	empty: ModelsConfig,
): ModelsConfigContentKey | undefined {
	const { profiles, ...rows } = value ?? empty;
	try {
		return {
			present: value !== undefined,
			rows: encodeModelsConfigKey(rows),
			profiles: encodeModelsConfigKey(profiles ?? null),
		};
	} catch {
		return undefined;
	}
}

function sameModelsConfigContent(
	current: ModelsConfigContentKey | undefined,
	published: ModelsConfigContentKey | undefined,
): boolean {
	return (
		!!current &&
		!!published &&
		current.present === published.present &&
		current.rows === published.rows &&
		current.profiles === published.profiles
	);
}

export class ModelRegistry {
	#modelRows: Model<Api>[] = [];
	// Every row this registry has published, including rows a later refresh replaced, so a
	// handle it issued stays recognizable as its own after the row it came from is gone.
	#publishedModels = new WeakSet<Model<Api>>();
	get #models(): Model<Api>[] {
		return this.#modelRows;
	}
	set #models(models: Model<Api>[]) {
		this.#modelRows = models;
		this.#copilotFallbackRows = undefined;
		for (const model of models) this.#publishedModels.add(model);
	}
	#catalogChangeListeners: Set<() => void> = new Set();
	#canonicalIndex: CanonicalModelIndex | undefined;
	#copilotFallbackIndex: CanonicalModelIndex | undefined;
	#suspendedCanonicalSource:
		| { models: readonly Model<Api>[]; equivalence: ModelEquivalenceConfig | undefined }
		| undefined;
	#configuredCopilotModels: Model<Api>[] = [];
	#copilotFallbackRows: Model<Api>[] | undefined;
	#availableModelsCache = new Map<
		string,
		{
			models: Model<Api>[];
			disabledProviders: string;
			envFingerprint: string;
			copilotIds?: ReadonlySet<string> | null;
		}
	>();
	#googleSessionDiscoveryCatalogs = new Map<string, Map<string, GoogleSessionDiscoveryCatalog>>();
	#sessionCanonicalVariants = new Map<string, string>();
	#customProviderApiKeys: Map<string, string> = new Map();
	#customProviderApiKeyEnvNames: Map<string, string> = new Map();
	#customProviderAuthHeaders: Map<string, boolean> = new Map();
	#providerWebSearchModes: Map<string, WebSearchMode> = new Map();
	#keylessProviders: Set<string> = new Set();
	#optionalAuthProviders: Set<string> = new Set();
	#credentiallessAuthFallbackProviders: Map<string, string> = new Map();
	#storeCredentialDeclarationWarned: Set<string> = new Set();
	#pendingStoreCredentialDeclarationWarnings: Set<string> = new Set();
	#withheldStoreCredentialWarned: Set<string> = new Set();
	#providerEvidenceApiKeys: Map<string, string | undefined> = new Map();
	#providerActivity: ReadonlyMap<string, ProviderActivityEvidence> = new Map();
	#configuredProviderIds: ReadonlySet<string> = new Set();
	#configuredDiscoveryProviderIds: ReadonlySet<string> = new Set();
	/**
	 * A descriptor provider's last refresh that fetched its catalog: the address it requested
	 * (normalized, "" for the provider's default) and the model ids that response listed. Unlike
	 * {@link #descriptorDiscoveryEvidence}, never merged with bundled or cached models; a refresh that
	 * did not fetch removes it.
	 */
	#descriptorFetchResults = new Map<string, { endpoint: string; modelIds: readonly string[] }>();
	#descriptorDiscoveryEvidence = new Map<
		string,
		{
			fresh: boolean;
			modelIds: ReadonlySet<string>;
			/** Independent public metadata can be displayed without proving credential access. */
			catalogIds?: ReadonlySet<string>;
			/** Copilot subscription inventory, excluding static rows merged by the model manager. */
			subscriptionIds?: ReadonlySet<string>;
			credentialRowId?: number;
			authGeneration: string;
			endpoint: string;
			projectId?: string;
		}
	>();
	#descriptorDiscoveryGenerations = new Map<string, number>();
	#configuredDiscoveryEvidence = new Map<string, ConfiguredDiscoveryEvidence>();
	#discoveryManager = new ModelDiscoveryManager<DiscoveryProviderConfig>();
	#customModelOverlays: CustomModelOverlay[] = [];
	#providerOverrides: Map<string, ProviderOverride> = new Map();
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	#codexContextWindowOverrides: Map<string, number> = new Map();
	#equivalenceConfig: ModelEquivalenceConfig | undefined;
	#modelBindingsApplier = new ModelBindingsApplier();
	#modelProfiles: Map<string, ModelProfileDefinition> = mergeModelProfiles();
	#configError: ConfigError | undefined = undefined;
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	#modelsConfigSource: LoadResult<ModelsConfig> | undefined;
	#acceptedConfigValue: ModelsConfig | undefined;
	#acceptedModelsConfigPresent = false;
	#acceptedPresets: AcceptedModelPresetRegistry | undefined;
	#settings: Pick<Settings, "get" | "getGlobal">;
	#ownershipSettings: Pick<Settings, "commitAtomicBatchWithCurrent"> | undefined;
	readonly #authStorageConfigOwner: object;
	#ownedConfigApiKeys = new Map<string, StagedConfigApiKey>();
	#disposeAuthStorageFallbackResolver: (() => void) | undefined;
	#lastStaticLoadMtime: number | null = null;
	// Content the last static load published, and whether its mtime stamp may predate that content.
	#lastStaticLoadContent: ModelsConfigContentKey | undefined;
	#lastStaticLoadMtimeUnverified = false;
	#lastStaticLoadEnvironmentFingerprint: string | undefined;
	#lastModelPresetRegistryFingerprint: string | undefined;
	#loadedModelPresetRegistryManifestSha256: string | undefined;
	#modelPresetRegistryAgentDir: string;
	#modelPresetRegistryDependencies: Omit<ModelPresetRegistryDependencies, "agentDir">;
	#readModelCache: typeof readModelCache;
	#cancelModelPresetRegistryRefresh: (() => Promise<void>) | undefined;
	#disposePromise: Promise<void> | undefined;
	#unsubscribeAuthGeneration: (() => void) | undefined;
	#staticModelsLoaded = false;
	#lastDisabledProviderKey: string | undefined;
	#registeredProviderSources: Set<string> = new Set();
	#cacheDbPath?: string;
	#suppressedSelectors: Map<string, number> = new Map();
	#selectorCircuits: Map<string, SelectorCircuit> = new Map();
	#backgroundRefreshes: Map<string, Promise<void>> = new Map();
	#catalogMutationTail: Promise<void> = Promise.resolve();
	#pendingCatalogMutations = 0;
	#catalogRefreshGeneration = 0;
	#providerRefreshGenerations = new Map<string, number>();
	#pendingProviderRefreshes = new Map<string, Promise<void>>();
	#fullListingGeneration = 0;
	#pendingFullListing: Promise<void> | undefined;
	// Resumed scopes validating and selecting saved models; other contexts' discovery waits.
	#savedModelRestoreReservations = new Map<string, { count: number; released: PromiseWithResolvers<void> }>();
	// Synchronous static reloads requested during a restore; applied when the last reservation releases.
	#savedModelRestoreDeferredReloads: Array<() => void> = [];
	// The latest commit reload (`refresh("offline", scope, after)`). Restore acquisition waits for it.
	#savedModelCommit: SavedModelCommit | undefined;
	#savedModelCommitGeneration = 0;
	#pendingSetupListing?: {
		provider: string;
		scope: string | undefined;
		generation: string;
		refresh: number;
		disabled: ReadonlySet<string>;
	};
	#commitReloadWaitTimeoutMs: number;
	// Active provider requests hold catalog commits until their dispatch settles.
	#modelDispatchLeases = new Set<PromiseWithResolvers<void>>();
	// Settles every pending `#untilDisposed` wait; each removes itself when it settles first.
	#disposeWaiters = new Set<() => void>();
	#disposed = false;
	// Runtime extension model overlays — persist across refresh() cycles so that
	// models registered by extensions survive the model selector's offline reload.
	#runtimeModelOverlays: CustomModelOverlay[] = [];
	#runtimeProviderApiKeys: Map<string, string> = new Map();
	#runtimeProviderResolvedApiKeys: Map<string, string> = new Map();
	#runtimeProviderCredentialInstalled: Set<string> = new Set();
	#runtimeProviderApiKeyEnvNames: Map<string, string> = new Map();
	#runtimeProviderOverrides: Map<string, ProviderOverride> = new Map();
	#runtimeProviderAuthHeaders: Map<string, boolean> = new Map();
	#generatedAuthHeaderProviders: Set<string> = new Set();
	#generatedAuthHeaders: WeakMap<Model<Api>, { authorization?: string; apiKey?: string }> = new WeakMap();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	#registryModelKeys: Set<string> = new Set();
	#rebuildPending: boolean = false;
	#rebuildSuspended: number = 0;
	#configuredApiKeyEnvNames: Set<string> = new Set();
	#optionalAuthPreflightGenerations = new Map<string, number>();
	#optionalAuthPreflightEpoch = 0;
	#stagedReloadCandidate = false;
	#leaseWaiters: RegistryLeaseWaiter[] = [];
	#activeConsumerLeases = 0;
	#publicationFenceHeld = false;
	#consumerContext = new AsyncLocalStorage<{ active: boolean }>();

	/**
	 * @param authStorage - Auth storage for API key resolution
	 */
	constructor(
		readonly authStorage: AuthStorage,
		modelsPath?: string,
		registrySettings?: Pick<Settings, "get" | "getGlobal"> & Partial<Pick<Settings, "commitAtomicBatchWithCurrent">>,
		modelPresetRegistryDependencies: ModelRegistryDependencies = {},
		internalOptions?: ModelRegistryInternalOptions,
	) {
		this.#authStorageConfigOwner = internalOptions ? internalOptions.runtimeSource.#authStorageConfigOwner : {};
		this.#settings = registrySettings ?? settings;
		this.#ownershipSettings = internalOptions
			? undefined
			: registrySettings
				? typeof registrySettings.commitAtomicBatchWithCurrent === "function"
					? (registrySettings as Pick<Settings, "commitAtomicBatchWithCurrent">)
					: undefined
				: settings;
		const configuredAgentDir = path.resolve(modelPresetRegistryDependencies.agentDir ?? getAgentDir());
		// A relative models path is resolved once, here: a later cwd change must not move the file a
		// reload, a profile write or the model cache reaches.
		const resolvedModelsPath = modelsPath ? absoluteConfigPath(modelsPath) : undefined;
		this.#modelsConfigFile =
			internalOptions?.configFile ??
			ModelsConfigFile.relocate(
				resolvedModelsPath,
				modelPresetRegistryDependencies.readonlyModelsConfig ? "readonly" : "eager",
			);
		this.#modelsConfigSource = internalOptions?.configSource;
		this.#acceptedPresets = internalOptions?.acceptedPresets;
		this.#stagedReloadCandidate = internalOptions !== undefined;
		this.#modelPresetRegistryAgentDir = modelPresetRegistryDependencies.agentDir
			? configuredAgentDir
			: modelsPath && path.isAbsolute(modelsPath)
				? path.dirname(modelsPath)
				: configuredAgentDir;
		const {
			agentDir: _agentDir,
			readModelCache: cacheReader,
			readonlyModelsConfig: _readonlyModelsConfig,
			commitReloadWaitTimeoutMs,
			...registryDependencies
		} = modelPresetRegistryDependencies;
		this.#commitReloadWaitTimeoutMs = commitReloadWaitTimeoutMs ?? DEFAULT_COMMIT_RELOAD_WAIT_TIMEOUT_MS;
		this.#readModelCache =
			cacheReader ?? (internalOptions ? internalOptions.runtimeSource.#readModelCache : readModelCache);
		this.#modelPresetRegistryDependencies = registryDependencies;
		this.#cacheDbPath = resolvedModelsPath ? path.join(path.dirname(resolvedModelsPath), "models.db") : undefined;
		if (internalOptions) {
			this.#copyRuntimeStateFrom(internalOptions.runtimeSource);
			this.#clearOwnedConfigApiKeys();
		}
		// Set up fallback resolver for custom provider API keys
		this.#disposeAuthStorageFallbackResolver = this.authStorage.setFallbackResolver(provider => {
			const keyConfig = this.#customProviderApiKeys.get(provider);
			return keyConfig;
		}, this.#authStorageConfigOwner);
		this.#unsubscribeAuthGeneration = this.authStorage.onGenerationChanged(() => this.#invalidateAvailableModels());
		// Load models synchronously in constructor
		this.#loadModels();
		if (internalOptions) this.#reapplyRuntimeAuthConfiguration();
		if (!internalOptions) {
			this.#cancelModelPresetRegistryRefresh = refreshModelPresetRegistryInBackground(
				{
					...this.#modelPresetRegistryDependencies,
					agentDir: this.#modelPresetRegistryAgentDir,
					knownManifestSha256: this.#loadedModelPresetRegistryManifestSha256,
					initialAcceptedRegistry: this.#acceptedPresets,
					owner: this,
				},
				ModelRegistry.#createModelPresetRefreshCallback(new WeakRef(this)),
			);
		}
	}

	static #createModelPresetRefreshCallback(registryRef: WeakRef<ModelRegistry>): () => void {
		return () => {
			const registry = registryRef.deref();
			if (!registry || registry.#disposed) return;
			registry.#afterSavedModelRestores(() => {
				const current = registryRef.deref();
				if (!current || current.#disposed) return;
				const reload = current.#enqueueCatalogMutation(async () => {
					const drain = current.#pendingCommitDispatchDrain();
					if (drain) await drain;
					if (current.#disposed) return;
					current.#catalogRefreshGeneration++;
					current.#reloadStaticModels();
					current.#modelBindingsApplier.apply();
					current.#notifyCatalogChanged();
				});
				void current.#trackFullListing(reload).catch(() => undefined);
			});
		};
	}

	#copyRuntimeStateFrom(source: ModelRegistry): void {
		this.#sessionCanonicalVariants = new Map(source.#sessionCanonicalVariants);
		this.#googleSessionDiscoveryCatalogs = new Map(
			[...source.#googleSessionDiscoveryCatalogs].map(([provider, catalogs]) => [
				provider,
				new Map([...catalogs].map(([identity, catalog]) => [identity, { models: [...catalog.models] }])),
			]),
		);
		this.#suppressedSelectors = new Map(source.#suppressedSelectors);
		this.#selectorCircuits = new Map(
			[...source.#selectorCircuits].map(([selector, circuit]) => [selector, structuredClone(circuit)]),
		);
		this.#runtimeModelOverlays = [...source.#runtimeModelOverlays];
		this.#runtimeProviderApiKeys = new Map(source.#runtimeProviderApiKeys);
		this.#runtimeProviderResolvedApiKeys = new Map(source.#runtimeProviderResolvedApiKeys);
		this.#runtimeProviderCredentialInstalled = new Set(source.#runtimeProviderCredentialInstalled);
		this.#runtimeProviderApiKeyEnvNames = new Map(source.#runtimeProviderApiKeyEnvNames);
		this.#runtimeProviderOverrides = new Map(source.#runtimeProviderOverrides);
		this.#runtimeProviderAuthHeaders = new Map(source.#runtimeProviderAuthHeaders);
		this.#generatedAuthHeaderProviders = new Set(source.#generatedAuthHeaderProviders);
		this.#runtimeProvidersBySource = new Map(
			[...source.#runtimeProvidersBySource].map(([id, providers]) => [id, new Set(providers)]),
		);
		this.#runtimeProviderSourceByName = new Map(source.#runtimeProviderSourceByName);
		this.#registeredProviderSources = new Set(source.#registeredProviderSources);
		this.#descriptorDiscoveryEvidence = new Map(source.#descriptorDiscoveryEvidence);
		this.#descriptorFetchResults = new Map(source.#descriptorFetchResults);
		this.#descriptorDiscoveryGenerations = new Map(source.#descriptorDiscoveryGenerations);
		this.#configuredDiscoveryEvidence = new Map(source.#configuredDiscoveryEvidence);
		this.#providerEvidenceApiKeys = new Map(source.#providerEvidenceApiKeys);
		this.#credentiallessAuthFallbackProviders = new Map(source.#credentiallessAuthFallbackProviders);
		this.#optionalAuthPreflightGenerations = new Map(source.#optionalAuthPreflightGenerations);
		this.#optionalAuthPreflightEpoch = source.#optionalAuthPreflightEpoch;
		this.#ownedConfigApiKeys = new Map(source.#ownedConfigApiKeys);
		this.#acceptedPresets = source.#acceptedPresets;
		this.#loadedModelPresetRegistryManifestSha256 = source.#loadedModelPresetRegistryManifestSha256;
	}

	#setOwnedConfigApiKey(
		provider: string,
		apiKey: string,
		envSourced = false,
		source: "config" | "runtime" = "config",
	): void {
		const key = resolveOAuthStorageProvider(provider);
		const previous = this.#ownedConfigApiKeys.get(key);
		this.#ownedConfigApiKeys.set(key, {
			apiKey,
			envSourced,
			configSourced: source === "config" || previous?.configSourced === true,
			runtimeSourced: source === "runtime" || previous?.runtimeSourced === true,
			staticLiteral: source === "config" ? !envSourced : previous?.staticLiteral === true,
		});
		this.authStorage.setConfigApiKey(provider, apiKey, {
			envSourced,
			owner: this.#authStorageConfigOwner,
		});
	}

	#removeOwnedConfigApiKey(provider: string): void {
		this.#ownedConfigApiKeys.delete(resolveOAuthStorageProvider(provider));
		this.authStorage.removeConfigApiKey(provider, this.#authStorageConfigOwner);
	}

	#clearOwnedConfigApiKeys(): void {
		this.#ownedConfigApiKeys.clear();
		this.authStorage.clearConfigApiKeys(this.#authStorageConfigOwner);
	}

	#reapplyRuntimeAuthConfiguration(): void {
		for (const [provider, apiKeyConfig] of this.#runtimeProviderApiKeys) {
			const resolved = this.#runtimeProviderApiKeyEnvNames.has(provider)
				? $rotatingCredentialEnv(this.#runtimeProviderApiKeyEnvNames.get(provider)!)
				: resolveApiKeyConfig(apiKeyConfig);
			if (!resolved) continue;
			this.#customProviderApiKeys.set(provider, resolved);
			this.#runtimeProviderResolvedApiKeys.set(provider, resolved);
			this.#runtimeProviderCredentialInstalled.add(provider);
			this.#setOwnedConfigApiKey(provider, resolved, false, "runtime");
		}
	}

	#swapReloadableState(other: ModelRegistry): void {
		// Invalidate selections on the provisional swap and again if publication rolls back.
		this.#fullListingGeneration++;
		other.#fullListingGeneration++;
		[this.#models, other.#models] = [other.#models, this.#models];
		[this.#configuredCopilotModels, other.#configuredCopilotModels] = [
			other.#configuredCopilotModels,
			this.#configuredCopilotModels,
		];
		[this.#canonicalIndex, other.#canonicalIndex] = [other.#canonicalIndex, this.#canonicalIndex];
		// Scoped fallback objects belong to their issuing registry, not the staged reload.
		this.#copilotFallbackIndex = undefined;
		other.#copilotFallbackIndex = undefined;
		[this.#suspendedCanonicalSource, other.#suspendedCanonicalSource] = [
			other.#suspendedCanonicalSource,
			this.#suspendedCanonicalSource,
		];
		this.#invalidateAvailableModels();
		other.#invalidateAvailableModels();
		[this.#googleSessionDiscoveryCatalogs, other.#googleSessionDiscoveryCatalogs] = [
			other.#googleSessionDiscoveryCatalogs,
			this.#googleSessionDiscoveryCatalogs,
		];
		[this.#customProviderApiKeys, other.#customProviderApiKeys] = [
			other.#customProviderApiKeys,
			this.#customProviderApiKeys,
		];
		[this.#customProviderApiKeyEnvNames, other.#customProviderApiKeyEnvNames] = [
			other.#customProviderApiKeyEnvNames,
			this.#customProviderApiKeyEnvNames,
		];
		[this.#customProviderAuthHeaders, other.#customProviderAuthHeaders] = [
			other.#customProviderAuthHeaders,
			this.#customProviderAuthHeaders,
		];
		[this.#providerWebSearchModes, other.#providerWebSearchModes] = [
			other.#providerWebSearchModes,
			this.#providerWebSearchModes,
		];
		[this.#keylessProviders, other.#keylessProviders] = [other.#keylessProviders, this.#keylessProviders];
		[this.#optionalAuthProviders, other.#optionalAuthProviders] = [
			other.#optionalAuthProviders,
			this.#optionalAuthProviders,
		];
		[this.#credentiallessAuthFallbackProviders, other.#credentiallessAuthFallbackProviders] = [
			other.#credentiallessAuthFallbackProviders,
			this.#credentiallessAuthFallbackProviders,
		];
		[this.#providerEvidenceApiKeys, other.#providerEvidenceApiKeys] = [
			other.#providerEvidenceApiKeys,
			this.#providerEvidenceApiKeys,
		];
		[this.#providerActivity, other.#providerActivity] = [other.#providerActivity, this.#providerActivity];
		[this.#configuredProviderIds, other.#configuredProviderIds] = [
			other.#configuredProviderIds,
			this.#configuredProviderIds,
		];
		[this.#configuredDiscoveryProviderIds, other.#configuredDiscoveryProviderIds] = [
			other.#configuredDiscoveryProviderIds,
			this.#configuredDiscoveryProviderIds,
		];
		[this.#descriptorDiscoveryEvidence, other.#descriptorDiscoveryEvidence] = [
			other.#descriptorDiscoveryEvidence,
			this.#descriptorDiscoveryEvidence,
		];
		[this.#descriptorDiscoveryGenerations, other.#descriptorDiscoveryGenerations] = [
			other.#descriptorDiscoveryGenerations,
			this.#descriptorDiscoveryGenerations,
		];
		[this.#configuredDiscoveryEvidence, other.#configuredDiscoveryEvidence] = [
			other.#configuredDiscoveryEvidence,
			this.#configuredDiscoveryEvidence,
		];
		[this.#discoveryManager, other.#discoveryManager] = [other.#discoveryManager, this.#discoveryManager];
		[this.#customModelOverlays, other.#customModelOverlays] = [other.#customModelOverlays, this.#customModelOverlays];
		[this.#providerOverrides, other.#providerOverrides] = [other.#providerOverrides, this.#providerOverrides];
		[this.#modelOverrides, other.#modelOverrides] = [other.#modelOverrides, this.#modelOverrides];
		[this.#codexContextWindowOverrides, other.#codexContextWindowOverrides] = [
			other.#codexContextWindowOverrides,
			this.#codexContextWindowOverrides,
		];
		[this.#equivalenceConfig, other.#equivalenceConfig] = [other.#equivalenceConfig, this.#equivalenceConfig];
		[this.#acceptedPresets, other.#acceptedPresets] = [other.#acceptedPresets, this.#acceptedPresets];
		[this.#modelProfiles, other.#modelProfiles] = [other.#modelProfiles, this.#modelProfiles];
		[this.#configError, other.#configError] = [other.#configError, this.#configError];
		[this.#ownedConfigApiKeys, other.#ownedConfigApiKeys] = [other.#ownedConfigApiKeys, this.#ownedConfigApiKeys];
		[this.#lastStaticLoadMtime, other.#lastStaticLoadMtime] = [other.#lastStaticLoadMtime, this.#lastStaticLoadMtime];
		[this.#lastStaticLoadContent, other.#lastStaticLoadContent] = [
			other.#lastStaticLoadContent,
			this.#lastStaticLoadContent,
		];
		[this.#lastStaticLoadMtimeUnverified, other.#lastStaticLoadMtimeUnverified] = [
			other.#lastStaticLoadMtimeUnverified,
			this.#lastStaticLoadMtimeUnverified,
		];
		[this.#lastStaticLoadEnvironmentFingerprint, other.#lastStaticLoadEnvironmentFingerprint] = [
			other.#lastStaticLoadEnvironmentFingerprint,
			this.#lastStaticLoadEnvironmentFingerprint,
		];
		[this.#lastModelPresetRegistryFingerprint, other.#lastModelPresetRegistryFingerprint] = [
			other.#lastModelPresetRegistryFingerprint,
			this.#lastModelPresetRegistryFingerprint,
		];
		[this.#loadedModelPresetRegistryManifestSha256, other.#loadedModelPresetRegistryManifestSha256] = [
			other.#loadedModelPresetRegistryManifestSha256,
			this.#loadedModelPresetRegistryManifestSha256,
		];
		[this.#staticModelsLoaded, other.#staticModelsLoaded] = [other.#staticModelsLoaded, this.#staticModelsLoaded];
		[this.#lastDisabledProviderKey, other.#lastDisabledProviderKey] = [
			other.#lastDisabledProviderKey,
			this.#lastDisabledProviderKey,
		];
		[this.#runtimeModelOverlays, other.#runtimeModelOverlays] = [
			other.#runtimeModelOverlays,
			this.#runtimeModelOverlays,
		];
		[this.#runtimeProviderApiKeys, other.#runtimeProviderApiKeys] = [
			other.#runtimeProviderApiKeys,
			this.#runtimeProviderApiKeys,
		];
		[this.#runtimeProviderResolvedApiKeys, other.#runtimeProviderResolvedApiKeys] = [
			other.#runtimeProviderResolvedApiKeys,
			this.#runtimeProviderResolvedApiKeys,
		];
		[this.#runtimeProviderCredentialInstalled, other.#runtimeProviderCredentialInstalled] = [
			other.#runtimeProviderCredentialInstalled,
			this.#runtimeProviderCredentialInstalled,
		];
		[this.#runtimeProviderApiKeyEnvNames, other.#runtimeProviderApiKeyEnvNames] = [
			other.#runtimeProviderApiKeyEnvNames,
			this.#runtimeProviderApiKeyEnvNames,
		];
		[this.#runtimeProviderOverrides, other.#runtimeProviderOverrides] = [
			other.#runtimeProviderOverrides,
			this.#runtimeProviderOverrides,
		];
		[this.#runtimeProviderAuthHeaders, other.#runtimeProviderAuthHeaders] = [
			other.#runtimeProviderAuthHeaders,
			this.#runtimeProviderAuthHeaders,
		];
		[this.#generatedAuthHeaderProviders, other.#generatedAuthHeaderProviders] = [
			other.#generatedAuthHeaderProviders,
			this.#generatedAuthHeaderProviders,
		];
		[this.#generatedAuthHeaders, other.#generatedAuthHeaders] = [
			other.#generatedAuthHeaders,
			this.#generatedAuthHeaders,
		];
		[this.#runtimeProvidersBySource, other.#runtimeProvidersBySource] = [
			other.#runtimeProvidersBySource,
			this.#runtimeProvidersBySource,
		];
		[this.#runtimeProviderSourceByName, other.#runtimeProviderSourceByName] = [
			other.#runtimeProviderSourceByName,
			this.#runtimeProviderSourceByName,
		];
		[this.#registeredProviderSources, other.#registeredProviderSources] = [
			other.#registeredProviderSources,
			this.#registeredProviderSources,
		];
		[this.#registryModelKeys, other.#registryModelKeys] = [other.#registryModelKeys, this.#registryModelKeys];
		[this.#configuredApiKeyEnvNames, other.#configuredApiKeyEnvNames] = [
			other.#configuredApiKeyEnvNames,
			this.#configuredApiKeyEnvNames,
		];
		[this.#optionalAuthPreflightGenerations, other.#optionalAuthPreflightGenerations] = [
			other.#optionalAuthPreflightGenerations,
			this.#optionalAuthPreflightGenerations,
		];
		[this.#optionalAuthPreflightEpoch, other.#optionalAuthPreflightEpoch] = [
			other.#optionalAuthPreflightEpoch,
			this.#optionalAuthPreflightEpoch,
		];
		const previousBindings = this.#modelBindingsApplier.getBindings();
		this.#modelBindingsApplier.setBindings(other.#modelBindingsApplier.getBindings());
		other.#modelBindingsApplier.setBindings(previousBindings);
		this.#modelBindingsApplier.apply();
		this.#modelsConfigFile.invalidate();
		this.#invalidateAvailableModels();
	}

	#reconcileOwnedConfigApiKeys(
		configs: ReadonlyMap<string, StagedConfigApiKey>,
		previousConfigs: ReadonlyMap<string, StagedConfigApiKey>,
	): void {
		for (const [provider, previous] of previousConfigs) {
			const next = configs.get(provider);
			if (next?.apiKey === previous.apiKey && next.envSourced === previous.envSourced) continue;
			this.authStorage.removeConfigApiKey(provider, this.#authStorageConfigOwner);
		}
		for (const [provider, config] of configs) {
			const previous = previousConfigs.get(provider);
			if (previous?.apiKey === config.apiKey && previous.envSourced === config.envSourced) continue;
			this.authStorage.setConfigApiKey(provider, config.apiKey, {
				envSourced: config.envSourced,
				owner: this.#authStorageConfigOwner,
			});
		}
	}

	getModelsConfigPath(): string | undefined {
		return this.#modelsConfigFile.path();
	}

	async stageModelsConfigReload(
		snapshot: {
			path: string;
			text: string | null;
			identity: string;
		},
		registrySettings: Pick<Settings, "get" | "getGlobal"> = this.#settings,
	): Promise<ModelsConfigReloadCandidate> {
		if (this.#disposed) throw new Error("Model registry is disposed");
		const pathMatches = path.resolve(snapshot.path) === path.resolve(this.#modelsConfigFile.path());
		const source = pathMatches
			? parseModelsConfigSnapshot(snapshot)
			: {
					status: "error" as const,
					error: new ConfigError("models", undefined, {
						err: new Error("Models config path changed while the watcher was active"),
						stage: "Snapshot",
					}),
				};
		const accepted = source.status === "ok" || (source.status === "not-found" && !this.#acceptedModelsConfigPresent);
		const diagnostics = {
			valid: accepted,
			errors: accepted
				? []
				: [source.status === "error" ? source.error : new Error("Cannot delete an accepted models config")],
		};
		const stagedAuthStorage = createStagedAuthStorage(this.authStorage);
		stagedAuthStorage.configApiKeys.set(this.#authStorageConfigOwner, new Map(this.#ownedConfigApiKeys));
		const acceptedPresets =
			this.#acceptedPresets ??
			loadAcceptedModelPresetProfiles(this.#modelPresetRegistryAgentDir, this.#modelPresetRegistryDependencies);
		const registry = new ModelRegistry(
			stagedAuthStorage.authStorage,
			this.#modelsConfigFile.path(),
			registrySettings,
			{ ...this.#modelPresetRegistryDependencies, automaticRefresh: false },
			{
				configFile: this.#modelsConfigFile,
				configSource: source,
				runtimeSource: this,
				acceptedPresets,
			},
		);
		if (registry.getError()) {
			diagnostics.valid = false;
			diagnostics.errors.push(registry.getError()!);
		}
		for (const [provider, apiKey] of registry.#ownedConfigApiKeys) {
			if (apiKey.runtimeSourced === true && apiKey.configSourced !== true) continue;
			if (!this.authStorage.hasAnyCredentialPin(provider)) continue;
			diagnostics.valid = false;
			diagnostics.errors.push(
				new Error(
					`Cannot configure an API key override for ${provider} while a credential pin is active or unavailable`,
				),
			);
		}
		let committed = false;
		let finished = false;
		// A finalized publish of a valid models.yml supersedes a commit that had already failed.
		const failedCommit = this.#savedModelCommit?.failed ? this.#savedModelCommit : undefined;
		const previousConfigPresent = this.#acceptedModelsConfigPresent;
		const previousConfigValue = this.#acceptedConfigValue;
		const nextConfigValue = source.status === "ok" ? source.value : undefined;
		// A valid snapshot over a failed commit publishes even when its value is unchanged (a failed
		// first save, then the file removed): only its finalize clears that failure.
		const changed =
			(failedCommit !== undefined && diagnostics.valid) || !isDeepStrictEqual(previousConfigValue, nextConfigValue);
		const unchangedProviders = new Set(
			[...this.#providerActivity.keys()].filter(
				provider =>
					isDeepStrictEqual(
						providerContinuityConfig(previousConfigValue?.providers?.[provider]),
						providerContinuityConfig(nextConfigValue?.providers?.[provider]),
					) &&
					isDeepStrictEqual(this.#providerOverrides.get(provider), registry.#providerOverrides.get(provider)) &&
					isDeepStrictEqual(this.#modelOverrides.get(provider), registry.#modelOverrides.get(provider)) &&
					this.#customProviderApiKeys.get(provider) === registry.#customProviderApiKeys.get(provider) &&
					isDeepStrictEqual(this.#ownedConfigApiKeys.get(provider), registry.#ownedConfigApiKeys.get(provider)),
			),
		);
		const unchangedProviderSnapshots = new Map(
			[...unchangedProviders].map(provider => [
				provider,
				{
					models: this.#models.filter(model => model.provider === provider),
					discoveryState: this.#discoveryManager.getState(provider),
					configuredEvidence: this.#configuredDiscoveryEvidence.get(provider),
					descriptorEvidence: this.#descriptorDiscoveryEvidence.get(provider),
					descriptorGeneration: this.#descriptorDiscoveryGenerations.get(provider),
					providerEvidenceApiKey: this.#providerEvidenceApiKeys.get(provider),
					credentiallessFallback: this.#credentiallessAuthFallbackProviders.get(provider),
					optionalAuthPreflightGeneration: this.#optionalAuthPreflightGenerations.get(provider),
					activity: this.#providerActivity.get(provider),
				},
			]),
		);
		const copyProviderEntry = <T>(target: Map<string, T>, source: ReadonlyMap<string, T>, provider: string) => {
			const value = source.get(provider);
			if (value === undefined) target.delete(provider);
			else target.set(provider, value);
		};
		const stagedModelKeys = new Set(registry.#models.map(model => `${model.provider}/${model.id}`));
		registry.#models = [
			...registry.#models,
			...this.#models.filter(
				model => unchangedProviders.has(model.provider) && !stagedModelKeys.has(`${model.provider}/${model.id}`),
			),
		];
		registry.#discoveryManager.retainStatesFrom(this.#discoveryManager, unchangedProviders);
		const retainedActivity = new Map(registry.#providerActivity);
		for (const provider of unchangedProviders) {
			copyProviderEntry(registry.#configuredDiscoveryEvidence, this.#configuredDiscoveryEvidence, provider);
			copyProviderEntry(registry.#descriptorDiscoveryEvidence, this.#descriptorDiscoveryEvidence, provider);
			copyProviderEntry(registry.#descriptorDiscoveryGenerations, this.#descriptorDiscoveryGenerations, provider);
			copyProviderEntry(registry.#providerEvidenceApiKeys, this.#providerEvidenceApiKeys, provider);
			copyProviderEntry(retainedActivity, this.#providerActivity, provider);
		}
		registry.#providerActivity = retainedActivity;
		registry.#invalidateCanonicalIndex();
		const rebaseProviderDiscoveryAfterQueuedRefresh = () => {
			const changedProviders = new Set(
				[...unchangedProviders].filter(provider => {
					const snapshot = unchangedProviderSnapshots.get(provider)!;
					return (
						!isDeepStrictEqual(
							snapshot.models,
							this.#models.filter(model => model.provider === provider),
						) ||
						!isDeepStrictEqual(snapshot.discoveryState, this.#discoveryManager.getState(provider)) ||
						!isDeepStrictEqual(snapshot.configuredEvidence, this.#configuredDiscoveryEvidence.get(provider)) ||
						!isDeepStrictEqual(snapshot.descriptorEvidence, this.#descriptorDiscoveryEvidence.get(provider)) ||
						snapshot.descriptorGeneration !== this.#descriptorDiscoveryGenerations.get(provider) ||
						snapshot.providerEvidenceApiKey !== this.#providerEvidenceApiKeys.get(provider) ||
						snapshot.credentiallessFallback !== this.#credentiallessAuthFallbackProviders.get(provider) ||
						snapshot.optionalAuthPreflightGeneration !== this.#optionalAuthPreflightGenerations.get(provider) ||
						!isDeepStrictEqual(snapshot.activity, this.#providerActivity.get(provider))
					);
				}),
			);
			if (changedProviders.size === 0) return;

			registry.#models = [
				...registry.#models.filter(model => !changedProviders.has(model.provider)),
				...this.#models.filter(model => changedProviders.has(model.provider)),
			];
			for (const provider of changedProviders) registry.#discoveryManager.invalidate(provider);
			registry.#discoveryManager.retainStatesFrom(this.#discoveryManager, changedProviders);
			const providerActivity = new Map(registry.#providerActivity);
			for (const provider of changedProviders) {
				copyProviderEntry(registry.#configuredDiscoveryEvidence, this.#configuredDiscoveryEvidence, provider);
				copyProviderEntry(registry.#descriptorDiscoveryEvidence, this.#descriptorDiscoveryEvidence, provider);
				registry.#googleSessionDiscoveryCatalogs.delete(provider);
				copyProviderEntry(registry.#descriptorDiscoveryGenerations, this.#descriptorDiscoveryGenerations, provider);
				copyProviderEntry(registry.#providerEvidenceApiKeys, this.#providerEvidenceApiKeys, provider);
				copyProviderEntry(
					registry.#credentiallessAuthFallbackProviders,
					this.#credentiallessAuthFallbackProviders,
					provider,
				);
				copyProviderEntry(
					registry.#optionalAuthPreflightGenerations,
					this.#optionalAuthPreflightGenerations,
					provider,
				);
				copyProviderEntry(providerActivity, this.#providerActivity, provider);
			}
			registry.#providerActivity = providerActivity;
			registry.#invalidateCanonicalIndex();
		};
		const expectedGeneration = this.#catalogRefreshGeneration;
		const isCurrent = () => !this.#disposed && this.#catalogRefreshGeneration === expectedGeneration;
		let pendingDeclarationWarnings: string[] = [];
		let prunedDeclarationWarned: string[] = [];
		let previousOriginBoundProviders: ReadonlySet<string> | undefined;
		let previousEndpointOwnedProviders: ReadonlySet<string> | undefined;
		let stateSwapped = false;
		// The published registry state and the quarantine derived from it are one unit. Restoring
		// must work even when reconciliation threw before the commit marker was set.
		const restoreSwappedState = () => {
			if (!stateSwapped) return;
			this.#swapReloadableState(registry);
			stateSwapped = false;
			this.#reconcileOwnedConfigApiKeys(this.#ownedConfigApiKeys, registry.#ownedConfigApiKeys);
			if (previousOriginBoundProviders !== undefined) {
				this.authStorage.restoreOriginBoundProviders(previousOriginBoundProviders);
				previousOriginBoundProviders = undefined;
			}
			if (previousEndpointOwnedProviders !== undefined) {
				this.authStorage.restoreEndpointOwnedProviders(previousEndpointOwnedProviders);
				previousEndpointOwnedProviders = undefined;
			}
		};
		const commit = () => {
			if (finished) throw new Error("Models config reload candidate is no longer active");
			if (!diagnostics.valid) throw new Error("Cannot commit an invalid models config reload candidate");
			if (committed) return;
			if (!isCurrent()) {
				throw new Error("Model catalog changed during configuration preflight");
			}
			for (const [provider, apiKey] of registry.#ownedConfigApiKeys) {
				if (apiKey.runtimeSourced === true && apiKey.configSourced !== true) continue;
				if (this.authStorage.hasAnyCredentialPin(provider)) {
					throw new Error(
						`Cannot configure an API key override for ${provider} while a credential pin is active or unavailable`,
					);
				}
			}
			// The session can adopt an account fallback prepared by the staged registry.
			// Capture its handles before a rebase or swap invalidates that catalog's cache.
			const preparedFallback = registry.#copilotFallbackRows;
			rebaseProviderDiscoveryAfterQueuedRefresh();
			previousOriginBoundProviders ??= this.authStorage.getOriginBoundProviders();
			previousEndpointOwnedProviders ??= this.authStorage.getEndpointOwnedProviders();
			try {
				this.#swapReloadableState(registry);
				stateSwapped = true;
				this.#bindLegacyStoredKeys(nextConfigValue?.providers, this.#discoveryManager.providers);
				// Reconciliation reads credential rows from the store; a supported local SQLite list
				// query can throw, so it belongs inside the rollback-protected commit.
				this.authStorage.reconcileAmbiguousLegacyCredentialOrigins(
					this.#configuredProviderIds,
					endpointOwnedCredentialProviderIds(nextConfigValue?.providers),
				);
				this.#reconcileOwnedConfigApiKeys(this.#ownedConfigApiKeys, registry.#ownedConfigApiKeys);
				this.#acceptedModelsConfigPresent = source.status === "ok";
				this.#acceptedConfigValue = nextConfigValue;
				// The captured source may precede the current disk revision.
				this.#lastStaticLoadMtime = null;
				if (preparedFallback) {
					for (const model of preparedFallback) this.#publishedModels.add(model);
				}
				committed = true;
				// Load-time pruning runs on the instance that loaded the config. A
				// staged publish swaps state without re-running this instance's load, so
				// prune its marks against the published provider set here too: otherwise
				// a provider removed and re-added through staged publish never warns
				// again because the live mark outlives the config that justified it.
				prunedDeclarationWarned = [];
				for (const provider of this.#storeCredentialDeclarationWarned) {
					if (this.#configuredProviderIds.has(provider)) continue;
					this.#storeCredentialDeclarationWarned.delete(provider);
					prunedDeclarationWarned.push(provider);
				}
				pendingDeclarationWarnings = [...registry.#pendingStoreCredentialDeclarationWarnings];
			} catch (error) {
				restoreSwappedState();
				throw error;
			}
		};
		const rollback = () => {
			if (finished) return;
			if (committed) {
				this.#acceptedModelsConfigPresent = previousConfigPresent;
				this.#acceptedConfigValue = previousConfigValue;
				// The publish is being undone before it is durable: drop the warnings it
				// would have emitted so no log line survives for a config that is no
				// longer in effect, and restore the marks this publish pruned.
				pendingDeclarationWarnings = [];
				for (const provider of prunedDeclarationWarned) this.#storeCredentialDeclarationWarned.add(provider);
				prunedDeclarationWarned = [];
				committed = false;
			}
			// Registry and quarantine state may be swapped by a commit that failed before its
			// marker was set, so restore them on every rollback path.
			restoreSwappedState();
			finished = true;
			void registry.dispose();
		};
		const finalize = () => {
			if (finished) return;
			if (!committed) throw new Error("Cannot finalize an unpublished models configuration");
			// A publish becomes durable only here. Emit the deferred declaration
			// warnings now so a rolled-back publish produces no stale log line.
			const warnings = pendingDeclarationWarnings;
			pendingDeclarationWarnings = [];
			this.#emitStoreCredentialDeclarationWarnings(warnings);
			this.#warnWithheldStoreCredentials();
			finished = true;
			// Never a newer commit: one queued since staging is pending or failed on its own reload.
			if (failedCommit && this.#savedModelCommit === failedCommit) this.#savedModelCommit = undefined;
			this.#catalogRefreshGeneration++;
			this.#notifyCatalogChanged();
			void registry.dispose();
		};
		return { valid: diagnostics.valid, changed, diagnostics, registry, isCurrent, commit, rollback, finalize };
	}

	#acquireLease(kind: RegistryLeaseWaiter["kind"], signal?: AbortSignal): Promise<() => void> {
		if (this.#disposed) return Promise.reject(new Error("Model registry is disposed"));
		if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		if (
			!this.#publicationFenceHeld &&
			this.#leaseWaiters.length === 0 &&
			(kind === "consumer" || this.#activeConsumerLeases === 0)
		) {
			return Promise.resolve(this.#grantLease(kind));
		}
		const { promise, resolve, reject } = Promise.withResolvers<() => void>();
		const waiter: RegistryLeaseWaiter = { kind, signal, resolve, reject, settled: false };
		if (signal) {
			waiter.abort = () => {
				if (waiter.settled) return;
				waiter.settled = true;
				this.#leaseWaiters = this.#leaseWaiters.filter(item => item !== waiter);
				reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
				this.#drainLeaseWaiters();
			};
			signal.addEventListener("abort", waiter.abort, { once: true });
		}
		this.#leaseWaiters.push(waiter);
		this.#drainLeaseWaiters();
		return promise;
	}

	#grantLease(kind: RegistryLeaseWaiter["kind"]): () => void {
		if (kind === "publication") this.#publicationFenceHeld = true;
		else this.#activeConsumerLeases += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (kind === "publication") this.#publicationFenceHeld = false;
			else this.#activeConsumerLeases -= 1;
			this.#drainLeaseWaiters();
		};
	}

	#drainLeaseWaiters(): void {
		if (this.#publicationFenceHeld) return;
		while (this.#leaseWaiters.length > 0) {
			const waiter = this.#leaseWaiters[0]!;
			if (waiter.kind === "publication") {
				if (this.#activeConsumerLeases > 0) return;
				this.#leaseWaiters.shift();
				waiter.settled = true;
				if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
				waiter.resolve(this.#grantLease("publication"));
				return;
			}
			this.#leaseWaiters.shift();
			waiter.settled = true;
			if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
			waiter.resolve(this.#grantLease("consumer"));
		}
	}

	async withConsumerLease<T>(body: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		if (this.#consumerContext.getStore()?.active) return await body();
		const release = await this.#acquireLease("consumer", signal);
		const owner = { active: true };
		try {
			return await this.#consumerContext.run(owner, body);
		} finally {
			owner.active = false;
			release();
		}
	}

	async acquirePublicationFence(signal?: AbortSignal): Promise<() => void> {
		if (this.#consumerContext.getStore()?.active) {
			throw new Error("Cannot publish configuration while holding a model consumer lease");
		}
		const release = await this.#acquireLease("publication", signal);
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const barrier = this.#enqueueCatalogMutation(async () => {
			entered.resolve();
			await gate.promise;
		});
		const cancelled = Promise.withResolvers<void>();
		const abort = () => cancelled.reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
		signal?.addEventListener("abort", abort, { once: true });
		try {
			if (signal?.aborted) abort();
			await Promise.race([entered.promise, cancelled.promise]);
			signal?.throwIfAborted();
		} catch (error) {
			gate.resolve();
			void barrier.finally(release);
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			gate.resolve();
			void barrier.finally(release);
		};
	}

	dispose(): Promise<void> {
		if (this.#disposePromise) return this.#disposePromise;
		this.#disposed = true;
		for (const settle of [...this.#disposeWaiters]) settle();
		for (const waiter of this.#leaseWaiters.splice(0)) {
			waiter.settled = true;
			if (waiter.abort) waiter.signal?.removeEventListener("abort", waiter.abort);
			waiter.reject(new Error("Model registry is disposed"));
		}
		this.#catalogRefreshGeneration++;
		const awaitRefreshDisposal = this.#cancelModelPresetRegistryRefresh?.() ?? Promise.resolve();
		this.#cancelModelPresetRegistryRefresh = undefined;
		this.#unsubscribeAuthGeneration?.();
		this.#unsubscribeAuthGeneration = undefined;
		this.#clearOwnedConfigApiKeys();
		this.#disposeAuthStorageFallbackResolver?.();
		this.#disposeAuthStorageFallbackResolver = undefined;
		this.#catalogChangeListeners.clear();
		// Release every restore holder's waiters; their later release calls stay harmless.
		this.#savedModelRestoreDeferredReloads.length = 0;
		const reservations = [...this.#savedModelRestoreReservations.values()];
		this.#savedModelRestoreReservations.clear();
		for (const reservation of reservations) reservation.released.resolve();
		const dispatchLeases = [...this.#modelDispatchLeases];
		this.#modelDispatchLeases.clear();
		for (const lease of dispatchLeases) lease.resolve();
		this.#disposePromise = awaitRefreshDisposal;
		return this.#disposePromise;
	}

	#enqueueCatalogMutation(operation: () => void | Promise<void>): Promise<void> {
		this.#pendingCatalogMutations++;
		let run: Promise<void>;
		if (this.#pendingCatalogMutations === 1) {
			try {
				run = Promise.resolve(operation());
			} catch (error) {
				run = Promise.reject(error);
			}
		} else {
			run = this.#catalogMutationTail.then(operation);
		}
		const completion = run.finally(() => {
			this.#pendingCatalogMutations--;
		});
		this.#catalogMutationTail = completion.catch(() => undefined);
		return completion;
	}

	onCatalogChanged(listener: () => void): () => void {
		this.#catalogChangeListeners.add(listener);
		return () => {
			this.#catalogChangeListeners.delete(listener);
		};
	}

	/**
	 * Replace the read-only settings snapshot used by profile-scoped resolution. While a saved-model
	 * restore is reserved, the swap and its static reload apply when the reservation releases.
	 */
	setScopedSettings(settingsReader: Pick<Settings, "get" | "getGlobal">): void {
		this.#afterSavedModelRestores(() => {
			this.#catalogRefreshGeneration++;
			this.#fullListingGeneration++;
			this.#settings = settingsReader;
			this.#staticModelsLoaded = false;
			this.#reloadStaticModels();
			this.#invalidateCanonicalIndex();
		});
	}

	/**
	 * Reload models from disk (embedded + accepted registry + custom from models.yml).
	 * `force` reloads even when the file's mtime still matches the last load, for callers
	 * that must observe a same-tick replacement before committing a credential.
	 * `preserveLiveDiscovery` retains live discovery results and retry cooldowns for
	 * providers whose configuration did not change, so a credential write cannot drop them.
	 */
	async refreshStatic(options: { force?: boolean; preserveLiveDiscovery?: boolean } = {}): Promise<void> {
		for (
			let wait = this.#foreignSavedModelRestore(undefined);
			wait;
			wait = this.#foreignSavedModelRestore(undefined)
		) {
			await wait;
		}
		if (this.#disposed) return;
		const reload = this.#enqueueCatalogMutation(async () => {
			const drain = this.#pendingCommitDispatchDrain();
			if (drain) await drain;
			if (this.#disposed) return;
			this.#catalogRefreshGeneration++;
			this.#suspendRebuild();
			try {
				const preserve = options.preserveLiveDiscovery === true;
				const previousConfig = preserve ? this.#acceptedConfigValue : undefined;
				const previousDisabledProviderKey = this.#lastDisabledProviderKey;
				const previousEnvironmentFingerprint = this.#lastStaticLoadEnvironmentFingerprint;
				const previousPresetFingerprint = this.#lastModelPresetRegistryFingerprint;
				const snapshots = preserve ? this.#snapshotProviderDiscovery() : undefined;
				if (options.force) this.#staticModelsLoaded = false;
				this.#reloadStaticModels();
				if (preserve && snapshots) {
					const staticContextChanged =
						previousDisabledProviderKey !== this.#lastDisabledProviderKey ||
						previousEnvironmentFingerprint !== this.#lastStaticLoadEnvironmentFingerprint ||
						previousPresetFingerprint !== this.#lastModelPresetRegistryFingerprint;
					if (staticContextChanged) {
						this.#suppressedSelectors.clear();
						this.#selectorCircuits.clear();
					} else {
						const changedProviders = this.#changedProviders(previousConfig);
						this.#restoreUnchangedProviderDiscovery(snapshots, changedProviders);
						this.#clearSelectorStateForProviders(changedProviders);
					}
				} else {
					this.#suppressedSelectors.clear();
					this.#selectorCircuits.clear();
				}
				this.#modelBindingsApplier.apply();
			} finally {
				this.#resumeRebuild();
			}
		});
		await this.#trackFullListing(reload);
	}

	#changedProviders(previousConfig: ModelsConfig | undefined): Set<string> {
		const changed = new Set<string>();
		const previousProviders = previousConfig?.providers ?? {};
		const nextProviders = this.#acceptedConfigValue?.providers ?? {};
		for (const provider of new Set([...Object.keys(previousProviders), ...Object.keys(nextProviders)])) {
			if (
				!isDeepStrictEqual(
					providerContinuityConfig(previousProviders[provider]),
					providerContinuityConfig(nextProviders[provider]),
				)
			)
				changed.add(provider);
		}
		return changed;
	}

	#snapshotProviderDiscovery(): Map<string, PreservedProviderDiscovery> {
		const modelsByProvider = new Map<string, Model<Api>[]>();
		for (const model of this.#models) {
			const models = modelsByProvider.get(model.provider) ?? [];
			models.push(model);
			modelsByProvider.set(model.provider, models);
		}
		const providers = new Set<string>([
			...modelsByProvider.keys(),
			...this.#discoveryManager.providerIds(),
			...this.#configuredDiscoveryEvidence.keys(),
			...this.#descriptorDiscoveryEvidence.keys(),
			...this.#descriptorDiscoveryGenerations.keys(),
			...this.#descriptorFetchResults.keys(),
			...this.#providerEvidenceApiKeys.keys(),
			...this.#credentiallessAuthFallbackProviders.keys(),
			...this.#optionalAuthPreflightGenerations.keys(),
			...this.#providerActivity.keys(),
		]);
		const snapshots = new Map<string, PreservedProviderDiscovery>();
		for (const provider of providers) {
			snapshots.set(provider, {
				models: [...(modelsByProvider.get(provider) ?? [])],
				discoveryState: this.#discoveryManager.getState(provider),
				configuredEvidence: this.#configuredDiscoveryEvidence.get(provider),
				descriptorEvidence: this.#descriptorDiscoveryEvidence.get(provider),
				descriptorGeneration: this.#descriptorDiscoveryGenerations.get(provider),
				descriptorFetchResult: this.#descriptorFetchResults.get(provider),
				providerEvidenceApiKey: this.#providerEvidenceApiKeys.get(provider),
				credentiallessFallback: this.#credentiallessAuthFallbackProviders.get(provider),
				optionalAuthPreflightGeneration: this.#optionalAuthPreflightGenerations.get(provider),
				activity: this.#providerActivity.get(provider),
			});
		}
		return snapshots;
	}

	#restoreUnchangedProviderDiscovery(
		snapshots: ReadonlyMap<string, PreservedProviderDiscovery>,
		changedProviders: ReadonlySet<string>,
	): void {
		const restoredProviders = new Set<string>();
		for (const provider of snapshots.keys()) {
			if (!changedProviders.has(provider)) restoredProviders.add(provider);
		}
		if (restoredProviders.size === 0) return;
		const setEntry = <T>(target: Map<string, T>, provider: string, value: T | undefined) => {
			if (value === undefined) target.delete(provider);
			else target.set(provider, value);
		};
		const providerActivity = new Map(this.#providerActivity);
		this.#models = [
			...this.#models.filter(model => !restoredProviders.has(model.provider)),
			...[...restoredProviders].flatMap(provider => snapshots.get(provider)!.models),
		];
		for (const provider of restoredProviders) {
			const snapshot = snapshots.get(provider)!;
			this.#discoveryManager.restoreState(provider, snapshot.discoveryState);
			setEntry(this.#configuredDiscoveryEvidence, provider, snapshot.configuredEvidence);
			setEntry(this.#descriptorDiscoveryEvidence, provider, snapshot.descriptorEvidence);
			setEntry(this.#descriptorDiscoveryGenerations, provider, snapshot.descriptorGeneration);
			setEntry(this.#descriptorFetchResults, provider, snapshot.descriptorFetchResult);
			setEntry(this.#providerEvidenceApiKeys, provider, snapshot.providerEvidenceApiKey);
			setEntry(this.#credentiallessAuthFallbackProviders, provider, snapshot.credentiallessFallback);
			setEntry(this.#optionalAuthPreflightGenerations, provider, snapshot.optionalAuthPreflightGeneration);
			if (snapshot.activity === undefined) providerActivity.delete(provider);
			else providerActivity.set(provider, snapshot.activity);
		}
		this.#providerActivity = providerActivity;
		this.#invalidateCanonicalIndex();
	}

	#clearSelectorStateForProviders(providers: ReadonlySet<string>): void {
		if (providers.size === 0) return;
		for (const selectors of [this.#suppressedSelectors, this.#selectorCircuits]) {
			for (const selector of [...selectors.keys()]) {
				const parsed = parseModelString(selector);
				if (parsed && providers.has(parsed.provider)) selectors.delete(selector);
			}
		}
	}

	/** @internal Mtime of the models.yml content the current static load published; undefined when unverified. */
	getLoadedModelsConfigMtime(): number | null | undefined {
		if (!this.#staticModelsLoaded || this.#lastStaticLoadMtimeUnverified) return undefined;
		return this.#lastStaticLoadMtime;
	}

	/** @internal Whether models.yml on disk still matches the published static config and its mtime. */
	isModelsConfigUnchanged(mtime: number | null | undefined): boolean {
		if (mtime === undefined || !this.#staticModelsLoaded || this.#lastStaticLoadMtimeUnverified) return false;
		if (this.#lastStaticLoadMtime !== mtime || this.#modelsConfigFile.getMtimeMs() !== mtime) return false;
		if (this.#modelsConfigSource) return true;
		this.#modelsConfigFile.invalidate();
		const content = this.#modelsConfigContentKey();
		this.#modelsConfigFile.invalidate();
		return sameModelsConfigContent(content, this.#lastStaticLoadContent);
	}

	/** Refresh the signed profile catalog online, then publish its accepted snapshot. */
	async refreshModelPresetProfilesFromRegistry(): Promise<ModelPresetRegistryRefreshResult> {
		const result = await refreshModelPresetRegistry({
			...this.#modelPresetRegistryDependencies,
			agentDir: this.#modelPresetRegistryAgentDir,
			knownManifestSha256: this.#loadedModelPresetRegistryManifestSha256,
		});
		await this.refreshStatic();
		return result;
	}

	/**
	 * Reload models from disk and refresh runtime provider discovery state.
	 * With `after`, the reload takes its place in the catalog queue now but starts once `after`
	 * settles, so a refresh queued in between runs on the config reloaded then. An offline reload
	 * with `after` is a config commit's reload: see {@link #commitReloadGate}. An optional `signal`
	 * cancels that commit wait without publishing the queued configuration.
	 */
	async refresh(
		strategy: ModelRefreshStrategy = "online-if-uncached",
		credentialSessionId?: string,
		after?: Promise<unknown>,
		signal?: AbortSignal,
		{
			refreshOAuth = true,
			onCommitPublished,
			onRecovered,
			recoveryProviders,
		}: {
			refreshOAuth?: boolean;
			onCommitPublished?: () => void;
			onRecovered?: (isCurrent: () => boolean) => void;
			recoveryProviders?: ReadonlySet<string>;
		} = {},
	): Promise<void> {
		if (this.#disposed) return;
		let commitGateAdmitted: PromiseWithResolvers<void> | undefined;
		let commitGate: Promise<void> | undefined;
		if (strategy === "offline" && after !== undefined) {
			commitGateAdmitted = Promise.withResolvers<void>();
			commitGate = this.#commitReloadGate(after, commitGateAdmitted.promise, signal);
		}
		// Observe the gate immediately: if a catalog mutation is still ahead of this reload,
		// its timeout/cancellation must not become an unhandled rejection or wait for that mutation.
		const commitGateOutcome = commitGate?.then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);
		// A full reload can reintroduce last-known disk rows before online discovery,
		// even in the restoring scope. Only scoped provider discovery may proceed.
		for (let wait = commitGate ? undefined : this.#foreignSavedModelRestore(undefined); wait; ) {
			await wait;
			if (this.#disposed) return;
			wait = this.#foreignSavedModelRestore(undefined);
		}
		// models.yml read/parse failures do not throw: they leave a config error instead.
		let configFailed = false;
		const run = this.#enqueueCatalogMutation(async () => {
			// Mark queue admission: the commit wait, its timeout and its abort listener stay active
			// until the reload's queue slot is actually entered, not merely until prerequisites settle.
			commitGateAdmitted?.resolve();
			if (commitGateOutcome) {
				const outcome = await commitGateOutcome;
				if (!outcome.ok) return;
			} else {
				await after?.catch(() => undefined);
				const drain = this.#pendingCommitDispatchDrain();
				if (drain) await drain;
			}
			if (this.#disposed) {
				// A commit reload that disposal skipped never applied the saved configuration.
				if (commitGate) configFailed = true;
				return;
			}
			if (commitGate && signal?.aborted) throw new Error(COMMIT_RELOAD_CANCELLED_MESSAGE);
			this.#pendingSetupListing = undefined;
			const configPath = this.getModelsConfigPath();
			// Settings overrides can change the set of required listings without
			// changing either the registry generation or the file identity.
			const disabled = getDisabledProviderIdsFromSettings(this.#settings);
			const setupGeneration =
				commitGate && onCommitPublished && configPath ? pendingProviderGeneration(configPath) : undefined;
			const recover =
				strategy !== "offline" && !this.#stagedReloadCandidate && configPath && providerReloadPending(configPath)
					? await prepareProviderReloadRecovery(configPath)
					: undefined;
			if (this.#disposed) return;
			// Only a reload that started after a failed commit can clear that failure; an older
			// refresh that loaded the previous configuration must not admit work over the old catalog.
			const observedSavedModelCommitGeneration = this.#savedModelCommitGeneration;
			const refreshGeneration = ++this.#catalogRefreshGeneration;
			const providerRefreshFence: ProviderRefreshFence = {
				generations: new Map(this.#providerRefreshGenerations),
				refreshOAuth,
				recoveryProviders,
				incompleteListings: setupGeneration ? new Set() : undefined,
			};
			this.#suspendRebuild();
			let discoveryComplete: boolean;
			try {
				// A commit can replace models.yml within the same mtime tick: never skip its reload.
				if (commitGate || recover) this.#staticModelsLoaded = false;
				this.#reloadStaticModels();
				// Only models.yml failures fail the commit; preset-registry errors leave it published (as provider setup reports).
				configFailed = this.#configError?.id === "models";
				this.#suppressedSelectors.clear();
				this.#selectorCircuits.clear();
				discoveryComplete = await this.#refreshRuntimeDiscoveries(
					strategy,
					undefined,
					refreshGeneration,
					providerRefreshFence,
					credentialSessionId,
				);
				if (refreshGeneration === this.#catalogRefreshGeneration) this.#modelBindingsApplier.apply();
			} finally {
				this.#resumeRebuild();
			}
			// Disposal can resolve a queued refresh without ever publishing the new catalog.
			// An offline commit reload can load the new configuration before configured discovery
			// is complete; keep the restart guard until discovery can prove the committed generation,
			// so a restarted reader still refuses an unrelated fallback.
			const sameProviders = isDeepStrictEqual(disabled, getDisabledProviderIdsFromSettings(this.#settings));
			if (
				commitGate &&
				!providerRefreshFence.sessionOnlyRecovery &&
				sameProviders &&
				!this.#disposed &&
				!configFailed &&
				refreshGeneration === this.#catalogRefreshGeneration
			) {
				if (discoveryComplete) {
					if (credentialSessionId === undefined) onCommitPublished?.();
				} else if (setupGeneration && providerRefreshFence.incompleteListings?.size === 1) {
					const [provider] = providerRefreshFence.incompleteListings;
					this.#pendingSetupListing = {
						provider,
						scope: credentialSessionId,
						generation: setupGeneration,
						refresh: refreshGeneration,
						disabled,
					};
				}
			}
			if (
				!this.#disposed &&
				!configFailed &&
				discoveryComplete &&
				sameProviders &&
				refreshGeneration === this.#catalogRefreshGeneration &&
				recover
			) {
				// One credential scope cannot certify the file-wide marker for other scopes.
				// It may complete its own recovery, while only an unscoped sweep retires it.
				const current = recover(!providerRefreshFence.sessionOnlyRecovery, credentialSessionId === undefined);
				if (current) onRecovered?.(current);
			}
			// A later complete reload republished the config a failed commit reload left unapplied.
			if (
				!configFailed &&
				this.#savedModelCommit?.failed &&
				observedSavedModelCommitGeneration >= this.#savedModelCommit.generation
			)
				this.#savedModelCommit = undefined;
		});
		const committed = commitGateOutcome
			? commitGateOutcome.then(outcome => {
					if (!outcome.ok) throw outcome.error;
					return run;
				})
			: run;
		if (commitGateOutcome) {
			// Commits have their own admission fence and can time out before entering the queue.
			this.#trackSavedModelCommit(committed, () => configFailed);
			return committed;
		}
		return this.#trackFullListing(run, strategy !== "offline");
	}

	// Catalog mutations serialize: the newest queued reload drains all earlier listings.
	async #trackFullListing(run: Promise<void>, online = false): Promise<void> {
		this.#fullListingGeneration++;
		this.#pendingFullListing = run;
		try {
			await run;
		} catch (error) {
			if (online) {
				this.#configuredDiscoveryEvidence.clear();
				this.#descriptorDiscoveryEvidence.clear();
			}
			throw error;
		} finally {
			if (this.#pendingFullListing === run) this.#pendingFullListing = undefined;
		}
	}

	/**
	 * A reload ahead of a commit in the catalog queue can still read the newly renamed
	 * file. Wait only for existing dispatches, never for the commit queued behind us.
	 * Pending commits refuse new leases; disposal also releases every dispatch.
	 */
	#pendingCommitDispatchDrain(): Promise<unknown> | undefined {
		if (!this.hasPendingSavedModelCommit() || !this.#modelDispatchLeases.size) return undefined;
		return Promise.all([...this.#modelDispatchLeases].map(lease => lease.promise));
	}

	/**
	 * A config commit's reload takes its queue slot synchronously, without waiting for restores, so
	 * discovery started after the commit resolves the committed descriptor. It runs once `after`
	 * settles, every restore holder admitted before it has released, no earlier dispatch protects
	 * the old catalog, and its queue slot is actually entered, or once the registry is disposed;
	 * holders admitted later wait for it (see {@link reserveSavedModelRestore}). The wait is
	 * bounded: a stalled holder, an earlier catalog mutation, or cancellation rejects the reload
	 * with an actionable outcome instead of publishing over the live lease.
	 */
	#commitReloadGate(after: Promise<unknown>, admitted: Promise<unknown>, signal?: AbortSignal): Promise<void> {
		const holders = [...this.#savedModelRestoreReservations.values()].map(
			reservation => reservation.released.promise,
		);
		const dispatches = [...this.#modelDispatchLeases].map(lease => lease.promise);
		const settled = Promise.all([after.catch(() => undefined), ...holders, ...dispatches, admitted]);
		return this.#waitForCommitReloadGate(settled, signal);
	}

	#waitForCommitReloadGate(settled: Promise<unknown>, signal?: AbortSignal): Promise<void> {
		if (this.#disposed) return Promise.resolve();
		if (signal?.aborted) return Promise.reject(new Error(COMMIT_RELOAD_CANCELLED_MESSAGE));
		const disposeWaiters = this.#disposeWaiters;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let finished = false;
		let timer: NodeJS.Timeout | undefined;
		const onDisposed = () => finish();
		const onAborted = () => finish(new Error(COMMIT_RELOAD_CANCELLED_MESSAGE));
		function finish(error?: Error): void {
			if (finished) return;
			finished = true;
			if (timer !== undefined) clearTimeout(timer);
			disposeWaiters.delete(onDisposed);
			signal?.removeEventListener("abort", onAborted);
			if (error) reject(error);
			else resolve();
		}
		disposeWaiters.add(onDisposed);
		signal?.addEventListener("abort", onAborted, { once: true });
		const timeoutMs = this.#commitReloadWaitTimeoutMs;
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timer = setTimeout(
				() =>
					finish(
						new Error(
							`Provider configuration reload timed out after ${timeoutMs}ms waiting for active saved-model restores or dispatches to release; the saved configuration was not published to the model catalog. Retry after active requests finish.`,
						),
					),
				timeoutMs,
			);
		}
		settled.then(
			() => finish(),
			() => finish(),
		);
		return promise;
	}

	/** Settles once `promise` settles or the registry is disposed, without retaining a dispose registration. */
	#untilDisposed(promise: Promise<unknown>): Promise<void> {
		if (this.#disposed) return Promise.resolve();
		const { promise: settled, resolve } = Promise.withResolvers<void>();
		const settle = (): void => {
			this.#disposeWaiters.delete(settle);
			resolve();
		};
		this.#disposeWaiters.add(settle);
		promise.then(settle, settle);
		return settled;
	}

	#trackSavedModelCommit(run: Promise<void>, configFailed: () => boolean): void {
		const generation = ++this.#savedModelCommitGeneration;
		const commit: SavedModelCommit = {
			generation,
			pending: true,
			failed: false,
			settled: run.then(
				() => {
					commit.pending = false;
					commit.failed = configFailed();
				},
				(error: unknown) => {
					commit.pending = false;
					commit.failed = true;
					// The reload error can name the config path; keep it out of logs.
					logger.debug("Provider setup commit reload failed", {
						error: error instanceof Error ? error.name : typeof error,
					});
				},
			),
		};
		this.#savedModelCommit = commit;
	}

	/** @internal Identity of the latest commit reload; changes synchronously when a commit is queued. */
	get savedModelCommitGeneration(): number {
		return this.#savedModelCommitGeneration;
	}

	/** @internal A commit reload is queued and has not settled. Synchronous, for admission checks. */
	hasPendingSavedModelCommit(): boolean {
		return this.#savedModelCommit?.pending === true;
	}

	/**
	 * @internal Settles with the pending commit reload, or once the registry is disposed; `undefined`
	 * when none is pending or the registry is disposed (its commit may then never settle).
	 * At transport handoff a caller can itself hold a dispatch lease blocking that commit.
	 * Do not wait in that case: the still-pending flag makes the send fail closed.
	 */
	pendingSavedModelCommit(atTransportHandoff = false): Promise<void> | undefined {
		if (atTransportHandoff && this.#modelDispatchLeases.size > 0) return undefined;
		const commit = this.#savedModelCommit;
		return commit?.pending && !this.#disposed ? this.#untilDisposed(commit.settled) : undefined;
	}

	/** @internal The latest commit reload failed or left a models.yml error that no later reload cleared. */
	hasFailedSavedModelCommit(): boolean {
		return this.#savedModelCommit?.failed === true;
	}

	/** @internal Join only startup discovery for this credential scope, not unrelated catalog work. */
	pendingStartupDiscovery(credentialSessionId?: string): Promise<void> | undefined {
		return this.#backgroundRefreshes.get(`online-if-uncached\u0000${credentialSessionId ?? ""}`);
	}

	/**
	 * @internal Wait for the latest queued commit reload to settle, then reject if it failed or left
	 * a models.yml config error. This is read-only synchronization: it takes no restore reservation
	 * and does not mutate, clean up, discover, or refresh the catalog.
	 */
	async waitForSavedModelCommit(): Promise<void> {
		for (;;) {
			if (this.#disposed) throw new Error("Model registry is disposed");
			const pending = this.pendingSavedModelCommit();
			if (pending) {
				await pending;
				continue;
			}
			if (this.hasFailedSavedModelCommit())
				throw new Error("Provider configuration changed but could not be reloaded; saved model was not restored.");
			return;
		}
	}

	/**
	 * @internal Holds a provider-setup catalog commit reload until the returned release runs. The
	 * lease is granted synchronously with the admission verdict: pending or failed commits and a
	 * disposed registry refuse it, and a commit queued afterwards waits for every active lease.
	 */
	reserveModelDispatch(): (() => void) | undefined {
		if (this.#disposed || this.hasPendingSavedModelCommit() || this.hasFailedSavedModelCommit()) return undefined;
		const lease = Promise.withResolvers<void>();
		this.#modelDispatchLeases.add(lease);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#modelDispatchLeases.delete(lease);
			lease.resolve();
		};
	}

	refreshInBackground(strategy: ModelRefreshStrategy = "online-if-uncached", credentialSessionId?: string): void {
		// Each credential context has an isolated discovery catalog. Coalescing every
		// request behind one global promise discarded B's refresh when A was pending.
		// Equivalent contexts still coalesce; distinct ones queue through the catalog
		// mutation tail so their overlays remain independently populated.
		const contextKey = `${strategy}\u0000${credentialSessionId ?? ""}`;
		if (this.#backgroundRefreshes.has(contextKey)) return;
		const refreshPromise = this.refresh(strategy, credentialSessionId)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefreshes.get(contextKey) === refreshPromise) {
					this.#backgroundRefreshes.delete(contextKey);
				}
			});
		this.#backgroundRefreshes.set(contextKey, refreshPromise);
	}

	// Selector matching ignores case, but discovery and credential ownership use exact provider IDs.
	#pendingSavedListing(providers: ReadonlySet<string>): Promise<void> | undefined {
		if (this.#pendingFullListing) return this.#pendingFullListing;
		for (const [provider, pending] of this.#pendingProviderRefreshes) {
			if (providers.has(provider.toLowerCase())) return pending;
		}
		return undefined;
	}

	/** @internal Outside restore reservations, fence the primary and any successor through synchronous admission. */
	async waitForSavedModelListings(...providers: string[]): Promise<() => boolean> {
		const names = new Set(providers.map(provider => provider.toLowerCase()));
		for (;;) {
			if (this.#disposed) throw new Error("Model registry is disposed");
			const pending = this.#pendingSavedListing(names);
			if (pending) {
				await this.#untilDisposed(pending);
				continue;
			}
			return this.captureSavedModelListings(...providers);
		}
	}

	/** @internal Capture before reading the catalog; a fallback's provider may only be known after selection. */
	captureSavedModelListings(...providers: string[]): (selectedProvider?: string) => boolean {
		const fullGeneration = this.#fullListingGeneration;
		const names = new Set(providers.map(provider => provider.toLowerCase()));
		const pending = this.#pendingFullListing !== undefined;
		const pendingProviders = new Set([...this.#pendingProviderRefreshes.keys()].map(id => id.toLowerCase()));
		const generations = new Map(this.#providerRefreshGenerations);
		return selectedProvider => {
			if (pending || this.#disposed || this.#fullListingGeneration !== fullGeneration) return false;
			const selected = selectedProvider?.toLowerCase();
			for (const name of pendingProviders) {
				if (name === selected || names.has(name)) return false;
			}
			for (const [provider, generation] of this.#providerRefreshGenerations) {
				const name = provider.toLowerCase();
				if ((name === selected || names.has(name)) && generations.get(provider) !== generation) return false;
			}
			return true;
		};
	}

	async refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy = "online",
		credentialSessionId?: string,
		{ refreshOAuth = true }: { refreshOAuth?: boolean } = {},
	): Promise<void> {
		if (this.#disposed) return;
		// Offline refresh can reuse another account's last-known rows, even for this scope.
		const scope = strategy === "offline" ? undefined : credentialSessionId;
		for (let wait = this.#foreignSavedModelRestore(scope); wait; ) {
			await wait;
			if (this.#disposed) return;
			wait = this.#foreignSavedModelRestore(scope);
		}
		const providerRefreshGeneration = (this.#providerRefreshGenerations.get(providerId) ?? 0) + 1;
		this.#providerRefreshGenerations.set(providerId, providerRefreshGeneration);
		const run = this.#enqueueCatalogMutation(async () => {
			if (this.#disposed) return;
			const refreshGeneration = this.#catalogRefreshGeneration;
			const pending = this.#pendingSetupListing;
			const file = this.getModelsConfigPath();
			const finishSetup =
				strategy === "online" &&
				file &&
				pending?.provider === providerId &&
				pending.scope === credentialSessionId &&
				pending.refresh === refreshGeneration &&
				isDeepStrictEqual(pending.disabled, getDisabledProviderIdsFromSettings(this.#settings)) &&
				!this.#stagedReloadCandidate &&
				pending.generation === pendingProviderGeneration(file)
					? await prepareProviderReloadRecovery(file)
					: undefined;
			if (this.#disposed) return;
			this.#suspendRebuild();
			try {
				// A provider refresh only updates discovery for this provider.
				// Static catalog changes are serialized through refresh().
				for (const selector of this.#suppressedSelectors.keys()) {
					if (selector.startsWith(`${providerId}/`)) {
						this.#suppressedSelectors.delete(selector);
					}
				}
				for (const selector of this.#selectorCircuits.keys()) {
					if (selector.startsWith(`${providerId}/`)) {
						this.#selectorCircuits.delete(selector);
					}
				}
				const complete = await this.#refreshRuntimeDiscoveries(
					strategy,
					new Set([providerId]),
					refreshGeneration,
					{
						providerId,
						generation: providerRefreshGeneration,
						refreshOAuth,
						requiredSetupListing: finishSetup ? providerId : undefined,
					},
					credentialSessionId,
				);
				if (
					refreshGeneration === this.#catalogRefreshGeneration &&
					this.#providerRefreshGenerations.get(providerId) === providerRefreshGeneration
				) {
					this.#modelBindingsApplier.apply();
					if (
						complete &&
						finishSetup &&
						!this.#disposed &&
						pending === this.#pendingSetupListing &&
						file &&
						pending &&
						isDeepStrictEqual(pending.disabled, getDisabledProviderIdsFromSettings(this.#settings)) &&
						pending.generation === pendingProviderGeneration(file) &&
						finishSetup(true, credentialSessionId === undefined)
					)
						this.#pendingSetupListing = undefined;
				}
			} finally {
				this.#resumeRebuild();
			}
		});
		// Catalog mutations serialize, so waiting for the newest generation also drains earlier ones.
		if (this.#providerRefreshGenerations.get(providerId) === providerRefreshGeneration)
			this.#pendingProviderRefreshes.set(providerId, run);
		try {
			await run;
		} catch (error) {
			// An unexpected rejection can precede normal discovery failure bookkeeping.
			this.#configuredDiscoveryEvidence.delete(providerId);
			this.#descriptorDiscoveryEvidence.delete(providerId);
			throw error;
		} finally {
			if (this.#pendingProviderRefreshes.get(providerId) === run) this.#pendingProviderRefreshes.delete(providerId);
		}
	}

	/**
	 * @internal Defer discovery admitted for other credential contexts until a resumed scope has
	 * cleaned and selected its saved models. Same-scope online provider discovery proceeds. Reservations for
	 * different scopes serialize at acquisition, before the holder waits on anything, so two
	 * holders never wait on each other. Callers must release in `finally`.
	 *
	 * A pending commit reload (`refresh("offline", scope, after)`) is admitted ahead of new holders
	 * and runs once current holders release. A holder must therefore never await same-scope discovery
	 * or cleanup queued after that commit while holding its lease: check
	 * {@link hasPendingSavedModelCommit} right before each admission and, if one is pending, release
	 * and reserve again. Acquisition waits for pending commit reloads and rejects if the latest one
	 * failed or left a config error (until a later commit or complete reload succeeds without one), or once the registry is disposed.
	 */
	async reserveSavedModelRestore(credentialSessionId: string): Promise<() => void> {
		for (;;) {
			if (this.#disposed) throw new Error("Model registry is disposed");
			const commit = this.#savedModelCommit;
			if (commit?.pending) {
				// A commit's pending write can outlive disposal; disposal settles this wait.
				await this.#untilDisposed(commit.settled);
				continue;
			}
			const wait = this.#foreignSavedModelRestore(credentialSessionId);
			if (!wait) break;
			await wait;
		}
		// Checked with the grant: a restore never adopts the descriptors a failed commit reload left.
		if (this.#savedModelCommit?.failed)
			throw new Error("Provider configuration changed but could not be reloaded; saved model was not restored.");
		const reservation = this.#savedModelRestoreReservations.get(credentialSessionId) ?? {
			count: 0,
			released: Promise.withResolvers<void>(),
		};
		reservation.count++;
		this.#savedModelRestoreReservations.set(credentialSessionId, reservation);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--reservation.count > 0) return;
			if (this.#savedModelRestoreReservations.get(credentialSessionId) === reservation)
				this.#savedModelRestoreReservations.delete(credentialSessionId);
			// Apply deferred reloads before waiters resume, so a queued refresh sees their state.
			this.#applyDeferredSavedModelRestoreReloads();
			reservation.released.resolve();
		};
	}

	// A static reload republishes last-known disk rows, even another account's. While any scope
	// is restoring saved models, defer it; otherwise run it synchronously.
	#afterSavedModelRestores(reload: () => void): void {
		if (this.#savedModelRestoreReservations.size === 0) {
			reload();
			return;
		}
		this.#savedModelRestoreDeferredReloads.push(reload);
	}

	#applyDeferredSavedModelRestoreReloads(): void {
		while (this.#savedModelRestoreReservations.size === 0) {
			const reload = this.#savedModelRestoreDeferredReloads.shift();
			if (!reload) return;
			if (this.#disposed) {
				this.#savedModelRestoreDeferredReloads.length = 0;
				return;
			}
			// Runs from a holder's `finally`: one failed reload must neither throw there nor drop later ones.
			try {
				reload();
			} catch {
				logger.warn("deferred model catalog reload failed");
			}
		}
	}

	// Checked synchronously right before admission: an await between the check and the
	// enqueue would let a reservation and its cleanup slip in ahead of this refresh.
	#foreignSavedModelRestore(credentialSessionId: string | undefined): Promise<void> | undefined {
		for (const [scope, reservation] of this.#savedModelRestoreReservations) {
			if (scope !== credentialSessionId) return reservation.released.promise;
		}
		return undefined;
	}

	/** @internal A dedicated registry may have loaded another account's rows before pin replay. */
	async invalidateUnscopedSavedModels(providerId: string, credentialSessionId: string): Promise<boolean> {
		const provider = this.getRefreshableProviders().find(id => id.toLowerCase() === providerId.toLowerCase());
		if (
			!provider ||
			!(
				this.authStorage.hasSessionCredentialSelector(provider, credentialSessionId) ||
				this.authStorage.hasSessionCredentialAuto(provider, credentialSessionId)
			)
		)
			return false;
		let invalidated = false;
		// Wait for earlier refreshes to publish before validating the catalog they left.
		await this.#enqueueCatalogMutation(async () => {
			if (this.#disposed) return;
			const staticIds = this.#providerActivity.get(provider)?.staticModelIds;
			const ids = new Set<string>();
			for (const model of this.#models) {
				if (model.provider === provider && !staticIds?.has(model.id)) ids.add(model.id);
			}
			// Bind even a cold AUTO session before descriptor discovery can peek the global pool.
			const coldAuto =
				this.authStorage.hasSessionCredentialAuto(provider, credentialSessionId) &&
				this.authStorage.getSessionCredentialRowId(provider, credentialSessionId) === undefined;
			if (!ids.size && !coldAuto) return;
			const configured = this.#discoveryManager.providers.find(entry => entry.provider === provider);
			const baseUrl = configured
				? this.#effectiveDiscoveryProviderConfig(configured).baseUrl
				: this.#getProviderBaseUrlForDiscovery(provider);
			// A failed secondary credential invalidates evidence, not the entire chain.
			const key = await this.#savedModelEvidenceKey(provider, credentialSessionId, baseUrl);
			if (this.#disposed || !ids.size) return;
			const evidence = configured
				? this.#currentConfiguredEvidence(provider)
				: this.#descriptorDiscoveryEvidence.get(provider);
			// Keep the live catalog for the same account even if another owner replaced the
			// disk cache. Treat a missing key or missing provenance as unverified.
			if (
				isAuthenticatedOrKeyless(key) &&
				evidence &&
				evidence.authGeneration === this.#getProviderEvidenceGeneration(provider, key) &&
				evidence.endpoint === this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "")
			) {
				for (const id of evidence.modelIds) ids.delete(id);
			}
			if (ids.size && this.#removeDescriptorDiscoveredModels(provider, ids)) {
				this.#invalidateCanonicalIndex();
				invalidated = true;
			}
		});
		return invalidated;
	}

	#currentConfiguredEvidence(provider: string): ConfiguredDiscoveryEvidence | undefined {
		const evidence = this.#configuredDiscoveryEvidence.get(provider);
		if (
			evidence &&
			evidence.configurationGeneration ===
				this.authStorage.getProviderConfigurationGeneration(provider, this.#authStorageConfigOwner)
		)
			return evidence;
		return undefined;
	}

	// Resolve the same scoped credential as a normal lookup without rendering it onto shared rows.
	#savedModelEvidenceKey(provider: string, sessionId: string | undefined, baseUrl: string | undefined) {
		// Copilot discovery is bound to the selected account and its enterprise host,
		// not the short-lived inference credential returned by a normal lookup.
		if (
			provider === "github-copilot" &&
			this.authStorage.getEffectiveCredentialType(provider, sessionId, { owner: this.#authStorageConfigOwner }) ===
				"oauth"
		) {
			const account = this.authStorage.getCopilotDiscoveryAccount(sessionId, {
				owner: this.#authStorageConfigOwner,
				baseUrl,
			});
			if (!account) return undefined;
			return this.#peekApiKeyForProvider(provider, {
				baseUrl,
				credentialSessionId: sessionId,
				credentialRowId: account.rowId,
				refreshOAuth: false,
			}).catch(() => undefined);
		}
		return this.getApiKeyForProvider(provider, sessionId, baseUrl, { applyAuthHeaders: false }).catch(
			() => undefined,
		);
	}

	#verifiedCachedEndpointListing(
		cache: CacheEntry<Api> | null,
	): { modelIds: readonly string[]; withheldModelIds: readonly string[] } | undefined {
		if (
			cache === null ||
			!cache.fresh ||
			!cache.authoritative ||
			cache.dynamicModelIds === undefined ||
			cache.dynamicModelProvenance === undefined ||
			cache.withdrawalEvidenceVersion !== MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION
		)
			return undefined;
		return { modelIds: cache.dynamicModelIds, withheldModelIds: cache.withheldModelIds ?? [] };
	}

	#configuredCachedListing(
		configured: DiscoveryProviderConfig,
		key: string | undefined,
	): { modelIds: readonly string[]; withheldModelIds: readonly string[] } | undefined {
		try {
			// A cold registry may rebuild evidence. A registry that observed a
			// configuration change must not revive its invalidated listing from disk.
			if (
				this.#configuredDiscoveryEvidence.has(configured.provider) &&
				!this.#currentConfiguredEvidence(configured.provider)
			)
				return undefined;
			const effective = this.#effectiveDiscoveryProviderConfig(configured);
			const expectedAuthGeneration = this.#getProviderEvidenceGeneration(effective.provider, key);
			const expectedEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(effective.baseUrl ?? "");
			const expectedProvenance = fingerprintConfiguredDiscoveryRequestShape(
				effective,
				expectedAuthGeneration,
				expectedEndpoint,
			);
			if (expectedProvenance === undefined) return undefined;
			const cache = this.#readModelCache<Api>(effective.provider, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
			if (cache === null || cache.dynamicModelProvenance !== expectedProvenance) return undefined;
			return this.#verifiedCachedEndpointListing(cache);
		} catch {
			return undefined;
		}
	}

	#descriptorCachedListing(
		provider: string,
		key: string | undefined,
		baseUrl: string | undefined,
		credentialSessionId?: string,
	): { modelIds: readonly string[]; withheldModelIds: readonly string[] } | undefined {
		const expectedAuthGeneration = this.#getProviderEvidenceGeneration(provider, key);
		const expectedEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "");
		let copilotAccount: { rowId: number; host: string } | undefined;
		if (provider === "github-copilot" && key !== undefined) {
			try {
				const copilotOAuth =
					this.authStorage.getEffectiveCredentialType(provider, credentialSessionId, {
						owner: this.#authStorageConfigOwner,
					}) === "oauth";
				const hasSessionRow =
					this.authStorage.getSessionCredentialRowId(provider, credentialSessionId) !== undefined;
				const rowId = copilotOAuth
					? this.authStorage.getCopilotDiscoveryAccount(credentialSessionId, {
							owner: this.#authStorageConfigOwner,
							baseUrl,
						})?.rowId
					: (this.authStorage.getSelectedOAuthCredentialRowId(provider, credentialSessionId, {
							owner: this.#authStorageConfigOwner,
						}) ??
						(hasSessionRow
							? this.authStorage.getSessionCredentialRowId(provider, credentialSessionId)
							: undefined));
				if (rowId !== undefined)
					copilotAccount = {
						rowId,
						host: getGitHubCopilotBaseUrl(parseGitHubCopilotApiKey(key).enterpriseUrl),
					};
			} catch {
				return undefined;
			}
		}
		const expectedProvenance = fingerprintDescriptorDiscoveryProvenance(
			provider,
			expectedAuthGeneration,
			expectedEndpoint,
			undefined,
			copilotAccount,
		);
		if (expectedProvenance === undefined) return undefined;
		const cache = this.#readModelCache<Api>(provider, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath);
		if (cache === null || cache.dynamicModelProvenance !== expectedProvenance) return undefined;
		return this.#verifiedCachedEndpointListing(cache);
	}

	#currentEndpointListingIncludes(
		evidenceModelId: string,
		provider: string,
		configured: DiscoveryProviderConfig | undefined,
		key: string | undefined,
		baseUrl: string | undefined,
		credentialSessionId?: string,
	): boolean {
		const expectedAuthGeneration = this.#getProviderEvidenceGeneration(provider, key);
		const expectedEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "");
		if (configured) {
			const state = this.#discoveryManager.getState(provider);
			const evidence = this.#currentConfiguredEvidence(provider);
			if (evidence && evidence.authGeneration === expectedAuthGeneration && evidence.endpoint === expectedEndpoint) {
				if (evidence.modelIds.has(evidenceModelId)) return true;
				// A successful current listing is authoritative about absence. A failed,
				// cached, or demoted result can still be superseded by a newer cached row.
				if (
					state !== undefined &&
					state.error === undefined &&
					!state.stale &&
					(state.status === "ok" || state.status === "empty")
				)
					return false;
			}
			const cached = this.#configuredCachedListing(configured, key);
			return (
				!!cached && cached.modelIds.includes(evidenceModelId) && !cached.withheldModelIds.includes(evidenceModelId)
			);
		}
		const descriptor = this.#descriptorDiscoveryEvidence.get(provider);
		if (
			descriptor?.fresh === true &&
			descriptor.authGeneration === expectedAuthGeneration &&
			descriptor.endpoint === expectedEndpoint
		)
			return descriptor.modelIds.has(evidenceModelId);
		const cached = this.#descriptorCachedListing(provider, key, baseUrl, credentialSessionId);
		return (
			!!cached && cached.modelIds.includes(evidenceModelId) && !cached.withheldModelIds.includes(evidenceModelId)
		);
	}

	#currentProviderListingAvailable(
		provider: string,
		configured: DiscoveryProviderConfig | undefined,
		key: string | undefined,
		baseUrl: string | undefined,
		credentialSessionId?: string,
	): boolean {
		const expectedAuthGeneration = this.#getProviderEvidenceGeneration(provider, key);
		const expectedEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "");
		if (configured) {
			const state = this.#discoveryManager.getState(provider);
			if (state?.error !== undefined) return false;
			const evidence = this.#currentConfiguredEvidence(provider);
			if (evidence && evidence.authGeneration === expectedAuthGeneration && evidence.endpoint === expectedEndpoint) {
				if (state?.status === "ok" || state?.status === "empty") return true;
				if (state?.status === "cached") return this.#configuredCachedListing(configured, key) !== undefined;
				return false;
			}
			return (
				(state === undefined || state.status === "cached") &&
				this.#configuredCachedListing(configured, key) !== undefined
			);
		}
		const descriptor = this.#descriptorDiscoveryEvidence.get(provider);
		if (
			descriptor?.fresh === true &&
			descriptor.authGeneration === expectedAuthGeneration &&
			descriptor.endpoint === expectedEndpoint
		)
			return true;
		return this.#descriptorCachedListing(provider, key, baseUrl, credentialSessionId) !== undefined;
	}

	/**
	 * @internal Whether `model` is a static catalog entry, or a discovered one that the provider's
	 * current endpoint listed for this scope's credential. An offline reload can carry a cached row
	 * from a previous endpoint, rebased onto the current one; that row has no such evidence.
	 */
	async hasCurrentModelEvidence(model: Model<Api>, credentialSessionId: string | undefined): Promise<boolean> {
		const provider = model.provider;
		// An OpenRouter route/date-suffix alias is resolved from a catalog row: evidence describes
		// that source row, not the synthesized requested id.
		const evidenceModel = getResolverAliasSource(model) ?? model;
		if (this.#providerActivity.get(provider)?.staticModelIds.has(evidenceModel.id)) return true;
		const configured = this.#discoveryManager.providers.find(entry => entry.provider === provider);
		const baseUrl = configured
			? this.#effectiveDiscoveryProviderConfig(configured).baseUrl
			: this.#getProviderBaseUrlForDiscovery(provider, credentialSessionId);
		const key = await this.#savedModelEvidenceKey(provider, credentialSessionId, baseUrl);
		// An unresolved scope must not fall back to the last discovery key for this provider.
		if (!isAuthenticatedOrKeyless(key)) return false;
		return this.#currentEndpointListingIncludes(
			evidenceModel.id,
			provider,
			configured,
			key,
			baseUrl,
			credentialSessionId,
		);
	}

	/**
	 * @internal Whether a live or cached discovery listing for this scope's credential and
	 * current endpoint actually included `model`. Static config rows do not count as listing evidence.
	 */
	async hasCurrentModelListingEvidence(model: Model<Api>, credentialSessionId: string | undefined): Promise<boolean> {
		const provider = model.provider;
		const evidenceModel = getResolverAliasSource(model) ?? model;
		const configured = this.#discoveryManager.providers.find(entry => entry.provider === provider);
		const baseUrl = configured
			? this.#effectiveDiscoveryProviderConfig(configured).baseUrl
			: this.#getProviderBaseUrlForDiscovery(provider, credentialSessionId);
		const key = await this.#savedModelEvidenceKey(provider, credentialSessionId, baseUrl);
		if (!isAuthenticatedOrKeyless(key)) return false;
		return this.#currentEndpointListingIncludes(
			evidenceModel.id,
			provider,
			configured,
			key,
			baseUrl,
			credentialSessionId,
		);
	}

	/**
	 * @internal Whether this provider has a conclusive current-endpoint listing for the scope's
	 * credential, live or cached with matching provenance. Failed or incomplete listings do not count.
	 */
	async hasCurrentProviderListingEvidence(
		providerId: string,
		credentialSessionId: string | undefined,
	): Promise<boolean> {
		const provider = providerId;
		const configured = this.#discoveryManager.providers.find(entry => entry.provider === provider);
		const baseUrl = configured
			? this.#effectiveDiscoveryProviderConfig(configured).baseUrl
			: this.#getProviderBaseUrlForDiscovery(provider, credentialSessionId);
		const key = await this.#savedModelEvidenceKey(provider, credentialSessionId, baseUrl);
		if (!isAuthenticatedOrKeyless(key)) return false;
		return this.#currentProviderListingAvailable(provider, configured, key, baseUrl, credentialSessionId);
	}

	/**
	 * @internal Whether a successful current-endpoint response for this scope's credential
	 * actually excluded `model`. Missing or stale evidence, including a failed provider listing,
	 * never counts as exclusion.
	 */
	async isModelExcludedByCurrentEndpoint(
		model: Model<Api>,
		credentialSessionId: string | undefined,
	): Promise<boolean> {
		const provider = model.provider;
		if (this.#providerActivity.get(provider)?.staticModelIds.has(model.id)) return false;
		const configured = this.#discoveryManager.providers.find(entry => entry.provider === provider);
		const baseUrl = configured
			? this.#effectiveDiscoveryProviderConfig(configured).baseUrl
			: this.#getProviderBaseUrlForDiscovery(provider, credentialSessionId);
		const key = await this.#savedModelEvidenceKey(provider, credentialSessionId, baseUrl);
		if (!isAuthenticatedOrKeyless(key)) return false;
		const expectedAuthGeneration = this.#getProviderEvidenceGeneration(provider, key);
		const expectedEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "");
		if (configured) {
			const evidence = this.#currentConfiguredEvidence(provider);
			const state = this.#discoveryManager.getState(provider);
			return (
				state !== undefined &&
				state.error === undefined &&
				!state.stale &&
				evidence !== undefined &&
				evidence.authGeneration === expectedAuthGeneration &&
				evidence.endpoint === expectedEndpoint &&
				!evidence.modelIds.has(model.id)
			);
		}
		const descriptor = this.#descriptorDiscoveryEvidence.get(provider);
		return (
			descriptor?.fresh === true &&
			descriptor.authGeneration === expectedAuthGeneration &&
			descriptor.endpoint === expectedEndpoint &&
			!descriptor.modelIds.has(model.id)
		);
	}

	admitCachedProviderForStoredLiteralCredential(providerId: string, selector: AuthCredentialSelector): boolean {
		const cachedModels = this.#loadCachedProviderModelsForStoredLiteralCredential(providerId, selector);
		if (!cachedModels || cachedModels.length === 0) return false;

		this.#suspendRebuild();
		try {
			this.#mergeDiscoveredModels(cachedModels);
			this.#rebuildProviderActivity();
			this.#modelBindingsApplier.apply();
			return true;
		} finally {
			this.#resumeRebuild();
		}
	}

	/** @internal Validate an existing startup model without mutating a caller-supplied registry. */
	validateModelForStoredLiteralCredential(
		providerId: string,
		modelId: string,
		selector: AuthCredentialSelector,
	): boolean {
		if (!this.find(providerId, modelId)) return false;
		if (this.#resolveStaticModelReference(providerId, modelId)) return true;
		const cachedModels = this.#loadCachedProviderModelsForStoredLiteralCredential(providerId, selector, false);
		return cachedModels ? resolveProviderModelReference(providerId, modelId, cachedModels) !== undefined : false;
	}

	/** @internal Whether startup must establish credential-scoped cache provenance for this exact target. */
	requiresStoredLiteralCredentialCacheAdmission(providerId: string, modelId: string): boolean {
		return !this.find(providerId, modelId) || !this.#resolveStaticModelReference(providerId, modelId);
	}

	#loadCachedProviderModelsForStoredLiteralCredential(
		providerId: string,
		selector: AuthCredentialSelector,
		publishDiscoveryState = true,
	): Model<Api>[] | undefined {
		const supportsDiscovery =
			this.#discoveryManager.providerIds().has(providerId) ||
			PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === providerId);
		if (!supportsDiscovery) return undefined;
		const authEvidence = this.authStorage.getStoredLiteralApiKeyEvidenceGeneration(
			providerId,
			selector,
			this.#authStorageConfigOwner,
		);
		if (!authEvidence) return undefined;
		return [
			...this.#loadCachedStandardProviderModels(providerId, authEvidence),
			...this.#loadCachedDiscoverableModels(providerId, authEvidence, publishDiscoveryState),
		];
	}

	#resolveStaticModelReference(providerId: string, modelId: string): Model<Api> | undefined {
		const normalizedProvider = providerId.toLowerCase();
		const matchingActivity = [...this.#providerActivity.entries()].filter(
			([candidateProvider]) => candidateProvider.toLowerCase() === normalizedProvider,
		);
		if (matchingActivity.length !== 1) return undefined;
		const [canonicalProvider, activity] = matchingActivity[0];
		const staticModels = this.#models.filter(
			model => model.provider === canonicalProvider && activity.staticModelIds.has(model.id),
		);
		return resolveProviderModelReference(providerId, modelId, staticModels);
	}

	#getStaticLoadEnvironmentFingerprint(): string {
		const providerBaseUrlEnvKeys = new Set(
			[
				...getBundledProviders(),
				...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId),
				...this.#configuredProviderIds,
			].flatMap(getProviderBaseUrlEnvKeys),
		);
		return JSON.stringify({
			apiKeyEnv: [...this.#configuredApiKeyEnvNames].sort().map(name => [name, Bun.env[name] ?? ""]),
			credentialPins: this.#stagedReloadCandidate
				? []
				: [...this.#configuredProviderIds]
						.sort()
						.map(provider => [provider, this.authStorage.hasAnyCredentialPin(provider)]),
			implicitEndpoints: [
				["OLLAMA_BASE_URL", Bun.env.OLLAMA_BASE_URL || ""],
				["LLAMA_CPP_BASE_URL", Bun.env.LLAMA_CPP_BASE_URL || ""],
				["LM_STUDIO_BASE_URL", Bun.env.LM_STUDIO_BASE_URL || ""],
			],
			providerBaseUrls: [...providerBaseUrlEnvKeys].sort().map(name => [name, Bun.env[name] ?? ""]),
		});
	}

	#reloadStaticModels(): void {
		// Synchronous invalidations (e.g. a scoped settings swap) cannot wait in the
		// queue. The pending commit already forces a full reload after the last lease.
		if (this.hasPendingSavedModelCommit() && this.#modelDispatchLeases.size > 0) return;
		const currentMtime = this.#modelsConfigFile.getMtimeMs();
		const disabledProviderKey = [...getDisabledProviderIdsFromSettings(this.#settings)].sort().join("\u0000");
		const environmentFingerprint = this.#getStaticLoadEnvironmentFingerprint();
		const acceptedPresets = loadAcceptedModelPresetProfiles(
			this.#modelPresetRegistryAgentDir,
			this.#modelPresetRegistryDependencies,
		);
		const modelPresetRegistryFingerprint = JSON.stringify({
			revision: acceptedPresets.revision,
			manifestSha256: acceptedPresets.manifestSha256,
			disabled: acceptedPresets.disabled,
			error: acceptedPresets.error,
		});
		if (
			this.#staticModelsLoaded &&
			disabledProviderKey === this.#lastDisabledProviderKey &&
			environmentFingerprint === this.#lastStaticLoadEnvironmentFingerprint &&
			modelPresetRegistryFingerprint === this.#lastModelPresetRegistryFingerprint
		) {
			// Config, settings-derived provider state, and effective credential selectors are unchanged.
			if (!this.#lastStaticLoadMtimeUnverified) {
				if (currentMtime === this.#lastStaticLoadMtime) return;
			} else {
				// The stamp may not describe the published content (a write raced the read, or a reserved
				// profile write published without rebuilding), so even an equal mtime proves nothing.
				// Rebuilding would drop live-only discovered rows, so only rebuild when models.yml now
				// differs from what is published.
				this.#modelsConfigFile.invalidate();
				if (sameModelsConfigContent(this.#modelsConfigContentKey(), this.#lastStaticLoadContent)) {
					this.#lastStaticLoadMtime = currentMtime;
					// A write after the stat may have produced the content just compared.
					this.#lastStaticLoadMtimeUnverified = this.#modelsConfigFile.getMtimeMs() !== currentMtime;
					return;
				}
			}
		}
		this.#modelsConfigFile.invalidate();
		this.#customProviderApiKeys.clear();
		this.#customProviderApiKeyEnvNames.clear();
		this.#customProviderAuthHeaders.clear();
		this.#providerWebSearchModes.clear();
		this.#keylessProviders.clear();
		this.#optionalAuthProviders.clear();
		this.#credentiallessAuthFallbackProviders.clear();
		this.#optionalAuthPreflightEpoch += 1;
		this.#discoveryManager.reset();
		for (const descriptor of PROVIDER_DESCRIPTORS) this.#clearDescriptorDiscoveryEvidence(descriptor.providerId);
		this.#configuredDiscoveryEvidence.clear();
		// Drop config-sourced apiKeys from AuthStorage before reload; entries
		// removed from models.yml must actually disappear from the resolver, not
		// linger from the previous parse. The post-load setters below repopulate.
		this.#clearOwnedConfigApiKeys();
		// Runtime provider keys are reapplied after #loadModels so they retain
		// registration-time precedence over colliding static provider keys.
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#equivalenceConfig = undefined;
		this.#modelBindingsApplier.setBindings(undefined);
		this.#configError = undefined;
		this.#loadModels(currentMtime);
		for (const [provider, apiKeyConfig] of this.#runtimeProviderApiKeys) {
			const resolved = this.#runtimeProviderApiKeyEnvNames.has(provider)
				? $rotatingCredentialEnv(this.#runtimeProviderApiKeyEnvNames.get(provider)!)
				: resolveApiKeyConfig(apiKeyConfig);
			if (!resolved || this.authStorage.hasAnyCredentialPin(provider)) {
				this.#runtimeProviderCredentialInstalled.delete(provider);
				const authHeader = this.#runtimeProviderAuthHeaders.get(provider);
				if (authHeader === true) {
					this.#runtimeModelOverlays = this.#runtimeModelOverlays.map(overlay => {
						if (overlay.provider !== provider) return overlay;
						const headers = { ...(overlay.headers ?? {}) } as Record<string, string> & {
							[GENERATED_AUTH_HEADER]?: string;
						};
						const generated = headers[GENERATED_AUTH_HEADER];
						if (typeof generated === "string" && headers.Authorization === generated)
							delete headers.Authorization;
						delete headers[GENERATED_AUTH_HEADER];
						return { ...overlay, headers };
					});
				}
				const override = this.#runtimeProviderOverrides.get(provider);
				if (override) this.#runtimeProviderOverrides.set(provider, { ...override, apiKey: "" });
				continue;
			}
			this.#customProviderApiKeys.set(provider, resolved);
			this.#runtimeProviderResolvedApiKeys.set(provider, resolved);
			this.#runtimeProviderCredentialInstalled.add(provider);
			this.#setOwnedConfigApiKey(provider, resolved, false, "runtime");
			const override = this.#runtimeProviderOverrides.get(provider);
			if (override) this.#runtimeProviderOverrides.set(provider, { ...override, apiKey: resolved });
			const authHeader = this.#runtimeProviderAuthHeaders.get(provider);
			if (authHeader === true) {
				this.#runtimeModelOverlays = this.#runtimeModelOverlays.map(overlay => {
					if (overlay.provider !== provider) return overlay;
					const headers = { ...(overlay.headers ?? {}) } as Record<string, string> & {
						[GENERATED_AUTH_HEADER]?: string;
					};
					const generated = headers[GENERATED_AUTH_HEADER];
					const hadAuthorization = headerValue(headers, "Authorization") !== undefined;
					const ownsAuthorization = ownsOnlyGeneratedAuthorization(headers, generated);
					if (ownsAuthorization) deleteHeaderCaseInsensitive(headers, "Authorization");
					if (resolved && (ownsAuthorization || !hadAuthorization))
						return {
							...overlay,
							headers: {
								...headers,
								Authorization: `Bearer ${resolved}`,
								[GENERATED_AUTH_HEADER]: `Bearer ${resolved}`,
							},
						};
					delete headers[GENERATED_AUTH_HEADER];
					return { ...overlay, headers };
				});
			}
		}
		this.#loadModels(currentMtime);
		for (const [provider, apiKeyConfig] of this.#runtimeProviderApiKeys) {
			const resolved = this.#runtimeProviderApiKeyEnvNames.has(provider)
				? $rotatingCredentialEnv(this.#runtimeProviderApiKeyEnvNames.get(provider)!)
				: resolveApiKeyConfig(apiKeyConfig);
			if (!resolved || this.authStorage.hasAnyCredentialPin(provider)) continue;
			this.#customProviderApiKeys.set(provider, resolved);
			this.#runtimeProviderResolvedApiKeys.set(provider, resolved);
			this.#runtimeProviderCredentialInstalled.add(provider);
			this.#setOwnedConfigApiKey(provider, resolved, false, "runtime");
		}
		this.#lastDisabledProviderKey = disabledProviderKey;
	}

	/**
	 * Get any error from loading models.json (undefined if no error).
	 */
	getError(): ConfigError | undefined {
		return this.#configError;
	}

	// `observedMtime` is taken before the config is read, so the stamp below never postdates the content.
	#loadModels(observedMtime = this.#modelsConfigFile.getMtimeMs()) {
		// Load custom models from models.json first (to know which providers to override)
		const {
			models: customModels = [],
			overrides = new Map(),
			modelOverrides = new Map(),
			keylessProviders = new Set(),
			discoverableProviders = [],
			configuredProviders = new Set(),
			equivalence,
			modelBindings,
			profiles,
			error: configError,
		} = this.#loadCustomModels();
		this.#keylessProviders = keylessProviders;
		// Descriptor-level credentialless providers (e.g. `devin`, which authenticates
		// through its own CLI) must be keyless from the first static load. Registering
		// them only during the discovery sweep left registries that never sweep —
		// subagents reusing or rebuilding a registry, `refresh("offline")` — treating
		// them as unauthenticated, so managed fallback chains skipped or failed them.
		// A provider configured in models.yml keeps the auth mode configured there.
		this.#registerCredentiallessDescriptorProviders(configuredProviders);
		this.#discoveryManager.setProviders(discoverableProviders);
		this.#configuredProviderIds = new Set(configuredProviders);
		this.#configuredDiscoveryProviderIds = new Set(discoverableProviders.map(provider => provider.provider));
		this.#customModelOverlays = customModels;
		this.#providerOverrides = overrides;
		this.#modelOverrides = normalizeModelOverrideKeys(modelOverrides);
		this.#codexContextWindowOverrides = this.#collectCodexContextWindowOverrides();
		this.#equivalenceConfig = equivalence;
		this.#modelBindingsApplier.setBindings(modelBindings);
		const acceptedPresets = this.#stagedReloadCandidate
			? this.#acceptedPresets!
			: loadAcceptedModelPresetProfiles(this.#modelPresetRegistryAgentDir, this.#modelPresetRegistryDependencies);
		this.#acceptedPresets = acceptedPresets;
		const acceptedRegistryError = acceptedPresets.error
			? new ConfigError("model-preset-registry", undefined, {
					err: new Error(acceptedPresets.error),
					stage: "Registry",
				})
			: undefined;
		this.#configError = configError ?? acceptedRegistryError;

		this.#addImplicitDiscoverableProviders(configuredProviders);
		const builtInModels = this.#applyHardcodedModelPolicies(this.#loadBuiltInModels(overrides));
		const registryModels = this.#applyHardcodedModelPolicies(acceptedPresets.presets);
		const acceptedRegistryModelKeys = new Set(registryModels.map(model => `${model.provider}\u0000${model.id}`));
		const cachedStandardModels = this.#applyHardcodedModelPolicies(this.#loadCachedStandardProviderModels());
		const cachedDiscoveries = this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels());
		const resolvedProviderCatalog = this.#mergeResolvedModels(
			this.#mergeResolvedModels(builtInModels, cachedStandardModels),
			cachedDiscoveries,
		);
		const resolvedDefaults = this.#mergeRegistryModelMetadata(resolvedProviderCatalog, registryModels, overrides);
		const materializedRegistryModelKeys = new Set(
			resolvedDefaults
				.map(model => `${model.provider}\u0000${model.id}`)
				.filter(key => acceptedRegistryModelKeys.has(key)),
		);
		this.#registryModelKeys = materializedRegistryModelKeys;
		const withConfigModels = this.#mergeCustomModels(
			this.#pruneBundledFallbackCatalog(resolvedDefaults),
			this.#customModelOverlays,
		);
		// Save only the configured layer. Extensions may replace models or update
		// transport overrides after this load, independently of account discovery.
		this.#configuredCopilotModels = withConfigModels.filter(model => model.provider === "github-copilot");
		this.#models = this.#applyRuntimeModels(withConfigModels, this.#runtimeModelOverlays);
		this.#publishModelProfiles(profiles, acceptedPresets);
		this.#rebuildProviderActivity();
		this.#invalidateCanonicalIndex();
		// A write that lands after the read must still trigger the next reload, even when this
		// reload runs outside the models.yml lock.
		this.#lastStaticLoadMtime = observedMtime;
		this.#lastStaticLoadContent = this.#modelsConfigContentKey();
		this.#lastStaticLoadMtimeUnverified = this.#modelsConfigFile.getMtimeMs() !== observedMtime;
		this.#lastStaticLoadEnvironmentFingerprint = this.#getStaticLoadEnvironmentFingerprint();
		this.#lastModelPresetRegistryFingerprint = JSON.stringify({
			revision: acceptedPresets.revision,
			manifestSha256: acceptedPresets.manifestSha256,
			disabled: acceptedPresets.disabled,
			error: acceptedPresets.error,
		});
		this.#loadedModelPresetRegistryManifestSha256 = acceptedPresets.manifestSha256;
		this.#staticModelsLoaded = true;
	}

	// Builtins, then registry profiles whose models the current catalog materializes, then user definitions.
	#publishModelProfiles(
		profiles: ModelsConfig["profiles"],
		acceptedPresets: AcceptedModelPresetRegistry | undefined = this.#acceptedPresets,
	): void {
		this.#modelProfiles = mergeModelProfiles(
			profiles,
			acceptedPresets
				? filterMaterializedRegistryProfiles(
						acceptedPresets.profiles,
						this.#models,
						new Set(acceptedPresets.dynamicProviders),
					)
				: undefined,
		);
	}

	// Identity of the models.yml content the registry reads; undefined when it cannot vouch for it.
	#modelsConfigContentKey(): ModelsConfigContentKey | undefined {
		if (this.#modelsConfigSource) return undefined;
		const { status, value } = this.#modelsConfigFile.tryLoad();
		if (status === "error") return undefined;
		return modelsConfigContentKey(status === "ok" ? value : undefined, this.#modelsConfigFile.createDefault());
	}

	#rebuildProviderActivity(): void {
		const staticModelIds = new Map<string, Set<string>>();
		const addStaticModel = (provider: string, id: string) => {
			const modelIds = staticModelIds.get(provider) ?? new Set<string>();
			modelIds.add(id);
			staticModelIds.set(provider, modelIds);
		};
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[])
				addStaticModel(provider, model.id);
		}
		for (const overlay of [...this.#customModelOverlays, ...this.#runtimeModelOverlays])
			addStaticModel(overlay.provider, overlay.id);
		for (const model of this.#models) {
			if (this.#registryModelKeys.has(`${model.provider}\u0000${model.id}`))
				addStaticModel(model.provider, model.id);
		}

		const runtimeProviderIds = new Set(this.#runtimeProviderSourceByName.keys());
		const providerIds = new Set<string>([
			...this.#configuredProviderIds,
			...this.#keylessProviders,
			...this.#discoveryManager.providerIds(),
			...this.#descriptorDiscoveryEvidence.keys(),
			...runtimeProviderIds,
			...staticModelIds.keys(),
		]);
		const activity = new Map<string, ProviderActivityEvidence>();
		for (const provider of providerIds) {
			const discoveryConfigured = this.#configuredDiscoveryProviderIds.has(provider);
			const isDiscoveryProvider = this.#discoveryManager.providerIds().has(provider);
			const descriptorEvidence = this.#descriptorDiscoveryEvidence.get(provider);
			activity.set(provider, {
				staticModelIds: new Set(staticModelIds.get(provider) ?? []),
				staticConfigured: staticModelIds.has(provider),
				discoveryConfigured,
				implicitDiscovery: isDiscoveryProvider && !discoveryConfigured,
				descriptorBacked:
					descriptorEvidence !== undefined ||
					(!discoveryConfigured && PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === provider)),
				descriptorFresh: descriptorEvidence?.fresh ?? false,
				descriptorModelIds: new Set(descriptorEvidence?.modelIds ?? []),
				authGeneration: descriptorEvidence?.authGeneration ?? "",
				endpoint: descriptorEvidence?.endpoint ?? "",
			});
		}
		this.#providerActivity = activity;
	}
	/** A snapshot is not an exhaustive catalog for providers that can discover models at startup. */
	mayDiscoverModels(provider?: string): boolean {
		const discovery = this.#discoveryManager.providerIds();
		if (!provider) return discovery.size > 0 || PROVIDER_DESCRIPTORS.length > 0;
		return discovery.has(provider) || PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === provider);
	}
	/** Load built-in models, applying provider-level overrides only.
	 *  Per-model overrides are applied later by #applyModelOverrides. */
	#loadBuiltInModels(overrides: Map<string, ProviderOverride>): Model<Api>[] {
		const result: Model<Api>[] = [];
		for (const provider of getBundledProviders()) {
			const models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
			const providerOverride = this.#resolveProviderOverride(provider, overrides);
			if (!providerOverride) {
				for (const m of models) result.push(m);
				continue;
			}
			for (const m of models) {
				const withTransportOverride = this.#applyProviderTransportOverride(m, providerOverride);
				result.push({
					...withTransportOverride,
					cacheRetention: m.cacheRetention ?? providerOverride.cacheRetention,
				});
			}
		}
		return result;
	}

	/**
	 * Hide bundled catalog rows for a configured gateway once authoritative discovery
	 * reported its catalog. Without authoritative discovery the bundled catalog stays
	 * as the fallback; explicit configured, runtime and registry models are kept.
	 */
	#pruneBundledFallbackCatalog(models: readonly Model<Api>[]): Model<Api>[] {
		const gated = new Set<string>();
		for (const provider of BUNDLED_FALLBACK_DISCOVERY_PROVIDERS) {
			if (this.#configuredDiscoveryEvidence.has(provider)) gated.add(provider);
		}
		if (gated.size === 0) return [...models];
		return models.filter(model => {
			if (!gated.has(model.provider)) return true;
			if (this.#configuredDiscoveryEvidence.get(model.provider)?.modelIds.has(model.id)) return true;
			return this.#registryModelKeys.has(`${model.provider}\u0000${model.id}`);
		});
	}

	#mergeResolvedModels(baseModels: Model<Api>[], replacementModels: Model<Api>[]): Model<Api>[] {
		if (replacementModels.length === 0) return baseModels;
		const merged = [...baseModels];
		const indexByKey = new Map<string, number>();
		for (let i = 0; i < merged.length; i += 1) {
			const m = merged[i];
			indexByKey.set(`${m.provider}\u0000${m.id}`, i);
		}
		for (const replacementModel of replacementModels) {
			const key = `${replacementModel.provider}\u0000${replacementModel.id}`;
			const existingIndex = indexByKey.get(key);
			if (existingIndex !== undefined) {
				const existing = merged[existingIndex];
				merged[existingIndex] = {
					...replacementModel,
					contextWindow:
						replacementModel.contextWindow === UNK_CONTEXT_WINDOW
							? existing.contextWindow
							: replacementModel.contextWindow,
					maxTokens:
						replacementModel.maxTokens === UNK_MAX_TOKENS ? existing.maxTokens : replacementModel.maxTokens,
				};
			} else {
				merged.push(replacementModel);
				indexByKey.set(key, merged.length - 1);
			}
		}
		return merged;
	}

	#mergeRegistryModelMetadata(
		baseModels: Model<Api>[],
		registryModels: Model<Api>[],
		providerOverrides: ReadonlyMap<string, ProviderOverride>,
	): Model<Api>[] {
		if (registryModels.length === 0) return baseModels;
		const merged = [...baseModels];
		const indexByKey = new Map(merged.map((model, index) => [`${model.provider}\u0000${model.id}`, index]));
		for (const registryModel of registryModels) {
			const key = `${registryModel.provider}\u0000${registryModel.id}`;
			const existingIndex = indexByKey.get(key);
			const explicitTransport = this.#resolveProviderOverride(registryModel.provider, providerOverrides);
			if (existingIndex === undefined) {
				const transportTemplates = merged.filter(
					model => model.provider === registryModel.provider && model.api === registryModel.api,
				);
				const transportTemplate = transportTemplates[0];
				const explicitTransportMatches =
					explicitTransport?.api === registryModel.api && explicitTransport.baseUrl !== undefined;
				const templatesAgree =
					transportTemplate !== undefined &&
					transportTemplates.every(template => hasMatchingRegistryTransport(transportTemplate, template));
				if (!explicitTransportMatches && transportTemplates.length > 0 && !templatesAgree) continue;
				if (!transportTemplate && !explicitTransportMatches) continue;
				const transportSource = explicitTransportMatches ? explicitTransport : transportTemplate!;
				const inheritedCompat = explicitTransportMatches
					? explicitTransport?.compat
					: commonRegistryTransportCompat(transportTemplates);
				const streamIdleTimeoutMs = isRequestTransformApi(registryModel.api)
					? (registryModel.streamIdleTimeoutMs ?? explicitTransport?.streamIdleTimeoutMs)
					: undefined;
				const hydratedRegistryModel = {
					...registryModel,
					baseUrl: transportSource.baseUrl!,
					headers: transportSource.headers,
					transport: transportSource.transport,
					requestTransform: transportSource.requestTransform,
					cacheRetention: transportSource.cacheRetention,
					...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
					isOAuth: transportSource.isOAuth,
					compat:
						inheritedCompat || registryModel.compat || explicitTransport?.compat
							? { ...inheritedCompat, ...registryModel.compat, ...explicitTransport?.compat }
							: undefined,
				};
				merged.push(
					explicitTransportMatches
						? this.#applyProviderTransportOverride(hydratedRegistryModel, explicitTransport!)
						: hydratedRegistryModel,
				);
				indexByKey.set(key, merged.length - 1);
				continue;
			}
			const existing = merged[existingIndex]!;
			const { streamIdleTimeoutMs: existingStreamIdleTimeoutMs, ...existingWithoutStreamIdleTimeout } = existing;
			const effectiveApi = explicitTransport?.api ?? existing.api;
			const registryApiMatchesEffectiveTransport = registryModel.api === effectiveApi;
			const registryMetadata = registryApiMatchesEffectiveTransport
				? registryModel
				: registryModelMetadataWithoutApiSpecificFields(registryModel);
			const {
				streamIdleTimeoutMs: registryMetadataStreamIdleTimeoutMs,
				...registryMetadataWithoutStreamIdleTimeout
			} = registryMetadata;
			const streamIdleTimeoutMs = isRequestTransformApi(effectiveApi)
				? (registryMetadataStreamIdleTimeoutMs ?? existingStreamIdleTimeoutMs)
				: undefined;
			merged[existingIndex] = {
				...existingWithoutStreamIdleTimeout,
				...registryMetadataWithoutStreamIdleTimeout,
				// Older signed presets predate audio/video. Preserve bundled capabilities on
				// the same transport; explicit user overrides are still applied afterwards.
				input: (() => {
					if (!registryApiMatchesEffectiveTransport) return registryModel.input;
					const preserved = (["audio", "video"] as const).filter(
						kind => existing.input.includes(kind) && !registryModel.input.includes(kind),
					);
					return preserved.length > 0 ? [...registryModel.input, ...preserved] : registryModel.input;
				})(),
				...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
				api: explicitTransport?.api ?? existing.api,
				baseUrl: existing.baseUrl,
				headers: existing.headers,
				transport: existing.transport,
				requestTransform: existing.requestTransform,
				cacheRetention: existing.cacheRetention,
				isOAuth: explicitTransport?.isOAuth ?? existing.isOAuth,
				wireModelId: existing.wireModelId,
				compat:
					existing.compat ||
					(registryApiMatchesEffectiveTransport ? registryModel.compat : undefined) ||
					explicitTransport?.compat
						? {
								...existing.compat,
								...(registryApiMatchesEffectiveTransport ? registryModel.compat : undefined),
								...explicitTransport?.compat,
							}
						: undefined,
			};
		}
		return merged;
	}

	/** Merge custom models with built-in, replacing by provider+id match */
	#mergeCustomModels(builtInModels: Model<Api>[], customModels: CustomModelOverlay[]): Model<Api>[] {
		if (customModels.length === 0) return builtInModels;
		const merged = [...builtInModels];
		const discoveryProviders = new Set(this.#discoveryManager.providers.map(provider => provider.provider));
		const indexByKey = new Map<string, number>();
		for (let i = 0; i < merged.length; i += 1) {
			const m = merged[i];
			indexByKey.set(`${m.provider}\u0000${m.id}`, i);
		}
		for (const customModel of customModels) {
			const key = `${customModel.provider}\u0000${customModel.id}`;
			const existingIndex = indexByKey.get(key);
			if (existingIndex !== undefined) {
				const existingModel = merged[existingIndex];
				const { streamIdleTimeoutMs: existingStreamIdleTimeoutMs, ...existingModelWithoutStreamIdleTimeout } =
					existingModel;
				const referenceModel = resolveCustomModelReference(customModel.id);
				const streamIdleTimeoutMs = isRequestTransformApi(customModel.api)
					? (customModel.streamIdleTimeoutMs ?? existingStreamIdleTimeoutMs)
					: undefined;
				// A discovered endpoint's effort map stays authoritative over seeded fallback
				// metadata; #finalizeModels rebuilds thinking from that map. An explicit
				// supportsReasoningEffort:false opt-out still wins.
				const modelReasoningEffortOptOut =
					isRecord(customModel.compat) && customModel.compat.supportsReasoningEffort === false;
				const endpointReasoningEffortMap =
					!modelReasoningEffortOptOut &&
					discoveryProviders.has(customModel.provider) &&
					hasReasoningEffortMap(existingModel.compat)
						? existingModel.compat.reasoningEffortMap
						: undefined;
				const mergedModel = {
					...existingModelWithoutStreamIdleTimeout,
					id: customModel.id,
					provider: customModel.provider,
					api: customModel.api,
					baseUrl: customModel.baseUrl,
					name: customModel.name ?? referenceModel?.name ?? existingModel.name,
					reasoning: customModel.reasoning ?? existingModel.reasoning,
					thinking: customModel.thinking ?? existingModel.thinking,
					input: customModel.input ?? existingModel.input,
					output: customModel.output ?? existingModel.output,
					cost: customModel.cost ?? existingModel.cost,
					contextWindow: customModel.contextWindow ?? existingModel.contextWindow,
					maxTokens: customModel.maxTokens ?? existingModel.maxTokens,
					maxTokensSource: customModel.maxTokensSource ?? existingModel.maxTokensSource,
					// Same-id custom definitions replace bundled transport behavior. Provider-level
					// headers/compat were already folded into customModel during parsing; do not
					// re-merge bundled transport metadata here.
					headers: customModel.headers,
					compat: customModel.compat,
					transport: customModel.transport,
					contextPromotionTarget: customModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
					wireModelId: customModel.wireModelId,
					requestTransform: customModel.requestTransform,
					premiumMultiplier: customModel.premiumMultiplier ?? existingModel.premiumMultiplier,
					...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
				} as Model<Api>;
				merged[existingIndex] = endpointReasoningEffortMap
					? ({
							...mergedModel,
							thinking: undefined,
							compat: replaceReasoningEffortMap(mergedModel.compat, endpointReasoningEffortMap),
						} as Model<Api>)
					: enrichModelThinking(mergedModel);
			} else {
				merged.push(finalizeCustomModel(customModel, { useDefaults: true }));
				indexByKey.set(key, merged.length - 1);
			}
		}
		return merged;
	}

	#loadCachedStandardProviderModels(providerId?: string, authEvidence?: string): Model<Api>[] {
		const configuredDiscoveryProviders = new Set(this.#discoveryManager.providers.map(provider => provider.provider));
		const cachedModels: Model<Api>[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			if (providerId && descriptor.providerId !== providerId) continue;
			// Load subscription rows only through a credential-scoped refresh.
			if (descriptor.providerId === "github-copilot" && authEvidence === undefined) continue;
			if (configuredDiscoveryProviders.has(descriptor.providerId)) {
				continue;
			}
			const expectedProvenance = fingerprintDescriptorDiscoveryProvenance(
				descriptor.providerId,
				authEvidence ?? this.#getProviderEvidenceGeneration(descriptor.providerId),
				this.#normalizeDiscoveryEvidenceEndpoint(this.#getProviderBaseUrlForDiscovery(descriptor.providerId) ?? ""),
			);
			if (expectedProvenance === undefined) {
				continue;
			}
			const cache = this.#readModelCache<Api>(
				descriptor.providerId,
				24 * 60 * 60 * 1000,
				Date.now,
				this.#cacheDbPath,
				undefined,
				expectedProvenance,
			);
			if (!cache || cache.dynamicModelIds === undefined || cache.dynamicModelProvenance !== expectedProvenance) {
				continue;
			}
			const models = cache.models.map(model =>
				model.provider === descriptor.providerId ? model : { ...model, provider: descriptor.providerId },
			);
			const providerOverride = this.#resolveProviderOverride(descriptor.providerId);
			const withTransport = providerOverride
				? models.map(model => this.#applyProviderTransportOverride(model, providerOverride))
				: models;
			const normalized = this.#applyProviderModelOverrides(descriptor.providerId, withTransport);
			applyGeneratedModelPolicies(normalized);
			cachedModels.push(...normalized);
		}
		return cachedModels;
	}

	#loadCachedDiscoverableModels(
		providerId?: string,
		authEvidence?: string,
		publishDiscoveryState = true,
	): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		for (const providerConfig of this.#discoveryManager.providers) {
			if (providerId && providerConfig.provider !== providerId) continue;
			let expectedProvenance: string | undefined;
			let effectiveConfig: DiscoveryProviderConfig | undefined;
			let expectedAuthGeneration: string | undefined;
			let expectedEndpoint: string | undefined;
			try {
				effectiveConfig = this.#effectiveDiscoveryProviderConfig(providerConfig);
				const effectiveAuthGeneration =
					authEvidence ?? this.#getProviderEvidenceGeneration(effectiveConfig.provider);
				const effectiveEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(effectiveConfig.baseUrl ?? "");
				expectedAuthGeneration = effectiveAuthGeneration;
				expectedEndpoint = effectiveEndpoint;
				expectedProvenance = fingerprintConfiguredDiscoveryRequestShape(
					effectiveConfig,
					effectiveAuthGeneration,
					effectiveEndpoint,
				);
			} catch {
				// A context that cannot be fully derived cannot vouch for a cache row.
				expectedProvenance = undefined;
			}
			const models = publishDiscoveryState
				? this.#discoveryManager.loadCached(
						providerConfig,
						this.#cacheDbPath,
						expectedProvenance,
						this.#readModelCache,
					)
				: this.#readCachedDiscoverableModels(providerConfig, expectedProvenance);
			if (publishDiscoveryState) {
				const cache =
					effectiveConfig !== undefined && expectedProvenance !== undefined
						? this.#readModelCache<Api>(
								effectiveConfig.provider,
								24 * 60 * 60 * 1000,
								Date.now,
								this.#cacheDbPath,
								undefined,
								expectedProvenance,
							)
						: null;
				if (
					effectiveConfig !== undefined &&
					expectedAuthGeneration !== undefined &&
					expectedEndpoint !== undefined &&
					expectedProvenance !== undefined &&
					cache?.fresh === true &&
					cache.authoritative === true &&
					cache.dynamicModelIds !== undefined &&
					cache.dynamicModelProvenance === expectedProvenance
				) {
					this.#configuredDiscoveryEvidence.set(effectiveConfig.provider, {
						authGeneration: expectedAuthGeneration,
						configurationGeneration: this.authStorage.getProviderConfigurationGeneration(
							effectiveConfig.provider,
							this.#authStorageConfigOwner,
						),
						endpoint: expectedEndpoint,
						modelIds: new Set(cache.dynamicModelIds),
					});
				} else {
					this.#configuredDiscoveryEvidence.delete(providerConfig.provider);
				}
			}
			// Cache rows persist sanitized transport metadata (no headers), so a
			// rebooted registry re-derives the provider transport override from the
			// same source the live publish path uses — mirroring the cached
			// descriptor path — instead of serving header-less models until the
			// next successful online discovery.
			const providerOverride = this.#resolveProviderOverride(providerConfig.provider);
			const withTransport = providerOverride
				? models.map(model => this.#applyProviderTransportOverride(model, providerOverride))
				: models;
			const normalized = this.#applyProviderModelOverrides(
				providerConfig.provider,
				this.#normalizeDiscoverableModels(
					providerConfig,
					this.#applyProviderCompat(providerConfig.compat, [...withTransport]),
				),
			);
			applyGeneratedModelPolicies(normalized);
			cachedModels.push(...normalized);
		}
		return cachedModels;
	}

	#readCachedDiscoverableModels(
		providerConfig: DiscoveryProviderConfig,
		expectedProvenance: string | undefined,
	): Model<Api>[] {
		if (expectedProvenance === undefined) {
			return [];
		}
		const cache = this.#readModelCache<Api>(
			providerConfig.provider,
			24 * 60 * 60 * 1000,
			Date.now,
			this.#cacheDbPath,
			undefined,
			expectedProvenance,
		);
		if (
			cache === null ||
			cache.dynamicModelIds === undefined ||
			cache.dynamicModelProvenance !== expectedProvenance
		) {
			return [];
		}
		return applyFinalCodexGpt56ContextCap(cache.models);
	}

	#applyProviderCompat(compat: Model<Api>["compat"] | undefined, models: Model<Api>[]): Model<Api>[] {
		if (!compat) return models;
		return models.map(model => ({ ...model, compat: mergeCompat(model.compat, compat) }));
	}

	#normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		const liveBaseUrl =
			providerConfig.discovery.type === "openai-models-list" ||
			providerConfig.discovery.type === "lm-studio" ||
			providerConfig.discovery.type === "omlx" ||
			providerConfig.discovery.type === "rapid-mlx" ||
			providerConfig.discovery.type === "vllm" ||
			providerConfig.discovery.type === "sglang"
				? this.#normalizeOpenAIModelsListBaseUrl(
						this.#getProviderBaseUrlForDiscovery(providerConfig.provider) ?? providerConfig.baseUrl,
					)
				: undefined;
		return models.map(model => {
			const normalized =
				providerConfig.provider === "ollama" &&
				providerConfig.api === "openai-responses" &&
				model.api === "openai-completions"
					? ({ ...model, api: "openai-responses" } as Model<Api>)
					: model;
			const baseUrl = this.#restoreLiveDiscoveryBaseUrl(normalized.baseUrl, liveBaseUrl);
			return {
				...normalized,
				...(baseUrl !== normalized.baseUrl ? { baseUrl } : {}),
				requestTransform: providerConfig.requestTransform
					? mergeRequestTransform(undefined, providerConfig.requestTransform)
					: undefined,
				cacheRetention: normalized.cacheRetention ?? providerConfig.cacheRetention,
			};
		});
	}
	#sanitizeDiscoverableModelsForCache(_providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
		return this.#stripModelBaseUrlQueries(models).map(model => {
			const cachedModel = { ...model, headers: undefined };
			// Model idle timeouts come from local config and must be re-derived on cache load.
			delete cachedModel.streamIdleTimeoutMs;
			return cachedModel;
		});
	}
	#stripModelBaseUrlQueries(models: readonly Model<Api>[]): Model<Api>[] {
		return models.map(model => createTrustedStrippedModelClone(model));
	}
	#stripUrlUserinfo(url: string | undefined): string | undefined {
		if (!url) return url;
		try {
			const parsed = new URL(url);
			if (!parsed.username && !parsed.password) return url;
			parsed.username = "";
			parsed.password = "";
			return parsed.toString();
		} catch {
			return undefined;
		}
	}
	#restoreLiveDiscoveryBaseUrl(modelBaseUrl: string | undefined, liveBaseUrl: string | undefined): string | undefined {
		if (!modelBaseUrl || !liveBaseUrl) return this.#stripUrlUserinfo(modelBaseUrl);
		const restored =
			this.#normalizeDiscoveryEvidenceEndpoint(stripUrlQuery(modelBaseUrl)) !==
			this.#normalizeDiscoveryEvidenceEndpoint(stripUrlQuery(liveBaseUrl))
				? modelBaseUrl
				: liveBaseUrl;
		return this.#stripUrlUserinfo(restored);
	}

	#addImplicitDiscoverableProviders(configuredProviders: Set<string>): void {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		if (!configuredProviders.has("ollama") && !disabledProviders.has("ollama")) {
			this.#discoveryManager.addProvider({
				provider: "ollama",
				api: "openai-responses",
				baseUrl: Bun.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434",
				discovery: { type: "ollama" },
				optional: true,
			});
			// Implicit Ollama auth is optional and may be added after startup.
			this.#optionalAuthProviders.add("ollama");
			this.#keylessProviders.add("ollama");
		}
		if (!configuredProviders.has("llama.cpp") && !disabledProviders.has("llama.cpp")) {
			this.#discoveryManager.addProvider({
				provider: "llama.cpp",
				api: "openai-responses",
				baseUrl: Bun.env.LLAMA_CPP_BASE_URL || "http://127.0.0.1:8080",
				discovery: { type: "llama.cpp" },
				optional: true,
			});
			// Implicit llama.cpp auth is optional and may be added after startup.
			this.#optionalAuthProviders.add("llama.cpp");
			this.#keylessProviders.add("llama.cpp");
		}
		if (!configuredProviders.has("lm-studio") && !disabledProviders.has("lm-studio")) {
			this.#discoveryManager.addProvider({
				provider: "lm-studio",
				api: "openai-completions",
				baseUrl: Bun.env.LM_STUDIO_BASE_URL || "http://127.0.0.1:1234/v1",
				discovery: { type: "lm-studio" },
				optional: true,
			});
			// Implicit LM Studio auth is optional and may be added after startup.
			this.#optionalAuthProviders.add("lm-studio");
			this.#keylessProviders.add("lm-studio");
		}
		if (!configuredProviders.has("omlx") && !disabledProviders.has("omlx")) {
			this.#discoveryManager.addProvider({
				provider: "omlx",
				api: "openai-completions",
				baseUrl: resolveLoopbackOpenAIBaseUrl(Bun.env.OMLX_BASE_URL, "http://127.0.0.1:8080/v1"),
				discovery: { type: "omlx" },
				optional: true,
			});
			// Implicit oMLX auth is optional and may be added after startup.
			this.#optionalAuthProviders.add("omlx");
			this.#keylessProviders.add("omlx");
		}
		if (!configuredProviders.has("rapid-mlx") && !disabledProviders.has("rapid-mlx")) {
			this.#discoveryManager.addProvider({
				provider: "rapid-mlx",
				api: "openai-completions",
				baseUrl: resolveProviderBaseUrlFromEnv("rapid-mlx") ?? "http://localhost:8000/v1",
				discovery: { type: "rapid-mlx" },
				optional: true,
				implicitProbe: true,
			});
			// Implicit Rapid-MLX auth is optional and may be added after startup.
			this.#optionalAuthProviders.add("rapid-mlx");
			this.#keylessProviders.add("rapid-mlx");
		}
	}

	#emitStoreCredentialDeclarationWarnings(providers: Iterable<string>): string[] {
		const added: string[] = [];
		for (const provider of providers) {
			if (this.#storeCredentialDeclarationWarned.has(provider)) continue;
			this.#storeCredentialDeclarationWarned.add(provider);
			added.push(provider);
			logger.warn("provider declares credential: store but no stored API-key credential exists for it", {
				provider,
			});
		}
		return added;
	}

	/**
	 * Providers that declare `credential: store` and have a stored API key, none of which may be sent
	 * to the configured `baseUrl`: the row predates endpoint tracking, or was saved for another origin.
	 * Resolution fails closed for them, so discovery finds no models and reports no error.
	 */
	getWithheldStoreCredentialProviders(): string[] {
		const withheld: string[] = [];
		let storedCredentialRows: readonly AuthCredentialSnapshotEntry[] | undefined;
		for (const [provider, config] of Object.entries(this.#acceptedConfigValue?.providers ?? {})) {
			const baseUrl = config.baseUrl;
			if (config.credential !== PROVIDER_CREDENTIAL_STORE || baseUrl === undefined) continue;
			const storageProvider = resolveOAuthStorageProvider(provider);
			// Another source still authenticates the provider, so nothing is hidden from the user.
			if (this.authStorage.hasRuntimeApiKey(provider) || getEnvApiKey(storageProvider)) continue;
			storedCredentialRows ??= this.authStorage.exportSnapshot().credentials;
			if (!storedCredentialRows.some(entry => isStoredApiKeyCredentialForProvider(entry, provider))) continue;
			const usable = storedCredentialRows.some(
				row =>
					row.provider === storageProvider &&
					this.authStorage.credentialMatchesProviderOrigin(provider, row.credential, baseUrl),
			);
			if (!usable) withheld.push(provider);
		}
		return withheld;
	}

	/** Log each withheld provider once, and again if it recovers and is later withheld. */
	#warnWithheldStoreCredentials(): void {
		const withheld = new Set(this.getWithheldStoreCredentialProviders());
		for (const provider of withheld) {
			if (this.#withheldStoreCredentialWarned.has(provider)) continue;
			logger.warn("stored API key not used: it is not recorded for the provider's configured endpoint", {
				provider,
			});
		}
		this.#withheldStoreCredentialWarned = withheld;
	}

	/**
	 * Bind keys an older version stored without an endpoint (#9174). That version saved each catalog with
	 * a hash of the endpoint and the key that fetched it, so a match proves the configured endpoint
	 * already accepted this key. Without a match the key stays quarantined and is reported as withheld.
	 * Only `credential: store` providers qualify: they declare that the stored key is theirs.
	 */
	#bindLegacyStoredKeys(
		providers: ModelsConfig["providers"],
		discoverableProviders: readonly DiscoveryProviderConfig[],
	): void {
		for (const [provider, { credential, baseUrl }] of Object.entries(providers ?? {})) {
			if (credential !== PROVIDER_CREDENTIAL_STORE || baseUrl === undefined) continue;
			try {
				if (!this.authStorage.hasUnboundCredentials(provider)) continue;
				const catalog = this.#readModelCache<Api>(provider, 0, Date.now, this.#cacheDbPath);
				// A catalog that is not authoritative was saved after a failed fetch.
				const provenance = catalog?.authoritative ? catalog.dynamicModelProvenance : undefined;
				if (provenance === undefined) continue;
				const discoverable = discoverableProviders.find(entry => entry.provider === provider);
				const configured = discoverable && {
					...discoverable,
					baseUrl: this.#normalizeDiscoveryBaseUrl(discoverable.discovery.type, baseUrl),
				};
				const endpoint = this.#normalizeDiscoveryEvidenceEndpoint(configured?.baseUrl ?? baseUrl);
				const bound = this.authStorage.bindProvenLegacyApiKeys(provider, baseUrl, evidence =>
					configured
						? LEGACY_MODELS_LIST_METADATA_PARSER_VERSIONS.some(
								policy =>
									fingerprintConfiguredDiscoveryRequestShape(configured, evidence, endpoint, policy) ===
									provenance,
							)
						: fingerprintDescriptorDiscoveryProvenance(provider, evidence, endpoint) === provenance,
				);
				if (bound) logger.info("bound a stored key from an older version to its configured endpoint", { provider });
			} catch (error) {
				// The key stays quarantined and is reported as withheld; the next load tries again.
				logger.warn("could not bind a stored key from an older version", { provider, error: String(error) });
			}
		}
	}

	#credentialPinSuppressesConfigKey(provider: string): boolean {
		return !this.#stagedReloadCandidate && this.authStorage.hasAnyCredentialPin(provider);
	}

	#loadCustomModels(): CustomModelsResult {
		this.#configuredApiKeyEnvNames.clear();
		const loaded = this.#modelsConfigSource ?? this.#modelsConfigFile.tryLoad();
		const { value, error, status } = loaded;
		this.#acceptedConfigValue = status === "ok" ? value : undefined;
		if (status === "ok") this.#acceptedModelsConfigPresent = true;

		if (status === "error") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				error,
				profiles: undefined,
				found: true,
			};
		} else if (status === "not-found") {
			// No configured providers remain, so no declaration marks are current.
			this.#storeCredentialDeclarationWarned.clear();
			this.#pendingStoreCredentialDeclarationWarnings.clear();
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				profiles: undefined,
				found: false,
			};
		}

		const overrides = new Map<string, ProviderOverride>();
		const allModelOverrides = new Map<string, Map<string, ModelOverride>>();
		const keylessProviders = new Set<string>();
		const discoverableProviders: DiscoveryProviderConfig[] = [];
		const providerEntries = Object.entries(value.providers ?? {});
		const configuredProviders = new Set(Object.keys(value.providers ?? {}));
		let storedCredentialRows: readonly AuthCredentialSnapshotEntry[] | undefined;
		const hasStoredApiKeyCredential = (provider: string): boolean => {
			// Only a stored api_key row resolves a `credential: store` declaration;
			// runtime keys, config overrides, OAuth rows, env mapping, and fallback
			// resolvers are different credential sources. The row predicate is shared
			// with provider setup's cleanup so the two scopes cannot drift apart.
			storedCredentialRows ??= this.authStorage.exportSnapshot().credentials;
			return storedCredentialRows.some(entry => isStoredApiKeyCredentialForProvider(entry, provider));
		};

		for (const [providerName, providerConfig] of providerEntries) {
			const credentialPinActive = !this.#stagedReloadCandidate && this.authStorage.hasAnyCredentialPin(providerName);
			const authMode = (providerConfig.auth ?? "apiKey") as ProviderAuthMode;
			if (
				providerConfig.credential === PROVIDER_CREDENTIAL_STORE &&
				!hasStoredApiKeyCredential(providerName) &&
				!this.#storeCredentialDeclarationWarned.has(providerName)
			) {
				if (this.#stagedReloadCandidate) {
					// A candidate may be rolled back; defer the warning until publish.
					this.#pendingStoreCredentialDeclarationWarnings.add(providerName);
				} else {
					this.#emitStoreCredentialDeclarationWarnings([providerName]);
				}
			}
			const isOAuth = resolveCustomModelIsOAuth(
				(providerConfig.api as Api | undefined) ?? "openai-completions",
				providerConfig.auth as ProviderAuthMode | undefined,
			);
			if (providerConfig.apiKeyEnv) {
				this.#configuredApiKeyEnvNames.add(providerConfig.apiKeyEnv);
			}
			if (providerConfig.apiKey) this.#configuredApiKeyEnvNames.add(providerConfig.apiKey);
			if (providerConfig.openaiCompat?.apiKeyEnv)
				this.#configuredApiKeyEnvNames.add(providerConfig.openaiCompat.apiKeyEnv);
			if (providerConfig.openaiCompat?.apiKey)
				this.#configuredApiKeyEnvNames.add(providerConfig.openaiCompat.apiKey);
			if (providerConfig.webSearch) this.#providerWebSearchModes.set(providerName, providerConfig.webSearch);
			const providerApiKeyConfig = credentialPinActive
				? undefined
				: providerConfig.apiKey
					? resolveApiKeyConfig(providerConfig.apiKey)
					: resolveApiKeyEnvConfig(providerConfig.apiKeyEnv);
			const localOpenAICompat = providerConfig.openaiCompat;
			const rotatingApiKeyEnv = providerConfig.apiKey
				? undefined
				: (providerConfig.apiKeyEnv ?? (localOpenAICompat?.apiKey ? undefined : localOpenAICompat?.apiKeyEnv));
			if (rotatingApiKeyEnv) this.#customProviderApiKeyEnvNames.set(providerName, rotatingApiKeyEnv);
			if (providerConfig.authHeader !== undefined)
				this.#customProviderAuthHeaders.set(providerName, providerConfig.authHeader);
			const localOpenAICompatApiKeyConfig =
				localOpenAICompat && !credentialPinActive
					? localOpenAICompat.apiKey
						? resolveApiKeyConfig(localOpenAICompat.apiKey)
						: resolveApiKeyEnvConfig(localOpenAICompat.apiKeyEnv)
					: undefined;
			if (localOpenAICompat) {
				const localOpenAICompatBaseUrl = normalizeLocalOpenAICompatBaseUrl(localOpenAICompat.baseUrl);
				const localCompatResolvedKey = credentialPinActive
					? undefined
					: localOpenAICompat.apiKey
						? resolveApiKeyConfig(localOpenAICompat.apiKey)
						: localOpenAICompat.apiKeyEnv
							? resolveApiKeyEnvConfig(localOpenAICompat.apiKeyEnv)
							: undefined;
				overrides.set(providerName, {
					api: "openai-completions",
					baseUrl: localOpenAICompatBaseUrl,
					apiKey: localOpenAICompatApiKeyConfig,
					isOAuth,
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				});
				if (!providerConfig.disableImplicitDiscovery) {
					discoverableProviders.push({
						provider: providerName,
						api: "openai-completions",
						baseUrl: localOpenAICompatBaseUrl,
						compat: {
							supportsStore: false,
							supportsDeveloperRole: false,
							supportsReasoningEffort: false,
						},
						discovery: { type: "openai-models-list" },
						optional: false,
					});
				}
				if (localCompatResolvedKey) {
					this.#customProviderApiKeys.set(providerName, localCompatResolvedKey);
					this.#setOwnedConfigApiKey(providerName, localCompatResolvedKey, !localOpenAICompat.apiKey);
				} else {
					keylessProviders.add(providerName);
					this.#optionalAuthProviders.add(providerName);
				}
			}
			// Always set overrides when baseUrl/headers/apiKey/authHeader/compat/disableStrictTools/transport are present
			if (
				providerConfig.baseUrl ||
				providerConfig.headers ||
				providerConfig.apiKey ||
				providerConfig.apiKeyEnv ||
				providerConfig.authHeader !== undefined ||
				providerConfig.compat ||
				providerConfig.disableStrictTools ||
				providerConfig.requestTransform ||
				providerConfig.transport ||
				providerConfig.cacheRetention ||
				providerConfig.streamIdleTimeoutMs !== undefined
			) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				const providerOverride: ProviderOverride = {
					api: providerConfig.api as Api | undefined,
					baseUrl: providerConfig.baseUrl,
					headers: providerConfig.headers,
					apiKey: providerApiKeyConfig,
					authHeader: providerConfig.authHeader,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					transport: providerConfig.transport,
					requestTransform: providerConfig.requestTransform,
					cacheRetention: providerConfig.cacheRetention,
					streamIdleTimeoutMs: providerConfig.streamIdleTimeoutMs,
					isOAuth,
				};
				const existingOverride = overrides.get(providerName);
				overrides.set(
					providerName,
					existingOverride ? this.#mergeProviderOverride(existingOverride, providerOverride) : providerOverride,
				);
			}

			if (authMode === "none") {
				keylessProviders.add(providerName);
			}

			// Explicit discovery config is authoritative. Otherwise auto-enable
			// OpenAI-compatible `/v1/models` discovery for any custom provider that
			// declares an OpenAI-family `api` and a `baseUrl`: a subscription-style
			// gateway (e.g. CLIProxyAPI) then auto-populates `/model` with its live
			// catalog and auto-routes each model's wire family, with no manual
			// `discovery:` block. It stays optional so an endpoint without
			// `/v1/models` degrades to the configured static models instead of
			// failing. Providers that route through the local `openaiCompat` proxy
			// already register their own discovery above, so skip them here.
			const effectiveDiscoveryBaseUrl = providerConfig.baseUrl ?? resolveProviderBaseUrlFromEnv(providerName);
			// The default api for discovered models: the provider-level `api` when
			// set, otherwise the most common OpenAI-family `api` among the
			// statically-configured models. For withfox-style configs that only set
			// `api` per model (`openai-responses` for gpt, `anthropic-messages` for
			// claude), this preserves the intended OpenAI transport for discovered
			// OpenAI models while `detectDiscoveredApiFamily` still flips claude ids
			// to Anthropic.
			const providerApi =
				(providerConfig.api as Api | undefined) ??
				dominantOpenAIFamilyModelApi(providerConfig.models as { api?: string }[] | undefined);
			const autoDiscovery: ProviderDiscovery | undefined =
				!providerConfig.discovery &&
				!providerConfig.disableImplicitDiscovery &&
				!localOpenAICompat &&
				providerName !== "vllm" &&
				providerName !== "sglang" &&
				providerApi !== undefined &&
				isOpenAIFamilyApi(providerApi) &&
				effectiveDiscoveryBaseUrl !== undefined
					? { type: "openai-models-list" }
					: undefined;
			const effectiveDiscovery = providerConfig.discovery ?? autoDiscovery;
			if (effectiveDiscovery && providerApi) {
				discoverableProviders.push({
					provider: providerName,
					api: providerApi,
					baseUrl: effectiveDiscoveryBaseUrl,
					headers: providerConfig.headers,
					compat: providerConfig.compat,
					requestTransform: providerConfig.requestTransform,
					cacheRetention: providerConfig.cacheRetention,
					discovery: effectiveDiscovery,
					optional: !providerConfig.discovery,
				});
			}

			// Store API keys for fallback resolution and register config overrides.
			// A pin in any session suppresses shared config keys so a reload cannot
			// override another session's selected account.
			if (providerConfig.apiKey || providerConfig.apiKeyEnv) {
				const resolved = credentialPinActive
					? undefined
					: providerConfig.apiKey
						? resolveApiKeyConfig(providerConfig.apiKey)
						: providerConfig.apiKeyEnv
							? resolveApiKeyEnvConfig(providerConfig.apiKeyEnv)
							: undefined;
				if (resolved) this.#customProviderApiKeys.set(providerName, resolved);
				if (resolved) {
					this.#setOwnedConfigApiKey(providerName, resolved, !providerConfig.apiKey);
				}
			}

			// Parse per-model overrides
			if (providerConfig.modelOverrides) {
				const perModel = new Map<string, ModelOverride>();
				for (const [modelId, override] of Object.entries(providerConfig.modelOverrides)) {
					perModel.set(modelId, override);
				}
				allModelOverrides.set(providerName, perModel);
			}
		}
		// A mark only describes the config currently loaded. Without pruning, a
		// provider removed and re-added with a missing key would never warn again.
		for (const provider of this.#storeCredentialDeclarationWarned) {
			if (!configuredProviders.has(provider)) this.#storeCredentialDeclarationWarned.delete(provider);
		}
		for (const provider of this.#pendingStoreCredentialDeclarationWarnings) {
			if (!configuredProviders.has(provider)) this.#pendingStoreCredentialDeclarationWarnings.delete(provider);
		}
		// Fail closed for originless credentials paired with a configured endpoint: a move
		// interrupted in an older version left no provenance, so it must be explicitly rebound.
		// This runs on every load, not just startup: a normal reload can move the endpoint or
		// add a literal key while a pin suppresses that key, leaving the stored row effective.
		// Staged reload candidates must not mutate live quarantine state; publication applies it.
		if (!this.#stagedReloadCandidate) {
			this.#bindLegacyStoredKeys(value.providers, discoverableProviders);
			this.authStorage.reconcileAmbiguousLegacyCredentialOrigins(
				configuredProviders,
				endpointOwnedCredentialProviderIds(value.providers, provider =>
					this.#credentialPinSuppressesConfigKey(provider),
				),
			);
			this.#warnWithheldStoreCredentials();
		}

		return {
			models: this.#parseModels(value),
			overrides,
			modelOverrides: allModelOverrides,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			equivalence: value.equivalence,
			modelBindings: value.modelBindings,
			profiles: value.profiles,
			found: true,
		};
	}

	getModelProfiles(): Map<string, ModelProfileDefinition> {
		return new Map(this.#modelProfiles);
	}

	assertCurrentModelProfileExists(name: string): void {
		const loaded = this.#modelsConfigFile.tryLoad();
		if (loaded.status === "error") {
			throw new Error(
				`Cannot validate durable model-profile ownership because ${this.#modelsConfigFile.path()} is invalid.`,
			);
		}
		if (mergeModelProfiles(loaded.value?.profiles).has(name)) return;
		if (this.#modelProfiles.get(name)?.source === "registry") return;
		throw new UnresolvedModelProfileOwnershipError(name);
	}

	getModelProfile(name: string): ModelProfileDefinition | undefined {
		return this.#modelProfiles.get(name);
	}

	getAvailableModelProfileNames(): string[] {
		return [...this.#modelProfiles.keys()].sort((a, b) => a.localeCompare(b));
	}

	async saveCustomModelProfile(name: string, definition: ModelProfileConfig): Promise<ModelProfileDefinition> {
		const normalizedName = name.trim();
		if (!normalizedName) throw new Error("Profile name is required.");
		const checkedDefinition = ProfileDefinitionSchema.safeParse(definition);
		if (!checkedDefinition.success) {
			const first = checkedDefinition.error.issues[0];
			const where = first?.path.length ? `/${first.path.map(String).join("/")}` : "root";
			throw new Error(`Custom model profile is invalid at ${where}: ${first?.message ?? "unknown schema error"}`);
		}
		await this.#withModelsConfigLock(async configFile => {
			const loaded = configFile.tryLoad();
			if (loaded.status === "error") {
				throw new Error(
					`Cannot create custom model profile because ${this.#modelsConfigFile.path()} is invalid. Fix the existing config before saving a new preset.`,
				);
			}
			const current = loaded.value ?? this.#modelsConfigFile.createDefault();
			if (current.profiles?.[normalizedName] !== undefined) {
				throw new Error(`Custom model profile already exists: ${normalizedName}. Choose a unique preset id.`);
			}
			const next: ModelsConfig = {
				...current,
				profiles: {
					...(current.profiles ?? {}),
					[normalizedName]: definition,
				},
			};
			const checkedConfig = ModelsConfigSchema.safeParse(next);
			if (!checkedConfig.success) {
				const first = checkedConfig.error.issues[0];
				const where = first?.path.length ? `/${first.path.map(String).join("/")}` : "root";
				throw new Error(
					`Generated models config is invalid at ${where}: ${first?.message ?? "unknown schema error"}`,
				);
			}
			await this.#writeCheckedModelsConfig(configFile, checkedConfig.data);
		});
		const modelMapping = { ...definition.model_mapping };
		const profile: ModelProfileDefinition = {
			name: normalizedName,
			displayName: definition.display_name,
			requiredProviders: aggregateModelProfileRequiredProviders(definition.required_providers, { modelMapping }),
			modelMapping,
			source: "user",
		};
		return profile;
	}

	async renameCustomModelProfile(name: string, displayName: string): Promise<ModelProfileDefinition> {
		const normalizedName = name.trim();
		const nextDisplayName = displayName.trim();
		if (!normalizedName) throw new Error("Profile name is required.");
		if (!nextDisplayName) throw new Error("Profile display name is required.");
		const profile = await this.#withModelsConfigLock(async configFile => {
			const { current, profile } = this.#loadCustomProfileForMutation(configFile, normalizedName, "rename");
			const nextProfiles = {
				...(current.profiles ?? {}),
				[normalizedName]: {
					...profile,
					display_name: nextDisplayName,
				},
			};
			const checkedConfig = ModelsConfigSchema.safeParse({ ...current, profiles: nextProfiles });
			if (!checkedConfig.success) {
				const first = checkedConfig.error.issues[0];
				const where = first?.path.length ? `/${first.path.map(String).join("/")}` : "root";
				throw new Error(
					`Generated models config is invalid at ${where}: ${first?.message ?? "unknown schema error"}`,
				);
			}
			await this.#writeCheckedModelsConfig(configFile, checkedConfig.data);
			return profile;
		});
		const modelMapping = { ...profile.model_mapping };
		return {
			name: normalizedName,
			displayName: nextDisplayName,
			requiredProviders: aggregateModelProfileRequiredProviders(profile.required_providers, { modelMapping }),
			modelMapping,
			source: "user",
		};
	}

	async deleteCustomModelProfile(name: string): Promise<ModelProfileConfig> {
		const normalizedName = name.trim();
		if (!normalizedName) throw new Error("Profile name is required.");
		const ownershipSettings = this.#ownershipSettings;
		if (!ownershipSettings) {
			throw new Error("Profile deletion requires a settings store with ownership transaction support.");
		}
		let deletedProfile: ModelProfileConfig | undefined;
		await ownershipSettings.commitAtomicBatchWithCurrent(async currentSettings => {
			const durableOwnership = readDurableModelProfileOwnershipFromRaw(currentSettings);
			if (durableOwnership.marker.kind === "profile" && durableOwnership.marker.profile === normalizedName) {
				throw new ModelProfileReplacementRequiredError(normalizedName);
			}
			deletedProfile = await this.#withModelsConfigLock(async configFile => {
				const { current, profile } = this.#loadCustomProfileForMutation(configFile, normalizedName, "delete");
				const nextProfiles = { ...(current.profiles ?? {}) };
				delete nextProfiles[normalizedName];
				const checkedConfig = ModelsConfigSchema.safeParse({
					...current,
					profiles: Object.keys(nextProfiles).length > 0 ? nextProfiles : undefined,
				});
				if (!checkedConfig.success) {
					const first = checkedConfig.error.issues[0];
					const where = first?.path.length ? `/${first.path.map(String).join("/")}` : "root";
					throw new Error(
						`Generated models config is invalid at ${where}: ${first?.message ?? "unknown schema error"}`,
					);
				}
				await this.#writeCheckedModelsConfig(configFile, checkedConfig.data, () => {
					// A settings write can claim this profile while the batch is suspended on
					// the filesystem. The claim wins: refuse before the deletion reaches disk,
					// otherwise the durable owner would point at a profile that no longer exists.
					const live = this.#settings;
					if (!live) return;
					const currentOwnership = readDurableModelProfileOwnership(live);
					if (currentOwnership.marker.kind === "profile" && currentOwnership.marker.profile === normalizedName) {
						throw new ModelProfileReplacementRequiredError(normalizedName);
					}
				});
				return profile;
			});
			return [];
		});
		if (!deletedProfile) throw new Error(`Model profile "${normalizedName}" was not deleted.`);
		return deletedProfile;
	}

	#loadCustomProfileForMutation(
		configFile: ConfigFile<ModelsConfig>,
		normalizedName: string,
		action: "rename" | "delete",
	): { current: ModelsConfig; profile: ModelProfileConfig } {
		const loaded = configFile.tryLoad();
		if (loaded.status === "error") {
			throw new Error(
				`Cannot ${action} custom model profile because ${this.#modelsConfigFile.path()} is invalid. Fix the existing config before modifying presets.`,
			);
		}
		const current = loaded.value ?? this.#modelsConfigFile.createDefault();
		const profile = current.profiles?.[normalizedName];
		if (!profile) {
			const existing = this.#modelProfiles.get(normalizedName);
			if (existing && existing.source !== "user") {
				throw new Error(`Cannot ${action} bundled model profile: ${normalizedName}.`);
			}
			throw new Error(`Custom model profile does not exist: ${normalizedName}.`);
		}
		return { current, profile };
	}

	/**
	 * Run a models.yml read-modify-write under the lock provider setup and onboarding write under,
	 * reading the file afresh inside it, so a concurrent setup write is not overwritten.
	 * The registry's models path is absolute (resolved when the registry was created), so the lock,
	 * the read, the write and the reload after it all reach one file.
	 */
	async #withModelsConfigLock<T>(mutate: (configFile: ConfigFile<ModelsConfig>) => Promise<T>): Promise<T> {
		const configFile = this.#modelsConfigFile;
		const configPath = configFile.path();
		await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
		try {
			return await withFileLock(configPath, async () => {
				configFile.invalidate();
				return mutate(configFile);
			});
		} catch (error) {
			if (error instanceof FileLockAcquireError) {
				if (isPersistentLockFailure(error)) {
					throw new Error(
						"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
					);
				}
				// The lock stayed held (another save in progress): a retryable message without the lock path.
				throw new Error("Model settings are being saved; try again in a moment.");
			}
			throw error;
		}
	}

	async #writeCheckedModelsConfig(
		configFile: ConfigFile<ModelsConfig>,
		config: ModelsConfig,
		beforeCommit?: () => void,
	): Promise<void> {
		const configPath = configFile.path();
		const parentPath = path.dirname(configPath);
		await fs.mkdir(parentPath, { recursive: true, mode: 0o700 });
		// The owner-only writer rejects a symlink in any path component and rejects
		// "..". Resolve only the parent so an alias directory and a lexical ".."
		// still reach the same file. The final name stays lexical, so a symlink
		// at models.yml is still opened with O_NOFOLLOW.
		const parent = await fs.realpath(parentPath);
		// Runs after every await in this write path so a caller can re-assert a
		// precondition that another actor may have changed while the write was
		// suspended, before any bytes reach the file.
		beforeCommit?.();
		writeExplicitOwnerOnlyTextSync(path.join(parent, path.basename(configPath)), Bun.YAML.stringify(config, null, 2));
		this.#modelsConfigFile.invalidate();
		// A static reload republishes last-known disk rows, even another account's, and drops rows
		// discovered only in memory. While a scope is restoring saved models, publish only the written
		// profiles. The next reload compares models.yml against the published content, so a revert
		// rebuilds even if the mtime comes back unchanged, and rows another writer changed since the
		// last load rebuild unconditionally. The accepted value tracks the published profiles, so a
		// staged reload compares a later revert against what is live.
		if (this.#savedModelRestoreReservations.size > 0) {
			this.#publishModelProfiles(config.profiles);
			const { profiles: _previous, ...accepted } = this.#acceptedConfigValue ?? {};
			this.#acceptedConfigValue = config.profiles ? { ...accepted, profiles: config.profiles } : accepted;
			this.#acceptedModelsConfigPresent = true;
			// Key the content just published, not a reread another writer may already have replaced.
			const written = this.#modelsConfigSource
				? undefined
				: modelsConfigContentKey(config, this.#modelsConfigFile.createDefault());
			if (written && written.rows === this.#lastStaticLoadContent?.rows) {
				this.#lastStaticLoadContent = written;
				this.#lastStaticLoadMtime = null;
				this.#lastStaticLoadMtimeUnverified = true;
			} else {
				this.#staticModelsLoaded = false;
			}
			// Profile views refresh without a catalog rebuild. Listeners run last: one may release the
			// reservation and reload, which must see the content just published.
			this.#invalidateCanonicalIndex();
			return;
		}
		// This profile write can also adopt provider rows changed by another process.
		this.#fullListingGeneration++;
		this.#reloadStaticModels();
	}
	applyConfiguredModelBindings(targetSettings: Settings): void {
		this.#modelBindingsApplier.applyTo(targetSettings);
	}

	/**
	 * Re-assert configured modelBindings into the target override slots after a
	 * session-scoped profile reset removed profile-installed keys. Bypasses the
	 * user-edit heuristic so the startup role/agent routing is restored.
	 */
	reapplyConfiguredModelBindings(targetSettings: Settings): void {
		this.#modelBindingsApplier.forceApplyTo(targetSettings);
	}

	/** The currently configured modelBindings, for pre-profile baseline lookup. */
	getConfiguredModelBindings(): ConfiguredModelBindings | undefined {
		return this.#modelBindingsApplier.getBindings();
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
		refreshGeneration = this.#catalogRefreshGeneration,
		providerRefresh?: ProviderRefreshFence,
		credentialSessionId?: string,
	): Promise<boolean> {
		const profileAvailabilityEvidenceBefore = this.#profileAvailabilityEvidenceFingerprint();
		const googleDescriptorGenerationsBefore = new Map(
			([] as string[]).map(provider => [provider, this.#descriptorDiscoveryGenerations.get(provider) ?? 0]),
		);
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		// The marker belongs to the file, but disabled providers belong to this
		// settings scope. A filtered sweep cannot certify the file for other readers.
		if (providerRefresh && [...disabledProviders].some(id => this.#configuredProviderIds.has(id)))
			providerRefresh.sessionOnlyRecovery = true;
		const selectedDiscoverableProviders = (
			providerFilter
				? this.#discoveryManager.providers.filter(provider => providerFilter.has(provider.provider))
				: this.#discoveryManager.providers
		).filter(provider => !disabledProviders.has(provider.provider));
		const configuredDiscoveriesPromise =
			selectedDiscoverableProviders.length === 0
				? Promise.resolve([] as ConfiguredDiscoveryResult[])
				: Promise.all(
						selectedDiscoverableProviders.map(provider =>
							this.#discoverProviderModels(provider, strategy, providerRefresh, credentialSessionId),
						),
					);
		const [configuredDiscoveryResults, builtInDiscovery] = await Promise.all([
			configuredDiscoveriesPromise,
			this.#discoverBuiltInProviderModels(strategy, providerFilter, providerRefresh, credentialSessionId),
		]);
		if (
			refreshGeneration !== this.#catalogRefreshGeneration ||
			(providerRefresh !== undefined &&
				"providerId" in providerRefresh &&
				this.#providerRefreshGenerations.get(providerRefresh.providerId) !== providerRefresh.generation)
		) {
			return false;
		}
		const builtInDiscovered = builtInDiscovery.models;
		const currentConfiguredDiscoveryResults = configuredDiscoveryResults.map(result => {
			const providerConfig = selectedDiscoverableProviders.find(provider => provider.provider === result.provider);
			const current =
				result.current &&
				providerConfig !== undefined &&
				(() => {
					try {
						return (
							result.authGeneration ===
								this.#getProviderEvidenceGeneration(
									result.provider,
									this.#providerEvidenceApiKeys.get(result.provider),
								) &&
							result.configurationGeneration ===
								this.authStorage.getProviderConfigurationGeneration(
									result.provider,
									this.#authStorageConfigOwner,
								) &&
							result.endpoint ===
								this.#normalizeDiscoveryEvidenceEndpoint(
									this.#effectiveDiscoveryProviderConfig(providerConfig).baseUrl ?? "",
								)
						);
					} catch {
						return false;
					}
				})();
			const invalidatesPublishedState =
				result.current &&
				providerConfig !== undefined &&
				(() => {
					try {
						return (
							result.authGeneration !==
								this.#getProviderEvidenceGeneration(
									result.provider,
									this.#providerEvidenceApiKeys.get(result.provider),
								) ||
							result.configurationGeneration !==
								this.authStorage.getProviderConfigurationGeneration(
									result.provider,
									this.#authStorageConfigOwner,
								) ||
							result.endpoint !==
								this.#normalizeDiscoveryEvidenceEndpoint(
									this.#effectiveDiscoveryProviderConfig(providerConfig).baseUrl ?? "",
								)
						);
					} catch {
						return true;
					}
				})();
			return current
				? { ...result, invalidatesPublishedState }
				: { ...result, current: false, models: [], fetched: false, invalidatesPublishedState };
		});
		// Every field below except `model.baseUrl` and `model.id` depends only on
		// `model.provider`. The built-in catalog carries thousands of models across
		// only a few dozen providers, and `#getProviderEvidenceGeneration` reaches
		// into AuthStorage while `#getProviderBaseUrlForDiscovery` parses URLs, so
		// recomputing per model turned this filter into a per-refresh UI-thread
		// stall. Memoize the provider-keyed work once per provider.
		interface BuiltInProviderEvidenceState {
			evidence:
				| {
						fresh: boolean;
						modelIds: ReadonlySet<string>;
						catalogIds?: ReadonlySet<string>;
						authGeneration: string;
						endpoint: string;
				  }
				| undefined;
			expectedAuthGeneration: string | undefined;
			authGenerationThrew: boolean;
			providerBaseEndpoint: string | undefined;
			canUseCredentialDerivedXiaomiEndpoint: boolean;
		}
		const builtInProviderStates = new Map<string, BuiltInProviderEvidenceState>();
		const builtInProviderStateFor = (provider: string): BuiltInProviderEvidenceState => {
			const cached = builtInProviderStates.get(provider);
			if (cached) return cached;
			let expectedAuthGeneration: string | undefined;
			let authGenerationThrew = false;
			try {
				expectedAuthGeneration = this.#getProviderEvidenceGeneration(
					provider,
					this.#providerEvidenceApiKeys.get(provider),
				);
			} catch {
				authGenerationThrew = true;
			}
			const providerBaseUrl = this.#getProviderBaseUrlForDiscovery(provider, credentialSessionId);
			const state: BuiltInProviderEvidenceState = {
				evidence: this.#descriptorDiscoveryEvidence.get(provider),
				expectedAuthGeneration,
				authGenerationThrew,
				providerBaseEndpoint:
					providerBaseUrl !== undefined ? this.#normalizeDiscoveryEvidenceEndpoint(providerBaseUrl) : undefined,
				canUseCredentialDerivedXiaomiEndpoint:
					provider === "xiaomi" &&
					this.#providerEvidenceApiKeys.get("xiaomi")?.startsWith("tp-") === true &&
					this.#runtimeProviderOverrides.get("xiaomi")?.baseUrl === undefined &&
					this.#providerOverrides.get("xiaomi")?.baseUrl === undefined &&
					resolveProviderBaseUrlFromEnv("xiaomi") === undefined,
			};
			builtInProviderStates.set(provider, state);
			return state;
		};
		const currentBuiltInDiscovered = builtInDiscovered.filter(model => {
			const state = builtInProviderStateFor(model.provider);
			const { evidence } = state;
			if (evidence === undefined || state.authGenerationThrew) return false;
			if (evidence.authGeneration !== state.expectedAuthGeneration) return false;
			try {
				const currentEndpoint =
					state.providerBaseEndpoint ?? this.#normalizeDiscoveryEvidenceEndpoint(model.baseUrl ?? "");
				return (
					(evidence.endpoint === currentEndpoint ||
						(state.canUseCredentialDerivedXiaomiEndpoint &&
							evidence.endpoint === this.#normalizeDiscoveryEvidenceEndpoint(model.baseUrl ?? ""))) &&
					(evidence.catalogIds ?? evidence.modelIds).has(model.id)
				);
			} catch {
				return false;
			}
		});
		let sessionCatalogChanged = false;
		for (const provider of [] as string[]) {
			if (
				this.authStorage.getEffectiveCredentialType(provider, credentialSessionId, {
					owner: this.#authStorageConfigOwner,
				}) !== "oauth"
			) {
				continue;
			}
			if (
				(this.#descriptorDiscoveryGenerations.get(provider) ?? 0) ===
				googleDescriptorGenerationsBefore.get(provider)
			) {
				continue;
			}
			const evidence = this.#descriptorDiscoveryEvidence.get(provider);
			if (!evidence) continue;
			const identity = this.#googleDescriptorContextIdentity(
				provider,
				evidence.authGeneration,
				evidence.endpoint,
				evidence.projectId,
			);
			if (!identity || identity !== this.#googleSessionDescriptorIdentity(provider, credentialSessionId)) continue;
			const catalogs = this.#googleSessionDiscoveryCatalogs.get(provider) ?? new Map();
			const models = currentBuiltInDiscovered.filter(model => model.provider === provider);
			const previous = catalogs.get(identity);
			if (models.length === 0 && evidence.fresh === false && previous !== undefined) continue;
			if (!isDeepStrictEqual(previous?.models, models)) sessionCatalogChanged = true;
			catalogs.set(identity, { models });
			this.#googleSessionDiscoveryCatalogs.set(provider, catalogs);
		}
		const configuredDiscoveryEvidence = new Map(
			currentConfiguredDiscoveryResults
				.filter(result => result.current)
				.map(result => [
					result.provider,
					{
						authGeneration: result.authGeneration,
						configurationGeneration: result.configurationGeneration,
						endpoint: result.endpoint,
						modelIds: new Set(result.models.map(model => model.id)),
					},
				]),
		);
		const configuredDiscoveries = new Map(currentConfiguredDiscoveryResults.map(result => [result.provider, result]));
		const configuredDiscovered = currentConfiguredDiscoveryResults.flatMap(result => result.models);
		const discovered = [...configuredDiscovered, ...currentBuiltInDiscovered];
		const clearPublishedModelIds = new Map(
			currentConfiguredDiscoveryResults
				.filter(result => result.current && result.clearPublishedModelIds !== undefined)
				.map(result => [result.provider, new Set(result.clearPublishedModelIds ?? [])]),
		);
		// A failed request can resolve normally with a stale or unavailable catalog.
		// Such a result cannot establish that a saved model was withdrawn.
		const required = providerRefresh?.requiredSetupListing;
		let discoveryComplete = builtInDiscovery.complete;
		if (required !== undefined) {
			if (providerRefresh?.sessionOnlyRecovery) discoveryComplete = false;
			const result = configuredDiscoveries.get(required);
			const state = this.#discoveryManager.getState(required);
			if (
				!result?.current ||
				(!result.fetched && !result.adoptedVerifiedCatalog) ||
				!state ||
				state.stale ||
				state.error !== undefined ||
				(state.status !== "ok" && state.status !== "empty")
			)
				discoveryComplete = false;
		}
		// A targeted configured probe cannot prove missing built-in credentials.
		if (!builtInDiscovery.complete && providerRefresh) providerRefresh.incompleteListings = undefined;
		const authoritativeConfiguredDiscoveryProviders = new Set<string>();
		for (const provider of selectedDiscoverableProviders) {
			const evidence = configuredDiscoveryEvidence.get(provider.provider);
			const discovery = configuredDiscoveries.get(provider.provider);
			const state = this.#discoveryManager.getState(provider.provider);
			// Optional local runtime probes do not belong to the models.yml publication.
			const configured = this.#configuredProviderIds.has(provider.provider);
			if (!discovery?.current) {
				if (configured) {
					discoveryComplete = false;
					providerRefresh?.incompleteListings?.add(provider.provider);
				}
				if (discovery?.invalidatesPublishedState) this.#discoveryManager.invalidate(provider.provider);
				continue;
			}
			const currentAuthGeneration = discovery.authGeneration;
			const effectiveProvider = this.#effectiveDiscoveryProviderConfig(provider);
			const currentEndpoint = this.#normalizeDiscoveryEvidenceEndpoint(effectiveProvider.baseUrl ?? "");
			const authoritativeState =
				state !== undefined &&
				state.error === undefined &&
				!state.stale &&
				((state.status === "ok" && discovery.fetched) ||
					state.status === "empty" ||
					(state.status === "ok" && !discovery.fetched));
			// A verified offline snapshot can apply explicit withdrawals without
			// establishing new online credential evidence.
			const verifiedOfflineCacheReuse =
				!discovery.fetched &&
				state !== undefined &&
				state.status === "cached" &&
				!state.stale &&
				state.error === undefined;
			// An unrelated static gateway may not implement the implicit /models probe.
			// Never waive a credential failure, or use a 404 to withdraw a saved model.
			const unsupportedStaticProbe =
				provider.optional &&
				this.#acceptedConfigValue?.providers?.[provider.provider]?.models?.length &&
				state?.error?.startsWith("HTTP 404 from ") &&
				providerRefresh?.recoveryProviders?.size &&
				!providerRefresh.recoveryProviders.has(provider.provider.toLowerCase()) &&
				!providerRefresh.recoveryProviders.has("*");
			if (configured && !authoritativeState && !verifiedOfflineCacheReuse) {
				if (unsupportedStaticProbe && providerRefresh) providerRefresh.sessionOnlyRecovery = true;
				else {
					discoveryComplete = false;
					providerRefresh?.incompleteListings?.add(provider.provider);
				}
			}
			const replacesOfflineCatalog = usesStrictCatalogFormat(effectiveProvider) && verifiedOfflineCacheReuse;
			const appliesOfflineWithdrawals =
				verifiedOfflineCacheReuse &&
				!usesStrictCatalogFormat(effectiveProvider) &&
				(discovery.withheldDiscoveredModelIds?.length ?? 0) > 0;
			// Verified withdrawals survive a failed refresh or retry-window reuse, even
			// when no chat models remain and the provider status is unavailable.
			const appliesFallbackWithdrawals =
				!discovery.fetched &&
				state?.stale &&
				(state.status === "cached" || state.status === "unavailable") &&
				(discovery.withheldDiscoveredModelIds?.length ?? 0) > 0;
			if (authoritativeState || replacesOfflineCatalog || appliesOfflineWithdrawals || appliesFallbackWithdrawals)
				authoritativeConfiguredDiscoveryProviders.add(provider.provider);
			if (
				evidence !== undefined &&
				authoritativeState &&
				currentAuthGeneration === evidence.authGeneration &&
				currentEndpoint === evidence.endpoint
			) {
				this.#configuredDiscoveryEvidence.set(provider.provider, evidence);
			} else if (
				(state?.status !== "cached" &&
					state?.status !== "empty" &&
					!(state?.status === "ok" && !discovery.fetched)) ||
				state.error !== undefined ||
				this.#configuredDiscoveryEvidence.get(provider.provider)?.authGeneration !== currentAuthGeneration ||
				this.#configuredDiscoveryEvidence.get(provider.provider)?.endpoint !== currentEndpoint
			) {
				this.#configuredDiscoveryEvidence.delete(provider.provider);
			} else if (replacesOfflineCatalog && evidence) {
				const previous = this.#configuredDiscoveryEvidence.get(provider.provider);
				if (previous) {
					this.#configuredDiscoveryEvidence.set(provider.provider, {
						...previous,
						modelIds: new Set([...previous.modelIds].filter(id => evidence.modelIds.has(id))),
					});
				}
			} else if ((appliesOfflineWithdrawals || appliesFallbackWithdrawals) && evidence) {
				const previous = this.#configuredDiscoveryEvidence.get(provider.provider);
				if (previous) {
					const withheld = new Set(discovery.withheldDiscoveredModelIds ?? []);
					this.#configuredDiscoveryEvidence.set(provider.provider, {
						...previous,
						modelIds: new Set([...previous.modelIds].filter(id => !withheld.has(id))),
					});
				}
			}
		}
		this.#rebuildProviderActivity();
		// A successful authoritative Impact Relay, Kunavo, or AIGROW refresh replaces the
		// provider's discovered catalog, including a fresh authoritative cache hit consumed by
		// online-if-uncached. Previously published discovered rows that disappeared
		// or lost recognized pricing must stop being selectable (and must not keep
		// their old cost). An authoritative empty OpenAI models-list refresh (for
		// example when every safe row is excluded by endpoint-type or modality filters)
		// likewise retires dynamic chat rows so discovery state ("empty") and the live
		// model list stay consistent, while static/configured overrides remain intact.
		for (const result of currentConfiguredDiscoveryResults) {
			if (!result.current || !authoritativeConfiguredDiscoveryProviders.has(result.provider)) continue;
			const providerConfig = selectedDiscoverableProviders.find(provider => provider.provider === result.provider);
			if (providerConfig === undefined) continue;
			const state = this.#discoveryManager.getState(result.provider);
			let retireAllDiscovered = false;
			let withheldIds: readonly string[] = [];
			try {
				const effective = this.#effectiveDiscoveryProviderConfig(providerConfig);
				const authoritativeRefresh =
					result.fetched && state !== undefined && state.error === undefined && !state.stale;
				const authoritativeCacheReuse =
					!result.fetched &&
					state !== undefined &&
					(state.status === "ok" || state.status === "empty") &&
					state.error === undefined &&
					!state.stale;
				const verifiedOfflineCacheReuse =
					!result.fetched &&
					state !== undefined &&
					state.status === "cached" &&
					state.error === undefined &&
					!state.stale;
				// The shared /models parser filters rows by advertised endpoint
				// capability. An authoritative refresh that publishes no chat rows at
				// all must retire previously discovered dynamic IDs for every provider
				// sharing that parser, not only openai-models-list.
				const authoritativeEmptyCatalog =
					(effective.discovery.type === "openai-models-list" && state?.status === "empty") ||
					(authoritativeRefresh && usesModelsListDiscovery(effective) && state?.status === "empty");
				const targetedFallback =
					!result.fetched &&
					state?.stale &&
					(state.status === "cached" || state.status === "unavailable") &&
					(result.withheldDiscoveredModelIds?.length ?? 0) > 0;
				if (authoritativeRefresh && effective.discovery.catalogFormat !== "kunavo") {
					withheldIds = result.withheldDiscoveredModelIds ?? [];
				} else if (targetedFallback) {
					withheldIds = result.withheldDiscoveredModelIds ?? [];
				} else if (
					(authoritativeCacheReuse && !usesImpactRelayCatalog(effective) && !usesStrictCatalogFormat(effective)) ||
					(verifiedOfflineCacheReuse && !usesStrictCatalogFormat(effective))
				) {
					withheldIds = result.withheldDiscoveredModelIds ?? [];
				}
				// A fresh verified offline Impact Relay snapshot applies its explicit
				// withdrawals without retiring unrelated partial rows; online refresh
				// and strict offline reuse still replace the full discovered catalog.
				// A failed online refresh only applies targeted withdrawals from its
				// verified fallback snapshot, never a full catalog replacement.
				const offlineImpactRelayWithdrawal = verifiedOfflineCacheReuse && usesImpactRelayCatalog(effective);
				retireAllDiscovered =
					!targetedFallback &&
					(usesStrictCatalogFormat(effective) ||
						(usesImpactRelayCatalog(effective) && !offlineImpactRelayWithdrawal) ||
						authoritativeEmptyCatalog);
			} catch {
				continue;
			}
			if (!retireAllDiscovered && withheldIds.length === 0) continue;
			const admittedIds = new Set(result.models.map(model => model.id));
			const staticModelIds = this.#providerActivity.get(result.provider)?.staticModelIds;
			const clearIds = new Set(clearPublishedModelIds.get(result.provider) ?? []);
			// Rows the refresh explicitly excluded by capability are retired even
			// while other chat rows remain selectable. Static overrides survive.
			for (const withheldId of withheldIds) {
				if (staticModelIds?.has(withheldId)) continue;
				clearIds.add(withheldId);
			}
			if (retireAllDiscovered) {
				for (const model of this.#models) {
					if (model.provider !== result.provider || admittedIds.has(model.id) || staticModelIds?.has(model.id)) {
						continue;
					}
					clearIds.add(model.id);
				}
			}
			if (clearIds.size > 0) clearPublishedModelIds.set(result.provider, clearIds);
		}
		if (clearPublishedModelIds.size > 0) {
			const previousModelCount = this.#models.length;
			this.#models = this.#models.filter(model => {
				const ids = clearPublishedModelIds.get(model.provider);
				return (
					!ids?.has(model.id) ||
					(this.#providerActivity.get(model.provider)?.staticModelIds.has(model.id) ?? false)
				);
			});
			if (this.#models.length !== previousModelCount) {
				sessionCatalogChanged = true;
			}
		}
		if (sessionCatalogChanged) {
			this.#invalidateAvailableModels();
			this.#notifyCatalogChanged();
		}
		if (discovered.length === 0) {
			if (
				clearPublishedModelIds.size > 0 ||
				profileAvailabilityEvidenceBefore !== this.#profileAvailabilityEvidenceFingerprint()
			) {
				this.#invalidateCanonicalIndex();
			}
			return discoveryComplete;
		}
		this.#mergeDiscoveredModels(discovered);
		return discoveryComplete;
	}

	#googleDescriptorContextIdentity(
		provider: string,
		authGeneration: string,
		endpoint: string,
		projectId?: string,
	): string | undefined {
		return fingerprintDescriptorDiscoveryProvenance(provider, authGeneration, endpoint, projectId);
	}

	#googleSessionDescriptorIdentity(provider: string, credentialSessionId?: string): string | undefined {
		if (
			this.authStorage.getEffectiveCredentialType(provider, credentialSessionId, {
				owner: this.#authStorageConfigOwner,
			}) !== "oauth"
		) {
			return undefined;
		}
		const credential = this.authStorage.getOAuthCredential(provider, credentialSessionId, {
			owner: this.#authStorageConfigOwner,
		});
		if (!credential) return undefined;
		const endpoint = this.#normalizeDiscoveryEvidenceEndpoint(this.#getProviderBaseUrlForDiscovery(provider) ?? "");
		try {
			return this.#googleDescriptorContextIdentity(
				provider,
				this.#getProviderEvidenceGeneration(provider, credential.access),
				endpoint,
				credential.projectId?.trim() || undefined,
			);
		} catch {
			return undefined;
		}
	}

	#getGoogleSessionDiscoveryModels(credentialSessionId?: string): Model<Api>[] {
		const models: Model<Api>[] = [];
		for (const provider of [] as string[]) {
			const identity = this.#googleSessionDescriptorIdentity(provider, credentialSessionId);
			if (!identity) continue;
			models.push(...(this.#googleSessionDiscoveryCatalogs.get(provider)?.get(identity)?.models ?? []));
		}
		return models;
	}

	#profileAvailabilityEvidenceFingerprint(): string {
		return JSON.stringify({
			descriptor: [...this.#descriptorDiscoveryEvidence.entries()]
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([provider, evidence]) => [
					provider,
					evidence.fresh,
					evidence.authGeneration,
					evidence.endpoint,
					evidence.projectId,
					[...evidence.modelIds].sort(),
				]),
			configured: [...this.#configuredDiscoveryEvidence.entries()]
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([provider, evidence]) => [
					provider,
					evidence.authGeneration,
					evidence.endpoint,
					[...evidence.modelIds].sort(),
				]),
		});
	}

	#removeDescriptorDiscoveredModels(provider: string, modelIds: ReadonlySet<string>): boolean {
		const staticModelIds = this.#providerActivity.get(provider)?.staticModelIds;
		const previousLength = this.#models.length;
		this.#models = this.#models.filter(model => {
			if (model.provider !== provider || !modelIds.has(model.id)) return true;
			return staticModelIds?.has(model.id) === true;
		});
		return this.#models.length !== previousLength;
	}

	#mergeDiscoveredModels(discovered: readonly Model<Api>[]): void {
		this.#models = this.#resolveDiscoveredModelCatalog(this.#models, discovered);
		this.#invalidateCanonicalIndex();
	}

	#resolveDiscoveredModelCatalog(baseModels: readonly Model<Api>[], discovered: readonly Model<Api>[]): Model<Api>[] {
		// First base entry per provider + id, matching the order a linear `find` would pick.
		const baseByProvider = new Map<string, Map<string, Model<Api>>>();
		for (const candidate of baseModels) {
			let byId = baseByProvider.get(candidate.provider);
			if (!byId) {
				byId = new Map();
				baseByProvider.set(candidate.provider, byId);
			}
			if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
		}
		const discoveredModels = this.#applyHardcodedModelPolicies(
			discovered.map(model =>
				mergeDiscoveredModel(
					model,
					baseByProvider.get(model.provider)?.get(model.id),
					this.#resolveProviderOverride(model.provider),
				),
			),
		);
		const resolved = this.#mergeResolvedModels([...baseModels], discoveredModels);
		const withConfigModels = this.#mergeCustomModels(
			this.#pruneBundledFallbackCatalog(resolved),
			this.#customModelOverlays,
		);
		return this.#applyRuntimeModels(withConfigModels, this.#runtimeModelOverlays);
	}

	#applyRuntimeModels(configured: Model<Api>[], overlays: CustomModelOverlay[]): Model<Api>[] {
		const combined = this.#mergeCustomModels(configured, overlays);
		const withModelOverrides = this.#applyModelOverrides(combined, this.#modelOverrides);
		return this.#finalizeModels(this.#applyRuntimeProviderOverrides(withModelOverrides));
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
		providerRefresh?: ProviderRefreshFence,
		credentialSessionId?: string,
	): Promise<ConfiguredDiscoveryResult> {
		const provider = providerConfig.provider;
		// Resolve a changed environment reference before taking the generation
		// snapshot so this offline refresh cannot invalidate its own eviction.
		if (strategy === "offline" && usesStrictCatalogFormat(providerConfig)) {
			this.#refreshRotatingConfigApiKey(provider);
		}
		const preflightEpoch = this.#optionalAuthPreflightEpoch;
		const preflightGeneration = (this.#optionalAuthPreflightGenerations.get(provider) ?? 0) + 1;
		this.#optionalAuthPreflightGenerations.set(provider, preflightGeneration);
		const isCurrentPreflight = () =>
			this.#optionalAuthPreflightEpoch === preflightEpoch &&
			this.#optionalAuthPreflightGenerations.get(provider) === preflightGeneration;
		let preflightApiKey: string | undefined;
		let preflightFailed = false;
		let preflightStale = false;
		let preflightCompleted = false;
		const optionalAuth = this.#optionalAuthProviders.has(provider);
		const shouldPreflightAuth = optionalAuth
			? this.authStorage.has(provider) ||
				this.authStorage.hasAuth(provider, undefined, { owner: this.#authStorageConfigOwner })
			: !this.#isCredentiallessProvider(provider);
		let preflightAuthConfigurationGeneration = this.authStorage.getProviderConfigurationGeneration(
			provider,
			this.#authStorageConfigOwner,
		);
		let preflightOAuthRefreshGeneration = this.authStorage.getProviderOAuthRefreshGeneration(provider);
		if (shouldPreflightAuth) {
			if (optionalAuth && isCurrentPreflight()) this.#credentiallessAuthFallbackProviders.delete(provider);
			let apiKey: string | undefined;
			try {
				apiKey = normalizeVllmApiKey(
					provider,
					await this.#peekApiKeyForProvider(provider, {
						ignoreCredentiallessFallback: optionalAuth,
						refreshOAuth: providerRefresh?.refreshOAuth !== false,
						baseUrl: providerConfig.baseUrl,
						credentialSessionId,
					}),
				);
				const currentAuthConfigurationGeneration = this.authStorage.getProviderConfigurationGeneration(
					provider,
					this.#authStorageConfigOwner,
				);
				if (preflightAuthConfigurationGeneration !== currentAuthConfigurationGeneration) {
					const currentOAuthRefreshGeneration = this.authStorage.getProviderOAuthRefreshGeneration(provider);
					if (
						currentOAuthRefreshGeneration === preflightOAuthRefreshGeneration ||
						currentAuthConfigurationGeneration - preflightAuthConfigurationGeneration !==
							currentOAuthRefreshGeneration - preflightOAuthRefreshGeneration
					) {
						preflightStale = true;
					} else {
						preflightAuthConfigurationGeneration = currentAuthConfigurationGeneration;
						preflightOAuthRefreshGeneration = currentOAuthRefreshGeneration;
					}
				}
			} catch (error) {
				preflightFailed = true;
				// Credential errors can name an unavailable account or email pin; log only the category.
				logger.warn("model discovery credential preflight failed", {
					provider,
					errorName: error instanceof Error ? error.name : typeof error,
				});
			}
			preflightApiKey = apiKey;
			preflightCompleted = true;
			if (!preflightFailed && optionalAuth && isCurrentPreflight()) {
				this.#providerEvidenceApiKeys.set(provider, apiKey);
				const authGeneration = this.authStorage.getProviderEvidenceGeneration(
					provider,
					apiKey,
					this.#authStorageConfigOwner,
				);
				if (apiKey === undefined) this.#credentiallessAuthFallbackProviders.set(provider, authGeneration);
				else this.#credentiallessAuthFallbackProviders.delete(provider);
			}
		}
		const effectiveProviderConfig = this.#effectiveDiscoveryProviderConfig(providerConfig);
		const endpoint = this.#normalizeDiscoveryEvidenceEndpoint(effectiveProviderConfig.baseUrl ?? "");
		const allowsKeylessLocalDiscovery =
			(provider !== "vllm" && provider !== "sglang") ||
			(isAuthenticated(preflightApiKey) && !isVllmNoAuthToken(provider, preflightApiKey)) ||
			effectiveProviderConfig.baseUrl === undefined ||
			resolveLoopbackOpenAIBaseUrl(effectiveProviderConfig.baseUrl, "") === effectiveProviderConfig.baseUrl;
		if (!isCurrentPreflight() || preflightStale) {
			return {
				provider: effectiveProviderConfig.provider,
				current: false,
				models: [],
				authGeneration: this.#getProviderEvidenceGeneration(provider, preflightApiKey),
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
			};
		}
		const inspectPersistedProvenance = (authGeneration: string) => {
			const cacheDynamicModelProvenance = fingerprintConfiguredDiscoveryRequestShape(
				effectiveProviderConfig,
				authGeneration,
				endpoint,
			);
			const requiresWireAdmission =
				effectiveProviderConfig.discovery.type === "rapid-mlx" &&
				rapidMlxAdmissionPolicy(effectiveProviderConfig) === "identity-required";
			// The implicit Rapid-MLX probe admits rows by evidence that exists only in
			// the wire response, and a cached Model cannot be re-admitted; the offline
			// cache path also serves a provenance-mismatched row on purpose. Impact
			// Relay cache rows likewise encode the pricing policy in their provenance,
			// so a pre-policy row must not be served offline after upgrade. An offline
			// refresh may therefore serve these cached catalogs only while the row
			// itself carries the current provenance. Rows from any other policy are
			// refused instead of published, while generic providers retain stale-cache
			// behavior for their offline refresh.
			// Kunavo's endpoint discriminator and AIGROW's image-only row filter also
			// exist only on the wire. Models-list endpoint-type admission likewise runs
			// only while parsing the live wire response, so an offline read must not
			// reuse a cache that predates the current parser policy.
			const requiresCurrentOfflineProvenance =
				requiresWireAdmission ||
				usesModelsListDiscovery(effectiveProviderConfig) ||
				usesImpactRelayCatalog(effectiveProviderConfig) ||
				usesStrictCatalogFormat(effectiveProviderConfig);
			// Read the shared cache once; the same verified snapshot seeds both offline
			// admission and discovery, so a concurrent writer cannot invalidate the
			// row between those two reads.
			const offlineCacheSnapshot =
				requiresCurrentOfflineProvenance && cacheDynamicModelProvenance !== undefined
					? readModelCache<Api>(effectiveProviderConfig.provider, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath)
					: null;
			const offlineCacheAdmitted =
				offlineCacheSnapshot !== null &&
				offlineCacheSnapshot.dynamicModelIds !== undefined &&
				offlineCacheSnapshot.dynamicModelProvenance === cacheDynamicModelProvenance;
			const rejectedPersistedProvenance =
				cacheDynamicModelProvenance !== undefined && requiresCurrentOfflineProvenance && !offlineCacheAdmitted;
			return {
				cacheDynamicModelProvenance,
				requiresCurrentOfflineProvenance,
				offlineCacheSnapshot,
				offlineCacheAdmitted,
				rejectedPersistedProvenance,
			};
		};
		const publishedProviderModelIds = (): string[] =>
			this.#models.filter(model => model.provider === provider).map(model => model.id);
		const rejectPersistedProvenance = (authGeneration: string): ConfiguredDiscoveryResult => {
			// Rejecting a persisted provenance row must fail closed on dynamic rows:
			// an old-version writer can replace the shared row without withdrawal
			// evidence while warm in-memory models are still published. Static and
			// configured overrides survive the final removal pass.
			this.#discoveryManager.invalidate(provider);
			this.#configuredDiscoveryEvidence.delete(provider);
			return {
				provider: effectiveProviderConfig.provider,
				current: true,
				models: [],
				authGeneration,
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
				clearPublishedModelIds: publishedProviderModelIds(),
			};
		};
		if (optionalAuth && preflightFailed) {
			const authGeneration = this.#getProviderEvidenceGeneration(provider, preflightApiKey);
			const persistedProvenance = inspectPersistedProvenance(authGeneration);
			if (persistedProvenance.rejectedPersistedProvenance) {
				return rejectPersistedProvenance(authGeneration);
			}
			return {
				provider: effectiveProviderConfig.provider,
				current: false,
				models: [],
				authGeneration,
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
			};
		}
		if (!allowsKeylessLocalDiscovery) {
			return {
				provider: effectiveProviderConfig.provider,
				current: true,
				models: [],
				authGeneration: this.#getProviderEvidenceGeneration(provider, preflightApiKey),
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
			};
		}
		// Match the offline eviction to the current credential. A removed key
		// must not fall back to the previous key when computing cache provenance.
		if (
			strategy === "offline" &&
			usesStrictCatalogFormat(effectiveProviderConfig) &&
			preflightCompleted &&
			!preflightFailed
		) {
			this.#providerEvidenceApiKeys.set(provider, preflightApiKey);
		}
		const authGenerationBeforeDiscovery = this.#getProviderEvidenceGeneration(provider, preflightApiKey);
		const isCurrentEndpoint = () =>
			endpoint ===
			this.#normalizeDiscoveryEvidenceEndpoint(this.#effectiveDiscoveryProviderConfig(providerConfig).baseUrl ?? "");
		const isCurrentAuthConfiguration = () =>
			preflightAuthConfigurationGeneration ===
			this.authStorage.getProviderConfigurationGeneration(provider, this.#authStorageConfigOwner);
		const isCurrentProviderRefresh = () =>
			providerRefresh === undefined ||
			("providerId" in providerRefresh
				? strategy !== "online-if-uncached" ||
					(providerRefresh.providerId === provider &&
						this.#providerRefreshGenerations.get(provider) === providerRefresh.generation)
				: (this.#providerRefreshGenerations.get(provider) ?? 0) ===
					(providerRefresh.generations.get(provider) ?? 0));
		const evidence = this.#configuredDiscoveryEvidence.get(provider);
		const {
			cacheDynamicModelProvenance,
			requiresCurrentOfflineProvenance,
			offlineCacheSnapshot,
			offlineCacheAdmitted,
			rejectedPersistedProvenance,
		} = inspectPersistedProvenance(authGenerationBeforeDiscovery);
		if (
			(cacheDynamicModelProvenance === undefined || (requiresCurrentOfflineProvenance && !offlineCacheAdmitted)) &&
			strategy === "offline"
		) {
			// Rejecting a persisted provenance row must fail closed on dynamic rows
			// instead of trusting older in-memory evidence: an old-version writer can
			// clear withdrawal evidence in the shared row, so local IDs cannot prove
			// that another registry's withdrawal is absent. Static IDs survive the
			// final removal pass.
			let previouslyPublishedModelIds = [...(evidence?.modelIds ?? [])];
			if (rejectedPersistedProvenance || usesStrictCatalogFormat(effectiveProviderConfig)) {
				this.#discoveryManager.invalidate(provider);
				// A previous failed fetch may have cleared evidence but left rows visible.
				// The final removal pass preserves static IDs.
				previouslyPublishedModelIds = publishedProviderModelIds();
			}
			this.#configuredDiscoveryEvidence.delete(provider);
			return {
				provider: effectiveProviderConfig.provider,
				current: true,
				models: [],
				authGeneration: authGenerationBeforeDiscovery,
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
				clearPublishedModelIds: previouslyPublishedModelIds,
			};
		}
		const cacheLookupProvenance =
			cacheDynamicModelProvenance ?? `gajae:non-cacheable-configured:${crypto.randomUUID()}`;
		const refreshStrategy =
			strategy === "online-if-uncached" &&
			(cacheDynamicModelProvenance === undefined ||
				(evidence !== undefined &&
					(evidence.authGeneration !== authGenerationBeforeDiscovery || evidence.endpoint !== endpoint)))
				? "online"
				: strategy;
		let discoveryFailureEvidence: unknown;

		const mergeInput = await this.#discoveryManager.discover(effectiveProviderConfig, refreshStrategy, {
			cacheDbPath: this.#cacheDbPath,
			requiresAuth: provider =>
				provider.discovery.type !== "models-dev" && !this.#isCredentiallessProvider(provider.provider),
			peekApiKey: async provider =>
				preflightCompleted
					? preflightApiKey
					: this.#peekApiKeyForProvider(provider.provider, {
							refreshOAuth: providerRefresh?.refreshOAuth !== false,
							baseUrl: provider.baseUrl,
							credentialSessionId,
						}),
			isAuthenticated,
			fetchModels: async (provider, apiKey) => {
				try {
					const discovery = await this.#discoverModelsByProviderType(provider, apiKey);
					const models = this.#retainModelsForMalformedCatalog(provider.provider, discovery);
					return {
						models: this.#sanitizeDiscoverableModelsForCache(provider, models),
						withheldModelIds: discovery.withheldModelIds,
					};
				} catch (error) {
					// ONE credential-safe discovery error boundary: transport
					// layers may echo request details (including the bearer)
					// in failure text. Scrub resolved credential material
					// before the error reaches discovery state, cache
					// provenance, or the logger below.
					const scrubbedError = scrubDiscoveryError(error, [apiKey, preflightApiKey]);
					discoveryFailureEvidence = scrubbedError;
					throw scrubbedError;
				}
			},
			getEvidenceGeneration: provider => this.#getProviderEvidenceGeneration(provider.provider, preflightApiKey),
			cacheDynamicModelProvenance: cacheLookupProvenance,
			strictOfflineProvenance: requiresCurrentOfflineProvenance,
			offlineCacheSnapshot,
			canPublishCache: () => isCurrentAuthConfiguration() && isCurrentEndpoint() && isCurrentProviderRefresh(),
		});
		const authGeneration =
			mergeInput.authGeneration ??
			this.#getProviderEvidenceGeneration(effectiveProviderConfig.provider, preflightApiKey);
		const current =
			mergeInput.current &&
			authGeneration === this.#getProviderEvidenceGeneration(effectiveProviderConfig.provider, preflightApiKey) &&
			isCurrentAuthConfiguration() &&
			isCurrentEndpoint();
		if (!current) {
			return {
				provider: effectiveProviderConfig.provider,
				current: false,
				models: [],
				authGeneration,
				configurationGeneration: preflightAuthConfigurationGeneration,
				endpoint,
				fetched: false,
			};
		}
		// A failed non-offline refresh cannot establish current provenance when
		// the persisted row was rejected: an old-version writer may have restored a
		// stale snapshot and cleared withdrawal evidence, including while discovery
		// is pending. Consume the manager's actual fallback rejection signal instead
		// of re-reading the shared row, which another process may have restored with
		// current provenance during the race. Fail closed on dynamic rows instead of
		// retaining previously published IDs in memory. Static and configured
		// overrides survive the final removal pass.
		const clearRejectedProvenanceModels =
			strategy !== "offline" &&
			!mergeInput.fetched &&
			(rejectedPersistedProvenance ||
				(requiresCurrentOfflineProvenance && mergeInput.fallbackSnapshotRejected === true))
				? publishedProviderModelIds()
				: undefined;
		if (mergeInput.warning) {
			const baseUrl = effectiveProviderConfig.baseUrl ?? "";
			const fields = {
				provider: effectiveProviderConfig.provider,
				url: redactDiscoveryUrl(baseUrl),
				error: mergeInput.warning,
			};
			if (isQuietLocalDiscoveryFailure(baseUrl, mergeInput.warning, discoveryFailureEvidence))
				logger.debug("model discovery failed for provider", fields);
			else logger.warn("model discovery failed for provider", fields);
		}
		this.#providerEvidenceApiKeys.set(effectiveProviderConfig.provider, preflightApiKey);
		const discoveredModels = this.#applyProviderModelOverrides(
			effectiveProviderConfig.provider,
			this.#normalizeDiscoverableModels(
				effectiveProviderConfig,
				this.#applyProviderCompat(effectiveProviderConfig.compat, [...mergeInput.models]),
			),
		);
		// An ID admitted by any row in this snapshot wins over a duplicate row
		// withheld by capability filtering. Both catalog retirement and evidence
		// deduction below consume this same filtered withdrawal set.
		const admittedIds = new Set(discoveredModels.map(model => model.id));
		// A newer ordered publication replaces obsolete dynamic rows, including
		// for non-OpenAI providers sharing the models-list parser.
		const clearPublishedModelIds = mergeInput.supersedingCatalog
			? publishedProviderModelIds().filter(id => !admittedIds.has(id))
			: clearRejectedProvenanceModels;
		return {
			provider: effectiveProviderConfig.provider,
			current: true,
			authGeneration,
			configurationGeneration: preflightAuthConfigurationGeneration,
			endpoint,
			fetched: mergeInput.fetched ?? false,
			...(mergeInput.adoptedVerifiedCatalog ? { adoptedVerifiedCatalog: true } : {}),
			withheldDiscoveredModelIds: mergeInput.withheldModelIds?.filter(id => !admittedIds.has(id)),
			...(clearPublishedModelIds !== undefined ? { clearPublishedModelIds } : {}),
			models: discoveredModels,
		};
	}
	#normalizeDiscoveryBaseUrl(type: ProviderDiscovery["type"], baseUrl: string | undefined): string {
		if (type === "ollama") return this.#normalizeOllamaBaseUrl(baseUrl);
		if (type === "llama.cpp") return this.#normalizeLlamaCppBaseUrl(baseUrl);
		return this.#normalizeOpenAIModelsListBaseUrl(baseUrl);
	}

	#effectiveDiscoveryProviderConfig(providerConfig: DiscoveryProviderConfig): DiscoveryProviderConfig {
		const override = this.#runtimeProviderOverrides.get(providerConfig.provider);
		const baseUrl = this.#getProviderBaseUrlForDiscovery(providerConfig.provider) ?? providerConfig.baseUrl;
		return {
			...providerConfig,
			baseUrl: this.#normalizeDiscoveryBaseUrl(providerConfig.discovery.type, baseUrl),
			headers: mergeCaseInsensitiveHeaders(providerConfig.headers, override?.headers),
			compat: override?.compat ? mergeCompat(providerConfig.compat, override.compat) : providerConfig.compat,
			requestTransform: mergeRequestTransform(providerConfig.requestTransform, override?.requestTransform),
			cacheRetention: override?.cacheRetention ?? providerConfig.cacheRetention,
		};
	}

	/**
	 * A malformed row in an AI API catalog makes the response incomplete: retain
	 * previously published dynamic models so a partial fetch cannot retire them
	 * from the live catalog or replace the cached snapshot without them.
	 */
	#retainModelsForMalformedCatalog(
		provider: string,
		discovery: {
			models: Model<Api>[];
			withheldModelIds?: readonly string[];
			malformedRows?: boolean;
		},
	): Model<Api>[] {
		if (!discovery.malformedRows) return discovery.models;
		const admitted = new Set(discovery.models.map(model => model.id));
		const withheld = new Set(discovery.withheldModelIds ?? []);
		const staticModelIds = this.#providerActivity.get(provider)?.staticModelIds;
		const retained = this.#models.filter(
			model =>
				model.provider === provider &&
				!admitted.has(model.id) &&
				!withheld.has(model.id) &&
				!(staticModelIds?.has(model.id) ?? false),
		);
		return retained.length > 0 ? [...discovery.models, ...retained] : discovery.models;
	}

	async #discoverModelsByProviderType(
		providerConfig: DiscoveryProviderConfig,
		apiKey: string | undefined,
	): Promise<{ models: Model<Api>[]; withheldModelIds: string[]; malformedRows?: boolean }> {
		let models: Model<Api>[];
		let withheldModelIds: string[] = [];
		let authoritativeEmpty = false;
		let malformedRows = false;
		switch (providerConfig.discovery.type) {
			case "ollama":
				models = await this.#discoverOllamaModels(providerConfig, apiKey);
				break;
			case "llama.cpp":
				models = await this.#discoverLlamaCppModels(providerConfig, apiKey);
				break;
			case "lm-studio":
			case "omlx":
			case "rapid-mlx":
			case "vllm":
			case "sglang":
			case "openai-models-list": {
				const result = await this.#discoverOpenAIModelsList(providerConfig, apiKey);
				models = result.models;
				withheldModelIds = result.withheldModelIds;
				authoritativeEmpty = result.authoritativeEmpty;
				malformedRows = result.malformedRows;
				break;
			}
			case "models-dev":
				models = await this.#discoverModelsDevProvider(providerConfig);
				break;
		}
		if (providerConfig.discovery.type === "openai-models-list" && models.length === 0 && !authoritativeEmpty) {
			if (providerConfig.discovery.catalogFormat === "kunavo") {
				throw new Error(
					"Kunavo returned no recognized models. Check /models for kunavo.endpoint values and retry.",
				);
			}
			throw new Error(
				`Model discovery for ${redactDiscoveryUrl(providerConfig.baseUrl ?? "")} returned no models; add --model <id> or fix the endpoint catalog.`,
			);
		}
		return { models, withheldModelIds, ...(malformedRows ? { malformedRows } : {}) };
	}

	async #discoverBuiltInProviderModels(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
		providerRefresh?: ProviderRefreshFence,
		credentialSessionId?: string,
	): Promise<BuiltInProviderDiscoveryResult> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#discoveryManager.providers.map(p => p.provider));
		// An explicit static vLLM/SGLang provider owns its catalog. Unlike other
		// standard descriptors, vLLM and SGLang also support credentialless
		// implicit discovery, so leaving them eligible here would probe and merge
		// models the user did not request. Explicit discovery remains available
		// through discovery.type.
		if (this.#configuredProviderIds.has("vllm")) configuredDiscoveryProviders.add("vllm");
		if (this.#configuredProviderIds.has("sglang")) configuredDiscoveryProviders.add("sglang");
		const { options: managerOptions, complete: credentialsComplete } = await this.#collectBuiltInModelManagerOptions(
			configuredDiscoveryProviders,
			providerFilter,
			credentialSessionId,
			strategy,
			providerRefresh?.refreshOAuth,
		);
		if (managerOptions.length === 0) {
			return { models: [], complete: credentialsComplete };
		}
		// Configured dynamic descriptors share discoveryComplete with configured discovery;
		// optional probes and static-only descriptors do not gate publication.
		const tracked = managerOptions.map(
			entry =>
				this.#configuredProviderIds.has(entry.options.providerId) &&
				(typeof entry.options.fetchDynamicModels === "function" ||
					typeof entry.options.fetchDynamicModelsWithWithdrawals === "function" ||
					(providerRefresh?.refreshOAuth !== false &&
						strategy === "online-if-uncached" &&
						this.authStorage.hasOAuth(entry.options.providerId))),
		);
		const discoveries = await Promise.all(
			managerOptions.map(entry => this.#discoverWithModelManager(entry, strategy, providerRefresh)),
		);
		const models: Model<Api>[] = [];
		let complete = credentialsComplete;
		for (let index = 0; index < discoveries.length; index++) {
			const discovery = discoveries[index];
			const current = managerOptions[index].isCurrentContext?.() ?? true;
			if (tracked[index] && (!current || !discovery.complete)) complete = false;
			if (current) models.push(...discovery.models);
		}
		return { models, complete };
	}

	#specialProviderDescriptors(credentialSessionId?: string): SpecialProviderDescriptor[] {
		return [
			{
				providerId: "openai-codex",
				// fetchCodexModels uses its own backend, not a model's inference override.
				discoveryBaseUrl: CODEX_BASE_URL,
				resolveKey: value => value,
				createOptions: accessToken => {
					const accountId = accessToken
						? resolveOAuthAccountIdForAccessToken(
								this.authStorage,
								"openai-codex",
								accessToken,
								credentialSessionId,
								this.#authStorageConfigOwner,
							)
						: undefined;
					return openaiCodexModelManagerOptions({
						accessToken,
						accountId,
					});
				},
			},
		];
	}

	/** Mark descriptors that allow unauthenticated use as keyless with optional auth. */
	#registerCredentiallessDescriptorProviders(
		excludedProviderIds: ReadonlySet<string> = new Set(),
		providerFilter?: ReadonlySet<string>,
	): void {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			if (
				!descriptor.allowUnauthenticated ||
				disabledProviders.has(descriptor.providerId) ||
				excludedProviderIds.has(descriptor.providerId) ||
				(providerFilter !== undefined && !providerFilter.has(descriptor.providerId))
			)
				continue;
			this.#keylessProviders.add(descriptor.providerId);
			this.#optionalAuthProviders.add(descriptor.providerId);
		}
	}

	async #collectBuiltInModelManagerOptions(
		excludedProviderIds: ReadonlySet<string> = new Set(),
		providerFilter?: ReadonlySet<string>,
		credentialSessionId?: string,
		strategy?: ModelRefreshStrategy,
		allowOAuthRefresh = true,
	): Promise<{ options: ModelManagerDiscoveryOptions[]; complete: boolean }> {
		const specialProviderDescriptors = this.#specialProviderDescriptors(credentialSessionId);
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const standardProviderDescriptors = PROVIDER_DESCRIPTORS.filter(
			descriptor =>
				!disabledProviders.has(descriptor.providerId) &&
				!excludedProviderIds.has(descriptor.providerId) &&
				(providerFilter === undefined || providerFilter.has(descriptor.providerId)),
		);
		const enabledSpecialProviderDescriptors = specialProviderDescriptors.filter(
			descriptor =>
				!disabledProviders.has(descriptor.providerId) &&
				!excludedProviderIds.has(descriptor.providerId) &&
				(providerFilter === undefined || providerFilter.has(descriptor.providerId)),
		);
		this.#registerCredentiallessDescriptorProviders(excludedProviderIds, providerFilter);
		// Use peekApiKey to avoid OAuth token refresh during discovery when the token
		// is fresh. For expired or expiring OAuth credentials and non-uncached strategies,
		// trigger a refresh so discovery can proceed with valid credentials. For
		// online-if-uncached strategy, defer refresh until a cache miss actually requires
		// dynamic discovery: with a still-valid but near-expiry token and fresh cache,
		// preemptive refresh can break discovery when the refresh endpoint is unavailable.
		// Pin the credential row identity used for key resolution so expiry check and refresh
		// use the same row, and detect selector changes during async refresh.
		const peekKey = async (descriptor: { providerId: string; discoveryBaseUrl?: string }) => {
			const baseUrl =
				descriptor.discoveryBaseUrl ??
				this.#getProviderBaseUrlForDiscovery(descriptor.providerId, credentialSessionId);
			// Pin existing soft session affinity as well as hard selectors. Initial resolution
			// may establish affinity; explicit switches are fenced by switchGeneration below.
			const hasSessionRow =
				this.authStorage.getSessionCredentialRowId(descriptor.providerId, credentialSessionId) !== undefined;
			const copilotOAuth =
				descriptor.providerId === "github-copilot" &&
				this.authStorage.getEffectiveCredentialType(descriptor.providerId, credentialSessionId, {
					owner: this.#authStorageConfigOwner,
				}) === "oauth";
			const selectedRowId = () =>
				copilotOAuth
					? this.authStorage.getCopilotDiscoveryAccount(credentialSessionId, {
							owner: this.#authStorageConfigOwner,
							baseUrl,
						})?.rowId
					: (this.authStorage.getSelectedOAuthCredentialRowId(descriptor.providerId, credentialSessionId, {
							owner: this.#authStorageConfigOwner,
						}) ??
						(hasSessionRow
							? this.authStorage.getSessionCredentialRowId(descriptor.providerId, credentialSessionId)
							: undefined));
			const switchGeneration = this.authStorage.getSessionCredentialSwitchGeneration(
				descriptor.providerId,
				credentialSessionId,
			);
			const isCurrentSelection = () =>
				this.authStorage.getSessionCredentialSwitchGeneration(descriptor.providerId, credentialSessionId) ===
					switchGeneration && selectedRowId() === effectiveRowId;
			const oauthRefreshGeneration = this.authStorage.getProviderOAuthRefreshGeneration(descriptor.providerId);
			const configurationGeneration = this.authStorage.getProviderConfigurationGeneration(
				descriptor.providerId,
				this.#authStorageConfigOwner,
			);
			// Capture the credential row identity before any async operations so we can detect
			// selector changes during refresh.
			const effectiveRowId = selectedRowId();
			if (copilotOAuth && effectiveRowId === undefined) {
				return { apiKey: undefined, authGeneration: undefined, credentialRowId: undefined };
			}
			// For online-if-uncached strategy, never trigger preemptive OAuth refresh.
			// For other strategies, refresh near-expiry tokens so network discovery proceeds with valid credentials.
			let refreshOAuth = false;
			if (
				allowOAuthRefresh &&
				strategy !== "offline" &&
				strategy !== "online-if-uncached" &&
				this.authStorage.hasOAuth(descriptor.providerId)
			) {
				// Use the same row resolution logic as #peekApiKeyForProvider for expiry check.
				// This ensures the same row is checked for expiry as will be used for key retrieval.
				const oauthCred =
					effectiveRowId === undefined
						? this.authStorage.getOAuthCredential(descriptor.providerId, credentialSessionId, {
								baseUrl,
								owner: this.#authStorageConfigOwner,
							})
						: this.authStorage.exportSnapshot().credentials.find(row => row.id === effectiveRowId)?.credential;
				// Refresh if token is already expired or within AuthStorage's 60-second skew window.
				if (
					oauthCred?.type === "oauth" &&
					this.authStorage.credentialMatchesProviderOrigin(descriptor.providerId, oauthCred, baseUrl) &&
					Date.now() + 60_000 >= oauthCred.expires
				) {
					refreshOAuth = true;
				}
			}
			let apiKey: string | undefined;
			try {
				apiKey =
					(strategy === "offline" && !copilotOAuth
						? this.#offlineDiscoveryEvidenceKey(descriptor.providerId)
						: undefined) ??
					(await this.#peekApiKeyForProvider(descriptor.providerId, {
						baseUrl,
						credentialSessionId,
						refreshOAuth,
						credentialRowId: effectiveRowId,
					}));
			} catch (error) {
				// Credential errors can name an unavailable account or email pin; log only the category.
				logger.warn("model discovery credential preflight failed", {
					provider: descriptor.providerId,
					errorName: error instanceof Error ? error.name : typeof error,
				});
				return { apiKey: undefined, authGeneration: undefined, credentialRowId: undefined };
			}
			// After the async peekApiKeyForProvider completes, check if the credential selector changed.
			// If it did, the discovery result is stale and must be discarded.
			const currentRowId = selectedRowId();
			const configurationDelta =
				this.authStorage.getProviderConfigurationGeneration(descriptor.providerId, this.#authStorageConfigOwner) -
				configurationGeneration;
			const refreshDelta =
				this.authStorage.getProviderOAuthRefreshGeneration(descriptor.providerId) - oauthRefreshGeneration;
			if (configurationDelta !== 0 && (!refreshOAuth || configurationDelta !== refreshDelta)) {
				return { apiKey: undefined, authGeneration: undefined, credentialRowId: undefined };
			}
			// Discard if the effective credential row changed during the refresh await.
			if (effectiveRowId !== currentRowId || !isCurrentSelection()) {
				return { apiKey: undefined, authGeneration: undefined, credentialRowId: undefined };
			}
			return {
				apiKey,
				baseUrl,
				authGeneration: this.#getProviderEvidenceGeneration(descriptor.providerId, apiKey),
				credentialRowId: currentRowId,
				isCurrentSelection,
			};
		};
		const [standardProviderCredentials, specialProviderCredentials] = await Promise.all([
			Promise.all(standardProviderDescriptors.map(peekKey)),
			Promise.all(enabledSpecialProviderDescriptors.map(peekKey)),
		]);
		const options: ModelManagerDiscoveryOptions[] = [];
		for (let i = 0; i < standardProviderDescriptors.length; i++) {
			const descriptor = standardProviderDescriptors[i];
			const { apiKey, authGeneration, credentialRowId, isCurrentSelection } = standardProviderCredentials[i];
			const requestApiKey = isVllmNoAuthToken(descriptor.providerId, apiKey) ? undefined : apiKey;
			const baseUrl = this.#getProviderBaseUrlForDiscovery(descriptor.providerId, credentialSessionId);
			if (standardProviderCredentials[i].baseUrl !== baseUrl) continue;
			const allowsKeylessDiscovery =
				descriptor.allowUnauthenticated &&
				((descriptor.providerId !== "vllm" && descriptor.providerId !== "sglang") ||
					baseUrl === undefined ||
					resolveLoopbackOpenAIBaseUrl(baseUrl, "") === baseUrl);
			if (
				authGeneration !== undefined &&
				authGeneration === this.#getProviderEvidenceGeneration(descriptor.providerId, apiKey) &&
				(isAuthenticated(requestApiKey) ||
					allowsKeylessDiscovery ||
					(strategy === "online-if-uncached" && this.authStorage.hasOAuth(descriptor.providerId)))
			) {
				options.push({
					options: descriptor.createModelManagerOptions({
						apiKey: isAuthenticated(requestApiKey) ? requestApiKey : undefined,
						baseUrl,
					}),
					authGeneration,
					apiKey,
					endpoint: this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? ""),
					endpointContainsUserinfo: this.#urlContainsUserinfo(baseUrl ?? ""),
					credentialRowId,
					credentialSessionId,
					isCurrentContext: isCurrentSelection,
				});
			}
		}

		for (let i = 0; i < enabledSpecialProviderDescriptors.length; i++) {
			const descriptor = enabledSpecialProviderDescriptors[i];
			const {
				apiKey: apiKeyValue,
				authGeneration,
				credentialRowId,
				isCurrentSelection,
			} = specialProviderCredentials[i];
			const key = descriptor.resolveKey(apiKeyValue);
			if (
				authGeneration !== undefined &&
				authGeneration === this.#getProviderEvidenceGeneration(descriptor.providerId, apiKeyValue) &&
				(isAuthenticated(key) ||
					(strategy === "online-if-uncached" && this.authStorage.hasOAuth(descriptor.providerId)))
			) {
				const projectId = key ? descriptor.resolveProjectId?.(key, apiKeyValue) : undefined;
				const isCurrentContext = () =>
					(isCurrentSelection?.() ?? true) &&
					(!descriptor.resolveProjectId ||
						(key ? descriptor.resolveProjectId(key, apiKeyValue) : undefined) === projectId);
				const managerOptions = descriptor.createOptions(key, projectId);
				const baseUrl = descriptor.discoveryBaseUrl;
				options.push({
					options: managerOptions,
					authGeneration,
					apiKey: apiKeyValue,
					endpoint: this.#normalizeDiscoveryEvidenceEndpoint(baseUrl),
					endpointContainsUserinfo: this.#urlContainsUserinfo(baseUrl),
					projectId,
					credentialRowId,
					credentialSessionId,
					isCurrentContext,
				});
			}
		}
		// A descriptor filtered out by credential admission did not establish an empty catalog.
		const missingDiscovery = (descriptor: { providerId: string }) => {
			const config = this.#acceptedConfigValue?.providers?.[descriptor.providerId];
			return (
				config &&
				!config.models?.length &&
				!options.some(entry => entry.options.providerId === descriptor.providerId)
			);
		};
		return {
			options,
			complete:
				!standardProviderDescriptors.some(missingDiscovery) &&
				!enabledSpecialProviderDescriptors.some(missingDiscovery),
		};
	}

	async #discoverWithModelManager(
		{
			options,
			authGeneration,
			apiKey,
			endpoint,
			endpointContainsUserinfo,
			projectId,
			isCurrentContext,
			credentialRowId,
			credentialSessionId,
		}: ModelManagerDiscoveryOptions,
		strategy: ModelRefreshStrategy,
		providerRefresh?: ProviderRefreshFence,
	): Promise<BuiltInProviderDiscoveryResult> {
		const generation = (this.#descriptorDiscoveryGenerations.get(options.providerId) ?? 0) + 1;
		this.#descriptorDiscoveryGenerations.set(options.providerId, generation);
		const previousEvidence = this.#descriptorDiscoveryEvidence.get(options.providerId);
		const discoveryContextChanged =
			previousEvidence !== undefined &&
			(previousEvidence.authGeneration !== authGeneration ||
				(options.providerId === "github-copilot" && previousEvidence.credentialRowId !== credentialRowId) ||
				previousEvidence.endpoint !== endpoint ||
				previousEvidence.projectId !== projectId);
		const isGoogleProjectScopedProvider = false;
		const requiresAdmissionProvenance = localIdentityGuardVersion(options.providerId, endpoint) !== undefined;
		const canUseCredentialDerivedXiaomiEndpoint =
			options.providerId === "xiaomi" &&
			apiKey?.startsWith("tp-") === true &&
			this.#runtimeProviderOverrides.get("xiaomi")?.baseUrl === undefined &&
			this.#providerOverrides.get("xiaomi")?.baseUrl === undefined &&
			resolveProviderBaseUrlFromEnv("xiaomi") === undefined;
		let credentialDerivedEndpoint: string | undefined;
		// A token can be shared across enterprise hosts. Bind the catalog to the
		// row used for the probe and the host carried by its structured key.
		const currentProvenance = () =>
			fingerprintDescriptorDiscoveryProvenance(
				options.providerId,
				authGeneration,
				endpoint,
				projectId,
				options.providerId === "github-copilot" && credentialRowId !== undefined && apiKey
					? {
							rowId: credentialRowId,
							host: getGitHubCopilotBaseUrl(parseGitHubCopilotApiKey(apiKey).enterpriseUrl),
						}
					: undefined,
			);
		const reusableCacheProvenance = endpointContainsUserinfo ? undefined : currentProvenance();
		// Signed/userinfo endpoints may still publish a sanitized best-effort row,
		// but each refresh gets a new opaque nonce. The nonce contains no endpoint
		// secret and can never match a previous invocation, so constructor loads,
		// stale fallback, and online-if-uncached reuse all fail closed.
		const cacheDynamicModelProvenance =
			reusableCacheProvenance ?? `gajae:non-cacheable-endpoint:${crypto.randomUUID()}`;
		const isCurrentDiscoveryContext = () =>
			(this.#descriptorDiscoveryGenerations.get(options.providerId) ?? 0) === generation &&
			this.#getProviderEvidenceGeneration(options.providerId, apiKey) === authGeneration &&
			(isCurrentContext?.() ?? true) &&
			(endpoint ===
				this.#normalizeDiscoveryEvidenceEndpoint(
					this.#getProviderBaseUrlForDiscovery(options.providerId, credentialSessionId) ?? "",
				) ||
				(canUseCredentialDerivedXiaomiEndpoint && credentialDerivedEndpoint !== undefined));
		const isCurrentProviderRefresh = () =>
			providerRefresh === undefined ||
			("providerId" in providerRefresh
				? providerRefresh.providerId === options.providerId &&
					this.#providerRefreshGenerations.get(options.providerId) === providerRefresh.generation
				: (this.#providerRefreshGenerations.get(options.providerId) ?? 0) ===
					(providerRefresh.generations.get(options.providerId) ?? 0));
		const isCurrentDiscovery = () =>
			isCurrentDiscoveryContext() &&
			(providerRefresh === undefined || "generations" in providerRefresh || isCurrentProviderRefresh());
		const canPublishCache = () =>
			isCurrentDiscoveryContext() &&
			(providerRefresh === undefined ||
				("providerId" in providerRefresh
					? strategy !== "online-if-uncached" || isCurrentDiscovery()
					: isCurrentProviderRefresh()));
		try {
			if (!isCurrentDiscovery()) return { models: [], complete: false };
			if (discoveryContextChanged && previousEvidence) {
				const removedPreviousModels = this.#removeDescriptorDiscoveredModels(
					options.providerId,
					previousEvidence.catalogIds ?? previousEvidence.modelIds,
				);
				if (removedPreviousModels) {
					this.#rebuildProviderActivity();
					this.#invalidateCanonicalIndex();
				}
			}
			if (strategy === "offline") {
				// A descriptor cache whose admission depends on wire evidence must be bound to
				// the current provenance: a vLLM/SGLang loopback row written before the
				// reciprocal Rapid-MLX identity guard would otherwise skip the filter, since
				// the model manager deliberately serves a mismatched row on an offline
				// refresh. Google project-scoped caches already require this binding.
				const requiresBoundCache = isGoogleProjectScopedProvider || requiresAdmissionProvenance;
				const cache =
					reusableCacheProvenance !== undefined && requiresBoundCache
						? readModelCache<Api>(options.providerId, 24 * 60 * 60 * 1000, Date.now, this.#cacheDbPath)
						: null;
				const hasBoundCache =
					cache?.dynamicModelIds !== undefined && cache.dynamicModelProvenance === reusableCacheProvenance;
				if (reusableCacheProvenance === undefined || (requiresBoundCache && !hasBoundCache)) {
					if (discoveryContextChanged) {
						this.#providerEvidenceApiKeys.set(options.providerId, apiKey);
						this.#descriptorDiscoveryEvidence.set(options.providerId, {
							fresh: false,
							modelIds: new Set(),
							authGeneration,
							endpoint,
							projectId,
						});
						this.#rebuildProviderActivity();
						this.#invalidateCanonicalIndex();
					}
					return { models: [], complete: false };
				}
			}
			const copilotSubscriptionAuth =
				options.providerId === "github-copilot" &&
				this.authStorage.getEffectiveCredentialType(options.providerId, credentialSessionId, {
					owner: this.#authStorageConfigOwner,
				}) === "oauth";
			const refreshOnCacheMiss =
				providerRefresh?.refreshOAuth !== false &&
				strategy === "online-if-uncached" &&
				this.authStorage.hasOAuth(options.providerId);
			const staleFallbackCacheDynamicModelProvenance =
				options.providerId === "venice" && reusableCacheProvenance !== undefined
					? fingerprintLegacyVeniceDiscoveryProvenance(authGeneration, endpoint, projectId)
					: undefined;
			const manager = createModelManager({
				...options,
				copilotSubscriptionAuth,
				cacheDbPath: this.#cacheDbPath,
				get cacheDynamicModelProvenance() {
					return reusableCacheProvenance === undefined ? cacheDynamicModelProvenance : currentProvenance();
				},
				...(staleFallbackCacheDynamicModelProvenance !== undefined
					? { staleFallbackCacheDynamicModelProvenance }
					: {}),
				canPublishCache,
				...(options.fetchDynamicModels || refreshOnCacheMiss
					? {
							fetchDynamicModels: async () => {
								if (!isCurrentDiscovery()) return null;
								let fetchDynamicModels = options.fetchDynamicModels;
								if (refreshOnCacheMiss) {
									if (!isCurrentDiscovery()) return null;
									// The manager calls this only after cache admission requires network discovery.
									const {
										options: [refreshed],
									} = await this.#collectBuiltInModelManagerOptions(
										new Set(),
										new Set([options.providerId]),
										credentialSessionId,
										"online",
									);
									if (
										!refreshed ||
										refreshed.credentialRowId !== credentialRowId ||
										refreshed.endpoint !== endpoint
									)
										return null;
									apiKey = refreshed.apiKey;
									authGeneration = refreshed.authGeneration;
									if (!isCurrentDiscovery()) return null;
									fetchDynamicModels = refreshed.options.fetchDynamicModels;
								}
								const models = await fetchDynamicModels?.();
								if (models === null || models === undefined) return null;
								const sanitizedModels = this.#stripModelBaseUrlQueries(models ?? []);
								if (canUseCredentialDerivedXiaomiEndpoint) {
									credentialDerivedEndpoint = sanitizedModels[0]?.baseUrl;
								}
								return sanitizedModels;
							},
						}
					: {}),
				...(options.modelsDev
					? {
							modelsDev: {
								...options.modelsDev,
								map: (payload, providerId) =>
									this.#stripModelBaseUrlQueries(options.modelsDev?.map(payload, providerId) ?? []),
							},
						}
					: {}),
			});
			const evidence = this.#descriptorDiscoveryEvidence.get(options.providerId);
			const refreshStrategy =
				strategy === "online-if-uncached" &&
				evidence !== undefined &&
				(evidence.authGeneration !== authGeneration ||
					evidence.endpoint !== endpoint ||
					evidence.projectId !== projectId)
					? "online"
					: strategy;
			const result = await manager.refresh(refreshStrategy);
			const liveBaseUrl = this.#getProviderBaseUrlForDiscovery(options.providerId, credentialSessionId);
			const models = result.models.map(model => {
				// Copilot login binds the credential to the configured API origin. The
				// transport derives its enterprise host from that credential after lookup.
				const baseUrl =
					options.providerId === "github-copilot" && credentialRowId !== undefined
						? this.#stripUrlUserinfo(liveBaseUrl)
						: this.#restoreLiveDiscoveryBaseUrl(model.baseUrl, liveBaseUrl);
				return {
					...(model.provider === options.providerId ? model : { ...model, provider: options.providerId }),
					...(baseUrl !== model.baseUrl ? { baseUrl } : {}),
				};
			});
			if (isCurrentDiscovery()) {
				if (result.fetched && result.dynamicModelIds !== undefined)
					this.#descriptorFetchResults.set(options.providerId, { endpoint, modelIds: result.dynamicModelIds });
				else this.#descriptorFetchResults.delete(options.providerId);
			}
			const subscriptionIds =
				options.providerId === "github-copilot" &&
				this.authStorage.getEffectiveCredentialType(options.providerId, credentialSessionId, {
					owner: this.#authStorageConfigOwner,
				}) === "oauth"
					? new Set(result.dynamicModelIds)
					: undefined;
			// A verified newer publication supersedes our prior listing even though
			// the losing request is stale and cannot count as a live fetch.
			const winnerIds = result.supersedingCatalog ? result.dynamicModelIds : undefined;
			const preservesExistingDescriptorEvidence =
				winnerIds === undefined &&
				subscriptionIds === undefined &&
				((result.dynamicModelIds === undefined && !result.fetched && !result.stale) ||
					// A provenance-matched cache hit can return dynamic IDs without a new probe.
					(!result.fetched && !result.stale && !discoveryContextChanged && evidence?.fresh === true) ||
					(result.stale && result.cacheFresh && result.cacheAuthoritative && evidence?.fresh === true) ||
					(strategy === "offline" && result.dynamicModelIds === undefined && !discoveryContextChanged));
			if (
				isCurrentDiscovery() &&
				!preservesExistingDescriptorEvidence &&
				(result.fetched ||
					result.dynamicModelIds !== undefined ||
					result.stale ||
					this.#descriptorDiscoveryEvidence.get(options.providerId)?.authGeneration !== authGeneration ||
					this.#descriptorDiscoveryEvidence.get(options.providerId)?.endpoint !== endpoint ||
					this.#descriptorDiscoveryEvidence.get(options.providerId)?.projectId !== projectId)
			) {
				const catalogIds = new Set(models.map(model => model.id));
				if (winnerIds) {
					// The merged catalog may still contain older or constructor-loaded rows
					// that were never in the most recent descriptor evidence.
					const removed = new Set<string>();
					for (const model of this.#models) {
						if (model.provider === options.providerId && !catalogIds.has(model.id)) removed.add(model.id);
					}
					if (removed.size && this.#removeDescriptorDiscoveredModels(options.providerId, removed)) {
						this.#rebuildProviderActivity();
						this.#invalidateCanonicalIndex();
					}
				}
				this.#descriptorDiscoveryEvidence.set(options.providerId, {
					fresh: result.fetched || winnerIds !== undefined,
					modelIds: new Set(result.dynamicModelIds ?? []),
					catalogIds,
					subscriptionIds,
					credentialRowId,
					authGeneration,
					// The configured endpoint can differ from the first model's route.
					// Copilot enterprise routing is also checked against the account key.
					endpoint:
						options.providerId === "commandcode-goat" || options.providerId === "github-copilot"
							? endpoint
							: this.#normalizeDiscoveryEvidenceEndpoint(models[0]?.baseUrl ?? endpoint),
					projectId,
				});
			}
			if (!isCurrentDiscovery()) {
				return { models: [], complete: false };
			}
			this.#providerEvidenceApiKeys.set(options.providerId, apiKey);
			if (options.providerId === "opencodex" && !isAuthenticated(apiKey)) {
				this.#credentiallessAuthFallbackProviders.set(options.providerId, authGeneration);
				const evidence = this.#descriptorDiscoveryEvidence.get(options.providerId);
				if (evidence?.authGeneration === authGeneration) {
					this.#descriptorDiscoveryEvidence.set(options.providerId, {
						...evidence,
						authGeneration: this.#getProviderEvidenceGeneration(options.providerId),
					});
				}
			}
			return { models, complete: !result.stale };
		} catch (error) {
			if (isCurrentDiscovery()) {
				this.#descriptorFetchResults.delete(options.providerId);
				this.#providerEvidenceApiKeys.set(options.providerId, apiKey);
				this.#descriptorDiscoveryEvidence.set(options.providerId, {
					fresh: false,
					modelIds: new Set(),
					authGeneration,
					endpoint,
					projectId,
				});
			}
			logger.warn("model discovery failed for provider", {
				provider: options.providerId,
				error: error instanceof Error ? error.message : String(error),
			});
			return { models: [], complete: false };
		}
	}

	async #discoverOllamaModelMetadata(
		endpoint: string,
		modelId: string,
		headers: Record<string, string> | undefined,
	): Promise<OllamaDiscoveredModelMetadata | null> {
		const showUrl = `${endpoint}/api/show`;
		try {
			const response = await fetchDiscovery(showUrl, {
				method: "POST",
				headers: { ...(headers ?? {}), "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId }),
				signal: AbortSignal.timeout(150),
			});
			if (!response.ok) {
				return null;
			}
			const payload = (await response.json()) as unknown;
			if (!isRecord(payload)) {
				return null;
			}
			const contextWindow = extractOllamaContextWindow(payload);
			const capabilities = payload.capabilities;
			if (Array.isArray(capabilities)) {
				const normalized = new Set(
					capabilities.flatMap(capability => (typeof capability === "string" ? [capability.toLowerCase()] : [])),
				);
				const supportsVision = normalized.has("vision") || normalized.has("image");
				return {
					reasoning: normalized.has("thinking"),
					input: supportsVision ? ["text", "image"] : ["text"],
					supportsTools: normalized.has("tools"),
					contextWindow,
				};
			}
			if (!isRecord(capabilities)) {
				return {
					reasoning: false,
					input: ["text"],
					supportsTools: false,
					contextWindow,
				};
			}
			const supportsVision = capabilities.vision === true || capabilities.image === true;
			return {
				reasoning: capabilities.thinking === true,
				input: supportsVision ? ["text", "image"] : ["text"],
				supportsTools: capabilities.tools === true,
				contextWindow,
			};
		} catch {
			return null;
		}
	}

	async #discoverOllamaModels(
		providerConfig: DiscoveryProviderConfig,
		discoveryApiKey?: string,
	): Promise<Model<Api>[]> {
		const endpoint = this.#normalizeOllamaBaseUrl(providerConfig.baseUrl);
		const tagsUrl = `${endpoint}/api/tags`;
		const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		const apiKey =
			discoveryApiKey ??
			(this.#isCredentiallessProvider(providerConfig.provider)
				? kNoAuth
				: await this.authStorage.getApiKey(providerConfig.provider, undefined, {
						baseUrl: endpoint,
						owner: this.#authStorageConfigOwner,
					}));
		if (
			apiKey &&
			apiKey !== DEFAULT_LOCAL_TOKEN &&
			apiKey !== kNoAuth &&
			headerValue(headers, "Authorization") === undefined
		) {
			headers.Authorization = `Bearer ${apiKey}`;
		}
		const response = await fetchDiscovery(tagsUrl, {
			headers,
			signal: AbortSignal.timeout(250),
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${tagsUrl}`);
		}
		const payload = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
		const entries = (payload.models ?? []).flatMap(item => {
			const id = item.model || item.name;
			return id ? [{ id, name: item.name || id }] : [];
		});
		const metadataById = new Map(
			await Promise.all(
				entries.map(
					async entry => [entry.id, await this.#discoverOllamaModelMetadata(endpoint, entry.id, headers)] as const,
				),
			),
		);
		const discovered = entries.map(entry => {
			const metadata = metadataById.get(entry.id);
			return enrichModelThinking({
				id: entry.id,
				name: entry.name,
				api: providerConfig.api,
				provider: providerConfig.provider,
				baseUrl: `${endpoint}/v1`,
				reasoning: metadata?.reasoning ?? false,
				input: metadata?.input ?? ["text"],
				supportsTools: metadata?.supportsTools ?? false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: metadata?.contextWindow ?? 128000,
				maxTokens: Math.min(metadata?.contextWindow ?? Number.POSITIVE_INFINITY, 8192),
				headers: providerConfig.headers,
			});
		});
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	async #discoverLlamaCppServerMetadata(
		baseUrl: string,
		headers: Record<string, string> | undefined,
	): Promise<LlamaCppDiscoveredServerMetadata | null> {
		const propsUrl = `${this.#toLlamaCppNativeBaseUrl(baseUrl)}/props`;
		try {
			const response = await fetchDiscovery(propsUrl, {
				headers,
				signal: AbortSignal.timeout(150),
			});
			if (!response.ok) {
				return null;
			}
			const payload = (await response.json()) as unknown;
			if (!isRecord(payload)) {
				return null;
			}
			return {
				contextWindow: extractLlamaCppContextWindow(payload),
				input: extractLlamaCppInputCapabilities(payload),
			};
		} catch {
			return null;
		}
	}

	async #discoverLlamaCppModels(
		providerConfig: DiscoveryProviderConfig,
		discoveryApiKey?: string,
	): Promise<Model<Api>[]> {
		const baseUrl = this.#normalizeLlamaCppBaseUrl(providerConfig.baseUrl);
		const modelsUrl = `${baseUrl}/models`;

		const requestHeaders: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		const apiKey =
			discoveryApiKey ??
			(this.#isCredentiallessProvider(providerConfig.provider)
				? kNoAuth
				: await this.authStorage.getApiKey(providerConfig.provider, undefined, {
						baseUrl,
						owner: this.#authStorageConfigOwner,
					}));
		if (
			apiKey &&
			apiKey !== DEFAULT_LOCAL_TOKEN &&
			apiKey !== kNoAuth &&
			headerValue(requestHeaders, "Authorization") === undefined
		) {
			requestHeaders.Authorization = `Bearer ${apiKey}`;
		}

		const [response, serverMetadata] = await Promise.all([
			fetchDiscovery(modelsUrl, {
				headers: requestHeaders,
				signal: AbortSignal.timeout(250),
			}),
			this.#discoverLlamaCppServerMetadata(baseUrl, requestHeaders),
		]);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} from ${modelsUrl}`);
		}
		const payload = (await response.json()) as { data?: Array<{ id: string }> };
		const models = payload.data ?? [];
		const discovered: Model<Api>[] = [];
		for (const item of models) {
			const id = item.id;
			if (!id) continue;
			discovered.push(
				enrichModelThinking({
					id,
					name: id,
					api: providerConfig.api,
					provider: providerConfig.provider,
					baseUrl,
					reasoning: false,
					input: serverMetadata?.input ?? ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: serverMetadata?.contextWindow ?? 128000,
					maxTokens: Math.min(serverMetadata?.contextWindow ?? Number.POSITIVE_INFINITY, 8192),
					headers: providerConfig.headers,
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				}),
			);
		}
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	#resolveDiscoveredModelApi(
		providerConfig: DiscoveryProviderConfig,
		modelId: string,
		entry?: { id?: unknown; owned_by?: unknown; supported_endpoint_types?: unknown },
	): Api {
		return resolveModelApiFromDiscovery(providerConfig.api, providerConfig.discovery, modelId, entry);
	}

	async #discoverModelsDevProvider(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
		const baseUrl = providerConfig.baseUrl;
		if (!baseUrl) throw new Error(`Provider "${providerConfig.provider}" requires baseUrl for models.dev discovery.`);
		const payload: unknown = await fetchModelsDevPayload();
		if (!isRecord(payload)) return [];
		const catalogProvider = payload[providerConfig.discovery.modelsDevProvider ?? providerConfig.provider];
		if (!isRecord(catalogProvider) || !isRecord(catalogProvider.models)) return [];

		const discovered: Model<Api>[] = [];
		for (const [catalogId, value] of Object.entries(catalogProvider.models)) {
			if (!isRecord(value) || value.tool_call !== true || value.status === "deprecated") continue;
			const id = typeof value.id === "string" && value.id.trim() ? value.id : catalogId;
			if (!isSafeCatalogModelId(id)) continue;
			const limit = isRecord(value.limit) ? value.limit : {};
			const cost = isRecord(value.cost) ? value.cost : {};
			const modalities = isRecord(value.modalities) ? value.modalities : {};
			const inputModalities = Array.isArray(modalities.input) ? modalities.input : [];
			const outputModalities = Array.isArray(modalities.output) ? modalities.output : [];
			const input: Model<Api>["input"] = ["text"];
			if (inputModalities.includes("image")) input.push("image");
			if (inputModalities.includes("video")) input.push("video");
			discovered.push(
				enrichModelThinking({
					id,
					name: isSafeCatalogModelId(value.name) ? value.name : id,
					api: this.#resolveDiscoveredModelApi(providerConfig, id),
					provider: providerConfig.provider,
					baseUrl,
					reasoning: value.reasoning === true,
					input,
					output: outputModalities.includes("image") ? ["text", "image"] : ["text"],
					cost: {
						input: toPositiveNumberOrUndefined(cost.input) ?? 0,
						output: toPositiveNumberOrUndefined(cost.output) ?? 0,
						cacheRead: toPositiveNumberOrUndefined(cost.cache_read) ?? 0,
						cacheWrite: toPositiveNumberOrUndefined(cost.cache_write) ?? 0,
					},
					contextWindow: toPositiveNumberOrUndefined(limit.context) ?? UNK_CONTEXT_WINDOW,
					maxTokens: toPositiveNumberOrUndefined(limit.output) ?? UNK_MAX_TOKENS,
					headers: providerConfig.headers,
					compat: providerConfig.compat,
				}),
			);
		}
		return this.#applyProviderModelOverrides(providerConfig.provider, discovered);
	}

	/**
	 * Extract thinking configuration from endpoint-advertised reasoning effort.
	 * Parses the `reasoning_efforts` field when `supportsReasoningEffort` is enabled,
	 * or for Impact Relay catalogs whose documented list contains string levels.
	 * Maps endpoint effort values to internal Effort enum values while preserving aliases.
	 */
	#extractEndpointReasoningEffort(
		item: unknown,
		supportsReasoningEffort: boolean | undefined,
		options: { impactRelay?: boolean; supportsPersistent?: boolean } = {},
	) {
		const impactRelay = options.impactRelay === true;
		const supportsPersistent = options.supportsPersistent === true;
		if ((!supportsReasoningEffort && !impactRelay) || !isRecord(item)) return undefined;

		const reasoningEfforts = (item as { reasoning_efforts?: unknown }).reasoning_efforts;
		if (!Array.isArray(reasoningEfforts) || reasoningEfforts.length === 0) return undefined;

		const efforts: Array<{ value: string; default?: boolean }> = [];
		let defaultEffort: string | undefined;

		for (const effort of reasoningEfforts) {
			// Entries are `{ value, default }` records or bare effort strings
			// (e.g. `["none", "low", "high", "max"]`).
			if (typeof effort === "string") {
				const value = effort.trim().toLowerCase();
				if (value) efforts.push({ value });
				continue;
			}
			if (!isRecord(effort)) continue;
			const value = typeof effort.value === "string" ? effort.value.toLowerCase() : undefined;
			if (!value) continue;
			efforts.push({ value, default: effort.default === true });
			if (effort.default === true) {
				defaultEffort = value;
			}
		}
		// `none` is the endpoint's reasoning-off value, not an effort tier. When the
		// row has no `minimal` tier, expose it as the lowest level (as the Fireworks
		// map does with `minimal: "none"`), so disabling reasoning sends `none`.
		const advertisesMinimal = efforts.some(e => e.value === "minimal" || e.value === "minimal-think");

		if (efforts.length === 0) return undefined;

		// Map endpoint values to internal Effort enum values while preserving original aliases
		const effortOrder = [
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
			Effort.Max,
			Effort.Persistent,
		];
		const reasoningEffortMap: Record<string, string> = {};
		const mappedEfforts: Array<{ mapped: Effort; original: string; default?: boolean }> = [];

		for (const e of efforts) {
			let mapped: Effort | undefined;
			// Map common endpoint values to internal Effort
			switch (e.value) {
				case "minimal":
				case "minimal-think":
					mapped = Effort.Minimal;
					break;
				case "none":
					mapped = advertisesMinimal ? undefined : Effort.Minimal;
					break;
				case "low":
				case "low-think":
					mapped = Effort.Low;
					break;
				case "medium":
				case "medium-think":
					mapped = Effort.Medium;
					break;
				case "high":
				case "high-think":
					mapped = Effort.High;
					break;
				case "xhigh":
				case "xhigh-think":
					mapped = Effort.XHigh;
					break;
				case "max":
				case "max-think":
					mapped = Effort.Max;
					break;
				case "persistent":
					mapped = Effort.Persistent;
					break;
				default:
					// Check if the value matches any known Effort value
					if (
						e.value === "minimal" ||
						e.value === "low" ||
						e.value === "medium" ||
						e.value === "high" ||
						e.value === "xhigh" ||
						e.value === "max" ||
						e.value === "persistent"
					) {
						mapped = e.value as Effort;
					}
			}

			if (!mapped) continue;
			if (mapped === Effort.Persistent && !supportsPersistent) continue;

			// Preserve the original endpoint string for this effort level
			if (!reasoningEffortMap[mapped]) {
				reasoningEffortMap[mapped] = e.value;
			}
			mappedEfforts.push({ mapped, original: e.value, default: e.default });
		}

		if (mappedEfforts.length === 0) return undefined;

		// Sort mapped efforts by their position in effortOrder and deduplicate
		const supportedEfforts = Array.from(
			new Map(
				mappedEfforts
					.map(e => [e.mapped, e] as const)
					.sort((a, b) => effortOrder.indexOf(a[0]) - effortOrder.indexOf(b[0])),
			).values(),
		).map(e => e.mapped);

		const minLevel: Effort = supportedEfforts[0] as Effort;
		const maxLevel: Effort = supportedEfforts[supportedEfforts.length - 1] as Effort;

		// Resolve the default effort. Persistent is opt-in, so inferred defaults
		// only choose standard reasoning depths.
		let resolvedDefaultEffort: Effort | undefined;
		if (defaultEffort) {
			const defaultEntry = mappedEfforts.find(e => e.original === defaultEffort);
			if (
				defaultEntry &&
				supportedEfforts.includes(defaultEntry.mapped) &&
				defaultEntry.mapped !== Effort.Persistent
			) {
				resolvedDefaultEffort = defaultEntry.mapped;
			}
		}
		resolvedDefaultEffort ??= resolveImplicitDefaultEffort(supportedEfforts);

		return {
			thinking: {
				mode: "effort" as const,
				minLevel,
				maxLevel,
				...(resolvedDefaultEffort !== undefined ? { defaultLevel: resolvedDefaultEffort } : {}),
				levels: supportedEfforts,
			} as ThinkingConfig,
			compat: {
				reasoningEffortMap,
			},
		};
	}

	async #discoverOpenAIModelsList(
		providerConfig: DiscoveryProviderConfig,
		discoveryApiKey?: string,
	): Promise<{
		models: Model<Api>[];
		authoritativeEmpty: boolean;
		withheldModelIds: string[];
		malformedRows: boolean;
	}> {
		const baseUrl = this.#normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl);
		const modelsUrl = new URL(baseUrl);
		const requestBaseUrl = baseUrl;
		modelsUrl.pathname = `${modelsUrl.pathname.replace(/\/+$/g, "")}/models`;

		const requestHeaders: Record<string, string> = { ...(providerConfig.headers ?? {}) };
		// Resolve with the same baseUrl context completion requests use so an
		// endpoint-scoped (or config-pinned) credential wins here exactly as it
		// does for chat completions.
		const apiKey =
			discoveryApiKey ??
			(this.#isCredentiallessProvider(providerConfig.provider)
				? kNoAuth
				: await this.authStorage.getApiKey(providerConfig.provider, undefined, {
						baseUrl,
						owner: this.#authStorageConfigOwner,
					}));
		if (
			apiKey &&
			apiKey !== DEFAULT_LOCAL_TOKEN &&
			!isVllmNoAuthToken(providerConfig.provider, apiKey) &&
			apiKey !== kNoAuth &&
			headerValue(requestHeaders, "Authorization") === undefined
		) {
			requestHeaders.Authorization = `Bearer ${apiKey}`;
		}

		const loopbackDiscovery = resolveLoopbackOpenAIBaseUrl(baseUrl, "") === baseUrl;
		const hardenedLocalDiscovery =
			(providerConfig.discovery.type === "rapid-mlx" ||
				providerConfig.discovery.type === "vllm" ||
				providerConfig.discovery.type === "sglang") &&
			loopbackDiscovery;
		const signal = AbortSignal.timeout(hardenedLocalDiscovery ? 500 : MODELS_LIST_REQUEST_TIMEOUT_MS);
		// Loopback catalog requests take the direct socket (see `fetchDiscovery`);
		// other hosts keep the proxy-aware fetch. Local runtime probes hard-reject
		// all redirects, while OpenAI models-list probes follow same-origin hops
		// only so credentials and custom headers never cross origins or downgrade scheme.
		const strictNoRedirectDiscovery =
			providerConfig.discovery.type === "rapid-mlx" ||
			providerConfig.discovery.type === "vllm" ||
			providerConfig.discovery.type === "sglang";
		const response = strictNoRedirectDiscovery
			? await fetchDiscovery(modelsUrl, {
					headers: requestHeaders,
					redirect: "error",
					signal,
				})
			: await fetchOpenAIModelsDiscovery(modelsUrl, {
					headers: requestHeaders,
					signal,
				});
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				// Redacted by construction: name the provider, endpoint, and the
				// config surface to fix — never the resolved key.
				throw new Error(
					`HTTP ${response.status} from ${redactDiscoveryUrl(modelsUrl)}: provider "${providerConfig.provider}" credential was rejected for OpenAI models-list discovery; check providers.${providerConfig.provider}.apiKey/apiKeyEnv.`,
				);
			}
			throw new Error(`HTTP ${response.status} from ${redactDiscoveryUrl(modelsUrl)}`);
		}
		// Shared 1MB bounded reader (same as the setup probe): a timeout
		// bounds wall clock, not bytes buffered.
		let payload: unknown;
		try {
			payload = await readBoundedModelsJson(response);
		} catch {
			throw new Error(`Malformed OpenAI models-list response from ${redactDiscoveryUrl(modelsUrl)}`);
		}
		if (!isRecord(payload) || !Array.isArray(payload.data)) {
			throw new Error(`Malformed OpenAI models-list response from ${redactDiscoveryUrl(modelsUrl)}`);
		}
		const models = payload.data;
		const discovered: Model<Api>[] = [];
		const impactRelay = usesImpactRelayCatalog(providerConfig);
		const kunavo = providerConfig.discovery.catalogFormat === "kunavo";
		const aigrow = providerConfig.discovery.catalogFormat === "aigrow";
		const aiapi = providerConfig.discovery.catalogFormat === "aiapi-network";
		let recognizedKunavoRows = 0;
		let recognizedAiapiRows = 0;
		let safeCatalogRows = 0;
		let capabilityFilteredRows = 0;
		// Safe row IDs an authoritative catalog explicitly excluded by advertised
		// endpoint capability. The registry retires these previously discovered
		// rows even when the refresh still publishes other chat models.
		const withheldModelIds: string[] = [];
		let recognizedAigrowExcludedRows = 0;
		let validCatalogRows = 0;
		let pricingRejectedRows = 0;
		// An AI API response with any malformed row cannot prove that an absent
		// prior model was retired, so the registry retains prior dynamic models
		// when publishing this partial catalog.
		let malformedRows = false;
		for (const item of models) {
			// Shared catalog admission: the setup probe applies the same
			// check, so IDs that appear only between requests cannot enter
			// the live catalog or cache unsanitized.
			if (!isRecord(item) || !isSafeCatalogModelId(item.id)) {
				if (aiapi) malformedRows = true;
				continue;
			}
			safeCatalogRows++;
			const id = item.id.trim();
			const metadata = kunavo && isRecord(item.kunavo) ? item.kunavo : undefined;
			if (kunavo) {
				const endpoint = metadata?.endpoint;
				if (
					typeof endpoint !== "string" ||
					!["chat", "image", "image_edit", "video", "tts", "stt", "embedding", "audio_music"].includes(endpoint)
				) {
					continue;
				}
				recognizedKunavoRows++;
				if (endpoint !== "chat") continue;
			}
			const advertisedCapabilities = kunavo ? metadata?.capabilities : aiapi ? item.features : undefined;
			const capabilities =
				Array.isArray(advertisedCapabilities) && advertisedCapabilities.every(value => typeof value === "string")
					? advertisedCapabilities
					: undefined;
			if (aiapi) {
				if (typeof item.type !== "string" || !AIAPI_CATALOG_TYPES.has(item.type)) {
					malformedRows = true;
					continue;
				}
				if (item.features !== undefined && capabilities === undefined) malformedRows = true;
				recognizedAiapiRows++;
				// Agent turns send tools, so admit only text rows that explicitly advertise `tools`.
				if (item.type !== "text" || capabilities?.includes("tools") !== true) {
					withheldModelIds.push(id);
					continue;
				}
			}
			// A row advertising only `openai-response`/`openai-responses` is selectable
			// only when discovery routes it to a Responses API. A completions-routed
			// provider would post it to `/chat/completions`, contradicting the catalog.
			const api = this.#resolveDiscoveredModelApi(providerConfig, id, item);
			if (
				!admitsDiscoveredEndpointTypes(item, { responsesRoutable: isOpenAIResponsesApi(api) }) ||
				!admitsDiscoveredCatalogModalities(providerConfig.discovery, item)
			) {
				capabilityFilteredRows++;
				// AIGROW rows withheld by advertised capability are still recognized
				// catalog rows: an endpoint-only catalog must stay authoritative so a
				// previously discovered chat row is retired instead of served from cache.
				if (aigrow) recognizedAigrowExcludedRows++;
				withheldModelIds.push(id);
				continue;
			}
			// vLLM and SGLang answer the same OpenAI `/v1/models` shape on the same
			// loopback ports Rapid-MLX uses, so an unidentified response must not be
			// republished as Rapid-MLX models. The implicit probe therefore requires
			// a Rapid-MLX-native field; a `discovery.type: rapid-mlx` entry in
			// models.json is an explicit selection and is trusted as written.
			if (
				providerConfig.discovery.type === "rapid-mlx" &&
				rapidMlxAdmissionPolicy(providerConfig) === "identity-required" &&
				!isRapidMlxCatalogRecord(item)
			) {
				continue;
			}
			const referenceModel = resolveCustomModelReference(id);
			// AIGROW advertises no modality fields and uses Chat Completions only, so
			// reference metadata is the only signal that a row is image-only. Such
			// rows cannot be selected as chat models or generated through the
			// hosted image path.
			if (aigrow && referenceModel?.output !== undefined && !referenceModel.output.includes("text")) {
				recognizedAigrowExcludedRows++;
				continue;
			}
			validCatalogRows++;
			// Names render directly in the model selector: apply the same
			// text-safety admission, falling back to the reference name or
			// the safe ID.
			const rawName = typeof item.name === "string" ? item.name.trim() : "";
			const name = rawName && isSafeCatalogModelId(rawName) ? rawName : (referenceModel?.name ?? id);
			const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
			const catalog = isRecord(item.catalog) ? item.catalog : undefined;
			const discoveredMaxTokens = firstPositiveDiscoveryNumber(
				item.max_completion_tokens,
				item.max_tokens,
				item.max_output_tokens,
				metadata?.max_output_tokens,
				topProvider?.max_completion_tokens,
				topProvider?.max_output_tokens,
				topProvider?.max_tokens,
				catalog?.max_output_tokens,
				catalog?.max_completion_tokens,
			);
			// Try to extract reasoning effort from endpoint-advertised metadata
			const endpointReasoningConfig = this.#extractEndpointReasoningEffort(
				item,
				(providerConfig.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort,
				{
					impactRelay,
					supportsPersistent: modelSupportsPersistentReasoning({
						id,
						provider: providerConfig.provider,
						api,
						baseUrl: providerConfig.baseUrl,
						compat: providerConfig.compat,
					}),
				},
			);
			const hasEndpointReasoning = endpointReasoningConfig?.thinking !== undefined;
			const capabilityInput: Model<Api>["input"] | undefined = capabilities
				? capabilities.includes("vision")
					? ["text", "image"]
					: ["text"]
				: undefined;
			// https://kunavo.com/docs/chat forwards reasoning_effort only for GPT.
			// Claude can also advertise thinking, but has no effort control here.
			const kunavoGptEffort =
				kunavo && api === "openai-completions" && /^gpt-\d/.test(id) && capabilities?.includes("thinking");
			// The AI API catalog flags reasoning without naming effort levels, so offer them only for GPT
			// models on Responses, where the levels come from GJC's own model metadata.
			const aiapiEffort = aiapi && api === "openai-responses" && capabilities?.includes("reasoning");
			const impactRelayReasoning = impactRelay && impactRelayAdvertisesReasoning(item);
			const advertisesReasoning = hasEndpointReasoning || impactRelayReasoning;
			const advertisedReasoning = advertisedDiscoveryReasoning(item);
			const aiapiPricingInfo = aiapi ? aiapiPricing(item) : undefined;
			const cost = impactRelay
				? impactRelayCost(item)
				: aiapi
					? aiapiPricingInfo?.cost
					: (advertisedDiscoveryCost(item) ?? referenceModel?.cost);
			// Model costs are mandatory. Don't publish an unknown relay rate as free or use upstream prices.
			if ((impactRelay || aiapi) && !cost) {
				if (aiapi) malformedRows = true;
				pricingRejectedRows++;
				continue;
			}
			const modelBase: Parameters<typeof enrichModelThinking>[0] = {
				id,
				name,
				api,
				provider: providerConfig.provider,
				baseUrl: requestBaseUrl,
				reasoning:
					providerConfig.provider === "omlx"
						? true
						: advertisesReasoning
							? true
							: (advertisedReasoning ??
								capabilities?.includes(aiapi ? "reasoning" : "thinking") ??
								referenceModel?.reasoning ??
								false),
				thinking: hasEndpointReasoning
					? (endpointReasoningConfig!.thinking as ThinkingConfig)
					: referenceModel?.thinking,
				input: capabilityInput ??
					advertisedDiscoveryInput(item) ??
					(impactRelay ? impactRelayInput(item) : undefined) ??
					referenceModel?.input ?? ["text"],
				output: referenceModel?.output,
				cost: cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				...(aiapiPricingInfo && aiapiPricingInfo.tiers.length > 0
					? {
							longContextPricing: aiapiPricingInfo.tiers[0],
							longContextPricingTiers: aiapiPricingInfo.tiers,
						}
					: {}),
				contextWindow:
					firstPositiveDiscoveryNumber(
						item.max_model_len,
						item.context_length,
						item.context_window,
						item.max_context_length,
						topProvider?.context_length,
						catalog?.context_length,
						referenceModel?.contextWindow,
						UNK_CONTEXT_WINDOW,
					) ?? UNK_CONTEXT_WINDOW,
				maxTokens: discoveredMaxTokens ?? referenceModel?.maxTokens ?? UNK_MAX_TOKENS,
				maxTokensSource: discoveredMaxTokens === undefined ? referenceModel?.maxTokensSource : "discovered",
				headers: providerConfig.headers,
				compat: mergeCompat(
					mergeProviderCompat(
						{
							supportsStore: false,
							// Kunavo follows the published OpenAI Chat Completions contract and
							// preserves developer-role history; other discovered relays keep the
							// conservative downgrade unless their compat opts in.
							...(kunavo ? {} : { supportsDeveloperRole: false }),
							// An endpoint-advertised effort map is itself the capability signal; do not
							// synthesize a false opt-out that would suppress it during finalization.
							...(providerConfig.provider === "omlx" || kunavoGptEffort || aiapiEffort
								? { supportsReasoningEffort: true }
								: hasEndpointReasoning
									? {}
									: { supportsReasoningEffort: false }),
							...(providerConfig.provider === "omlx"
								? {
										thinkingFormat: "qwen-chat-template" as const,
										reasoningContentField: "reasoning_content" as const,
									}
								: {}),
						},
						mergeProviderCompat(providerConfig.compat, referenceModel?.compat),
					),
					// Include the endpoint-advertised reasoning effort map. Reasoning capability
					// alone does not enable effort controls without an advertised contract.
					hasEndpointReasoning ? endpointReasoningConfig!.compat : undefined,
				),
				...(providerConfig.provider === "omlx"
					? {
							reasoning: true,
							thinking: {
								mode: "effort" as const,
								minLevel: Effort.Low,
								maxLevel: Effort.High,
								defaultLevel: Effort.Medium,
							},
						}
					: {}),
			};
			// Skip enrichModelThinking for models with explicit endpoint reasoning to preserve
			// endpoint-advertised effort levels. enrichModelThinking would infer wider ranges
			// based on the provider/API defaults rather than the endpoint's advertised values.
			const finalModel = hasEndpointReasoning ? modelBase : enrichModelThinking(modelBase);
			discovered.push(finalModel);
		}
		const allRowsExcludedByPolicy =
			models.length > 0 &&
			safeCatalogRows === models.length &&
			capabilityFilteredRows + (impactRelay ? pricingRejectedRows : 0) === safeCatalogRows;
		const discoveredModels = this.#applyProviderModelOverrides(providerConfig.provider, discovered);
		const admittedIds = new Set(discoveredModels.map(model => model.id));
		return {
			models: discoveredModels,
			// A duplicate row admitted by the same response takes precedence over a
			// capability-filtered row with the same ID.
			withheldModelIds: withheldModelIds.filter(id => !admittedIds.has(id)),
			malformedRows,
			// Count safe, recognized Kunavo rows before modality filters and safe,
			// recognized AIGROW rows (image-only or withheld by advertised endpoint
			// capability) before chat filtering. A fully filtered list retires old
			// chats, but media or malformed rows cannot mask a malformed/unknown
			// catalog as authoritative.
			authoritativeEmpty:
				discovered.length === 0 &&
				(kunavo
					? recognizedKunavoRows === models.length
					: aiapi
						? recognizedAiapiRows === models.length && pricingRejectedRows === 0
						: aigrow
							? recognizedAigrowExcludedRows === models.length
							: allRowsExcludedByPolicy ||
								(impactRelay && validCatalogRows > 0 && pricingRejectedRows === validCatalogRows)),
		};
	}

	#normalizeLlamaCppBaseUrl(baseUrl?: string): string {
		const defaultBaseUrl = "http://127.0.0.1:8080";
		const raw = baseUrl || defaultBaseUrl;
		try {
			const parsed = new URL(raw);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
		} catch {
			return raw;
		}
	}
	#toLlamaCppNativeBaseUrl(baseUrl: string): string {
		try {
			const parsed = new URL(baseUrl);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath.slice(0, -3) || "/" : trimmedPath || "/";
			const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
			return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
		} catch {
			return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
		}
	}
	#normalizeDiscoveryEvidenceEndpoint(endpoint: string): string {
		try {
			const parsed = new URL(endpoint);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			return `${parsed.protocol}//${parsed.host}${trimmedPath}${parsed.search}`;
		} catch {
			return endpoint.replace(/\/+$/g, "");
		}
	}
	#urlContainsUserinfo(endpoint: string): boolean {
		try {
			const parsed = new URL(endpoint);
			return Boolean(parsed.username || parsed.password);
		} catch {
			return false;
		}
	}
	#isCredentiallessProvider(provider: string): boolean {
		let fallbackMatchesCurrentEvidence = false;
		const fallbackEvidenceGeneration = this.#credentiallessAuthFallbackProviders.get(provider);
		if (fallbackEvidenceGeneration !== undefined) {
			try {
				fallbackMatchesCurrentEvidence =
					fallbackEvidenceGeneration ===
					this.authStorage.getProviderEvidenceGeneration(
						provider,
						this.#providerEvidenceApiKeys.get(provider),
						this.#authStorageConfigOwner,
					);
			} catch {
				// AuthStorage may be unavailable while a registry is being torn down.
			}
		}
		return (
			this.#keylessProviders.has(provider) &&
			(!this.#optionalAuthProviders.has(provider) ||
				(!this.authStorage.hasAuth(provider, undefined, { owner: this.#authStorageConfigOwner }) &&
					!this.authStorage.has(provider)) ||
				fallbackMatchesCurrentEvidence)
		);
	}
	#getProviderEvidenceGeneration(provider: string, resolvedApiKey?: string): string {
		if (this.#isCredentiallessProvider(provider)) {
			return `credentialless:${provider}`;
		}
		return this.authStorage.getProviderEvidenceGeneration(
			provider,
			resolvedApiKey ?? this.#providerEvidenceApiKeys.get(provider),
			this.#authStorageConfigOwner,
		);
	}
	#normalizeOpenAIModelsListBaseUrl(baseUrl?: string): string {
		const defaultBaseUrl = "http://127.0.0.1:1234/v1";
		const raw = baseUrl || defaultBaseUrl;
		try {
			const parsed = new URL(raw);
			const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
			parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
			parsed.hash = "";
			return parsed.toString().replace(/\/$/, "");
		} catch {
			return raw;
		}
	}
	#normalizeOllamaBaseUrl(baseUrl?: string): string {
		const raw = baseUrl || "http://127.0.0.1:11434";
		try {
			const parsed = new URL(raw);
			return `${parsed.protocol}//${parsed.host}`;
		} catch {
			return "http://127.0.0.1:11434";
		}
	}

	#applyProviderModelOverrides(provider: string, models: Model<Api>[]): Model<Api>[] {
		const overrides = this.#modelOverrides.get(provider.toLowerCase());
		if (!overrides || overrides.size === 0) return models;
		return models.map(model => {
			const override = overrides.get(model.id.toLowerCase());
			if (!override) return model;
			return applyModelOverride(model, override);
		});
	}

	#resolveProviderOverride(
		provider: string,
		overrides: ReadonlyMap<string, ProviderOverride> = this.#providerOverrides,
	): ProviderOverride | undefined {
		const explicitOverride = overrides.get(provider);
		if (explicitOverride?.baseUrl) {
			return explicitOverride;
		}
		const envBaseUrl = resolveProviderBaseUrlFromEnv(provider);
		if (!envBaseUrl) {
			return explicitOverride;
		}
		return {
			...explicitOverride,
			baseUrl: envBaseUrl,
		};
	}

	#kiroCredentialType(
		sessionId?: string,
		credentialSelector?: AuthCredentialSelector,
		credentialTypeOverride?: "api_key" | "oauth",
	): "api_key" | "oauth" | undefined {
		return (
			credentialTypeOverride ??
			this.authStorage.getEffectiveCredentialType("kiro", sessionId, {
				owner: this.#authStorageConfigOwner,
				credentialSelector,
			})
		);
	}

	#kiroEffectiveCredentialBaseUrl(
		sessionId?: string,
		credentialSelector?: AuthCredentialSelector,
		credentialTypeOverride?: "api_key" | "oauth",
	): string | undefined {
		const credentialType = this.#kiroCredentialType(sessionId, credentialSelector, credentialTypeOverride);
		if (credentialType === "oauth") return kiroOAuthBaseUrl(kiroOAuthRegion());
		if (credentialType === "api_key") return kiroApiBaseUrl(kiroApiRegion());
		return undefined;
	}

	/**
	 * Kiro OAuth transport always speaks to the effective OAuth region's CodeWhisperer host, while
	 * API-key region overrides remain independent. Align official model destinations with OAuth mode
	 * so an imported social credential is not rejected by a bundled or API-region static model.
	 */
	#credentialBaseUrlForProvider(
		provider: string,
		baseUrl: string | undefined,
		sessionId?: string,
		credentialSelector?: AuthCredentialSelector,
	): string | undefined {
		if (resolveOAuthStorageProvider(provider) !== "kiro" || !isKiroOriginBaseUrl(baseUrl)) return baseUrl;
		return this.authStorage.getEffectiveCredentialType(provider, sessionId, {
			owner: this.#authStorageConfigOwner,
			credentialSelector,
		}) === "oauth"
			? kiroOAuthBaseUrl(kiroOAuthRegion())
			: baseUrl;
	}

	#getProviderBaseUrlForDiscovery(
		provider: string,
		sessionId?: string,
		credentialSelector?: AuthCredentialSelector,
		credentialType?: "api_key" | "oauth",
	): string | undefined {
		const explicitBaseUrl =
			this.#runtimeProviderOverrides.get(provider)?.baseUrl ??
			this.#providerOverrides.get(provider)?.baseUrl ??
			resolveProviderBaseUrlFromEnv(provider) ??
			// Never infer the next account's discovery base from an enterprise model.
			(provider === "github-copilot" ? getGitHubCopilotBaseUrl() : undefined);
		if (explicitBaseUrl !== undefined) return explicitBaseUrl;
		if (provider === "kiro") {
			const kiroBaseUrl = this.#kiroEffectiveCredentialBaseUrl(sessionId, credentialSelector, credentialType);
			if (kiroBaseUrl !== undefined) return kiroBaseUrl;
		}
		return (
			(provider === "commandcode-goat"
				? providerPresets.find(preset => preset.id === provider)?.baseUrl
				: undefined) ??
			(provider === "lm-studio" ||
			provider === "ollama" ||
			provider === "llama.cpp" ||
			provider === "omlx" ||
			provider === "rapid-mlx"
				? this.#discoveryManager.providers.find(config => config.provider === provider)?.baseUrl
				: undefined) ??
			this.getProviderBaseUrl(provider) ??
			localInferenceDefaultBaseUrl(provider)
		);
	}

	#mergeProviderOverride(baseOverride: ProviderOverride | undefined, override: ProviderOverride): ProviderOverride {
		return {
			api: override.api ?? baseOverride?.api,
			baseUrl: override.baseUrl ?? baseOverride?.baseUrl,
			apiKey: override.apiKey ?? baseOverride?.apiKey,
			authHeader: override.authHeader ?? baseOverride?.authHeader,
			headers: mergeCaseInsensitiveHeaders(baseOverride?.headers, override.headers),
			compat: override.compat ? mergeCompat(baseOverride?.compat, override.compat) : baseOverride?.compat,
			transport: override.transport ?? baseOverride?.transport,
			requestTransform: mergeRequestTransform(baseOverride?.requestTransform, override.requestTransform),
			cacheRetention: override.cacheRetention ?? baseOverride?.cacheRetention,
			streamIdleTimeoutMs: override.streamIdleTimeoutMs ?? baseOverride?.streamIdleTimeoutMs,
			isOAuth: override.isOAuth ?? baseOverride?.isOAuth,
		};
	}
	#applyProviderTransportOverride<T extends Model<Api>>(
		entry: T,
		override: Pick<
			ProviderOverride,
			| "baseUrl"
			| "headers"
			| "authHeader"
			| "apiKey"
			| "compat"
			| "transport"
			| "requestTransform"
			| "cacheRetention"
			| "streamIdleTimeoutMs"
		>,
	): T {
		const overrideHeaders = (
			override.headers ? { ...entry.headers, ...override.headers } : { ...entry.headers }
		) as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string };
		const explicitAuthKey = override.headers
			? Object.keys(override.headers).find(key => key.toLowerCase() === "authorization")
			: undefined;
		if (explicitAuthKey !== undefined) {
			const explicitAuthValue = override.headers![explicitAuthKey]!;
			deleteHeaderCaseInsensitive(overrideHeaders, "Authorization");
			overrideHeaders[explicitAuthKey] = explicitAuthValue;
			delete (overrideHeaders as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[
				GENERATED_AUTH_HEADER
			];
		}
		const existingMarker = (overrideHeaders as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[
			GENERATED_AUTH_HEADER
		];
		const managesAuth = override.authHeader !== undefined || override.apiKey !== undefined;
		const canInject =
			managesAuth &&
			override.authHeader === true &&
			Boolean(override.apiKey) &&
			(headerValue(overrideHeaders, "Authorization") === undefined ||
				ownsOnlyGeneratedAuthorization(overrideHeaders, existingMarker));
		if (canInject) {
			deleteHeaderCaseInsensitive(overrideHeaders, "Authorization");
			delete overrideHeaders[GENERATED_AUTH_HEADER];
		} else if (managesAuth && existingMarker !== undefined) {
			deleteAuthorizationValue(overrideHeaders, existingMarker);
			delete overrideHeaders[GENERATED_AUTH_HEADER];
		}
		const headers = mergeAuthHeader(overrideHeaders, canInject, canInject ? override.apiKey : undefined);
		const streamIdleTimeoutMs =
			entry.streamIdleTimeoutMs ?? (isRequestTransformApi(entry.api) ? override.streamIdleTimeoutMs : undefined);
		const result = {
			...entry,
			compat: mergeProviderCompat(entry.compat, override.compat),
			baseUrl: override.baseUrl ?? entry.baseUrl,
			headers,
			// Preserve the model's existing transport when the override omits one;
			// providers without a `transport` field keep the default per-API dispatch.
			...(override.transport !== undefined ? { transport: override.transport } : {}),
			requestTransform: mergeRequestTransform(
				(entry as { requestTransform?: ModelRequestTransform }).requestTransform,
				override.requestTransform,
			),
			cacheRetention: entry.cacheRetention ?? override.cacheRetention,
			...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
		};
		if (!canInject && explicitAuthKey !== undefined) {
			delete (result.headers as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[
				GENERATED_AUTH_HEADER
			];
		}
		const generatedHeader = (
			result.headers as (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined
		)?.[GENERATED_AUTH_HEADER];
		if (generatedHeader !== undefined && result.headers?.Authorization === generatedHeader) {
			this.#generatedAuthHeaders.set(result, { authorization: result.headers.Authorization });
		} else if (explicitAuthKey === undefined) {
			const generated = this.#generatedAuthHeaders.get(entry);
			if (generated) this.#generatedAuthHeaders.set(result, generated);
		}
		return result;
	}
	#applyRuntimeProviderOverride(
		model: Model<Api>,
		override: ProviderOverride,
		declaredThinking?: DeclaredThinkingIndex,
	): Model<Api> {
		const withTransportOverride = this.#applyProviderTransportOverride(
			this.#restoreDeclaredThinking(model, declaredThinking),
			override,
		);
		const sanitizedBaseUrl = this.#stripUrlUserinfo(withTransportOverride.baseUrl);
		const sanitizedTransport: Model<Api> =
			sanitizedBaseUrl === withTransportOverride.baseUrl
				? withTransportOverride
				: { ...withTransportOverride, ...(sanitizedBaseUrl === undefined ? {} : { baseUrl: sanitizedBaseUrl }) };
		const modelCompat = this.#modelOverrides.get(model.provider.toLowerCase())?.get(model.id.toLowerCase())?.compat;
		const result = enrichModelThinking(
			modelCompat
				? { ...sanitizedTransport, compat: mergeCompat(sanitizedTransport.compat, modelCompat) }
				: sanitizedTransport,
		);
		const generated = this.#generatedAuthHeaders.get(sanitizedTransport);
		if (generated) this.#generatedAuthHeaders.set(result, generated);
		return result;
	}
	#applyRuntimeProviderOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeProviderOverrides.size === 0) return models;
		let declaredThinking: DeclaredThinkingIndex | undefined;
		return models.map(model => {
			const override = this.#runtimeProviderOverrides.get(model.provider);
			if (!override) return model;
			const runtimeCredentialRevoked =
				this.#runtimeProviderApiKeys.has(model.provider) &&
				!this.#runtimeProviderCredentialInstalled.has(model.provider);
			declaredThinking ??= this.#buildDeclaredThinkingIndex();
			return this.#applyRuntimeProviderOverride(
				model,
				runtimeCredentialRevoked ? { ...override, apiKey: undefined, authHeader: undefined } : override,
				declaredThinking,
			);
		});
	}
	#finalizeModels(models: Model<Api>[]): Model<Api>[] {
		const declaredThinking = this.#buildDeclaredThinkingIndex();
		const hasModelOverrides = this.#modelOverrides.size > 0;
		const hasDeclaredThinking = declaredThinking.size > 0;
		const hasCodexOverrides = this.#codexContextWindowOverrides.size > 0;
		const result = new Array<Model<Api>>(models.length);
		const uncachedIndices: number[] = [];
		const uncachedFinalized: Model<Api>[] = [];
		const uncachedShareable: boolean[] = [];

		for (let index = 0; index < models.length; index++) {
			const original = models[index]!;
			const hasGeneratedMarker = Boolean(
				(original.headers as (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined)?.[
					GENERATED_AUTH_HEADER
				],
			);
			const shareable =
				!hasGeneratedMarker &&
				!this.#generatedAuthHeaders.has(original) &&
				(!hasModelOverrides ||
					!this.#modelOverrides.get(original.provider.toLowerCase())?.has(original.id.toLowerCase())) &&
				(!hasDeclaredThinking || !declaredThinking.get(original.provider)?.has(original.id)) &&
				(!hasCodexOverrides ||
					!this.#codexContextWindowOverrides.has(codexContextOverrideKey(original.provider, original.id)));
			if (shareable) {
				const cached = sharedFinalizedModels.get(original);
				if (cached !== undefined) {
					result[index] = cached;
					continue;
				}
			}

			let restored = this.#restoreDeclaredThinking(original, declaredThinking);
			const sanitizedThinking = sanitizeThinkingConfigForModel(restored, restored.thinking);
			if (sanitizedThinking !== restored.thinking) {
				restored = { ...restored, thinking: sanitizedThinking };
			}
			// Preserve models with endpoint-provided reasoning effort maps to avoid overriding
			// with inferred defaults. enrichModelThinking would infer wider ranges based on
			// provider/API defaults rather than the endpoint's advertised values.
			const hasEndpointReasoningMap =
				isRecord(restored.compat) &&
				"reasoningEffortMap" in restored.compat &&
				restored.compat.reasoningEffortMap &&
				Object.keys(restored.compat.reasoningEffortMap as Record<string, unknown>).length > 0;
			const explicitReasoningEffortOptOut =
				isRecord(restored.compat) && restored.compat.supportsReasoningEffort === false;
			let finalizedModel: Model<Api>;
			if (!hasEndpointReasoningMap || explicitReasoningEffortOptOut) {
				finalizedModel = enrichModelThinking(restored);
			} else {
				// An endpoint-advertised effort map proves the transport accepts
				// reasoning effort control only when the model has not explicitly opted out.
				const endpointCompat = mergeCompat(restored.compat, { supportsReasoningEffort: true });
				// For models with endpoint reasoning efforts, if thinking is not set,
				// reconstruct it from the endpoint-provided reasoning effort map.
				let reconstructed: Model<Api> | undefined;
				if (restored.thinking === undefined && restored.reasoning) {
					// `hasEndpointReasoningMap` narrows at runtime only; `compat` is still the
					// provider-compat union here, and only OpenAICompat declares the map.
					const reasoningEffortMap = (
						restored.compat as { reasoningEffortMap?: Record<string, string> } | undefined
					)?.reasoningEffortMap;
					if (reasoningEffortMap) {
						const effortOrder = [
							Effort.Minimal,
							Effort.Low,
							Effort.Medium,
							Effort.High,
							Effort.XHigh,
							Effort.Max,
							Effort.Persistent,
						];
						const supportsPersistent = modelSupportsPersistentReasoning(restored);
						const supportedEfforts = Object.keys(reasoningEffortMap)
							.filter(effort => effort !== "undefined" && effort !== "null")
							.filter(effort => effort !== Effort.Persistent || supportsPersistent)
							.sort((a, b) => effortOrder.indexOf(a as Effort) - effortOrder.indexOf(b as Effort));
						if (supportedEfforts.length > 0) {
							const minLevel = supportedEfforts[0] as Effort;
							const maxLevel = supportedEfforts[supportedEfforts.length - 1] as Effort;
							// A persistent-only mapping is an explicit opt-in, not a default:
							// leaving the default unset keeps startup on the ordinary path.
							const defaultLevel = resolveImplicitDefaultEffort(supportedEfforts as Effort[]);
							reconstructed = {
								...restored,
								compat: endpointCompat,
								thinking: {
									mode: "effort" as const,
									minLevel,
									maxLevel,
									...(defaultLevel !== undefined ? { defaultLevel } : {}),
									levels: supportedEfforts as Effort[],
								},
							};
						}
					}
				}
				finalizedModel = reconstructed ?? { ...restored, compat: endpointCompat };
			}
			uncachedIndices.push(index);
			uncachedFinalized.push(finalizedModel);
			uncachedShareable.push(shareable);
		}

		if (uncachedFinalized.length > 0) {
			const capped = applyFinalCodexGpt56ContextCap(uncachedFinalized, undefined, this.#codexContextWindowOverrides);
			for (let i = 0; i < capped.length; i++) {
				const index = uncachedIndices[i]!;
				const original = models[index]!;
				let finalizedModel = capped[i]!;
				if (
					(
						finalizedModel.headers as (Record<string, string> & { [GENERATED_AUTH_HEADER]?: string }) | undefined
					)?.[GENERATED_AUTH_HEADER]
				) {
					const authorization = finalizedModel.headers?.Authorization;
					const marker = (finalizedModel.headers as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[
						GENERATED_AUTH_HEADER
					];
					if (authorization && marker === authorization)
						this.#generatedAuthHeaders.set(finalizedModel, { authorization });
					else
						delete (finalizedModel.headers as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string })[
							GENERATED_AUTH_HEADER
						];
				}
				const generated = this.#generatedAuthHeaders.get(original);
				if (generated && finalizedModel !== original) {
					this.#generatedAuthHeaders.set(finalizedModel, generated);
				}
				// Register finalized clone as trusted if the original is trusted and was cloned.
				// When finalizedModel === original, identity is unchanged and already registered if trusted.
				if (finalizedModel !== original) {
					const registeredClone = registerFinalizedModelClone(original, finalizedModel);
					if (registeredClone) {
						finalizedModel = registeredClone;
					}
				}
				result[index] = finalizedModel;
				if (uncachedShareable[i]) {
					sharedFinalizedModels.set(original, finalizedModel);
				}
			}
		}
		return result;
	}
	/**
	 * Index of overlay-declared thinking by exact provider + model id. Runtime
	 * overlays take precedence over config overlays, and within each list the
	 * first declaring overlay wins — the same order a linear `find` would use.
	 * Built per finalize pass so a catalog of N models costs O(N + overlays)
	 * instead of O(N × overlays).
	 */
	#buildDeclaredThinkingIndex(): DeclaredThinkingIndex {
		const index: DeclaredThinkingIndex = new Map();
		for (const overlays of [this.#runtimeModelOverlays, this.#customModelOverlays]) {
			for (const overlay of overlays) {
				if (overlay.thinking === undefined) continue;
				let byId = index.get(overlay.provider);
				if (!byId) {
					byId = new Map();
					index.set(overlay.provider, byId);
				}
				if (!byId.has(overlay.id)) byId.set(overlay.id, overlay.thinking);
			}
		}
		return index;
	}
	/**
	 * Batch callers pass an index from `#buildDeclaredThinkingIndex()`; single-model
	 * callers omit it and keep the short-circuiting linear lookup.
	 */
	#restoreDeclaredThinking(model: Model<Api>, declaredThinking?: DeclaredThinkingIndex): Model<Api> {
		const overrideThinking = this.#modelOverrides
			.get(model.provider.toLowerCase())
			?.get(model.id.toLowerCase())?.thinking;
		if (overrideThinking !== undefined) return { ...model, thinking: overrideThinking as ThinkingConfig };
		if (declaredThinking) {
			const thinking = declaredThinking.get(model.provider)?.get(model.id);
			return thinking === undefined ? model : { ...model, thinking };
		}
		const hasDeclaredThinking = (candidate: CustomModelOverlay) =>
			candidate.provider === model.provider && candidate.id === model.id && candidate.thinking !== undefined;
		const overlay =
			this.#runtimeModelOverlays.find(hasDeclaredThinking) ?? this.#customModelOverlays.find(hasDeclaredThinking);
		return overlay?.thinking === undefined ? model : { ...model, thinking: overlay.thinking };
	}
	/**
	 * Collects explicit user `contextWindow` overrides keyed by provider + model
	 * id (`codexContextOverrideKey`), and surfaces diagnostics when one applies
	 * to a Codex GPT-5.6 tier
	 * model. The map is computed once per config load and feeds the final
	 * context cap so an explicit override is never silently re-clamped.
	 */
	#collectCodexContextWindowOverrides(): Map<string, number> {
		const result = new Map<string, number>();
		for (const [provider, providerOverrides] of this.#modelOverrides) {
			for (const [modelId, override] of providerOverrides) {
				if (override.contextWindow === undefined) {
					continue;
				}
				const normalizedId = modelId.toLowerCase();
				const value = toPositiveNumberOrUndefined(override.contextWindow);
				if (value === undefined) {
					if (isCodexGpt56Tier({ id: normalizedId })) {
						logger.warn("codex gpt-5.6 context-window override ignored: value must be a positive finite number", {
							model: modelId,
							provider,
							override: override.contextWindow,
						});
					}
					continue;
				}
				result.set(codexContextOverrideKey(provider, modelId), value);
				if (!isCodexGpt56Tier({ id: normalizedId })) {
					continue;
				}
				logger.warn("codex gpt-5.6 context-window override active; verify it against the live product limit", {
					model: modelId,
					provider,
					override: override.contextWindow,
					enforced: CODEX_GPT_5_6_CONTEXT_CAP.enforced,
				});
			}
		}
		return result;
	}
	#applyModelOverrides(models: Model<Api>[], overrides: Map<string, Map<string, ModelOverride>>): Model<Api>[] {
		if (overrides.size === 0) return models;
		return models.map(model => {
			const providerOverrides = overrides.get(model.provider.toLowerCase());
			if (!providerOverrides) return model;
			const override = providerOverrides.get(model.id.toLowerCase());
			if (!override) return model;
			return applyModelOverride(model, override);
		});
	}
	#applyHardcodedModelPolicies(models: Model<Api>[]): Model<Api>[] {
		if (models.length === 0) return models;
		let result: Model<Api>[] | undefined;
		for (let index = 0; index < models.length; index++) {
			const model = models[index]!;
			// `github-copilot` and `jetbrains-junie` both serve GPT-5.4 through their own
			// gateway, which enforces a smaller prompt budget than the first-party 1M
			// figure (Junie's is a probed 922K). Their bundled values are measured.
			if (model.id !== "gpt-5.4" || model.provider === "github-copilot" || model.provider === "jetbrains-junie") {
				if (result) result[index] = model;
				continue;
			}
			const overrides = this.#modelOverrides.get(model.provider.toLowerCase())?.get(model.id.toLowerCase());
			const updated = !overrides
				? applyModelOverride(model, { contextWindow: 1_000_000 })
				: applyModelOverride(model, {
						contextWindow: overrides.contextWindow ?? 1_000_000,
						...overrides,
					});
			if (!result) {
				result = models.slice();
			}
			result[index] = updated;
		}
		return result ?? models;
	}

	#getCanonicalIndex(): CanonicalModelIndex {
		if (this.#canonicalIndex === undefined) {
			const source = this.#suspendedCanonicalSource;
			this.#canonicalIndex = source
				? buildCanonicalModelIndex(source.models, source.equivalence)
				: buildCanonicalModelIndex(this.#models, this.#equivalenceConfig);
		}
		return this.#canonicalIndex;
	}

	// Never resolve a fallback session's selector against another account's
	// transport or effort metadata. All fallback sessions share the same catalog.
	#canonicalQueryIndex(options?: CanonicalModelQueryOptions): CanonicalModelIndex {
		const scope = options?.credentialSessionId ?? options?.sessionId;
		if (this.#copilotAvailableIds(scope) !== null) return this.#getCanonicalIndex();
		this.#copilotFallbackIndex ??= buildCanonicalModelIndex(
			this.#getCredentialScopedCatalog(scope, null),
			this.#equivalenceConfig,
		);
		return this.#copilotFallbackIndex;
	}

	#invalidateCanonicalIndex(): void {
		if (this.#rebuildSuspended > 0) {
			this.#rebuildPending = true;
			return;
		}
		this.#canonicalIndex = undefined;
		this.#copilotFallbackIndex = undefined;
		this.#invalidateAvailableModels();
		this.#notifyCatalogChanged();
		this.#rebuildPending = false;
	}

	#invalidateAvailableModels(): void {
		this.#availableModelsCache.clear();
	}

	#notifyCatalogChanged(): void {
		for (const listener of [...this.#catalogChangeListeners]) {
			try {
				listener();
			} catch (error) {
				logger.debug("ModelRegistry catalog listener failed", { error: String(error) });
			}
		}
	}

	#suspendRebuild(): void {
		if (this.#rebuildSuspended === 0 && this.#canonicalIndex === undefined) {
			this.#suspendedCanonicalSource = {
				models: this.#models,
				equivalence: this.#equivalenceConfig,
			};
		}
		this.#rebuildSuspended += 1;
	}

	#resumeRebuild(): void {
		if (this.#rebuildSuspended > 0) {
			this.#rebuildSuspended -= 1;
		}
		if (this.#rebuildSuspended === 0) {
			this.#suspendedCanonicalSource = undefined;
			if (this.#rebuildPending) {
				this.#rebuildPending = false;
				this.#canonicalIndex = undefined;
				this.#copilotFallbackIndex = undefined;
				this.#invalidateAvailableModels();
				this.#notifyCatalogChanged();
			}
		}
	}

	#parseModels(config: ModelsConfig): CustomModelOverlay[] {
		const models: CustomModelOverlay[] = [];

		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models
			const credentialPinActive = !this.#stagedReloadCandidate && this.authStorage.hasAnyCredentialPin(providerName);
			const apiKey = credentialPinActive
				? undefined
				: providerConfig.apiKey
					? resolveApiKeyConfig(providerConfig.apiKey)
					: providerConfig.apiKeyEnv
						? resolveApiKeyEnvConfig(providerConfig.apiKeyEnv)
						: undefined;
			if (providerConfig.apiKey || providerConfig.apiKeyEnv) {
				if (apiKey) this.#customProviderApiKeys.set(providerName, apiKey);
				if (apiKey) this.#setOwnedConfigApiKey(providerName, apiKey, !providerConfig.apiKey);
			}
			for (const modelDef of modelDefs) {
				const providerCompat = providerConfig.disableStrictTools
					? mergeCompat(providerConfig.compat, { disableStrictTools: true })
					: providerConfig.compat;
				const model = buildCustomModelOverlay(
					providerName,
					providerConfig.baseUrl!,
					providerConfig.api as Api | undefined,
					providerConfig.headers,
					apiKey,
					providerConfig.authHeader,
					providerCompat,
					providerConfig.requestTransform,
					(providerConfig.auth as ProviderAuthMode | undefined) ?? undefined,
					providerConfig.cacheRetention,
					providerConfig.transport,
					modelDef as CustomModelDefinitionLike,
					providerConfig.streamIdleTimeoutMs,
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	/**
	 * Get all models (embedded + accepted registry + custom).
	 * Supplying a credential session selects only that session's Google OAuth discovery catalog.
	 * If models.yml had errors, returns embedded plus accepted registry models.
	 */
	getAll(credentialSessionId?: string): Model<Api>[] {
		return credentialSessionId === undefined ? this.#models : this.#getCredentialScopedCatalog(credentialSessionId);
	}

	/** Whether this registry ever published `model` as a catalog row, including rows a later refresh replaced. */
	isCatalogModel(model: Model<Api>): boolean {
		if (this.#publishedModels.has(model)) return true;
		const source = getResolverAliasSource(model);
		return source !== undefined && this.#publishedModels.has(source);
	}

	/**
	 * Whether `model` is a resolver-created alias clone (an OpenRouter route/date-suffix id) whose
	 * published source row this registry owns.
	 */
	isResolverAliasModel(model: Model<Api>): boolean {
		const source = getResolverAliasSource(model);
		return source !== undefined && this.#publishedModels.has(source) && !this.#publishedModels.has(model);
	}

	#catalogRowStatus(provider: string, credentialSessionId: string | undefined): "disabled" | "pinned-out" | "enabled" {
		if (getDisabledProviderIdsFromSettings(this.#settings).has(provider)) return "disabled";
		// Mirrors `isSessionCredentialPinBlocking`: a runtime or literal config key outranks the pin.
		const auth = this.authStorage;
		return auth.hasSessionCredentialUnavailable(provider, credentialSessionId) &&
			!auth.hasRuntimeApiKey(provider) &&
			!auth.hasLiteralConfigApiKey(provider, this.#authStorageConfigOwner)
			? "pinned-out"
			: "enabled";
	}

	/** A failed pin can hide a retained row from getAvailable without authorizing a different provider. */
	isModelBlockedBySessionPin(model: Model<Api>, credentialSessionId: string | undefined): boolean {
		if (this.#catalogRowStatus(model.provider, credentialSessionId) !== "pinned-out") return false;
		const rows = this.getAll(credentialSessionId);
		return this.isResolverAliasModel(model)
			? resolveProviderModelReference(model.provider, model.id, rows) !== undefined
			: rows.some(row => row.provider === model.provider && row.id === model.id);
	}

	/** Skip only the credential check, not the account's subscription filter. */
	#rowsWithoutCredential(provider: string, credentialSessionId: string | undefined): Model<Api>[] {
		if (this.#keylessProviders.has(provider)) return [];
		if (this.authStorage.hasAuth(provider, credentialSessionId, { owner: this.#authStorageConfigOwner })) return [];
		return this.#subscribedProviderRows(provider, credentialSessionId);
	}

	#subscribedProviderRows(provider: string, credentialSessionId: string | undefined): Model<Api>[] {
		const copilotIds = this.#copilotAvailableIds(credentialSessionId);
		return this.#getCredentialScopedCatalog(credentialSessionId, copilotIds).filter(
			row => row.provider === provider && this.#matchesSubscription(row, copilotIds),
		);
	}

	/** Diagnostics only: distinguish a missing authenticated inventory from a removed or excluded row. */
	getCredentialDiagnosticRow(model: Model<Api>, credentialSessionId: string | undefined): Model<Api> | undefined {
		if (
			this.#keylessProviders.has(model.provider) ||
			this.#catalogRowStatus(model.provider, credentialSessionId) !== "enabled"
		)
			return undefined;
		const rows = this.#subscribedProviderRows(model.provider, credentialSessionId);
		return this.isResolverAliasModel(model)
			? resolveProviderModelReference(model.provider, model.id, rows)
			: rows.find(row => row.id === model.id);
	}

	/**
	 * The row currently published for exactly `provider`/`id` (no alias or reference resolution) when
	 * it can serve `credentialSessionId`: listed by {@link getAvailable}, with no unavailable session
	 * credential pin blocking its provider. `allowMissingCredential` also returns a row whose provider
	 * is enabled but merely has no credential, so the caller's own sign-in error stays in charge.
	 */
	getCurrentModelRow(
		provider: string,
		id: string,
		credentialSessionId: string | undefined,
		options?: { allowMissingCredential?: boolean },
	): Model<Api> | undefined {
		if (this.#catalogRowStatus(provider, credentialSessionId) !== "enabled") return undefined;
		const exact = (model: Model<Api>) => model.provider === provider && model.id === id;
		return (
			this.getAvailable(credentialSessionId).find(exact) ??
			(options?.allowMissingCredential
				? this.#rowsWithoutCredential(provider, credentialSessionId).find(exact)
				: undefined)
		);
	}

	/**
	 * Re-resolve a resolver-created alias against the currently published catalog, preserving its
	 * requested provider/id. Undefined when the alias no longer resolves to a selectable row.
	 */
	getCurrentResolverAliasRow(
		model: Model<Api>,
		credentialSessionId: string | undefined,
		options?: { allowMissingCredential?: boolean },
	): Model<Api> | undefined {
		if (this.#catalogRowStatus(model.provider, credentialSessionId) !== "enabled") return undefined;
		const resolve = (models: readonly Model<Api>[]) =>
			resolveProviderModelReference(model.provider, model.id, models);
		return (
			resolve(this.getAvailable(credentialSessionId)) ??
			(options?.allowMissingCredential
				? resolve(this.#rowsWithoutCredential(model.provider, credentialSessionId))
				: undefined)
		);
	}

	/** Provider ids declared in models.yml, including override-only providers. */
	getConfiguredProviderIds(): readonly string[] {
		return [...this.#configuredProviderIds];
	}

	/** Display name declared for a provider in models.yml, when present. */
	getProviderDisplayName(provider: string): string | undefined {
		const configured = this.#acceptedConfigValue?.providers?.[provider]?.displayName;
		if (!configured) return undefined;
		const label = configured.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
		return label || undefined;
	}

	/** Configured API-key sources in models.yml precedence order, excluding absent environment values. */
	getProviderConfigApiKeySources(
		provider: string,
	): Array<{ kind: "environment"; name: string; provider: string } | { kind: "models-yml"; provider: string }> {
		const normalizedProvider = resolveOAuthStorageProvider(provider);
		const configuredProviders = this.#acceptedConfigValue?.providers;
		const configuredAliases = Object.entries(configuredProviders ?? {}).filter(
			([configuredProvider]) => resolveOAuthStorageProvider(configuredProvider) === normalizedProvider,
		);
		const sources: Array<
			{ kind: "environment"; name: string; provider: string } | { kind: "models-yml"; provider: string }
		> = [];
		const addSource = (
			configuredProvider: string,
			apiKey: string | undefined,
			apiKeyEnv: string | undefined,
		): void => {
			if (apiKey) {
				if (Bun.env[apiKey]) sources.push({ kind: "environment", name: apiKey, provider: configuredProvider });
				else sources.push({ kind: "models-yml", provider: configuredProvider });
				return;
			}
			if (apiKeyEnv && $rotatingCredentialEnv(apiKeyEnv)) {
				sources.push({ kind: "environment", name: apiKeyEnv, provider: configuredProvider });
			}
		};
		for (const [configuredProvider, configured] of configuredAliases) {
			addSource(configuredProvider, configured.apiKey, configured.apiKeyEnv);
			addSource(configuredProvider, configured.openaiCompat?.apiKey, configured.openaiCompat?.apiKeyEnv);
		}
		return sources.filter(
			(source, index) =>
				source.kind === "models-yml" ||
				sources.findIndex(
					candidate =>
						candidate.kind === "environment" &&
						candidate.name === source.name &&
						candidate.provider === source.provider,
				) === index,
		);
	}

	/** Environment variable name for a provider API key supplied by runtime setup. */
	getProviderRuntimeApiKeyEnvName(provider: string): string | undefined {
		const normalizedProvider = resolveOAuthStorageProvider(provider);
		return (
			this.#runtimeProviderApiKeyEnvNames.get(provider) ??
			[...this.#runtimeProviderApiKeyEnvNames].find(
				([registeredProvider]) => resolveOAuthStorageProvider(registeredProvider) === normalizedProvider,
			)?.[1]
		);
	}

	/** Whether a runtime extension's provider API key is currently installed in AuthStorage. */
	hasRuntimeProviderApiKey(provider: string): boolean {
		const normalizedProvider = resolveOAuthStorageProvider(provider);
		return [...this.#runtimeProviderCredentialInstalled].some(
			registeredProvider => resolveOAuthStorageProvider(registeredProvider) === normalizedProvider,
		);
	}

	/**
	 * Whether this registry can serve a provider id from any active source.
	 *
	 * Built-in providers are backed by the bundled AI catalog, configured
	 * providers come from models.yml, and extension registrations are retained
	 * in the runtime provider stores below. Runtime model/override state is
	 * included for direct registrations that do not have an extension source id.
	 */
	isKnownProvider(provider: string): boolean {
		return (
			isKnownProvider(provider) ||
			this.#configuredProviderIds.has(provider) ||
			this.isRuntimeRegisteredProvider(provider)
		);
	}

	/** Whether an extension or direct runtime registration currently owns this provider id. */
	isRuntimeRegisteredProvider(provider: string): boolean {
		return (
			this.#runtimeProviderSourceByName.has(provider) ||
			this.#runtimeModelOverlays.some(model => model.provider === provider) ||
			this.#runtimeProviderApiKeys.has(provider) ||
			this.#runtimeProviderOverrides.has(provider)
		);
	}

	/** undefined: no subscription filter; null: use static objects, not another account's metadata. */
	#copilotAvailableIds(credentialSessionId?: string): ReadonlySet<string> | null | undefined {
		const provider = "github-copilot";
		const evidence = this.#descriptorDiscoveryEvidence.get(provider);
		if (!evidence?.subscriptionIds || this.#discoveryManager.providerIds().has(provider)) return undefined;
		const owner = this.#authStorageConfigOwner;
		const baseUrl = this.#getProviderBaseUrlForDiscovery(provider);
		const account = this.authStorage.getCopilotDiscoveryAccount(credentialSessionId, { owner, baseUrl });
		const key = this.#providerEvidenceApiKeys.get(provider);
		if (
			!evidence.subscriptionIds.size ||
			!key ||
			!account ||
			account.rowId !== evidence.credentialRowId ||
			getGitHubCopilotBaseUrl(account.enterpriseUrl) !==
				getGitHubCopilotBaseUrl(parseGitHubCopilotApiKey(key).enterpriseUrl) ||
			evidence.authGeneration !== this.#getProviderEvidenceGeneration(provider, key) ||
			evidence.endpoint !== this.#normalizeDiscoveryEvidenceEndpoint(baseUrl ?? "")
		) {
			return null;
		}
		return evidence.subscriptionIds;
	}

	#matchesSubscription(model: Model<Api>, copilotIds: ReadonlySet<string> | null | undefined): boolean {
		return !(
			model.provider === "github-copilot" &&
			copilotIds !== undefined &&
			!(copilotIds?.has(model.id) ?? this.#providerActivity.get(model.provider)?.staticModelIds.has(model.id)) &&
			!this.#registryModelKeys.has(`${model.provider}\u0000${model.id}`) &&
			!this.#customModelOverlays.some(row => row.provider === model.provider && row.id === model.id) &&
			!this.#runtimeModelOverlays.some(row => row.provider === model.provider && row.id === model.id)
		);
	}

	#isModelAvailable(
		model: Model<Api>,
		disabledProviders?: ReadonlySet<string>,
		credentialSessionId?: string,
		passiveEnvironment = false,
		copilotIds?: ReadonlySet<string> | null,
		providerAuthCache?: Map<string, boolean>,
	): boolean {
		const disabled = disabledProviders ?? getDisabledProviderIdsFromSettings(this.#settings);
		if (disabled.has(model.provider)) return false;
		if (this.#keylessProviders.has(model.provider)) return true;
		if (!this.#matchesSubscription(model, copilotIds)) return false;
		if (providerAuthCache) {
			const cachedAuth = providerAuthCache.get(model.provider);
			if (cachedAuth !== undefined) return cachedAuth;
		}
		const configOverridePresent = passiveEnvironment
			? this.#passiveConfigOverridePresence(model.provider)
			: undefined;
		const hasAuth = this.authStorage.hasAuth(model.provider, credentialSessionId, {
			owner: this.#authStorageConfigOwner,
			...(configOverridePresent !== undefined ? { configOverridePresent } : {}),
		});
		providerAuthCache?.set(model.provider, hasAuth);
		return hasAuth;
	}
	/** Per-query precomputed variant filter inputs; plan fields are authoritative when provided. */
	#buildCanonicalVariantFilterPlan(options: CanonicalModelQueryOptions | undefined): {
		candidateKeys: Set<string> | undefined;
		disabledProviders: ReadonlySet<string> | undefined;
		copilotIds: ReadonlySet<string> | null | undefined;
	} {
		const availableOnly = options?.availableOnly === true;
		const scope = options?.credentialSessionId ?? options?.sessionId;
		return {
			candidateKeys: options?.candidates
				? new Set(options.candidates.map(candidate => formatCanonicalVariantSelector(candidate)))
				: undefined,
			disabledProviders: availableOnly ? getDisabledProviderIdsFromSettings(this.#settings) : undefined,
			copilotIds: availableOnly ? this.#copilotAvailableIds(scope) : undefined,
		};
	}

	#filterCanonicalVariants(
		record: CanonicalModelRecord,
		options: CanonicalModelQueryOptions | undefined,
		plan?: {
			candidateKeys: Set<string> | undefined;
			disabledProviders: ReadonlySet<string> | undefined;
			copilotIds: ReadonlySet<string> | null | undefined;
		},
	): CanonicalModelVariant[] {
		const availableOnly = options?.availableOnly === true;
		const scope = options?.credentialSessionId ?? options?.sessionId;
		const candidateKeys =
			plan !== undefined
				? plan.candidateKeys
				: options?.candidates
					? new Set(options.candidates.map(candidate => formatCanonicalVariantSelector(candidate)))
					: undefined;
		const disabledProviders =
			plan !== undefined
				? plan.disabledProviders
				: availableOnly
					? getDisabledProviderIdsFromSettings(this.#settings)
					: undefined;
		const copilotIds =
			plan !== undefined ? plan.copilotIds : availableOnly ? this.#copilotAvailableIds(scope) : undefined;
		return record.variants.filter(variant => {
			if (candidateKeys && !candidateKeys.has(variant.selector)) return false;
			if (availableOnly && !this.#isModelAvailable(variant.model, disabledProviders, scope, false, copilotIds))
				return false;
			return true;
		});
	}

	/**
	 * Effective credential provenance for a provider, derived from existing
	 * AuthStorage/session credential surfaces — never from token shape.
	 *
	 * Precedence mirrors actual credential selection (`getApiKey`):
	 * 1. Runtime/config API-key overrides (the actual credential resolver's
	 *    highest-priority surfaces)
	 * 2. Session-recorded stored credential type
	 * 3. Stored/custom API-key surfaces
	 * 4. OAuth, only when it is the effective remaining stored credential
	 * 5. Keyless providers
	 * 6. Unknown (no credential surface)
	 */
	#effectiveProviderAuth(provider: string, sessionId?: string): EffectiveProviderAuth {
		const credentialType = this.authStorage.getEffectiveCredentialType(provider, sessionId, {
			owner: this.#authStorageConfigOwner,
		});
		if (credentialType === "api_key") return "key";
		if (credentialType === "oauth") return "oauth";
		if (this.#keylessProviders.has(provider)) return "keyless";
		return "unknown";
	}

	/**
	 * Build the pure provider selection policy from the registry catalog order,
	 * configured `modelProviderOrder`, and effective credential provenance for
	 * the given session. Caller candidate order never influences the resulting
	 * ranks or tie data; session provenance can (a session that authenticated
	 * with an API key moves a mixed-credential provider out of the OAuth band).
	 */
	#buildProviderSelectionPolicy(sessionId?: string): ProviderSelectionPolicy {
		const { catalogProviders, catalogModels } = buildProviderSelectionCatalog(this.#models);
		const effectiveAuth = new Map<string, EffectiveProviderAuth>();
		for (const model of this.#models) {
			const providerKey = model.provider.trim().toLowerCase();
			if (!providerKey || effectiveAuth.has(providerKey)) {
				continue;
			}
			effectiveAuth.set(providerKey, this.#effectiveProviderAuth(model.provider, sessionId));
		}
		return createProviderSelectionPolicy({
			explicitProviderOrder: getConfiguredProviderOrderFromSettings(this.#settings),
			effectiveAuth,
			catalogProviders,
			catalogModels,
		});
	}

	/**
	 * Deterministic provider priority for autorouting tier generation: configured
	 * `modelProviderOrder` first, then first-wins catalog order.
	 *
	 * Deliberately takes no session and never touches `authStorage`. It bypasses
	 * `#buildProviderSelectionPolicy` entirely so no `effectiveAuth` map is even
	 * assembled — auth-independence is structural here, not a convention. Ranking
	 * that *is* auth-aware stays private to the policy.
	 *
	 * Providers absent from the catalog are dropped so a dead declaration cannot
	 * pollute the generated setup's `declarationFingerprint`. Returned ids use the
	 * catalog's original spelling because the generator matches provider prefixes
	 * with case-sensitive exact strings.
	 */
	autoroutingProviderOrder(): readonly string[] {
		return projectCatalogProviderOrder(getConfiguredProviderOrderFromSettings(), this.#models);
	}

	/**
	 * Provider priority for automatic model selection. Explicit provider order
	 * wins first, followed by omitted OAuth providers, then other providers;
	 * catalog order breaks ties within each policy band.
	 */
	automaticProviderOrder(sessionId?: string): readonly string[] {
		const policy = this.#buildProviderSelectionPolicy(sessionId);
		return [...policy.orderedProviders()].sort((left, right) => {
			const rankDifference = policy.rank(left) - policy.rank(right);
			return rankDifference !== 0
				? rankDifference
				: policy.providerCatalogIndex(left) - policy.providerCatalogIndex(right);
		});
	}

	#providerRankMap(policy: ProviderSelectionPolicy): Map<string, number> {
		const providerRank = new Map<string, number>();
		for (const provider of policy.orderedProviders()) {
			if (!providerRank.has(provider)) {
				providerRank.set(provider, policy.rank(provider));
			}
		}
		return providerRank;
	}

	/** Stable model order from the registry catalog (never caller candidate order). */
	#catalogModelOrder(): Map<string, number> {
		const modelOrder = new Map<string, number>();
		for (let index = 0; index < this.#models.length; index += 1) {
			const selector = formatCanonicalVariantSelector(this.#models[index]!);
			if (!modelOrder.has(selector)) {
				modelOrder.set(selector, index);
			}
		}
		return modelOrder;
	}

	#rememberCanonicalVariant(sessionId: string, selector: string): void {
		const normalizedSessionId = sessionId.trim();
		if (!normalizedSessionId) return;
		this.#sessionCanonicalVariants.delete(normalizedSessionId);
		this.#sessionCanonicalVariants.set(normalizedSessionId, selector);
		if (this.#sessionCanonicalVariants.size > MAX_SESSION_CANONICAL_VARIANTS) {
			this.#sessionCanonicalVariants.delete(this.#sessionCanonicalVariants.keys().next().value!);
		}
	}

	/**
	 * Resolve the winning variant among equivalent candidates. Session stickiness
	 * wins when the remembered selector is still eligible; otherwise the variant
	 * is ranked with provider-rank-first axis order when `providerRankFirst` is
	 * set (alias resolution), or the legacy vision-first order by default
	 * (canonical resolution). `exactnessKey` (the alias lookup key) replaces the
	 * canonical-id exactness axis so `model.id === alias` beats slash-prefixed
	 * ids before source/cost/catalog ties. Provider/model tie data always comes
	 * from the registry catalog.
	 */
	#resolveCanonicalVariant(
		variants: readonly CanonicalModelVariant[],
		sessionId?: string,
		options: {
			providerRankFirst?: boolean;
			exactnessKey?: string;
			credentialSessionId?: string;
			providerRank?: Map<string, number>;
			modelOrder?: Map<string, number>;
		} = {},
	): CanonicalModelVariant | undefined {
		if (variants.length === 0) return undefined;
		const normalizedSessionId = sessionId?.trim();
		const stickySelector = normalizedSessionId ? this.#sessionCanonicalVariants.get(normalizedSessionId) : undefined;
		const stickyVariant = stickySelector
			? variants.find(variant => variant.selector.toLowerCase() === stickySelector.toLowerCase())
			: undefined;
		if (stickyVariant) {
			this.#rememberCanonicalVariant(normalizedSessionId!, stickyVariant.selector);
			return stickyVariant;
		}
		if (normalizedSessionId && stickySelector) this.#sessionCanonicalVariants.delete(normalizedSessionId);
		const providerRank =
			options.providerRank ??
			this.#providerRankMap(this.#buildProviderSelectionPolicy(options.credentialSessionId ?? normalizedSessionId));
		const modelOrder = options.modelOrder ?? this.#catalogModelOrder();
		const sourceRank: Record<CanonicalModelVariant["source"], number> = {
			override: 1,
			bundled: 1,
			heuristic: 2,
			fallback: 3,
		};
		return [...variants].sort((left, right) =>
			compareEquivalentModelVariants(left.model, right.model, {
				providerRankFirst: options.providerRankFirst,
				providerRank,
				canonicalId:
					options.exactnessKey ?? (left.canonicalId === right.canonicalId ? left.canonicalId : undefined),
				leftSourceRank: sourceRank[left.source],
				rightSourceRank: sourceRank[right.source],
				includeCost: true,
				modelOrder,
			}),
		)[0];
	}

	getCanonicalModels(options?: CanonicalModelQueryOptions): CanonicalModelRecord[] {
		const filterPlan = this.#buildCanonicalVariantFilterPlan(options);
		const records: CanonicalModelRecord[] = [];
		for (const record of this.#canonicalQueryIndex(options).records) {
			const variants = this.#filterCanonicalVariants(record, options, filterPlan);
			if (variants.length === 0) {
				continue;
			}
			records.push({
				id: record.id,
				name: record.name,
				variants,
			});
		}
		return records;
	}

	/**
	 * Batch form of {@link resolveCanonicalModel} over every canonical record:
	 * one candidate-key set, one provider policy, and one catalog order for the
	 * whole query instead of per record. `model` is `undefined` only when a
	 * record has surviving variants but none can win resolution.
	 */
	getCanonicalModelSelections(options?: CanonicalModelQueryOptions): CanonicalModelSelection[] {
		const filterPlan = this.#buildCanonicalVariantFilterPlan(options);
		const providerRank = this.#providerRankMap(
			this.#buildProviderSelectionPolicy(options?.credentialSessionId ?? options?.sessionId?.trim()),
		);
		const modelOrder = this.#catalogModelOrder();
		const selections: CanonicalModelSelection[] = [];
		for (const record of this.#canonicalQueryIndex(options).records) {
			const variants = this.#filterCanonicalVariants(record, options, filterPlan);
			if (variants.length === 0) {
				continue;
			}
			const resolved = this.#resolveCanonicalVariant(variants, options?.sessionId, {
				providerRankFirst: true,
				credentialSessionId: options?.credentialSessionId,
				providerRank,
				modelOrder,
			});
			if (resolved && options?.sessionId) this.#rememberCanonicalVariant(options.sessionId, resolved.selector);
			selections.push({ record: { id: record.id, name: record.name, variants }, model: resolved?.model });
		}
		return selections;
	}

	getCanonicalVariants(canonicalId: string, options?: CanonicalModelQueryOptions): CanonicalModelVariant[] {
		const record = this.#canonicalQueryIndex(options).byId.get(canonicalId.trim().toLowerCase());
		if (!record) {
			return [];
		}
		return this.#filterCanonicalVariants(record, options);
	}

	/**
	 * Resolve an exact canonical id to a concrete model.
	 *
	 * Canonical ids remain exact lookup keys, but their provider variant uses the
	 * same provider-rank-first policy as preset aliases. Availability filtering
	 * remains opt-in through `availableOnly`; final-segment aliases never fall
	 * back implicitly — use {@link resolveModelByLookupAlias} for alias intent.
	 */
	resolveCanonicalModel(canonicalId: string, options?: CanonicalModelQueryOptions): Model<Api> | undefined {
		const variants = this.getCanonicalVariants(canonicalId, options);
		if (variants.length === 0) return undefined;
		const resolved = this.#resolveCanonicalVariant(variants, options?.sessionId, {
			providerRankFirst: true,
			credentialSessionId: options?.credentialSessionId,
		});
		if (resolved && options?.sessionId) this.#rememberCanonicalVariant(options.sessionId, resolved.selector);
		return resolved?.model;
	}

	/**
	 * Resolve a final-slash-segment alias to a concrete model, explicitly.
	 *
	 * The alias gathers every matching variant selector from the variant-level
	 * alias index — never sibling variants in the same canonical record that end
	 * in a different segment — then ranks all eligible variants together by the
	 * centralized provider policy (provider-rank-first axis order), with the
	 * canonical/exactness axis preserved relative to the alias lookup key
	 * (`model.id === alias` beats slash-prefixed ids before source/cost/catalog
	 * ties). Fails closed: availability/disabled filtering applies even to
	 * supplied candidate arrays, alias variants are intersected with the
	 * filtered candidate selectors before ranking, and zero eligible candidates
	 * returns an authoritative `undefined` without rewriting the variant's
	 * model/wire ids. Winners stay sticky per session.
	 */
	resolveModelByLookupAlias(alias: string, options?: CanonicalModelQueryOptions): Model<Api> | undefined {
		const normalizedAlias = alias.trim().toLowerCase();
		const scope = options?.credentialSessionId ?? options?.sessionId;
		const canonicalIndex = this.#canonicalQueryIndex(options);
		const aliasSelectors = canonicalIndex.aliases.get(normalizedAlias);
		if (!aliasSelectors || aliasSelectors.length === 0) return undefined;
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const copilotIds = this.#copilotAvailableIds(scope);

		const candidateKeys = options?.candidates
			? new Set(
					options.candidates
						.filter(candidate => this.#isModelAvailable(candidate, disabledProviders, scope, false, copilotIds))
						.map(candidate => formatCanonicalVariantSelector(candidate)),
				)
			: undefined;
		const eligible: CanonicalModelVariant[] = [];
		for (const aliasSelector of aliasSelectors) {
			const canonicalId = canonicalIndex.bySelector.get(aliasSelector);
			if (canonicalId === undefined) continue;
			const record = canonicalIndex.byId.get(canonicalId.trim().toLowerCase());
			if (!record) continue;
			const variant = record.variants.find(entry => entry.selector.toLowerCase() === aliasSelector);
			if (!variant) continue;
			if (candidateKeys && !candidateKeys.has(variant.selector)) continue;
			if (!this.#isModelAvailable(variant.model, disabledProviders, scope, false, copilotIds)) continue;
			eligible.push(variant);
		}
		if (eligible.length === 0) return undefined;

		const resolved = this.#resolveCanonicalVariant(eligible, options?.sessionId, {
			providerRankFirst: true,
			exactnessKey: normalizedAlias,
			credentialSessionId: options?.credentialSessionId,
		});
		if (resolved && options?.sessionId) this.#rememberCanonicalVariant(options.sessionId, resolved.selector);
		return resolved?.model;
	}

	/**
	 * Whether a final-slash-segment alias is known in the current canonical
	 * index. Knownness is decided from the full multi-target alias index and is
	 * independent of availability: a known-but-unavailable alias still reports
	 * `true` while {@link resolveModelByLookupAlias} returns an authoritative
	 * `undefined`.
	 */
	lookupAliasExists(alias: string): boolean {
		const normalized = alias.trim().toLowerCase();
		return this.#getCanonicalIndex().aliases.has(normalized);
	}

	/**
	 * Effective credential provenance for a provider, derived from existing
	 * AuthStorage/session credential surfaces (never from token shape).
	 * Session-specific provenance wins; API-key surfaces (runtime, config,
	 * custom/manual, stored api_key) beat OAuth presence; OAuth remains the
	 * provenance when it is the effective remaining stored credential;
	 * unknown/keyless providers fall back to non-OAuth.
	 */
	getEffectiveProviderAuth(provider: string, sessionId?: string): EffectiveProviderAuth {
		return this.#effectiveProviderAuth(provider, sessionId);
	}

	/**
	 * Billing path for a resolved binding — derived at the point the binding
	 * resolves credentials (model.api + credential provenance). Not a
	 * provider-name allowlist: a custom OpenAI-compatible provider bound
	 * to a metered gateway is "metered-api" exactly like a first-party
	 * key. Only the billing category is ever disclosed.
	 */
	getBillingPath(model: Model<Api>, sessionId?: string): BillingPath | undefined {
		const effectiveAuth = this.#effectiveProviderAuth(model.provider, sessionId);
		return deriveBillingPath(model.provider, model.api as Api, effectiveAuth);
	}

	/**
	 * Forget a session's remembered canonical variant so the next resolution
	 * for that session re-ranks from scratch (explicit reselection
	 * integration). Returns whether an entry was actually removed.
	 */
	clearCanonicalVariant(sessionId: string): boolean {
		const scope = sessionId.trim();
		if (!scope) return false;
		return this.#sessionCanonicalVariants.delete(scope);
	}
	/**
	 * Snapshot a session's remembered sticky canonical variant selector — the exact
	 * concrete "provider/id" selector, captured verbatim rather than re-derived
	 * from any live model. Returns undefined when the session has no remembered
	 * variant. The caller owns restoring it later via
	 * {@link restoreSessionCanonicalVariant}.
	 */
	getSessionCanonicalVariant(sessionId: string): string | undefined {
		const scope = sessionId.trim();
		if (!scope) return undefined;
		return this.#sessionCanonicalVariants.get(scope);
	}

	/**
	 * Restore a session's sticky canonical variant selector exactly, preserving the
	 * concrete provider/model previously remembered (never re-derived from a live
	 * model). The selector must still be present in the canonical index, otherwise
	 * the stale variant is left untouched and `false` is returned.
	 */
	restoreSessionCanonicalVariant(sessionId: string, selector: string): boolean {
		const scope = sessionId.trim();
		if (!scope) return false;
		const normalized = selector.trim();
		if (!normalized) return false;
		const canonicalIndex = this.#getCanonicalIndex();
		const canonicalId = canonicalIndex.bySelector.get(normalized.toLowerCase());
		if (!canonicalId) return false;
		const record = canonicalIndex.byId.get(canonicalId.trim().toLowerCase());
		const variant = record?.variants.find(candidate => candidate.selector.toLowerCase() === normalized.toLowerCase());
		if (!variant) return false;
		this.#rememberCanonicalVariant(scope, variant.selector);
		return true;
	}

	getCanonicalId(model: Model<Api>): string | undefined {
		return this.#getCanonicalIndex().bySelector.get(formatCanonicalVariantSelector(model).toLowerCase());
	}

	/**
	 * Seed a child canonical scope from a concrete parent model without touching
	 * the parent's canonical selection.
	 */
	seedCanonicalVariant(sessionId: string, model: Model<Api>): boolean {
		const scope = sessionId.trim();
		if (!scope) return false;
		const selector = formatCanonicalVariantSelector(model);
		if (!this.#getCanonicalIndex().bySelector.has(selector.toLowerCase())) return false;
		this.#rememberCanonicalVariant(scope, selector);
		return true;
	}

	/**
	 * Get selectable models with auth configured.
	 * This is a fast check that doesn't refresh OAuth tokens. The bundled catalog
	 * normally remains visible alongside discovered models. Copilot OAuth uses
	 * its account's non-empty chat inventory, with static models as fallback.
	 * Without a credential session, project-scoped Google OAuth discoveries are omitted.
	 */
	getAvailable(credentialSessionId?: string, options?: { passive?: boolean }): Model<Api>[] {
		const passive = options?.passive === true;
		if (!passive) this.#synchronizeEnvironmentCredentials();
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const disabledProviderKey = [...disabledProviders].sort().join("\u0000");
		const availabilityEnvNames = new Set(this.#configuredApiKeyEnvNames);
		for (const name of this.#runtimeProviderApiKeyEnvNames.values()) availabilityEnvNames.add(name);
		for (const name of this.#customProviderApiKeyEnvNames.values()) availabilityEnvNames.add(name);
		const envFingerprint = envAvailabilityFingerprint(availabilityEnvNames);
		const cacheKey = credentialSessionId ?? "";
		const cached = this.#availableModelsCache.get(cacheKey);
		const copilotIds = this.#copilotAvailableIds(credentialSessionId);
		if (
			cached?.disabledProviders === disabledProviderKey &&
			cached.envFingerprint === envFingerprint &&
			cached.copilotIds === copilotIds
		) {
			return cached.models;
		}
		const catalog = this.#getCredentialScopedCatalog(credentialSessionId, copilotIds);
		const providerAuthCache = new Map<string, boolean>();
		const models = catalog.filter(model =>
			this.#isModelAvailable(model, disabledProviders, credentialSessionId, passive, copilotIds, providerAuthCache),
		);
		this.#availableModelsCache.set(cacheKey, {
			models,
			disabledProviders: disabledProviderKey,
			envFingerprint,
			copilotIds,
		});
		return models;
	}

	#getCredentialScopedCatalog(
		credentialSessionId?: string,
		copilotIds = this.#copilotAvailableIds(credentialSessionId),
	): Model<Api>[] {
		const sessionScopedProviders = new Set(
			([] as string[]).filter(
				provider =>
					this.authStorage.getEffectiveCredentialType(provider, credentialSessionId, {
						owner: this.#authStorageConfigOwner,
					}) === "oauth",
			),
		);
		const commonModels = this.#models.filter(model => {
			if (copilotIds === null && model.provider === "github-copilot") return false;
			if (!sessionScopedProviders.has(model.provider) || this.#discoveryManager.providerIds().has(model.provider))
				return true;
			return this.#providerActivity.get(model.provider)?.staticModelIds.has(model.id) === true;
		});
		if (copilotIds === null) {
			// Finalization clones rows. Publish one stable set per catalog for selection and dispatch checks.
			if (!this.#copilotFallbackRows) {
				const overlays = this.#runtimeModelOverlays.filter(model => model.provider === "github-copilot");
				this.#copilotFallbackRows = this.#applyRuntimeModels(this.#configuredCopilotModels, overlays);
				for (const model of this.#copilotFallbackRows) this.#publishedModels.add(model);
			}
			commonModels.push(...this.#copilotFallbackRows);
		}
		// Commands such as `--list-models` read without a credential session. The
		// effective (default) credential still has a descriptor identity, so its
		// discovery overlay must be visible here instead of being dropped.
		const scopedDiscovered = this.#getGoogleSessionDiscoveryModels(credentialSessionId);
		const catalog =
			scopedDiscovered.length > 0
				? this.#resolveDiscoveredModelCatalog(commonModels, scopedDiscovered)
				: commonModels;
		return catalog;
	}

	#synchronizeEnvironmentCredentials(): void {
		// Runtime registrations own a provider while their credential is present.
		// Refresh them first so a missing runtime env key can hand ownership back to
		// the static config before the static apiKeyEnv pass runs.
		for (const provider of this.#runtimeProviderApiKeyEnvNames.keys()) {
			this.#refreshRotatingConfigApiKey(provider);
		}
		for (const provider of this.#customProviderApiKeyEnvNames.keys()) {
			if (this.#runtimeProviderCredentialInstalled.has(provider)) continue;
			this.#refreshRotatingConfigApiKey(provider, true);
		}
	}

	/**
	 * Live override presence for a passive read. An env-backed override follows the
	 * current environment without installing or removing anything, while a static
	 * literal models.yml key stays applicable when a runtime env overlay disappears.
	 */
	#passiveConfigOverridePresence(provider: string): boolean | undefined {
		if (this.authStorage.hasAnyCredentialPin(provider)) return undefined;
		const envName = this.#runtimeProviderApiKeys.has(provider)
			? this.#runtimeProviderApiKeyEnvNames.get(provider)
			: this.#customProviderApiKeyEnvNames.get(provider);
		if (!envName) return undefined;
		if ($rotatingCredentialEnv(envName) !== undefined) return true;
		return this.#ownedConfigApiKeys.get(resolveOAuthStorageProvider(provider))?.staticLiteral === true;
	}

	#hasFreshOrStaticModelEvidence(model: Model<Api>): boolean {
		const evidence = this.#providerActivity.get(model.provider);
		if (
			!evidence ||
			(!evidence.staticConfigured &&
				!evidence.discoveryConfigured &&
				!evidence.implicitDiscovery &&
				!evidence.descriptorBacked)
		) {
			return false;
		}
		if (evidence.staticConfigured && (!evidence.discoveryConfigured || evidence.staticModelIds.has(model.id))) {
			return true;
		}
		if (
			evidence.descriptorFresh &&
			evidence.authGeneration === this.#getProviderEvidenceGeneration(model.provider) &&
			evidence.endpoint ===
				this.#normalizeDiscoveryEvidenceEndpoint(
					this.#getProviderBaseUrlForDiscovery(model.provider) ?? model.baseUrl ?? "",
				) &&
			evidence.descriptorModelIds.has(model.id)
		)
			return true;
		const discoveryState = this.#discoveryManager.getState(model.provider);
		const configuredEvidence = this.#configuredDiscoveryEvidence.get(model.provider);
		return (
			(discoveryState?.status === "ok" || discoveryState?.status === "cached") &&
			configuredEvidence?.authGeneration === this.#getProviderEvidenceGeneration(model.provider) &&
			configuredEvidence.configurationGeneration ===
				this.authStorage.getProviderConfigurationGeneration(model.provider, this.#authStorageConfigOwner) &&
			configuredEvidence.endpoint ===
				this.#normalizeDiscoveryEvidenceEndpoint(this.#getProviderBaseUrlForDiscovery(model.provider) ?? "") &&
			configuredEvidence.modelIds.has(model.id)
		);
	}

	#activeConnectionKind(model: Model<Api>): ActiveProviderDescriptor["connectionKind"] | undefined {
		const evidence = this.#providerActivity.get(model.provider);
		if (
			!this.#isCredentiallessProvider(model.provider) &&
			this.authStorage.hasUsableAuth(model.provider, { owner: this.#authStorageConfigOwner })
		) {
			if (!evidence) return undefined;
			const discoveryOnly =
				!evidence.staticConfigured &&
				(evidence.discoveryConfigured || evidence.implicitDiscovery || evidence.descriptorBacked);
			return !discoveryOnly || this.#hasFreshOrStaticModelEvidence(model) ? "credential" : undefined;
		}
		if (this.#isCredentiallessProvider(model.provider)) {
			const discoveryOnly =
				evidence !== undefined &&
				!evidence.staticConfigured &&
				(evidence.discoveryConfigured || evidence.implicitDiscovery || evidence.descriptorBacked);
			if (discoveryOnly) {
				if (evidence.descriptorBacked)
					return this.#hasFreshOrStaticModelEvidence(model) ? "credentialless" : undefined;
				const configuredBaseUrl = this.#getProviderBaseUrlForDiscovery(model.provider);
				const discoveryType = this.#discoveryManager.providers.find(
					provider => provider.provider === model.provider,
				)?.discovery.type;
				const endpointFor = (baseUrl: string | undefined): string =>
					this.#normalizeDiscoveryEvidenceEndpoint(
						discoveryType === "ollama"
							? `${this.#normalizeOllamaBaseUrl(baseUrl)}/v1`
							: discoveryType === "openai-models-list" ||
									discoveryType === "lm-studio" ||
									discoveryType === "omlx" ||
									discoveryType === "rapid-mlx" ||
									discoveryType === "vllm" ||
									discoveryType === "sglang"
								? this.#normalizeOpenAIModelsListBaseUrl(baseUrl)
								: (baseUrl ?? ""),
					);
				if (
					endpointFor(model.baseUrl) !== endpointFor(configuredBaseUrl) ||
					this.#discoveryManager.getState(model.provider)?.status === "empty"
				)
					return undefined;
				const configuredEvidence = this.#configuredDiscoveryEvidence.get(model.provider);
				if (
					this.#discoveryManager.getState(model.provider)?.error !== undefined ||
					(this.#optionalAuthProviders.has(model.provider) &&
						(configuredEvidence === undefined ||
							configuredEvidence.authGeneration !== this.#getProviderEvidenceGeneration(model.provider) ||
							configuredEvidence.configurationGeneration !==
								this.authStorage.getProviderConfigurationGeneration(
									model.provider,
									this.#authStorageConfigOwner,
								)))
				)
					return undefined;
			}
			return "credentialless";
		}
		return undefined;
	}

	getActiveProviders(): ActiveProviderDescriptor[] {
		try {
			const descriptors: ActiveProviderDescriptor[] = [];
			const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
			const copilotIds = this.#copilotAvailableIds();
			const providerAuthCache = new Map<string, boolean>();
			const available = this.#models.filter(model =>
				this.#isModelAvailable(model, disabledProviders, undefined, false, copilotIds, providerAuthCache),
			);
			for (const model of available) {
				const connectionKind = this.#activeConnectionKind(model);
				if (connectionKind) descriptors.push({ provider: model.provider, connectionKind });
			}
			return projectActiveProviderDescriptors(descriptors);
		} catch {
			throw new ActiveProviderResolutionError();
		}
	}

	/**
	 * Check whether auth is configured for a model's provider.
	 *
	 * Mirrors the upstream `@mariozechner/gajae-code` API surface so that
	 * external plugins/extensions and downstream wrappers (e.g. subagent launch
	 * paths that pre-flight auth before model resolution) can probe a model
	 * without resolving an API key. Returns true for keyless providers as well
	 * as providers with stored credentials. See issue #993.
	 */
	hasConfiguredAuth(model: Model<Api>): boolean {
		return (
			this.#keylessProviders.has(model.provider) ||
			this.authStorage.hasAuth(model.provider, undefined, { owner: this.#authStorageConfigOwner })
		);
	}

	/**
	 * Check whether auth is configured for a provider.
	 */
	hasConfiguredProviderAuth(provider: string): boolean {
		return (
			this.#keylessProviders.has(provider) ||
			this.authStorage.hasAuth(provider, undefined, { owner: this.#authStorageConfigOwner })
		);
	}

	isCredentiallessProvider(provider: string): boolean {
		return this.#isCredentiallessProvider(provider);
	}

	getDiscoverableProviders(): string[] {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		return this.#discoveryManager.providers
			.filter(provider => !disabledProviders.has(provider.provider))
			.map(provider => provider.provider);
	}

	/**
	 * Providers whose catalogs can be filled by bounded official refresh:
	 * configured discovery, built-in special OAuth dynamics, and standard
	 * descriptor-backed providers. Unknown ids stay excluded. Disabled
	 * providers are omitted. UI tabs still use getDiscoverableProviders.
	 */
	getRefreshableProviders(): string[] {
		const disabledProviders = getDisabledProviderIdsFromSettings(this.#settings);
		const providers: string[] = [];
		const seen = new Set<string>();
		const add = (providerId: string) => {
			if (disabledProviders.has(providerId) || seen.has(providerId)) return;
			seen.add(providerId);
			providers.push(providerId);
		};
		for (const provider of this.#discoveryManager.providers) add(provider.provider);
		for (const descriptor of PROVIDER_DESCRIPTORS) add(descriptor.providerId);
		for (const descriptor of this.#specialProviderDescriptors()) add(descriptor.providerId);
		return providers;
	}

	getProviderDiscoveryState(provider: string): ProviderDiscoveryState | undefined {
		return this.#discoveryManager.getState(provider);
	}

	/**
	 * For a provider discovered through its bundled descriptor (no discovery state): whether its last
	 * refresh fetched the catalog from the address it is configured with now, and how many models
	 * that response listed. Bundled entries and a cached or stale catalog are not a fetch, and are
	 * not counted. `undefined` for a provider without a descriptor.
	 */
	getDescriptorDiscoveryResult(provider: string): { fetched: boolean; modelCount: number } | undefined {
		if (!PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === provider)) return undefined;
		const fetch = this.#descriptorFetchResults.get(provider);
		if (!fetch) return { fetched: false, modelCount: 0 };
		let sameEndpoint: boolean;
		try {
			sameEndpoint =
				fetch.endpoint ===
				this.#normalizeDiscoveryEvidenceEndpoint(this.#getProviderBaseUrlForDiscovery(provider) ?? "");
		} catch {
			sameEndpoint = false;
		}
		return sameEndpoint ? { fetched: true, modelCount: fetch.modelIds.length } : { fetched: false, modelCount: 0 };
	}

	/**
	 * Find a model by provider and ID.
	 */
	find(provider: string, modelId: string, credentialSessionId?: string): Model<Api> | undefined {
		const models = credentialSessionId === undefined ? this.#models : this.getAll(credentialSessionId);
		return resolveProviderModelReference(provider, modelId, models);
	}

	/** Whether `models.yml` declares an explicit positive `contextWindow` override for this model. */
	hasContextWindowOverride(model: Pick<Model<Api>, "provider" | "id">): boolean {
		const override = this.#modelOverrides.get(model.provider.toLowerCase())?.get(model.id.toLowerCase());
		return override !== undefined && toPositiveNumberOrUndefined(override.contextWindow) !== undefined;
	}

	/** Preview the parent's stored account at the active model's dispatch destination. */
	getTransferableCredentialRowId(model: Model<Api>, sessionId: string): number | undefined {
		const provider = model.provider;
		const owner = this.getAuthStorageOwner();
		this.authStorage.assertPersistedCredentialContext(provider, sessionId, owner);
		const baseUrl = this.#credentialBaseUrlForProvider(provider, modelCredentialBaseUrl(model), sessionId);
		const row = this.authStorage.getEffectivePersistedCredentialRowId(provider, sessionId, { owner, baseUrl });
		// A sticky parent already chose an account. Check that exact row at the
		// model destination instead of ranking alternatives or switching accounts.
		if (row === undefined) return undefined;
		return this.authStorage.hasUsableAuth(provider, {
			owner,
			baseUrl,
			sessionId,
			credentialSelector: { kind: "id", value: String(row) },
		})
			? row
			: undefined;
	}

	/** Preview one stored row per destination without choosing an arbitrary provider-wide URL. */
	getProspectiveCredentialRowIds(provider: string, sessionId: string): Set<number> {
		// Match dispatch: an unpinned provider follows the current apiKeyEnv value.
		this.#refreshRotatingConfigApiKey(provider);
		const baseUrl = this.getCredentialBaseUrl(provider, { sessionId });
		const destinations = new Set<string | undefined>();
		if (!baseUrl) {
			const storageProvider = resolveOAuthStorageProvider(provider);
			for (const model of this.#models) {
				if (model.provider === storageProvider) destinations.add(modelCredentialBaseUrl(model));
			}
		}
		if (!destinations.size) destinations.add(baseUrl);
		const rows = new Set<number>();
		for (const destination of destinations) {
			const id = this.authStorage.getProspectiveCredentialRowId(provider, sessionId, {
				owner: this.getAuthStorageOwner(),
				baseUrl: this.#credentialBaseUrlForProvider(provider, destination, sessionId),
			});
			if (id !== undefined) rows.add(id);
		}
		return rows;
	}

	/** A provider-wide key cannot safely inherit an arbitrary model's destination. */
	getCredentialBaseUrl(
		provider: string,
		options?: {
			sessionId?: string;
			credentialSelector?: AuthCredentialSelector;
			/** Destination for the credential kind being stored; Kiro API keys use the q.* API host. */
			credentialType?: "api_key" | "oauth";
		},
	): string | undefined {
		const storageProvider = resolveOAuthStorageProvider(provider);
		// Search transports use fixed destinations independent of model configuration.
		if (storageProvider === "kagi") return "https://kagi.com";
		if (storageProvider === "parallel") return "https://api.parallel.ai";
		if (storageProvider === "perplexity") return "https://www.perplexity.ai";
		if (storageProvider === "tavily") return "https://api.tavily.com";
		let baseUrl =
			this.#getProviderBaseUrlForDiscovery(
				storageProvider,
				options?.sessionId,
				options?.credentialSelector,
				options?.credentialType,
			) ?? localInferenceDefaultBaseUrl(storageProvider);
		if (baseUrl === undefined && storageProvider === "openai") {
			const model = this.#models.find(model => model.provider === storageProvider);
			if (model) baseUrl = modelCredentialBaseUrl(model);
		}
		if (!baseUrl) return undefined;
		try {
			const { origin, protocol } = new URL(baseUrl);
			if (protocol !== "https:" && protocol !== "http:") return undefined;
			const kiroCredentialType =
				storageProvider === "kiro"
					? this.#kiroCredentialType(options?.sessionId, options?.credentialSelector, options?.credentialType)
					: undefined;
			const baseKiroOrigin =
				storageProvider === "kiro" && kiroCredentialType === "oauth" ? parseKiroOriginBaseUrl(baseUrl) : undefined;
			for (const model of this.#models) {
				if (model.provider !== storageProvider) continue;
				const destination =
					model.api === "openai-codex-responses" && model.baseUrl === ""
						? CODEX_BASE_URL
						: modelCredentialBaseUrl(model);
				// Kiro OAuth lookups normalize any official Kiro origin to the effective OAuth
				// endpoint. API-key lookups normalize an OAuth catalog host to the API host in the
				// same region so a prior OAuth catalog does not block API-key enrollment; other
				// API-key destinations keep exact origin matching.
				const destinationKiroOrigin = storageProvider === "kiro" ? parseKiroOriginBaseUrl(destination) : undefined;
				const effectiveDestination =
					storageProvider === "kiro" && destinationKiroOrigin
						? kiroCredentialType === "oauth"
							? kiroOAuthBaseUrl(kiroOAuthRegion())
							: kiroCredentialType === "api_key" && destinationKiroOrigin.kind === "oauth"
								? kiroApiBaseUrl(destinationKiroOrigin.region)
								: destination
						: destination;
				const url = new URL(effectiveDestination);
				if (url.protocol === protocol && url.origin === origin) continue;
				if (baseKiroOrigin) {
					const destinationKiroOrigin = parseKiroOriginBaseUrl(effectiveDestination);
					if (
						destinationKiroOrigin &&
						destinationKiroOrigin.region === baseKiroOrigin.region &&
						destinationKiroOrigin.kind !== baseKiroOrigin.kind
					)
						continue;
				}
				return undefined;
			}
			return baseUrl;
		} catch {
			return undefined;
		}
	}

	/**
	 * Get the base URL associated with a provider, if any model defines one.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		return (
			this.#models.find(m => m.provider === provider && m.baseUrl)?.baseUrl ??
			resolveProviderBaseUrlFromEnv(provider)
		);
	}

	/** Opaque owner token for registry-scoped AuthStorage reads. */
	getAuthStorageOwner(): object {
		return this.#authStorageConfigOwner;
	}

	getProviderWebSearchMode(provider: string): WebSearchMode | undefined {
		return this.#providerWebSearchModes.get(provider);
	}

	/** @internal Monotonic catalog publication counter for binding dispatch credentials to one config generation. */
	getCatalogGeneration(): number {
		return this.#catalogRefreshGeneration;
	}

	getActiveSearchModelContext(model: Model<Api>): ActiveSearchModelContext {
		const provider = model.provider.toLowerCase();
		const ownerAuthOverride =
			this.authStorage.hasConfigApiKey(model.provider, this.#authStorageConfigOwner) ||
			this.#providerOverrides.has(provider) ||
			this.#runtimeProviderOverrides.has(provider) ||
			this.#modelOverrides.get(provider)?.has(model.id.toLowerCase()) === true ||
			this.#customProviderAuthHeaders.has(provider) ||
			this.#runtimeProviderAuthHeaders.has(provider);
		return {
			provider: model.provider,
			modelId: model.id,
			wireModelId: model.wireModelId,
			api: model.api,
			baseUrl: model.baseUrl,
			headers: model.headers,
			ownerAuthOverride,
			resolveCredentials: async ({ sessionId, signal }) => {
				// Resolve against the current registry model so rotating apiKeyEnv
				// credentials and generated Authorization headers are synchronized
				// immediately before native search sends its request.
				const currentModel = this.find(model.provider, model.id) ?? model;
				const apiKey = await this.getApiKey(currentModel, sessionId, { signal });
				return { apiKey, headers: currentModel.headers };
			},
			webSearch: this.getProviderWebSearchMode(model.provider),
		};
	}

	async #getApiKeyOrNoAuth(provider: string, lookup: () => Promise<string | undefined>): Promise<string | undefined> {
		const credentialless = this.#isCredentiallessProvider(provider);
		if (credentialless && !this.#optionalAuthProviders.has(provider)) return kNoAuth;
		const apiKey = await lookup();
		if (isVllmNoAuthToken(provider, apiKey)) return normalizeVllmApiKey(provider, apiKey) ?? kNoAuth;
		if (!credentialless) return apiKey;
		if (apiKey !== undefined) {
			this.#credentiallessAuthFallbackProviders.delete(provider);
			return apiKey;
		}
		return kNoAuth;
	}

	/**
	 * Get API key for a model.
	 */
	async getApiKey(
		model: Model<Api>,
		sessionId?: string,
		options: {
			credentialSelector?: AuthCredentialSelector;
			preferredCredentialSelector?: AuthCredentialSelector;
			signal?: AbortSignal;
			/** @internal A selection probe must not attach credentials to a shared model. */
			applyAuthHeaders?: boolean;
		} = {},
	): Promise<string | undefined> {
		this.#refreshRotatingConfigApiKey(model.provider);
		const apiKey = await this.#getApiKeyOrNoAuth(model.provider, () =>
			this.authStorage.getApiKey(model.provider, sessionId, {
				baseUrl: this.#credentialBaseUrlForProvider(
					model.provider,
					modelCredentialBaseUrl(model),
					sessionId,
					options.credentialSelector,
				),
				modelId: model.id,
				credentialSelector: options.credentialSelector,
				preferredCredentialSelector: options.preferredCredentialSelector,
				owner: this.#authStorageConfigOwner,
				signal: options.signal,
			}),
		);
		if (options.applyAuthHeaders !== false) this.#applyEffectiveAuthHeader(model, apiKey);
		return apiKey;
	}

	/** Synchronize an environment-backed provider credential before capturing a send baseline. */
	synchronizeProviderCredential(provider: string): void {
		if (this.#runtimeProviderApiKeyEnvNames.has(provider)) this.#refreshRotatingConfigApiKey(provider);
		if (this.#customProviderApiKeyEnvNames.has(provider) && !this.#runtimeProviderCredentialInstalled.has(provider))
			this.#refreshRotatingConfigApiKey(provider, true);
	}

	/**
	 * Whether a stored credential row satisfies this model's origin and credential
	 * constraints, ignoring temporary backoff. Does not resolve credentials.
	 */
	isCredentialRowSelectableForModel(model: Model<Api>, rowId: number, sessionId?: string): boolean {
		const baseUrl = this.#credentialBaseUrlForProvider(model.provider, modelCredentialBaseUrl(model), sessionId, {
			kind: "id",
			value: String(rowId),
		});
		return this.authStorage.isCredentialRowSelectable(model.provider, rowId, { baseUrl });
	}

	/** Get a model API key together with the stored row that resolved it, when any. */
	async getApiKeyWithCredentialRowId(
		model: Model<Api>,
		sessionId?: string,
		options: {
			credentialSelector?: AuthCredentialSelector;
			preferredCredentialSelector?: AuthCredentialSelector;
			signal?: AbortSignal;
		} = {},
	): Promise<{ apiKey: string | undefined; credentialRowId: number | undefined }> {
		this.#refreshRotatingConfigApiKey(model.provider);
		let credentialRowId: number | undefined;
		const apiKey = await this.#getApiKeyOrNoAuth(model.provider, async () => {
			const resolved = await this.authStorage.getApiKeyWithCredentialRowId(model.provider, sessionId, {
				baseUrl: this.#credentialBaseUrlForProvider(
					model.provider,
					modelCredentialBaseUrl(model),
					sessionId,
					options.credentialSelector,
				),
				modelId: model.id,
				credentialSelector: options.credentialSelector,
				preferredCredentialSelector: options.preferredCredentialSelector,
				owner: this.#authStorageConfigOwner,
				signal: options.signal,
			});
			credentialRowId = isVllmNoAuthToken(model.provider, resolved.apiKey) ? undefined : resolved.credentialRowId;
			return resolved.apiKey;
		});
		if (apiKey === kNoAuth) credentialRowId = undefined;
		this.#applyEffectiveAuthHeader(model, apiKey);
		return { apiKey, credentialRowId };
	}

	/**
	 * Whether the registry renders a generated `Authorization` into `model`.
	 *
	 * True when the model already carries a registry-generated `Authorization`, or
	 * when its provider enables `authHeader` and the model has no `Authorization`
	 * of its own. A caller-owned `Authorization` is preserved by
	 * {@link getRequestHeaders}, so such a model is never rewritten.
	 *
	 * Only such models need a request-local copy before dispatch; every other model
	 * is sent as-is, so provider handles whose identity or prototype carries state
	 * (for example a MockModel) reach their stream function unchanged.
	 */
	rendersAuthHeader(model: Model<Api>): boolean {
		const headers = (model.headers ?? {}) as Record<string, string> & { [GENERATED_AUTH_HEADER]?: string };
		if (this.#generatedAuthHeaders.has(model) || typeof headers[GENERATED_AUTH_HEADER] === "string") return true;
		return this.#authHeaderSetting(model.provider) === true && headerValue(headers, "Authorization") === undefined;
	}

	/**
	 * Headers for one request, detached from the shared model that produced them.
	 *
	 * With `authHeader: true` the registry renders the resolved credential into the
	 * model object a lookup received. Concurrent lookups for the same live model
	 * therefore overwrite each other's generated `Authorization` after a request has
	 * already resolved its key. Callers that send a request build a request-local
	 * model from this method instead: the source's generated-header ownership is
	 * copied to a private clone, `#applyEffectiveAuthHeader` rewrites only that clone,
	 * and the returned headers carry no state shared with `model`.
	 */
	getRequestHeaders(model: Model<Api>, apiKey: string | undefined): Record<string, string> | undefined {
		const requestModel: Model<Api> = {
			...model,
			headers: model.headers ? { ...model.headers } : undefined,
		};
		// Ownership of a generated Authorization lives in a WeakMap keyed by the exact
		// model object, so the clone must inherit it or its own generated header would
		// look like an explicit caller header on the next rewrite.
		const generated = this.#generatedAuthHeaders.get(model);
		if (generated !== undefined) this.#generatedAuthHeaders.set(requestModel, { ...generated });
		this.#applyEffectiveAuthHeader(requestModel, apiKey);
		return requestModel.headers;
	}

	/**
	 * Get API key for a provider (e.g., "openai").
	 */
	async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		baseUrl?: string,
		options: {
			credentialSelector?: AuthCredentialSelector;
			preferredCredentialSelector?: AuthCredentialSelector;
			signal?: AbortSignal;
			/** @internal Evidence checks must not publish a session credential on shared models. */
			applyAuthHeaders?: boolean;
		} = {},
	): Promise<string | undefined> {
		this.#refreshRotatingConfigApiKey(provider);
		const apiKey = await this.#getApiKeyOrNoAuth(provider, () =>
			this.authStorage.getApiKey(provider, sessionId, {
				baseUrl: this.#credentialBaseUrlForProvider(
					provider,
					baseUrl ??
						this.getCredentialBaseUrl(provider, {
							sessionId,
							credentialSelector: options.credentialSelector,
						}),
					sessionId,
					options.credentialSelector,
				),
				credentialSelector: options.credentialSelector,
				preferredCredentialSelector: options.preferredCredentialSelector,
				owner: this.#authStorageConfigOwner,
				signal: options.signal,
			}),
		);
		if (options.applyAuthHeaders !== false) this.#applyProviderAuthHeaders(provider, apiKey);
		return apiKey;
	}

	/** Get a provider API key together with the stored row that resolved it, when any. */
	async getApiKeyForProviderWithCredentialRowId(
		provider: string,
		sessionId?: string,
		baseUrl?: string,
		options: {
			credentialSelector?: AuthCredentialSelector;
			preferredCredentialSelector?: AuthCredentialSelector;
			signal?: AbortSignal;
		} = {},
	): Promise<{ apiKey: string | undefined; credentialRowId: number | undefined }> {
		this.#refreshRotatingConfigApiKey(provider);
		let credentialRowId: number | undefined;
		const apiKey = await this.#getApiKeyOrNoAuth(provider, async () => {
			const resolved = await this.authStorage.getApiKeyWithCredentialRowId(provider, sessionId, {
				baseUrl: this.#credentialBaseUrlForProvider(
					provider,
					baseUrl ??
						this.getCredentialBaseUrl(provider, {
							sessionId,
							credentialSelector: options.credentialSelector,
						}),
					sessionId,
					options.credentialSelector,
				),
				credentialSelector: options.credentialSelector,
				preferredCredentialSelector: options.preferredCredentialSelector,
				owner: this.#authStorageConfigOwner,
				signal: options.signal,
			});
			credentialRowId = isVllmNoAuthToken(provider, resolved.apiKey) ? undefined : resolved.credentialRowId;
			return resolved.apiKey;
		});
		if (apiKey === kNoAuth) credentialRowId = undefined;
		this.#applyProviderAuthHeaders(provider, apiKey);
		return { apiKey, credentialRowId };
	}

	#applyProviderAuthHeaders(provider: string, apiKey: string | undefined): void {
		if (
			this.#runtimeProviderAuthHeaders.get(provider) !== true &&
			this.#customProviderAuthHeaders.get(provider) !== true
		) {
			return;
		}
		for (const model of this.#models) {
			if (model.provider === provider) this.#applyEffectiveAuthHeader(model, apiKey);
		}
	}

	/**
	 * Check credential availability without resolving keys or refreshing OAuth tokens. With
	 * `destination`, a stored credential counts only when it applies to that address.
	 */
	hasUsableAuthForProvider(
		provider: string,
		sessionId?: string,
		destination?: { baseUrl: string | undefined },
	): boolean {
		// Profile reads must observe rotation without installing or removing an override.
		if (!destination) this.#refreshRotatingConfigApiKey(provider);
		const configOverridePresent = destination ? this.#passiveConfigOverridePresence(provider) : undefined;
		return this.authStorage.hasUsableAuth(provider, {
			owner: this.#authStorageConfigOwner,
			sessionId,
			...(configOverridePresent !== undefined ? { configOverridePresent } : {}),
			...(destination ? { baseUrl: destination.baseUrl } : {}),
		});
	}

	/** @internal Whether this registry is an unpublished staged reload candidate. */
	isStagedReloadCandidate(): boolean {
		return this.#stagedReloadCandidate;
	}

	#refreshRotatingConfigApiKey(provider: string, forceStatic = false): void {
		const runtimeOwned = !forceStatic && this.#runtimeProviderApiKeys.has(provider);
		const envName = runtimeOwned
			? this.#runtimeProviderApiKeyEnvNames.get(provider)
			: this.#customProviderApiKeyEnvNames.get(provider);
		if (!envName) return;
		const resolved = $rotatingCredentialEnv(envName);
		if (resolved !== undefined && this.authStorage.hasAnyCredentialPin(provider)) return;
		const previous = runtimeOwned
			? this.#runtimeProviderResolvedApiKeys.get(provider)
			: this.#customProviderApiKeys.get(provider);
		if (resolved === previous && (!runtimeOwned || this.#runtimeProviderCredentialInstalled.has(provider))) return;
		if (resolved === undefined) {
			if (runtimeOwned) {
				if (!this.#runtimeProviderCredentialInstalled.has(provider)) return;
				this.#runtimeProviderCredentialInstalled.delete(provider);
				this.#staticModelsLoaded = false;
				this.#reloadStaticModels();
				return;
			}
			this.#customProviderApiKeys.delete(provider);
			this.#removeOwnedConfigApiKey(provider);
		} else {
			this.#customProviderApiKeys.set(provider, resolved);
			if (runtimeOwned) {
				this.#runtimeProviderResolvedApiKeys.set(provider, resolved);
				this.#runtimeProviderCredentialInstalled.add(provider);
			}
			if (runtimeOwned) {
				this.#setOwnedConfigApiKey(provider, resolved, false, "runtime");
			} else {
				this.#setOwnedConfigApiKey(provider, resolved, true);
			}
		}
		const authHeader =
			this.#runtimeProviderAuthHeaders.get(provider) ?? this.#customProviderAuthHeaders.get(provider);
		const runtimeOverride = this.#runtimeProviderOverrides.get(provider);
		if (runtimeOverride) this.#runtimeProviderOverrides.set(provider, { ...runtimeOverride, apiKey: resolved ?? "" });
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.map(overlay => {
			if (overlay.provider !== provider) return overlay;
			const headers = { ...(overlay.headers ?? {}) } as Record<string, string> & {
				[GENERATED_AUTH_HEADER]?: string;
			};
			const generated = headers[GENERATED_AUTH_HEADER];
			const hadAuthorization = headerValue(headers, "Authorization") !== undefined;
			const ownsAuthorization = ownsOnlyGeneratedAuthorization(headers, generated);
			if (ownsAuthorization) deleteHeaderCaseInsensitive(headers, "Authorization");
			else if (typeof generated === "string") deleteAuthorizationValue(headers, generated);
			delete headers[GENERATED_AUTH_HEADER];
			if (authHeader === true && resolved && (ownsAuthorization || !hadAuthorization)) {
				headers.Authorization = `Bearer ${resolved}`;
				headers[GENERATED_AUTH_HEADER] = `Bearer ${resolved}`;
			}
			return { ...overlay, headers };
		});
		if (authHeader === true) this.#generatedAuthHeaderProviders.add(provider);
		if (authHeader !== true && !this.#generatedAuthHeaderProviders.has(provider)) return;
		for (const model of this.#models) {
			if (model.provider !== provider) continue;
			const headers = { ...(model.headers ?? {}) } as Record<string, string> & {
				[GENERATED_AUTH_HEADER]?: string;
			};
			const generated =
				this.#generatedAuthHeaders.get(model) ??
				(typeof headers[GENERATED_AUTH_HEADER] === "string"
					? { authorization: headers[GENERATED_AUTH_HEADER] }
					: undefined);
			const hadAuthorization = headerValue(headers, "Authorization") !== undefined;
			const ownsAuthorization = ownsOnlyGeneratedAuthorization(headers, generated?.authorization);
			if (ownsAuthorization) deleteHeaderCaseInsensitive(headers, "Authorization");
			else if (generated?.authorization) deleteAuthorizationValue(headers, generated.authorization);
			if (generated?.apiKey === headers["X-Api-Key"]) delete headers["X-Api-Key"];
			delete headers[GENERATED_AUTH_HEADER];
			model.headers =
				authHeader === true && resolved && (ownsAuthorization || !hadAuthorization)
					? { ...headers, Authorization: `Bearer ${resolved}`, [GENERATED_AUTH_HEADER]: `Bearer ${resolved}` }
					: headers;
			if (authHeader === true && resolved && (ownsAuthorization || !hadAuthorization))
				this.#generatedAuthHeaders.set(model, { authorization: model.headers.Authorization });
		}
		this.#invalidateCanonicalIndex();
	}

	#applyEffectiveAuthHeader(model: Model<Api>, apiKey: string | undefined): void {
		const authHeader = this.#authHeaderSetting(model.provider);
		if (authHeader === true) this.#generatedAuthHeaderProviders.add(model.provider);
		const headers = { ...(model.headers ?? {}) } as Record<string, string> & {
			[GENERATED_AUTH_HEADER]?: string;
		};
		const generated =
			this.#generatedAuthHeaders.get(model) ??
			(typeof headers[GENERATED_AUTH_HEADER] === "string"
				? { authorization: headers[GENERATED_AUTH_HEADER] }
				: undefined);
		const hadAuthorization = headerValue(headers, "Authorization") !== undefined;
		const ownsAuthorization = ownsOnlyGeneratedAuthorization(headers, generated?.authorization);
		if (authHeader !== true && generated === undefined && !this.#generatedAuthHeaderProviders.has(model.provider))
			return;
		if (ownsAuthorization) deleteHeaderCaseInsensitive(headers, "Authorization");
		else if (generated?.authorization) deleteAuthorizationValue(headers, generated.authorization);
		if (generated?.apiKey === headers["X-Api-Key"]) delete headers["X-Api-Key"];
		delete headers[GENERATED_AUTH_HEADER];
		model.headers =
			authHeader === true && apiKey && apiKey !== kNoAuth && (ownsAuthorization || !hadAuthorization)
				? { ...headers, Authorization: `Bearer ${apiKey}`, [GENERATED_AUTH_HEADER]: `Bearer ${apiKey}` }
				: headers;
		if (authHeader === true && apiKey && apiKey !== kNoAuth && (ownsAuthorization || !hadAuthorization)) {
			this.#generatedAuthHeaders.set(model, { authorization: model.headers.Authorization });
		}
	}

	#authHeaderSetting(provider: string): boolean | undefined {
		const runtimeCredentialRevoked =
			this.#runtimeProviderApiKeys.has(provider) && !this.#runtimeProviderCredentialInstalled.has(provider);
		return runtimeCredentialRevoked
			? this.#customProviderAuthHeaders.get(provider)
			: (this.#runtimeProviderAuthHeaders.get(provider) ?? this.#customProviderAuthHeaders.get(provider));
	}

	/**
	 * Key behind the provider's published discovery evidence, reused by offline reloads.
	 *
	 * Unpinned discovery peeks rotate through a provider's stored credentials, and the
	 * evidence generation is credential-sensitive. An offline reload sends no request,
	 * so peeking the next account only made the cached catalog look like another
	 * account's and dropped the models the previous refresh had just published (with
	 * two OAuth accounts, every other `/model` open). Reuse the published key only while
	 * it is still a stored, unexpired credential and its evidence generation still
	 * matches. Runtime/config overrides and any credential pin for the provider (runtime,
	 * session or unavailable) always take the normal peek, and online refreshes keep
	 * rotating.
	 */
	#offlineDiscoveryEvidenceKey(provider: string): string | undefined {
		// Same config-credential sync the peek path runs, so an `apiKeyEnv` that became
		// set since the last refresh is installed instead of hidden behind the reuse.
		this.#refreshRotatingConfigApiKey(provider);
		if (
			this.authStorage.hasRuntimeApiKey(provider) ||
			this.authStorage.hasConfigApiKey(provider, this.#authStorageConfigOwner) ||
			// Any pin (runtime selector, session selector or unavailable pin) can make the
			// published evidence another scope's account: a session set to AUTO masks a
			// runtime selector and may resolve a different account than the one that
			// published. Only fully unpinned providers reuse.
			this.authStorage.hasAnyCredentialPin(provider)
		) {
			return undefined;
		}
		const evidence = this.#descriptorDiscoveryEvidence.get(provider);
		const apiKey = this.#providerEvidenceApiKeys.get(provider);
		if (evidence === undefined || apiKey === undefined) return undefined;
		if (!this.authStorage.hasStoredCredentialKey(provider, apiKey)) return undefined;
		try {
			return evidence.authGeneration === this.#getProviderEvidenceGeneration(provider, apiKey) ? apiKey : undefined;
		} catch {
			return undefined;
		}
	}

	async #peekApiKeyForProvider(
		provider: string,
		options: {
			ignoreCredentiallessFallback?: boolean;
			refreshOAuth?: boolean;
			baseUrl?: string;
			credentialSessionId?: string;
			credentialRowId?: number;
		} = {},
	): Promise<string | undefined> {
		this.#refreshRotatingConfigApiKey(provider);
		if (!options.ignoreCredentiallessFallback && this.#isCredentiallessProvider(provider)) {
			return kNoAuth;
		}
		try {
			this.authStorage.getProviderEvidenceGeneration(provider, undefined, this.#authStorageConfigOwner);
		} catch {
			return undefined;
		}
		// A pool peek ignores AUTO affinity. Resolve in the session scope so normal
		// override precedence and origin checks apply without pinning a previous row.
		const credentialRowId = options.credentialRowId;
		if (
			options.refreshOAuth &&
			(this.authStorage.hasOAuth(provider) ||
				this.authStorage.hasSessionCredentialAuto(provider, options.credentialSessionId))
		) {
			return this.authStorage.getApiKey(provider, options.credentialSessionId, {
				baseUrl: options.baseUrl,
				owner: this.#authStorageConfigOwner,
				...(credentialRowId !== undefined
					? { credentialSelector: { kind: "id" as const, value: String(credentialRowId) } }
					: {}),
			});
		}
		const peekOptions = {
			baseUrl: options.baseUrl,
			owner: this.#authStorageConfigOwner,
			sessionId: options.credentialSessionId,
			...(credentialRowId !== undefined
				? { credentialSelector: { kind: "id" as const, value: String(credentialRowId) } }
				: {}),
		};
		return options.ignoreCredentiallessFallback
			? this.authStorage.peekApiKey(provider, peekOptions)
			: this.#getApiKeyOrNoAuth(provider, () => this.authStorage.peekApiKey(provider, peekOptions));
	}

	/**
	 * Check if a model is using OAuth credentials (subscription).
	 */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.hasOAuth(model.provider);
	}

	/** Effective dispatch kind, including this registry's config and runtime key overrides. */
	getSessionCredentialType(provider: string, sessionId?: string): "api_key" | "oauth" | undefined {
		if (
			this.authStorage.hasRuntimeApiKey(provider) ||
			this.authStorage.hasConfigApiKey(provider, this.#authStorageConfigOwner)
		)
			return "api_key";
		return this.authStorage.getSessionCredentialType(provider, sessionId);
	}

	#clearDescriptorDiscoveryEvidence(providerName: string): void {
		this.#descriptorDiscoveryGenerations.set(
			providerName,
			(this.#descriptorDiscoveryGenerations.get(providerName) ?? 0) + 1,
		);
		this.#descriptorDiscoveryEvidence.delete(providerName);
		this.#descriptorFetchResults.delete(providerName);
		this.#configuredDiscoveryEvidence.delete(providerName);
		this.#discoveryManager.invalidate(providerName);
	}

	#clearRuntimeProviderState(providerName: string): void {
		this.#runtimeProviderApiKeys.delete(providerName);
		this.#runtimeProviderResolvedApiKeys.delete(providerName);
		this.#runtimeProviderCredentialInstalled.delete(providerName);
		this.#runtimeProviderApiKeyEnvNames.delete(providerName);
		this.#runtimeProviderOverrides.delete(providerName);
		this.#runtimeProviderAuthHeaders.delete(providerName);
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		this.#removeOwnedConfigApiKey(providerName);
		this.#clearDescriptorDiscoveryEvidence(providerName);
		const circuitPrefix = `${providerName}/`;
		for (const key of this.#selectorCircuits.keys()) {
			if (key.startsWith(circuitPrefix)) this.#selectorCircuits.delete(key);
		}
	}

	/**
	 * Remove custom API/OAuth registrations for a specific extension source.
	 */
	clearSourceRegistrations(sourceId: string): void {
		this.#catalogRefreshGeneration++;
		unregisterCustomApis(sourceId);
		unregisterOAuthProviders(sourceId);
		const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
		if (!sourceProviders || sourceProviders.size === 0) {
			return;
		}
		this.#runtimeProvidersBySource.delete(sourceId);
		const clearedProviders = new Set<string>();
		for (const providerName of sourceProviders) {
			if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
				continue;
			}
			this.#runtimeProviderSourceByName.delete(providerName);
			this.#clearRuntimeProviderState(providerName);
			clearedProviders.add(providerName);
		}
		if ([...clearedProviders].some(providerName => this.#hasStaticProviderSource(providerName))) {
			// The registration may have replaced or rebound catalog models; reload restores them.
			this.#lastStaticLoadMtime = null;
			this.#staticModelsLoaded = false;
			this.#reloadStaticModels();
		} else {
			// A purely runtime provider owns every model it contributed. Dropping just those
			// models keeps other providers' discovered models and discovery evidence, which a
			// full static reload would reset. `createAgentSession` clears every active source,
			// so a reload here dropped on-demand discoveries such as `agy` from the registry a
			// subagent shares with its parent.
			for (const providerName of clearedProviders) {
				this.#customProviderApiKeys.delete(providerName);
				this.#customProviderApiKeyEnvNames.delete(providerName);
				this.#customProviderAuthHeaders.delete(providerName);
				this.#providerWebSearchModes.delete(providerName);
				this.#keylessProviders.delete(providerName);
				this.#optionalAuthProviders.delete(providerName);
				this.#credentiallessAuthFallbackProviders.delete(providerName);
			}
			this.#models = this.#models.filter(model => !clearedProviders.has(model.provider));
			this.#rebuildProviderActivity();
		}
		this.#invalidateCanonicalIndex();
	}

	/**
	 * Whether a provider (or the storage provider its credentials alias to) has catalog
	 * models or config outside runtime registrations: bundled, models.yml, or discovery.
	 */
	#hasStaticProviderSource(provider: string): boolean {
		const bundledProviders = new Set<string>(getBundledProviders());
		return [provider, resolveOAuthStorageProvider(provider)].some(
			candidate =>
				isKnownProvider(candidate) ||
				bundledProviders.has(candidate) ||
				this.#configuredProviderIds.has(candidate) ||
				this.#discoveryManager.providerIds().has(candidate),
		);
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		const activeSources = new Set(activeSourceIds);
		for (const sourceId of this.#registeredProviderSources) {
			if (activeSources.has(sourceId)) {
				continue;
			}
			this.clearSourceRegistrations(sourceId);
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		this.#catalogRefreshGeneration++;
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		validateProviderConfiguration(
			providerName,
			{
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				api: config.api,
				oauthConfigured: Boolean(config.oauth),
				compat: config.compat,
				requestTransform: config.requestTransform,
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);
		this.#clearDescriptorDiscoveryEvidence(providerName);
		this.#rebuildProviderActivity();

		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}
		let sourceHandoff = false;
		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
				this.#clearRuntimeProviderState(providerName);
				sourceHandoff = true;
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}
		if (sourceHandoff) {
			this.#lastStaticLoadMtime = null;
			this.#staticModelsLoaded = false;
			this.#reloadStaticModels();
			if (config.authHeader !== undefined) this.#runtimeProviderAuthHeaders.set(providerName, config.authHeader);
		}
		if (config.authHeader !== undefined) {
			if (config.authHeader === false) {
				this.#runtimeModelOverlays = this.#runtimeModelOverlays.map(overlay => {
					if (overlay.provider !== providerName) return overlay;
					const headers = { ...(overlay.headers ?? {}) } as Record<string, string> & {
						[GENERATED_AUTH_HEADER]?: string;
					};
					const generated = headers[GENERATED_AUTH_HEADER];
					if (typeof generated === "string" && headers.Authorization === generated) delete headers.Authorization;
					delete headers[GENERATED_AUTH_HEADER];
					return { ...overlay, headers };
				});
			}
			this.#runtimeProviderAuthHeaders.set(providerName, config.authHeader);
			if (config.authHeader === true) this.#generatedAuthHeaderProviders.add(providerName);
		}

		if (config.apiKey) {
			const resolved = resolveApiKeyConfig(config.apiKey);
			if (!resolved) return;
			if (Bun.env[config.apiKey] !== undefined) this.#runtimeProviderApiKeyEnvNames.set(providerName, config.apiKey);
			else this.#runtimeProviderApiKeyEnvNames.delete(providerName);
			this.#customProviderApiKeys.set(providerName, resolved);
			// Persist runtime API keys so they survive #reloadStaticModels() cycles
			this.#runtimeProviderApiKeys.set(providerName, config.apiKey);
			this.#runtimeProviderResolvedApiKeys.set(providerName, resolved);
			this.#runtimeProviderCredentialInstalled.add(providerName);
			if (config.authHeader !== undefined) this.#runtimeProviderAuthHeaders.set(providerName, config.authHeader);
			this.#setOwnedConfigApiKey(providerName, resolved, false, "runtime");
		}
		if (config.oauth && !config.apiKey && this.#runtimeProviderApiKeys.has(providerName)) {
			const previousApiKey = this.#runtimeProviderResolvedApiKeys.get(providerName);
			this.#runtimeProviderApiKeys.delete(providerName);
			this.#runtimeProviderResolvedApiKeys.delete(providerName);
			this.#runtimeProviderCredentialInstalled.delete(providerName);
			this.#runtimeProviderApiKeyEnvNames.delete(providerName);
			this.#runtimeProviderAuthHeaders.delete(providerName);
			this.#customProviderApiKeys.delete(providerName);
			this.#removeOwnedConfigApiKey(providerName);
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.map(overlay => {
				if (overlay.provider !== providerName) return overlay;
				const headers = { ...(overlay.headers ?? {}) } as Record<string, string> & {
					[GENERATED_AUTH_HEADER]?: string;
				};
				const generated = headers[GENERATED_AUTH_HEADER];
				for (const key of Object.keys(headers)) {
					if (key.toLowerCase() !== "authorization") continue;
					const value = headers[key];
					if (
						(typeof generated === "string" && value === generated) ||
						(previousApiKey !== undefined && value === `Bearer ${previousApiKey}`) ||
						(previousApiKey === undefined && value.startsWith("Bearer "))
					)
						delete headers[key];
				}
				delete headers[GENERATED_AUTH_HEADER];
				return { ...overlay, headers };
			});
			const previousOverride = this.#runtimeProviderOverrides.get(providerName);
			if (previousOverride) {
				const headers = { ...(previousOverride.headers ?? {}) };
				for (const key of Object.keys(headers)) {
					if (key.toLowerCase() !== "authorization") continue;
					const value = headers[key];
					if (
						(previousApiKey !== undefined && value === `Bearer ${previousApiKey}`) ||
						(previousApiKey === undefined && value.startsWith("Bearer "))
					)
						delete headers[key];
				}
				this.#runtimeProviderOverrides.set(providerName, {
					...previousOverride,
					apiKey: "",
					authHeader: undefined,
					isOAuth: true,
					headers,
				});
			}
			this.#staticModelsLoaded = false;
			this.#reloadStaticModels();
			if (config.authHeader !== undefined) this.#runtimeProviderAuthHeaders.set(providerName, config.authHeader);
		}

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					config.api,
					config.headers,
					config.apiKey ? resolveApiKeyConfig(config.apiKey) : undefined,
					config.authHeader,
					config.compat,
					config.requestTransform,
					undefined,
					undefined,
					config.transport,
					modelDef as CustomModelDefinitionLike,
				);
				if (!overlay) {
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
				}
				newOverlays.push(overlay);
			}
			// Store as runtime overlays so they survive #reloadStaticModels()
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(m => m.provider !== providerName);
			this.#runtimeModelOverlays.push(...newOverlays);

			// Also update #models immediately for the current cycle
			const nextModels = this.#models.filter(m => m.provider !== providerName);
			for (const overlay of newOverlays) {
				nextModels.push(finalizeCustomModel(overlay, { useDefaults: true }));
			}
			if (
				config.baseUrl ||
				config.headers ||
				config.apiKey ||
				config.authHeader !== undefined ||
				config.compat !== undefined ||
				config.requestTransform !== undefined ||
				config.transport !== undefined
			) {
				this.#runtimeProviderOverrides.set(
					providerName,
					this.#mergeProviderOverride(this.#runtimeProviderOverrides.get(providerName), {
						api: config.api,
						baseUrl: this.#runtimeProviderOverrides.get(providerName)?.baseUrl ?? config.baseUrl,
						headers: config.headers,
						apiKey: config.apiKey ? resolveApiKeyConfig(config.apiKey) : undefined,
						authHeader: config.authHeader,
						compat: config.compat,
						requestTransform: config.requestTransform,
						transport: config.transport,
					}),
				);
			}
			const runtimeTransportOverride = this.#runtimeProviderOverrides.get(providerName);
			const withRuntimeTransportOverride = runtimeTransportOverride
				? nextModels.map(model => {
						if (model.provider !== providerName) return model;
						return this.#applyRuntimeProviderOverride(model, runtimeTransportOverride);
					})
				: nextModels;
			const withModelOverrides = this.#applyProviderModelOverrides(providerName, withRuntimeTransportOverride);

			if (config.oauth?.modifyModels) {
				const credential = this.authStorage.getOAuthCredential(providerName, undefined, {
					baseUrl: config.baseUrl,
					owner: this.#authStorageConfigOwner,
				});
				if (credential) {
					this.#models = this.#finalizeModels(config.oauth.modifyModels(withModelOverrides, credential));
					this.#invalidateCanonicalIndex();
					this.#rebuildProviderActivity();
					return;
				}
			}

			this.#models = this.#finalizeModels(withModelOverrides);
			this.#invalidateCanonicalIndex();
			this.#rebuildProviderActivity();
			return;
		}

		if (
			config.baseUrl ||
			config.headers ||
			config.apiKey ||
			config.authHeader !== undefined ||
			config.compat !== undefined ||
			config.requestTransform !== undefined ||
			config.transport !== undefined
		) {
			const transportOverride = {
				api: config.api,
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey ? resolveApiKeyConfig(config.apiKey) : undefined,
				authHeader: config.authHeader,
				compat: config.compat,
				requestTransform: config.requestTransform,
				transport: config.transport,
			};
			const nextRuntimeOverride = this.#mergeProviderOverride(
				this.#runtimeProviderOverrides.get(providerName),
				transportOverride,
			);
			this.#runtimeProviderOverrides.set(providerName, nextRuntimeOverride);
			this.#models = this.#models.map(m => {
				if (m.provider !== providerName) return m;
				return this.#applyRuntimeProviderOverride(m, transportOverride);
			});
			if (config.authHeader === false) {
				for (const model of this.#models) {
					if (model.provider === providerName) this.#applyEffectiveAuthHeader(model, undefined);
				}
			}
			this.#invalidateCanonicalIndex();
			this.#rebuildProviderActivity();
		}
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp.
	 */
	suppressSelector(selector: string, untilMs: number): void {
		this.#suppressedSelectors.set(normalizeSuppressedSelector(selector), untilMs);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		const normalizedSelector = normalizeSuppressedSelector(selector);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return false;
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return false;
		}
		return true;
	}

	/**
	 * Open the fallback-chain circuit for a selector after it failed out of a
	 * managed chain. Consecutive opens without an intervening success double the
	 * cooldown up to `maxCooldownMs`. A provider Retry-After instant (`retryAt`)
	 * is authoritative and replaces the local cooldown window. Returns the instant
	 * the circuit half-opens.
	 */
	openSelectorCircuit(selector: string, baseCooldownMs: number, maxCooldownMs: number, retryAt?: number): number {
		const key = normalizeSuppressedSelector(selector);
		const consecutiveOpens = (this.#selectorCircuits.get(key)?.consecutiveOpens ?? 0) + 1;
		const cooldownMs = Math.min(
			baseCooldownMs * 2 ** (consecutiveOpens - 1),
			Math.max(baseCooldownMs, maxCooldownMs),
		);
		const openUntil = retryAt ?? Date.now() + cooldownMs;
		this.#selectorCircuits.set(key, { openUntil, consecutiveOpens, cooldownMs, probe: undefined });
		return openUntil;
	}

	/**
	 * Whether chain resolution must skip a selector. It is skipped while its
	 * circuit cools down, and while half-open once another owner holds the probe
	 * lease. Passing `probeOwner` atomically claims the half-open probe for that
	 * owner (re-admitting the same owner), so exactly one session probes a
	 * recovered entry at a time; omit it for read-only availability checks.
	 */
	isSelectorCircuitOpen(selector: string, probeOwner?: string): boolean {
		const circuit = this.#selectorCircuits.get(normalizeSuppressedSelector(selector));
		if (!circuit) return false;
		const now = Date.now();
		if (circuit.openUntil > now) return true;
		const probe = circuit.probe;
		if (probe && probe.leaseUntil > now && probe.owner !== probeOwner) return true;
		if (probeOwner !== undefined) {
			circuit.probe = { owner: probeOwner, leaseUntil: now + Math.max(circuit.cooldownMs, 30_000) };
		}
		return false;
	}

	/** Whether a selector's cooldown elapsed with no live probe lease (half-open, probe available). */
	isSelectorCircuitHalfOpen(selector: string): boolean {
		const circuit = this.#selectorCircuits.get(normalizeSuppressedSelector(selector));
		const now = Date.now();
		return circuit !== undefined && circuit.openUntil <= now && !(circuit.probe && circuit.probe.leaseUntil > now);
	}

	/** Close a selector's circuit after an accepted response, resetting its escalation. */
	closeSelectorCircuit(selector: string): void {
		this.#selectorCircuits.delete(normalizeSuppressedSelector(selector));
	}

	/** Return whether a selector has an active, expired, or no rate-limit suppression. */
	getSelectorSuppressionStatus(selector: string): "active" | "expired" | "none" {
		const normalizedSelector = normalizeSuppressedSelector(selector);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return "none";
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return "expired";
		}
		return "active";
	}
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	requestTransform?: ModelRequestTransform;
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	oauth?: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
		getApiKey?(credentials: OAuthCredentials): string;
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		baseUrl?: string;
		reasoning: boolean;
		thinking?: ThinkingConfig;
		input: Model<Api>["input"];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
		compat?: Model<Api>["compat"];
		requestTransform?: ModelRequestTransform;
		wireModelId?: string;
		contextPromotionTarget?: string;
		premiumMultiplier?: number;
	}>;
}
