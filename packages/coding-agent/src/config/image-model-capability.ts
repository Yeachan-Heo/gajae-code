import type { Model } from "@gajae-code/ai/core";
import { resolveOpenAIProviderBaseUrl } from "@gajae-code/ai/providers/openai-base-url";
import { isDefaultOpenAIBaseUrl } from "@gajae-code/utils";

const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api";

/** Whether the model routes to a known first-party OpenAI/Codex image endpoint. */
function isKnownFirstPartyOpenAIImageEndpoint(model: Model): boolean {
	const baseUrl = model.baseUrl?.trim() ?? "";
	if (model.provider === "openai" && model.api === "openai-responses") {
		// The image request endpoint resolves OPENAI_BASE_URL for API-key routing;
		// an override to an OpenAI-compatible proxy must not inherit the hosted
		// image_generation heuristic.
		return isDefaultOpenAIBaseUrl(resolveOpenAIProviderBaseUrl(baseUrl, "api_key"));
	}
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses") {
		if (baseUrl === "") return true;
		try {
			const url = new URL(baseUrl.replace(/\/+$/, ""));
			return (
				url.origin === new URL(OPENAI_CODEX_BASE_URL).origin &&
				url.username === "" &&
				url.password === "" &&
				(url.pathname === "/backend-api" ||
					url.pathname === "/backend-api/codex" ||
					url.pathname === "/backend-api/codex/responses") &&
				url.search === "" &&
				url.hash === ""
			);
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * Whether the model can drive OpenAI-hosted image generation through the
 * Responses API. Bundled GPT Image models use the Images API and are detected
 * by their declared image output elsewhere; this check also covers first-party
 * OpenAI/Codex GPT and o3 models that generate images inline without declaring
 * `output: ["image"]`.
 */
export function isOpenAIHostedImageModel(model: Model | undefined): boolean {
	if (!model) return false;
	// The hosted image_generation tool is only available over the Responses API.
	if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return false;
	// Declarative capability: any provider (e.g. an OpenAI-compatible proxy
	// fronting gpt-image) whose model advertises image output can drive
	// generate_image, routed to the model's own baseUrl with registry auth.
	if (model.output?.includes("image")) return true;
	// First-party heuristic: only assume the hosted tool exists on known
	// first-party endpoints; overridden OpenAI-compatible endpoints need the
	// declared image output capability above.
	if (!isKnownFirstPartyOpenAIImageEndpoint(model)) return false;
	const modelId = model.id.toLowerCase();
	return modelId.startsWith("gpt-") || modelId === "o3" || modelId.startsWith("o3-");
}

/** Whether a model is selectable for the `image` role. */
export function isImageRoleCapableModel(model: Model): boolean {
	return model.output?.includes("image") === true || isOpenAIHostedImageModel(model);
}
