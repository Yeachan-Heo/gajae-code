/**
 * Remote compaction utilities.
 *
 * Provider-side conversation summarization endpoints. Two flavors:
 *
 * - **OpenAI remote compaction**: preserves encrypted reasoning across
 *   compactions by submitting the full responses-API native history and storing
 *   the returned `compaction` / `compaction_summary` item in `preserveData` so
 *   future turns can replay the encrypted state. The public API serves it at
 *   `/responses/compact`; the ChatGPT Codex backend answers that path with 404
 *   and instead compacts inline: a streamed `/codex/responses` request whose
 *   input ends with a `compaction_trigger` item returns one `compaction` item.
 * - **Generic remote compaction**: a thin POST helper for self-hosted
 *   summarization endpoints that accept `{ systemPrompt, prompt }` and reply
 *   with `{ summary, shortSummary? }`.
 */

import { scheduler } from "node:timers/promises";
import {
	clampThinkingLevelForModel,
	Effort,
	modelSupportsAudioInput,
	modelSupportsVideoRead,
	modelUsesSampledVideoFrames,
	requireSupportedEffort,
} from "@gajae-code/ai/model-thinking";
import { resolveOpenAIProviderBaseUrl } from "@gajae-code/ai/providers/openai-base-url";
import {
	CODEX_BASE_URL,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "@gajae-code/ai/providers/openai-codex/constants";
import {
	moveCodexInstructionsToInput,
	transformRequestBody,
} from "@gajae-code/ai/providers/openai-codex/request-transformer";
import type * as OpenAICodexResponsesProvider from "@gajae-code/ai/providers/openai-codex-responses";
import { parseTextSignature } from "@gajae-code/ai/providers/openai-responses-shared";
import { transformMessages } from "@gajae-code/ai/providers/transform-messages";
import type {
	Api,
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderDispatch,
	SimpleStreamOptions,
	StreamOptions,
} from "@gajae-code/ai/types";
import {
	getOpenAIResponsesHistoryItems,
	getOpenAIResponsesHistoryPayload,
	neutralizeReservedControlTokens,
	neutralizeResponsesInputControlTokens,
	normalizeResponsesToolCallId,
} from "@gajae-code/ai/utils";
import {
	getOpenAIStreamIdleTimeoutMs,
	getStreamFirstEventTimeoutMs,
	iterateWithIdleTimeout,
} from "@gajae-code/ai/utils/idle-iterator";
import { filterResponsesAudio } from "@gajae-code/ai/utils/openai-responses-audio";
import {
	finalizeVideoInput,
	isVideoCall,
	videoCallItem,
	videoInputParts,
	videoResultItem,
} from "@gajae-code/ai/utils/openai-responses-video";
import {
	finalizeProviderDispatch,
	invokeProviderDispatch,
	isLocalDispatchRefusalError,
	type ProviderDispatchFinalizer,
} from "@gajae-code/ai/utils/provider-dispatch";
import { getRetryAfterMsFromHeaders, getShouldRetryFromHeaders } from "@gajae-code/ai/utils/retry-after";
import {
	assertEndpointConfiguration,
	type EndpointConfiguration,
	isDefaultOpenAIBaseUrl,
	isRetryableError,
	logger,
	readEndpointConfiguration,
	readSseJson,
} from "@gajae-code/utils";
import { IMAGE_TOKEN_ESTIMATE } from "./utils";

const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

// ============================================================================
// Public types
// ============================================================================

export const OPENAI_REMOTE_COMPACTION_PRESERVE_KEY = "openaiRemoteCompaction";

export type OpenAiRemoteCompactionItem = {
	type: "compaction" | "compaction_summary";
	encrypted_content?: string;
	summary?: string;
};

export interface OpenAiRemoteCompactionPreserveData {
	provider?: string;
	replacementHistory: Array<Record<string, unknown>>;
	compactionItem: OpenAiRemoteCompactionItem;
	/** Session turn id parallel to replacementHistory; null for non-user or unknown items. */
	retainedUserEntryIds?: Array<string | null>;
	/** Retained user entry ids whose replacementHistory item was shortened to fit the budget. */
	truncatedRetainedUserEntryIds?: string[];
}

export interface OpenAiRemoteCompactionRequest {
	model: string;
	input: Array<Record<string, unknown>>;
	instructions?: string;
	prompt_cache_key?: string;
}

export interface OpenAiRemoteCompactionResponse extends OpenAiRemoteCompactionPreserveData {}

export interface RemoteCompactionRequest {
	systemPrompt: string;
	prompt: string;
	/** Maximum tokens the endpoint should use for the returned summary. */
	maxTokens?: number;
}

export interface RemoteCompactionResponse {
	summary: string;
	shortSummary?: string;
}

// ============================================================================
// OpenAI provider gating + endpoint resolution
// ============================================================================

export function shouldUseOpenAiRemoteCompaction(model: Model): boolean {
	return model.provider === "openai" || model.provider === "openai-codex";
}

function resolveOpenAiCompactEndpoint(
	model: Model,
	authCredentialType?: "api_key" | "oauth",
	endpointConfiguration?: EndpointConfiguration,
): string {
	assertEndpointConfiguration(endpointConfiguration);
	if (model.provider === "openai-codex") {
		return resolveOpenAiCodexCompactEndpoint(model.baseUrl);
	}
	if (authCredentialType === "oauth") {
		return `${OPENAI_DEFAULT_BASE_URL}/responses/compact`;
	}

	// Trusted sources only: the compaction endpoint carries the OpenAI credential.
	const envBaseUrl = readEndpointConfiguration(endpointConfiguration, "OPENAI_BASE_URL");
	const configuredBaseUrl = model.baseUrl?.trim();
	const isDefaultBaseUrl = !configuredBaseUrl || isDefaultOpenAIBaseUrl(configuredBaseUrl);
	const rawBase =
		envBaseUrl && isDefaultBaseUrl
			? envBaseUrl
			: isDefaultBaseUrl
				? OPENAI_DEFAULT_BASE_URL
				: configuredBaseUrl || OPENAI_DEFAULT_BASE_URL;
	const endpoint = new URL(rawBase);
	const pathname = endpoint.pathname.replace(/\/+$/, "");
	endpoint.pathname = `${pathname.endsWith("/v1") ? pathname : `${pathname}/v1`}/responses/compact`;
	return endpoint.toString();
}

/** Test seam: the compaction endpoint as resolved from trusted env. */
export function resolveOpenAiCompactEndpointForTest(
	model: Model,
	authCredentialType?: "api_key" | "oauth",
	endpointConfiguration?: EndpointConfiguration,
): string {
	return resolveOpenAiCompactEndpoint(model, authCredentialType, endpointConfiguration);
}

/** The Codex backend compacts through its ordinary responses endpoint (see the module doc). */
function resolveOpenAiCodexCompactEndpoint(baseUrl: string | undefined): string {
	const rawBase = baseUrl && baseUrl.length > 0 ? baseUrl : CODEX_BASE_URL;
	const endpoint = new URL(rawBase);
	const pathname = endpoint.pathname.replace(/\/+$/, "");
	// Like the Codex transport, the route is built from the slash-stripped path, so a base that
	// already names `/codex/responses/` still targets the canonical `/codex/responses`.
	endpoint.pathname = /\/codex\/responses$/.test(pathname)
		? pathname
		: `${/\/codex(?:\/v\d+)?$/.test(pathname) ? pathname : `${pathname}/codex`}/responses`;
	return endpoint.toString();
}

function normalizeOpenAiCompactionToolCallId(id: string): string {
	const normalized = normalizeResponsesToolCallId(id);
	return `${normalized.callId}|${normalized.itemId ?? normalized.callId}`;
}

// ============================================================================
// Preserve-data helpers
// ============================================================================

export function getPreservedOpenAiRemoteCompactionData(
	preserveData: Record<string, unknown> | undefined,
): OpenAiRemoteCompactionPreserveData | undefined {
	const candidate = preserveData?.[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY];
	if (!candidate || typeof candidate !== "object") return undefined;
	const maybeData = candidate as {
		provider?: unknown;
		replacementHistory?: unknown;
		compactionItem?: unknown;
		retainedUserEntryIds?: unknown;
		truncatedRetainedUserEntryIds?: unknown;
	};
	if (!Array.isArray(maybeData.replacementHistory)) return undefined;
	const maybeItem = maybeData.compactionItem;
	if (!maybeItem || typeof maybeItem !== "object") return undefined;
	const compactionItem = maybeItem as { type?: unknown; encrypted_content?: unknown; summary?: unknown };
	const isClassicCompaction =
		compactionItem.type === "compaction" && typeof compactionItem.encrypted_content === "string";
	const isSummaryCompaction = compactionItem.type === "compaction_summary";
	if (!isClassicCompaction && !isSummaryCompaction) {
		return undefined;
	}
	const retainedUserEntryIds =
		Array.isArray(maybeData.retainedUserEntryIds) &&
		maybeData.retainedUserEntryIds.length === maybeData.replacementHistory.length
			? maybeData.retainedUserEntryIds.map(entryId => (typeof entryId === "string" ? entryId : null))
			: undefined;
	const truncatedRetainedUserEntryIds = Array.isArray(maybeData.truncatedRetainedUserEntryIds)
		? maybeData.truncatedRetainedUserEntryIds.filter((entryId): entryId is string => typeof entryId === "string")
		: undefined;
	return {
		provider: typeof maybeData.provider === "string" ? maybeData.provider : undefined,
		replacementHistory: maybeData.replacementHistory as Array<Record<string, unknown>>,
		compactionItem: compactionItem as unknown as OpenAiRemoteCompactionItem,
		...(retainedUserEntryIds ? { retainedUserEntryIds } : {}),
		...(truncatedRetainedUserEntryIds && truncatedRetainedUserEntryIds.length > 0
			? { truncatedRetainedUserEntryIds }
			: {}),
	};
}

export function withOpenAiRemoteCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	remoteCompaction: OpenAiRemoteCompactionPreserveData | undefined,
): Record<string, unknown> | undefined {
	if (remoteCompaction) {
		return {
			...(preserveData ?? {}),
			[OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: remoteCompaction,
		};
	}

	if (!preserveData || !(OPENAI_REMOTE_COMPACTION_PRESERVE_KEY in preserveData)) {
		return preserveData;
	}

	const { [OPENAI_REMOTE_COMPACTION_PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

// ============================================================================
// Input/output filtering for OpenAI compact endpoint
// ============================================================================

export function estimateOpenAiCompactInputTokens(input: Array<Record<string, unknown>>, instructions: string): number {
	let chars = instructions.length;
	for (const item of input) {
		chars += JSON.stringify(item).length;
	}
	return Math.ceil(chars / 4);
}

function shouldTrimOpenAiCompactInputItem(item: Record<string, unknown>): boolean {
	return item.type === "function_call_output" || (item.type === "message" && item.role === "developer");
}

function shouldKeepOpenAiCompactOutputUserMessage(item: Record<string, unknown>): boolean {
	if (item.role !== "user") return false;
	const content = item.content;
	if (!Array.isArray(content) || content.length === 0) return false;
	const contextualFragmentPatterns = [
		[/^<system-reminder>[\s\S]*<\/system-reminder>$/i, /<system-reminder>/i],
		[/^#\s*AGENTS\.md instructions for\b[\s\S]*<\/INSTRUCTIONS>$/i, /# AGENTS.md instructions/],
		[/^<environment-context>[\s\S]*<\/environment-context>$/i, /<environment-context>/i],
		[/^<skill>[\s\S]*<\/skill>$/i, /<skill>/i],
		[/^<user-shell-command>[\s\S]*<\/user-shell-command>$/i, /<user-shell-command>/i],
		[/^<turn-aborted>[\s\S]*<\/turn-aborted>$/i, /<turn-aborted>/i],
		[/^<subagent-notification>[\s\S]*<\/subagent-notification>$/i, /<subagent-notification>/i],
	] as const;
	return content.every(part => {
		if (!part || typeof part !== "object") return false;
		const candidate = part as { type?: unknown; text?: unknown };
		if (candidate.type === "input_image" || candidate.type === "input_video_reference") return true;
		if (candidate.type !== "input_text" || typeof candidate.text !== "string") return false;
		const trimmed = candidate.text.trim();
		if (trimmed.length === 0) return false;
		return !contextualFragmentPatterns.some(([strictPattern, markerPattern]) => {
			return strictPattern.test(trimmed) || markerPattern.test(trimmed);
		});
	});
}

function shouldKeepOpenAiCompactOutputItem(item: Record<string, unknown>): boolean {
	if (item.type === "compaction" || item.type === "compaction_summary") return true;
	if (item.type !== "message") return false;
	if (item.role === "developer") return false;
	if (item.role === "assistant") return true;
	return shouldKeepOpenAiCompactOutputUserMessage(item);
}

export function trimOpenAiCompactInput(
	input: Array<Record<string, unknown>>,
	contextWindow: number,
	instructions: string,
	extraChars = 0,
): Array<Record<string, unknown>> {
	const itemLengths = input.map(item => JSON.stringify(item).length);
	let chars = instructions.length + extraChars;
	for (const length of itemLengths) chars += length;

	function removeAt(index: number): void {
		chars -= itemLengths[index] ?? 0;
		trimmed.splice(index, 1);
		itemLengths.splice(index, 1);
	}
	const trimmed = [...input];
	while (trimmed.length > 0 && Math.ceil(chars / 4) > contextWindow) {
		const last = trimmed[trimmed.length - 1];
		if (
			last?.type === "function_call_output" ||
			last?.type === "custom_tool_call_output" ||
			last?.type === "video_read_call_output" ||
			last?.type === "video_metadata_call_output"
		) {
			const callId = typeof last.call_id === "string" ? last.call_id : undefined;
			const callType = last.type.slice(0, -"_output".length);
			removeAt(trimmed.length - 1);
			if (callId) {
				const matchingCallIndex = trimmed.findLastIndex(item => item.type === callType && item.call_id === callId);
				if (matchingCallIndex >= 0) {
					removeAt(matchingCallIndex);
				}
			}
			continue;
		}
		if (!last || !shouldTrimOpenAiCompactInputItem(last)) {
			break;
		}
		removeAt(trimmed.length - 1);
	}
	return trimmed;
}

export function resolveOpenAiCompactInputBudget(contextWindow: number, maxOutputTokens = 0): number {
	if (contextWindow <= 0) return 0;
	const reservedTokens = Math.max(Math.floor(contextWindow * 0.15), maxOutputTokens, 1);
	return Math.max(1, contextWindow - reservedTokens);
}

function addOpenAiCallIds(
	items: Array<Record<string, unknown>>,
	knownCallIds: Set<string>,
	customCallIds: Set<string>,
): void {
	for (const item of items) {
		if (typeof item.call_id !== "string") continue;
		if (item.type === "function_call") {
			knownCallIds.add(item.call_id);
		} else if (item.type === "custom_tool_call") {
			knownCallIds.add(item.call_id);
			customCallIds.add(item.call_id);
		} else if (isVideoCall(item.type)) {
			knownCallIds.add(item.call_id);
		}
	}
}

// ============================================================================
// Native history construction (responses-API shape)
// ============================================================================

/** Shallowly remove private audio fields from one LLM message. Never walks tool arguments or schemas. */
function stripCompactionMessageAudio(message: Message): Message {
	if (message.role === "user" && message.audioAttachments) return { ...message, audioAttachments: undefined };
	if (
		message.role === "toolResult" &&
		(message.providerMetadata?.type === "audio_read" ||
			message.providerMetadata?.type === "video_file" ||
			message.providerMetadata?.codex)
	)
		return { ...message, providerMetadata: undefined };
	return message;
}

/**
 * Build the OpenAI Responses-API native history array from LLM messages.
 *
 * Caller is responsible for converting any custom message types to
 * `Message[]` first (e.g. via the agent's `convertToLlm`); this function
 * operates purely on the LLM-domain shape.
 *
 * @param messages - LLM messages to encode.
 * @param model - Target model (used for provider gating + tool-call id rules).
 * @param previousReplacementHistory - History from a prior compaction whose
 *   encrypted reasoning we want to preserve.
 */
export function buildOpenAiNativeHistory(
	messages: Message[],
	model: Model,
	previousReplacementHistory?: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
	const input: Array<Record<string, unknown>> = previousReplacementHistory ? [...previousReplacementHistory] : [];
	const resolvedBaseUrl =
		model.provider === "openai" ? resolveOpenAIProviderBaseUrl(model.baseUrl, undefined, undefined) : model.baseUrl;
	const nativeVideo = modelSupportsVideoRead(model, resolvedBaseUrl);
	const sampledVideoFrames = modelUsesSampledVideoFrames(model, resolvedBaseUrl);
	const transformedMessages = transformMessages(messages, model, id => normalizeOpenAiCompactionToolCallId(id), {
		preserveVideoForResponsesReplay: nativeVideo && !sampledVideoFrames,
		nativeVideo,
		sampledVideoFrames,
		audioInput: modelSupportsAudioInput(model, resolvedBaseUrl),
	});

	let msgIndex = 0;
	const knownCallIds = new Set<string>();
	const customCallIds = new Set<string>();
	addOpenAiCallIds(input, knownCallIds, customCallIds);
	for (const message of transformedMessages) {
		if (message.role === "user" || message.role === "developer") {
			const providerPayload = (message as { providerPayload?: AssistantMessage["providerPayload"] }).providerPayload;
			const historyItems = getOpenAIResponsesHistoryItems(providerPayload, model.provider);
			if (historyItems) {
				input.push(...historyItems);
				addOpenAiCallIds(historyItems, knownCallIds, customCallIds);
				msgIndex++;
				continue;
			}

			const contentBlocks: Array<Record<string, unknown>> = [];
			if (typeof message.content === "string") {
				if (message.content.trim().length > 0) {
					contentBlocks.push({ type: "input_text", text: message.content.toWellFormed() });
				}
			} else {
				for (const block of message.content) {
					if (block.type === "text") {
						if (!block.text || block.text.trim().length === 0) continue;
						contentBlocks.push({ type: "input_text", text: block.text.toWellFormed() });
						continue;
					}
					if (block.type === "image") {
						contentBlocks.push({
							type: "input_image",
							detail: "auto",
							image_url: `data:${block.mimeType};base64,${block.data}`,
						});
					}
				}
			}
			if (message.role === "user") {
				contentBlocks.push(...videoInputParts(message.videoReferences));
			}
			if (contentBlocks.length > 0) {
				input.push({ type: "message", role: message.role, content: contentBlocks });
			}
			msgIndex++;
			continue;
		}

		if (message.role === "assistant") {
			const assistant = message as AssistantMessage;
			const providerPayload = getOpenAIResponsesHistoryPayload(
				assistant.providerPayload,
				model.provider,
				assistant.provider,
			);
			if (providerPayload) {
				if (providerPayload.dt) {
					input.push(...providerPayload.items);
					addOpenAiCallIds(providerPayload.items, knownCallIds, customCallIds);
				} else {
					input.splice(0, input.length, ...providerPayload.items);
					knownCallIds.clear();
					customCallIds.clear();
					addOpenAiCallIds(input, knownCallIds, customCallIds);
				}
				msgIndex++;
				continue;
			}
			const isDifferentModel =
				assistant.model !== model.id && assistant.provider === model.provider && assistant.api === model.api;

			for (const block of assistant.content) {
				if (block.type === "thinking" && assistant.stopReason !== "error" && block.thinkingSignature) {
					try {
						const reasoningItem = JSON.parse(block.thinkingSignature) as Record<string, unknown>;
						if (reasoningItem && typeof reasoningItem === "object") {
							input.push(reasoningItem);
						}
					} catch {
						logger.warn("Failed to parse assistant reasoning for remote compaction", {
							model: assistant.model,
							provider: assistant.provider,
						});
					}
					continue;
				}

				if (block.type === "text") {
					if (!block.text || block.text.trim().length === 0) continue;
					const parsedSignature = parseTextSignature(block.textSignature);
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = `msg_${msgIndex}`;
					} else if (msgId.length > 64) {
						msgId = `msg_${Bun.hash(msgId).toString(36)}`;
					}
					input.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: block.text.toWellFormed(), annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase,
					});
					continue;
				}

				if (block.type === "toolCall") {
					const normalized = normalizeResponsesToolCallId(block.id, block.customWireName ? "ctc" : "fc");
					let itemId: string | undefined = normalized.itemId;
					if (
						isDifferentModel &&
						(itemId?.startsWith("fc_") || itemId?.startsWith("fcr_") || itemId?.startsWith("ctc_"))
					) {
						itemId = undefined;
					}
					knownCallIds.add(normalized.callId);
					if (block.providerMetadata) {
						input.push(videoCallItem(block.providerMetadata, normalized.callId));
						continue;
					}
					if (block.customWireName) {
						const rawInput = typeof block.arguments?.input === "string" ? block.arguments.input : "";
						customCallIds.add(normalized.callId);
						input.push({
							type: "custom_tool_call",
							id: itemId,
							call_id: normalized.callId,
							name: block.customWireName,
							input: rawInput,
						});
						continue;
					}
					input.push({
						type: "function_call",
						id: itemId,
						call_id: normalized.callId,
						name: block.name,
						arguments: JSON.stringify(block.arguments),
					});
				}
			}

			msgIndex++;
			continue;
		}

		if (message.role === "toolResult") {
			const normalized = normalizeResponsesToolCallId(message.toolCallId);
			if (!knownCallIds.has(normalized.callId)) {
				msgIndex++;
				continue;
			}

			const hasImages = message.content.some(block => block.type === "image");
			const providerMetadata = message.providerMetadata;
			if (providerMetadata?.type === "video_metadata" || providerMetadata?.type === "video_read") {
				input.push(videoResultItem(providerMetadata, normalized.callId));
			} else {
				const textOutput = message.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n");
				const outputText = textOutput.length > 0 ? textOutput : hasImages ? "(see attached image)" : "";
				input.push({
					type: customCallIds.has(normalized.callId) ? "custom_tool_call_output" : "function_call_output",
					call_id: normalized.callId,
					output: outputText.toWellFormed(),
				});
			}

			if (hasImages && model.input.includes("image")) {
				const contentBlocks: Array<Record<string, unknown>> = [
					{ type: "input_text", text: "Attached image(s) from tool result:" },
				];
				for (const block of message.content) {
					if (block.type !== "image") continue;
					contentBlocks.push({
						type: "input_image",
						detail: "auto",
						image_url: `data:${block.mimeType};base64,${block.data}`,
					});
				}
				input.push({ type: "message", role: "user", content: contentBlocks });
			}
		}

		msgIndex++;
	}

	return finalizeVideoInput(input, nativeVideo);
}

// ============================================================================
// Endpoint requests
// ============================================================================

type RemoteDispatchOptions = {
	api: Api;
	onProviderDispatch?: StreamOptions["onProviderDispatch"];
};

async function dispatchRemoteRequest(
	options: RemoteDispatchOptions | undefined,
	url: string,
	headers: Headers,
	body: string,
): Promise<ProviderDispatchFinalizer | undefined> {
	if (!options?.onProviderDispatch) return undefined;
	const dispatch: ProviderDispatch = {
		api: options.api,
		url,
		method: "POST",
		headers,
		body,
	};
	return invokeProviderDispatch(options.onProviderDispatch, dispatch);
}

export interface OpenAiRemoteCompactionOptions {
	authCredentialType?: "api_key" | "oauth";
	endpointConfiguration?: EndpointConfiguration;
	sessionId?: string;
	/** Live provider context for Codex inline compaction (system prompt, tools, messages). */
	providerContext?: Context;
	/** User-authored messages selected before serialization for Codex retention. */
	retainedUserMessages?: Message[];
	/** Session turn id parallel to retainedUserMessages. */
	retainedUserTurnIds?: Array<string | undefined>;
	/** Previous Codex replacement history carried into retained-user candidates. */
	previousReplacementHistory?: Array<Record<string, unknown>>;
	/** Session turn id parallel to previousReplacementHistory. */
	previousReplacementHistoryEntryIds?: Array<string | null>;
	/** Session turn ids from previousReplacementHistory whose retained item was shortened. */
	previousReplacementHistoryTruncatedEntryIds?: string[];
	/** Session outbound payload policy applied to the serialized compaction request. */
	onPayload?: SimpleStreamOptions["onPayload"];
	/** Neutral per-send dispatch hook applied immediately before the request is sent. */
	onProviderDispatch?: StreamOptions["onProviderDispatch"];
	/** Reasoning level of the session's ordinary turns; undefined inside the wrapper means thinking is off. */
	turnReasoning?: { level: Effort | undefined };
}

export async function requestOpenAiRemoteCompaction(
	model: Model,
	apiKey: string,
	compactInput: Array<Record<string, unknown>>,
	instructions: string,
	signal?: AbortSignal,
	options?: OpenAiRemoteCompactionOptions,
): Promise<OpenAiRemoteCompactionResponse> {
	assertEndpointConfiguration(options?.endpointConfiguration);
	const endpoint = resolveOpenAiCompactEndpoint(model, options?.authCredentialType, options?.endpointConfiguration);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		Authorization: `Bearer ${apiKey}`,
		...(model.headers ?? {}),
	};

	// OpenAI code backend endpoints require additional auth headers
	if (model.provider === "openai-codex") {
		const accountId = getCodexAccountId(apiKey);
		if (accountId) {
			headers[OPENAI_HEADERS.ACCOUNT_ID] = accountId;
		}
		headers[OPENAI_HEADERS.BETA] = OPENAI_HEADER_VALUES.BETA_RESPONSES;
		headers[OPENAI_HEADERS.ORIGINATOR] = OPENAI_HEADER_VALUES.ORIGINATOR_CODEX;
	}

	if (model.provider === "openai-codex" && options?.providerContext) {
		return requestCodexInlineCompactionWithContext(
			model,
			endpoint,
			headers,
			options.providerContext,
			options,
			signal,
		);
	}

	const finalizedInput = finalizeVideoInput(compactInput, modelSupportsVideoRead(model, endpoint));
	const request: OpenAiRemoteCompactionRequest = {
		model: model.id,
		input: neutralizeResponsesInputControlTokens(
			trimOpenAiCompactInput(
				finalizedInput,
				resolveOpenAiCompactInputBudget(model.contextWindow, model.maxTokens),
				instructions,
			),
		),
		instructions,
	};

	// codex-rs routes `/responses/compact` through `build_responses_request`, so on the
	// ChatGPT Codex backend the instructions ride as a tagged leading input item. The
	// public OpenAI API keeps the documented top-level `instructions` field.
	if (model.provider === "openai-codex") {
		moveCodexInstructionsToInput(request);
		return requestCodexInlineCompaction(model, endpoint, headers, request, signal, options);
	}

	const requestBody = JSON.stringify(request);
	const finalizeDispatch = await dispatchRemoteRequest(
		{ api: model.api, onProviderDispatch: options?.onProviderDispatch },
		endpoint,
		new Headers(headers),
		requestBody,
	);
	finalizeProviderDispatch(finalizeDispatch);
	const response = await fetch(endpoint, {
		method: "POST",
		headers,
		body: requestBody,
		signal,
		...(options?.onProviderDispatch ? { redirect: "error" as const } : {}),
	});

	if (!response.ok) {
		throw new Error(`Remote compaction failed (${response.status} ${response.statusText})`);
	}

	const data = (await response.json()) as { output?: unknown } | undefined;
	if (!Array.isArray(data?.output)) {
		throw new Error(`Remote compaction response malformed output (outputType=${typeof data?.output})`);
	}
	const rawOutput = data.output;
	const replacementHistory = rawOutput.filter(
		(item): item is Record<string, unknown> =>
			!!item && typeof item === "object" && shouldKeepOpenAiCompactOutputItem(item as Record<string, unknown>),
	);
	const compactionItem = replacementHistory.findLast((item): item is OpenAiRemoteCompactionItem => {
		if (item.type === "compaction" && typeof item.encrypted_content === "string") return true;
		if (item.type === "compaction_summary") return true;
		return false;
	});
	if (!compactionItem) {
		const outputTypes = rawOutput.map(item =>
			typeof item === "object" && item !== null ? (item as Record<string, unknown>).type : typeof item,
		);
		throw new Error(
			`Remote compaction response missing compaction item (rawOutputLength=${rawOutput.length}, outputTypes=${outputTypes.join(",")}, replacementHistoryLength=${replacementHistory.length})`,
		);
	}
	return { provider: model.provider, replacementHistory, compactionItem };
}

/** Kept user messages share this budget, newest first, as codex-rs `RETAINED_MESSAGE_TOKEN_BUDGET`. */
const CODEX_RETAINED_USER_MESSAGE_TOKEN_BUDGET = 64_000;
export const CODEX_RETAINED_TRUNCATION_MARKER = "[truncated to fit the Codex retained-message budget]";

/**
 * Estimate a retained user item without counting base64 image data as text. Images
 * carry their fixed provider estimate instead of their encoded payload size.
 */
function codexRetainedItemCost(item: Record<string, unknown>): number {
	const content = item.content;
	let images = 0;
	const stripped = Array.isArray(content)
		? content.map(part => {
				if (!part || typeof part !== "object") return part;
				const record = part as Record<string, unknown>;
				if (record.type !== "input_image") return record;
				images++;
				return typeof record.image_url === "string" ? { ...record, image_url: "" } : record;
			})
		: content;
	return Math.ceil(JSON.stringify({ ...item, content: stripped }).length / 4) + images * IMAGE_TOKEN_ESTIMATE;
}

function codexRetainedSafePrefix(text: string, maxCodeUnits: number): string {
	if (maxCodeUnits <= 0) return "";
	if (text.length <= maxCodeUnits) return text;
	let end = maxCodeUnits;
	const last = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
	return text.slice(0, end);
}

function codexRetainedTruncatedItem(
	item: Record<string, unknown>,
	keepTextCodeUnits: number,
): Record<string, unknown> | undefined {
	const content = item.content;
	if (!Array.isArray(content)) return undefined;
	const textIndices: number[] = [];
	let totalTextLength = 0;
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "input_text" && typeof record.text === "string") {
			textIndices.push(index);
			totalTextLength += record.text.length;
		}
	}
	if (textIndices.length === 0 || totalTextLength === 0) return undefined;

	const clampedKeep = Math.max(0, Math.min(keepTextCodeUnits, totalTextLength));
	const slices = new Map<number, string>();
	let remaining = clampedKeep;
	for (const index of textIndices) {
		const text = (content[index] as Record<string, unknown>).text as string;
		if (remaining <= 0) {
			slices.set(index, "");
			continue;
		}
		const take = Math.min(text.length, remaining);
		slices.set(index, codexRetainedSafePrefix(text, take));
		remaining -= take;
	}
	let markerTarget = -1;
	for (let index = textIndices.length - 1; index >= 0; index--) {
		const partIndex = textIndices[index]!;
		if ((slices.get(partIndex) ?? "").length > 0) {
			markerTarget = partIndex;
			break;
		}
	}
	if (markerTarget < 0) markerTarget = textIndices[0]!;

	const nextContent: unknown[] = [];
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!part || typeof part !== "object") {
			nextContent.push(part);
			continue;
		}
		const record = part as Record<string, unknown>;
		if (record.type !== "input_text" || typeof record.text !== "string") {
			nextContent.push(record);
			continue;
		}
		let text = slices.get(index) ?? "";
		if (index === markerTarget) {
			text = text.length > 0 ? `${text}\n${CODEX_RETAINED_TRUNCATION_MARKER}` : CODEX_RETAINED_TRUNCATION_MARKER;
		}
		if (text.length === 0) continue;
		nextContent.push({ ...record, text });
	}
	return { ...item, content: nextContent };
}

function shortenCodexRetainedItem(
	item: Record<string, unknown>,
	maxTokens: number,
): Record<string, unknown> | undefined {
	const content = item.content;
	if (!Array.isArray(content)) return undefined;
	let totalTextLength = 0;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "input_text" && typeof record.text === "string") {
			totalTextLength += record.text.length;
		}
	}
	if (totalTextLength === 0) return undefined;
	const minimal = codexRetainedTruncatedItem(item, 0);
	if (!minimal || codexRetainedItemCost(minimal) > maxTokens) return undefined;
	let low = 0;
	let high = totalTextLength;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const candidate = codexRetainedTruncatedItem(item, mid);
		if (candidate && codexRetainedItemCost(candidate) <= maxTokens) low = mid;
		else high = mid - 1;
	}
	return codexRetainedTruncatedItem(item, low);
}

/**
 * The user messages a Codex inline compaction keeps beside its checkpoint. The backend returns the
 * checkpoint alone, so the replacement history is rebuilt here as codex-rs does: the user's own
 * messages, newest first within the budget, in their original order, followed by the checkpoint.
 */
function retainCodexCompactionUserMessages(candidates: CodexRetainedCandidate[]): {
	history: Array<Record<string, unknown>>;
	entryIds: Array<string | null>;
	truncatedEntryIds: string[];
} {
	const retained: CodexRetainedCandidate[] = [];
	let tokens = 0;
	for (let index = candidates.length - 1; index >= 0; index--) {
		if (tokens >= CODEX_RETAINED_USER_MESSAGE_TOKEN_BUDGET) break;
		const candidate = candidates[index];
		if (!candidate) continue;
		const item = candidate.item;
		if (item?.type !== "message" || !shouldKeepOpenAiCompactOutputUserMessage(item)) continue;
		const remaining = CODEX_RETAINED_USER_MESSAGE_TOKEN_BUDGET - tokens;
		const itemTokens = codexRetainedItemCost(item);
		if (itemTokens <= remaining) {
			tokens += itemTokens;
			retained.push(candidate);
			continue;
		}
		const shortened = shortenCodexRetainedItem(item, remaining);
		if (!shortened) continue;
		// Replay reconciles shortened turns by session entry id. Without one, persisting
		// the shortened copy would replay beside the full kept turn.
		if (candidate.entryId === undefined) continue;
		tokens += codexRetainedItemCost(shortened);
		retained.push({ ...candidate, item: shortened, truncated: true });
	}
	retained.reverse();
	return {
		history: retained.map(candidate => candidate.item),
		entryIds: retained.map(candidate => candidate.entryId ?? null),
		truncatedEntryIds: [
			...new Set(
				retained
					.filter(candidate => candidate.truncated === true && candidate.entryId !== undefined)
					.map(candidate => candidate.entryId as string),
			),
		],
	};
}

type CodexCompactionStreamEvent = {
	type?: string;
	item?: Record<string, unknown>;
	response?: { status?: string; error?: { code?: string; message?: string } | null };
	error?: { code?: string; message?: string };
	message?: string;
};

type CodexRetainedCandidate = {
	item: Record<string, unknown>;
	entryId?: string;
	fromPrevious?: true;
	truncated?: true;
};

function normalizeCodexPayloadItem(item: Record<string, unknown>): Record<string, unknown> {
	return item.type === undefined && typeof item.role === "string" ? { type: "message", ...item } : item;
}

function codexPayloadItemKey(item: Record<string, unknown>): string {
	return JSON.stringify(normalizeCodexPayloadItem(item));
}

/**
 * Rebuild retained-user provenance from the final validated outbound input. A payload
 * policy rewrite is persisted as sent; entry ids survive only when the rewritten item
 * maps back to its source turn unambiguously. A removed retained turn fails closed so
 * stale pre-hook content cannot be replayed from preserveData.
 */
function resolveFinalCodexRetainedCandidates(
	preInput: Array<Record<string, unknown>>,
	finalInput: Array<Record<string, unknown>>,
	candidates: CodexRetainedCandidate[],
): CodexRetainedCandidate[] {
	const preProvenance: Array<CodexRetainedCandidate | undefined> = new Array(preInput.length);
	const unmatchedCandidates: CodexRetainedCandidate[] = [];
	const usedCandidates = new Set<number>();
	// Map candidates to outbound input items as an order-preserving alignment. Repeated user turns
	// can share identical content across the previous replacement history and new turns; matching
	// greedily with new candidates first swaps their entry ids, so maximize matched turns first
	// (breaking ties toward new turns) and keep their relative order.
	const preKeys = preInput.map(item => (item ? codexPayloadItemKey(item) : ""));
	const candidateKeys = candidates.map(candidate => codexPayloadItemKey(candidate.item));
	const tieWeight = candidates.length + 1;
	const alignmentWork = preInput.length * candidates.length;
	if (alignmentWork <= 250_000) {
		const best: number[][] = Array.from({ length: preInput.length + 1 }, () =>
			new Array<number>(candidates.length + 1).fill(0),
		);
		for (let preIndex = preInput.length - 1; preIndex >= 0; preIndex--) {
			const item = preInput[preIndex];
			for (let candidateIndex = candidates.length - 1; candidateIndex >= 0; candidateIndex--) {
				let score = Math.max(best[preIndex + 1]![candidateIndex]!, best[preIndex]![candidateIndex + 1]!);
				if (item && item.type !== "compaction_trigger" && candidateKeys[candidateIndex] === preKeys[preIndex]) {
					const gain = tieWeight + (candidates[candidateIndex]!.fromPrevious ? 0 : 1);
					score = Math.max(score, gain + best[preIndex + 1]![candidateIndex + 1]!);
				}
				best[preIndex]![candidateIndex] = score;
			}
		}
		let inputCursor = 0;
		let candidateCursor = 0;
		while (inputCursor < preInput.length && candidateCursor < candidates.length) {
			const item = preInput[inputCursor];
			const candidate = candidates[candidateCursor]!;
			if (
				item &&
				item.type !== "compaction_trigger" &&
				candidateKeys[candidateCursor] === preKeys[inputCursor] &&
				tieWeight + (candidate.fromPrevious ? 0 : 1) + best[inputCursor + 1]![candidateCursor + 1]! ===
					best[inputCursor]![candidateCursor]!
			) {
				usedCandidates.add(candidateCursor);
				preProvenance[inputCursor] = candidate;
				inputCursor++;
				candidateCursor++;
				continue;
			}
			if (best[inputCursor]![candidateCursor]! === best[inputCursor + 1]![candidateCursor]!) {
				inputCursor++;
			} else {
				candidateCursor++;
			}
		}
	} else {
		// Bounded fallback for large histories: match each candidate to the next equal pre-hook
		// item in order, preserving repeated-turn identity without a quadratic matrix.
		const positionsByKey = new Map<string, number[]>();
		for (let preIndex = 0; preIndex < preInput.length; preIndex++) {
			const item = preInput[preIndex];
			if (!item || item.type === "compaction_trigger") continue;
			const positions = positionsByKey.get(preKeys[preIndex]!);
			if (positions) positions.push(preIndex);
			else positionsByKey.set(preKeys[preIndex]!, [preIndex]);
		}
		const nextPositionByKey = new Map<string, number>();
		let cursor = 0;
		for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
			const key = candidateKeys[candidateIndex]!;
			const positions = positionsByKey.get(key);
			if (!positions) continue;
			let pointer = nextPositionByKey.get(key) ?? 0;
			while (pointer < positions.length && positions[pointer]! < cursor) pointer++;
			const preIndex = positions[pointer];
			if (preIndex === undefined) continue;
			nextPositionByKey.set(key, pointer + 1);
			usedCandidates.add(candidateIndex);
			preProvenance[preIndex] = candidates[candidateIndex]!;
			cursor = preIndex + 1;
		}
	}
	for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
		if (!usedCandidates.has(candidateIndex)) unmatchedCandidates.push(candidates[candidateIndex]!);
	}
	const finalToPre = new Array<number | undefined>(finalInput.length);
	const usedPre = new Set<number>();
	const exactAnchors: Array<{ finalIndex: number; preIndex: number }> = [];
	const prePositionsByKey = new Map<string, number[]>();
	for (let preIndex = 0; preIndex < preInput.length; preIndex++) {
		const item = preInput[preIndex];
		if (!item || item.type === "compaction_trigger") continue;
		const positions = prePositionsByKey.get(preKeys[preIndex]!);
		if (positions) positions.push(preIndex);
		else prePositionsByKey.set(preKeys[preIndex]!, [preIndex]);
	}
	const nextPrePositionByKey = new Map<string, number>();
	for (let finalIndex = 0; finalIndex < finalInput.length; finalIndex++) {
		const item = finalInput[finalIndex];
		if (!item || item.type === "compaction_trigger") continue;
		const key = codexPayloadItemKey(item);
		const positions = prePositionsByKey.get(key);
		if (!positions) continue;
		const pointer = nextPrePositionByKey.get(key) ?? 0;
		const preIndex = positions[pointer];
		if (preIndex === undefined) continue;
		nextPrePositionByKey.set(key, pointer + 1);
		usedPre.add(preIndex);
		finalToPre[finalIndex] = preIndex;
		exactAnchors.push({ finalIndex, preIndex });
	}
	const anchorsMonotonic = exactAnchors.every(
		(anchor, index) => index === 0 || anchor.preIndex > exactAnchors[index - 1]!.preIndex,
	);
	if (anchorsMonotonic) {
		// Only a single rewritten item between exact anchors is an unambiguous 1:1 mapping.
		// Larger unmatched gaps may be reordered rewrites, so leave them unmapped and fail closed.
		const pairUnambiguousGap = (preStart: number, preEnd: number, finalStart: number, finalEnd: number) => {
			const unmatchedPre: number[] = [];
			for (let preIndex = preStart; preIndex < preEnd; preIndex++) {
				if (preInput[preIndex]?.type !== "compaction_trigger" && !usedPre.has(preIndex))
					unmatchedPre.push(preIndex);
			}
			const unmatchedFinal: number[] = [];
			for (let finalIndex = finalStart; finalIndex < finalEnd; finalIndex++) {
				if (finalToPre[finalIndex] === undefined && finalInput[finalIndex]?.type !== "compaction_trigger") {
					unmatchedFinal.push(finalIndex);
				}
			}
			if (unmatchedPre.length === 1 && unmatchedFinal.length === 1) {
				finalToPre[unmatchedFinal[0]!] = unmatchedPre[0];
			}
		};
		let previousPre = -1;
		let previousFinal = -1;
		for (const anchor of exactAnchors) {
			pairUnambiguousGap(previousPre + 1, anchor.preIndex, previousFinal + 1, anchor.finalIndex);
			previousPre = anchor.preIndex;
			previousFinal = anchor.finalIndex;
		}
		pairUnambiguousGap(previousPre + 1, preInput.length, previousFinal + 1, finalInput.length);
	}
	const mappedPre = new Set<number>();
	const finalCandidates: CodexRetainedCandidate[] = [];
	for (let finalIndex = 0; finalIndex < finalInput.length; finalIndex++) {
		const preIndex = finalToPre[finalIndex];
		if (preIndex === undefined) continue;
		mappedPre.add(preIndex);
		const provenance = preProvenance[preIndex];
		if (!provenance) continue;
		const item = finalInput[finalIndex];
		if (!item) continue;
		finalCandidates.push({
			item: normalizeCodexPayloadItem(item),
			...(provenance.entryId ? { entryId: provenance.entryId } : {}),
			...(provenance.truncated ? { truncated: true } : {}),
		});
	}
	for (let preIndex = 0; preIndex < preInput.length; preIndex++) {
		if (!preProvenance[preIndex] || mappedPre.has(preIndex)) continue;
		if (preInput[preIndex]?.type === "compaction_trigger") continue;
		throw new Error(
			"Codex compaction payload replacement removed a retained user turn; refusing to persist stale replay history",
		);
	}
	const seenEntryIds = new Set<string>();
	const result: CodexRetainedCandidate[] = [];
	for (const candidate of [...unmatchedCandidates, ...finalCandidates]) {
		if (candidate.entryId) {
			if (seenEntryIds.has(candidate.entryId)) continue;
			seenEntryIds.add(candidate.entryId);
		}
		result.push(candidate);
	}
	return result;
}

async function serializeCodexRetainedUserMessages(
	model: Model<"openai-codex-responses">,
	messages: Message[],
	sessionId: string | undefined,
	entryIds?: Array<string | undefined>,
): Promise<CodexRetainedCandidate[]> {
	const { buildTransformedCodexRequestBody } = await import("@gajae-code/ai/providers/openai-codex-responses");
	const serializerOptions = sessionId ? { sessionId } : undefined;
	const candidates: CodexRetainedCandidate[] = [];
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const message = stripCompactionMessageAudio(messages[messageIndex]);
		const entryId = entryIds?.[messageIndex];
		const body = await buildTransformedCodexRequestBody(model, { messages: [message] }, serializerOptions);
		if (Array.isArray(body.input)) {
			const sanitizedInput = filterResponsesAudio(body.input as unknown as Array<Record<string, unknown>>, false);
			for (const item of sanitizedInput) {
				const normalized =
					item.type === undefined && typeof item.role === "string" ? { type: "message", ...item } : item;
				candidates.push(entryId ? { item: normalized, entryId } : { item: normalized });
			}
		}
	}
	return candidates;
}

async function resolveCodexRetainedCandidates(
	model: Model,
	fallbackInput: Array<Record<string, unknown>>,
	options: OpenAiRemoteCompactionOptions | undefined,
): Promise<CodexRetainedCandidate[]> {
	if (!options?.retainedUserMessages) {
		return fallbackInput.map(item => ({ item }));
	}
	const serialized = await serializeCodexRetainedUserMessages(
		model as Model<"openai-codex-responses">,
		options.retainedUserMessages,
		options.sessionId,
		options.retainedUserTurnIds,
	);
	const previous = options.previousReplacementHistory ?? [];
	const previousEntryIds = options.previousReplacementHistoryEntryIds ?? [];
	const previousTruncatedEntryIds = new Set(options.previousReplacementHistoryTruncatedEntryIds ?? []);
	const sanitizedPrevious = filterResponsesAudio(previous, false);
	const previousCandidates = sanitizedPrevious.map((item, index): CodexRetainedCandidate => {
		const entryId = previousEntryIds[index];
		if (typeof entryId !== "string") return { item, fromPrevious: true };
		return {
			item,
			entryId,
			fromPrevious: true,
			...(previousTruncatedEntryIds.has(entryId) ? { truncated: true } : {}),
		};
	});
	const seenEntryIds = new Set(previousEntryIds.filter((entryId): entryId is string => typeof entryId === "string"));
	const deduped = serialized.filter(candidate => {
		if (!candidate.entryId) return true;
		if (seenEntryIds.has(candidate.entryId)) return false;
		seenEntryIds.add(candidate.entryId);
		return true;
	});
	return [...previousCandidates, ...deduped];
}

/**
 * Resolve the Codex reasoning effort the ordinary turn in this session sends.
 * Matches `resolveOpenAiReasoningEffort` in the stream mapper: off/unset and
 * non-reasoning models omit `reasoning`; a supported level (including
 * persistent) is sent as-is; an unsupported level throws like a turn would.
 * Without session turn reasoning the maintenance level applies, as on Anthropic.
 */
function resolveCodexCompactionReasoning(
	model: Model,
	turnReasoning: OpenAiRemoteCompactionOptions["turnReasoning"],
): Effort | undefined {
	if (!turnReasoning) return clampThinkingLevelForModel(model, Effort.High);
	const level = turnReasoning.level;
	if (level === undefined || !model.reasoning) return undefined;
	return requireSupportedEffort(model, level);
}

/**
 * Compact on the ChatGPT Codex backend using a live provider context serialized through the same
 * request path as a normal turn, so the checkpoint sees the agent's real system prompt and tools.
 */
async function requestCodexInlineCompactionWithContext(
	model: Model,
	endpoint: string,
	headers: Record<string, string>,
	providerContext: Context,
	options: OpenAiRemoteCompactionOptions,
	signal: AbortSignal | undefined,
): Promise<OpenAiRemoteCompactionResponse> {
	const { buildTransformedCodexRequestBody } = await import("@gajae-code/ai/providers/openai-codex-responses");
	const codexModel = model as Model<"openai-codex-responses">;
	const reasoning = resolveCodexCompactionReasoning(model, options.turnReasoning);
	const serializerOptions = {
		...(options.sessionId ? { sessionId: options.sessionId } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
	};
	// Keep sampled frames and private audio out of portable checkpoint history and HTML exports.
	const sanitizedProviderContext: Context = {
		...providerContext,
		messages: providerContext.messages.map(stripCompactionMessageAudio),
		tools: providerContext.tools?.filter(tool => tool.name !== "video_read"),
	};
	const transformedBody = await buildTransformedCodexRequestBody(
		codexModel,
		sanitizedProviderContext,
		serializerOptions,
	);
	const toolChars = transformedBody.tools ? JSON.stringify(transformedBody.tools).length : 0;
	const input = trimOpenAiCompactInput(
		filterResponsesAudio(transformedBody.input as unknown as Array<Record<string, unknown>>, false),
		resolveOpenAiCompactInputBudget(model.contextWindow, model.maxTokens),
		"",
		toolChars,
	);
	const retainedCandidates = await resolveCodexRetainedCandidates(model, input, options);
	const body = {
		...transformedBody,
		input: [...input, { type: "compaction_trigger" }],
		stream: true,
		store: false,
	};
	return streamCodexInlineCompaction(model, endpoint, headers, body, signal, retainedCandidates, options.onPayload, {
		api: model.api,
		onProviderDispatch: options.onProviderDispatch,
	});
}

/**
 * Compact on the ChatGPT Codex backend: stream the history with a trailing `compaction_trigger`
 * item and take the single `compaction` item the response returns.
 */
async function requestCodexInlineCompaction(
	model: Model,
	endpoint: string,
	headers: Record<string, string>,
	request: OpenAiRemoteCompactionRequest,
	signal: AbortSignal | undefined,
	options?: OpenAiRemoteCompactionOptions,
): Promise<OpenAiRemoteCompactionResponse> {
	const retainedCandidates = await resolveCodexRetainedCandidates(model, request.input, options);
	const codexModel = model as Model<"openai-codex-responses">;
	const reasoning = resolveCodexCompactionReasoning(model, options?.turnReasoning);
	// Reuse the request transformer only as the reasoning-config source; the history items keep
	// their existing signature metadata instead of being re-filtered through the live-turn path.
	const reasoningProbe = await transformRequestBody({ model: request.model, input: [] }, codexModel, {
		reasoningEffort: reasoning,
		reasoningSummary: "auto",
	});
	const body: Record<string, unknown> = {
		...request,
		input: [...request.input, { type: "compaction_trigger" }],
		stream: true,
		store: false,
	};
	if (reasoningProbe.reasoning !== undefined) body.reasoning = reasoningProbe.reasoning;
	if (reasoningProbe.tools !== undefined) body.tools = reasoningProbe.tools;
	return streamCodexInlineCompaction(model, endpoint, headers, body, signal, retainedCandidates, options?.onPayload, {
		api: model.api,
		onProviderDispatch: options?.onProviderDispatch,
	});
}

/**
 * A replacement payload must still be a usable inline compaction request. Rejecting an
 * invalid rewrite fails into the local summary instead of POSTing the unfiltered body.
 */
function validateCodexCompactionRequestBody(payload: unknown): Record<string, unknown> {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("Codex compaction payload replacement must be an object");
	}
	const body = payload as Record<string, unknown>;
	if (typeof body.model !== "string" || body.model.length === 0) {
		throw new Error("Codex compaction payload replacement is missing model");
	}
	if (body.stream !== true || body.store !== false) {
		throw new Error("Codex compaction payload replacement changed the streaming request envelope");
	}
	if (!Array.isArray(body.input)) {
		throw new Error("Codex compaction payload replacement is missing input");
	}
	const trigger = body.input.at(-1) as Record<string, unknown> | undefined;
	if (!trigger || typeof trigger !== "object" || trigger.type !== "compaction_trigger") {
		throw new Error("Codex compaction payload replacement is missing the compaction trigger");
	}
	return body;
}

const CODEX_COMPACTION_MAX_RETRIES = 2;
const CODEX_COMPACTION_RETRY_BASE_DELAY_MS = 500;
const CODEX_COMPACTION_RETRY_MAX_DELAY_MS = 5_000;
const CODEX_CONTEXT_OVERFLOW_CODES = new Set([
	"context_length_exceeded",
	"request_too_large",
	"context_window_exceeded",
]);

type CodexCompactionAttemptFailure = Error & {
	status?: number;
	codexCompactionRetryable?: boolean;
	codexCompactionRetryAfterMs?: number;
};

function codexCompactionFailure(
	message: string,
	retryable?: boolean,
	retryAfterMs?: number,
): CodexCompactionAttemptFailure {
	const error = new Error(message) as CodexCompactionAttemptFailure;
	if (retryable !== undefined) error.codexCompactionRetryable = retryable;
	if (retryAfterMs !== undefined) error.codexCompactionRetryAfterMs = retryAfterMs;
	return error;
}

function isCodexCompactionContextOverflowEvent(event: Record<string, unknown>): boolean {
	const response = event.response as { error?: { code?: unknown; type?: unknown } } | undefined;
	const error = (event.error as { code?: unknown; type?: unknown } | undefined) ?? response?.error;
	const rawCode =
		typeof error?.code === "string"
			? error.code
			: typeof error?.type === "string"
				? error.type
				: typeof event.code === "string"
					? event.code
					: "";
	return CODEX_CONTEXT_OVERFLOW_CODES.has(rawCode.toLowerCase());
}

function isCodexCompactionEventRetryable(event: Record<string, unknown>): boolean {
	if (isCodexCompactionContextOverflowEvent(event)) return false;
	const { classifyCodexFailureEventRetryable } =
		require("@gajae-code/ai/providers/openai-codex-responses") as typeof OpenAICodexResponsesProvider;
	return classifyCodexFailureEventRetryable(event);
}

function isCodexCompactionCallerCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
	if (signal?.aborted) return true;
	return error instanceof Error && error.name === "AbortError";
}

function isRetryableCodexCompactionFailure(error: unknown, signal: AbortSignal | undefined): boolean {
	if (isCodexCompactionCallerCancellation(error, signal)) return false;
	if (isLocalDispatchRefusalError(error)) return false;
	const failure = error as CodexCompactionAttemptFailure;
	if (failure?.codexCompactionRetryable !== undefined) return failure.codexCompactionRetryable;
	return isRetryableError(error);
}

async function waitForCodexCompactionRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	if (delayMs <= 0) {
		if (signal?.aborted) throw signal.reason ?? new DOMException("Compaction cancelled", "AbortError");
		return;
	}
	try {
		if (signal) await scheduler.wait(delayMs, { signal });
		else await scheduler.wait(delayMs);
	} catch (error) {
		throw signal?.aborted ? (signal.reason ?? error) : error;
	}
}

async function runCodexInlineCompactionAttempt(
	model: Model,
	endpoint: string,
	headers: Record<string, string>,
	outboundBody: Record<string, unknown>,
	signal: AbortSignal | undefined,
	finalRetainedCandidates: CodexRetainedCandidate[],
	dispatchOptions?: RemoteDispatchOptions,
): Promise<OpenAiRemoteCompactionResponse> {
	const requestAbortController = new AbortController();
	const requestSignal = signal
		? AbortSignal.any([signal, requestAbortController.signal])
		: requestAbortController.signal;
	const idleTimeoutMs = getOpenAIStreamIdleTimeoutMs(model.provider, model.id);
	try {
		const requestBody = JSON.stringify(outboundBody);
		const finalizeDispatch = await dispatchRemoteRequest(
			dispatchOptions,
			endpoint,
			new Headers(headers),
			requestBody,
		);
		finalizeProviderDispatch(finalizeDispatch);
		const response = await fetch(endpoint, {
			method: "POST",
			headers,
			body: requestBody,
			signal: requestSignal,
			...(dispatchOptions?.onProviderDispatch ? { redirect: "error" as const } : {}),
		});
		if (!response.ok) {
			const retryAfterMs = getRetryAfterMsFromHeaders(response.headers);
			const shouldRetryHeader = getShouldRetryFromHeaders(response.headers);
			const failure = codexCompactionFailure(`Remote compaction failed (${response.status} ${response.statusText})`);
			failure.status = response.status;
			failure.codexCompactionRetryable = shouldRetryHeader === false ? false : isRetryableError(failure);
			if (retryAfterMs !== undefined) failure.codexCompactionRetryAfterMs = retryAfterMs;
			void response.body?.cancel().catch(() => undefined);
			throw failure;
		}
		if (!response.body) throw codexCompactionFailure("Remote compaction response has no body", false);

		const outputTypes: string[] = [];
		let compactionItem: OpenAiRemoteCompactionItem | undefined;
		let completed = false;
		const events = iterateWithIdleTimeout(readSseJson<CodexCompactionStreamEvent>(response.body, requestSignal), {
			idleTimeoutMs,
			firstItemTimeoutMs: getStreamFirstEventTimeoutMs(idleTimeoutMs),
			firstItemErrorMessage: "Remote compaction stream timed out while waiting for the first event",
			errorMessage: "Remote compaction stream stalled while waiting for the next event",
			onIdle: () => requestAbortController.abort(),
			onFirstItemTimeout: () => requestAbortController.abort(),
			// A caller cancellation surfaces as its abort reason, not as a stream that ended early.
			abortSignal: signal,
		});
		for await (const event of events) {
			if (event.type === "response.output_item.done" && event.item) {
				const type = typeof event.item.type === "string" ? event.item.type : typeof event.item.type;
				outputTypes.push(type);
				if (type === "compaction" && typeof event.item.encrypted_content === "string") {
					compactionItem = event.item as OpenAiRemoteCompactionItem;
				}
			} else if (event.type === "response.completed" || event.type === "response.done") {
				// The Codex transport treats both as the terminal success event, but the envelope can still
				// report an unsuccessful status; that checkpoint must not replace the kept messages.
				const status = event.response?.status;
				if (status === "failed" || status === "cancelled" || status === "incomplete") {
					const error = event.response?.error;
					throw codexCompactionFailure(
						`Remote compaction failed (${error?.code ?? status}: ${error?.message ?? event.type})`,
						isCodexCompactionEventRetryable(event as unknown as Record<string, unknown>),
					);
				}
				completed = true;
				break;
			} else if (
				event.type === "response.failed" ||
				event.type === "response.incomplete" ||
				event.type === "error"
			) {
				const error = event.response?.error ?? event.error;
				const detail = error?.message ?? event.message ?? event.type;
				throw codexCompactionFailure(
					`Remote compaction failed (${error?.code ?? event.type}: ${detail})`,
					isCodexCompactionEventRetryable(event as unknown as Record<string, unknown>),
				);
			}
		}
		if (!completed) {
			throw codexCompactionFailure("Remote compaction stream ended before response.completed", true);
		}
		if (!compactionItem) {
			throw codexCompactionFailure(
				`Remote compaction response missing compaction item (rawOutputLength=${outputTypes.length}, outputTypes=${outputTypes.join(",")}, replacementHistoryLength=0)`,
				false,
			);
		}
		const retained = retainCodexCompactionUserMessages(finalRetainedCandidates);
		// Persist an explicit provenance vector whenever a user turn is retained, including
		// unknown (null) ids, so replay never treats a current vector's unknowns as legacy
		// content-matched entries.
		const retainedUserEntryIds = retained.entryIds.length > 0 ? [...retained.entryIds, null] : undefined;
		return {
			provider: model.provider,
			replacementHistory: [...retained.history, compactionItem],
			compactionItem,
			...(retainedUserEntryIds ? { retainedUserEntryIds } : {}),
			...(retained.truncatedEntryIds.length > 0
				? { truncatedRetainedUserEntryIds: retained.truncatedEntryIds }
				: {}),
		};
	} catch (error) {
		requestAbortController.abort();
		throw error;
	}
}

async function streamCodexInlineCompaction(
	model: Model,
	endpoint: string,
	headers: Record<string, string>,
	body: Record<string, unknown>,
	signal: AbortSignal | undefined,
	retainedCandidates: CodexRetainedCandidate[],
	onPayload?: SimpleStreamOptions["onPayload"],
	dispatchOptions?: RemoteDispatchOptions,
): Promise<OpenAiRemoteCompactionResponse> {
	// The stream is bounded by the same first-event and idle windows as the Codex transport, so a
	// stalled body fails into the local-summary fallback instead of holding compaction open.
	// Snapshot the original input before invoking the payload hook. Legacy handlers may mutate
	// the body in place, so reconciling against the mutated body would lose the pre-hook
	// candidates and persist content the final outbound request no longer contains.
	const preInput = structuredClone(
		(body.input as Array<Record<string, unknown>>).filter(item => item.type !== "compaction_trigger"),
	);
	const replacedBody = onPayload ? await onPayload(body, model, undefined, signal) : undefined;
	const validatedBody = validateCodexCompactionRequestBody(replacedBody ?? body);
	const outboundBody: Record<string, unknown> = {
		...validatedBody,
		input: finalizeVideoInput(validatedBody.input as Array<Record<string, unknown>>, false),
	};
	const finalInput = (outboundBody.input as Array<Record<string, unknown>>).filter(
		item => item.type !== "compaction_trigger",
	);
	const finalRetainedCandidates = resolveFinalCodexRetainedCandidates(preInput, finalInput, retainedCandidates);
	const requestHeaders = { ...headers, accept: "text/event-stream" };

	let attempt = 0;
	while (true) {
		try {
			return await runCodexInlineCompactionAttempt(
				model,
				endpoint,
				requestHeaders,
				outboundBody,
				signal,
				finalRetainedCandidates,
				dispatchOptions,
			);
		} catch (error) {
			if (attempt >= CODEX_COMPACTION_MAX_RETRIES || !isRetryableCodexCompactionFailure(error, signal)) {
				throw error;
			}
			const retryAfterMs = (error as CodexCompactionAttemptFailure).codexCompactionRetryAfterMs;
			const delayMs =
				retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
					? Math.min(Math.max(0, retryAfterMs), CODEX_COMPACTION_RETRY_MAX_DELAY_MS)
					: CODEX_COMPACTION_RETRY_BASE_DELAY_MS * (attempt + 1);
			await waitForCodexCompactionRetry(delayMs, signal);
			attempt += 1;
		}
	}
}

export async function requestRemoteCompaction(
	endpoint: string,
	request: RemoteCompactionRequest,
	signal?: AbortSignal,
	dispatchOptions?: RemoteDispatchOptions,
): Promise<RemoteCompactionResponse> {
	// The prompt embeds the serialized transcript, which can carry leaked Harmony
	// control-token markers (e.g. `<|channel|>analysis`) from model output; a
	// gpt-5.6-backed summarization endpoint rejects those with `Request blocked`.
	const sanitizedRequest: RemoteCompactionRequest = {
		systemPrompt: neutralizeReservedControlTokens(request.systemPrompt),
		prompt: neutralizeReservedControlTokens(request.prompt),
		...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
	};
	const genericHeaders = { "content-type": "application/json" };
	const genericBody = JSON.stringify(sanitizedRequest);
	const finalizeDispatch = await dispatchRemoteRequest(
		dispatchOptions,
		endpoint,
		new Headers(genericHeaders),
		genericBody,
	);
	finalizeProviderDispatch(finalizeDispatch);
	const response = await fetch(endpoint, {
		method: "POST",
		headers: genericHeaders,
		body: genericBody,
		signal,
		...(dispatchOptions?.onProviderDispatch ? { redirect: "error" as const } : {}),
	});

	if (!response.ok) {
		throw new Error(`Remote compaction failed (${response.status} ${response.statusText})`);
	}

	const data = (await response.json()) as RemoteCompactionResponse | undefined;
	if (!data || typeof data.summary !== "string") {
		throw new Error("Remote compaction response missing summary");
	}

	return data;
}
