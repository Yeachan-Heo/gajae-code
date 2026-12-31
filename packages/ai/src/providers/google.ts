import { modelSupportsInlineVideo } from "../model-thinking";
import { getEnvApiKey } from "../stream";
import type { Context, Model, StreamFunction } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { resolveInlineVideoPayloads } from "../utils/inline-video";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleMessageConversionMedia,
	type GoogleSharedStreamOptions,
	paramsToWireBody,
	streamGoogleGenAI,
} from "./google-shared";
import { applyOpenCodeGoSessionHeader, resolveOpenCodeGoSessionId } from "./opencode-go-session";

export type GoogleOptions = GoogleSharedStreamOptions;

const DEFAULT_GENERATIVE_LANGUAGE_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const streamGoogle: StreamFunction<"google-generative-ai"> = (
	model: Model<"google-generative-ai">,
	context: Context,
	options?: GoogleOptions,
): AssistantMessageEventStream =>
	streamGoogleGenAI({
		model,
		options,
		api: "google-generative-ai",
		prepare: async (): Promise<GoogleGenAIRequestPlan> => {
			const apiKey = options?.apiKey || getEnvApiKey(model.provider);
			if (!apiKey) {
				throw new Error("Google Generative AI requires an API key (GEMINI_API_KEY or options.apiKey).");
			}
			const build = (media?: GoogleMessageConversionMedia) =>
				buildGoogleGenerateContentParams(model, context, options ?? {}, media);
			let media: GoogleMessageConversionMedia | undefined;
			if (
				context.tools?.some(tool => tool.name === "video_read") === true &&
				modelSupportsInlineVideo(model, model.baseUrl?.trim() || undefined)
			) {
				const inlineVideos = await resolveInlineVideoPayloads({
					messages: context.messages,
					signal: options?.signal,
					measure: selected =>
						Buffer.byteLength(JSON.stringify(paramsToWireBody(build({ inlineVideos: selected }))), "utf8"),
				});
				media = { inlineVideos };
			}
			const params = build(media);
			// `model.baseUrl` already includes the API version segment when set (mirrors the
			// `apiVersion: ""` reset that the SDK relied on for custom base URLs).
			const base = model.baseUrl?.trim() || DEFAULT_GENERATIVE_LANGUAGE_BASE;
			const url = `${base}/models/${model.id}:streamGenerateContent?alt=sse`;
			let headers: Record<string, string> = {
				"x-goog-api-key": apiKey,
				...(model.headers ?? {}),
				...(options?.headers ?? {}),
			};
			// Apply OpenCode Go session header when using the OpenCode Go endpoint.
			const openCodeGoSessionId = resolveOpenCodeGoSessionId(model, base, options?.providerSessionId, "google");
			headers = applyOpenCodeGoSessionHeader(headers, openCodeGoSessionId);
			return { params, url, headers, fetch: options?.fetch };
		},
	});
