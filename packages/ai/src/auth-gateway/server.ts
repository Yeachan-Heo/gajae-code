/**
 * gjc auth-gateway HTTP server.
 *
 * Accepts a provider-scoped provider-format request (OpenAI chat-completions, Anthropic
 * messages, OpenAI Responses) and dispatches through pi-ai's `streamSimple()`
 * — which handles credential injection, anthropic-beta headers, OpenAI code backend
 * websocket transport, and all the per-provider intricacies. The gateway is
 * pure protocol translation: foreign wire → gjc Context → pi-ai stream() →
 * gjc events → foreign wire.
 *
 * Endpoints:
 *   GET  /healthz                          → unauth; ok + version
 *   GET  /v1/usage                         → aggregated provider usage (5-min per-credential cache via AuthStorage)
 *   GET  /v1/credentials/check             → per-credential auth probe (diagnose 401s in a multi-account pool)
 *   GET  /v1/models                        → list models from the selected provider scope
 *   POST /v1/chat/completions              → OpenAI chat-completions in/out
 *   POST /v1/messages                      → Anthropic messages in/out
 *   POST /v1/responses                     → OpenAI Responses in/out
 */

import { logger } from "@gajae-code/utils";
import { cleanReason } from "../auth-broker/redact";
import type { AuthStorage } from "../auth-storage";
import { Effort } from "../model-thinking";
import * as anthropicMessages from "../providers/anthropic-messages-server";
import * as openaiChat from "../providers/openai-chat-server";
import { CODEX_BASE_URL } from "../providers/openai-codex/constants";
import * as openaiResponses from "../providers/openai-responses-server";
import * as piNative from "../providers/pi-native-server";
import { streamSimple } from "../stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	AuthRetryCredential,
	Context,
	Model,
	Provider,
	SimpleStreamOptions,
} from "../types";
import { beginAttempt, classifyFallbackTrigger } from "../utils/fallback-transport";
import { assertAuthenticatedOrLoopback, hostHeaderMatchesBind, parseBind } from "../utils/parse-bind";
import { REPETITION_GUARD_ERROR_CODE } from "../utils/stream-repetition-guard";
import {
	captureRequestHeaders,
	corsHeaders,
	isAuthorized,
	isNoAuthBrowserOriginRequest,
	json,
	resolvePeer,
	withCors,
} from "./http";
import type {
	AuthGatewayServerHandle,
	AuthGatewayServerOptions,
	AuthGatewayFormatModule as FormatModule,
	AuthGatewayParsedRequest as ParsedFormatRequest,
} from "./types";
import { AUTH_GATEWAY_PROVIDER_APIS, DEFAULT_AUTH_GATEWAY_BIND } from "./types";

// ParsedFormatRequest / ParsedFormatOptions / FormatModule come from ./types.

export type ModelResolver = (modelId: string) => Model<Api> | undefined;

export interface AuthGatewayBootOptions extends AuthGatewayServerOptions {
	/** Source of credentials. Caller wires this to a broker-backed AuthStorage. */
	storage: AuthStorage;
	/**
	 * Current broker-backed scope authority. When supplied, this is checked on
	 * every request so a live broker snapshot removal immediately fails closed.
	 */
	hasProviderCredential: () => boolean;
	/** Refresh the dispatch cache from the current broker snapshot before use. */
	reloadProviderCredentials: (signal?: AbortSignal) => Promise<void>;
	/** Confirm that the selected key is still present in the current authority snapshot. */
	validateProviderCredential: (provider: string, apiKey: string) => boolean;
	/**
	 * Resolve a client-requested model id to a pi-ai Model. Caller supplies
	 * this from a ModelRegistry (lives in `coding-agent` to avoid an inverse
	 * dependency in `pi-ai`).
	 */
	resolveModel: ModelResolver;
	/** Supplier for the source-backed model catalog used by `/v1/models`. */
	listModels: () => Iterable<Model<Api>>;
	/**
	 * Live inbound bearer allow-list. When omitted, `bearerTokens` stays the
	 * process snapshot. A non-empty result replaces that snapshot for later
	 * requests, so a rotated token stops matching. An empty result or a thrown
	 * read keeps the last non-empty set and does not open no-auth mode.
	 */
	currentBearerTokens?: (signal: AbortSignal) => ReadonlySet<string> | Promise<ReadonlySet<string>>;
}

export interface AuthGatewayModelCatalog {
	readonly models: readonly Model<Api>[];
	resolve(modelId: string): Model<Api> | undefined;
}

function modelApiForProvider(provider: Provider): Api | undefined {
	return AUTH_GATEWAY_PROVIDER_APIS[provider];
}

/**
 * Whether a model can be served through the broker-backed auth gateway.
 *
 * Bedrock's credential chain is process-local AWS authority, not a broker
 * credential. Advertising a native Bedrock model from this gateway would let
 * direct callers bypass the broker boundary (and make readiness lie about a
 * model the gateway cannot authenticate). Keep this predicate shared with the
 * CLI readiness checks so every entry point applies the same fence.
 */
export function isAuthGatewayModelBrokerConsumable(model: Pick<Model<Api>, "api" | "transport">): boolean {
	return (
		model.api !== "bedrock-converse-stream" &&
		model.api !== "google-vertex" &&
		model.api !== "kiro-codewhisperer-stream" &&
		model.transport !== "pi-native"
	);
}

function isModelInProviderScope(model: Model<Api>, provider: Provider): boolean {
	if (model.provider !== provider) return false;
	const expectedApi = modelApiForProvider(provider);
	return expectedApi === undefined || model.api === expectedApi;
}

/**
 * Build an unambiguous, provider-scoped catalog.
 *
 * Models from other providers are intentionally ignored rather than allowed
 * to compete for the same id. Duplicate ids within the selected provider are
 * rejected because choosing either one would make request dispatch
 * order-dependent.
 */
export function createAuthGatewayModelCatalog(
	provider: Provider,
	models: Iterable<Model<Api>>,
): AuthGatewayModelCatalog {
	const byId = new Map<string, Model<Api>>();
	for (const model of models) {
		if (!isAuthGatewayModelBrokerConsumable(model)) continue;
		if (!isModelInProviderScope(model, provider)) continue;
		if (byId.has(model.id)) {
			throw new Error(`Ambiguous auth-gateway model id ${model.id} for provider ${provider}`);
		}
		byId.set(model.id, model);
	}
	const scopedModels = [...byId.values()];
	return {
		models: scopedModels,
		resolve: (modelId: string) => byId.get(modelId),
	};
}

function resolveScopedModel(
	opts: AuthGatewayBootOptions,
	catalog: AuthGatewayModelCatalog,
	modelId: string,
): Model<Api> | undefined {
	const catalogModel = catalog.resolve(modelId);
	if (!catalogModel) return undefined;
	const resolved = opts.resolveModel(modelId);
	if (
		!resolved ||
		resolved !== catalogModel ||
		resolved.id !== catalogModel.id ||
		resolved.api !== catalogModel.api ||
		!isModelInProviderScope(resolved, opts.providerScope.provider)
	) {
		return undefined;
	}
	return catalogModel;
}

function hasProviderCredential(opts: AuthGatewayBootOptions): boolean {
	return opts.hasProviderCredential();
}

type ProviderScopeAvailability = "available" | "absent" | "reload_failed";

async function providerScopeAvailability(
	opts: AuthGatewayBootOptions,
	signal?: AbortSignal,
): Promise<ProviderScopeAvailability> {
	try {
		await opts.reloadProviderCredentials(signal);
	} catch (error) {
		logger.warn("auth-gateway provider snapshot reload failed", {
			provider: opts.providerScope.provider,
			error: cleanReason(error) ?? "snapshot reload failed",
		});
		return "reload_failed";
	}
	return hasProviderCredential(opts) ? "available" : "absent";
}

class GatewayCredentialError extends Error {
	readonly status: number;
	readonly type: string;

	constructor(status: number, type: string, message: string) {
		super(message);
		this.name = "GatewayCredentialError";
		this.status = status;
		this.type = type;
	}
}

const credentialAuthorityTails = new WeakMap<AuthGatewayBootOptions, Promise<void>>();

interface GatewayCredentialLease {
	apiKey: string;
	release(): void;
}

export function releaseGatewayCredentialLeaseOnAdmission(
	events: Pick<AssistantMessageEventStream, "result">,
	release: () => void,
	signal?: AbortSignal,
): void {
	let released = false;
	const releaseOnce = (): void => {
		if (released) return;
		released = true;
		signal?.removeEventListener("abort", releaseOnce);
		release();
	};
	if (signal?.aborted) {
		releaseOnce();
		return;
	}
	signal?.addEventListener("abort", releaseOnce, { once: true });
	// A deferred provider import can fail before the admission hook runs. Do
	// not strand the authority lease in that case, but never wait for a
	// successful stream's full response lifetime.
	void events.result().then(releaseOnce, releaseOnce);
}

async function resolveGatewayApiKey(
	opts: AuthGatewayBootOptions,
	model: Model<Api>,
	peer: string,
	signal: AbortSignal,
): Promise<string> {
	try {
		const scopeAvailability = await providerScopeAvailability(opts, signal);
		if (scopeAvailability === "reload_failed") {
			throw new GatewayCredentialError(503, "upstream_error", "Auth broker unavailable");
		}
		if (scopeAvailability !== "available") {
			throw new GatewayCredentialError(
				401,
				"authentication_error",
				`No credential available for provider ${model.provider}`,
			);
		}
		const apiKey = await opts.storage.getApiKey(model.provider, undefined, {
			baseUrl: model.api === "openai-codex-responses" && model.baseUrl === "" ? CODEX_BASE_URL : model.baseUrl,
			modelId: model.id,
			signal,
		});
		if (!apiKey || !opts.validateProviderCredential(model.provider, apiKey) || !hasProviderCredential(opts)) {
			throw new GatewayCredentialError(
				401,
				"authentication_error",
				`No credential available for provider ${model.provider}`,
			);
		}
		return apiKey;
	} catch (error) {
		if (error instanceof GatewayCredentialError) throw error;
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway getApiKey threw", {
			provider: model.provider,
			peer,
			error: classified.message,
		});
		throw new GatewayCredentialError(classified.status, classified.type, classified.message);
	}
}

async function acquireGatewayApiKey(
	opts: AuthGatewayBootOptions,
	model: Model<Api>,
	peer: string,
	signal: AbortSignal,
): Promise<GatewayCredentialLease> {
	const previous = credentialAuthorityTails.get(opts) ?? Promise.resolve();
	const deferred = Promise.withResolvers<void>();
	const tail = previous.then(
		() => deferred.promise,
		() => deferred.promise,
	);
	credentialAuthorityTails.set(opts, tail);
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		deferred.resolve();
	};
	void tail.then(() => {
		if (credentialAuthorityTails.get(opts) === tail) credentialAuthorityTails.delete(opts);
	});
	try {
		if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
		const abort = Promise.withResolvers<never>();
		const onAbort = (): void =>
			abort.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([previous, abort.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
		const apiKey = await resolveGatewayApiKey(opts, model, peer, signal);
		const dispatchTicket = await opts.storage.acquireCredentialDispatchTicket?.(model.provider, signal);
		if (!opts.validateProviderCredential(model.provider, apiKey) || !hasProviderCredential(opts)) {
			dispatchTicket?.release();
			throw new GatewayCredentialError(
				401,
				"authentication_error",
				`No credential available for provider ${model.provider}`,
			);
		}
		return {
			apiKey,
			release: () => {
				// The store-owned ticket orders remote snapshot authority against
				// provider admission; the gateway tail independently orders local
				// acquisitions without serializing response lifetimes.
				dispatchTicket?.release();
				release();
			},
		};
	} catch (error) {
		release();
		if (error instanceof GatewayCredentialError) throw error;
		throw error;
	}
}

// `parseBind` lives in ../utils/parse-bind so the gateway and broker can't
// drift on accepted inputs (e.g. empty hostname, IPv6 brackets).

const FORMAT_ROUTES: Record<string, { module: FormatModule; label: string }> = {
	"/v1/chat/completions": { module: openaiChat, label: "openai-chat" },
	"/v1/messages": { module: anthropicMessages, label: "anthropic-messages" },
	"/v1/responses": { module: openaiResponses, label: "openai-responses" },
};

// (passthrough fast-path removed — it bypassed pi-ai provider logic, in
// particular the Anthropic Anthropic-code OAuth system-prompt prefix injection.
// Every request now takes the translate path so credential-specific request
// shaping always applies.)

// Options the caller's wire format may carry but the resolved provider can't
// honour are dropped silently in `buildStreamOptions`. We used to 400 here
// (`Unsupported option: temperature for OpenAI code provider-responses`), but every
// realistic client (llm-git, openai SDK, anthropic SDK) bakes some of these
// defaults in without knowing which model they'll resolve to. Failing loudly
// just turned that into per-call config hell. Silent strip is what the
// upstream provider would do anyway when it ignores extra fields.

/**
 * Derive a stable cache identity from the parts of the request that don't
 * change turn-to-turn within a logical conversation: model id, system prompt,
 * tool definitions, and the first message (the conversation seed). OpenAI code backend-class
 * backends only cache prefixes when an explicit `prompt_cache_key` is set;
 * without one, two requests with the same prefix but different trailing
 * messages don't coalesce. This bridges Anthropic-style clients (which signal
 * caching via `cache_control` markers rather than an opaque key) to OpenAI code backend's
 * keyed model so cross-protocol caching "just works".
 *
 * Including the first message scopes the key to one logical conversation:
 * two different chats with the same system prompt no longer share a cache
 * bucket and can't trample each other's prefix-tree entries.
 *
 * Anthropic-backed requests ignore `sessionId`; the key is harmless there.
 */
function deriveSessionId(modelId: string, context: Context): string {
	const parts: string[] = [modelId];
	if (context.systemPrompt && context.systemPrompt.length > 0) {
		parts.push(context.systemPrompt.join("\n\n"));
	}
	if (context.tools && context.tools.length > 0) {
		parts.push(JSON.stringify(context.tools));
	}
	const first = context.messages?.[0];
	if (first) {
		// Strip timestamp / provider metadata so the hash is stable across turns
		// of the same conversation (gjc re-stamps every parsed Message). role +
		// content is what's actually on the wire.
		parts.push(JSON.stringify({ role: first.role, content: first.content }));
	}
	const seed = parts.join("\u0000");
	const hex = new Bun.CryptoHasher("sha256").update(seed).digest("hex");
	// Format the leading 128 bits as a v4-shape UUID (8-4-4-4-12). OpenAI code backend's
	// `normalizeOpenAIResponsesPromptCacheKey` accepts ≤64 chars verbatim, so
	// the 36-char UUID flows through unchanged.
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function buildStreamOptions(parsed: ParsedFormatRequest, api: Api, signal: AbortSignal): SimpleStreamOptions {
	// Gateway authority is acquired once per managed attempt. Provider-internal
	// retries would otherwise resend a captured credential after the broker lease
	// is released; replacement attempts must flow through onAuthError instead.
	const opts: SimpleStreamOptions = {
		signal,
		requestMaxRetries: 0,
		streamMaxRetries: 0,
		disableProviderRetries: true,
	};
	const { options } = parsed;
	// OpenAI code backend backend rejects `temperature` / `top_p` (per-model defaults only),
	// so we drop them silently for that one provider. Every other unsupported
	// option is just ignored by `streamSimple` if the underlying provider
	// doesn't honour it.
	const isCodex = api === "openai-codex-responses";
	if (options.maxOutputTokens !== undefined) opts.maxTokens = options.maxOutputTokens;
	if (options.temperature !== undefined && !isCodex) opts.temperature = options.temperature;
	if (options.topP !== undefined && !isCodex) opts.topP = options.topP;
	if (options.topK !== undefined) opts.topK = options.topK;
	if (options.minP !== undefined) opts.minP = options.minP;
	if (options.stopSequences !== undefined) opts.stopSequences = options.stopSequences;
	if (options.presencePenalty !== undefined) opts.presencePenalty = options.presencePenalty;
	if (options.frequencyPenalty !== undefined) opts.frequencyPenalty = options.frequencyPenalty;
	if (options.repetitionPenalty !== undefined) opts.repetitionPenalty = options.repetitionPenalty;
	if (options.metadata !== undefined) opts.metadata = options.metadata;
	if (options.headers !== undefined) opts.headers = { ...(opts.headers ?? {}), ...options.headers };
	if (options.toolChoice !== undefined) {
		opts.toolChoice =
			typeof options.toolChoice === "object" ? { type: "tool", name: options.toolChoice.name } : options.toolChoice;
	}
	if (options.reasoning !== undefined) opts.reasoning = options.reasoning;
	if (options.disableReasoning !== undefined) opts.disableReasoning = options.disableReasoning;
	if (options.hideThinkingSummary !== undefined) opts.hideThinkingSummary = options.hideThinkingSummary;
	if (options.serviceTier !== undefined) opts.serviceTier = options.serviceTier;
	if (options.cacheRetention !== undefined) opts.cacheRetention = options.cacheRetention;
	// Client-supplied `prompt_cache_key` wins; otherwise derive a stable
	// key from the model + system + tools so prefix caching engages on
	// OpenAI code backend-class backends across turns of the same logical conversation.
	opts.sessionId = options.promptCacheKey ?? deriveSessionId(parsed.modelId, parsed.context);
	if (options.thinkingBudgets) {
		opts.thinkingBudgets = { ...(opts.thinkingBudgets ?? {}), ...options.thinkingBudgets };
	}
	if (options.explicitThinkingBudgetTokens !== undefined) {
		// Mirror Rust's `resolve_thinking_budget`: explicit budget pins onto
		// whichever effort the client requested (or High when unspecified) and
		// ALSO sets the effort so providers that gate on `reasoning` actually
		// surface the budget.
		const effort = options.reasoning ?? Effort.High;
		opts.thinkingBudgets = {
			...(opts.thinkingBudgets ?? {}),
			[effort]: options.explicitThinkingBudgetTokens,
		};
		opts.reasoning ??= effort;
	}
	// Fields that don't yet have a matching pi-ai `SimpleStreamOptions` slot.
	// Surfaced once in debug logs so they show up when wiring a new provider,
	// but NEVER widened into `options.extra` — every consumer would have to
	// re-implement the typed parse to read them back out.
	// TODO(pi-ai): land first-class fields and replace these blocks.
	if (
		options.parallelToolCalls !== undefined ||
		options.previousResponseId !== undefined ||
		options.seed !== undefined ||
		options.logitBias !== undefined ||
		options.user !== undefined ||
		options.responseFormat !== undefined
	) {
		logger.debug("auth-gateway dropped unsupported typed options", {
			api,
			parallelToolCalls: options.parallelToolCalls,
			previousResponseId: options.previousResponseId,
			seed: options.seed,
			hasLogitBias: options.logitBias !== undefined,
			hasUser: options.user !== undefined,
			hasResponseFormat: options.responseFormat !== undefined,
		});
	}
	return opts;
}

/** Test seam for verifying translated gateway requests never acquire agent-owned provider identity. */
export function buildAuthGatewayStreamOptionsForTest(parsed: ParsedFormatRequest, api: Api): SimpleStreamOptions {
	return buildStreamOptions(parsed, api, new AbortController().signal);
}

/**
 * Classify an upstream / gateway-internal error into a status code and a
 * provider-style error type tag. Used by `handleFormatEndpoint` /
 * `handlePassthrough` to drive `route.module.formatError` so every wire
 * format emits its native envelope shape.
 */
function classifyGatewayError(err: unknown): { status: number; type: string; message: string } {
	const rawMessage = err instanceof Error ? err.message : String(err);
	const message = cleanReason(rawMessage) ?? "Upstream request failed";
	const lower = rawMessage.toLowerCase();

	// Custom pi-ai errors may attach a numeric `status` property; honor it
	// when present and pick the matching tag.
	const statusProp =
		typeof err === "object" && err !== null && typeof (err as { status?: unknown }).status === "number"
			? (err as { status: number }).status | 0
			: undefined;
	if (statusProp !== undefined) {
		if (statusProp === 401 || statusProp === 403)
			return { status: statusProp, type: "authentication_error", message };
		if (statusProp === 429) return { status: 429, type: "rate_limit_error", message };
		if (statusProp >= 400 && statusProp < 500) return { status: statusProp, type: "invalid_request_error", message };
		if (statusProp >= 500) return { status: statusProp, type: "upstream_error", message };
	}

	if (err instanceof Error && err.name === "AbortError") return { status: 499, type: "request_aborted", message };
	if (lower.includes("aborted") || lower.includes("abortsignal")) {
		return { status: 499, type: "request_aborted", message };
	}
	if (
		lower.includes("401") ||
		lower.includes("403") ||
		lower.includes("unauthorized") ||
		lower.includes("forbidden")
	) {
		return { status: 401, type: "authentication_error", message };
	}
	if (lower.includes("429") || lower.includes("rate") || lower.includes("quota")) {
		return { status: 429, type: "rate_limit_error", message };
	}
	if (lower.includes("unsupported") || lower.includes("invalid")) {
		return { status: 400, type: "invalid_request_error", message };
	}
	return { status: 502, type: "upstream_error", message };
}

/**
 * Fixed envelope for a turn the streamed repetition guard stopped. The message
 * is a literal on purpose: {@link classifyGatewayError} keyword-matches on
 * message text (`invalid`, `quota`, `rate`, `forbidden`, …) and the guard's
 * diagnostic carries a sample of raw model output, so routing it through that
 * regex would let a repeated word in the sample pick the HTTP status (#5627).
 */
const REPETITION_GUARD_GATEWAY_ERROR = {
	status: 502,
	type: "upstream_error",
	message: "Upstream model produced runaway repeated output and the turn was stopped",
} as const;

/**
 * Classify a terminal {@link AssistantMessage} that failed into a wire envelope.
 *
 * Shared by both non-streaming handlers so a repetition stop cannot be reported
 * as a client cancellation on one path and an upstream error on the other.
 * Exported for tests.
 */
export function classifyGatewayMessageFailure(
	message: Pick<AssistantMessage, "stopReason" | "errorCode">,
	safeErrorMessage: string,
): { status: number; type: string; message: string } {
	// Checked before `aborted` as well as before the keyword classifier: a
	// local decode-loop stop is never a user cancellation, whatever stop reason
	// the provider chose to carry it on.
	if (message.errorCode === REPETITION_GUARD_ERROR_CODE) return { ...REPETITION_GUARD_GATEWAY_ERROR };
	if (message.stopReason === "aborted") return { status: 499, type: "request_aborted", message: safeErrorMessage };
	return classifyGatewayError(new Error(safeErrorMessage));
}

function redactGatewayError(error: unknown): Error {
	const redacted = new Error(cleanReason(error) ?? "Upstream request failed");
	if (error instanceof Error) {
		redacted.name = error.name;
		const status = (error as { status?: unknown }).status;
		if (typeof status === "number") (redacted as Error & { status: number }).status = status;
	}
	return redacted;
}

function redactGatewayMessage(message: AssistantMessage): AssistantMessage {
	// A repetition stop is replaced wholesale, before `cleanReason` ever sees it.
	// `cleanReason` only strips credential-shaped text, so ordinary model prose
	// survives it verbatim — and this message's free-form half is a sample of raw
	// model output. Reuses the fixed envelope the non-streaming path already
	// returns, so both paths publish the same bounded string (#5627 review r5).
	if (message.errorCode === REPETITION_GUARD_ERROR_CODE) {
		return { ...message, errorMessage: REPETITION_GUARD_GATEWAY_ERROR.message };
	}
	if (message.errorMessage === undefined) return message;
	return { ...message, errorMessage: cleanReason(message.errorMessage) ?? "Upstream request failed" };
}

/**
 * Protect all gateway SSE encoders from upstream error text. Provider wire
 * modules format `error` events themselves, so sanitize at this boundary and
 * also convert iterator failures to bounded errors before their catch blocks.
 *
 * Exported for tests: this is the only place the streaming path scrubs error
 * text, so the assertion that a repetition sample never reaches the wire has to
 * drive it directly.
 */
export function redactGatewayStream(events: AssistantMessageEventStream): AssistantMessageEventStream {
	async function* redactedEvents(): AsyncGenerator<AssistantMessageEvent> {
		try {
			for await (const event of events) {
				if (event.type === "error") {
					yield { type: "error", reason: event.reason, error: redactGatewayMessage(event.error) };
				} else yield event;
			}
		} catch (error) {
			throw redactGatewayError(error);
		}
	}
	const result = redactedEvents() as unknown as AssistantMessageEventStream;
	result.result = async () => {
		try {
			return redactGatewayMessage(await events.result());
		} catch (error) {
			throw redactGatewayError(error);
		}
	};
	return result;
}

async function refreshGatewayApiKeyAfterAuthError(
	opts: AuthGatewayBootOptions,
	model: Model<Api>,
	provider: string,
	oldKey: string,
	error: unknown,
	signal: AbortSignal,
	format: string,
	peer: string,
): Promise<AuthRetryCredential | undefined> {
	await opts.storage.invalidateCredentialMatching(provider, oldKey, signal);
	logger.debug("auth-gateway retrying provider request after credential invalidation", {
		format,
		provider,
		peer,
		error: cleanReason(error) ?? "Upstream request failed",
	});
	try {
		const lease = await acquireGatewayApiKey(opts, model, peer, signal);
		return { apiKey: lease.apiKey, onStreamCreated: lease.release } satisfies AuthRetryCredential;
	} catch (resolutionError) {
		if (resolutionError instanceof GatewayCredentialError) {
			logger.debug("auth-gateway has no broker-authorized replacement credential", {
				format,
				provider,
				peer,
				status: resolutionError.status,
			});
			return undefined;
		}
		throw resolutionError;
	}
}

/**
 * Records a managed gateway failure against the credential selected for this
 * request. This deliberately never returns a replacement key: the outer
 * fallback controller owns the next attempt and is the only component allowed
 * to make another upstream request.
 */
async function markManagedGatewayCredentialFailure(
	storage: AuthStorage,
	model: Model<Api>,
	apiKey: string,
	error: unknown,
	signal: AbortSignal,
	format: string,
	peer: string,
): Promise<void> {
	const trigger = classifyFallbackTrigger(error);
	try {
		if (trigger.class === "auth" && trigger.authDisposition === "forbidden") {
			// A plain `forbidden` is an authorization or configuration defect.
			// Blocking the credential here would hide it and would cycle through
			// every otherwise-healthy row in a multi-credential pool.
			return;
		}
		if (trigger.class === "auth") {
			await storage.invalidateCredentialMatching(model.provider, apiKey, signal);
		} else if (trigger.class === "quota" || trigger.class === "rate_limit") {
			// A concurrency-limited (too_many_concurrent_requests) failure does not indicate
			// the credential is rate-limited or unhealthy; it only means the account hit the
			// concurrent request ceiling. Skip credential backoff for concurrency-limited
			// failures so the same credential can be retried after a brief wait via the
			// managed fallback controller, without being biased away by usage-limit backoff.
			if (!trigger.concurrencyLimited) {
				await storage.markUsageLimitReachedMatching(model.provider, apiKey, {
					retryAfterMs: trigger.retryAfterMs,
				});
			}
		} else if (trigger.class === "credential") {
			// An account-specific model rejection leaves the account usable for
			// other models, so the backoff is scoped to the rejected model.
			await storage.markUsageLimitReachedMatching(model.provider, apiKey, {
				retryAfterMs: trigger.retryAfterMs,
				modelId: model.id,
				cause: "credential_rejection",
			});
		} else {
			return;
		}
		logger.debug("auth-gateway recorded managed credential failure", {
			format,
			provider: model.provider,
			peer,
			trigger: trigger.class,
		});
	} catch (markError) {
		// Credential bookkeeping must not replace the upstream failure returned to
		// the fallback controller.
		logger.warn("auth-gateway failed to record managed credential failure", {
			format,
			provider: model.provider,
			peer,
			error: cleanReason(markError) ?? "Credential bookkeeping failed",
		});
	}
}

/**
 * Records a provider-confirmed account-specific model rejection against the
 * leased credential on the ordinary (non-managed) gateway path. The leased
 * account is excluded from future selection for the rejected model so later
 * requests stop picking the same model-incompatible account, but the
 * credential is never invalidated and stays selectable for other models.
 * Never returns a replacement key — the current request surfaces the
 * provider's own error and the next lease picks another credential.
 */
async function markUnmanagedGatewayCredentialModelFailure(
	storage: AuthStorage,
	model: Model<Api>,
	apiKey: string,
	error: unknown,
	format: string,
	peer: string,
): Promise<void> {
	// Thrown errors may carry the typed facts on a `transportFailure` carrier;
	// classify the carried facts so a synchronous custom-provider throw is
	// recognized exactly like a mid-stream error event.
	const carried = (error as { transportFailure?: unknown } | null | undefined)?.transportFailure;
	const trigger = classifyFallbackTrigger(carried ?? error);
	if (trigger.class !== "credential") return;
	try {
		await storage.markUsageLimitReachedMatching(model.provider, apiKey, {
			retryAfterMs: trigger.retryAfterMs,
			modelId: model.id,
			cause: "credential_rejection",
		});
		logger.debug("auth-gateway recorded credential model rejection", {
			format,
			provider: model.provider,
			peer,
		});
	} catch (markError) {
		logger.warn("auth-gateway failed to record credential model rejection", {
			format,
			provider: model.provider,
			peer,
			error: cleanReason(markError) ?? "Credential bookkeeping failed",
		});
	}
}

function observeManagedGatewayFailure(
	events: AssistantMessageEventStream,
	markFailure: (error: unknown) => Promise<void>,
): AssistantMessageEventStream {
	let marked = false;
	const markOnce = async (error: unknown): Promise<void> => {
		if (marked) return;
		marked = true;
		await markFailure(error);
	};
	async function* observed() {
		try {
			for await (const event of events) {
				if (event.type === "error") {
					await markOnce(event.error.transportFailure ?? { kind: "transport", status: event.error.errorStatus });
				}
				yield event;
			}
		} catch (error) {
			await markOnce(error);
			throw error;
		}
	}
	const result = observed() as unknown as AssistantMessageEventStream;
	result.result = async () => {
		try {
			const message = await events.result();
			if (message.stopReason === "error") {
				await markOnce(message.transportFailure ?? { kind: "transport", status: message.errorStatus });
			}
			return message;
		} catch (error) {
			await markOnce(error);
			throw error;
		}
	};
	return result;
}

function clientClosedResponse(route: { module: FormatModule }): Response {
	return route.module.formatError(499, "request_aborted", "client closed request");
}

function mirrorRequestAbort(req: Request): AbortController {
	const controller = new AbortController();
	if (req.signal.aborted) {
		controller.abort(req.signal.reason);
	} else {
		req.signal.addEventListener("abort", () => controller.abort(req.signal.reason), { once: true });
	}
	return controller;
}

// (handlePassthrough removed — see note above.)

async function handleFormatEndpoint(
	route: { module: FormatModule; label: string },
	bootOpts: AuthGatewayBootOptions,
	catalog: AuthGatewayModelCatalog,
	req: Request,
	peer: string,
): Promise<Response> {
	const controller = mirrorRequestAbort(req);
	if (controller.signal.aborted) return clientClosedResponse(route);

	let body: unknown;
	try {
		body = await req.json();
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		return route.module.formatError(
			400,
			"invalid_request_error",
			`Invalid JSON body: ${cleanReason(error) ?? "request body could not be parsed"}`,
		);
	}
	if (controller.signal.aborted) return clientClosedResponse(route);

	// All three supported wire formats put the model id on a top-level `model`
	// field. Read it without running the full strict schema so the route can
	// produce a coherent error envelope when the model id is missing.
	const modelId =
		typeof body === "object" && body !== null && typeof (body as { model?: unknown }).model === "string"
			? (body as { model: string }).model
			: undefined;
	if (!modelId) {
		return route.module.formatError(400, "invalid_request_error", "Missing top-level `model` field");
	}

	const model = resolveScopedModel(bootOpts, catalog, modelId);
	if (!model) {
		return route.module.formatError(404, "invalid_request_error", `Unknown model: ${modelId}`);
	}

	// Parse + validate against the strict format schema, rebuild as gjc's
	// canonical Context, dispatch through pi-ai's streamSimple, encode the
	// canonical event stream back to the inbound format. There is no
	// passthrough fast-path — every request flows through pi-ai so that
	// credential-specific request shaping (OAuth Anthropic-code prefix, beta
	// headers, OpenAI code backend websocket transport, …) always applies.
	let parsed: ParsedFormatRequest;
	try {
		parsed = route.module.parseRequest(body, req.headers);
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		const message = cleanReason(error) ?? "Request validation failed";
		return route.module.formatError(400, "invalid_request_error", message);
	}
	// Merge gateway-captured passthrough headers under the parser's own
	// captures. Parsers that set `options.headers` themselves win (they may
	// have stripped or normalized values); the gateway's allow-list fills in
	// anything they didn't touch.
	{
		const captured = captureRequestHeaders(req.headers);
		parsed.options.headers = { ...captured, ...(parsed.options.headers ?? {}) };
	}
	if (controller.signal.aborted) return clientClosedResponse(route);

	const streamOpts = buildStreamOptions(parsed, model.api, controller.signal);
	if (streamOpts.fallbackManaged) {
		streamOpts.fallbackAttempt = beginAttempt(model.id, "auth-gateway");
	} else {
		streamOpts.onAuthError = (provider, oldKey, error) =>
			refreshGatewayApiKeyAfterAuthError(
				bootOpts,
				model,
				provider,
				oldKey,
				error,
				controller.signal,
				route.label,
				peer,
			);
	}

	logger.info("auth-gateway request", {
		format: route.label,
		model: parsed.modelId,
		resolvedProvider: model.provider,
		resolvedModel: model.id,
		stream: parsed.stream,
		peer,
	});

	let apiKey: string;
	let credentialLease: GatewayCredentialLease;
	try {
		credentialLease = await acquireGatewayApiKey(bootOpts, model, peer, controller.signal);
		apiKey = credentialLease.apiKey;
		streamOpts.apiKey = apiKey;
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		if (error instanceof GatewayCredentialError) {
			return route.module.formatError(error.status, error.type, error.message);
		}
		throw error;
	}

	let events: AssistantMessageEventStream;
	let releasedAtAdmission = false;
	const releaseAtAdmission = (): void => {
		if (releasedAtAdmission) return;
		releasedAtAdmission = true;
		credentialLease.release();
	};
	streamOpts.onStreamCreated = releaseAtAdmission;
	try {
		if (controller.signal.aborted) {
			credentialLease.release();
			return clientClosedResponse(route);
		}
		events = streamSimple(model, parsed.context, streamOpts);
	} catch (error) {
		credentialLease.release();
		if (streamOpts.fallbackManaged) {
			await markManagedGatewayCredentialFailure(
				bootOpts.storage,
				model,
				apiKey,
				error,
				controller.signal,
				route.label,
				peer,
			);
		} else {
			await markUnmanagedGatewayCredentialModelFailure(bootOpts.storage, model, apiKey, error, route.label, peer);
		}
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway streamSimple threw", { format: route.label, error: classified.message, peer });
		return route.module.formatError(classified.status, classified.type, classified.message);
	}
	releaseGatewayCredentialLeaseOnAdmission(events, releaseAtAdmission, controller.signal);
	if (streamOpts.fallbackManaged) {
		events = observeManagedGatewayFailure(events, error =>
			markManagedGatewayCredentialFailure(
				bootOpts.storage,
				model,
				apiKey,
				error,
				controller.signal,
				route.label,
				peer,
			),
		);
	} else {
		events = observeManagedGatewayFailure(events, error =>
			markUnmanagedGatewayCredentialModelFailure(bootOpts.storage, model, apiKey, error, route.label, peer),
		);
	}
	events = redactGatewayStream(events);

	if (!parsed.stream) {
		try {
			if (controller.signal.aborted) return clientClosedResponse(route);
			const message = await events.result();
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				const errorMessage =
					message.errorMessage ??
					(message.stopReason === "aborted" ? "Request was aborted" : "Upstream request failed");
				const safeErrorMessage = cleanReason(errorMessage) ?? "Upstream request failed";
				logger.warn("auth-gateway non-streaming failed", {
					format: route.label,
					reason: message.stopReason,
					error: safeErrorMessage,
					peer,
				});
				const classified = classifyGatewayMessageFailure(message, safeErrorMessage);
				return route.module.formatError(classified.status, classified.type, classified.message);
			}
			return json(200, route.module.encodeResponse(message, parsed.modelId));
		} catch (error) {
			if (controller.signal.aborted) return clientClosedResponse(route);
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway non-streaming aborted", {
				format: route.label,
				error: classified.message,
				peer,
			});
			return route.module.formatError(classified.status, classified.type, classified.message);
		}
	}
	if (controller.signal.aborted) return clientClosedResponse(route);

	const sseStream = route.module.encodeStream(events, parsed.modelId, parsed.options);
	return new Response(sseStream, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			// Disable proxy buffering (nginx and ingress controllers honor this).
			// Without it the SSE stream gets held until the buffer flushes, which
			// stalls the long-thinking-budget calls we exist to support.
			"X-Accel-Buffering": "no",
		},
	});
}

/**
 * Pi-native fast path: `POST /v1/pi/stream`. Accepts the canonical pi-ai
 * `Context` directly (no wire-format round-trip) and emits a bandwidth-shrunk
 * event stream matching `pi-agent`'s `streamProxy`. Skips the OpenAI /
 * Anthropic / Responses translation layers — those exist to bridge foreign
 * SDKs (llm-git, anthropic-sdk, openai-sdk), and bridging back to pi-native
 * just to bridge forward again is wasted work.
 *
 * Every other gateway concern (bearer auth, model resolve, credential fetch,
 * abort mirroring, OpenAI code backend temperature/topP strip, prefix-cache key derivation,
 * Anthropic-code OAuth shaping inside `streamSimple`) still applies — only
 * `parseRequest`/`encodeResponse`/`encodeStream` differ from the format-endpoint
 * path.
 */
async function handlePiNative(
	bootOpts: AuthGatewayBootOptions,
	catalog: AuthGatewayModelCatalog,
	req: Request,
	peer: string,
): Promise<Response> {
	const controller = mirrorRequestAbort(req);
	const aborted = (): Response => piNative.formatError(499, "request_aborted", "client closed request");
	if (controller.signal.aborted) return aborted();

	let body: unknown;
	try {
		body = await req.json();
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		return piNative.formatError(
			400,
			"invalid_request_error",
			`Invalid JSON body: ${cleanReason(error) ?? "request body could not be parsed"}`,
		);
	}
	if (controller.signal.aborted) return aborted();

	let parsed: piNative.PiNativeParsedRequest;
	try {
		parsed = piNative.parseRequest(body, req.headers);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		const message = cleanReason(error) ?? "Request validation failed";
		return piNative.formatError(400, "invalid_request_error", message);
	}

	const model = resolveScopedModel(bootOpts, catalog, parsed.modelId);
	if (!model) {
		return piNative.formatError(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	}

	// Build the SimpleStreamOptions actually handed to `streamSimple`. We
	// trust the client's options (already allow-listed by `parseRequest`) and
	// only inject server-controlled fields. The OpenAI code backend temperature/topP strip
	// matches `buildStreamOptions` — OpenAI code backend rejects them with a 400.
	const streamOpts: SimpleStreamOptions = {
		...parsed.options,
		signal: controller.signal,
		requestMaxRetries: 0,
		streamMaxRetries: 0,
		disableProviderRetries: true,
	};
	if (streamOpts.fallbackManaged) {
		streamOpts.fallbackAttempt = beginAttempt(model.id, "auth-gateway-pi-native");
	} else {
		streamOpts.onAuthError = (provider, oldKey, error) =>
			refreshGatewayApiKeyAfterAuthError(
				bootOpts,
				model,
				provider,
				oldKey,
				error,
				controller.signal,
				"pi-native",
				peer,
			);
	}
	if (model.api === "openai-codex-responses") {
		delete streamOpts.temperature;
		delete streamOpts.topP;
	}
	// Merge gateway-captured passthrough headers under the client's own
	// headers — the client's values win when they collide.
	const captured = captureRequestHeaders(req.headers);
	streamOpts.headers = { ...captured, ...(streamOpts.headers ?? {}) };
	// Cache identity: explicit `sessionId` wins, then derive a stable key
	// from model + system + tools + first message so OpenAI code backend prefix caching
	// engages on the same logical conversation across turns.
	streamOpts.sessionId ??= deriveSessionId(parsed.modelId, parsed.context);

	logger.info("auth-gateway request", {
		format: "pi-native",
		model: parsed.modelId,
		resolvedProvider: model.provider,
		resolvedModel: model.id,
		stream: parsed.stream,
		peer,
	});

	let apiKey: string;
	let credentialLease: GatewayCredentialLease;
	try {
		credentialLease = await acquireGatewayApiKey(bootOpts, model, peer, controller.signal);
		apiKey = credentialLease.apiKey;
		streamOpts.apiKey = apiKey;
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		if (error instanceof GatewayCredentialError) {
			return piNative.formatError(error.status, error.type, error.message);
		}
		throw error;
	}

	let events: AssistantMessageEventStream;
	let releasedAtAdmission = false;
	const releaseAtAdmission = (): void => {
		if (releasedAtAdmission) return;
		releasedAtAdmission = true;
		credentialLease.release();
	};
	streamOpts.onStreamCreated = releaseAtAdmission;
	try {
		if (controller.signal.aborted) {
			credentialLease.release();
			return aborted();
		}
		events = streamSimple(model, parsed.context, streamOpts);
	} catch (error) {
		credentialLease.release();
		if (streamOpts.fallbackManaged) {
			await markManagedGatewayCredentialFailure(
				bootOpts.storage,
				model,
				apiKey,
				error,
				controller.signal,
				"pi-native",
				peer,
			);
		} else {
			await markUnmanagedGatewayCredentialModelFailure(bootOpts.storage, model, apiKey, error, "pi-native", peer);
		}
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway streamSimple threw", { format: "pi-native", error: classified.message, peer });
		return piNative.formatError(classified.status, classified.type, classified.message);
	}
	releaseGatewayCredentialLeaseOnAdmission(events, releaseAtAdmission, controller.signal);
	if (streamOpts.fallbackManaged) {
		events = observeManagedGatewayFailure(events, error =>
			markManagedGatewayCredentialFailure(
				bootOpts.storage,
				model,
				apiKey,
				error,
				controller.signal,
				"pi-native",
				peer,
			),
		);
	} else {
		events = observeManagedGatewayFailure(events, error =>
			markUnmanagedGatewayCredentialModelFailure(bootOpts.storage, model, apiKey, error, "pi-native", peer),
		);
	}
	events = redactGatewayStream(events);

	if (!parsed.stream) {
		try {
			if (controller.signal.aborted) return aborted();
			const message = await events.result();
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				const errorMessage =
					message.errorMessage ??
					(message.stopReason === "aborted" ? "Request was aborted" : "Upstream request failed");
				const safeErrorMessage = cleanReason(errorMessage) ?? "Upstream request failed";
				logger.warn("auth-gateway non-streaming failed", {
					format: "pi-native",
					reason: message.stopReason,
					error: safeErrorMessage,
					peer,
				});
				const classified = classifyGatewayMessageFailure(message, safeErrorMessage);
				return piNative.formatError(classified.status, classified.type, classified.message);
			}
			return json(200, { message });
		} catch (error) {
			if (controller.signal.aborted) return aborted();
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway non-streaming aborted", { format: "pi-native", error: classified.message, peer });
			return piNative.formatError(classified.status, classified.type, classified.message);
		}
	}
	if (controller.signal.aborted) return aborted();

	const sseStream = piNative.encodeStream(events);
	return new Response(sseStream, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		},
	});
}

/**
 * Snapshot of `GET /v1/usage` — `fetchUsageReports` already caches reports at
 * a 5-minute per-credential TTL (with jitter, plus last-good fallback on
 * failure) inside `AuthStorage`, so this handler is a thin wrapper that
 * surfaces the same data to HTTP callers (notably the macOS usage widget).
 */
async function handleUsage(storage: AuthStorage, provider: Provider, signal: AbortSignal): Promise<Response> {
	const fetchedReports = await storage.fetchUsageReports?.({ provider, signal });
	if (fetchedReports === null || fetchedReports === undefined) {
		throw new Error("Usage unavailable.");
	}
	const reports = fetchedReports.filter(report => report.provider === provider);
	// Drop the heavy provider-specific `raw` payload — UI consumers only need
	// `limits` + `metadata`. Match the broker's `/v1/usage` shape so a single
	// client struct (Swift widget, llm-git, ...) works against either endpoint.
	const trimmed = reports.map(({ raw: _raw, ...rest }) => rest);
	return json(200, { generatedAt: Date.now(), reports: trimmed });
}

function emptyScopedCredentialsResponse(): Response {
	return json(200, { generatedAt: Date.now(), credentials: [] });
}

/**
 * Per-credential health probe surfaced on `GET /v1/credentials/check`. Tells
 * the caller exactly which row in their broker is producing 401s — the
 * aggregate `/v1/usage` endpoint silently drops failed credentials, which is
 * the wrong shape when you're diagnosing auth.
 *
 * The probe is sequential (one credential at a time) to avoid synchronized
 * N-account fan-out tripping per-IP rate limits on provider `/usage`
 * endpoints. For multi-account pools that's the difference between getting
 * a clean diagnosis and getting a 429 storm.
 */
async function handleCredentialsCheck(
	storage: AuthStorage,
	provider: Provider,
	signal: AbortSignal,
): Promise<Response> {
	const credentials = (await storage.checkCredentials({ provider, signal }))
		.filter(row => row.provider === provider)
		.map(row => ({
			id: row.id,
			provider: row.provider,
			type: row.type,
			...(row.remoteRefresh ? { remoteRefresh: true as const } : {}),
			ok: row.ok,
			...(row.reason
				? { reason: row.ok === false ? "Credential check failed." : "Credential status unavailable." }
				: {}),
		}));
	return json(200, { generatedAt: Date.now(), credentials });
}

function handleModelsList(catalog: AuthGatewayModelCatalog): Response {
	const data = catalog.models.map(model => ({
		id: model.id,
		object: "model" as const,
		owned_by: model.provider,
		api: model.api,
	}));
	return json(200, { object: "list", data });
}

export function startAuthGateway(opts: AuthGatewayBootOptions): AuthGatewayServerHandle {
	const provider = opts.providerScope.provider;
	if (!isSafeProviderScope(provider)) {
		throw new Error("Auth gateway requires a valid provider scope");
	}
	if (!opts.reloadProviderCredentials || !opts.hasProviderCredential || !opts.validateProviderCredential) {
		throw new Error("Auth gateway requires live provider authority callbacks");
	}
	const bind = parseBind(opts.bind ?? DEFAULT_AUTH_GATEWAY_BIND);
	if (!hasProviderCredential(opts)) {
		throw new Error(`Auth gateway scope ${provider} has no enabled broker credential`);
	}
	const catalog = createAuthGatewayModelCatalog(provider, opts.listModels());
	if (catalog.models.length === 0) {
		throw new Error(`Auth gateway scope ${provider} has no source-backed models`);
	}
	const bootTokens = new Set<string>(opts.bearerTokens);
	assertAuthenticatedOrLoopback(bind, bootTokens.size, "auth-gateway");
	let acceptedTokens: ReadonlySet<string> = bootTokens;
	const tokensFor = async (signal: AbortSignal): Promise<ReadonlySet<string>> => {
		const load = opts.currentBearerTokens;
		if (!load || signal.aborted) return acceptedTokens;
		try {
			const live = await load(signal);
			if (!signal.aborted && live.size > 0) acceptedTokens = new Set(live);
		} catch (error) {
			if (!signal.aborted) {
				logger.warn("auth-gateway bearer reload failed", {
					error: cleanReason(error) ?? "bearer reload failed",
				});
			}
		}
		return acceptedTokens;
	};
	const version = opts.version;

	let listenPort = bind.port;
	const server = Bun.serve({
		hostname: bind.hostname,
		port: bind.port,
		fetch: async (req): Promise<Response> => {
			const tokens = await tokensFor(req.signal);
			const url = new URL(req.url);
			const pathname = url.pathname;
			const peer = resolvePeer(req);
			if (isNoAuthBrowserOriginRequest(req, tokens)) {
				logger.info("auth-gateway no-auth browser-origin request rejected", {
					method: req.method,
					path: pathname,
					peer,
					origin: req.headers.get("origin"),
				});
				return json(403, { error: "no-auth rejects requests carrying Origin" });
			}
			if (
				tokens.size === 0 &&
				!(req.method === "GET" && pathname === "/healthz") &&
				!hostHeaderMatchesBind(req.headers.get("host"), { hostname: bind.hostname, port: listenPort })
			) {
				logger.info("auth-gateway no-auth host rejected", {
					method: req.method,
					path: pathname,
					peer,
					hostPresent: req.headers.has("host"),
				});
				return json(403, { error: "no-auth rejects a host that is not the loopback bind" });
			}
			// CORS preflight is always answered without auth — browsers send
			// preflights pre-authentication and a 401 here breaks the actual
			// request before the bearer is ever attached.
			if (req.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: corsHeaders(req) });
			}
			try {
				if (req.method === "GET" && pathname === "/healthz") {
					return withCors(json(200, { ok: true, version }), req);
				}
				if (!isAuthorized(req, tokens)) {
					logger.info("auth-gateway request unauthorized", { method: req.method, path: pathname, peer });
					return withCors(json(401, { error: "unauthorized" }), req);
				}

				// Aggregated usage — backed by AuthStorage's 5-min per-credential cache.
				// Same shape as the broker's `/v1/usage`, so widget/llm-git speak to either with the
				// same client struct.
				if (req.method === "GET" && pathname === "/v1/usage") {
					const scopeAvailability = await providerScopeAvailability(opts, req.signal);
					if (scopeAvailability === "reload_failed") {
						return withCors(
							json(503, { error: { code: "broker_unavailable", message: "Auth broker unavailable." } }),
							req,
						);
					}
					if (scopeAvailability === "absent")
						return withCors(json(200, { generatedAt: Date.now(), reports: [] }), req);
					try {
						return withCors(await handleUsage(opts.storage, opts.providerScope.provider, req.signal), req);
					} catch (error) {
						logger.warn("auth-gateway scoped usage unavailable", {
							error: cleanReason(error) ?? "Usage unavailable.",
						});
						return withCors(
							json(503, { error: { code: "usage_unavailable", message: "Usage unavailable." } }),
							req,
						);
					}
				}

				// Per-credential auth probe — diagnoses which row in a multi-account
				// pool is producing 401s. Aggregated `/v1/usage` silently drops failed
				// credentials, so we need a separate endpoint that captures errors.
				if (req.method === "GET" && pathname === "/v1/credentials/check") {
					const scopeAvailability = await providerScopeAvailability(opts, req.signal);
					if (scopeAvailability === "reload_failed") {
						return withCors(
							json(503, { error: { code: "broker_unavailable", message: "Auth broker unavailable." } }),
							req,
						);
					}
					if (scopeAvailability === "absent") return withCors(emptyScopedCredentialsResponse(), req);
					return withCors(
						await handleCredentialsCheck(opts.storage, opts.providerScope.provider, req.signal),
						req,
					);
				}

				// Provider-format dispatch.
				const formatRoute = FORMAT_ROUTES[pathname];
				if (formatRoute && req.method === "POST") {
					return withCors(await handleFormatEndpoint(formatRoute, opts, catalog, req, peer), req);
				}

				// Pi-native fast path. Same auth + provider plumbing as the
				// foreign-wire routes, just without the wire-format translation.
				if (req.method === "POST" && pathname === "/v1/pi/stream") {
					return withCors(await handlePiNative(opts, catalog, req, peer), req);
				}

				// Model catalog.
				if (req.method === "GET" && pathname === "/v1/models") {
					return withCors(handleModelsList(catalog), req);
				}

				// Route-table miss: no format module to defer to, so we emit a
				// plain JSON 404 rather than guessing at a protocol-specific envelope.
				return withCors(json(404, { error: `No route: ${req.method} ${pathname}` }), req);
			} catch (error) {
				logger.error("auth-gateway handler crashed", {
					method: req.method,
					path: pathname,
					peer,
					error: cleanReason(error) ?? "internal error",
				});
				return withCors(json(500, { error: "internal error" }), req);
			}
		},
		// Max-out Bun's idle timeout. Long thinking-budget calls can sit idle
		// for minutes before the first token arrives; the default kills them.
		idleTimeout: 255,
	});

	listenPort = server.port ?? listenPort;
	const boundHost = server.hostname ?? bind.hostname;
	const boundPort = server.port ?? listenPort;
	return {
		url: `http://${boundHost}:${boundPort}`,
		port: boundPort,
		hostname: boundHost,
		close: async () => {
			server.stop(true);
		},
	};
}

export function isSafeProviderScope(provider: unknown): provider is string {
	return (
		typeof provider === "string" &&
		provider === provider.trim() &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(provider)
	);
}
