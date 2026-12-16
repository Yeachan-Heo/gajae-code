/**
 * Whether a model profile can be selected right now, decided once for every surface that lists
 * profiles: the managed `models.profiles.list` / `models.list` queries and the in-process
 * `SdkPreferenceControls.readProfiles()` read. A profile is available only when its providers
 * are authenticated (directly, through an alternative, or through a configured proxy) and its
 * mapped models resolve the way activation would resolve them. A credential state that could not
 * be read comes back as unknown; each surface decides how to show that.
 */
import type { Api, Model } from "@gajae-code/ai/core";
import {
	getProxyRoutableProviders,
	inspectProxyProviderId,
	isModelProfileProxyConfigured,
	isSessionCredentialPinBlocking,
	preflightModelProfileRoleBindings,
	resolveProxyMode,
	rewriteSelectorForProxy,
	tryResolveProxyProviderId,
} from "./model-profile-activation";
import { isModelProfileProviderAvailable } from "./model-profile-contract";
import {
	deriveModelProfileMappedProviders,
	type ModelProfileDefinition,
	resolveProfileBindings,
} from "./model-profiles";
import { isAuthenticated, kNoAuth, type ModelRegistry } from "./model-registry";
import { resolveModelChainWithAuth } from "./model-resolver";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "./model-selector-value";
import type { Settings } from "./settings";

export interface ModelProfileAvailabilityContext {
	registry: ModelRegistry;
	/** Settings that name the proxy provider and proxy mode. */
	settings: Pick<Settings, "get"> | undefined;
	/** Settings whose model-usage preferences apply to chain resolution. */
	resolutionSettings: Settings | undefined;
	/** The session whose credentials decide authentication. */
	credentialSessionId: string;
	/**
	 * How a provider's credential is looked up. Without it, availability resolves the credential
	 * through `registry.getApiKeyForProvider`, as the managed profile list does: that may refresh
	 * OAuth tokens and records the session's credential choice. Pass
	 * `createPassiveModelProfileCredentials` for a read that must leave credential state alone.
	 * A lookup passed here is taken to answer "no credential" for an unavailable session pin
	 * rather than throw, so model resolution is then told to skip such a provider.
	 */
	credentials?: ModelProfileCredentialLookup;
}

/** A provider's key, `kNoAuth` for a provider that needs none, or undefined when it has no credential. */
export type ModelProfileCredentialLookup = (
	provider: string,
	sessionId: string | undefined,
	baseUrl?: string,
) => Promise<string | undefined>;

/**
 * Stands in for a credential that exists and is usable but was not resolved. Availability only
 * tests it; it is never sent to a provider.
 */
const PASSIVE_CREDENTIAL_PRESENT = "passive-credential-present";

/**
 * A lookup that asks only whether a credential exists that is usable at the address the resolving
 * lookup would use (`hasUsableAuthForProvider`, or a provider that needs none): a stored credential
 * tied to another address does not count, and one row must be both usable and at that address. It
 * resolves no key, refreshes no OAuth token, ranks no accounts and records no session credential
 * choice, so reading availability never changes which credential a later request uses. An expired
 * OAuth login whose refresh would fail still counts as present.
 *
 * A session whose pinned credential became unavailable has none for that provider, as activation
 * and the resolving lookup hold: another stored account is usable but cannot stand in for the pin.
 */
export function createPassiveModelProfileCredentials(registry: ModelRegistry): ModelProfileCredentialLookup {
	return async (provider, sessionId, baseUrl) => {
		if (isSessionCredentialPinBlocking(registry, provider, sessionId)) return undefined;
		if (registry.isCredentiallessProvider(provider)) return kNoAuth;
		const present = registry.hasUsableAuthForProvider(provider, sessionId, {
			baseUrl: baseUrl ?? registry.getCredentialBaseUrl(provider),
		});
		return present ? PASSIVE_CREDENTIAL_PRESENT : undefined;
	};
}

function credentialLookup(context: ModelProfileAvailabilityContext): ModelProfileCredentialLookup {
	return (
		context.credentials ??
		((provider, sessionId, baseUrl) => context.registry.getApiKeyForProvider(provider, sessionId, baseUrl))
	);
}

export interface ModelProfileAvailability {
	available: boolean;
	/** The model the profile's default mapping resolves to, when it has one. */
	defaultModel?: Model<Api>;
	/** Set when a credential lookup threw: that says nothing about whether credentials exist. */
	indeterminate?: boolean;
}

export interface ModelProfileAuthentication {
	/** Providers with a usable credential, or that need none. */
	authenticated: Set<string>;
	/** Providers whose credential state could not be read. */
	unreadable: Set<string>;
}

export async function resolveModelProfileAvailability(
	context: ModelProfileAvailabilityContext,
	profile: ModelProfileDefinition,
	authenticatedProviders: ReadonlySet<string>,
): Promise<ModelProfileAvailability> {
	let credentialLookupFailed = false;
	const lookup = credentialLookup(context);
	const trackedLookup: ModelProfileCredentialLookup = async (provider, sessionId, baseUrl) => {
		try {
			return await lookup(provider, sessionId, baseUrl);
		} catch (error) {
			credentialLookupFailed = true;
			throw error;
		}
	};
	if (profile.source !== "user" && inspectProxyProviderId(context.settings).status === "invalid")
		return { available: false };
	const proxyProvider = profile.source === "user" ? undefined : tryResolveProxyProviderId(context.settings);
	const proxyAuthenticated = proxyProvider !== undefined && authenticatedProviders.has(proxyProvider);
	const profileAuthenticated = new Set(authenticatedProviders);
	if (proxyAuthenticated) {
		for (const provider of getProxyRoutableProviders(profile)) profileAuthenticated.add(provider);
	}
	const rewriteSelectorProvider = (selector: string): string => {
		const slash = selector.indexOf("/");
		if (slash < 0) return selector;
		const provider = selector.slice(0, slash);
		if (profileAuthenticated.has(provider)) return selector;
		const group = (profile.alternativeProviderGroups ?? []).find(candidates => candidates.includes(provider));
		if (!group) return selector;
		const replacement = group.find(candidate => profileAuthenticated.has(candidate));
		return replacement ? replacement + selector.slice(slash) : selector;
	};
	try {
		const proxyMode = profile.source === "user" ? "fallback" : resolveProxyMode(context.settings);
		if (proxyProvider !== undefined) {
			const configuredProviders = context.registry.getConfiguredProviderIds?.();
			const credentialless =
				proxyProvider === "opencodex" &&
				!configuredProviders?.includes(proxyProvider) &&
				(await lookup(proxyProvider, context.credentialSessionId)) === kNoAuth;
			if (!isModelProfileProxyConfigured(proxyProvider, configuredProviders, credentialless))
				return { available: false };
		}
		if (profile.source !== "user" && proxyMode === "always") {
			if (proxyProvider === undefined || !proxyAuthenticated) return { available: false };
		}
		const bindings = resolveProfileBindings(profile);
		const availableModels = context.registry.getAvailable(
			context.credentialSessionId,
			context.credentials ? { passive: true } : undefined,
		);
		const resolutionRegistry = {
			...context.registry,
			getAvailable: () => availableModels,
			getApiKey: (model: Model<Api>, sessionId?: string) => trackedLookup(model.provider, sessionId, model.baseUrl),
			resolveCanonicalModel: context.registry.resolveCanonicalModel?.bind(context.registry),
			getCanonicalVariants: context.registry.getCanonicalVariants?.bind(context.registry),
			getCanonicalId: context.registry.getCanonicalId?.bind(context.registry),
			resolveModelByLookupAlias: context.registry.resolveModelByLookupAlias?.bind(context.registry),
			lookupAliasExists: context.registry.lookupAliasExists?.bind(context.registry),
			clearCanonicalVariant: context.registry.clearCanonicalVariant?.bind(context.registry),
			isSelectorCircuitOpen: (selector: string, probeOwner?: string) =>
				context.registry.isSelectorCircuitOpen?.call(context.registry, selector, probeOwner) ?? false,
		};
		const rewriteSelectors = (value: ModelSelectorValue): string[] => {
			const selectors = normalizeModelSelectorValue(value).map(rewriteSelectorProvider);
			if (proxyProvider === undefined || !proxyAuthenticated || profile.source === "user") return selectors;
			return selectors.map(selector =>
				rewriteSelectorForProxy(
					selector,
					proxyProvider,
					proxyMode,
					availableModels,
					new Set(authenticatedProviders),
					getProxyRoutableProviders(profile),
				),
			);
		};
		const rewriteBindings = (values: Record<string, ModelSelectorValue>): Record<string, ModelSelectorValue> =>
			Object.fromEntries(Object.entries(values).map(([key, value]) => [key, rewriteSelectors(value)]));
		let defaultModel: Model<Api> | undefined;
		if (bindings.defaultSelector !== undefined) {
			const resolution = await resolveModelChainWithAuth(
				rewriteSelectors(bindings.defaultSelector),
				resolutionRegistry,
				context.resolutionSettings,
				context.credentialSessionId,
				{
					managedFallback: true,
					aliasIntent: "preset-equivalent",
					canonicalSessionId: null,
					credentialSessionId: context.credentialSessionId,
					// A passive lookup answers "no credential" for a provider whose pin is unavailable.
					// Activation skips such a chain entry; without this the resolver would instead
					// retry a bare alias on another provider. The resolving lookup throws there.
					...(context.credentials
						? {
								isCredentialUnavailable: (provider: string) =>
									isSessionCredentialPinBlocking(context.registry, provider, context.credentialSessionId),
							}
						: {}),
				},
			);
			if (!resolution.model) return { available: false };
			defaultModel = resolution.model;
		}
		// Non-default roles go through the resolution profile activation runs, so a role
		// that activation accepts is not reported as unavailable here: qualified role
		// selectors only have to exist in the catalog, bare ones need credentials.
		const modelRoles = rewriteBindings(bindings.modelRoles);
		const agentModelOverrides = rewriteBindings(bindings.agentModelOverrides);
		if (Object.keys(modelRoles).length > 0 || Object.keys(agentModelOverrides).length > 0) {
			await preflightModelProfileRoleBindings({
				profile,
				bindings: { ...bindings, modelRoles, agentModelOverrides },
				roleCatalogModels: context.registry.getAll(context.credentialSessionId),
				settings: context.resolutionSettings as Settings,
				modelRegistry: withCredentialLookup(context.registry, trackedLookup),
				sessionId: "",
				credentialSessionId: context.credentialSessionId,
				profileLabel: profile.displayName ?? profile.name,
			});
		}
		return { available: true, defaultModel };
	} catch {
		return credentialLookupFailed ? { available: false, indeterminate: true } : { available: false };
	}
}

/**
 * The registry the role preflight reads credentials through. Its credential lookup is the
 * context's own, so a passive read stays passive and a lookup that throws is recorded.
 */
function withCredentialLookup(registry: ModelRegistry, lookup: ModelProfileCredentialLookup): ModelRegistry {
	return new Proxy(registry, {
		get(target, property) {
			if (property === "getApiKeyForProvider") return lookup;
			const member = Reflect.get(target, property, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
}

export async function collectModelProfileAuthentication(
	context: ModelProfileAvailabilityContext,
	profiles: ReadonlyMap<string, ModelProfileDefinition>,
): Promise<ModelProfileAuthentication> {
	const providers = new Set<string>();
	for (const profile of profiles.values()) {
		for (const provider of profile.requiredProviders) providers.add(provider);
		for (const group of profile.alternativeProviderGroups ?? []) {
			for (const provider of group) providers.add(provider);
		}
		for (const provider of deriveModelProfileMappedProviders(profile)) providers.add(provider);
	}
	const authenticated = new Set<string>();
	const unreadable = new Set<string>();
	await Promise.all(
		[...providers].map(async provider => {
			try {
				const apiKey = await credentialLookup(context)(provider, context.credentialSessionId);
				if (apiKey === kNoAuth || isAuthenticated(apiKey)) authenticated.add(provider);
			} catch {
				// A provider whose credential state cannot be read is not currently configurable,
				// but that is not proof it has no credentials.
				unreadable.add(provider);
			}
		}),
	);
	const proxyProviders = new Set<string>();
	for (const profile of profiles.values()) {
		if (profile.source === "user") continue;
		const proxyProvider = tryResolveProxyProviderId(context.settings);
		if (proxyProvider !== undefined) proxyProviders.add(proxyProvider);
	}
	for (const proxyProvider of proxyProviders) {
		try {
			const apiKey = await credentialLookup(context)(proxyProvider, context.credentialSessionId);
			if (apiKey === kNoAuth || isAuthenticated(apiKey)) authenticated.add(proxyProvider);
		} catch {
			// Passive availability must degrade to unavailable when proxy credential
			// refresh/storage fails; explicit activation retains its diagnostics.
			unreadable.add(proxyProvider);
		}
	}
	return { authenticated, unreadable };
}

/**
 * The availability a profile catalog reports: provider requirements met and mappings resolvable.
 * Undefined when the profile looks unavailable but a credential state it depends on could not be
 * read: that is unknown, not missing credentials.
 */
export async function isModelProfileSelectable(
	context: ModelProfileAvailabilityContext,
	profile: ModelProfileDefinition,
	authentication: ModelProfileAuthentication,
): Promise<boolean | undefined> {
	const { authenticated, unreadable } = authentication;
	const profileAuthenticated = new Set(authenticated);
	const proxyProvider = profile.source === "user" ? undefined : tryResolveProxyProviderId(context.settings);
	if (proxyProvider !== undefined && profileAuthenticated.has(proxyProvider))
		for (const provider of getProxyRoutableProviders(profile)) profileAuthenticated.add(provider);
	const resolved = await resolveModelProfileAvailability(context, profile, authenticated);
	if (isModelProfileProviderAvailable(profile, profileAuthenticated) && resolved.available) return true;
	const needsUnreadable =
		unreadable.size > 0 &&
		[
			...profile.requiredProviders,
			...(profile.alternativeProviderGroups ?? []).flat(),
			...deriveModelProfileMappedProviders(profile),
			...(proxyProvider === undefined ? [] : [proxyProvider]),
		].some(provider => unreadable.has(provider));
	return resolved.indeterminate || needsUnreadable ? undefined : false;
}
