import { createHash, randomUUID } from "node:crypto";
import type { SdkFrame } from "./types";

export const REVERSE_HEARTBEAT_MS = 5_000;
export const REVERSE_LEASE_TTL_MS = 15_000;
export const REVERSE_RECLAIM_GRACE_MS = 15_000;
export const MAX_REVERSE_OUTSTANDING = 64;
export const MAX_REVERSE_PAYLOAD_BYTES = 256 * 1024;
/**
 * Matches the raw WebSocket frame ceiling in crates/gjc-sdk/src/server.rs.
 * Reverse responses must fit after their protocol envelope is serialized.
 */
export function assertReverseResponseFrame(frame: SdkFrame): void {
	assertReverseFrameSize(frame);
}

function assertReverseFrameSize(frame: SdkFrame): void {
	const encoded = JSON.stringify(frame);
	if (encoded !== undefined && Buffer.byteLength(encoded) > MAX_REVERSE_PAYLOAD_BYTES)
		throw new ReverseLeaseError("payload_too_large");
}

export class ReverseLeaseError extends Error {
	constructor(
		readonly code:
			| "lease_unavailable"
			| "lease_expired"
			| "provider_lease_conflict"
			| "provider_required"
			| "not_lease_owner"
			| "payload_too_large"
			| "too_many_outstanding"
			| "unknown_request"
			| "idempotency_conflict",
		message: string = code,
	) {
		super(message);
	}
}

export interface ProviderLease {
	leaseId: string;
	connectionId: string;
	capability: string;
	definitions: unknown;
	expiresAt: number;
	graceUntil?: number;
	active: boolean;
}

interface Outstanding {
	connectionId: string;
	capability: string;
	leaseId: string;
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
	onUpdate?: (update: unknown) => void;
}

interface PendingRegistration {
	token: symbol;
	connectionId: string;
	capability: string;
	definitions: unknown;
	leaseId: string;
	fingerprint: string;
	key?: string;
	idempotencyKey?: string;
	expiresAt: number;
	promise?: Promise<ProviderLease>;
	settled: boolean;
	invalidated?: ReverseLeaseError;
	resolve?: (lease: ProviderLease) => void;
	reject?: (error: Error) => void;
}

interface DesiredInstall {
	token: symbol;
	definitions: unknown;
	leaseId: string;
}

export interface ProviderDefinitionRegistration {
	readonly leaseId: string;
	request(
		method: string,
		payload: unknown,
		signal?: AbortSignal,
		onUpdate?: (update: unknown) => void,
	): Promise<unknown>;
}

export interface ReverseLeaseOptions {
	now?: () => number;
	leaseTtlMs?: number;
	sendFrame: (connectionId: string, frame: SdkFrame) => unknown;
	/**
	 * Installs provider definitions for a pending registration. Synchronous work keeps
	 * `registerProvider` synchronous; a returned Promise makes `registerProvider`
	 * return a Promise that settles only after installation (or its failure).
	 */
	installDefinitions?: (
		capability: string,
		definitions: unknown,
		registration: ProviderDefinitionRegistration,
	) => void | Promise<void>;
	onCancel?: (requestId: string, reason: "provider_disconnected" | "lease_released") => void;
	onDefinitionsRemoved?: (capability: string) => void | Promise<void>;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

/** Fingerprint serializer: localeCompare key order, undefined entries dropped, and `"null"` for top-level undefined; not interchangeable with sdk/broker/canonical-json.ts (code-unit order). */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, entry]) => entry !== undefined)
			.sort(([left], [right]) => left.localeCompare(right));
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function registrationFingerprint(capability: string, definitions: unknown, expectedLeaseId?: string): string {
	return createHash("sha256")
		.update(canonicalJson({ capability, definitions, expectedLeaseId: expectedLeaseId ?? null }))
		.digest("hex");
}

/** Session-local directed reverse RPC lease registry. */
export class ReverseLeaseRuntime {
	readonly #now: () => number;
	readonly #leaseTtlMs: number;
	readonly #sendFrame: ReverseLeaseOptions["sendFrame"];
	readonly #installDefinitions?: ReverseLeaseOptions["installDefinitions"];
	readonly #onDefinitionsRemoved?: ReverseLeaseOptions["onDefinitionsRemoved"];
	readonly #onCancel?: ReverseLeaseOptions["onCancel"];
	readonly #leases = new Map<string, ProviderLease>();
	readonly #idempotency = new Map<string, { connectionId: string; fingerprint: string; lease: ProviderLease }>();
	readonly #outstanding = new Map<string, Outstanding>();
	readonly #installedCapabilities = new Set<string>();
	readonly #pending = new Map<string, PendingRegistration>();
	readonly #leaseTokens = new WeakMap<ProviderLease, symbol>();
	readonly #appliedTokens = new Map<string, symbol>();
	readonly #repairing = new Set<string>();
	readonly #removing = new Map<string, Promise<void>>();
	readonly #removalRetryAttempts = new Map<string, number>();
	readonly #removalRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #sweepTimer: ReturnType<typeof setInterval>;
	#disposing = false;
	#disposalGeneration = 0;

	constructor(options: ReverseLeaseOptions) {
		this.#now = options.now ?? Date.now;
		this.#leaseTtlMs = options.leaseTtlMs ?? REVERSE_LEASE_TTL_MS;
		this.#sendFrame = options.sendFrame;
		this.#installDefinitions = options.installDefinitions;
		this.#onDefinitionsRemoved = options.onDefinitionsRemoved;
		this.#onCancel = options.onCancel;
		this.#sweepTimer = setInterval(() => this.#expireStaleLeases(), Math.max(1, this.#leaseTtlMs / 3));
		this.#sweepTimer.unref?.();
	}

	/**
	 * Registers a provider lease for `capability` and installs its definitions.
	 *
	 * The return type is explicit: synchronous installers return `ProviderLease`, while
	 * asynchronous installers return `Promise<ProviderLease>`. Callers must handle both
	 * (for example with `await`) and must not assume synchronous lease access when an
	 * installer can be asynchronous. A rejected installation registers no lease.
	 */
	registerProvider(
		connectionId: string,
		capability: string,
		definitions: unknown,
		expectedLeaseId?: string,
		idempotencyKey?: string,
	): ProviderLease | Promise<ProviderLease> {
		if (this.#disposing) throw new Error("reverse runtime is disposing");
		const key = `${connectionId}\u0000${idempotencyKey ?? ""}`;
		const fingerprint = registrationFingerprint(capability, definitions, expectedLeaseId);
		const replay = idempotencyKey ? this.#idempotency.get(key) : undefined;
		if (replay) {
			if (replay.fingerprint !== fingerprint) throw new ReverseLeaseError("idempotency_conflict");
			const current = this.#leases.get(capability);
			if (replay.lease === current && current?.active && current.expiresAt > this.#now()) return { ...replay.lease };
		}
		const pending = this.#pending.get(capability);
		if (pending) {
			if (pending.expiresAt <= this.#now()) {
				this.#invalidatePending(
					pending,
					new ReverseLeaseError("lease_expired", `provider registration for ${capability} expired`),
				);
			} else {
				if (
					pending.connectionId === connectionId &&
					idempotencyKey !== undefined &&
					pending.idempotencyKey === idempotencyKey
				) {
					if (pending.fingerprint !== fingerprint) throw new ReverseLeaseError("idempotency_conflict");
					if (pending.promise) return pending.promise;
				}
				throw new ReverseLeaseError("provider_lease_conflict");
			}
		}
		const now = this.#now();
		const existing = this.#leases.get(capability);
		if (existing && existing.expiresAt <= now) this.#removeDefinitions(existing.capability);
		const pendingHandoff = existing?.active === false && existing.expiresAt > now;
		if (pendingHandoff) {
			if (existing!.connectionId !== connectionId || existing!.leaseId !== expectedLeaseId)
				throw new ReverseLeaseError("provider_lease_conflict");
			return this.#beginRegistration(
				{
					connectionId,
					capability,
					definitions,
					leaseId: existing!.leaseId,
					fingerprint,
					key,
					idempotencyKey,
					now,
				},
				() => {
					const lease: ProviderLease = {
						leaseId: existing!.leaseId,
						connectionId,
						capability,
						definitions,
						expiresAt: now + this.#leaseTtlMs,
						active: true,
					};
					this.#leases.set(capability, lease);
					if (idempotencyKey) this.#idempotency.set(key, { connectionId, fingerprint, lease });
					return lease;
				},
			);
		}
		const reclaiming =
			existing?.leaseId === expectedLeaseId && existing?.graceUntil !== undefined && now <= existing.graceUntil;
		const refreshing =
			existing?.active !== false && existing?.connectionId === connectionId && existing.expiresAt > now;
		if (existing && !reclaiming && !refreshing && existing.connectionId !== connectionId && existing.expiresAt > now)
			throw new ReverseLeaseError("provider_lease_conflict");
		if (refreshing && canonicalJson(existing!.definitions) === canonicalJson(definitions)) {
			existing!.expiresAt = now + this.#leaseTtlMs;
			existing!.graceUntil = undefined;
			existing!.active = true;
			if (idempotencyKey) this.#idempotency.set(key, { connectionId, fingerprint, lease: existing! });
			return { ...existing! };
		}
		const leaseId = reclaiming || refreshing ? existing!.leaseId : randomUUID();
		return this.#beginRegistration(
			{
				connectionId,
				capability,
				definitions,
				leaseId,
				fingerprint,
				key,
				idempotencyKey,
				now,
			},
			() => {
				const lease: ProviderLease = {
					leaseId,
					connectionId,
					capability,
					definitions,
					expiresAt: now + this.#leaseTtlMs,
					active: true,
				};
				this.#leases.set(capability, lease);
				if (idempotencyKey) this.#idempotency.set(key, { connectionId, fingerprint, lease });
				return lease;
			},
		);
	}

	heartbeat(connectionId: string, leaseId: string): ProviderLease {
		const lease = this.#owner(connectionId, leaseId);
		if (lease.expiresAt <= this.#now()) {
			this.#invalidatePendingForCapability(
				lease.capability,
				new ReverseLeaseError("lease_expired", `provider registration for ${lease.capability} expired`),
			);
			this.#removeDefinitions(lease.capability);
			throw new ReverseLeaseError("lease_expired");
		}
		lease.expiresAt = this.#now() + this.#leaseTtlMs;
		lease.graceUntil = undefined;
		return { ...lease };
	}

	/**
	 * Releases a lease and removes its definitions. Returns `Promise<ProviderLease>` when
	 * definition removal is asynchronous, so callers must await both return shapes before
	 * treating removal as complete.
	 */
	release(connectionId: string, leaseId: string, handoffTo?: string): ProviderLease | Promise<ProviderLease> {
		const lease = this.#owner(connectionId, leaseId);
		this.#invalidatePendingForCapability(
			lease.capability,
			new ReverseLeaseError("not_lease_owner", `provider lease for ${lease.capability} was released`),
		);
		this.#cancelForConnection(connectionId, "lease_released");
		let released: ProviderLease;
		if (handoffTo) {
			lease.connectionId = handoffTo;
			lease.expiresAt = this.#now() + REVERSE_RECLAIM_GRACE_MS;
			lease.graceUntil = undefined;
			lease.active = false;
			released = { ...lease };
		} else {
			this.#leases.delete(lease.capability);
			released = { ...lease };
		}
		const removal = this.#removeDefinitions(lease.capability);
		if (isPromiseLike(removal)) return Promise.resolve(removal).then(() => released);
		return released;
	}

	/**
	 * Invalidates a connection's pending registrations and leases. Returns a Promise when
	 * any asynchronous definition removal must be awaited.
	 */
	disconnect(connectionId: string): void | Promise<void> {
		const now = this.#now();
		for (const [key, entry] of this.#idempotency) {
			if (entry.connectionId === connectionId) this.#idempotency.delete(key);
		}
		for (const pending of [...this.#pending.values()])
			if (pending.connectionId === connectionId)
				this.#invalidatePending(
					pending,
					new ReverseLeaseError(
						"not_lease_owner",
						`provider connection disconnected during ${pending.capability} registration`,
					),
				);
		const removals: Promise<void>[] = [];
		for (const lease of this.#leases.values())
			if (lease.connectionId === connectionId) {
				lease.expiresAt = now;
				lease.graceUntil = now + REVERSE_RECLAIM_GRACE_MS;
				const result = this.#removeDefinitions(lease.capability);
				if (isPromiseLike(result)) removals.push(Promise.resolve(result));
			}
		this.#cancelForConnection(connectionId, "provider_disconnected");
		if (removals.length > 0) return Promise.all(removals).then(() => undefined);
	}

	request(
		capability: string,
		method: string,
		payload: unknown,
		signal?: AbortSignal,
		onUpdate?: (update: unknown) => void,
	): Promise<unknown> {
		if (this.#disposing) throw new Error("reverse runtime is disposing");
		this.#assertPayload(payload);
		const lease = this.#liveLease(capability);
		if (!lease) {
			if (this.#pending.has(capability)) throw new ReverseLeaseError("lease_unavailable");
			const reservation = this.#leases.get(capability);
			if (reservation?.active === false && reservation.expiresAt > this.#now())
				throw new ReverseLeaseError("lease_unavailable");
			throw new ReverseLeaseError("provider_required");
		}
		return this.#issueRequest(lease, capability, method, payload, signal, onUpdate);
	}

	#requestForGeneration(
		capability: string,
		token: symbol,
		method: string,
		payload: unknown,
		signal?: AbortSignal,
		onUpdate?: (update: unknown) => void,
	): Promise<unknown> {
		if (this.#disposing) throw new Error("reverse runtime is disposing");
		this.#assertPayload(payload);
		const lease = this.#liveLease(capability);
		if (!lease) {
			if (this.#pending.has(capability)) throw new ReverseLeaseError("lease_unavailable");
			const reservation = this.#leases.get(capability);
			if (reservation?.active === false && reservation.expiresAt > this.#now())
				throw new ReverseLeaseError("lease_unavailable");
			throw new ReverseLeaseError("provider_required");
		}
		if (this.#leaseTokens.get(lease) !== token)
			throw new ReverseLeaseError("not_lease_owner", `provider lease for ${capability} was replaced`);
		return this.#issueRequest(lease, capability, method, payload, signal, onUpdate);
	}

	#issueRequest(
		lease: ProviderLease,
		capability: string,
		method: string,
		payload: unknown,
		signal?: AbortSignal,
		onUpdate?: (update: unknown) => void,
	): Promise<unknown> {
		if (signal?.aborted)
			return Promise.reject(Object.assign(new Error("request_cancelled"), { name: "request_cancelled" }));
		if (this.#outstanding.size >= MAX_REVERSE_OUTSTANDING) throw new ReverseLeaseError("too_many_outstanding");
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const outstanding: Outstanding = {
				connectionId: lease.connectionId,
				capability,
				leaseId: lease.leaseId,
				resolve,
				reject,
				...(signal ? { signal } : {}),
				...(onUpdate ? { onUpdate } : {}),
			};
			this.#outstanding.set(id, outstanding);
			if (signal) {
				outstanding.onAbort = () => {
					if (this.#takeOutstanding(id) !== outstanding) return;
					try {
						const cancellation = this.#sendFrame(lease.connectionId, {
							type: "reverse_cancel",
							id,
							connectionId: lease.connectionId,
							leaseId: lease.leaseId,
						});
						void Promise.resolve(cancellation).catch(() => {});
					} catch {
						// Cancellation is best effort; the caller is already settled locally.
					}
					reject(Object.assign(new Error("request_cancelled"), { name: "request_cancelled" }));
				};
				signal.addEventListener("abort", outstanding.onAbort, { once: true });
				if (signal.aborted) {
					outstanding.onAbort();
					return;
				}
			}
			let delivery: unknown;
			try {
				delivery = this.#sendFrame(lease.connectionId, {
					type: "reverse_request",
					id,
					capability,
					connectionId: lease.connectionId,
					leaseId: lease.leaseId,
					payload: { method, payload },
				});
			} catch (error) {
				this.#takeOutstanding(id);
				reject(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			Promise.resolve(delivery).catch(error => {
				if (this.#takeOutstanding(id) !== outstanding) return;
				reject(error instanceof Error ? error : new Error(String(error)));
			});
		});
	}

	respond(
		connectionId: string,
		id: string,
		leaseId: string,
		result: unknown,
		error?: { code: string; message: string },
	): void {
		this.#assertResponseFrame(connectionId, id, leaseId, result, error);
		const request = this.#outstanding.get(id);
		if (!request) throw new ReverseLeaseError("unknown_request");
		if (request.connectionId !== connectionId || request.leaseId !== leaseId)
			throw new ReverseLeaseError("not_lease_owner");
		this.#takeOutstanding(id);
		if (error) {
			const rejection = new Error(error.message) as Error & { code: string };
			rejection.name = error.code;
			rejection.code = error.code;
			request.reject(rejection);
		} else request.resolve(result);
	}

	update(connectionId: string, id: string, leaseId: string, update: unknown): void {
		assertReverseFrameSize({ type: "reverse_update", id, connectionId, leaseId, update });
		const request = this.#outstanding.get(id);
		if (!request) throw new ReverseLeaseError("unknown_request");
		if (request.connectionId !== connectionId || request.leaseId !== leaseId)
			throw new ReverseLeaseError("not_lease_owner");
		try {
			request.onUpdate?.(update);
		} catch {
			// Progress delivery is best-effort and must never fail the invoke request.
		}
	}

	getLease(capability: string): ProviderLease | undefined {
		const lease = this.#liveLease(capability);
		return lease && { ...lease };
	}

	/** Installed definitions are observable only while their provider lease is live. */
	getInstalledDefinitions(capability: string): unknown | undefined {
		return this.#liveLease(capability)?.definitions;
	}

	/** Returns a Promise when asynchronous definition removal must be awaited. */
	dispose(): void | Promise<void> {
		if (this.#disposing) return;
		this.#disposing = true;
		this.#disposalGeneration += 1;
		clearInterval(this.#sweepTimer);
		const outstanding = [...this.#outstanding.entries()];
		const installedCapabilities = [...this.#installedCapabilities];
		const pendingRegistrations = [...this.#pending.values()];
		this.#outstanding.clear();
		this.#installedCapabilities.clear();
		this.#leases.clear();
		this.#idempotency.clear();
		this.#pending.clear();
		this.#appliedTokens.clear();
		this.#repairing.clear();
		this.#removing.clear();
		for (const timer of this.#removalRetryTimers.values()) clearTimeout(timer);
		this.#removalRetryTimers.clear();
		this.#removalRetryAttempts.clear();
		for (const pending of pendingRegistrations)
			this.#invalidatePending(pending, new ReverseLeaseError("lease_unavailable", "reverse runtime is disposing"));
		for (const request of outstanding.map(([, request]) => request))
			if (request.signal && request.onAbort) request.signal.removeEventListener("abort", request.onAbort);
		for (const [id, request] of outstanding) {
			request.reject(new Error("request_cancelled"));
			try {
				this.#onCancel?.(id, "lease_released");
			} catch {}
		}
		const removals: Promise<void>[] = [];
		for (const capability of installedCapabilities) {
			try {
				const removed = this.#onDefinitionsRemoved?.(capability);
				if (isPromiseLike(removed))
					removals.push(
						Promise.resolve(removed).then(
							() => undefined,
							() => undefined,
						),
					);
			} catch {}
		}
		this.#disposing = false;
		if (removals.length > 0) return Promise.all(removals).then(() => undefined);
	}

	#owner(connectionId: string, leaseId: string): ProviderLease {
		const lease = [...this.#leases.values()].find(candidate => candidate.leaseId === leaseId);
		if (!lease?.active || lease.connectionId !== connectionId) throw new ReverseLeaseError("not_lease_owner");
		return lease;
	}
	#liveLease(capability: string): ProviderLease | undefined {
		const lease = this.#leases.get(capability);
		if (!lease?.active || lease.expiresAt <= this.#now()) {
			if (lease?.expiresAt !== undefined && lease.expiresAt <= this.#now()) {
				this.#invalidatePendingForCapability(
					capability,
					new ReverseLeaseError("lease_expired", `provider registration for ${capability} expired`),
				);
				this.#removeDefinitions(capability);
			}
			return undefined;
		}
		return lease;
	}
	#expireStaleLeases(): void {
		const now = this.#now();
		for (const lease of this.#leases.values())
			if (lease.expiresAt <= now) {
				this.#invalidatePendingForCapability(
					lease.capability,
					new ReverseLeaseError("lease_expired", `provider registration for ${lease.capability} expired`),
				);
				this.#removeDefinitions(lease.capability);
			}
		for (const pending of [...this.#pending.values()])
			if (pending.expiresAt <= now)
				this.#invalidatePending(
					pending,
					new ReverseLeaseError("lease_expired", `provider registration for ${pending.capability} expired`),
				);
		for (const capability of [...this.#installedCapabilities]) {
			if (this.#removing.has(capability) || this.#desiredFor(capability)) continue;
			void this.#removeDefinitions(capability);
		}
	}
	#cancelForConnection(connectionId: string, reason: "provider_disconnected" | "lease_released"): void {
		for (const [id, request] of this.#outstanding)
			if (request.connectionId === connectionId) {
				this.#takeOutstanding(id);
				request.reject(new Error("request_cancelled"));
				this.#onCancel?.(id, reason);
			}
	}
	#takeOutstanding(id: string): Outstanding | undefined {
		const request = this.#outstanding.get(id);
		if (!request) return undefined;
		this.#outstanding.delete(id);
		if (request.signal && request.onAbort) request.signal.removeEventListener("abort", request.onAbort);
		return request;
	}
	#beginRegistration(
		input: {
			connectionId: string;
			capability: string;
			definitions: unknown;
			leaseId: string;
			fingerprint: string;
			key?: string;
			idempotencyKey?: string;
			now: number;
		},
		commit: () => ProviderLease,
	): ProviderLease | Promise<ProviderLease> {
		const pending: PendingRegistration = {
			token: Symbol(input.capability),
			connectionId: input.connectionId,
			capability: input.capability,
			definitions: input.definitions,
			leaseId: input.leaseId,
			fingerprint: input.fingerprint,
			...(input.key !== undefined ? { key: input.key } : {}),
			...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
			expiresAt: input.now + this.#leaseTtlMs,
			settled: false,
		};
		this.#pending.set(input.capability, pending);
		let installed: void | Promise<void>;
		try {
			installed = this.#installDefinitionsFor(input.capability, input.definitions, input.leaseId, pending.token);
		} catch (error) {
			if (this.#pending.get(input.capability) === pending) this.#pending.delete(input.capability);
			this.#reconcileApplied(input.capability);
			throw error;
		}
		if (installed && typeof (installed as PromiseLike<void>).then === "function") {
			const deferred = Promise.withResolvers<ProviderLease>();
			pending.promise = deferred.promise;
			pending.resolve = deferred.resolve;
			pending.reject = deferred.reject;
			Promise.resolve(installed).then(
				() => {
					this.#appliedTokens.set(input.capability, pending.token);
					if (this.#pending.get(input.capability) !== pending) {
						if (!pending.settled) {
							pending.settled = true;
							pending.reject?.(pending.invalidated ?? new ReverseLeaseError("not_lease_owner"));
						}
						this.#reconcileApplied(input.capability);
						return;
					}
					this.#pending.delete(input.capability);
					const lease = commit();
					this.#leaseTokens.set(lease, pending.token);
					pending.settled = true;
					pending.resolve?.({ ...lease });
				},
				(error: unknown) => {
					if (this.#pending.get(input.capability) === pending) {
						this.#pending.delete(input.capability);
						this.#reconcileApplied(input.capability);
					}
					if (!pending.settled) {
						pending.settled = true;
						pending.reject?.(error instanceof Error ? error : new Error(String(error)));
					}
				},
			);
			return deferred.promise;
		}
		this.#appliedTokens.set(input.capability, pending.token);
		if (this.#pending.get(input.capability) !== pending) {
			this.#reconcileApplied(input.capability);
			throw pending.invalidated ?? new ReverseLeaseError("not_lease_owner");
		}
		this.#pending.delete(input.capability);
		const lease = commit();
		this.#leaseTokens.set(lease, pending.token);
		return { ...lease };
	}
	#invalidatePending(pending: PendingRegistration, error: ReverseLeaseError): void {
		if (!pending.invalidated) pending.invalidated = error;
		if (this.#pending.get(pending.capability) === pending) this.#pending.delete(pending.capability);
		if (!pending.settled) {
			pending.settled = true;
			pending.reject?.(error);
		}
	}
	#invalidatePendingForCapability(capability: string, error: ReverseLeaseError): void {
		const pending = this.#pending.get(capability);
		if (pending) this.#invalidatePending(pending, error);
	}
	#desiredFor(capability: string): DesiredInstall | undefined {
		const pending = this.#pending.get(capability);
		if (pending) return { token: pending.token, definitions: pending.definitions, leaseId: pending.leaseId };
		const lease = this.#leases.get(capability);
		if (lease?.active && lease.expiresAt > this.#now()) {
			let token = this.#leaseTokens.get(lease);
			if (!token) {
				token = Symbol(capability);
				this.#leaseTokens.set(lease, token);
			}
			return { token, definitions: lease.definitions, leaseId: lease.leaseId };
		}
		return undefined;
	}
	#reconcileApplied(capability: string): void {
		if (this.#repairing.has(capability)) return;
		const desired = this.#desiredFor(capability);
		if (!desired) {
			this.#appliedTokens.delete(capability);
			try {
				this.#removeDefinitions(capability);
			} catch {}
			return;
		}
		if (this.#appliedTokens.get(capability) === desired.token) return;
		this.#repairing.add(capability);
		let installed: void | Promise<void>;
		try {
			installed = this.#installDefinitionsFor(capability, desired.definitions, desired.leaseId, desired.token);
		} catch {
			this.#repairing.delete(capability);
			this.#appliedTokens.delete(capability);
			try {
				this.#removeDefinitions(capability);
			} catch {}
			return;
		}
		if (installed && typeof (installed as PromiseLike<void>).then === "function") {
			Promise.resolve(installed).then(
				() => {
					this.#repairing.delete(capability);
					this.#appliedTokens.set(capability, desired.token);
					const current = this.#desiredFor(capability);
					if (!current) {
						this.#appliedTokens.delete(capability);
						try {
							this.#removeDefinitions(capability);
						} catch {}
					} else if (current.token !== desired.token) {
						this.#reconcileApplied(capability);
					}
				},
				() => {
					this.#repairing.delete(capability);
					this.#appliedTokens.delete(capability);
					try {
						this.#removeDefinitions(capability);
					} catch {}
				},
			);
		} else {
			this.#repairing.delete(capability);
			this.#appliedTokens.set(capability, desired.token);
			const current = this.#desiredFor(capability);
			if (!current) {
				this.#appliedTokens.delete(capability);
				try {
					this.#removeDefinitions(capability);
				} catch {}
			} else if (current.token !== desired.token) {
				this.#reconcileApplied(capability);
			}
		}
	}
	#installDefinitionsFor(
		capability: string,
		definitions: unknown,
		leaseId: string,
		token: symbol,
	): void | Promise<void> {
		const removing = this.#removing.get(capability);
		if (removing) return removing.then(() => this.#installDefinitionsNow(capability, definitions, leaseId, token));
		return this.#installDefinitionsNow(capability, definitions, leaseId, token);
	}
	#installDefinitionsNow(
		capability: string,
		definitions: unknown,
		leaseId: string,
		token: symbol,
	): void | Promise<void> {
		const registration: ProviderDefinitionRegistration = {
			leaseId,
			request: (method, payload, signal, onUpdate) =>
				this.#requestForGeneration(capability, token, method, payload, signal, onUpdate),
		};
		const installed = this.#installDefinitions?.(capability, definitions, registration);
		if (isPromiseLike(installed)) {
			return Promise.resolve(installed).then(() => {
				this.#installedCapabilities.add(capability);
			});
		}
		this.#installedCapabilities.add(capability);
	}
	#removeDefinitions(capability: string): void | Promise<void> {
		this.#appliedTokens.delete(capability);
		const removing = this.#removing.get(capability);
		if (removing) return removing;
		if (!this.#installedCapabilities.has(capability)) return;
		const pendingTimer = this.#removalRetryTimers.get(capability);
		if (pendingTimer) {
			clearTimeout(pendingTimer);
			this.#removalRetryTimers.delete(capability);
		}
		const disposalGeneration = this.#disposalGeneration;
		this.#installedCapabilities.delete(capability);
		let removed: unknown;
		try {
			removed = this.#onDefinitionsRemoved?.(capability);
		} catch {
			if (this.#disposalGeneration === disposalGeneration) this.#handleRemovalFailure(capability);
			return;
		}
		if (isPromiseLike(removed)) {
			let tracked: Promise<void>;
			tracked = Promise.resolve(removed).then(
				() => {
					if (this.#removing.get(capability) === tracked) this.#removing.delete(capability);
					this.#removalRetryAttempts.delete(capability);
				},
				() => {
					if (this.#removing.get(capability) === tracked) this.#removing.delete(capability);
					if (this.#disposalGeneration === disposalGeneration) this.#handleRemovalFailure(capability);
				},
			);
			this.#removing.set(capability, tracked);
			return tracked;
		}
		this.#removalRetryAttempts.delete(capability);
	}
	#handleRemovalFailure(capability: string): void {
		if (this.#disposing) return;
		if (this.#appliedTokens.has(capability) || this.#installedCapabilities.has(capability)) return;
		// The old definitions may still be installed in the session even while a
		// successor is pending; retain the cleanup debt until replacement succeeds
		// or removal is retried after the successor fails.
		this.#installedCapabilities.add(capability);
		this.#scheduleRemovalRetry(capability);
	}
	#scheduleRemovalRetry(capability: string): void {
		if (this.#disposing || this.#removalRetryTimers.has(capability)) return;
		const attempts = (this.#removalRetryAttempts.get(capability) ?? 0) + 1;
		this.#removalRetryAttempts.set(capability, attempts);
		const delay = Math.min(this.#leaseTtlMs, 10 * 2 ** Math.min(attempts - 1, 10));
		const timer = setTimeout(() => {
			this.#removalRetryTimers.delete(capability);
			if (this.#disposing || !this.#installedCapabilities.has(capability) || this.#desiredFor(capability)) return;
			const result = this.#removeDefinitions(capability);
			if (isPromiseLike(result)) void Promise.resolve(result).catch(() => {});
		}, delay);
		timer.unref?.();
		this.#removalRetryTimers.set(capability, timer);
	}
	#assertResponseFrame(
		connectionId: string,
		id: string,
		leaseId: string,
		result: unknown,
		error?: { code: string; message: string },
	): void {
		assertReverseResponseFrame(
			error
				? { type: "reverse_response", id, connectionId, leaseId, ok: false, error }
				: { type: "reverse_response", id, connectionId, leaseId, ok: true, result },
		);
	}
	#assertPayload(payload: unknown): void {
		const encoded = JSON.stringify(payload);
		if (encoded !== undefined && Buffer.byteLength(encoded) > MAX_REVERSE_PAYLOAD_BYTES)
			throw new ReverseLeaseError("payload_too_large");
	}
}
