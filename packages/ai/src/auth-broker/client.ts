/**
 * HTTP client for the gjc auth-broker server.
 *
 * Used by {@link RemoteAuthCredentialStore} (snapshot pulls) and by
 * `gjc auth-broker status` (liveness checks). All endpoints except
 * `/v1/healthz` require a bearer token.
 */
import { readSseEvents } from "@gajae-code/utils";
import type { ZodType, infer as zInfer } from "zod/v4";
import type { AuthCredential } from "../auth-storage";
import type { Provider } from "../types";
import { isBrokerRestrictedLocalInferenceCredential } from "./local-inference-credentials";
import type {
	CredentialBindOriginResponse,
	CredentialDisableRequest,
	CredentialDisableResponse,
	CredentialIfAbsentUploadResponse,
	CredentialMetadataResponse,
	CredentialOriginGuardCheckResponse,
	CredentialOriginGuardReleaseRequest,
	CredentialOriginGuardReleaseResponse,
	CredentialReadbackRequest,
	CredentialReadbackResponse,
	CredentialRefreshRequest,
	CredentialRefreshResponse,
	CredentialReplaceResponse,
	CredentialUploadRequest,
	CredentialUploadResponse,
	HealthzResponse,
	SnapshotResponse,
	SnapshotStreamEvent,
	UsageResponse,
} from "./types";
import {
	AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER,
	AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
	AUTH_BROKER_MUTATION_EPOCH_HEADER,
	AUTH_BROKER_MUTATION_EPOCH_VERSION,
	AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER,
	AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION,
	AUTH_BROKER_REPLACE_RECEIPT_HEADER,
	AUTH_BROKER_REPLACE_RECEIPT_VERSION,
	AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER,
	AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
	AUTH_BROKER_USAGE_DENIALS_HEADER,
	AUTH_BROKER_USAGE_DENIALS_VERSION,
} from "./types";
import {
	credentialBindOriginResponseSchema,
	credentialDisableResponseSchema,
	credentialIfAbsentUploadResponseSchema,
	credentialMetadataResponseSchema,
	credentialOriginGuardCheckResponseSchema,
	credentialOriginGuardReleaseResponseSchema,
	credentialReadbackResponseSchema,
	credentialRefreshResponseSchema,
	credentialReplaceResponseSchema,
	credentialUploadResponseSchema,
	healthzResponseSchema,
	snapshotResponseSchema,
	snapshotStreamEventSchema,
	usageResponseSchema,
} from "./wire-schemas";

export const AUTH_BROKER_EPOCH_HEADER = "X-GJC-Auth-Broker-Epoch";

export interface AuthBrokerClientOptions {
	/** Base URL (e.g. `https://broker.tailnet:8765`). Trailing slashes are trimmed. */
	url: string;
	/** Bearer token used for everything except `healthz`. */
	token: string;
	/** Per-request timeout in milliseconds. Default 10s. */
	timeoutMs?: number;
	/** Retry connection errors this many times. Default 1. */
	maxRetries?: number;
	/** Override fetch (used in tests). Default global `fetch`. */
	fetchImpl?: typeof fetch;
}

export class AuthBrokerError extends Error {
	readonly status: number | undefined;
	readonly body: string | undefined;
	readonly code: string | undefined;
	readonly rejectedBeforeMutation: boolean;
	constructor(
		message: string,
		opts: { status?: number; body?: string; code?: string; cause?: unknown; rejectedBeforeMutation?: boolean } = {},
	) {
		super(message, { cause: opts.cause });
		this.name = "AuthBrokerError";
		this.status = opts.status;
		this.body = opts.body;
		this.code = opts.code;
		this.rejectedBeforeMutation = opts.rejectedBeforeMutation ?? false;
	}
}

/**
 * Thrown when a broker responds 404 to `GET /v1/snapshot/stream` — old
 * brokers that predate the SSE endpoint. Callers (`RemoteAuthCredentialStore`)
 * detect this sentinel to fall back to long-polling permanently.
 */
export class AuthBrokerStreamUnsupportedError extends AuthBrokerError {
	constructor(message = "Auth broker does not support /v1/snapshot/stream") {
		super(message, { status: 404 });
		this.name = "AuthBrokerStreamUnsupportedError";
	}
}

/** Thrown when a broker responds 404 to `GET /v1/credentials/metadata`. */
export class AuthBrokerCredentialMetadataUnsupportedError extends AuthBrokerError {
	constructor(message = "Auth broker does not support /v1/credentials/metadata") {
		super(message, { status: 404 });
		this.name = "AuthBrokerCredentialMetadataUnsupportedError";
	}
}

/** Thrown when a broker responds 404 to the credential origin-binding routes. */
export class AuthBrokerOriginBindingUnsupportedError extends AuthBrokerError {
	constructor(
		message = "Upgrade the auth broker to support binding legacy credentials before an endpoint move.",
		opts: { cause?: unknown } = {},
	) {
		super(message, { status: 404, cause: opts.cause });
		this.name = "AuthBrokerOriginBindingUnsupportedError";
	}
}

export interface FetchSnapshotOptions {
	ifGenerationGt?: number;
	ifEpoch?: string;
	waitMs?: number;
	signal?: AbortSignal;
}

export type FetchSnapshotResult =
	| { status: 200; snapshot: SnapshotResponse; generation: number }
	| { status: 304; generation: number; epoch?: string };

function parseBrokerErrorDetail(text: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string") {
			return parsed.error;
		}
	} catch {
		// Non-JSON error bodies keep only the status line.
	}
	return undefined;
}

function parseBrokerErrorCode(text: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && "code" in parsed && typeof parsed.code === "string") {
			return parsed.code;
		}
	} catch {
		// Non-JSON error bodies carry no machine-readable code.
	}
	return undefined;
}

function parseSnapshotTag(header: string | null): { epoch?: string; generation: number } | undefined {
	if (!header) return undefined;
	let value = header.trim();
	if (value.startsWith("W/")) value = value.slice(2).trim();
	if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
		value = value.slice(1, -1);
	}
	const separator = value.lastIndexOf(":");
	const epoch = separator > 0 ? value.slice(0, separator) : undefined;
	const generation = Number(separator > 0 ? value.slice(separator + 1) : value);
	if (!Number.isInteger(generation) || generation < 0) return undefined;
	return { epoch, generation };
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 1;

export class AuthBrokerClient {
	readonly #baseUrl: string;
	readonly #token: string;
	readonly #timeoutMs: number;
	readonly #maxRetries: number;
	readonly #fetch: typeof fetch;

	constructor(opts: AuthBrokerClientOptions) {
		this.#baseUrl = opts.url.replace(/\/+$/, "");
		this.#token = opts.token;
		this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
		this.#fetch = opts.fetchImpl ?? fetch;
	}

	/** Normalized broker origin used for non-secret local presentation partitioning. */
	get baseUrl(): string {
		return this.#baseUrl;
	}

	healthz(signal?: AbortSignal): Promise<HealthzResponse> {
		return this.#request("GET", "/v1/healthz", { schema: healthzResponseSchema, auth: false, signal });
	}

	async fetchSnapshot(opts: FetchSnapshotOptions = {}): Promise<FetchSnapshotResult> {
		return this.#fetchSnapshotResult(opts);
	}

	/** Fetches the generation-aware, secret-free credential inventory projection. */
	async fetchCredentialMetadata(signal?: AbortSignal): Promise<CredentialMetadataResponse> {
		try {
			return (await this.#request("GET", "/v1/credentials/metadata", {
				schema: credentialMetadataResponseSchema,
				headers: { [AUTH_BROKER_EPOCH_HEADER]: "1" },
				signal,
			})) as CredentialMetadataResponse;
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) {
				throw new AuthBrokerCredentialMetadataUnsupportedError();
			}
			throw error;
		}
	}
	async #fetchSnapshotResult(opts: FetchSnapshotOptions): Promise<FetchSnapshotResult> {
		const query = new URLSearchParams();
		if (opts.waitMs !== undefined) query.set("wait", String(opts.waitMs));
		const path = `/v1/snapshot${query.size > 0 ? `?${query.toString()}` : ""}`;
		const headers: Record<string, string> = {
			[AUTH_BROKER_EPOCH_HEADER]: "1",
			[AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER]: AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
		};
		if (opts.ifGenerationGt !== undefined) {
			const validator = opts.ifEpoch ? `${opts.ifEpoch}:${opts.ifGenerationGt}` : String(opts.ifGenerationGt);
			headers["If-None-Match"] = `"${validator}"`;
		}
		const timeoutMs =
			opts.waitMs !== undefined && opts.waitMs > 0 ? Math.max(this.#timeoutMs, opts.waitMs + 1000) : undefined;
		const response = await this.#fetchRaw("GET", path, {
			auth: true,
			headers,
			signal: opts.signal,
			timeoutMs,
		});
		const etag = parseSnapshotTag(response.headers.get("etag"));
		if (response.status === 304) {
			return {
				status: 304,
				generation: etag?.generation ?? opts.ifGenerationGt ?? 0,
				...(etag?.epoch ? { epoch: etag.epoch } : {}),
			};
		}
		const text = await response.text();
		const raw = this.#parseJson(text, response.status);
		const validated = snapshotResponseSchema.safeParse(raw);
		if (!validated.success) {
			throw new AuthBrokerError("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.error.message,
			});
		}
		const snapshot = validated.data as SnapshotResponse;
		if (
			response.headers.get(AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER) !==
				AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION &&
			snapshot.credentials.some(entry =>
				isBrokerRestrictedLocalInferenceCredential(entry.provider, entry.credential),
			)
		) {
			throw new AuthBrokerError(
				"Auth broker lacks local-inference credential isolation capability v1. Upgrade and restart the remote gjc auth-broker before consuming snapshots containing local-inference credentials.",
			);
		}
		return { status: 200, snapshot, generation: etag?.generation ?? snapshot.generation };
	}

	/**
	 * Subscribe to the broker's SSE snapshot stream. The first frame is always
	 * a full `snapshot`; subsequent frames are `entry` upserts / refreshes or
	 * `removed` deletes. Caller controls lifecycle via `opts.signal`.
	 *
	 * Throws {@link AuthBrokerStreamUnsupportedError} when the broker responds
	 * 404 — older brokers predate this endpoint and the caller should fall back
	 * to long-polling for the remainder of its lifetime.
	 */
	async *openSnapshotStream(opts: { signal?: AbortSignal } = {}): AsyncGenerator<SnapshotStreamEvent> {
		const url = `${this.#baseUrl}/v1/snapshot/stream`;
		const headers: Record<string, string> = {
			Accept: "text/event-stream",
			Authorization: `Bearer ${this.#token}`,
			[AUTH_BROKER_EPOCH_HEADER]: "1",
			[AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER]: AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
		};
		if (opts.signal?.aborted) {
			throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
		}
		// No timeout: this connection is intentionally long-lived. Caller's signal
		// is the only cancel path.
		const response = await this.#fetch(url, { method: "GET", headers, signal: opts.signal });
		if (response.status === 404) {
			// Drain the body so the socket can be reused; tiny payload.
			await response.text().catch(() => {});
			throw new AuthBrokerStreamUnsupportedError();
		}
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			throw new AuthBrokerError(`Auth broker stream failed: ${response.status} ${response.statusText}`, {
				status: response.status,
				body: text,
			});
		}
		if (!response.body) {
			throw new AuthBrokerError("Auth broker stream response had no body", { status: response.status });
		}
		const contentType = response.headers.get("content-type")?.toLowerCase();
		if (contentType?.split(";", 1)[0].trim() !== "text/event-stream") {
			await response.body.cancel().catch(() => {});
			throw new AuthBrokerError("Auth broker stream returned non-SSE response", {
				status: response.status,
				body: contentType ?? "",
			});
		}

		const supportsLocalInferenceIsolation =
			response.headers.get(AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER) ===
			AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION;
		let sawFirstEvent = false;
		for await (const sse of readSseEvents(response.body, opts.signal)) {
			if (sse.event === null && sse.data === "") continue; // keepalive comment frames
			let parsed: unknown;
			try {
				parsed = JSON.parse(sse.data);
			} catch (err) {
				throw new AuthBrokerError("Auth broker stream returned malformed JSON", {
					body: sse.data,
					cause: err,
				});
			}
			const validated = snapshotStreamEventSchema.safeParse(parsed);
			if (!validated.success) {
				throw new AuthBrokerError("Auth broker stream event failed schema validation", {
					body: validated.error.message,
				});
			}
			const event = validated.data;
			if (!sawFirstEvent) {
				sawFirstEvent = true;
				if (event.kind !== "snapshot") {
					throw new AuthBrokerError("Auth broker stream did not start with snapshot", { body: sse.data });
				}
			}
			if (!supportsLocalInferenceIsolation) {
				const hasRestrictedCredential =
					event.kind === "snapshot"
						? event.credentials.some(entry =>
								isBrokerRestrictedLocalInferenceCredential(entry.provider, entry.credential),
							)
						: event.kind === "entry"
							? isBrokerRestrictedLocalInferenceCredential(event.entry.provider, event.entry.credential)
							: false;
				if (hasRestrictedCredential) {
					throw new AuthBrokerError(
						"Auth broker lacks local-inference credential isolation capability v1. Upgrade and restart the remote gjc auth-broker before consuming snapshots containing local-inference credentials.",
					);
				}
			}
			yield event;
		}
		if (!opts.signal?.aborted) {
			throw new AuthBrokerError(
				sawFirstEvent
					? "Auth broker stream ended unexpectedly"
					: "Auth broker stream ended before initial snapshot",
				{ status: response.status },
			);
		}
	}

	fetchUsage(signal?: AbortSignal, provider?: Provider): Promise<UsageResponse> {
		// Validates the envelope (`generatedAt`, `reports[].provider`, `limits`,
		// `metadata`) but leaves provider-specific extension fields permissive so
		// the broker can ship new shapes ahead of the client. `raw` is accepted
		// but normally stripped by the broker before send.
		const path = provider ? `/v1/usage/scoped?provider=${encodeURIComponent(provider)}` : "/v1/usage";
		return this.#request("GET", path, {
			schema: usageResponseSchema,
			headers: { [AUTH_BROKER_USAGE_DENIALS_HEADER]: AUTH_BROKER_USAGE_DENIALS_VERSION },
			signal,
		}) as Promise<UsageResponse>;
	}

	async refreshCredential(
		id: number,
		signal?: AbortSignal,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): Promise<CredentialRefreshResponse> {
		if (rejectedAccessToken !== undefined) await this.#requireRejectedTokenRefresh(signal);
		const body =
			expectedRevision === undefined && rejectedAccessToken === undefined
				? undefined
				: { expectedRevision, rejectedAccessToken };
		return this.#request("POST", `/v1/credential/${id}/refresh`, {
			...(body === undefined ? {} : { body }),
			maxRetries: rejectedAccessToken === undefined ? this.#maxRetries : 0,
			schema: credentialRefreshResponseSchema,
			signal,
		}) as Promise<CredentialRefreshResponse>;
	}

	async refreshMCPCredential(
		id: number,
		body: CredentialRefreshRequest,
		signal?: AbortSignal,
	): Promise<CredentialRefreshResponse> {
		if (body.rejectedAccessToken !== undefined) await this.#requireRejectedTokenRefresh(signal);
		return this.#request("POST", `/v1/credential/${id}/refresh`, {
			body,
			maxRetries: body.rejectedAccessToken === undefined ? this.#maxRetries : 0,
			schema: credentialRefreshResponseSchema,
			signal,
		}) as Promise<CredentialRefreshResponse>;
	}

	async #requireRejectedTokenRefresh(signal?: AbortSignal): Promise<void> {
		// Probe on every attempt: the broker can be downgraded or restarted between calls.
		// Never discover support by issuing a mutation or retrying without the rejected token.
		const response = await this.#fetchRaw("GET", "/v1/healthz", {
			auth: false,
			headers: { "Cache-Control": "no-cache" },
			signal,
		});
		await response.body?.cancel();
		if (
			response.headers.get(AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER) !== AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION
		) {
			throw new AuthBrokerError(
				"Auth broker lacks rejected-token refresh capability v1. Upgrade and restart the remote gjc auth-broker to a release supporting rejected-token refresh before retrying. No refresh was attempted.",
			);
		}
	}

	async disableCredential(
		id: number,
		cause: string,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<CredentialDisableResponse> {
		const body: CredentialDisableRequest = { cause, ...(expectedRevision === undefined ? {} : { expectedRevision }) };
		return this.#request("POST", `/v1/credential/${id}/disable`, {
			body,
			schema: credentialDisableResponseSchema,
			signal,
		});
	}

	async uploadCredential(
		provider: string,
		credential: AuthCredential,
		signal?: AbortSignal,
	): Promise<CredentialUploadResponse> {
		const body: CredentialUploadRequest = { provider, credential };
		return this.#request("POST", "/v1/credential", {
			body,
			schema: credentialUploadResponseSchema,
			headers: { [AUTH_BROKER_MUTATION_EPOCH_HEADER]: AUTH_BROKER_MUTATION_EPOCH_VERSION },
			signal,
		}) as Promise<CredentialUploadResponse>;
	}

	async uploadCredentialIfAbsent(
		provider: string,
		credential: AuthCredential,
		signal?: AbortSignal,
	): Promise<CredentialIfAbsentUploadResponse> {
		const body: CredentialUploadRequest = { provider, credential };
		return this.#request("POST", "/v1/credential/if-absent", {
			body,
			schema: credentialIfAbsentUploadResponseSchema,
			headers: { [AUTH_BROKER_MUTATION_EPOCH_HEADER]: AUTH_BROKER_MUTATION_EPOCH_VERSION },
			signal,
		}) as Promise<CredentialIfAbsentUploadResponse>;
	}

	/** Insert only if the provider has no row on the broker; checked in the broker's transaction. */
	async uploadCredentialIfProviderEmpty(
		provider: string,
		credential: AuthCredential,
		signal?: AbortSignal,
	): Promise<CredentialIfAbsentUploadResponse> {
		const body: CredentialUploadRequest = { provider, credential };
		return this.#request("POST", "/v1/credential/if-provider-empty", {
			body,
			schema: credentialIfAbsentUploadResponseSchema,
			headers: { [AUTH_BROKER_MUTATION_EPOCH_HEADER]: AUTH_BROKER_MUTATION_EPOCH_VERSION },
			// A lost acknowledgement must not replay a skipped insert over a later row change.
			maxRetries: 0,
			signal,
		}) as Promise<CredentialIfAbsentUploadResponse>;
	}

	/** Authoritative broker status after an accepted upload's receipt is missing from the snapshot. */
	async readbackCredentialStatus(
		provider: string,
		credentialIds: readonly number[],
		signal?: AbortSignal,
	): Promise<CredentialReadbackResponse> {
		const body: CredentialReadbackRequest = { provider, credentialIds: [...credentialIds] };
		return this.#request("POST", "/v1/credential/readback", {
			body,
			schema: credentialReadbackResponseSchema,
			headers: { [AUTH_BROKER_MUTATION_EPOCH_HEADER]: AUTH_BROKER_MUTATION_EPOCH_VERSION },
			signal,
		}) as Promise<CredentialReadbackResponse>;
	}

	async replaceCredentials(
		provider: string,
		credentials: AuthCredential[],
		signal?: AbortSignal,
	): Promise<CredentialReplaceResponse> {
		return this.#request("POST", "/v1/credential/replace", {
			body: { provider, credentials },
			schema: credentialReplaceResponseSchema,
			headers: {
				[AUTH_BROKER_REPLACE_RECEIPT_HEADER]: AUTH_BROKER_REPLACE_RECEIPT_VERSION,
				[AUTH_BROKER_MUTATION_EPOCH_HEADER]: AUTH_BROKER_MUTATION_EPOCH_VERSION,
			},
			// A lost acknowledgement must not replay a replacement over a newer login.
			maxRetries: 0,
			signal,
		}) as Promise<CredentialReplaceResponse>;
	}

	async bindCredentialsToOrigin(
		provider: string,
		baseUrl: string,
		signal?: AbortSignal,
	): Promise<CredentialBindOriginResponse> {
		return this.#request("POST", "/v1/credential/bind-origin", {
			body: { provider, baseUrl },
			schema: credentialBindOriginResponseSchema,
			maxRetries: 0,
			signal,
		}) as Promise<CredentialBindOriginResponse>;
	}

	/** Bind unbound rows and hold a broker-side provider credential-write guard for the endpoint commit. */
	async bindCredentialsToOriginHeld(
		provider: string,
		baseUrl: string,
		signal?: AbortSignal,
	): Promise<CredentialBindOriginResponse & { guard: string }> {
		return this.#request("POST", "/v1/credential/bind-origin", {
			body: { provider, baseUrl, hold: true },
			schema: credentialBindOriginResponseSchema,
			maxRetries: 0,
			signal,
		}) as Promise<CredentialBindOriginResponse & { guard: string }>;
	}

	async checkCredentialOriginGuard(
		provider: string,
		baseUrl: string,
		guard: string,
		signal?: AbortSignal,
	): Promise<CredentialOriginGuardCheckResponse> {
		return this.#request("POST", "/v1/credential/bind-origin/check", {
			body: { provider, baseUrl, guard },
			schema: credentialOriginGuardCheckResponseSchema,
			maxRetries: 0,
			signal,
		}) as Promise<CredentialOriginGuardCheckResponse>;
	}

	async releaseCredentialOriginGuard(
		provider: string,
		guard: string,
		signal?: AbortSignal,
	): Promise<CredentialOriginGuardReleaseResponse> {
		return this.#request("POST", "/v1/credential/bind-origin/release", {
			body: { provider, guard } satisfies CredentialOriginGuardReleaseRequest,
			schema: credentialOriginGuardReleaseResponseSchema,
			maxRetries: 0,
			signal,
		}) as Promise<CredentialOriginGuardReleaseResponse>;
	}

	async #request<TSchema extends ZodType>(
		method: "GET" | "POST",
		path: string,
		opts: {
			schema: TSchema;
			maxRetries?: number;
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			headers?: Record<string, string>;
		},
	): Promise<zInfer<TSchema>> {
		const response = await this.#fetchRaw(method, path, opts);
		const text = await response.text();
		const raw = this.#parseJson(text, response.status);
		const validated = opts.schema.safeParse(raw);
		if (!validated.success) {
			throw new AuthBrokerError("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.error.message,
			});
		}
		return validated.data;
	}

	#parseJson(text: string, status: number): unknown {
		try {
			return text.length === 0 ? null : JSON.parse(text);
		} catch (parseError) {
			throw new AuthBrokerError("Auth broker returned malformed JSON", {
				status,
				body: text,
				cause: parseError,
			});
		}
	}

	async #fetchRaw(
		method: "GET" | "POST",
		path: string,
		opts: {
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			headers?: Record<string, string>;
			timeoutMs?: number;
			maxRetries?: number;
		},
	): Promise<Response> {
		const auth = opts.auth ?? true;
		const url = `${this.#baseUrl}${path}`;
		const headers: Record<string, string> = { Accept: "application/json", ...(opts.headers ?? {}) };
		if (auth) headers.Authorization = `Bearer ${this.#token}`;
		let payload: string | undefined;
		if (opts.body !== undefined) {
			payload = JSON.stringify(opts.body);
			headers["Content-Type"] = "application/json";
		}

		// Fast-fail when the caller's signal is already aborted — avoids spinning
		// up a fetch + timer that the first `await` would just abort anyway.
		if (opts.signal?.aborted) {
			throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
		}

		let lastError: unknown;
		const maxRetries = opts.maxRetries ?? this.#maxRetries;
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? this.#timeoutMs);
			const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
			try {
				const response = await this.#fetch(url, {
					method,
					headers,
					body: payload,
					signal,
					redirect: "error",
				});
				if (!response.ok && response.status !== 304) {
					const text = await response.text();
					const detail = parseBrokerErrorDetail(text);
					throw new AuthBrokerError(
						`Auth broker request failed: ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
						{
							status: response.status,
							body: text,
							code: parseBrokerErrorCode(text),
							// A previous lost response may already have mutated broker state.
							rejectedBeforeMutation: attempt === 0 && response.status >= 400 && response.status < 500,
						},
					);
				}
				return response;
			} catch (error) {
				lastError = error;
				// Caller-driven abort wins over retry — the caller said stop.
				if (opts.signal?.aborted) {
					throw new AuthBrokerError("Auth broker request aborted", { cause: opts.signal.reason });
				}
				if (error instanceof AuthBrokerError && error.status !== undefined) {
					// HTTP errors (4xx/5xx) don't retry — caller knows what to do.
					throw error;
				}
				if (attempt >= maxRetries) break;
			}
		}
		throw new AuthBrokerError(`Auth broker request failed after ${maxRetries + 1} attempt(s)`, {
			cause: lastError,
		});
	}
}
