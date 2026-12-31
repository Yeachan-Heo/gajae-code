import type { EndpointConfiguration } from "@gajae-code/utils";
import type { ZodType, z } from "zod/v4";
import type { CustomApiRegistry } from "./api-registry";
import type { ProviderDiagnostic } from "./provider-diagnostic";
import type { BedrockOptions } from "./providers/amazon-bedrock";
import type { AnthropicCompactionRequest, AnthropicOptions } from "./providers/anthropic";
import type { AntigravityAcpConfig, AntigravityAcpOptions } from "./providers/antigravity-acp";
import type { AzureOpenAIResponsesOptions } from "./providers/azure-openai-responses";
import type { CursorOptions } from "./providers/cursor";
import type {
	DeleteArgs,
	DeleteResult,
	DiagnosticsArgs,
	DiagnosticsResult,
	GrepArgs,
	GrepResult,
	LsArgs,
	LsResult,
	McpResult,
	PiBashExecArgs,
	PiBashExecResult,
	PiEditExecArgs,
	PiEditExecResult,
	PiFindExecArgs,
	PiFindExecResult,
	PiGrepExecArgs,
	PiGrepExecResult,
	PiLsExecArgs,
	PiLsExecResult,
	PiReadExecArgs,
	PiReadExecResult,
	PiWriteExecArgs,
	PiWriteExecResult,
	ReadArgs,
	ReadResult,
	ShellArgs,
	ShellResult,
	WriteArgs,
	WriteResult,
} from "./providers/cursor/gen/agent_pb";
import type { DevinAcpConfig, DevinAcpOptions } from "./providers/devin-acp";
import type { GoogleOptions } from "./providers/google";
import type { GoogleInteractionsOptions } from "./providers/google-interactions";
import type { GoogleVertexOptions } from "./providers/google-vertex";
import type { KiroCodeWhispererOptions } from "./providers/kiro-codewhisperer";
import type { OllamaChatOptions } from "./providers/ollama";
import type { OpenAICodexResponsesOptions } from "./providers/openai-codex-responses";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
import type { OpenAIResponsesOptions } from "./providers/openai-responses";
import type { AssistantMessageEventStream } from "./utils/event-stream";
import type { FallbackAttemptToken, TransportFailureFacts } from "./utils/fallback-transport";
import type { UnicodeEscapeEvidence } from "./utils/json-parse";

export type { AssistantMessageEventStream } from "./utils/event-stream";

export type KnownApi =
	| "openai-completions"
	| "openai-responses"
	| "openai-codex-responses"
	| "azure-openai-responses"
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "google-generative-ai"
	| "google-interactions"
	| "google-vertex"
	| "ollama-chat"
	| "cursor-agent"
	| "devin-acp"
	| "antigravity-acp"
	| "kiro-codewhisperer-stream";
export type Api = KnownApi | (string & {});
export interface ApiOptionsMap {
	"anthropic-messages": AnthropicOptions;
	"bedrock-converse-stream": BedrockOptions;
	"openai-completions": OpenAICompletionsOptions;
	"openai-responses": OpenAIResponsesOptions;
	"openai-codex-responses": OpenAICodexResponsesOptions;
	"azure-openai-responses": AzureOpenAIResponsesOptions;
	"google-generative-ai": GoogleOptions;
	"google-interactions": GoogleInteractionsOptions;
	"google-vertex": GoogleVertexOptions;
	"ollama-chat": OllamaChatOptions;
	"cursor-agent": CursorOptions;
	"devin-acp": DevinAcpOptions;
	"antigravity-acp": AntigravityAcpOptions;
	"kiro-codewhisperer-stream": KiroCodeWhispererOptions;
}
// Compile-time exhaustiveness check - this will fail if ApiOptionsMap doesn't have all KnownApi keys
type _CheckExhaustive =
	ApiOptionsMap extends Record<KnownApi, StreamOptions>
		? Record<KnownApi, StreamOptions> extends ApiOptionsMap
			? true
			: ["ApiOptionsMap is missing some KnownApi values", Exclude<KnownApi, keyof ApiOptionsMap>]
		: ["ApiOptionsMap doesn't extend Record<KnownApi, StreamOptions>"];
true satisfies _CheckExhaustive;
export type OptionsForApi<TApi extends Api> =
	| StreamOptions
	| (TApi extends keyof ApiOptionsMap ? ApiOptionsMap[TApi] : never);

/** Canonical thinking transport used by a model. */
export type ThinkingControlMode =
	| "effort"
	| "budget"
	| "google-level"
	| "anthropic-adaptive"
	| "anthropic-budget-effort";

/** Canonical runtime vocabulary for provider thinking transports. */
export const THINKING_CONTROL_MODES = [
	"effort",
	"budget",
	"google-level",
	"anthropic-adaptive",
	"anthropic-budget-effort",
] as const satisfies readonly ThinkingControlMode[];

type _CheckThinkingControlModes = [
	Exclude<ThinkingControlMode, (typeof THINKING_CONTROL_MODES)[number]>,
	Exclude<(typeof THINKING_CONTROL_MODES)[number], ThinkingControlMode>,
] extends [never, never]
	? true
	: false;
true satisfies _CheckThinkingControlModes;

/** Per-model thinking capabilities used to clamp and map user-facing effort levels. */
export interface ThinkingConfig {
	/** Least intensive supported user-facing effort level. */
	minLevel: Effort;
	/** Most intensive supported user-facing effort level. */
	maxLevel: Effort;
	/**
	 * Optional explicit list of supported levels. When present, takes precedence over
	 * the `minLevel`..`maxLevel` range — used to encode discrete sets with gaps
	 * (e.g. Gemini 3 Pro supports `low` and `high` but not `medium`).
	 */
	levels?: readonly Effort[];
	/** Optional default effort applied when this model is selected. Falls back to global default if absent. */
	defaultLevel?: Effort;
	/**
	 * Whether the provider advertises off/no-reasoning as its default choice.
	 * Session resolution honors it when no explicit user or project default exists.
	 */
	defaultOff?: boolean;
	/**
	 * Whether the model supports an explicit off/no-reasoning level. `undefined` keeps
	 * legacy provider/API defaults; `false` hides Off and never sends a no-reasoning
	 * effort; `true` means Off is explicitly advertised (e.g. Copilot
	 * `reasoning_effort` includes `none`). Its presence also marks catalog thinking
	 * metadata as authoritative over id-based inference.
	 */
	supportsOff?: boolean;
	/** Provider-specific transport used to encode the selected effort. */
	mode: ThinkingControlMode;
}

export const KNOWN_PROVIDERS = [
	"alibaba-token-plan",
	"amazon-bedrock",
	"kiro",
	"azure-openai",
	"anthropic",
	"google",
	"google-ai-ultra",
	"google-vertex",
	"openai",
	"openai-codex",
	"opencodex",
	"kimi-code",
	"minimax-code",
	"minimax-code-cn",
	"github-copilot",
	"fireworks",
	"firepass",
	"fugu",
	"gitlab-duo",
	"cursor",
	"devin",
	"agy",
	"jetbrains-junie",
	"deepseek",
	"deepinfra",
	"xai",
	"groq",
	"cerebras",
	"openrouter",
	"kilo",
	"vercel-ai-gateway",
	"zai",
	"glm-zcode",
	"mistral",
	"minimax",
	"opencode-go",
	"commandcode-goat",
	"opencode-zen",
	"opengateway",
	"bizrouter",
	"mara",
	"synthetic",
	"cloudflare-ai-gateway",
	"huggingface",
	"litellm",
	"moonshot",
	"nvidia",
	"nanogpt",
	"ollama",
	"ollama-cloud",
	"qianfan",
	"qwen-portal",
	"sglang",
	"together",
	"venice",
	"vllm",
	"xiaomi",
	"xiaomi-token-plan-sgp",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-cn",
	"zenmux",
	"lm-studio",
	"omlx",
	"rapid-mlx",
] as const;

export type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

const KNOWN_PROVIDER_SET = new Set<string>(KNOWN_PROVIDERS);

export function isKnownProvider(provider: string): provider is KnownProvider {
	return KNOWN_PROVIDER_SET.has(provider);
}
export type Provider = KnownProvider | string;

import type { Effort } from "./model-thinking";

/** Token budgets for each thinking level (token-based providers only) */
export type ThinkingBudgets = { [key in Effort]?: number };

export type MessageAttribution = "user" | "agent";

export type ToolChoice =
	| "auto"
	| "none"
	| "any"
	| "required"
	| { type: "function"; name: string }
	| { type: "function"; function: { name: string } }
	| { type: "tool"; name: string };

export type ToolChoiceSupport = "none" | "auto" | "required" | "named";
export type ToolChoiceSupportSource = "static" | "derived" | "runtime";

export interface ToolChoiceCompat {
	/** Maximum supported tool_choice level. */
	toolChoiceSupport?: ToolChoiceSupport;
	/** Legacy flag for accepting the tool_choice parameter. */
	supportsToolChoice?: boolean;
	/** Legacy flag for forced tool_choice support. */
	supportsForcedToolChoice?: boolean;
	/** Whether the provider supports OpenAI ultrafast service tier. Default: false. */
	supportsUltrafastTier?: boolean;
}

// Base options all providers share
export type CacheRetention = "none" | "short" | "long";

/**
 * Service tier hint for processing priority / cost control.
 *
 * The unscoped values (`"auto"`, `"default"`, `"flex"`, `"scale"`,
 * `"priority"`) are passed through to providers that understand them
 * (OpenAI and DeepInfra's `service_tier` field directly; Anthropic translates
 * `"priority"` into `speed: "fast"` on supported Opus models).
 *
 * The scoped values target a specific provider family and behave as the
 * unscoped value on the matching provider, or `undefined` everywhere else.
 * They let users opt into priority on one family without paying premium
 * costs on the other when switching models mid-session.
 *
 * - `"openai-only"` → `"priority"` on `openai` and `OpenAI code provider`; ignored elsewhere.
 * - `"Anthropic model-only"` → `"priority"` on direct `anthropic` (not Bedrock/Vertex Anthropic model).
 */
export type ServiceTier =
	| "auto"
	| "default"
	| "flex"
	| "scale"
	| "priority"
	| "ultrafast"
	| "openai-only"
	| "claude-only";

/** Resolved tier — one of the values that providers actually consume on the wire. */
export type ResolvedServiceTier = Exclude<ServiceTier, "openai-only" | "claude-only">;

/** Parse a provider-reported service tier, leaving unknown response values for request fallback. */
export function parseResolvedServiceTier(value: unknown): ResolvedServiceTier | undefined {
	switch (value) {
		case "auto":
		case "default":
		case "flex":
		case "scale":
		case "priority":
		case "ultrafast":
			return value;
		default:
			return undefined;
	}
}

/**
 * Resolves a possibly scoped `ServiceTier` to the effective tier for the
 * given provider. Scoped values match their target family and otherwise
 * collapse to `undefined`; unscoped values pass through unchanged.
 */
export function resolveServiceTier(
	serviceTier: ServiceTier | null | undefined,
	provider: Provider | undefined,
): ResolvedServiceTier | undefined {
	if (!serviceTier) return undefined;
	switch (serviceTier) {
		case "openai-only":
			return provider === "openai" || provider === "openai-codex" ? "priority" : undefined;
		case "claude-only":
			return provider === "anthropic" ? "priority" : undefined;
		default:
			return serviceTier;
	}
}

/**
 * True when the (possibly scoped) tier should be sent as an OpenAI-compatible
 * `service_tier` request field. Custom providers must explicitly opt in through
 * `compat.supportsServiceTier` for the existing tiers or a model-specific
 * `supportsUltrafastTier` capability for ultrafast; unknown providers remain fail-closed.
 *
 * Note: ultrafast has an additional gating requirement via `modelSupportsUltrafastTier`
 * to ensure it is only sent to models that explicitly support it.
 */
export function shouldSendServiceTier(
	serviceTier: ServiceTier | null | undefined,
	provider: Provider | undefined,
	supportsServiceTier = false,
	supportsUltrafastTier = false,
): boolean {
	const resolved = resolveServiceTier(serviceTier, provider);
	if (provider === "deepinfra") return resolved === "priority";
	if (resolved === "ultrafast") {
		return provider === "openai" || provider === "openai-codex" || supportsUltrafastTier;
	}
	if (provider !== "openai" && provider !== "openai-codex" && !supportsServiceTier) return false;
	return resolved === "flex" || resolved === "scale" || resolved === "priority";
}

/**
 * True when a priority tier is realized as a fast-mode request on the provider's
 * wire protocol. Custom OpenAI-compatible proxies opt in explicitly rather than
 * inheriting support merely because their API shape resembles OpenAI.
 *
 * Note: ultrafast is distinct from priority and is not considered fast-mode.
 */
export function isFastModeEffectiveForProvider(
	serviceTier: ServiceTier | null | undefined,
	provider: Provider | undefined,
	supportsServiceTier = false,
): boolean {
	if (resolveServiceTier(serviceTier, provider) !== "priority") return false;
	return (
		provider === "openai" ||
		provider === "openai-codex" ||
		provider === "anthropic" ||
		provider === "deepinfra" ||
		supportsServiceTier
	);
}

/**
 * Premium-request weight contributed by sending priority to a provider
 * that supports it. Mirrors GitHub Copilot's `premiumRequests` accounting
 * so the "premium requests" stat aggregates priority traffic across the
 * OpenAI family and Anthropic fast-mode realizations.
 *
 * Returns 1 per resolved priority request, 0 otherwise.
 */
export function getPriorityPremiumRequests(
	serviceTier: ServiceTier | null | undefined,
	provider: Provider | undefined,
): number {
	return isFastModeEffectiveForProvider(serviceTier, provider) ? 1 : 0;
}

export interface ProviderSessionState {
	close(): void;
}

export interface ProviderResponseMetadata {
	status: number;
	headers: Record<string, string>;
	requestId?: string | null;
	metadata?: Record<string, unknown>;
}

export interface RawSseEvent {
	event: string | null;
	data: string;
	raw: string[];
}

/**
 * `fetch`-compatible function. Accepts any callable matching the standard
 * fetch signature; `preconnect` is optional because non-Bun runtimes (browsers,
 * test mocks) won't expose it.
 */
export type FetchImpl = ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) & {
	preconnect?: typeof globalThis.fetch.preconnect;
};

/**
 * Detached snapshot of one outbound provider request, handed to
 * {@link StreamOptions.onProviderDispatch} immediately before it is sent.
 * HTTP dispatches carry the wire method, headers, and body; ACP `session/prompt`
 * dispatches use the provider's ACP base URL, method `PROMPT`, empty headers,
 * and an omitted body.
 *
 * SENSITIVE: `url` (query included), `headers` (credentials) and `body`
 * (conversation content) must never be logged or persisted. `headers` and
 * `body` are copies; mutating them does not affect the request on the wire.
 * `body` is `undefined` when the request has no body or its body is not a
 * readable string/ArrayBuffer/view (streams and `Request` bodies are never
 * consumed).
 */
export interface ProviderDispatch {
	readonly api: Api;
	readonly url: string;
	readonly method: string;
	readonly headers: Headers;
	readonly body: string | Uint8Array | undefined;
}

/**
 * API key paired with the stored credential row that supplied it.
 *
 * `credentialId` is the opaque, non-secret row id; it is omitted for
 * external, env, or otherwise unknown keys.
 */
export interface ResolvedApiKey {
	apiKey: string;
	credentialId?: number;
	/**
	 * Auth configuration generation observed when this key was resolved. A request that
	 * reaches dispatch under a different generation holds a superseded credential.
	 */
	credentialGeneration?: number;
}

/**
 * Credential returned by an auth retry resolver.
 *
 * The optional admission callback lets an authority-bearing caller retain a
 * credential lease until the replacement provider request is actually
 * admitted. Ordinary callers can continue returning a string from
 * {@link StreamOptions.onAuthError}.
 */
export interface AuthRetryCredential extends ResolvedApiKey {
	onStreamCreated?: () => void;
}

export interface StreamOptions {
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
	presencePenalty?: number;
	repetitionPenalty?: number;
	/**
	 * Stop sequences. Anthropic encodes as `stop_sequences` (array, max 4);
	 * OpenAI chat-completions encodes as `stop` (string or array of up to 4);
	 * OpenAI Responses API has no `stop` field today (silently dropped by the
	 * provider when present).
	 */
	stopSequences?: string[];
	/**
	 * Frequency penalty (OpenAI). Penalizes new tokens based on existing frequency
	 * in the text so far. Range -2.0 to 2.0. Parallel to {@link presencePenalty}.
	 */
	frequencyPenalty?: number;
	maxTokens?: number;
	/** Explicit custom API handler scope for this execution; never inferred from model metadata. */
	customApiRegistry?: CustomApiRegistry;
	/** Captured routing only; credentials, ADC and callback authority remain live/shared. */
	endpointConfiguration?: EndpointConfiguration;
	signal?: AbortSignal;
	apiKey?: string;
	/**
	 * Stored credential row id that supplied `apiKey`. `streamSimple` records it
	 * as {@link AssistantMessage.credentialId} on every emitted message; leave it
	 * unset for external, env, or otherwise unknown keys.
	 */
	credentialId?: number;
	/** Auth configuration generation captured alongside `apiKey`, if known. */
	credentialGeneration?: number;
	/** Disables all transport-level replay; the fallback controller owns retries. */
	fallbackManaged?: boolean;
	/** Opaque token returned by beginAttempt for a managed transport invocation. */
	fallbackAttempt?: FallbackAttemptToken;
	/**
	 * Called when a provider returns 401 before any replay-unsafe assistant
	 * event has been emitted. Returning a different key retries the provider
	 * request once.
	 */
	onAuthError?: (
		provider: string,
		apiKey: string,
		error: unknown,
	) => Promise<string | AuthRetryCredential | undefined>;
	cacheRetention?: CacheRetention;
	/**
	 * Additional headers to include in provider requests.
	 * These are merged on top of model-defined headers.
	 */
	headers?: Record<string, string>;
	/**
	 * Optional explicit request attribution override for providers that support it.
	 */
	initiatorOverride?: MessageAttribution;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
	/**
	 * Maximum provider request retries for transports/SDKs that retry before a stream is established.
	 * Counts retries only, not the initial attempt. Providers keep their built-in default when unset.
	 */
	requestMaxRetries?: number;
	/**
	 * Maximum provider stream replay retries after a replay-safe transient stream failure.
	 * Counts retries only, not the initial stream attempt. Providers keep their built-in default when unset.
	 */
	streamMaxRetries?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 * For example, Anthropic uses `user_id` for abuse tracking and rate limiting.
	 */
	metadata?: Record<string, unknown>;
	/**
	 * Optional session identifier for providers that support session-based caching.
	 * Providers can use this to enable prompt caching, request routing, or other
	 * session-aware features. Ignored by providers that don't support it.
	 */
	sessionId?: string;
	/**
	 * Opaque conversation identity owned by the calling agent/session lifecycle.
	 * Unlike `sessionId`, this MUST NOT be synthesized from prompts, credentials,
	 * paths, cache keys, or other request content. Providers with a dedicated
	 * conversation header may use this only when their endpoint policy permits it.
	 */
	providerSessionId?: string;
	/**
	 * Provider-scoped mutable state store for this agent session.
	 * Providers can use this to persist transport/session state between turns.
	 */
	providerSessionState?: Map<string, ProviderSessionState>;
	/**
	 * Set by GJC for internal maintenance/one-shot work (context compaction,
	 * handoff and branch summaries, utility generations) rather than an
	 * interactive user turn. Agent-level providers use it to refuse requests they
	 * cannot serve instead of forwarding them to a billed upstream agent.
	 */
	maintenanceCall?: boolean;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 * The `scope` parameter carries the per-attempt identity for execution attribution.
	 */
	onPayload?: (
		payload: unknown,
		model?: Model<Api>,
		scope?: AttemptScopeRef,
		signal?: AbortSignal,
	) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Internal observation hook invoked by providers with the final outbound
	 * payload after `onPayload` has been resolved. Its return value is ignored.
	 * The agent loop uses it to capture the actual submitted tool list and wire
	 * tool choice for dispatch admission without installing a user payload hook.
	 */
	onPayloadObserved?: (
		payload: unknown,
		model?: Model<Api>,
		scope?: AttemptScopeRef,
		signal?: AbortSignal,
		/** Final declarations and choice in the response parser's namespace when wire names differ. */
		admission?: { canonicalNames: readonly string[]; toolChoice?: unknown },
	) => void;
	/**
	 * Optional callback for provider response metadata after headers are received.
	 * The `scope` parameter carries the per-attempt identity for execution attribution.
	 */
	onResponse?: (
		response: ProviderResponseMetadata,
		model?: Model<Api>,
		scope?: AttemptScopeRef,
		signal?: AbortSignal,
	) => void | Promise<void>;
	/**
	 * Internal dispatch-admission hook. Providers invoke this immediately before
	 * submitting an outbound request; stream forwarding retains a first-response
	 * fallback for custom providers that do not expose a transport seam.
	 */
	onStreamCreated?: () => void;
	/**
	 * Observe/reject hook invoked immediately before each actual provider dispatch:
	 * an HTTP send after every request transform (payload hooks, compression) and
	 * provider-local wait such as a mutation lock, or an ACP `session/prompt`
	 * submission after ACP setup awaits. Every network attempt, including SDK and
	 * provider retries and adapter-internal corrective resends, is observed and
	 * awaited.
	 *
	 * The hook has no authority to replace the request or the response: the
	 * dispatch it receives is a detached copy, and mutating it does not change the
	 * wire request. Throwing or rejecting rejects that dispatch with zero network
	 * I/O; the refusal is terminal, not retried, and the thrown error is the
	 * stream failure.
	 *
	 * SENSITIVE: the URL (including query), headers (credentials) and body
	 * (conversation content) must never be logged or persisted.
	 *
	 * A caller-supplied `client` owns its own HTTP stack, so observation there
	 * cannot be guaranteed and the hook is not invoked. With a caller-supplied
	 * `fetch`, the hook observes the handoff to that function, not any additional
	 * transformations or network requests it performs. Cache-prefix validation
	 * must exclude those custom transports.
	 */
	onProviderDispatch?: (dispatch: ProviderDispatch) => unknown;
	/** Internal authority policy: disable provider-owned retries and corrective replays. */
	disableProviderRetries?: boolean;
	/**
	 * Optional callback for raw Server-Sent Events as they arrive from HTTP streaming providers.
	 *
	 * Diagnostic only: provider implementations must ignore callback failures and must not
	 * let observers alter stream contents.
	 */
	onSseEvent?: (event: RawSseEvent, model?: Model<Api>, scope?: AttemptScopeRef) => void;
	/**
	 * Optional override for the first streamed event watchdog in milliseconds.
	 * Set to 0 to disable the first-event watchdog for this request.
	 */
	streamFirstEventTimeoutMs?: number;
	/**
	 * Optional override for the maximum idle gap between streamed events in milliseconds.
	 * Set to 0 to disable the inter-event idle watchdog for this request.
	 */
	streamIdleTimeoutMs?: number;
	/**
	 * Optional retry delay hook for tests and transports that need custom scheduling.
	 */
	providerRetryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	/**
	 * Optional `fetch` implementation override. Providers route every HTTP
	 * request — direct calls, SDK clients, and retry helpers — through this
	 * implementation when set. Defaults to `globalThis.fetch`. Providers that
	 * do not use `fetch` (Bedrock's AWS SDK transport, Cursor's HTTP/2
	 * channel) silently ignore the override.
	 */
	fetch?: FetchImpl;
	/**
	 * Authentication credential type selected for this request.
	 * Providers use this only when endpoint routing differs between API-key and OAuth credentials.
	 */
	authCredentialType?: "api_key" | "oauth";
	/** Cursor exec/MCP tool handlers (cursor-agent only). */
	execHandlers?: CursorExecHandlers;
	/**
	 * Devin CLI ACP provider configuration (devin-acp only). When absent, the
	 * provider spawns `devin acp` from PATH (or `GJC_DEVIN_CLI_PATH`) in the
	 * current working directory and applies the default permission policy.
	 */
	devinAcp?: DevinAcpConfig;
	/**
	 * Antigravity CLI ACP provider configuration (antigravity-acp only). When absent,
	 * the provider spawns `agy acp` from PATH (or `GJC_AGY_CLI_PATH`) in `"bridge"`
	 * mode (or `"agent"` when `GJC_AGY_MODE=agent`).
	 */
	antigravityAcp?: AntigravityAcpConfig;
	/** Per-attempt identity for execution attribution. Threaded into onPayload/onResponse calls. */
	attemptScope?: AttemptScopeRef;
}

/**
 * Low-level structural carrier for per-attempt identity attribution.
 *
 * Defined in `packages/ai` so that {@link SimpleStreamOptions} and provider
 * hook signatures can carry an attempt identity without a reverse dependency
 * on `packages/agent`. The concrete `AttemptScope` in `packages/agent` is
 * structurally assignable to this interface (same `attemptId` + `generation`
 * + `lineage` fields).
 */
export interface AttemptScopeRef {
	readonly attemptId: string;
	readonly generation: number;
	readonly lineage: string;
}

/**
 * Runaway-repetition guard thresholds, per stream channel. A number sets the
 * consecutive-repeat threshold; `false` disables that channel's guard.
 */
export interface RepetitionGuardOptions {
	thinking?: number | false;
	text?: number | false;
}

// Unified options with reasoning passed to streamSimple() and completeSimple()
export interface SimpleStreamOptions extends StreamOptions {
	reasoning?: Effort;
	/**
	 * Force-disable reasoning for the request even when the model supports it.
	 * Takes precedence over `reasoning`. Useful for fast utility calls
	 * (e.g. title generation) where the model would otherwise burn the entire
	 * output budget on internal thinking. Provider support is format-specific:
	 * some transports can disable reasoning directly, while generic
	 * effort-based OpenAI-compatible endpoints use the lowest supported effort.
	 */
	disableReasoning?: boolean;
	/**
	 * If true, request that the provider omit thinking/reasoning summaries
	 * from the response (e.g. Anthropic `thinking.display = "omitted"`,
	 * OpenAI Responses `reasoning.summary` left unset). The model still
	 * reasons internally; only the human-readable summary stream is dropped.
	 * Useful when the UI hides thinking blocks anyway and the summary is wasted bandwidth.
	 */
	hideThinkingSummary?: boolean;
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
	/** Cursor exec handlers for local tool execution */
	cursorExecHandlers?: CursorExecHandlers;
	/** Hook to handle tool results from Cursor exec */
	cursorOnToolResult?: CursorToolResultHandler;
	/** Optional tool choice override for compatible providers */
	toolChoice?: ToolChoice;
	/**
	 * Anthropic Messages only: request on-demand compaction instead of a reply.
	 * Other APIs ignore it. Callers gate it on `supportsAnthropicOnDemandCompaction`.
	 */
	anthropicCompaction?: AnthropicCompactionRequest;
	/** OpenAI service tier for processing priority/cost control. Ignored by non-OpenAI providers. */
	serviceTier?: ServiceTier;
	/** API format for Kimi Code provider: "openai" or "anthropic" (default: "anthropic") */
	kimiApiFormat?: "openai" | "anthropic";
	/** API format for Synthetic provider: "openai" or "anthropic" (default: "openai") */
	syntheticApiFormat?: "openai" | "anthropic";
	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;
	/**
	 * Runaway-repetition guard thresholds, per stream channel. Honoured by the
	 * openai-completions transport; ignored by providers without a guard.
	 * Defaults: thinking = DEFAULT_REPETITION_THRESHOLD, text = false — visible
	 * output is a deliverable and intentional repetition there (logs, fixtures,
	 * tables, generated code) must survive byte for byte (#5627).
	 */
	repetitionGuard?: RepetitionGuardOptions;
}

// Generic StreamFunction with typed options
export type StreamFunction<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi>,
) => AssistantMessageEventStream;

export interface TextSignatureV1 {
	v: 1;
	id: string;
	phase?: "commentary" | "final_answer";
}

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string; // e.g., for OpenAI responses, message metadata (legacy id string or TextSignatureV1 JSON)
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string; // e.g., for OpenAI responses, the reasoning item ID
	itemId?: string; // item.id from output_item.added, used to match output_item.done
	readonly provenance?: "summary" | "raw" | "mixed";
	readonly summaryText?: string;
	readonly rawText?: string;
}

export interface RedactedThinkingContent {
	type: "redactedThinking";
	data: string;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 encoded image data
	mimeType: string; // e.g., "image/jpeg", "image/png"
}

/** Private audio. The URL is externalized to a session blob; never render or serialize the metadata wholesale. */
export interface AudioAttachment {
	audio_url: string;
	durationSeconds?: number;
	format?: { type: "audio/pcm"; sample_rate: number };
	codec?: string;
	sampleRate?: number;
	channels?: number;
	waveform?: number[];
}

/** Local attachment. Only videoId is part of the Responses request. */
export interface VideoReferenceContent {
	type: "video";
	videoId: string;
	mimeType: string;
	sourcePath: string;
	/** Local file identity at attachment time. Required for local decoding, never sent to the provider. */
	sourceIdentity?: string;
	/** Private, sampled visual input for Codex Astra only. Never ordinary user images. */
	codexPreview?:
		| {
				durationSeconds: number;
				width: number;
				height: number;
				frames: NonNullable<VideoReadMediaWireOutput["frames"]>;
		  }
		| string;
}

// Responses client media shapes adapted from oh-my-pi (MIT), 180c1f056c8d.
export interface VideoReadFrameOptions {
	fps: number;
	crop?: { x: number; y: number; width: number; height: number } | null;
	size?: { width: number; height: number } | null;
}

export interface VideoMetadataToolCallMetadata {
	type: "video_metadata";
	providerItemId: string;
	execution: "client";
	videoId: string;
}

export interface VideoReadToolCallMetadata {
	type: "video_read";
	providerItemId: string;
	execution: "client";
	videoId: string;
	startSeconds: number;
	endSeconds: number;
	modalities: ("frames" | "audio")[];
	frames?: VideoReadFrameOptions | null;
	compression?: number | null;
}

export type ToolCallProviderMetadata = VideoMetadataToolCallMetadata | VideoReadToolCallMetadata;

export interface VideoMetadataWireOutput {
	duration_seconds: number;
	width: number;
	height: number;
	source_fps?: number | null;
	has_audio: boolean;
}

export interface VideoReadMediaWireOutput {
	frames?: { timestamp_seconds: number; image_url: string }[] | null;
	audio?: { start_seconds: number; audio_url: string } | null;
}

export type ToolResultProviderMetadata = (
	| { type: "audio_read"; execution: "client"; output: AudioAttachment }
	/** Ordinary read result. Keep its local reference and selected images out of generic tool content. */
	| {
			type: "video_file";
			execution: "client";
			output: { reference: VideoReferenceContent; frames?: NonNullable<VideoReadMediaWireOutput["frames"]> };
	  }
	| { type: "video_metadata"; execution: "client"; output: VideoMetadataWireOutput | string }
	| { type: "video_read"; execution: "client"; output: VideoReadMediaWireOutput | string }
) & {
	/** An ordinary Codex function result, not a native Responses item. */
	codex?: true;
};

export interface ToolCall {
	type: "toolCall";
	providerMetadata?: ToolCallProviderMetadata;
	id: string;
	name: string;
	arguments: Record<string, any>;
	thoughtSignature?: string; // Google-specific: opaque signature for reusing thought context
	intent?: string; // Harness-level intent metadata extracted from traced tool arguments
	/**
	 * Original wire-level name when the tool was invoked via OpenAI's custom-tool
	 * mechanism (e.g., `apply_patch`). Set by `openai-responses` on receive so
	 * the history-replay path can re-emit the call as `custom_tool_call` with
	 * its paired tool-result as `custom_tool_call_output`. Absent for regular
	 * JSON function tools.
	 */
	customWireName?: string;
	/**
	 * Set when the provider detected the argument JSON was not safely executable —
	 * the model hit its output-token limit (or the response was otherwise cut short)
	 * before emitting a complete arguments object, the terminal payload was malformed,
	 * the streamed and terminal payloads conflicted, or the tool-call identity was
	 * ambiguous on the wire. The `arguments` field then holds a best-effort partial
	 * parse and must not be executed as-is; the agent loop rejects the call with a
	 * retryable, reason-specific error instead.
	 */
	incompleteArguments?: boolean;
	/**
	 * When `incompleteArguments` is set, the typed cause so the agent loop can give
	 * reason-specific recovery guidance:
	 *  - `"truncated"`: the response was cut short mid-arguments (output-token limit).
	 *  - `"malformed"`: the terminal arguments did not decode to a valid JSON object.
	 *  - `"conflicting"`: the streamed and terminal argument payloads disagree.
	 *  - `"ambiguous"`: the tool-call identity could not be unambiguously resolved
	 *    (duplicate `call_id`, id/call_id collision, etc.), so attribution is unsafe.
	 * Absent when `incompleteArguments` is not set. Existing callers that read only
	 * `incompleteArguments` continue to work.
	 */
	incompleteArgumentsReason?: "truncated" | "malformed" | "conflicting" | "ambiguous";
	/**
	 * Set by current producers when raw argument JSON carries unsafe Unicode
	 * data, such as malformed escape evidence or a decoded unpaired surrogate.
	 * Valid JSON `\uXXXX` escapes are canonical spellings of the decoded string
	 * and current producers do not set this flag for them.
	 *
	 * Legacy producers may still set the flag for any escaped non-ASCII spelling.
	 * The agent loop keeps its bounded legacy resample/display-safe behavior for
	 * those calls while consuming the transient evidence below.
	 */
	escapedNonAsciiArguments?: boolean;
	/**
	 * Bounded, payload-free evidence for raw Unicode argument data. Current
	 * producers attach it only for unsafe data; legacy producers may attach
	 * non-malformed positional evidence used by the display-safe compatibility
	 * path. The agent consumes and removes this transient field before the
	 * tool-call message can become durable.
	 */
	escapedUnicodeArgumentEvidence?: UnicodeEscapeEvidence;
}

export interface Usage {
	/** Non-cached input tokens (matches the bucket the provider bills as new input). */
	input: number;
	/** Total output tokens for the turn, including thinking, assistant text, and tool-call argument tokens. */
	output: number;
	/** Tokens read from the prompt cache. */
	cacheRead: number;
	/** Tokens written to the prompt cache (cache creation). */
	cacheWrite: number;
	/** Sum of input + output + cacheRead + cacheWrite. */
	totalTokens: number;
	/** Copilot premium-request counter, when applicable. */
	premiumRequests?: number;
	/**
	 * Reasoning/thinking tokens included in `output`, when the provider reports them
	 * (OpenAI `output_tokens_details.reasoning_tokens`, Google `thoughtsTokenCount`).
	 * Always a subset of `output` — non-reasoning output is `output - reasoningTokens`.
	 *
	 * Providers that don't expose this leave it undefined rather than guessing;
	 * `undefined` means unknown, NOT zero.
	 */
	reasoningTokens?: number;
	/**
	 * Cache-write TTL breakdown (Anthropic only). When set, the components sum to
	 * `cacheWrite`. Absent providers do not populate this.
	 */
	cttl?: {
		ephemeral5m?: number;
		ephemeral1h?: number;
	};
	/**
	 * Server-side tool invocations made during this turn (Anthropic web_search /
	 * web_fetch, OpenAI built-in tools when reported). Counts requests, not tokens.
	 */
	server?: {
		webSearch?: number;
		webFetch?: number;
	};
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";
export type AssistantErrorKind =
	| "provider_safety_stop"
	| "local_empty_response"
	| "local_snapshot_failure"
	| "local_buffer_overflow"
	| "local_dispatch_refusal";
/**
 * Structured, shape-only staging-buffer overflow diagnostic carried on the
 * terminal `AssistantMessage`. Attached only by the agent runtime from its own
 * identity-checked overflow error; every field is a closed vocabulary literal
 * or a locally synthesized number.
 */
export interface AssistantBufferOverflowDiagnostic {
	/** Rejecting stage from the closed managed-local-failure vocabulary. */
	stage: string;
	/** Which provisional cap tripped. */
	exceeded: "events" | "bytes" | "both";
	/** Events retained in the batch at rejection (post-compaction). */
	stagedEventCount: number;
	/** Bytes retained in the batch at rejection (post-compaction). */
	stagedBytes: number;
	/** Serialized size of the event that was rejected. */
	incomingEventBytes: number;
	maxStagedEvents: number;
	maxStagedBytes: number;
}

export interface OpenAIResponsesHistoryPayload {
	type: "openaiResponsesHistory";
	provider?: string;
	dt?: boolean;
	items: Array<Record<string, unknown>>;
}

/** Signed Anthropic on-demand compaction block, preserved verbatim for replay. */
export interface AnthropicCompactionBlock {
	type: "compaction";
	content: string;
	signature: string;
	[key: string]: unknown;
}

export interface AnthropicCompactionPayload {
	type: "anthropicCompaction";
	provider: string;
	/** Non-secret endpoint identity (scheme, host, normalized path) that issued the signed block; replay is bound to it. */
	endpoint?: string;
	block: AnthropicCompactionBlock;
}

export type ProviderPayload = OpenAIResponsesHistoryPayload | AnthropicCompactionPayload;

export interface UserMessage {
	role: "user";
	videoReferences?: VideoReferenceContent[];
	audioAttachments?: AudioAttachment[];
	content: string | (TextContent | ImageContent)[];
	/** True if the message was injected by the system (e.g., auto-continue). */
	synthetic?: boolean;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface DeveloperMessage {
	role: "developer";
	content: string | (TextContent | ImageContent)[];
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	timestamp: number; // Unix timestamp in milliseconds
}

/**
 * First cached-prefix layer the client changed relative to the previous request
 * from the same agent, in provider cache order (tools → system → messages).
 *
 * - `initial`: first request observed by this agent; nothing to compare.
 * - `append`: the previous request is an exact prefix; any cache miss is provider-side.
 * - `model`: a different provider/model, which never shares a prompt cache.
 * - `tools`: tool specs changed.
 * - `system`: the system prompt changed.
 * - `messages`: a previously sent message was rewritten or removed.
 * - `options`: prompt bytes were unchanged but a serialization-affecting request
 *   option (tool choice, reasoning, service tier) changed, which adapters may
 *   use to rewrite the provider payload.
 */
export type PromptPrefixChange = "initial" | "append" | "model" | "tools" | "system" | "messages" | "options";

/** Per-request prompt-prefix fingerprint that separates client prefix mutation from provider cache eviction. */
export interface PromptPrefixTelemetry {
	/** xxHash64 (hex) over the model, serialization-affecting options, system prompt, tool specs, and every message. */
	hash: string;
	/** Messages sent in this request. */
	messages: number;
	/** Leading messages byte-identical to the previous request's messages. */
	reusedMessages: number;
	/** Messages in the previous request (0 on the initial request). */
	previousMessages: number;
	change: PromptPrefixChange;
	/** Role of the previously sent message that was rewritten or removed (only for `messages`). */
	divergedRole?: Message["role"];
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | RedactedThinkingContent | ToolCall)[];
	api: Api;
	provider: Provider;
	model: string;
	responseId?: string; // Provider-specific response/message identifier when the upstream API exposes one
	/** Effective service tier reported by the provider, or the sent tier when the provider omits it. */
	serviceTier?: ResolvedServiceTier;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	/**
	 * Bounded, redaction-safe failure classifier for a terminal provider/runtime
	 * failure (a safe token matching `[A-Za-z0-9._-]{1,64}`), e.g.
	 * `upstream_stream_interrupted`. Set by the provider/agent that owns the
	 * classifier; never raw provider text and not a retry-admission fact (retry
	 * policy keys on `transportFailure`), with one exception: `invalid_tool_call`
	 * admits the bounded retry under default retry settings.
	 */
	errorCode?: string;
	errorKind?: AssistantErrorKind;
	/**
	 * Structured, shape-only diagnostic for a terminal local staging-buffer
	 * overflow (`errorKind: "local_buffer_overflow"`). Attached only by the
	 * agent runtime from its own identity-checked overflow error, so a
	 * foreign, self-labeled error cannot populate it. Every field is a closed
	 * vocabulary literal or a locally synthesized number — parent surfaces
	 * render this instead of trusting the free-form `errorMessage`.
	 */
	bufferOverflow?: AssistantBufferOverflowDiagnostic;
	/** HTTP status surfaced by the provider when the request failed. Populated by every provider's catch block alongside `errorMessage` so consumers (auth retry, telemetry, UI) can branch without regex-scraping the message. */
	errorStatus?: number;
	/**
	 * Bounded, redaction-safe provider failure family, minted ONLY by a provider
	 * adapter from structured provider metadata (SDK error fields or an explicit
	 * SSE protocol error envelope). It is additive diagnostics: it never changes
	 * the terminal outcome, the fixed error message, retry admission, or the
	 * legacy heuristic `errorStatus`, and it is absent whenever the provider
	 * supplied no trustworthy structured evidence.
	 */
	providerDiagnostic?: ProviderDiagnostic;
	/** Typed upstream failure facts retained for retry classification without parsing errorMessage. */
	transportFailure?: TransportFailureFacts;
	/**
	 * Stable identifiers for request features the provider silently dropped
	 * during this turn (e.g. `"priority"`). Set when a server-side rejection
	 * triggered an in-provider fallback retry that succeeded without the
	 * feature. Callers can use this to sync user-facing toggles back to the
	 * server's actual state.
	 */
	disabledFeatures?: string[];
	/**
	 * Anthropic on-demand compaction proof: the raw stop reason was `compaction`
	 * or a `compaction` block actually streamed. Set only by the Anthropic
	 * provider on the request that asked for a summary; an ordinary reply never
	 * carries it, so a compaction consumer can reject a plain `stop` answer
	 * instead of accepting its text as the summary.
	 */
	compaction?: boolean;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	timestamp: number; // Unix timestamp in milliseconds
	duration?: number; // Request duration in milliseconds
	ttft?: number; // Time to first token in milliseconds
	/** Prompt-prefix fingerprint of the request that produced this message. */
	promptPrefix?: PromptPrefixTelemetry;
	/**
	 * Stored credential row id that authenticated the request producing this
	 * message. An opaque, non-secret number only; absent for external, env, or
	 * unknown keys.
	 */
	credentialId?: number;
}

export interface ToolResultMessage<TDetails = any> {
	role: "toolResult";
	providerMetadata?: ToolResultProviderMetadata;
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[]; // Supports text and images
	details?: TDetails;
	isError: boolean;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Timestamp when output was pruned (ms since epoch). Undefined if unpruned. */
	prunedAt?: number;
	timestamp: number; // Unix timestamp in milliseconds
}

export type Message = UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage;

export type CursorExecHandlerResult<T> = { result: T; toolResult?: ToolResultMessage } | T | ToolResultMessage;

export type CursorToolResultHandler = (
	result: ToolResultMessage,
) => ToolResultMessage | undefined | Promise<ToolResultMessage | undefined>;

export interface CursorMcpCall {
	name: string;
	providerIdentifier: string;
	toolName: string;
	toolCallId: string;
	args: Record<string, unknown>;
	rawArgs: Record<string, Uint8Array>;
}

export interface CursorShellStreamCallbacks {
	onStdout(data: string): void;
	onStderr(data: string): void;
}

export interface CursorPiCall<TArgs> {
	args: TArgs;
	toolCallId: string;
	/** Per-exec cancellation signal; aborted when the caller aborts or the local exec deadline fires. */
	signal?: AbortSignal;
	/** Marks a started mutation that must settle before Cursor can terminalize the exec. */
	markNonAbortable?: () => void;
}

export interface CursorExecHandlers {
	read?: (
		args: ReadArgs,
		signal?: AbortSignal,
		/** Marks a started non-abortable operation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<ReadResult>>;
	ls?: (
		args: LsArgs,
		signal?: AbortSignal,
		/** Marks a started non-abortable operation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<LsResult>>;
	grep?: (args: GrepArgs, signal?: AbortSignal) => Promise<CursorExecHandlerResult<GrepResult>>;
	write?: (
		args: WriteArgs,
		signal?: AbortSignal,
		/** Marks a started non-abortable mutation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<WriteResult>>;
	delete?: (
		args: DeleteArgs,
		signal?: AbortSignal,
		/** Marks a started non-abortable mutation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<DeleteResult>>;
	shell?: (
		args: ShellArgs,
		signal?: AbortSignal,
		/** Marks a started non-abortable operation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<ShellResult>>;
	shellStream?: (
		args: ShellArgs,
		callbacks: CursorShellStreamCallbacks,
		signal?: AbortSignal,
		/** Marks a started non-abortable operation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<ShellResult>>;
	diagnostics?: (args: DiagnosticsArgs, signal?: AbortSignal) => Promise<CursorExecHandlerResult<DiagnosticsResult>>;
	mcp?: (
		call: CursorMcpCall,
		signal?: AbortSignal,
		/** Marks a started non-abortable operation so the exec terminal waits for settlement. */
		markNonAbortable?: () => void,
	) => Promise<CursorExecHandlerResult<McpResult>>;
	piRead?: (call: CursorPiCall<PiReadExecArgs>) => Promise<CursorExecHandlerResult<PiReadExecResult>>;
	piBash?: (call: CursorPiCall<PiBashExecArgs>) => Promise<CursorExecHandlerResult<PiBashExecResult>>;
	piEdit?: (call: CursorPiCall<PiEditExecArgs>) => Promise<CursorExecHandlerResult<PiEditExecResult>>;
	piWrite?: (call: CursorPiCall<PiWriteExecArgs>) => Promise<CursorExecHandlerResult<PiWriteExecResult>>;
	piGrep?: (call: CursorPiCall<PiGrepExecArgs>) => Promise<CursorExecHandlerResult<PiGrepExecResult>>;
	piFind?: (call: CursorPiCall<PiFindExecArgs>) => Promise<CursorExecHandlerResult<PiFindExecResult>>;
	piLs?: (call: CursorPiCall<PiLsExecArgs>) => Promise<CursorExecHandlerResult<PiLsExecResult>>;
	onToolResult?: CursorToolResultHandler;
}

/**
 * Plain JSON Schema document used by extension-authored tools (legacy TypeBox
 * emits this shape). Distinguished from Zod at runtime via {@link isZodSchema}.
 */
export type TJsonSchema = Record<string, unknown>;

/**
 * Schema type accepted by the {@link Tool} interface.
 *
 * Canonical authoring uses Zod. Extension compat may supply a JSON Schema
 * object (including TypeBox static schema objects).
 */
export type TSchema = ZodType | TJsonSchema;

/** Resolve parameter types for tool execution / handlers. */
export type Static<S> = S extends ZodType ? z.infer<S> : S extends { static: infer T } ? T : unknown;

export type RawArgumentRejectionCode =
	| "ask-question-body-required"
	| "ask-deep-interview-metadata-required"
	| "ask-deep-interview-single-question-required"
	| "ask-deep-interview-question-body-required"
	| "ask-intent-review-requires-positive-round"
	| "ask-intent-contract-requires-non-empty-authority"
	| "ask-deep-interview-metadata-requires-deep-interview-gate"
	| "ask-round-zero-metadata-requires-full-topology-fields"
	| "todo-write-unknown-root-key"
	| "todo-write-unknown-op-entry-key"
	| "todo-write-unknown-op-value"
	| "todo-write-done-drop-requires-target"
	| "todo-write-unknown-init-entry-key";

/**
 * Optional structured detail attached to a raw-argument rejection. The fixed
 * per-code guidance in `RAW_ARGUMENT_REJECTION_MESSAGES` explains the shape;
 * this names what the caller actually sent that was wrong, so a retry can
 * differ from the failed call.
 */
export interface RawArgumentRejectionDetail {
	/** Offending keys, or the offending value, in payload order. */
	readonly rejectedKeys?: readonly string[];
	/**
	 * Correction for a rejected key whose replacement is exact and
	 * unambiguous. Never populate this from fuzzy or edit-distance matching:
	 * a wrong suggestion costs more turns than no suggestion.
	 */
	readonly hint?: string;
}

export type RawArgumentValidationResult =
	| { outcome: "passthrough" }
	| { outcome: "accept"; arguments: ToolCall["arguments"] }
	| { outcome: "reject"; code?: RawArgumentRejectionCode; detail?: RawArgumentRejectionDetail };

export interface Tool<TParameters extends TSchema = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	/** Optional pre-coercion adapter for narrowly scoped raw argument recovery or rejection. */
	rawArgumentValidation?: (arguments_: ToolCall["arguments"]) => RawArgumentValidationResult;
	/** If true, tool is strictly typed and validated against the parameters schema before execution */
	strict?: boolean;
	/**
	 * Optional grammar constraint for OpenAI custom-tool emission.
	 * When set, providers that support grammar-constrained tools (currently only
	 * `openai-responses` against models with the right capability flag) may emit
	 * this tool as `{type: "custom", format: {type: "grammar", …}}` instead of a
	 * JSON function tool. Other providers ignore the field.
	 */
	customFormat?: { syntax: "lark" | "regex"; definition: string };
	/**
	 * Optional wire-level name used when this tool is emitted as a custom tool
	 * (e.g. OpenAI's `{type: "custom"}` shape). Models trained on specific tool
	 * names — like GPT-5 on `apply_patch` — need to see that exact name on the
	 * wire, but it may differ from the harness-internal `name`. The agent-loop
	 * dispatcher matches both `name` and `customWireName` so returned tool
	 * calls route correctly. Absent for regular JSON function tools.
	 */
	customWireName?: string;
	/**
	 * Optional safe projection for tool arguments or results. Extensions use this
	 * only for explicitly opt-in, display-safe summaries.
	 */
	safeSummary?: (kind: "args" | "result", value: unknown) => string | undefined;
	/** Allowlisted argument/result field names for a safe fallback summary. */
	safeSummaryFields?: { args?: string[]; result?: string[] };
}

export interface Context {
	systemPrompt?: string[];
	messages: Message[];
	tools?: Tool[];
}

export type AssistantMessageEvent =
	| { type: "start"; contentIndex?: undefined; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "reasoning_summary_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "reasoning_summary_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "reasoning_summary_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			contentIndex?: undefined;
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			message: AssistantMessage;
	  }
	| {
			type: "error";
			contentIndex?: undefined;
			reason: Extract<StopReason, "aborted" | "error">;
			error: AssistantMessage;
			partial?: AssistantMessage;
	  }
	| {
			type: "toolChoiceIncapability";
			contentIndex?: undefined;
			api: string;
			provider: string;
			model: string;
			requestedLevel: ToolChoiceSupport;
			resolvedLevel: ToolChoiceSupport;
			reason: string;
			registryKey: string;
	  };

/**
 * Compatibility settings for openai-completions API.
 * Use this to override URL-based auto-detection for custom providers.
 */
export interface OpenAICompat extends ToolChoiceCompat {
	/** Whether the provider supports the `store` field. Default: auto-detected from URL. */
	supportsStore?: boolean;
	/** Whether the provider supports the `developer` role (vs `system`). Default: auto-detected from URL. */
	supportsDeveloperRole?: boolean;
	/**
	 * Whether to forward the agent session id as vendor-neutral session-identity
	 * headers (`session_id`, `x-session-id`) on every chat-completions request.
	 * Off by default. Opt in for OpenAI-compatible proxies/relays that route on
	 * session affinity or reuse a server-side prompt cache keyed by session.
	 * First-party OpenAI does not need this (it has its own gated injection in
	 * the openai-responses provider). Headers are only added when a non-empty
	 * session id is available and are never allowed to overwrite a header the
	 * caller already set via `headers`/`requestTransform`.
	 */
	sendSessionHeaders?: boolean;
	/**
	 * Whether an OpenAI Responses transport may forward the agent session id
	 * as `session_id` and `x-client-request-id` affinity headers for an
	 * explicitly configured custom relay. First-party OpenAI uses its canonical
	 * HTTPS origin automatically; known non-OpenAI providers remain excluded.
	 */
	supportsResponsesSessionAffinity?: boolean;
	/**
	 * Whether an OpenAI-compatible endpoint accepts the `service_tier` request
	 * field. Disabled by default for custom providers; opt in only when the proxy
	 * preserves or intentionally realizes OpenAI priority processing.
	 */
	supportsServiceTier?: boolean;
	/**
	 * Whether the model explicitly supports the ultrafast service tier.
	 * Only models that set this flag will send ultrafast tier to the API.
	 * Models: gpt-6-astra, gpt-6.1-sol, gpt-6.2-astra, and gpt-6.2-sol.
	 */
	supportsUltrafastTier?: boolean;
	/** Allow client-side video_read only on first-party OpenAI Astra Responses. */
	supportsVideoRead?: boolean;
	/**
	 * Tool names the provider reserves for its own built-ins and refuses to
	 * accept as custom function declarations. A colliding tool is **dropped**
	 * from the declared tools array rather than renamed: a renamed function
	 * tool would come back as a `function_call` under the wire alias, and that
	 * path does not populate `Tool.customWireName`, leaving the agent-loop
	 * dispatcher unable to route it — trading a loud 400 for a silent
	 * unresolvable call. Dropping the declaration is intentionally a loss of
	 * capability, leaving the agent in the same state as any provider that
	 * simply has no such tool. The filter preserves declaration order and does
	 * not mutate the caller's array.
	 *
	 * Without this, one reserved name rejects the ENTIRE tools array with a
	 * single 400 and no tokens ever stream — every agent carrying that tool
	 * fails 100% of the time on that provider.
	 *
	 * Resolution precedence: an explicit array (including `[]`) on the model's
	 * `compat` replaces the built-in provider default, so `[]` opts a reserved
	 * provider out of the drop entirely.
	 */
	reservedToolNames?: string[];
	/**
	 * Whether the provider's chat-completions endpoint accepts multiple
	 * leading `system`/`developer` messages. When false, ordered system
	 * prompts are coalesced into a single message joined by `\n\n` so
	 * strict chat templates (e.g. Qwen-served via vLLM, MiniMax) accept
	 * the request. Default: detected per provider/baseUrl. Canonical
	 * OpenAI/Azure/OpenRouter/Cerebras/Together/Fireworks/Groq/DeepSeek/
	 * Mistral/xAI/Z.ai/GitHub Copilot/Zenmux are treated as `true`;
	 * unknown or strict-template hosts default to `false`. Setting this
	 * to `true` preserves separate blocks, which is preferred for
	 * KV-cache reuse when the trailing prompt changes between calls.
	 */
	supportsMultipleSystemMessages?: boolean;
	/** Whether the provider supports `reasoning_effort`. Default: auto-detected from URL. */
	supportsReasoningEffort?: boolean;
	/** Optional mapping from pi-ai reasoning levels to provider/model-specific `reasoning_effort` values. */
	reasoningEffortMap?: Partial<Record<Effort, string>>;
	/** Whether the provider supports `stream_options: { include_usage: true }` for token usage in streaming responses. Default: true. */
	supportsUsageInStreaming?: boolean;
	/** Which field to use for max tokens. Default: auto-detected from URL. */
	maxTokensField?: "max_completion_tokens" | "max_tokens";
	/** Whether tool results require the `name` field. Default: auto-detected from URL. */
	requiresToolResultName?: boolean;
	/** Whether a user message after tool results requires an assistant message in between. Default: auto-detected from URL. */
	requiresAssistantAfterToolResult?: boolean;
	/** Whether thinking blocks must be converted to text blocks with <thinking> delimiters. Default: auto-detected from URL. */
	requiresThinkingAsText?: boolean;
	/** Whether tool call IDs must be normalized to Mistral format (exactly 9 alphanumeric chars). Default: auto-detected from URL. */
	requiresMistralToolIds?: boolean;
	/** Format for reasoning/thinking parameter. "openai" uses reasoning_effort, "openrouter" uses reasoning: { effort }, "zai" uses thinking: { type: "enabled" | "disabled" } (also used by Moonshot Kimi), "qwen" uses top-level enable_thinking, and "qwen-chat-template" uses chat_template_kwargs.enable_thinking. Default: "openai". */
	thinkingFormat?: "openai" | "openrouter" | "zai" | "qwen" | "qwen-chat-template";
	/** Which reasoning content field to emit on assistant messages. Default: auto-detected. */
	reasoningContentField?: "reasoning_content" | "reasoning" | "reasoning_text";
	/** Whether assistant tool-call messages must include reasoning content. Default: false. */
	requiresReasoningContentForToolCalls?: boolean;
	/** Whether the provider accepts a synthetic placeholder (e.g. ".") for missing reasoning_content on tool-call turns. Default: true. Set to false for providers like DeepSeek that validate the exact reasoning_content value. */
	allowsSyntheticReasoningContentForToolCalls?: boolean;
	/** Whether assistant tool-call messages must include non-empty content. Default: false. */
	requiresAssistantContentForToolCalls?: boolean;
	/** Whether the provider supports the `tool_choice` parameter. Default: true. */
	supportsToolChoice?: boolean;
	/** Whether `tool_choice` may force a tool (`required` / named tool). Default: true. */
	supportsForcedToolChoice?: boolean;
	/**
	 * Drop reasoning fields (`reasoning_effort`, OpenRouter `reasoning`) for
	 * the request when `tool_choice` forces a tool call. Mirrors the Anthropic
	 * `disableThinkingIfToolChoiceForced` rule for backends like Kimi that
	 * 400 with `tool_choice 'specified' is incompatible with thinking
	 * enabled` whenever both are present. Default: auto-detected (Kimi).
	 */
	disableReasoningOnForcedToolChoice?: boolean;
	/**
	 * Drop reasoning fields (`reasoning_effort`, OpenRouter `reasoning`) for
	 * any request that sends `tool_choice`. Use for providers/models that accept
	 * tools and `tool_choice`, but reject `tool_choice` while thinking is enabled.
	 * Default: auto-detected (DeepSeek reasoning models).
	 */
	disableReasoningOnToolChoice?: boolean;
	/** OpenRouter-specific routing preferences. Only used when baseUrl points to OpenRouter. */
	openRouterRouting?: OpenRouterRouting;
	/** Vercel AI Gateway routing preferences. Only used when baseUrl points to Vercel AI Gateway. */
	vercelGatewayRouting?: VercelGatewayRouting;
	/** Extra fields to include in request body (e.g. gateway routing hints for OpenClaw-style proxies). */
	extraBody?: Record<string, unknown>;
	/** Whether the provider supports the `strict` field in tool definitions. Default: auto-detected per provider/baseUrl (conservative for unknown providers). */
	supportsStrictMode?: boolean;
	/** Whether tool schemas must be sent either all strict or all non-strict. Undefined keeps the existing per-tool mixed behavior. */
	toolStrictMode?: "all_strict" | "none";
}

/**
 * Compatibility settings for anthropic-messages API.
 * Use this to disable features that strict-by-default Anthropic accepts but
 * that proxy gateways (Vertex AI, AWS Bedrock-style fronts, etc.) reject.
 */
export interface AnthropicCompat extends ToolChoiceCompat {
	/**
	 * Drop the top-level `strict: true` field on tool definitions. Vertex AI's
	 * Anthropic-compatible endpoint rejects unknown tool fields with
	 * `tools.<n>.custom.strict: Extra inputs are not permitted`.
	 */
	disableStrictTools?: boolean;
	/**
	 * Map adaptive thinking (`thinking: { type: "adaptive" }`) to
	 * `{ type: "enabled", budget_tokens }`. Vertex AI rejects the `adaptive`
	 * tag with `Input tag 'adaptive' ... does not match any of the expected
	 * tags: 'disabled', 'enabled'`.
	 */
	disableAdaptiveThinking?: boolean;
	/** Whether tools may include Anthropic's per-tool eager_input_streaming flag. Default: true. */
	supportsEagerToolInputStreaming?: boolean;
	/** Whether the provider accepts the `tool_choice` parameter at all. Default: true. */
	supportsToolChoice?: boolean;
	/** Whether `tool_choice` may force a tool (`any` / named `tool`). Default: true except known incompatible Anthropic models. */
	supportsForcedToolChoice?: boolean;
	/** Whether long prompt-cache retention (`ttl: "1h"`) is supported. Default: true for canonical Anthropic API. */
	supportsLongCacheRetention?: boolean;
	/**
	 * Prompt-cache transport accepted by this Anthropic-compatible endpoint.
	 * Canonical Anthropic defaults to `"automatic"`; Claude-family models on
	 * noncanonical compatible endpoints default to `"explicit"`; non-Claude
	 * compatible endpoints default to `"none"`. Set `"automatic"` to opt into
	 * top-level caching, `"none"` to opt out, or `"explicit"` for block markers.
	 */
	promptCacheMode?: "none" | "explicit" | "automatic";
}

/**
 * OpenRouter provider routing preferences.
 * Controls which upstream providers OpenRouter routes requests to.
 * @see https://openrouter.ai/docs/provider-routing
 */
export interface OpenRouterRouting {
	/** List of provider slugs to exclusively use for this request (e.g., ["amazon-bedrock", "anthropic"]). */
	only?: string[];
	/** List of provider slugs to try in order (e.g., ["anthropic", "openai"]). */
	order?: string[];
}

/**
 * Vercel AI Gateway routing preferences.
 * Controls which upstream providers the gateway routes requests to.
 * @see https://vercel.com/docs/ai-gateway/models-and-providers/provider-options
 */
export interface VercelGatewayRouting {
	/** List of provider slugs to exclusively use for this request (e.g., ["bedrock", "anthropic"]). */
	only?: string[];
	/** List of provider slugs to try in order (e.g., ["anthropic", "openai"]). */
	order?: string[];
}

// Model interface for the unified model system

export interface ModelRequestTransform {
	/** Named request-shaping preset. `openai-proxy` removes OpenAI SDK telemetry headers and uses a generic Gajae-Code User-Agent. */
	profile?: "openai-proxy";
	/** Header names to remove from the final outbound request. Case-insensitive. */
	stripHeaders?: string[];
	/** Headers to set after stripping; use null to remove a header explicitly. */
	setHeaders?: Record<string, string | null>;
	/** Extra request body fields merged after provider defaults; protected core request keys are ignored. */
	extraBody?: Record<string, unknown>;
}

/** Provenance used when resolving a model's default request output budget. */
export type ModelMaxTokensSource = "configured" | "discovered";

export interface ModelCost {
	input: number; // $/million tokens
	output: number; // $/million tokens
	cacheRead: number; // $/million tokens
	cacheWrite: number; // $/million tokens
}

export interface LongContextPricing {
	/** Input-token count above which the long-context rates apply to the full request. */
	threshold: number;
	cost: ModelCost;
}

/** Input modalities a model can accept from a request. */
export type ModelInput = "text" | "image" | "audio" | "video";

export interface Model<TApi extends Api = any> {
	id: string;
	name: string;
	api: TApi;
	provider: Provider;
	baseUrl: string;
	reasoning: boolean;
	input: ModelInput[];
	/**
	 * Output modalities the model can produce. Defaults to text-only when
	 * unset. A model that lists `"image"` advertises image-generation support
	 * (e.g. an OpenAI-compatible `gpt-image` model behind a proxy), which the
	 * `generate_image` tool uses to route requests without first-party
	 * provider/id heuristics.
	 */
	output?: ("text" | "image")[];
	/**
	 * Per-model tool-calling capability when discovery explicitly advertises it.
	 * Absent defers to the provider contract; `false` rejects routes that depend on a
	 * local follow-up tool call, and `true` records verified tool support (e.g. Ollama's
	 * `/api/show` `tools` capability).
	 */
	supportsTools?: boolean;
	cost: ModelCost;
	/** Optional long-context rates selected from the request's total input-token count. */
	longContextPricing?: LongContextPricing;
	/**
	 * Additional prompt-length price tiers discovered from a provider catalog. When present,
	 * the highest tier whose threshold the request exceeds applies to the whole request;
	 * `longContextPricing` mirrors the lowest tier for single-tier consumers.
	 */
	longContextPricingTiers?: LongContextPricing[];
	/** Premium Copilot requests charged per user-initiated request (defaults to 1). */
	premiumMultiplier?: number;
	contextWindow: number;
	maxTokens: number;
	/** Explicit models.yml/model-override authority; absent keeps the safe transport default. */
	maxTokensSource?: ModelMaxTokensSource;
	headers?: Record<string, string>;
	/**
	 * Streaming transport override. When `"pi-native"`, `streamSimple` routes
	 * the request to the model's `baseUrl` via the auth-gateway's
	 * `POST /v1/pi/stream` endpoint instead of dispatching the per-API
	 * provider client. The `baseUrl` must point at an `gjc auth-gateway`
	 * (or compatible) host; `headers.Authorization` (or `apiKey` resolved by
	 * the registry) carries the gateway bearer.
	 *
	 * Used by containerized GJC installs to route every LLM call through a
	 * sidecar gateway that holds the real provider credentials. The model's other
	 * metadata (pricing, context window, thinking config, …) still resolves locally; only the streaming
	 * dispatch is redirected.
	 */
	transport?: "pi-native";
	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;
	/** Preferred model to switch to when context promotion is triggered (model id or provider/id). */
	contextPromotionTarget?: string;
	/** Provider-facing model id when it differs from the local selector id. */
	wireModelId?: string;
	/** Declarative request shaping for OpenAI-compatible proxy providers. */
	requestTransform?: ModelRequestTransform;
	/** Default prompt-cache retention preference for this model when the request omits one. */
	cacheRetention?: CacheRetention;
	/** Configured inter-event idle timeout for this model, in milliseconds. */
	streamIdleTimeoutMs?: number;
	/** Provider-assigned priority value (lower = higher priority). */
	priority?: number;
	/** Canonical thinking capability metadata for this model. */
	thinking?: ThinkingConfig;
	/**
	 * Set by live discovery when transport or reasoning capabilities were explicitly
	 * advertised by the provider. Dynamic merge keeps these authoritative fields over
	 * the static seed.
	 */
	advertisedCapabilities?: boolean;
	/** Compatibility overrides per API. If not set, auto-detected from baseUrl. */
	compat?: TApi extends "openai-completions" | "openai-responses"
		? OpenAICompat
		: TApi extends "anthropic-messages"
			? AnthropicCompat
			: TApi extends
						| "bedrock-converse-stream"
						| "google-generative-ai"
						| "google-vertex"
						| "ollama-chat"
						| "azure-openai-responses"
						| "openai-codex-responses"
				? ToolChoiceCompat
				: never;
	/**
	 * Which shape to use when exposing the OpenAI code backend `apply_patch` tool to this model.
	 * Generated catalog policy sets `"freeform"` for first-party GPT-5 Responses
	 * models that support OpenAI custom tools with a Lark grammar. The freeform
	 * variant sends a raw patch string with no JSON envelope.
	 * - `"function"` or undefined: JSON function-tool with `{input: string}` (spec §1.2).
	 */
	applyPatchToolType?: "freeform" | "function";
	/**
	 * Force OAuth-style request shaping for providers whose API key prefix doesn't
	 * match an OAuth token (e.g. routing Anthropic traffic through a proxy that
	 * expects Anthropic Code framing). When true, the streaming layer sets
	 * `options.isOAuth = true` for the underlying provider call.
	 */
	isOAuth?: boolean;
}

/** True when a model explicitly opts into OpenAI-compatible `service_tier` forwarding. */
export function modelSupportsServiceTier(model: Pick<Model, "compat"> | undefined): boolean {
	return Boolean(model?.compat && "supportsServiceTier" in model.compat && model.compat.supportsServiceTier === true);
}

/** True when a model explicitly opts into OpenAI ultrafast service tier support. */
export function modelSupportsUltrafastTier(model: Pick<Model, "compat"> | undefined): boolean {
	return Boolean(
		model?.compat && "supportsUltrafastTier" in model.compat && model.compat.supportsUltrafastTier === true,
	);
}
