/**
 * Client-side {@link AuthCredentialStore} that mirrors a remote broker's
 * snapshot. Refresh tokens never leave the broker; mutating methods (`replace*`,
 * `upsert*`, `delete*ForProvider`) throw because login flows are server-side.
 *
 * Cache (`getCache`/`setCache`/`cleanExpiredCache`) is in-memory and ephemeral —
 * usage reports cache TTL is 5 minutes per credential, so durability across
 * runs isn't required.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { getConfigRootDir, isEnoent, logger } from "@gajae-code/utils";
import {
	type AuthCredential,
	type AuthCredentialIfAbsentResult,
	type AuthCredentialSnapshotEntry,
	type AuthCredentialStore,
	assertMCPOAuthBindingTransportAdmitted,
	type CachedCredentialHealth,
	type CachedUsagePresentation,
	type CredentialDispatchTicket,
	CredentialImportUnsupportedError,
	type CredentialInventoryRecord,
	type CredentialOriginTransition,
	formatOAuthIdentityLabel,
	type MCPOAuthRefreshClient,
	type OAuthCredential,
	ORIGIN_QUARANTINE_CACHE_PREFIX,
	REMOTE_REFRESH_SENTINEL,
	type SafeUsageReport,
	type SnapshotCredential,
	type StoredAuthCredential,
	type UsageRefusal,
	usageRefusalToken,
} from "../auth-storage";
import type { Provider } from "../types";
import type { UsageReport } from "../usage";
import { resolveOAuthStorageProvider } from "../utils/oauth";
import type { OAuthCredentials } from "../utils/oauth/types";
import {
	type AuthBrokerClient,
	AuthBrokerCredentialMetadataUnsupportedError,
	AuthBrokerError,
	AuthBrokerOriginBindingUnsupportedError,
	AuthBrokerStreamUnsupportedError,
} from "./client";
import {
	brokerLocalInferenceCredentialError,
	isBrokerRestrictedLocalInferenceCredential,
} from "./local-inference-credentials";
import { cleanReason } from "./redact";
import {
	type CredentialIfAbsentUploadResponse,
	type CredentialMetadataRecord,
	type CredentialReadbackResponse,
	DEFAULT_REFRESH_SKEW_MS,
	type RefresherSchedule,
	type SnapshotEntry,
	type SnapshotResponse,
	type SnapshotStreamEvent,
	type UsageResponse,
} from "./types";
import { type StoredUsageRefusal, UsageRefusalStore } from "./usage-refusal-store";

export type CredentialInventoryMetadataCapability = "pending" | "supported" | "unsupported" | "mismatch" | "failed";

export interface CachedInventoryNotice {
	status: Exclude<CredentialInventoryMetadataCapability, "supported">;
	reason: string;
	generation?: number;
}

export interface CredentialInventoryMetadataState {
	capability: CredentialInventoryMetadataCapability;
	generation: number;
	records: readonly CredentialInventoryRecord[];
	notice?: CachedInventoryNotice;
}

/**
 * A broker accepted a credential upload but serves none of the provider's rows
 * back, as a broker whose version pauses the provider does: the login would be
 * gone on the next snapshot. {@link HybridAuthCredentialStore} catches it and
 * keeps the login in the local `agent.db` instead.
 */
export class AuthBrokerUnservedProviderError extends Error {
	readonly provider: string;
	readonly unservedEntries?: readonly AuthCredentialSnapshotEntry[];
	constructor(provider: string, unservedEntries?: readonly AuthCredentialSnapshotEntry[]) {
		super(`The auth broker stored the ${provider} credential but does not serve it back`);
		this.name = "AuthBrokerUnservedProviderError";
		this.provider = provider;
		this.unservedEntries = unservedEntries;
	}
}

/**
 * A mutation receipt or legacy acknowledgment could not be bound to the broker
 * incarnation and row provenance that handled the mutation. The upload outcome
 * is unresolved, so callers must retain their durable upload intent instead of
 * treating the mutation as served or committing a local fallback.
 */
export class AuthBrokerReceiptAuthorityError extends AuthBrokerError {
	readonly provider: string;
	constructor(provider: string, message: string) {
		super(message);
		this.name = "AuthBrokerReceiptAuthorityError";
		this.provider = provider;
	}
}

function snapshotEntryMatchesReceipt(
	served: AuthCredentialSnapshotEntry,
	receipt: AuthCredentialSnapshotEntry,
): boolean {
	return (
		served.id === receipt.id &&
		served.provider === receipt.provider &&
		served.identityKey === receipt.identityKey &&
		isDeepStrictEqual(served.credential, receipt.credential)
	);
}

function snapshotCredentialMatchesExpected(actual: SnapshotCredential, expected: AuthCredential): boolean {
	if (expected.type === "api_key") {
		return actual.type === "api_key" && actual.key === expected.key && actual.origin === expected.origin;
	}
	if (actual.type !== "oauth") return false;
	const {
		type: _expectedType,
		refresh: _expectedRefresh,
		dpopKey: _dpopKey,
		dpopNonce: _dpopNonce,
		...expectedRest
	} = expected;
	const { type: _actualType, refresh: _actualRefresh, ...actualRest } = actual;
	return isDeepStrictEqual(JSON.parse(JSON.stringify(expectedRest)), JSON.parse(JSON.stringify(actualRest)));
}

/**
 * Client-side TTL for the aggregate `/v1/usage` response. Set below the
 * broker server's own 30s usage cache so we typically pick up the broker's
 * cached value instead of re-walking the network — but high enough to absorb
 * the parallel fan-out from `#rankOAuthSelections` into a single round-trip.
 */
const USAGE_CACHE_TTL_MS = 15_000;
const WAIT_THRESHOLD_MS = 1_000;
const MAX_WAIT_MS = 5_000;
const BACKGROUND_WAIT_MS = 30_000;
const BACKGROUND_BACKOFF_INITIAL_MS = 500;
const BACKGROUND_BACKOFF_MAX_MS = 30_000;

function epochRank(epoch: string): number | undefined {
	const match = /^(\d+)-/.exec(epoch);
	return match ? Number(match[1]) : undefined;
}
const PRESENTATION_FRESH_MS = 5 * 60_000;
const PRESENTATION_RETENTION_MS = 24 * 60 * 60_000;
const PRESENTATION_SIDECAR_VERSION = 1;
/**
 * Default location of the redacted presentation sidecar.
 *
 * Derived when a store is constructed, never at import time: the trusted
 * config root is call-time state (#4761, #4772), so an import-time constant
 * keeps pointing at the home that was in effect when this module first loaded
 * and a process can read and write one logical profile through two different
 * roots (#4786).
 */
function defaultPresentationSidecarPath(): string {
	return path.join(getConfigRootDir(), "auth-broker-presentations.json");
}

function emptySnapshot(): SnapshotResponse {
	return {
		generation: 0,
		generatedAt: 0,
		serverNowMs: 0,
		refresher: {
			enabled: false,
			intervalMs: 0,
			skewMs: 0,
			nextSweepInMs: Number.MAX_SAFE_INTEGER,
		},
		credentials: [],
	};
}

/** Only emitted when the entire store operation has not mutated broker state. */
export class AuthBrokerMutationRejectedError extends AuthBrokerError {}

async function rejectBeforeMutation<T>(request: Promise<T>, provider: string): Promise<T> {
	try {
		return await request;
	} catch (error) {
		if (error instanceof AuthBrokerError && error.code === "provider_unserved") {
			throw new AuthBrokerUnservedProviderError(provider);
		}
		if (error instanceof AuthBrokerError && error.rejectedBeforeMutation) {
			throw new AuthBrokerMutationRejectedError(error.message, {
				status: error.status,
				code: error.code,
				cause: error,
			});
		}
		throw error;
	}
}

/**
 * Legacy brokers (and stale mixed-version snapshots) may still include local
 * inference keys that must stay client-local. Strip them at every ingestion
 * boundary before they become visible to credential lookup.
 */
function sanitizeSnapshotForClient(snapshot: SnapshotResponse): SnapshotResponse {
	const credentials = snapshot.credentials.filter(
		entry => !isBrokerRestrictedLocalInferenceCredential(entry.provider, entry.credential),
	);
	return credentials.length === snapshot.credentials.length ? snapshot : { ...snapshot, credentials };
}

interface CacheEntry {
	value: string;
	expiresAtSec: number;
}

interface UsageCacheEntry extends Pick<UsageResponse, "reports" | "denied"> {
	fetchedAt: number;
}

interface PersistedPresentation {
	credentialId: number;
	provider: string;
	identityDigest: string;
	health?: {
		v: 1;
		status: "ok" | "failed" | "unverifiable";
		reason: string | null;
		checkedAt?: number;
		retainUntil: number;
	};
	/** `acceptedAfterRefusal`: `deniedAt` of the refusal known when this client accepted this report. */
	usage?: CachedUsagePresentation & { acceptedAfterRefusal?: number };
}

interface PresentationSidecarFile {
	version: 1;
	authorities: Record<string, Record<string, PersistedPresentation>>;
	sourceHealth?: Record<string, Record<string, CacheEntry>>;
	sourceUsage?: Record<string, Record<string, CacheEntry>>;
	originQuarantine?: Record<string, Record<string, CacheEntry>>;
}

const SOURCE_HEALTH_CACHE_PREFIX = "account_health:v1:source:";
/** Credentialless source usage (for example the `agy` CLI); AuthStorage writes it already redacted. */
const SOURCE_USAGE_CACHE_PREFIX = "account_usage:v1:source:";

function presentationRecordKey(provider: string, identityDigest: string): string {
	return `${provider}\u0000${identityDigest}`;
}

function safePresentationReason(value: unknown): string | null {
	return cleanReason(value) ?? null;
}

export interface RemoteAuthCredentialStoreOptions {
	client: AuthBrokerClient;
	/**
	 * Initial snapshot. When omitted, callers must call
	 * {@link RemoteAuthCredentialStore.refreshSnapshot} before the first read.
	 */
	initialSnapshot?: SnapshotResponse;
	/**
	 * Subscribe to the broker's SSE snapshot stream when available. Falls back
	 * to long-poll permanently when the broker returns 404. Default `true`.
	 */
	streamSnapshots?: boolean;
	/** Override the local redacted presentation sidecar path (primarily for tests). */
	presentationPath?: string;
}

export class RemoteAuthCredentialStore implements AuthCredentialStore {
	readonly #client: AuthBrokerClient;
	readonly #streamSnapshots: boolean;
	#snapshot: SnapshotResponse = emptySnapshot();
	#snapshotReceivedAt = Date.now();
	#generation = 0;
	#epoch?: string;
	#incarnation?: string;
	#retiredEpochs = new Set<string>();
	#snapshotAuthorityTail: Promise<void> = Promise.resolve();
	#snapshotListeners = new Set<() => void>();
	#backgroundAbort = new AbortController();
	#cache: Map<string, CacheEntry> = new Map();
	#usageCache?: UsageCacheEntry;
	#usageInflight?: Promise<UsageReport[] | null>;
	#scopedUsageCache = new Map<Provider, UsageCacheEntry>();
	#scopedUsageInflight = new Map<Provider, Promise<UsageReport[] | null>>();
	#scopedUsageFailures = new Map<Provider, number>();
	#usageCacheEpoch = 0;
	#inventoryMetadata = new Map<number, CredentialMetadataRecord>();
	#inventoryMetadataGeneration = -1;
	#inventoryState: CredentialInventoryMetadataState = {
		capability: "pending",
		generation: 0,
		records: [],
		notice: { status: "pending", reason: "credential metadata sync pending", generation: 0 },
	};
	#inventorySyncInflight?: Promise<Readonly<CredentialInventoryMetadataState>>;
	#inventoryMetadataUnsupported = false;
	#usagePresentations = new Map<number, CachedUsagePresentation>();
	readonly #presentationPath: string;
	readonly #presentationAuthority: string;
	#persistedPresentations = new Map<string, PersistedPresentation>();
	readonly #usageRefusals: UsageRefusalStore;
	#sidecarAuthorities: Record<string, Record<string, PersistedPresentation>> = {};
	#persistedSourceHealth: Record<string, Record<string, CacheEntry>> = {};
	#persistedSourceUsage: Record<string, Record<string, CacheEntry>> = {};
	#persistedOriginQuarantine: Record<string, Record<string, CacheEntry>> = {};
	#presentationReady: Promise<void>;
	#presentationWriteChain: Promise<void> = Promise.resolve();
	#closed = false;
	/**
	 * `true` once the SSE consumer received its first frame and hasn't dropped
	 * since. Writes consult this to suppress the otherwise-mandatory
	 * `refreshSnapshot()` follow-up — the stream will deliver the new
	 * generation without an extra GET.
	 */
	#streamingActive = false;
	/** Latched once the broker has answered 404 — never try the stream again. */
	#streamingUnsupported = false;
	#loadingInitialSnapshot = true;
	#snapshotAuthoritative = false;

	constructor(opts: RemoteAuthCredentialStoreOptions) {
		this.#client = opts.client;
		this.#streamSnapshots = opts.streamSnapshots ?? true;
		this.#presentationPath = opts.presentationPath ?? defaultPresentationSidecarPath();
		this.#presentationAuthority = createHash("sha256").update(this.#client.baseUrl).digest("hex");
		this.#usageRefusals = new UsageRefusalStore(
			this.#presentationPath.replace(/(\.json)?$/, "-usage-refusals.db"),
			this.#presentationAuthority,
		);
		this.#applySnapshot(opts.initialSnapshot ?? emptySnapshot(), opts.initialSnapshot?.generation ?? 0, false);
		this.#loadingInitialSnapshot = false;
		this.#snapshotAuthoritative = opts.initialSnapshot !== undefined;
		this.#setInventoryState("pending", this.#generation, {
			status: "pending",
			reason: "credential metadata sync pending",
			generation: this.#generation,
		});
		this.#presentationReady = this.#loadPresentationSidecar();
		this.#scheduleInventoryMetadataSync();
		void this.#runBackground();
	}

	get client(): AuthBrokerClient {
		return this.#client;
	}

	/** Durable identity of the broker database learned from the latest snapshot. */
	get brokerIncarnation(): string | undefined {
		return this.#incarnation;
	}

	/** Wait for redacted presentation hydration and initial inventory metadata. */
	async waitForReady(): Promise<void> {
		await this.#presentationReady;
		await this.syncInventoryMetadata();
	}

	/** Await pending atomic sidecar writes (useful to bounded shutdown callers). */
	async flushPresentationPersistence(): Promise<void> {
		await this.#presentationReady;
		await this.#presentationWriteChain;
	}

	async #loadPresentationSidecar(): Promise<void> {
		let raw: string;
		try {
			const stat = await fs.lstat(this.#presentationPath);
			if (stat.isSymbolicLink() || !stat.isFile()) return;
			raw = await fs.readFile(this.#presentationPath, "utf8");
		} catch (error) {
			if (isEnoent(error)) return;
			logger.debug("auth-broker presentation sidecar unavailable", { error: String(error) });
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Partial<PresentationSidecarFile>;
			if (parsed.version !== PRESENTATION_SIDECAR_VERSION || !parsed.authorities) return;
			this.#sidecarAuthorities = parsed.authorities;
			this.#persistedSourceHealth = parsed.sourceHealth ?? {};
			this.#persistedSourceUsage = parsed.sourceUsage ?? {};
			this.#persistedOriginQuarantine = parsed.originQuarantine ?? {};
			for (const persisted of [
				this.#persistedSourceHealth,
				this.#persistedSourceUsage,
				this.#persistedOriginQuarantine,
			]) {
				for (const [key, entry] of Object.entries(persisted[this.#presentationAuthority] ?? {})) {
					if (entry.expiresAtSec * 1000 > Date.now()) this.#cache.set(key, entry);
				}
			}
			const records = this.#sidecarAuthorities[this.#presentationAuthority];
			if (!records || typeof records !== "object") return;
			const now = Date.now();
			for (const [key, candidate] of Object.entries(records)) {
				if (!candidate || typeof candidate !== "object") continue;
				const record = candidate as PersistedPresentation;
				if (!Number.isInteger(record.credentialId) || typeof record.provider !== "string") continue;
				if (record.health && (!Number.isFinite(record.health.retainUntil) || record.health.retainUntil <= now)) {
					delete record.health;
				}
				if (record.usage && (!Number.isFinite(record.usage.retainUntil) || record.usage.retainUntil <= now)) {
					delete record.usage;
				}
				// A process that did not see the refusal may have written older usage back, and an older release may
				// have saved a report that only looked newer. The end of the refusal says nothing about which report
				// is on disk, so the report itself must show that it was accepted after this refusal.
				const refusal = this.#usageRefusals.get(key);
				if (
					record.usage &&
					refusal &&
					!(
						refusal.ended &&
						record.usage.acceptedAfterRefusal === refusal.deniedAt &&
						record.usage.fetchedAt > refusal.deniedAt
					)
				)
					delete record.usage;
				if (!record.health && !record.usage) continue;
				this.#persistedPresentations.set(key, record);
			}
			if (this.#snapshotAuthoritative) {
				this.#reconcilePersistedPresentations();
				this.#hydratePresentations();
				this.#queuePresentationWrite();
			}
		} catch (error) {
			logger.debug("auth-broker presentation sidecar invalid", { error: String(error) });
		}
	}

	#hydratePresentations(): void {
		for (const entry of this.#snapshot.credentials) {
			const key = presentationRecordKey(entry.provider, this.#identityDigestForEntry(entry));
			const persisted = this.#persistedPresentations.get(key);
			if (!persisted) continue;
			if (persisted.usage) {
				this.#usagePresentations.set(entry.id, {
					...persisted.usage,
					credentialId: entry.id,
					provider: entry.provider,
					inventoryGeneration: this.#generation,
					identityDigest: this.#identityDigestForEntry(entry),
				});
			}
			if (persisted.health && persisted.health.retainUntil <= Date.now()) delete persisted.health;
		}
	}

	#reconcilePersistedPresentations(): void {
		if (this.#persistedPresentations.size === 0) return;
		let changed = false;
		const current = new Map(
			this.#snapshot.credentials.map(entry => [
				entry.id,
				{ provider: entry.provider, identityDigest: this.#identityDigestForEntry(entry) },
			]),
		);
		for (const [key, record] of this.#persistedPresentations) {
			const identity = current.get(record.credentialId);
			if (
				!identity ||
				identity.provider !== record.provider ||
				key !== presentationRecordKey(identity.provider, identity.identityDigest)
			) {
				this.#persistedPresentations.delete(key);
				changed = true;
			}
		}
		if (changed) this.#queuePresentationWrite();
	}

	#queuePresentationWrite(): void {
		if (this.#closed) return;
		const next = this.#presentationWriteChain
			.catch(() => {})
			.then(async () => {
				const parsed: PresentationSidecarFile = {
					version: 1,
					authorities: {
						...this.#sidecarAuthorities,
						[this.#presentationAuthority]: Object.fromEntries(this.#persistedPresentations),
					},
					sourceHealth: this.#persistedSourceHealth,
					sourceUsage: this.#persistedSourceUsage,
					originQuarantine: this.#persistedOriginQuarantine,
				};
				this.#sidecarAuthorities = parsed.authorities;
				const directory = path.dirname(this.#presentationPath);
				await fs.mkdir(directory, { recursive: true, mode: 0o700 });
				const existing = await fs.lstat(this.#presentationPath).catch(error => {
					if (isEnoent(error)) return undefined;
					throw error;
				});
				if (existing?.isSymbolicLink() || (existing && !existing.isFile()))
					throw new Error("Auth-broker presentation sidecar path is unsafe");
				const temporary = `${this.#presentationPath}.${process.pid}.${randomUUID()}.tmp`;
				try {
					try {
						await fs.writeFile(temporary, JSON.stringify(parsed), { flag: "wx", mode: 0o600 });
					} catch (error) {
						if (isEnoent(error)) return;
						throw error;
					}
					await fs.chmod(temporary, 0o600).catch(() => {});
					await fs.rename(temporary, this.#presentationPath).catch(error => {
						if (!isEnoent(error)) throw error;
					});
				} finally {
					await fs.unlink(temporary).catch(() => {});
				}
			});
		this.#presentationWriteChain = next;
	}

	get snapshot(): SnapshotResponse {
		return this.#snapshot;
	}

	getInventoryMetadataState(): Readonly<CredentialInventoryMetadataState> {
		const records = this.#buildInventoryRecords().map(record => ({ ...record }));
		const notice = this.#inventoryState.notice ? { ...this.#inventoryState.notice } : undefined;
		return {
			capability: this.#inventoryState.capability,
			generation: this.#inventoryState.generation,
			records,
			...(notice ? { notice } : {}),
		};
	}

	#applySnapshot(snapshot: SnapshotResponse, generation: number, scheduleMetadata = true): boolean {
		snapshot = sanitizeSnapshotForClient(snapshot);
		// Broker generations are process-local and reset when the broker restarts.
		// A lower generation from a newer server timestamp is therefore a new
		// broker epoch, while an older timestamp is an out-of-order response from
		// the current epoch and must be discarded.
		if (this.#epoch) {
			if (!snapshot.epoch) return false;
			if (snapshot.epoch === this.#epoch) {
				if (generation < this.#generation) return false;
				if (generation === this.#generation && snapshot.serverNowMs < this.#snapshot.serverNowMs) return false;
			} else {
				if (this.#retiredEpochs.has(snapshot.epoch)) return false;
				const currentRank = epochRank(this.#epoch);
				const incomingRank = epochRank(snapshot.epoch);
				// An unseen epoch is only safe to accept when both broker epochs carry
				// the authoritative monotonic sequence prefix. Opaque epoch strings
				// cannot prove that a delayed response is newer, so fail closed rather
				// than letting it replace the current credential snapshot.
				if (currentRank === undefined || incomingRank === undefined || incomingRank <= currentRank) return false;
				this.#retiredEpochs.add(this.#epoch);
			}
		} else if (snapshot.epoch) {
			// First epoch-bearing response establishes the authority namespace.
		} else if (
			(generation < this.#generation && snapshot.serverNowMs <= this.#snapshot.serverNowMs) ||
			(generation === this.#generation && snapshot.serverNowMs < this.#snapshot.serverNowMs)
		) {
			// Epoch-less legacy brokers use serverNowMs as the restart discriminator:
			// accept a reset generation only when the broker proves it is newer than
			// the last accepted legacy snapshot, while delayed old responses fail closed.
			if (
				(generation < this.#generation && snapshot.serverNowMs <= this.#snapshot.serverNowMs) ||
				(generation === this.#generation && snapshot.serverNowMs < this.#snapshot.serverNowMs)
			)
				return false;
		}
		const generationChanged =
			generation !== this.#generation ||
			snapshot.epoch !== this.#epoch ||
			this.#inventoryMetadataGeneration !== generation;
		this.#snapshot = snapshot;
		this.#generation = generation;
		if (!this.#loadingInitialSnapshot) this.#snapshotAuthoritative = true;
		this.#epoch = snapshot.epoch ?? this.#epoch;
		this.#incarnation = snapshot.incarnation;
		this.#snapshotReceivedAt = Date.now();
		if (generationChanged) {
			this.#inventoryMetadata.clear();
			this.#inventoryMetadataGeneration = -1;
			this.#invalidateUsageCache();
			this.#reconcileUsagePresentations();
			if (this.#inventoryMetadataUnsupported) {
				this.#setInventoryState("unsupported", generation, {
					status: "unsupported",
					reason: "credential metadata endpoint unsupported; disabled rows unavailable",
					generation,
				});
			} else {
				this.#setInventoryState("pending", generation, {
					status: "pending",
					reason: "credential metadata sync pending",
					generation,
				});
				if (scheduleMetadata) this.#scheduleInventoryMetadataSync();
			}
		}
		if (this.#snapshotAuthoritative) {
			this.#reconcilePersistedPresentations();
			this.#hydratePresentations();
		}
		for (const listener of this.#snapshotListeners) listener();
		return true;
	}

	/**
	 * A full GET can race the SSE stream. Once a newer snapshot from the same
	 * broker epoch has been accepted, an older GET is merely superseded data —
	 * not an authority failure that should turn a healthy request into a 503.
	 * Epoch regressions remain rejected so a delayed response from a retired
	 * broker cannot cross an authority boundary.
	 */
	#isSupersededSnapshot(snapshot: SnapshotResponse, generation: number): boolean {
		if (this.#epoch !== undefined || snapshot.epoch !== undefined) {
			return (
				snapshot.epoch === this.#epoch &&
				(generation < this.#generation ||
					(generation === this.#generation && snapshot.serverNowMs < this.#snapshot.serverNowMs))
			);
		}
		return (
			(generation < this.#generation && snapshot.serverNowMs <= this.#snapshot.serverNowMs) ||
			(generation === this.#generation && snapshot.serverNowMs < this.#snapshot.serverNowMs)
		);
	}

	onSnapshotChanged(listener: () => void): () => void {
		this.#snapshotListeners.add(listener);
		return () => this.#snapshotListeners.delete(listener);
	}

	#withSnapshotAuthority<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.#snapshotAuthorityTail.then(operation);
		this.#snapshotAuthorityTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Queue a provider-admission ticket behind all currently pending snapshot
	 * authority work. Snapshot applications that arrive after this ticket wait
	 * for its release, so a revocation is ordered either before admission or
	 * after it — never in the middle of the dispatch boundary.
	 */
	async acquireCredentialDispatchTicket(_provider: Provider, signal?: AbortSignal): Promise<CredentialDispatchTicket> {
		const previous = this.#snapshotAuthorityTail;
		const deferred = Promise.withResolvers<void>();
		const ticketTail = previous.then(
			() => deferred.promise,
			() => deferred.promise,
		);
		this.#snapshotAuthorityTail = ticketTail;
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			deferred.resolve();
		};
		try {
			await this.#raceWithSignal(previous, signal);
		} catch (error) {
			release();
			throw error;
		}
		return { release };
	}

	#setInventoryState(
		capability: CredentialInventoryMetadataCapability,
		generation: number,
		notice?: CachedInventoryNotice,
	): void {
		const records = this.#buildInventoryRecords();
		this.#inventoryState = {
			capability,
			generation,
			records,
			...(notice ? { notice } : {}),
		};
	}

	#buildInventoryRecords(): CredentialInventoryRecord[] {
		const metadataReady = this.#inventoryMetadataGeneration === this.#generation;
		const records: CredentialInventoryRecord[] = [];
		const seen = new Set<number>();
		for (const entry of this.#snapshot.credentials) {
			const metadata = metadataReady ? this.#inventoryMetadata.get(entry.id) : undefined;
			seen.add(entry.id);
			records.push({
				id: entry.id,
				provider: entry.provider,
				credentialKind: metadata?.type ?? entry.credential.type,
				identityLabel: metadata?.identity ?? snapshotIdentityLabel(entry),
				...snapshotIdentityFields(entry),
				disabled: false,
				disabledCause: null,
			});
		}
		if (metadataReady) {
			for (const metadata of this.#inventoryMetadata.values()) {
				if (seen.has(metadata.id) || metadata.disabledCause === null) continue;
				records.push({
					id: metadata.id,
					provider: metadata.provider,
					credentialKind: metadata.type,
					identityLabel: metadata.identity,
					disabled: true,
					disabledCause: metadata.disabledCause,
				});
			}
		}
		return records;
	}

	#scheduleInventoryMetadataSync(): void {
		if (this.#closed || this.#inventoryMetadataUnsupported) return;
		if (this.#inventorySyncInflight) return;
		void this.syncInventoryMetadata().catch(() => {});
	}

	async syncInventoryMetadata(): Promise<Readonly<CredentialInventoryMetadataState>> {
		if (this.#inventoryMetadataUnsupported) return this.getInventoryMetadataState();
		if (this.#inventoryState.capability === "supported" && this.#inventoryMetadataGeneration === this.#generation) {
			return this.getInventoryMetadataState();
		}
		if (this.#inventorySyncInflight) return this.#inventorySyncInflight;
		const inflight = this.#syncInventoryMetadata().finally(() => {
			this.#inventorySyncInflight = undefined;
		});
		this.#inventorySyncInflight = inflight;
		return inflight;
	}

	async #syncInventoryMetadata(): Promise<Readonly<CredentialInventoryMetadataState>> {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const metadata = await this.#client.fetchCredentialMetadata();
				if (metadata.epoch !== this.#epoch) {
					if (attempt === 0) {
						await this.refreshSnapshot().catch(() => {});
						continue;
					}
					this.#inventoryMetadata.clear();
					this.#inventoryMetadataGeneration = -1;
					this.#setInventoryState("mismatch", this.#generation, {
						status: "mismatch",
						reason: "credential metadata epoch mismatch",
						generation: this.#generation,
					});
					return this.getInventoryMetadataState();
				}
				if (metadata.generation !== this.#generation) {
					if (attempt === 0) {
						await this.refreshSnapshot().catch(() => {});
						continue;
					}
					this.#inventoryMetadata.clear();
					this.#inventoryMetadataGeneration = -1;
					this.#setInventoryState("mismatch", this.#generation, {
						status: "mismatch",
						reason: "credential metadata generation mismatch",
						generation: this.#generation,
					});
					return this.getInventoryMetadataState();
				}
				this.#inventoryMetadata = new Map(metadata.credentials.map(record => [record.id, { ...record }]));
				this.#inventoryMetadataGeneration = metadata.generation;
				this.#setInventoryState("supported", metadata.generation);
				this.#reconcileUsagePresentations();
				return this.getInventoryMetadataState();
			} catch (error) {
				if (error instanceof AuthBrokerCredentialMetadataUnsupportedError || isErrorStatus(error, 404)) {
					this.#inventoryMetadataUnsupported = true;
					this.#inventoryMetadata.clear();
					this.#inventoryMetadataGeneration = -1;
					this.#setInventoryState("unsupported", this.#generation, {
						status: "unsupported",
						reason: "credential metadata endpoint unsupported; disabled rows unavailable",
						generation: this.#generation,
					});
					return this.getInventoryMetadataState();
				}
				this.#setInventoryState("failed", this.#generation, {
					status: "failed",
					reason: "credential metadata sync failed; retry explicitly",
					generation: this.#generation,
				});
				return this.getInventoryMetadataState();
			}
		}
		this.#setInventoryState("mismatch", this.#generation, {
			status: "mismatch",
			reason: "credential metadata generation mismatch",
			generation: this.#generation,
		});
		return this.getInventoryMetadataState();
	}

	async #runBackground(): Promise<void> {
		let backoffMs = BACKGROUND_BACKOFF_INITIAL_MS;
		while (!this.#closed && !this.#backgroundAbort.signal.aborted) {
			if (this.#streamSnapshots && !this.#streamingUnsupported) {
				try {
					await this.#consumeSnapshotStream();
					backoffMs = BACKGROUND_BACKOFF_INITIAL_MS;
					continue;
				} catch (error) {
					if (this.#closed || this.#backgroundAbort.signal.aborted) break;
					if (error instanceof AuthBrokerStreamUnsupportedError) {
						this.#streamingUnsupported = true;
						logger.debug("auth-broker snapshot stream unsupported; falling back to long-poll");
						continue;
					}
					logger.debug("auth-broker snapshot stream failed; backing off", { error: String(error) });
					await scheduler.wait(backoffMs, { signal: this.#backgroundAbort.signal }).catch(() => {});
					backoffMs = Math.min(BACKGROUND_BACKOFF_MAX_MS, backoffMs * 2);
					continue;
				}
			}
			try {
				const result = await this.#client.fetchSnapshot({
					ifGenerationGt: this.#generation,
					ifEpoch: this.#epoch,
					waitMs: BACKGROUND_WAIT_MS,
					signal: this.#backgroundAbort.signal,
				});
				if (result.status === 200) {
					await this.#withSnapshotAuthority(async () => {
						if (!this.#applySnapshot(result.snapshot, result.generation)) {
							if (!this.#isSupersededSnapshot(result.snapshot, result.generation)) {
								throw new Error("Auth broker background snapshot authority was rejected");
							}
						}
					});
				}
				backoffMs = BACKGROUND_BACKOFF_INITIAL_MS;
			} catch (error) {
				if (this.#closed || this.#backgroundAbort.signal.aborted) break;
				logger.debug("auth-broker background snapshot sync failed", { error: String(error) });
				await scheduler.wait(backoffMs, { signal: this.#backgroundAbort.signal }).catch(() => {});
				backoffMs = Math.min(BACKGROUND_BACKOFF_MAX_MS, backoffMs * 2);
			}
		}
	}

	async #consumeSnapshotStream(): Promise<void> {
		const iterator = this.#client.openSnapshotStream({ signal: this.#backgroundAbort.signal });
		try {
			for await (const event of iterator) {
				if (this.#closed || this.#backgroundAbort.signal.aborted) break;
				this.#streamingActive = true;
				await this.#applyStreamEvent(event);
			}
		} finally {
			this.#streamingActive = false;
		}
	}

	async #applyStreamEvent(event: SnapshotStreamEvent): Promise<void> {
		await this.#withSnapshotAuthority(async () => {
			switch (event.kind) {
				case "snapshot": {
					// Strip the discriminator so we store the wire-shape SnapshotResponse.
					const { kind: _kind, ...snapshot } = event;
					if (!this.#applySnapshot(snapshot, snapshot.generation)) {
						if (!this.#isSupersededSnapshot(snapshot, snapshot.generation)) {
							throw new Error("Auth broker stream snapshot authority was rejected");
						}
					}
					return;
				}
				case "entry": {
					const applied = this.#applyStreamEntry(
						event.entry,
						event.refresher,
						event.generation,
						event.serverNowMs,
						event.epoch,
					);
					if (!applied && !this.#isSupersededStreamEvent(event)) {
						throw new Error("Auth broker stream entry authority was rejected");
					}
					return;
				}
				case "removed": {
					const applied = this.#removeStreamCredential(
						event.id,
						event.refresher,
						event.generation,
						event.serverNowMs,
						event.epoch,
					);
					if (!applied && !this.#isSupersededStreamEvent(event)) {
						throw new Error("Auth broker stream removal authority was rejected");
					}
					return;
				}
			}
		});
	}

	#isSupersededStreamEvent(event: SnapshotStreamEvent): boolean {
		return this.#isSupersededSnapshot(
			{ ...this.#snapshot, epoch: event.epoch, generation: event.generation, serverNowMs: event.serverNowMs },
			event.generation,
		);
	}

	#applyStreamEntry(
		entry: SnapshotEntry,
		refresher: RefresherSchedule,
		generation: number,
		serverNowMs: number,
		epoch?: string,
	): boolean {
		if (!epoch && this.#epoch && epochRank(this.#epoch) !== undefined) return false;
		const index = this.#snapshot.credentials.findIndex(candidate => candidate.id === entry.id);
		const credentials =
			index === -1
				? [...this.#snapshot.credentials, entry]
				: this.#snapshot.credentials.map((candidate, i) => (i === index ? entry : candidate));
		return this.#applySnapshot(
			{ ...this.#snapshot, epoch, generation, serverNowMs, refresher, credentials },
			generation,
		);
	}

	#removeStreamCredential(
		id: number,
		refresher: RefresherSchedule,
		generation: number,
		serverNowMs: number,
		epoch?: string,
	): boolean {
		if (!epoch && this.#epoch && epochRank(this.#epoch) !== undefined) return false;
		const credentials = this.#snapshot.credentials.filter(entry => entry.id !== id);
		return this.#applySnapshot(
			{ ...this.#snapshot, epoch, generation, serverNowMs, refresher, credentials },
			generation,
		);
	}

	/**
	 * Payload-free inventory view. This method never performs network I/O; metadata
	 * rows appear only after an explicit or background metadata synchronization for
	 * the current snapshot generation.
	 */
	listCredentialInventory(provider?: string): CredentialInventoryRecord[] {
		return this.#buildInventoryRecords()
			.filter(record => provider === undefined || record.provider === provider)
			.map(record => ({ ...record }));
	}

	/** Re-hydrate the in-memory snapshot from the broker. */
	async refreshSnapshot(signal?: AbortSignal): Promise<SnapshotResponse> {
		const result = await this.#client.fetchSnapshot({ signal });
		if (result.status === 200) {
			await this.#raceWithSignal(
				this.#withSnapshotAuthority(async () => {
					if (!this.#applySnapshot(result.snapshot, result.generation)) {
						if (!this.#isSupersededSnapshot(result.snapshot, result.generation)) {
							throw new Error("Auth broker snapshot authority was rejected");
						}
					}
				}),
				signal,
			);
		}
		return this.#snapshot;
	}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		const out: StoredAuthCredential[] = [];
		for (const entry of this.#snapshot.credentials) {
			if (provider !== undefined && entry.provider !== provider) continue;
			out.push({
				id: entry.id,
				provider: entry.provider,
				credential: entry.credential as AuthCredential,
				disabledCause: null,
				...(entry.revision === undefined ? {} : { revision: entry.revision }),
			});
		}
		return out;
	}

	/**
	 * In-memory update from a successful refresh through the broker. AuthStorage
	 * calls this after `#replaceCredentialAt`; the broker already persisted the
	 * authoritative row, so we just mirror it.
	 */
	updateAuthCredential(id: number, credential: AuthCredential): void {
		void id;
		void credential;
		throw new Error("Remote auth-broker credentials must be updated through broker authority");
	}

	deleteAuthCredential(_id: number, _disabledCause: string): void {
		throw new Error("Remote auth-broker credentials can only be disabled on the broker host");
	}

	allocateMonotonicSequence(_key: string, _expiresAtSec: number): number {
		throw new Error("Remote auth-broker credentials cannot allocate broker incarnation sequences");
	}

	tryDisableAuthCredentialIfMatches(_id: number, _expectedData: string, _disabledCause: string): boolean {
		return false;
	}

	/** Disable one credential through the authenticated broker mutation endpoint. */
	async disableAuthCredentialRemote(
		credentialId: number,
		disabledCause: string,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<boolean> {
		try {
			await this.#client.disableCredential(credentialId, disabledCause, signal, expectedRevision);
		} catch (error) {
			if (!isErrorStatus(error, 404)) throw error;
			// A peer may have disabled the row first. Reconcile the local mirror so
			// AuthStorage can select a fallback without ever mutating remote state
			// through the read-only synchronous methods.
			await this.refreshSnapshot().catch(refreshError => {
				logger.debug("auth-broker snapshot refresh after remote disable miss failed", {
					error: String(refreshError),
				});
			});
			return false;
		}
		this.#removeCredentialEntry(credentialId);
		this.#maybeRefreshSnapshot("disable");
		return true;
	}

	async waitForFreshSnapshot(maxWaitMs: number, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
		const previousGeneration = this.#generation;
		const previousEpoch = this.#epoch;
		const result = await this.#client.fetchSnapshot({
			ifGenerationGt: this.#generation,
			ifEpoch: this.#epoch,
			waitMs: maxWaitMs,
			signal: opts.signal,
		});
		if (result.status === 200) {
			await this.#withSnapshotAuthority(async () => {
				if (!this.#applySnapshot(result.snapshot, result.generation)) {
					if (!this.#isSupersededSnapshot(result.snapshot, result.generation)) {
						throw new Error("Auth broker freshness snapshot authority was rejected");
					}
				}
			});
		}
		return this.#generation !== previousGeneration || this.#epoch !== previousEpoch;
	}

	async prepareForRequest(credentialId: number, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (entry?.credential.type !== "oauth" || entry.rotatesInMs === null) return false;
		const remainingMs = this.#snapshotReceivedAt + entry.rotatesInMs - Date.now();
		if (remainingMs > WAIT_THRESHOLD_MS) return false;
		return this.waitForFreshSnapshot(MAX_WAIT_MS, opts);
	}

	async markCredentialSuspect(credentialId: number, opts: { signal?: AbortSignal } = {}): Promise<void> {
		const current = this.#snapshot.credentials.find(entry => entry.id === credentialId);
		if (current?.credential.type !== "oauth") {
			// API-key rows have no refresh token, and a stale id may already have
			// disappeared. A 401 means the broker may have rotated or removed the
			// row; refresh the authoritative snapshot so the caller can reselect a
			// live key instead of hitting the OAuth endpoint.
			await this.refreshSnapshot(opts.signal);
			return;
		}
		await this.#client.refreshCredential(credentialId, opts.signal);
		await this.refreshSnapshot(opts.signal);
	}

	replaceAuthCredentialsForProvider(_provider: string, _credentials: AuthCredential[]): StoredAuthCredential[] {
		throw new Error(
			"RemoteAuthCredentialStore is read-only on the client. Use `gjc auth-broker login <provider>` to mutate credentials.",
		);
	}

	upsertAuthCredentialForProvider(_provider: string, _credential: AuthCredential): StoredAuthCredential[] {
		throw new Error(
			"RemoteAuthCredentialStore is read-only on the client. Use `gjc auth-broker login <provider>` to mutate credentials.",
		);
	}

	upsertAuthCredentialForProviderIfAbsent(
		_provider: string,
		_credential: AuthCredential,
	): AuthCredentialIfAbsentResult {
		throw new Error(
			"RemoteAuthCredentialStore is read-only on the client. Use `gjc auth-broker login <provider>` to mutate credentials.",
		);
	}

	deleteAuthCredentialsForProvider(_provider: string, _disabledCause: string): void {
		throw new Error(
			"RemoteAuthCredentialStore is read-only on the client. Use `gjc auth-broker logout <provider>` to mutate credentials.",
		);
	}

	/** Logout authority remains on the broker; the client only mirrors its result. */
	async deleteAuthCredentialsRemote(provider: string, disabledCause: string): Promise<void> {
		const existing = this.listAuthCredentials(provider);
		for (const entry of existing) await this.#client.disableCredential(entry.id, disabledCause);
		await this.refreshSnapshot();
	}

	/** Disable specific credential IDs directly by id, used when disabling unserved entries. */
	async disableCredentialsById(ids: readonly number[], disabledCause: string): Promise<void> {
		for (const id of ids) {
			await this.#client.disableCredential(id, disabledCause);
		}
		await this.refreshSnapshot();
	}

	/**
	 * Upsert a single credential through the broker. The broker server is the
	 * canonical writer — see `POST /v1/credential`. The redacted snapshot
	 * entries returned by the server replace the provider's rows in our local
	 * snapshot, and the global snapshot is then refreshed in the background so
	 * any concurrent peer (refresh, generation bump) stays in sync.
	 *
	 * If the broker accepts the upload, {@link #confirmServed} re-reads the snapshot
	 * and treats a missing receipt row as unresolved: without authoritative broker
	 * status, a hidden provider cannot be distinguished from a row disabled before
	 * readback.
	 */
	async upsertAuthCredentialRemote(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]> {
		this.#assertNoLoopbackLocalInferenceWrite(provider, [credential]);
		const requestEpoch = this.#epoch;
		const response = await rejectBeforeMutation(this.#client.uploadCredential(provider, credential), provider);
		await this.refreshSnapshot();
		await this.#confirmServed(provider, response.entries, [credential], requestEpoch, response.epoch);
		return this.listAuthCredentials(provider);
	}

	async upsertAuthCredentialRemoteIfAbsent(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult> {
		this.#assertNoLoopbackLocalInferenceWrite(provider, [credential]);
		const requestEpoch = this.#epoch;
		const {
			inserted,
			reason,
			entries: uploadedEntries,
			epoch: receiptEpoch,
		} = await rejectBeforeMutation(this.#client.uploadCredentialIfAbsent(provider, credential), provider);
		await this.refreshSnapshot();
		// A skipped row can disappear between upload and readback. It is never our insertion.
		if (inserted) await this.#confirmServed(provider, uploadedEntries, [credential], requestEpoch, receiptEpoch);
		return { inserted, reason, provider, entries: this.listAuthCredentials(provider) };
	}

	async insertAuthCredentialRemoteIfProviderEmpty(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult> {
		this.#assertNoLoopbackLocalInferenceWrite(provider, [credential]);
		const requestEpoch = this.#epoch;
		let response: CredentialIfAbsentUploadResponse;
		try {
			response = await rejectBeforeMutation(
				this.#client.uploadCredentialIfProviderEmpty(provider, credential),
				provider,
			);
		} catch (error) {
			// An older broker has no such route; never fall back to the identity-updating if-absent path.
			if (error instanceof AuthBrokerError && error.status === 404) throw new CredentialImportUnsupportedError();
			throw error;
		}
		await this.refreshSnapshot();
		// An occupied provider must remain untouched. Only this operation's insertion can fall back.
		if (response.inserted && response.entries.length === 0) {
			throw new Error(
				`The auth broker accepted the ${provider} import without credential IDs; re-sync with the broker administrator before relogin.`,
			);
		}
		if (response.inserted)
			await this.#confirmServed(provider, response.entries, [credential], requestEpoch, response.epoch);
		return {
			inserted: response.inserted,
			reason: response.reason,
			provider,
			entries: this.listAuthCredentials(provider),
		};
	}

	/**
	 * Bind legacy unbound rows on the broker in one transaction. A client-side replacement
	 * from the cached snapshot would drop rows another peer added or updated after the snapshot.
	 */
	async bindUnboundCredentialsToOriginRemote(provider: string, baseUrl: string): Promise<number> {
		try {
			const { bound } = await this.#client.bindCredentialsToOrigin(provider, baseUrl);
			await this.refreshSnapshot();
			return bound;
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) {
				throw new AuthBrokerOriginBindingUnsupportedError(undefined, { cause: error });
			}
			throw error;
		}
	}

	/**
	 * Bind legacy unbound rows on the broker and hold its per-provider credential-write guard
	 * until the endpoint commit finishes. Concurrent originless uploads are rejected while held.
	 */
	async beginCredentialOriginTransitionRemote(provider: string, baseUrl: string): Promise<CredentialOriginTransition> {
		let response: { bound: number; guard: string };
		try {
			response = await this.#client.bindCredentialsToOriginHeld(provider, baseUrl);
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) {
				throw new AuthBrokerOriginBindingUnsupportedError(undefined, { cause: error });
			}
			throw error;
		}
		try {
			await this.refreshSnapshot();
		} catch (error) {
			await this.#client.releaseCredentialOriginGuard(provider, response.guard).catch(() => undefined);
			throw error;
		}
		let released = false;
		return {
			bound: response.bound,
			verify: async () => {
				await this.#client.checkCredentialOriginGuard(provider, baseUrl, response.guard);
				await this.refreshSnapshot();
			},
			release: async () => {
				if (released) return;
				released = true;
				await this.#client.releaseCredentialOriginGuard(provider, response.guard).catch(() => undefined);
			},
		};
	}

	/** Never emulate replacement with separate disable and upload requests. */
	async replaceAuthCredentialsRemote(
		provider: string,
		credentials: AuthCredential[],
	): Promise<StoredAuthCredential[]> {
		this.#assertNoLoopbackLocalInferenceWrite(provider, credentials);
		const requestEpoch = this.#epoch;
		let uploaded: readonly AuthCredentialSnapshotEntry[] | undefined;
		let receiptEpoch: string | undefined;
		try {
			const response = await rejectBeforeMutation(this.#client.replaceCredentials(provider, credentials), provider);
			// Legacy brokers commit replacement but acknowledge with `{ok:true}` and no receipt.
			if ("entries" in response) {
				uploaded = response.entries;
				receiptEpoch = response.epoch;
			}
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) {
				throw new AuthBrokerMutationRejectedError(
					"Upgrade the auth broker to support atomic credential replacement.",
					{
						status: 404,
						cause: error,
					},
				);
			}
			throw error;
		}
		await this.refreshSnapshot();
		if (credentials.length > 0) {
			if (uploaded !== undefined)
				await this.#confirmServed(provider, uploaded, credentials, requestEpoch, receiptEpoch);
			else await this.#confirmLegacyReplacementServed(provider, credentials, requestEpoch);
		}
		return this.listAuthCredentials(provider);
	}

	#assertNoLoopbackLocalInferenceWrite(provider: string, credentials: readonly AuthCredential[]): void {
		for (const credential of credentials) {
			const error = brokerLocalInferenceCredentialError(provider, credential);
			// This guard rejects before any HTTP mutation is dispatched, so an owning
			// hybrid store may safely release its upload intent.
			if (error) throw new AuthBrokerMutationRejectedError(error);
		}
	}

	#removeCredentialEntry(credentialId: number): void {
		const credentials = this.#snapshot.credentials.filter(entry => entry.id !== credentialId);
		if (credentials.length === this.#snapshot.credentials.length) return;
		this.#applySnapshot({ ...this.#snapshot, credentials }, this.#generation, false);
	}

	#assertReceiptIncarnation(
		provider: string,
		requestEpoch: string | undefined,
		receiptEpoch: string | undefined,
	): void {
		const boundEpoch = receiptEpoch ?? requestEpoch;
		if (boundEpoch === undefined) {
			if (this.#epoch !== undefined) {
				throw new AuthBrokerReceiptAuthorityError(
					provider,
					`The auth broker did not identify the broker incarnation for the ${provider} mutation; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
				);
			}
			return;
		}
		if (this.#epoch !== boundEpoch) {
			throw new AuthBrokerReceiptAuthorityError(
				provider,
				`The auth broker incarnation changed before the ${provider} mutation could be confirmed; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
			);
		}
	}

	/**
	 * Verify that the broker served the credential rows this mutation wrote. The
	 * broker snapshot has already been refreshed when this is called. A receipt
	 * is only accepted from the broker incarnation that handled the mutation, and
	 * only when the receipt identifies the intended credentials and each served
	 * row matches that receipt's provider and credential provenance. Other
	 * provider rows in the receipt are ignored: an unchanged row must never
	 * confirm a missing upload target.
	 *
	 * If an intended row is absent from the refreshed snapshot after a receipt was
	 * accepted, the broker may have hidden the provider or disabled the row before
	 * readback. Those outcomes are indistinguishable without authoritative broker
	 * status, so disappearance is unresolved and preserves the upload intent
	 * instead of letting {@link HybridAuthCredentialStore} persist a local
	 * fallback that could resurrect a later logout.
	 */
	async #confirmServed(
		provider: string,
		uploaded: readonly AuthCredentialSnapshotEntry[],
		expectedCredentials: readonly AuthCredential[],
		requestEpoch: string | undefined,
		receiptEpoch: string | undefined,
	): Promise<void> {
		if (uploaded.length === 0) {
			throw new Error(
				`The auth broker accepted the ${provider} upload without credential IDs; re-sync with the broker administrator before relogin.`,
			);
		}
		this.#assertReceiptIncarnation(provider, requestEpoch, receiptEpoch);
		const targetReceipts = new Map<number, AuthCredentialSnapshotEntry>();
		for (const expected of expectedCredentials) {
			const matches = uploaded.filter(
				receipt => receipt.provider === provider && snapshotCredentialMatchesExpected(receipt.credential, expected),
			);
			if (matches.length === 0) {
				throw new AuthBrokerReceiptAuthorityError(
					provider,
					`The auth broker receipt for the ${provider} mutation does not identify the intended credential; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
				);
			}
			for (const receipt of matches) targetReceipts.set(receipt.id, receipt);
		}
		const servedById = new Map(this.#snapshot.credentials.map(entry => [entry.id, entry]));
		const mismatched = [...targetReceipts.values()].some(receipt => {
			const served = servedById.get(receipt.id);
			return served !== undefined && !snapshotEntryMatchesReceipt(served, receipt);
		});
		if (mismatched) {
			throw new AuthBrokerReceiptAuthorityError(
				provider,
				`The auth broker snapshot row for the ${provider} mutation does not match the receipt's provenance; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
			);
		}
		const missing = [...targetReceipts.values()].filter(receipt => !servedById.has(receipt.id));
		if (missing.length === 0) return;
		const boundEpoch = receiptEpoch ?? requestEpoch;
		if (await this.#confirmAuthoritativelyUnserved(provider, missing, boundEpoch)) {
			throw new AuthBrokerUnservedProviderError(provider, [...targetReceipts.values()]);
		}
		throw new AuthBrokerReceiptAuthorityError(
			provider,
			`The auth broker acknowledged the ${provider} upload but the refreshed snapshot omits the receipt row; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
		);
	}

	/**
	 * Ask the broker whether a missing receipt row is explained by an
	 * intentional provider pause. A legacy broker (404), a transport failure, an
	 * epoch mismatch, or any other status stays unresolved so a concurrent
	 * disable can never be mistaken for an unserved provider.
	 */
	async #confirmAuthoritativelyUnserved(
		provider: string,
		missing: readonly AuthCredentialSnapshotEntry[],
		boundEpoch: string | undefined,
	): Promise<boolean> {
		let response: CredentialReadbackResponse;
		try {
			response = await this.#client.readbackCredentialStatus(
				provider,
				missing.map(receipt => receipt.id),
			);
		} catch (error) {
			logger.debug("auth-broker readback status unavailable; retaining unresolved upload", {
				provider,
				error: String(error),
			});
			return false;
		}
		if (response.status !== "provider_unserved") return false;
		if (boundEpoch === undefined || response.epoch !== boundEpoch) {
			logger.debug("auth-broker readback status epoch mismatch; retaining unresolved upload", { provider });
			return false;
		}
		return true;
	}

	/**
	 * Legacy brokers acknowledge replacement without a receipt. Readback must
	 * prove the intended credentials are served by the same broker incarnation;
	 * an unverified acknowledgment leaves the upload intent unresolved.
	 */
	async #confirmLegacyReplacementServed(
		provider: string,
		credentials: readonly AuthCredential[],
		requestEpoch: string | undefined,
	): Promise<void> {
		this.#assertReceiptIncarnation(provider, requestEpoch, undefined);
		const served = this.#snapshot.credentials.filter(entry => entry.provider === provider);
		const everyCredentialServed = credentials.every(expected =>
			served.some(entry => snapshotCredentialMatchesExpected(entry.credential, expected)),
		);
		if (everyCredentialServed) return;
		throw new AuthBrokerReceiptAuthorityError(
			provider,
			`The auth broker acknowledged the ${provider} replacement but the refreshed snapshot does not serve the uploaded credentials; the outcome is unresolved. Preserve the upload intent and re-sync with the broker administrator.`,
		);
	}

	/**
	 * Fire-and-forget `refreshSnapshot()` after a write. When the SSE stream is
	 * active the broker will deliver the new generation push, so the extra GET
	 * is wasted bandwidth and we skip it.
	 */
	#maybeRefreshSnapshot(reason: string): void {
		if (this.#streamingActive) return;
		void this.refreshSnapshot().catch(error => {
			logger.debug("auth-broker snapshot refresh after write failed", { reason, error: String(error) });
		});
	}

	getCache(key: string): string | null {
		const entry = this.#cache.get(key);
		if (!entry) return null;
		if (entry.expiresAtSec * 1000 <= Date.now()) {
			this.#cache.delete(key);
			return null;
		}
		return entry.value;
	}

	setCache(key: string, value: string, expiresAtSec: number): void {
		let persistedValue = value;
		if (key.startsWith(SOURCE_HEALTH_CACHE_PREFIX)) {
			try {
				const parsed = JSON.parse(value) as { reason?: unknown } & Record<string, unknown>;
				persistedValue = JSON.stringify({ ...parsed, reason: safePresentationReason(parsed.reason) });
			} catch {
				persistedValue = JSON.stringify({ status: "unknown", reason: null });
			}
		}
		const entry = { value: persistedValue, expiresAtSec };
		this.#cache.set(key, entry);
		const persisted = key.startsWith(SOURCE_HEALTH_CACHE_PREFIX)
			? this.#persistedSourceHealth
			: key.startsWith(SOURCE_USAGE_CACHE_PREFIX)
				? this.#persistedSourceUsage
				: key.startsWith(ORIGIN_QUARANTINE_CACHE_PREFIX)
					? this.#persistedOriginQuarantine
					: undefined;
		if (persisted) {
			persisted[this.#presentationAuthority] = {
				...(persisted[this.#presentationAuthority] ?? {}),
				[key]: entry,
			};
			this.#queuePresentationWrite();
		}
	}

	cleanExpiredCache(): void {
		const nowSec = Math.floor(Date.now() / 1000);
		for (const [key, entry] of this.#cache) {
			if (entry.expiresAtSec <= nowSec) this.#cache.delete(key);
		}
	}

	deleteCachePrefix(prefix: string): void {
		for (const key of this.#cache.keys()) {
			if (key.startsWith(prefix)) this.#cache.delete(key);
		}
		if (prefix.startsWith("usage_cache:")) this.#invalidateUsageCache();
	}

	#invalidateUsageCache(): void {
		this.#usageCache = undefined;
		this.#usageInflight = undefined;
		this.#scopedUsageCache.clear();
		this.#scopedUsageInflight.clear();
		this.#scopedUsageFailures.clear();
		this.#usageCacheEpoch += 1;
	}

	/**
	 * Store-level hook consumed by `AuthStorage` — routes refresh through the
	 * broker so the actual refresh token never leaves the broker host. Returns
	 * the broker-redacted credential with {@link REMOTE_REFRESH_SENTINEL} in
	 * the `refresh` slot.
	 */
	async refreshOAuthCredential(
		_provider: Provider,
		credentialId: number,
		credential: OAuthCredential,
		signal?: AbortSignal,
		expectedRevision?: number,
		rejectedAccessToken?: string,
	): Promise<OAuthCredentials> {
		const toOAuthCredentials = (current: OAuthCredential): OAuthCredentials => ({
			access: current.access,
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: current.expires,
			accountId: current.accountId,
			email: current.email,
			projectId: current.projectId,
			enterpriseUrl: current.enterpriseUrl,
			organizationId: current.organizationId,
			organizationName: current.organizationName,
		});
		const observed = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (
			observed?.credential.type === "oauth" &&
			observed.credential.access !== credential.access &&
			Date.now() + DEFAULT_REFRESH_SKEW_MS < observed.credential.expires
		) {
			return toOAuthCredentials(observed.credential);
		}

		try {
			await this.#client.refreshCredential(
				credentialId,
				signal,
				expectedRevision ?? observed?.revision,
				rejectedAccessToken,
			);
		} catch (error) {
			if (isErrorStatus(error, 404) && !this.#streamingActive) {
				await this.refreshSnapshot().catch(refreshError => {
					logger.debug("auth-broker snapshot refresh after missing credential refresh failed", {
						error: String(refreshError),
					});
				});
			}
			throw error;
		}
		await this.refreshSnapshot(signal);
		const accepted = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (accepted?.credential.type !== "oauth") {
			throw new Error(`Broker snapshot no longer contains OAuth credential id=${credentialId}`);
		}
		return toOAuthCredentials(accepted.credential);
	}

	async refreshMCPOAuthCredential(
		credentialId: number,
		credential: OAuthCredential,
		client: MCPOAuthRefreshClient,
		signal?: AbortSignal,
	): Promise<OAuthCredential> {
		// Entry precondition: a direct caller must not hand the broker a client
		// secret for a transport-disallowed binding. AuthStorage asserts the same
		// thing before delegating, but this public entry point has to defend itself.
		assertMCPOAuthBindingTransportAdmitted(credential.mcpBinding);
		await this.#client.refreshMCPCredential(credentialId, client, signal);
		await this.refreshSnapshot(signal);
		const accepted = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (accepted?.credential.type !== "oauth") {
			throw new Error(`Broker snapshot no longer contains OAuth credential id=${credentialId}`);
		}
		assertMCPOAuthBindingTransportAdmitted(accepted.credential.mcpBinding);
		if (
			accepted.credential.mcpBinding.resourceOrigin !== credential.mcpBinding.resourceOrigin ||
			accepted.credential.mcpBinding.tokenEndpoint !== credential.mcpBinding.tokenEndpoint
		) {
			throw new Error("Broker returned mismatched MCP OAuth credential binding");
		}
		return accepted.credential;
	}

	/**
	 * Store-level hook consumed by `AuthStorage.fetchUsageReports()` — proxies
	 * to the broker's `/v1/usage` endpoint. The broker's egress IP isn't
	 * rate-limited by Anthropic's per-IP `/usage` cap the way a heavy
	 * residential laptop is, so all credentials surface every cycle.
	 */
	async fetchUsageReports(signal?: AbortSignal): Promise<UsageReport[] | null> {
		return this.#raceWithSignal(this.#loadUsageReports(), signal);
	}

	async fetchUsageReportsForProvider(provider: Provider, signal?: AbortSignal): Promise<UsageReport[] | null> {
		return this.#raceWithSignal(this.#loadUsageReports(provider), signal);
	}

	/** Synchronous, zero-network usage presentation read. */
	peekCachedUsagePresentation(provider: Provider, credentialId: number): CachedUsagePresentation | undefined {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (!entry || entry.provider !== provider) return undefined;
		const cached = this.#usagePresentations.get(credentialId);
		if (!cached) return undefined;
		const now = Date.now();
		if (cached.retainUntil <= now) {
			this.#usagePresentations.delete(credentialId);
			return undefined;
		}
		const identityDigest = this.#identityDigestForEntry(entry);
		const refusal = this.#usageRefusals.get(presentationRecordKey(provider, identityDigest));
		if (
			cached.provider !== provider ||
			cached.inventoryGeneration !== this.#generation ||
			cached.identityDigest !== identityDigest ||
			// Another process may have been refused since.
			(refusal && !(cached.fetchedAt > refusal.deniedAt))
		) {
			this.#usagePresentations.delete(credentialId);
			return undefined;
		}
		return cloneUsagePresentation(cached);
	}

	/** Synchronous, zero-network read of the last refusal seen for this account by the broker or this client. */
	peekCachedUsageRefusal(provider: Provider, credentialId: number): UsageRefusal | undefined {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (!entry || entry.provider !== provider) return undefined;
		return this.#usageRefusals.get(presentationRecordKey(provider, this.#identityDigestForEntry(entry)));
	}

	/** Persist a refusal this client received itself, so a restart does not bring the older quota back. */
	recordCredentialUsageRefusal(provider: Provider, credentialId: number, refusal: UsageRefusal): void {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (entry?.provider === provider) this.#recordUsageRefusal(entry, { ...refusal, direct: true });
	}

	#recordUsageRefusal(entry: SnapshotEntry, refusal: StoredUsageRefusal): void {
		const key = presentationRecordKey(entry.provider, this.#identityDigestForEntry(entry));
		this.#usageRefusals.record(key, refusal);
		const record = this.#persistedPresentations.get(key);
		if (record?.usage && !(record.usage.fetchedAt > refusal.deniedAt)) {
			delete record.usage;
			if (!record.health) this.#persistedPresentations.delete(key);
			this.#queuePresentationWrite();
		}
		const presented = this.#usagePresentations.get(entry.id);
		if (presented && !(presented.fetchedAt > refusal.deniedAt)) this.#usagePresentations.delete(entry.id);
	}

	/** Synchronous, zero-network health presentation read backed by the redacted sidecar. */
	peekCachedCredentialHealth(provider: Provider, credentialId: number): CachedCredentialHealth | undefined {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (!entry || entry.provider !== provider) return undefined;
		const key = presentationRecordKey(provider, this.#identityDigestForEntry(entry));
		const health = this.#persistedPresentations.get(key)?.health;
		if (!health || health.retainUntil <= Date.now()) {
			if (health) {
				const record = this.#persistedPresentations.get(key);
				if (record) {
					delete record.health;
					if (!record.usage) this.#persistedPresentations.delete(key);
					this.#queuePresentationWrite();
				}
			}
			return undefined;
		}
		return {
			status: health.status,
			reason: health.reason,
			...(health.checkedAt === undefined ? {} : { checkedAt: health.checkedAt }),
			retainUntil: health.retainUntil,
		};
	}

	/** Persist a safe health result without credential or bearer-token material. */
	recordCredentialHealth(provider: Provider, credentialId: number, health: CachedCredentialHealth): void {
		if (health.status === "unknown" || !health.retainUntil || health.retainUntil <= Date.now()) return;
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (!entry || entry.provider !== provider) return;
		const identityDigest = this.#identityDigestForEntry(entry);
		const key = presentationRecordKey(provider, identityDigest);
		const record = this.#persistedPresentations.get(key) ?? { credentialId, provider, identityDigest };
		record.health = {
			v: 1,
			status: health.status,
			reason: safePresentationReason(health.reason),
			...(health.checkedAt === undefined ? {} : { checkedAt: health.checkedAt }),
			retainUntil: health.retainUntil,
		};
		this.#persistedPresentations.set(key, record);
		this.#queuePresentationWrite();
	}

	/** Record a safe usage observation after an explicit broker usage/check call. */
	recordUsagePresentation(observation: CachedUsagePresentation): void {
		if (!Number.isInteger(observation.credentialId)) return;
		if (!Number.isFinite(observation.inventoryGeneration) || observation.inventoryGeneration !== this.#generation)
			return;
		if (!Number.isFinite(observation.fetchedAt) || !Number.isFinite(observation.freshUntil)) return;
		if (!Number.isFinite(observation.retainUntil) || observation.retainUntil <= observation.fetchedAt) return;
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === observation.credentialId);
		if (!entry || entry.provider !== observation.provider) return;
		if (this.#identityDigestForEntry(entry) !== observation.identityDigest) return;
		const key = presentationRecordKey(observation.provider, observation.identityDigest);
		const refusal = this.#usageRefusals.get(key);
		if (refusal && !(observation.fetchedAt > refusal.deniedAt)) return;
		const usage = safePresentationUsageReport(observation.usage);
		const stored = cloneUsagePresentation({
			credentialId: observation.credentialId,
			provider: observation.provider,
			inventoryGeneration: observation.inventoryGeneration,
			identityDigest: observation.identityDigest,
			usage,
			fetchedAt: observation.fetchedAt,
			freshUntil: Math.min(observation.freshUntil, observation.fetchedAt + PRESENTATION_FRESH_MS),
			retainUntil: Math.min(observation.retainUntil, observation.fetchedAt + PRESENTATION_RETENTION_MS),
		});
		this.#usagePresentations.set(observation.credentialId, stored);
		const persisted = this.#persistedPresentations.get(key) ?? {
			credentialId: observation.credentialId,
			provider: observation.provider,
			identityDigest: observation.identityDigest,
		};
		persisted.usage = refusal ? { ...stored, acceptedAfterRefusal: refusal.deniedAt } : stored;
		this.#persistedPresentations.set(key, persisted);
		if (refusal && !refusal.ended) this.#usageRefusals.end(key, refusal);
		this.#queuePresentationWrite();
	}

	/** Persist an explicit usage/check report for the current credential identity. */
	recordCredentialUsage(provider: Provider, credentialId: number, report: SafeUsageReport): void {
		const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
		if (!entry || entry.provider !== provider) return;
		const fetchedAt = Number.isFinite(report.fetchedAt) ? report.fetchedAt : Date.now();
		this.recordUsagePresentation({
			credentialId,
			provider,
			inventoryGeneration: this.#generation,
			identityDigest: this.#identityDigestForEntry(entry),
			usage: safePresentationUsageReport(report),
			fetchedAt,
			freshUntil: fetchedAt + PRESENTATION_FRESH_MS,
			retainUntil: fetchedAt + PRESENTATION_RETENTION_MS,
		});
	}

	/**
	 * Per-credential usage hook consumed by `AuthStorage.#getUsageReport`. Pulls
	 * the aggregate broker `/v1/usage` once and serves all callers from the
	 * same response (coalesced + cached), then matches the credential to a
	 * report by provider + identity (accountId / email / projectId).
	 *
	 * The broker already aggregates with its own 30s TTL on the server side; our
	 * 15s client TTL is below that so we usually re-use the broker's cache too.
	 */
	async getUsageReport(
		provider: Provider,
		credential: OAuthCredential,
		signal?: AbortSignal,
	): Promise<UsageReport | null> {
		let reports: UsageReport[] | null;
		try {
			reports = await this.#raceWithSignal(this.#loadUsageReports(provider), signal);
		} catch (error) {
			// A caller cancellation is control flow, not a missing usage report.
			// Preserve it so selection/dispatch can stop promptly; only ordinary
			// broker/provider failures degrade to "no usage".
			if (signal?.aborted) throw error;
			return null;
		}
		if (!reports) return null;
		// A report that proves a recovery has ended the refusal by now, so any match left is not this account's.
		const entry = this.#snapshot.credentials.find(
			candidate =>
				candidate.provider === provider &&
				candidate.credential.type === "oauth" &&
				candidate.credential.access === credential.access,
		);
		if (entry && this.#isUsageRefused(entry)) return null;
		return matchUsageReport(reports, provider, credential, this.#usageMatchContext(provider));
	}

	/**
	 * Reject the awaited promise when the caller's signal aborts, without
	 * affecting the shared upstream fetch. Used to give each caller their
	 * own cancel without one caller's abort cascading into a peer's in-flight
	 * request through the single-flight `#usageInflight`.
	 */
	#raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		if (!signal) return promise;
		if (signal.aborted) return Promise.reject(new Error("auth-broker request aborted"));
		return new Promise<T>((resolve, reject) => {
			const onAbort = (): void => {
				signal.removeEventListener("abort", onAbort);
				reject(new Error("auth-broker request aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(
				value => {
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				err => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	#usageMatchContext(provider: string): UsageMatchContext {
		let credentialCount = 0;
		const claimedOrganizationIds = new Set<string>();
		for (const entry of this.#snapshot.credentials) {
			if (entry.provider !== provider || entry.credential.type !== "oauth") continue;
			credentialCount += 1;
			const organizationId = normalizeOrganizationId(entry.credential.organizationId);
			if (organizationId) claimedOrganizationIds.add(organizationId);
		}
		return { credentialCount, claimedOrganizationIds };
	}

	#identityDigestForEntry(entry: SnapshotEntry): string {
		const credential = entry.credential;
		const identity =
			credential.type === "oauth"
				? {
						accountId: credential.accountId ?? null,
						email: credential.email?.trim().toLowerCase() ?? null,
						projectId: credential.projectId ?? null,
						enterpriseUrl: credential.enterpriseUrl ?? null,
						mcpBinding: credential.mcpBinding ?? null,
						...(credential.organizationId ? { organizationId: credential.organizationId } : {}),
					}
				: { type: credential.type };
		return createHash("sha256")
			.update(JSON.stringify({ id: entry.id, provider: entry.provider, type: credential.type, identity }))
			.digest("hex");
	}

	#reconcileUsagePresentations(): void {
		for (const [credentialId, cached] of this.#usagePresentations) {
			const entry = this.#snapshot.credentials.find(candidate => candidate.id === credentialId);
			if (
				!entry ||
				entry.provider !== cached.provider ||
				this.#identityDigestForEntry(entry) !== cached.identityDigest
			) {
				this.#usagePresentations.delete(credentialId);
				continue;
			}
			this.#usagePresentations.set(credentialId, { ...cached, inventoryGeneration: this.#generation });
		}
	}

	/**
	 * Apply the broker's refusals for the providers this response covers. A report
	 * missing from the response says nothing by itself, so only a listed account
	 * loses its older quota, and a broker that sends no list changes nothing.
	 * Aggregate and scoped responses can arrive out of order, so one generated
	 * before a known refusal cannot end it.
	 */
	#recordUsageDenials({ denied, generatedAt }: UsageResponse, provider: Provider | undefined): void {
		if (!denied) return;
		const deniedById = new Map(denied.map(entry => [entry.credentialId, entry]));
		const scope = provider && resolveOAuthStorageProvider(provider);
		for (const entry of this.#snapshot.credentials) {
			if (scope && entry.provider !== scope) continue;
			const listed = deniedById.get(entry.id);
			if (listed) {
				this.#recordUsageRefusal(entry, { deniedAt: listed.deniedAt, token: listed.token });
				continue;
			}
			const key = presentationRecordKey(entry.provider, this.#identityDigestForEntry(entry));
			const known = this.#usageRefusals.get(key);
			if (known && !known.ended && !known.direct && generatedAt > known.deniedAt)
				this.#usageRefusals.end(key, known);
		}
	}

	/**
	 * A broker that sends no `denied` list may also date a report by when a later profile lookup finished, so
	 * its reports cannot show that a refused account recovered. Leave those out until this client gets an
	 * answer itself, the account signs in again, or the broker is updated. Cached responses are filtered again
	 * when read, because the refusal can be newer than the response.
	 */
	#withoutUnprovenRecoveries({ reports, denied }: Pick<UsageResponse, "reports" | "denied">): UsageReport[] {
		if (denied) return reports;
		const credentials = this.#snapshot.credentials.flatMap(entry =>
			entry.credential.type === "oauth" ? [{ entry, credential: entry.credential }] : [],
		);
		const refused = new Set(
			credentials.filter(({ entry }) => this.#isUsageRefused(entry)).map(({ entry }) => entry.id),
		);
		if (refused.size === 0) return reports;
		const refusedProviders = new Set(
			credentials.flatMap(({ entry }) => (refused.has(entry.id) ? [entry.provider] : [])),
		);
		return reports.filter(report => {
			if (!refusedProviders.has(report.provider)) return true;
			const matches = credentials.filter(({ entry, credential }) =>
				matchUsageReport([report], entry.provider, credential, this.#usageMatchContext(entry.provider)),
			);
			// Members of one organization can match by its id; the email tells them apart.
			const email = readMetadataString(report.metadata ?? {}, "email")?.toLowerCase();
			const sameEmail = matches.filter(
				({ credential }) => email && credential.email?.trim().toLowerCase() === email,
			);
			const owners = sameEmail.length > 0 ? sameEmail : matches;
			// A report without a known owner may be the refused account's, so it is left out too.
			return owners.some(({ entry }) => !refused.has(entry.id));
		});
	}

	#isUsageRefused(entry: SnapshotEntry): boolean {
		if (entry.credential.type !== "oauth") return false;
		const refusal = this.peekCachedUsageRefusal(entry.provider, entry.id);
		return (
			refusal !== undefined &&
			!refusal.ended &&
			refusal.token === usageRefusalToken(entry.credential.access) &&
			refusal.deniedAt > Date.now() - PRESENTATION_RETENTION_MS
		);
	}

	#recordUsageReports(reports: UsageReport[], epoch: number, provesRecovery: boolean): void {
		if (this.#usageCacheEpoch !== epoch) return;
		for (const entry of this.#snapshot.credentials) {
			if (entry.credential.type !== "oauth") continue;
			if (!provesRecovery && this.#isUsageRefused(entry)) continue;
			const report = matchUsageReport(
				reports,
				entry.provider,
				entry.credential,
				this.#usageMatchContext(entry.provider),
			);
			if (!report) continue;
			const fetchedAt = Number.isFinite(report.fetchedAt) ? report.fetchedAt : Date.now();
			this.recordUsagePresentation({
				credentialId: entry.id,
				provider: entry.provider,
				inventoryGeneration: this.#generation,
				identityDigest: this.#identityDigestForEntry(entry),
				usage: safePresentationUsageReport(report),
				fetchedAt,
				freshUntil: fetchedAt + PRESENTATION_FRESH_MS,
				retainUntil: fetchedAt + PRESENTATION_RETENTION_MS,
			});
		}
	}

	#loadUsageReports(provider?: Provider): Promise<UsageReport[] | null> {
		if (provider) {
			const cached = this.#scopedUsageCache.get(provider);
			if (cached && Date.now() - cached.fetchedAt < USAGE_CACHE_TTL_MS)
				return Promise.resolve(this.#withoutUnprovenRecoveries(cached));
			const failedAt = this.#scopedUsageFailures.get(provider);
			if (failedAt !== undefined && Date.now() - failedAt < USAGE_CACHE_TTL_MS) return Promise.resolve(null);
			const existing = this.#scopedUsageInflight.get(provider);
			if (existing) return existing;
			const epoch = this.#usageCacheEpoch;
			const inflight = this.#client
				.fetchUsage(undefined, provider)
				.then(body => {
					const reports = this.#withoutUnprovenRecoveries(body);
					if (this.#usageCacheEpoch === epoch) {
						this.#scopedUsageCache.set(provider, { reports, denied: body.denied, fetchedAt: Date.now() });
						this.#scopedUsageFailures.delete(provider);
						this.#recordUsageDenials(body, provider);
						this.#recordUsageReports(reports, epoch, body.denied !== undefined);
					}
					return reports;
				})
				.catch(error => {
					logger.warn("auth-broker scoped usage fetch failed", {
						provider,
						error: cleanReason(error) ?? "Usage unavailable.",
					});
					if (this.#usageCacheEpoch === epoch) this.#scopedUsageFailures.set(provider, Date.now());
					return null;
				})
				.finally(() => {
					if (this.#scopedUsageInflight.get(provider) === inflight) {
						this.#scopedUsageInflight.delete(provider);
					}
				});
			this.#scopedUsageInflight.set(provider, inflight);
			return inflight;
		}
		const cached = this.#usageCache;
		if (cached && Date.now() - cached.fetchedAt < USAGE_CACHE_TTL_MS) {
			return Promise.resolve(this.#withoutUnprovenRecoveries(cached));
		}
		if (this.#usageInflight) return this.#usageInflight;
		const epoch = this.#usageCacheEpoch;
		const inflight = this.#client
			.fetchUsage()
			.then(body => {
				const reports = this.#withoutUnprovenRecoveries(body);
				if (this.#usageCacheEpoch === epoch) {
					this.#usageCache = { reports, denied: body.denied, fetchedAt: Date.now() };
					this.#recordUsageDenials(body, undefined);
					this.#recordUsageReports(reports, epoch, body.denied !== undefined);
				}
				return reports;
			})
			.catch(error => {
				logger.warn("auth-broker usage fetch failed", { error: String(error) });
				return null;
			})
			.finally(() => {
				if (this.#usageCacheEpoch === epoch) this.#usageInflight = undefined;
			});
		this.#usageInflight = inflight;
		return inflight;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#backgroundAbort.abort();
		this.#usageRefusals.close();
		// Keep the original rejection for flushPresentationPersistence without
		// creating a second rejected promise via a detached finally().
		const clear = () => this.#persistedPresentations.clear();
		void this.#presentationWriteChain.then(clear, error => {
			clear();
			logger.warn("auth-broker presentation sidecar write failed during close", { error: String(error) });
		});
		this.#snapshotListeners.clear();
		this.#cache.clear();
		this.#usagePresentations.clear();
		this.#inventoryMetadata.clear();
		this.#inventorySyncInflight = undefined;
	}
}

function isErrorStatus(error: unknown, status: number): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { status?: unknown }).status === status
	);
}

function snapshotIdentityLabel(entry: SnapshotEntry): string | null {
	if (entry.credential.type !== "oauth") return null;
	return formatOAuthIdentityLabel(entry.credential);
}

/**
 * Payload-free identity fields of an active OAuth snapshot row, matching what the local SQLite inventory exposes, so
 * inventory consumers (`gjc accounts prefer`) can find a unique email, account id, or organization id in broker mode.
 */
function snapshotIdentityFields(
	entry: SnapshotEntry,
): Pick<CredentialInventoryRecord, "accountId" | "email" | "projectId" | "organizationId" | "organizationName"> {
	const credential = entry.credential;
	if (credential.type !== "oauth") return {};
	return {
		...(credential.accountId ? { accountId: credential.accountId } : {}),
		...(credential.email ? { email: credential.email } : {}),
		...(credential.projectId ? { projectId: credential.projectId } : {}),
		...(credential.organizationId ? { organizationId: credential.organizationId } : {}),
		...(credential.organizationName ? { organizationName: credential.organizationName } : {}),
	};
}

function safePresentationUsageReport(report: UsageReport): SafeUsageReport {
	const sanitize = (value: string): string =>
		(cleanReason(value) ?? "Usage unavailable.")
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 160);
	const { raw: _raw, metadata: _metadata, ...safe } = report;
	return {
		...safe,
		limits: safe.limits.map(limit => {
			const { accountId: _accountId, projectId: _projectId, orgId: _orgId, ...scope } = limit.scope;
			return {
				...limit,
				id: sanitize(limit.id),
				label: sanitize(limit.label),
				...(limit.window
					? { window: { ...limit.window, id: sanitize(limit.window.id), label: sanitize(limit.window.label) } }
					: {}),
				...(limit.notes ? { notes: limit.notes.map(sanitize) } : {}),
				scope,
			};
		}),
	};
}

function cloneUsagePresentation(observation: CachedUsagePresentation): CachedUsagePresentation {
	return {
		...observation,
		usage: {
			...observation.usage,
			limits: observation.usage.limits.map(limit => ({
				...limit,
				scope: { ...limit.scope },
				window: limit.window ? { ...limit.window } : undefined,
				amount: { ...limit.amount },
				notes: limit.notes ? [...limit.notes] : undefined,
			})),
			metadata: observation.usage.metadata ? { ...observation.usage.metadata } : undefined,
		},
	};
}

/** Facts about the provider's stored credentials that a usage report match must respect. */
interface UsageMatchContext {
	/** Stored OAuth credentials for the provider; a report without identity can only belong to a sole credential. */
	credentialCount: number;
	/** Organizations the provider's stored credentials are scoped to. */
	claimedOrganizationIds: ReadonlySet<string>;
}

/**
 * Match a broker-supplied usage report to a specific OAuth credential. The
 * broker returns aggregate reports across all credentials it manages, so we
 * pick the one whose identity (accountId / email / projectId) and organization
 * line up with the credential the caller is asking about. Missing or ambiguous
 * usage data is safer than assigning another credential's limits.
 *
 * Ownership must be shown by the report itself. A lone returned report is not
 * evidence: when one credential's usage fetch fails, the broker returns only
 * the others' reports. So a report is taken without an identity match only
 * when the provider has a single stored credential. A credential stored
 * without an organization never takes a report whose organization another
 * stored credential claims.
 */
function matchUsageReport(
	reports: UsageReport[],
	provider: Provider,
	credential: OAuthCredential,
	context: UsageMatchContext,
): UsageReport | null {
	const organizationId = normalizeOrganizationId(credential.organizationId);
	const candidates = reports.filter(report => {
		if (report.provider !== provider) return false;
		const reportOrganizationId = normalizeOrganizationId(
			readMetadataString((report.metadata ?? {}) as Record<string, unknown>, "orgId"),
		);
		if (organizationId) return reportOrganizationId === organizationId;
		return reportOrganizationId === undefined || !context.claimedOrganizationIds.has(reportOrganizationId);
	});
	if (candidates.length === 0) return null;
	if (candidates.length === 1 && context.credentialCount === 1) return candidates[0];
	const accountId = credential.accountId?.trim().toLowerCase();
	const email = credential.email?.trim().toLowerCase();
	const projectId = credential.projectId?.trim().toLowerCase();
	for (const report of candidates) {
		if (reportMatchesIdentity(report, accountId, email, projectId)) return report;
	}
	return null;
}

function normalizeOrganizationId(organizationId: string | undefined): string | undefined {
	const normalized = organizationId?.trim().toLowerCase();
	return normalized ? normalized : undefined;
}

function reportMatchesIdentity(
	report: UsageReport,
	accountId: string | undefined,
	email: string | undefined,
	projectId: string | undefined,
): boolean {
	const metadata = (report.metadata ?? {}) as Record<string, unknown>;
	if (accountId) {
		const metaAccount = readMetadataString(metadata, "accountId") ?? readMetadataString(metadata, "account_id");
		if (metaAccount && metaAccount.toLowerCase() === accountId) return true;
		for (const limit of report.limits) {
			if (limit.scope.accountId?.toLowerCase() === accountId) return true;
		}
	}
	if (email) {
		const metaEmail = readMetadataString(metadata, "email");
		if (metaEmail && metaEmail.toLowerCase() === email) return true;
	}
	if (projectId) {
		const metaProject = readMetadataString(metadata, "projectId") ?? readMetadataString(metadata, "project_id");
		if (metaProject && metaProject.toLowerCase() === projectId) return true;
		for (const limit of report.limits) {
			if (limit.scope.projectId?.toLowerCase() === projectId) return true;
		}
	}
	return false;
}

function readMetadataString(metadata: Record<string, unknown>, key: string): string | undefined {
	const value = metadata[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
