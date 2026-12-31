import { sanitizeText } from "@gajae-code/utils";
import { applyFinalCodexGpt56ContextCap } from "./context-cap-policy";
import {
	beginModelCacheRefresh,
	DEMOTED_WITHDRAWAL_EVIDENCE_VERSION,
	insertModelCacheIfAbsent,
	MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION,
	readModelCache,
	updateModelCacheIfUnchanged,
	writeModelCacheIfNewer,
} from "./model-cache";
import { isRetiredModel, isRetiredModelKey } from "./model-retirements";
import { applyGeneratedModelPolicies, enrichModelThinking } from "./model-thinking";
import { type GeneratedProvider, getBundledModels } from "./models";
import { UNK_CONTEXT_WINDOW, UNK_MAX_TOKENS } from "./provider-models/openai-compat";
import type { Api, Model, Provider } from "./types";
import { isSafeCatalogModelId } from "./utils/discovery/openai-compatible";

const DEFAULT_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const NON_AUTHORITATIVE_RETRY_MS = 5 * 60 * 1000;

// Coalescing guards the implicit cold-start strategy only: an explicit
// "online" refresh owns its fetch so a newer probe can always supersede an
// older in-flight refresh (the registry pins that ordering), and callers never
// block behind a refresh whose completion they may be expected to unblock.
// A legacy or missing row has no dynamic-ID marker, so concurrent cold-start
// resolutions would otherwise all fetch before the first one can publish it.
const legacyDynamicRefreshes = new Map<string, Promise<void>>();

function legacyDynamicRefreshKey(providerId: Provider, cacheDbPath: string | undefined, provenance: string): string {
	return `${cacheDbPath ?? "<default>"}\0${providerId}\0${provenance}`;
}

/**
 * Controls when dynamic endpoint models should be fetched.
 */
export type ModelRefreshStrategy = "online" | "offline" | "online-if-uncached";

/**
 * Hook for loading and mapping models.dev fallback data into canonical model objects.
 */
export interface ModelsDevFallback<TApi extends Api = Api, TPayload = unknown> {
	/** Fetches raw fallback payload (for example from models.dev). */
	fetch(): Promise<TPayload>;
	/** Maps payload into provider models. */
	map(payload: TPayload, providerId: Provider): readonly Model<TApi>[];
}

/**
 * Dynamic discovery result that carries explicit withdrawal evidence alongside
 * the admitted models from the same response.
 */
export interface DynamicModelFetchResult<TApi extends Api = Api> {
	models: readonly Model<TApi>[];
	withheldModelIds?: readonly string[];
}

interface FetchedDynamicModels<TApi extends Api> {
	models: Model<TApi>[];
	withheldModelIds?: readonly string[];
}

/**
 * Configuration for provider model resolution.
 */
export interface ModelManagerOptions<TApi extends Api = Api, TModelsDevPayload = unknown> {
	/** Provider id used for static lookup and cache namespacing. */
	providerId: Provider;
	/** Optional static list override. When omitted, bundled models.json is used. */
	staticModels?: readonly Model<TApi>[];
	/** Optional override for the cache database path. Default: <agent-dir>/models.db. */
	cacheDbPath?: string;
	/** Maximum cache age in milliseconds before considered stale. Default: 24h. */
	cacheTtlMs?: number;
	/** Optional dynamic endpoint fetcher. */
	fetchDynamicModels?: () => Promise<readonly Model<TApi>[] | null>;
	/** Optional dynamic endpoint fetcher that also reports explicitly withheld IDs from the same response. */
	fetchDynamicModelsWithWithdrawals?: () => Promise<DynamicModelFetchResult<TApi> | null>;
	/** Optional models.dev fallback hook. */
	modelsDev?: ModelsDevFallback<TApi, TModelsDevPayload>;
	/** Clock override for deterministic tests. */
	now?: () => number;
	/** Optional guard that must permit cache publication. Default: writes are permitted. */
	canPublishCache?: () => boolean;
	/** Credential-and-endpoint identity required to reuse dynamic catalog IDs. */
	cacheDynamicModelProvenance?: string;
	/**
	 * Prior discovery identity that may serve its same-context cache row only as a
	 * stale fallback when a refresh fails. It is never admitted as current or
	 * persisted under the new provenance.
	 */
	staleFallbackCacheDynamicModelProvenance?: string;
	/**
	 * Whether GitHub Copilot discovery is using an OAuth subscription credential.
	 * Subscription inventories require a fresh bound snapshot on offline reads;
	 * API-key credentials may serve an expired cache from the same credential.
	 */
	copilotSubscriptionAuth?: boolean;
	/** Discovery User-Agent (e.g., for Antigravity): cache invalidates on change. */
	discoveryUserAgent?: string;
}

/**
 * Resolution result.
 *
 * `stale` is false when the resolved catalog is authoritative for the selected provider:
 * - dynamic endpoint data was fetched in this call,
 * - a still-fresh authoritative cache was reused in `online-if-uncached` mode, or
 * - the provider has no dynamic fetcher configured.
 */
export interface ModelResolutionResult<TApi extends Api = Api> {
	models: Model<TApi>[];
	stale: boolean;
	/** Whether the cache row consulted for this resolution was still within its TTL. */
	cacheFresh: boolean;
	/** Whether the consulted cache row was authoritative. */
	cacheAuthoritative: boolean;
	/** Whether this resolution successfully fetched dynamic models. */
	fetched: boolean;
	/**
	 * IDs returned by a current authoritative dynamic provider catalog. This is
	 * deliberately distinct from `models`, which merges static and cached data.
	 */
	dynamicModelIds?: readonly string[];
	/**
	 * IDs explicitly withdrawn by the authoritative discovery response or cache
	 * row. `undefined` means the resolution had no trusted withdrawal evidence;
	 * `[]` means the evidence explicitly reported no withdrawals.
	 */
	withheldModelIds?: readonly string[];
	/**
	 * True when a failed refresh rejected or could not verify its persisted cache
	 * fallback snapshot. Callers enforcing withdrawal-aware provenance must fail
	 * closed on previously published dynamic rows instead of re-reading the shared
	 * row, which another process may have restored in the meantime.
	 */
	fallbackSnapshotRejected: boolean;
	/** A newer publication supplied verified dynamic IDs, not a fresh probe by this caller. */
	supersedingCatalog?: { readonly updatedAt: number };
}

/**
 * Stateful facade over provider model resolution.
 */
export interface ModelManager<TApi extends Api = Api> {
	refresh(strategy?: ModelRefreshStrategy): Promise<ModelResolutionResult<TApi>>;
}

/**
 * Creates a reusable provider model manager.
 */
export function createModelManager<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): ModelManager<TApi> {
	return {
		refresh(strategy: ModelRefreshStrategy = "online-if-uncached") {
			return resolveProviderModels(options, strategy);
		},
	};
}

/**
 * Cheap fast path for trusted model sources (bundled literals, our own cache rows).
 * Skips per-field validation; only guards against catastrophically corrupt rows.
 */
function passModelList<TApi extends Api>(value: unknown): Model<TApi>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const out: Model<TApi>[] = [];
	for (const item of value) {
		if (item === null || typeof item !== "object") {
			continue;
		}
		const candidate = item as { id?: unknown; provider?: unknown };
		if (!isSafeCatalogModelId(candidate.id)) {
			continue;
		}
		if (typeof candidate.provider === "string" && isRetiredModelKey(candidate.provider, candidate.id)) {
			continue;
		}
		const model = enrichModelThinking(item as Model<TApi>);
		out.push({ ...model, name: sanitizeModelDisplayName(model.name, model.id) });
	}
	applyGeneratedModelPolicies(out as Model<Api>[]);
	return applyFinalCodexGpt56ContextCap(out);
}

/**
 * Resolves provider models with source precedence:
 * static -> models.dev -> cache -> dynamic.
 *
 * Later sources override earlier ones by model id.
 */
export async function resolveProviderModels<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	strategy: ModelRefreshStrategy = "online-if-uncached",
): Promise<ModelResolutionResult<TApi>> {
	const provenance = options.cacheDynamicModelProvenance;
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const legacyCache = readModelCache<TApi>(
		options.providerId,
		ttlMs,
		now,
		options.cacheDbPath,
		options.discoveryUserAgent,
	);
	if (
		strategy !== "online-if-uncached" ||
		(typeof options.fetchDynamicModels !== "function" &&
			typeof options.fetchDynamicModelsWithWithdrawals !== "function") ||
		provenance === undefined ||
		(legacyCache !== null && legacyCache.dynamicModelIds !== undefined)
	) {
		return resolveProviderModelsUncoalesced(options, strategy);
	}

	const refreshKey = legacyDynamicRefreshKey(options.providerId, options.cacheDbPath, provenance);
	const inFlightRefresh = legacyDynamicRefreshes.get(refreshKey);
	if (inFlightRefresh) {
		await inFlightRefresh;
		return resolveProviderModelsUncoalesced(options, strategy);
	}

	const refreshCompletion = Promise.withResolvers<void>();
	legacyDynamicRefreshes.set(refreshKey, refreshCompletion.promise);
	try {
		return await resolveProviderModelsUncoalesced(options, strategy);
	} finally {
		if (legacyDynamicRefreshes.get(refreshKey) === refreshCompletion.promise) {
			legacyDynamicRefreshes.delete(refreshKey);
		}
		refreshCompletion.resolve();
	}
}

async function resolveProviderModelsUncoalesced<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	strategy: ModelRefreshStrategy = "online-if-uncached",
): Promise<ModelResolutionResult<TApi>> {
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const dbPath = options.cacheDbPath;
	const staticModels = passModelList<TApi>(
		options.staticModels ?? getBundledModels(options.providerId as GeneratedProvider),
	);
	const cache = readModelCache<TApi>(options.providerId, ttlMs, now, dbPath, options.discoveryUserAgent);
	const dynamicFetcher = options.fetchDynamicModels;
	const dynamicWithdrawalsFetcher = options.fetchDynamicModelsWithWithdrawals;
	const hasDynamicFetcher = typeof dynamicFetcher === "function" || typeof dynamicWithdrawalsFetcher === "function";
	const requiresWithdrawalEvidence = typeof dynamicWithdrawalsFetcher === "function";
	const cacheRowHasWithdrawalEvidence = (
		row:
			| {
					withdrawalEvidenceVersion?: number;
					authoritative: boolean;
					dynamicModelIds?: readonly string[] | undefined;
			  }
			| null
			| undefined,
	): boolean =>
		!requiresWithdrawalEvidence ||
		row == null ||
		row.withdrawalEvidenceVersion === MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION ||
		(row.withdrawalEvidenceVersion === DEMOTED_WITHDRAWAL_EVIDENCE_VERSION &&
			!row.authoritative &&
			row.dynamicModelIds?.length === 0);
	const cacheWithdrawalEvidenceCompatible = cacheRowHasWithdrawalEvidence(cache);
	const cacheDynamicModelIdsCurrent =
		cache?.dynamicModelIds !== undefined &&
		cache.dynamicModelProvenance !== undefined &&
		cache.dynamicModelProvenance === options.cacheDynamicModelProvenance;
	const requiresBoundDynamicCache = hasDynamicFetcher && options.cacheDynamicModelProvenance !== undefined;
	const cacheProvenanceMismatch =
		cache !== null &&
		(cache.dynamicModelIds !== undefined ? !cacheDynamicModelIdsCurrent : requiresBoundDynamicCache);
	// A provider that supplies cache provenance has opted into live-catalog
	// authority. Rows written before that provider enabled discovery have no
	// dynamic IDs, so they must be synchronized once rather than suppressing
	// the first live fetch for their full TTL.
	const cacheNeedsInitialDynamicRefresh =
		hasDynamicFetcher &&
		options.cacheDynamicModelProvenance !== undefined &&
		!options.cacheDynamicModelProvenance.startsWith("gajae:non-cacheable-") &&
		cache?.dynamicModelIds === undefined;
	const hasAuthoritativeCache =
		!hasDynamicFetcher ||
		(cacheWithdrawalEvidenceCompatible &&
			(cache?.authoritative ?? false) &&
			(!cacheNeedsInitialDynamicRefresh && requiresBoundDynamicCache
				? cacheDynamicModelIdsCurrent
				: cache?.dynamicModelIds === undefined || cacheDynamicModelIdsCurrent));
	// Retained withdrawals are explicit evidence from the same-provenance
	// snapshot, not authority over the admitted model list: a failed refresh may
	// demote the row while preserving both the last admitted models and their
	// withdrawals. Trust that evidence for any fresh, provenance-bound row so a
	// warm peer can still retire withdrawn IDs during the non-authoritative
	// retry interval; legacy/unbound rows and foreign contexts remain excluded.
	const cacheWithheldModelIds =
		cache?.fresh && cacheDynamicModelIdsCurrent && cacheWithdrawalEvidenceCompatible
			? cache.withheldModelIds
			: undefined;
	// Copilot's picker loads offline before visiting the provider tab. Return the
	// subscription IDs from the very same verified snapshot as the models, never
	// from a second read that another account could have replaced.
	const copilotOffline = options.providerId === "github-copilot" && strategy === "offline";
	const copilotSubscriptionOffline = copilotOffline && options.copilotSubscriptionAuth === true;
	if (
		copilotOffline &&
		(!cache?.authoritative ||
			!cacheWithdrawalEvidenceCompatible ||
			!cacheRowMatchesBoundDynamicProvenance(cache, options.cacheDynamicModelProvenance) ||
			(copilotSubscriptionOffline && !cache?.fresh))
	) {
		return {
			models: staticModels,
			stale: true,
			cacheFresh: cache?.fresh ?? false,
			cacheAuthoritative: false,
			fetched: false,
			fallbackSnapshotRejected: false,
		};
	}
	const cachedDynamicModelIds =
		(strategy === "online-if-uncached" || copilotOffline) &&
		cacheDynamicModelIdsCurrent &&
		cacheWithdrawalEvidenceCompatible
			? cache.dynamicModelIds
			: undefined;
	const cacheAgeMs = cache ? now() - cache.updatedAt : Number.POSITIVE_INFINITY;
	// Old demotions erased the only distinction between a public-only row
	// and a dynamic admission with the same ID. Keep withdrawals offline,
	// but do not wait out backoff before trying to recover that evidence.
	let ambiguousDemotion = false;
	if (
		strategy === "online-if-uncached" &&
		requiresWithdrawalEvidence &&
		cache?.fresh &&
		!cache.authoritative &&
		cache.withdrawalEvidenceVersion === MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION &&
		cacheDynamicModelIdsCurrent &&
		cache.dynamicModelIds?.length === 0 &&
		cacheWithheldModelIds?.length
	) {
		const unresolved = new Set(cacheWithheldModelIds);
		for (const model of staticModels) unresolved.delete(model.id);
		ambiguousDemotion = cache.models.some(model => unresolved.has(model.id));
	}
	const shouldFetchFromNetwork =
		// A bound row whose dynamic IDs are defined but stale belongs to a
		// different discovery context: force the validation fetch immediately,
		// on every non-offline visit, until a row for this context lands.
		// A row with no dynamic IDs (a failed-fetch tombstone, or a legacy
		// provenance-less row) cannot prove foreignness, never serves its
		// models in a bound context, and is non-authoritative — so its refetch
		// cadence follows the standard non-authoritative retry backoff instead
		// of hammering a failing endpoint on every provider-tab visit.
		(cacheNeedsInitialDynamicRefresh ||
			ambiguousDemotion ||
			!cacheWithdrawalEvidenceCompatible ||
			(cacheProvenanceMismatch && cache?.dynamicModelIds !== undefined)) &&
		strategy !== "offline"
			? true
			: shouldFetchRemoteSources(strategy, cache?.fresh ?? false, hasAuthoritativeCache, cacheAgeMs);
	const staticFingerprint = fingerprintStatic(staticModels);

	// Cold-start fast path: when a fresh, authoritative cache exists, the network
	// fetch is skipped, AND the static catalog slice is byte-identical to what
	// was merged in last time, the cache row IS the authoritative merge result.
	// Re-running `mergeDynamicModels(static, cache)` would just rebuild the same
	// objects (~800ms in the steady-state cold-start profile for `gjc -p hi`).
	if (
		!shouldFetchFromNetwork &&
		cache?.fresh &&
		hasAuthoritativeCache &&
		cache.staticFingerprint === staticFingerprint &&
		cache.staticFingerprint.length > 0
	) {
		// Transport repair persists the full row. Withdrawals only mask the read
		// for their original TTL; a repair must not erase the public source.
		const cachedModels = passModelList<TApi>(cache.models);
		if (!hasStaticTransportDrift(staticModels, cachedModels)) {
			return {
				models: excludeWithdrawnModels(cachedModels, cacheWithheldModelIds, staticModels, cache.dynamicModelIds),
				stale: false,
				cacheFresh: true,
				cacheAuthoritative: cache.authoritative,
				fetched: false,
				dynamicModelIds: cachedDynamicModelIds,
				withheldModelIds: cacheWithheldModelIds,
				fallbackSnapshotRejected: false,
			};
		}
		const repairedModels = mergeDynamicModels(staticModels, cachedModels);
		if (options.canPublishCache?.() ?? true) {
			// Preserve the observed row's refresh order: a cache-derived repair must not
			// fence an in-flight refresh that already allocated a newer order.
			updateModelCacheIfUnchanged(
				options.providerId,
				cache.updatedAt,
				cache.dynamicModelIds,
				cache.dynamicModelProvenance,
				cache.models,
				cache.discoveryUserAgent,
				options.providerId === "github-copilot" || cache.withheldModelIds?.length ? cache.updatedAt : now(),
				repairedModels,
				cache.authoritative,
				staticFingerprint,
				dbPath,
				cache.dynamicModelIds,
				cache.dynamicModelProvenance,
				options.discoveryUserAgent,
				cache.withheldModelIds,
				cache.withheldModelIds,
			);
		}
		return {
			models: excludeWithdrawnModels(repairedModels, cacheWithheldModelIds, staticModels, cache.dynamicModelIds),
			stale: false,
			cacheFresh: true,
			cacheAuthoritative: cache.authoritative,
			fetched: false,
			dynamicModelIds: cachedDynamicModelIds,
			withheldModelIds: cacheWithheldModelIds,
			fallbackSnapshotRejected: false,
		};
	}

	// Allocate the refresh order before awaiting the network fetch so a later-started
	// cross-process refresh owns a higher order even when an older fetch finishes last.
	const refreshOrder = shouldFetchFromNetwork ? beginModelCacheRefresh(dbPath) : null;
	const fetchedDynamicModelsPromise: Promise<FetchedDynamicModels<TApi> | null> | null = shouldFetchFromNetwork
		? dynamicWithdrawalsFetcher
			? fetchDynamicModelsWithWithdrawals(dynamicWithdrawalsFetcher)
			: dynamicFetcher
				? fetchDynamicModels(dynamicFetcher)
				: null
		: null;
	const [fetchedModelsDevModels, fetchedDynamicModels]: [Model<TApi>[] | null, FetchedDynamicModels<TApi> | null] =
		shouldFetchFromNetwork
			? await Promise.all([fetchModelsDev(options), fetchedDynamicModelsPromise ?? Promise.resolve(null)] as const)
			: [null, null];
	const modelsDevModels = normalizeModelList<TApi>(fetchedModelsDevModels ?? []);
	const shouldUseFreshCacheAsAuthoritative =
		strategy === "online-if-uncached" && (cache?.fresh ?? false) && hasAuthoritativeCache;
	const dynamicFetchSucceeded = fetchedDynamicModels !== null;
	const fetchedWithheldModelIds = fetchedDynamicModels?.withheldModelIds;
	// Stale-while-error fallback: cached dynamic rows may only serve when their
	// provenance still matches the current request context. A fetch forced by a
	// provenance mismatch means the cache belongs to a different discovery
	// context (e.g. another tenant's header), so a failed refetch must fail
	// closed on those rows instead of surfacing them as selectable models. The
	// explicit "offline" strategy normally keeps serving last-known rows:
	// local-only mode has no network attempt whose failure would warrant
	// withholding them.
	const cacheModelsServeCurrentContext =
		cacheWithdrawalEvidenceCompatible && (!cacheProvenanceMismatch || strategy === "offline");
	let cacheModels =
		dynamicFetchSucceeded || !cacheModelsServeCurrentContext ? [] : normalizeModelList<TApi>(cache?.models ?? []);
	cacheModels = excludeWithdrawnModels(cacheModels, cacheWithheldModelIds, staticModels, cache?.dynamicModelIds);
	let fallbackWithheldModelIds: readonly string[] | undefined;
	let fallbackApprovedDynamicModelIds: readonly string[] | undefined;
	let fallbackSnapshotRejected = false;
	const dynamicModels = fetchedDynamicModels?.models ?? [];
	const dynamicModelIds = dynamicModels.map(model => model.id);
	const mergedWithCache = mergeDynamicModels(mergeModelSources(staticModels, modelsDevModels), cacheModels);
	const models = excludeWithdrawnModels(
		applyFinalCodexGpt56ContextCap(mergeDynamicModels(mergedWithCache, dynamicModels)),
		fetchedWithheldModelIds,
		staticModels,
		dynamicModelIds,
	);
	const dynamicAuthoritative =
		!hasDynamicFetcher ||
		dynamicFetchSucceeded ||
		(shouldUseFreshCacheAsAuthoritative && cacheModelsServeCurrentContext);
	if (shouldFetchFromNetwork) {
		if (dynamicFetchSucceeded) {
			const snapshotModels = applyFinalCodexGpt56ContextCap(
				mergeDynamicModels(mergeModelSources(staticModels, modelsDevModels), dynamicModels),
			);
			// A null order means the cache was unavailable, so no ordered publication
			// attempted or rejected this result; keep the fetched catalog current.
			if (refreshOrder !== null && (options.canPublishCache?.() ?? true)) {
				const wroteCache = writeModelCacheIfNewer(
					options.providerId,
					refreshOrder,
					now(),
					snapshotModels,
					true,
					staticFingerprint,
					dbPath,
					dynamicModelIds,
					options.cacheDynamicModelProvenance,
					options.discoveryUserAgent,
					fetchedWithheldModelIds,
				);
				if (wroteCache === false) {
					// A later-started refresh already published the provider's current
					// evidence (success or failure). Reject this late response instead of
					// returning it as a fresh fetch, and re-read the winner. Same-provenance
					// evidence may be surfaced; foreign or unreadable rows fail closed
					// rather than mixing discovery contexts.
					const winner = readModelCache<TApi>(options.providerId, ttlMs, now, dbPath, options.discoveryUserAgent);
					const usable = normalizeModelList<TApi>(winner?.models ?? []);
					// Two missing provenance values do not identify the same account.
					const winnerMatchesCurrentContext =
						!!options.cacheDynamicModelProvenance &&
						cacheRowMatchesBoundDynamicProvenance(winner, options.cacheDynamicModelProvenance) &&
						cacheRowHasWithdrawalEvidence(winner) &&
						usable.length === winner.models.length &&
						usable.every(model => model.provider === options.providerId);
					const accepted =
						winnerMatchesCurrentContext &&
						winner.staticFingerprint === staticFingerprint &&
						(options.providerId !== "github-copilot" || (winner.fresh && winner.authoritative))
							? winner
							: null;
					// Keep independent public metadata, but do not resurrect a losing dynamic
					// ID or bypass a subscription listing or explicit withdrawal.
					const excluded = new Set(dynamicModelIds);
					const withheldModelIds = accepted?.fresh ? accepted.withheldModelIds : undefined;
					for (const id of withheldModelIds ?? []) excluded.add(id);
					const usableModels = excludeWithdrawnModels(
						usable,
						withheldModelIds,
						staticModels,
						accepted?.dynamicModelIds,
					);
					const fallback =
						options.providerId === "github-copilot"
							? staticModels
							: mergeModelSources(
									staticModels,
									modelsDevModels.filter(model => !excluded.has(model.id)),
								);
					return {
						models: applyFinalCodexGpt56ContextCap(mergeDynamicModels(fallback, accepted ? usableModels : [])),
						stale: true,
						fetched: false,
						cacheFresh: accepted?.fresh ?? false,
						cacheAuthoritative: accepted?.authoritative ?? false,
						dynamicModelIds: accepted?.fresh && accepted.authoritative ? accepted.dynamicModelIds : undefined,
						withheldModelIds,
						fallbackSnapshotRejected: !accepted,
						...(accepted?.fresh && accepted.authoritative && accepted.dynamicModelIds !== undefined
							? { supersedingCatalog: { updatedAt: accepted.updatedAt } }
							: {}),
					};
				}
			}
		} else {
			// Dynamic fetch failed or was not attempted — update cache with a non-authoritative snapshot so
			// stale state remains visible while retry backoff still applies. Re-read
			// the current row and trust only that row's provenance and dynamic IDs,
			// not the initial cacheProvenanceMismatch snapshot. A concurrent writer
			// may have replaced the provider row. This reread filters mismatched
			// discovery User-Agents, while the checks below enforce dynamic provenance.
			const latestCache = readModelCache<TApi>(options.providerId, ttlMs, now, dbPath, options.discoveryUserAgent);
			// A failed Copilot probe is not a successful empty subscription. Keep the
			// verified snapshot's original expiry and never publish it as a live fetch.
			const copilotFallback = (row: typeof latestCache): ModelResolutionResult<TApi> | undefined => {
				if (
					options.providerId !== "github-copilot" ||
					!hasDynamicFetcher ||
					!row?.fresh ||
					!row.authoritative ||
					!cacheRowHasWithdrawalEvidence(row) ||
					!cacheRowMatchesBoundDynamicProvenance(row, options.cacheDynamicModelProvenance)
				)
					return undefined;
				return {
					models: excludeWithdrawnModels(
						mergeDynamicModels(
							mergeModelSources(staticModels, modelsDevModels),
							normalizeModelList<TApi>(row.models),
						),
						row.withheldModelIds,
						staticModels,
						row.dynamicModelIds,
					),
					dynamicModelIds: row.dynamicModelIds,
					withheldModelIds: row.withheldModelIds,
					fallbackSnapshotRejected: false,
					fetched: false,
					stale: true,
					cacheFresh: true,
					cacheAuthoritative: true,
				};
			};
			const subscription = copilotFallback(latestCache);
			if (subscription) return subscription;
			const latestCacheMatchesCurrentContext =
				cacheRowHasWithdrawalEvidence(latestCache) &&
				(options.cacheDynamicModelProvenance === undefined
					? latestCache !== null && latestCache.dynamicModelIds === undefined
					: cacheRowMatchesBoundDynamicProvenance(latestCache, options.cacheDynamicModelProvenance));
			const latestCacheMatchesStaleFallback =
				cacheRowHasWithdrawalEvidence(latestCache) &&
				cacheRowMatchesBoundDynamicProvenance(latestCache, options.staleFallbackCacheDynamicModelProvenance);
			const latestCacheIsLegacy =
				cache?.dynamicModelIds === undefined && latestCache !== null && latestCache.dynamicModelIds === undefined;
			// An unbound context (the provider supplies no dynamic provenance) has no
			// foreign-context risk, so a legacy row keeps serving its models through a
			// failed refetch instead of blanking the catalog and overwriting the row
			// with an empty snapshot.
			const latestCacheServesLegacyRow =
				latestCacheIsLegacy &&
				options.cacheDynamicModelProvenance === undefined &&
				cacheRowHasWithdrawalEvidence(latestCache);
			// #7748: Track whether the row has been modified or inserted by a concurrent writer.
			// This prevents us from overwriting concurrent updates when models.dev succeeds.
			// Compare all fields that could affect cache semantics:
			// updatedAt, dynamicModelIds, dynamicModelProvenance, discoveryUserAgent, models,
			// and also authoritative/staticFingerprint even though SQL CAS doesn't validate them.
			// Two cases:
			// 1. cache !== null: initial read found a row, check if re-read shows different values
			// 2. cache === null: initial read found no row, but re-read found one (concurrent insert)
			const latestCacheWasModifiedByConcurrentWriter =
				latestCache !== null &&
				(cache === null ||
					cache.updatedAt !== latestCache.updatedAt ||
					cache.authoritative !== latestCache.authoritative ||
					cache.staticFingerprint !== latestCache.staticFingerprint ||
					JSON.stringify(cache.dynamicModelIds) !== JSON.stringify(latestCache.dynamicModelIds) ||
					cache.dynamicModelProvenance !== latestCache.dynamicModelProvenance ||
					(cache.discoveryUserAgent ?? undefined) !== (latestCache.discoveryUserAgent ?? undefined) ||
					JSON.stringify(cache.withheldModelIds) !== JSON.stringify(latestCache.withheldModelIds) ||
					JSON.stringify(cache.models) !== JSON.stringify(latestCache.models));
			const fallbackCacheRetainsWithdrawals =
				options.cacheDynamicModelProvenance !== undefined && latestCacheMatchesCurrentContext && latestCache?.fresh;
			const fallbackCacheModels =
				(latestCacheMatchesCurrentContext || latestCacheServesLegacyRow || latestCacheMatchesStaleFallback) &&
				latestCache !== null
					? normalizeModelList<TApi>(latestCache.models)
					: [];
			// A failed explicit online refresh may still apply withdrawals retained by
			// a fresh, same-provenance fallback snapshot — even a row an earlier
			// failure demoted — without treating its stale model list as a full
			// authoritative replacement.
			fallbackWithheldModelIds = fallbackCacheRetainsWithdrawals ? latestCache?.withheldModelIds : undefined;
			fallbackApprovedDynamicModelIds = fallbackCacheRetainsWithdrawals ? latestCache?.dynamicModelIds : undefined;
			cacheModels = excludeWithdrawnModels(
				fallbackCacheModels,
				fallbackWithheldModelIds,
				staticModels,
				fallbackApprovedDynamicModelIds,
			);
			fallbackSnapshotRejected =
				latestCache === null ||
				(!latestCacheMatchesCurrentContext && !latestCacheServesLegacyRow && !latestCacheMatchesStaleFallback);
			// A concurrent writer can win the conditional cache update after our
			// reread. Re-read the winner and apply its model list and withdrawal
			// evidence together; if the winner cannot be verified, fail closed.
			let lostCacheWrite = false;
			const applyVerifiedWinnerOrFailClosed = (winner: typeof latestCache): void => {
				const winnerMatchesCurrentContext =
					cacheRowHasWithdrawalEvidence(winner) &&
					(options.cacheDynamicModelProvenance === undefined
						? winner !== null && winner.dynamicModelIds === undefined
						: cacheRowMatchesBoundDynamicProvenance(winner, options.cacheDynamicModelProvenance));
				const winnerMatchesStaleFallback =
					cacheRowHasWithdrawalEvidence(winner) &&
					cacheRowMatchesBoundDynamicProvenance(winner, options.staleFallbackCacheDynamicModelProvenance);
				const winnerIsLegacy =
					cache?.dynamicModelIds === undefined && winner !== null && winner.dynamicModelIds === undefined;
				const winnerServesLegacyRow =
					winnerIsLegacy &&
					options.cacheDynamicModelProvenance === undefined &&
					cacheRowHasWithdrawalEvidence(winner);
				if (
					winner !== null &&
					(winnerMatchesCurrentContext || winnerServesLegacyRow || winnerMatchesStaleFallback)
				) {
					fallbackWithheldModelIds =
						options.cacheDynamicModelProvenance !== undefined && winnerMatchesCurrentContext && winner.fresh
							? winner.withheldModelIds
							: undefined;
					fallbackApprovedDynamicModelIds = winnerMatchesCurrentContext ? winner.dynamicModelIds : undefined;
					cacheModels = excludeWithdrawnModels(
						normalizeModelList<TApi>(winner.models),
						fallbackWithheldModelIds,
						staticModels,
						fallbackApprovedDynamicModelIds,
					);
					fallbackSnapshotRejected = false;
					return;
				}
				cacheModels = [];
				fallbackWithheldModelIds = undefined;
				fallbackApprovedDynamicModelIds = undefined;
				fallbackSnapshotRejected = true;
			};
			// #7748: If we successfully fetched from models.dev, write the cache even if the
			// stored provenance doesn't match the current context. A provenance mismatch
			// should trigger a rewrite, not skip the write.
			const fetchedModelsDevSuccessfully = fetchedModelsDevModels !== null;
			if (refreshOrder !== null && (options.canPublishCache?.() ?? true)) {
				const snapshotModels = applyFinalCodexGpt56ContextCap(
					mergeDynamicModels(mergeModelSources(staticModels, modelsDevModels), fallbackCacheModels),
				);
				if (
					latestCache !== null &&
					(latestCacheMatchesCurrentContext || latestCacheIsLegacy) &&
					!latestCacheWasModifiedByConcurrentWriter
				) {
					const updated = updateModelCacheIfUnchanged(
						options.providerId,
						latestCache.updatedAt,
						latestCache.dynamicModelIds,
						latestCache.dynamicModelProvenance,
						latestCache.models,
						latestCache.discoveryUserAgent,
						now(),
						snapshotModels,
						false,
						staticFingerprint,
						dbPath,
						options.cacheDynamicModelProvenance === undefined ? undefined : [],
						options.cacheDynamicModelProvenance,
						options.discoveryUserAgent,
						latestCache.withheldModelIds,
						// Demotion clears the dynamic IDs. Do not turn a duplicate
						// admission into a new withdrawal when that evidence is dropped.
						fallbackWithheldModelIds?.filter(id => !fallbackApprovedDynamicModelIds?.includes(id)),
						refreshOrder,
					);
					lostCacheWrite = !updated;
				} else if (latestCache == null) {
					const inserted = insertModelCacheIfAbsent(
						options.providerId,
						now(),
						snapshotModels,
						false,
						staticFingerprint,
						dbPath,
						options.cacheDynamicModelProvenance === undefined ? undefined : [],
						options.cacheDynamicModelProvenance,
						options.discoveryUserAgent,
						undefined,
						refreshOrder,
					);
					lostCacheWrite = !inserted;
				} else if (
					fetchedModelsDevSuccessfully &&
					latestCache !== null &&
					!latestCacheWasModifiedByConcurrentWriter
				) {
					// Provenance mismatch and we just fetched models.dev successfully:
					// replace the old row with the new content and updated provenance,
					// but only if the row is still unchanged (compare-and-swap to avoid
					// overwriting concurrent writes from other discovery contexts).
					const updated = updateModelCacheIfUnchanged(
						options.providerId,
						latestCache.updatedAt,
						latestCache.dynamicModelIds,
						latestCache.dynamicModelProvenance,
						latestCache.models,
						latestCache.discoveryUserAgent,
						now(),
						snapshotModels,
						false,
						staticFingerprint,
						dbPath,
						options.cacheDynamicModelProvenance === undefined ? undefined : [],
						options.cacheDynamicModelProvenance,
						options.discoveryUserAgent,
						latestCache.withheldModelIds,
						undefined,
						refreshOrder,
					);
					lostCacheWrite = !updated;
				}
			}
			if (lostCacheWrite) {
				const winner = readModelCache<TApi>(options.providerId, ttlMs, now, dbPath, options.discoveryUserAgent);
				const winningSubscription = copilotFallback(winner);
				if (winningSubscription) return winningSubscription;
				applyVerifiedWinnerOrFailClosed(winner);
			}
		}
	}
	const returnedModels =
		shouldFetchFromNetwork && !dynamicFetchSucceeded
			? excludeWithdrawnModels(
					applyFinalCodexGpt56ContextCap(
						mergeDynamicModels(mergeModelSources(staticModels, modelsDevModels), cacheModels),
					),
					fallbackWithheldModelIds,
					staticModels,
					fallbackApprovedDynamicModelIds,
				)
			: models;
	return {
		models: returnedModels,
		stale: !dynamicAuthoritative,
		cacheFresh: cache?.fresh ?? false,
		cacheAuthoritative: cache?.authoritative ?? false,
		fetched: shouldFetchFromNetwork && dynamicFetchSucceeded,
		dynamicModelIds: dynamicFetchSucceeded
			? dynamicModelIds
			: shouldUseFreshCacheAsAuthoritative || copilotOffline
				? cachedDynamicModelIds
				: undefined,
		withheldModelIds: dynamicFetchSucceeded
			? fetchedWithheldModelIds
			: shouldFetchFromNetwork
				? fallbackWithheldModelIds
				: cacheWithheldModelIds,
		fallbackSnapshotRejected,
	};
}

async function fetchModelsDev<TApi extends Api, TModelsDevPayload>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): Promise<Model<TApi>[] | null> {
	if (!options.modelsDev) {
		return null;
	}

	try {
		const payload = await options.modelsDev.fetch();
		return normalizeModelList<TApi>(options.modelsDev.map(payload, options.providerId));
	} catch {
		return null;
	}
}

async function fetchDynamicModels<TApi extends Api>(
	fetcher: () => Promise<readonly Model<TApi>[] | null>,
): Promise<FetchedDynamicModels<TApi> | null> {
	try {
		const models = await fetcher();
		if (models === null) {
			return null;
		}
		return { models: normalizeModelList<TApi>(models) };
	} catch {
		return null;
	}
}

async function fetchDynamicModelsWithWithdrawals<TApi extends Api>(
	fetcher: () => Promise<DynamicModelFetchResult<TApi> | null>,
): Promise<FetchedDynamicModels<TApi> | null> {
	try {
		const result = await fetcher();
		if (result === null) {
			return null;
		}
		return {
			models: normalizeModelList<TApi>(result.models),
			withheldModelIds: result.withheldModelIds,
		};
	} catch {
		return null;
	}
}

function cacheRowMatchesBoundDynamicProvenance<
	TCache extends {
		models: readonly { id: string }[];
		dynamicModelIds?: readonly string[];
		dynamicModelProvenance?: string;
	},
>(
	cache: TCache | null | undefined,
	expectedProvenance: string | undefined,
): cache is TCache & { dynamicModelIds: readonly string[]; dynamicModelProvenance: string } {
	if (
		cache == null ||
		cache.dynamicModelIds === undefined ||
		cache.dynamicModelProvenance === undefined ||
		expectedProvenance === undefined ||
		cache.dynamicModelProvenance !== expectedProvenance
	) {
		return false;
	}
	const modelIds = new Set(cache.models.map(model => model.id));
	return cache.dynamicModelIds.every(id => modelIds.has(id));
}

function shouldFetchRemoteSources(
	strategy: ModelRefreshStrategy,
	hasFreshCache: boolean,
	hasAuthoritativeCache: boolean,
	cacheAgeMs: number,
): boolean {
	if (strategy === "offline") {
		return false;
	}
	if (strategy === "online") {
		return true;
	}
	// online-if-uncached: skip fetch if cache is fresh.
	// For non-authoritative caches (dynamic fetch previously failed),
	// use a shorter retry interval instead of retrying every startup.
	if (!hasFreshCache) {
		return true;
	}
	if (!hasAuthoritativeCache) {
		return cacheAgeMs >= NON_AUTHORITATIVE_RETRY_MS;
	}
	return false;
}

function hasStaticTransportDrift<TApi extends Api>(
	staticModels: readonly Model<TApi>[],
	cachedModels: readonly Model<TApi>[],
): boolean {
	if (staticModels.length === 0 || cachedModels.length === 0) return false;
	const cachedById = new Map(cachedModels.map(model => [model.id, model]));
	for (const staticModel of staticModels) {
		const cachedModel = cachedById.get(staticModel.id);
		if (!cachedModel) continue;
		// A Copilot-advertised route intentionally supersedes the bundled transport.
		if (cachedModel.provider === "github-copilot" && cachedModel.advertisedCapabilities) continue;
		if (cachedModel.api !== staticModel.api) return true;
	}
	return false;
}

function mergeModelSources<TApi extends Api>(...sources: readonly (readonly Model<TApi>[])[]): Model<TApi>[] {
	// Strip out empty/missing sources up front. The hot path is `(static, [])`
	// (modelsDev disabled / failed) — a single non-empty source means we can
	// skip the Map churn entirely and just hand back the array.
	const nonEmpty = sources.filter(source => source.length > 0);
	if (nonEmpty.length === 0) return [];
	if (nonEmpty.length === 1) return [...nonEmpty[0]];
	const merged = new Map<string, Model<TApi>>();
	for (const source of nonEmpty) {
		for (const model of source) {
			if (!model?.id) continue;
			merged.set(model.id, model);
		}
	}
	return Array.from(merged.values());
}

function excludeWithdrawnModels<TApi extends Api>(
	models: Model<TApi>[],
	withheldModelIds: readonly string[] | undefined,
	staticModels: readonly Model<TApi>[],
	approvedDynamicModelIds: readonly string[] | undefined,
): Model<TApi>[] {
	if (!withheldModelIds?.length || !models.length) return models;
	const withheld = new Set(withheldModelIds);
	const preserved = new Set(staticModels.map(model => model.id));
	for (const id of approvedDynamicModelIds ?? []) preserved.add(id);
	return models.filter(model => !withheld.has(model.id) || preserved.has(model.id));
}

function mergeDynamicModels<TApi extends Api>(
	baseModels: readonly Model<TApi>[],
	dynamicModels: readonly Model<TApi>[],
): Model<TApi>[] {
	// Empty-side fast paths: `mergeDynamicModels(base, [])` is the common shape
	// after we've already merged the first pair, and `(...)` with no base
	// happens for providers without static catalogs.
	if (dynamicModels.length === 0) return baseModels.length === 0 ? [] : [...baseModels];
	if (baseModels.length === 0) return [...dynamicModels];
	const merged = new Map<string, Model<TApi>>(baseModels.map(model => [model.id, model]));
	for (const dynamicModel of dynamicModels) {
		if (!dynamicModel?.id) {
			continue;
		}
		const existingModel = merged.get(dynamicModel.id);
		if (!existingModel) {
			merged.set(dynamicModel.id, dynamicModel);
			continue;
		}
		merged.set(dynamicModel.id, mergeDynamicModel(existingModel, dynamicModel));
	}
	return Array.from(merged.values());
}

/**
 * Stable, low-collision fingerprint of a static catalog slice. Cached by
 * reference so repeat calls in the same process (e.g. multiple cold-start
 * arms calling `resolveProviderModels` with the same `staticModels` array)
 * skip the JSON+hash work after the first call.
 */
const kStaticFingerprint = Symbol("model-manager.staticFingerprint");
type ModelArrayWithFingerprint = readonly Model<Api>[] & { [kStaticFingerprint]?: string };
function fingerprintStatic<TApi extends Api>(models: readonly Model<TApi>[]): string {
	if (models.length === 0) return "empty";
	const tagged = models as ModelArrayWithFingerprint;
	const cached = tagged[kStaticFingerprint];
	if (cached !== undefined) return cached;
	// `Bun.hash` returns a `bigint`; base36 keeps the string short for the
	// SQLite column without sacrificing distinguishability.
	const fingerprint = Bun.hash(JSON.stringify(models)).toString(36);
	tagged[kStaticFingerprint] = fingerprint;
	return fingerprint;
}

function mergeDynamicModel<TApi extends Api>(existingModel: Model<TApi>, dynamicModel: Model<TApi>): Model<TApi> {
	const supportsImage = existingModel.input.includes("image") || dynamicModel.input.includes("image");
	// Before these exact OpenCode models were curated, ID-only discovery cached the
	// non-reasoning Completions defaults. A fresh authoritative cache can skip
	// discovery after an upgrade, so recover its limits from reviewed static
	// metadata here. Do not reinterpret individual numeric limits or
	// apply this correction to reviewed discovery rows or other model IDs.
	const hasPreReviewOpenCodeLimits =
		((existingModel.provider === "opencode-go" &&
			existingModel.id === "muse-spark-1.3-contributor" &&
			existingModel.api === "openai-responses") ||
			((existingModel.provider === "opencode-go" || existingModel.provider === "opencode-zen") &&
				existingModel.id === "union-alpha" &&
				existingModel.api === "anthropic-messages")) &&
		existingModel.reasoning &&
		dynamicModel.api === "openai-completions" &&
		!dynamicModel.reasoning &&
		dynamicModel.contextWindow === UNK_CONTEXT_WINDOW &&
		dynamicModel.maxTokens === UNK_MAX_TOKENS;
	// The static catalog is authoritative for transport: `api` (and its
	// api-specific `baseUrl`). Dynamic discovery enumerates ids via a single
	// hardcoded api (e.g. fetchOpenAICompatibleModels always tags
	// `openai-completions`), so spreading it blindly would clobber catalog
	// entries that route through a different format — e.g. opencode-go
	// qwen3.7-max is `anthropic-messages` but would be downgraded to
	// `openai-completions` and 401 with `not supported for format oa-compat`
	// (issue #489). Keep the existing api, and only take the dynamic baseUrl
	// when the api matches (same transport, same URL shape).
	// Explicitly advertised live capabilities own transport/reasoning metadata; the
	// static catalog otherwise remains authoritative for transport.
	const preferDynamicCapabilities =
		dynamicModel.provider === "github-copilot" && dynamicModel.advertisedCapabilities === true;
	const api = preferDynamicCapabilities ? dynamicModel.api : existingModel.api;
	const baseUrl = api === dynamicModel.api ? dynamicModel.baseUrl : existingModel.baseUrl;
	const merged = enrichModelThinking({
		...existingModel,
		...dynamicModel,
		api,
		baseUrl,
		name: sanitizeModelDisplayName(
			preferDiscoveryName(dynamicModel.name, existingModel.name, dynamicModel.id),
			dynamicModel.id,
		),
		reasoning: preferDynamicCapabilities ? dynamicModel.reasoning : existingModel.reasoning || dynamicModel.reasoning,
		thinking: preferDynamicCapabilities ? dynamicModel.thinking : (dynamicModel.thinking ?? existingModel.thinking),
		input: supportsImage ? ["text", "image"] : ["text"],
		cost: {
			input: preferDiscoveryCost(dynamicModel.cost.input, existingModel.cost.input),
			output: preferDiscoveryCost(dynamicModel.cost.output, existingModel.cost.output),
			cacheRead: preferDiscoveryCost(dynamicModel.cost.cacheRead, existingModel.cost.cacheRead),
			cacheWrite: preferDiscoveryCost(dynamicModel.cost.cacheWrite, existingModel.cost.cacheWrite),
		},
		contextWindow: hasPreReviewOpenCodeLimits
			? existingModel.contextWindow
			: preferDiscoveryLimit(dynamicModel.contextWindow, existingModel.contextWindow),
		maxTokens: hasPreReviewOpenCodeLimits
			? existingModel.maxTokens
			: preferDiscoveryLimit(dynamicModel.maxTokens, existingModel.maxTokens),
		headers: dynamicModel.headers ? { ...existingModel.headers, ...dynamicModel.headers } : existingModel.headers,
		compat: preferDynamicCapabilities
			? dynamicModel.compat
			: dynamicModel.provider === "github-copilot"
				? existingModel.compat
				: (dynamicModel.compat ?? existingModel.compat),
		contextPromotionTarget: dynamicModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
	});
	const policyModels = [merged as Model<Api>];
	applyGeneratedModelPolicies(policyModels);
	return policyModels[0] as Model<TApi>;
}

function preferDiscoveryCost(discoveryCost: number, fallbackCost: number): number {
	if (Number.isFinite(discoveryCost) && discoveryCost > 0) {
		return discoveryCost;
	}
	return fallbackCost;
}

function preferDiscoveryName(discoveryName: string, fallbackName: string, modelId: string): string {
	const normalizedDiscoveryName = discoveryName.trim();
	if (normalizedDiscoveryName.length === 0) {
		return fallbackName;
	}
	if (normalizedDiscoveryName === modelId && fallbackName !== modelId) {
		return fallbackName;
	}
	return normalizedDiscoveryName;
}

const MODEL_DISPLAY_NAME_MAX_LENGTH = 200;

function sanitizeModelDisplayName(name: string, modelId: string): string {
	const sanitizedName = sanitizeText(name).replace(/\s+/g, " ").trim().slice(0, MODEL_DISPLAY_NAME_MAX_LENGTH);
	if (sanitizedName.length > 0) return sanitizedName;
	const sanitizedId = sanitizeText(modelId).replace(/\s+/g, " ").trim().slice(0, MODEL_DISPLAY_NAME_MAX_LENGTH);
	return sanitizedId || "Unnamed model";
}

function preferDiscoveryLimit(discoveryLimit: number, fallbackLimit: number): number {
	if (!Number.isFinite(discoveryLimit) || discoveryLimit <= 0) {
		return fallbackLimit;
	}
	if (discoveryLimit === 4096 && fallbackLimit > discoveryLimit) {
		return fallbackLimit;
	}
	return discoveryLimit;
}

// First-party providers whose long-context tiers are re-derived by generated model policies.
const GENERATED_LONG_CONTEXT_PRICING_PROVIDERS: ReadonlySet<string> = new Set([
	"anthropic",
	"amazon-bedrock",
	"openai",
	"openai-codex",
]);

function normalizeModelList<TApi extends Api>(value: unknown): Model<TApi>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const models: Model<TApi>[] = [];
	for (const item of value) {
		if (isModelLike(item) && !isRetiredModel(item)) {
			const model = enrichModelThinking(item as Model<TApi>);
			// Generated policies re-derive tiers for first-party providers; OpenRouter and
			// AI API tiers come from their discovery payloads and stay on the row.
			if (GENERATED_LONG_CONTEXT_PRICING_PROVIDERS.has(model.provider)) {
				model.longContextPricing = undefined;
				model.longContextPricingTiers = undefined;
			}
			models.push({ ...model, name: sanitizeModelDisplayName(model.name, model.id) });
		}
	}
	applyGeneratedModelPolicies(models as Model<Api>[]);
	return applyFinalCodexGpt56ContextCap(models);
}

function isModelLike(value: unknown): value is Model<Api> {
	if (!isRecord(value)) {
		return false;
	}
	const v = value as {
		id?: unknown;
		name?: unknown;
		api?: unknown;
		provider?: unknown;
		baseUrl?: unknown;
		reasoning?: unknown;
		input?: unknown;
		cost?: unknown;
		contextWindow?: unknown;
		maxTokens?: unknown;
	};
	if (!isSafeCatalogModelId(v.id)) {
		return false;
	}
	if (typeof v.name !== "string" || v.name.length === 0) {
		return false;
	}
	if (typeof v.api !== "string" || v.api.length === 0) {
		return false;
	}
	if (typeof v.provider !== "string" || v.provider.length === 0) {
		return false;
	}
	if (typeof v.baseUrl !== "string" || v.baseUrl.length === 0) {
		return false;
	}
	if (typeof v.reasoning !== "boolean") {
		return false;
	}
	if (!isModelInputArray(v.input)) {
		return false;
	}
	if (!isModelCost(v.cost)) {
		return false;
	}
	// Finite positive: NaN > 0 is false, +Infinity < Infinity is false.
	const cw = v.contextWindow;
	if (typeof cw !== "number" || !(cw > 0 && cw < Infinity)) {
		return false;
	}
	const mt = v.maxTokens;
	if (typeof mt !== "number" || !(mt > 0 && mt < Infinity)) {
		return false;
	}
	return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isModelInputArray(value: unknown): value is Model<Api>["input"] {
	if (!Array.isArray(value) || value.length === 0) {
		return false;
	}
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (item !== "text" && item !== "image" && item !== "audio" && item !== "video") {
			return false;
		}
	}
	return true;
}

function isModelCost(value: unknown): value is Model<Api>["cost"] {
	if (!isRecord(value)) {
		return false;
	}
	const c = value as {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
	};
	// Finite (NaN-safe): -Infinity < x < Infinity rejects NaN and both infinities.
	// Preserves original behavior: 0 and negatives remain valid.
	const ci = c.input;
	if (typeof ci !== "number" || !(ci > -Infinity && ci < Infinity)) {
		return false;
	}
	const co = c.output;
	if (typeof co !== "number" || !(co > -Infinity && co < Infinity)) {
		return false;
	}
	const cr = c.cacheRead;
	if (typeof cr !== "number" || !(cr > -Infinity && cr < Infinity)) {
		return false;
	}
	const cw = c.cacheWrite;
	if (typeof cw !== "number" || !(cw > -Infinity && cw < Infinity)) {
		return false;
	}
	return true;
}
