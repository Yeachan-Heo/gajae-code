/**
 * Explain why a provider with a saved API key has no models, and how to restore it.
 *
 * @param providers ids from `ModelRegistry.getWithheldStoreCredentialProviders()`.
 * @returns one line per provider; empty when nothing is withheld.
 */
export function formatWithheldCredentialNotices(providers: readonly string[]): string[] {
	return providers.map(
		provider =>
			`The saved API key for provider "${provider}" is not being used because it is not recorded for the configured baseUrl. ` +
			"Save the key again for this provider, or replace `credential: store` with `apiKeyEnv: <ENV_VAR>` in models.yml.",
	);
}
