import {
	type Api,
	applyFinalCodexGpt56ContextCap,
	type CacheEntry,
	createModelManager,
	type DynamicModelFetchResult,
	type Model,
	type ModelRefreshStrategy,
	readModelCache,
} from "@gajae-code/ai/core";

export interface DiscoveryProvider {
	provider: string;
	optional?: boolean;
}

export type ProviderDiscoveryStatus = "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";

export interface ProviderDiscoveryState {
	provider: string;
	status: ProviderDiscoveryStatus;
	optional: boolean;
	stale: boolean;
	fetchedAt?: number;
	models: string[];
	error?: string;
}

export interface DiscoveryRefreshToken {
	provider: string;
	generation: number;
}

/** A generation-guarded, immutable result for the registry to merge into its catalog. */
export interface DiscoveryMergeInput {
	provider: string;
	token: DiscoveryRefreshToken;
	current: boolean;
	models: readonly Model<Api>[];
	state: ProviderDiscoveryState;
	warning?: string;
	authGeneration?: string;
	fetched?: boolean;
	/** Explicit withdrawal evidence from the same discovery response or cache snapshot. */
	withheldModelIds?: readonly string[];
	/** The failed refresh rejected or could not verify its persisted fallback snapshot. */
	fallbackSnapshotRejected?: boolean;
	/** Replace the previous catalog even though this caller lost publication. */
	supersedingCatalog?: boolean;
	/** A verified newer catalog was adopted even though this request did not fetch or publish it. */
	adoptedVerifiedCatalog?: boolean;
}

export interface ProviderDiscoveryCallbacks<TProvider extends DiscoveryProvider> {
	cacheDbPath?: string;
	requiresAuth: (provider: TProvider) => boolean;
	peekApiKey: (provider: TProvider) => Promise<string | undefined>;
	isAuthenticated: (apiKey: string | undefined) => boolean;
	fetchModels: (
		provider: TProvider,
		apiKey: string | undefined,
	) => Promise<Model<Api>[] | DynamicModelFetchResult<Api>>;
	getEvidenceGeneration?: (provider: TProvider) => string;
	canPublishCache?: (provider: TProvider) => boolean;
	/**
	 * Stable fingerprint of the discovery fetch context (credential evidence +
	 * endpoint). When supplied, the published cache row records it alongside the
	 * discovered model ids so a later `online-if-uncached` refresh can trust a
	 * fresh cache instead of treating the ids as provenance-less and re-fetching.
	 */
	cacheDynamicModelProvenance?: string;
	/** Use only the verified snapshot offline, even if another writer replaces it during authentication. */
	strictOfflineProvenance?: boolean;
	/**
	 * Cache entry already verified for this offline refresh. When supplied with
	 * strictOfflineProvenance, discovery uses this snapshot instead of re-reading
	 * the shared cache, so admission and discovery share one cache read.
	 */
	offlineCacheSnapshot?: CacheEntry<Api> | null;
}

/** Owns configured discovery inputs, status, cache lifecycle, and refresh generations. */
export class ModelDiscoveryManager<TProvider extends DiscoveryProvider> {
	#providers: TProvider[] = [];
	#states = new Map<string, ProviderDiscoveryState>();
	#refreshGenerations = new Map<string, number>();
	#lastWarnings = new Map<string, string>();

	reset(): void {
		for (const provider of this.#providers) this.#invalidate(provider.provider);
		this.#providers = [];
		this.#states.clear();
		this.#lastWarnings.clear();
	}

	setProviders(providers: readonly TProvider[]): void {
		const previousProviderIds = new Set(this.#providers.map(provider => provider.provider));
		this.#providers = providers.map(provider => this.#snapshot(provider));
		for (const provider of this.#providers) previousProviderIds.add(provider.provider);
		for (const providerId of previousProviderIds) this.#invalidate(providerId);
		this.#states.clear();
		this.#lastWarnings.clear();
	}

	addProvider(provider: TProvider): void {
		this.#providers.push(this.#snapshot(provider));
		this.#invalidate(provider.provider);
		this.#states.delete(provider.provider);
		this.#lastWarnings.delete(provider.provider);
	}

	get providers(): readonly TProvider[] {
		return this.#providers.map(provider => this.#snapshot(provider));
	}

	providerIds(): Set<string> {
		return new Set(this.#providers.map(provider => provider.provider));
	}

	getState(provider: string): ProviderDiscoveryState | undefined {
		const state = this.#states.get(provider);
		return state === undefined ? undefined : this.#snapshot(state);
	}

	/** Retain accepted discovery evidence for unchanged providers during a local reload. */
	retainStatesFrom(source: ModelDiscoveryManager<TProvider>, providers: ReadonlySet<string>): void {
		for (const provider of this.#providers) {
			if (!providers.has(provider.provider)) continue;
			const state = source.#states.get(provider.provider);
			if (state) this.#states.set(provider.provider, this.#snapshot(state));
		}
	}

	/** Restore a published discovery state for a provider whose configuration survived a local reload. */
	restoreState(provider: string, state: ProviderDiscoveryState | undefined): void {
		if (!this.#providers.some(item => item.provider === provider)) return;
		if (state === undefined) this.#states.delete(provider);
		else this.#states.set(provider, this.#snapshot(state));
	}

	invalidate(provider: string): void {
		this.#invalidate(provider);
		this.#states.delete(provider);
		this.#lastWarnings.delete(provider);
	}

	loadCached(
		provider: TProvider,
		cacheDbPath?: string,
		expectedProvenance?: string,
		cacheReader = readModelCache,
	): readonly Model<Api>[] {
		const cache = cacheReader<Api>(provider.provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath);
		// A cache row whose dynamic models were discovered under a different
		// request context (credential/endpoint/headers/shape fingerprint) must
		// never seed the synchronous catalog: it belongs to a different
		// discovery context (e.g. another tenant), not this one.
		const provenanceMismatch =
			cache !== null &&
			(cache.dynamicModelIds === undefined ||
				expectedProvenance === undefined ||
				cache.dynamicModelProvenance !== expectedProvenance);
		const usableCache = provenanceMismatch ? null : cache;
		const models = applyFinalCodexGpt56ContextCap(usableCache?.models ?? []);
		this.#states.set(provider.provider, {
			provider: provider.provider,
			status: usableCache ? "cached" : "idle",
			optional: provider.optional ?? false,
			stale: usableCache ? !usableCache.fresh || !usableCache.authoritative : false,
			fetchedAt: usableCache?.updatedAt,
			models: models.map(model => model.id),
		});
		return this.#snapshot(models);
	}

	beginRefresh(provider: string): DiscoveryRefreshToken {
		return { provider, generation: this.#invalidate(provider) };
	}

	isCurrent(token: DiscoveryRefreshToken): boolean {
		return (
			this.#refreshGenerations.get(token.provider) === token.generation &&
			this.#providers.some(provider => provider.provider === token.provider)
		);
	}

	async discover(
		provider: TProvider,
		strategy: ModelRefreshStrategy,
		callbacks: ProviderDiscoveryCallbacks<TProvider>,
	): Promise<DiscoveryMergeInput> {
		const token = this.beginRefresh(provider.provider);
		const cached =
			strategy === "offline" && callbacks.strictOfflineProvenance && callbacks.offlineCacheSnapshot !== undefined
				? callbacks.offlineCacheSnapshot
				: readModelCache<Api>(provider.provider, 24 * 60 * 60 * 1000, Date.now, callbacks.cacheDbPath);
		const cacheEligible =
			cached !== null &&
			(callbacks.cacheDynamicModelProvenance === undefined ||
				(cached.dynamicModelIds !== undefined &&
					cached.dynamicModelProvenance === callbacks.cacheDynamicModelProvenance));
		const eligibleCache = cacheEligible ? cached : null;
		const cachedModels = applyFinalCodexGpt56ContextCap(eligibleCache?.models ?? []);
		const unauthenticated = (models: readonly Model<Api>[]): DiscoveryMergeInput =>
			this.#complete(
				token,
				models,
				{
					provider: provider.provider,
					status: "unauthenticated",
					optional: provider.optional ?? false,
					stale: eligibleCache !== null,
					fetchedAt: eligibleCache?.updatedAt,
					models: models.map(model => model.id),
				},
				undefined,
				undefined,
				undefined,
				eligibleCache?.withheldModelIds,
			);

		let authGeneration = callbacks.getEvidenceGeneration?.(provider);
		let apiKey: string | undefined;
		if (callbacks.requiresAuth(provider)) {
			apiKey = await callbacks.peekApiKey(provider);
			const resolvedGeneration = callbacks.getEvidenceGeneration?.(provider);
			if (!this.isCurrent(token)) return this.#stale(token);
			if (authGeneration !== resolvedGeneration) {
				authGeneration = resolvedGeneration;
				// Resolving a command-backed key can update the evidence generation. Keep
				// the key resolved for this refresh so round-robin selection cannot switch
				// credentials between the request and its published evidence.
				if (!this.isCurrent(token) || authGeneration !== callbacks.getEvidenceGeneration?.(provider)) {
					return this.#stale(token);
				}
			}
			if (!callbacks.isAuthenticated(apiKey)) return unauthenticated(cachedModels);
		}

		let error: string | undefined;
		const manager = createModelManager<Api>({
			providerId: provider.provider,
			staticModels: [],
			cacheDbPath: callbacks.cacheDbPath,
			cacheTtlMs: 24 * 60 * 60 * 1000,
			cacheDynamicModelProvenance: callbacks.cacheDynamicModelProvenance,
			canPublishCache: () =>
				this.isCurrent(token) &&
				(callbacks.getEvidenceGeneration === undefined ||
					callbacks.getEvidenceGeneration(provider) === authGeneration) &&
				(callbacks.canPublishCache?.(provider) ?? true),
			fetchDynamicModelsWithWithdrawals: async () => {
				try {
					const fetched = await callbacks.fetchModels(provider, apiKey);
					return Array.isArray(fetched) ? { models: fetched } : (fetched as DynamicModelFetchResult<Api>);
				} catch (cause) {
					error = cause instanceof Error ? cause.message : String(cause);
					return null;
				}
			},
		});
		// The general-purpose manager intentionally serves unbound rows offline.
		// A wire-filtered catalog cannot re-evaluate a replacement row after auth.
		const result =
			strategy === "offline" && callbacks.strictOfflineProvenance
				? {
						models: cachedModels,
						fetched: false,
						stale: eligibleCache !== null,
						cacheFresh: eligibleCache?.fresh ?? false,
						cacheAuthoritative: eligibleCache?.authoritative ?? false,
						dynamicModelIds: eligibleCache?.dynamicModelIds,
						// A fresh same-provenance row retains explicit withdrawals even after
						// a failed refresh demotes its authority; keep stale and unbound rows
						// behind the existing authoritative gate.
						withheldModelIds:
							eligibleCache?.fresh &&
							(eligibleCache.authoritative ||
								(callbacks.cacheDynamicModelProvenance !== undefined &&
									eligibleCache.dynamicModelIds !== undefined))
								? eligibleCache.withheldModelIds
								: undefined,
						fallbackSnapshotRejected: false,
					}
				: await manager.refresh(strategy);
		if (
			!this.isCurrent(token) ||
			(callbacks.getEvidenceGeneration !== undefined && callbacks.getEvidenceGeneration(provider) !== authGeneration)
		)
			return this.#stale(token);
		// The request lost publication, but a verified winning catalog has the
		// same authority as an online-if-uncached hit, not a new fetch.
		const winner = "supersedingCatalog" in result ? result.supersedingCatalog : undefined;
		const stale = result.stale && !winner;
		const status: ProviderDiscoveryStatus = error
			? result.models.length > 0
				? "cached"
				: "unavailable"
			: strategy === "offline"
				? eligibleCache
					? "cached"
					: "idle"
				: result.models.length > 0
					? stale
						? "cached"
						: "ok"
					: result.fetched ||
							(result.cacheFresh && result.cacheAuthoritative && result.dynamicModelIds?.length === 0)
						? "empty"
						: // No fetch happened and no fresh authoritative empty row
							// attested to this result, so the provider is unvalidated.
							"unavailable";
		// A queued offline refresh can be the only consumer of a just-published
		// snapshot. Keep its cached status but preserve verified freshness.
		const currentOfflineSnapshot =
			strategy === "offline" &&
			callbacks.strictOfflineProvenance &&
			eligibleCache?.fresh &&
			eligibleCache.authoritative;
		const state: ProviderDiscoveryState = {
			provider: provider.provider,
			status,
			optional: provider.optional ?? false,
			stale: !currentOfflineSnapshot && (stale || status === "cached"),
			// Cache-served refreshes did not fetch now: report the row's actual
			// fetch time instead of laundering it through Date.now().
			fetchedAt: winner?.updatedAt ?? (error || !result.fetched ? eligibleCache?.updatedAt : Date.now()),
			models: result.models.map(model => model.id),
			error,
		};
		return this.#complete(
			token,
			result.models,
			state,
			error,
			authGeneration,
			result.fetched,
			result.withheldModelIds,
			result.fallbackSnapshotRejected,
			winner !== undefined,
			winner !== undefined,
		);
	}

	#complete(
		token: DiscoveryRefreshToken,
		models: readonly Model<Api>[],
		state: ProviderDiscoveryState,
		error?: string,
		authGeneration?: string,
		fetched?: boolean,
		withheldModelIds?: readonly string[],
		fallbackSnapshotRejected?: boolean,
		supersedingCatalog?: boolean,
		adoptedVerifiedCatalog?: boolean,
	): DiscoveryMergeInput {
		const current = this.isCurrent(token);
		if (current) this.#states.set(token.provider, this.#snapshot(state));
		const warning = current && error && this.#lastWarnings.get(token.provider) !== error ? error : undefined;
		if (current) {
			if (error) this.#lastWarnings.set(token.provider, error);
			else this.#lastWarnings.delete(token.provider);
		}
		return this.#snapshot({
			provider: token.provider,
			token,
			current,
			models,
			state,
			warning,
			authGeneration,
			fetched,
			...(withheldModelIds !== undefined ? { withheldModelIds } : {}),
			...(fallbackSnapshotRejected !== undefined ? { fallbackSnapshotRejected } : {}),
			...(supersedingCatalog ? { supersedingCatalog } : {}),
			...(adoptedVerifiedCatalog ? { adoptedVerifiedCatalog } : {}),
		});
	}

	#stale(token: DiscoveryRefreshToken): DiscoveryMergeInput {
		return this.#snapshot({
			provider: token.provider,
			token,
			current: false,
			models: [],
			state: this.#states.get(token.provider) ?? {
				provider: token.provider,
				status: "idle",
				optional: false,
				stale: false,
				models: [],
			},
		});
	}

	#invalidate(provider: string): number {
		const generation = (this.#refreshGenerations.get(provider) ?? 0) + 1;
		this.#refreshGenerations.set(provider, generation);
		return generation;
	}

	#snapshot<T>(value: T): T {
		return structuredClone(value);
	}
}
