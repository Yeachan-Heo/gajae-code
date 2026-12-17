import type { AuthCredential } from "../auth-storage";
import { isDirectLoopbackEndpointUrl } from "../utils/loopback-transport";

/**
 * True when a credential is a local-inference API key bound to a loopback origin.
 * The same loopback origin names a different listener on each broker client, so
 * these keys must stay in the host store and never travel through broker writes
 * or snapshots. Uses the provider transport's complete loopback classifier
 * (loopback literals, `localhost`, `*.localhost`, and trailing-root-dot forms).
 */
export function isLoopbackBoundLocalInferenceCredential(provider: string, credential: AuthCredential): boolean {
	if (provider !== "vllm" && provider !== "sglang") return false;
	if (credential.type !== "api_key" || credential.origin === undefined) return false;
	return isDirectLoopbackEndpointUrl(credential.origin);
}

export function loopbackLocalInferenceCredentialError(provider: string): string {
	return `Loopback ${provider} API keys stay in client-local storage and cannot be stored on the auth broker; configure a non-loopback endpoint or use a local credential store.`;
}
