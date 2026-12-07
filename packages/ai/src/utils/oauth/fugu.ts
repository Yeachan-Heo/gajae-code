/** Sakana Fugu login flow (API key paste against https://api.sakana.ai/v1). */
import { createApiKeyLogin, MODELS_ENDPOINT_KEY_VALIDATIONS } from "./api-key-login";

export const loginFugu = createApiKeyLogin({
	providerLabel: "Sakana Fugu",
	authUrl: "https://console.sakana.ai/api-keys",
	instructions: "Create or copy your Sakana Fugu API key",
	promptMessage: "Paste your Sakana Fugu API key",
	placeholder: "fish_...",
	validation: MODELS_ENDPOINT_KEY_VALIDATIONS.fugu,
});
