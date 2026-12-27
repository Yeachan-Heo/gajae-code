import { isDeepStrictEqual } from "node:util";
import type { Api, Model, ProviderDispatch, StreamOptions } from "@gajae-code/ai/core";
import type { ModelRegistry } from "../config/model-registry";
import { ModelUnavailableError } from "../setup/model-onboarding-guidance";

export type ProviderSendFreshness = NonNullable<StreamOptions["onProviderDispatch"]>;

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
): ProviderSendFreshness | undefined {
	if (registry.isCatalogModel?.(model) !== true) return undefined;
	const credentialCapture = credentialSnapshot ?? {};
	if (credentialCapture.generation === undefined) {
		credentialCapture.generation = currentCredentialGeneration(registry, model.provider);
	}

	const currentConfigurationMatches = (): boolean => {
		const row =
			registry.isResolverAliasModel?.(model) === true
				? registry.getCurrentResolverAliasRow(model, credentialSessionId, { allowMissingCredential: true })
				: registry.getCurrentModelRow(model.provider, model.id, credentialSessionId, {
						allowMissingCredential: true,
					});
		if (!row) return false;
		if (row === model) return true;
		return isDeepStrictEqual(
			{ ...model, headers: registry.getRequestHeaders(model, undefined) },
			{ ...row, headers: registry.getRequestHeaders(row, undefined) },
		);
	};

	const decide = (): Promise<void> | undefined => {
		const pending = registry.pendingSavedModelCommit();
		if (pending) return pending;
		if (registry.hasPendingSavedModelCommit() || registry.hasFailedSavedModelCommit()) {
			throw new ModelUnavailableError(model);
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

	return async (dispatch: ProviderDispatch) => {
		void dispatch;
		// Up to three waits or retries; the verdict after the last is final.
		for (let wait = decide(), attempt = 0; wait; attempt++) {
			if (attempt === 3) throw new ModelUnavailableError(model);
			await wait;
			wait = decide();
		}
	};
}

/** Compose per-send hooks in order; every callback is awaited and any refusal blocks the send. */
export function composeProviderDispatchCallbacks(
	...callbacks: Array<ProviderSendFreshness | undefined>
): ProviderSendFreshness | undefined {
	const active = callbacks.filter((callback): callback is ProviderSendFreshness => callback !== undefined);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	return async dispatch => {
		for (const callback of active) await callback(dispatch);
	};
}
