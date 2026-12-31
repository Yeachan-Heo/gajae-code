/**
 * SQLite-backed model cache for atomic cross-process access.
 * Replaces per-provider JSON files with a single cache.db.
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { getModelDbPath } from "@gajae-code/utils/dirs";
import type { Api, Model } from "./types";

export const MODEL_CACHE_SCHEMA_VERSION = 7;
export const MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION = 1;
// The writer resolved same-response admissions before dropping dynamic IDs.
export const DEMOTED_WITHDRAWAL_EVIDENCE_VERSION = 2;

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

interface ParsedModelCacheRow {
	updatedAt: number;
	refreshOrder: number;
	modelsRaw: string;
	dynamicModelIdsRaw: string | null;
	withheldModelIdsRaw: string | null;
	models: Model<Api>[];
	dynamicModelIds: string[] | undefined;
	withheldModelIds: string[] | undefined;
}

const MAX_PARSED_ROWS_PER_DB = 64;
const parsedRowCacheByDb = new WeakMap<Database, Map<string, ParsedModelCacheRow>>();

function getParsedRowCache(db: Database): Map<string, ParsedModelCacheRow> {
	let cache = parsedRowCacheByDb.get(db);
	if (!cache) {
		cache = new Map();
		parsedRowCacheByDb.set(db, cache);
	}
	return cache;
}

function invalidateParsedRowCache(db: Database, providerId?: string): void {
	const cache = parsedRowCacheByDb.get(db);
	if (!cache) return;
	if (providerId === undefined) cache.clear();
	else cache.delete(providerId);
}

function setParsedRowCache(db: Database, providerId: string, entry: ParsedModelCacheRow): void {
	const cache = getParsedRowCache(db);
	if (cache.has(providerId)) cache.delete(providerId);
	else if (cache.size >= MAX_PARSED_ROWS_PER_DB) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey !== undefined) cache.delete(oldestKey);
	}
	cache.set(providerId, entry);
}

function cloneCachedModels<TApi extends Api>(models: readonly Model<TApi>[]): Model<TApi>[] {
	return models.map(model => {
		if (model.requestTransform !== undefined) {
			return structuredClone(model);
		}
		const cloned: Model<TApi> = {
			...model,
			input: [...model.input],
			cost: { ...model.cost },
		};
		if (model.output !== undefined) cloned.output = [...model.output];
		if (model.headers !== undefined) cloned.headers = { ...model.headers };
		if (model.longContextPricing !== undefined) {
			cloned.longContextPricing = {
				...model.longContextPricing,
				cost: { ...model.longContextPricing.cost },
			};
		}
		if (model.longContextPricingTiers !== undefined) {
			cloned.longContextPricingTiers = model.longContextPricingTiers.map(tier => ({
				...tier,
				cost: { ...tier.cost },
			}));
		}
		if (model.compat !== undefined) {
			cloned.compat = structuredClone(model.compat);
		}
		if (model.thinking !== undefined) {
			cloned.thinking = {
				...model.thinking,
				...(model.thinking.levels !== undefined ? { levels: [...model.thinking.levels] } : {}),
			};
		}
		return cloned;
	});
}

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
	invalidateParsedRowCache(sharedDb);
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
		db.run(`
			CREATE TABLE IF NOT EXISTS model_cache_refresh_high_water (
				provider_id TEXT PRIMARY KEY,
				last_order INTEGER NOT NULL
			)
		`);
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
		if (!columns.some(column => column.name === "withheld_model_ids")) {
			db.run("ALTER TABLE model_cache ADD COLUMN withheld_model_ids TEXT");
		}
		if (!columns.some(column => column.name === "withdrawal_evidence_version")) {
			db.run("ALTER TABLE model_cache ADD COLUMN withdrawal_evidence_version INTEGER");
		}
		if (firstV7Migration) {
			// Promote legacy rows only once, while refresh_order is still absent. A still-running
			// v6 process during a rolling upgrade can later replace a v7 row with version 6 and
			// refresh_order reset to its default; promoting that row on a later initialization
			// would re-accept a stale catalog (including models withdrawn by the newer refresh).
			db.run("UPDATE model_cache SET version = ? WHERE version IN (2, 3, 4, 5, 6)", [MODEL_CACHE_SCHEMA_VERSION]);
			db.run("ALTER TABLE model_cache ADD COLUMN refresh_order INTEGER NOT NULL DEFAULT 0");
		}
		// A legacy writer replaces the whole model_cache row, which resets refresh_order to 0.
		// Record the current global refresh sequence in a separate per-provider high-water table
		// so that a pending refresh allocated before the legacy write cannot later publish over it.
		const highWaterValue = `CASE
			WHEN NEW.version != ${MODEL_CACHE_SCHEMA_VERSION}
				THEN COALESCE((SELECT last_order FROM model_cache_refresh_sequence WHERE id = 1), 0)
			ELSE NEW.refresh_order
		END`;
		db.run(`
			CREATE TRIGGER IF NOT EXISTS model_cache_refresh_high_water_insert
			AFTER INSERT ON model_cache
			BEGIN
				INSERT INTO model_cache_refresh_high_water (provider_id, last_order)
				VALUES (NEW.provider_id, ${highWaterValue})
				ON CONFLICT(provider_id) DO UPDATE SET last_order = MAX(last_order, excluded.last_order);
			END
		`);
		db.run(`
			CREATE TRIGGER IF NOT EXISTS model_cache_refresh_high_water_update
			AFTER UPDATE ON model_cache
			BEGIN
				INSERT INTO model_cache_refresh_high_water (provider_id, last_order)
				VALUES (NEW.provider_id, ${highWaterValue})
				ON CONFLICT(provider_id) DO UPDATE SET last_order = MAX(last_order, excluded.last_order);
			END
		`);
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

function runOrderedCacheWrite(db: Database, sql: string, bindings: SQLQueryBindings[]): boolean {
	const statement = db.query<{ provider_id: string }, SQLQueryBindings[]>(sql);
	try {
		return statement.get(...bindings) !== null;
	} finally {
		statement.finalize();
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
	expectedDynamicModelProvenance?: string,
): CacheEntry<TApi> | null {
	try {
		return readModelCacheFromDatabase<TApi>(
			getDb(dbPath),
			providerId,
			ttlMs,
			now,
			expectedDiscoveryUserAgent,
			expectedDynamicModelProvenance,
		);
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
	expectedDynamicModelProvenance?: string,
): CacheEntry<TApi> | null {
	try {
		let row: CacheRow | null;
		if (expectedDynamicModelProvenance !== undefined) {
			const select = db.query<CacheRow, [string, string]>(
				"SELECT * FROM model_cache WHERE provider_id = ? AND dynamic_model_ids IS NOT NULL AND dynamic_model_provenance = ?",
			);
			try {
				row = select.get(providerId, expectedDynamicModelProvenance);
			} finally {
				select.finalize();
			}
		} else {
			const select = db.query<CacheRow, [string]>("SELECT * FROM model_cache WHERE provider_id = ?");
			try {
				row = select.get(providerId);
			} finally {
				select.finalize();
			}
		}
		if (!row || row.version !== MODEL_CACHE_SCHEMA_VERSION) {
			return null;
		}
		// Reject mismatched provenance or missing dynamic model IDs before parsing the models payload.
		if (
			expectedDynamicModelProvenance !== undefined &&
			(row.dynamic_model_ids === null || row.dynamic_model_provenance !== expectedDynamicModelProvenance)
		) {
			return null;
		}
		// Invalidate cache if discovery User-Agent has changed
		if (expectedDiscoveryUserAgent !== undefined && row.discovery_user_agent !== expectedDiscoveryUserAgent) {
			return null;
		}
		const withheldRaw = row.withheld_model_ids ?? null;
		const cached = parsedRowCacheByDb.get(db)?.get(providerId);
		let models: Model<TApi>[];
		let dynamicModelIds: string[] | undefined;
		let withheldModelIds: string[] | undefined;
		if (
			cached &&
			cached.updatedAt === row.updated_at &&
			cached.refreshOrder === row.refresh_order &&
			cached.modelsRaw === row.models &&
			cached.dynamicModelIdsRaw === row.dynamic_model_ids &&
			cached.withheldModelIdsRaw === withheldRaw
		) {
			models = cloneCachedModels(cached.models as Model<TApi>[]);
			dynamicModelIds = cached.dynamicModelIds ? [...cached.dynamicModelIds] : undefined;
			withheldModelIds = cached.withheldModelIds ? [...cached.withheldModelIds] : undefined;
		} else {
			const parsedModels = JSON.parse(row.models) as Model<TApi>[];
			if (!Array.isArray(parsedModels) || !parsedModels.every(model => typeof model?.id === "string")) return null;
			const parsedDynamicModelIds: unknown =
				row.dynamic_model_ids === null ? undefined : JSON.parse(row.dynamic_model_ids);
			if (
				parsedDynamicModelIds !== undefined &&
				(!Array.isArray(parsedDynamicModelIds) || !parsedDynamicModelIds.every(id => typeof id === "string"))
			)
				return null;
			let parsedWithheldModelIds: string[] | undefined;
			if (withheldRaw !== null) {
				const parsed: unknown = JSON.parse(withheldRaw);
				if (!Array.isArray(parsed) || !parsed.every(id => typeof id === "string")) {
					throw new Error("Invalid withheld_model_ids");
				}
				parsedWithheldModelIds = parsed;
			}
			setParsedRowCache(db, providerId, {
				updatedAt: row.updated_at,
				refreshOrder: row.refresh_order,
				modelsRaw: row.models,
				dynamicModelIdsRaw: row.dynamic_model_ids,
				withheldModelIdsRaw: withheldRaw,
				models: cloneCachedModels(parsedModels as Model<Api>[]),
				dynamicModelIds: parsedDynamicModelIds ? [...parsedDynamicModelIds] : undefined,
				withheldModelIds: parsedWithheldModelIds ? [...parsedWithheldModelIds] : undefined,
			});
			models = parsedModels;
			dynamicModelIds = parsedDynamicModelIds;
			withheldModelIds = parsedWithheldModelIds;
		}
		const ageMs = now() - row.updated_at;
		const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ttlMs;
		return {
			models,
			fresh,
			authoritative: row.authoritative === 1,
			updatedAt: row.updated_at,
			staticFingerprint: row.static_fingerprint ?? "",
			dynamicModelIds,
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
		const refreshOrder = nextModelCacheOrder(db);
		db.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, withheld_model_ids, withdrawal_evidence_version, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET
				version = excluded.version,
				updated_at = excluded.updated_at,
				authoritative = excluded.authoritative,
				static_fingerprint = excluded.static_fingerprint,
				dynamic_model_ids = excluded.dynamic_model_ids,
				dynamic_model_provenance = excluded.dynamic_model_provenance,
				discovery_user_agent = excluded.discovery_user_agent,
				withheld_model_ids = excluded.withheld_model_ids,
				withdrawal_evidence_version = excluded.withdrawal_evidence_version,
				models = excluded.models,
				refresh_order = excluded.refresh_order
			 WHERE excluded.refresh_order > model_cache.refresh_order
			   AND excluded.refresh_order > COALESCE((SELECT last_order FROM model_cache_refresh_high_water WHERE provider_id = ?), 0)`,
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
				refreshOrder,
				providerId,
			],
		);
		invalidateParsedRowCache(db, providerId);
	} catch {
		// Cache writes are best-effort; failures should not break model resolution.
	}
}

/**
 * Publish a refresh result only when no later-started refresh has already written.
 * The refresh order is allocated before the network await, so completion order
 * cannot let an older refresh replace a newer row.
 * False indicates a superseded refresh; null means the cache itself failed.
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
	withheldModelIds?: readonly string[],
): boolean | null {
	try {
		const db = getDb(dbPath);
		const written = runOrderedCacheWrite(
			db,
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, withheld_model_ids, withdrawal_evidence_version, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET
				version = excluded.version,
				updated_at = excluded.updated_at,
				authoritative = excluded.authoritative,
				static_fingerprint = excluded.static_fingerprint,
				dynamic_model_ids = excluded.dynamic_model_ids,
				dynamic_model_provenance = excluded.dynamic_model_provenance,
				discovery_user_agent = excluded.discovery_user_agent,
				withheld_model_ids = excluded.withheld_model_ids,
				withdrawal_evidence_version = excluded.withdrawal_evidence_version,
				models = excluded.models,
				refresh_order = excluded.refresh_order
			 WHERE excluded.refresh_order > model_cache.refresh_order
			   AND excluded.refresh_order > COALESCE((SELECT last_order FROM model_cache_refresh_high_water WHERE provider_id = ?), 0)
			 RETURNING provider_id`,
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
				refreshOrder,
				providerId,
			],
		);
		if (written) invalidateParsedRowCache(db, providerId);
		return written;
	} catch {
		return null;
	}
}

/**
 * Insert a fallback row when no current-schema row exists. A row left behind by
 * an older schema version is unreadable to current readers and is replaced; a
 * current-schema row is never overwritten.
 */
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
	refreshOrder?: number,
): boolean {
	try {
		const providedRefreshOrder = refreshOrder ?? null;
		const db = getDb(dbPath);
		const written = runOrderedCacheWrite(
			db,
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, withheld_model_ids, withdrawal_evidence_version, models, refresh_order)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(provider_id) DO UPDATE SET
				version = excluded.version,
				updated_at = excluded.updated_at,
				authoritative = excluded.authoritative,
				static_fingerprint = excluded.static_fingerprint,
				dynamic_model_ids = excluded.dynamic_model_ids,
				dynamic_model_provenance = excluded.dynamic_model_provenance,
				discovery_user_agent = excluded.discovery_user_agent,
				withheld_model_ids = excluded.withheld_model_ids,
				withdrawal_evidence_version = excluded.withdrawal_evidence_version,
				models = excluded.models,
				refresh_order = excluded.refresh_order
			 WHERE model_cache.version != excluded.version
			   AND (? IS NULL OR ? > COALESCE((SELECT last_order FROM model_cache_refresh_high_water WHERE provider_id = ?), 0))
			 RETURNING provider_id`,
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
				refreshOrder ?? 0,
				providedRefreshOrder,
				providedRefreshOrder,
				providerId,
			],
		);
		if (written) invalidateParsedRowCache(db, providerId);
		return written;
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
	refreshOrder?: number,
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
		const nextRefreshOrder = refreshOrder ?? null;
		// Keep ordinary rows readable by v1 clients. Only an overlap could
		// otherwise trigger another immediate probe on every failed retry.
		const withdrawals =
			!authoritative && dynamicModelIds?.length === 0 && withheldModelIds?.length && refreshOrder !== undefined
				? new Set(withheldModelIds)
				: undefined;
		const evidenceVersion =
			withdrawals && models.some(model => withdrawals.has(model.id))
				? DEMOTED_WITHDRAWAL_EVIDENCE_VERSION
				: MODEL_CACHE_WITHDRAWAL_EVIDENCE_VERSION;
		const db = getDb(dbPath);
		const written = runOrderedCacheWrite(
			db,
			`UPDATE model_cache
			 SET updated_at = ?, authoritative = ?, static_fingerprint = ?, dynamic_model_ids = ?,
			     dynamic_model_provenance = ?, discovery_user_agent = ?, withheld_model_ids = ?,
			     withdrawal_evidence_version = COALESCE(?, withdrawal_evidence_version), models = ?, refresh_order = COALESCE(?, refresh_order)
			 WHERE provider_id = ? AND updated_at = ?
			   AND dynamic_model_ids IS ? AND dynamic_model_provenance IS ?
			   AND discovery_user_agent IS ? AND withheld_model_ids IS ? AND models = ?
			   AND (? IS NULL OR (refresh_order < ?
			     AND ? > COALESCE((SELECT last_order FROM model_cache_refresh_high_water WHERE provider_id = ?), 0)))
			 RETURNING provider_id`,
			[
				updatedAt,
				authoritative ? 1 : 0,
				staticFingerprint,
				nextIds,
				nextProvenance,
				discoveryUserAgent ?? null,
				nextWithheld,
				// Transport-only repairs have no new discovery evidence.
				refreshOrder === undefined ? null : evidenceVersion,
				JSON.stringify(models),
				nextRefreshOrder,
				providerId,
				expectedUpdatedAt,
				expectedIds,
				provenance,
				expectedUserAgent,
				expectedWithheld,
				expectedModelsJson,
				nextRefreshOrder,
				nextRefreshOrder,
				nextRefreshOrder,
				providerId,
			],
		);
		if (written) invalidateParsedRowCache(db, providerId);
		return written;
	} catch {
		return false;
	}
}
