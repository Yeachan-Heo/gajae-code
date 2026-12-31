/**
 * Shared utilities for Google Generative AI and Google Cloud Code Assist providers.
 */

import { extractHttpStatusFromError, logger, readJsonl, readSseJson } from "@gajae-code/utils";
import type { ProviderSafetyStopAdapterInvocation } from "../adapter-internals/provider-safety-stop";
import {
	isProviderSafetyStopAdapterInvocation,
	mintProviderSafetyStop,
	PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
} from "../adapter-internals/provider-safety-stop";
import { modelSupportsInlineVideo, modelUsesSampledVideoFrames } from "../model-thinking";
import { calculateCost } from "../models";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	ImageContent,
	Model,
	StopReason,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	VideoReferenceContent,
} from "../types";
import { normalizeSystemPrompts, sanitizeJsonStrings } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { transportFailureFacts } from "../utils/fallback-transport";
import { finalizeErrorMessage, type RawHttpRequestDump, withHttpStatus } from "../utils/http-inspector";
import type { InlineVideoPayload } from "../utils/inline-video";
import {
	finalizeProviderDispatch,
	invokeProviderDispatchAdmission,
	markLocalDispatchRefusal,
	markLocalDispatchRefusalError,
} from "../utils/provider-dispatch";
import { normalizeSchemaForCCA, normalizeSchemaForGoogle, toolWireSchema } from "../utils/schema";
import { GeminiHeaderRunawayError, GeminiHeaderRunDetector, isGeminiModel } from "../utils/thinking-loop";
import {
	isForcedToolChoiceUnsupportedError,
	markToolChoiceIncapability,
	resolveToolChoice,
} from "../utils/tool-choice-capability";
import { GOOGLE_INLINE_VIDEO_FALLBACK_MAX_BYTES, googleInlineVideoRequestBodyError } from "../video-limits";
import { GoogleFunctionCallStream } from "./google-function-call-stream";
import type {
	Content,
	FinishReason,
	FunctionCallingConfigMode,
	GenerateContentConfig,
	GenerateContentParameters,
	GenerateContentResponse,
	Part,
	ThinkingConfig,
	ThinkingLevel,
} from "./google-types";
import { transformMessages } from "./transform-messages";
import { NON_VISION_IMAGE_PLACEHOLDER } from "./vision-guard";

export type {
	Content,
	FunctionCallingConfigMode,
	GenerateContentParameters,
	GenerateContentResponse,
	ThinkingConfig,
} from "./google-types";
export { normalizeSchemaForGoogle };

type GoogleApiType = "google-generative-ai" | "google-vertex";

export function isGoogleCandidateSafetyStopReason(reason: string): boolean {
	switch (reason) {
		case "SAFETY":
		case "IMAGE_SAFETY":
		case "PROHIBITED_CONTENT":
		case "IMAGE_PROHIBITED_CONTENT":
		case "SPII":
		case "BLOCKLIST":
		case "RECITATION":
		case "IMAGE_RECITATION":
		case "MODEL_ARMOR":
			return true;
		default:
			return false;
	}
}

export function isGooglePromptSafetyStopReason(reason: string): boolean {
	switch (reason) {
		case "SAFETY":
		case "IMAGE_SAFETY":
		case "PROHIBITED_CONTENT":
		case "BLOCKLIST":
		case "MODEL_ARMOR":
		case "JAILBREAK":
			return true;
		default:
			return false;
	}
}

export function getGooglePromptBlockReason(promptFeedback: { blockReason?: unknown } | undefined): string | undefined {
	const blockReason = promptFeedback?.blockReason;
	return typeof blockReason === "string" && blockReason.length > 0 ? blockReason : undefined;
}

/**
 * Thinking level for Gemini 3 models. Mirrors Google's `ThinkingLevel` enum values.
 * Defined here (not in any specific provider) so all Google providers can reference it
 * without inducing a circular dependency.
 */
export type GoogleThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

/**
 * Sampling/thinking options shared by `streamGoogle` and `streamGoogleVertex`.
 */
export interface GoogleSharedStreamOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any" | "required";
	thinking?: {
		enabled: boolean;
		budgetTokens?: number;
		level?: GoogleThinkingLevel;
	};
}

/**
 * Determines whether a streamed Gemini `Part` should be treated as "thinking".
 *
 * Protocol note (Gemini / Vertex AI thought signatures):
 * - `thought: true` is the definitive marker for thinking content (thought summaries).
 * - `thoughtSignature` is an encrypted representation of the model's internal thought process
 *   used to preserve reasoning context across multi-turn interactions.
 * - `thoughtSignature` can appear on ANY part type (text, functionCall, etc.) - it does NOT
 *   indicate the part itself is thinking content.
 * - For non-functionCall responses, the signature appears on the last part for context replay.
 * - When persisting/replaying model outputs, signature-bearing parts must be preserved as-is;
 *   do not merge/move signatures across parts.
 *
 * See: https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}

/**
 * Retain thought signatures during streaming.
 *
 * Some backends only send `thoughtSignature` on the first delta for a given part/block; later deltas may omit it.
 * This helper preserves the last non-empty signature for the current block.
 *
 * Note: this does NOT merge or move signatures across distinct response parts. It only prevents
 * a signature from being overwritten with `undefined` within the same streamed block.
 */
export function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	if (typeof incoming === "string" && incoming.length > 0) return incoming;
	return existing;
}

// Thought signatures must be base64 for Google APIs (TYPE_BYTES).
const base64SignaturePattern = /^[A-Za-z0-9+/]+={0,2}$/;

const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function isValidThoughtSignature(signature: string | undefined): boolean {
	if (!signature) return false;
	if (signature.length % 4 !== 0) return false;
	return base64SignaturePattern.test(signature);
}

/**
 * Only keep signatures from the same provider/model and with valid base64.
 */
function resolveThoughtSignature(isSameProviderAndModel: boolean, signature: string | undefined): string | undefined {
	return isSameProviderAndModel && isValidThoughtSignature(signature) ? signature : undefined;
}

/**
 * Anthropic model models via Google APIs require explicit tool call IDs in function calls/responses.
 */
export function requiresToolCallId(modelId: string): boolean {
	return modelId.startsWith("claude-");
}

function getGeminiMajorVersion(modelId: string): number | undefined {
	const match = modelId.toLowerCase().match(/^gemini(?:-live)?-(\d+)/);
	if (!match) return undefined;
	return Number.parseInt(match[1], 10);
}

function supportsNativeArgumentStreaming(model: Model<GoogleApiType>): boolean {
	// Vertex v1 documents `streamFunctionCallArguments` (with FunctionCall.partialArgs /
	// willContinue), but Google excludes Flash-Lite models. The native generativelanguage
	// v1beta contract does not support the field at all, so keep it off that route too.
	return (
		model.api === "google-vertex" &&
		(getGeminiMajorVersion(model.id) ?? 0) >= 3 &&
		!model.id.toLowerCase().includes("flash-lite")
	);
}

function supportsGeminiToolCallIds(model: Model<GoogleApiType>): boolean {
	// Generative Language v1beta documents FunctionCall/FunctionResponse `id` for Gemini 3+.
	// The Vertex provider targets v1, whose published schema omits `id` on both messages and
	// rejects unknown ProtoJSON fields, so keep IDs out of Vertex v1 history.
	return model.api === "google-generative-ai" && (getGeminiMajorVersion(model.id) ?? 0) >= 3;
}

function supportsMultimodalFunctionResponse(modelId: string): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(modelId);
	if (geminiMajorVersion !== undefined) {
		return geminiMajorVersion >= 3;
	}
	return true;
}

function isGemini3Model(modelId: string): boolean {
	return modelId.includes("gemini-3");
}

export interface GoogleMessageConversionMedia {
	inlineVideos?: ReadonlyMap<string, InlineVideoPayload>;
}

/** Put the inline video part before the text prompt, as the Gemini video guide recommends. */
function inlineVideoDataPart(payload: InlineVideoPayload): Part {
	return { inlineData: { mimeType: payload.mimeType, data: payload.data } };
}

function inlineVideoToolResultParts(reference: VideoReferenceContent, payload: InlineVideoPayload): Part[] {
	return [
		inlineVideoDataPart(payload),
		{
			text: `Video video_id=${reference.videoId} (${payload.mimeType}) is attached inline. Use video_read for a short interval.`,
		},
	];
}

/**
 * Convert internal messages to Gemini Content[] format.
 */
export function convertMessages<T extends GoogleApiType>(
	model: Model<T>,
	context: Context,
	media?: GoogleMessageConversionMedia,
): Content[] {
	const contents: Content[] = [];
	// Keep native Gemini 3+ IDs and legacy Claude emission separate from Claude's ID sanitization below.
	const includeId =
		supportsGeminiToolCallIds(model) || (requiresToolCallId(model.id) && model.provider !== "google-vertex");
	const normalizeToolCallId = (id: string): string => {
		if (!requiresToolCallId(model.id)) return id;
		return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
	};

	const resolvedBaseUrl = model.baseUrl?.trim() || undefined;
	// Without an active video_read tool, the user or host has turned video access off.
	const videoAllowed = context.tools?.some(tool => tool.name === "video_read") === true;
	const inlineRoute = videoAllowed && modelSupportsInlineVideo(model, resolvedBaseUrl);
	const inlineVideos = inlineRoute ? media?.inlineVideos : undefined;
	const transformedMessages = transformMessages(
		context.messages,
		model,
		normalizeToolCallId,
		inlineRoute
			? {
					sampledVideoFrames: true,
					inlineVideo: reference => inlineVideos?.has(reference.videoId) === true,
					sampledVideoFrameBytes: GOOGLE_INLINE_VIDEO_FALLBACK_MAX_BYTES,
				}
			: {
					sampledVideoFrames: videoAllowed && modelUsesSampledVideoFrames(model, resolvedBaseUrl),
				},
	);

	const pendingToolResultVideos: Array<{ reference: VideoReferenceContent; payload: InlineVideoPayload }> = [];
	const flushPendingToolResultVideos = (): void => {
		if (pendingToolResultVideos.length === 0) return;
		const parts: Part[] = [];
		for (const { reference, payload } of pendingToolResultVideos) {
			parts.push(...inlineVideoToolResultParts(reference, payload));
		}
		pendingToolResultVideos.length = 0;
		contents.push({ role: "user", parts });
	};

	for (const msg of transformedMessages) {
		if (msg.role !== "toolResult") flushPendingToolResultVideos();
		if (msg.role === "user" || msg.role === "developer") {
			const parts: Part[] = [];
			if (msg.role === "user") {
				for (const reference of msg.videoReferences ?? []) {
					const payload = inlineVideos?.get(reference.videoId);
					if (payload) parts.push(inlineVideoDataPart(payload));
				}
			}
			if (typeof msg.content === "string") {
				if (msg.content.trim() !== "") parts.push({ text: msg.content.toWellFormed() });
			} else {
				const supportsImages = model.input.includes("image");
				let omittedImages = false;
				for (const item of msg.content) {
					if (item.type === "text") {
						const text = item.text.toWellFormed();
						if (text.trim().length === 0) continue;
						parts.push({ text });
					} else if (supportsImages) {
						parts.push({
							inlineData: {
								mimeType: item.mimeType,
								data: item.data,
							},
						});
					} else {
						omittedImages = true;
					}
				}
				if (omittedImages) {
					parts.push({ text: NON_VISION_IMAGE_PLACEHOLDER });
				}
			}
			if (parts.length === 0) continue;
			contents.push({
				role: "user",
				parts,
			});
		} else if (msg.role === "assistant") {
			const parts: Part[] = [];
			// Check if message is from same provider and model - only then keep thinking blocks
			const isSameProviderAndModel = msg.provider === model.provider && msg.model === model.id;

			for (const block of msg.content) {
				if (block.type === "text") {
					// Skip empty text blocks - they can cause issues with some models
					if (!block.text || block.text.trim() === "") continue;
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.textSignature);
					parts.push({
						text: block.text.toWellFormed(),
						...(thoughtSignature && { thoughtSignature }),
					});
				} else if (block.type === "thinking") {
					// Skip empty thinking blocks
					if (!block.thinking || block.thinking.trim() === "") continue;
					// Only keep as thinking block if same provider AND same model
					// Otherwise convert to plain text (no tags to avoid model mimicking them)
					if (isSameProviderAndModel) {
						const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thinkingSignature);
						// An unsigned `thought: true` part cannot be replayed: Cloud Code Assist
						// maps it to an Anthropic `thinking` block and rejects the whole request
						// with `thinking.signature: Field required` (#4630). Persisted signatures
						// can be missing entirely or cleared to "" (oversized-signature
						// persistence), so degrade those blocks to the same plain-text treatment
						// cross-model reasoning already gets. Signed thinking still replays natively.
						if (!thoughtSignature) {
							parts.push({
								text: block.thinking.toWellFormed(),
							});
						} else {
							parts.push({
								thought: true,
								text: block.thinking.toWellFormed(),
								thoughtSignature,
							});
						}
					} else {
						parts.push({
							text: block.thinking.toWellFormed(),
						});
					}
				} else if (block.type === "toolCall") {
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thoughtSignature);
					const effectiveSignature =
						thoughtSignature || (isGemini3Model(model.id) ? SKIP_THOUGHT_SIGNATURE : undefined);

					const part: Part = {
						functionCall: {
							name: block.name,
							args: sanitizeJsonStrings(block.arguments ?? {}) as Record<string, unknown>,
							...(includeId ? { id: block.id } : {}),
						},
					};
					if (effectiveSignature) {
						part.thoughtSignature = effectiveSignature;
					}
					parts.push(part);
				}
			}

			if (parts.length === 0) continue;
			contents.push({
				role: "model",
				parts,
			});
		} else if (msg.role === "toolResult") {
			// Extract text and image content
			const supportsImages = model.input.includes("image");
			const textContent = msg.content.filter((c): c is TextContent => c.type === "text");
			const textResult = textContent.map(c => c.text).join("\n");
			const imageContent = supportsImages ? msg.content.filter((c): c is ImageContent => c.type === "image") : [];
			const omittedImages = !supportsImages && msg.content.some((c): c is ImageContent => c.type === "image");

			const hasText = textResult.length > 0;
			const hasImages = imageContent.length > 0;

			// Gemini 3+ models support multimodal function responses with images nested inside
			// functionResponse.parts. Anthropic models and other non-Gemini models behind Google APIs accept this shape.
			// Gemini < 3 still needs a separate user image turn.
			const modelSupportsMultimodalFunctionResponse = supportsMultimodalFunctionResponse(model.id);

			// Use "output" key for success, "error" key for errors as per SDK documentation
			const responseValue = omittedImages
				? [hasText ? textResult.toWellFormed() : "", NON_VISION_IMAGE_PLACEHOLDER].filter(Boolean).join("\n")
				: hasText
					? textResult.toWellFormed()
					: hasImages
						? "(see attached image)"
						: "";

			const imageParts: Part[] = imageContent.map(imageBlock => ({
				inlineData: {
					mimeType: imageBlock.mimeType,
					data: imageBlock.data,
				},
			}));

			const functionResponsePart: Part = {
				functionResponse: {
					name: msg.toolName,
					response: msg.isError ? { error: responseValue } : { output: responseValue },
					...(hasImages && modelSupportsMultimodalFunctionResponse && { parts: imageParts }),
					...(includeId ? { id: msg.toolCallId } : {}),
				},
			};

			// Cloud Code Assist API requires all function responses to be in a single user turn.
			// Check if the last content is already a user turn with function responses and merge.
			const lastContent = contents[contents.length - 1];
			if (lastContent?.role === "user" && lastContent.parts?.some(p => p.functionResponse)) {
				lastContent.parts.push(functionResponsePart);
			} else {
				contents.push({
					role: "user",
					parts: [functionResponsePart],
				});
			}

			// For Gemini < 3, add images in a separate user message
			if (hasImages && !modelSupportsMultimodalFunctionResponse) {
				contents.push({
					role: "user",
					parts: [{ text: "Tool result image:" }, ...imageParts],
				});
			}

			const metadata = msg.providerMetadata;
			if (metadata?.type === "video_file") {
				const reference = metadata.output?.reference;
				const payload = reference?.type === "video" ? inlineVideos?.get(reference.videoId) : undefined;
				if (reference?.type === "video" && payload) pendingToolResultVideos.push({ reference, payload });
			}
		}
	}
	flushPendingToolResultVideos();

	return contents;
}

/**
 * Convert tools to Gemini function declarations format.
 *
 * We prefer `parametersJsonSchema` (full JSON Schema: anyOf/oneOf/const/etc.).
 *
 * Anthropic model models via Cloud Code Assist require the legacy `parameters` field; the API
 * translates it into Anthropic's `input_schema`. When using that path, we sanitize the
 * schema to remove Google-unsupported JSON Schema keywords.
 */
export function convertTools(
	tools: Tool[],
	model: Model<"google-generative-ai" | "google-vertex">,
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (tools.length === 0) return undefined;

	/**
	 * Anthropic model models on Cloud Code Assist need the legacy `parameters` field;
	 * the API translates it into Anthropic's `input_schema`.
	 */
	const useParameters = model.id.startsWith("claude-");

	return [
		{
			functionDeclarations: tools.map(tool => ({
				name: tool.name,
				description: tool.description || "",
				...(useParameters
					? { parameters: normalizeSchemaForCCA(toolWireSchema(tool)) }
					: { parametersJsonSchema: toolWireSchema(tool) }),
			})),
		},
	];
}

/**
 * Map tool choice string to Gemini FunctionCallingConfigMode.
 */
export function mapToolChoice(choice: string): FunctionCallingConfigMode {
	switch (choice) {
		case "auto":
			return "AUTO";
		case "none":
			return "NONE";
		case "any":
		case "required":
			return "ANY";
		default:
			return "AUTO";
	}
}

/**
 * Map Gemini FinishReason to our StopReason.
 */
export function mapStopReason(reason: FinishReason): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
			return "length";
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
		case "SAFETY":
		case "IMAGE_SAFETY":
		case "IMAGE_PROHIBITED_CONTENT":
		case "IMAGE_RECITATION":
		case "IMAGE_OTHER":
		case "RECITATION":
		case "FINISH_REASON_UNSPECIFIED":
		case "OTHER":
		case "LANGUAGE":
		case "MALFORMED_FUNCTION_CALL":
		case "MALFORMED_RESPONSE":
		case "UNEXPECTED_TOOL_CALL":
		case "NO_IMAGE":
			return "error";
		default: {
			throw new Error(`Unhandled stop reason: ${reason satisfies never}`);
		}
	}
}

/**
 * Module-local counter for generating unique tool call IDs across Google providers.
 * Shared so that a single monotonically-increasing sequence is used regardless of which
 * Google API surface produced the stream — purely for uniqueness, not ordering semantics.
 */
let toolCallCounter = 0;

export function nextToolCallId(name: string): string {
	return `${name}_${Date.now()}_${++toolCallCounter}`;
}

/**
 * Push the appropriate `text_end` / `thinking_end` event for the given block.
 * Event shapes stay in lockstep across different stream consumers.
 */
export function pushBlockEndEvent(
	block: TextContent | ThinkingContent,
	contentIndex: number,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	if (block.type === "text") {
		stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
	} else {
		stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
	}
}

/**
 * Push the three lifecycle events (`toolcall_start` / `toolcall_delta` / `toolcall_end`) for a
 * fully-assembled `ToolCall`. Caller is responsible for appending the toolCall to `output.content`
 * before invoking — this helper does not mutate `output.content`.
 */
export function pushToolCallEvents(
	toolCall: ToolCall,
	contentIndex: number,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
): void {
	stream.push({ type: "toolcall_start", contentIndex, partial: output });
	stream.push({
		type: "toolcall_delta",
		contentIndex,
		delta: JSON.stringify(sanitizeJsonStrings(toolCall.arguments)),
		partial: output,
	});
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
}

/**
 * Append a new text- or thinking-block to `output.content` and push the matching
 * `text_start` / `thinking_start` event. `onBeforeStartEvent` lets the SSE consumer
 * inject its `ensureStarted()` first-token side effect into the canonical event order.
 */
export function startTextOrThinkingBlock(
	isThinking: boolean,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	onBeforeStartEvent?: () => void,
): TextContent | ThinkingContent {
	const block: TextContent | ThinkingContent = isThinking
		? { type: "thinking", thinking: "", thinkingSignature: undefined }
		: { type: "text", text: "" };
	output.content.push(block);
	onBeforeStartEvent?.();
	const contentIndex = output.content.length - 1;
	if (isThinking) {
		stream.push({ type: "thinking_start", contentIndex, partial: output });
	} else {
		stream.push({ type: "text_start", contentIndex, partial: output });
	}
	return block;
}

/**
 * Drives the chunked `generateContentStream` iterator into an `AssistantMessage` and
 * the corresponding `AssistantMessageEventStream`. Shared between `streamGoogle` and
 * `streamGoogleVertex` — every observable event order and stop-reason rule is preserved.
 *
 * The caller still owns: `output` construction, timing fields (`duration`/`ttft`),
 * `rawRequestDump`, the `client.models.generateContentStream(params)` call itself,
 * pushing `start`/`done`/`error` events, and the surrounding try/catch that translates
 * thrown errors into `output.stopReason`/`errorMessage`.
 *
 * This helper handles: the chunk loop, currentBlock flush transitions, usage metadata
 * decoding (`calculateCost` included), tool-call id collision avoidance, finish-reason
 * mapping, and the abort/stop-reason post-checks that re-throw to bubble into the
 * caller's catch.
 */
export async function consumeGoogleStream<T extends GoogleApiType>(args: {
	googleStream: AsyncIterable<GenerateContentResponse>;
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	model: Model<T>;
	options: { signal?: AbortSignal; fetch?: unknown } | undefined;
	callerFetch?: unknown;
	adapterInvocation?: ProviderSafetyStopAdapterInvocation;
	/** Vertex preserves `textSignature` on streamed text deltas; google-generative-ai does not. */
	retainTextSignature?: boolean;
	onFirstToken?: () => void;
}): Promise<void> {
	const {
		googleStream,
		output,
		stream,
		model,
		options,
		callerFetch,
		adapterInvocation,
		retainTextSignature,
		onFirstToken,
	} = args;
	const blocks = output.content;
	const blockIndex = () => blocks.length - 1;
	let currentBlock: TextContent | ThinkingContent | null = null;
	let firstTokenSeen = false;
	let providerSafetyStop = false;
	const functionCalls = new GoogleFunctionCallStream();
	let lastToolCall: ToolCall | undefined;
	// Gate detector to Gemini models only (Google API is Gemini, but gate for consistency).
	const isGemini = isGeminiModel(model.id);
	const geminiHeaderRunDetector = isGemini ? new GeminiHeaderRunDetector() : null;
	let geminiHeaderRunawayError: Error | null = null;

	const flushCurrent = () => {
		if (!currentBlock) return;
		pushBlockEndEvent(currentBlock, blockIndex(), output, stream);
	};

	for await (const chunk of googleStream) {
		if (options?.signal?.aborted) throw new Error("Request was aborted");
		const candidate = chunk.candidates?.[0];
		if (candidate?.content?.parts) {
			for (const part of candidate.content.parts) {
				if (part.text !== undefined) {
					lastToolCall = undefined;
					if (!firstTokenSeen) {
						firstTokenSeen = true;
						onFirstToken?.();
					}
					const isThinking = isThinkingPart(part);
					if (
						!currentBlock ||
						(isThinking && currentBlock.type !== "thinking") ||
						(!isThinking && currentBlock.type !== "text")
					) {
						flushCurrent();
						currentBlock = startTextOrThinkingBlock(isThinking, output, stream);
					}
					if (currentBlock.type === "thinking") {
						currentBlock.thinking += part.text;
						currentBlock.thinkingSignature = retainThoughtSignature(
							currentBlock.thinkingSignature,
							part.thoughtSignature,
						);
						stream.push({
							type: "thinking_delta",
							contentIndex: blockIndex(),
							delta: part.text,
							partial: output,
						});
						// Feed thinking to Gemini header runaway detector (Gemini models only).
						if (geminiHeaderRunDetector?.push(part.text)) {
							logger.debug(
								`Gemini reasoning-summary header runaway detected at ${geminiHeaderRunDetector.count} consecutive headers. Interrupting stream.`,
							);
							// Defer error until after tool calls in this frame are processed.
							// Error will be caught by caller and classified by error code in retry policy.
							geminiHeaderRunawayError = new GeminiHeaderRunawayError(
								`Gemini reasoning-summary header runaway detected at ${geminiHeaderRunDetector.count} consecutive headers. Interrupted to prevent budget exhaustion.`,
								geminiHeaderRunDetector.count,
							);
						}
					} else {
						// Reset Gemini header runaway detector when transitioning to visible text.
						geminiHeaderRunDetector?.reset();
						currentBlock.text += part.text;
						if (retainTextSignature) {
							currentBlock.textSignature = retainThoughtSignature(
								currentBlock.textSignature,
								part.thoughtSignature,
							);
						}
						stream.push({
							type: "text_delta",
							contentIndex: blockIndex(),
							delta: part.text,
							partial: output,
						});
					}
				}

				if (part.functionCall) {
					// Reset Gemini header runaway detector when transitioning to tool calls.
					geminiHeaderRunDetector?.reset();
					if (currentBlock) {
						flushCurrent();
						currentBlock = null;
					}
					if (!firstTokenSeen) {
						firstTokenSeen = true;
						onFirstToken?.();
					}
					const completed = functionCalls.append(part.functionCall, part.thoughtSignature);
					if (!completed) {
						if (functionCalls.pending) lastToolCall = undefined;
						else if (lastToolCall) {
							lastToolCall.thoughtSignature = retainThoughtSignature(
								lastToolCall.thoughtSignature,
								part.thoughtSignature,
							);
						}
						continue;
					}

					const providedId = completed.id;
					const duplicateId =
						providedId !== undefined && output.content.some(b => b.type === "toolCall" && b.id === providedId);
					if (duplicateId && (getGeminiMajorVersion(model.id) ?? 0) >= 3) {
						throw new Error("Invalid Google function call: duplicate call id");
					}
					// Preserve older models' ID collision handling, but never dispatch a
					// streamed Gemini call twice under a freshly invented identity.
					const toolCallId = !providedId || duplicateId ? nextToolCallId(completed.name) : providedId;

					const toolCall: ToolCall = {
						type: "toolCall",
						id: toolCallId,
						name: completed.name,
						arguments: completed.args,
						...(completed.thoughtSignature && { thoughtSignature: completed.thoughtSignature }),
					};

					lastToolCall = toolCall;
					output.content.push(toolCall);
					// JSONPath fragments are not append-only JSON text. Publish one valid delta
					// only after structural completion; raw SSE observers still see every fragment.
					pushToolCallEvents(toolCall, blockIndex(), output, stream);
					// Throw deferred Gemini runaway error after tool call is processed.
					if (geminiHeaderRunawayError) throw geminiHeaderRunawayError;
				} else if (part.text === undefined && part.thoughtSignature) {
					if (functionCalls.pending) functionCalls.retainSignature(part.thoughtSignature);
					else if (lastToolCall) {
						lastToolCall.thoughtSignature = retainThoughtSignature(
							lastToolCall.thoughtSignature,
							part.thoughtSignature,
						);
					}
				}
			}
		}

		// Throw deferred Gemini runaway error if no tool calls followed in this chunk.
		if (geminiHeaderRunawayError) throw geminiHeaderRunawayError;

		if (candidate?.finishReason) {
			if (isGoogleCandidateSafetyStopReason(candidate.finishReason)) {
				providerSafetyStop = true;
				// Terminal authority is minted by the adapter after parsing the
				// structured candidate finish reason; a wire-assignable field
				// alone never carries it (#4777).
				const authenticated = mintProviderSafetyStop(
					output,
					candidate.finishReason,
					PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
					callerFetch,
					adapterInvocation,
				);
				output.stopReason = "error";
				if (!authenticated) {
					output.transportFailure = {
						kind: "transport",
						status: 500,
						providerCode: "untrusted_safety_stop",
					};
				}
			} else if (!providerSafetyStop) {
				output.stopReason = mapStopReason(candidate.finishReason);
				if (output.stopReason === "stop" && output.content.some(b => b.type === "toolCall")) {
					output.stopReason = "toolUse";
				}
			}
		}

		const blockReason = getGooglePromptBlockReason(chunk.promptFeedback);
		if (blockReason) {
			if (isGooglePromptSafetyStopReason(blockReason)) {
				providerSafetyStop = true;
				// Prompt-level block reasons carry the same adapter-minted
				// authority as candidate finish reasons (#4777).
				const authenticated = mintProviderSafetyStop(
					output,
					blockReason,
					PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
					callerFetch,
					adapterInvocation,
				);
				output.stopReason = "error";
				if (!authenticated) {
					output.transportFailure = {
						kind: "transport",
						status: 500,
						providerCode: "untrusted_safety_stop",
					};
				}
			} else if (!providerSafetyStop) {
				output.stopReason = "error";
			}
		}

		if (chunk.usageMetadata) {
			// promptTokenCount includes cachedContentTokenCount when cached content is used.
			// Subtract to get non-cached input, matching the OpenAI convention where
			// input = uncached prompt tokens and cacheRead = cached tokens so that
			// input + cacheRead = total prompt tokens (no double-counting).
			// Ref: https://ai.google.dev/api/generate-content#v1beta.GenerateContentResponse.UsageMetadata
			const cachedTokens = chunk.usageMetadata.cachedContentTokenCount || 0;
			const thinkingTokens = chunk.usageMetadata.thoughtsTokenCount || 0;
			output.usage = {
				input: (chunk.usageMetadata.promptTokenCount || 0) - cachedTokens,
				output: (chunk.usageMetadata.candidatesTokenCount || 0) + thinkingTokens,
				cacheRead: cachedTokens,
				cacheWrite: 0,
				totalTokens: chunk.usageMetadata.totalTokenCount || 0,
				...(thinkingTokens > 0 ? { reasoningTokens: thinkingTokens } : {}),
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
				},
			};
			calculateCost(model, output.usage);
		}
	}

	flushCurrent();

	if (options?.signal?.aborted) {
		throw new Error("Request was aborted");
	}

	functionCalls.finish();

	if (output.stopReason === "aborted" || output.stopReason === "error") {
		throw new Error(output.errorMessage ?? "An unknown error occurred");
	}
}

/**
 * Generation/sampling fields that map directly onto Gemini's `GenerateContentConfig`.
 * Excludes any provider-specific extensions (`topP`/`topK`/etc are all forwarded as-is).
 */
interface GoogleGenerationConfig extends GenerateContentConfig {
	topP?: number;
	topK?: number;
	presencePenalty?: number;
}

/**
 * Build the `GenerateContentParameters` payload for the public Gemini API and Vertex AI.
 * Both surfaces accept the same `GenerateContentConfig` shape — every numeric/string knob,
 * tool-config, thinking-config, and system-instruction conversion is identical.
 */
export function buildGoogleGenerateContentParams<T extends "google-generative-ai" | "google-vertex">(
	model: Model<T>,
	context: Context,
	options: GoogleSharedStreamOptions,
	media?: GoogleMessageConversionMedia,
): GenerateContentParameters {
	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	const contents = convertMessages(model, context, media);

	const generationConfig: GoogleGenerationConfig = {};
	if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
	if (options.maxTokens !== undefined) generationConfig.maxOutputTokens = options.maxTokens;
	if (options.topP !== undefined) generationConfig.topP = options.topP;
	if (options.topK !== undefined) generationConfig.topK = options.topK;
	if (options.presencePenalty !== undefined) generationConfig.presencePenalty = options.presencePenalty;

	const config: GenerateContentConfig = {
		...(Object.keys(generationConfig).length > 0 && generationConfig),
		...(systemPrompts.length > 0 && { systemInstruction: { parts: systemPrompts.map(text => ({ text })) } }),
		...(context.tools && context.tools.length > 0 && { tools: convertTools(context.tools, model) }),
	};

	if (context.tools && context.tools.length > 0) {
		const resolved = resolveToolChoice(model, options.toolChoice);
		const streamArguments = supportsNativeArgumentStreaming(model);
		if (resolved.resolvedChoice || streamArguments) {
			config.toolConfig = {
				functionCallingConfig: {
					mode: mapToolChoice(typeof resolved.resolvedChoice === "string" ? resolved.resolvedChoice : "auto"),
					...(streamArguments && { streamFunctionCallArguments: true }),
				},
			};
		}
	}

	if (options.thinking?.enabled && model.reasoning) {
		const cfg: ThinkingConfig = { includeThoughts: true };
		if (options.thinking.level !== undefined) {
			// GoogleThinkingLevel mirrors the SDK's `ThinkingLevel` string enum values 1:1.
			cfg.thinkingLevel = options.thinking.level as ThinkingLevel;
		} else if (options.thinking.budgetTokens !== undefined) {
			cfg.thinkingBudget = options.thinking.budgetTokens;
		}
		config.thinkingConfig = cfg;
	}

	if (options.signal) {
		if (options.signal.aborted) {
			throw new Error("Request aborted");
		}
		config.abortSignal = options.signal;
	}

	return {
		model: model.id,
		contents,
		config,
	};
}

/**
 * Drive the `streamGoogle` / `streamGoogleVertex` event flow: build the assistant message,
 * push start/done/error events, run `consumeGoogleStream`, and translate thrown errors into
 * the canonical `error` event shape.
 *
 * Caller-supplied `prepare()` runs inside the try-block so any failure (missing project,
 * bad auth, etc.) is funneled through the same error path as a streaming failure.
 */
export interface GoogleGenAIRequestPlan {
	params: GenerateContentParameters;
	url: string;
	headers: Record<string, string>;
	fetch?: FetchImpl;
}

function hasGenerateContentInlineVideo(body: Record<string, unknown>): boolean {
	const contents = body.contents;
	if (!Array.isArray(contents)) return false;
	for (const content of contents) {
		if (!content || typeof content !== "object") continue;
		const parts = (content as { parts?: unknown }).parts;
		if (!Array.isArray(parts)) continue;
		for (const part of parts) {
			if (!part || typeof part !== "object") continue;
			const partRecord = part as { inlineData?: unknown; inline_data?: unknown };
			const inlineData = partRecord.inlineData ?? partRecord.inline_data;
			if (!inlineData || typeof inlineData !== "object") continue;
			const inlineRecord = inlineData as { mimeType?: unknown; mime_type?: unknown };
			const mimeType = inlineRecord.mimeType ?? inlineRecord.mime_type;
			if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("video/")) return true;
		}
	}
	return false;
}

export function streamGoogleGenAI<T extends "google-generative-ai" | "google-vertex">(args: {
	model: Model<T>;
	options: GoogleSharedStreamOptions | undefined;
	api: T;
	retainTextSignature?: boolean;
	prepare: () => GoogleGenAIRequestPlan | Promise<GoogleGenAIRequestPlan>;
}): AssistantMessageEventStream {
	const { model, options, api, retainTextSignature, prepare } = args;
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: api as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;

		try {
			const plan = await prepare();
			let params = plan.params;
			const replacement = await options?.onPayload?.(params, model, options?.attemptScope, options?.signal);
			if (replacement !== undefined) {
				params = replacement as GenerateContentParameters;
			}
			options?.onPayloadObserved?.(params, model, options?.attemptScope, options?.signal);
			rawRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				url: plan.url,
				body: params,
				headers: plan.headers,
			};

			let wireBody = paramsToWireBody(params);
			const sentForcedToolChoice =
				(params.config?.toolConfig?.functionCallingConfig?.mode === "ANY" ||
					params.config?.toolConfig?.functionCallingConfig?.mode === "VALIDATED") &&
				options?.toolChoice !== undefined &&
				options.toolChoice !== "auto" &&
				options.toolChoice !== "none";
			const fetchImpl = plan.fetch ?? options?.fetch ?? (globalThis.fetch.bind(globalThis) as FetchImpl);
			const requestHeaders = {
				...plan.headers,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			};
			options?.onStreamCreated?.();
			const serializedBody = JSON.stringify(wireBody);
			const inlineVideoSizeError = googleInlineVideoRequestBodyError(
				serializedBody,
				hasGenerateContentInlineVideo(wireBody),
			);
			if (inlineVideoSizeError) {
				markLocalDispatchRefusalError(inlineVideoSizeError);
				throw inlineVideoSizeError;
			}
			const finalizeDispatch = await invokeProviderDispatchAdmission(options?.onProviderDispatch, {
				api: model.api,
				url: plan.url,
				method: "POST",
				headers: new Headers(requestHeaders),
				body: serializedBody,
			});
			finalizeProviderDispatch(finalizeDispatch);
			// Redirects follow inside fetch without a second dispatch approval; fail them
			// instead of replaying the conversation body to an unobserved destination.
			const redirectPolicy = options?.onProviderDispatch ? ({ redirect: "error" } as const) : {};
			let response = await fetchImpl(plan.url, {
				method: "POST",
				headers: requestHeaders,
				body: serializedBody,
				signal: options?.signal,
				...redirectPolicy,
			});
			if (!response.ok && sentForcedToolChoice) {
				const errorText = await response.text().catch(() => "");
				const error = withHttpStatus(
					new Error(`Google API error (${response.status}): ${extractGoogleErrorMessage(errorText)}`),
					response.status,
				);
				if (
					!options?.fallbackManaged &&
					!options?.disableProviderRetries &&
					firstTokenTime === undefined &&
					isForcedToolChoiceUnsupportedError(error, true)
				) {
					const beforeMark = resolveToolChoice(model, options?.toolChoice);
					markToolChoiceIncapability(model, "auto", error.message);
					stream.push({
						type: "toolChoiceIncapability",
						api: model.api,
						provider: model.provider,
						model: model.id,
						requestedLevel: beforeMark.requestedLevel,
						resolvedLevel: "auto",
						reason: error.message,
						registryKey: beforeMark.registryKey,
					});
					const streamArguments = params.config?.toolConfig?.functionCallingConfig?.streamFunctionCallArguments;
					const retryParams: GenerateContentParameters = {
						...params,
						config: params.config
							? {
									...params.config,
									toolConfig: streamArguments
										? { functionCallingConfig: { mode: "AUTO", streamFunctionCallArguments: true } }
										: undefined,
								}
							: params.config,
					};
					params = retryParams;
					rawRequestDump = { ...rawRequestDump, body: params };
					wireBody = paramsToWireBody(params);
					options?.onStreamCreated?.();
					const retryBody = JSON.stringify(wireBody);
					const retryInlineVideoSizeError = googleInlineVideoRequestBodyError(
						retryBody,
						hasGenerateContentInlineVideo(wireBody),
					);
					if (retryInlineVideoSizeError) {
						markLocalDispatchRefusalError(retryInlineVideoSizeError);
						throw retryInlineVideoSizeError;
					}
					const finalizeRetryDispatch = await invokeProviderDispatchAdmission(options?.onProviderDispatch, {
						api: model.api,
						url: plan.url,
						method: "POST",
						headers: new Headers(requestHeaders),
						body: retryBody,
					});
					finalizeProviderDispatch(finalizeRetryDispatch);
					response = await fetchImpl(plan.url, {
						method: "POST",
						headers: requestHeaders,
						body: retryBody,
						signal: options?.signal,
						...redirectPolicy,
					});
				} else {
					throw error;
				}
			}
			if (!response.ok) {
				const errorText = await response.text().catch(() => "");
				throw withHttpStatus(
					new Error(`Google API error (${response.status}): ${extractGoogleErrorMessage(errorText)}`),
					response.status,
				);
			}
			if (!response.body) {
				throw new Error("Google API returned an empty response body");
			}

			const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
			const isJsonLines =
				mediaType === "application/x-ndjson" ||
				mediaType === "application/ndjson" ||
				mediaType === "application/jsonl" ||
				mediaType === "application/x-jsonl";
			const rawEventObserver = options?.onSseEvent;
			const googleStream = isJsonLines
				? readJsonl<GenerateContentResponse>(
						response.body,
						options?.signal,
						rawEventObserver
							? raw => {
									if (raw.trim().length === 0) return;
									rawEventObserver({ event: null, data: raw, raw: [raw] }, model, options?.attemptScope);
								}
							: undefined,
					)
				: readSseJson<GenerateContentResponse>(
						response.body,
						options?.signal,
						rawEventObserver
							? event =>
									rawEventObserver(
										{ event: event.event, data: event.data, raw: [...event.raw] },
										model,
										options?.attemptScope,
									)
							: undefined,
					);

			stream.push({ type: "start", partial: output });
			await consumeGoogleStream({
				googleStream,
				output,
				stream,
				model,
				options,
				callerFetch: plan.fetch ?? options?.fetch,
				adapterInvocation: isProviderSafetyStopAdapterInvocation(options),
				retainTextSignature,
				onFirstToken: () => {
					firstTokenTime = Date.now();
				},
			});

			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason as "length" | "stop" | "toolUse", message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if ("index" in block) {
					delete (block as { index?: number }).index;
				}
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			markLocalDispatchRefusal(output, error);
			// Detect Gemini header runaway error and set error code for terminal classification.
			if (error instanceof GeminiHeaderRunawayError) {
				output.errorCode = error.errorCode;
			}
			output.errorStatus = extractHttpStatusFromError(error);
			output.transportFailure = transportFailureFacts(error) ?? output.transportFailure;
			output.errorMessage = await finalizeErrorMessage(error, rawRequestDump);
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
}

/**
 * Lift the SDK's `params.config` fields out of `config` and place them where the
 * Gemini / Vertex AI REST API expects them on the request body. Mirrors the
 * generateContentParametersTo{Mldev,Vertex} transformation in @google/genai
 * for the subset of fields this codebase actually sets.
 *
 * `abortSignal` is intentionally dropped — the SDK propagates it via `fetch.signal`,
 * which our caller already wires up through `options.signal`.
 */
export function paramsToWireBody(params: GenerateContentParameters): Record<string, unknown> {
	const body: Record<string, unknown> = { contents: params.contents };
	const config = params.config;
	if (!config) return body;

	if (config.systemInstruction !== undefined) body.systemInstruction = config.systemInstruction;
	if (config.tools !== undefined) body.tools = config.tools;
	if (config.toolConfig !== undefined) body.toolConfig = config.toolConfig;
	if (config.safetySettings !== undefined) body.safetySettings = config.safetySettings;
	if (config.cachedContent !== undefined) body.cachedContent = config.cachedContent;

	const gen: Record<string, unknown> = {};
	if (config.temperature !== undefined) gen.temperature = config.temperature;
	if (config.maxOutputTokens !== undefined) gen.maxOutputTokens = config.maxOutputTokens;
	if (config.topP !== undefined) gen.topP = config.topP;
	if (config.topK !== undefined) gen.topK = config.topK;
	if (config.candidateCount !== undefined) gen.candidateCount = config.candidateCount;
	if (config.stopSequences !== undefined) gen.stopSequences = config.stopSequences;
	if (config.presencePenalty !== undefined) gen.presencePenalty = config.presencePenalty;
	if (config.frequencyPenalty !== undefined) gen.frequencyPenalty = config.frequencyPenalty;
	if (config.seed !== undefined) gen.seed = config.seed;
	if (config.responseMimeType !== undefined) gen.responseMimeType = config.responseMimeType;
	if (config.responseSchema !== undefined) gen.responseSchema = config.responseSchema;
	if (config.responseJsonSchema !== undefined) gen.responseJsonSchema = config.responseJsonSchema;
	if (config.responseModalities !== undefined) gen.responseModalities = config.responseModalities;
	if (config.thinkingConfig !== undefined) gen.thinkingConfig = config.thinkingConfig;
	if (Object.keys(gen).length > 0) body.generationConfig = gen;
	return body;
}

function extractGoogleErrorMessage(errorText: string): string {
	if (!errorText) return "Unknown error";
	try {
		const parsed = JSON.parse(errorText) as { error?: { message?: string } };
		if (parsed.error?.message) return parsed.error.message;
	} catch {
		// fall through to raw text
	}
	return errorText;
}
