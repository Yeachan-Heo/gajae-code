/**
 * Auth broker HTTP server.
 *
 * Wraps an {@link AuthStorage} (backed by a SQLite store on the broker host)
 * and exposes a minimal REST API for snapshot pulls and explicit refresh /
 * disable operations. Background refresh of expiring credentials lives in
 * {@link AuthBrokerRefresher}.
 *
 * Transport security is delegated to the operator (Tailscale / Wireguard);
 * the server only checks a bearer token against an allow-list per request.
 */
import * as crypto from "node:crypto";
import { logger } from "@gajae-code/utils";
import { isNoAuthBrowserOriginRequest, timingSafeEqual } from "../auth-gateway/http";
import type { AuthCredential, AuthCredentialSnapshotEntry, AuthStorage } from "../auth-storage";
import type { Provider } from "../types";
import { resolveOAuthStorageProvider } from "../utils/oauth";
import { assertAuthenticatedOrLoopback, hostHeaderMatchesBind, parseBind } from "../utils/parse-bind";
import { AUTH_BROKER_EPOCH_HEADER } from "./client";
import {
	brokerLocalInferenceCredentialError,
	isBrokerRestrictedLocalInferenceCredential,
	isLoopbackBoundLocalInferenceCredential,
	isUnboundLocalInferenceCredential,
	unboundLocalInferenceCredentialError,
} from "./local-inference-credentials";
import { cleanReason } from "./redact";
import { AuthBrokerRefresher, type AuthBrokerRefresherSchedule } from "./refresher";
import type {
	CredentialBindOriginResponse,
	CredentialDisableResponse,
	CredentialIfAbsentUploadResponse,
	CredentialMetadataResponse,
	CredentialOriginGuardCheckResponse,
	CredentialOriginGuardReleaseResponse,
	CredentialReadbackResponse,
	CredentialRefreshRequest,
	CredentialRefreshResponse,
	CredentialUploadResponse,
	HealthzResponse,
	RefresherSchedule,
	SnapshotEntry,
	SnapshotResponse,
	SnapshotStreamSnapshotEvent,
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
	DEFAULT_AUTH_BROKER_BIND,
	DEFAULT_REFRESH_INTERVAL_MS,
	DEFAULT_REFRESH_SKEW_MS,
	DEFAULT_SERVER_IDLE_TIMEOUT_S,
	DEFAULT_STREAM_KEEPALIVE_MS,
} from "./types";
import {
	credentialBindOriginRequestSchema,
	credentialDisableRequestSchema,
	credentialOriginGuardCheckRequestSchema,
	credentialOriginGuardReleaseRequestSchema,
	credentialReadbackRequestSchema,
	credentialRefreshRequestSchema,
	credentialReplaceRequestSchema,
	credentialUploadRequestSchema,
} from "./wire-schemas";

export interface AuthBrokerServerOptions {
	/** Underlying credential storage (wraps the local SQLite store on the broker). */
	storage: AuthStorage;
	/** Listen address; accepts `host:port` or just `port`. */
	bind?: string;
	/** Accept any of these bearer tokens. Empty disables auth (loopback only). */
	bearerTokens: string[];
	/**
	 * Re-read the allow-list on each authenticated request. An empty result or a
	 * throw keeps the previous list, so a failed read does not disable auth.
	 */
	readBearerTokens?: () => readonly string[] | Promise<readonly string[]>;
	/** Broker version string surfaced on `/v1/healthz`. */
	version?: string;
	/** Refresh credentials expiring within this window. Default 5 min. */
	refreshSkewMs?: number;
	/** Background refresh cadence. Default 60s. */
	refreshIntervalMs?: number;
	/** Disable the background refresher (e.g. for tests). */
	disableRefresher?: boolean;
	/**
	 * Override SSE keepalive cadence in milliseconds for `/v1/snapshot/stream`.
	 * Internal-only — tests use a short interval so they can assert heartbeats
	 * without long sleeps. Default {@link DEFAULT_STREAM_KEEPALIVE_MS}.
	 */
	streamKeepaliveMs?: number;
}

export interface AuthBrokerServerHandle {
	/** Bound URL (`http://host:port`). */
	url: string;
	port: number;
	hostname: string;
	close(): Promise<void>;
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...(headers ?? {}) },
	});
}

function empty(status: number, headers?: Record<string, string>): Response {
	return new Response(null, { status, headers });
}

function isAuthorized(req: Request, tokens: ReadonlySet<string>): boolean {
	if (tokens.size === 0) return true;
	const header = req.headers.get("authorization");
	if (!header) return false;
	const match = header.match(/^Bearer\s+(.+)$/i);
	if (!match) return false;
	const presented = new TextEncoder().encode(match[1].trim());
	let ok = false;
	for (const token of tokens) {
		const expected = new TextEncoder().encode(token);
		if (timingSafeEqual(presented, expected)) ok = true;
	}
	return ok;
}

/**
 * Parse + validate a JSON request body against a Zod schema. Returns a
 * `Response` (400) on parse/validation failure so handlers can early-return.
 * When `allowEmpty` is set, an empty request body is validated against `{}`.
 */
async function parseBody<T>(
	req: Request,
	schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { message: string } } },
	options: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
	let raw: string;
	try {
		raw = await req.text();
	} catch (error) {
		return {
			ok: false,
			response: json(400, {
				error: `Invalid request body: ${cleanReason(error) ?? "request body could not be read"}`,
			}),
		};
	}
	if (raw.length === 0 && !options.allowEmpty) {
		return { ok: false, response: json(400, { error: "Request body required" }) };
	}
	let parsed: unknown;
	try {
		parsed = raw.length === 0 ? {} : JSON.parse(raw);
	} catch (error) {
		return {
			ok: false,
			response: json(400, {
				error: `Invalid JSON body: ${cleanReason(error) ?? "request body could not be parsed"}`,
			}),
		};
	}
	const result = schema.safeParse(parsed);
	if (!result.success) {
		return { ok: false, response: json(400, { error: result.error.message }) };
	}
	return { ok: true, data: result.data };
}

const REFRESH_ROUTE = /^\/v1\/credential\/(\d+)\/refresh$/;
const DISABLE_ROUTE = /^\/v1\/credential\/(\d+)\/disable$/;

const MAX_SNAPSHOT_WAIT_MS = 30_000;
const DISABLED_NEXT_SWEEP_IN_MS = Number.MAX_SAFE_INTEGER;
const BROKER_EPOCH_SEQUENCE_CACHE_KEY = "auth-broker:epoch-sequence";
const ORIGIN_REQUIRED_CACHE_PREFIX = "auth-broker:origin-required:";
/** Pre-fix brokers persisted the last bound origin here; treat it as an origin requirement only. */
const LEGACY_ORIGIN_PIN_CACHE_PREFIX = "auth-broker:origin-pin:";
const ORIGIN_REQUIRED_TTL_SECONDS = 315_360_000;

function snapshotHeaders(epoch: string, generation: number, includeEpoch: boolean): Record<string, string> {
	return {
		ETag: `"${includeEpoch ? `${epoch}:` : ""}${generation}"`,
		"Cache-Control": "no-store",
		[AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER]: AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
	};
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

function parseWaitMs(url: URL): number {
	const raw = url.searchParams.get("wait");
	if (raw === null) return 0;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return 0;
	return Math.max(0, Math.min(MAX_SNAPSHOT_WAIT_MS, Math.trunc(parsed)));
}

function delayResult(ms: number): { promise: Promise<"timeout">; cancel: () => void } {
	const done = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => done.resolve("timeout"), ms);
	timer.unref?.();
	return {
		promise: done.promise,
		cancel: () => clearTimeout(timer),
	};
}

class GenerationGate {
	readonly #storage: AuthStorage;
	readonly #unsubscribe: () => void;
	#waiters: Map<number, Set<() => void>> = new Map();

	constructor(storage: AuthStorage) {
		this.#storage = storage;
		this.#unsubscribe = storage.onGenerationChanged(generation => this.#wake(generation));
	}

	waitForChange(afterGeneration: number, signal: AbortSignal): Promise<"changed" | "aborted"> {
		if (this.#storage.getGeneration() !== afterGeneration) return Promise.resolve("changed");
		if (signal.aborted) return Promise.resolve("aborted");

		const done = Promise.withResolvers<"changed" | "aborted">();
		let settled = false;
		const waiters = this.#waiters.get(afterGeneration) ?? new Set<() => void>();
		this.#waiters.set(afterGeneration, waiters);

		const cleanup = (): void => {
			signal.removeEventListener("abort", onAbort);
			waiters.delete(resolveChanged);
			if (waiters.size === 0) this.#waiters.delete(afterGeneration);
		};
		const settle = (result: "changed" | "aborted"): void => {
			if (settled) return;
			settled = true;
			cleanup();
			done.resolve(result);
		};
		const resolveChanged = (): void => settle("changed");
		const onAbort = (): void => settle("aborted");

		waiters.add(resolveChanged);
		signal.addEventListener("abort", onAbort, { once: true });
		return done.promise;
	}

	close(): void {
		this.#unsubscribe();
		for (const waiters of this.#waiters.values()) {
			for (const resolve of waiters) resolve();
		}
		this.#waiters.clear();
	}

	#wake(generation: number): void {
		for (const [waitingFor, waiters] of [...this.#waiters]) {
			if (generation <= waitingFor) continue;
			for (const resolve of [...waiters]) resolve();
		}
	}
}

function resolveRefresherSchedule(
	refresher: AuthBrokerRefresher | undefined,
	serverNowMs: number,
): { wire: RefresherSchedule; nextSweepAt: number } {
	if (!refresher) {
		return {
			wire: {
				enabled: false,
				intervalMs: 0,
				skewMs: 0,
				nextSweepInMs: DISABLED_NEXT_SWEEP_IN_MS,
			},
			nextSweepAt: DISABLED_NEXT_SWEEP_IN_MS,
		};
	}
	const schedule: AuthBrokerRefresherSchedule = refresher.getSchedule();
	return {
		wire: {
			enabled: schedule.enabled,
			intervalMs: schedule.intervalMs,
			skewMs: schedule.skewMs,
			nextSweepInMs: Math.max(0, schedule.nextSweepAt - serverNowMs),
		},
		nextSweepAt: schedule.nextSweepAt,
	};
}

function computeRotatesInMs(
	entry: { credential: { type: string; expires?: number } },
	schedule: RefresherSchedule,
	nextSweepAt: number,
	serverNowMs: number,
): number | null {
	if (!schedule.enabled || entry.credential.type !== "oauth") return null;
	const expires = entry.credential.expires;
	if (typeof expires !== "number" || !Number.isFinite(expires)) return null;
	if (!Number.isFinite(nextSweepAt) || !Number.isFinite(schedule.intervalMs) || schedule.intervalMs <= 0) return null;

	const dueAt = expires - schedule.skewMs;
	const eligibleAt = Math.max(serverNowMs, dueAt);
	if (dueAt <= serverNowMs && nextSweepAt <= serverNowMs) return 0;
	if (nextSweepAt >= eligibleAt) return Math.max(0, nextSweepAt - serverNowMs);
	const steps = Math.ceil((eligibleAt - nextSweepAt) / schedule.intervalMs);
	const rotatesAt = nextSweepAt + steps * schedule.intervalMs;
	return Math.max(0, rotatesAt - serverNowMs);
}

/** Drop restricted local-inference and broker-local fallback rows from outbound credential payloads. */
function outboundBrokerCredentialEntries<T extends AuthCredentialSnapshotEntry>(
	storage: AuthStorage,
	entries: readonly T[],
): T[] {
	return entries.filter(
		entry =>
			!isBrokerRestrictedLocalInferenceCredential(entry.provider, entry.credential) &&
			!storage.isBrokerLocalOnlyProvider(entry.provider),
	);
}

function buildSnapshot(
	storage: AuthStorage,
	refresher: AuthBrokerRefresher | undefined,
	epoch: string,
	incarnation: string,
	includeEpoch: boolean,
	includeIncarnation: boolean,
): SnapshotResponse {
	const serverNowMs = Date.now();
	const base = storage.exportSnapshot();
	const { wire, nextSweepAt } = resolveRefresherSchedule(refresher, serverNowMs);
	// The same loopback origin names a different listener on each broker client.
	// Keep local inference keys in the host store, not in pull or stream snapshots.
	const credentials: SnapshotEntry[] = outboundBrokerCredentialEntries(storage, base.credentials).map(entry => ({
		...entry,
		rotatesInMs: computeRotatesInMs(entry, wire, nextSweepAt, serverNowMs),
	}));
	return {
		...(includeEpoch ? { epoch } : {}),
		...(includeIncarnation ? { incarnation } : {}),
		generation: base.generation,
		generatedAt: base.generatedAt,
		serverNowMs,
		refresher: wire,
		credentials,
	};
}

/** Reject writes addressed to a broker-local fallback scope in a shared database. */
function rejectBrokerLocalProviderWrite(storage: AuthStorage, provider: string): Response | undefined {
	if (!storage.isBrokerLocalOnlyProvider(provider)) return undefined;
	return json(400, {
		error: "Provider is stored locally by a hybrid client and cannot be served by the auth-broker",
		code: "provider_unserved",
	});
}

/** Build the payload-free credential inventory projection for the metadata route. */
function rejectLocalInferenceBrokerWrite(
	provider: string,
	credentials: readonly AuthCredential[],
): Response | undefined {
	for (const credential of credentials) {
		const error = brokerLocalInferenceCredentialError(provider, credential);
		if (error) return json(400, { error, code: "local_inference_restricted" });
	}
	return undefined;
}

function buildCredentialMetadata(
	storage: AuthStorage,
	epoch: string,
	includeEpoch: boolean,
): CredentialMetadataResponse {
	const credentials = storage
		.listCredentialInventory()
		.filter(record => !storage.isBrokerLocalOnlyProvider(record.provider))
		.map(record => ({
			id: record.id,
			provider: record.provider,
			type: record.credentialKind,
			identity: record.identityLabel,
			disabledCause: record.disabledCause === null ? null : "disabled via auth-broker",
		}));
	return {
		...(includeEpoch ? { epoch } : {}),
		generation: storage.getGeneration(),
		generatedAt: Date.now(),
		credentials,
	};
}

async function serveSnapshot(
	req: Request,
	url: URL,
	storage: AuthStorage,
	gate: GenerationGate,
	refresher: AuthBrokerRefresher | undefined,
	epoch: string,
	incarnation: string,
	peer: string,
): Promise<Response> {
	await storage.reload();
	let currentGeneration = storage.getGeneration();
	const clientTag = parseSnapshotTag(req.headers.get("if-none-match"));
	const includeEpoch = req.headers.get(AUTH_BROKER_EPOCH_HEADER) === "1";
	const includeIncarnation =
		req.headers.get(AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER) === AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION;
	const clientGeneration = clientTag?.generation;
	const waitMs = parseWaitMs(url);
	const legacyConditional = clientTag !== undefined && !includeEpoch;

	if (
		legacyConditional ||
		clientGeneration === undefined ||
		(includeEpoch && clientTag?.epoch !== epoch) ||
		currentGeneration !== clientGeneration ||
		waitMs <= 0
	) {
		const body = buildSnapshot(storage, refresher, epoch, incarnation, includeEpoch, includeIncarnation);
		logger.info("auth-broker snapshot served", {
			peer,
			credentials: body.credentials.length,
			generation: body.generation,
		});
		return json(200, body, snapshotHeaders(epoch, body.generation, includeEpoch));
	}

	const delay = delayResult(waitMs);
	const waitController = new AbortController();
	const waitSignal = AbortSignal.any([req.signal, waitController.signal]);
	const result = await Promise.race([gate.waitForChange(clientGeneration, waitSignal), delay.promise]);
	delay.cancel();
	waitController.abort();
	if (result === "aborted" || req.signal.aborted)
		return empty(499, snapshotHeaders(epoch, currentGeneration, includeEpoch));

	await storage.reload();
	currentGeneration = storage.getGeneration();
	if (currentGeneration !== clientGeneration || (includeEpoch && clientTag?.epoch !== epoch)) {
		const body = buildSnapshot(storage, refresher, epoch, incarnation, includeEpoch, includeIncarnation);
		logger.info("auth-broker snapshot long-poll changed", {
			peer,
			credentials: body.credentials.length,
			generation: body.generation,
		});
		return json(200, body, snapshotHeaders(epoch, body.generation, includeEpoch));
	}

	logger.info("auth-broker snapshot long-poll unchanged", { peer, generation: currentGeneration });
	return empty(304, snapshotHeaders(epoch, currentGeneration, includeEpoch));
}

function sseEvent(event: string, body: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
}

function serveSnapshotStream(
	req: Request,
	storage: AuthStorage,
	refresher: AuthBrokerRefresher | undefined,
	epoch: string,
	incarnation: string,
	peer: string,
	keepaliveMs: number,
): Response {
	const encoder = new TextEncoder();
	const includeEpoch = req.headers.get(AUTH_BROKER_EPOCH_HEADER) === "1";
	const includeIncarnation =
		req.headers.get(AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER) === AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION;
	const openedAt = Date.now();
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let unsubscribe: (() => void) | null = null;
	let keepaliveTimer: NodeJS.Timeout | undefined;
	let abortHandler: (() => void) | null = null;
	let processing = false;
	let pendingBumps = 0;
	let initializing = true;
	let closed = false;
	let lastGeneration = -1;

	const cleanup = (): void => {
		if (closed) return;
		closed = true;
		if (keepaliveTimer !== undefined) {
			clearInterval(keepaliveTimer);
			keepaliveTimer = undefined;
		}
		if (unsubscribe) {
			unsubscribe();
			unsubscribe = null;
		}
		if (abortHandler) {
			req.signal.removeEventListener("abort", abortHandler);
			abortHandler = null;
		}
		try {
			controller?.close();
		} catch {
			// Already closed by Bun on client disconnect; harmless.
		}
		logger.info("auth-broker stream closed", { peer, durationMs: Date.now() - openedAt });
	};

	const write = (chunk: string): boolean => {
		if (closed || !controller) return false;
		try {
			controller.enqueue(encoder.encode(chunk));
			return true;
		} catch (err) {
			logger.debug("auth-broker stream enqueue failed", { peer, error: String(err) });
			cleanup();
			return false;
		}
	};

	const processGenerationBump = async (): Promise<void> => {
		if (closed) return;
		if (processing) {
			pendingBumps += 1;
			return;
		}
		processing = true;
		try {
			do {
				pendingBumps = 0;
				try {
					await storage.reload();
				} catch (error) {
					logger.warn("auth-broker stream generation reload failed", {
						peer,
						error: cleanReason(error) ?? "credential snapshot reload failed",
					});
					cleanup();
					return;
				}
				if (closed) return;
				const snapshot = buildSnapshot(storage, refresher, epoch, incarnation, includeEpoch, includeIncarnation);
				// Generation must move forward; a duplicate listener firing without a
				// real bump is a no-op below (fingerprints unchanged).
				if (snapshot.generation < lastGeneration) {
					logger.warn("auth-broker stream generation went backwards", {
						peer,
						previous: lastGeneration,
						current: snapshot.generation,
					});
				}
				lastGeneration = snapshot.generation;
				const snapshotEvent: SnapshotStreamSnapshotEvent = { kind: "snapshot", ...snapshot };
				if (!write(sseEvent("snapshot", snapshotEvent))) return;
				logger.debug("auth-broker stream snapshot", {
					peer,
					credentialCount: snapshot.credentials.length,
					generation: snapshot.generation,
				});
			} while (pendingBumps > 0 && !closed);
		} finally {
			processing = false;
		}
	};

	const stream = new ReadableStream<Uint8Array>({
		async start(c) {
			controller = c;
			abortHandler = (): void => cleanup();
			req.signal.addEventListener("abort", abortHandler, { once: true });
			unsubscribe = storage.onGenerationChanged(() => {
				if (initializing) {
					pendingBumps += 1;
					return;
				}
				void processGenerationBump();
			});
			try {
				await storage.reload();
				if (closed || req.signal.aborted) {
					cleanup();
					return;
				}
				const initial = buildSnapshot(storage, refresher, epoch, incarnation, includeEpoch, includeIncarnation);
				lastGeneration = initial.generation;
				const initialEvent: SnapshotStreamSnapshotEvent = { kind: "snapshot", ...initial };
				if (!write(sseEvent("snapshot", initialEvent))) return;
				initializing = false;
				keepaliveTimer = setInterval(() => {
					write(": keepalive\n\n");
				}, keepaliveMs);
				keepaliveTimer.unref?.();
				if (pendingBumps > 0) void processGenerationBump();
				logger.info("auth-broker stream opened", { peer, generation: initial.generation });
			} catch (error) {
				logger.warn("auth-broker stream initialization failed", {
					peer,
					error: cleanReason(error) ?? "credential snapshot initialization failed",
				});
				cleanup();
			}
		},
		cancel() {
			cleanup();
		},
	});

	return new Response(stream, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
			[AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER]: AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
		},
	});
}

/** Boot the broker. Caller owns lifecycle; `handle.close()` to stop. */
export function startAuthBroker(opts: AuthBrokerServerOptions): AuthBrokerServerHandle {
	const bind = parseBind(opts.bind ?? DEFAULT_AUTH_BROKER_BIND);
	let tokens = new Set<string>(opts.bearerTokens);
	let bearerReadSerial = 0;
	let bearerPublishedSerial = 0;
	assertAuthenticatedOrLoopback(bind, tokens.size, "auth-broker");
	async function bearerAllowList(signal: AbortSignal): Promise<ReadonlySet<string>> {
		const read = opts.readBearerTokens;
		if (!read || signal.aborted) return tokens;
		const serial = ++bearerReadSerial;
		let next: readonly string[];
		try {
			next = await read();
		} catch {
			return tokens;
		}
		// A read that started earlier must not replace a list already published
		// by a later read, and this request authenticates with that current list.
		if (signal.aborted || next.length === 0 || serial < bearerPublishedSerial) return tokens;
		tokens = new Set(next);
		bearerPublishedSerial = serial;
		return tokens;
	}
	const version = opts.version;
	const streamKeepaliveMs = opts.streamKeepaliveMs ?? DEFAULT_STREAM_KEEPALIVE_MS;
	opts.storage.hideBrokerLocalProviders();
	let epochSequence: number;
	try {
		epochSequence = opts.storage.allocateMonotonicSequence(
			BROKER_EPOCH_SEQUENCE_CACHE_KEY,
			Math.floor(Date.now() / 1000) + 315_360_000,
		);
	} catch (error) {
		throw new Error(
			`Auth broker storage must support atomic monotonic sequence allocation: ${cleanReason(error) ?? "unsupported storage"}`,
		);
	}
	const epoch = `${epochSequence}-${crypto.randomUUID()}`;
	const incarnation = opts.storage.getOrCreateBrokerIncarnation();

	const refresher = opts.disableRefresher
		? undefined
		: new AuthBrokerRefresher({
				storage: opts.storage,
				refreshSkewMs: opts.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS,
				refreshIntervalMs: opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
			});
	refresher?.start();
	const generationGate = new GenerationGate(opts.storage);
	const canonicalCredentialProvider = (provider: string): string => resolveOAuthStorageProvider(provider);
	const originRequiredProviders = new Set<string>();
	const originRequiredCacheKey = (provider: string): string =>
		`${ORIGIN_REQUIRED_CACHE_PREFIX}${canonicalCredentialProvider(provider)}`;
	const legacyOriginPinCacheKey = (provider: string): string =>
		`${LEGACY_ORIGIN_PIN_CACHE_PREFIX}${canonicalCredentialProvider(provider)}`;
	const originRequiredFor = (provider: string): boolean => {
		provider = canonicalCredentialProvider(provider);
		if (originRequiredProviders.has(provider)) return true;
		// Expired entries still record that the provider went through an origin transition; the
		// legacy pin value is deliberately not reused as a destination for future uploads.
		const required =
			opts.storage.getCache(originRequiredCacheKey(provider), { includeExpired: true }) !== null ||
			opts.storage.getCache(legacyOriginPinCacheKey(provider), { includeExpired: true }) !== null;
		if (required) originRequiredProviders.add(provider);
		return required;
	};
	const markOriginRequired = (provider: string): void => {
		provider = canonicalCredentialProvider(provider);
		const key = originRequiredCacheKey(provider);
		opts.storage.setCache(key, "1", Math.floor(Date.now() / 1000) + ORIGIN_REQUIRED_TTL_SECONDS);
		if (opts.storage.getCache(key) !== "1") {
			throw new Error(`Credential origin requirement could not be persisted for ${provider}`);
		}
		originRequiredProviders.add(provider);
	};
	const rejectMissingCredentialOrigin = (
		provider: string,
		credentials: readonly AuthCredential[],
	): Response | undefined => {
		provider = canonicalCredentialProvider(provider);
		if (!originRequiredFor(provider)) return undefined;
		if (credentials.every(credential => credential.origin !== undefined)) return undefined;
		return json(400, {
			error: `Explicit credential origin is required for ${provider} after an endpoint origin change`,
		});
	};
	const ORIGIN_GUARD_TTL_MS = 30_000;
	const originGuards = new Map<string, { token: string; expiresAt: number }>();
	const activeOriginGuard = (provider: string): { token: string; expiresAt: number } | undefined => {
		provider = canonicalCredentialProvider(provider);
		const guard = originGuards.get(provider);
		if (guard && guard.expiresAt <= Date.now()) {
			originGuards.delete(provider);
			return undefined;
		}
		return guard;
	};
	const rejectWhileOriginGuarded = (provider: string): Response | undefined => {
		provider = canonicalCredentialProvider(provider);
		if (!activeOriginGuard(provider)) return undefined;
		return json(409, { error: `Credential origin transition is in progress for ${provider}` });
	};

	let listenPort = bind.port;
	const server = Bun.serve({
		hostname: bind.hostname,
		port: bind.port,
		idleTimeout: DEFAULT_SERVER_IDLE_TIMEOUT_S,
		fetch: async (req): Promise<Response> => {
			const url = new URL(req.url);
			const pathname = url.pathname;
			const peer =
				req.headers.get("x-forwarded-for")?.split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
			try {
				if (req.method === "GET" && pathname === "/v1/healthz") {
					const body: HealthzResponse = { ok: true, version };
					return json(200, body, {
						[AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER]: AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION,
						[AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER]: AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
						"Cache-Control": "no-store",
					});
				}
				const allow = await bearerAllowList(req.signal);
				if (isNoAuthBrowserOriginRequest(req, allow)) {
					logger.info("auth-broker no-auth browser-origin request rejected", {
						method: req.method,
						path: pathname,
						peer,
						originPresent: true,
					});
					return json(403, { error: "no-auth rejects requests carrying Origin" });
				}
				if (allow.size === 0) {
					if (!hostHeaderMatchesBind(req.headers.get("host"), { hostname: bind.hostname, port: listenPort })) {
						logger.info("auth-broker no-auth host rejected", {
							method: req.method,
							path: pathname,
							peer,
							hostPresent: req.headers.has("host"),
						});
						return json(403, { error: "no-auth rejects a host that is not the loopback bind" });
					}
				}
				if (!isAuthorized(req, allow)) {
					logger.info("auth-broker request unauthorized", { method: req.method, path: pathname, peer });
					return json(401, { error: "unauthorized" });
				}
				const includeMutationEpoch =
					req.headers.get(AUTH_BROKER_MUTATION_EPOCH_HEADER) === AUTH_BROKER_MUTATION_EPOCH_VERSION;
				if (req.method === "GET" && pathname === "/v1/credentials/metadata") {
					await opts.storage.reload();
					const body = buildCredentialMetadata(
						opts.storage,
						epoch,
						req.headers.get(AUTH_BROKER_EPOCH_HEADER) === "1",
					);
					logger.info("auth-broker credential metadata served", {
						generation: body.generation,
						status: "ok",
					});
					return json(200, body);
				}
				if (req.method === "GET" && pathname === "/v1/snapshot/stream") {
					return serveSnapshotStream(req, opts.storage, refresher, epoch, incarnation, peer, streamKeepaliveMs);
				}
				if (req.method === "GET" && pathname === "/v1/snapshot") {
					return serveSnapshot(req, url, opts.storage, generationGate, refresher, epoch, incarnation, peer);
				}
				if (req.method === "GET" && (pathname === "/v1/usage" || pathname === "/v1/usage/scoped")) {
					try {
						// AuthStorage caches usage reports internally with a 5-minute per-credential
						// TTL (USAGE_REPORT_TTL_MS) so back-to-back widget polls re-use the
						// last fetch instead of hitting provider endpoints repeatedly.
						// `req.signal` propagates HTTP-client disconnects all the way to the
						// per-caller cancel without touching the shared upstream fetch.
						const scopedProvider = url.searchParams.get("provider") as Provider | null;
						if (pathname === "/v1/usage/scoped" && !scopedProvider) {
							return json(400, { error: "provider is required" });
						}
						const reports =
							(await opts.storage.fetchUsageReports?.({
								provider: scopedProvider ?? undefined,
								signal: req.signal,
							})) ?? [];
						// Drop the `raw` field — it's the provider-specific upstream body,
						// large and unstable. Everything UI-relevant lives in `limits` and
						// `metadata`.
						const trimmed = reports.map(({ raw: _raw, ...rest }) => rest);
						const denied =
							req.headers.get(AUTH_BROKER_USAGE_DENIALS_HEADER) === AUTH_BROKER_USAGE_DENIALS_VERSION
								? opts.storage.listUsageAccessDenials(scopedProvider ?? undefined)
								: undefined;
						logger.info("auth-broker usage served", { peer, reports: trimmed.length });
						return json(200, { generatedAt: Date.now(), reports: trimmed, ...(denied ? { denied } : {}) });
					} catch (error) {
						const message = cleanReason(error) ?? "Usage fetch failed";
						logger.warn("auth-broker usage fetch failed", { peer, error: message });
						return json(502, { error: message });
					}
				}
				const refreshMatch = req.method === "POST" ? pathname.match(REFRESH_ROUTE) : null;
				if (refreshMatch) {
					const id = Number.parseInt(refreshMatch[1], 10);
					try {
						const parsed = await parseBody(req, credentialRefreshRequestSchema, { allowEmpty: true });
						if (!parsed.ok) return parsed.response;
						const refreshRequest: CredentialRefreshRequest = parsed.data;
						const entry = await opts.storage.refreshCredentialById(
							id,
							req.signal,
							refreshRequest,
							refreshRequest.expectedRevision,
							refreshRequest.rejectedAccessToken,
						);
						const body: CredentialRefreshResponse = { entry };
						logger.info("auth-broker credential refreshed", {
							id,
							provider: entry.provider,
							peer,
							expires: entry.credential.type === "oauth" ? entry.credential.expires : undefined,
						});
						return json(200, body);
					} catch (error) {
						const message = cleanReason(error) ?? "Credential refresh failed";
						logger.warn("auth-broker refresh failed", { id, peer, error: message });
						const status = message.startsWith("No credential with id") ? 404 : 500;
						return json(status, { error: message });
					}
				}
				const disableMatch = req.method === "POST" ? pathname.match(DISABLE_ROUTE) : null;
				if (disableMatch) {
					const id = Number.parseInt(disableMatch[1], 10);
					const parsed = await parseBody(req, credentialDisableRequestSchema, { allowEmpty: true });
					if (!parsed.ok) return parsed.response;
					const cause = "disabled via auth-broker";
					let ok: boolean;
					try {
						ok =
							parsed.data.expectedRevision === undefined
								? opts.storage.disableCredentialById(id, cause)
								: opts.storage.disableCredentialByIdIfRevision(id, parsed.data.expectedRevision, cause);
					} catch (error) {
						// The broker store did not persist the disable; the row is still active,
						// so the client must keep its mirror row instead of treating it as gone.
						const message = cleanReason(error) ?? "Credential disable failed";
						logger.warn("auth-broker disable failed", { id, peer, error: message });
						return json(500, { error: message });
					}
					if (!ok) {
						logger.info("auth-broker disable miss", { id, peer });
						return json(404, { error: `No credential with id=${id}` });
					}
					logger.info("auth-broker credential disabled", { id, peer });
					const response: CredentialDisableResponse = { ok: true };
					return json(200, response);
				}
				if (req.method === "POST" && pathname === "/v1/credential/if-absent") {
					const parsed = await parseBody(req, credentialUploadRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, credential } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const blocked = rejectWhileOriginGuarded(storageProvider);
					if (blocked) return blocked;
					const rejected = rejectLocalInferenceBrokerWrite(storageProvider, [credential]);
					if (rejected) return rejected;
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					const missingOrigin = rejectMissingCredentialOrigin(storageProvider, [credential]);
					if (missingOrigin) return missingOrigin;
					try {
						const result = await opts.storage.importCredentialIfAbsent(storageProvider, credential);
						logger.info("auth-broker credential import-if-absent", {
							provider,
							type: credential.type,
							inserted: result.inserted,
							reason: result.reason,
							providerTotal: result.entries.length,
							peer,
						});
						const response: CredentialIfAbsentUploadResponse = {
							inserted: result.inserted,
							reason: result.reason,
							entries: outboundBrokerCredentialEntries(opts.storage, result.entries),
							...(includeMutationEpoch ? { epoch } : {}),
						};
						return json(200, response);
					} catch (error) {
						const message = cleanReason(error) ?? "Credential import failed";
						logger.warn("auth-broker upload-if-absent failed", { provider, type: credential.type, peer });
						return json(500, { error: message });
					}
				}
				if (req.method === "POST" && pathname === "/v1/credential/if-provider-empty") {
					const parsed = await parseBody(req, credentialUploadRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, credential } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const blocked = rejectWhileOriginGuarded(storageProvider);
					if (blocked) return blocked;
					const rejected = rejectLocalInferenceBrokerWrite(storageProvider, [credential]);
					if (rejected) return rejected;
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					const missingOrigin = rejectMissingCredentialOrigin(storageProvider, [credential]);
					if (missingOrigin) return missingOrigin;
					try {
						// Checked and inserted in the broker store's transaction: a row another client
						// committed first makes this skipped-existing, never an update of that row.
						const result = await opts.storage.importCredentialIfProviderEmpty(storageProvider, credential);
						logger.info("auth-broker credential import-if-provider-empty", {
							provider,
							type: credential.type,
							inserted: result.inserted,
							reason: result.reason,
							providerTotal: result.entries.length,
							peer,
						});
						const response: CredentialIfAbsentUploadResponse = {
							inserted: result.inserted,
							reason: result.reason,
							entries: outboundBrokerCredentialEntries(opts.storage, result.entries),
							...(includeMutationEpoch ? { epoch } : {}),
						};
						return json(200, response);
					} catch (error) {
						const message = cleanReason(error) ?? "Credential import failed";
						logger.warn("auth-broker upload-if-provider-empty failed", { provider, type: credential.type, peer });
						return json(500, { error: message });
					}
				}
				if (req.method === "POST" && pathname === "/v1/credential/bind-origin/check") {
					const parsed = await parseBody(req, credentialOriginGuardCheckRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, baseUrl, guard } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					const active = activeOriginGuard(storageProvider);
					if (!active || active.token !== guard)
						return json(409, { error: `Credential origin guard is not active for ${storageProvider}` });
					try {
						const bound = await opts.storage.bindUnboundCredentialsToOrigin(storageProvider, baseUrl, {
							excludeBrokerRestrictedLocalInference: true,
						});
						const unbound = opts.storage
							.exportSnapshot()
							.credentials.filter(
								entry =>
									entry.provider === storageProvider &&
									entry.credential.origin === undefined &&
									!isBrokerRestrictedLocalInferenceCredential(storageProvider, entry.credential),
							);
						if (unbound.length > 0)
							return json(409, { error: `Unbound credentials remain for ${storageProvider}` });
						const response: CredentialOriginGuardCheckResponse = { bound };
						return json(200, response);
					} catch (error) {
						const message = cleanReason(error) ?? "Credential origin check failed";
						return json(500, { error: message });
					}
				}
				if (req.method === "POST" && pathname === "/v1/credential/bind-origin/release") {
					const parsed = await parseBody(req, credentialOriginGuardReleaseRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, guard } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const active = activeOriginGuard(storageProvider);
					if (!active || active.token !== guard)
						return json(409, { error: `Credential origin guard is not active for ${storageProvider}` });
					originGuards.delete(storageProvider);
					const response: CredentialOriginGuardReleaseResponse = { ok: true };
					return json(200, response);
				}
				if (req.method === "POST" && pathname === "/v1/credential/bind-origin") {
					const parsed = await parseBody(req, credentialBindOriginRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, baseUrl, hold } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					if (activeOriginGuard(storageProvider))
						return json(409, {
							error: `Credential origin transition is already in progress for ${storageProvider}`,
						});
					const localInferenceProvider = isUnboundLocalInferenceCredential(storageProvider, {
						type: "api_key",
						key: "",
					});
					if (
						localInferenceProvider &&
						!isLoopbackBoundLocalInferenceCredential(storageProvider, {
							type: "api_key",
							key: "",
							origin: new URL(baseUrl).origin,
						}) &&
						opts.storage
							.exportSnapshot()
							.credentials.some(
								entry =>
									entry.provider === storageProvider &&
									isUnboundLocalInferenceCredential(storageProvider, entry.credential),
							)
					)
						return json(400, { error: unboundLocalInferenceCredentialError(storageProvider) });
					const guardToken = hold === true ? crypto.randomUUID() : undefined;
					if (guardToken)
						originGuards.set(storageProvider, {
							token: guardToken,
							expiresAt: Date.now() + ORIGIN_GUARD_TTL_MS,
						});
					try {
						markOriginRequired(storageProvider);
						const bound = await opts.storage.bindUnboundCredentialsToOrigin(storageProvider, baseUrl, {
							excludeBrokerRestrictedLocalInference: true,
						});
						logger.info("auth-broker credential origins bound", {
							provider,
							bound,
							peer,
						});
						const response: CredentialBindOriginResponse = {
							bound,
							...(guardToken ? { guard: guardToken } : {}),
						};
						return json(200, response);
					} catch (error) {
						if (guardToken && originGuards.get(storageProvider)?.token === guardToken)
							originGuards.delete(storageProvider);
						const message = cleanReason(error) ?? "Credential origin binding failed";
						logger.warn("auth-broker credential origin binding failed", { provider, peer, error: message });
						return json(500, { error: message });
					}
				}
				if (req.method === "POST" && pathname === "/v1/credential/readback") {
					const parsed = await parseBody(req, credentialReadbackRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, credentialIds } = parsed.data;
					let status: CredentialReadbackResponse["status"];
					if (opts.storage.isBrokerLocalOnlyProvider(provider)) {
						status = "provider_unserved";
					} else {
						const activeIds = new Set(
							opts.storage
								.listCredentialInventory(provider)
								.filter(row => !row.disabled)
								.map(row => row.id),
						);
						status = credentialIds.every(id => activeIds.has(id)) ? "served" : "unresolved";
					}
					logger.info("auth-broker credential readback status", { provider, status, peer });
					const response: CredentialReadbackResponse = {
						status,
						...(includeMutationEpoch ? { epoch } : {}),
					};
					return json(200, response);
				}
				if (req.method === "POST" && pathname === "/v1/credential/replace") {
					const parsed = await parseBody(req, credentialReplaceRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, credentials } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const blocked = rejectWhileOriginGuarded(storageProvider);
					if (blocked) return blocked;
					const rejected = rejectLocalInferenceBrokerWrite(storageProvider, credentials);
					if (rejected) return rejected;
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					const missingOrigin = rejectMissingCredentialOrigin(storageProvider, credentials);
					if (missingOrigin) return missingOrigin;
					try {
						// AuthStorage.set replaces all provider rows in one SQLite transaction.
						const entries = await opts.storage.setWithReceipt(storageProvider, credentials);
						const wantsReceipt =
							req.headers.get(AUTH_BROKER_REPLACE_RECEIPT_HEADER) === AUTH_BROKER_REPLACE_RECEIPT_VERSION;
						return json(
							200,
							wantsReceipt ? { entries, ...(includeMutationEpoch ? { epoch } : {}) } : { ok: true },
						);
					} catch {
						logger.warn("auth-broker credential replacement failed", { provider, peer });
						return json(500, { error: "Credential replacement failed" });
					}
				}
				if (req.method === "POST" && pathname === "/v1/credential") {
					const parsed = await parseBody(req, credentialUploadRequestSchema);
					if (!parsed.ok) return parsed.response;
					const { provider, credential } = parsed.data;
					const storageProvider = canonicalCredentialProvider(provider);
					const blocked = rejectWhileOriginGuarded(storageProvider);
					if (blocked) return blocked;
					const rejected = rejectLocalInferenceBrokerWrite(storageProvider, [credential]);
					if (rejected) return rejected;
					const localRejected = rejectBrokerLocalProviderWrite(opts.storage, storageProvider);
					if (localRejected) return localRejected;
					const missingOrigin = rejectMissingCredentialOrigin(storageProvider, [credential]);
					if (missingOrigin) return missingOrigin;
					try {
						const entries = opts.storage.upsertCredential(storageProvider, credential);
						const identity =
							credential.type === "oauth"
								? (credential.email ?? credential.accountId ?? credential.projectId ?? "(no identity)")
								: "(api key)";
						logger.info("auth-broker credential upserted", {
							provider,
							type: credential.type,
							identity,
							peer,
							providerTotal: entries.length,
						});
						const response: CredentialUploadResponse = {
							entries: outboundBrokerCredentialEntries(opts.storage, entries),
							...(includeMutationEpoch ? { epoch } : {}),
						};
						return json(200, response);
					} catch (error) {
						const message = cleanReason(error) ?? "Credential upload failed";
						logger.warn("auth-broker upload failed", { provider, peer, error: message });
						return json(500, { error: message });
					}
				}
				return json(404, { error: `No route: ${req.method} ${pathname}` });
			} catch (error) {
				logger.error("auth-broker handler crashed", {
					method: req.method,
					path: pathname,
					error: cleanReason(error) ?? "internal error",
				});
				return json(500, { error: "internal error" });
			}
		},
	});
	listenPort = server.port ?? listenPort;

	const boundHost = server.hostname ?? bind.hostname;
	const boundPort = server.port ?? bind.port;
	return {
		url: `http://${boundHost}:${boundPort}`,
		port: boundPort,
		hostname: boundHost,
		close: async () => {
			refresher?.stop();
			generationGate.close();
			server.stop(true);
		},
	};
}
