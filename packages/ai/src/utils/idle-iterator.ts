import { $env } from "@gajae-code/utils";
import { STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE } from "./fallback-transport";

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 900_000;
const DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS = 900_000;
/** Persistent reasoning turns may wait up to the server-side 24h task deadline. */
export const PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const ALIBABA_TOKEN_PLAN_FIRST_EVENT_TIMEOUT_MS = 600_000;
const KIMI_CODE_FIRST_EVENT_TIMEOUT_MS = 300_000;
// Local LM Studio models can spend several minutes loading weights and filling
// the prompt before emitting their first SSE event. Keep the shared default
// for other OpenAI-compatible providers, but avoid aborting legitimate local
// inference during that startup window.
const LM_STUDIO_FIRST_EVENT_TIMEOUT_MS = 300_000;
// Ollama Cloud is a hosted proxy where queueing/cold-start plus long prefill
// (thinking-mode requests over 1M-context sessions) routinely exceeds 120s before
// the first streamed token; 300s matches kimi-code's floor for long-reasoning silence.
const OLLAMA_CLOUD_FIRST_EVENT_TIMEOUT_MS = 300_000;

const ANTHROPIC_STREAM_IDLE_TIMEOUT_MS = 600_000;
const LONG_REASONING_STREAM_IDLE_TIMEOUT_MS = 300_000;

export function getProviderStreamIdleTimeoutFallbackMs(provider: string): number | undefined {
	if (provider === "anthropic") return ANTHROPIC_STREAM_IDLE_TIMEOUT_MS;
	if (provider === "xai" || provider === "grok-build") {
		return LONG_REASONING_STREAM_IDLE_TIMEOUT_MS;
	}
	return undefined;
}

// Grok models behind OpenAI-compatible hosts keep the model id (or an
// `x-ai/`-prefixed OpenRouter id) even when `provider` is openrouter, kilo,
// litellm, zenmux, venice, and similar. The long-reasoning silence that
// motivates the 300s floor is a property of the model, not the account
// used to reach it, so the floor keys on the model when the provider alone
// does not already grant it (#4797).
const GROK_MODEL_ID_PATTERN = /(?:^|[/._-])grok(?:[/._-]|$)/i;

export function isGrokModelId(modelId: string | undefined): boolean {
	if (!modelId) return false;
	return GROK_MODEL_ID_PATTERN.test(modelId);
}

export function getProviderFirstEventTimeoutFallbackMs(provider: string): number | undefined {
	if (provider === "alibaba-token-plan") return ALIBABA_TOKEN_PLAN_FIRST_EVENT_TIMEOUT_MS;
	if (provider === "lm-studio") return LM_STUDIO_FIRST_EVENT_TIMEOUT_MS;
	if (provider === "ollama-cloud") return OLLAMA_CLOUD_FIRST_EVENT_TIMEOUT_MS;
	return provider === "kimi-code" ? KIMI_CODE_FIRST_EVENT_TIMEOUT_MS : undefined;
}

function normalizeIdleTimeoutMs(value: string | undefined, fallback: number | undefined): number | undefined {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	if (parsed <= 0) return undefined;
	return Math.trunc(parsed);
}

/**
 * Returns the idle timeout used for provider streaming transports.
 *
 * `GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS` is honored first; `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` is a backward-compatible alias.
 * Set `PI_STREAM_IDLE_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers that legitimately stream much slower than the global default can pass
 * `fallbackMs` to widen the floor used when neither env var nor caller option is set.
 * Caller options still take precedence; env overrides still trump the fallback.
 */
export function getStreamIdleTimeoutMs(fallbackMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS): number | undefined {
	return normalizeIdleTimeoutMs(
		$env.GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_OPENAI_STREAM_IDLE_TIMEOUT_MS,
		fallbackMs,
	);
}

/**
 * Returns the `PI_STREAM_IDLE_TIMEOUT_MS` value to suggest after a stream idle
 * watchdog fired. The suggestion must exceed the window that just elapsed, so it
 * doubles the larger of the configured override and the longest built-in
 * provider fallback; suggesting a provider's own default changes nothing.
 */
export function getStreamIdleTimeoutRemediationMs(): number {
	const configuredMs = getStreamIdleTimeoutMs(ANTHROPIC_STREAM_IDLE_TIMEOUT_MS) ?? 0;
	return 2 * Math.max(configuredMs, ANTHROPIC_STREAM_IDLE_TIMEOUT_MS);
}

/**
 * Returns the idle timeout used for OpenAI-family streaming transports.
 *
 * Honors `GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS` first (`PI_OPENAI_STREAM_IDLE_TIMEOUT_MS` is the legacy alias). Set `=0` to disable.
 * A configured model timeout takes precedence over the built-in provider/model floors; environment overrides win over it.
 * When `provider` is given, long-reasoning hosts (xAI Grok and Grok Build) use that floor instead of the 120s default.
 * Grok models reached through other OpenAI-compatible hosts (`openrouter/x-ai/grok-*`, kilo, litellm, …) get the
 * same floor keyed on the model id, because long-reasoning silence is a property of the model (#4797).
 * Persistent reasoning uses the server's 24h deadline as its built-in fallback so long-running turns are not cut off.
 */
export function getOpenAIStreamIdleTimeoutMs(
	provider?: string,
	modelId?: string,
	configuredTimeoutMs?: number,
	persistentReasoning = false,
): number | undefined {
	const builtInFallback = persistentReasoning
		? PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS
		: (getProviderStreamIdleTimeoutFallbackMs(provider ?? "") ??
			(isGrokModelId(modelId) ? LONG_REASONING_STREAM_IDLE_TIMEOUT_MS : undefined) ??
			DEFAULT_STREAM_IDLE_TIMEOUT_MS);
	let configuredFallback: number | undefined = builtInFallback;
	if (configuredTimeoutMs === 0) {
		configuredFallback = undefined;
	} else if (configuredTimeoutMs !== undefined && Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0) {
		configuredFallback = Math.max(1, Math.trunc(configuredTimeoutMs));
	}
	return normalizeIdleTimeoutMs(
		$env.GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_STREAM_IDLE_TIMEOUT_MS ?? $env.PI_OPENAI_STREAM_IDLE_TIMEOUT_MS,
		configuredFallback,
	);
}

/**
 * Returns the timeout used while waiting for the first stream event.
 * The first token can legitimately take longer than later inter-event gaps,
 * so the default never undershoots the steady-state idle timeout.
 *
 * Set `PI_STREAM_FIRST_EVENT_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers whose first response can legitimately take longer (heavy reasoning,
 * slow cold-start proxies) can pass `fallbackMs` to widen the floor used when
 * neither env var nor caller option is set. Caller options still take precedence;
 * env overrides still trump the fallback.
 */
export function getStreamFirstEventTimeoutMs(
	idleTimeoutMs?: number,
	fallbackMs: number = DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS,
): number | undefined {
	const fallback = idleTimeoutMs === undefined ? fallbackMs : Math.max(fallbackMs, idleTimeoutMs);
	return normalizeIdleTimeoutMs($env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS, fallback);
}

/**
 * Resolves the OpenAI SDK client `timeout` so stalled-before-headers requests are
 * bounded by the same first-event window the transport watchdog uses after
 * `create()` returns. Without this, providers that only arm
 * `iterateWithIdleTimeout` post-setup can wait the full SDK default (10 minutes
 * per attempt) before any provider-owned watchdog exists.
 *
 * - Explicit `0` disables the request timeout (the SDK treats `timeout: 0` as an
 *   immediate failure, so callers that disable the first-event watchdog must not
 *   pass a timeout).
 * - Providers with a first-event fallback (Alibaba, Kimi) honor an explicit
 *   nonzero override as-is, even when shorter than the fallback.
 * - Other providers floor an explicit override at the env/default first-event
 *   window so a short post-connect first-event budget cannot kill legitimate
 *   slow setup, unless the caller's persistent-reasoning window preserves the
 *   explicit pre-header timeout as-is.
 */
export function resolveOpenAISdkRequestTimeoutMs(
	provider: string,
	streamFirstEventTimeoutOverride?: number,
	modelId?: string,
	configuredIdleTimeoutMs?: number,
	effectiveIdleTimeoutOverride?: number,
	preserveExplicitFirstEventTimeout = false,
): number | undefined {
	const providerFirstEventFallbackMs = getProviderFirstEventTimeoutFallbackMs(provider);
	const envSdkTimeoutMs = getStreamFirstEventTimeoutMs(
		effectiveIdleTimeoutOverride ?? getOpenAIStreamIdleTimeoutMs(provider, modelId, configuredIdleTimeoutMs),
		providerFirstEventFallbackMs,
	);
	if (streamFirstEventTimeoutOverride === 0) return undefined;
	let sdkTimeoutMs: number | undefined;
	if (streamFirstEventTimeoutOverride !== undefined) {
		sdkTimeoutMs =
			providerFirstEventFallbackMs !== undefined || preserveExplicitFirstEventTimeout
				? streamFirstEventTimeoutOverride
				: Math.max(envSdkTimeoutMs ?? 0, streamFirstEventTimeoutOverride);
	} else {
		sdkTimeoutMs = envSdkTimeoutMs;
	}
	if (sdkTimeoutMs === undefined || !Number.isFinite(sdkTimeoutMs) || sdkTimeoutMs <= 0) return undefined;
	return Math.min(Math.trunc(sdkTimeoutMs), MAX_TIMER_DELAY_MS);
}

/**
 * Resolves the Anthropic SDK client `timeout` so stalled-before-headers requests
 * are bounded. The Anthropic first-event watchdog deliberately arms only once
 * response headers have arrived (setup latency must not consume the first-event
 * budget), which left the connect/headers phase governed solely by the SDK
 * default of 10 minutes per attempt — multiplied by SDK-internal retries, a
 * connection that silently died right after a completed tool call could spin
 * with no user-visible error for the better part of an hour.
 *
 * - Explicit `0` disables the request timeout, matching a disabled first-event
 *   watchdog.
 * - An explicit nonzero override is floored at the env/default first-event
 *   window (which itself never undershoots the provider idle window) so a short
 *   post-connect first-event budget cannot kill legitimate slow setup.
 */
export function resolveAnthropicSdkRequestTimeoutMs(
	provider: string,
	streamFirstEventTimeoutOverride?: number,
	streamIdleTimeoutOverride?: number,
): number | undefined {
	const idleTimeoutMs =
		streamIdleTimeoutOverride ?? getStreamIdleTimeoutMs(getProviderStreamIdleTimeoutFallbackMs(provider));
	const envSdkTimeoutMs = getStreamFirstEventTimeoutMs(
		idleTimeoutMs,
		getProviderFirstEventTimeoutFallbackMs(provider),
	);
	if (streamFirstEventTimeoutOverride === 0) return undefined;
	if (streamFirstEventTimeoutOverride !== undefined) {
		return Math.max(envSdkTimeoutMs ?? 0, streamFirstEventTimeoutOverride);
	}
	return envSdkTimeoutMs;
}

export type Watchdog = NodeJS.Timeout | undefined;
export interface FirstEventTimeoutFacts {
	requestBytes?: number;
	firstEventElapsedMs?: number;
	firstEventTimeoutMs?: number;
	firstEventTimeoutSource?: "stream-option" | "env" | "idle-timeout" | "provider-fallback" | "default";
	endpointClass?: "canonical" | "custom";
	retryMaxAttempts?: number;
}

export class FirstEventTimeoutError extends Error {
	readonly providerCode = STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE;
	readonly requestBytes?: number;
	readonly firstEventElapsedMs?: number;
	readonly firstEventTimeoutMs?: number;
	readonly firstEventTimeoutSource?: FirstEventTimeoutFacts["firstEventTimeoutSource"];
	readonly endpointClass?: "canonical" | "custom";
	readonly retryMaxAttempts?: number;

	constructor(message: string, facts: FirstEventTimeoutFacts = {}) {
		super(message);
		this.name = "FirstEventTimeoutError";
		this.requestBytes = facts.requestBytes;
		this.firstEventElapsedMs = facts.firstEventElapsedMs;
		this.firstEventTimeoutMs = facts.firstEventTimeoutMs;
		this.firstEventTimeoutSource = facts.firstEventTimeoutSource;
		this.endpointClass = facts.endpointClass;
		this.retryMaxAttempts = facts.retryMaxAttempts;
	}
}

/**
 * Longest delay setTimeout honors. Bun, like Node, fires any larger delay after 1 ms,
 * so a very long timeout (for example an env value meant as "effectively never")
 * would otherwise abort the stream immediately.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const dummyWatchdog = setTimeout(() => {}, 1);
clearTimeout(dummyWatchdog);

/**
 * Starts a watchdog that aborts a request if no first stream event arrives in time.
 * Call `markFirstEventReceived()` as soon as the first event is observed.
 */
export function createWatchdog(timeoutMs: number | undefined, onTimeout: () => void): Watchdog {
	if (timeoutMs !== undefined && timeoutMs > 0) {
		return setTimeout(onTimeout, Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
	}
	return undefined;
}

export interface IdleTimeoutIteratorOptions {
	watchdog?: Watchdog;
	idleTimeoutMs?: number;
	firstItemTimeoutMs?: number;
	errorMessage: string;
	firstItemErrorMessage?: string;
	onIdle?: () => void;
	onFirstItemTimeout?: () => void;
	/**
	 * Optional semantic-progress predicate. Non-progress items are still yielded,
	 * but they do not reset the idle deadline. This prevents provider
	 * keepalive/no-op events from keeping a stalled tool call alive forever.
	 */
	isProgressItem?: (item: unknown) => boolean;
	/**
	 * Cancel iteration as soon as this signal aborts. Required for caller-driven
	 * cancellation (ESC) when the underlying transport does not surface signal
	 * aborts to the iterator (HTTP/2 proxies, native sockets, mocked fetch).
	 * Without this, the consumer sleeps on iterator.next() until the idle/first
	 * -event watchdog fires — observable as the issue #912 "Working… forever"
	 * symptom on the github-copilot provider.
	 */
	abortSignal?: AbortSignal;
}

const IDLE_TIMEOUT_SENTINEL = Symbol("idle-timeout");
const IDLE_ABORT_SENTINEL = Symbol("idle-abort");

/**
 * Yields items from an async iterable while enforcing a maximum idle gap between items.
 *
 * The first item may use a shorter timeout so stuck requests can be aborted and retried
 * before any user-visible content has streamed.
 */
export async function* iterateWithIdleTimeout<T>(
	iterable: AsyncIterable<T>,
	options: IdleTimeoutIteratorOptions,
): AsyncGenerator<T> {
	let watchdog = options.watchdog;
	const rawFirstItemTimeoutMs = options.firstItemTimeoutMs ?? options.idleTimeoutMs;
	const firstItemTimeoutMs =
		rawFirstItemTimeoutMs !== undefined && rawFirstItemTimeoutMs > 0 ? rawFirstItemTimeoutMs : undefined;
	const idleTimeoutMs =
		options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : undefined;
	const abortSignal = options.abortSignal;
	const iterator = iterable[Symbol.asyncIterator]();
	let naturallyExhausted = false;
	let iteratorClosed = false;

	const closeIterator = (): void => {
		if (iteratorClosed) return;
		iteratorClosed = true;
		try {
			const returnPromise = iterator.return?.();
			if (returnPromise) {
				void returnPromise.catch(() => {});
			}
		} catch {
			// Cleanup must not replace the source error or timeout that triggered it.
		}
	};

	if (abortSignal?.aborted) {
		closeIterator();
		throw abortReason(abortSignal);
	}

	let awaitingFirstItem = true;
	const markFirstItemReceived = (): void => {
		watchdog && clearTimeout(watchdog);
		watchdog = undefined;
		awaitingFirstItem = false;
	};

	const initNow = firstItemTimeoutMs !== undefined ? Date.now() : 0;
	const firstItemDeadlineAt = firstItemTimeoutMs !== undefined ? initNow + firstItemTimeoutMs : undefined;
	let deadlineAt: number | undefined = firstItemDeadlineAt;
	let timer: NodeJS.Timeout | undefined;
	let timerTargetAt = 0;

	let activeResolve: ((result: IteratorResult<T>) => void) | undefined;
	let activeReject: ((error: unknown) => void) | undefined;

	const clearTimer = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
			timerTargetAt = 0;
		}
	};

	const onNextFulfilled = (result: IteratorResult<T>): void => {
		const resolve = activeResolve;
		if (resolve === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		resolve(result);
	};

	const onNextRejected = (error: unknown): void => {
		const reject = activeReject;
		if (reject === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		reject(error);
	};

	const onTimer = (): void => {
		timer = undefined;
		timerTargetAt = 0;
		const reject = activeReject;
		if (reject === undefined || deadlineAt === undefined) return;
		const now = Date.now();
		if (now < deadlineAt) {
			const delay = Math.min(deadlineAt - now, MAX_TIMER_DELAY_MS);
			timerTargetAt = now + delay;
			timer = setTimeout(onTimer, delay);
			return;
		}
		activeResolve = undefined;
		activeReject = undefined;
		reject(IDLE_TIMEOUT_SENTINEL);
	};

	const onAbort = (): void => {
		clearTimer();
		const reject = activeReject;
		if (reject === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		reject(IDLE_ABORT_SENTINEL);
	};

	if (abortSignal) {
		abortSignal.addEventListener("abort", onAbort, { once: true });
	}

	const progressPredicate = options.isProgressItem;

	try {
		while (true) {
			if (abortSignal?.aborted) {
				closeIterator();
				throw abortReason(abortSignal);
			}

			let result: IteratorResult<T>;
			if (deadlineAt === undefined && !abortSignal) {
				result = await iterator.next();
			} else {
				if (deadlineAt !== undefined) {
					const now = Date.now();
					// Arm/reschedule BEFORE calling iterator.next() so equal-deadline
					// periodic keepalives inside next() cannot register ahead of the watchdog.
					// Also reschedule when switching from a longer first-item window to a
					// shorter idle window (`deadlineAt < timerTargetAt`), or when a slow
					// consumer already overran `deadlineAt` (0ms timer lets buffered
					// microtask items settle first, matching the slow-consumer contract).
					if (timer === undefined || deadlineAt < timerTargetAt || now >= deadlineAt) {
						clearTimer();
						const delay = Math.min(Math.max(0, deadlineAt - now), MAX_TIMER_DELAY_MS);
						timerTargetAt = now + delay;
						timer = setTimeout(onTimer, delay);
					}
				}

				const { promise, resolve, reject } = Promise.withResolvers<IteratorResult<T>>();
				activeResolve = resolve;
				activeReject = reject;
				let nextPromise: Promise<IteratorResult<T>>;
				try {
					nextPromise = iterator.next();
				} catch (err) {
					activeResolve = undefined;
					activeReject = undefined;
					void promise.catch(() => {});
					if (abortSignal?.aborted) {
						closeIterator();
						throw abortReason(abortSignal);
					}
					throw err;
				}
				nextPromise.then(onNextFulfilled, onNextRejected);
				try {
					result = await promise;
				} catch (err) {
					if (err === IDLE_ABORT_SENTINEL) {
						closeIterator();
						throw abortReason(abortSignal!);
					}
					if (err === IDLE_TIMEOUT_SENTINEL) {
						if (!awaitingFirstItem) {
							options.onIdle?.();
						} else {
							options.onFirstItemTimeout?.();
						}
						closeIterator();
						throw awaitingFirstItem
							? new FirstEventTimeoutError(options.firstItemErrorMessage ?? options.errorMessage)
							: new Error(options.errorMessage);
					}
					throw err;
				}
			}

			if (awaitingFirstItem && firstItemDeadlineAt !== undefined && Date.now() >= firstItemDeadlineAt) {
				options.onFirstItemTimeout?.();
				closeIterator();
				throw new FirstEventTimeoutError(options.firstItemErrorMessage ?? options.errorMessage);
			}

			if (result.done) {
				naturallyExhausted = true;
				markFirstItemReceived();
				return;
			}

			const item = result.value;
			// Non-progress items (e.g. provider keepalives, synthetic `start` events that
			// arrive before the model has produced any tokens) MUST NOT flip us out of
			// `awaitingFirstItem` or extend `deadlineAt`.
			let progress = true;
			if (progressPredicate) {
				try {
					progress = progressPredicate(item);
				} catch {
					progress = true;
				}
			}
			if (progress) {
				markFirstItemReceived();
				if (idleTimeoutMs !== undefined) {
					deadlineAt = Date.now() + idleTimeoutMs;
				} else {
					deadlineAt = undefined;
					clearTimer();
				}
			}
			yield item;
		}
	} finally {
		activeResolve = undefined;
		activeReject = undefined;
		clearTimer();
		if (abortSignal) {
			abortSignal.removeEventListener("abort", onAbort);
		}
		if (!naturallyExhausted) closeIterator();
	}
}

function abortReason(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	if (typeof reason === "string") return new Error(reason);
	return new Error("Request was aborted");
}
