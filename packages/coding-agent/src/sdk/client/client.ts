import { createHash, randomUUID } from "node:crypto";
import { validateOrdinaryGoalOperateInput } from "../../goals/state";
import { PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE, providerHumanReplyProof } from "../provider-human-reply-proof";
import {
	EXECUTION_APPROVAL_PROOF_FIELD,
	SECURE_LOCAL_PROOF_FIELD,
	secureLocalFrameOperation,
} from "../secure-local-controls";
import { lifecycleFingerprint } from "./lifecycle-fingerprint";

export type SdkErrorCode =
	| "invalid_input"
	| "unknown_operation"
	| "not_found"
	| "unavailable"
	| "timeout"
	| "connection_closed"
	| "host_unreachable"
	| "dns_failure"
	| "network_timeout"
	| "connection_reset"
	| "uncertain_after_send"
	| "endpoint_credential_forbidden"
	| (string & {});

export class SdkClientError extends Error {
	readonly code: SdkErrorCode;
	readonly details: unknown;
	/** Present as false when the failure explicitly reports a pre-admission refusal. */
	readonly admitted?: false;
	/** True only when the SDK client itself reported a transport failure, never for a server error frame. */
	readonly transport: boolean;
	/**
	 * Reconnect-cycle diagnostics, separate from `details` because `details` is an
	 * established contract: callers read the terminating transport error straight off
	 * it (`session-cli.ts` matches `details.code` against `ENOENT`/`ECONNREFUSED`, and
	 * lifecycle callers cast it to a sent record). Wrapping that value would silently
	 * break every such reader, so the new attribution rides alongside it instead.
	 */
	readonly reconnect?: SdkReconnectExhaustedDetails;
	constructor(
		code: SdkErrorCode,
		message: string,
		details?: unknown,
		reconnect?: SdkReconnectExhaustedDetails,
		options: { transport?: boolean; admitted?: false } = {},
	) {
		super(message);
		this.name = "SdkClientError";
		this.code = code;
		this.details = details;
		if (
			options.admitted === false ||
			(details !== null && typeof details === "object" && (details as { admitted?: unknown }).admitted === false)
		)
			this.admitted = false;
		this.transport = options.transport === true;
		if (reconnect) this.reconnect = reconnect;
	}
}

/** Bound a caller-visible operation by a timeout that reports `SdkClientError("timeout")`. */
export async function bounded<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = Promise.withResolvers<never>();
	try {
		timer = setTimeout(() => timeout.reject(new SdkClientError("timeout", message)), timeoutMs);
		return await Promise.race([promise, timeout.promise]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Typed socket connection failures produced by SdkClient; each remains a transport failure downstream. */
export const TYPED_CONNECTION_FAILURE_CODES: ReadonlySet<string> = new Set([
	"host_unreachable",
	"dns_failure",
	"network_timeout",
	"connection_reset",
]);

export function isTypedConnectionFailureCode(code: string | undefined): boolean {
	return code !== undefined && TYPED_CONNECTION_FAILURE_CODES.has(code);
}

function connectionFailureCode(token: string): SdkErrorCode | undefined {
	const upper = token.toUpperCase();
	if (upper === "ENOTFOUND" || upper === "EAI_AGAIN" || upper === "EAI_NODATA" || upper === "EAI_NONAME")
		return "dns_failure";
	if (upper === "ECONNREFUSED" || upper === "EHOSTUNREACH" || upper === "ENETUNREACH" || upper === "EADDRNOTAVAIL")
		return "host_unreachable";
	if (upper === "ETIMEDOUT" || upper === "ETIME") return "network_timeout";
	if (upper === "ECONNRESET" || upper === "ECONNABORTED" || upper === "EPIPE") return "connection_reset";
	if (/\b(getaddrinfo|dns)\b/i.test(token)) return "dns_failure";
	if (/\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b/i.test(token)) return "host_unreachable";
	if (/\b(ETIMEDOUT|timed out|timeout)\b/i.test(token)) return "network_timeout";
	if (/\b(ECONNRESET|ECONNABORTED|EPIPE|connection reset|socket connection was closed unexpectedly)\b/i.test(token))
		return "connection_reset";
	return undefined;
}

function classifySocketFailure(value: unknown): SdkErrorCode | undefined {
	const detail = value as { error?: unknown; message?: unknown; reason?: unknown; cause?: unknown } | undefined;
	const candidates: unknown[] = [value, detail?.error, detail?.message, detail?.reason];
	const nested = detail?.error as { cause?: unknown; message?: unknown; code?: unknown } | undefined;
	if (nested && typeof nested === "object") candidates.push(nested.code, nested.message, nested.cause);
	if (detail?.cause !== undefined) candidates.push(detail.cause);
	for (const candidate of candidates) {
		if (candidate === undefined || candidate === null) continue;
		if (typeof candidate === "string") {
			const code = connectionFailureCode(candidate);
			if (code) return code;
			continue;
		}
		if (typeof candidate !== "object") continue;
		try {
			const code = (candidate as { code?: unknown }).code;
			if (typeof code === "string") {
				const classified = connectionFailureCode(code);
				if (classified) return classified;
			}
			const message = (candidate as { message?: unknown }).message;
			if (typeof message === "string") {
				const classified = connectionFailureCode(message);
				if (classified) return classified;
			}
		} catch {
			// Hostile error getters are not a classified transport failure.
		}
	}
	return undefined;
}

function transportError(
	code: SdkErrorCode,
	message: string,
	details?: unknown,
	reconnect?: SdkReconnectExhaustedDetails,
	options: { admitted?: false } = {},
): SdkClientError {
	return new SdkClientError(code, message, details, reconnect, { transport: true, ...options });
}

/** A prepared transport operation failed before any wire handoff. */
export class SdkPreparedDispatchError extends SdkClientError {
	constructor(error: SdkClientError) {
		super(error.code, error.message, error.details, error.reconnect, {
			transport: error.transport,
			...(error.admitted === false ? { admitted: false as const } : {}),
		});
		this.name = "SdkPreparedDispatchError";
	}
}

export type SdkReconnectTerminationReason = "attempts_exhausted" | "deadline" | "cancelled";

/**
 * Reconnect-cycle termination diagnostics. `attemptsConsumed` counts retry slots,
 * not socket opens: the initial open is free, so the loop can open one more socket
 * than `attemptBudget`. Both values are therefore directly comparable.
 *
 * `reason` is authoritative. `attemptsConsumed < attemptBudget` is corroborating
 * evidence of truncation, not a classifier: a zero-attempt client that trips its
 * deadline immediately reports `0 === 0` and is still deadline-terminated.
 */
export interface SdkReconnectExhaustedDetails {
	readonly attemptsConsumed: number;
	readonly attemptBudget: number;
	readonly elapsedMs: number;
	readonly reason: SdkReconnectTerminationReason;
}

/**
 * Deadline a one-shot request client waits for a reply. Long-lived session
 * clients override it per request; see `SESSION_REQUEST_TIMEOUT_MS`.
 */
export const DEFAULT_SDK_REQUEST_TIMEOUT_MS = 10_000;

export interface SdkClientOptions {
	timeoutMs?: number;
	/** Absolute wall-clock deadline shared by connect, hello, retry, and request work. */
	deadline?: number;
	/** Optional client capabilities sent in the protocol hello handshake. */
	capabilities?: readonly string[];
	/** Request the broker-issued ACP parent-enrollment capability for this connection. */
	acpParentEnrollment?: boolean;
	/** Private ACP bootstrap credential; required before the broker issues the capability. */
	acpBootstrapToken?: string;
	/** Notification-provider credential used to attest this connection for human-blocked replies. */
	providerHumanReplyCredential?: string;

	reconnectAttempts?: number;
	reconnectBackoffMs?: number;
	/**
	 * Per-attempt ceiling for the exponential reconnect backoff. A long reconnect
	 * budget must keep probing frequently instead of sleeping for tens of seconds
	 * on its last attempts. Defaults to 2s.
	 */
	reconnectMaxBackoffMs?: number;
}

export interface SdkRequestOptions {
	timeoutMs?: number;
	/** Absolute wall-clock deadline for this request, including connection setup. */
	deadline?: number;
	idempotencyKey?: string;
	confirm?: boolean;
	/**
	 * Synchronous pre-send observer for one request. Called after the
	 * connection is live and validated, immediately before the frame is written
	 * to the socket. Throwing aborts the dispatch: nothing is written, no sent
	 * record is retained, and the request rejects with the thrown error, so the
	 * caller may safely retry (pre-send semantics).
	 */
	beforeDispatch?: SdkBeforeDispatchHandler;
	/**
	 * Synchronous dispatch-boundary observer for one request. Called immediately
	 * after the frame was handed to the socket — never before — and before any
	 * other client work. From this point a transport close before the response
	 * settles the request as `uncertain_after_send`; observer exceptions cannot
	 * alter that settlement.
	 */
	onDispatch?: SdkDispatchHandler;
	/** Internal prepared-dispatch mode: fail pre-send instead of reconnecting. */
	connectedOnly?: boolean;
}
export type SdkFrame = Record<string, unknown>;
/**
 * Synchronous by contract. Returning a thenable (e.g. an `async` function) is a
 * contract violation: pre-send the dispatch aborts retryably and the eventual
 * rejection is sunk, never escaping to the process unhandled-rejection channel.
 */
export type SdkBeforeDispatchHandler = (request: SdkDispatchContext) => void;
/**
 * Synchronous by contract. A returned thenable's rejection is sunk; it can
 * neither displace request settlement nor escape to the process
 * unhandled-rejection channel.
 */
export type SdkDispatchHandler = (request: SdkDispatchContext) => void;

/**
 * Facts about one request at its dispatch boundary. `frame.id` is the exact
 * correlated identity a response frame must carry to settle this request.
 */
export interface SdkDispatchContext {
	readonly frame: SdkFrame;
	/** Transport generation this request was written to. */
	readonly connectionId: string | undefined;
	readonly generation: number;
}

/** Request identity retained after an uncertain send. */
export interface SdkSentRecord {
	readonly id: string;
	readonly operation?: string;
	readonly idempotencyKey?: string;
	/** Present for lifecycle lookups; `session.spawn` replays through its idempotency key. */
	readonly fingerprint?: string;
}

export type SdkFrameHandler = (frame: SdkFrame) => void;
export type SdkReconnectHandler = () => void;
export type SdkReconnectFailedHandler = (error: SdkClientError) => void;

type Frame = SdkFrame;
type Cycle = {
	readonly generation: number;
	phase: "opening" | "backoff" | "complete" | "aborted";
	candidate: Incarnation | null;
	promise?: Promise<Incarnation>;
	backoffTimer?: NodeJS.Timeout;
	rejectBackoff?: (error: Error) => void;
};
type Incarnation = {
	idleReleaseV1?: boolean;
	capabilities?: ReadonlySet<string>;
	readonly generation: number;
	readonly cycle: Cycle;
	readonly socket: WebSocket;
	/** Identity established by this socket's hello, never inherited across reconnects. */
	connectionId?: string;
	phase: "opening" | "hello" | "active" | "retired";
	tornDown: boolean;
	openTimer?: NodeJS.Timeout;
	failure?: Error;
	helloTimer?: NodeJS.Timeout;
	/** Hello frames that arrived before the open handler advanced phase to "hello". */
	earlyHello?: Frame;
	resolveOpen?: () => void;
	rejectOpen?: (error: Error) => void;
	resolveHello?: () => void;
	rejectHello?: (error: Error) => void;
	listeners: Array<["open" | "error" | "close" | "message", EventListener]>;
};
type Pending = {
	readonly incarnation: Incarnation;
	readonly connectedOnly: boolean;
	readonly sensitive: boolean;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
	sent: boolean;
	onResponse?: () => void;
};

/**
 * Transport facts attached to a request timeout before an outcome is known.
 * A timeout after send is surfaced as `uncertain_after_send` with an
 * {@link SdkSentRecord} in its details.
 */
export interface SdkRequestTimeoutDetails {
	requestId: string;
	requestSent: boolean;
}

function errorFrom(frame: Frame): SdkClientError {
	const error = frame.error;
	if (error && typeof error === "object") {
		const detail = error as { code?: unknown; message?: unknown };
		return new SdkClientError(
			typeof detail.code === "string" ? detail.code : "unavailable",
			typeof detail.message === "string" ? detail.message : "SDK request failed",
			error,
		);
	}
	return new SdkClientError("unavailable", "SDK request failed", error);
}

function parseFrame(value: unknown): Frame {
	try {
		const frame = JSON.parse(String(value));
		if (frame && typeof frame === "object" && !Array.isArray(frame)) return frame as Frame;
	} catch (error) {
		throw new SdkClientError("protocol_error", "SDK server sent malformed JSON.", error);
	}
	throw new SdkClientError("protocol_error", "SDK server sent a malformed frame.");
}
/**
 * Recursively freezes the parsed request frame handed to dispatch-boundary
 * observers. The frame a consumer sees in `beforeDispatch`/`onDispatch` must be
 * the exact immutable bytes-derived identity that went on the wire, so a
 * mutating callback can never desynchronize the advertised identity or the
 * reconciliation fingerprint from the request that was actually sent.
 */
export function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

type Thenable = { then?: unknown };

/**
 * Observers are synchronous by contract, but TypeScript happily accepts an
 * `async` function where `() => void` is expected. A rejected promise returned
 * by an observer would otherwise reach the process-level unhandled-rejection
 * channel — terminating `--unhandled-rejections=strict` consumers — and a
 * rejected `beforeDispatch` would silently not abort the dispatch. Observers
 * that return a thenable are treated as a contract violation: detected
 * explicitly, sunk here, and (pre-send) failed before the wire.
 */
function isThenable(value: unknown): value is Thenable {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as Thenable).then === "function"
	);
}

function sinkThenable(value: unknown): void {
	const thenable = value as { then: (onFulfilled: unknown, onRejected: (error: unknown) => void) => unknown };
	try {
		thenable.then(undefined, () => {
			// Observer rejections never displace settlement; swallow them here
			// so they cannot escape to the process unhandled-rejection channel.
		});
	} catch {
		// A throwing then-accessor already surfaced synchronously to the caller
		// of the observer; nothing further to sink.
	}
}

function inputFingerprint(input: unknown): string {
	return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** A transport-only v3 SDK WebSocket client with no host or session authority. */
export class SdkClient {
	readonly #url: string;
	readonly #token: string;
	readonly #timeoutMs: number;
	readonly #reconnectAttempts: number;
	readonly #reconnectBackoffMs: number;
	readonly #reconnectMaxBackoffMs: number;
	/**
	 * Bounded grace for best-effort transport close, independent of the request
	 * deadline. Close teardown must never be gated by an already-elapsed operation
	 * deadline, or the socket leaks.
	 */
	readonly #closeGraceMs: number;
	readonly #deadline?: number;
	readonly #capabilities?: readonly string[];
	readonly #acpParentEnrollment: boolean;
	readonly #acpBootstrapToken?: string;
	#acpParentCapability?: string;
	readonly #providerHumanReplyCredential?: string;
	#currentSocketRecord: Incarnation | null = null;
	#opening: Cycle | null = null;
	#cycleGeneration = 0;
	#incarnationGeneration = 0;
	#pending = new Map<string, Pending>();
	#sensitivePending = new Set<string>();
	#sentRecords = new Map<string, SdkSentRecord>();
	#frameHandlers = new Set<SdkFrameHandler>();
	#reconnectHandlers = new Set<SdkReconnectHandler>();
	#reconnectFailedHandlers = new Set<SdkReconnectFailedHandler>();
	#disconnectHandlers = new Set<() => void>();
	#closePromise: Promise<void> | undefined;
	#deferredSettlements: Array<() => void> = [];
	#deferredFrameEvents: Array<{ correlated: boolean; settle?: () => void; observe?: () => void }> = [];
	#settlementFlushScheduled = false;
	#frameObserverFlushScheduled = false;

	#closed = false;
	connectionId?: string;

	constructor(url: string, token: string, options: SdkClientOptions = {}) {
		this.#url = url;
		this.#token = token;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_SDK_REQUEST_TIMEOUT_MS;
		this.#closeGraceMs = Math.max(1, Math.min(this.#timeoutMs, 1_000));
		this.#deadline =
			typeof options.deadline === "number" && Number.isFinite(options.deadline) ? options.deadline : undefined;
		this.#capabilities = options.capabilities;
		this.#acpParentEnrollment = options.acpParentEnrollment === true;
		this.#acpBootstrapToken = options.acpBootstrapToken;
		this.#providerHumanReplyCredential =
			typeof options.providerHumanReplyCredential === "string" && options.providerHumanReplyCredential.length > 0
				? options.providerHumanReplyCredential
				: undefined;

		this.#reconnectAttempts = options.reconnectAttempts ?? 3;
		this.#reconnectBackoffMs = options.reconnectBackoffMs ?? 25;
		this.#reconnectMaxBackoffMs = Math.max(this.#reconnectBackoffMs, options.reconnectMaxBackoffMs ?? 2_000);
	}

	static async connect(url: string, token: string, options: SdkClientOptions = {}): Promise<SdkClient> {
		const client = new SdkClient(url, token, options);
		await client.connect();
		return client;
	}

	async connect(): Promise<void> {
		await this.#connect();
	}

	/** Resolves once the current WebSocket has received its server hello frame. */
	async awaitHello(): Promise<void> {
		await this.#connect();
	}

	onFrame(handler: SdkFrameHandler): () => void {
		this.#frameHandlers.add(handler);
		return () => this.#frameHandlers.delete(handler);
	}

	onReconnect(handler: SdkReconnectHandler): () => void {
		this.#reconnectHandlers.add(handler);
		return () => this.#reconnectHandlers.delete(handler);
	}

	/** Synchronous loss of the authenticated socket, before any later reconnect. */
	onDisconnect(handler: () => void): () => void {
		this.#disconnectHandlers.add(handler);
		return () => this.#disconnectHandlers.delete(handler);
	}

	onReconnectFailed(handler: SdkReconnectFailedHandler): () => void {
		this.#reconnectFailedHandlers.add(handler);
		return () => this.#reconnectFailedHandlers.delete(handler);
	}

	send(frame: SdkFrame): void {
		if (this.#closed) throw transportError("connection_closed", "SDK client closed");
		this.#throwIfDeadlineElapsed();
		const current = this.#currentSocketRecord ?? this.#opening?.candidate;
		const authoritative =
			this.#isActive(current ?? null) ||
			(!!current && current.phase === "hello" && this.#isCandidate(current.cycle, current));
		if (!current || !authoritative || current.socket.readyState !== WebSocket.OPEN)
			throw transportError("connection_closed", "SDK WebSocket is not connected");
		try {
			current.socket.send(JSON.stringify(frame));
		} catch (error) {
			throw transportError("unavailable", "SDK WebSocket send failed", error);
		}
	}

	request(frame: SdkFrame, options?: number | SdkRequestOptions): Promise<SdkFrame> {
		const resolved = typeof options === "number" ? { timeoutMs: options } : (options ?? {});
		return this.#request(frame, resolved) as Promise<SdkFrame>;
	}

	close(): Promise<void> {
		this.#closePromise ??= this.#close();
		return this.#closePromise;
	}
	async #close(): Promise<void> {
		this.#closed = true;
		const transports = new Set<Incarnation>();
		const cycle = this.#opening;
		if (cycle) {
			cycle.phase = "aborted";
			if (cycle.backoffTimer) clearTimeout(cycle.backoffTimer);
			if (cycle.candidate) {
				transports.add(cycle.candidate);
				this.#retire(cycle.candidate, transportError("connection_closed", "SDK client closed"), false);
			}
			cycle.rejectBackoff?.(transportError("connection_closed", "SDK client closed"));
			cycle.rejectBackoff = undefined;
			if (this.#opening === cycle) this.#opening = null;
		}
		const current = this.#currentSocketRecord;
		if (current) {
			transports.add(current);
			this.#retire(current, transportError("connection_closed", "SDK client closed"), false, true);
		}
		for (const [id, pending] of this.#pending)
			this.#settlePending(id, pending, transportError("connection_closed", "SDK client closed"), true);
		try {
			await Promise.all([...transports].map(incarnation => this.#closeTransport(incarnation)));
		} finally {
			this.#sentRecords.clear();
		}
	}

	/** Only the current socket can attest to the atomic idle-release contract. */
	get supportsIdleRelease(): boolean {
		const current = this.#currentSocketRecord;
		return current?.idleReleaseV1 === true && this.#isActive(current);
	}

	/** True when the current server hello advertised the named capability. */
	supportsCapability(capability: string): boolean {
		const current = this.#currentSocketRecord;
		return this.#isActive(current) && current?.capabilities?.has(capability) === true;
	}

	/** Whether the current authenticated host hello advertised a capability. */
	hasHostCapability(capability: string): boolean {
		return this.supportsCapability(capability);
	}

	/** Broker-issued capability for ACP parent enrollment on the active connection. */
	get acpParentCapability(): string | undefined {
		return this.#acpParentCapability;
	}
	async control(
		operation: string,
		input: Record<string, unknown> = {},
		options: SdkRequestOptions = {},
	): Promise<unknown> {
		if (operation === "mode.goal.operate") {
			const invalid = validateOrdinaryGoalOperateInput(input);
			if (invalid) throw new SdkClientError(invalid.code, invalid.message);
		}
		return await this.#request(
			{
				type: "control_request",
				operation,
				input,
				...(options.confirm === undefined ? {} : { confirm: options.confirm }),
			},
			options,
		);
	}

	async query(
		query: string,
		input: Record<string, unknown> = {},
		cursor?: string,
		options: SdkRequestOptions = {},
	): Promise<unknown> {
		return await this.#request(
			{ type: "query_request", query, input, ...(cursor === undefined ? {} : { cursor }) },
			options,
		);
	}

	/**
	 * Fence caller-owned deliveries before calling. A v1 released host is stopped, not deleted:
	 * resume the same session, never create a replacement. Busy/refusal is final for this key;
	 * reconcile terminal_uncertain or lost replies with the same target and key before acting.
	 * Never downgrade unknown_operation to session.close (which can signal the host).
	 */
	async releaseIdleHost(
		target: { sessionId: string; endpointGeneration: number; endpointIncarnation: string },
		options: SdkRequestOptions & { idempotencyKey: string },
	): Promise<unknown> {
		return this.global("session.release_idle", target, options);
	}

	/** Query the durable exit receipt for an exact session host identity. */
	async exitReceipt(
		filter: {
			sessionId: string;
			receiptId?: string;
			endpointGeneration?: number;
			pid?: number;
			hostIncarnation?: string;
			processIncarnation?: string;
			endpointIncarnation?: string;
			stateRoot?: string;
		},
		options: SdkRequestOptions = {},
	): Promise<unknown> {
		return this.global("session.exit_receipt", filter, options);
	}

	/**
	 * Acknowledge one durable exit receipt by its exact identity. Provide
	 * `receiptId` or a filter that matches exactly one receipt; a filter matching
	 * multiple receipts is rejected so unrelated incarnations are not cleared.
	 */
	async acknowledgeExitReceipt(
		filter: {
			sessionId: string;
			receiptId?: string;
			endpointGeneration?: number;
			pid?: number;
			hostIncarnation?: string;
			processIncarnation?: string;
			endpointIncarnation?: string;
			stateRoot?: string;
		},
		options: SdkRequestOptions = {},
	): Promise<unknown> {
		return this.global("session.acknowledge_exit_receipt", filter, options);
	}

	async global(
		operation: string,
		input: Record<string, unknown> = {},
		options: SdkRequestOptions = {},
	): Promise<unknown> {
		return await this.#request({ type: "broker_request", operation, input }, options);
	}

	getSentRecord(id: string): SdkSentRecord | undefined {
		return this.#sentRecords.get(id);
	}
	#rememberSentRecord(record: SdkSentRecord): void {
		this.#sentRecords.set(record.id, record);
		while (this.#sentRecords.size > 256) {
			const oldest = this.#sentRecords.keys().next().value;
			if (oldest === undefined) return;
			this.#sentRecords.delete(oldest);
		}
	}
	async lookupLifecycle(record: SdkSentRecord, timeoutMs?: number): Promise<unknown> {
		if (!record.operation || !record.idempotencyKey || !record.fingerprint)
			throw new SdkClientError(
				"invalid_input",
				"A lifecycle sent record requires operation, idempotencyKey, and fingerprint.",
			);
		return await this.#request(
			{
				type: "broker_request",
				operation: "broker.lookup_lifecycle",
				input: { operation: record.operation, fingerprint: record.fingerprint },
			},
			{ timeoutMs, idempotencyKey: record.idempotencyKey },
			() => this.#sentRecords.delete(record.id),
		);
	}

	async #request(frame: Frame, options: SdkRequestOptions, onResponse?: () => void): Promise<unknown> {
		if (this.#closed) {
			const error = transportError("connection_closed", "SDK client closed");
			throw options.connectedOnly ? new SdkPreparedDispatchError(error) : error;
		}
		try {
			this.#throwIfDeadlineElapsed();
		} catch (error) {
			if (options.connectedOnly && error instanceof SdkClientError) throw new SdkPreparedDispatchError(error);
			throw error;
		}
		const requestDeadline =
			typeof options.deadline === "number" && Number.isFinite(options.deadline)
				? Math.min(options.deadline, this.#deadline ?? Number.POSITIVE_INFINITY)
				: this.#deadline;
		if (requestDeadline !== undefined && Date.now() >= requestDeadline) {
			const error = this.#deadlineError();
			throw options.connectedOnly ? new SdkPreparedDispatchError(error) : error;
		}
		let incarnation: Incarnation;
		if (options.connectedOnly) {
			try {
				incarnation = this.#requireConnectedIncarnation();
			} catch (error) {
				if (error instanceof SdkClientError) throw new SdkPreparedDispatchError(error);
				throw error;
			}
		} else incarnation = await this.#connect(requestDeadline);
		const timeoutMs = this.#remainingTimeout(options.timeoutMs ?? this.#timeoutMs, requestDeadline);
		if (timeoutMs <= 0) {
			const error = this.#deadlineError();
			throw options.connectedOnly ? new SdkPreparedDispatchError(error) : error;
		}
		const snapshot: unknown = JSON.parse(JSON.stringify(frame));
		if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
			throw new SdkClientError("invalid_input", "SDK request must serialize to a frame.");
		frame = snapshot as Frame;
		if (frame.type === "query_request" && Object.hasOwn(frame, "operation"))
			throw new SdkClientError("invalid_input", "Query requests cannot shadow their query with an operation.");
		// Only frames carrying a supported SDK proof preserve the exact correlation
		// identity covered by that proof. A proof field on an ordinary request
		// grants no identity.
		const secureLocalSigned =
			secureLocalFrameOperation(frame) !== undefined && Object.hasOwn(frame, SECURE_LOCAL_PROOF_FIELD);
		const executionApprovalSigned =
			frame.type === "control_request" &&
			frame.operation === "workflow.gate_answer" &&
			Object.hasOwn(frame, EXECUTION_APPROVAL_PROOF_FIELD);
		const signed = secureLocalSigned || executionApprovalSigned;
		const proofField = secureLocalSigned ? SECURE_LOCAL_PROOF_FIELD : EXECUTION_APPROVAL_PROOF_FIELD;
		if (signed && (typeof frame[proofField] !== "string" || typeof frame.id !== "string" || frame.id.length === 0))
			throw new SdkClientError(
				"invalid_input",
				"Signed SDK requests require an exact nonempty correlation identity.",
			);
		const requireSignedConnection = (): void => {
			if (signed && (!incarnation.connectionId || frame.connectionId !== incarnation.connectionId))
				throw new SdkPreparedDispatchError(
					transportError("connection_closed", "SDK transport identity changed after signing."),
				);
		};
		requireSignedConnection();
		const id = signed ? (frame.id as string) : randomUUID();
		if (this.#pending.has(id)) throw new SdkClientError("invalid_input", "SDK request identity is already pending.");
		const requestFrame = {
			...frame,
			id,
			...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
		};
		const serializedRequest = JSON.stringify(requestFrame);
		const serializedFrame: Frame = deepFreeze(JSON.parse(serializedRequest) as Frame);
		// Snapshot reconciliation identity from the exact serialized bytes BEFORE any
		// observer runs. Callers own `options`, so rereading `options.idempotencyKey`
		// or recomputing the fingerprint after a callback would let a mutating or
		// getter-swapping observer diverge the retained record from the wire request.
		const sentOperation = typeof serializedFrame.operation === "string" ? serializedFrame.operation : undefined;
		const sentIdempotencyKey =
			typeof serializedFrame.idempotencyKey === "string" ? serializedFrame.idempotencyKey : undefined;
		const isSpawn = sentOperation === "session.spawn";
		const sensitive =
			sentOperation === "subsession.enroll" || secureLocalFrameOperation(serializedFrame) !== undefined;
		if (sensitive && this.#sensitivePending.size >= 256)
			throw new SdkClientError("unavailable", "Too many pending secure-local SDK requests.");
		const sentFingerprint =
			isSpawn || sensitive
				? undefined
				: typeof serializedFrame.operation === "string"
					? lifecycleFingerprint(serializedFrame.operation, serializedFrame.input ?? {})
					: inputFingerprint(serializedFrame.input ?? {});
		const deferred = Promise.withResolvers<unknown>();
		const pending: Pending = {
			incarnation,
			connectedOnly: options.connectedOnly === true,
			sensitive,
			resolve: deferred.resolve,
			reject: deferred.reject,
			sent: false,
			onResponse,
			timer: setTimeout(
				() =>
					this.#settlePending(
						id,
						pending,
						transportError("timeout", `SDK request timed out after ${timeoutMs}ms`, {
							requestId: id,
							requestSent: pending.sent,
						} satisfies SdkRequestTimeoutDetails),
						true,
					),
				timeoutMs,
			),
		};
		this.#pending.set(id, pending);
		if (sensitive) this.#sensitivePending.add(id);
		if (!this.#isActive(incarnation) || incarnation.socket.readyState !== WebSocket.OPEN) {
			const error = transportError("unavailable", "SDK WebSocket is not connected");
			this.#settlePending(id, pending, options.connectedOnly ? new SdkPreparedDispatchError(error) : error);
			return await deferred.promise;
		}
		if (options.beforeDispatch) {
			try {
				const observerResult = options.beforeDispatch({
					frame: serializedFrame,
					connectionId: incarnation.connectionId,
					generation: incarnation.generation,
				});
				if (isThenable(observerResult)) {
					// An async observer cannot honor the synchronous pre-send
					// contract: its abort decision is unavailable before the
					// write. Sink the eventual rejection so it never escapes,
					// and abort the dispatch pre-send (retryable, nothing on
					// the wire).
					sinkThenable(observerResult);
					this.#settlePending(
						id,
						pending,
						new SdkClientError(
							"invalid_input",
							"beforeDispatch must be synchronous; an async observer cannot gate the dispatch boundary.",
						),
						false,
					);
					return await deferred.promise;
				}
			} catch (error) {
				// Pre-send abort: the wire never saw this request, so retirement
				// must not retain a sent record or classify it as uncertain. The
				// caller's own rejection comes back unchanged so it stays
				// retryable and distinguishable from transport failure.
				this.#settlePending(
					id,
					pending,
					error instanceof Error ? error : new SdkClientError("invalid_input", String(error), error),
					false,
				);
				return await deferred.promise;
			}
		}
		// `beforeDispatch` is arbitrary synchronous caller code: it may have closed
		// the client, retired this incarnation, settled this pending entry, or run
		// the deadline past its end. Nothing about the pre-call validation still
		// holds, so revalidate all of it before the wire write and bookkeeping.
		if (this.#closed || this.#pending.get(id) !== pending || !this.#isActive(incarnation)) {
			if (this.#pending.get(id) === pending)
				this.#settlePending(
					id,
					pending,
					options.connectedOnly
						? new SdkPreparedDispatchError(
								transportError("connection_closed", "SDK client closed during dispatch"),
							)
						: transportError("connection_closed", "SDK client closed during dispatch"),
				);
			return await deferred.promise;
		}
		if (requestDeadline !== undefined && Date.now() >= requestDeadline) {
			const error = this.#deadlineError();
			this.#settlePending(id, pending, options.connectedOnly ? new SdkPreparedDispatchError(error) : error);
			return await deferred.promise;
		}
		if (incarnation.socket.readyState !== WebSocket.OPEN) {
			const error = transportError("unavailable", "SDK WebSocket is not connected");
			this.#settlePending(id, pending, options.connectedOnly ? new SdkPreparedDispatchError(error) : error);
			return await deferred.promise;
		}
		try {
			requireSignedConnection();
		} catch (error) {
			this.#settlePending(id, pending, error instanceof Error ? error : new Error(String(error)));
			return await deferred.promise;
		}
		// Handoff bookkeeping is reentrancy-safe: `sent` flips BEFORE the wire
		// write so a send that synchronously triggers a close event or response
		// retires this request as already-sent (uncertain_after_send on close,
		// never pre-send), and the sent record is retained up-front for the same
		// reason. Only a synchronous send THROW rolls the pre-write state back:
		// nothing reached the transport, so the request stays retryable and
		// non-uncertain with no record retained.
		pending.sent = true;
		// A spawn claim replays only through its caller-provided idempotency key;
		// it deliberately has no lifecycle fingerprint. Retain the common sent
		// record anyway so an uncertain transport result tells the caller which
		// key can join that durable claim.
		if (!sensitive)
			this.#rememberSentRecord({
				id,
				...(sentOperation === undefined ? {} : { operation: sentOperation }),
				...(sentIdempotencyKey === undefined ? {} : { idempotencyKey: sentIdempotencyKey }),
				...(sentFingerprint === undefined ? {} : { fingerprint: sentFingerprint }),
			});
		try {
			incarnation.socket.send(serializedRequest);
		} catch (error) {
			if (this.#pending.get(id) === pending) {
				// Nothing was accepted by the transport (the write threw before
				// handoff), so this stays a retryable pre-send failure — unless a
				// reentrant event already settled the request during the throw,
				// in which case that settlement stands and must not be displaced.
				pending.sent = false;
				this.#sentRecords.delete(id);
				const sendError =
					error instanceof SdkClientError
						? new SdkClientError(error.code, error.message, error.details, error.reconnect, {
								transport: error.transport,
								admitted: false,
							})
						: transportError("unavailable", "SDK WebSocket send failed", error, undefined, { admitted: false });
				this.#settlePending(
					id,
					pending,
					options.connectedOnly ? new SdkPreparedDispatchError(sendError) : sendError,
				);
			}
			return await deferred.promise;
		}
		// Reconciliation identity was retained above the send so reentrant
		// close/response handling finds it; nothing further to record here.
		try {
			const observerResult = options.onDispatch?.({
				frame: serializedFrame,
				connectionId: incarnation.connectionId,
				generation: incarnation.generation,
			});
			if (isThenable(observerResult)) sinkThenable(observerResult);
		} catch {
			// The frame was already handed to the socket. An observer failure can
			// neither un-send it nor displace settlement, so the request stays
			// pending for its response, deadline, or transport-close retirement.
		}
		return await deferred.promise;
	}

	#deadlineError(reconnect?: SdkReconnectExhaustedDetails): SdkClientError {
		return transportError("timeout", "SDK client deadline elapsed.", undefined, reconnect);
	}

	#remainingTimeout(limit = this.#timeoutMs, deadline = this.#deadline): number {
		if (deadline === undefined) return limit;
		return Math.min(limit, Math.max(0, deadline - Date.now()));
	}

	#throwIfDeadlineElapsed(): void {
		if (this.#deadline !== undefined && Date.now() >= this.#deadline) throw this.#deadlineError();
	}

	async #connect(requestDeadline?: number): Promise<Incarnation> {
		this.#throwIfDeadlineElapsed();
		if (requestDeadline !== undefined && Date.now() >= requestDeadline) throw this.#deadlineError();
		const current = this.#currentSocketRecord;
		if (current && this.#isActive(current) && current.socket.readyState === WebSocket.OPEN) return current;
		if (current)
			this.#retire(current, transportError("connection_closed", "SDK WebSocket connection closed"), true, true);

		let cycle = this.#opening;
		if (!cycle) {
			cycle = { generation: ++this.#cycleGeneration, phase: "opening", candidate: null };
			this.#opening = cycle;
			cycle.promise = this.#openWithRetry(cycle);
		}
		if (requestDeadline === undefined) return await cycle.promise!;
		const remaining = requestDeadline - Date.now();
		if (remaining <= 0) throw this.#deadlineError();
		const expired = Promise.withResolvers<never>();
		const timer = setTimeout(() => expired.reject(this.#deadlineError()), remaining);
		try {
			return await Promise.race([cycle.promise!, expired.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#requireConnectedIncarnation(): Incarnation {
		const current = this.#currentSocketRecord;
		if (!current || !this.#isActive(current) || current.socket.readyState !== WebSocket.OPEN)
			throw transportError("connection_closed", "SDK WebSocket disconnected before prepared dispatch.");
		return current;
	}

	async #openWithRetry(cycle: Cycle): Promise<Incarnation> {
		const startedAt = Date.now();
		let attemptsConsumed = 0;
		let lastError: unknown;
		const diagnostics = (reason: SdkReconnectTerminationReason): SdkReconnectExhaustedDetails => ({
			attemptsConsumed,
			attemptBudget: this.#reconnectAttempts,
			elapsedMs: Date.now() - startedAt,
			reason,
		});
		const cancelled = (): SdkClientError =>
			transportError("connection_closed", "SDK client closed", lastError, diagnostics("cancelled"));
		/**
		 * A deadline and retry budget measure different failure axes. One-shot clients
		 * need the deadline to fast-fail their operation, while long-lived ACP sessions
		 * express their recovery window as retry slots. Honor both, but retain the
		 * terminating axis so a deadline-truncated session budget is not misdiagnosed
		 * as a host that consumed every retry.
		 */
		for (let attempt = 0; attempt <= this.#reconnectAttempts; attempt++) {
			if (this.#deadline !== undefined && Date.now() >= this.#deadline) {
				const error = this.#deadlineError(diagnostics("deadline"));
				this.#completeCycle(cycle, error);
				throw error;
			}
			if (!this.#isOpening(cycle)) throw cancelled();
			if (attempt > 0) attemptsConsumed++;
			try {
				const incarnation = await this.#open(cycle);
				if (!this.#isActive(incarnation) && (!this.#isOpening(cycle) || cycle.candidate !== incarnation))
					throw transportError("connection_closed", "SDK WebSocket is not connected");
				await this.#waitForHello(incarnation);
				if (this.#isActive(incarnation)) return incarnation;
				throw transportError("connection_closed", "SDK WebSocket is not connected");
			} catch (error) {
				lastError = error;
				if (!this.#isOpening(cycle)) throw cancelled();
				const candidate = cycle.candidate;
				if (candidate && candidate.phase !== "active")
					this.#retire(
						candidate,
						error instanceof SdkClientError
							? error
							: transportError("unavailable", "SDK WebSocket connection failed", error),
						true,
					);
				if (attempt < this.#reconnectAttempts) {
					const backoffMs = this.#remainingTimeout(
						Math.min(this.#reconnectBackoffMs * 2 ** attempt, this.#reconnectMaxBackoffMs),
					);
					if (backoffMs <= 0) break;
					cycle.phase = "backoff";
					// A close during the sleep rejects this promise. Left uncaught it escapes as
					// the bare teardown error, so the one cancellation that is hardest to observe
					// would be the only one carrying no attribution.
					const deferred = Promise.withResolvers<void>();
					cycle.rejectBackoff = deferred.reject;
					cycle.backoffTimer = setTimeout(() => deferred.resolve(), backoffMs);
					try {
						await deferred.promise;
					} catch (backoffRejection) {
						lastError = backoffRejection;
						throw cancelled();
					} finally {
						cycle.rejectBackoff = undefined;
						cycle.backoffTimer = undefined;
					}
					if (!this.#isOpening(cycle)) throw cancelled();
					cycle.phase = "opening";
				}
			}
		}
		if (!this.#isOpening(cycle)) throw cancelled();
		if (this.#deadline !== undefined && Date.now() >= this.#deadline) {
			const error = this.#deadlineError(diagnostics("deadline"));
			this.#completeCycle(cycle, error);
			throw error;
		}
		cycle.phase = "complete";
		if (this.#opening === cycle) this.#opening = null;
		const typedFailure =
			lastError instanceof SdkClientError &&
			lastError.transport &&
			TYPED_CONNECTION_FAILURE_CODES.has(lastError.code)
				? new SdkClientError(
						lastError.code,
						lastError.message,
						lastError.details,
						diagnostics("attempts_exhausted"),
						{ transport: true },
					)
				: undefined;
		const error =
			typedFailure ??
			transportError(
				"reconnect_exhausted",
				"SDK WebSocket reconnect attempts exhausted",
				lastError,
				diagnostics("attempts_exhausted"),
			);
		this.#notifyReconnectFailedHandlers(error);
		throw error;
	}

	#completeCycle(cycle: Cycle, error: SdkClientError): void {
		if (cycle.backoffTimer) clearTimeout(cycle.backoffTimer);
		cycle.rejectBackoff?.(error);
		cycle.rejectBackoff = undefined;
		cycle.backoffTimer = undefined;
		const candidate = cycle.candidate;
		if (candidate) this.#retire(candidate, error, true);
		cycle.candidate = null;
		cycle.phase = "complete";
		if (this.#opening === cycle) this.#opening = null;
	}

	#open(cycle: Cycle): Promise<Incarnation> {
		const timeoutMs = this.#remainingTimeout();
		if (timeoutMs <= 0) return Promise.reject(this.#deadlineError());
		const deferred = Promise.withResolvers<Incarnation>();
		try {
			const url = new URL(this.#url);
			url.searchParams.set("token", this.#token);
			if (this.#acpParentEnrollment && this.#acpBootstrapToken) {
				url.searchParams.set("acpParentEnrollment", "1");
				url.searchParams.set("acpBootstrap", this.#acpBootstrapToken);
			}
			const socket = new WebSocket(url);
			const incarnation: Incarnation = {
				generation: ++this.#incarnationGeneration,
				cycle,
				socket,
				phase: "opening",
				tornDown: false,
				listeners: [],
				resolveOpen: () => deferred.resolve(incarnation),
				rejectOpen: deferred.reject,
			};
			cycle.candidate = incarnation;
			const add = (type: "open" | "error" | "close" | "message", listener: EventListener, once = false) => {
				incarnation.listeners.push([type, listener]);
				socket.addEventListener(type, listener, once ? { once: true } : undefined);
			};
			add(
				"open",
				(() => {
					if (!this.#isCandidate(cycle, incarnation) || incarnation.phase !== "opening") return;
					if (incarnation.openTimer) clearTimeout(incarnation.openTimer);
					incarnation.phase = "hello";
					incarnation.resolveOpen?.();
					incarnation.resolveOpen = undefined;
					incarnation.rejectOpen = undefined;
					this.#beginHello(incarnation);
					if (this.#capabilities !== undefined) {
						try {
							socket.send(
								JSON.stringify({
									type: "hello",
									protocolVersion: 3,
									capabilities: [...this.#capabilities],
								}),
							);
						} catch (error) {
							this.#onSocketFailure(incarnation, error as Event);
							return;
						}
					}
					const earlyHello = incarnation.earlyHello;
					if (earlyHello) {
						incarnation.earlyHello = undefined;
						this.#acceptHello(incarnation, earlyHello);
						if (this.#isActive(incarnation)) this.#notifyFrameHandlers(earlyHello);
					}
				}) as EventListener,
				true,
			);
			add("error", ((event: Event) => this.#onSocketFailure(incarnation, event)) as EventListener);
			add("close", (() => this.#onSocketFailure(incarnation)) as EventListener);
			add("message", ((event: MessageEvent) => this.#onMessage(event.data, incarnation)) as EventListener);
			incarnation.openTimer = setTimeout(() => this.#onOpenTimeout(incarnation, timeoutMs), timeoutMs);
			incarnation.openTimer.unref?.();
		} catch (error) {
			const typed = classifySocketFailure(error);
			deferred.reject(typed ? transportError(typed, error instanceof Error ? error.message : String(error)) : error);
		}
		return deferred.promise;
	}

	#beginHello(incarnation: Incarnation): void {
		const timeoutMs = this.#remainingTimeout();
		if (timeoutMs <= 0) {
			this.#retire(incarnation, this.#deadlineError(), true);
			return;
		}
		incarnation.helloTimer = setTimeout(() => {
			if (!this.#isCandidate(incarnation.cycle, incarnation) || incarnation.phase !== "hello") return;
			const error =
				this.#deadline !== undefined && Date.now() >= this.#deadline
					? this.#deadlineError()
					: new SdkClientError("protocol_error", "SDK server did not send a hello frame.");
			incarnation.rejectHello?.(error);
			this.#retire(incarnation, error, true);
		}, timeoutMs);
		incarnation.helloTimer.unref?.();
	}

	#waitForHello(incarnation: Incarnation): Promise<void> {
		if (incarnation.failure) return Promise.reject(incarnation.failure);
		if (this.#isActive(incarnation)) return Promise.resolve();
		if (!this.#isCandidate(incarnation.cycle, incarnation) || incarnation.phase !== "hello")
			return Promise.reject(transportError("connection_closed", "SDK WebSocket is not connected"));
		const deferred = Promise.withResolvers<void>();
		incarnation.resolveHello = deferred.resolve;
		incarnation.rejectHello = deferred.reject;
		return deferred.promise;
	}

	#onOpenTimeout(incarnation: Incarnation, timeoutMs: number): void {
		if (!this.#isCandidate(incarnation.cycle, incarnation) || incarnation.phase !== "opening") return;
		const error =
			this.#deadline !== undefined && Date.now() >= this.#deadline
				? this.#deadlineError()
				: transportError("timeout", `SDK WebSocket connection timed out after ${timeoutMs}ms`);
		incarnation.rejectOpen?.(error);
		this.#retire(incarnation, error, true);
	}

	#onSocketFailure(incarnation: Incarnation, event?: Event): void {
		if (!this.#isCandidate(incarnation.cycle, incarnation) && !this.#isActive(incarnation)) return;
		const detail = event as (Event & { error?: unknown; message?: unknown }) | undefined;
		let failureMessage = "SDK WebSocket connection closed";
		if (detail?.error instanceof Error) failureMessage = detail.error.message;
		else if (typeof detail?.message === "string") failureMessage = detail.message;
		const classified =
			detail?.error instanceof SdkClientError && detail.error.transport
				? undefined
				: classifySocketFailure(detail?.error ?? event);
		const error =
			detail?.error instanceof SdkClientError && detail.error.transport
				? detail.error
				: classified
					? transportError(classified, failureMessage)
					: transportError("connection_closed", failureMessage);
		if (incarnation.phase === "opening") incarnation.rejectOpen?.(error);
		if (incarnation.phase === "hello") incarnation.rejectHello?.(error);
		this.#retire(
			incarnation,
			error instanceof SdkClientError
				? error
				: transportError("unavailable", "SDK WebSocket connection failed", error),
			true,
			true,
		);
	}

	#onMessage(value: unknown, incarnation: Incarnation): void {
		if (!this.#isCandidate(incarnation.cycle, incarnation) && !this.#isActive(incarnation)) return;
		let frame: Frame;
		try {
			frame = parseFrame(value);
			if (frame.type === "control_command_result" && typeof frame.message === "string")
				frame = parseFrame(frame.message);
		} catch (error) {
			this.#rejectPendingFor(
				incarnation,
				error instanceof SdkClientError
					? error
					: new SdkClientError("protocol_error", "SDK server sent malformed frame.", error),
				false,
				true,
			);
			return;
		}
		if (frame.type === "hello" || frame.type === "server_hello" || frame.type === "broker_hello") {
			if (incarnation.phase === "opening" && this.#isCandidate(incarnation.cycle, incarnation)) {
				// Buffer until the open handler advances phase; do not drop.
				incarnation.earlyHello = frame;
				return;
			}
			if (incarnation.phase === "hello" && this.#isCandidate(incarnation.cycle, incarnation)) {
				this.#acceptHello(incarnation, frame, true);
				if (this.#isActive(incarnation)) this.#notifyFrameHandlers(frame);
				return;
			}
			if (!this.#isActive(incarnation)) return;
			if (
				typeof frame.connectionId !== "string" ||
				frame.connectionId.length === 0 ||
				frame.connectionId === this.connectionId
			)
				return;
			incarnation.connectionId = frame.connectionId;
			this.connectionId = frame.connectionId;
			if (!this.#sendProviderHumanReplyAttestation(incarnation, frame.connectionId)) return;
			this.#notifyReconnectHandlers();
		}
		if (!this.#isActive(incarnation)) return;
		const id =
			typeof frame.id === "string" ? frame.id : typeof frame.requestId === "string" ? frame.requestId : undefined;
		let sensitive = false;
		let correlated = false;
		let deferredResponseSettlement: (() => void) | undefined;
		if (id) {
			const pending = this.#pending.get(id);
			if (pending?.incarnation === incarnation) {
				sensitive = pending.sensitive;
				correlated = true;
				this.#settlePending(
					id,
					pending,
					frame.ok === false || frame.status === "error" ? errorFrom(frame) : frame,
					false,
					true,
					run => {
						deferredResponseSettlement = run;
					},
				);
			}
		}
		if (correlated) {
			const observe = sensitive ? undefined : () => this.#notifyFrameHandlers(frame);
			this.#enqueueDeferredFrameEvent({
				correlated: true,
				settle: deferredResponseSettlement,
				observe,
			});
			return;
		}
		if (sensitive || frame.type === "control_response" || frame.type === "query_response") return;
		this.#enqueueDeferredFrameEvent({ correlated: false, observe: () => this.#notifyFrameHandlers(frame) });
	}

	/**
	 * Bun's WebSocket receiver only resets its frame buffer after message listeners
	 * and their microtasks unwind. Settling request promises inside a listener lets
	 * continuations run re-entrantly against the half-reset receiver, corrupting
	 * framing for the next frame (protocol close 1002). Yield to a macrotask first.
	 */
	#deferMessageSettlement(settle: () => void): void {
		this.#deferredSettlements.push(settle);
		if (this.#settlementFlushScheduled) return;
		this.#settlementFlushScheduled = true;
		void Bun.sleep(0).then(() => {
			this.#settlementFlushScheduled = false;
			for (const run of this.#deferredSettlements.splice(0)) run();
			this.#scheduleDeferredFrameEvents();
		});
	}

	#enqueueDeferredFrameEvent(event: { correlated: boolean; settle?: () => void; observe?: () => void }): void {
		const deferred =
			this.#settlementFlushScheduled ||
			this.#deferredSettlements.length > 0 ||
			this.#frameObserverFlushScheduled ||
			this.#deferredFrameEvents.length > 0;
		if (deferred || event.correlated) {
			this.#deferredFrameEvents.push(event);
			this.#scheduleDeferredFrameEvents();
			return;
		}
		event.observe?.();
	}

	#scheduleDeferredFrameEvents(): void {
		if (this.#frameObserverFlushScheduled || this.#deferredFrameEvents.length === 0) return;
		this.#frameObserverFlushScheduled = true;
		void Bun.sleep(0).then(() => {
			this.#frameObserverFlushScheduled = false;
			if (this.#settlementFlushScheduled) return;
			// Process one FIFO slice: ordinary frames flush together, while each correlated
			// response settles and notifies in its own macrotask so its promise continuations
			// run after the response observer but before later frame observers.
			while (this.#deferredFrameEvents.length > 0) {
				const event = this.#deferredFrameEvents.shift()!;
				event.settle?.();
				event.observe?.();
				if (event.correlated) {
					this.#scheduleDeferredFrameEvents();
					return;
				}
			}
		});
	}

	#notifyFrameHandlers(frame: Frame): void {
		for (const handler of [...this.#frameHandlers]) {
			try {
				handler(frame);
			} catch {
				// Observers cannot change transport settlement or prevent later observers.
			}
		}
	}

	#notifyReconnectHandlers(): void {
		for (const handler of [...this.#reconnectHandlers]) {
			try {
				handler();
			} catch {
				// Reconnect observers cannot change transport state or prevent later observers.
			}
		}
	}

	#notifyReconnectFailedHandlers(error: SdkClientError): void {
		for (const handler of [...this.#reconnectFailedHandlers]) {
			try {
				handler(error);
			} catch {
				// Failure observers cannot replace the typed transport error or prevent later observers.
			}
		}
	}

	#sendProviderHumanReplyAttestation(incarnation: Incarnation, connectionId: string | undefined): boolean {
		if (!connectionId || !this.#providerHumanReplyCredential) return true;
		try {
			incarnation.socket.send(
				JSON.stringify({
					type: PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE,
					connectionId,
					proof: providerHumanReplyProof(this.#providerHumanReplyCredential, this.#token, connectionId),
				}),
			);
			return true;
		} catch (error) {
			this.#onSocketFailure(incarnation, error as Event);
			return false;
		}
	}

	#acceptHello(incarnation: Incarnation, frame: Frame, deferSettlement = false): void {
		if (!this.#isCandidate(incarnation.cycle, incarnation) || incarnation.phase !== "hello") return;
		if (incarnation.helloTimer) clearTimeout(incarnation.helloTimer);
		const connectionId =
			typeof frame.connectionId === "string" && frame.connectionId.length > 0 ? frame.connectionId : undefined;
		const reconnecting = this.connectionId !== undefined && this.connectionId !== connectionId;
		incarnation.connectionId = connectionId;
		const capabilities = new Set(
			Array.isArray(frame.capabilities)
				? frame.capabilities.filter((value): value is string => typeof value === "string")
				: [],
		);
		incarnation.capabilities = capabilities;
		incarnation.idleReleaseV1 = capabilities.has("session.release_idle.v1");
		this.#acpParentCapability =
			this.#acpParentEnrollment &&
			typeof frame.acpParentCapability === "string" &&
			frame.acpParentCapability.length > 0
				? frame.acpParentCapability
				: undefined;
		this.connectionId = connectionId;
		incarnation.phase = "active";
		this.#currentSocketRecord = incarnation;
		incarnation.cycle.phase = "complete";
		if (this.#opening === incarnation.cycle) this.#opening = null;
		if (!this.#sendProviderHumanReplyAttestation(incarnation, connectionId)) return;
		const resolveHello = incarnation.resolveHello;
		incarnation.resolveHello = undefined;
		incarnation.rejectHello = undefined;
		if (deferSettlement && resolveHello) this.#deferMessageSettlement(resolveHello);
		else resolveHello?.();
		// Reconnect observers must arm their replay barriers before the next live
		// frame arrives; only promise settlement needs to yield past the receiver.
		if (reconnecting) this.#notifyReconnectHandlers();
	}

	#settlePending(
		id: string,
		pending: Pending,
		result: unknown,
		transportFailure = false,
		responseReceived = false,
		deferSettlement: boolean | ((run: () => void) => void) = false,
	): void {
		if (this.#pending.get(id) !== pending) return;
		this.#pending.delete(id);
		this.#sensitivePending.delete(id);
		clearTimeout(pending.timer);
		if (responseReceived) pending.onResponse?.();
		const settle = (run: () => void): void => {
			if (typeof deferSettlement === "function") deferSettlement(run);
			else if (deferSettlement) this.#deferMessageSettlement(run);
			else run();
		};
		if (result instanceof Error) {
			const errorResult =
				!pending.sent &&
				pending.connectedOnly &&
				result instanceof SdkClientError &&
				!(result instanceof SdkPreparedDispatchError)
					? new SdkPreparedDispatchError(result)
					: result;
			if (transportFailure && pending.sent && errorResult instanceof SdkClientError) {
				const error = new SdkClientError(
					"uncertain_after_send",
					"SDK request outcome is uncertain after the frame was sent.",
					this.#sentRecords.get(id),
				);
				settle(() => pending.reject(error));
			} else {
				this.#sentRecords.delete(id);
				settle(() => pending.reject(errorResult));
			}
			return;
		}
		this.#sentRecords.delete(id);
		settle(() => pending.resolve(result));
	}
	#rejectPendingFor(
		incarnation: Incarnation,
		error: SdkClientError,
		transportFailure = false,
		deferSettlement = false,
	): void {
		for (const [id, pending] of this.#pending)
			if (pending.incarnation === incarnation)
				this.#settlePending(id, pending, error, transportFailure, false, deferSettlement);
	}
	#retire(incarnation: Incarnation, error: SdkClientError, closeSocket: boolean, transportFailure = false): void {
		if (incarnation.tornDown) return;
		const phase = incarnation.phase;
		incarnation.phase = "retired";
		incarnation.failure = error;
		if (phase === "opening") incarnation.rejectOpen?.(error);
		if (phase === "hello") incarnation.rejectHello?.(error);
		incarnation.resolveOpen = undefined;
		incarnation.rejectOpen = undefined;
		incarnation.resolveHello = undefined;
		incarnation.rejectHello = undefined;
		this.#rejectPendingFor(incarnation, error, transportFailure);
		if (this.#currentSocketRecord === incarnation) this.#currentSocketRecord = null;
		if (incarnation.cycle.candidate === incarnation) incarnation.cycle.candidate = null;
		this.#teardown(incarnation, closeSocket);
		if (phase === "active") {
			for (const handler of [...this.#disconnectHandlers]) {
				try {
					handler();
				} catch {
					/* A listener must not block transport retirement. */
				}
			}
		}
	}
	#teardown(incarnation: Incarnation, closeSocket: boolean): void {
		if (incarnation.tornDown) return;
		incarnation.tornDown = true;
		if (incarnation.openTimer) clearTimeout(incarnation.openTimer);
		if (incarnation.helloTimer) clearTimeout(incarnation.helloTimer);
		for (const [type, listener] of incarnation.listeners) incarnation.socket.removeEventListener(type, listener);
		incarnation.listeners = [];
		if (closeSocket)
			try {
				incarnation.socket.close();
			} catch {}
	}
	async #closeTransport(incarnation: Incarnation): Promise<void> {
		const socket = incarnation.socket;
		if (socket.readyState === WebSocket.CLOSED) return;
		// Close teardown must always issue socket.close() and be bounded by a
		// dedicated close grace, never by the (possibly elapsed) request deadline —
		// gating on an expired deadline would throw before close and leak the socket.
		const timeoutMs = this.#closeGraceMs;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const onClose = (): void => resolve();
		socket.addEventListener("close", onClose, { once: true });
		const timer = setTimeout(
			() => reject(transportError("timeout", `SDK WebSocket close timed out after ${timeoutMs}ms`)),
			timeoutMs,
		);
		timer.unref?.();
		try {
			socket.close();
			if (Number(socket.readyState) === WebSocket.CLOSED) resolve();
			await promise;
		} catch (error) {
			if (error instanceof SdkClientError && error.transport) throw error;
			if (Number(socket.readyState) !== WebSocket.CLOSED)
				throw transportError("connection_closed", "SDK WebSocket close failed", error);
		} finally {
			clearTimeout(timer);
			socket.removeEventListener("close", onClose);
		}
	}
	#isCandidate(cycle: Cycle, incarnation: Incarnation): boolean {
		return (
			!this.#closed &&
			this.#opening === cycle &&
			cycle.candidate === incarnation &&
			cycle.generation > 0 &&
			incarnation.generation > 0 &&
			incarnation.cycle === cycle &&
			(cycle.phase === "opening" || cycle.phase === "backoff")
		);
	}
	#isOpening(cycle: Cycle): boolean {
		return !this.#closed && this.#opening === cycle && (cycle.phase === "opening" || cycle.phase === "backoff");
	}
	#isActive(incarnation: Incarnation | null): boolean {
		return (
			!!incarnation &&
			incarnation.generation > 0 &&
			!this.#closed &&
			this.#currentSocketRecord === incarnation &&
			incarnation.phase === "active"
		);
	}
}
