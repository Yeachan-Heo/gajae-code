/**
 * Google AI Ultra's stateless Interactions transport. Each request sends the complete
 * conversation with store:false to /interactions:createPerUserQuota.
 */
import { setTimeout as delay } from "node:timers/promises";
import { readSseJson } from "@gajae-code/utils";
import { modelSupportsInlineVideo, modelUsesSampledVideoFrames } from "../model-thinking";
import { calculateCost } from "../models";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	ImageContent,
	Model,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
} from "../types";
import { normalizeSystemPrompts, sanitizeJsonStrings } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { transportFailureFacts } from "../utils/fallback-transport";
import type { InlineVideoPayload } from "../utils/inline-video";
import { resolveInlineVideoPayloads } from "../utils/inline-video";
import { captureUnicodeEscapeEvidence, parseStreamingJson } from "../utils/json-parse";
import {
	finalizeProviderDispatch,
	invokeProviderDispatchAdmission,
	markLocalDispatchRefusal,
	markLocalDispatchRefusalError,
} from "../utils/provider-dispatch";
import { getRetryAfterMsFromHeaders, getShouldRetryFromHeaders } from "../utils/retry-after";
import { toolWireSchema } from "../utils/schema";
import { GOOGLE_INLINE_VIDEO_FALLBACK_MAX_BYTES, googleInlineVideoRequestBodyError } from "../video-limits";
import { classifyGoogleInteractionsError } from "./google-interactions-errors";
import { transformMessages } from "./transform-messages";
import { NON_VISION_IMAGE_PLACEHOLDER } from "./vision-guard";

export interface GoogleInteractionsOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	/** Omitted means the model's default thinking level. */
	thinkingLevel?: "minimal" | "low" | "medium" | "high" | "xhigh";
	/** Response-header deadline only; streaming is governed by the caller's signal. */
	timeoutMs?: number;
	maxRetries?: number;
	onProviderStreamEvent?: (
		event: GoogleInteractionsSseEvent,
		model: Model<"google-interactions">,
	) => void | Promise<void>;
}

// Wire types are kept local, like google-types.ts: no Google SDK is needed for this HTTP transport.
type InteractionContent =
	| { type: "text"; text: string }
	| { type: "image"; mime_type: string; data: string }
	| { type: "video"; mime_type: string; data: string };
type Step =
	| { type: "user_input" | "model_output"; content?: InteractionContent[] }
	| { type: "thought"; signature?: string; summary?: { type: "text"; text: string }[] }
	| { type: "function_call"; id: string; name: string; arguments?: Record<string, unknown> }
	| {
			type: "function_result";
			call_id: string;
			name: string;
			result: string | InteractionContent[];
			is_error?: boolean;
	  };
type StepDelta =
	| { type: "text"; text: string }
	| { type: "thought_summary"; content?: { type: "text"; text: string } }
	| { type: "thought_signature"; signature?: string }
	| { type: "arguments_delta"; arguments?: string };
interface InteractionUsage {
	total_cached_tokens?: number;
	total_thought_tokens?: number;
	total_input_tokens?: number;
	total_output_tokens?: number;
	total_tokens?: number;
}
export type GoogleInteractionsSseEvent =
	| { event_type: "step.start"; index: number; step: Step }
	| { event_type: "step.delta"; index: number; delta: StepDelta }
	| { event_type: "step.stop"; index: number }
	| { event_type: "interaction.completed"; interaction: { id?: string; status: string; usage?: InteractionUsage } }
	| { event_type: "error"; error?: { message?: string } };
interface GenerationConfig {
	thinking_level?: GoogleInteractionsOptions["thinkingLevel"];
	thinking_summaries?: "auto";
	max_output_tokens?: number;
	tool_choice?: GoogleInteractionsOptions["toolChoice"];
}
interface InteractionRequest {
	model: string;
	store: false;
	stream: true;
	input: Step[];
	system_instruction?: string;
	tools?: { type: "function"; name: string; description: string; parameters: Record<string, unknown> }[];
	generation_config?: GenerationConfig;
}

function hasInteractionsInlineVideo(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return false;
	const input = (payload as { input?: unknown }).input;
	if (!Array.isArray(input)) return false;
	for (const step of input) {
		if (!step || typeof step !== "object") continue;
		const record = step as { type?: unknown; content?: unknown; result?: unknown };
		const content = record.type === "function_result" ? record.result : record.content;
		if (!Array.isArray(content)) continue;
		if (content.some(part => part && typeof part === "object" && (part as { type?: unknown }).type === "video")) {
			return true;
		}
	}
	return false;
}

class GoogleInteractionsResponseError extends Error {
	readonly status: number;
	readonly headers: Headers;

	constructor(status: number, headers: Headers, message: string) {
		super(message);
		this.name = "GoogleInteractionsResponseError";
		this.status = status;
		this.headers = headers;
	}
}

export const streamGoogleInteractions: StreamFunction<"google-interactions"> = (
	model: Model<"google-interactions">,
	context: Context,
	options?: GoogleInteractionsOptions,
): AssistantMessageEventStream => {
	const consumerAbort = new AbortController();
	const signal = options?.signal ? AbortSignal.any([options.signal, consumerAbort.signal]) : consumerAbort.signal;
	const eventStream = new AssistantMessageEventStream(() => consumerAbort.abort());

	void (async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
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
		let authCredentialDisplaced = false;

		try {
			signal.throwIfAborted();
			const headers = new Headers({ accept: "text/event-stream", "content-type": "application/json" });
			if (options?.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
			for (const [name, value] of Object.entries(model.headers ?? {})) headers.set(name, value);
			for (const [name, value] of Object.entries(options?.headers ?? {})) headers.set(name, value);
			if (!headers.get("authorization")) throw new Error(`No credentials for provider: ${model.provider}`);
			authCredentialDisplaced = headers.get("authorization") !== `Bearer ${options?.apiKey}`;
			const url = `${model.baseUrl.replace(/\/+$/u, "")}/interactions:createPerUserQuota`;
			let media: { inlineVideos?: ReadonlyMap<string, InlineVideoPayload> } | undefined;
			if (
				context.tools?.some(tool => tool.name === "video_read") === true &&
				modelSupportsInlineVideo(model, model.baseUrl?.trim() || undefined)
			) {
				const inlineVideos = await resolveInlineVideoPayloads({
					messages: context.messages,
					signal,
					measure: selected =>
						Buffer.byteLength(
							JSON.stringify(
								sanitizeJsonStrings(buildRequest(model, context, options, { inlineVideos: selected })),
							),
							"utf8",
						),
				});
				media = { inlineVideos };
			}
			let payload: unknown = buildRequest(model, context, options, media);
			const nextPayload = await options?.onPayload?.(payload, model, options.attemptScope, signal);
			if (nextPayload !== undefined) payload = nextPayload;
			options?.onPayloadObserved?.(payload, model, options.attemptScope, signal);
			const body = JSON.stringify(sanitizeJsonStrings(payload));
			const inlineVideoSizeError = googleInlineVideoRequestBodyError(body, hasInteractionsInlineVideo(payload));
			if (inlineVideoSizeError) {
				markLocalDispatchRefusalError(inlineVideoSizeError);
				throw inlineVideoSizeError;
			}

			const response = await retryRequest(
				async () => {
					signal.throwIfAborted();
					// Only bound the wait for headers: a legitimate streamed turn can last many minutes.
					const timeoutMs = options?.timeoutMs;
					const headerTimeout = new AbortController();
					const timer =
						timeoutMs !== undefined && timeoutMs > 0
							? setTimeout(
									() =>
										headerTimeout.abort(new Error(`Google response headers timed out after ${timeoutMs}ms`)),
									timeoutMs,
								)
							: undefined;
					let res: Response;
					try {
						options?.onStreamCreated?.();
						const finalizeDispatch = await invokeProviderDispatchAdmission(options?.onProviderDispatch, {
							api: model.api,
							url,
							method: "POST",
							headers: new Headers(headers),
							body,
						});
						finalizeProviderDispatch(finalizeDispatch);
						res = await (options?.fetch ?? globalThis.fetch)(url, {
							method: "POST",
							headers,
							body,
							signal: AbortSignal.any([signal, headerTimeout.signal]),
							...(options?.onProviderDispatch ? { redirect: "error" as const } : {}),
						});
					} finally {
						clearTimeout(timer);
					}
					await options?.onResponse?.(
						{ status: res.status, headers: Object.fromEntries(res.headers) },
						model,
						options.attemptScope,
						signal,
					);
					if (!res.ok) {
						const error = classifyGoogleInteractionsError({
							status: res.status,
							headers: res.headers,
							body: await res.text(),
							modelId: model.id,
						});
						throw error.final
							? new Error(error.message)
							: new GoogleInteractionsResponseError(res.status, res.headers, error.message);
					}
					return res;
				},
				options,
				signal,
			);
			if (!response.body) throw new Error(`${model.provider} response has no body`);

			eventStream.push({ type: "start", partial: output });
			const converter = new StepConverter(model, output, event => eventStream.push(event));
			for await (const event of readSseJson<GoogleInteractionsSseEvent>(response.body, signal)) {
				await options?.onProviderStreamEvent?.(event, model);
				converter.handle(event);
				if (converter.status !== undefined) break;
			}

			signal.throwIfAborted();
			if (converter.status === undefined) throw new Error("Google stream ended before interaction.completed");
			const reason = mapStatus(converter.status);
			if (reason === "error") throw new Error(`Interaction ended with status ${converter.status}`);
			output.stopReason = reason;
			eventStream.push({ type: "done", reason, message: output });
			eventStream.end();
		} catch (error) {
			output.stopReason = signal.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			markLocalDispatchRefusal(output, error);
			if (error instanceof GoogleInteractionsResponseError) {
				output.errorStatus = error.status;
				output.transportFailure = transportFailureFacts(error);
				if (authCredentialDisplaced && output.transportFailure) {
					output.transportFailure.authCredentialDisplaced = true;
				}
			}
			eventStream.push({ type: "error", reason: output.stopReason, error: output });
			eventStream.end();
		}
	})();

	return eventStream;
};

/** Retry only HTTP failures before streaming; daily quota and plan errors are deliberately plain Errors. */
async function retryRequest(
	request: () => Promise<Response>,
	options: GoogleInteractionsOptions | undefined,
	signal: AbortSignal,
): Promise<Response> {
	const maxRetries = options?.fallbackManaged ? 0 : (options?.requestMaxRetries ?? options?.maxRetries ?? 0);
	for (let attempt = 0; ; attempt++) {
		try {
			return await request();
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof GoogleInteractionsResponseError) || attempt >= maxRetries) throw error;
			const shouldRetry =
				getShouldRetryFromHeaders(error.headers) ??
				(error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500);
			if (!shouldRetry) throw error;
			const serverDelay = getRetryAfterMsFromHeaders(error.headers);
			const maxDelay = options?.maxRetryDelayMs ?? 60_000;
			if (serverDelay !== undefined && maxDelay > 0 && serverDelay > maxDelay) {
				throw new Error(
					`Server requested ${Math.ceil(serverDelay / 1000)}s retry delay (max: ${Math.ceil(maxDelay / 1000)}s). ${error.message}`,
				);
			}
			const wait = serverDelay ?? Math.min(500 * 2 ** attempt, 8_000) * (1 - Math.random() * 0.25);
			await delay(Math.max(0, wait), undefined, { signal });
		}
	}
}

function buildRequest(
	model: Model<"google-interactions">,
	context: Context,
	options: GoogleInteractionsOptions | undefined,
	media?: { inlineVideos?: ReadonlyMap<string, InlineVideoPayload> },
): InteractionRequest {
	const systemInstruction = normalizeSystemPrompts(context.systemPrompt).join("\n\n");
	const tools = context.tools ?? [];
	const generationConfig: GenerationConfig = {};
	if (options?.thinkingLevel) {
		generationConfig.thinking_level = options.thinkingLevel;
		generationConfig.thinking_summaries = "auto";
	}
	if (options?.maxTokens !== undefined) generationConfig.max_output_tokens = options.maxTokens;
	if (tools.length > 0 && options?.toolChoice) generationConfig.tool_choice = options.toolChoice;
	return {
		model: model.id,
		store: false,
		stream: true,
		...(systemInstruction && { system_instruction: systemInstruction }),
		...(tools.length > 0 && {
			tools: tools.map(tool => ({
				type: "function" as const,
				name: tool.name,
				description: tool.description,
				parameters: toolWireSchema(tool),
			})),
		}),
		...(Object.keys(generationConfig).length > 0 && { generation_config: generationConfig }),
		input: convertMessages(model, context, media),
	};
}

const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function convertMessages(
	model: Model<"google-interactions">,
	context: Context,
	media?: { inlineVideos?: ReadonlyMap<string, InlineVideoPayload> },
): Step[] {
	// Interactions thoughts are model-bound steps, not visible model output. Drop
	// foreign thoughts before the shared transformer can turn them into plain text.
	const replay = context.messages.map(message => {
		if (
			message.role !== "assistant" ||
			(message.provider === model.provider && message.api === model.api && message.model === model.id)
		)
			return message;
		return {
			...message,
			content: message.content.filter(block => block.type !== "thinking" && block.type !== "redactedThinking"),
		};
	});
	const resolvedBaseUrl = model.baseUrl?.trim() || undefined;
	// Without an active video_read tool, the user or host has turned video access off.
	const videoAllowed = context.tools?.some(tool => tool.name === "video_read") === true;
	const inlineRoute = videoAllowed && modelSupportsInlineVideo(model, resolvedBaseUrl);
	const inlineVideos = inlineRoute ? media?.inlineVideos : undefined;
	const messages = transformMessages(
		replay,
		model,
		undefined,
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
	const steps: Step[] = [];
	const supportsImages = model.input.includes("image");
	for (const message of messages) {
		if (message.role === "user" || message.role === "developer") {
			const content: InteractionContent[] = [];
			if (message.role === "user") {
				for (const reference of message.videoReferences ?? []) {
					const payload = inlineVideos?.get(reference.videoId);
					if (payload) {
						// The official Interactions inline video shape uses data + mime_type.
						// https://ai.google.dev/gemini-api/docs/video-understanding (#inline-video)
						content.push({ type: "video", mime_type: payload.mimeType, data: payload.data });
					}
				}
			}
			content.push(
				...((typeof message.content === "string"
					? [{ type: "text" as const, text: message.content.toWellFormed() }]
					: message.content.map(block => convertContent(block, supportsImages))) as InteractionContent[]),
			);
			if (content.length > 0) steps.push({ type: "user_input", content });
		} else if (message.role === "assistant") {
			let signed = false;
			for (const block of message.content) {
				if (block.type === "thinking") {
					signed ||= Boolean(block.thinkingSignature);
					steps.push({
						type: "thought",
						...(block.thinkingSignature && { signature: block.thinkingSignature }),
						...(block.thinking.trim() && { summary: [{ type: "text", text: block.thinking.toWellFormed() }] }),
					});
				} else if (block.type === "text") {
					if (!block.text) continue;
					const previous = steps.at(-1);
					const text = { type: "text" as const, text: block.text.toWellFormed() };
					if (previous?.type === "model_output") previous.content = [...(previous.content ?? []), text];
					else steps.push({ type: "model_output", content: [text] });
				} else if (block.type === "toolCall") {
					if (!signed) {
						steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
						signed = true;
					}
					steps.push({ type: "function_call", id: block.id, name: block.name, arguments: block.arguments });
				}
			}
		} else if (message.role === "toolResult") {
			const converted = message.content.map(block => convertContent(block, supportsImages));
			const images = converted.filter(block => block.type === "image");
			const text = converted
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
			const metadata = message.providerMetadata;
			const reference = metadata?.type === "video_file" ? metadata.output?.reference : undefined;
			const payload = reference?.type === "video" ? inlineVideos?.get(reference.videoId) : undefined;
			if (payload) {
				const result: InteractionContent[] = [
					{ type: "video", mime_type: payload.mimeType, data: payload.data },
					...(text ? [{ type: "text" as const, text }] : []),
					...images,
				];
				steps.push({
					type: "function_result",
					call_id: message.toolCallId,
					name: message.toolName,
					result,
					...(message.isError && { is_error: true }),
				});
			} else {
				steps.push({
					type: "function_result",
					call_id: message.toolCallId,
					name: message.toolName,
					result: images.length > 0 ? [...(text ? [{ type: "text" as const, text }] : []), ...images] : text,
					...(message.isError && { is_error: true }),
				});
			}
		}
	}
	return steps;
}

function convertContent(content: TextContent | ImageContent, supportsImages: boolean): InteractionContent {
	if (content.type === "text") return { type: "text", text: content.text.toWellFormed() };
	return supportsImages
		? { type: "image", mime_type: content.mimeType, data: content.data }
		: { type: "text", text: NON_VISION_IMAGE_PLACEHOLDER };
}

class StepConverter {
	status: string | undefined;
	readonly #model: Model<"google-interactions">;
	readonly #output: AssistantMessage;
	readonly #emit: (event: AssistantMessageEvent) => void;
	readonly #blocks = new Map<number, number>();
	readonly #toolArguments = new Map<number, string>();

	constructor(
		model: Model<"google-interactions">,
		output: AssistantMessage,
		emit: (event: AssistantMessageEvent) => void,
	) {
		this.#model = model;
		this.#output = output;
		this.#emit = emit;
	}

	handle(event: GoogleInteractionsSseEvent): void {
		switch (event.event_type) {
			case "step.start":
				this.#start(event.index, event.step);
				break;
			case "step.delta":
				this.#delta(event.index, event.delta);
				break;
			case "step.stop":
				this.#stop(event.index);
				break;
			case "interaction.completed": {
				const { status, usage, id } = event.interaction;
				this.#output.responseId ||= id;
				if (usage) this.#setUsage(usage);
				this.status = status;
				break;
			}
			case "error":
				throw new Error(event.error?.message ?? "Google stream error");
		}
	}

	#start(index: number, step: Step): void {
		const content = this.#output.content;
		if (step.type === "thought") {
			content.push({ type: "thinking", thinking: "", ...(step.signature && { thinkingSignature: step.signature }) });
			this.#blocks.set(index, content.length - 1);
			this.#emit({ type: "thinking_start", contentIndex: content.length - 1, partial: this.#output });
		} else if (step.type === "model_output") {
			content.push({ type: "text", text: "" });
			this.#blocks.set(index, content.length - 1);
			this.#emit({ type: "text_start", contentIndex: content.length - 1, partial: this.#output });
		} else if (step.type === "function_call") {
			content.push({ type: "toolCall", id: step.id, name: step.name, arguments: {} });
			this.#blocks.set(index, content.length - 1);
			this.#toolArguments.set(index, "");
			this.#emit({ type: "toolcall_start", contentIndex: content.length - 1, partial: this.#output });
		}
	}

	#delta(index: number, delta: StepDelta): void {
		const contentIndex = this.#blocks.get(index);
		if (contentIndex === undefined) return;
		const block = this.#output.content[contentIndex];
		if (delta.type === "text" && block.type === "text") {
			block.text += delta.text;
			this.#emit({ type: "text_delta", contentIndex, delta: delta.text, partial: this.#output });
		} else if (delta.type === "thought_summary" && block.type === "thinking") {
			const text = delta.content?.type === "text" ? delta.content.text : "";
			if (!text) return;
			block.thinking += text;
			this.#emit({ type: "thinking_delta", contentIndex, delta: text, partial: this.#output });
		} else if (delta.type === "thought_signature" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + (delta.signature ?? "");
		} else if (delta.type === "arguments_delta" && block.type === "toolCall") {
			const args = this.#toolArguments.get(index);
			if (args === undefined || !delta.arguments) return;
			const text = args + delta.arguments;
			this.#toolArguments.set(index, text);
			block.arguments = parseStreamingJson(text);
			this.#emit({ type: "toolcall_delta", contentIndex, delta: delta.arguments, partial: this.#output });
		}
	}

	#stop(index: number): void {
		const contentIndex = this.#blocks.get(index);
		if (contentIndex === undefined) return;
		this.#blocks.delete(index);
		const block = this.#output.content[contentIndex];
		if (block.type === "text") {
			this.#emit({ type: "text_end", contentIndex, content: block.text, partial: this.#output });
		} else if (block.type === "thinking") {
			this.#emit({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.#output });
		} else if (block.type === "toolCall") {
			const text = this.#toolArguments.get(index) ?? "";
			this.#toolArguments.delete(index);
			try {
				const args: unknown = JSON.parse(text || "{}");
				if (args === null || typeof args !== "object" || Array.isArray(args))
					throw new Error("Invalid tool arguments");
				block.arguments = args as Record<string, unknown>;
			} catch {
				block.arguments = parseStreamingJson(text);
				block.incompleteArguments = true;
				block.incompleteArgumentsReason = "malformed";
			}
			captureUnicodeEscapeEvidence(block, text);
			this.#emit({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.#output });
		}
	}

	#setUsage(usage: InteractionUsage): void {
		const cached = usage.total_cached_tokens ?? 0;
		const thought = usage.total_thought_tokens ?? 0;
		this.#output.usage = {
			input: (usage.total_input_tokens ?? 0) - cached,
			output: (usage.total_output_tokens ?? 0) + thought,
			cacheRead: cached,
			cacheWrite: 0,
			reasoningTokens: thought,
			totalTokens: usage.total_tokens ?? 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(this.#model, this.#output.usage);
	}
}

function mapStatus(status: string): Extract<StopReason, "stop" | "toolUse" | "length" | "error"> {
	switch (status) {
		case "completed":
			return "stop";
		case "requires_action":
			return "toolUse";
		case "incomplete":
			return "length";
		default:
			return "error";
	}
}
