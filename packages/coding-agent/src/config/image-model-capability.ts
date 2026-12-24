import type { Model } from "@gajae-code/ai/core";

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
	// First-party heuristic: OpenAI/OpenAI code GPT and o3 models generate
	// images inline through the hosted tool without a declared output modality.
	if (model.provider === "openai" || model.provider === "openai-codex") {
		const modelId = model.id.toLowerCase();
		return modelId.startsWith("gpt-") || modelId === "o3" || modelId.startsWith("o3-");
	}
	return false;
}

/** Whether a model is selectable for the `image` role. */
export function isImageRoleCapableModel(model: Model): boolean {
	return model.output?.includes("image") === true || isOpenAIHostedImageModel(model);
}
