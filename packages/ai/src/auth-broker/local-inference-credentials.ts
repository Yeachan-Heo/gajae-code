import type { AuthCredential } from "../auth-storage";
import { isDirectLoopbackEndpointUrl } from "../utils/loopback-transport";

function isLocalInferenceProvider(provider: string): boolean {
	return provider === "vllm" || provider === "sglang";
}

/**
 * True when a credential is a local-inference API key bound to a loopback origin.
 * The same loopback origin names a different listener on each broker client, so
 * these keys must stay in the host store and never travel through broker writes
 * or snapshots. Uses the provider transport's complete loopback classifier
 * (loopback literals, `localhost`, `*.localhost`, and trailing-root-dot forms).
 */
export function isLoopbackBoundLocalInferenceCredential(provider: string, credential: AuthCredential): boolean {
	if (!isLocalInferenceProvider(provider)) return false;
	if (credential.type !== "api_key" || credential.origin === undefined) return false;
	return isDirectLoopbackEndpointUrl(credential.origin);
}

/**
 * True when a local-inference API key has no endpoint binding. An unbound key
 * matches every destination (including loopback) on the client, so it cannot
 * be proven safe to distribute through the auth broker either.
 */
export function isUnboundLocalInferenceCredential(provider: string, credential: AuthCredential): boolean {
	if (!isLocalInferenceProvider(provider)) return false;
	return credential.type === "api_key" && credential.origin === undefined;
}

/** True when a local-inference key must never be stored on or exported by the broker. */
export function isBrokerRestrictedLocalInferenceCredential(provider: string, credential: AuthCredential): boolean {
	return (
		isLoopbackBoundLocalInferenceCredential(provider, credential) ||
		isUnboundLocalInferenceCredential(provider, credential)
	);
}

export function loopbackLocalInferenceCredentialError(provider: string): string {
	return `Loopback ${provider} API keys stay in client-local storage and cannot be stored on the auth broker; configure a non-loopback endpoint or use a local credential store.`;
}

export function unboundLocalInferenceCredentialError(provider: string): string {
	return `Unbound ${provider} API keys stay in client-local storage until bound to a non-loopback endpoint and cannot be stored on the auth broker; configure a non-loopback endpoint or use a local credential store.`;
}

/** Returns the broker-isolation error for a restricted local-inference credential, if any. */
export function brokerLocalInferenceCredentialError(provider: string, credential: AuthCredential): string | undefined {
	if (isLoopbackBoundLocalInferenceCredential(provider, credential)) {
		return loopbackLocalInferenceCredentialError(provider);
	}
	if (isUnboundLocalInferenceCredential(provider, credential)) {
		return unboundLocalInferenceCredentialError(provider);
	}
	return undefined;
}

/**
 * Canonical origin for a migration endpoint candidate, or undefined when the
 * endpoint cannot be verified as a credential origin.
 */
export function localInferenceEndpointOrigin(baseUrl: string | undefined): string | undefined {
	if (baseUrl === undefined) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		return undefined;
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.hash !== ""
	) {
		return undefined;
	}
	return parsed.origin;
}
