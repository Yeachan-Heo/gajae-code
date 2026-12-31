import OpenAI, { AzureOpenAI, type ClientOptions as OpenAIClientOptions } from "openai";
import type { AzureClientOptions } from "openai/azure";

/**
 * The OpenAI SDK reads account settings from the environment for every client:
 * `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` become request headers, and
 * `OPENAI_CUSTOM_HEADERS` is merged into `defaultHeaders` (including an
 * `Authorization` line that overrides the client's API key).
 *
 * Only the official OpenAI provider should inherit those settings. Mask the
 * variables while constructing an OpenAI-compatible third-party or Azure
 * client so the SDK cannot read them. Construction is synchronous, so no other
 * request can observe the masked environment.
 */
const OPENAI_ACCOUNT_ENV_VARS = ["OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_CUSTOM_HEADERS"] as const;

function withoutOpenAIAccountEnv<T>(create: () => T): T {
	const previous = OPENAI_ACCOUNT_ENV_VARS.map(name => [name, process.env[name]] as const);
	try {
		for (const name of OPENAI_ACCOUNT_ENV_VARS) delete process.env[name];
		return create();
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

export function createOpenAIProviderClient(provider: string, options: OpenAIClientOptions): OpenAI {
	if (provider === "openai") return new OpenAI(options);
	return withoutOpenAIAccountEnv(
		() => new OpenAI({ ...options, organization: null, project: null, adminAPIKey: null }),
	);
}

export function createAzureOpenAIProviderClient(options: AzureClientOptions): AzureOpenAI {
	return withoutOpenAIAccountEnv(
		() => new AzureOpenAI({ ...options, organization: null, project: null, adminAPIKey: null }),
	);
}
