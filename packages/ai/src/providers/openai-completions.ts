import { randomUUID } from "node:crypto";
import { scheduler } from "node:timers/promises";
import {
	$credentialEnv,
	assertEndpointConfiguration,
	type EndpointConfiguration,
	extractHttpStatusFromError,
	logger,
	readEndpointConfiguration,
} from "@gajae-code/utils";
import OpenAI, { APIConnectionTimeoutError, type ClientOptions as OpenAIClientOptions } from "openai";
import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPart,
	ChatCompletionContentPartImage,
	ChatCompletionContentPartText,
	ChatCompletionMessageParam,
	ChatCompletionToolChoiceOption,
	ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions";
import packageJson from "../../package.json" with { type: "json" };
import {
	isProviderSafetyStopAdapterInvocation,
	mintProviderSafetyStop,
	PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
} from "../adapter-internals/provider-safety-stop";
import {
	type Effort,
	getMiniMaxThinkingMode,
	getSupportedEfforts,
	isGroqCompoundReasoningUnsupported,
	modelSupportsReasoningControl,
	modelUsesSampledVideoFrames,
	requireSupportedEffort,
	type StandardEffort,
} from "../model-thinking";
import { calculateCost } from "../models";
import { getEnvApiKey } from "../stream";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type FetchImpl,
	type Message,
	type MessageAttribution,
	type Model,
	modelSupportsUltrafastTier,
	type OpenAICompat,
	type ProviderSessionState,
	parseResolvedServiceTier,
	type RepetitionGuardOptions,
	resolveServiceTier,
	type ServiceTier,
	type StopReason,
	type StreamFunction,
	type StreamOptions,
	shouldSendServiceTier,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolChoice,
	type ToolResultMessage,
} from "../types";
import { normalizeSystemPrompts, sanitizeJsonStrings } from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	EMPTY_RESPONSE_PROVIDER_CODE,
	INVALID_TOOL_CALL_ERROR_CODE,
	transportFailureFacts,
} from "../utils/fallback-transport";
import { toFirepassWireModelId, toFireworksWireModelId } from "../utils/fireworks-model-id";
import {
	type CapturedHttpErrorResponse,
	finalizeErrorMessage,
	type RawHttpRequestDump,
	rewriteCopilotError,
	wrapFetchForAuthorizationObservation,
} from "../utils/http-inspector";
import {
	FirstEventTimeoutError,
	getOpenAIStreamIdleTimeoutMs,
	getProviderFirstEventTimeoutFallbackMs,
	getStreamFirstEventTimeoutMs,
	iterateWithIdleTimeout,
	resolveOpenAISdkRequestTimeoutMs,
} from "../utils/idle-iterator";
import { INTENT_FIELD, LEGACY_INTENT_FIELD } from "../utils/intent-field";
import {
	INTENT_TOOL_PARAMETER,
	isIntentPseudoToolName,
	isMissingToolName,
	offeredToolIdentityNames,
	repairAssistantMessageIntentPseudoToolCalls,
	repairIntentPseudoToolCallList,
	resolveSubmittedToolDeclarations,
	type SubmittedToolDeclaration,
	stripToolNamespace,
} from "../utils/intent-pseudo-call";
import {
	attachUnicodeEscapeEvidence,
	captureUnicodeEscapeEvidence,
	isCompleteJson,
	parseStreamingJson,
	shouldRefreshStreamingPartialJson,
} from "../utils/json-parse";
import { resolveProviderFetch } from "../utils/loopback-transport";
import { parseGitHubCopilotApiKey } from "../utils/oauth/github-copilot";
import { getKimiCommonHeaders } from "../utils/oauth/kimi";
import { markLocalDispatchRefusal, wrapFetchForProviderDispatch } from "../utils/provider-dispatch";
import { notifyProviderResponse } from "../utils/provider-response";
import { callWithCopilotModelRetry } from "../utils/retry";
import { resolveRetryBudget } from "../utils/retry-budget";
import {
	adaptSchemaForStrict,
	areJsonValuesEqual,
	flattenToolRootCombinators,
	NO_STRICT,
	toolWireSchema,
} from "../utils/schema";
import { wrapFetchForSseDebug } from "../utils/sse-debug";
import {
	DEFAULT_REPETITION_THRESHOLD,
	REPETITION_GUARD_ERROR_CODE,
	REPETITION_GUARD_STOP_MESSAGE,
	StreamRepetitionGuard,
	type StreamRepetitionTrip,
} from "../utils/stream-repetition-guard";
import { GEMINI_HEADER_RUNAWAY_ERROR_CODE, GeminiHeaderRunDetector, isGeminiModel } from "../utils/thinking-loop";
import {
	advanceMarkdownQuoteState,
	DsmlToolCallHealer,
	type HealedToolCall,
	initialMarkdownQuoteState,
	isMarkdownQuoted,
	type MarkdownQuoteState,
	modelMayLeakKimiToolCalls,
	ToolCallHealer,
} from "../utils/tool-call-healing";
import { isForcedToolChoice, mapToOpenAICompletionsToolChoice } from "../utils/tool-choice";
import {
	isForcedToolChoiceUnsupportedError,
	markToolChoiceIncapability,
	requestedToolChoiceLevel,
	resolveToolChoice,
} from "../utils/tool-choice-capability";
import { ToolFenceStripper } from "../utils/tool-fence-strip";
import { COMPOSER_EDIT_DISCIPLINE_PROMPT, isComposerHarnessModel } from "./composer-discipline";
import { mergeDashScopeTokenPlanHeaders } from "./dashscope-token-plan-headers";
import {
	buildCopilotDynamicHeaders,
	hasCopilotVisionInput,
	resolveGitHubCopilotBaseUrl,
} from "./github-copilot-headers";
import {
	appendQueryToRequest,
	appendUrlPath,
	buildRequestUrl,
	hasQueryParameter,
	resolveOpenAIProviderBaseUrl,
	splitBaseUrlQuery,
} from "./openai-base-url";
import { wrapOpenAIFetchForBoundedRateLimits } from "./openai-bounded-rate-limits";
import { detectOpenAICompat, type ResolvedOpenAICompat, resolveOpenAICompat } from "./openai-completions-compat";
import { createOpenAIProviderClient } from "./openai-provider-client";
import {
	applyOpenAIRequestTransformBody,
	applyOpenAIRequestTransformHeaders,
	wrapFetchForOpenAIRequestTransform,
} from "./openai-request-transform";
import { createInitialResponsesAssistantMessage } from "./openai-responses-shared";
import {
	applyOpenCodeGoSessionHeader,
	resolveOpenCodeGoSessionId,
	wrapFetchForOpenCodeGoSession,
} from "./opencode-go-session";
import { transformMessages } from "./transform-messages";
import { joinTextWithImagePlaceholder, NON_VISION_IMAGE_PLACEHOLDER } from "./vision-guard";

type OpenAICompletionsQuery = string;

/** Test seam: the provider base URL as resolved from trusted env. */
export function resolveOpenAICompletionsBaseUrlForTest(
	baseUrl: string | undefined,
	authCredentialType: "api_key" | "oauth" | undefined,
	endpointConfiguration?: EndpointConfiguration,
): string {
	return resolveOpenAIProviderBaseUrl(baseUrl, authCredentialType, endpointConfiguration);
}

/**
 * Normalize tool call ID for Mistral.
 * Mistral requires tool IDs to be exactly 9 alphanumeric characters (a-z, A-Z, 0-9).
 */
function normalizeMistralToolId(id: string, isMistral: boolean): string {
	if (!isMistral) return id;
	// Remove non-alphanumeric characters
	let normalized = id.replace(/[^a-zA-Z0-9]/g, "");
	// Mistral requires exactly 9 characters
	if (normalized.length < 9) {
		// Pad with deterministic characters based on original ID to ensure matching
		const padding = "ABCDEFGHI";
		normalized = normalized + padding.slice(0, 9 - normalized.length);
	} else if (normalized.length > 9) {
		normalized = normalized.slice(0, 9);
	}
	return normalized;
}

/**
 * Normalize OpenAI-compatible streaming `delta.content` into plain text.
 *
 * Most providers stream `delta.content` as a string, but some (notably Mistral
 * Medium 3.5 / `mistral-medium-2604`) return an array of typed content parts
 * — e.g. `[{ type: "text", text: "Hello" }]`. Without normalization those
 * parts get string-coerced via `text += array`, producing the literal
 * `[object Object]` sequences observed in issue #911.
 *
 * Returns the joined text. Non-text parts and unknown shapes are skipped so
 * we never emit JS object sigils as visible output.
 */
function normalizeStreamingContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		let out = "";
		for (const part of content) {
			if (typeof part === "string") {
				out += part;
			} else if (part && typeof part === "object") {
				const obj = part as { type?: unknown; text?: unknown };
				if ((obj.type === undefined || obj.type === "text") && typeof obj.text === "string") {
					out += obj.text;
				}
			}
		}
		return out;
	}
	if (content && typeof content === "object") {
		const obj = content as { type?: unknown; text?: unknown };
		if ((obj.type === undefined || obj.type === "text") && typeof obj.text === "string") {
			return obj.text;
		}
	}
	return "";
}

function serializeToolArguments(value: unknown): string {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		try {
			return JSON.stringify(sanitizeJsonStrings(value));
		} catch {
			return "{}";
		}
	}

	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length === 0) return "{}";
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return JSON.stringify(sanitizeJsonStrings(parsed));
			}
		} catch {}
		return "{}";
	}

	return "{}";
}

/**
 * Check if conversation messages contain tool calls or tool results.
 * This is needed because Anthropic (via proxy) requires the tools param
 * to be present when messages include tool_calls or tool role messages.
 */
function hasToolHistory(messages: Message[]): boolean {
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			return true;
		}
		if (msg.role === "assistant") {
			if (msg.content.some(block => block.type === "toolCall")) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Identify "real progress" stream chunks vs. keepalives, role-only preambles,
 * and empty `{choices:[]}` no-ops emitted by some OpenAI-compatible endpoints.
 * Without this filter, every keepalive resets `iterateWithIdleTimeout`'s
 * deadline, so a provider that streams nothing but pings keeps the watchdog
 * asleep indefinitely — observed against z.ai/GLM via OpenRouter where a
 * subagent stalled for hours with no error surfaced.
 *
 * A chunk counts as progress when it carries terminal usage, a finish reason,
 * or any model-produced delta (content / tool calls / reasoning / refusal).
 * Role-only `delta: { role: "assistant" }` preambles do NOT count; we want the
 * (longer) first-event timeout to keep governing until real output appears.
 */
export function isOpenAICompletionsProgressChunk(chunk: unknown): boolean {
	if (!chunk || typeof chunk !== "object") return false;
	const record = chunk as {
		usage?: unknown;
		choices?: ReadonlyArray<{
			finish_reason?: unknown;
			usage?: unknown;
			delta?: {
				content?: unknown;
				tool_calls?: unknown;
				reasoning?: unknown;
				reasoning_content?: unknown;
				reasoning_text?: unknown;
				refusal?: unknown;
			};
		}>;
	};
	if (record.usage) return true;
	const choice = Array.isArray(record.choices) ? record.choices[0] : undefined;
	if (!choice) return false;
	if (choice.finish_reason) return true;
	if (choice.usage) return true;
	const delta = choice.delta;
	if (!delta) return false;
	const content = delta.content;
	if (typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0) return true;
	if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
	if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return true;
	if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true;
	if (typeof delta.reasoning_text === "string" && delta.reasoning_text.length > 0) return true;
	if (typeof delta.refusal === "string" && delta.refusal.length > 0) return true;
	return false;
}

export interface OpenAICompletionsOptions extends StreamOptions {
	toolChoice?: ToolChoice;
	reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Force-disable reasoning where supported, or request the lowest effort on generic effort endpoints. */
	disableReasoning?: boolean;
	serviceTier?: ServiceTier;
	/**
	 * Runaway-repetition guard thresholds, per stream channel. A number sets the
	 * consecutive-repeat threshold; `false` disables the channel's guard.
	 * Defaults: thinking = DEFAULT_REPETITION_THRESHOLD, text = false — visible
	 * output is a deliverable and intentional repetition there (logs, fixtures,
	 * tables, generated code) must survive byte for byte (#5627).
	 */
	repetitionGuard?: RepetitionGuardOptions;
}

type OpenAICompletionsParams = Omit<OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, "reasoning_effort"> & {
	top_k?: number;
	min_p?: number;
	repetition_penalty?: number;
	thinking?: { type: "enabled" | "disabled" | "adaptive" };
	enable_thinking?: boolean;
	chat_template_kwargs?: { enable_thinking: boolean };
	reasoning?: { effort?: string } | { enabled: false };
	reasoning_effort?: OpenAICompletionsOptions["reasoning"] | "none";
	provider?: OpenAICompat["openRouterRouting"];
	providerOptions?: { gateway?: { only?: string[]; order?: string[] } };
};

type AppliedToolStrictMode = "mixed" | "all_strict" | "none";
type ToolStrictModeOverride = Exclude<ResolvedOpenAICompat["toolStrictMode"], "mixed"> | undefined;

type BuiltOpenAICompletionTools = {
	tools: OpenAI.Chat.Completions.ChatCompletionTool[];
	toolStrictMode: AppliedToolStrictMode;
};

const OPENAI_COMPLETIONS_PROVIDER_SESSION_STATE_PREFIX = "openai-completions:";

type OpenAICompletionsProviderSessionState = ProviderSessionState & {
	strictToolsDisabled: boolean;
};

function createOpenAICompletionsProviderSessionState(): OpenAICompletionsProviderSessionState {
	const state: OpenAICompletionsProviderSessionState = {
		strictToolsDisabled: false,
		close: () => {
			state.strictToolsDisabled = false;
		},
	};
	return state;
}

function getOpenAICompletionsProviderSessionState(
	model: Model<"openai-completions">,
	baseUrl: string | undefined,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): OpenAICompletionsProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const key = `${OPENAI_COMPLETIONS_PROVIDER_SESSION_STATE_PREFIX}${model.provider}:${baseUrl ?? ""}:${model.id}`;
	const existing = providerSessionState.get(key) as OpenAICompletionsProviderSessionState | undefined;
	if (existing) return existing;
	const created = createOpenAICompletionsProviderSessionState();
	providerSessionState.set(key, created);
	return created;
}

function isOpenRouterAnthropicModel(model: Model<"openai-completions">): boolean {
	return model.provider === "openrouter" && model.id.toLowerCase().startsWith("anthropic/");
}

function isCompiledGrammarTooLargeStrictError(
	error: unknown,
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
): boolean {
	const status = extractHttpStatusFromError(error) ?? capturedErrorResponse?.status;
	if (status !== 400) return false;
	const messageParts = [error instanceof Error ? error.message : undefined, capturedErrorResponse?.bodyText]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n");
	return (
		/invalid_request_error/i.test(messageParts) &&
		/compiled grammar/i.test(messageParts) &&
		/too large/i.test(messageParts)
	);
}
function hasContentFilterSafetyCode(capturedErrorResponse: CapturedHttpErrorResponse | undefined): boolean {
	const bodyJson = capturedErrorResponse?.bodyJson;
	if (typeof bodyJson !== "object" || bodyJson === null || Array.isArray(bodyJson)) return false;
	if (Reflect.get(bodyJson, "code") === "content_filter") return true;

	const error = Reflect.get(bodyJson, "error");
	return (
		typeof error === "object" &&
		error !== null &&
		!Array.isArray(error) &&
		Reflect.get(error, "code") === "content_filter"
	);
}

// LIMITATION: The think tag parser uses naive string matching for <think>/<thinking> tags.
// If MiniMax models output these literal strings in code blocks, XML examples, or explanations,
// they will be incorrectly consumed as thinking delimiters, truncating visible output.
// A streaming parser with arbitrary chunk boundaries cannot reliably detect code block context.
// This is acceptable because: (1) only enabled for minimax-code providers, (2) MiniMax models
// use these tags as their actual thinking format, and (3) false positives are rare in practice.
const MINIMAX_THINK_OPEN_TAGS = ["<think>", "<thinking>"] as const;
const MINIMAX_THINK_CLOSE_TAGS = ["</think>", "</thinking>"] as const;

function findFirstTag(text: string, tags: readonly string[]): { index: number; tag: string } | undefined {
	let earliestIndex = Number.POSITIVE_INFINITY;
	let earliestTag: string | undefined;
	for (const tag of tags) {
		const index = text.indexOf(tag);
		if (index !== -1 && index < earliestIndex) {
			earliestIndex = index;
			earliestTag = tag;
		}
	}
	if (!earliestTag) return undefined;
	return { index: earliestIndex, tag: earliestTag };
}

/**
 * Whether DSML recovery is inside a function-calls wrapper. The recovery parser does not see
 * Markdown quoting, so inside a wrapper a quote must not exempt a marker from the leak check.
 */
interface DsmlWrapperState {
	open: boolean;
	/** A trailing `<` that may begin a wrapper tag completed by the next chunk. */
	tail: string;
}

const DSML_WRAPPER_TAG = /<(\/?)(?:｜DSML｜|\|DSML\|)\s*(?:tool_)?calls(?:\s[^>]*)?>/g;

function advanceDsmlWrapperState(state: DsmlWrapperState, text: string): DsmlWrapperState {
	const scan = state.tail + text;
	let open = state.open;
	let end = 0;
	for (const match of scan.matchAll(DSML_WRAPPER_TAG)) {
		open = match[1] !== "/";
		end = match.index + match[0].length;
	}
	const lastOpen = scan.lastIndexOf("<");
	const pending = lastOpen >= end ? scan.slice(lastOpen) : "";
	return { open, tail: pending.length <= 64 && !pending.includes(">") ? pending : "" };
}

function getTrailingPartialTag(text: string, tags: readonly string[]): string {
	let maxLength = 0;
	for (const tag of tags) {
		const maxCandidateLength = Math.min(tag.length - 1, text.length);
		for (let length = maxCandidateLength; length > 0; length--) {
			if (text.endsWith(tag.slice(0, length))) {
				if (length > maxLength) maxLength = length;
				break;
			}
		}
	}
	if (maxLength === 0) return "";
	return text.slice(-maxLength);
}

// DeepSeek models leak chat-template special tokens (e.g. `<｜tool_calls_begin｜>`,
// `<｜DSML｜tool_calls｜>`) into visible `content` deltas when hosted behind providers
// (such as NVIDIA NIM) that don't strip them server-side. The structured `tool_calls`
// payload is still emitted correctly — we only need to filter the leaked markers from
// user-visible text. Tokens use either fullwidth pipes (｜, U+FF5C) or ASCII pipes.
// Body is restricted to identifier-like chars (with the DeepSeek tokenizer's `▁`),
// capped at a sane length to avoid swallowing legitimate angle-bracket text.
const DEEPSEEK_SPECIAL_TOKEN_REGEX = /<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>/g;
const DEEPSEEK_SPECIAL_TOKEN_AT_START_REGEX = /^\s*<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>/;
const DEEPSEEK_SPECIAL_TOKEN_AT_END_REGEX = /<(?:｜|\|)[A-Za-z0-9_.｜|▁]{1,64}(?:｜|\|)>\s*$/;
const DEEPSEEK_OPEN_DELIMS = ["<｜", "<|"] as const;

function stripDeepseekSpecialTokens(text: string): string {
	const stripped = text.replace(DEEPSEEK_SPECIAL_TOKEN_REGEX, "");
	if (stripped === text) return text;

	let normalized = stripped;
	if (DEEPSEEK_SPECIAL_TOKEN_AT_START_REGEX.test(text)) normalized = normalized.replace(/^\s+/u, "");
	if (DEEPSEEK_SPECIAL_TOKEN_AT_END_REGEX.test(text)) normalized = normalized.replace(/\s+$/u, "");
	return normalized;
}

// Find any trailing partial `<｜...` (or `<|...`) that has not yet been closed by a
// matching `｜>`/`|>`, so it can be held back until the next chunk arrives. A solo
// trailing `<` is also held in case it is the start of a new token.
function getTrailingPartialDeepseekToken(text: string): string {
	let bestIdx = -1;
	for (const delim of DEEPSEEK_OPEN_DELIMS) {
		const idx = text.lastIndexOf(delim);
		if (idx > bestIdx) bestIdx = idx;
	}
	if (bestIdx === -1) {
		return text.endsWith("<") ? "<" : "";
	}
	const tail = text.slice(bestIdx);
	if (tail.includes("｜>") || tail.includes("|>")) return "";
	// Cap the held-back length so a stray `<｜` in normal prose can't grow unboundedly.
	if (tail.length > 256) return "";
	return tail;
}

const OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI completions stream timed out while waiting for the first event";
const OPENAI_COMPLETIONS_EMPTY_RESPONSE_MESSAGE = "Provider returned an empty response with zero token usage";
const OPENAI_COMPLETIONS_NETWORK_ERROR_RETRY_MAX_RETRIES = 3;
const OPENAI_COMPLETIONS_NETWORK_ERROR_RETRY_BASE_DELAY_MS = 2000;

// A tripped repetition guard stops *emitting* immediately, so the user-visible
// symptom is already fixed at the trip. Aborting the stream right then would
// also drop `tool_calls` frames a provider emits *after* the repeats, losing a
// valid invocation (#5627). The stream is drained for a bounded window instead;
// the only thing the abort still buys is not burning provider budget, and that
// can wait this long.
const REPETITION_DRAIN_MAX_CHUNKS = 64;
const REPETITION_DRAIN_MAX_MS = 2_000;
// A tool call whose accumulated arguments are not yet complete JSON is worth
// waiting longer for — but not forever, or a call whose arguments never
// complete would hold the stream open for the rest of the turn's budget.
const REPETITION_DRAIN_PENDING_TOOL_MAX_CHUNKS = 256;
const REPETITION_DRAIN_PENDING_TOOL_MAX_MS = 8_000;

function hasReplayUnsafeOpenAICompletionsDelta(chunk: ChatCompletionChunk): boolean {
	const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
	const delta = choice?.delta;
	if (!delta) return false;
	if (typeof delta.refusal === "string" && delta.refusal.length > 0) return true;
	if (normalizeStreamingContentText(delta.content).length > 0) return true;
	if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
	return ["reasoning_content", "reasoning", "reasoning_text"].some(field => {
		const value = (delta as Record<string, unknown>)[field];
		return typeof value === "string" && value.length > 0;
	});
}

function hasNetworkErrorFinishReason(chunk: ChatCompletionChunk): boolean {
	const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
	return (choice?.finish_reason as string | null | undefined) === "network_error";
}

function isEmptyOpenAICompletionsResponse(
	output: AssistantMessage,
	hasExplicitUsageReport: boolean,
	hasNonzeroUsageEvidence: boolean,
): boolean {
	return (
		hasExplicitUsageReport &&
		!hasNonzeroUsageEvidence &&
		output.stopReason === "stop" &&
		output.content.length === 0 &&
		output.usage.input === 0 &&
		output.usage.output === 0 &&
		output.usage.cacheRead === 0 &&
		output.usage.cacheWrite === 0 &&
		output.usage.totalTokens === 0
	);
}

export const streamOpenAICompletions: StreamFunction<"openai-completions"> = (
	model: Model<"openai-completions">,
	context: Context,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	assertEndpointConfiguration(options?.endpointConfiguration);
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;
		let streamConnected = false;
		let getCapturedErrorResponse: (() => CapturedHttpErrorResponse | undefined) | undefined;

		const output: AssistantMessage = createInitialResponsesAssistantMessage(model.api, model.provider, model.id);
		let rawRequestDump: RawHttpRequestDump | undefined;
		let dispatchedAuthorization: string | undefined;
		let expectedCredentialAuthorization: string | undefined;
		let observedDispatch = false;
		const abortTracker = createAbortSourceTracker(options?.signal);
		const { requestAbortController, requestSignal } = abortTracker;

		// Declared outside the try so the catch block — which is where the abort
		// below lands — can tell a runaway-repetition stop from a transport error.
		let repetitionTrip: (StreamRepetitionTrip & { channel: "text" | "thinking" }) | undefined;
		// Drain-window bookkeeping: when the trip happened, and how many chunks have
		// been consumed since. Both are only meaningful once `repetitionTrip` is set.
		let repetitionTrippedAt: number | undefined;
		let repetitionDrainedChunks = 0;
		// Set immediately before the guard's own abort and nowhere else. The catch
		// block must be able to tell OUR abort from a provider stall or a transport
		// failure that merely happened to land inside the drain window: `repetitionTrip`
		// alone is true for all three, and using it there discarded the real
		// timeout/transport facts and flipped the retry classification (#5627 review r4).
		let repetitionSelfAbort = false;
		// Gemini reasoning-summary header runaway detector (Gemini models only).
		const isGemini = isGeminiModel(model.id);
		const geminiHeaderRunDetector = isGemini ? new GeminiHeaderRunDetector() : null;
		let geminiHeaderRunawaySelfAbort = false;
		const finalizeRepetitionGuardStop = (): void => {
			if (!repetitionTrip) return;
			// `error`, not `aborted`: this is a provider-side failure we detected
			// locally, and `aborted` is the wire for *client cancellation* — the
			// auth gateway maps it to 499/`request_aborted` and telemetry counts it
			// as a user cancel, so borrowing it misreports the turn (#5627). No new
			// StopReason variant: the union is switched on exhaustively everywhere.
			// `errorCode` stays the bounded classifier for *why* (#5624).
			output.stopReason = "error";
			output.errorCode = REPETITION_GUARD_ERROR_CODE;
			// A fixed literal, never the observed sample/channel/count: the auth
			// gateway forwards `errorMessage` to API clients on the streaming path,
			// so interpolating here publishes raw model output and feeds it to a
			// keyword classifier that picks HTTP status from message text. The
			// diagnostic detail lives in the `logger.debug` at the trip site
			// instead (#5627 review r5).
			output.errorMessage = REPETITION_GUARD_STOP_MESSAGE;
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			// No `transportFailure`: this is a local decision, not a retryable
			// transport fault, and the agent loop's retry admission keys on that
			// field. The session-layer classifier does not — absent transport facts
			// it defaults to a bounded retry — so it branches on this `errorCode`
			// and treats the trip as terminal instead (#5627). Retrying is pointless
			// anyway: a decode loop is deterministic for the submitted context.
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		};

		try {
			const apiKey = options?.apiKey || getEnvApiKey(model.provider, options?.endpointConfiguration) || "";
			const idleTimeoutMs =
				options?.streamIdleTimeoutMs ??
				getOpenAIStreamIdleTimeoutMs(model.provider, model.id, model.streamIdleTimeoutMs);
			const {
				client,
				copilotPremiumRequests,
				baseUrl,
				requestBaseUrl,
				requestQuery,
				requestHeaders,
				getCapturedErrorResponse: captureErrorResponse,
				clearCapturedErrorResponse,
				expectedAuthorization,
			} = await createClient(
				model,
				context,
				apiKey,
				options?.headers,
				options?.initiatorOverride,
				options?.onSseEvent,
				options?.fetch,
				options?.streamFirstEventTimeoutMs,
				options?.authCredentialType,
				options?.requestMaxRetries,
				options?.sessionId,
				options?.providerSessionId,
				options?.maxRetryDelayMs,
				options?.attemptScope,
				options?.streamIdleTimeoutMs,
				options?.endpointConfiguration,
				authorization => {
					dispatchedAuthorization = authorization;
					observedDispatch = true;
				},
				options?.onProviderDispatch,
				error => abortTracker.abortLocally(error),
			);
			expectedCredentialAuthorization = expectedAuthorization;
			const premiumRequestsTotal = copilotPremiumRequests;
			getCapturedErrorResponse = captureErrorResponse;
			let appliedToolStrictMode: AppliedToolStrictMode = "mixed";
			const providerSessionState = getOpenAICompletionsProviderSessionState(
				model,
				baseUrl,
				options?.providerSessionState,
			);
			let disableStrictTools = providerSessionState?.strictToolsDisabled ?? false;
			let strictFallbackErrorMessage: string | undefined;
			let effectiveServiceTier: ServiceTier | undefined;
			let effectiveToolChoice: unknown; // Captured from buildParams for use in DSML recovery filtering
			let submittedToolNames = new Set<string>();
			let submittedToolDeclarations: SubmittedToolDeclaration[] = [];
			const createCompletionsStream = async (toolStrictModeOverride?: ToolStrictModeOverride) => {
				clearCapturedErrorResponse();
				const effectiveToolStrictModeOverride = disableStrictTools ? "none" : toolStrictModeOverride;
				const {
					params: builtParams,
					toolStrictMode,
					effectiveToolChoice: builtEffectiveToolChoice,
				} = buildParams(model, context, options, baseUrl, effectiveToolStrictModeOverride);
				let params = builtParams;
				appliedToolStrictMode = toolStrictMode;
				const replacementPayload = await options?.onPayload?.(
					params,
					undefined,
					options?.attemptScope,
					options?.signal,
				);
				if (replacementPayload !== undefined) {
					params = replacementPayload as typeof params;
				}
				options?.onPayloadObserved?.(params, undefined, options?.attemptScope, options?.signal);
				effectiveToolChoice = (params as Record<string, unknown>).tool_choice ?? builtEffectiveToolChoice;
				const rawSubmittedTools: unknown[] = Array.isArray(params.tools) ? params.tools : [];
				submittedToolNames = new Set<string>();
				submittedToolDeclarations = [];
				for (const entry of rawSubmittedTools) {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
					const toolRecord = entry as Record<string, unknown>;
					if (toolRecord.type === "custom") {
						if (typeof toolRecord.name === "string" && toolRecord.name.length > 0) {
							submittedToolNames.add(toolRecord.name);
							submittedToolDeclarations.push({ kind: "custom", names: [toolRecord.name] });
						}
						continue;
					}
					const fnRecord =
						toolRecord.function && typeof toolRecord.function === "object" && !Array.isArray(toolRecord.function)
							? (toolRecord.function as Record<string, unknown>)
							: undefined;
					const fnName =
						typeof fnRecord?.name === "string" && fnRecord.name.length > 0 ? fnRecord.name : undefined;
					if (fnName) {
						submittedToolNames.add(fnName);
						submittedToolDeclarations.push({ kind: "function", names: [fnName] });
					} else if (typeof toolRecord.name === "string" && toolRecord.name.length > 0) {
						submittedToolNames.add(toolRecord.name);
						submittedToolDeclarations.push({ kind: "function", names: [toolRecord.name] });
					}
				}
				// Capture the service tier for use in cost calculations
				effectiveServiceTier = (params as Record<string, unknown>).service_tier as ServiceTier | undefined;
				output.serviceTier = parseResolvedServiceTier(effectiveServiceTier);
				rawRequestDump = {
					provider: model.provider,
					api: output.api,
					model: model.id,
					method: "POST",
					url: buildRequestUrl(requestBaseUrl, "chat/completions", requestQuery),
					headers: requestHeaders,
					body: params,
				};
				options?.onStreamCreated?.();
				const { data, response, request_id } = await client.chat.completions
					.create(params as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, { signal: requestSignal })
					.withResponse();
				await notifyProviderResponse(options, response, model, request_id);
				return data;
			};
			let openaiStream: AsyncIterable<ChatCompletionChunk>;
			try {
				openaiStream = await callWithCopilotModelRetry(() => createCompletionsStream(), {
					provider: model.provider,
					signal: requestSignal,
					fallbackManaged: options?.fallbackManaged,
					requestMaxRetries: options?.requestMaxRetries,
					disableProviderRetries: options?.disableProviderRetries,
				});
			} catch (error) {
				const capturedErrorResponse = getCapturedErrorResponse();
				const sentForcedToolChoice = isForcedToolChoice(
					(rawRequestDump?.body as { tool_choice?: unknown } | undefined)?.tool_choice,
				);
				if (
					!options?.fallbackManaged &&
					!options?.disableProviderRetries &&
					firstTokenTime === undefined &&
					isForcedToolChoiceUnsupportedError(error, sentForcedToolChoice)
				) {
					const reason = await finalizeErrorMessage(error, rawRequestDump, capturedErrorResponse);
					markToolChoiceIncapability(model, "auto", reason);
					const resolvedToolChoice = resolveToolChoice(model, options?.toolChoice);
					stream.push({
						type: "toolChoiceIncapability",
						api: model.api,
						provider: model.provider,
						model: model.id,
						requestedLevel: resolvedToolChoice.requestedLevel,
						resolvedLevel: "auto",
						reason,
						registryKey: resolvedToolChoice.registryKey,
					});
					openaiStream = await createCompletionsStream();
				} else if (
					!options?.fallbackManaged &&
					!options?.disableProviderRetries &&
					isOpenRouterAnthropicModel(model) &&
					!disableStrictTools &&
					isCompiledGrammarTooLargeStrictError(error, capturedErrorResponse)
				) {
					strictFallbackErrorMessage = await finalizeErrorMessage(error, rawRequestDump, capturedErrorResponse);
					output.errorMessage = strictFallbackErrorMessage;
					if (providerSessionState) {
						providerSessionState.strictToolsDisabled = true;
					}
					disableStrictTools = true;
					openaiStream = await createCompletionsStream("none");
				} else {
					if (
						options?.fallbackManaged ||
						options?.disableProviderRetries ||
						!shouldRetryWithoutStrictTools(error, capturedErrorResponse, appliedToolStrictMode, context.tools)
					) {
						throw error;
					}
					openaiStream = await createCompletionsStream("none");
				}
			}
			streamConnected = true;
			const firstEventFallbackMs = getProviderFirstEventTimeoutFallbackMs(model.provider);
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs, firstEventFallbackMs);
			if (premiumRequestsTotal !== undefined) {
				output.usage.premiumRequests = premiumRequestsTotal;
			}
			stream.push({ type: "start", partial: output });
			const iterateAttempt = (attemptStream: AsyncIterable<ChatCompletionChunk>) =>
				iterateWithIdleTimeout(attemptStream, {
					firstItemTimeoutMs: firstEventTimeoutMs,
					firstItemErrorMessage: OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE,
					idleTimeoutMs,
					errorMessage: "OpenAI completions stream stalled while waiting for the next event",
					onIdle: () => requestAbortController.abort(),
					onFirstItemTimeout: () => requestAbortController.abort(),
					abortSignal: options?.signal,
					isProgressItem: isOpenAICompletionsProgressChunk,
				});
			const iterateWithNetworkErrorRetry = async function* (): AsyncGenerator<ChatCompletionChunk> {
				let attemptStream = openaiStream;
				let retryAttempt = 0;
				while (true) {
					const replaySafeChunks: ChatCompletionChunk[] = [];
					let replayUnsafe = false;
					let retryNetworkError = false;
					for await (const chunk of iterateAttempt(attemptStream)) {
						if (!replayUnsafe && hasReplayUnsafeOpenAICompletionsDelta(chunk)) {
							replayUnsafe = true;
							for (const bufferedChunk of replaySafeChunks) yield bufferedChunk;
							replaySafeChunks.length = 0;
						}
						if (replayUnsafe) {
							yield chunk;
							continue;
						}
						replaySafeChunks.push(chunk);
						if (
							hasNetworkErrorFinishReason(chunk) &&
							!options?.fallbackManaged &&
							!options?.disableProviderRetries
						) {
							retryNetworkError = true;
							break;
						}
					}

					if (
						!retryNetworkError ||
						abortTracker.wasCallerAbort() ||
						retryAttempt >=
							resolveRetryBudget(options?.streamMaxRetries, OPENAI_COMPLETIONS_NETWORK_ERROR_RETRY_MAX_RETRIES)
					) {
						for (const bufferedChunk of replaySafeChunks) yield bufferedChunk;
						return;
					}

					retryAttempt += 1;
					const delayMs = OPENAI_COMPLETIONS_NETWORK_ERROR_RETRY_BASE_DELAY_MS * 2 ** (retryAttempt - 1);
					if (options?.providerRetryWait) {
						await options.providerRetryWait(delayMs, options.signal);
					} else {
						await scheduler.wait(delayMs, { signal: options?.signal });
					}
					if (abortTracker.wasCallerAbort()) throw new Error("Request was aborted");
					attemptStream = await createCompletionsStream();
					streamConnected = true;
				}
			};

			const parseMiniMaxThinkTags = model.provider === "minimax-code" || model.provider === "minimax-code-cn";
			// Some OpenAI-compatible DeepSeek hosts (including NVIDIA NIM and DeepSeek's
			// native API) leak chat-template tool-call markers in `delta.content` even
			// though tool calls are also surfaced structurally. Strip the leaked markers
			// so users don't see raw `<｜...｜>` tokens.
			const stripDeepseekChatTemplateTokens =
				/deepseek/i.test(model.id) && (model.provider === "nvidia" || model.provider === "deepseek");
			type StreamingToolBlock = ToolCall & { partialArgs: string };
			type OpenAIStreamBlock = TextContent | ThinkingContent | StreamingToolBlock;
			let currentBlock: OpenAIStreamBlock | undefined;
			const toolBlocksByIndex = new Map<number, StreamingToolBlock>();
			const toolBlocksById = new Map<string, StreamingToolBlock>();
			const toolBlockIndices = new WeakMap<StreamingToolBlock, number>();
			const toolBlockLastParsedLength = new WeakMap<StreamingToolBlock, number>();
			const toolBlocksByIdAll = new Map<string, Set<StreamingToolBlock>>();
			const toolBlockIndicesById = new Map<string, Set<number>>();
			let lastToolBlock: StreamingToolBlock | undefined;
			const blockIndex = (block: OpenAIStreamBlock | undefined): number => {
				if (!block) return Math.max(0, output.content.length - 1);
				return output.content.indexOf(block);
			};
			type BlockEvent = Extract<AssistantMessageEvent, { contentIndex: number }>;
			// Only repairable/disposition-uncertain blocks defer their events until
			// end-of-stream repair decides the final call list and content indices.
			// Ordinary structured tool calls keep streaming live.
			const deferredBlockEvents = new Map<
				AssistantMessage["content"][number],
				Array<{ event: BlockEvent; block: AssistantMessage["content"][number] }>
			>();
			const deferredBlocks = new Set<AssistantMessage["content"][number]>();
			const publishedLiveToolBlocks = new Set<ToolCall>();
			const submittedExactToolIdentities = (): Set<string> => {
				const identities = new Set(submittedToolNames);
				for (const tool of context.tools ?? []) {
					const emitted = submittedToolNames.has(tool.name)
						? tool.name
						: tool.customWireName !== undefined && submittedToolNames.has(tool.customWireName)
							? tool.customWireName
							: undefined;
					if (!emitted) continue;
					if (tool.name) identities.add(tool.name);
					identities.add(emitted);
				}
				return identities;
			};
			const normalizeLiveToolName = (name: string): string => {
				if (!name) return name;
				const stripped = stripToolNamespace(name);
				if (stripped === name || stripped.length === 0) return name;
				const exact = submittedExactToolIdentities();
				if (exact.has(name)) return name;
				if (isIntentPseudoToolName(name, INTENT_TOOL_PARAMETER, exact)) return stripped;
				if (exact.has(stripped) || submittedToolNames.has(stripped)) return stripped;
				return name;
			};
			const resolveToolNameFragment = (
				previous: string,
				incoming: string,
			): { name: string; conflict?: "conflicting" | "ambiguous" } => {
				if (!previous) return { name: incoming };
				if (previous === incoming) return { name: previous };
				const exact = submittedExactToolIdentities();
				const combined = previous + incoming;
				if (submittedToolNames.has(combined)) return { name: combined };
				if (submittedToolNames.has(incoming)) {
					// Both the current prefix and the incoming fragment are complete
					// offered names, but concatenating them is not offered. Preserve an
					// explicit conflict state instead of allowing schema inference later.
					if (submittedToolNames.has(previous)) return { name: "", conflict: "conflicting" };
					return { name: incoming };
				}
				for (const offered of submittedToolNames) {
					if (offered !== combined && offered.startsWith(combined)) return { name: combined };
				}
				if (isIntentPseudoToolName(incoming, INTENT_TOOL_PARAMETER, exact)) {
					return submittedToolNames.has(previous) ? { name: "", conflict: "ambiguous" } : { name: previous };
				}
				return { name: incoming };
			};
			const conflictingToolBlocks = new Set<ToolCall>();
			const markToolBlockAmbiguous = (block: StreamingToolBlock): void => {
				block.incompleteArguments = true;
				if (!block.incompleteArgumentsReason) block.incompleteArgumentsReason = "ambiguous";
			};
			const recordToolBlockId = (id: string, block: StreamingToolBlock, index: number | undefined): void => {
				block.id = id;
				toolBlocksById.set(id, block);
				let blocks = toolBlocksByIdAll.get(id);
				if (!blocks) {
					blocks = new Set();
					toolBlocksByIdAll.set(id, blocks);
				}
				blocks.add(block);
				if (index === undefined) return;
				let indices = toolBlockIndicesById.get(id);
				if (!indices) {
					indices = new Set();
					toolBlockIndicesById.set(id, indices);
				}
				const reusedAtDistinctIndex = indices.size > 0 && !indices.has(index);
				indices.add(index);
				if (reusedAtDistinctIndex) {
					for (const implicated of blocks) markToolBlockAmbiguous(implicated);
				}
			};
			const isPotentiallyAmbiguousToolName = (name: string): boolean => {
				if (!name || isMissingToolName(name, INTENT_TOOL_PARAMETER, submittedExactToolIdentities())) return true;
				if (stripToolNamespace(name) !== name) return true;
				for (const offered of submittedToolNames) {
					if (offered !== name && offered.startsWith(name)) return true;
				}
				return false;
			};
			let sawPotentiallyRepairableToolCall = false;
			let dsmlReconciliationActive = false;
			// Tool-call events created in one chunk are held until the chunk is
			// fully processed so a pseudo-call later in the same chunk can still
			// defer the earlier real call before any live event escapes.
			let bufferedChunkToolEvents:
				| Array<{ block: AssistantMessage["content"][number]; event: BlockEvent }>
				| undefined;
			const recordDeferredBlockEvent = (block: AssistantMessage["content"][number], event: BlockEvent): void => {
				let events = deferredBlockEvents.get(block);
				if (!events) {
					events = [];
					deferredBlockEvents.set(block, events);
				}
				events.push({ event, block });
			};
			const deferBlockEvents = (block: AssistantMessage["content"][number] | undefined): void => {
				if (block) deferredBlocks.add(block);
			};
			const publishBlockEvent = (event: BlockEvent): void => {
				const block = output.content[event.contentIndex];
				if (block && deferredBlocks.has(block)) {
					recordDeferredBlockEvent(block, event);
				} else if (
					block &&
					block.type === "toolCall" &&
					bufferedChunkToolEvents &&
					!publishedLiveToolBlocks.has(block)
				) {
					bufferedChunkToolEvents.push({ block, event });
				} else {
					stream.push(event);
					if (block?.type === "toolCall") publishedLiveToolBlocks.add(block);
				}
			};
			const finishCurrentBlock = (block: AssistantMessage["content"][number] | undefined): void => {
				if (!block) return;
				const contentIndex = blockIndex(block as OpenAIStreamBlock);
				if (contentIndex < 0) return;
				if (block.type === "text") {
					publishBlockEvent({ type: "text_end", contentIndex, content: block.text, partial: output });
					return;
				}
				if (block.type === "thinking") {
					publishBlockEvent({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
					return;
				}
				const toolBlock = block as ToolCall & { partialArgs?: string };
				if (!("partialArgs" in toolBlock)) return;
				toolBlock.arguments = parseStreamingJson(toolBlock.partialArgs ?? "");
				captureUnicodeEscapeEvidence(toolBlock, toolBlock.partialArgs ?? "");
				delete toolBlock.partialArgs;
				toolBlockLastParsedLength.delete(toolBlock as StreamingToolBlock);
				publishBlockEvent({ type: "toolcall_end", contentIndex, toolCall: toolBlock, partial: output });
			};
			const appendText = (message: AssistantMessage, text: string): void => {
				if (currentBlock?.type !== "text") {
					finishCurrentBlock(currentBlock);
					currentBlock = { type: "text", text: "" };
					message.content.push(currentBlock);
					if (sawPotentiallyRepairableToolCall || dsmlReconciliationActive) deferBlockEvents(currentBlock);
					publishBlockEvent({ type: "text_start", contentIndex: blockIndex(currentBlock), partial: message });
				}
				currentBlock.text += text;
				publishBlockEvent({
					type: "text_delta",
					contentIndex: blockIndex(currentBlock),
					delta: text,
					partial: message,
				});
			};
			const appendThinking = (message: AssistantMessage, thinking: string, signature?: string): void => {
				if (
					currentBlock?.type !== "thinking" ||
					(signature !== undefined && currentBlock.thinkingSignature !== signature)
				) {
					finishCurrentBlock(currentBlock);
					currentBlock = { type: "thinking", thinking: "", thinkingSignature: signature };
					message.content.push(currentBlock);
					if (sawPotentiallyRepairableToolCall || dsmlReconciliationActive) deferBlockEvents(currentBlock);
					publishBlockEvent({
						type: "thinking_start",
						contentIndex: blockIndex(currentBlock),
						partial: message,
					});
				}
				if (signature !== undefined && !currentBlock.thinkingSignature) {
					currentBlock.thinkingSignature = signature;
				}
				currentBlock.thinking += thinking;
				publishBlockEvent({
					type: "thinking_delta",
					contentIndex: blockIndex(currentBlock),
					delta: thinking,
					partial: message,
				});
			};

			let taggedTextBuffer = "";
			let insideTaggedThinking = false;
			// One guard per channel: interleaving visible text and reasoning through
			// a single instance would splice unrelated tokens into the same window.
			// Tool-call frames are never fed through either guard.
			//
			// A disabled channel gets no guard at all rather than a lenient one, so
			// it is structurally impossible for it to set `repetitionTrip`. Visible
			// text is disabled by default: a decode loop there is not the reported
			// failure (#5624 was reasoning-channel), and truncating deliverable
			// output — a log dump, a fixture, a table — corrupts the answer (#5627).
			const createRepetitionGuard = (
				setting: number | false | undefined,
				fallback: number | false,
			): StreamRepetitionGuard | undefined => {
				const threshold = setting ?? fallback;
				return threshold === false ? undefined : new StreamRepetitionGuard({ threshold });
			};
			const textRepetitionGuard = createRepetitionGuard(options?.repetitionGuard?.text, false);
			const thinkingRepetitionGuard = createRepetitionGuard(
				options?.repetitionGuard?.thinking,
				DEFAULT_REPETITION_THRESHOLD,
			);
			const noteRepetitionTrip = (guard: StreamRepetitionGuard, channel: "text" | "thinking") => {
				// `takeTrip()` latches once per guard; this latches once per request,
				// so the drain window below opens exactly once no matter which
				// channel loops.
				if (repetitionTrip) return;
				const trip = guard.takeTrip();
				if (!trip) return;
				repetitionTrip = { ...trip, channel };
				// The repeated unit is never logged. `logger`'s default transport is a
				// rotating file under `~/.gjc/logs` and `makeLogFormat` JSON-stringifies
				// every metadata key verbatim — no redaction — so a sample would persist
				// raw model output to disk and carry it into log rotation, support
				// bundles and backups. If the loop swallowed a secret or a private
				// fragment of the prompt, that is where it would land (#5627 review r6).
				//
				// Only bounded metadata the model cannot control the *content* of goes
				// out: an id, two enums and two counts. `sampleLength` is deliberately a
				// number, not a hash — a hash of a short secret is a probe oracle and
				// buys nothing for debugging a decode loop. `trip.sample` itself stays on
				// the in-memory trip for callers; this is only the logging contract.
				//
				// Separately, `errorMessage` stays a fixed literal because the gateway
				// forwards it to API clients (#5627 review r5). Both hold at once.
				logger.debug("openai-completions: repetition guard tripped", {
					model: model.id,
					channel,
					kind: trip.kind,
					repeats: trip.repeats,
					sampleLength: trip.sample.length,
				});
				// Deliberately no abort here — see the REPETITION_DRAIN_* constants.
				// The main loop closes the window once late tool-call frames have had
				// their chance to land.
				repetitionTrippedAt = Date.now();
				repetitionDrainedChunks = 0;
			};
			/**
			 * Closes the post-trip drain window. Called once per consumed chunk after
			 * that chunk is fully processed, so the frames it carried are finalized
			 * before the stream is cut.
			 */
			const maybeAbortAfterRepetitionDrain = (): void => {
				if (repetitionTrippedAt === undefined || requestSignal.aborted) return;
				// Reuses the `stopReason === "length"` truncation check below: an open
				// tool call whose `partialArgs` will not parse is still mid-flight.
				const toolCallPending =
					currentBlock?.type === "toolCall" &&
					!isCompleteJson((currentBlock as { partialArgs?: string }).partialArgs);
				const maxChunks = toolCallPending ? REPETITION_DRAIN_PENDING_TOOL_MAX_CHUNKS : REPETITION_DRAIN_MAX_CHUNKS;
				const maxMs = toolCallPending ? REPETITION_DRAIN_PENDING_TOOL_MAX_MS : REPETITION_DRAIN_MAX_MS;
				if (repetitionDrainedChunks >= maxChunks || Date.now() - repetitionTrippedAt >= maxMs) {
					repetitionSelfAbort = true;
					requestAbortController.abort();
				}
			};

			// Reasoning-channel only — a fence token in visible prose must survive
			// as text (CHANGELOG.md:1094), and the Kimi healer must not see this
			// channel at all or its holdback buffer corrupts.
			const thinkingFenceStripper = new ToolFenceStripper();
			let lastThinkingSignature: string | undefined;

			/** Returns the portion safe to emit — the whole chunk when the channel is unguarded. */
			const feedRepetitionGuard = (
				guard: StreamRepetitionGuard | undefined,
				text: string,
				channel: "text" | "thinking",
			): string => {
				if (!guard) return text;
				const emit = guard.feed(text);
				noteRepetitionTrip(guard, channel);
				return emit;
			};

			const appendTextDelta = (text: string) => {
				if (!text) return;
				if (!firstTokenTime) firstTokenTime = Date.now();
				const emit = feedRepetitionGuard(textRepetitionGuard, text, "text");
				if (emit) appendText(output, emit);
			};
			const emitThinkingText = (thinking: string, signature?: string) => {
				if (!thinking) return;
				const emit = feedRepetitionGuard(thinkingRepetitionGuard, thinking, "thinking");
				if (emit) appendThinking(output, emit, signature);
			};
			const appendThinkingDelta = (thinking: string, signature?: string) => {
				if (!thinking) return;
				if (!firstTokenTime) firstTokenTime = Date.now();
				lastThinkingSignature = signature;
				emitThinkingText(thinkingFenceStripper.feed(thinking), signature);
			};

			const flushTaggedTextBuffer = () => {
				while (taggedTextBuffer.length > 0) {
					if (insideTaggedThinking) {
						const closingTag = findFirstTag(taggedTextBuffer, MINIMAX_THINK_CLOSE_TAGS);
						if (closingTag) {
							appendThinkingDelta(taggedTextBuffer.slice(0, closingTag.index));
							taggedTextBuffer = taggedTextBuffer.slice(closingTag.index + closingTag.tag.length);
							insideTaggedThinking = false;
							continue;
						}

						const trailingPartialTag = getTrailingPartialTag(taggedTextBuffer, MINIMAX_THINK_CLOSE_TAGS);
						const flushLength = taggedTextBuffer.length - trailingPartialTag.length;
						appendThinkingDelta(taggedTextBuffer.slice(0, flushLength));
						taggedTextBuffer = trailingPartialTag;
						break;
					}

					const openingTag = findFirstTag(taggedTextBuffer, MINIMAX_THINK_OPEN_TAGS);
					if (openingTag) {
						appendTextDelta(taggedTextBuffer.slice(0, openingTag.index));
						taggedTextBuffer = taggedTextBuffer.slice(openingTag.index + openingTag.tag.length);
						insideTaggedThinking = true;
						continue;
					}

					const trailingPartialTag = getTrailingPartialTag(taggedTextBuffer, MINIMAX_THINK_OPEN_TAGS);
					const flushLength = taggedTextBuffer.length - trailingPartialTag.length;
					appendTextDelta(taggedTextBuffer.slice(0, flushLength));
					taggedTextBuffer = trailingPartialTag;
					break;
				}
			};

			let deepseekStripBuffer = "";
			const flushDeepseekStripBuffer = (final: boolean): void => {
				if (deepseekStripBuffer.length === 0) return;
				let flushable: string;
				if (final) {
					flushable = deepseekStripBuffer;
					deepseekStripBuffer = "";
				} else {
					const trailing = getTrailingPartialDeepseekToken(deepseekStripBuffer);
					flushable = deepseekStripBuffer.slice(0, deepseekStripBuffer.length - trailing.length);
					deepseekStripBuffer = trailing;
				}
				const stripped = stripDeepseekSpecialTokens(flushable);
				if (stripped && (stripped === flushable || stripped.trim().length > 0)) appendTextDelta(stripped);
			};

			// DeepSeek behind OpenAI-compatible hosts (observed on Venice and OpenCode Go)
			// can emit an argument label as a wrapperless invocation. This is not a
			// tool name and must never enter the DSML recovery parser.
			const malformedDsmlTags = [INTENT_FIELD, LEGACY_INTENT_FIELD].flatMap(field => [
				`<｜DSML｜ invoke name="${field}" string="true">`,
				`<|DSML| invoke name="${field}" string="true">`,
			]);
			const checkMalformedDsml =
				/deepseek/i.test(model.id) &&
				!stripDeepseekChatTemplateTokens &&
				submittedToolNames.size > 0 &&
				extractToolChoiceLevel(effectiveToolChoice).requestLevel !== "none" &&
				requestedToolChoiceLevel(options?.toolChoice).requestedLevel !== "none";
			let malformedDsmlTail = "";
			let malformedDsmlCall = false;
			// Markdown quote state of the text already emitted, so a marker inside a
			// code span or fence is treated as a quoted example rather than a leak.
			let malformedDsmlQuote: MarkdownQuoteState = initialMarkdownQuoteState();
			let malformedDsmlWrapper: DsmlWrapperState = { open: false, tail: "" };
			const emitMalformedDsml = (output: string): string => {
				malformedDsmlQuote = advanceMarkdownQuoteState(malformedDsmlQuote, output);
				malformedDsmlWrapper = advanceDsmlWrapperState(malformedDsmlWrapper, output);
				return output;
			};
			const filterMalformedDsml = (delta: string): string => {
				if (!checkMalformedDsml || !delta) return delta;
				if (malformedDsmlCall) return "";
				const text = malformedDsmlTail + delta;
				let remaining = text;
				let clean = "";
				for (
					let marker = findFirstTag(remaining, malformedDsmlTags);
					marker;
					marker = findFirstTag(remaining, malformedDsmlTags)
				) {
					const before = clean + remaining.slice(0, marker.index);
					if (
						!advanceDsmlWrapperState(malformedDsmlWrapper, before).open &&
						isMarkdownQuoted(advanceMarkdownQuoteState(malformedDsmlQuote, before))
					) {
						const next = marker.index + marker.tag.length;
						clean += remaining.slice(0, next);
						remaining = remaining.slice(next);
						continue;
					}
					const candidate = remaining.slice(marker.index + marker.tag.length);
					// A standalone intent example is ambiguous. The observed broken payload
					// continues with a separate named parameter (command, path, code,
					// input, ...) after the mismatched close.
					const closer = marker.tag.startsWith("<｜") ? "</｜DSML｜ parameter>" : "</|DSML| parameter>";
					const nextParameter = marker.tag.startsWith("<｜")
						? '<｜DSML｜ parameter name="'
						: '<|DSML| parameter name="';
					const closeIndex = candidate.indexOf(closer);
					const value = closeIndex < 0 ? "" : candidate.slice(0, closeIndex);
					const suffix = closeIndex < 0 ? "" : candidate.slice(closeIndex + closer.length).trimStart();
					const hasValue = closeIndex >= 0 && closeIndex <= 4096 && !!value.trim() && !value.includes("<");
					if (hasValue && suffix.startsWith(nextParameter)) {
						malformedDsmlCall = true;
						malformedDsmlTail = "";
						return emitMalformedDsml(clean + remaining.slice(0, marker.index));
					}
					const partialCloser = getTrailingPartialTag(candidate, [closer]);
					if (
						(closeIndex < 0 &&
							candidate.length <= 4096 + closer.length &&
							!candidate.slice(0, candidate.length - partialCloser.length).includes("<")) ||
						(hasValue && candidate.length <= 8192 && nextParameter.startsWith(suffix))
					) {
						malformedDsmlTail = remaining.slice(marker.index);
						return emitMalformedDsml(clean + remaining.slice(0, marker.index));
					}
					const next = marker.index + marker.tag.length;
					clean += remaining.slice(0, next);
					remaining = remaining.slice(next);
				}
				malformedDsmlTail = getTrailingPartialTag(remaining, malformedDsmlTags);
				return emitMalformedDsml(clean + remaining.slice(0, remaining.length - malformedDsmlTail.length));
			};

			const kimiHealer = modelMayLeakKimiToolCalls(model.provider, model.id) ? new ToolCallHealer() : undefined;
			const dsmlHealer =
				/deepseek/i.test(model.id) && !stripDeepseekChatTemplateTokens
					? new DsmlToolCallHealer(
							`dsml_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
							checkMalformedDsml && model.provider === "venice",
						)
					: undefined;
			// DSML reconciliation can insert recovered calls before structured calls,
			// shifting their content indices. Only an actually recovered call needs
			// deferred prose/tool events; ordinary text from a DeepSeek-compatible
			// model streams live until recovery exists.
			// Structured calls can follow leaked markup, so reconcile recovered calls
			// only after the entire response has arrived.
			// Each recovered call remembers how many structured calls preceded it, so
			// reconciliation can tell whether emitting it at end-of-stream would move it
			// behind a structured call that the model issued after it.
			const recoveredCalls: { call: HealedToolCall; structuredBefore: number }[] = [];
			const countStructuredCalls = (): number => output.content.filter(block => block.type === "toolCall").length;
			let healedToolCallEmitted = false;
			const emitHealedToolCall = (call: HealedToolCall, before?: ToolCall): void => {
				finishCurrentBlock(currentBlock);
				const block: ToolCall & { partialArgs: string } = {
					type: "toolCall",
					id: call.id,
					name: call.name,
					arguments: {},
					partialArgs: call.arguments,
				};
				block.arguments = parseStreamingJson(call.arguments);
				if (call.incomplete) {
					block.incompleteArguments = true;
					block.incompleteArgumentsReason = "malformed";
				}
				// The healer already normalized `call.arguments`, decoding any escapes away,
				// so the signal has to come from its pre-round-trip sample of the raw payload.
				if (call.escapedNonAsciiArguments) {
					block.escapedNonAsciiArguments = true;
					if (call.escapedUnicodeArgumentEvidence) {
						attachUnicodeEscapeEvidence(block, call.escapedUnicodeArgumentEvidence);
					}
				}
				currentBlock = block;
				const beforeIndex = before ? output.content.indexOf(before) : -1;
				if (beforeIndex >= 0) output.content.splice(beforeIndex, 0, block);
				else output.content.push(block);
				if (isMissingToolName(call.name, INTENT_TOOL_PARAMETER, submittedExactToolIdentities())) {
					sawPotentiallyRepairableToolCall = true;
					deferBlockEvents(block);
				} else if (sawPotentiallyRepairableToolCall || dsmlReconciliationActive) {
					deferBlockEvents(block);
				}
				publishBlockEvent({ type: "toolcall_start", contentIndex: blockIndex(block), partial: output });
				publishBlockEvent({
					type: "toolcall_delta",
					contentIndex: blockIndex(block),
					delta: call.arguments,
					partial: output,
				});
				finishCurrentBlock(block);
				currentBlock = undefined;
				healedToolCallEmitted = true;
			};
			// Kimi calls stream as soon as they complete; DSML calls wait for
			// end-of-stream reconciliation against structured calls.
			const emitKimiHealedToolCalls = (): void => {
				for (const call of kimiHealer?.drainCompleted() ?? []) emitHealedToolCall(call);
			};
			const collectHealedToolCalls = (): void => {
				const structuredBefore = countStructuredCalls();
				for (const call of dsmlHealer?.drainCompleted() ?? []) {
					// A later structured call may be the same call. Hold only the
					// unresolved suffix so published content indices never change.
					dsmlReconciliationActive = true;
					recoveredCalls.push({ call, structuredBefore });
				}
			};
			let providerSafetyStop = false;
			let hasExplicitUsageReport = false;
			let hasNonzeroUsageEvidence = false;
			const applyUsage = (rawUsage: object): void => {
				const usage = parseChunkUsage(rawUsage, model, premiumRequestsTotal, effectiveServiceTier);
				const hasExplicitTotal = getOptionalNumberProperty(rawUsage, "total_tokens") !== undefined;
				const hasExplicitComponents =
					getOptionalNumberProperty(rawUsage, "prompt_tokens") !== undefined &&
					getOptionalNumberProperty(rawUsage, "completion_tokens") !== undefined;
				hasExplicitUsageReport ||= hasExplicitTotal || hasExplicitComponents;
				hasNonzeroUsageEvidence ||= usage.totalTokens > 0;
				if (usage.totalTokens >= output.usage.totalTokens) {
					output.usage = usage;
				}
			};
			const markProviderSafetyStop = (errorMessage?: string): void => {
				providerSafetyStop = true;
				output.stopReason = "error";
				// Terminal authority comes from the adapter mark, not the wire
				// field: this call site parsed the structured content_filter
				// finish reason from the provider's own response (#4777).
				mintProviderSafetyStop(
					output,
					"content_filter",
					PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
					options?.fetch,
					isProviderSafetyStopAdapterInvocation(options),
				);
				if (errorMessage) output.errorMessage = errorMessage;
			};

			for await (const chunk of iterateWithNetworkErrorRetry()) {
				// Counted before the guarded blocks below so chunks carrying no
				// delta still spend the drain budget rather than extending it.
				if (repetitionTrippedAt !== undefined) repetitionDrainedChunks += 1;

				// Positive-form guards instead of early `continue`s: the drain check
				// at the bottom of the body has to be reached on *every* path, or a
				// provider that keeps emitting usage-only, keepalive-shaped,
				// `choices`-less or malformed chunks after a trip never spends the
				// budget and the request hangs open (#5627 review r5).
				if (chunk && typeof chunk === "object") {
					const responseServiceTier = parseResolvedServiceTier(Reflect.get(chunk, "service_tier"));
					if (responseServiceTier !== undefined) {
						effectiveServiceTier = responseServiceTier;
						output.serviceTier = responseServiceTier;
					}
					// OpenAI documents ChatCompletionChunk.id as the unique chat completion identifier,
					// and each chunk in a streamed completion carries the same id.
					output.responseId ||= chunk.id;

					if (chunk.usage) {
						applyUsage(chunk.usage);
					}

					const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
					if (choice) {
						if (!chunk.usage) {
							const choiceUsage = getChoiceUsage(choice);
							if (choiceUsage) {
								applyUsage(choiceUsage);
							}
						}

						if (choice.finish_reason) {
							const finishReasonResult = mapStopReason(choice.finish_reason);
							if (choice.finish_reason === "content_filter") {
								markProviderSafetyStop(finishReasonResult.errorMessage);
							} else if (!providerSafetyStop) {
								output.stopReason = finishReasonResult.stopReason;
								if (finishReasonResult.errorMessage) {
									output.errorMessage = finishReasonResult.errorMessage;
								}
							}
						}

						if (choice.delta) {
							if (typeof choice.delta.refusal === "string" && choice.delta.refusal.length > 0) {
								appendTextDelta(choice.delta.refusal);
								if (!providerSafetyStop) {
									markProviderSafetyStop("Provider returned a safety refusal");
								}
							}
							const normalizedDeltaText = filterMalformedDsml(
								normalizeStreamingContentText(choice.delta.content),
							);
							if (normalizedDeltaText.length > 0) {
								// Reset Gemini header runaway detector when transitioning to visible text.
								geminiHeaderRunDetector?.reset();
								if (!firstTokenTime) firstTokenTime = Date.now();
								if (parseMiniMaxThinkTags) {
									taggedTextBuffer += normalizedDeltaText;
									flushTaggedTextBuffer();
								} else if (stripDeepseekChatTemplateTokens) {
									deepseekStripBuffer += normalizedDeltaText;
									flushDeepseekStripBuffer(false);
								} else if (dsmlHealer) {
									// Reconciliation matches each recovered call against structured calls.
									const clean = dsmlHealer.feed(normalizedDeltaText);
									if (clean.length > 0) appendTextDelta(clean);
									collectHealedToolCalls();
								} else if (kimiHealer) {
									const hasStructuredToolCalls =
										Array.isArray(choice.delta.tool_calls) && choice.delta.tool_calls.length > 0;
									if (hasStructuredToolCalls) {
										// Same chunk leaks markers AND carries structured tool_calls.
										// Strip the marker text from visible output, but drop any
										// synthesized calls so the structured payload stays the
										// single source of truth (avoids double-dispatch).
										const clean = kimiHealer.consumeWithoutCalls(normalizedDeltaText);
										if (clean.length > 0) appendTextDelta(clean);
									} else {
										const clean = kimiHealer.feed(normalizedDeltaText);
										if (clean.length > 0) appendTextDelta(clean);
										emitKimiHealedToolCalls();
									}
								} else {
									appendTextDelta(normalizedDeltaText);
								}
							}

							// Some endpoints return reasoning in reasoning_content (llama.cpp),
							// or reasoning (other openai compatible endpoints)
							// Use the first non-empty reasoning field to avoid duplication
							// (e.g., chutes.ai returns both reasoning_content and reasoning with same content)
							const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
							let foundReasoningField: string | null = null;
							for (const field of reasoningFields) {
								if (
									(choice.delta as any)[field] !== null &&
									(choice.delta as any)[field] !== undefined &&
									(choice.delta as any)[field].length > 0
								) {
									if (!foundReasoningField) {
										foundReasoningField = field;
										break;
									}
								}
							}

							if (foundReasoningField) {
								const delta = (choice.delta as any)[foundReasoningField];
								appendThinkingDelta(delta, foundReasoningField);
								// Feed reasoning to Gemini header runaway detector (Gemini models only).
								if (geminiHeaderRunDetector?.push(delta)) {
									logger.debug(
										`Gemini reasoning-summary header runaway detected at ${geminiHeaderRunDetector.count} consecutive headers. Interrupting stream.`,
									);
									geminiHeaderRunawaySelfAbort = true;
									// Defer abort until after tool calls in this frame are processed.
								}
							}

							if (choice?.delta?.tool_calls && choice.delta.tool_calls.length > 0) {
								// Reset Gemini header runaway detector when transitioning to tool calls.
								geminiHeaderRunDetector?.reset();
								bufferedChunkToolEvents = [];
								for (const toolCall of choice.delta.tool_calls) {
									const toolIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
									const toolId =
										typeof toolCall.id === "string" && toolCall.id.length > 0 ? toolCall.id : undefined;
									let block: StreamingToolBlock | undefined;
									let resumedFinalizedBlock: StreamingToolBlock | undefined;
									const selectBlock = (candidate: StreamingToolBlock): void => {
										// Once finalized, a block's raw accumulator is gone and its terminal
										// call was already published. A later delta must not append to that
										// deleted property or mutate the published call.
										if (Object.hasOwn(candidate, "partialArgs")) block = candidate;
										else resumedFinalizedBlock = candidate;
									};
									if (toolIndex !== undefined) {
										const indexed = toolBlocksByIndex.get(toolIndex);
										// A provider that reuses an index for a different id has started a new call.
										if (indexed && !(toolId && indexed.id && indexed.id !== toolId)) selectBlock(indexed);
									}
									const idIndices = toolId ? toolBlockIndicesById.get(toolId) : undefined;
									const idIndexConflict =
										toolId !== undefined &&
										toolIndex !== undefined &&
										idIndices !== undefined &&
										idIndices.size > 0 &&
										!idIndices.has(toolIndex);
									if (idIndexConflict && toolId) {
										for (const implicated of toolBlocksByIdAll.get(toolId) ?? [])
											markToolBlockAmbiguous(implicated);
									}
									if (!block && !resumedFinalizedBlock && toolId && !idIndexConflict) {
										const idBlock = toolBlocksById.get(toolId);
										const idBlockIndex = idBlock ? toolBlockIndices.get(idBlock) : undefined;
										if (
											idBlock &&
											(idBlockIndex === undefined || toolIndex === undefined || idBlockIndex === toolIndex)
										) {
											selectBlock(idBlock);
										}
									}
									if (!block && !resumedFinalizedBlock && toolIndex === undefined && !toolId) {
										if (currentBlock?.type === "toolCall") selectBlock(currentBlock);
										else if (lastToolBlock && Object.hasOwn(lastToolBlock, "partialArgs"))
											block = lastToolBlock;
									}
									if (resumedFinalizedBlock) {
										resumedFinalizedBlock.incompleteArguments = true;
										if (!resumedFinalizedBlock.incompleteArgumentsReason) {
											resumedFinalizedBlock.incompleteArgumentsReason = "malformed";
										}
										continue;
									}
									let created = false;
									if (!block) {
										// A text/thinking block is complete once a tool call frame begins.
										if (currentBlock && currentBlock.type !== "toolCall") finishCurrentBlock(currentBlock);
										block = {
											type: "toolCall",
											id: toolId || "",
											name: "",
											arguments: {},
											partialArgs: "",
										};
										output.content.push(block);
										lastToolBlock = block;
										currentBlock = block;
										created = true;
									} else if (currentBlock !== block) {
										if (currentBlock && currentBlock.type !== "toolCall") finishCurrentBlock(currentBlock);
										currentBlock = block;
										lastToolBlock = block;
									}
									if (toolIndex !== undefined) {
										toolBlocksByIndex.set(toolIndex, block);
										toolBlockIndices.set(block, toolIndex);
									}
									if (block.id) toolBlocksById.set(block.id, block);
									if (toolId) recordToolBlockId(toolId, block, toolIndex);

									const incomingName = toolCall.function?.name;
									if (
										typeof incomingName === "string" &&
										incomingName.length > 0 &&
										!conflictingToolBlocks.has(block)
									) {
										const resolvedName = resolveToolNameFragment(block.name, incomingName);
										if (resolvedName.conflict) {
											conflictingToolBlocks.add(block);
											block.name = "";
											block.incompleteArguments = true;
											if (!block.incompleteArgumentsReason) {
												block.incompleteArgumentsReason = resolvedName.conflict;
											}
										} else {
											block.name = normalizeLiveToolName(resolvedName.name);
										}
									}
									let delta = "";
									if (toolCall.function?.arguments) {
										delta = toolCall.function.arguments;
										block.partialArgs += delta;
										const lastParsedArgsLength = toolBlockLastParsedLength.get(block) ?? 0;
										if (
											shouldRefreshStreamingPartialJson(
												block.partialArgs.length,
												lastParsedArgsLength,
												delta.length,
											)
										) {
											block.arguments = parseStreamingJson(block.partialArgs);
											toolBlockLastParsedLength.set(block, block.partialArgs.length);
										}
									}
									if (created) {
										if (isPotentiallyAmbiguousToolName(block.name)) {
											sawPotentiallyRepairableToolCall = true;
											deferBlockEvents(block);
										} else if (sawPotentiallyRepairableToolCall || dsmlReconciliationActive) {
											deferBlockEvents(block);
										}
										publishBlockEvent({
											type: "toolcall_start",
											contentIndex: blockIndex(block),
											partial: output,
										});
									}
									publishBlockEvent({
										type: "toolcall_delta",
										contentIndex: blockIndex(block),
										delta,
										partial: output,
									});
								}
								const pendingChunkToolEvents = bufferedChunkToolEvents;
								bufferedChunkToolEvents = undefined;
								if (pendingChunkToolEvents) {
									for (const { block, event } of pendingChunkToolEvents) {
										if (deferredBlocks.has(block)) {
											recordDeferredBlockEvent(block, event);
										} else if (sawPotentiallyRepairableToolCall) {
											deferBlockEvents(block);
											recordDeferredBlockEvent(block, event);
										} else {
											stream.push(event);
											if (block.type === "toolCall") publishedLiveToolBlocks.add(block);
										}
									}
								}
							}

							const reasoningDetails = (choice.delta as any).reasoning_details;
							if (reasoningDetails && Array.isArray(reasoningDetails)) {
								for (const detail of reasoningDetails) {
									if (detail.type === "reasoning.encrypted" && detail.id && detail.data) {
										const matchingToolCall = output.content.find(
											b => b.type === "toolCall" && b.id === detail.id,
										) as ToolCall | undefined;
										if (matchingToolCall) {
											matchingToolCall.thoughtSignature = JSON.stringify(detail);
										}
									}
								}
							}

							// After frame is fully processed, commit the detector-triggered abort.
							if (geminiHeaderRunawaySelfAbort && !repetitionTrippedAt) {
								requestAbortController.abort();
							}
						}
					}
				}

				// Single invariant: exactly one evaluation per consumed chunk, on
				// every path. Two properties ride on this being the last *statement*
				// of the body rather than a `finally`:
				//
				// (a) This chunk is fully processed — anything it carried (including
				//     `tool_calls` frames) has landed. Only now may the drain window
				//     close and cut the stream. The check must never run *before*
				//     the chunk's processing.
				// (b) A throwing chunk keeps its own transport facts. A `finally`
				//     would also run when the body throws, and this check sets
				//     `repetitionSelfAbort` — which the catch below branches on to
				//     call `finalizeRepetitionGuardStop()`. A malformed payload
				//     throwing inside the drain window would then be re-labelled as
				//     the guard's own abort, discarding the real
				//     errorMessage/errorStatus/transportFailure and flipping retry
				//     admission — exactly the defect fixed in e577268e.
				//
				// Caller-abort priority is unchanged: a genuine caller abort still
				// wins over the guard's self-abort, and a trip is still not a cancel.
				maybeAbortAfterRepetitionDrain();
			}

			if (parseMiniMaxThinkTags && taggedTextBuffer.length > 0) {
				if (insideTaggedThinking) {
					appendThinkingDelta(taggedTextBuffer);
				} else {
					appendTextDelta(taggedTextBuffer);
				}
				taggedTextBuffer = "";
			}

			if (stripDeepseekChatTemplateTokens) {
				flushDeepseekStripBuffer(true);
			}

			// A partial fence held back at the last chunk never completed, so it was
			// ordinary thinking text after all.
			emitThinkingText(thinkingFenceStripper.flush(), lastThinkingSignature);

			// Close each guard's in-progress unit now that no more text is coming:
			// a final repeat with no trailing newline would otherwise go uncounted
			// and the runaway turn would read as a healthy completion. Must run
			// after the fence flush above, whose output feeds the thinking guard.
			//
			// Normal-completion path ONLY. Never finalize in the catch block: a
			// stream that threw mid-repeat must keep its own transport facts rather
			// than be reclassified as a decode loop (#5627 r4, commit c2aa25d30).
			// No abort either — the stream has already ended, so aborting would set
			// `repetitionSelfAbort` for nothing.
			if (malformedDsmlTail) {
				const clean = dsmlHealer ? dsmlHealer.feed(malformedDsmlTail) : malformedDsmlTail;
				if (clean) appendTextDelta(clean);
			}
			for (const [guard, channel] of [
				[textRepetitionGuard, "text"],
				[thinkingRepetitionGuard, "thinking"],
			] as const) {
				if (!guard) continue;
				guard.finalize();
				noteRepetitionTrip(guard, channel);
			}

			// Flag truncated structured arguments before recovered-call emission can
			// close the current block and repair its partial JSON.
			if (output.stopReason === "length") {
				for (const block of output.content) {
					if (block.type !== "toolCall") continue;
					const partial = (block as { partialArgs?: string }).partialArgs;
					if (partial !== undefined && !isCompleteJson(partial)) {
						block.incompleteArguments = true;
						block.incompleteArgumentsReason = "truncated";
					}
				}
			}

			if (kimiHealer) {
				const trailing = kimiHealer.flushPending();
				if (trailing.length > 0) appendTextDelta(trailing);
				emitKimiHealedToolCalls();
			}

			// Collect DSML calls before finalizing structured blocks so their deferred
			// events keep final content-index ordering after reconciliation.
			if (dsmlHealer) {
				const trailing = dsmlHealer.flushPending();
				if (trailing.length > 0) appendTextDelta(trailing);
				collectHealedToolCalls();
			}

			// Finalize real structured calls before repair; pseudo calls stay open so a
			// dropped `_i` block never receives a toolcall_end event, but capture their
			// raw unsafe Unicode evidence before repair transfers parsed arguments.
			const submittedExactIdentities = submittedExactToolIdentities();
			for (const block of [...output.content]) {
				if (block.type !== "toolCall") continue;
				if (!isMissingToolName(block.name, INTENT_TOOL_PARAMETER, submittedExactIdentities)) {
					finishCurrentBlock(block);
					continue;
				}
				const partial = (block as { partialArgs?: string }).partialArgs;
				if (partial !== undefined) {
					block.arguments = parseStreamingJson(partial);
					captureUnicodeEscapeEvidence(block, partial);
				}
			}

			// Recovered and repaired calls obey both the caller's logical tool choice
			// and the choice actually sent. Hosts that cannot express tool_choice omit
			// the wire field, so the logical request must still gate content-recovered
			// calls. `none` on either side admits nothing; a named choice on either side
			// admits only it.
			const wireChoice = extractToolChoiceLevel(effectiveToolChoice);
			const logicalChoice = requestedToolChoiceLevel(options?.toolChoice);
			const allowedNames = [wireChoice.targetToolName, logicalChoice.targetToolName].filter(
				(name): name is string => name !== undefined,
			);
			const rejectAll = wireChoice.requestLevel === "none" || logicalChoice.requestedLevel === "none";
			const resolvedSubmittedTools = resolveSubmittedToolDeclarations(
				submittedToolDeclarations,
				context.tools ?? [],
			);
			const submittedAcceptedByTool = new Map(
				resolvedSubmittedTools.matched.map(match => [match.tool, match.acceptedNames] as const),
			);
			const repairTools = (context.tools ?? []).filter(tool => {
				if (resolvedSubmittedTools.matched.length === 0 || rejectAll) return false;
				const acceptedNames = submittedAcceptedByTool.get(tool);
				if (!acceptedNames) return false;
				if (allowedNames.length > 0) {
					return allowedNames.every(name => acceptedNames.includes(name));
				}
				return true;
			});
			const repairOfferedNames = offeredToolIdentityNames(repairTools);
			// DeepSeek can emit `_i` as a standalone tool call (or split a real
			// call's arguments onto it). Repair it before dispatch or content
			// reconciliation can treat it as a real tool.
			repairAssistantMessageIntentPseudoToolCalls(output, repairTools, {
				offeredNames: repairOfferedNames,
				isCallMutable: call => !publishedLiveToolBlocks.has(call as ToolCall),
			});

			if (dsmlHealer) {
				// Recovered calls obey both the caller's logical tool choice and the choice
				// actually sent. Hosts that cannot express tool_choice omit the wire field,
				// so the logical request must still gate content-recovered calls. `none` on
				// either side admits nothing; a named choice on either side admits only it.
				// (choice values are computed once above so native repair and DSML agree.)
				// Recovered calls never bypass the request's tool contract: a name the
				// request did not offer (or any name when no tools were offered) is dropped.
				const offeredToolNames = new Set((context.tools ?? []).map(tool => tool.name));
				const repairedRecoveredEntries = recoveredCalls.map(entry => {
					const parsed = parseStreamingJson(entry.call.arguments);
					const args =
						parsed && typeof parsed === "object" && !Array.isArray(parsed)
							? (parsed as Record<string, unknown>)
							: {};
					return {
						entry,
						call: {
							name: entry.call.name,
							arguments: args,
							incompleteArguments: entry.call.incomplete,
							incompleteArgumentsReason: entry.call.incomplete ? ("malformed" as const) : undefined,
							...(entry.call.escapedNonAsciiArguments ? { escapedNonAsciiArguments: true } : {}),
							...(entry.call.escapedUnicodeArgumentEvidence
								? { escapedUnicodeArgumentEvidence: entry.call.escapedUnicodeArgumentEvidence }
								: {}),
						},
					};
				});
				const repairedRecovered = repairIntentPseudoToolCallList(
					repairedRecoveredEntries.map(item => item.call),
					repairTools,
					{ offeredNames: repairOfferedNames },
				);
				const keptRecovered = new Set(repairedRecovered.calls);
				const allowedRecoveredCalls = repairedRecoveredEntries
					.filter(item => keptRecovered.has(item.call))
					.map(({ entry, call }) => ({
						call: {
							...entry.call,
							name: call.name,
							arguments: JSON.stringify(call.arguments),
							...(call.incompleteArguments ? { incomplete: true } : {}),
							...(call.escapedNonAsciiArguments || entry.call.escapedNonAsciiArguments
								? { escapedNonAsciiArguments: true }
								: {}),
							...((call.escapedUnicodeArgumentEvidence ?? entry.call.escapedUnicodeArgumentEvidence)
								? {
										escapedUnicodeArgumentEvidence:
											call.escapedUnicodeArgumentEvidence ?? entry.call.escapedUnicodeArgumentEvidence,
									}
								: {}),
						} satisfies HealedToolCall,
						structuredBefore: entry.structuredBefore,
					}))
					.filter(
						({ call }) =>
							!rejectAll &&
							!call.incomplete &&
							offeredToolNames.has(call.name) &&
							submittedToolNames.has(call.name) &&
							allowedNames.every(name => call.name === name),
					);

				const structuredCalls = output.content.filter((block): block is ToolCall => block.type === "toolCall");

				// Each structured call suppresses at most one identical recovered call.
				const matchedStructuredCallIndices = new Set<number>();

				for (const { call, structuredBefore } of allowedRecoveredCalls) {
					const recoveredArguments = parseStreamingJson(call.arguments);

					let foundMatchIndex = -1;
					for (let i = 0; i < structuredCalls.length; i++) {
						if (
							!matchedStructuredCallIndices.has(i) &&
							!structuredCalls[i].incompleteArguments &&
							structuredCalls[i].name === call.name &&
							areJsonValuesEqual(structuredCalls[i].arguments, recoveredArguments)
						) {
							foundMatchIndex = i;
							break;
						}
					}

					if (foundMatchIndex >= 0) {
						matchedStructuredCallIndices.add(foundMatchIndex);
						logger.debug("openai-completions: suppressed recovered tool call matching structured call", {
							model: model.id,
							recoveredCallId: call.id,
							structuredCallId: structuredCalls[foundMatchIndex].id,
						});
						continue;
					}

					emitHealedToolCall(call, structuredCalls[structuredBefore]);
				}
			}

			if (healedToolCallEmitted && output.stopReason === "stop") {
				// Hosts that leak Kimi or DSML tool-call markup often still report
				// `finish_reason: stop` for the surrounding turn. Promote
				// only that natural-completion finish — leave `error`,
				// `length`, `aborted`, etc. untouched.
				output.stopReason = "toolUse";
			}

			if (output.stopReason === "toolUse" && !output.content.some(block => block.type === "toolCall")) {
				output.stopReason = "stop";
			}

			for (const block of [...output.content]) {
				if (block.type === "toolCall") finishCurrentBlock(block);
			}
			finishCurrentBlock(currentBlock);
			if (deferredBlockEvents.size > 0) {
				const finalIndices = new Map(output.content.map((block, index) => [block, index] as const));
				const orderedBlocks = [...deferredBlockEvents.entries()]
					.flatMap(([block, events]) => {
						const contentIndex = finalIndices.get(block);
						return contentIndex === undefined ? [] : [{ block, contentIndex, events }];
					})
					.sort((a, b) => a.contentIndex - b.contentIndex);
				for (const { block, contentIndex, events } of orderedBlocks) {
					if (block.type === "toolCall") {
						// Deferred tool calls were finalized and possibly repaired after
						// their live deltas were withheld. Emit arguments from the
						// canonical call so Chat/Responses streaming matches terminal output.
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({
							type: "toolcall_delta",
							contentIndex,
							delta: JSON.stringify(block.arguments ?? {}),
							partial: output,
						});
						stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
					} else {
						for (const { event } of events) stream.push({ ...event, contentIndex });
					}
				}
			}

			// A repetition abort usually surfaces as a throw from the stream
			// iterator, but a host that had already buffered the rest of the
			// response finishes the loop normally instead. Same outcome either way.
			if (repetitionTrip) {
				finalizeRepetitionGuardStop();
				return;
			}

			// A Gemini runaway detector abort can also complete the stream normally
			// if the provider had already buffered the rest of the response.
			if (geminiHeaderRunawaySelfAbort && !abortTracker.wasCallerAbort()) {
				output.stopReason = "error";
				output.errorCode = GEMINI_HEADER_RUNAWAY_ERROR_CODE;
				output.errorMessage = `Gemini reasoning-summary header runaway detected at ${geminiHeaderRunDetector?.count ?? 0} consecutive headers. Interrupted to prevent budget exhaustion.`;
				output.duration = Date.now() - startTime;
				if (firstTokenTime) output.ttft = firstTokenTime - startTime;
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
				return;
			}

			const firstEventTimeoutError = abortTracker.getLocalAbortReason();
			if (firstEventTimeoutError) {
				throw firstEventTimeoutError;
			}
			if (abortTracker.wasCallerAbort()) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted") {
				throw new Error("Request was aborted");
			}
			if (output.stopReason === "error") {
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			}

			output.errorMessage = strictFallbackErrorMessage;
			if (
				malformedDsmlCall &&
				(output.stopReason === "stop" || output.stopReason === "toolUse") &&
				countStructuredCalls() === 0
			) {
				output.stopReason = "error";
				output.errorCode = "deepseek_malformed_tool_call";
				output.errorMessage = "DeepSeek returned malformed tool-call markup without a structured tool call.";
			} else if (isEmptyOpenAICompletionsResponse(output, hasExplicitUsageReport, hasNonzeroUsageEvidence)) {
				output.stopReason = "error";
				output.errorMessage = OPENAI_COMPLETIONS_EMPTY_RESPONSE_MESSAGE;
				output.transportFailure = {
					kind: "transport",
					providerCode: EMPTY_RESPONSE_PROVIDER_CODE,
				};
			}
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			if (output.stopReason === "error") {
				stream.push({ type: "error", reason: "error", error: output });
			} else {
				stream.push({ type: "done", reason: output.stopReason, message: output });
			}
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "toolCall") {
					const toolBlock = block as ToolCall & { partialArgs?: string };
					if (typeof toolBlock.partialArgs === "string" && toolBlock.partialArgs.length > 0) {
						const parsed = parseStreamingJson(toolBlock.partialArgs);
						if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
							toolBlock.arguments = parsed;
						}
						captureUnicodeEscapeEvidence(toolBlock, toolBlock.partialArgs);
					}
					delete toolBlock.partialArgs;
				}
				delete (block as any).index;
			}
			// Our own abort landed here. Classify it before the generic transport
			// path turns it into a retryable provider error. A caller abort still
			// wins: the user's cancel is the more meaningful intent. Keyed on the
			// self-abort flag, not on `repetitionTrip`: a stall or transport error
			// during the drain window must keep its own facts.
			if (geminiHeaderRunawaySelfAbort && !abortTracker.wasCallerAbort()) {
				output.stopReason = "error";
				output.errorCode = GEMINI_HEADER_RUNAWAY_ERROR_CODE;
				output.errorMessage = `Gemini reasoning-summary header runaway detected at ${geminiHeaderRunDetector?.count ?? 0} consecutive headers. Interrupted to prevent budget exhaustion.`;
				output.duration = Date.now() - startTime;
				if (firstTokenTime) output.ttft = firstTokenTime - startTime;
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
				return;
			}
			if (repetitionSelfAbort && !abortTracker.wasCallerAbort()) {
				finalizeRepetitionGuardStop();
				return;
			}
			const localAbortReason = abortTracker.getLocalAbortReason();
			markLocalDispatchRefusal(output, localAbortReason);
			const normalizedError =
				!streamConnected && error instanceof APIConnectionTimeoutError
					? new FirstEventTimeoutError(OPENAI_COMPLETIONS_FIRST_EVENT_TIMEOUT_MESSAGE)
					: error;
			const capturedErrorResponse = getCapturedErrorResponse?.();
			output.stopReason = abortTracker.wasCallerAbort() ? "aborted" : "error";
			output.errorStatus =
				extractHttpStatusFromError(localAbortReason ?? normalizedError) ??
				(localAbortReason ? undefined : capturedErrorResponse?.status);
			output.transportFailure = localAbortReason
				? transportFailureFacts(localAbortReason)
				: transportFailureFacts(normalizedError, capturedErrorResponse);
			const authCredentialDisplaced =
				observedDispatch &&
				output.transportFailure !== undefined &&
				dispatchedAuthorization !== expectedCredentialAuthorization;
			if (authCredentialDisplaced && output.transportFailure) {
				output.transportFailure.authCredentialDisplaced = true;
			}
			output.errorMessage =
				localAbortReason?.message ??
				(await finalizeErrorMessage(normalizedError, rawRequestDump, capturedErrorResponse));
			const errorBody = (normalizedError as { error?: { code?: unknown; metadata?: { raw?: string } } })?.error;
			if (errorBody?.code === INVALID_TOOL_CALL_ERROR_CODE) output.errorCode = INVALID_TOOL_CALL_ERROR_CODE;
			// Some providers via OpenRouter include extra details here.
			const rawMetadata = errorBody?.metadata?.raw;
			if (rawMetadata) output.errorMessage += `\n${rawMetadata}`;
			output.errorMessage = rewriteCopilotError(
				output.errorMessage,
				normalizedError,
				model.provider,
				authCredentialDisplaced,
			);
			if (hasContentFilterSafetyCode(capturedErrorResponse)) {
				// The structured content_filter code was parsed from the captured
				// HTTP response body; mint adapter provenance for the terminal
				// kind instead of trusting a wire-assignable field (#4777).
				mintProviderSafetyStop(
					output,
					"content_filter",
					PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
					options?.fetch,
					isProviderSafetyStopAdapterInvocation(options),
				);
			}
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

/**
 * The OpenAI SDK retries pre-header timeouts and connection failures silently
 * (its retry lines log at `info`, below the default `warn`, and go to console,
 * which corrupts the TUI). Route them into the gjc log so a request stuck
 * before response headers — where our stream watchdogs are not armed yet —
 * leaves a trace instead of looking like a hung turn.
 */
const OPENAI_SDK_LOGGER: NonNullable<OpenAIClientOptions["logger"]> = {
	error: message => logger.warn(`openai-sdk: ${message}`),
	warn: message => logger.warn(`openai-sdk: ${message}`),
	info: message => {
		if (/retrying|timed out|connection failed/.test(message)) logger.warn(`openai-sdk: ${message}`);
	},
	debug: () => {},
};

async function createClient(
	model: Model<"openai-completions">,
	context: Context,
	apiKey?: string,
	extraHeaders?: Record<string, string>,
	initiatorOverride?: MessageAttribution,
	onSseEvent?: OpenAICompletionsOptions["onSseEvent"],
	fetchOverride?: FetchImpl,
	streamFirstEventTimeoutOverride?: number,
	authCredentialType?: OpenAICompletionsOptions["authCredentialType"],
	requestMaxRetries?: number,
	sessionId?: string,
	providerSessionId?: string,
	maxRetryDelayMs?: number,
	attemptScope?: import("../types.js").AttemptScopeRef,
	effectiveIdleTimeoutOverride?: number,
	endpointConfiguration?: EndpointConfiguration,
	onAuthorization?: (authorization: string | undefined) => void,
	onProviderDispatch?: StreamOptions["onProviderDispatch"],
	onDispatchReject?: (error: Error) => void,
): Promise<{
	client: OpenAI;
	copilotPremiumRequests: number | undefined;
	baseUrl: string | undefined;
	requestBaseUrl: string | undefined;
	requestQuery: OpenAICompletionsQuery | undefined;
	requestHeaders: Record<string, string>;
	expectedAuthorization: string;
	getCapturedErrorResponse: () => CapturedHttpErrorResponse | undefined;
	clearCapturedErrorResponse: () => void;
}> {
	if (!apiKey) {
		apiKey = $credentialEnv("OPENAI_API_KEY");
		if (!apiKey) {
			throw new Error(
				"OpenAI API key is required. Set OPENAI_API_KEY environment variable or pass it as an argument.",
			);
		}
	}
	const rawApiKey = apiKey;

	let headers = { ...model.headers };
	if (model.provider === "openrouter") {
		// App attribution — opts the agent into OpenRouter's public rankings and per-app
		// analytics. `HTTP-Referer` is the unique app identifier; without it nothing is
		// tracked. `X-OpenRouter-Title` is the display name (`X-Title` is the legacy
		// alias kept for back-compat). `X-OpenRouter-Categories` slots us into the
		// `cli-agent` marketplace category. `User-Agent` overrides the default OpenAI
		// SDK UA so traffic is identifiable in upstream provider logs.
		// https://openrouter.ai/docs/app-attribution
		headers["User-Agent"] = `Gajae-Code/${packageJson.version}`;
		headers["HTTP-Referer"] = "https://gaebal-gajae.dev/";
		headers["X-OpenRouter-Title"] = "Gajae-Code";
		headers["X-OpenRouter-Categories"] = "cli-agent";
		// Always-on response caching: identical requests return cached responses for free.
		// TTL 1h; first call hits the provider, every identical call within the window
		// replays from OpenRouter's edge cache. https://openrouter.ai/docs/features/response-caching
		headers["X-OpenRouter-Cache"] = "true";
		headers["X-OpenRouter-Cache-TTL"] = "3600";
	}
	Object.assign(headers, extraHeaders);
	if (sessionId && resolveOpenAICompat(model).sendSessionHeaders) {
		// Forward the agent session id as vendor-neutral session-identity headers so
		// OpenAI-compatible proxies/relays can do session-affinity routing and reuse a
		// server-side prompt cache. Opt-in via `compat.sendSessionHeaders`; never
		// overwrite a header the caller already set (model.headers / requestTransform).
		headers.session_id ??= sessionId;
		headers["x-session-id"] ??= sessionId;
	}
	if (model.provider === "kimi-code") {
		headers = { ...getKimiCommonHeaders(), ...headers };
	}
	if (model.provider === "alibaba-token-plan") {
		// Emit Qwen Code's canonical DashScope request fingerprint (User-Agent /
		// X-DashScope-CacheControl / X-DashScope-UserAgent / X-DashScope-AuthType)
		// so DashScope treats the caller identically to upstream QwenLM/qwen-code.
		// Canonical identity is the base; caller headers win per key (upstream
		// `{...default, ...customHeaders}`). #3557.
		headers = mergeDashScopeTokenPlanHeaders(headers);
	}
	headers = applyOpenAIRequestTransformHeaders(headers, model.requestTransform, `Gajae-Code/${packageJson.version}`);
	let copilotPremiumRequests: number | undefined;

	let baseUrl =
		model.provider === "openai"
			? resolveOpenAIProviderBaseUrl(model.baseUrl, authCredentialType, endpointConfiguration)
			: model.baseUrl;
	if (model.provider === "github-copilot") {
		apiKey = parseGitHubCopilotApiKey(rawApiKey).accessToken;
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilot = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
			premiumMultiplier: model.premiumMultiplier,
			headers,
			initiatorOverride,
		});
		Object.assign(headers, copilot.headers);
		copilotPremiumRequests = copilot.premiumRequests;
		baseUrl = resolveGitHubCopilotBaseUrl(model.baseUrl, rawApiKey) ?? model.baseUrl;
	}
	// Azure OpenAI requires /deployments/{id}/chat/completions?api-version=YYYY-MM-DD.
	// The generic openai-completions path adds neither, producing silent 404s.
	let azureQuery: OpenAICompletionsQuery | undefined;
	if (baseUrl?.includes(".openai.azure.com")) {
		if (!baseUrl.includes("/deployments/")) {
			baseUrl = appendUrlPath(baseUrl, `deployments/${model.id}`) ?? baseUrl;
		}
	}
	const { baseUrl: clientBaseUrl, query: endpointQuery } = splitBaseUrlQuery(baseUrl);
	if (baseUrl?.includes(".openai.azure.com") && !hasQueryParameter(endpointQuery, "api-version")) {
		azureQuery = new URLSearchParams({
			"api-version": readEndpointConfiguration(endpointConfiguration, "AZURE_OPENAI_API_VERSION") || "2024-10-21",
		}).toString();
	}
	const endpointRequestQuery = endpointQuery;
	const requestQuery =
		[endpointRequestQuery, azureQuery].filter((query): query is string => query !== undefined).join("&") || undefined;
	const openCodeGoSessionId = resolveOpenCodeGoSessionId(model, baseUrl, providerSessionId, "openai");
	// Reserve the provider-specific header on every OpenAI-compatible route. Caller,
	// model, and transform values are removed unless the exact OpenCode Go endpoint
	// has an opaque identity owned by the agent's conversation lifecycle.
	headers = applyOpenCodeGoSessionHeader(headers, openCodeGoSessionId);
	let capturedErrorResponse: CapturedHttpErrorResponse | undefined;
	const expectedAuthorization = `Bearer ${apiKey}`;
	const resolvedBaseFetch = resolveProviderFetch(model.provider, fetchOverride);
	const dispatchFetch = onProviderDispatch
		? wrapFetchForProviderDispatch(resolvedBaseFetch, model.api, onProviderDispatch, onDispatchReject)
		: resolvedBaseFetch;
	const baseFetch = onAuthorization
		? wrapFetchForAuthorizationObservation(dispatchFetch, onAuthorization)
		: dispatchFetch;
	const wrappedFetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const response = await baseFetch(
				appendQueryToRequest(appendQueryToRequest(input, endpointRequestQuery), azureQuery),
				init,
			);
			if (response.ok) {
				capturedErrorResponse = undefined;
				return response;
			}
			let bodyText: string | undefined;
			let bodyJson: unknown;
			try {
				bodyText = await response.clone().text();
				if (bodyText.trim().length > 0) {
					try {
						bodyJson = JSON.parse(bodyText);
					} catch {}
				}
			} catch {}
			capturedErrorResponse = {
				status: response.status,
				headers: response.headers,
				bodyText,
				bodyJson,
			};
			return response;
		},
		baseFetch.preconnect ? { preconnect: baseFetch.preconnect } : {},
	);
	const boundedFetch = wrapOpenAIFetchForBoundedRateLimits(wrappedFetch, maxRetryDelayMs);
	const providerScopedFetch = wrapFetchForOpenCodeGoSession(boundedFetch, openCodeGoSessionId);
	const transformedFetch = wrapFetchForOpenAIRequestTransform(
		providerScopedFetch,
		model.requestTransform,
		`Gajae-Code/${packageJson.version}`,
	);
	const debugFetch = onSseEvent
		? wrapFetchForSseDebug(transformedFetch, event => onSseEvent(event, model, attemptScope))
		: transformedFetch;
	// Bound HTTP request timeout to roughly the first-event watchdog window.
	// The OpenAI SDK's default is 10 minutes per attempt × `maxRetries`, which
	// turns a stalled-before-headers fetch into a multi-minute hang invisible
	// to the agent loop (the iterator watchdog only arms AFTER `create()` returns).
	const sdkTimeoutMs = resolveOpenAISdkRequestTimeoutMs(
		model.provider,
		streamFirstEventTimeoutOverride,
		model.id,
		model.streamIdleTimeoutMs,
		effectiveIdleTimeoutOverride,
	);
	return {
		client: createOpenAIProviderClient(model.provider, {
			apiKey,
			baseURL: clientBaseUrl,
			dangerouslyAllowBrowser: true,
			maxRetries: resolveRetryBudget(requestMaxRetries, 5),
			defaultHeaders: headers,
			fetch: debugFetch,
			...(sdkTimeoutMs !== undefined ? { timeout: sdkTimeoutMs } : {}),
			logLevel: "info",
			logger: OPENAI_SDK_LOGGER,
		}),
		copilotPremiumRequests,
		baseUrl,
		requestBaseUrl: clientBaseUrl,
		requestQuery,
		requestHeaders: headers,
		expectedAuthorization,
		getCapturedErrorResponse: () => capturedErrorResponse,
		clearCapturedErrorResponse: () => {
			capturedErrorResponse = undefined;
		},
	};
}

/**
 * Extract requestLevel and targetToolName from an OpenAI tool_choice wire format.
 * Used to determine whether DSML recovered tool calls should be admitted.
 */
function extractToolChoiceLevel(toolChoice: unknown): {
	requestLevel: "none" | "auto" | "required" | "named";
	targetToolName?: string;
} {
	if (toolChoice === "none") return { requestLevel: "none" };
	if (toolChoice === undefined || toolChoice === "auto") return { requestLevel: "auto" };
	if (toolChoice === "required") return { requestLevel: "required" };
	if (
		toolChoice &&
		typeof toolChoice === "object" &&
		"type" in toolChoice &&
		toolChoice.type === "function" &&
		"function" in toolChoice
	) {
		const fn = (toolChoice as { function?: { name?: string } }).function;
		if (fn && typeof fn === "object" && "name" in fn && typeof fn.name === "string") {
			return { requestLevel: "named", targetToolName: fn.name };
		}
	}
	return { requestLevel: "auto" };
}

function buildParams(
	model: Model<"openai-completions">,
	context: Context,
	options: OpenAICompletionsOptions | undefined,
	resolvedBaseUrl?: string,
	toolStrictModeOverride?: ToolStrictModeOverride,
): { params: OpenAICompletionsParams; toolStrictMode: AppliedToolStrictMode; effectiveToolChoice: unknown } {
	const compat = getCompat(model, resolvedBaseUrl);
	const messages = convertMessages(model, context, compat);
	maybeAddOpenRouterAnthropicCacheControl(model, messages);
	const supportsReasoningParams =
		(model.provider !== "github-copilot" || model.compat?.supportsReasoningEffort === true) &&
		!isGroqCompoundReasoningUnsupported(model) &&
		modelSupportsReasoningControl(model, resolvedBaseUrl);

	// Kimi (including via OpenRouter and Fireworks router-form IDs such as
	// `accounts/fireworks/routers/kimi-*`) calculates TPM rate limits based on
	// max_tokens, not actual output. The official Kimi K2 model guidance
	// (https://docs.fireworks.ai/models/kimi-k2) also requires `max_tokens` for
	// every call since the family can otherwise emit very long reasoning traces
	// before the final answer. Always send max_tokens — match the same
	// Kimi-family regex used by the compat detector.
	// Note: Direct kimi-code provider is handled by the dedicated Kimi provider in kimi.ts.
	const isKimi = model.id.includes("moonshotai/kimi") || /(^|\/)kimi[-.]/i.test(model.id);
	const effectiveMaxTokens = options?.maxTokens ?? (isKimi ? model.maxTokens : undefined);

	const requestModelId =
		model.wireModelId ??
		(model.provider === "fireworks"
			? toFireworksWireModelId(model.id)
			: model.provider === "firepass"
				? toFirepassWireModelId(model.id)
				: model.id);
	const params: OpenAICompletionsParams = {
		model: requestModelId,
		messages,
		stream: true,
	};
	let toolStrictMode: AppliedToolStrictMode = "none";

	if (compat.supportsUsageInStreaming !== false) {
		params.stream_options = { include_usage: true };
	}

	if (compat.supportsStore) {
		params.store = false;
	}

	if (effectiveMaxTokens) {
		if (compat.maxTokensField === "max_tokens") {
			params.max_tokens = effectiveMaxTokens;
		} else {
			params.max_completion_tokens = effectiveMaxTokens;
		}
	}

	if (options?.temperature !== undefined) {
		params.temperature = options.temperature;
	}
	if (options?.topP !== undefined) {
		params.top_p = options.topP;
	}
	if (options?.topK !== undefined) {
		params.top_k = options.topK;
	}
	if (options?.minP !== undefined) {
		params.min_p = options.minP;
	}
	if (options?.presencePenalty !== undefined) {
		params.presence_penalty = options.presencePenalty;
	}
	if (options?.repetitionPenalty !== undefined) {
		params.repetition_penalty = options.repetitionPenalty;
	}
	if (options?.stopSequences?.length) {
		const seqs = options.stopSequences;
		params.stop = seqs.length === 1 ? seqs[0] : seqs.slice(0, 4);
	}
	if (options?.frequencyPenalty !== undefined) {
		params.frequency_penalty = options.frequencyPenalty;
	}
	if (
		shouldSendServiceTier(
			options?.serviceTier,
			model.provider,
			compat.supportsServiceTier === true,
			modelSupportsUltrafastTier(model),
		)
	) {
		const resolved = resolveServiceTier(options?.serviceTier, model.provider);
		if (resolved === "flex" || resolved === "scale" || resolved === "priority") {
			params.service_tier = resolved;
		} else if (resolved === "ultrafast") {
			// Gate ultrafast to models that explicitly support it
			if (modelSupportsUltrafastTier(model)) {
				(params as Record<string, unknown>).service_tier = "ultrafast";
			}
			// else: silently omit ultrafast if model doesn't support it (fail-closed)
		}
	}

	if (context.tools?.length) {
		const builtTools = convertTools(context.tools, compat, toolStrictModeOverride);
		params.tools = builtTools.tools;
		toolStrictMode = builtTools.toolStrictMode;
	} else if (context.tools === undefined && hasToolHistory(context.messages)) {
		// Anthropic (via LiteLLM/proxy) requires the `tools` param when the conversation
		// contains tool_calls/tool_results, even when no tools are offered this turn.
		// Only inject the sentinel when the caller passed `context.tools = undefined`
		// (i.e. tools were not specified at all). An explicit `context.tools = []` means
		// the caller opted out of tools for this turn (as /btw and IRC background replies
		// do via AgentSession.runEphemeralTurn) — honour that intent and emit nothing,
		// so LiteLLM → Bedrock never sees an empty `toolConfig` block.
		params.tools = [];
	}

	if (options?.toolChoice) {
		const toolChoice = resolveToolChoice(model, options.toolChoice, compat);
		if (toolChoice.degraded && toolChoice.supportSource === "runtime") {
			logger.debug("openai-completions: degraded tool_choice after runtime capability discovery", {
				model: model.id,
				requestedLevel: toolChoice.requestedLevel,
				resolvedLevel: toolChoice.resolvedLevel,
				reason: toolChoice.reason,
			});
		}
		if (toolChoice.resolvedChoice !== undefined) {
			params.tool_choice = mapToOpenAICompletionsToolChoice(toolChoice.resolvedChoice);
		}
	}

	// Capture effective tool_choice before it might be deleted as redundant.
	// The DSML recovery filter uses this to determine which recovered calls to admit.
	const capturedToolChoice = params.tool_choice;

	if (params.tool_choice === "none" && (!Array.isArray(params.tools) || params.tools.length === 0)) {
		// `tool_choice: "none"` with no tools to gate is redundant and also
		// trips LiteLLM → Bedrock: the proxy serializes the directive into a
		// `toolConfig` block, and Bedrock requires `toolConfig.tools` to be
		// non-empty whenever the conversation already holds `toolUse`/`toolResult`
		// content. Drop it whenever the resolved tools list is missing or empty.
		// Side-channel turns hit this: `/btw` and IRC background replies route
		// through `AgentSession.runEphemeralTurn`, which sets `context.tools = []`
		// and `toolChoice: "none"` (see packages/coding-agent/src/session/agent-session.ts).
		delete params.tool_choice;
	}

	if (
		supportsReasoningParams &&
		options?.disableReasoning &&
		(model.provider === "github-copilot" || (model.provider === "venice" && model.thinking?.supportsOff === true))
	) {
		if (model.thinking?.supportsOff) params.reasoning_effort = "none";
	} else if (supportsReasoningParams && getMiniMaxThinkingMode(model, resolvedBaseUrl) === "toggle") {
		// MiniMax-M3 accepts an on/off switch, not reasoning_effort. Omitting
		// the switch preserves the OpenAI-compatible endpoint's default (on).
		if (options?.disableReasoning) params.thinking = { type: "disabled" };
		else if (options?.reasoning) params.thinking = { type: "adaptive" };
	} else if (supportsReasoningParams && compat.thinkingFormat === "zai" && model.reasoning) {
		// Z.ai uses binary thinking: { type: "enabled" | "disabled" }
		// Must explicitly disable since z.ai defaults to thinking enabled.
		const enabled = options?.reasoning && !options?.disableReasoning;
		params.thinking = { type: enabled ? "enabled" : "disabled" };
	} else if (supportsReasoningParams && compat.thinkingFormat === "qwen" && model.reasoning) {
		// Qwen uses top-level enable_thinking: boolean
		params.enable_thinking = !!options?.reasoning && !options?.disableReasoning;
	} else if (supportsReasoningParams && compat.thinkingFormat === "qwen-chat-template" && model.reasoning) {
		const enableThinking = !!options?.reasoning && !options?.disableReasoning;
		params.chat_template_kwargs = {
			enable_thinking: enableThinking,
			...(enableThinking && options?.reasoning
				? { reasoning_effort: mapReasoningEffort(options.reasoning, compat.reasoningEffortMap) }
				: {}),
		};
	} else if (supportsReasoningParams && compat.thinkingFormat === "openrouter" && model.reasoning) {
		// OpenRouter normalizes reasoning across providers via a nested reasoning object.
		// Without an explicit signal, OpenRouter defaults reasoning models to thinking, which
		// silently consumes the entire output budget on small `max_tokens` requests (e.g.
		// title generation). Honor `disableReasoning` to opt out cleanly.
		const openRouterParams = params as typeof params & {
			reasoning?: { effort?: string } | { enabled: false };
		};
		if (options?.disableReasoning) {
			openRouterParams.reasoning = { enabled: false };
		} else if (options?.reasoning) {
			openRouterParams.reasoning = {
				effort: mapReasoningEffort(options.reasoning, compat.reasoningEffortMap),
			};
		}
	} else if (
		supportsReasoningParams &&
		options?.reasoning &&
		!options?.disableReasoning &&
		model.reasoning &&
		compat.supportsReasoningEffort
	) {
		// OpenAI-style reasoning_effort
		if (model.provider === "github-copilot" || (model.provider === "opencode-go" && model.id === "kimi-k3.1-pro")) {
			requireSupportedEffort(model, options.reasoning as Effort);
		}
		params.reasoning_effort = mapReasoningEffort(options.reasoning, compat.reasoningEffortMap) as StandardEffort;
	} else if (
		supportsReasoningParams &&
		options?.disableReasoning &&
		!options?.reasoning &&
		model.reasoning &&
		compat.supportsReasoningEffort
	) {
		// Generic OpenAI-compatible effort endpoints do not expose a true off
		// switch. Use the model's lowest supported effort as the closest
		// transport-level approximation when callers request disabled reasoning.
		const minEffort = getSupportedEfforts(model)[0];
		if (minEffort === undefined) {
			throw new Error(`Model ${model.provider}/${model.id} has no supported reasoning efforts`);
		}
		params.reasoning_effort = mapReasoningEffort(
			minEffort as StandardEffort,
			compat.reasoningEffortMap,
		) as StandardEffort;
	}

	// OpenRouter provider routing preferences
	if (model.baseUrl.includes("openrouter.ai") && compat.openRouterRouting) {
		params.provider = compat.openRouterRouting;
	}

	// Vercel AI Gateway provider routing preferences
	if (model.baseUrl.includes("ai-gateway.vercel.sh") && model.compat?.vercelGatewayRouting) {
		const routing = model.compat.vercelGatewayRouting;
		if (routing.only || routing.order) {
			const gatewayOptions: Record<string, string[]> = {};
			if (routing.only) gatewayOptions.only = routing.only;
			if (routing.order) gatewayOptions.order = routing.order;
			params.providerOptions = { gateway: gatewayOptions };
		}
	}

	if (compat.extraBody) {
		// The resolved output limit owns the selected wire field; extraBody is a
		// free-form compatibility escape hatch and must not add a competing
		// max-token field or overwrite the resolved budget. tool_choice follows
		// the same discipline on both sides: an injected default (an endpoint
		// whose tool_choice default is "none", like IO Intelligence, would
		// otherwise stop tool calls) may only fill the gap on an ordinary turn
		// that offers tools but resolved no directive of its own. Explicit
		// directives — forced tools, retry reminders — stay untouched, and
		// turns that deliberately carry no tools keep their stripped shape
		// instead of re-adding tool_choice with an empty tools list.
		const { max_tokens, max_completion_tokens, max_output_tokens, tool_choice, ...restExtra } =
			compat.extraBody as Record<string, unknown>;
		if (
			tool_choice !== undefined &&
			params.tool_choice === undefined &&
			Array.isArray(params.tools) &&
			params.tools.length > 0
		) {
			params.tool_choice = tool_choice as ChatCompletionToolChoiceOption;
		}
		Object.assign(params, restExtra);
	}

	if (compat.disableReasoningOnToolChoice && params.tool_choice !== undefined) {
		// DeepSeek reasoning models accept tools/tool_choice, but reject that
		// control field while thinking is enabled. Keep the tool-selection
		// contract and suppress reasoning for this single request.
		delete params.reasoning_effort;
		delete params.reasoning;
	}

	if (compat.disableReasoningOnForcedToolChoice && isForcedToolChoice(params.tool_choice)) {
		// Backends like Kimi 400 with `tool_choice 'specified' is incompatible
		// with thinking enabled`. Suppress thinking for this single forced-tool
		// turn while keeping the tool-selection contract intact.
		delete params.reasoning_effort;
		delete params.reasoning;
		if (compat.thinkingFormat === "zai") {
			params.thinking = { type: "disabled" };
		}
	}

	applyOpenAIRequestTransformBody(params, model.requestTransform);
	if (!supportsReasoningParams) {
		delete params.reasoning;
		delete params.reasoning_effort;
		delete params.thinking;
		delete params.enable_thinking;
		delete params.chat_template_kwargs;
	}

	// Determine the effective tool_choice for DSML recovery filtering.
	// Use the captured tool_choice before deletion if available, otherwise check if compat.extraBody injected one.
	const effectiveToolChoice = capturedToolChoice ?? (compat.extraBody?.tool_choice as unknown);

	return { params, toolStrictMode, effectiveToolChoice };
}

function getOptionalNumberProperty(value: object, key: string): number | undefined {
	const property = Reflect.get(value, key);
	return typeof property === "number" ? property : undefined;
}

function getOptionalObjectProperty(value: object, key: string): object | undefined {
	const property = Reflect.get(value, key);
	return typeof property === "object" && property !== null ? property : undefined;
}

function getChoiceUsage(choice: ChatCompletionChunk.Choice): object | undefined {
	return getOptionalObjectProperty(choice, "usage");
}

/**
 * Get the service tier cost multiplier for Completions API.
 * Completions API applies the same multipliers as Codex for consistency.
 */
function getCompletionsServiceTierCostMultiplier(serviceTier: ServiceTier | undefined): number {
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

export function parseChunkUsage(
	rawUsage: object,
	model: Model<"openai-completions">,
	premiumRequests: number | undefined,
	serviceTier?: ServiceTier,
): AssistantMessage["usage"] {
	const promptTokenDetails = getOptionalObjectProperty(rawUsage, "prompt_tokens_details");
	const completionTokenDetails = getOptionalObjectProperty(rawUsage, "completion_tokens_details");
	const deepSeekCacheHitTokens = getOptionalNumberProperty(rawUsage, "prompt_cache_hit_tokens");
	const deepSeekCacheMissTokens = getOptionalNumberProperty(rawUsage, "prompt_cache_miss_tokens");
	const cachedTokens =
		getOptionalNumberProperty(rawUsage, "cached_tokens") ??
		(promptTokenDetails ? getOptionalNumberProperty(promptTokenDetails, "cached_tokens") : undefined) ??
		deepSeekCacheHitTokens ??
		0;
	// OpenRouter exposes cache writes via `prompt_tokens_details.cache_write_tokens`
	// and INCLUDES them in `prompt_tokens`. Without subtracting, cache-write tokens
	// leak into `input` (e.g. GLM/Anthropic via OpenRouter on a fresh cache).
	// Ref: https://openrouter.ai/docs/guides/best-practices/prompt-caching
	const cacheWriteTokens = promptTokenDetails
		? (getOptionalNumberProperty(promptTokenDetails, "cache_write_tokens") ?? 0)
		: 0;
	const reasoningTokens =
		(completionTokenDetails ? getOptionalNumberProperty(completionTokenDetails, "reasoning_tokens") : undefined) ?? 0;
	const promptTokens = getOptionalNumberProperty(rawUsage, "prompt_tokens") ?? 0;
	const input = Math.max(0, deepSeekCacheMissTokens ?? promptTokens - cachedTokens - cacheWriteTokens);
	// Per OpenAI's CompletionUsage spec, `reasoning_tokens` is a subset of
	// `completion_tokens` (which is the total billed output). Adding them would
	// double-count.
	const outputTokens = getOptionalNumberProperty(rawUsage, "completion_tokens") ?? 0;
	const reportedTotalTokens = getOptionalNumberProperty(rawUsage, "total_tokens") ?? 0;
	const componentTotalTokens = input + outputTokens + cachedTokens + cacheWriteTokens;
	const usage: AssistantMessage["usage"] = {
		input,
		output: outputTokens,
		cacheRead: cachedTokens,
		cacheWrite: cacheWriteTokens,
		totalTokens: Math.max(componentTotalTokens, reportedTotalTokens),
		...(reasoningTokens > 0 ? { reasoningTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...(premiumRequests !== undefined ? { premiumRequests } : {}),
	};
	calculateCost(model, usage);
	// Apply service tier cost multiplier (ultrafast = 6x, priority = 2x, flex = 0.5x)
	const multiplier = getCompletionsServiceTierCostMultiplier(serviceTier);
	if (multiplier !== 1) {
		usage.cost.input *= multiplier;
		usage.cost.output *= multiplier;
		usage.cost.cacheRead *= multiplier;
		usage.cost.cacheWrite *= multiplier;
		usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	}
	return usage;
}

function mapReasoningEffort(
	effort: NonNullable<OpenAICompletionsOptions["reasoning"]>,
	reasoningEffortMap: Partial<Record<NonNullable<OpenAICompletionsOptions["reasoning"]>, string>>,
): string {
	return reasoningEffortMap[effort] ?? effort;
}

function maybeAddOpenRouterAnthropicCacheControl(
	model: Model<"openai-completions">,
	messages: ChatCompletionMessageParam[],
): void {
	if (model.provider !== "openrouter" || !model.id.startsWith("anthropic/")) return;

	// Anthropic-style caching requires cache_control on a text part. Add a breakpoint
	// on the last user/assistant message (walking backwards until we find text content).
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "developer") continue;

		const content = msg.content;
		if (typeof content === "string") {
			msg.content = [
				Object.assign({ type: "text" as const, text: content }, { cache_control: { type: "ephemeral" } }),
			];
			return;
		}

		if (!Array.isArray(content)) continue;

		// Find last text part and add cache_control
		for (let j = content.length - 1; j >= 0; j--) {
			const part = content[j];
			if (part?.type === "text") {
				Object.assign(part, { cache_control: { type: "ephemeral" } });
				return;
			}
		}
	}
}

export function convertMessages(
	model: Model<"openai-completions">,
	context: Context,
	compat: ResolvedOpenAICompat,
): ChatCompletionMessageParam[] {
	const params: ChatCompletionMessageParam[] = [];

	const normalizeToolCallId = (id: string): string => {
		if (compat.requiresMistralToolIds) return normalizeMistralToolId(id, true);

		// Handle pipe-separated IDs from OpenAI Responses API
		// Format: {call_id}|{id} where {id} can be 400+ chars with special chars (+, /, =)
		// These come from providers like github-copilot, OpenAI code provider, opencode
		// Extract just the call_id part and normalize it
		if (id.includes("|")) {
			const [callId] = id.split("|");
			// Sanitize to allowed chars and truncate to 40 chars (OpenAI limit)
			return callId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
		}

		if (model.provider === "openai") return id.length > 40 ? id.slice(0, 40) : id;
		return id;
	};
	const transformedMessages = transformMessages(context.messages, model, id => normalizeToolCallId(id), {
		sampledVideoFrames:
			modelUsesSampledVideoFrames(model) && context.tools?.some(tool => tool.name === "video_read") === true,
	});

	type ToolCallReplaySlot = { kind: "mapped"; toolCallId: string } | { kind: "dropped" };
	const remappedToolCallIds = new Map<string, ToolCallReplaySlot[]>();
	let generatedToolCallIdCounter = 0;

	const generateFallbackToolCallId = (seed: string): string => {
		generatedToolCallIdCounter += 1;
		const hash = Bun.hash(`${model.provider}:${model.id}:${seed}:${generatedToolCallIdCounter}`).toString(36);
		return `call_${hash}`;
	};

	const rememberToolCallId = (originalId: string, slot: ToolCallReplaySlot): void => {
		const queue = remappedToolCallIds.get(originalId);
		if (queue) {
			queue.push(slot);
			return;
		}
		remappedToolCallIds.set(originalId, [slot]);
	};

	const consumeToolCallId = (originalId: string): ToolCallReplaySlot | undefined => {
		const queue = remappedToolCallIds.get(originalId);
		if (!queue || queue.length === 0) return undefined;
		const next = queue.shift();
		if (queue.length === 0) remappedToolCallIds.delete(originalId);
		return next;
	};

	const ensureToolCallId = (rawId: string, seed: string): string => {
		const normalized = normalizeToolCallId(rawId);
		if (normalized.trim().length > 0) return normalized;
		return generateFallbackToolCallId(seed);
	};

	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	// Composer-harness models need anchor/edit discipline pinned ahead of any
	// host prompt (see composer-discipline.ts for the observed failure modes).
	if (isComposerHarnessModel(model.id)) {
		systemPrompts.unshift(COMPOSER_EDIT_DISCIPLINE_PROMPT);
	}
	if (systemPrompts.length > 0) {
		const useDeveloperRole = model.reasoning && compat.supportsDeveloperRole;
		const role = useDeveloperRole ? "developer" : "system";
		// Default to one block per ordered system prompt so the leading prefix
		// stays byte-identical between turns and the provider's KV cache can
		// reuse it. Hosts whose chat templates reject follow-up system messages
		// (Qwen via vLLM, MiniMax, Alibaba Dashscope, Qwen Portal, …) opt out
		// via `compat.supportsMultipleSystemMessages = false`; in that mode we
		// coalesce into a single message joined by `\n\n`.
		if (compat.supportsMultipleSystemMessages) {
			for (const systemPrompt of systemPrompts) {
				params.push({ role, content: systemPrompt });
			}
		} else {
			params.push({ role, content: systemPrompts.join("\n\n") });
		}
	}

	let lastRole: string | null = null;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];
		// Some providers (e.g. Mistral/Devstral) don't allow user messages directly after tool results
		// Insert a synthetic assistant message to bridge the gap
		if (
			compat.requiresAssistantAfterToolResult &&
			lastRole === "toolResult" &&
			(msg.role === "user" || msg.role === "developer")
		) {
			params.push({
				role: "assistant",
				content: "I have processed the tool results.",
			});
		}

		const devAsUser = !compat.supportsDeveloperRole;
		if (msg.role === "user" || msg.role === "developer") {
			const role = !devAsUser && msg.role === "developer" ? "developer" : "user";
			if (typeof msg.content === "string") {
				const text = msg.content.toWellFormed();
				if (text.trim().length === 0) continue;
				params.push({
					role: role,
					content: text,
				});
			} else {
				const supportsImages = model.input.includes("image");
				const content: ChatCompletionContentPart[] = [];
				let omittedImages = false;
				for (const item of msg.content) {
					if (item.type === "text") {
						const text = item.text.toWellFormed();
						if (text.trim().length === 0) continue;
						content.push({
							type: "text",
							text,
						} satisfies ChatCompletionContentPartText);
					} else if (supportsImages) {
						content.push({
							type: "image_url",
							image_url: {
								url: `data:${item.mimeType};base64,${item.data}`,
							},
						} satisfies ChatCompletionContentPartImage);
					} else {
						omittedImages = true;
					}
				}
				if (omittedImages) {
					content.push({
						type: "text",
						text: NON_VISION_IMAGE_PLACEHOLDER,
					} satisfies ChatCompletionContentPartText);
				}
				if (content.length === 0) continue;
				params.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			// Some providers (e.g. Mistral) don't accept null content, use empty string instead
			const assistantMsg: ChatCompletionAssistantMessageParam = {
				role: "assistant",
				content: compat.requiresAssistantAfterToolResult ? "" : null,
			};

			const textBlocks = msg.content.filter(b => b.type === "text") as TextContent[];
			// Filter out empty text blocks to avoid API validation errors
			const nonEmptyTextBlocks = textBlocks.filter(b => b.text && b.text.trim().length > 0);
			if (nonEmptyTextBlocks.length > 0) {
				// Always send assistant content as a plain string. Some OpenAI-compatible
				// backends mirror array-of-text-block payloads back to the model literally,
				// causing recursive nested content in subsequent turns.
				assistantMsg.content = nonEmptyTextBlocks.map(b => b.text.toWellFormed()).join("");
			}

			// Handle thinking blocks
			const thinkingBlocks = msg.content.filter(b => b.type === "thinking") as ThinkingContent[];
			// Filter out empty thinking blocks to avoid API validation errors
			const nonEmptyThinkingBlocks = thinkingBlocks.filter(b => b.thinking && b.thinking.trim().length > 0);
			if (nonEmptyThinkingBlocks.length > 0) {
				if (compat.requiresThinkingAsText) {
					// Convert thinking blocks to plain text (no tags to avoid model mimicking them)
					const thinkingText = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n\n");
					const textContent = assistantMsg.content as Array<{ type: "text"; text: string }> | null;
					if (textContent) {
						textContent.unshift({ type: "text", text: thinkingText });
					} else {
						assistantMsg.content = [{ type: "text", text: thinkingText }];
					}
				} else if (compat.requiresReasoningContentForToolCalls) {
					// Use the signature from the first thinking block if available, but only for
					// recognized OpenAI-compat reasoning field names. Opaque signatures from other
					// providers (Anthropic encrypted, OpenAI Responses JSON) are not valid property names.
					const signature = nonEmptyThinkingBlocks[0].thinkingSignature;
					const recognizedFields = ["reasoning_content", "reasoning", "reasoning_text"];
					if (signature && recognizedFields.includes(signature)) {
						(assistantMsg as any)[signature] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				}
			}

			if (compat.thinkingFormat === "openai" && compat.requiresReasoningContentForToolCalls) {
				const streamedReasoningField = nonEmptyThinkingBlocks[0]?.thinkingSignature;
				const reasoningField =
					streamedReasoningField === "reasoning_content" ||
					streamedReasoningField === "reasoning" ||
					streamedReasoningField === "reasoning_text"
						? streamedReasoningField
						: (compat.reasoningContentField ?? "reasoning_content");
				const reasoningContent = (assistantMsg as any)[reasoningField];
				if (!reasoningContent) {
					const reasoning = (assistantMsg as any).reasoning;
					const reasoningText = (assistantMsg as any).reasoning_text;
					if (reasoning && reasoningField !== "reasoning") {
						(assistantMsg as any)[reasoningField] = reasoning;
					} else if (reasoningText && reasoningField !== "reasoning_text") {
						(assistantMsg as any)[reasoningField] = reasoningText;
					} else if (nonEmptyThinkingBlocks.length > 0) {
						(assistantMsg as any)[reasoningField] = nonEmptyThinkingBlocks.map(b => b.thinking).join("\n");
					}
				}
			}

			const storedToolCalls = msg.content.filter(b => b.type === "toolCall") as ToolCall[];
			const toolCalls: ToolCall[] = [];
			const plannedToolCalls: Array<{ call: ToolCall; toolCallId: string | null }> = [];
			for (const [storedIndex, tc] of storedToolCalls.entries()) {
				if (typeof tc.name === "string" && tc.name.trim().length > 0) {
					toolCalls.push(tc);
					plannedToolCalls.push({
						call: tc,
						toolCallId: ensureToolCallId(tc.id, `${i}:${storedIndex}:${tc.name}`),
					});
				} else {
					// Empty/whitespace function.name is schema-invalid on the wire; a
					// repaired pseudo-call keeps its non-empty name, but older persisted
					// sessions may still carry one. Reserve its ordered result slot as
					// dropped so duplicate-ID result pairing cannot be stolen by it.
					plannedToolCalls.push({ call: tc, toolCallId: null });
				}
			}
			for (const planned of plannedToolCalls) {
				rememberToolCallId(
					planned.call.id,
					planned.toolCallId === null ? { kind: "dropped" } : { kind: "mapped", toolCallId: planned.toolCallId },
				);
			}
			// Replay reasoning_content on assistant turns for backends that validate
			// thinking-mode history. DeepSeek V4 requires reasoning_content on EVERY
			// assistant turn once any prior turn included it — not just tool-call turns.
			// The replay logic has three tiers:
			//   1. Recover from thinking blocks with valid signatures (covers same-model replay
			//      where nonEmptyThinkingBlocks may have filtered out empty-text blocks)
			//   2. For providers that require the field but returned no reasoning at all
			//      (e.g. proxy-stripped reasoning_content), emit an empty string
			//   3. For providers that accept synthetic placeholders (Kimi, OpenRouter), emit "."
			// DeepSeek V4 rejects synthetic "." placeholders — it validates the exact value —
			// so the allowsSyntheticReasoningContentForToolCalls flag controls tier 3.
			const canUseSyntheticReasoningContent =
				compat.requiresReasoningContentForToolCalls &&
				compat.allowsSyntheticReasoningContentForToolCalls &&
				(compat.thinkingFormat === "openai" ||
					compat.thinkingFormat === "openrouter" ||
					compat.thinkingFormat === "zai");
			// DeepSeek reasoning models require reasoning_content on ALL assistant turns,
			// not just tool-call turns. Other providers (Kimi, OpenRouter) only require it
			// on tool-call turns.
			const needsReasoningOnAllTurns =
				compat.requiresReasoningContentForToolCalls && !compat.allowsSyntheticReasoningContentForToolCalls;
			const needsReasoningField = needsReasoningOnAllTurns || toolCalls.length > 0;
			let hasReasoningField =
				(assistantMsg as any).reasoning_content !== undefined ||
				(assistantMsg as any).reasoning !== undefined ||
				(assistantMsg as any).reasoning_text !== undefined;
			// Tier 1: Recover reasoning_content from ALL thinking blocks (including empty-text
			// ones) when the provider requires exact replay and rejects synthetic placeholders.
			// This covers the case where thinking blocks have valid signatures but were excluded
			// by the nonEmptyThinkingBlocks filter above, or where thinking text is empty but
			// the signature identifies the correct field name for replay.
			// Only recognized OpenAI-compat reasoning field names qualify — opaque signatures
			// from other providers (Anthropic encrypted, OpenAI Responses JSON, etc.) are not
			// valid property names for the wire message.
			if (
				needsReasoningField &&
				!hasReasoningField &&
				compat.requiresReasoningContentForToolCalls &&
				!compat.allowsSyntheticReasoningContentForToolCalls
			) {
				const allThinkingBlocks = msg.content.filter(b => b.type === "thinking") as ThinkingContent[];
				if (allThinkingBlocks.length > 0) {
					const signature = allThinkingBlocks[0].thinkingSignature;
					const recognizedFields = ["reasoning_content", "reasoning", "reasoning_text"];
					if (signature && recognizedFields.includes(signature)) {
						(assistantMsg as any)[signature] = allThinkingBlocks.map(b => b.thinking).join("\n");
						hasReasoningField = true;
					}
				}
			}
			// Tier 2: When the provider requires reasoning_content but there are genuinely no
			// thinking blocks at all (e.g. proxy stripped reasoning_content from the response),
			// emit an empty string. The field must be present; an empty string is the most honest
			// representation of "no reasoning was captured."
			if (
				needsReasoningField &&
				!hasReasoningField &&
				compat.requiresReasoningContentForToolCalls &&
				!compat.allowsSyntheticReasoningContentForToolCalls
			) {
				const reasoningField = compat.reasoningContentField ?? "reasoning_content";
				(assistantMsg as any)[reasoningField] = "";
				hasReasoningField = true;
			}
			// Tier 3: For providers that accept synthetic placeholders (Kimi, OpenRouter).
			if (toolCalls.length > 0 && canUseSyntheticReasoningContent && !hasReasoningField) {
				const reasoningField = compat.reasoningContentField ?? "reasoning_content";
				(assistantMsg as any)[reasoningField] = ".";
				hasReasoningField = true;
			}
			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = plannedToolCalls
					.filter((planned): planned is { call: ToolCall; toolCallId: string } => planned.toolCallId !== null)
					.map(({ call: tc, toolCallId }) => ({
						id: normalizeMistralToolId(toolCallId, compat.requiresMistralToolIds),
						type: "function" as const,
						function: {
							name: tc.name,
							arguments: serializeToolArguments(tc.arguments),
						},
					}));
				const reasoningDetails = toolCalls
					.filter(tc => tc.thoughtSignature)
					.map(tc => {
						try {
							return JSON.parse(tc.thoughtSignature!);
						} catch {
							return null;
						}
					})
					.filter(Boolean);
				if (reasoningDetails.length > 0) {
					(assistantMsg as any).reasoning_details = reasoningDetails;
				}
			}
			// DeepSeek requires non-null content when reasoning_content is present
			if (assistantMsg.content === null && hasReasoningField) {
				assistantMsg.content = "";
			}
			// Skip assistant messages that have no content, no tool calls, and no reasoning payload.
			// Some OpenAI-compatible backends require replaying reasoning-only assistant turns
			// so follow-up requests preserve the provider-specific reasoning field name.
			const content = assistantMsg.content;
			const hasContent =
				content !== null &&
				content !== undefined &&
				(typeof content === "string" ? content.length > 0 : content.length > 0);
			if (!hasContent && assistantMsg.tool_calls && compat.requiresAssistantContentForToolCalls) {
				assistantMsg.content = ".";
			}
			if (!hasContent && !assistantMsg.tool_calls && !hasReasoningField) {
				continue;
			}
			params.push(assistantMsg);
		} else if (msg.role === "toolResult") {
			// Batch consecutive tool results and collect all images
			const imageBlocks: Array<{ type: "image_url"; image_url: { url: string } }> = [];
			let emittedToolResult = false;
			let j = i;

			for (; j < transformedMessages.length && transformedMessages[j].role === "toolResult"; j++) {
				const toolMsg = transformedMessages[j] as ToolResultMessage;

				// Extract text and image content
				const textResult = toolMsg.content
					.filter(c => c.type === "text")
					.map(c => (c as TextContent).text)
					.join("\n");
				const supportsImages = model.input.includes("image");
				const hasImages = toolMsg.content.some(c => c.type === "image");
				const omittedImages = hasImages && !supportsImages;

				// Always send tool result with text (or placeholder if only images)
				const hasText = textResult.length > 0;
				const replaySlot = consumeToolCallId(toolMsg.toolCallId);
				// A tool call dropped for an empty function.name must not leave an
				// orphan role:"tool" message behind; strict backends reject both.
				if (replaySlot?.kind === "dropped") continue;
				const resolvedToolCallId =
					(replaySlot?.kind === "mapped" ? replaySlot.toolCallId : undefined) ??
					ensureToolCallId(toolMsg.toolCallId, `${j}:${toolMsg.toolName ?? "tool"}`);
				const toolResultContent = omittedImages
					? joinTextWithImagePlaceholder(textResult, true)
					: hasText
						? textResult
						: hasImages
							? "(see attached image)"
							: "";
				const toolResultMsg: ChatCompletionToolMessageParam = {
					role: "tool",
					content: toolResultContent.toWellFormed(),
					tool_call_id: normalizeMistralToolId(resolvedToolCallId, compat.requiresMistralToolIds),
				};
				if (compat.requiresToolResultName && toolMsg.toolName) {
					(toolResultMsg as any).name = toolMsg.toolName;
				}
				params.push(toolResultMsg);
				emittedToolResult = true;

				if (hasImages && supportsImages) {
					for (const block of toolMsg.content) {
						if (block.type === "image") {
							imageBlocks.push({
								type: "image_url",
								image_url: {
									url: `data:${block.mimeType};base64,${block.data}`,
								},
							});
						}
					}
				}
			}

			i = j - 1;

			// After all consecutive tool results, add a single user message with all images
			if (imageBlocks.length > 0) {
				if (compat.requiresAssistantAfterToolResult) {
					params.push({
						role: "assistant",
						content: "I have processed the tool results.",
					});
				}

				params.push({
					role: "user",
					content: [
						{
							type: "text",
							text: "Attached image(s) from tool result:",
						},
						...imageBlocks,
					],
				});
				lastRole = "user";
			} else if (emittedToolResult) {
				lastRole = "toolResult";
			}
			continue;
		}

		lastRole =
			msg.role === "developer"
				? model.reasoning && compat.supportsDeveloperRole
					? "developer"
					: "system"
				: msg.role;
	}

	return params;
}

function convertTools(
	tools: Tool[],
	compat: ResolvedOpenAICompat,
	toolStrictModeOverride?: ToolStrictModeOverride,
): BuiltOpenAICompletionTools {
	const adaptedTools = tools.map(tool => {
		const strict = !NO_STRICT && compat.supportsStrictMode !== false && tool.strict !== false;
		const baseParameters = flattenToolRootCombinators(toolWireSchema(tool));
		const adapted = adaptSchemaForStrict(baseParameters, strict);
		return {
			tool,
			baseParameters,
			parameters: adapted.schema,
			strict: adapted.strict,
		};
	});

	const requestedStrictMode = toolStrictModeOverride ?? compat.toolStrictMode;
	const toolStrictMode =
		requestedStrictMode === "none"
			? "none"
			: requestedStrictMode === "all_strict"
				? adaptedTools.every(tool => tool.strict)
					? "all_strict"
					: "none"
				: "mixed";

	return {
		tools: adaptedTools.map(({ tool, baseParameters, parameters, strict }) => {
			const includeStrict = toolStrictMode === "all_strict" || (toolStrictMode === "mixed" && strict);
			return {
				type: "function",
				function: {
					name: tool.name,
					description: tool.description || "",
					parameters: includeStrict ? parameters : baseParameters,
					// Only include strict if provider supports it. Some reject unknown fields.
					...(includeStrict && { strict: true }),
				},
			};
		}),
		toolStrictMode,
	};
}

function shouldRetryWithoutStrictTools(
	error: unknown,
	capturedErrorResponse: CapturedHttpErrorResponse | undefined,
	toolStrictMode: AppliedToolStrictMode,
	tools: Tool[] | undefined,
): boolean {
	if (!tools || tools.length === 0 || toolStrictMode !== "all_strict") {
		return false;
	}
	const status = extractHttpStatusFromError(error) ?? capturedErrorResponse?.status;
	if (status !== 400 && status !== 422) {
		return false;
	}
	const messageParts = [error instanceof Error ? error.message : undefined, capturedErrorResponse?.bodyText]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join("\n");
	return /wrong_api_format|mixed values for 'strict'|tool[s]?\b.*strict|\bstrict\b.*tool/i.test(messageParts);
}
function mapStopReason(reason: ChatCompletionChunk.Choice["finish_reason"] | string): {
	stopReason: StopReason;
	errorMessage?: string;
} {
	if (reason === null) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		default:
			return {
				stopReason: "error",
				errorMessage: `Provider finish_reason: ${reason}`,
			};
	}
}

/**
 * Detect compatibility settings from provider and baseUrl for known providers.
 * Provider takes precedence over URL-based detection since it's explicitly configured.
 * Returns a fully resolved OpenAICompat object with all fields set.
 */
export function detectCompat(model: Model<"openai-completions">): ResolvedOpenAICompat {
	return detectOpenAICompat(model);
}

/**
 * Get resolved compatibility settings for a model.
 * Uses explicit model.compat if provided, otherwise auto-detects from provider/URL.
 * @param model - The model configuration
 * @param resolvedBaseUrl - Optional resolved base URL (e.g., after GitHub Copilot proxy-ep resolution).
 */
function getCompat(model: Model<"openai-completions">, resolvedBaseUrl?: string): ResolvedOpenAICompat {
	return resolveOpenAICompat(model, resolvedBaseUrl);
}
