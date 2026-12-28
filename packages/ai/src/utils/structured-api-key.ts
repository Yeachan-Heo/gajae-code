/**
 * Structured `{ token, ... }` API-key payloads carried by OAuth providers that
 * need token metadata alongside the access token.
 */

/**
 * The access token carried by a JSON API-key payload, when the payload is an
 * object with a string `token` field. The caller owns any leading-brace or
 * non-empty policy around the parsed value.
 */
export function parseStructuredApiKeyToken(apiKey: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(apiKey);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const token = (parsed as { token?: unknown }).token;
		return typeof token === "string" ? token : undefined;
	} catch {
		return undefined;
	}
}
