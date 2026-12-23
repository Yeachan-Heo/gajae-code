/**
 * Keeping credential material out of display text (an account label, an import candidate).
 */
import type { AuthCredential } from "./auth-storage";

/** Shortest run of credential characters that counts as exposing the credential. */
const CREDENTIAL_LEAK_WINDOW = 8;

/**
 * Whether a display value (an email, an account id) carries any of `secrets`.
 *
 * Identity metadata comes from other tools' files, so a malformed or hostile
 * file can put a token where an account id belongs. A secret shorter than the
 * window counts only when it appears whole.
 */
export function exposesCredential(value: string, secrets: readonly string[]): boolean {
	for (const secret of secrets) {
		if (secret.length === 0) continue;
		if (value.includes(secret)) return true;
		if (secret.length < CREDENTIAL_LEAK_WINDOW) continue;
		for (let start = 0; start + CREDENTIAL_LEAK_WINDOW <= value.length; start++) {
			if (secret.includes(value.slice(start, start + CREDENTIAL_LEAK_WINDOW))) return true;
		}
	}
	return false;
}

/**
 * The structured access token carried by a JSON API-key payload, when the payload is one.
 * Provider requests unwrap this field, so redaction must know both the raw payload and the token.
 */
function structuredApiKeyToken(apiKey: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(apiKey);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const token = (parsed as { token?: unknown }).token;
		return typeof token === "string" && token.length > 0 ? token : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The secret strings a credential holds. A stored row is parsed without field
 * validation, so a field that is not a string is skipped rather than trusted.
 */
export function credentialSecrets(credential: AuthCredential): string[] {
	const fields: unknown[] = credential.type === "api_key" ? [credential.key] : [credential.access, credential.refresh];
	const secrets: string[] = [];
	for (const field of fields) {
		if (typeof field !== "string") continue;
		secrets.push(field);
		const token = structuredApiKeyToken(field);
		if (token !== undefined && token !== field) secrets.push(token);
	}
	return secrets;
}
