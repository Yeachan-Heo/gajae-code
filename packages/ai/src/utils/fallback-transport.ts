export type FallbackTriggerClass = "rate_limit" | "quota" | "auth" | "credential" | "server" | "unknown" | "other";

/**
 * Refinement of an `auth` trigger.
 *
 * The transport deliberately collapses HTTP 401 and 403 into a single `auth`
 * class, but the two demand opposite handling: a credential problem may be
 * recoverable by trying a different stored credential, whereas a plain
 * `forbidden` is an authorization or configuration defect that rotation would
 * only hide — it would cycle and block every otherwise-healthy credential.
 *
 * This is a refinement rather than a new {@link FallbackTriggerClass} member so
 * every existing `trigger.class === "auth"` consumer keeps compiling and keeps
 * its current behavior until it explicitly opts into the distinction.
 */
export type AuthDisposition = "credential" | "forbidden";

export interface FallbackTrigger {
	class: FallbackTriggerClass;
	retryAfterMs?: number;
	/** Present only when `class === "auth"`. */
	authDisposition?: AuthDisposition;
	/**
	 * Present only on a `rate_limit` whose typed code says the account is running
	 * its maximum number of parallel requests. The credential and model are
	 * healthy; the request succeeds once one of the running requests finishes.
	 */
	concurrencyLimited?: true;
}

/** Stable code for streams that time out before producing semantic progress. */
export const STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE = "stream_first_event_timeout";
/** Stable code for a nominally successful response with no content or token usage. */
export const EMPTY_RESPONSE_PROVIDER_CODE = "empty_response";
/**
 * Terminal error code for a successful HTTP response whose body is not the protocol the
 * provider speaks (for example a JSON or HTML error returned with 200). Deterministic for
 * the request, so session retry and managed fallback must surface it instead of replaying.
 */
export const PROVIDER_PROTOCOL_MISMATCH_ERROR_CODE = "provider_protocol_mismatch";
/**
 * OpenAI's typed capacity-overload code. It arrives without an HTTP status —
 * inside an HTTP 200 terminal Responses envelope or a Codex error event — so the
 * code itself is the only structured evidence of the failure and must survive
 * the existence gate below. It is always compared case-sensitively.
 */
export const SERVER_OVERLOADED_PROVIDER_CODE = "server_is_overloaded";
/**
 * Code an OpenAI-compatible server sends when the model wrote a tool call the
 * server could not parse. Inside an HTTP 200 stream it arrives without a status,
 * so it must survive the existence gate below. Compared case-sensitively.
 */
export const INVALID_TOOL_CALL_PROVIDER_CODE = "invalid_tool_call";

export type TransportHeaders = Headers | Record<string, string | undefined>;

/**
 * Structured facts from an upstream HTTP or transport failure. Retry decisions
 * must use these facts rather than provider- or application-owned error text.
 *
 * `headers` is always a plain record limited to the retained retry-signal
 * entries: facts travel on persisted `AssistantMessage`s and through
 * `structuredClone` snapshots (managed fallback attempt staging), so they must
 * never carry a live `Headers` instance — cloning one throws `DataCloneError`
 * ("The object can not be cloned.") and masks the real provider failure.
 */
export interface TransportFailureFacts {
	kind: "transport";
	/** Diagnostic HTTP/2 reset code; not HTTP status or retry authority. */
	http2RstCode?: number;
	/** Native HTTP/2 error code; diagnostic only, not retry authority. */
	nativeErrorCode?: string;
	status?: number;
	/** Canonical provider error code used for fallback classification. */
	providerCode?: string;
	/** Anthropic's typed `error.type`, preserved separately at the transport boundary. */
	anthropicErrorType?: string;
	/** OpenAI's typed `error.code`, preserved separately at the transport boundary. */
	openaiErrorCode?: string;
	/** Provider-authoritative model rejection that is specific to the active credential. */
	credentialModelUnavailable?: true;
	/** The resolved API key was replaced by caller-owned Authorization at dispatch. */
	authCredentialDisplaced?: true;
	headers?: Record<string, string>;
	/** Safe request-size observation for retry amplification policy. Never contains body content. */
	requestBytes?: number;
	/** Time spent waiting for the first semantic stream event on the failed request. */
	firstEventElapsedMs?: number;
	/** Configured first-event window before any bounded endpoint grace. */
	firstEventTimeoutMs?: number;
	/** Coarse endpoint class; deliberately excludes host, path, credentials, and query parameters. */
	endpointClass?: "canonical" | "custom";
	/** Provider-supplied ceiling for total attempts, including the initial request. */
	retryMaxAttempts?: number;
}

/** Opaque per-invocation marker required by managed fallback transport calls. */
export interface FallbackAttemptToken {
	readonly modelKey: string;
	readonly attemptId: string | number;
}

const issuedAttemptTokens = new WeakSet<object>();
const consumedAttemptTokens = new WeakSet<object>();

/**
 * Marks a single outer fallback invocation. Accounting belongs to the caller;
 * this token prevents managed transport calls from silently bypassing it.
 */
export function beginAttempt(modelKey: string, attemptId: string | number): FallbackAttemptToken {
	const token = Object.freeze({ modelKey, attemptId });
	issuedAttemptTokens.add(token);
	return token;
}

export function assertManagedAttempt(
	options: { fallbackManaged?: boolean; fallbackAttempt?: FallbackAttemptToken } | undefined,
): void {
	if (!options?.fallbackManaged) return;
	const token = options.fallbackAttempt;
	if (!token || !issuedAttemptTokens.has(token)) {
		throw new Error("fallbackManaged transport invocation requires a token returned by beginAttempt()");
	}
	if (consumedAttemptTokens.has(token)) {
		throw new Error("fallbackManaged transport invocation cannot reuse a beginAttempt() token");
	}
	consumedAttemptTokens.add(token);
}

/**
 * Compatibility input for callers that have not yet wrapped their HTTP facts
 * in the discriminated form. Only its structured fields are inspected.
 */
export interface FallbackTriggerInput {
	status?: number;
	providerCode?: string;
	code?: string;
	credentialModelUnavailable?: boolean;
	headers?: TransportHeaders;
	response?: { status?: number; headers?: TransportHeaders };
	error?: { code?: string; type?: string };
}

function isTransportHeaders(value: unknown): value is TransportHeaders {
	try {
		return value instanceof Headers || (!!value && typeof value === "object");
	} catch {
		return false;
	}
}

function propertyOf(value: unknown, name: string): unknown {
	if (!value || typeof value !== "object") return undefined;
	try {
		return Reflect.get(value, name);
	} catch {
		return undefined;
	}
}

function finiteStatus(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteNonNegativeInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function finitePositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** Retry-signal headers retained on transport facts; everything else is dropped. */
const RETAINED_TRANSPORT_HEADERS = ["retry-after", "retry-after-ms"] as const;

const RETAINED_TRANSPORT_HEADER_SET: ReadonlySet<string> = new Set(RETAINED_TRANSPORT_HEADERS);

/**
 * Reduce transport headers to the retained retry-signal entries in a plain
 * record, so facts stay structured-cloneable and JSON-serializable and never
 * persist arbitrary response headers into session files.
 *
 * Exception-safe by contract: inspection uses only `Headers.get()` results
 * that are primitive strings or own data-descriptor record entries. Any
 * failure omits headers instead of throwing — status/providerCode facts
 * extracted by the caller must survive a hostile headers object.
 */
function retainedHeaderRecord(headers: TransportHeaders | undefined): Record<string, string> | undefined {
	if (headers === undefined) return undefined;
	let record: Record<string, string> | undefined;
	try {
		if (headers instanceof Headers) {
			for (const name of RETAINED_TRANSPORT_HEADERS) {
				const value = headers.get(name);
				if (typeof value !== "string") continue;
				record ??= {};
				record[name] = value;
			}
			return record;
		}
		for (const key of Object.keys(headers)) {
			const descriptor = Object.getOwnPropertyDescriptor(headers, key);
			if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") continue;
			const name = key.toLowerCase();
			if (!RETAINED_TRANSPORT_HEADER_SET.has(name)) continue;
			record ??= {};
			record[name] = descriptor.value;
		}
		return record;
	} catch {
		return undefined;
	}
}

/** Extracts only explicit HTTP/transport metadata; it never parses error text. */
export function transportFailureFacts(
	error: unknown,
	capturedResponse?: { status?: number; headers?: TransportHeaders },
): TransportFailureFacts | undefined {
	if (!error || typeof error !== "object") return undefined;
	const value = error as FallbackTriggerInput & { kind?: unknown; type?: unknown };
	const response = propertyOf(value, "response");
	const nestedError = propertyOf(value, "error");
	const status =
		finiteStatus(propertyOf(value, "status")) ??
		finiteStatus(propertyOf(response, "status")) ??
		finiteStatus(propertyOf(capturedResponse, "status"));
	// `anthropicErrorType` is also read from its own key so re-normalizing an
	// already-built facts object (which consumers do deliberately) preserves it
	// instead of silently dropping the Anthropic code on the second pass.
	const anthropicErrorType =
		stringValue(propertyOf(nestedError, "type")) ??
		stringValue(propertyOf(value, "anthropicErrorType")) ??
		stringValue(propertyOf(value, "type"));
	const openaiErrorCode =
		stringValue(propertyOf(value, "openaiErrorCode")) ?? stringValue(propertyOf(nestedError, "code"));
	const providerCode =
		stringValue(propertyOf(value, "providerCode")) ??
		openaiErrorCode ??
		stringValue(propertyOf(value, "code")) ??
		anthropicErrorType;
	const errorHeaders = propertyOf(value, "headers");
	const responseHeaders = propertyOf(response, "headers");
	const capturedHeaders = propertyOf(capturedResponse, "headers");
	const rawHeaders = isTransportHeaders(errorHeaders)
		? errorHeaders
		: isTransportHeaders(responseHeaders)
			? responseHeaders
			: isTransportHeaders(capturedHeaders)
				? capturedHeaders
				: undefined;
	// Normalize BEFORE the existence gate so normalization is idempotent:
	// facts built from an error whose headers carry no retained retry signal
	// must not exist on the first pass and then vanish when re-normalized
	// (consumers deliberately re-run transportFailureFacts on embedded facts).
	const headers = retainedHeaderRecord(rawHeaders);
	const normalizedCode = providerCode?.toLowerCase();
	const http2RstCode = finiteNonNegativeInteger(propertyOf(value, "http2RstCode"));
	const nativeCode = stringValue(propertyOf(value, "nativeErrorCode")) ?? stringValue(propertyOf(value, "code"));
	const nativeErrorCode = nativeCode && /^ERR_HTTP2_[A-Z_]+$/.test(nativeCode) ? nativeCode : undefined;
	const requestBytes = finiteNonNegativeInteger(propertyOf(value, "requestBytes"));
	const firstEventElapsedMs = finiteNonNegativeInteger(propertyOf(value, "firstEventElapsedMs"));
	const firstEventTimeoutMs = finiteNonNegativeInteger(propertyOf(value, "firstEventTimeoutMs"));
	const retryMaxAttempts = finitePositiveInteger(propertyOf(value, "retryMaxAttempts"));
	const endpointClassValue = propertyOf(value, "endpointClass");
	const endpointClass =
		endpointClassValue === "canonical" || endpointClassValue === "custom" ? endpointClassValue : undefined;
	const credentialModelUnavailable = propertyOf(value, "credentialModelUnavailable") === true;
	if (
		http2RstCode === undefined &&
		nativeErrorCode === undefined &&
		status === undefined &&
		headers === undefined &&
		!isQuotaCode(normalizedCode) &&
		!isAuthCode(normalizedCode) &&
		!isRateLimitCode(normalizedCode) &&
		!isContextOverflowCode(normalizedCode) &&
		normalizedCode !== STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE &&
		normalizedCode !== EMPTY_RESPONSE_PROVIDER_CODE &&
		// Matched case-sensitively against the raw code: these provider-owned
		// codes can open the gate on their own, so a cased or padded variant
		// must not materialize facts that would disqualify an unrelated
		// bare-default retry.
		providerCode !== SERVER_OVERLOADED_PROVIDER_CODE &&
		providerCode !== INVALID_TOOL_CALL_PROVIDER_CODE &&
		!credentialModelUnavailable &&
		requestBytes === undefined &&
		firstEventElapsedMs === undefined &&
		firstEventTimeoutMs === undefined &&
		endpointClass === undefined &&
		retryMaxAttempts === undefined
	) {
		return undefined;
	}
	return {
		kind: "transport",
		...(http2RstCode === undefined ? {} : { http2RstCode }),
		...(nativeErrorCode === undefined ? {} : { nativeErrorCode }),
		status,
		providerCode,
		anthropicErrorType,
		openaiErrorCode,
		...(credentialModelUnavailable ? { credentialModelUnavailable: true as const } : {}),
		...(propertyOf(value, "authCredentialDisplaced") === true ? { authCredentialDisplaced: true as const } : {}),
		headers,
		...(requestBytes === undefined ? {} : { requestBytes }),
		...(firstEventElapsedMs === undefined ? {} : { firstEventElapsedMs }),
		...(firstEventTimeoutMs === undefined ? {} : { firstEventTimeoutMs }),
		...(endpointClass === undefined ? {} : { endpointClass }),
		...(retryMaxAttempts === undefined ? {} : { retryMaxAttempts }),
	};
}

function headersOf(headers: TransportHeaders | undefined): Headers | undefined {
	if (headers instanceof Headers) return headers;
	return headers ? new Headers(headers as Record<string, string>) : undefined;
}

function parseRetryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function parseRetryAfterMilliseconds(value: string | null): number | undefined {
	if (!value) return undefined;
	const milliseconds = Number(value);
	return Number.isFinite(milliseconds) && milliseconds >= 0 ? Math.round(milliseconds) : undefined;
}

function isContextOverflowCode(code: string | undefined): boolean {
	return code === "context_length_exceeded";
}
function isQuotaCode(code: string | undefined): boolean {
	return (
		code === "insufficient_quota" ||
		code === "quota_exceeded" ||
		code === "quota_exhausted" ||
		code === "usage_limit_reached" ||
		code === "usage_not_included" ||
		code === "out_of_credits"
	);
}

const FORBIDDEN_AUTH_CODE = "forbidden";

/** Auth codes that name a credential problem rather than an authorization one. */
function isCredentialAuthCode(code: string | undefined): boolean {
	return (
		code === "authentication_error" ||
		code === "invalid_api_key" ||
		code === "invalid_token" ||
		code === "token_expired" ||
		code === "unauthorized"
	);
}

function isAuthCode(code: string | undefined): boolean {
	return isCredentialAuthCode(code) || code === FORBIDDEN_AUTH_CODE;
}

/**
 * Resolves the {@link AuthDisposition} for an `auth` trigger.
 *
 * Precedence is explicit and ordered by specificity rather than by field,
 * because transport facts can carry a first-party typed code and a
 * `providerCode` that disagree:
 *
 * 1. A code naming a concrete credential fault (`invalid_api_key`,
 *    `authentication_error`, …) wins, from whichever field it arrives in: it is
 *    a specific diagnosis, while `forbidden` is the generic bucket this
 *    refinement exists to distrust.
 * 2. Otherwise a `forbidden` code in any field is terminal, so
 *    `{status: 401, providerCode: "forbidden"}` does not mutate credentials.
 * 3. Otherwise the HTTP status decides, and an unknown-status `auth` defaults to
 *    `credential` because that is the classification the pre-refinement code
 *    already produced.
 *
 * Trigger-class selection deliberately keeps its single-code precedence
 * (`openaiErrorCode ?? anthropicErrorType ?? providerCode`); only this auth
 * refinement reads every code field.
 */
function resolveAuthDisposition(codes: readonly (string | undefined)[], status: number | undefined): AuthDisposition {
	if (codes.some(code => isCredentialAuthCode(code))) return "credential";
	if (codes.some(code => code === FORBIDDEN_AUTH_CODE)) return "forbidden";
	return status === 403 ? "forbidden" : "credential";
}

function isRateLimitCode(code: string | undefined): boolean {
	return (
		code === "rate_limit" ||
		code === "rate_limit_error" ||
		code === "rate_limit_exceeded" ||
		code === "too_many_requests"
	);
}

/** Typed codes for "too many requests in flight on this account", not a request-rate or quota limit. */
function isConcurrencyLimitCode(code: string | undefined): boolean {
	return (
		code === "session_limit_reached" ||
		code === "concurrency_limit_exceeded" ||
		code === "concurrent_request_limit_exceeded" ||
		code === "too_many_concurrent_requests"
	);
}

/** Classifies only typed upstream transport facts without consuming response bodies. */
export function classifyFallbackTrigger(
	errorOrFacts: TransportFailureFacts | FallbackTriggerInput | unknown,
): FallbackTrigger {
	const facts = transportFailureFacts(errorOrFacts);
	if (!facts) return { class: "other" };
	const headers = headersOf(facts.headers);
	const retryAfterMs =
		parseRetryAfterMilliseconds(headers?.get("retry-after-ms") ?? null) ??
		parseRetryAfterSeconds(headers?.get("retry-after") ?? null);
	const rawCodes = [facts.openaiErrorCode, facts.anthropicErrorType, facts.providerCode];
	const codes = rawCodes.map(value => value?.toLowerCase());
	const code = codes[0] ?? codes[1] ?? codes[2];
	// The capacity-overload code is provider-owned and is the only code that can
	// classify without a status, so it is matched case-sensitively — the same
	// exactness the parser and the session admission use.
	const rawCode = rawCodes[0] ?? rawCodes[1] ?? rawCodes[2];
	const triggerClass: FallbackTriggerClass = facts.credentialModelUnavailable
		? "credential"
		: code === STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE ||
				code === EMPTY_RESPONSE_PROVIDER_CODE ||
				(facts.status === undefined && rawCode === SERVER_OVERLOADED_PROVIDER_CODE)
			? "server"
			: isQuotaCode(code)
				? "quota"
				: facts.status === 401 || facts.status === 403 || isAuthCode(code)
					? "auth"
					: facts.status === 429 || isRateLimitCode(code)
						? "rate_limit"
						: facts.status !== undefined && facts.status >= 500 && facts.status <= 599
							? "server"
							: "other";
	const trigger: FallbackTrigger = { class: triggerClass };
	if (retryAfterMs !== undefined) trigger.retryAfterMs = retryAfterMs;
	if (triggerClass === "auth") {
		trigger.authDisposition = facts.authCredentialDisplaced
			? "forbidden"
			: resolveAuthDisposition(codes, facts.status);
	}
	if (triggerClass === "rate_limit" && codes.some(isConcurrencyLimitCode)) trigger.concurrencyLimited = true;
	return trigger;
}

/**
 * True when a failure is an `auth` failure that must NOT rotate credentials.
 *
 * Callers that mutate credential state on auth failures should consult this
 * first so a plain `forbidden` cannot block otherwise-healthy credentials.
 */
export function isForbiddenAuthFailure(errorOrFacts: TransportFailureFacts | FallbackTriggerInput | unknown): boolean {
	const trigger = classifyFallbackTrigger(errorOrFacts);
	return trigger.class === "auth" && trigger.authDisposition === "forbidden";
}

/**
 * True when the provider rejected the bearer token itself: a typed
 * `token_expired` / `invalid_token` code, or an HTTP 401 whose codes name a
 * credential fault rather than `forbidden`. For an OAuth credential this means
 * the access token is dead even if its recorded expiry is still in the future
 * (providers can revoke or shorten access tokens server-side), so the caller
 * should refresh it instead of resending it until local expiry.
 */
export function isRejectedAccessTokenFailure(
	errorOrFacts: TransportFailureFacts | FallbackTriggerInput | unknown,
): boolean {
	const facts = transportFailureFacts(errorOrFacts);
	if (!facts) return false;
	const trigger = classifyFallbackTrigger(facts);
	if (trigger.class !== "auth" || trigger.authDisposition !== "credential") return false;
	if (facts.status === 401) return true;
	return [facts.openaiErrorCode, facts.anthropicErrorType, facts.providerCode].some(code => {
		const normalized = code?.toLowerCase();
		return normalized === "token_expired" || normalized === "invalid_token";
	});
}
