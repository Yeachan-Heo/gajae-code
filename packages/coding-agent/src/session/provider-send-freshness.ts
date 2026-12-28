import { isDeepStrictEqual } from "node:util";
import type { Api, Model, ProviderDispatch, StreamOptions } from "@gajae-code/ai/core";
import type { ProviderDispatchFinalizer } from "@gajae-code/ai/utils/provider-dispatch";
import type { ModelRegistry } from "../config/model-registry";
import { ModelUnavailableError } from "../setup/model-onboarding-guidance";

export type ProviderSendFreshness = NonNullable<StreamOptions["onProviderDispatch"]>;

export interface ProviderSendFreshnessOptions {
	/**
	 * The caller already holds a catalog dispatch lease admitted before any pending commit, so a
	 * commit queued afterwards waits for this dispatch instead of blocking its provider handoff.
	 */
	heldDispatchLease?: boolean;
}

/** Mutable credential-generation capture shared with a request's auth retry path. */
export interface ProviderSendCredentialSnapshot {
	generation?: number;
}

function currentCredentialGeneration(registry: ModelRegistry, provider: string): number {
	return registry.authStorage.getProviderConfigurationGeneration(provider, registry.getAuthStorageOwner());
}

/** Capture the credential configuration generation before resolving or rebuilding a provider client. */
export function captureProviderSendCredentialSnapshot(
	registry: ModelRegistry,
	model: Pick<Model<Api>, "provider">,
): Required<ProviderSendCredentialSnapshot> {
	return { generation: currentCredentialGeneration(registry, model.provider) };
}

/**
 * Resolve a provider credential while pinning the credential configuration generation observed
 * before resolution. A generation change during resolution retries once with a fresh capture;
 * a later change leaves the returned snapshot stale so the send guard refuses dispatch.
 */
export async function resolveProviderSendCredential<T>(
	registry: ModelRegistry,
	model: Model<Api>,
	resolve: () => Promise<T>,
): Promise<{ value: T; credentialSnapshot?: Required<ProviderSendCredentialSnapshot> }> {
	if (registry.isCatalogModel?.(model) !== true) return { value: await resolve() };
	let snapshot = captureProviderSendCredentialSnapshot(registry, model);
	let value = await resolve();
	if (captureProviderSendCredentialSnapshot(registry, model).generation !== snapshot.generation) {
		snapshot = captureProviderSendCredentialSnapshot(registry, model);
		value = await resolve();
	}
	return { value, credentialSnapshot: snapshot };
}

function providerSendAbortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Settle a pending commit wait promptly when the request is cancelled, preserving its abort reason. */
function awaitPendingSavedModelCommit(pending: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return pending;
	if (signal.aborted) {
		void pending.catch(() => {});
		return Promise.reject(providerSendAbortReason(signal));
	}
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(providerSendAbortReason(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		pending.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			error => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Only a resolver-created alias may use non-exact resolution for a captured selection. */
export function currentCapturedModelRow(
	registry: ModelRegistry,
	model: Model<Api>,
	credentialSessionId: string | undefined,
): Model<Api> | undefined {
	const options = { allowMissingCredential: true };
	const row =
		registry.isResolverAliasModel?.(model) === true
			? registry.getCurrentResolverAliasRow(model, credentialSessionId, options)
			: registry.getCurrentModelRow(model.provider, model.id, credentialSessionId, options);
	return row?.provider === model.provider && row.id === model.id ? row : undefined;
}

/** Ignore generated authorization and omitted top-level optional fields, not nested changes. */
export function sameModelConfiguration(registry: ModelRegistry, left: Model<Api>, right: Model<Api>): boolean {
	if (left === right) return true;
	const definition = (entry: Model<Api>) => {
		const fields = { ...entry, headers: registry.getRequestHeaders(entry, undefined) };
		return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
	};
	return isDeepStrictEqual(definition(left), definition(right));
}

/**
 * Build the per-send freshness guard for a captured model handle. Catalog-owned rows must still
 * resolve to an equivalent row for the same provider/id after any pending saved-model commit
 * settles; a removed, disabled, pin-blocked, or reconfigured row refuses the send before I/O.
 * A credential-only rotation also refuses the stale client capture, even when the model row is
 * definition-identical. Models this registry never published are left untouched.
 */
export function createProviderSendFreshness(
	registry: ModelRegistry,
	model: Model<Api>,
	credentialSessionId: string | undefined,
	credentialSnapshot?: ProviderSendCredentialSnapshot,
	signal?: AbortSignal,
	options?: ProviderSendFreshnessOptions,
): ProviderSendFreshness | undefined {
	if (registry.isCatalogModel?.(model) !== true) return undefined;
	const credentialCapture = credentialSnapshot ?? {};
	if (credentialCapture.generation === undefined) {
		credentialCapture.generation = currentCredentialGeneration(registry, model.provider);
	}

	const currentConfigurationMatches = (): boolean => {
		const row = currentCapturedModelRow(registry, model, credentialSessionId);
		return !!row && sameModelConfiguration(registry, model, row);
	};

	const decide = (): Promise<void> | undefined => {
		if (!options?.heldDispatchLease) {
			const pending = registry.pendingSavedModelCommit(true);
			if (pending) return pending;
			if (registry.hasPendingSavedModelCommit() || registry.hasFailedSavedModelCommit()) {
				throw new ModelUnavailableError(model);
			}
		}
		// The row lookup may synchronize environment-backed credentials and advance the
		// configuration generation; check generation afterwards so a stale captured key
		// cannot pass alongside a post-rotation generation.
		if (!currentConfigurationMatches()) throw new ModelUnavailableError(model);
		if (currentCredentialGeneration(registry, model.provider) !== credentialCapture.generation) {
			throw new ModelUnavailableError(model);
		}
		return undefined;
	};

	return async (dispatch: ProviderDispatch): Promise<ProviderDispatchFinalizer> => {
		void dispatch;
		// Up to three waits or retries; the verdict after the last is final.
		for (let wait = decide(), attempt = 0; wait; attempt++) {
			if (attempt === 3) throw new ModelUnavailableError(model);
			await awaitPendingSavedModelCommit(wait, signal);
			if (signal?.aborted) throw providerSendAbortReason(signal);
			wait = decide();
		}
		// Re-check synchronously at transport handoff so a commit queued after the async
		// check above cannot send the old request while its reload is pending.
		return () => {
			if (signal?.aborted) throw providerSendAbortReason(signal);
			if (decide() !== undefined) throw new ModelUnavailableError(model);
		};
	};
}

/** Compose per-send hooks in order; every callback is awaited and any refusal blocks the send. */
export function composeProviderDispatchCallbacks(
	...callbacks: Array<ProviderSendFreshness | undefined>
): ProviderSendFreshness | undefined {
	const active = callbacks.filter((callback): callback is ProviderSendFreshness => callback !== undefined);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	return async (dispatch: ProviderDispatch): Promise<ProviderDispatchFinalizer | undefined> => {
		const finalizers: ProviderDispatchFinalizer[] = [];
		for (const callback of active) {
			const result = await callback(dispatch);
			if (typeof result === "function") finalizers.push(result as ProviderDispatchFinalizer);
		}
		if (finalizers.length === 0) return undefined;
		if (finalizers.length === 1) return finalizers[0];
		return () => {
			for (const finalizer of finalizers) finalizer();
		};
	};
}
