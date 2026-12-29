import { structuredCloneJSON } from "@gajae-code/utils";
import type OpenAI from "openai";
import type {
	ResponseCustomToolCall,
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputText,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
} from "openai/resources/responses/responses";
import {
	mintProviderSafetyStop,
	PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
	type ProviderSafetyStopAdapterInvocation,
} from "../adapter-internals/provider-safety-stop";
import {
	Effort,
	modelSupportsAudioInput,
	modelSupportsPersistentReasoning,
	modelSupportsReasoningControl,
	modelSupportsVideoRead,
	requireSupportedEffort,
} from "../model-thinking";
import { calculateCost } from "../models";
import {
	type Api,
	type AssistantMessage,
	type ImageContent,
	type Model,
	parseResolvedServiceTier,
	resolveServiceTier,
	type ServiceTier,
	type StopReason,
	type StreamOptions,
	shouldSendServiceTier,
	type TextContent,
	type TextSignatureV1,
	type ThinkingContent,
	type ToolCall,
	type ToolResultMessage,
	type VideoMetadataToolCallMetadata,
	type VideoReadFrameOptions,
	type VideoReadToolCallMetadata,
} from "../types";
import { neutralizeReservedControlTokens, normalizeResponsesToolCallId, sanitizeJsonStrings } from "../utils";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { SERVER_OVERLOADED_PROVIDER_CODE } from "../utils/fallback-transport";
import {
	captureUnicodeEscapeEvidence,
	isCompleteJson,
	parseStreamingJson,
	shouldRefreshStreamingPartialJson,
} from "../utils/json-parse";
import { audioInputPart } from "../utils/openai-responses-audio";
import {
	isVideoCall,
	readVideoFileOutput,
	videoCallItem,
	videoInputParts,
	videoResultItem,
} from "../utils/openai-responses-video";
import { areJsonValuesEqual } from "../utils/schema";
import { joinTextWithImagePlaceholder, NON_VISION_IMAGE_PLACEHOLDER, partitionVisionContent } from "./vision-guard";

const OPENAI_RESPONSES_PROGRESS_EVENT_TYPES = new Set([
	"response.created",
	"response.output_item.added",
	"response.reasoning_summary_part.added",
	"response.reasoning_summary_text.delta",
	"response.reasoning_summary_part.done",
	"response.reasoning_text.delta",
	"response.content_part.added",
	"response.output_text.delta",
	"response.refusal.delta",
	"response.function_call_arguments.delta",
	"response.function_call_arguments.done",
	"response.custom_tool_call_input.delta",
	"response.custom_tool_call_input.done",
	"response.output_item.done",
	"response.completed",
	"response.incomplete",
	"response.failed",
	"error",
]);

export function isOpenAIResponsesProgressEvent(event: unknown): boolean {
	if (!event || typeof event !== "object") return false;
	const type = (event as { type?: unknown }).type;
	return typeof type === "string" && OPENAI_RESPONSES_PROGRESS_EVENT_TYPES.has(type);
}

export function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

export function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

export function encodeResponsesToolCallId(callId: string, itemId: string | null | undefined): string {
	const stableItemId = itemId && itemId.length > 0 ? itemId : `fc_${Bun.hash(callId).toString(36)}`;
	return `${callId}|${stableItemId}`;
}

export function normalizeResponsesToolCallIdForTransform(
	id: string,
	model?: Model<Api>,
	source?: AssistantMessage,
): string {
	if (!id.includes("|")) return id;
	const isForeignToolCall =
		source != null && model != null && (source.provider !== model.provider || source.api !== model.api);
	if (isForeignToolCall) {
		const [callId, itemId] = id.split("|");
		const normalizeIdPart = (part: string): string => {
			const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
			const truncated = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
			return truncated.replace(/_+$/, "");
		};
		const normalizedCallId = normalizeIdPart(callId);
		let normalizedItemId = `fc_${Bun.hash(itemId).toString(36)}`;
		if (normalizedItemId.length > 64) normalizedItemId = normalizedItemId.slice(0, 64);
		return `${normalizedCallId}|${normalizedItemId}`;
	}
	const normalized = normalizeResponsesToolCallId(id);
	return `${normalized.callId}|${normalized.itemId}`;
}

export function collectKnownCallIds(messages: ResponseInput): Set<string> {
	const knownCallIds = new Set<string>();
	for (const item of messages) {
		const wire = item as { type?: string; call_id?: string };
		if (
			(wire.type === "function_call" || wire.type === "custom_tool_call" || isVideoCall(wire.type)) &&
			typeof wire.call_id === "string"
		) {
			knownCallIds.add(wire.call_id);
		}
	}
	return knownCallIds;
}

/** Scan replay items for call_ids that were originally custom tool calls. */
export function collectCustomCallIds(messages: ResponseInput): Set<string> {
	const customCallIds = new Set<string>();
	for (const item of messages) {
		if (
			(item as { type?: string }).type === "custom_tool_call" &&
			typeof (item as { call_id?: string }).call_id === "string"
		) {
			customCallIds.add((item as { call_id: string }).call_id);
		}
	}
	return customCallIds;
}

const ORPHAN_TOOL_OUTPUT_LIMIT = 16_000;

/** Escape untrusted text placed between untrusted-content tags. */
function escapeXmlText(input: string): string {
	if (!/[&<>]/.test(input)) return input;
	let output = "";
	for (const char of input) {
		if (char === "&") output += "&amp;";
		else if (char === "<") output += "&lt;";
		else if (char === ">") output += "&gt;";
		else output += char;
	}
	return output;
}

/** Escape an untrusted tool name or id used in a double-quoted attribute. */
function escapeXmlAttribute(input: string): string {
	if (!/[&<>"']/.test(input)) return input;
	let output = "";
	for (const char of input) {
		if (char === "&") output += "&amp;";
		else if (char === "<") output += "&lt;";
		else if (char === ">") output += "&gt;";
		else if (char === '"') output += "&quot;";
		else if (char === "'") output += "&apos;";
		else output += char;
	}
	return output;
}

/**
 * Frame orphan tool text for the model. The length cap runs before escaping
 * and before the untrusted-content fence, so a tail cut cannot drop either fence.
 */
export function formatOrphanToolResultNote(toolName: string, callId: string, text: string): string {
	let body = text;
	if (body.length > ORPHAN_TOOL_OUTPUT_LIMIT) {
		body = `${body.slice(0, ORPHAN_TOOL_OUTPUT_LIMIT)}\n...[truncated]`;
	}
	body = neutralizeReservedControlTokens(body);
	const toolAttr = escapeXmlAttribute(toolName);
	const idAttr = escapeXmlAttribute(callId);
	const escaped = escapeXmlText(body);
	return `<untrusted-content tool="${toolAttr}" call_id="${idAttr}">\n${escaped}\n</untrusted-content>`;
}

/**
 * Convert orphan `function_call_output` / `custom_tool_call_output` items —
 * those whose `call_id` has no matching preceding `function_call` /
 * `custom_tool_call` in the same input — into user text notes.
 *
 * The Responses API rejects unpaired outputs with
 * `400 No tool call found for function call output with call_id …`. Orphans
 * sneak in through two paths today:
 *
 * - A previous turn's `providerPayload` snapshot replaces the input array via
 *   the `dt: false` splice (see {@link convertConversationMessages}), wiping
 *   the matching `function_call` while leaving the matching
 *   `function_call_output` queued in a later `toolResult`.
 * - A locally-rejected tool call (argument-validation failure, hook reject,
 *   aborted turn before the call streamed) produces a tool result without a
 *   `function_call` ever landing in any persisted provider payload.
 *
 * Dropping the result loses information the model needs to recover; sending
 * it as-is 400s the request. Folding it into a user `message` preserves the
 * payload (call_id + output capped at 16_000 characters) while staying within
 * the Responses input grammar. The note is escaped and wrapped after that cap
 * so tool text is not assistant history. Matches {@link transformRequestBody}
 * in the OpenAI code backend provider — issue #1351 / regression of #472.
 */
export function repairOrphanResponsesToolOutputs(input: ResponseInput): ResponseInput {
	const knownCallIds = new Set<string>();
	for (const item of input) {
		const t = (item as { type?: string }).type;
		const callId = (item as { call_id?: unknown }).call_id;
		if (typeof callId !== "string") continue;
		if (t === "function_call" || t === "custom_tool_call") knownCallIds.add(callId);
	}
	let hasOrphan = false;
	for (const item of input) {
		const t = (item as { type?: string }).type;
		if (t !== "function_call_output" && t !== "custom_tool_call_output") continue;
		const callId = (item as { call_id?: unknown }).call_id;
		if (typeof callId === "string" && !knownCallIds.has(callId)) {
			hasOrphan = true;
			break;
		}
	}
	if (!hasOrphan) return input;
	return input.map(item => {
		const t = (item as { type?: string }).type;
		if (t !== "function_call_output" && t !== "custom_tool_call_output") return item;
		const record = item as { call_id?: unknown; output?: unknown; name?: unknown };
		const callId = record.call_id;
		if (typeof callId !== "string" || knownCallIds.has(callId)) return item;
		const toolName = typeof record.name === "string" && record.name.length > 0 ? record.name : "tool";
		const rawOutput = record.output;
		let text: string;
		if (typeof rawOutput === "string") text = rawOutput;
		else if (rawOutput == null) text = "";
		else {
			try {
				text = JSON.stringify(rawOutput);
			} catch {
				text = String(rawOutput);
			}
		}
		return {
			type: "message",
			role: "user",
			content: formatOrphanToolResultNote(toolName, callId, text),
		} as ResponseInput[number];
	});
}

export function convertResponsesInputContent(
	content: string | Array<TextContent | ImageContent>,
	supportsImages: boolean,
): ResponseInputContent[] | undefined {
	if (typeof content === "string") {
		if (content.trim().length === 0) return undefined;
		return [{ type: "input_text", text: content.toWellFormed() } satisfies ResponseInputText];
	}

	const { textBlocks, imageBlocks, omittedImages } = partitionVisionContent(content, supportsImages);
	const normalizedContent: ResponseInputContent[] = [];
	for (const item of textBlocks) {
		const text = item.text.toWellFormed();
		if (text.trim().length === 0) continue;
		normalizedContent.push({
			type: "input_text",
			text,
		} satisfies ResponseInputText);
	}
	for (const item of imageBlocks) {
		normalizedContent.push({
			type: "input_image",
			detail: "auto",
			image_url: `data:${item.mimeType};base64,${item.data}`,
		} satisfies ResponseInputImage);
	}
	if (omittedImages) {
		normalizedContent.push({
			type: "input_text",
			text: NON_VISION_IMAGE_PLACEHOLDER,
		} satisfies ResponseInputText);
	}
	return normalizedContent.length > 0 ? normalizedContent : undefined;
}

export function convertResponsesAssistantMessage<TApi extends Api>(
	assistantMsg: AssistantMessage,
	model: Model<TApi>,
	msgIndex: number,
	knownCallIds: Set<string>,
	includeThinkingSignatures = true,
	customCallIds?: Set<string>,
): ResponseInput {
	const outputItems: ResponseInput = [];
	const isDifferentModel =
		assistantMsg.model !== model.id && assistantMsg.provider === model.provider && assistantMsg.api === model.api;

	for (const block of assistantMsg.content) {
		if (block.type === "thinking" && assistantMsg.stopReason !== "error") {
			if (!includeThinkingSignatures) {
				continue;
			}
			if (block.thinkingSignature) {
				outputItems.push(JSON.parse(block.thinkingSignature) as ResponseReasoningItem);
			}
			continue;
		}

		if (block.type === "text") {
			const parsedSignature = parseTextSignature(block.textSignature);
			let msgId = parsedSignature?.id;
			if (!msgId) {
				msgId = `msg_${msgIndex}`;
			} else if (msgId.length > 64) {
				msgId = `msg_${Bun.hash(msgId).toString(36)}`;
			}
			outputItems.push({
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: block.text.toWellFormed(), annotations: [] }],
				status: "completed",
				id: msgId,
				phase: parsedSignature?.phase,
			} satisfies ResponseOutputMessage);
			continue;
		}

		if (block.type !== "toolCall") {
			continue;
		}

		const normalized = normalizeResponsesToolCallId(block.id, block.customWireName ? "ctc" : "fc");
		let itemId: string | undefined = normalized.itemId;
		if (isDifferentModel && (itemId?.startsWith("fc_") || itemId?.startsWith("fcr_") || itemId?.startsWith("ctc_"))) {
			itemId = undefined;
		}
		knownCallIds.add(normalized.callId);
		if (block.providerMetadata) {
			outputItems.push(videoCallItem(block.providerMetadata, normalized.callId) as unknown as ResponseInput[number]);
			continue;
		}
		if (block.customWireName) {
			const rawInput = typeof block.arguments?.input === "string" ? block.arguments.input.toWellFormed() : "";
			customCallIds?.add(normalized.callId);
			outputItems.push({
				type: "custom_tool_call",
				id: itemId,
				call_id: normalized.callId,
				name: block.customWireName,
				input: rawInput,
			} as ResponseInput[number]);
			continue;
		}
		outputItems.push({
			type: "function_call",
			id: itemId,
			call_id: normalized.callId,
			name: block.name,
			arguments: JSON.stringify(sanitizeJsonStrings(block.arguments ?? {})),
		});
	}

	return outputItems;
}

/** Inspect the serialized request: stale calls and over-budget frames may already be gone.
 * Ordinary images precede references; only selected frames follow a reference in the same batch. */
export function hasReadVideoFileFrames(input: readonly unknown[]): boolean {
	return input.some(item => {
		const { content } = item as { content?: unknown };
		if (!Array.isArray(content)) return false;
		let referenced = false;
		for (const part of content) {
			if (part?.type === "input_video_reference") referenced = true;
			if (referenced && part?.type === "input_image") return true;
		}
		return false;
	});
}

export function appendResponsesToolResultMessages<TApi extends Api>(
	messages: ResponseInput,
	toolResults: readonly ToolResultMessage[],
	model: Model<TApi>,
	strictResponsesPairing: boolean,
	knownCallIds: ReadonlySet<string>,
	customCallIds?: ReadonlySet<string>,
	options?: { videoFileEnabled?: boolean },
): void {
	const supportsImages = model.input.includes("image");
	const imageParts: ResponseInputContent[] = [];
	const audioParts: ResponseInputContent[] = [];
	const videoParts: ResponseInputContent[] = [];
	const supportsAudio = modelSupportsAudioInput(model);
	const supportsNativeVideo = options?.videoFileEnabled === true && modelSupportsVideoRead(model);

	for (const toolResult of toolResults) {
		appendResponsesToolResultOutput(
			messages,
			imageParts,
			toolResult,
			supportsImages,
			strictResponsesPairing,
			knownCallIds,
			customCallIds,
		);
		if (supportsAudio && !toolResult.isError && toolResult.providerMetadata?.type === "audio_read") {
			const { callId } = normalizeResponsesToolCallId(toolResult.toolCallId);
			if (strictResponsesPairing && !knownCallIds.has(callId)) continue;
			audioParts.push(
				{ type: "input_text", text: `Audio from call_id=${callId}` },
				audioInputPart(toolResult.providerMetadata.output),
			);
		}
		if (supportsNativeVideo) {
			const videoFile = readVideoFileOutput(toolResult);
			if (videoFile && videoFile.reference.codexPreview === undefined) {
				const { callId } = normalizeResponsesToolCallId(toolResult.toolCallId);
				if (strictResponsesPairing && !knownCallIds.has(callId)) continue;
				videoParts.push(
					{ type: "input_text", text: `Video from call_id=${callId}` } satisfies ResponseInputText,
					...(videoInputParts([videoFile.reference]) as unknown as ResponseInputContent[]),
				);
				if (!supportsImages && videoFile.frames?.length) {
					videoParts.push({ type: "input_text", text: NON_VISION_IMAGE_PLACEHOLDER });
					continue;
				}
				for (const frame of videoFile.frames ?? []) {
					videoParts.push(
						{
							type: "input_text",
							text: `Video frame from call_id=${callId} at ${frame.timestamp_seconds.toFixed(3)}s`,
						} satisfies ResponseInputText,
						{
							type: "input_image",
							detail: "auto",
							image_url: frame.image_url,
						} satisfies ResponseInputImage,
					);
				}
			}
		}
	}
	imageParts.push(...audioParts, ...videoParts);

	if (imageParts.length === 0) {
		return;
	}

	messages.push({ role: "user", content: imageParts });
}

/**
 * Append the Responses items for one tool result of a batch (#4807).
 *
 * Emits the paired `function_call_output` / `custom_tool_call_output` in
 * `messages` — keeping every output of the batch contiguous — and collects
 * supported image blocks into `imageParts` instead of emitting a standalone
 * user message per result. A per-result image user message interleaves with
 * sibling outputs of the same assistant tool-call turn; once an OpenAI
 * Responses → Anthropic Messages proxy groups consecutive outputs into the
 * single user message carrying `tool_result` blocks, the interleaved image
 * user message splits that group and leaves a `tool_use` without its
 * immediately-following `tool_result`, which Anthropic rejects with a 400 on
 * every replay of the poisoned tail.
 */
function appendResponsesToolResultOutput(
	messages: ResponseInput,
	imageParts: ResponseInputContent[],
	toolResult: ToolResultMessage,
	supportsImages: boolean,
	strictResponsesPairing: boolean,
	knownCallIds: ReadonlySet<string>,
	customCallIds?: ReadonlySet<string>,
): void {
	const textResult = toolResult.content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
	const hasImages = toolResult.content.some((block): block is ImageContent => block.type === "image");
	const omittedImages = hasImages && !supportsImages;
	const normalized = normalizeResponsesToolCallId(toolResult.toolCallId);
	if (
		toolResult.providerMetadata &&
		(toolResult.providerMetadata.type === "video_metadata" || toolResult.providerMetadata.type === "video_read")
	) {
		messages.push(
			videoResultItem(toolResult.providerMetadata, normalized.callId) as unknown as ResponseInput[number],
		);
		return;
	}
	if (strictResponsesPairing && !knownCallIds.has(normalized.callId)) {
		return;
	}

	const output = (
		omittedImages
			? joinTextWithImagePlaceholder(textResult, true)
			: textResult.length > 0
				? textResult
				: "(see attached image)"
	).toWellFormed();
	if (customCallIds?.has(normalized.callId)) {
		messages.push({
			type: "custom_tool_call_output",
			call_id: normalized.callId,
			output,
		} as ResponseInput[number]);
	} else {
		messages.push({
			type: "function_call_output",
			call_id: normalized.callId,
			output,
		});
	}

	if (!hasImages || !supportsImages) {
		return;
	}

	if (imageParts.length === 0) {
		imageParts.push({ type: "input_text", text: "Attached image(s) from tool result:" } satisfies ResponseInputText);
	}
	// Label each result's image group with its call id so parallel results keep
	// image-to-call attribution inside the single collected user message (#4807).
	imageParts.push({
		type: "input_text",
		text: `call_id=${normalized.callId}`,
	} satisfies ResponseInputText);
	for (const block of toolResult.content) {
		if (block.type === "image") {
			imageParts.push({
				type: "input_image",
				detail: "auto",
				image_url: `data:${block.mimeType};base64,${block.data}`,
			} satisfies ResponseInputImage);
		}
	}
}

/**
 * Get the service tier cost multiplier for Responses API.
 * Responses API applies the same multipliers as Codex for consistency.
 */
function getResponsesServiceTierCostMultiplier(serviceTier: ServiceTier | undefined): number {
	switch (serviceTier) {
		case "flex":
			return 0.5;
		case "priority":
			return 2;
		case "ultrafast":
			return 6;
		default:
			return 1;
	}
}

export interface ProcessResponsesStreamOptions {
	/** False when the actual request did not offer the native client tool. */
	videoReadOffered?: boolean;
	/** References in the submitted payload, required to infer omitted read execution. */
	videoIds?: ReadonlySet<string>;
	onFirstToken?: () => void;
	onOutputItemDone?: (item: ResponseOutputItem | ResponsesVideoCallItem) => void;
	serviceTier?: ServiceTier;
	/** Adapter provenance for minting a terminal provider safety stop from a structured refusal part. */
	providerSafetyStop?: {
		callerTransport?: unknown;
		adapterInvocation?: ProviderSafetyStopAdapterInvocation;
	};
}

/**
 * Extract the refusal text from structured Responses message content parts.
 * Returns `undefined` when no refusal part is present, and `""` when a refusal
 * part is present but carries no text.
 */
export function findResponsesRefusalText(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		let found = false;
		const texts: string[] = [];
		for (const entry of value) {
			const text = findResponsesRefusalText(entry);
			if (text === undefined) continue;
			found = true;
			if (text.length > 0) texts.push(text);
		}
		return found ? texts.join("\n") : undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as { type?: unknown; content?: unknown; output?: unknown; refusal?: unknown };
	if (record.type === "refusal") return typeof record.refusal === "string" ? record.refusal : "";
	if (record.type === "message" && Array.isArray(record.content)) {
		return findResponsesRefusalText(record.content);
	}
	if (Array.isArray(record.output)) return findResponsesRefusalText(record.output);
	return undefined;
}

/** Stable refusal label matching the session and compaction safety-stop classifiers. */
export function formatResponsesRefusalMessage(refusalText: string | undefined): string {
	const text = refusalText?.replace(/\s+/g, " ").trim();
	return text ? `Refusal: ${text}` : "Refusal";
}

// Native Responses video tool-call items postdate the installed OpenAI SDK union.
interface ResponseVideoMetadataCall {
	type: "video_metadata_call";
	id: string;
	call_id: string;
	execution?: "client" | "server";
	video_id?: string;
	file_id?: string;
}

interface ResponseVideoReadCall {
	type: "video_read_call";
	status?: string;
	id: string;
	call_id: string;
	execution?: "client" | "server";
	video_id?: string;
	file_id?: string;
	start_seconds?: number;
	end_seconds?: number;
	modalities?: readonly ("frames" | "audio")[];
	frames?: VideoReadFrameOptions | null;
	compression?: number | null;
}

type ResponsesVideoCallItem = ResponseVideoMetadataCall | ResponseVideoReadCall;

function isClientVideoCall(item: ResponsesVideoCallItem, videoIds?: ReadonlySet<string>): boolean {
	if (item.file_id != null || !item.call_id || !item.id) return false;
	// OpenAI permits omitted execution only for a read, never a metadata call.
	return (
		item.execution === "client" ||
		(item.type === "video_read_call" &&
			item.execution == null &&
			!!item.video_id &&
			videoIds?.has(item.video_id) === true)
	);
}

function videoMetadataToolArgs(item: ResponseVideoMetadataCall): Record<string, unknown> {
	return {
		action: "metadata",
		...(item.video_id ? { video_id: item.video_id } : {}),
	};
}

function videoReadToolArgs(item: ResponseVideoReadCall): Record<string, unknown> {
	return {
		action: "read",
		...(item.video_id ? { video_id: item.video_id } : {}),
		...(item.start_seconds !== undefined ? { start_seconds: item.start_seconds } : {}),
		...(item.end_seconds !== undefined ? { end_seconds: item.end_seconds } : {}),
		...(item.modalities !== undefined ? { modalities: [...item.modalities] } : {}),
		...(item.frames !== undefined ? { frames: structuredCloneJSON(item.frames) } : {}),
		...(item.compression !== undefined ? { compression: item.compression } : {}),
	};
}

function videoMetadataCallMetadata(item: ResponseVideoMetadataCall): VideoMetadataToolCallMetadata {
	return {
		type: "video_metadata",
		providerItemId: item.id,
		execution: "client",
		videoId: item.video_id ?? "",
	};
}

function videoReadCallMetadata(item: ResponseVideoReadCall): VideoReadToolCallMetadata {
	return {
		type: "video_read",
		providerItemId: item.id,
		execution: "client",
		videoId: item.video_id ?? "",
		startSeconds: item.start_seconds ?? 0,
		endSeconds: item.end_seconds ?? 0,
		modalities: item.modalities ? [...item.modalities] : [],
		...(item.frames !== undefined
			? { frames: structuredCloneJSON(item.frames) as VideoReadFrameOptions | null }
			: {}),
		...(item.compression !== undefined ? { compression: item.compression } : {}),
	};
}

function videoCallToolCall(item: ResponsesVideoCallItem): ToolCall {
	return {
		type: "toolCall",
		id: encodeResponsesToolCallId(item.call_id, item.id),
		name: "video_read",
		arguments: item.type === "video_metadata_call" ? videoMetadataToolArgs(item) : videoReadToolArgs(item),
		providerMetadata:
			item.type === "video_metadata_call" ? videoMetadataCallMetadata(item) : videoReadCallMetadata(item),
	};
}

function videoCallStreamingBlock(item: ResponsesVideoCallItem): ToolCall & { partialJson: string } {
	return { ...videoCallToolCall(item), partialJson: "" };
}

export async function processResponsesStream<TApi extends Api>(
	openaiStream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<TApi>,
	options?: ProcessResponsesStreamOptions,
): Promise<boolean> {
	type StreamItem =
		| ResponseReasoningItem
		| ResponseOutputMessage
		| ResponseFunctionToolCall
		| ResponseCustomToolCall
		| ResponseVideoMetadataCall
		| ResponseVideoReadCall;
	type StreamBlock = ThinkingContent | TextContent | (ToolCall & { partialJson: string });
	interface ItemEntry {
		item: StreamItem;
		block: StreamBlock;
		blockContentIndex: number;
		summaryBuffer: string;
		rawBuffer: string;
		summaryStarted: boolean;
		/**
		 * Raw `arguments` carried by the item's `response.output_item.added` snapshot.
		 * Kept out of the streaming buffer (a relay may put a `{}` placeholder here)
		 * but retained as the lowest-precedence source for relays that supply the
		 * real payload only in that snapshot.
		 */
		addedArguments: string;
		/**
		 * Set when this entry's tool identity is ambiguous (a duplicate `call_id`,
		 * an `id`/`call_id` namespace collision, or any other shape where a delta
		 * cannot be unambiguously attributed). The entry is finalized as
		 * `incompleteArguments` so the agent loop rejects it instead of executing
		 * possibly-misattributed arguments.
		 */
		ambiguousIdentity: boolean;
		/**
		 * Whether this entry has already been finalized by a terminal
		 * `response.output_item.done`. A duplicate terminal event for the same item
		 * must not emit a second `toolcall_end`/`text_end`/`thinking_end`.
		 */
		finalized: boolean;
		lastParsedArgsLength: number;
	}
	// Per-item argument buffer keyed on stable item identity. Multiple tool-call
	// items can stream interleaved argument deltas in one response, so a single
	// most-recent slot would mis-attribute deltas to the wrong item.
	const supportsVideoRead = options?.videoReadOffered !== false && modelSupportsVideoRead(model);
	const pendingVideo = new Set<ToolCall>();
	const items = new Map<string, ItemEntry>();
	const finalizedVideoCalls = new Set<string>();
	let lastKey: string | null = null;
	const idKey = (id: string) => `id:${id}`;
	const callKey = (id: string) => `call:${id}`;
	const idxKey = (n: number) => `idx:${n}`;
	const hasIndex = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);
	const resolveEntry = (
		itemId: string | undefined,
		outputIndex: number | undefined,
		// Fallback to the most-recently-added entry (`lastKey`) when the event
		// cannot be resolved by identity:
		//  - "never": tool ghost events with an explicit but unmatched key are ignored.
		//  - "no-key": only when BOTH item_id and a finite output_index are absent —
		//    the legacy single continuation-style tool delta/done shape.
		//  - "always": continuation-style non-tool events (reasoning/text), which may
		//    legitimately omit identity and target the open block.
		fallback: "never" | "no-key" | "always",
	): ItemEntry | undefined => {
		if (itemId) {
			const byId = items.get(idKey(itemId));
			const byCallId = items.get(callKey(itemId));
			// Ambiguous identity: `item_id` matches one entry as its canonical id and
			// a *different* entry as its `call_id` (an id/call_id namespace collision).
			// Picking either silently mis-attributes the payload, so mark both
			// ambiguous and drop the delta instead of resolving.
			if (byId && byCallId && byId !== byCallId) {
				byId.ambiguousIdentity = true;
				byCallId.ambiguousIdentity = true;
				return undefined;
			}
			if (byId) return byId;
			if (byCallId) return byCallId;
		}
		if (hasIndex(outputIndex)) {
			const byIdx = items.get(idxKey(outputIndex));
			if (byIdx) return byIdx;
		}
		const hasExplicitKey = !!itemId || hasIndex(outputIndex);
		const allowLastKey = fallback === "always" || (fallback === "no-key" && !hasExplicitKey);
		if (allowLastKey && lastKey) return items.get(lastKey);
		return undefined;
	};
	const registerEntry = (item: StreamItem, block: StreamBlock, outputIndex: number | undefined): ItemEntry => {
		output.content.push(block);
		const entry: ItemEntry = {
			item,
			block,
			blockContentIndex: output.content.length - 1,
			summaryBuffer: "",
			rawBuffer: "",
			summaryStarted: false,
			addedArguments: item.type === "function_call" ? (item.arguments ?? "") : "",
			ambiguousIdentity: false,
			finalized: false,
			lastParsedArgsLength: 0,
		};
		// Primary key prefers the stable item id; if the wire omits it, fall back to
		// the positional index. A synthetic key keeps the entry addressable as lastKey
		// for continuation-style non-tool events even when neither is present.
		const key = item.id ? idKey(item.id) : hasIndex(outputIndex) ? idxKey(outputIndex) : `seq:${items.size}`;
		items.set(key, entry);
		// Index alias: only claim it when no other entry already holds it. Two items
		// sharing one `output_index` (a relay defect) must not have the second steal
		// the alias and drop the first's index-routed deltas; each stays addressable
		// by its own stable id/call_id, and the index keeps resolving to the first
		// occupant rather than silently reassigning.
		if (hasIndex(outputIndex)) {
			const idxK = idxKey(outputIndex);
			if (!items.has(idxK)) items.set(idxK, entry);
		}
		if (
			(item.type === "function_call" ||
				item.type === "custom_tool_call" ||
				item.type === "video_metadata_call" ||
				item.type === "video_read_call") &&
			item.call_id
		) {
			const callK = callKey(item.call_id);
			const existing = items.get(callK);
			// Duplicate `call_id` in one response: two distinct items claim the same
			// alias. Fail closed for both — neither's arguments can be trusted to
			// belong to the right call once their deltas and terminals are aliased.
			if (existing && existing !== entry) {
				existing.ambiguousIdentity = true;
				entry.ambiguousIdentity = true;
			} else if (!existing) {
				items.set(callK, entry);
			}
		}
		// Detect an id/call_id collision at registration too: a new item whose id
		// equals another item's call_id (or vice versa) makes id-based resolution
		// ambiguous for any delta keyed on that shared string.
		if (item.id) {
			const callAliasOfOther = items.get(callKey(item.id));
			if (callAliasOfOther && callAliasOfOther !== entry) {
				callAliasOfOther.ambiguousIdentity = true;
				entry.ambiguousIdentity = true;
			}
		}
		lastKey = key;
		return entry;
	};
	const dropEntry = (itemId: string | undefined, outputIndex: number | undefined, callId?: string): void => {
		const entry =
			(itemId ? (items.get(idKey(itemId)) ?? items.get(callKey(itemId))) : undefined) ??
			(callId ? items.get(callKey(callId)) : undefined) ??
			(hasIndex(outputIndex) ? items.get(idxKey(outputIndex)) : undefined);
		if (!entry) return;
		entry.finalized = true;
		for (const [key, candidate] of items) {
			if (candidate !== entry) continue;
			items.delete(key);
			if (lastKey === key) lastKey = null;
		}
	};
	let sawFirstToken = false;
	let refusalText: string | undefined;
	const observeRefusal = (value: unknown): void => {
		const found = findResponsesRefusalText(value);
		if (found === undefined) return;
		if (found.length > 0 || refusalText === undefined) refusalText = found;
	};

	const finalizeOpenToolCallItems = (): void => {
		for (const entry of items.values()) {
			if (entry.item.type !== "function_call" || entry.block.type !== "toolCall") continue;
			const partial = entry.block.partialJson;
			if (partial.length > 0 && entry.lastParsedArgsLength < partial.length) {
				const parsed = parseStreamingJson(partial);
				if (isJsonRecord(parsed)) {
					entry.block.arguments = parsed;
				}
				captureUnicodeEscapeEvidence(entry.block, partial);
				entry.lastParsedArgsLength = partial.length;
			}
		}
	};

	let sawTerminalEvent = false;
	try {
		for await (const event of openaiStream) {
			if (event.type === "response.created") {
				output.responseId = event.response.id;
			} else if (event.type === "response.output_item.added") {
				if (!sawFirstToken) {
					sawFirstToken = true;
					options?.onFirstToken?.();
				}
				const item = event.item as ResponseOutputItem | ResponsesVideoCallItem;
				const outputIndex = event.output_index;
				if ((item.type === "function_call" || item.type === "custom_tool_call") && item.name === "video_read")
					continue;
				observeRefusal(item);
				if (item.type === "reasoning") {
					const block: ThinkingContent = { type: "thinking", thinking: "", itemId: item.id };
					const entry = registerEntry(item, block, outputIndex);
					stream.push({ type: "thinking_start", contentIndex: entry.blockContentIndex, partial: output });
				} else if (item.type === "message") {
					const block: TextContent = { type: "text", text: "" };
					const entry = registerEntry(item, block, outputIndex);
					stream.push({ type: "text_start", contentIndex: entry.blockContentIndex, partial: output });
				} else if (item.type === "function_call") {
					const block: ToolCall & { partialJson: string } = {
						type: "toolCall",
						id: encodeResponsesToolCallId(item.call_id, item.id),
						name: item.name,
						arguments: {},
						partialJson: "",
					};
					const entry = registerEntry(item, block, outputIndex);
					stream.push({ type: "toolcall_start", contentIndex: entry.blockContentIndex, partial: output });
				} else if (item.type === "video_metadata_call" || item.type === "video_read_call") {
					if (supportsVideoRead && isClientVideoCall(item, options?.videoIds)) {
						const block = videoCallStreamingBlock(item);
						pendingVideo.add(block);
						const entry = registerEntry(item, block, outputIndex);
						stream.push({ type: "toolcall_start", contentIndex: entry.blockContentIndex, partial: output });
					}
				} else if (item.type === "custom_tool_call") {
					const block: ToolCall & { partialJson: string } = {
						type: "toolCall",
						id: encodeResponsesToolCallId(item.call_id, item.id),
						// Preserve the raw wire name (e.g. `apply_patch`). The agent-loop
						// dispatcher matches it against both `Tool.name` and
						// `Tool.customWireName`, so this stays wire-accurate through
						// history replay while still routing to the right handler.
						name: item.name,
						arguments: { input: item.input ?? "" },
						customWireName: item.name,
						// Custom tools stream a raw string, but we reuse `partialJson` as the
						// accumulation buffer so later code that inspects the field still works.
						partialJson: item.input ?? "",
					};
					const entry = registerEntry(item, block, outputIndex);
					stream.push({ type: "toolcall_start", contentIndex: entry.blockContentIndex, partial: output });
				}
			} else if (event.type === "response.reasoning_summary_part.added") {
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
					entry.item.summary = entry.item.summary || [];
					entry.item.summary.push(event.part);
					if (!entry.summaryStarted) {
						entry.summaryStarted = true;
						stream.push({
							type: "reasoning_summary_start",
							contentIndex: entry.blockContentIndex,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.reasoning_summary_text.delta") {
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
					entry.item.summary = entry.item.summary || [];
					const lastPart = entry.item.summary[entry.item.summary.length - 1];
					if (lastPart) {
						entry.block.thinking += event.delta;
						entry.summaryBuffer += event.delta;
						lastPart.text += event.delta;
						stream.push({
							type: "reasoning_summary_delta",
							contentIndex: entry.blockContentIndex,
							delta: event.delta,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.reasoning_summary_part.done") {
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
					entry.item.summary = entry.item.summary || [];
					const lastPart = entry.item.summary[entry.item.summary.length - 1];
					if (lastPart) {
						entry.block.thinking += "\n\n";
						entry.summaryBuffer += "\n\n";
						lastPart.text += "\n\n";
						stream.push({
							type: "reasoning_summary_delta",
							contentIndex: entry.blockContentIndex,
							delta: "\n\n",
							partial: output,
						});
					}
				}
			} else if (event.type === "response.reasoning_text.delta") {
				// Raw reasoning text delta from local providers that stream thinking
				// directly rather than via the OpenAI summary tracking protocol.
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "reasoning" && entry.block.type === "thinking") {
					entry.block.thinking += event.delta;
					entry.rawBuffer += event.delta;
					stream.push({
						type: "thinking_delta",
						contentIndex: entry.blockContentIndex,
						delta: event.delta,
						partial: output,
					});
				}
			} else if (event.type === "response.content_part.added") {
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (event.part.type === "refusal") observeRefusal(event.part);
				if (entry?.item.type === "message") {
					entry.item.content = entry.item.content || [];
					if (event.part.type === "output_text" || event.part.type === "refusal") {
						entry.item.content.push(event.part);
					}
				}
			} else if (event.type === "response.output_text.delta") {
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "message" && entry.block.type === "text") {
					const lastPart = entry.item.content?.[entry.item.content.length - 1];
					if (lastPart?.type === "output_text") {
						entry.block.text += event.delta;
						lastPart.text += event.delta;
						stream.push({
							type: "text_delta",
							contentIndex: entry.blockContentIndex,
							delta: event.delta,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.refusal.delta") {
				if (refusalText === undefined) refusalText = "";
				const entry = resolveEntry(event.item_id, event.output_index, "always");
				if (entry?.item.type === "message" && entry.block.type === "text") {
					const lastPart = entry.item.content?.[entry.item.content.length - 1];
					if (lastPart?.type === "refusal") {
						entry.block.text += event.delta;
						lastPart.refusal += event.delta;
						stream.push({
							type: "text_delta",
							contentIndex: entry.blockContentIndex,
							delta: event.delta,
							partial: output,
						});
					}
				}
			} else if (event.type === "response.function_call_arguments.delta") {
				const entry = resolveEntry(event.item_id, event.output_index, "no-key");
				if (entry?.item.type === "function_call" && entry.block.type === "toolCall") {
					entry.block.partialJson += event.delta;
					if (
						shouldRefreshStreamingPartialJson(
							entry.block.partialJson.length,
							entry.lastParsedArgsLength,
							event.delta.length,
						)
					) {
						entry.block.arguments = parseStreamingJson(entry.block.partialJson);
						entry.lastParsedArgsLength = entry.block.partialJson.length;
					}
					stream.push({
						type: "toolcall_delta",
						contentIndex: entry.blockContentIndex,
						delta: event.delta,
						partial: output,
					});
				}
			} else if (event.type === "response.function_call_arguments.done") {
				const entry = resolveEntry(event.item_id, event.output_index, "no-key");
				if (entry?.item.type === "function_call" && entry.block.type === "toolCall") {
					entry.block.partialJson = event.arguments;
					entry.block.arguments = parseStreamingJson(entry.block.partialJson);
					entry.lastParsedArgsLength = entry.block.partialJson.length;
				}
			} else if (event.type === "response.custom_tool_call_input.delta") {
				const entry = resolveEntry(event.item_id, event.output_index, "no-key");
				if (entry?.item.type === "custom_tool_call" && entry.block.type === "toolCall") {
					entry.block.partialJson += event.delta;
					entry.block.arguments = { input: entry.block.partialJson };
					stream.push({
						type: "toolcall_delta",
						contentIndex: entry.blockContentIndex,
						delta: event.delta,
						partial: output,
					});
				}
			} else if (event.type === "response.custom_tool_call_input.done") {
				const entry = resolveEntry(event.item_id, event.output_index, "no-key");
				if (entry?.item.type === "custom_tool_call" && entry.block.type === "toolCall") {
					entry.block.partialJson = event.input;
					entry.block.arguments = { input: event.input };
				}
			} else if (event.type === "response.output_item.done") {
				const item = structuredCloneJSON(event.item) as ResponseOutputItem | ResponsesVideoCallItem;
				if ((item.type === "function_call" || item.type === "custom_tool_call") && item.name === "video_read")
					continue;
				observeRefusal(item);
				if (!isVideoCall(item.type)) options?.onOutputItemDone?.(item);
				// A tool item may be registered under its call id alone (relays that omit
				// item ids in `added`) and then introduce an item id in the terminal event,
				// so both identities are tried before the positional fallback.
				const isToolItem = item.type === "function_call" || item.type === "custom_tool_call";
				const isCallItem =
					item.type === "function_call" ||
					item.type === "custom_tool_call" ||
					item.type === "video_metadata_call" ||
					item.type === "video_read_call";
				const entry =
					resolveEntry(item.id, event.output_index, "never") ??
					(isCallItem && item.call_id ? resolveEntry(item.call_id, event.output_index, "never") : undefined);
				// A duplicate terminal event for an item already finalized (dropped) must
				// not emit a second end event. After finalization the entry is gone from
				// the map, so a second `output_item.done` for the same tool item resolves
				// to no live entry — skip it rather than re-emitting.
				// An orphan terminal event (no preceding `output_item.added`, so no live
				// entry) for a tool item must not synthesize a phantom block at a stale
				// content index. Only finalize tool items that resolved to a live entry.
				if (isToolItem && (!entry || isVideoCall(entry.item.type))) continue;
				if (item.type === "reasoning") {
					// Prefer the streamed summary buffer only when it carries real text. When it
					// holds only synthetic separators (e.g. a part.done arrived before/without any
					// summary_text delta), fall back to the canonical `item.summary` from
					// output_item.done so the materialized summaryText is not blank/separator-only.
					const bufferSummary = entry?.summaryBuffer ?? "";
					const itemSummary = item.summary?.map(part => part.text).join("\n\n") ?? "";
					const summaryText = bufferSummary.trim() ? bufferSummary : itemSummary;
					const rawText =
						entry?.rawBuffer ||
						(item.content?.[0]?.type === "reasoning_text" ? (item.content[0].text ?? "") : "");
					const reasoningBlock =
						entry?.block.type === "thinking"
							? entry.block
							: (output.content.find(b => b.type === "thinking" && (b as ThinkingContent).itemId === item.id) as
									| ThinkingContent
									| undefined);
					if (reasoningBlock) {
						const mutable = reasoningBlock as {
							provenance?: "summary" | "raw" | "mixed";
							summaryText?: string;
							rawText?: string;
						};
						if (mutable.provenance === undefined) {
							if (mutable.summaryText === undefined && summaryText) mutable.summaryText = summaryText;
							if (mutable.rawText === undefined && rawText) mutable.rawText = rawText;
							mutable.provenance =
								summaryText && rawText ? "mixed" : summaryText ? "summary" : rawText ? "raw" : undefined;
						}
						// Finalized display string must exclude raw CoT when a summary exists.
						// Derive it from the STORED write-once provenance fields (falling back to
						// this event's locals only for a first classification) so a later or
						// duplicate finalization carrying only raw can never overwrite a summary/
						// mixed block's safe display with raw CoT. Raw-only stays raw.
						{
							const effSummary = mutable.summaryText ?? summaryText;
							const effRaw = mutable.rawText ?? rawText;
							reasoningBlock.thinking = mutable.provenance === "raw" ? effRaw : effSummary || effRaw;
						}
						reasoningBlock.thinkingSignature = JSON.stringify(item);
						const reasoningBlockIndex =
							entry?.block === reasoningBlock ? entry.blockContentIndex : output.content.indexOf(reasoningBlock);
						if (summaryText) {
							// If the summary text came only from the canonical item.summary (no
							// streamed summary deltas/part.added), no reasoning_summary_start was
							// emitted. Emit one now so consumers that open a summary on start
							// (e.g. the Responses SSE encoder) don't receive an orphaned end.
							if (!entry?.summaryStarted) {
								stream.push({
									type: "reasoning_summary_start",
									contentIndex: reasoningBlockIndex,
									partial: output,
								});
							}
							stream.push({
								type: "reasoning_summary_end",
								contentIndex: reasoningBlockIndex,
								content: summaryText,
								partial: output,
							});
						}
						stream.push({
							type: "thinking_end",
							contentIndex: reasoningBlockIndex,
							content: reasoningBlock.thinking,
							partial: output,
						});
					}
					dropEntry(item.id, event.output_index);
				} else if (item.type === "message" && entry?.block.type === "text") {
					const block = entry.block;
					block.text = item.content
						.map(part => (part.type === "output_text" ? (part.text ?? "") : (part.refusal ?? "")))
						.join("");
					block.textSignature = encodeTextSignatureV1(item.id, item.phase ?? undefined);
					stream.push({
						type: "text_end",
						contentIndex: entry.blockContentIndex,
						content: block.text,
						partial: output,
					});
					dropEntry(item.id, event.output_index);
				} else if (item.type === "function_call") {
					// The terminal item is canonical. Some compatible Responses relays put an
					// empty placeholder in output_item.added and only provide real arguments
					// here. When streamed arguments also exist, require agreement rather than
					// silently choosing one source — but compare the decoded payloads, since a
					// relay that re-serializes the terminal item (different key spacing or
					// escaping) is not a disagreement about what the model asked for.
					const streamedArguments = entry?.block.type === "toolCall" ? entry.block.partialJson : "";
					const finalArguments = item.arguments ?? "";
					const hasStreamedArguments = streamedArguments.length > 0;
					const hasFinalArguments = finalArguments.length > 0;
					const conflictingArgumentSources =
						hasStreamedArguments &&
						hasFinalArguments &&
						streamedArguments !== finalArguments &&
						!isEquivalentJsonPayload(streamedArguments, finalArguments);
					// Source precedence: terminal, then streamed deltas, then the `added`
					// snapshot. The last one only matters for relays that never emit deltas
					// and leave the terminal `arguments` empty; without it their real payload
					// would silently degrade to `{}`.
					const rawArguments = hasFinalArguments
						? finalArguments
						: hasStreamedArguments
							? streamedArguments
							: (entry?.addedArguments ?? "");
					const decodedArguments =
						conflictingArgumentSources || !isCompleteJson(rawArguments)
							? undefined
							: parseStreamingJson(rawArguments);
					// Function-call arguments must decode to a JSON object; `null`, arrays and
					// scalars cannot be dispatched against a tool schema, so they fail closed
					// instead of reaching validation as a non-record value. An ambiguous
					// tool-call identity (duplicate call_id, id/call_id collision) also fails
					// closed: attribution of the streamed/terminal payload is unsafe.
					const ambiguousIdentity = entry?.ambiguousIdentity ?? false;
					const incompleteArguments = ambiguousIdentity || !isJsonRecord(decodedArguments);
					const args = incompleteArguments ? {} : (decodedArguments as Record<string, unknown>);
					// Typed reason lets the agent loop give accurate recovery guidance instead
					// of always suggesting "split the work" (truncation-only) for a malformed
					// or conflicting terminal payload, or an ambiguous identity.
					const incompleteArgumentsReason: "malformed" | "conflicting" | "ambiguous" | undefined =
						incompleteArguments
							? ambiguousIdentity
								? "ambiguous"
								: conflictingArgumentSources
									? "conflicting"
									: "malformed"
							: undefined;
					const toolCall: ToolCall = {
						type: "toolCall",
						id: encodeResponsesToolCallId(item.call_id, item.id),
						name: item.name,
						arguments: args,
						...(incompleteArguments ? { incompleteArguments: true, incompleteArgumentsReason } : {}),
					};
					captureUnicodeEscapeEvidence(toolCall, rawArguments);
					if (entry?.block.type === "toolCall") {
						entry.block.id = toolCall.id;
						entry.block.name = toolCall.name;
						entry.block.arguments = args;
						delete entry.block.escapedNonAsciiArguments;
						delete entry.block.escapedUnicodeArgumentEvidence;
						captureUnicodeEscapeEvidence(entry.block, rawArguments);
						if (incompleteArguments) {
							entry.block.incompleteArguments = true;
							entry.block.incompleteArgumentsReason = incompleteArgumentsReason;
						} else {
							delete entry.block.incompleteArguments;
							delete entry.block.incompleteArgumentsReason;
						}
					}
					const contentIndex = entry?.blockContentIndex ?? output.content.length - 1;
					dropEntry(item.id, event.output_index, item.call_id);
					stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
				} else if (item.type === "custom_tool_call") {
					const rawInput =
						entry?.block.type === "toolCall" && entry.block.partialJson
							? entry.block.partialJson
							: (item.input ?? "");
					const toolCall: ToolCall = {
						type: "toolCall",
						id: encodeResponsesToolCallId(item.call_id, item.id),
						name: item.name,
						arguments: { input: rawInput },
						customWireName: item.name,
					};
					if (entry?.block.type === "toolCall") {
						entry.block.id = toolCall.id;
						entry.block.name = toolCall.name;
						entry.block.arguments = { input: rawInput };
					}
					const contentIndex = entry?.blockContentIndex ?? output.content.length - 1;
					dropEntry(item.id, event.output_index, item.call_id);
					stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
				} else if (item.type === "video_metadata_call" || item.type === "video_read_call") {
					if (!supportsVideoRead || !isClientVideoCall(item, options?.videoIds)) continue;
					if (item.type === "video_read_call" && item.status !== "completed") continue;
					item.execution = "client"; // Replay always requires explicit execution.
					const identityKeys = [
						...(item.id ? [idKey(item.id)] : []),
						...(item.call_id ? [callKey(item.call_id)] : []),
						...(hasIndex(event.output_index) ? [idxKey(event.output_index)] : []),
					];
					if (identityKeys.some(key => finalizedVideoCalls.has(key))) continue;
					if (
						entry &&
						(entry.ambiguousIdentity ||
							entry.item.type !== item.type ||
							entry.item.id !== item.id ||
							entry.item.call_id !== item.call_id)
					)
						continue;
					options?.onOutputItemDone?.(item);
					const toolCall = videoCallToolCall(item);
					const block = entry?.block.type === "toolCall" ? entry.block : undefined;
					if (block) {
						block.id = toolCall.id;
						block.name = toolCall.name;
						block.arguments = toolCall.arguments;
						pendingVideo.delete(block);
						block.providerMetadata = toolCall.providerMetadata;
						delete (block as ToolCall & { partialJson?: string }).partialJson;
					} else {
						// A response relay may skip `output_item.added`; synthesize the final
						// block once so the tool call still reaches the assistant message.
						output.content.push(toolCall);
					}
					for (const key of identityKeys) finalizedVideoCalls.add(key);
					const contentIndex = block ? entry!.blockContentIndex : output.content.length - 1;
					dropEntry(item.id, event.output_index, item.call_id);
					stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
				}
			} else if (event.type === "response.completed" || event.type === "response.incomplete") {
				sawTerminalEvent = true;
				const response = event.response;
				observeRefusal(response?.output);
				if (refusalText === undefined) {
					for (const entry of items.values()) observeRefusal(entry.item);
				}
				if (response?.id) {
					output.responseId = response.id;
				}
				populateResponsesUsageFromResponse(output, response?.usage);
				calculateCost(model, output.usage);
				// Apply service tier cost multiplier (ultrafast = 6x, priority = 2x, flex = 0.5x)
				const effectiveServiceTier = parseResolvedServiceTier(response?.service_tier) ?? options?.serviceTier;
				output.serviceTier = parseResolvedServiceTier(effectiveServiceTier);
				const multiplier = getResponsesServiceTierCostMultiplier(effectiveServiceTier);
				if (multiplier !== 1) {
					output.usage.cost.input *= multiplier;
					output.usage.cost.output *= multiplier;
					output.usage.cost.cacheRead *= multiplier;
					output.usage.cost.cacheWrite *= multiplier;
					output.usage.cost.total =
						output.usage.cost.input +
						output.usage.cost.output +
						output.usage.cost.cacheRead +
						output.usage.cost.cacheWrite;
				}
				// A `response.incomplete` frame is terminal because the response was cut
				// short, so the event type itself proves truncation. Deriving `length`
				// from the event rather than trusting `response.status` stops a relay that
				// drops or rewrites the status from turning a truncated turn into a plain
				// `stop`/`toolUse` that would dispatch a tool call carrying repaired
				// partial arguments with no `incompleteArguments` flag.
				const terminalStatus = response?.status;
				output.stopReason =
					event.type === "response.incomplete" && terminalStatus !== "failed" && terminalStatus !== "cancelled"
						? "length"
						: mapOpenAIResponsesStopReason(terminalStatus);
				if (output.stopReason === "length" && response?.incomplete_details?.reason === "content_filter") {
					// Diagnostic only: retain truncation guards and never grant safety-stop
					// authority or change fallback policy based on a wire-provided reason.
					output.errorMessage =
						"Provider reported content_filter: the response was stopped by content filtering, not an output-token limit.";
				}
				if (response?.status === "failed" || response?.status === "cancelled") {
					const error = response?.error ?? (response as any)?.status_details?.error;
					const details = response?.incomplete_details;
					const statusDetailsReason = (response as any)?.status_details?.reason;
					const message = error
						? `${error.code || "unknown"}: ${error.message || "no message"}`
						: details?.reason
							? `incomplete: ${details.reason}`
							: typeof statusDetailsReason === "string" && statusDetailsReason.length > 0
								? `status_details: ${statusDetailsReason}`
								: "Unknown error (no error details in response)";
					// A `cancelled` response is not a capacity rejection and may already
					// have produced observable work, so only the `failed` status carries
					// the typed code onward.
					throw createResponsesFailedError(message, response.status === "failed" ? error?.code : undefined);
				}
				// A response cut short for length (`incomplete`) may have stopped
				// mid-tool-call. Any tool-call item still tracked in `items` never
				// received its terminal `output_item.done`, so it was cut off; flag it
				// (along with any finalized-but-unparseable JSON call) so the agent loop
				// rejects it instead of executing repaired/partial arguments.
				const openBlocks = new Set<unknown>(Array.from(items.values(), entry => entry.block));
				finalizeOpenToolCallItems();
				// An added-only snapshot cannot authorize a local read, even on a nominally completed turn.
				if (pendingVideo.size) {
					output.content = output.content.filter(block => block.type !== "toolCall" || !pendingVideo.has(block));
				}
				flagTruncatedToolCalls(output, output.stopReason, block => !openBlocks.has(block));
				if (output.content.some(block => block.type === "toolCall") && output.stopReason === "stop") {
					output.stopReason = "toolUse";
				}
				if (refusalText !== undefined) {
					output.stopReason = "error";
					output.errorMessage = formatResponsesRefusalMessage(refusalText);
					mintProviderSafetyStop(
						output,
						"refusal",
						PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
						options?.providerSafetyStop?.callerTransport,
						options?.providerSafetyStop?.adapterInvocation,
					);
				}
			} else if (event.type === "error") {
				throw createResponsesStreamFailureError(`Error Code ${event.code}: ${event.message}` || "Unknown error");
			} else if (event.type === "response.failed") {
				sawTerminalEvent = true;
				const error = event.response?.error ?? (event.response as any)?.status_details?.error;
				const details = event.response?.incomplete_details;
				const message = error
					? `${error.code || "unknown"}: ${error.message || "no message"}`
					: details?.reason
						? `incomplete: ${details.reason}`
						: "Unknown error (no error details in response)";
				throw createResponsesFailedError(message, error?.code);
			}
		}
	} finally {
		finalizeOpenToolCallItems();
	}
	return sawTerminalEvent;
}

/**
 * Bounded classifier for a Responses stream that ended in failure before a
 * successful terminal event: a `response.failed` envelope, a `response.completed`
 * with `failed` status, a top-level `error` event, or an unexpected EOF (the
 * stream returning without any terminal event). It is deliberately NOT a
 * transport-retry fact: `transportFailureFacts` does not admit it, so preserving
 * this diagnostic can never authorize a replay.
 */
export const RESPONSES_STREAM_FAILURE_CODE = "upstream_stream_interrupted";

/** Attach the bounded stream-failure classifier without touching retry facts. */
function createResponsesStreamFailureError(message: string): Error {
	return Object.assign(new Error(message), { code: RESPONSES_STREAM_FAILURE_CODE });
}

/**
 * Typed error for an SSE stream that ended (EOF) before any terminal event, so
 * the caller sees a bounded classifier instead of a content-free success.
 */
export function unexpectedResponsesStreamEndError(): Error {
	return createResponsesStreamFailureError("Upstream response stream ended before a terminal response event");
}

/**
 * Read the bounded stream-failure classifier back off a thrown provider error.
 * Only this module's own classifier is returned, so a foreign error's arbitrary
 * `code` can never be forwarded onto the assistant message.
 */
export function responsesStreamFailureCode(error: unknown): string | undefined {
	try {
		return (error as { code?: unknown } | undefined)?.code === RESPONSES_STREAM_FAILURE_CODE
			? RESPONSES_STREAM_FAILURE_CODE
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * A terminal failure envelope arrives inside an HTTP 200 stream — as
 * `response.failed`, or as `response.completed` with a `failed` response status
 * — so the typed `error.code` is the only structured evidence the transport can
 * keep. Both shapes carry the same structured failure and are typed identically.
 * Exactly OpenAI's capacity-overload code is carried through as transport facts,
 * matched case-sensitively; every other failure stays a plain error, so an
 * untyped, cased, or malformed code can never reach a typed retry admission. The
 * display message is unchanged either way. Every non-overload envelope carries
 * the bounded stream-failure classifier instead of a typed retry fact.
 */
function createResponsesFailedError(message: string, code: string | undefined): Error {
	if (code !== SERVER_OVERLOADED_PROVIDER_CODE) return createResponsesStreamFailureError(message);
	const error = new Error(message) as Error & { openaiErrorCode?: string };
	error.openaiErrorCode = SERVER_OVERLOADED_PROVIDER_CODE;
	return error;
}

/**
 * Whether two raw JSON argument strings decode to the same value. Used to tell a
 * relay's re-serialization of the same tool arguments apart from a genuine
 * disagreement between the streamed and terminal payloads; anything that does
 * not decode cleanly on both sides is treated as a disagreement (fail closed).
 */
/** Whether a decoded JSON value is a plain object usable as tool-call arguments. */
function isJsonRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEquivalentJsonPayload(left: string, right: string): boolean {
	if (!isCompleteJson(left) || !isCompleteJson(right)) return false;
	try {
		return areJsonValuesEqual(JSON.parse(left), JSON.parse(right));
	} catch {
		return false;
	}
}

/**
 * Mark tool-call blocks left incomplete by a length-truncated response so the
 * agent loop rejects them instead of executing a best-effort partial parse.
 *
 * The universal signal is finalization: a call that never received its terminal
 * `output_item.done` (passed in via `isFinalized`) was cut off mid-arguments.
 * This covers both JSON function calls and raw-input custom tools without
 * mis-flagging a *completed* custom tool whose raw input is not valid JSON. As a
 * defensive secondary, a finalized JSON function call whose buffered arguments
 * still don't parse (e.g. a misbehaving relay) is flagged too. No-op unless the
 * turn stopped for length.
 *
 * Shared by both Responses providers (`openai-responses`, `openai-codex-responses`).
 */
export function flagTruncatedToolCalls(
	output: AssistantMessage,
	stopReason: StopReason,
	isFinalized: (block: ToolCall) => boolean,
): void {
	if (stopReason !== "length") return;
	for (const block of output.content) {
		if (block.type !== "toolCall") continue;
		if (!isFinalized(block)) {
			block.incompleteArguments = true;
			block.incompleteArgumentsReason = "truncated";
			continue;
		}
		// Finalized: custom tools carry raw (non-JSON) input and are complete once
		// finalized; only JSON function calls get the parse double-check.
		if (!block.customWireName) {
			const partial = (block as { partialJson?: string }).partialJson;
			if (partial !== undefined && !isCompleteJson(partial)) {
				block.incompleteArguments = true;
				block.incompleteArgumentsReason = "truncated";
			}
		}
	}
}

export function mapOpenAIResponsesStopReason(status: OpenAI.Responses.ResponseStatus | undefined): StopReason {
	if (!status) return "stop";
	switch (status) {
		case "completed":
			return "stop";
		case "incomplete":
			return "length";
		case "failed":
		case "cancelled":
			return "error";
		case "in_progress":
		case "queued":
			return "stop";
		default: {
			const exhaustive: never = status;
			throw new Error(`Unhandled stop reason: ${exhaustive}`);
		}
	}
}

/** Initial empty `AssistantMessage` that streaming providers accumulate into. */
export function createInitialResponsesAssistantMessage(api: Api, provider: string, modelId: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api,
		provider,
		model: modelId,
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
}

/** Extension fields we add on top of `ResponseCreateParamsStreaming` across the Responses-family providers. */
export type ResponsesSamplingParamsExtras = {
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
};

type CommonResponsesParams = OpenAI.Responses.ResponseCreateParamsStreaming & ResponsesSamplingParamsExtras;

type CommonSamplingOptions = Pick<
	StreamOptions,
	"temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "repetitionPenalty" | "maxTokens"
> & { serviceTier?: ServiceTier };

/**
 * Apply the common `StreamOptions` → Responses sampling-parameter mapping (max output tokens,
 * temperature, top-p/k, min-p, presence/repetition penalties, service tier). Mutates `params`.
 */
export function applyCommonResponsesSamplingParams<P extends CommonResponsesParams>(
	params: P,
	options: CommonSamplingOptions | undefined,
	provider: string,
	supportsServiceTier = false,
	modelSupportsUltrafastTier = false,
): void {
	if (options?.maxTokens) params.max_output_tokens = options.maxTokens;
	if (options?.temperature !== undefined) params.temperature = options.temperature;
	if (options?.topP !== undefined) params.top_p = options.topP;
	if (options?.topK !== undefined) params.top_k = options.topK;
	if (options?.minP !== undefined) params.min_p = options.minP;
	if (options?.presencePenalty !== undefined) params.presence_penalty = options.presencePenalty;
	if (options?.repetitionPenalty !== undefined) params.repetition_penalty = options.repetitionPenalty;
	if (shouldSendServiceTier(options?.serviceTier, provider, supportsServiceTier, modelSupportsUltrafastTier)) {
		const resolved = resolveServiceTier(options?.serviceTier, provider);
		if (resolved === "flex" || resolved === "scale" || resolved === "priority") {
			params.service_tier = resolved;
		} else if (resolved === "ultrafast") {
			// Responses API: gate ultrafast to models that explicitly support it
			if (modelSupportsUltrafastTier) {
				(params as Record<string, unknown>).service_tier = "ultrafast";
			}
			// else: silently omit ultrafast if model doesn't support it (fail-closed)
		}
	}
}

type ReasoningOptions = {
	reasoning?: string;
	disableReasoning?: boolean;
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
};

/**
 * Apply reasoning-related Responses parameters: enable encrypted reasoning content for replay,
 * set effort/summary when requested, and otherwise inject the GPT-5 "Juice: 0" no-reasoning hack.
 * Mutates `params` and may push a developer message into `messages`.
 */
export function applyResponsesReasoningParams<P extends OpenAI.Responses.ResponseCreateParamsStreaming>(
	params: P,
	model: Model<Api>,
	options: ReasoningOptions | undefined,
	messages: ResponseInput,
	mapEffort?: (effort: string) => string,
): void {
	if (options?.reasoning === "persistent") {
		// The experimental persistent field and hosted clock tool are first-party
		// capabilities: reject routes that only inherited the model id (or lack
		// reasoning metadata) instead of opting this endpoint in implicitly.
		if (!model.reasoning || !modelSupportsPersistentReasoning(model)) {
			throw new Error(`Persistent reasoning is not supported by ${model.provider}/${model.id}`);
		}
		requireSupportedEffort(model, Effort.Persistent);
		// Always request encrypted reasoning content so reasoning items can be replayed in
		// multi-turn conversations when store is false (items aren't persisted server-side, so
		// we must include the full content). See: https://github.com/can1357/gajae-code/issues/41
		params.include = ["reasoning.encrypted_content"];
		type ReasoningParam = NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming["reasoning"]>;
		const reasoningParams: Record<string, unknown> = {
			experimental: { persistent: { deadline: "24h" } },
		};
		if (options?.reasoningSummary !== null) {
			reasoningParams.summary = options?.reasoningSummary || "auto";
		}
		params.reasoning = reasoningParams as ReasoningParam as P["reasoning"];
		return;
	}
	if (!model.reasoning) return;
	// Always request encrypted reasoning content so reasoning items can be replayed in
	// multi-turn conversations when store is false (items aren't persisted server-side, so
	// we must include the full content). See: https://github.com/can1357/gajae-code/issues/41
	params.include = ["reasoning.encrypted_content"];
	if (!modelSupportsReasoningControl(model)) return;

	// Copilot defaults are model-specific. Neither a summary preference nor
	// omitted effort should select a level or inject the GPT-5 off prompt.
	if (model.provider === "github-copilot") {
		if (options?.disableReasoning) {
			if (model.thinking?.supportsOff) params.reasoning = { effort: "none" };
			return;
		}
		if (!options?.reasoning) {
			if (options?.reasoningSummary) params.reasoning = { summary: options.reasoningSummary };
			return;
		}
		requireSupportedEffort(model, options.reasoning as Effort);
	}

	if (options?.reasoning || options?.reasoningSummary !== undefined) {
		const requested = options?.reasoning || "medium";
		type ReasoningParam = NonNullable<OpenAI.Responses.ResponseCreateParamsStreaming["reasoning"]>;
		const reasoningParams: ReasoningParam = {
			effort: (mapEffort ? mapEffort(requested) : requested) as ReasoningParam["effort"],
		};
		if (options?.reasoningSummary !== null) {
			reasoningParams.summary = options?.reasoningSummary || "auto";
		}
		params.reasoning = reasoningParams as P["reasoning"];
	} else if (model.name.toLowerCase().startsWith("gpt-5")) {
		// Jesus Christ, see https://community.openai.com/t/need-reasoning-false-option-for-gpt-5/1351588/7
		messages.push({
			role: "developer",
			content: [{ type: "input_text", text: "# Juice: 0 !important" }],
		});
	}
}

/** Populate `output.usage` from a Responses-API `response.usage` payload. Does not invoke `calculateCost`. */
export function populateResponsesUsageFromResponse(
	output: AssistantMessage,
	usage:
		| {
				input_tokens?: number | null;
				output_tokens?: number | null;
				total_tokens?: number | null;
				input_tokens_details?: {
					cached_tokens?: number | null;
					cache_write_tokens?: number | null;
				} | null;
				output_tokens_details?: { reasoning_tokens?: number | null } | null;
		  }
		| null
		| undefined,
): void {
	if (!usage) return;
	const inputTokens = usage.input_tokens || 0;
	const cachedTokens = usage.input_tokens_details?.cached_tokens || 0;
	const reportedCacheWrite = usage.input_tokens_details?.cache_write_tokens || 0;
	const cacheWriteTokens =
		Number.isSafeInteger(reportedCacheWrite) &&
		reportedCacheWrite >= 0 &&
		cachedTokens + reportedCacheWrite <= inputTokens
			? reportedCacheWrite
			: 0;
	const reasoningTokens = usage.output_tokens_details?.reasoning_tokens || 0;
	output.usage = {
		input: Math.max(0, inputTokens - cachedTokens - cacheWriteTokens),
		output: usage.output_tokens || 0,
		cacheRead: cachedTokens,
		cacheWrite: cacheWriteTokens,
		totalTokens: usage.total_tokens || 0,
		...(reasoningTokens > 0 ? { reasoningTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
