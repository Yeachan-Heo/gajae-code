/** Canonical session id contract shared by broker, durable links, and attach commands. */
export const CANONICAL_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isCanonicalSessionId(value: string): boolean {
	return CANONICAL_SESSION_ID_PATTERN.test(value);
}
