/** BizRouter login flow (API key paste, validated via /v1/models). */
import { createApiKeyLogin, MODELS_ENDPOINT_KEY_VALIDATIONS } from "./api-key-login";

export const loginBizRouter = createApiKeyLogin({
	providerLabel: "BizRouter",
	authUrl: "https://bizrouter.ai/settings/keys",
	instructions: "Create or copy your BizRouter API key",
	promptMessage: "Paste your BizRouter API key",
	placeholder: "sk-br-v1-...",
	validation: MODELS_ENDPOINT_KEY_VALIDATIONS.bizrouter,
});
