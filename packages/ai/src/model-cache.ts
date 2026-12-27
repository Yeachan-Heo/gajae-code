/**
 * SQLite-backed model cache for atomic cross-process access.
 * Replaces per-provider JSON files with a single cache.db.
 */
import { Database } from "bun:sqlite";
import { getModelDbPath } from "@gajae-code/utils/dirs";
import type { Api, Model } from "./types";

export const MODEL_CACHE_SCHEMA_VERSION = 6;
export const MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION = 1;

interface CacheRow {
	provider_id: string;
	version: number;
	updated_at: number;
	authoritative: number;
	static_fingerprint: string;
	dynamic_model_ids: string | null;
	dynamic_model_provenance: string | null;
	discovery_user_agent: string | null;
	withheld_model_ids?: string | null;
	withdrawal_evidence_version?: number | null;
	models: string;
}

interface TableInfoRow {
	name: string;
}

export interface CacheEntry<TApi extends Api = Api> {
	models: Model<TApi>[];
	fresh: boolean;
	authoritative: boolean;
	updatedAt: number;
	/**
	 * Hash of the static catalog slice that was merged into `models` when this
	 * row was written. `resolveProviderModels` compares against the current
	 * static fingerprint and bypasses the static+cache re-merge when they
	 * match — the cache already incorporates the same static state.
	 */
	staticFingerprint: string;
	/** IDs returned by the authoritative dynamic provider catalog, when retained. */
	dynamicModelIds: string[] | undefined;
	dynamicModelProvenance: string | undefined;
	/** User-Agent used during discovery; invalidates cache if it changes. */
	discoveryUserAgent: string | undefined;
	/**
	 * IDs explicitly withheld by the discovery response (for example, rows
	 * excluded by advertised endpoint capability). `undefined` means the row did
	 * not record withdrawal evidence; `[]` means discovery explicitly reported no
	 * withdrawals.
	 */
	withheldModelIds?: string[] | undefined;
	/**
	 * Version of the withdrawal-evidence-aware compatibility marker written with
	 * the row. `undefined` means the row may have been written by a pre-withdrawal
	 * writer and cannot prove whether its dynamic models were filtered.
	 */
	withdrawalEvidenceVersion?: number | undefined;
}

let sharedDb: Database | null = null;
let sharedDbPath: string | null = null;

function getDb(dbPath?: string): Database {
	const resolvedPath = dbPath ?? getModelDbPath();
	if (sharedDb && sharedDbPath === resolvedPath) {
		return sharedDb;
	}
	if (sharedDb) {
		sharedDb.close();
	}
	const db = new Database(resolvedPath, { create: true });
	db.run("PRAGMA busy_timeout = 3000");
	try {
		db.run("PRAGMA journal_mode = WAL");
	} catch (error) {
		// A concurrent opener can be switching the database to WAL right now;
		// SQLite reports BUSY immediately for this pragma. Schema setup below is
		// serialized, and the database remains in WAL mode once that opener finishes.
		const code =
			typeof error === "object" && error !== null && "code" in error
				? (error as { code?: unknown }).code
				: undefined;
		if (code !== "SQLITE_BUSY") throw error;
	}
	migrateCacheSchema(db);

	sharedDb = db;
	sharedDbPath = resolvedPath;
	return db;
}

/** Close the shared cache only when it owns the exact requested database path. */
export function closeModelCache(dbPath?: string): boolean {
	const resolvedPath = dbPath ?? getModelDbPath();
	if (!sharedDb || sharedDbPath !== resolvedPath) return false;
	sharedDb.close(true);
	sharedDb = null;
	sharedDbPath = null;
	return true;
}

function migrateCacheSchema(db: Database): void {
	// Serialize table creation and column additions across processes. Without a
	// write transaction, two processes opening the same pre-withdrawal database
	// can both observe a missing column and race to ALTER it, failing one of
	// their first cache operations.
	db.run("BEGIN IMMEDIATE");
	try {
		db.run(`
			CREATE TABLE IF NOT EXISTS model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				withheld_model_ids TEXT,
				withdrawal_evidence_version INTEGER,
				models TEXT NOT NULL
			)
		`);
		const tableInfo = db.query("PRAGMA table_info(model_cache)");
		let columns: TableInfoRow[];
		try {
			columns = tableInfo.all() as TableInfoRow[];
		} finally {
			tableInfo.finalize();
		}
		if (!columns.some(column => column.name === "static_fingerprint")) {
			db.run("ALTER TABLE model_cache ADD COLUMN static_fingerprint TEXT NOT NULL DEFAULT ''");
		}
		if (!columns.some(column => column.name === "dynamic_model_ids")) {
			db.run("ALTER TABLE model_cache ADD COLUMN dynamic_model_ids TEXT");
		}
		if (!columns.some(column => column.name === "dynamic_model_provenance")) {
			db.run("ALTER TABLE model_cache ADD COLUMN dynamic_model_provenance TEXT");
		}
		if (!columns.some(column => column.name === "discovery_user_agent")) {
			db.run("ALTER TABLE model_cache ADD COLUMN discovery_user_agent TEXT");
		}
		if (!columns.some(column => column.name === "withheld_model_ids")) {
			db.run("ALTER TABLE model_cache ADD COLUMN withheld_model_ids TEXT");
		}
		if (!columns.some(column => column.name === "withdrawal_evidence_version")) {
			db.run("ALTER TABLE model_cache ADD COLUMN withdrawal_evidence_version INTEGER");
		}
		db.run("UPDATE model_cache SET version = ? WHERE version IN (2, 3, 4, 5)", [MODEL_CACHE_SCHEMA_VERSION]);
		db.run("COMMIT");
	} catch (error) {
		try {
			db.run("ROLLBACK");
		} catch {
			// Preserve the original migration failure.
		}
		throw error;
	}
}

export function readModelCache<TApi extends Api>(
	providerId: string,
	ttlMs: number,
	now: () => number,
	dbPath?: string,
	expectedDiscoveryUserAgent?: string,
): CacheEntry<TApi> | null {
	try {
		return readModelCacheFromDatabase<TApi>(getDb(dbPath), providerId, ttlMs, now, expectedDiscoveryUserAgent);
	} catch {
		return null;
	}
}

/** Read an already-open database without opening files, changing pragmas, or migrating its schema. */
export function readModelCacheFromDatabase<TApi extends Api>(
	db: Database,
	providerId: string,
	ttlMs: number,
	now: () => number,
	expectedDiscoveryUserAgent?: string,
): CacheEntry<TApi> | null {
	try {
		const select = db.query<CacheRow, [string]>("SELECT * FROM model_cache WHERE provider_id = ?");
		let row: CacheRow | null;
		try {
			row = select.get(providerId);
		} finally {
			select.finalize();
		}
		if (!row || row.version !== MODEL_CACHE_SCHEMA_VERSION) {
			return null;
		}
		// Invalidate cache if discovery User-Agent has changed
		if (expectedDiscoveryUserAgent !== undefined && row.discovery_user_agent !== expectedDiscoveryUserAgent) {
			return null;
		}
		const models = JSON.parse(row.models) as Model<TApi>[];
		const ageMs = now() - row.updated_at;
		const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
		let withheldModelIds: string[] | undefined;
		if (row.withheld_model_ids !== null && row.withheld_model_ids !== undefined) {
			const parsed: unknown = JSON.parse(row.withheld_model_ids);
			if (!Array.isArray(parsed) || !parsed.every(id => typeof id === "string")) {
				throw new Error("Invalid withheld_model_ids");
			}
			withheldModelIds = parsed;
		}
		return {
			models,
			fresh,
			authoritative: row.authoritative === 1,
			updatedAt: row.updated_at,
			staticFingerprint: row.static_fingerprint ?? "",
			dynamicModelIds: row.dynamic_model_ids === null ? undefined : (JSON.parse(row.dynamic_model_ids) as string[]),
			dynamicModelProvenance: row.dynamic_model_provenance ?? undefined,
			discoveryUserAgent: row.discovery_user_agent ?? undefined,
			withheldModelIds,
			withdrawalEvidenceVersion: row.withdrawal_evidence_version ?? undefined,
		};
	} catch {
		return null;
	}
}

export function writeModelCache<TApi extends Api>(
	providerId: string,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	dynamicModelIds?: readonly string[],
	dynamicModelProvenance?: string,
	discoveryUserAgent?: string,
	withheldModelIds?: readonly string[],
): void {
	try {
		const db = getDb(dbPath);
		db.run(
			`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, withheld_model_ids, withdrawal_evidence_version, models)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				providerId,
				MODEL_CACHE_SCHEMA_VERSION,
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds),
				dynamicModelProvenance ?? null,
				discoveryUserAgent ?? null,
				withheldModelIds === undefined ? null : JSON.stringify(withheldModelIds),
				MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION,
				JSON.stringify(models),
			],
		);
	} catch {
		// Cache writes are best-effort; failures should not break model resolution.
	}
}

export function insertModelCacheIfAbsent<TApi extends Api>(
	providerId: string,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	dynamicModelIds?: readonly string[],
	dynamicModelProvenance?: string,
	discoveryUserAgent?: string,
	withheldModelIds?: readonly string[],
): boolean {
	try {
		const result = getDb(dbPath).run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, withheld_model_ids, withdrawal_evidence_version, models)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(provider_id) DO NOTHING`,
			[
				providerId,
				MODEL_CACHE_SCHEMA_VERSION,
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds),
				dynamicModelProvenance ?? null,
				discoveryUserAgent ?? null,
				withheldModelIds === undefined ? null : JSON.stringify(withheldModelIds),
				MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION,
				JSON.stringify(models),
			],
		);
		return result.changes === 1;
	} catch {
		return false;
	}
}

export function updateModelCacheIfUnchanged<TApi extends Api>(
	providerId: string,
	expectedUpdatedAt: number,
	expectedDynamicModelIds: readonly string[] | undefined,
	expectedDynamicModelProvenance: string | undefined,
	expectedModels: readonly Model<TApi>[],
	expectedDiscoveryUserAgent: string | undefined,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	dynamicModelIds?: readonly string[],
	dynamicModelProvenance?: string,
	discoveryUserAgent?: string,
	expectedWithheldModelIds?: readonly string[],
	withheldModelIds?: readonly string[],
): boolean {
	try {
		const expectedIds = expectedDynamicModelIds === undefined ? null : JSON.stringify(expectedDynamicModelIds);
		const provenance = expectedDynamicModelProvenance ?? null;
		const expectedUserAgent = expectedDiscoveryUserAgent ?? null;
		const expectedWithheld = expectedWithheldModelIds === undefined ? null : JSON.stringify(expectedWithheldModelIds);
		const nextIds = dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds);
		const nextProvenance = dynamicModelProvenance ?? null;
		const nextWithheld = withheldModelIds === undefined ? null : JSON.stringify(withheldModelIds);
		const expectedModelsJson = JSON.stringify(expectedModels);
		const result = getDb(dbPath).run(
			`UPDATE model_cache
			 SET updated_at = ?, authoritative = ?, static_fingerprint = ?, dynamic_model_ids = ?,
			     dynamic_model_provenance = ?, discovery_user_agent = ?, withheld_model_ids = ?,
			     withdrawal_evidence_version = ?, models = ?
			 WHERE provider_id = ? AND updated_at = ?
			   AND dynamic_model_ids IS ? AND dynamic_model_provenance IS ?
			   AND discovery_user_agent IS ? AND withheld_model_ids IS ? AND models = ?`,
			[
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				nextIds,
				nextProvenance,
				discoveryUserAgent ?? null,
				nextWithheld,
				MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION,
				JSON.stringify(models),
				providerId,
				expectedUpdatedAt,
				expectedIds,
				provenance,
				expectedUserAgent,
				expectedWithheld,
				expectedModelsJson,
			],
		);
		return result.changes === 1;
	} catch {
		return false;
	}
}
