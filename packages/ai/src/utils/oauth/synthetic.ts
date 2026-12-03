/** Synthetic login flow (API key paste against https://api.synthetic.new/openai/v1). */
import { createApiKeyLogin, MODELS_ENDPOINT_KEY_VALIDATIONS } from "./api-key-login";

export const loginSynthetic = createApiKeyLogin({
	providerLabel: "Synthetic",
	authUrl: "https://dev.synthetic.new/docs/api/overview",
	instructions: "Copy your API key from the Synthetic dashboard",
	promptMessage: "Paste your Synthetic API key",
	placeholder: "sk-...",
	validation: MODELS_ENDPOINT_KEY_VALIDATIONS.synthetic,
});
