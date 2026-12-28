/**
 * SQLite-backed model cache for atomic cross-process access.
 * Replaces per-provider JSON files with a single cache.db.
 */
import { Database } from "bun:sqlite";
import { getModelDbPath } from "@gajae-code/utils/dirs";
import type { Api, Model } from "./types";

export const MODEL_CACHE_SCHEMA_VERSION = 7;

interface CacheRow {
	provider_id: string;
	version: number;
	updated_at: number;
	authoritative: number;
	static_fingerprint: string;
	dynamic_model_ids: string | null;
	dynamic_model_provenance: string | null;
	discovery_user_agent: string | null;
	models: string;
	refresh_order: number;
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
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA busy_timeout = 3000");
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
			models TEXT NOT NULL,
			refresh_order INTEGER NOT NULL DEFAULT 0
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS model_cache_refresh_sequence (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			last_order INTEGER NOT NULL
		)
	`);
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
	const tableInfo = db.query("PRAGMA table_info(model_cache)");
	let columns: TableInfoRow[];
	try {
		columns = tableInfo.all() as TableInfoRow[];
	} finally {
		tableInfo.finalize();
	}
	const firstV7Migration = !columns.some(column => column.name === "refresh_order");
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
	if (firstV7Migration) {
		// Promote legacy rows only once, while refresh_order is still absent. A still-running
		// v6 process during a rolling upgrade can later replace a v7 row with version 6 and
		// refresh_order reset to its default; promoting that row on a later initialization
		// would re-accept a stale catalog (including models withdrawn by the newer refresh).
		db.run("UPDATE model_cache SET version = ? WHERE version IN (2, 3, 4, 5, 6)", [MODEL_CACHE_SCHEMA_VERSION]);
		db.run("ALTER TABLE model_cache ADD COLUMN refresh_order INTEGER NOT NULL DEFAULT 0");
	}
}

function nextModelCacheOrder(db: Database): number {
	const select = db.query<{ last_order: number }, []>(
		`INSERT INTO model_cache_refresh_sequence (id, last_order) VALUES (1, 1)
		 ON CONFLICT(id) DO UPDATE SET last_order = last_order + 1
		 RETURNING last_order`,
	);
	try {
		return select.get()?.last_order ?? 0;
	} finally {
		select.finalize();
	}
}

/** Allocate a cross-process monotonic order at the start of a model-cache refresh. */
export function beginModelCacheRefresh(dbPath?: string): number | null {
	try {
		return nextModelCacheOrder(getDb(dbPath));
	} catch {
		return null;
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
		return {
			models,
			fresh,
			authoritative: row.authoritative === 1,
			updatedAt: row.updated_at,
			staticFingerprint: row.static_fingerprint ?? "",
			dynamicModelIds: row.dynamic_model_ids === null ? undefined : (JSON.parse(row.dynamic_model_ids) as string[]),
			dynamicModelProvenance: row.dynamic_model_provenance ?? undefined,
			discoveryUserAgent: row.discovery_user_agent ?? undefined,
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
): void {
	try {
		const db = getDb(dbPath);
		db.run(
			`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				providerId,
				MODEL_CACHE_SCHEMA_VERSION,
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds),
				dynamicModelProvenance ?? null,
				discoveryUserAgent ?? null,
				JSON.stringify(models),
				nextModelCacheOrder(db),
			],
		);
	} catch {
		// Cache writes are best-effort; failures should not break model resolution.
	}
}

/**
 * Publish a refresh result only when no later-started refresh has already written.
 * The refresh order is allocated before the network await, so completion order
 * cannot let an older refresh replace a newer row.
 * Returns whether the row was written.
 */
export function writeModelCacheIfNewer<TApi extends Api>(
	providerId: string,
	refreshOrder: number,
	updatedAt: number,
	models: Model<TApi>[],
	authoritative: boolean,
	staticFingerprint: string,
	dbPath?: string,
	dynamicModelIds?: readonly string[],
	dynamicModelProvenance?: string,
	discoveryUserAgent?: string,
): boolean {
	try {
		const result = getDb(dbPath).run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET
				version = excluded.version,
				updated_at = excluded.updated_at,
				authoritative = excluded.authoritative,
				static_fingerprint = excluded.static_fingerprint,
				dynamic_model_ids = excluded.dynamic_model_ids,
				dynamic_model_provenance = excluded.dynamic_model_provenance,
				discovery_user_agent = excluded.discovery_user_agent,
				models = excluded.models,
				refresh_order = excluded.refresh_order
			 WHERE excluded.refresh_order > model_cache.refresh_order`,
			[
				providerId,
				MODEL_CACHE_SCHEMA_VERSION,
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds),
				dynamicModelProvenance ?? null,
				discoveryUserAgent ?? null,
				JSON.stringify(models),
				refreshOrder,
			],
		);
		return result.changes === 1;
	} catch {
		return false;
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
	refreshOrder?: number,
): boolean {
	try {
		const result = getDb(dbPath).run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
				JSON.stringify(models),
				refreshOrder ?? 0,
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
	refreshOrder?: number,
): boolean {
	try {
		const expectedIds = expectedDynamicModelIds === undefined ? null : JSON.stringify(expectedDynamicModelIds);
		const provenance = expectedDynamicModelProvenance ?? null;
		const expectedUserAgent = expectedDiscoveryUserAgent ?? null;
		const nextIds = dynamicModelIds === undefined ? null : JSON.stringify(dynamicModelIds);
		const nextProvenance = dynamicModelProvenance ?? null;
		const expectedModelsJson = JSON.stringify(expectedModels);
		const nextRefreshOrder = refreshOrder ?? null;
		const result = getDb(dbPath).run(
			`UPDATE model_cache
			 SET updated_at = ?, authoritative = ?, static_fingerprint = ?, dynamic_model_ids = ?,
			     dynamic_model_provenance = ?, discovery_user_agent = ?, models = ?,
			     refresh_order = COALESCE(?, refresh_order)
			 WHERE provider_id = ? AND updated_at = ?
			   AND dynamic_model_ids IS ? AND dynamic_model_provenance IS ?
			   AND discovery_user_agent IS ? AND models = ?
			   AND (? IS NULL OR refresh_order < ?)`,
			[
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				nextIds,
				nextProvenance,
				discoveryUserAgent ?? null,
				JSON.stringify(models),
				nextRefreshOrder,
				providerId,
				expectedUpdatedAt,
				expectedIds,
				provenance,
				expectedUserAgent,
				expectedModelsJson,
				nextRefreshOrder,
				nextRefreshOrder,
			],
		);
		return result.changes === 1;
	} catch {
		return false;
	}
}
