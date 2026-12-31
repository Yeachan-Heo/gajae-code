import OpenAI, { type ClientOptions as OpenAIClientOptions } from "openai";

/**
 * The OpenAI SDK reads account settings from the environment for every client:
 * `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` become request headers, and
 * `OPENAI_CUSTOM_HEADERS` is merged into `defaultHeaders` (including an
 * `Authorization` line that overrides the client's API key).
 *
 * Only the official OpenAI provider should inherit those settings. Mask the
 * variables while constructing an OpenAI-compatible third-party client so the
 * SDK cannot read them. Construction is synchronous, so no other request can
 * observe the masked environment.
 */
const OPENAI_ACCOUNT_ENV_VARS = ["OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_CUSTOM_HEADERS"] as const;

export function createOpenAIProviderClient(provider: string, options: OpenAIClientOptions): OpenAI {
	if (provider === "openai") return new OpenAI(options);

	const previous = OPENAI_ACCOUNT_ENV_VARS.map(name => [name, process.env[name]] as const);
	try {
		for (const name of OPENAI_ACCOUNT_ENV_VARS) delete process.env[name];
		return new OpenAI({ ...options, organization: null, project: null, adminAPIKey: null });
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}
