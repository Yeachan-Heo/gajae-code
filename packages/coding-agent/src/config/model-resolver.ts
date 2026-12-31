/**
 * Model resolution, scoping, and initial selection
 */

import { ThinkingLevel } from "@gajae-code/agent-core";
import {
	type Api,
	DEFAULT_MODEL_PER_PROVIDER,
	IMAGE_ONLY_CHAT_MESSAGE,
	isImageOnlyModel,
	type KnownProvider,
	type Model,
	modelsAreEqual,
} from "@gajae-code/ai/core";
import { logger } from "@gajae-code/utils";
import chalk from "chalk";
import { parseThinkingLevel, resolveThinkingLevelForModel, splitSelectorThinkingSuffix } from "../thinking";
import { isAuthenticatedOrKeyless } from "./model-auth";
import { compareEquivalentModelVariants, getFinalSlashSegmentAliasKey } from "./model-equivalence";
import { type ModelProfileDefinition, PROXY_ROUTABLE_PROVIDER_IDS } from "./model-profiles";
import { MODEL_ROLE_IDS, type ModelRegistry, type ModelRole } from "./model-registry";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "./model-selector-value";
import { parseModelString } from "./model-string";
import type { Settings } from "./settings";

/** Default model IDs for each known provider */
export const defaultModelPerProvider: Record<KnownProvider, string> = DEFAULT_MODEL_PER_PROVIDER;

/**
 * Cursor's current RPC transport executes its exec protocol while streaming and
 * has no client-side tool-call mode. Managed fallback attempts must not enable
 * that irreversible path.
 */
export function managedCursorFallbackUnavailableReason(model: Model<Api>, selector: string): string | undefined {
	if (model.api !== "cursor-agent") return undefined;
	return `Cursor model ${selector} requires provider-side tool execution and cannot be used in a retryable fallback chain`;
}

export interface ScopedModelSelection {
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel?: boolean;
}

export interface ScopedModel extends ScopedModelSelection {
	explicitThinkingLevel: boolean;
}

export type { SelectorThinkingSuffix } from "../thinking";
export { splitSelectorThinkingSuffix } from "../thinking";
export { parseModelString } from "./model-string";

export function resolveStartupModelRefreshSelectors(
	options: {
		model?: string;
		provider?: string;
		credential?: string;
		continue?: boolean;
		resume?: string | boolean;
		hasStartupProfile: boolean;
	},
	settings: ModelRoleSettings,
): ModelSelectorValue | undefined {
	if (options.credential) return undefined;
	if (options.model) {
		return options.provider && !options.model.toLowerCase().startsWith(`${options.provider.toLowerCase()}/`)
			? `${options.provider}/${options.model}`
			: options.model;
	}
	if (options.hasStartupProfile) return undefined;
	if (options.continue || options.resume) return undefined;
	return resolveConfiguredModelPatterns(settings.getModelRole("default"), settings);
}

export async function refreshMissingQualifiedModelProviders(
	selectors: ModelSelectorValue | undefined,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getRefreshableProviders" | "refreshProvider">,
	credentialSessionId?: string,
	/** Checked synchronously before each selector; `true` stops before starting another refresh. */
	shouldStop?: () => boolean,
): Promise<boolean> {
	const refreshedProviders = new Set<string>();
	for (const selector of normalizeModelSelectorValue(selectors)) {
		if (shouldStop?.()) break;
		const parsedSelector = parseModelString(selector);
		if (!parsedSelector) continue;
		const provider = modelRegistry
			.getRefreshableProviders()
			.find(candidate => candidate.toLowerCase() === parsedSelector.provider.toLowerCase());
		if (!provider || refreshedProviders.has(provider)) continue;
		const availableModels = modelRegistry.getAvailable(credentialSessionId);
		const rawModelId = selector.slice(selector.indexOf("/") + 1);
		if (
			resolveProviderModelReference(provider, rawModelId, availableModels) ||
			resolveProviderModelReference(provider, parsedSelector.id, availableModels)
		)
			continue;

		if (credentialSessionId === undefined) {
			await modelRegistry.refreshProvider(provider, "online-if-uncached");
		} else {
			await modelRegistry.refreshProvider(provider, "online-if-uncached", credentialSessionId);
		}
		refreshedProviders.add(provider);
	}
	return refreshedProviders.size > 0;
}

/**
 * Format a model as "provider/modelId" string.
 */
export function formatModelString(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

export function formatModelSelectorValue(selector: string, thinkingLevel: ThinkingLevel | undefined): string {
	return thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit ? `${selector}:${thinkingLevel}` : selector;
}

function getOpenRouterRouteSuffix(modelId: string): { baseId: string; suffix: string } | undefined {
	const colonIdx = modelId.lastIndexOf(":");
	if (colonIdx === -1) {
		return undefined;
	}

	const suffix = modelId.slice(colonIdx + 1).trim();
	if (!suffix || parseThinkingLevel(suffix)) {
		return undefined;
	}

	return { baseId: modelId.slice(0, colonIdx), suffix };
}

function stripOpenRouterDateSuffix(modelId: string): string | undefined {
	const stripped = modelId.replace(/-\d{8}(?=$|:)/i, "");
	return stripped !== modelId ? stripped : undefined;
}

function getOpenRouterFallbackModelIds(modelId: string): string[] {
	const orderedCandidates: string[] = [];
	const queue = [modelId];
	const seen = new Set<string>();

	while (queue.length > 0) {
		const candidate = queue.shift();
		if (!candidate || seen.has(candidate)) {
			continue;
		}
		seen.add(candidate);
		orderedCandidates.push(candidate);

		const routedSuffix = getOpenRouterRouteSuffix(candidate);
		if (routedSuffix) {
			queue.push(routedSuffix.baseId);
		}

		const strippedDate = stripOpenRouterDateSuffix(candidate);
		if (strippedDate) {
			queue.push(strippedDate);
		}
	}

	return orderedCandidates;
}

// Provenance from an OpenRouter route/date-suffix alias clone back to the published catalog row
// it was derived from. ModelRegistry uses this to keep the alias catalog-owned across refreshes.
const resolverAliasSources = new WeakMap<Model<Api>, Model<Api>>();

/** The published source row behind a resolver-created alias clone, if `model` is one. */
export function getResolverAliasSource(model: Model<Api>): Model<Api> | undefined {
	return resolverAliasSources.get(model);
}

function cloneModelWithRequestedId(model: Model<Api>, requestedId: string): Model<Api> {
	const clone: Model<Api> = {
		...model,
		id: requestedId,
		...(model.name === model.id ? { name: requestedId } : {}),
	};
	resolverAliasSources.set(clone, model);
	return clone;
}

const providerModelIndexes = new WeakMap<
	readonly Model<Api>[],
	{ fingerprint: string; models: readonly Model<Api>[]; index: Map<string, Model<Api> | null> }
>();

function modelFingerprint(availableModels: readonly Model<Api>[]): string {
	return availableModels.map(model => `${model.provider}\u0000${model.id}`).join("\u0001");
}

function getProviderModelIndex(availableModels: readonly Model<Api>[]): Map<string, Model<Api> | null> {
	const fingerprint = modelFingerprint(availableModels);
	const cached = providerModelIndexes.get(availableModels);
	if (cached?.fingerprint === fingerprint && cached.models.every((model, index) => model === availableModels[index])) {
		return cached.index;
	}

	const index = new Map<string, Model<Api> | null>();
	for (const m of availableModels) {
		const key = `${m.provider.toLowerCase()}\u0000${m.id.toLowerCase()}`;
		if (index.has(key)) {
			index.set(key, null); // ambiguous sentinel; do not overwrite back
		} else {
			index.set(key, m);
		}
	}
	providerModelIndexes.set(availableModels, { fingerprint, models: [...availableModels], index });

	return index;
}

export function resolveProviderModelReference(
	provider: string,
	modelId: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	const trimmedProvider = provider.trim();
	const trimmedModelId = modelId.trim();
	const normalizedProvider = trimmedProvider.toLowerCase();
	const normalizedModelId = trimmedModelId.toLowerCase();
	if (!normalizedProvider || !normalizedModelId) {
		return undefined;
	}

	// Preserve exact provider/id replacement semantics before case-insensitive
	// ambiguity handling. Custom entries can intentionally replace a bundled
	// model while a differently-cased catalog alias remains present.
	const caseExact = availableModels.find(model => model.provider === trimmedProvider && model.id === trimmedModelId);
	if (caseExact) return caseExact;

	const index = getProviderModelIndex(availableModels);
	const exact = index.get(`${normalizedProvider}\u0000${normalizedModelId}`);
	if (exact === null) {
		return undefined; // ambiguous
	}
	if (exact !== undefined) {
		return exact;
	}

	if (normalizedProvider !== "openrouter") {
		return undefined;
	}

	for (const fallbackId of getOpenRouterFallbackModelIds(modelId).slice(1)) {
		const fallback = index.get(`${normalizedProvider}\u0000${fallbackId.toLowerCase()}`);
		if (fallback === null) {
			return undefined;
		}
		if (fallback !== undefined) {
			return cloneModelWithRequestedId(fallback, modelId);
		}
	}

	return undefined;
}

export interface ModelMatchPreferences {
	/** Most-recently-used model keys (provider/modelId) to prefer when ambiguous. */
	usageOrder?: string[];
	/** Providers to deprioritize when no recent usage is available. */
	deprioritizeProviders?: string[];
}

export type CanonicalModelRegistry = Partial<
	Pick<
		ModelRegistry,
		| "resolveCanonicalModel"
		| "getCanonicalVariants"
		| "getCanonicalId"
		| "seedCanonicalVariant"
		| "resolveModelByLookupAlias"
		| "lookupAliasExists"
		| "clearCanonicalVariant"
	>
>;
export type ModelLookupRegistry = Pick<ModelRegistry, "getAvailable"> & Partial<CanonicalModelRegistry>;
type CliModelRegistry = Pick<ModelRegistry, "getAll"> & Partial<CanonicalModelRegistry>;
type InitialModelRegistry = Pick<ModelRegistry, "getAvailable">;

interface ModelPreferenceContext {
	modelUsageRank: Map<string, number>;
	providerUsageRank: Map<string, number>;
	deprioritizedProviders: Set<string>;
	modelOrder: Map<string, number>;
}

const preferenceContexts = new WeakMap<
	readonly Model<Api>[],
	{
		fingerprint: string;
		models: readonly Model<Api>[];
		cacheKey: string;
		context: ModelPreferenceContext;
	}
>();

function modelPreferenceKey(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`.toLowerCase();
}

function preferenceCacheKey(preferences: ModelMatchPreferences | undefined): string {
	return JSON.stringify([preferences?.usageOrder ?? [], preferences?.deprioritizeProviders ?? ["openrouter"]]);
}

function buildPreferenceContext(
	availableModels: Model<Api>[],
	preferences: ModelMatchPreferences | undefined,
): ModelPreferenceContext {
	const fingerprint = modelFingerprint(availableModels);
	const cacheKey = preferenceCacheKey(preferences);
	const cached = preferenceContexts.get(availableModels);
	if (
		cached?.fingerprint === fingerprint &&
		cached.cacheKey === cacheKey &&
		cached.models.every((model, index) => model === availableModels[index])
	) {
		return cached.context;
	}

	const modelUsageRank = new Map<string, number>();
	const providerUsageRank = new Map<string, number>();
	const usageOrder = preferences?.usageOrder ?? [];
	for (let i = 0; i < usageOrder.length; i += 1) {
		const key = usageOrder[i];
		if (!modelUsageRank.has(key.toLowerCase())) modelUsageRank.set(key.toLowerCase(), i);
		const parsed = parseModelString(key);
		if (parsed && !providerUsageRank.has(parsed.provider.toLowerCase())) {
			providerUsageRank.set(parsed.provider.toLowerCase(), i);
		}
	}

	const deprioritizedProviders = new Set(
		(preferences?.deprioritizeProviders ?? ["openrouter"]).map(provider => provider.toLowerCase()),
	);

	const modelOrder = new Map<string, number>();
	for (let i = 0; i < availableModels.length; i += 1) {
		modelOrder.set(formatModelString(availableModels[i]), i);
	}
	const context = { modelUsageRank, providerUsageRank, deprioritizedProviders, modelOrder };
	preferenceContexts.set(availableModels, {
		fingerprint,
		models: [...availableModels],
		cacheKey,
		context,
	});

	return context;
}

function pickPreferredModel(candidates: Model<Api>[], context: ModelPreferenceContext): Model<Api> {
	if (candidates.length <= 1) return candidates[0];
	return [...candidates].sort((a, b) => {
		const aUsage = context.modelUsageRank.get(modelPreferenceKey(a));
		const bUsage = context.modelUsageRank.get(modelPreferenceKey(b));

		if (aUsage !== undefined || bUsage !== undefined) {
			return (aUsage ?? Number.POSITIVE_INFINITY) - (bUsage ?? Number.POSITIVE_INFINITY);
		}

		const aProviderUsage = context.providerUsageRank.get(a.provider.toLowerCase());
		const bProviderUsage = context.providerUsageRank.get(b.provider.toLowerCase());

		if (aProviderUsage !== undefined || bProviderUsage !== undefined) {
			return (aProviderUsage ?? Number.POSITIVE_INFINITY) - (bProviderUsage ?? Number.POSITIVE_INFINITY);
		}

		const variantRank = compareEquivalentModelVariants(a, b, { finalize: false });
		if (variantRank !== 0) {
			return variantRank;
		}

		const aDeprioritized = context.deprioritizedProviders.has(a.provider.toLowerCase());
		const bDeprioritized = context.deprioritizedProviders.has(b.provider.toLowerCase());
		if (aDeprioritized !== bDeprioritized) {
			return aDeprioritized ? 1 : -1;
		}

		return compareEquivalentModelVariants(a, b, { modelOrder: context.modelOrder });
	})[0];
}

/**
 * Helper to check if a model ID looks like an alias (no date suffix)
 * Dates are typically in format: -20241022 or -20250929
 */
function isAlias(id: string): boolean {
	// Check if ID ends with -latest
	if (id.endsWith("-latest")) return true;

	// Check if ID ends with a date pattern (-YYYYMMDD)
	const datePattern = /-\d{8}$/;
	return !datePattern.test(id);
}

/**
 * Find an exact explicit provider/model match.
 * Bare model ids are handled separately so canonical ids can coalesce variants.
 */
export function findExactModelReferenceMatch(
	modelReference: string,
	availableModels: Model<Api>[],
): Model<Api> | undefined {
	const trimmedReference = modelReference.trim();
	if (!trimmedReference) {
		return undefined;
	}

	const slashIndex = trimmedReference.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmedReference.substring(0, slashIndex).trim();
		const modelId = trimmedReference.substring(slashIndex + 1).trim();
		if (provider && modelId) {
			return resolveProviderModelReference(provider, modelId, availableModels);
		}
	}
	return undefined;
}

function findExactCanonicalModelMatch(
	modelReference: string,
	availableModels: Model<Api>[],
	modelRegistry: CanonicalModelRegistry | undefined,
	sessionId?: string,
	credentialSessionId?: string,
): Model<Api> | undefined {
	if (!modelRegistry) {
		return undefined;
	}
	const trimmedReference = modelReference.trim();
	if (!trimmedReference || trimmedReference.includes("/")) {
		return undefined;
	}
	return modelRegistry.resolveCanonicalModel?.(trimmedReference, {
		availableOnly: false,
		candidates: availableModels,
		sessionId,
		credentialSessionId,
	});
}

/**
 * Resolve an unqualified exact alias through its canonical record so it uses
 * the registry's equivalent-variant ranking rather than generic fuzzy policy.
 */
function findExactEquivalentModelMatch(
	modelReference: string,
	availableModels: Model<Api>[],
	modelRegistry: CanonicalModelRegistry | undefined,
	sessionId?: string,
	credentialSessionId?: string,
): Model<Api> | undefined {
	if (!modelRegistry?.getCanonicalId || !modelRegistry.resolveCanonicalModel) return undefined;
	const trimmedReference = modelReference.trim();
	if (!trimmedReference || trimmedReference.includes("/")) return undefined;
	const exactMatches = availableModels.filter(model => model.id.toLowerCase() === trimmedReference.toLowerCase());
	if (exactMatches.length === 0) return undefined;
	const canonicalIds = new Set(
		exactMatches
			.map(model => modelRegistry.getCanonicalId!(model))
			.filter((canonicalId): canonicalId is string => Boolean(canonicalId)),
	);
	if (canonicalIds.size !== 1) return undefined;
	return modelRegistry.resolveCanonicalModel([...canonicalIds][0]!, {
		availableOnly: false,
		candidates: availableModels,
		sessionId,
		credentialSessionId,
	});
}

/**
 * Match a pattern through the strict-exact stages (provider-qualified,
 * canonical, equivalent, exact-ID, and provider-scoped) only. This deliberately
 * excludes substring/alias fuzzy matching so preset-alias resolution can run
 * between strict-exact and fuzzy stages.
 */
function findStrictExactModelMatch(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: {
		modelRegistry?: CanonicalModelRegistry;
		sessionId?: string;
		credentialSessionId?: string;
		aliasIntent?: "preset-equivalent" | "reject";
	},
): Model<Api> | undefined {
	// Explicit provider/model selectors always bypass canonical coalescing.
	const exactRefMatch = findExactModelReferenceMatch(modelPattern, availableModels);
	if (exactRefMatch) {
		return exactRefMatch;
	}

	// Exact canonical ids coalesce provider variants before bare-id matching.
	const exactCanonicalMatch = findExactCanonicalModelMatch(
		modelPattern,
		availableModels,
		options?.modelRegistry,
		options?.sessionId,
		options?.credentialSessionId,
	);
	if (exactCanonicalMatch) {
		return exactCanonicalMatch;
	}

	const exactEquivalentMatch = findExactEquivalentModelMatch(
		modelPattern,
		availableModels,
		options?.modelRegistry,
		options?.sessionId,
		options?.credentialSessionId,
	);
	if (exactEquivalentMatch) {
		return exactEquivalentMatch;
	}

	// Exact ID match (case-insensitive) — this must happen before provider-scoped
	// matching so raw IDs that contain slashes (for example OpenRouter route-suffix
	// IDs like "openai/gpt-4o:extended") still resolve as IDs instead of being
	// misread as a provider-qualified selector. Cross-provider exact-ID lookup is
	// confined to bare IDs and route-suffix IDs: a plain provider pin (provider/id
	// with no route suffix, e.g. "openai/gpt-5") must never cross to a different
	// provider, even when a slash-embedded catalog id collides with the pin's text.
	const slashIndex = modelPattern.indexOf("/");
	const thinkingSuffix = splitSelectorThinkingSuffix(modelPattern);
	const providerSegment = slashIndex === -1 ? "" : modelPattern.slice(0, slashIndex);
	const modelIdSegment = slashIndex === -1 ? modelPattern : modelPattern.slice(slashIndex + 1);
	const isRouteSuffixId =
		slashIndex !== -1 &&
		!providerSegment.includes(":") &&
		modelIdSegment.includes(":") &&
		thinkingSuffix.thinkingLevel === undefined;
	if (slashIndex === -1 || isRouteSuffixId) {
		const exactMatches = availableModels.filter(m => m.id.toLowerCase() === modelPattern.toLowerCase());
		if (exactMatches.length > 0) {
			return pickPreferredModel(exactMatches, context);
		}
	}
	// Provider-qualified selectors are exact-only. Case-only duplicate catalog
	// entries still rank deterministically within the explicitly named provider.
	if (slashIndex !== -1) {
		const provider = modelPattern.slice(0, slashIndex).trim().toLowerCase();
		const modelId = modelPattern
			.slice(slashIndex + 1)
			.trim()
			.toLowerCase();
		const providerExactMatches = availableModels.filter(
			model => model.provider.toLowerCase() === provider && model.id.toLowerCase() === modelId,
		);
		return providerExactMatches.length > 0 ? pickPreferredModel(providerExactMatches, context) : undefined;
	}

	return undefined;
}

/**
 * Substring/alias fuzzy matching, run only after strict-exact and preset-alias
 * resolution have both failed so a preset alias never loses to a coincidental
 * substring match.
 */
function findFuzzyModelMatch(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
): Model<Api> | undefined {
	// Provider-qualified selectors are exact pins: they never enter substring/name
	// fuzzy matching, even when a slash-embedded catalog id shares the pin's text.
	// Explicit glob patterns are handled separately by findGlobMatch.
	if (modelPattern.includes("/")) return undefined;
	const matches = availableModels.filter(
		m =>
			m.id.toLowerCase().includes(modelPattern.toLowerCase()) ||
			m.name?.toLowerCase().includes(modelPattern.toLowerCase()),
	);

	if (matches.length === 0) {
		return undefined;
	}

	// Separate into aliases and dated versions
	const aliases = matches.filter(m => isAlias(m.id));
	const datedVersions = matches.filter(m => !isAlias(m.id));

	if (aliases.length > 0) {
		return pickPreferredModel(aliases, context);
	}
	if (datedVersions.length === 0) return undefined;

	if (datedVersions.length === 1) {
		return datedVersions[0];
	}

	const sortedById = [...datedVersions].sort((a, b) => b.id.localeCompare(a.id));
	const topId = sortedById[0]?.id;
	if (!topId) return undefined;
	const topCandidates = sortedById.filter(model => model.id === topId);
	return pickPreferredModel(topCandidates, context);
}

/**
 * Match a pattern against the available models using the full staged policy:
 * strict-exact first, then substring/alias fuzzy matching.
 */
function tryMatchModel(
	modelPattern: string,
	availableModels: Model<Api>[],
	context: ModelPreferenceContext,
	options?: {
		modelRegistry?: CanonicalModelRegistry;
		sessionId?: string;
		credentialSessionId?: string;
		aliasIntent?: "preset-equivalent" | "reject";
	},
): Model<Api> | undefined {
	return (
		findStrictExactModelMatch(modelPattern, availableModels, context, options) ??
		findFuzzyModelMatch(modelPattern, availableModels, context)
	);
}

export interface ParsedModelResult {
	model: Model<Api> | undefined;
	/** Thinking level if explicitly specified in pattern, undefined otherwise */
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
	explicitThinkingLevel: boolean;
}

export interface ResolveSelectorOptions {
	allowInvalidThinkingSelectorFallback?: boolean;
	modelRegistry?: CanonicalModelRegistry;
	preferences?: ModelMatchPreferences;
	sessionId?: string;
	credentialSessionId?: string;
	aliasIntent?: "preset-equivalent" | "reject";
}

/**
 * Resolve one selector through ordered exact, canonical, bare-id, provider-fuzzy,
 * substring/alias, and glob stages. A preset-equivalent alias intent adds a
 * final-slash-segment alias stage between strict-exact and substring/fuzzy.
 * Thinking is split only after a full selector cannot resolve, which preserves
 * OpenRouter route suffixes in concrete IDs.
 */
export function resolveSelector(
	selector: string,
	candidates: Model<Api>[],
	options?: ResolveSelectorOptions,
): ParsedModelResult {
	const context = buildPreferenceContext(candidates, options?.preferences);
	const exact = findStrictExactModelMatch(selector, candidates, context, options);
	if (exact) return { model: exact, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };

	// Preset-equivalent intent resolves a final-slash-segment alias only after
	// strict exact full-selector/canonical/exact-ID resolution fails and BEFORE
	// substring/fuzzy matching. A known alias that is unavailable in the caller's
	// candidate set fails closed rather than falling through to glob/substring.
	if (options?.aliasIntent === "preset-equivalent") {
		const alias = resolvePresetEquivalentAlias(selector, candidates, options);
		if (alias.model) {
			return {
				model: alias.model,
				thinkingLevel: alias.thinkingLevel,
				warning: alias.warning,
				explicitThinkingLevel: alias.explicitThinkingLevel,
			};
		}
		if (alias.knownButUnavailable) {
			return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
		}
	}

	const fuzzy = findFuzzyModelMatch(selector, candidates, context);
	if (fuzzy) return { model: fuzzy, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };

	const glob = findGlobMatch(selector, candidates, context);
	if (glob) return { model: glob, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	const selectorSlashIndex = selector.indexOf("/");
	const selectorColonIndex = selector.lastIndexOf(":");
	if (selectorSlashIndex !== -1 && selectorColonIndex !== -1 && selectorColonIndex < selectorSlashIndex) {
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	const suffix = splitSelectorThinkingSuffix(selector);
	if (
		suffix.selector === selector ||
		(suffix.invalidSuffix !== undefined && !(options?.allowInvalidThinkingSelectorFallback ?? true))
	) {
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}

	const suffixExact = findStrictExactModelMatch(suffix.selector, candidates, context, options);
	if (options?.aliasIntent === "preset-equivalent" && !suffix.selector.includes("/") && !suffixExact) {
		return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	}
	const model =
		suffixExact ??
		tryMatchModel(suffix.selector, candidates, context, options) ??
		findGlobMatch(suffix.selector, candidates, context);
	if (!model) return { model: undefined, thinkingLevel: undefined, warning: undefined, explicitThinkingLevel: false };
	if (suffix.thinkingLevel) {
		return { model, thinkingLevel: suffix.thinkingLevel, warning: undefined, explicitThinkingLevel: true };
	}
	return {
		model,
		thinkingLevel: undefined,
		warning: `Invalid thinking level "${suffix.invalidSuffix}" in pattern "${selector}". Using default instead.`,
		explicitThinkingLevel: false,
	};
}

interface PresetEquivalentAliasResolution {
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
	warning?: string;
	knownButUnavailable?: boolean;
}

/**
 * Resolve an unqualified preset assignment through the canonical registry's
 * final-segment alias lookup. Preserves exact full-selector/canonical/exact-ID
 * precedence: it is only consulted after exact resolution fails. A selector
 * containing `/` is an explicit provider pin and never aliases. A known-but-
 * unavailable bare alias fails closed (never falls through to glob). Thinking
 * suffixes are split once so `alias:high` keeps its thinking level.
 */
function resolvePresetEquivalentAlias(
	selector: string,
	availableModels: Model<Api>[],
	options: Pick<
		ResolveSelectorOptions,
		"allowInvalidThinkingSelectorFallback" | "credentialSessionId" | "modelRegistry" | "sessionId"
	>,
): PresetEquivalentAliasResolution {
	const registry = options.modelRegistry;
	const lookupAliasExists = registry?.lookupAliasExists?.bind(registry);
	const resolveModelByLookupAlias = registry?.resolveModelByLookupAlias?.bind(registry);
	if (!lookupAliasExists || !resolveModelByLookupAlias) {
		return { explicitThinkingLevel: false };
	}
	const candidates = availableModels;
	const sessionId = options.sessionId;

	const tryAlias = (candidate: string): { model?: Model<Api>; knownButUnavailable: boolean } | undefined => {
		if (candidate.includes("/")) return undefined;
		const aliasKey = getFinalSlashSegmentAliasKey(candidate);
		if (!aliasKey) return undefined;
		if (!lookupAliasExists(aliasKey)) return undefined;
		const model = resolveModelByLookupAlias(aliasKey, {
			availableOnly: false,
			candidates,
			sessionId,
			credentialSessionId: options.credentialSessionId,
		});
		return { model, knownButUnavailable: model === undefined };
	};

	// Full selector first — preserves route-suffix aliases without a thinking suffix.
	const full = tryAlias(selector);
	if (full) {
		if (full.model) return { model: full.model, thinkingLevel: undefined, explicitThinkingLevel: false };
		return { knownButUnavailable: true, explicitThinkingLevel: false };
	}

	// Then the base selector after splitting a single thinking suffix.
	const suffix = splitSelectorThinkingSuffix(selector);
	if (suffix.invalidSuffix !== undefined && !(options.allowInvalidThinkingSelectorFallback ?? true)) {
		return { explicitThinkingLevel: false };
	}
	if (suffix.selector !== selector) {
		const base = tryAlias(suffix.selector);
		if (base) {
			if (base.model) {
				return {
					model: base.model,
					thinkingLevel: suffix.thinkingLevel,
					explicitThinkingLevel: suffix.thinkingLevel !== undefined,
					warning: suffix.thinkingLevel
						? undefined
						: `Invalid thinking level "${suffix.invalidSuffix}" in pattern "${selector}". Using default instead.`,
				};
			}
			return { knownButUnavailable: true, explicitThinkingLevel: false };
		}
	}

	return { explicitThinkingLevel: false };
}
function findGlobMatch(
	selector: string,
	candidates: Model<Api>[],
	context: ModelPreferenceContext,
): Model<Api> | undefined {
	if (!selector.includes("*") && !selector.includes("?") && !selector.includes("[")) return undefined;
	const glob = new Bun.Glob(selector.toLowerCase());
	return pickPreferredModel(
		candidates.filter(
			model => glob.match(formatModelString(model).toLowerCase()) || glob.match(model.id.toLowerCase()),
		),
		context,
	);
}

/** @internal Exported for testing and legacy adapters. */

export function parseModelPattern(
	pattern: string,
	availableModels: Model<Api>[],
	preferences?: ModelMatchPreferences,
	options?: {
		allowInvalidThinkingSelectorFallback?: boolean;
		modelRegistry?: CanonicalModelRegistry;
		sessionId?: string;
		credentialSessionId?: string;
		aliasIntent?: "preset-equivalent" | "reject";
	},
): ParsedModelResult {
	return resolveSelector(pattern, availableModels, { ...options, preferences });
}

const PREFIX_MODEL_ROLE = "pi/";
const DEFAULT_MODEL_ROLE = "default";

export type ModelRoleSettings = Pick<Settings, "getModelRole">;

function getModelRoleAlias(value: string): ModelRole | undefined {
	const normalized = value.trim();
	if (!normalized.startsWith(PREFIX_MODEL_ROLE)) return undefined;

	const candidate = normalized.slice(PREFIX_MODEL_ROLE.length);
	for (const role of MODEL_ROLE_IDS) {
		if (candidate === role) return role;
	}
	return undefined;
}

function normalizeModelPatternList(value: ModelSelectorValue | undefined): string[] {
	return normalizeModelSelectorValue(value);
}

function isSessionInheritedAgentPattern(value: string): boolean {
	return value === DEFAULT_MODEL_ROLE || value === `${PREFIX_MODEL_ROLE}${DEFAULT_MODEL_ROLE}`;
}

function resolveConfiguredRolePattern(value: string, settings?: ModelRoleSettings): string[] | undefined {
	const normalized = value.trim();
	if (!normalized) return undefined;

	const suffix = splitSelectorThinkingSuffix(normalized);
	const thinkingLevel = suffix.thinkingLevel;
	const aliasCandidate = thinkingLevel ? suffix.selector : normalized;
	const role = getModelRoleAlias(aliasCandidate);

	if (!role) return [normalized];

	const configured = settings?.getModelRole(role);
	const resolved = configured ? normalizeModelPatternList(configured) : undefined;
	if (!resolved || resolved.length === 0) {
		return undefined;
	}

	return thinkingLevel ? resolved.map(pattern => `${pattern}:${thinkingLevel}`) : resolved;
}

/**
 * Expand a role alias like "pi/default" to the configured model string.
 */
export function expandRoleAlias(value: string, settings?: ModelRoleSettings): string {
	const normalized = value.trim();
	if (normalized === DEFAULT_MODEL_ROLE) {
		return normalizeModelPatternList(settings?.getModelRole("default"))[0] ?? value;
	}

	const resolved = resolveConfiguredRolePattern(value, settings)?.[0];
	return resolved ?? value;
}

export function resolveConfiguredModelPatterns(
	value: ModelSelectorValue | undefined,
	settings?: ModelRoleSettings,
): string[] {
	const patterns = normalizeModelPatternList(value);
	return patterns.flatMap(pattern => {
		const resolved = resolveConfiguredRolePattern(pattern, settings);
		return resolved ?? [];
	});
}
export interface AgentModelPatternResolutionOptions {
	settingsOverride?: ModelSelectorValue;
	agentModel?: ModelSelectorValue;
	settings?: ModelRoleSettings;
	activeModelPattern?: string;
	fallbackModelPattern?: string;
}

export function resolveAgentModelPatterns(options: AgentModelPatternResolutionOptions): string[] {
	const { settingsOverride, agentModel, settings, activeModelPattern, fallbackModelPattern } = options;

	const overridePatterns = resolveConfiguredModelPatterns(settingsOverride, settings);
	if (overridePatterns.length > 0) return overridePatterns;

	const normalizedAgentPatterns = normalizeModelPatternList(agentModel);
	const configuredAgentPatterns = resolveConfiguredModelPatterns(agentModel, settings);
	const singleAgentPattern = normalizedAgentPatterns.length === 1 ? normalizedAgentPatterns[0] : undefined;
	const agentInheritsSessionModel = singleAgentPattern ? isSessionInheritedAgentPattern(singleAgentPattern) : false;
	if (configuredAgentPatterns.length > 0 && !agentInheritsSessionModel) {
		return configuredAgentPatterns;
	}

	const fallback =
		activeModelPattern?.trim() ||
		fallbackModelPattern?.trim() ||
		normalizeModelPatternList(settings?.getModelRole("default"))[0] ||
		"";
	return resolveConfiguredModelPatterns(fallback, settings);
}

/**
 * Resolve a model role value into a concrete model and thinking metadata.
 */
export interface ResolvedModelRoleValue {
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
	warning: string | undefined;
}

export function resolveModelRoleValue(
	roleValue: ModelSelectorValue | undefined,
	availableModels: Model<Api>[],
	options?: {
		settings?: ModelRoleSettings;
		matchPreferences?: ModelMatchPreferences;
		modelRegistry?: CanonicalModelRegistry;
		sessionId?: string;
		credentialSessionId?: string;
		aliasIntent?: "preset-equivalent" | "reject";
	},
): ResolvedModelRoleValue {
	const effectivePatterns = normalizeModelPatternList(roleValue).flatMap(
		pattern => resolveConfiguredRolePattern(pattern, options?.settings) ?? [],
	);
	if (effectivePatterns.length === 0) {
		return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning: undefined };
	}

	let warning: string | undefined;
	for (const effectivePattern of effectivePatterns) {
		const resolved = parseModelPattern(effectivePattern, availableModels, options?.matchPreferences, {
			modelRegistry: options?.modelRegistry,
			sessionId: options?.sessionId,
			credentialSessionId: options?.credentialSessionId,
			aliasIntent: options?.aliasIntent,
		});
		if (resolved.model) {
			return {
				model: resolved.model,
				thinkingLevel: resolved.explicitThinkingLevel
					? (resolveThinkingLevelForModel(resolved.model, resolved.thinkingLevel) ?? resolved.thinkingLevel)
					: resolved.thinkingLevel,
				explicitThinkingLevel: resolved.explicitThinkingLevel,
				warning: resolved.warning,
			};
		}
		if (!warning && resolved.warning) {
			warning = resolved.warning;
		}
	}

	return { model: undefined, thinkingLevel: undefined, explicitThinkingLevel: false, warning };
}

export function extractExplicitThinkingSelector(
	value: ModelSelectorValue | undefined,
	settings?: Settings,
): ThinkingLevel | undefined {
	const normalized = normalizeModelPatternList(value)[0];
	if (!normalized || normalized === DEFAULT_MODEL_ROLE) return undefined;

	const visited = new Set<string>();
	let current = normalized;
	while (!visited.has(current)) {
		visited.add(current);
		const thinkingSelector = splitSelectorThinkingSuffix(current).thinkingLevel;

		if (thinkingSelector) {
			return thinkingSelector;
		}
		const expanded = expandRoleAlias(current, settings).trim();
		if (!expanded || expanded === current) break;
		if (expanded === DEFAULT_MODEL_ROLE) return undefined;
		current = expanded;
	}

	return undefined;
}

/**
 * Resolve a model identifier or pattern to a Model instance.
 */
export function resolveModelFromString(
	value: string,
	available: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
	modelRegistry?: CanonicalModelRegistry,
): Model<Api> | undefined {
	return resolveSelector(value, available, { preferences: matchPreferences, modelRegistry }).model;
}

/**
 * Resolve a model from configured roles, honoring order and overrides.
 */
export function resolveModelFromSettings(options: {
	settings: Settings;
	availableModels: Model<Api>[];
	matchPreferences?: ModelMatchPreferences;
	roleOrder?: readonly ModelRole[];
	modelRegistry?: CanonicalModelRegistry;
}): Model<Api> | undefined {
	const { settings, availableModels, matchPreferences, roleOrder, modelRegistry } = options;
	const roles = roleOrder ?? MODEL_ROLE_IDS;
	let sawConfiguredProviderQualifiedRole = false;
	for (const role of roles) {
		const configured = settings.getModelRole(role);
		const expanded = normalizeModelPatternList(configured)[0];
		if (!expanded) continue;
		const resolvedValue = expandRoleAlias(expanded, settings).trim();
		if (expanded.includes("/")) {
			sawConfiguredProviderQualifiedRole = true;
		}
		const resolved = resolveModelFromString(resolvedValue, availableModels, matchPreferences, modelRegistry);
		if (resolved) return resolved;
	}
	return sawConfiguredProviderQualifiedRole ? undefined : availableModels[0];
}

/**
 * Resolve a list of override patterns to the first matching model.
 */
export function resolveModelOverride(
	modelPatterns: string[],
	modelRegistry: ModelLookupRegistry,
	settings?: Settings,
	sessionId?: string,
	aliasIntent?: "preset-equivalent" | "reject",
	credentialSessionId?: string,
): { model?: Model<Api>; thinkingLevel?: ThinkingLevel; explicitThinkingLevel: boolean } {
	if (modelPatterns.length === 0) return { explicitThinkingLevel: false };
	const availableModels = modelRegistry.getAvailable(credentialSessionId);
	const matchPreferences = { usageOrder: settings?.getStorage()?.getModelUsageOrder() };
	for (const pattern of modelPatterns) {
		const { model, thinkingLevel, explicitThinkingLevel } = resolveModelRoleValue(pattern, availableModels, {
			settings,
			matchPreferences,
			modelRegistry,
			sessionId,
			credentialSessionId,
			aliasIntent,
		});
		if (model) {
			return { model, thinkingLevel, explicitThinkingLevel };
		}
	}
	return { explicitThinkingLevel: false };
}

/**
 * Resolve a configured fallback chain to its first callable entry without
 * charging requests. For retryable chains, consumers MUST pass
 * `{ managedFallback: true }` so unsuitable entries (including Cursor's
 * provider-side tool mode) fail closed during resolution before any request
 * is attempted. Single-entry chains remain non-managed selections.
 */
export interface ModelChainResolutionOptions {
	managedFallback?: boolean;
	/** Session that claims a half-open entry's probe lease when resolution selects it. */
	circuitProbeOwner?: string;
	aliasIntent?: "preset-equivalent" | "reject";
	canonicalSessionId?: string | null;
	credentialSessionId?: string;
	isCredentialUnavailable?: (provider: string) => boolean;
	/** Read-only auth eligibility for staged profile preflight when no access token can be exposed. */
	isProviderAuthAvailable?: (provider: string) => boolean;
	signal?: AbortSignal;
	/** Filter out image-only models when resolving for chat roles (pass "chat" to filter, "image" or undefined to allow). */
	chatRoleFilter?: "chat" | "image";
}

/**
 * Chain resolution must see fallback circuit state: adapters that wrap the
 * registry are required to forward it so managed resolution never selects an
 * entry whose circuit is open.
 */
export type ChainResolutionRegistry = ModelLookupRegistry & Pick<ModelRegistry, "getApiKey" | "isSelectorCircuitOpen">;

interface ModelChainResolution {
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
	activeIndex: number;
	skips: Array<{ selector: string; reason: string }>;
}

export async function resolveModelChainWithAuth(
	modelPatterns: readonly string[],
	modelRegistry: ChainResolutionRegistry,
	settings?: Settings,
	sessionId?: string,
	options?: ModelChainResolutionOptions,
): Promise<ModelChainResolution> {
	// A managed chain skips entries whose fallback circuit is open (they recently
	// failed out of a chain). When every remaining entry is open, resolve again
	// from the first open entry so the chain degrades to probing instead of
	// refusing the turn outright.
	const skipOpenCircuits = options?.managedFallback === true && modelPatterns.length > 1;
	const resolution = await resolveModelChainEntries(modelPatterns, modelRegistry, settings, sessionId, options, 0, {
		skipOpenCircuits,
	});
	const { firstOpenCircuit, ...result } = resolution;
	if (result.model || firstOpenCircuit === undefined) return result;
	const { firstOpenCircuit: _unused, ...probe } = await resolveModelChainEntries(
		modelPatterns,
		modelRegistry,
		settings,
		sessionId,
		options,
		firstOpenCircuit.index,
		{ skipOpenCircuits: false },
	);
	return probe.model
		? { ...probe, skips: [...result.skips.slice(0, firstOpenCircuit.skipCount), ...probe.skips] }
		: result;
}

async function resolveModelChainEntries(
	modelPatterns: readonly string[],
	modelRegistry: ChainResolutionRegistry,
	settings: Settings | undefined,
	sessionId: string | undefined,
	options: ModelChainResolutionOptions | undefined,
	startIndex: number,
	circuitPolicy: { skipOpenCircuits: boolean },
): Promise<ModelChainResolution & { firstOpenCircuit?: { index: number; skipCount: number } }> {
	const canonicalSessionId =
		options?.canonicalSessionId === null ? undefined : (options?.canonicalSessionId ?? sessionId);
	const credentialSessionId = options?.credentialSessionId ?? sessionId;
	const availableModels = modelRegistry.getAvailable(credentialSessionId);
	const matchPreferences = { usageOrder: settings?.getStorage()?.getModelUsageOrder() };
	const skips: Array<{ selector: string; reason: string }> = [];
	const authFailedModels = new Set<string>();
	let firstOpenCircuit: { index: number; skipCount: number } | undefined;
	for (let activeIndex = startIndex; activeIndex < modelPatterns.length; activeIndex += 1) {
		const selector = modelPatterns[activeIndex];
		if (circuitPolicy.skipOpenCircuits && modelRegistry.isSelectorCircuitOpen(selector, options?.circuitProbeOwner)) {
			firstOpenCircuit ??= { index: activeIndex, skipCount: skips.length };
			skips.push({ selector, reason: "circuit_open" });
			continue;
		}
		const suffix = splitSelectorThinkingSuffix(selector);
		const aliasSelector = suffix.thinkingLevel ? suffix.selector : selector;
		const aliasKey = aliasSelector.includes("/") ? undefined : getFinalSlashSegmentAliasKey(aliasSelector);
		const retryEquivalentAlias =
			options?.aliasIntent === "preset-equivalent" &&
			aliasKey !== undefined &&
			(modelRegistry.lookupAliasExists?.(aliasKey) ?? false);
		let attemptedCandidate = false;
		while (true) {
			const candidates = availableModels.filter(
				model => !authFailedModels.has(`${model.provider}\u0000${model.id}`),
			);
			const candidate = resolveModelRoleValue(selector, candidates, {
				settings,
				matchPreferences,
				modelRegistry,
				sessionId: canonicalSessionId,
				credentialSessionId,
				aliasIntent: options?.aliasIntent,
			});
			if (!candidate.model) {
				if (!attemptedCandidate) skips.push({ selector, reason: "unknown_model" });
				break;
			}
			// For chat roles, skip image-only models and try the next entry in the fallback chain
			if (options?.chatRoleFilter === "chat" && isImageOnlyModel(candidate.model)) {
				skips.push({ selector, reason: "image_only_model" });
				break;
			}
			if (options?.managedFallback && modelPatterns.length > 1) {
				const cursorReason = managedCursorFallbackUnavailableReason(candidate.model, selector);
				if (cursorReason) {
					skips.push({ selector, reason: cursorReason });
					break;
				}
			}
			if (options?.isCredentialUnavailable?.(candidate.model.provider)) {
				skips.push({ selector, reason: "credential_unavailable" });
				break;
			}
			let key: string | undefined;
			try {
				key = await modelRegistry.getApiKey(candidate.model, credentialSessionId, {
					signal: options?.signal,
					applyAuthHeaders: false,
				});
			} catch (error) {
				// OAuth selection can invalidate a pin after the preflight check.
				if (!options?.isCredentialUnavailable?.(candidate.model.provider)) throw error;
				skips.push({ selector, reason: "credential_unavailable" });
				break;
			}
			if (isAuthenticatedOrKeyless(key) || options?.isProviderAuthAvailable?.(candidate.model.provider)) {
				return { ...candidate, activeIndex, skips };
			}
			skips.push({ selector, reason: "unauthenticated" });
			attemptedCandidate = true;
			authFailedModels.add(`${candidate.model.provider}\u0000${candidate.model.id}`);
			if (!retryEquivalentAlias) break;
			const stickySessionId = canonicalSessionId;
			if (stickySessionId) modelRegistry.clearCanonicalVariant?.(stickySessionId);
		}
	}
	return { explicitThinkingLevel: false, activeIndex: modelPatterns.length, skips, firstOpenCircuit };
}
export function isExplicitProviderModelSelector(pattern: string): boolean {
	const normalized = pattern.trim();
	if (!normalized || isSessionInheritedAgentPattern(normalized)) return false;
	const suffix = splitSelectorThinkingSuffix(normalized);
	const selector = suffix.thinkingLevel ? suffix.selector : normalized;
	if (getModelRoleAlias(selector)) return false;
	if (/[*?[]/.test(selector)) return false;
	const parsed = parseModelString(selector);
	return parsed !== undefined && parsed.provider.length > 0 && parsed.id.length > 0;
}

export function isExplicitProviderModelOverride(modelPatterns: readonly string[]): boolean {
	return modelPatterns.length > 0 && modelPatterns.every(isExplicitProviderModelSelector);
}

/**
 * Resolve a list of override patterns to the first matching model, with an
 * auth-aware fallback to the parent session's active model for unqualified
 * aliases and role patterns.
 *
 * If the resolved subagent model has no working credentials (provider has no
 * usable auth), and the parent's active model resolves with working auth,
 * use the parent's model instead. This prevents subagent dispatch from
 * silently routing to a provider the user can't actually call (e.g.
 * `modelRoles.task` pointing at an unqualified id whose only available
 * provider variant has no configured credentials — see #985).
 *
 * Explicit `provider/model` selectors (including user-specified chains of
 * them) fail closed instead: a missing catalog entry or authentication
 * failure must not substitute the parent session's model or another
 * provider. Intentional chain tails still apply in order. Mixed chains that
 * include any unqualified/role entry keep parent fallback for the whole
 * chain, including explicit heads. Glob selectors (`*`, `?`, `[`) are not
 * exact pins.
 *
 * Keyless-by-design providers (llama.cpp, ollama, lm-studio) advertise the
 * `kNoAuth` sentinel from `getApiKey` to signal that they do not require
 * credentials. Those are treated as authenticated here so an explicitly
 * configured local model is never silently rerouted to the parent's remote
 * provider (see #1008).
 *
 * If neither the subagent nor the parent has working auth, returns the
 * primary resolution unchanged so the existing error path still surfaces
 * a meaningful failure downstream. Explicit-only chains return no model
 * so callers can surface an actionable error. Canonical parent seeding is
 * independent of that fail-closed substitution guard.
 */
export async function resolveModelOverrideWithAuthFallback(
	modelPatterns: string[],
	parentActiveModelPattern: string | undefined,
	modelRegistry: ChainResolutionRegistry,
	settings?: Settings,
	authSessionId?: string,
	options?: ModelChainResolutionOptions,
	canonicalSessionId?: string,
): Promise<{
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
	authFallbackUsed: boolean;
	requestedModel?: Model<Api>;
	fallbackReason?: "auth_unavailable";
	activeIndex?: number;
	parentFallbackSelector?: string;
	skips: Array<{ selector: string; reason: string }>;
}> {
	const credentialSessionId = options?.credentialSessionId ?? authSessionId;
	const availableModels = modelRegistry.getAvailable(credentialSessionId);
	const matchPreferences = { usageOrder: settings?.getStorage()?.getModelUsageOrder() };
	let requestedModel: Model<Api> | undefined;
	let requestedResolution: ResolvedModelRoleValue | undefined;
	const skips: Array<{ selector: string; reason: string }> = [];
	let activeIndex = 0;
	const canonicalScope = canonicalSessionId ?? authSessionId;
	const explicitExactOnly = isExplicitProviderModelOverride(modelPatterns);
	if (canonicalScope && parentActiveModelPattern) {
		const parentActiveModel = resolveModelOverride(
			[parentActiveModelPattern],
			modelRegistry,
			settings,
			undefined,
			options?.aliasIntent,
			credentialSessionId,
		).model;
		if (parentActiveModel) {
			modelRegistry.seedCanonicalVariant?.(canonicalScope, parentActiveModel);
		}
	}
	for (const pattern of modelPatterns) {
		// Skip entries with open circuits in managed fallback chains
		if (
			options?.managedFallback &&
			modelPatterns.length > 1 &&
			modelRegistry.isSelectorCircuitOpen?.(pattern, options.circuitProbeOwner)
		) {
			skips.push({ selector: pattern, reason: "circuit_open" });
			activeIndex += 1;
			continue;
		}
		const candidate = resolveModelRoleValue(pattern, availableModels, {
			settings,
			matchPreferences,
			modelRegistry,
			sessionId: canonicalScope,
			credentialSessionId,
			aliasIntent: options?.aliasIntent,
		});
		if (!requestedModel && candidate.model) {
			requestedModel = candidate.model;
			requestedResolution = candidate;
		}
		if (!candidate.model) {
			skips.push({ selector: pattern, reason: "unknown_model" });
			activeIndex += 1;
			continue;
		}
		if (options?.managedFallback && modelPatterns.length > 1) {
			const cursorReason = managedCursorFallbackUnavailableReason(candidate.model, pattern);
			if (cursorReason) {
				skips.push({ selector: pattern, reason: cursorReason });
				activeIndex += 1;
				continue;
			}
		}
		const key = await modelRegistry.getApiKey(candidate.model, credentialSessionId);
		if (isAuthenticatedOrKeyless(key)) {
			return { ...candidate, requestedModel: candidate.model, authFallbackUsed: false, activeIndex, skips };
		}
		if (
			options?.aliasIntent === "preset-equivalent" &&
			!splitSelectorThinkingSuffix(pattern).selector.includes("/")
		) {
			const equivalentRetry = await resolveModelChainWithAuth([pattern], modelRegistry, settings, authSessionId, {
				managedFallback: options.managedFallback,
				aliasIntent: options?.aliasIntent,
				canonicalSessionId: canonicalScope,
				credentialSessionId,
			});
			if (equivalentRetry.model) {
				return {
					model: equivalentRetry.model,
					thinkingLevel: equivalentRetry.thinkingLevel,
					explicitThinkingLevel: equivalentRetry.explicitThinkingLevel,
					requestedModel: candidate.model,
					authFallbackUsed: !modelsAreEqual(candidate.model, equivalentRetry.model),
					activeIndex,
					skips: [...skips, ...equivalentRetry.skips],
				};
			}
		}
		skips.push({ selector: pattern, reason: "unauthenticated" });
		activeIndex += 1;
	}
	if (explicitExactOnly) {
		return { explicitThinkingLevel: false, requestedModel, authFallbackUsed: false, activeIndex, skips };
	}
	const fallback = parentActiveModelPattern
		? resolveModelOverride(
				[parentActiveModelPattern],
				modelRegistry,
				settings,
				credentialSessionId,
				options?.aliasIntent,
				credentialSessionId,
			)
		: { explicitThinkingLevel: false };
	if (fallback.model) {
		const fallbackKey = await modelRegistry.getApiKey(fallback.model, credentialSessionId);
		if (isAuthenticatedOrKeyless(fallbackKey)) {
			const isParentSubstitution = requestedModel === undefined || !modelsAreEqual(fallback.model, requestedModel);
			return {
				...fallback,
				requestedModel,
				authFallbackUsed: requestedModel !== undefined && isParentSubstitution,
				fallbackReason: requestedModel && isParentSubstitution ? "auth_unavailable" : undefined,
				parentFallbackSelector: isParentSubstitution ? formatModelString(fallback.model) : undefined,
				skips,
			};
		}
	}
	return requestedResolution
		? { ...requestedResolution, requestedModel, authFallbackUsed: false, activeIndex, skips }
		: { explicitThinkingLevel: false, requestedModel, authFallbackUsed: false, activeIndex, skips };
}

/**
 * Resolve a list of role patterns to the first matching model.
 */
export function resolveRoleSelection(
	roles: readonly string[],
	settings: Settings,
	availableModels: Model<Api>[],
	modelRegistry?: CanonicalModelRegistry,
	credentialSessionId?: string,
): { model: Model<Api>; thinkingLevel?: ThinkingLevel } | undefined {
	const matchPreferences = { usageOrder: settings.getStorage()?.getModelUsageOrder() };
	for (const role of roles) {
		const resolved = resolveModelRoleValue(settings.getModelRole(role), availableModels, {
			settings,
			matchPreferences,
			modelRegistry,
			credentialSessionId,
		});
		if (resolved.model && (role === "image" || !isImageOnlyModel(resolved.model))) {
			return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
		}
	}
	return undefined;
}

function resolveExactCanonicalScopePattern(
	pattern: string,
	modelRegistry: Pick<ModelRegistry, "getCanonicalVariants">,
	availableModels: Model<Api>[],
	credentialSessionId?: string,
): { models: Model<Api>[]; thinkingLevel?: ThinkingLevel; explicitThinkingLevel: boolean } | undefined {
	// Exact concrete selectors must win before a suffix is interpreted as thinking.
	// This preserves canonical/OpenRouter model IDs that themselves contain colons.
	if (
		findExactModelReferenceMatch(pattern, availableModels) ||
		(pattern.includes(":") && availableModels.some(model => model.id.toLowerCase() === pattern.trim().toLowerCase()))
	) {
		return undefined;
	}

	const suffix = splitSelectorThinkingSuffix(pattern);
	const canonicalId = suffix.thinkingLevel ? suffix.selector : pattern;
	const thinkingLevel = suffix.thinkingLevel;
	const explicitThinkingLevel = thinkingLevel !== undefined;

	const variants = modelRegistry
		.getCanonicalVariants(canonicalId, { availableOnly: true, candidates: availableModels, credentialSessionId })
		.map(variant => variant.model);
	if (variants.length === 0) {
		return undefined;
	}

	return { models: variants, thinkingLevel, explicitThinkingLevel };
}

/**
 * Resolve model patterns to actual Model objects with optional thinking levels.
 * A `:level` suffix is interpreted only after the complete selector fails to
 * resolve, preserving concrete model IDs that contain colon-bearing route suffixes.
 * For each non-glob pattern, alias IDs are preferred over dated versions; otherwise
 * the latest dated version is selected.
 */

function resolveModelScopeSync(
	patterns: string[],
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): ScopedModel[] {
	const availableModels = modelRegistry.getAvailable(credentialSessionId);

	const scopedModels: ScopedModel[] = [];
	const addScopedModel = (selection: ScopedModel): void => {
		const duplicate = scopedModels.some(
			existing =>
				modelsAreEqual(existing.model, selection.model) &&
				existing.thinkingLevel === selection.thinkingLevel &&
				existing.explicitThinkingLevel === selection.explicitThinkingLevel,
		);
		if (!duplicate) scopedModels.push(selection);
	};

	for (const pattern of patterns) {
		// Check if pattern contains glob characters
		if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
			// Extract the optional thinking suffix once, preserving route suffixes.
			const suffix = splitSelectorThinkingSuffix(pattern);
			const globPattern = suffix.thinkingLevel ? suffix.selector : pattern;
			const thinkingLevel = suffix.thinkingLevel;
			const explicitThinkingLevel = thinkingLevel !== undefined;

			// Match against "provider/modelId" format OR just model ID
			// This allows "*sonnet*" to match without requiring "anthropic/*sonnet*"
			const matchingModels = availableModels.filter(m => {
				const fullId = `${m.provider}/${m.id}`;
				const glob = new Bun.Glob(globPattern.toLowerCase());
				return glob.match(fullId.toLowerCase()) || glob.match(m.id.toLowerCase());
			});

			if (matchingModels.length === 0) {
				logger.warn(`No models match pattern "${pattern}"`);
				continue;
			}

			for (const model of matchingModels) {
				addScopedModel({
					model,
					thinkingLevel: explicitThinkingLevel
						? (resolveThinkingLevelForModel(model, thinkingLevel) ?? thinkingLevel)
						: thinkingLevel,
					explicitThinkingLevel,
				});
			}

			continue;
		}

		const exactCanonical = resolveExactCanonicalScopePattern(
			pattern,
			modelRegistry,
			availableModels,
			credentialSessionId,
		);
		if (exactCanonical) {
			for (const model of exactCanonical.models) {
				addScopedModel({
					model,
					thinkingLevel: exactCanonical.explicitThinkingLevel
						? (resolveThinkingLevelForModel(model, exactCanonical.thinkingLevel) ?? exactCanonical.thinkingLevel)
						: exactCanonical.thinkingLevel,
					explicitThinkingLevel: exactCanonical.explicitThinkingLevel,
				});
			}

			continue;
		}

		const { model, thinkingLevel, warning, explicitThinkingLevel } = resolveSelector(pattern, availableModels, {
			modelRegistry,
			preferences,
			credentialSessionId,
		});

		if (warning) {
			logger.warn(warning);
		}

		if (!model) {
			logger.warn(`No models match pattern "${pattern}"`);
			continue;
		}

		addScopedModel({
			model,
			thinkingLevel: explicitThinkingLevel
				? (resolveThinkingLevelForModel(model, thinkingLevel) ?? thinkingLevel)
				: thinkingLevel,
			explicitThinkingLevel,
		});
	}

	return scopedModels;
}

export async function resolveModelScope(
	patterns: string[],
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): Promise<ScopedModel[]> {
	return resolveModelScopeSync(patterns, modelRegistry, preferences, credentialSessionId);
}

/**
 * Resolve the set of models a session is allowed to use, given the active
 * settings. Starts from `modelRegistry.getAvailable()` (so disabled providers
 * and providers without credentials are already filtered out) and, when
 * `enabledModels` is configured for the current path scope, further restricts
 * the result to models matching those patterns.
 *
 * Returns the unfiltered available list when `enabledModels` is empty.
 * Returns an empty list when `enabledModels` is configured but no available
 * model matches any pattern — callers MUST treat this as "no usable model"
 * rather than falling back to the global default (see issue #1022).
 */
export function resolveAllowedModelsForEnabledPatternsSync(
	patterns: readonly string[] | undefined,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): Model<Api>[] {
	const available = modelRegistry.getAvailable(credentialSessionId);
	if (!patterns || patterns.length === 0) {
		return available;
	}
	const scoped = resolveModelScopeSync([...patterns], modelRegistry, preferences, credentialSessionId);
	if (scoped.length === 0) {
		return [];
	}
	const allowed = new Set(scoped.map(entry => `${entry.model.provider}/${entry.model.id}`));
	return available.filter(model => allowed.has(`${model.provider}/${model.id}`));
}

export function isModelAllowedByEnabledPatternsSync(
	model: Model<Api>,
	patterns: readonly string[] | undefined,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): boolean {
	const available = modelRegistry.getAvailable(credentialSessionId);
	if (!available.some(candidate => modelsAreEqual(candidate, model))) return false;
	if (!patterns || patterns.length === 0) return true;
	const registryView: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants"> = {
		getAvailable: () => available,
		getCanonicalVariants: (canonicalId, options) =>
			modelRegistry.getCanonicalVariants(canonicalId, { ...options, candidates: available }),
	};
	return resolveModelScopeSync([...patterns], registryView, preferences, credentialSessionId).some(entry =>
		modelsAreEqual(entry.model, model),
	);
}

export function resolveAllowedModelsSync(
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	settings: Settings | undefined,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): Model<Api>[] {
	return resolveAllowedModelsForEnabledPatternsSync(
		settings?.get("enabledModels"),
		modelRegistry,
		preferences,
		credentialSessionId,
	);
}

export async function resolveAllowedModels(
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "getCanonicalVariants">,
	settings: Settings | undefined,
	preferences?: ModelMatchPreferences,
	credentialSessionId?: string,
): Promise<Model<Api>[]> {
	return resolveAllowedModelsSync(modelRegistry, settings, preferences, credentialSessionId);
}

export interface ResolveCliModelResult {
	model: Model<Api> | undefined;
	selector?: string;
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
	error: string | undefined;
}

/** Static provider policy only. The preflight registry's empty auth store cannot prove missing credentials. */
export function cliModelAvailability(
	provider: string,
	registry: Pick<ModelRegistry, "isKnownProvider">,
	settings: Pick<Settings, "get">,
): "provider_not_configured" | "auth_unknown" {
	if (!registry.isKnownProvider(provider) || settings.get("disabledProviders").includes(provider)) {
		return "provider_not_configured";
	}
	return "auth_unknown";
}

/** Activation rewrites non-user defaults before matching, even qualified ones. */
export function cliProfileMayRewriteProvider(
	profile: ModelProfileDefinition,
	selector: string,
	settings: Pick<Settings, "get">,
): boolean {
	const slash = selector.indexOf("/");
	if (
		slash > 0 &&
		profile.alternativeProviderGroups?.some(group => group.length > 1 && group.includes(selector.slice(0, slash)))
	)
		return true;
	if (profile.source === "user" || !settings.get("modelProfile.proxyProvider")?.trim()) return false;
	if (slash < 0) return settings.get("modelProfile.proxyMode") === "always";
	// Registry profiles additionally route their own mapped providers.
	return profile.source === "registry" || PROXY_ROUTABLE_PROVIDER_IDS.has(selector.slice(0, slash));
}

/** Explain matching without changing the CLI resolver's deterministic selection. */
export function cliModelMatchEvidence(
	selector: string,
	modelRegistry: CliModelRegistry,
	aliasIntent?: "preset-equivalent",
): {
	pin: "qualified" | "mismatch" | "none";
	fuzzy: boolean;
	multiple: boolean;
	candidates: { provider: string; model: string }[];
} {
	const models = modelRegistry.getAll();
	const options = { modelRegistry, aliasIntent, allowInvalidThinkingSelectorFallback: false };
	const resolved = resolveSelector(selector.trim(), models, options);
	const pattern = resolved.explicitThinkingLevel
		? splitSelectorThinkingSuffix(selector.trim()).selector
		: selector.trim();
	const context = buildPreferenceContext(models, undefined);
	const exact = findStrictExactModelMatch(pattern, models, context, options);
	// Lifecycle startup compares the parsed pin with the actual provider/id.
	// A slash inside a raw route ID does not satisfy that comparison.
	const expected = parseModelString(selector.trim());
	const pin = !expected
		? "none"
		: exact && formatModelString(exact).toLowerCase() === `${expected.provider}/${expected.id}`.toLowerCase()
			? "qualified"
			: "mismatch";
	const alias = aliasIntent && !exact && resolvePresetEquivalentAlias(selector.trim(), models, options).model;
	const fuzzy = !exact && !alias && Boolean(findFuzzyModelMatch(pattern, models, context));
	// A bare exact ID may rank canonical variants with *different* IDs. Matching
	// each variant in isolation loses the exact ID that established this group.
	const canonical = exact && !pattern.includes("/") ? modelRegistry.getCanonicalId?.(exact) : undefined;
	const matches = models.flatMap(model => {
		if (canonical && modelRegistry.getCanonicalId?.(model) === canonical) return [model];
		const single = [model];
		// Startup filters profile candidates by eligibility before matching. Include
		// alternatives that become selectable when the first choice is absent.
		if (aliasIntent && !pattern.includes("/")) {
			return resolveSelector(selector.trim(), single, options).model ? [model] : [];
		}
		const match = exact
			? findStrictExactModelMatch(pattern, single, context, options)
			: fuzzy
				? findFuzzyModelMatch(pattern, single, context)
				: findGlobMatch(pattern, single, context);
		return match ? [match] : [];
	});
	const candidates = matches.map(model => ({ provider: model.provider, model: model.id }));
	return { pin, fuzzy: !exact && !alias, multiple: candidates.length > 1, candidates };
}

/** Resolve a single model from CLI flags through the staged selector resolver. */
export function resolveCliModel(options: {
	cliProvider?: string;
	cliModel?: string;
	aliasIntent?: "preset-equivalent";
	modelRegistry: CliModelRegistry;
	preferences?: ModelMatchPreferences;
}): ResolveCliModelResult {
	const { cliProvider, cliModel, modelRegistry, preferences } = options;
	if (!cliModel) return { model: undefined, selector: undefined, warning: undefined, error: undefined };

	const availableModels = modelRegistry.getAll();
	if (availableModels.length === 0) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: "No models available. Check your installation or add models to models.json.",
		};
	}

	const provider = cliProvider
		? availableModels.find(model => model.provider.toLowerCase() === cliProvider.toLowerCase())?.provider
		: undefined;
	if (cliProvider && !provider) {
		return {
			model: undefined,
			selector: undefined,
			warning: undefined,
			error: `Unknown provider "${cliProvider}". Use --list-models to see available providers/models.`,
		};
	}

	const modelInput = cliModel.trim();
	const providerPrefix = provider ? `${provider}/` : "";
	const pattern =
		provider && modelInput.toLowerCase().startsWith(providerPrefix.toLowerCase())
			? modelInput.slice(providerPrefix.length)
			: modelInput;
	const candidates = provider
		? availableModels.filter(model => model.provider.toLowerCase() === provider.toLowerCase())
		: availableModels;
	const selectorInput = provider ? `${provider}/${pattern}` : pattern;
	const exactProviderResolved = provider
		? resolveSelector(selectorInput, candidates, {
				allowInvalidThinkingSelectorFallback: false,
				preferences,
			})
		: undefined;
	const resolved = exactProviderResolved?.model
		? exactProviderResolved
		: resolveSelector(provider ? pattern : selectorInput, candidates, {
				allowInvalidThinkingSelectorFallback: false,
				aliasIntent: options.aliasIntent,
				modelRegistry: provider ? undefined : modelRegistry,
				preferences,
			});

	if (!resolved.model) {
		return {
			model: undefined,
			selector: undefined,
			thinkingLevel: undefined,
			warning: resolved.warning,
			error: `Model "${selectorInput}" not found. Use --list-models to see available models.`,
		};
	}

	const suffix = splitSelectorThinkingSuffix(selectorInput);
	const canonicalSelector = suffix.selector.includes("/") ? undefined : suffix.selector;
	const canonicalModel = canonicalSelector
		? modelRegistry.resolveCanonicalModel?.(canonicalSelector, { availableOnly: false, candidates: availableModels })
		: undefined;
	if (isImageOnlyModel(resolved.model)) {
		return {
			model: undefined,
			selector: undefined,
			thinkingLevel: undefined,
			warning: undefined,
			error: IMAGE_ONLY_CHAT_MESSAGE,
		};
	}

	return {
		model: resolved.model,
		selector:
			canonicalModel &&
			canonicalModel.provider === resolved.model.provider &&
			canonicalModel.id === resolved.model.id
				? (modelRegistry.getCanonicalId?.(canonicalModel) ?? canonicalSelector)
				: formatModelString(resolved.model),
		thinkingLevel: resolved.thinkingLevel,
		warning: resolved.warning,
		error: undefined,
	};
}

export interface InitialModelResult {
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	fallbackMessage: string | undefined;
}

/**
 * Find the initial model to use based on priority:
 * 1. CLI args (provider + model)
 * 2. First model from scoped models (if not continuing/resuming)
 * 3. Restored from session (if continuing/resuming)
 * 4. Saved default from settings
 * 5. First available model with valid API key
 */
export async function findInitialModel(options: {
	cliProvider?: string;
	cliModel?: string;
	scopedModels: ScopedModel[];
	isContinuing: boolean;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultThinkingSelector?: ThinkingLevel;
	modelRegistry: InitialModelRegistry;
	credentialSessionId?: string;
}): Promise<InitialModelResult> {
	const {
		cliProvider,
		cliModel,
		scopedModels,
		isContinuing,
		defaultProvider,
		defaultModelId,
		defaultThinkingSelector,
		modelRegistry,
		credentialSessionId,
	} = options;

	let model: Model<Api> | undefined;
	let thinkingLevel: ThinkingLevel | undefined;

	// 1. CLI args take priority
	if (cliProvider && cliModel) {
		const found = resolveProviderModelReference(
			cliProvider,
			cliModel,
			modelRegistry.getAvailable(credentialSessionId),
		);

		if (!found) {
			console.error(chalk.red(`Model ${cliProvider}/${cliModel} not found`));
			process.exit(1);
		}
		return { model: found, thinkingLevel: undefined, fallbackMessage: undefined };
	}

	// 2. Use first model from scoped models (skip if continuing/resuming)
	if (scopedModels.length > 0 && !isContinuing) {
		const scoped = scopedModels[0];
		const scopedThinkingSelector =
			scoped.thinkingLevel === ThinkingLevel.Inherit
				? defaultThinkingSelector
				: (scoped.thinkingLevel ?? defaultThinkingSelector);
		return {
			model: scoped.model,
			thinkingLevel: resolveThinkingLevelForModel(scoped.model, scopedThinkingSelector),
			fallbackMessage: undefined,
		};
	}

	// 3. Try saved default from settings
	if (defaultProvider && defaultModelId) {
		const found = resolveProviderModelReference(
			defaultProvider,
			defaultModelId,
			modelRegistry.getAvailable(credentialSessionId),
		);

		if (found) {
			model = found;
			thinkingLevel = resolveThinkingLevelForModel(found, defaultThinkingSelector);
			return { model, thinkingLevel, fallbackMessage: undefined };
		}
		return {
			model: undefined,
			thinkingLevel: undefined,
			fallbackMessage: `Model ${defaultProvider}/${defaultModelId} not found`,
		};
	}

	// 4. Try first available model with valid API key
	const availableModels = modelRegistry.getAvailable(credentialSessionId);

	if (availableModels.length > 0) {
		// Try to find a default model from known providers
		for (const provider of Object.keys(defaultModelPerProvider) as KnownProvider[]) {
			const defaultId = defaultModelPerProvider[provider];
			const match = availableModels.find(m => m.provider === provider && m.id === defaultId);
			if (match) {
				return { model: match, thinkingLevel: undefined, fallbackMessage: undefined };
			}
		}

		// If no default found, use first available
		return { model: availableModels[0], thinkingLevel: undefined, fallbackMessage: undefined };
	}

	// 5. No model found
	return { model: undefined, thinkingLevel: undefined, fallbackMessage: undefined };
}
