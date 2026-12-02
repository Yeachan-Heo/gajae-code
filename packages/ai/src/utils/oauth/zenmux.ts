/** ZenMux login flow (API key paste, validated via /models). */
import { createApiKeyLogin, MODELS_ENDPOINT_KEY_VALIDATIONS } from "./api-key-login";

export const loginZenMux = createApiKeyLogin({
	providerLabel: "ZenMux",
	authUrl: "https://zenmux.ai/settings/keys",
	instructions: "Create or copy your ZenMux API key",
	promptMessage: "Paste your ZenMux API key",
	placeholder: "sk-...",
	validation: MODELS_ENDPOINT_KEY_VALIDATIONS.zenmux,
});
