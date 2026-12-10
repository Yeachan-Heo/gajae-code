/** NanoGPT login flow (API key paste, validated via /models). */
import { createApiKeyLogin, MODELS_ENDPOINT_KEY_VALIDATIONS } from "./api-key-login";

export const loginNanoGPT = createApiKeyLogin({
	providerLabel: "NanoGPT",
	authUrl: "https://nano-gpt.com/api",
	instructions: "Create or copy your NanoGPT API key",
	promptMessage: "Paste your NanoGPT API key",
	placeholder: "sk-...",
	validation: MODELS_ENDPOINT_KEY_VALIDATIONS.nanogpt,
});
