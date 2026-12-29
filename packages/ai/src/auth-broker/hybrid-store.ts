/**
 * Broker-backed credential store that keeps logins the broker will not serve on
 * this machine.
 *
 * A broker can accept a login yet never hand it back, e.g. one whose version
 * pauses the provider; the login would vanish on the next snapshot. When an
 * upload comes back unserved, {@link HybridAuthCredentialStore} saves the login
 * in the local SQLite store (`agent.db`) instead and records the provider there,
 * so it keeps resolving locally across restarts. Every other provider goes to
 * the broker.
 *
 * ```ts
 * const store = new HybridAuthCredentialStore({
 * 	broker: remoteStore,
 * 	local: await SqliteAuthCredentialStore.open(getAgentDbPath()),
 * });
 * ```
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import { logger } from "@gajae-code/utils";
import type {
	AuthCredential,
	AuthCredentialIfAbsentResult,
	AuthCredentialSelector,
	AuthCredentialSnapshotEntry,
	AuthCredentialStore,
	BindUnboundCredentialsToOriginOptions,
	CachedCredentialHealth,
	CachedUsagePresentation,
	CredentialInventoryRecord,
	CredentialOriginTransition,
	SafeUsageReport,
	SnapshotCredential,
	StoredAuthCredential,
	UsageRefusal,
} from "../auth-storage";
import { SqliteAuthCredentialStore, selectOrganizationMatches } from "../auth-storage";
import type { Provider } from "../types";
import type { RemoteAuthCredentialStore } from "./remote-store";
import { AuthBrokerMutationRejectedError, AuthBrokerUnservedProviderError } from "./remote-store";

/** The two stores {@link HybridAuthCredentialStore} splits providers between. */
export interface HybridAuthCredentialStoreOptions {
	broker: RemoteAuthCredentialStore;
	/** Opened local SQLite store. Omit with {@link localPath} for read-only broker-only startup. */
	local?: SqliteAuthCredentialStore;
	/** Path used to lazily open the writable local store before fallback or recovery writes. */
	localPath?: string;
	/** Broker authority hash for tracking pending revocations. */
	brokerAuthority?: string;
}

function legacyLocalCredentialError(legacyProviders: readonly string[]): Error {
	return new Error(
		`Legacy local credentials have no recorded broker identity; refusing to assign them to the configured broker. Preserve agent.db and restore its original broker identity, or use a fresh configuration directory and relogin with: ${legacyProviders.map(provider => `gjc auth-broker login ${JSON.stringify(provider)}`).join("; ")}`,
	);
}

const BROKER_RECOVERY_TABLES = [
	"auth_broker_local_providers",
	"auth_broker_pending_revocations",
	"auth_broker_fallback_intents",
] as const;

function hasBrokerRecoveryState(db: Database): boolean {
	const tables = new Set(
		db
			.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map(row => row.name),
	);
	for (const table of BROKER_RECOVERY_TABLES) {
		if (!tables.has(table)) continue;
		if (db.query(`SELECT 1 AS present FROM "${table}" LIMIT 1`).get()) return true;
	}
	return false;
}

/**
 * {@link AuthCredentialStore} over a broker store plus the local SQLite store,
 * split by provider. Local providers (those `local` lists in
 * {@link SqliteAuthCredentialStore.listBrokerLocalProviders}) are read, written,
 * refreshed, and blocked in SQLite; the broker's rows for them are hidden. Every
 * other provider goes to the broker exactly as with
 * {@link RemoteAuthCredentialStore}, until an upload for it comes back unserved
 * ({@link AuthBrokerUnservedProviderError}): then the login is saved locally and
 * the provider becomes local. Logging out of a local provider's last login
 * returns it to the broker for the next login.
 *
 * Row ids share one number space: a local row carries its SQLite id negated, so
 * id-only calls (blocks, disables, refresh) route without a provider.
 *
 * Limits for local providers: usage reports come only from the broker, so local
 * providers report no usage.
 */
export class HybridAuthCredentialStore implements AuthCredentialStore {
	static readonly #imports = new WeakMap<SqliteAuthCredentialStore, Promise<void>>();
	static readonly #uploads = new WeakMap<SqliteAuthCredentialStore, Set<string>>();
	readonly #broker: RemoteAuthCredentialStore;
	/** Incarnation bound when this store was constructed; later replacement snapshots must not retarget pins. */
	readonly #resolutionBrokerIncarnation: string | undefined;
	#local: SqliteAuthCredentialStore | undefined;
	readonly #localPath: string | undefined;
	#localOpen: Promise<SqliteAuthCredentialStore> | undefined;
	readonly #brokerAuthority: string | undefined;
	#localProviders: Set<string>;
	readonly #intentOwners = new Map<string, string>();
	#lazyProbeSignature: string | undefined;
	#closed = false;

	constructor(opts: HybridAuthCredentialStoreOptions) {
		this.#broker = opts.broker;
		this.#resolutionBrokerIncarnation = opts.broker.brokerIncarnation;
		this.#local = opts.local;
		this.#localPath = opts.localPath;
		if (!opts.local && !opts.localPath) {
			throw new Error("HybridAuthCredentialStore requires a local store or localPath");
		}
		// Compute broker authority from the broker client's URL if not provided
		this.#brokerAuthority =
			opts.brokerAuthority ??
			(opts.broker.client ? createHash("sha256").update(opts.broker.client.baseUrl).digest("hex") : undefined);
		if (!this.#brokerAuthority) {
			throw new Error(
				"Missing broker identity; configure the original broker URL and relogin with gjc auth-broker login <provider>. Preserve agent.db; credentials cannot be assigned to an unknown broker.",
			);
		}
		if (opts.local) {
			const legacyProviders = opts.local.listBrokerLocalProviders("legacy-default");
			if (legacyProviders.length > 0) throw legacyLocalCredentialError(legacyProviders);
			// Read authoritative routing from database; this will propagate errors if the database is inaccessible
			this.#localProviders = new Set(opts.local.listBrokerLocalProviders(this.#brokerAuthority));
		} else {
			// Discovery already verified no local recovery state exists; open lazily before writes
			// or before reads observe recovery state committed by another process.
			this.#localProviders = new Set();
		}
	}

	#requireLocal(): SqliteAuthCredentialStore {
		if (!this.#local) {
			throw new Error("Local credential store is unavailable until a writable fallback store is opened");
		}
		return this.#local;
	}

	#openLocalSync(): SqliteAuthCredentialStore {
		if (!this.#localPath) throw new Error("Missing local credential store path");
		const db = new Database(this.#localPath);
		try {
			return new SqliteAuthCredentialStore(db);
		} catch (error) {
			db.close();
			throw error;
		}
	}

	/**
	 * Lazy broker-only stores are probed read-only until recovery state exists so a
	 * read-only agent directory never needs a writable database. Another process can
	 * commit a fallback marker at any time, so reads must probe committed state before
	 * answering from an empty provider set.
	 */
	#probeLazyLocalState(): void {
		if (this.#local || !this.#localPath) return;
		const dbStat = fsSync.statSync(this.#localPath, { throwIfNoEntry: false });
		if (!dbStat) {
			this.#lazyProbeSignature = undefined;
			return;
		}
		if (!dbStat.isFile()) {
			throw new Error(`Local auth database path is not a regular file: ${this.#localPath}`);
		}
		const walPath = `${this.#localPath}-wal`;
		const shmPath = `${this.#localPath}-shm`;
		const walStat = fsSync.statSync(walPath, { throwIfNoEntry: false });
		const shmStat = fsSync.statSync(shmPath, { throwIfNoEntry: false });
		const signature = `${dbStat.size}:${dbStat.mtimeMs}:${walStat?.size ?? 0}:${walStat?.mtimeMs ?? 0}`;
		if (signature === this.#lazyProbeSignature) return;

		const journalStat = fsSync.statSync(`${this.#localPath}-journal`, { throwIfNoEntry: false });
		if ((journalStat?.size ?? 0) > 0) {
			throw new Error(
				"Local auth database has an uncheckpointed journal file; refusing to guess broker recovery state",
			);
		}
		let db: Database;
		if ((walStat?.size ?? 0) > 0) {
			if ((shmStat?.size ?? 0) === 0) {
				throw new Error(
					"Local auth database has WAL frames without shared-memory state; cannot safely inspect broker recovery state",
				);
			}
			db = new Database(this.#localPath, { readonly: true });
		} else {
			const bytes = fsSync.readFileSync(this.#localPath);
			if (bytes.length === 0) {
				this.#lazyProbeSignature = signature;
				return;
			}
			if (bytes.length < 100 || bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") {
				throw new Error(`Local auth database is not a valid SQLite database: ${this.#localPath}`);
			}
			const copy = Buffer.from(bytes);
			if (copy[18] === 2) copy[18] = 1;
			if (copy[19] === 2) copy[19] = 1;
			db = Database.deserialize(copy, { readonly: true });
		}
		let hasRecoveryState: boolean;
		try {
			hasRecoveryState = hasBrokerRecoveryState(db);
		} finally {
			db.close();
		}
		if (!hasRecoveryState) {
			this.#lazyProbeSignature = signature;
			return;
		}

		const local = this.#openLocalSync();
		const legacyProviders = local.listBrokerLocalProviders("legacy-default");
		if (legacyProviders.length > 0) {
			local.close();
			throw legacyLocalCredentialError(legacyProviders);
		}
		this.#local = local;
	}

	/** Open the local store writable before any fallback or recovery write. */
	async #ensureLocalWritable(): Promise<SqliteAuthCredentialStore> {
		if (this.#local) return this.#local;
		if (!this.#localPath) throw new Error("Missing local credential store path");
		if (!this.#localOpen) {
			const opening = SqliteAuthCredentialStore.open(this.#localPath).then(local => {
				if (this.#closed) {
					local.close();
					throw new Error("Hybrid credential store is closed");
				}
				if (this.#local) {
					local.close();
					return this.#local;
				}
				const legacyProviders = local.listBrokerLocalProviders("legacy-default");
				if (legacyProviders.length > 0) {
					local.close();
					throw legacyLocalCredentialError(legacyProviders);
				}
				this.#local = local;
				this.#refreshLocalProviders();
				return local;
			});
			this.#localOpen = opening;
			void opening.catch(() => {
				if (this.#localOpen === opening) this.#localOpen = undefined;
			});
		}
		return await this.#localOpen;
	}

	/** Re-read authoritative routing from the database rather than using the constructor-time cache. */
	#refreshLocalProviders(): void {
		if (!this.#local) {
			this.#probeLazyLocalState();
			if (!this.#local) {
				this.#localProviders = new Set();
				return;
			}
		}
		this.#localProviders = new Set(this.#local.listBrokerLocalProviders(this.#brokerAuthority));
	}

	#writeIntent(provider: string, mode: "upsert" | "replace"): void {
		if (!this.#brokerAuthority) return;
		const owner = this.#requireLocal().writeFallbackIntent(this.#brokerAuthority, provider, mode);
		this.#intentOwners.set(provider, owner);
	}

	#completeIntent(provider: string): void {
		const owner = this.#intentOwners.get(provider);
		if (this.#brokerAuthority && owner && this.#local) {
			this.#local.deleteFallbackIntent(this.#brokerAuthority, provider, owner);
		}
	}

	/** Marker inspection and local writes share the last-credential removal transaction lock. */
	#writeLocal<T>(provider: string, write: (qualified: string) => T): T | undefined {
		if (!this.#local) this.#refreshLocalProviders();
		if (!this.#local) return undefined;
		return this.#local.withWriteLock(() => {
			this.#refreshLocalProviders();
			if (!this.#localProviders.has(provider)) return undefined;
			return write(this.#qualifyLocalProvider(provider));
		});
	}

	/**
	 * Route `provider` and, when it goes to the broker, reserve its upload intent in the same
	 * write-locked transaction. Releasing the route check before reserving the intent lets a
	 * concurrent fallback mark the provider local in between, after which a successful broker
	 * upload would be hidden behind the local marker.
	 */
	#writeLocalOrReserveUpload<T>(
		provider: string,
		mode: "upsert" | "replace",
		write: (qualified: string) => T,
	): { kind: "local"; value: T } | { kind: "broker" } {
		return this.#requireLocal().withWriteLock(() => {
			this.#assertNoUnresolvedIntent(provider);
			this.#refreshLocalProviders();
			if (this.#localProviders.has(provider)) {
				return { kind: "local", value: write(this.#qualifyLocalProvider(provider)) };
			}
			this.#writeIntent(provider, mode);
			return { kind: "broker" };
		});
	}

	/** Qualify a provider name with broker authority for credential isolation in SQLite. */
	#qualifyLocalProvider(provider: string): string {
		// When storing local credentials, scope them by broker authority to prevent credential
		// mixing when multiple brokers fall back for the same provider in the same agent.db.
		// NO FALLBACK: credentials stored under one broker authority must NEVER be read under another.
		if (!this.#brokerAuthority) return provider;
		return `${this.#brokerAuthority}:${provider}`;
	}

	close(): void {
		this.#closed = true;
		this.#broker.close();
		this.#local?.close();
	}

	/** Report unresolved revocations; the current protocol cannot safely retry them by ID. */
	async retryPendingRevocations(): Promise<void> {
		if (!this.#brokerAuthority) return;
		this.#refreshLocalProviders();
		if (!this.#local) return;
		const pending = this.#local.listPendingRevocations(this.#brokerAuthority);
		if (pending.length > 0) this.#reportUnresolvedRevocations(pending.length);
	}

	/** A snapshot cannot prove an interrupted upload did not create hidden broker rows. */
	#assertNoUnresolvedIntent(provider?: string, allowInFlight = false): void {
		if (!this.#brokerAuthority) return;
		this.#refreshLocalProviders();
		if (!this.#local) return;
		const local = this.#local;
		const intent = local
			.listFallbackIntents(this.#brokerAuthority)
			.find(
				intent =>
					(provider === undefined || intent.provider === provider) &&
					!(
						allowInFlight &&
						HybridAuthCredentialStore.#uploads.get(local)?.has(this.#qualifyLocalProvider(intent.provider))
					),
			);
		if (!intent) return;
		throw new Error(
			`Cannot use or logout of ${intent.provider}: an interrupted broker upload has an unverified outcome. Preserve agent.db and re-sync with the broker administrator to revoke all credentials from that upload, including hidden rows. After confirmed revocation, use a fresh configuration directory and relogin with: gjc auth-broker login ${JSON.stringify(intent.provider)}. Retrying the upload cannot safely resolve this intent.`,
		);
	}

	async #upload<T>(provider: string, operation: () => Promise<T>): Promise<T> {
		const local = this.#requireLocal();
		let active = HybridAuthCredentialStore.#uploads.get(local);
		if (!active) {
			active = new Set();
			HybridAuthCredentialStore.#uploads.set(local, active);
		}
		const key = this.#qualifyLocalProvider(provider);
		active.add(key);
		try {
			return await operation();
		} catch (error) {
			// Authorization is checked before the broker dispatches a credential mutation.
			if (error instanceof AuthBrokerMutationRejectedError) this.#completeIntent(provider);
			throw error;
		} finally {
			active.delete(key);
		}
	}

	refreshSnapshot(signal?: AbortSignal): Promise<unknown> {
		return this.#broker.refreshSnapshot(signal);
	}

	onSnapshotChanged(listener: () => void): () => void {
		const unsubscribe = this.#broker.onSnapshotChanged?.(listener);
		return unsubscribe ?? (() => {});
	}

	/** Bind legacy rows on whichever store owns `provider`: the local fallback SQLite or the broker. */
	async bindUnboundCredentialsToOriginRemote(provider: string, baseUrl: string): Promise<number> {
		this.#refreshLocalProviders();
		this.#assertNoUnresolvedIntent(provider);
		if (!this.#localProviders.has(provider)) {
			const bind = this.#broker.bindUnboundCredentialsToOriginRemote;
			if (!bind) throw new Error("This credential store cannot bind legacy credentials atomically.");
			return bind.call(this.#broker, provider, baseUrl);
		}
		return this.#requireLocal().bindUnboundCredentialsToOrigin(this.#qualifyLocalProvider(provider), baseUrl);
	}

	/**
	 * Start pinning legacy rows for an endpoint move on the store that owns `provider`.
	 * Broker-routed providers keep the broker's credential-write guard across the commit;
	 * locally routed fallback providers bind in the local SQLite transaction.
	 */
	async beginCredentialOriginTransitionRemote(provider: string, baseUrl: string): Promise<CredentialOriginTransition> {
		this.#refreshLocalProviders();
		this.#assertNoUnresolvedIntent(provider);
		if (!this.#localProviders.has(provider)) {
			const transition = this.#broker.beginCredentialOriginTransitionRemote;
			if (!transition) throw new Error("This credential store cannot bind legacy credentials atomically.");
			return transition.call(this.#broker, provider, baseUrl);
		}
		const changed = this.#requireLocal().bindUnboundCredentialsToOrigin(
			this.#qualifyLocalProvider(provider),
			baseUrl,
		);
		return { bound: changed, verify: async () => undefined, release: async () => undefined };
	}

	/** Local synchronous binding hook for the final endpoint rename lock. Broker rows bind remotely. */
	bindUnboundCredentialsToOrigin(
		provider: string,
		baseUrl: string,
		options?: BindUnboundCredentialsToOriginOptions,
	): number {
		this.#refreshLocalProviders();
		this.#assertNoUnresolvedIntent(provider);
		if (!this.#localProviders.has(provider)) return 0;
		return this.#requireLocal().bindUnboundCredentialsToOrigin(
			this.#qualifyLocalProvider(provider),
			baseUrl,
			options,
		);
	}

	/** Delegate to the local write lock when local fallback rows exist; broker writes use their own guard. */
	withWriteLock<T>(fn: () => T): T {
		this.#refreshLocalProviders();
		return this.#local ? this.#local.withWriteLock(fn) : fn();
	}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		this.#assertNoUnresolvedIntent(provider, true);
		this.#refreshLocalProviders();
		if (provider !== undefined) {
			if (this.#localProviders.has(provider)) {
				// Use qualified provider name to isolate credentials by broker authority
				const rows = this.#requireLocal().listAuthCredentials(this.#qualifyLocalProvider(provider));
				return rows.map(row => toHybridRow(row, provider));
			}
			return this.#broker.listAuthCredentials(provider);
		}
		const rows = this.#broker.listAuthCredentials().filter(row => !this.#localProviders.has(row.provider));
		for (const local of this.#localProviders) {
			// Use qualified provider name to isolate credentials by broker authority
			const localRows = this.#requireLocal().listAuthCredentials(this.#qualifyLocalProvider(local));
			for (const row of localRows) rows.push(toHybridRow(row, local));
		}
		return rows;
	}

	updateAuthCredential(id: number, credential: AuthCredential): void {
		if (isLocalId(id)) this.#requireLocal().updateAuthCredential(-id, credential);
		else this.#broker.updateAuthCredential(id, credential);
	}

	deleteAuthCredential(id: number, disabledCause: string): void {
		this.#assertNoUnresolvedIntent();
		if (!isLocalId(id)) {
			this.#broker.deleteAuthCredential(id, disabledCause);
		} else {
			// Find the unqualified provider by searching through qualified local providers
			let provider: string | undefined;
			for (const qualifiedProvider of this.#localProviders) {
				const rows = this.#requireLocal().listAuthCredentials(this.#qualifyLocalProvider(qualifiedProvider));
				const row = rows.find(r => r.id === -id);
				if (row) {
					provider = qualifiedProvider;
					break;
				}
			}
			if (provider !== undefined) this.#assertNoPendingRevocations(provider);
			this.#requireLocal().deleteAuthCredential(-id, disabledCause);
			if (provider !== undefined) this.#returnToBrokerIfEmpty(provider);
		}
	}

	tryDisableAuthCredentialIfMatches(id: number, expectedData: string, disabledCause: string): boolean {
		return isLocalId(id)
			? this.#disableLocalCredential(id, () =>
					this.#requireLocal().tryDisableAuthCredentialIfMatches(-id, expectedData, disabledCause),
				)
			: this.#broker.tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause);
	}

	replaceAuthCredentialsForProvider(provider: string, credentials: AuthCredential[]): StoredAuthCredential[] {
		this.#assertNoUnresolvedIntent(provider);
		if (credentials.length === 0) this.#assertNoPendingRevocations(provider);
		return (
			this.#writeLocal(provider, qualified =>
				this.#replaceLocalCredentialsForProvider(provider, credentials, qualified),
			) ?? this.#broker.replaceAuthCredentialsForProvider(provider, credentials)
		);
	}

	/** Replace rows under the local write lock; an empty replacement clears routing only when no active rows remain. */
	#replaceLocalCredentialsForProvider(
		provider: string,
		credentials: AuthCredential[],
		qualified: string,
	): StoredAuthCredential[] {
		if (credentials.length === 0) this.#assertNoPendingRevocations(provider);
		const rows = this.#requireLocal()
			.replaceAuthCredentialsForProvider(qualified, credentials)
			.map(row => toHybridRow(row, provider));
		if (credentials.length === 0) this.#returnToBrokerIfEmpty(provider);
		return rows;
	}

	upsertAuthCredentialForProvider(provider: string, credential: AuthCredential): StoredAuthCredential[] {
		this.#assertNoUnresolvedIntent(provider);
		const local = this.#writeLocal(provider, qualified =>
			this.#requireLocal()
				.upsertAuthCredentialForProvider(qualified, credential)
				.map(row => toHybridRow(row, provider)),
		);
		if (local !== undefined) return local;
		try {
			return this.#broker.upsertAuthCredentialForProvider(provider, credential);
		} catch (error) {
			if (!(error instanceof AuthBrokerUnservedProviderError)) throw error;
			return this.#commitLocalFallback(provider, error, [credential], qualified =>
				this.#requireLocal()
					.upsertAuthCredentialForProvider(qualified, credential)
					.map(row => toHybridRow(row, provider)),
			);
		}
	}

	async replaceAuthCredentialsRemote(
		provider: string,
		credentials: AuthCredential[],
	): Promise<StoredAuthCredential[]> {
		await this.#ensureLocalWritable();
		const route = this.#writeLocalOrReserveUpload(provider, "replace", qualified =>
			this.#replaceLocalCredentialsForProvider(provider, credentials, qualified),
		);
		if (route.kind === "local") return route.value;

		try {
			const result = await this.#upload(provider, () =>
				this.#broker.replaceAuthCredentialsRemote(provider, credentials),
			);
			// Broker succeeded: delete the intent since we don't need recovery
			if (this.#brokerAuthority) {
				this.#completeIntent(provider);
			}
			return result;
		} catch (error) {
			if (error instanceof AuthBrokerUnservedProviderError) {
				this.#commitLocalFallback(provider, error, credentials, qualified =>
					this.#requireLocal().replaceAuthCredentialsForProvider(qualified, credentials),
				);
				return this.listAuthCredentials(provider);
			}
			// Any other error: leave the intent in place and rethrow
			// Ambiguous outcomes require explicit broker-side recovery, never an automatic retry.
			throw error;
		}
	}

	async upsertAuthCredentialRemote(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]> {
		await this.#ensureLocalWritable();
		const route = this.#writeLocalOrReserveUpload(provider, "upsert", qualified =>
			this.#requireLocal()
				.upsertAuthCredentialForProvider(qualified, credential)
				.map(row => toHybridRow(row, provider)),
		);
		if (route.kind === "local") return route.value;

		try {
			const result = await this.#upload(provider, () =>
				this.#broker.upsertAuthCredentialRemote(provider, credential),
			);
			// Broker succeeded: delete the intent since we don't need recovery
			if (this.#brokerAuthority) {
				this.#completeIntent(provider);
			}
			return result;
		} catch (error) {
			if (error instanceof AuthBrokerUnservedProviderError) {
				this.#commitLocalFallback(provider, error, [credential], qualified =>
					this.#requireLocal().upsertAuthCredentialForProvider(qualified, credential),
				);
				return this.listAuthCredentials(provider);
			}
			// Any other error: leave the intent in place and rethrow
			// Ambiguous outcomes require explicit broker-side recovery, never an automatic retry.
			throw error;
		}
	}

	async deleteAuthCredentialsRemote(provider: string, disabledCause: string): Promise<void> {
		this.#assertNoUnresolvedIntent(provider);
		// P2-2: Refresh routing state before mutations to ensure we're not using stale cache.
		// If another process marked this provider as local after we were constructed, we need to know.
		this.#refreshLocalProviders();

		if (!this.#localProviders.has(provider)) {
			await this.#broker.deleteAuthCredentialsRemote(provider, disabledCause);
		} else {
			// For local providers, first try to disable any hidden broker-side credentials
			// that were accepted but never served back (unserved credentials).
			// If this fails, the error propagates and prevents us from deleting local credentials,
			// ensuring the provider stays marked local until revocation succeeds.
			await this.#disableBrokerCredentialsForProvider(provider, disabledCause);
			this.#deleteLocalProviderCredentials(provider, disabledCause);
		}
	}

	upsertAuthCredentialForProviderIfAbsent(provider: string, credential: AuthCredential): AuthCredentialIfAbsentResult {
		this.#assertNoUnresolvedIntent(provider);
		let result = this.#writeLocal(provider, qualified =>
			this.#requireLocal().upsertAuthCredentialForProviderIfAbsent(qualified, credential),
		);
		if (result === undefined) {
			try {
				return this.#broker.upsertAuthCredentialForProviderIfAbsent(provider, credential);
			} catch (error) {
				if (!(error instanceof AuthBrokerUnservedProviderError)) throw error;
				result = this.#commitLocalFallback(provider, error, [credential], qualified =>
					this.#requireLocal().upsertAuthCredentialForProviderIfAbsent(qualified, credential),
				);
			}
		}
		return {
			...result,
			provider,
			entries: result.entries.map(row => toHybridRow(row, provider)),
		};
	}

	async upsertAuthCredentialRemoteIfAbsent?(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult> {
		await this.#ensureLocalWritable();
		const route = this.#writeLocalOrReserveUpload(provider, "upsert", qualified =>
			this.#requireLocal().upsertAuthCredentialForProviderIfAbsent(qualified, credential),
		);
		if (route.kind === "local") {
			const local = route.value;
			return { ...local, provider, entries: local.entries.map(row => toHybridRow(row, provider)) };
		}

		try {
			const result = await this.#upload(provider, () =>
				this.#broker.upsertAuthCredentialRemoteIfAbsent(provider, credential),
			);
			// Broker succeeded: delete the intent since we don't need recovery
			if (this.#brokerAuthority) {
				this.#completeIntent(provider);
			}
			return result;
		} catch (error) {
			if (error instanceof AuthBrokerUnservedProviderError) {
				const result = this.#commitLocalFallback(provider, error, [credential], qualified =>
					this.#requireLocal().upsertAuthCredentialForProviderIfAbsent(qualified, credential),
				);
				return {
					...result,
					provider,
					entries: result.entries.map(row => toHybridRow(row, provider)),
				};
			}
			// Any other error: leave the intent in place and rethrow
			// Ambiguous outcomes require explicit broker-side recovery, never an automatic retry.
			throw error;
		}
	}

	async insertAuthCredentialRemoteIfProviderEmpty(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult> {
		const local = await this.#ensureLocalWritable();
		// Stores sharing a connection must not overwrite each other's durable upload intent.
		const previous = HybridAuthCredentialStore.#imports.get(local);
		const completion = Promise.withResolvers<void>();
		HybridAuthCredentialStore.#imports.set(local, completion.promise);
		try {
			await previous;
			return await this.#insertAuthCredentialRemoteIfProviderEmpty(provider, credential);
		} finally {
			completion.resolve();
			if (HybridAuthCredentialStore.#imports.get(local) === completion.promise) {
				HybridAuthCredentialStore.#imports.delete(local);
			}
		}
	}

	async #insertAuthCredentialRemoteIfProviderEmpty(
		provider: string,
		credential: AuthCredential,
	): Promise<AuthCredentialIfAbsentResult> {
		const route = this.#writeLocalOrReserveUpload(provider, "upsert", qualified =>
			this.#requireLocal().insertAuthCredentialIfProviderEmpty(qualified, credential),
		);
		if (route.kind === "local") {
			const local = route.value;
			return { ...local, provider, entries: local.entries.map(row => toHybridRow(row, provider)) };
		}
		try {
			const result = await this.#upload(provider, () =>
				this.#broker.insertAuthCredentialRemoteIfProviderEmpty(provider, credential),
			);
			if (this.#brokerAuthority) this.#completeIntent(provider);
			return result;
		} catch (error) {
			if (!(error instanceof AuthBrokerUnservedProviderError)) throw error;
			const result = this.#commitLocalFallback(provider, error, [credential], qualified =>
				this.#requireLocal().insertAuthCredentialIfProviderEmpty(qualified, credential),
			);
			return { ...result, provider, entries: result.entries.map(row => toHybridRow(row, provider)) };
		}
	}

	deleteAuthCredentialsForProvider(provider: string, disabledCause: string): void {
		this.#assertNoUnresolvedIntent(provider);
		this.#assertNoPendingRevocations(provider);
		// P2-2: Refresh routing state before mutations to ensure we're not using stale cache.
		this.#refreshLocalProviders();

		if (!this.#localProviders.has(provider)) {
			this.#broker.deleteAuthCredentialsForProvider(provider, disabledCause);
		} else {
			// Use qualified provider name to isolate credentials by broker authority
			this.#requireLocal().deleteAuthCredentialsForProvider(this.#qualifyLocalProvider(provider), disabledCause);
			this.#returnToBrokerIfEmpty(provider);
		}
	}

	/** AuthStorage's local health/usage caches must survive a client restart. */
	#isLocalPresentationCache(key: string): boolean {
		return key.startsWith("usage_cache:") || key.startsWith("account_health:v1:local:row:-");
	}

	getCache(key: string, options?: { includeExpired?: boolean }): string | null {
		if (this.#isLocalPresentationCache(key)) {
			if (!this.#local) return this.#broker.getCache(key);
			return this.#local.getCache(`${this.#brokerAuthority}:${key}`, options);
		}
		return this.#broker.getCache(key);
	}

	setCache(key: string, value: string, expiresAtSec: number): void {
		if (this.#isLocalPresentationCache(key)) {
			if (!this.#local) {
				this.#broker.setCache(key, value, expiresAtSec);
				return;
			}
			this.#local.setCache(`${this.#brokerAuthority}:${key}`, value, expiresAtSec);
			return;
		}
		this.#broker.setCache(key, value, expiresAtSec);
	}

	peekCachedCredentialHealth(provider: Provider, id: number): CachedCredentialHealth | undefined {
		return isLocalId(id) ? undefined : this.#broker.peekCachedCredentialHealth(provider, id);
	}

	recordCredentialHealth(provider: Provider, id: number, health: CachedCredentialHealth): void {
		if (!isLocalId(id)) this.#broker.recordCredentialHealth(provider, id, health);
	}

	peekCachedUsagePresentation(provider: Provider, id: number): CachedUsagePresentation | undefined {
		return isLocalId(id) ? undefined : this.#broker.peekCachedUsagePresentation(provider, id);
	}

	peekCachedUsageRefusal(provider: Provider, id: number): UsageRefusal | undefined {
		return isLocalId(id) ? undefined : this.#broker.peekCachedUsageRefusal(provider, id);
	}

	recordCredentialUsageRefusal(provider: Provider, id: number, refusal: UsageRefusal): void {
		if (!isLocalId(id)) this.#broker.recordCredentialUsageRefusal(provider, id, refusal);
	}

	recordUsagePresentation(observation: CachedUsagePresentation): void {
		if (!isLocalId(observation.credentialId)) this.#broker.recordUsagePresentation(observation);
	}

	recordCredentialUsage(provider: Provider, id: number, report: SafeUsageReport): void {
		if (!isLocalId(id)) this.#broker.recordCredentialUsage(provider, id, report);
	}

	deleteCachePrefix(prefix?: string): void {
		if (prefix !== undefined) {
			if (this.#local) this.#local.deleteCachePrefix(`${this.#brokerAuthority}:${prefix}`);
			this.#broker.deleteCachePrefix?.(prefix);
		}
	}

	cleanExpiredCache(): void {
		this.#local?.cleanExpiredCache();
		this.#broker.cleanExpiredCache();
	}

	allocateMonotonicSequence(key: string, expiresAtSec: number): number {
		return this.#broker.allocateMonotonicSequence(key, expiresAtSec);
	}

	listCredentialInventory(provider?: string): import("../auth-storage").CredentialInventoryRecord[] {
		this.#refreshLocalProviders();
		if (provider !== undefined) {
			if (this.#localProviders.has(provider)) {
				// Use qualified provider name to isolate credentials by broker authority
				const records = this.#requireLocal().listCredentialInventory(this.#qualifyLocalProvider(provider));
				return records.map(record => ({
					...record,
					id: -record.id,
					provider,
				}));
			}
			return this.#broker.listCredentialInventory(provider);
		}
		const records = this.#broker
			.listCredentialInventory()
			.filter(record => !this.#localProviders.has(record.provider));
		for (const local of this.#localProviders) {
			// Use qualified provider name to isolate credentials by broker authority
			const localRecords = this.#requireLocal().listCredentialInventory(this.#qualifyLocalProvider(local));
			for (const record of localRecords) {
				records.push({ ...record, id: -record.id, provider: local });
			}
		}
		return records;
	}

	listCredentialRemovalTargets(provider?: string): import("../auth-storage").CredentialRemovalTarget[] {
		this.#refreshLocalProviders();
		// Hard removal only applies to local providers
		if (provider !== undefined) {
			if (this.#localProviders.has(provider)) {
				// Use qualified provider name to isolate credentials by broker authority
				const targets = this.#requireLocal().listCredentialRemovalTargets(this.#qualifyLocalProvider(provider));
				return targets.map(target => ({
					...target,
					id: -target.id,
					provider,
				}));
			}
			return [];
		}
		const targets: import("../auth-storage").CredentialRemovalTarget[] = [];
		for (const local of this.#localProviders) {
			// Use qualified provider name to isolate credentials by broker authority
			const localTargets = this.#requireLocal().listCredentialRemovalTargets(this.#qualifyLocalProvider(local));
			for (const target of localTargets) {
				targets.push({ ...target, id: -target.id, provider: local });
			}
		}
		return targets;
	}

	removeAuthCredentialsHard(
		provider: string,
		targets: readonly import("../auth-storage").CredentialRemovalTarget[],
	): import("../auth-storage").AuthCredentialHardRemovalResult {
		this.#assertNoUnresolvedIntent(provider);
		this.#assertNoPendingRevocations(provider);
		this.#refreshLocalProviders();
		// Hard removal only applies to local providers; broker rows can only be soft-disabled
		if (!this.#localProviders.has(provider)) {
			// Return conflict for broker providers: they cannot be hard-removed
			return { kind: "conflict", currentIds: targets.map(t => t.id) };
		}
		const localTargets: import("../auth-storage").CredentialRemovalTarget[] = targets.map(target => ({
			...target,
			id: -target.id,
			provider: this.#qualifyLocalProvider(provider),
		}));
		// Use qualified provider name to isolate credentials by broker authority
		const result = this.#requireLocal().removeAuthCredentialsHard(this.#qualifyLocalProvider(provider), localTargets);
		// Translate the result IDs back to the hybrid namespace (negate them)
		if (result.kind === "removed") {
			this.#returnToBrokerIfEmpty(provider);
			return { kind: "removed", ids: result.ids.map(id => -id) };
		} else {
			return { kind: "conflict", currentIds: result.currentIds.map(id => -id) };
		}
	}

	ownsOAuthRefresh(credentialId: number): boolean {
		// Broker rows (positive IDs) are owned by the broker store.
		// Local rows (negative IDs) are owned by the local store.
		return credentialId > 0;
	}

	async refreshOAuthCredential(
		provider: import("../types").Provider,
		credentialId: number,
		credential: import("../auth-storage").OAuthCredential,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<import("../utils/oauth/types").OAuthCredentials> {
		// P2-4: Route refresh by row ownership, not method presence.
		// Broker rows (positive IDs) are refreshed via broker hook.
		// Local rows (negative IDs): ownsOAuthRefresh returns false, so this should not be reached.
		// Return unchanged as a defensive fallback.
		if (isLocalId(credentialId)) {
			return credential;
		}
		// Broker credentials route through the broker's refresh hook
		return this.#broker.refreshOAuthCredential(provider, credentialId, credential, signal, expectedRevision);
	}

	async refreshMCPOAuthCredential?(
		credentialId: number,
		credential: import("../auth-storage").OAuthCredential,
		client: import("../auth-storage").MCPOAuthRefreshClient,
		signal?: AbortSignal,
	): Promise<import("../auth-storage").OAuthCredential> {
		// P2-4: Route MCP refresh by row ownership, not method presence.
		// Broker rows (positive IDs) are refreshed via broker hook.
		// Local rows (negative IDs): ownsOAuthRefresh returns false, so this should not be reached.
		// Return unchanged as a defensive fallback.
		if (isLocalId(credentialId)) {
			return credential;
		}
		return this.#broker.refreshMCPOAuthCredential?.(credentialId, credential, client, signal) ?? credential;
	}

	claimOAuthRefreshLease?(
		credentialId: number,
		expectedRefresh: string,
		force: boolean,
		owner: string,
		nowMs: number,
		leaseMs: number,
		expectedRevision?: number,
	): import("../auth-storage").OAuthRefreshLeaseClaim {
		// Lease operations only apply to local credentials; broker handles locking server-side
		if (isLocalId(credentialId)) {
			// Translate hybrid ID (negative) to SQLite ID (positive)
			const claim = this.#requireLocal().claimOAuthRefreshLease?.(
				-credentialId,
				expectedRefresh,
				force,
				owner,
				nowMs,
				leaseMs,
				expectedRevision,
			);
			if (claim?.kind === "claimed") {
				// Translate returned lease credentialId back to hybrid form (negate)
				return {
					...claim,
					lease: { ...claim.lease, credentialId: -claim.lease.credentialId },
				};
			}
			return claim ?? { kind: "missing" };
		}
		// Broker credentials do not use local leases; return missing for consistency
		return { kind: "missing" };
	}

	completeOAuthRefreshLease?(
		lease: import("../auth-storage").OAuthRefreshLease,
		credential: import("../auth-storage").OAuthCredential,
	): boolean {
		// Lease operations only apply to local credentials
		if (isLocalId(lease.credentialId)) {
			// Translate hybrid lease credentialId back to SQLite form (positive)
			const sqliteLease = { ...lease, credentialId: -lease.credentialId };
			return this.#requireLocal().completeOAuthRefreshLease?.(sqliteLease, credential) ?? false;
		}
		// Broker credentials do not use local leases
		return false;
	}

	releaseOAuthRefreshLease?(lease: import("../auth-storage").OAuthRefreshLease): void {
		// Lease operations only apply to local credentials
		if (isLocalId(lease.credentialId)) {
			// Translate hybrid lease credentialId back to SQLite form (positive)
			const sqliteLease = { ...lease, credentialId: -lease.credentialId };
			this.#requireLocal().releaseOAuthRefreshLease?.(sqliteLease);
		}
		// Broker credentials do not use local leases, nothing to release
	}

	async disableAuthCredentialRemote?(
		credentialId: number,
		disabledCause: string,
		signal?: AbortSignal,
		expectedRevision?: number,
	): Promise<boolean> {
		// Route disable by row ownership: broker rows through the remote hook,
		// local credentials are disabled locally.
		if (isLocalId(credentialId)) {
			return this.#disableLocalCredential(credentialId, () => {
				if (expectedRevision !== undefined) {
					return this.#requireLocal().tryDisableAuthCredentialIfRevision(
						-credentialId,
						expectedRevision,
						disabledCause,
					);
				}
				this.#requireLocal().deleteAuthCredential(-credentialId, disabledCause);
				return true;
			});
		}
		return this.#broker.disableAuthCredentialRemote?.(credentialId, disabledCause, signal, expectedRevision) ?? false;
	}

	async markCredentialSuspect?(credentialId: number, opts?: { signal?: AbortSignal }): Promise<void> {
		// Route suspect marking by row ownership: broker rows through the remote hook,
		// local credentials remain unchanged (suspect marking is a broker concept).
		if (isLocalId(credentialId)) {
			// Local credentials are not marked suspect through the broker.
			return;
		}
		return this.#broker.markCredentialSuspect?.(credentialId, opts);
	}

	async getUsageReport?(
		provider: import("../types").Provider,
		credential: import("../auth-storage").OAuthCredential,
		signal?: AbortSignal,
	): Promise<import("../usage").UsageReport | null> {
		// Local providers do not have usage reports from the broker.
		// Only broker-served providers have usage data.
		if (this.#localProviders.has(provider)) {
			return null;
		}
		return this.#broker.getUsageReport?.(provider, credential, signal) ?? null;
	}

	fetchUsageReports(signal?: AbortSignal): Promise<import("../usage").UsageReport[] | null> {
		return this.#broker.fetchUsageReports?.(signal) ?? Promise.resolve(null);
	}

	fetchUsageReportsForProvider?(
		provider: import("../types").Provider,
		signal?: AbortSignal,
	): Promise<import("../usage").UsageReport[] | null> {
		// Local providers do not have usage reports from the broker.
		if (this.#localProviders.has(provider)) {
			return Promise.resolve(null);
		}
		return this.#broker.fetchUsageReportsForProvider?.(provider, signal) ?? Promise.resolve(null);
	}

	prepareForRequest(credentialId: number, opts?: { signal?: AbortSignal }): Promise<boolean | undefined> {
		if (isLocalId(credentialId)) return Promise.resolve(false);
		return this.#broker.prepareForRequest?.(credentialId, opts) ?? Promise.resolve(undefined);
	}

	async waitForReady?(): Promise<void> {
		// Ensure broker is ready before reading inventory
		await this.#broker.waitForReady?.();
		// Neither an absent row nor an unrelated visible row proves the upload's outcome.
		this.#assertNoUnresolvedIntent(undefined, true);
	}

	tryDisableAuthCredentialIfRevision?(id: number, expectedRevision: number, disabledCause: string): boolean {
		// Revision-based disable only applies to local credentials; broker uses snapshot authority
		if (isLocalId(id)) {
			return this.#disableLocalCredential(id, () =>
				this.#requireLocal().tryDisableAuthCredentialIfRevision(-id, expectedRevision, disabledCause),
			);
		}
		// Broker credentials cannot be revision-disabled locally
		return false;
	}

	/** Resolve a proved broker-id translation whose portable selector still selects one active local row. */
	resolveFallbackCredentialPin(
		provider: string,
		brokerCredentialId: number,
		expectedBrokerIncarnation?: string,
	): AuthCredentialSelector | undefined {
		if (!this.#brokerAuthority) return undefined;
		const incarnation = this.#resolutionBrokerIncarnation;
		if (!incarnation) return undefined;
		if (
			expectedBrokerIncarnation !== undefined &&
			(!expectedBrokerIncarnation.trim() || expectedBrokerIncarnation !== incarnation)
		) {
			return undefined;
		}
		this.#refreshLocalProviders();
		if (!this.#localProviders.has(provider)) return undefined;
		const local = this.#local;
		if (!local) return undefined;
		const selector = local.resolveFallbackPinReconciliation(
			this.#brokerAuthority,
			provider,
			brokerCredentialId,
			incarnation,
		);
		if (!selector) return undefined;
		const rows = local.listCredentialInventory(this.#qualifyLocalProvider(provider));
		const activeOAuthRows = rows.filter(row => !row.disabled && row.credentialKind === "oauth");
		const matches =
			selector.kind === "org"
				? selectOrganizationMatches(activeOAuthRows, selector.value, row => row)
				: activeOAuthRows.filter(row =>
						selector.kind === "email"
							? normalizeEmail(row.email) === selector.value.trim().toLowerCase()
							: row.accountId?.trim() === selector.value,
					);
		return matches.length === 1 ? selector : undefined;
	}

	/**
	 * Route `provider` to `agent.db` after the broker declined it, in ONE local transaction: the
	 * local-provider marker, the credentials, a pending revocation for every broker id that was
	 * accepted but not served, and removal of the upload's fallback intent. An error or crash
	 * commits none of it, so the intent survives and startup requires explicit broker-side recovery.
	 */
	#commitLocalFallback<T>(
		provider: string,
		error: AuthBrokerUnservedProviderError,
		credentials: readonly AuthCredential[],
		persist: (qualifiedProvider: string) => T,
	): T {
		const unservedEntries = error.unservedEntries ?? [];
		const unservedIds = unservedCredentialIds(error);
		logger.warn("Auth broker does not serve this provider's logins; keeping them in the local agent.db", {
			provider,
		});
		const authority = this.#brokerAuthority;
		if (!authority) return persist(this.#qualifyLocalProvider(provider));
		const result = this.#requireLocal().withWriteLock(() => {
			this.#requireLocal().markBrokerLocalProvider(authority, provider);
			const persisted = persist(this.#qualifyLocalProvider(provider));
			this.#recordFallbackPinReconciliations(authority, provider, unservedEntries, credentials);
			for (const id of unservedIds) this.#requireLocal().writePendingRevocation(authority, provider, id);
			this.#completeIntent(provider);
			return persisted;
		});
		this.#refreshLocalProviders();
		if (unservedIds.length > 0) this.#reportUnresolvedRevocations(unservedIds.length);
		return result;
	}

	/** Translate a broker id only when receipt and fallback credential name the same account. */
	#recordFallbackPinReconciliations(
		authority: string,
		provider: string,
		unservedEntries: readonly AuthCredentialSnapshotEntry[],
		credentials: readonly AuthCredential[],
	): void {
		if (unservedEntries.length === 0) return;
		const incarnation = this.#broker.brokerIncarnation;
		if (!incarnation) return;
		const local = this.#requireLocal();
		const inventory = local.listCredentialInventory(this.#qualifyLocalProvider(provider));
		for (const entry of unservedEntries) {
			const matching = credentials.filter(credential =>
				credentialMatchesSnapshotAccount(credential, entry.credential),
			);
			if (matching.length !== 1) continue;
			const selector = portableFallbackPinSelector(matching[0]!, inventory);
			if (!selector) continue;
			local.writeFallbackPinReconciliation(authority, provider, entry.id, selector, incarnation);
		}
	}

	/** Disable and routing cleanup share a lock with concurrent fallback writes. */
	#disableLocalCredential(id: number, disable: () => boolean): boolean {
		return this.#requireLocal().withWriteLock(() => {
			const row = this.listCredentialInventory().find(row => row.id === id && !row.disabled);
			if (!row) return false;
			this.#assertNoUnresolvedIntent(row.provider);
			this.#assertNoPendingRevocations(row.provider);
			const disabled = disable();
			if (disabled) this.#returnToBrokerIfEmpty(row.provider);
			return disabled;
		});
	}

	/**
	 * Disable every local row of `provider` and send its next login to the broker in ONE immediate
	 * transaction. The disable, the active-row check, and the marker removal commit together, so a
	 * crash can no longer leave an empty local-routing marker that startup reads as fallback
	 * recovery state and that would keep writing later logins to agent.db instead of the broker.
	 */
	#deleteLocalProviderCredentials(provider: string, disabledCause: string): void {
		const local = this.#requireLocal();
		const authority = this.#brokerAuthority;
		// Use qualified provider name to isolate credentials by broker authority
		const qualified = this.#qualifyLocalProvider(provider);
		local.withWriteLock(() => {
			this.#assertNoUnresolvedIntent(provider);
			this.#assertNoPendingRevocations(provider);
			local.deleteAuthCredentialsForProvider(qualified, disabledCause);
			if (authority) local.unmarkBrokerLocalProviderIfEmpty(authority, provider, qualified);
		});
		this.#refreshLocalProviders();
	}

	/** After a logout, send `provider`'s next login to the broker once no local login is left. */
	#returnToBrokerIfEmpty(provider: string): void {
		this.#assertNoUnresolvedIntent(provider);
		this.#assertNoPendingRevocations(provider);
		if (!this.#brokerAuthority || !this.#local) return;
		// P3: Check if rows remain and unmark provider atomically in one transaction.
		// This prevents a race where another instance writes a credential after we check
		// but before we delete the marker, leaving fresh instances routing to broker instead of local.
		const stillHasRows = this.#requireLocal().unmarkBrokerLocalProviderIfEmpty?.(
			this.#brokerAuthority,
			provider,
			this.#qualifyLocalProvider(provider),
		);
		if (stillHasRows === false) {
			// Marker was deleted successfully; refresh the cache
			this.#refreshLocalProviders();
		}
	}

	/**
	 * Even a live upload receipt contains only IDs, not original-row/store provenance. A broker
	 * replacement can reuse them before the first disable (or a transport retry). Keep the atomic
	 * fallback's journal intact; neither an ID-only success nor a 404 would prove cleanup.
	 */
	#reportUnresolvedRevocations(count: number): void {
		logger.warn(
			"Broker credential revocation remains unresolved; automatic ID-only disable is unsafe. Preserve agent.db and ask the broker administrator to verify the original target and outcome. See docs/auth-broker-gateway.md; without that evidence, retain the pending state and restrictions.",
			{ count },
		);
	}

	#assertNoPendingRevocations(provider: string): void {
		if (this.#brokerAuthority && this.#local) {
			const pending = this.#local.listPendingRevocations(this.#brokerAuthority);
			const pendingForProvider = pending.filter(p => p.provider === provider);
			if (pendingForProvider.length > 0) {
				throw new Error(
					`Cannot logout of ${provider}: ${pendingForProvider.length} pending credential revocation(s) remain unresolved. Preserve agent.db; administrator reconciliation must verify the original target and outcome before recovery. See docs/auth-broker-gateway.md.`,
				);
			}
		}
	}

	/** Disable any broker-side credentials for a local provider before logging out. */
	async #disableBrokerCredentialsForProvider(provider: string, disabledCause: string): Promise<void> {
		this.#assertNoUnresolvedIntent(provider);
		this.#assertNoPendingRevocations(provider);
		// Try to find and disable any credentials for this provider that may still exist on the broker
		// but are not visible to us (they might be unserved from before).
		// If this fails, the error propagates and prevents us from deleting local credentials,
		// ensuring the provider stays marked local until revocation succeeds.
		if (!this.#broker.deleteAuthCredentialsRemote) return;
		await this.#broker.deleteAuthCredentialsRemote(provider, disabledCause);
	}

	onSnapshotChangedListener?: () => void;
}

/** Local SQLite ids are positive; their hybrid ids are negated. */
function isLocalId(id: number): boolean {
	return id < 0;
}

function toHybridRow<T extends { id: number; provider: string }>(row: T, provider: string): T {
	return { ...row, id: -row.id, provider };
}

function unservedCredentialIds(error: AuthBrokerUnservedProviderError): number[] {
	return (error.unservedEntries ?? []).map(entry => entry.id);
}

function normalizeEmail(value: string | undefined): string | undefined {
	const normalized = value?.trim().toLowerCase();
	return normalized ? normalized : undefined;
}

/** Require a shared OAuth account field with no conflicting identity on the other row. */
function credentialMatchesSnapshotAccount(expected: AuthCredential, actual: SnapshotCredential): boolean {
	if (expected.type !== "oauth" || actual.type !== "oauth") return false;
	const expectedEmail = normalizeEmail(expected.email);
	const actualEmail = normalizeEmail(actual.email);
	const expectedAccount = expected.accountId?.trim();
	const actualAccount = actual.accountId?.trim();
	const expectedOrg = expected.organizationId?.trim();
	const actualOrg = actual.organizationId?.trim();
	if (expectedOrg && actualOrg && expectedOrg.toLowerCase() !== actualOrg.toLowerCase()) return false;
	if (expectedEmail && actualEmail) {
		if (expectedEmail !== actualEmail) return false;
		if (expectedAccount && actualAccount && expectedAccount !== actualAccount) return false;
		return true;
	}
	if (expectedAccount && actualAccount) {
		if (expectedAccount !== actualAccount) return false;
		if (expectedEmail && actualEmail && expectedEmail !== actualEmail) return false;
		return true;
	}
	return false;
}

function uniqueOrganizationSelector(
	row: CredentialInventoryRecord,
	activeOAuthRows: readonly CredentialInventoryRecord[],
): AuthCredentialSelector | undefined {
	const organizationId = row.organizationId?.trim();
	if (!organizationId || !/^\S+$/.test(organizationId)) return undefined;
	const matches = activeOAuthRows.filter(
		candidate => candidate.organizationId?.trim().toLowerCase() === organizationId.toLowerCase(),
	);
	return matches.length === 1 ? { kind: "org", value: organizationId } : undefined;
}

/** Persist only a unique portable identity that still names one active local OAuth row. */
function portableFallbackPinSelector(
	credential: AuthCredential,
	inventory: readonly CredentialInventoryRecord[],
): AuthCredentialSelector | undefined {
	if (credential.type !== "oauth") return undefined;
	const oauthRows = inventory.filter(row => row.credentialKind === "oauth");
	const activeOAuthRows = oauthRows.filter(row => !row.disabled);
	const credentialOrg = credential.organizationId?.trim();
	if (credentialOrg && /^\S+$/.test(credentialOrg)) {
		const orgMatches = activeOAuthRows.filter(
			row => row.organizationId?.trim().toLowerCase() === credentialOrg.toLowerCase(),
		);
		if (orgMatches.length === 1) return { kind: "org", value: credentialOrg };
	}
	const email = credential.email?.trim();
	if (email && /^[^@\s]+@[^@\s]+$/.test(email)) {
		const matches = oauthRows.filter(row => normalizeEmail(row.email) === email.toLowerCase());
		if (matches.length === 1 && !matches[0]!.disabled) {
			const account = credential.accountId?.trim();
			if (!account || !matches[0]!.accountId || matches[0]!.accountId === account) {
				return uniqueOrganizationSelector(matches[0]!, activeOAuthRows) ?? { kind: "email", value: email };
			}
		}
	}
	const account = credential.accountId?.trim();
	if (account && /^\S+$/.test(account)) {
		const matches = oauthRows.filter(row => (row.accountId?.trim() ?? "") === account);
		if (matches.length === 1 && !matches[0]!.disabled) {
			return uniqueOrganizationSelector(matches[0]!, activeOAuthRows) ?? { kind: "account", value: account };
		}
	}
	return undefined;
}
