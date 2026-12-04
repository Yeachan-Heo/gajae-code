/**
 * Shared factory for API-key-paste "login" flows.
 *
 * Several providers (Cerebras, Synthetic, Moonshot, Together, NanoGPT, ZenMux,
 * Command Code GOAT)
 * don't actually implement OAuth — they just ask the user to paste an API key,
 * optionally validate it, and return the trimmed key.
 */

import { validateApiKeyAgainstModelsEndpoint, validateOpenAICompatibleApiKey } from "./api-key-validation";
import type { OAuthController } from "./types";

type ChatCompletionsValidation = {
	kind: "chat-completions";
	provider: string;
	baseUrl: string;
	model: string;
	requireInferenceResponse?: boolean;
};

type ModelsEndpointValidation = {
	kind: "models-endpoint";
	provider: string;
	modelsUrl: string;
};

/**
 * Providers whose pasted key is checked against a models endpoint, keyed by
 * provider id. The login flows and the provider auth catalog's stored-key
 * validation read the same entry, so both accept exactly the same keys.
 */
export const MODELS_ENDPOINT_KEY_VALIDATIONS = {
	bizrouter: { kind: "models-endpoint", provider: "BizRouter", modelsUrl: "https://api.bizrouter.ai/v1/models" },
	deepinfra: {
		kind: "models-endpoint",
		provider: "DeepInfra",
		modelsUrl: "https://api.deepinfra.com/v1/openai/models",
	},
	deepseek: { kind: "models-endpoint", provider: "deepseek", modelsUrl: "https://api.deepseek.com/v1/models" },
	fireworks: {
		kind: "models-endpoint",
		provider: "Fireworks",
		modelsUrl: "https://api.fireworks.ai/inference/v1/models",
	},
	fugu: { kind: "models-endpoint", provider: "Sakana Fugu", modelsUrl: "https://api.sakana.ai/v1/models" },
	nanogpt: { kind: "models-endpoint", provider: "NanoGPT", modelsUrl: "https://nano-gpt.com/api/v1/models" },
	opengateway: {
		kind: "models-endpoint",
		provider: "OpenGateway by Sionic AI",
		modelsUrl: "https://apis.opengateway.ai/v1/models",
	},
	synthetic: {
		kind: "models-endpoint",
		provider: "Synthetic",
		modelsUrl: "https://api.synthetic.new/openai/v1/models",
	},
	zenmux: { kind: "models-endpoint", provider: "ZenMux", modelsUrl: "https://zenmux.ai/api/v1/models" },
} as const satisfies Record<string, ModelsEndpointValidation>;

export type ApiKeyLoginConfig = {
	/** Display name used in error messages, e.g. "Cerebras", "NanoGPT". */
	providerLabel: string;
	/** URL opened in browser for the user to grab their key. */
	authUrl: string;
	/** Instructions shown with the onAuth callback. */
	instructions: string;
	/** Prompt message shown when asking for the key paste. */
	promptMessage: string;
	/** Placeholder string for the prompt (e.g. "sk-...", "csk-..."). */
	placeholder: string;
	/** Validation strategy, or `null` to skip validation. */
	validation: ChatCompletionsValidation | ModelsEndpointValidation | null;
	validationProgressMessage?: string;
};

export function createApiKeyLogin(config: ApiKeyLoginConfig): (options: OAuthController) => Promise<string> {
	return async function login(options: OAuthController): Promise<string> {
		if (options.signal?.aborted) throw new Error("Login cancelled");
		if (!options.onPrompt) {
			throw new Error(`${config.providerLabel} login requires onPrompt callback`);
		}

		options.onAuth?.({
			url: config.authUrl,
			instructions: config.instructions,
		});

		const apiKey = await options.onPrompt({
			message: config.promptMessage,
			placeholder: config.placeholder,
			kind: "secret",
		});

		if (options.signal?.aborted) {
			throw new Error("Login cancelled");
		}

		const trimmed = apiKey.trim();
		if (!trimmed) {
			throw new Error("API key is required");
		}
		if (/[\x00-\x1f\x7f-\x9f]/u.test(trimmed)) {
			throw new Error("API key contains unsupported control characters");
		}

		if (config.validation) {
			options.onProgress?.(config.validationProgressMessage ?? "Validating API key...");
			if (config.validation.kind === "chat-completions") {
				await validateOpenAICompatibleApiKey({
					provider: config.validation.provider,
					apiKey: trimmed,
					baseUrl: config.validation.baseUrl,
					model: config.validation.model,
					requireInferenceResponse: config.validation.requireInferenceResponse,
					signal: options.signal,
					fetch: options.fetch,
				});
			} else {
				await validateApiKeyAgainstModelsEndpoint({
					provider: config.validation.provider,
					apiKey: trimmed,
					modelsUrl: config.validation.modelsUrl,
					signal: options.signal,
					fetch: options.fetch,
				});
			}
			if (options.signal?.aborted) throw new Error("Login cancelled");
		}

		return trimmed;
	};
}
