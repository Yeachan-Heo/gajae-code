/**
 * Provider-aware HTTP header compatibility for API keys carried in an
 * `Authorization: Bearer` header.
 */

const STRUCTURED_API_KEY_TOKEN_PROVIDERS: ReadonlySet<string> = new Set(["github-copilot", "kiro"]);

/**
 * Whether the provider adapter sends only the `token` field of a structured
 * `{ token, ... }` API-key credential. Generic providers send the whole value.
 */
export function providerUnwrapsStructuredApiKey(provider: string | undefined): boolean {
	return provider !== undefined && STRUCTURED_API_KEY_TOKEN_PROVIDERS.has(provider);
}

/**
 * Whether an HTTP `Authorization: Bearer` header can carry the API key exactly as given: no
 * C0/C1 control characters and accepted by the runtime `Headers` constructor.
 */
export function isHeaderCompatibleApiKey(key: string): boolean {
	if (!key || /[\u0000-\u001f\u007f-\u009f]/.test(key)) return false;
	try {
		new Headers({ authorization: `Bearer ${key}` });
		return true;
	} catch {
		return false;
	}
}

function structuredApiKeyToken(key: string): string | undefined {
	if (!key.trimStart().startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(key);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const token = (parsed as { token?: unknown }).token;
		return typeof token === "string" ? token : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Header compatibility for a stored API-key credential after resolution. A value that fits the
 * header as given is always usable, including an opaque JSON key whose `token` field is empty.
 * Kiro and GitHub Copilot store `{ token, ... }` and send only `token`, so a JSON wrapper
 * formatted across lines is also usable for those providers when its token fits the header.
 * Every other provider sends the whole value and must pass the full-value check.
 */
export function isHeaderCompatibleStoredApiKey(provider: string | undefined, key: string): boolean {
	if (isHeaderCompatibleApiKey(key)) return true;
	if (!providerUnwrapsStructuredApiKey(provider)) return false;
	const token = structuredApiKeyToken(key);
	return token !== undefined && isHeaderCompatibleApiKey(token);
}
