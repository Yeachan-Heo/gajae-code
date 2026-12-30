import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import {
	type CacheEntry,
	MODEL_CACHE_SCHEMA_VERSION,
	type readModelCache,
	readModelCacheFromDatabase,
} from "./model-cache";
import type { Api } from "./types";

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const REQUIRED_COLUMNS = [
	"provider_id",
	"version",
	"updated_at",
	"authoritative",
	"static_fingerprint",
	"dynamic_model_ids",
	"dynamic_model_provenance",
	"discovery_user_agent",
	"models",
	"refresh_order",
];

export type ModelCacheReader = typeof readModelCache;
export type ModelCacheSnapshot =
	| { status: "available"; read: ModelCacheReader; close(): void }
	| {
			status: "unavailable";
			reason: "missing" | "active_journal" | "changed" | "too_large" | "invalid_schema" | "unreadable";
	  };

async function hasJournal(dbPath: string): Promise<boolean> {
	for (const suffix of ["-wal", "-journal"]) {
		try {
			await fs.lstat(`${dbPath}${suffix}`);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return false;
}

/**
 * Snapshot a quiescent cache without opening SQLite on the source path. Even a
 * SQLite readonly connection can create WAL/SHM files, so queries run only on
 * an in-memory copy. An active journal is unavailable, never a stale main-file
 * fallback. The caller must treat unavailable as incomplete catalog evidence.
 */
async function snapshotDatabase(
	dbPath: string,
	signal?: AbortSignal,
): Promise<{ status: "available"; db: Database } | Exclude<ModelCacheSnapshot, { status: "available" }>> {
	signal?.throwIfAborted();
	try {
		if (await hasJournal(dbPath)) return { status: "unavailable", reason: "active_journal" };
		// Journal names beside a symlink do not cover the target's sidecars.
		const before = await fs.lstat(dbPath, { bigint: true });
		if (!before.isFile()) return { status: "unavailable", reason: "unreadable" };
		if (before.size > BigInt(MAX_SNAPSHOT_BYTES)) return { status: "unavailable", reason: "too_large" };
		const firstCopy = Buffer.from(
			await Bun.file(dbPath)
				.slice(0, MAX_SNAPSHOT_BYTES + 1)
				.arrayBuffer(),
		);
		if (firstCopy.length > MAX_SNAPSHOT_BYTES) return { status: "unavailable", reason: "too_large" };
		if (await hasJournal(dbPath)) return { status: "unavailable", reason: "active_journal" };
		const bytes = await Bun.file(dbPath)
			.slice(0, MAX_SNAPSHOT_BYTES + 1)
			.bytes();
		if (bytes.length > MAX_SNAPSHOT_BYTES) return { status: "unavailable", reason: "too_large" };
		signal?.throwIfAborted();
		const after = await fs.lstat(dbPath, { bigint: true });
		if (await hasJournal(dbPath)) return { status: "unavailable", reason: "active_journal" };
		// WAL checkpoints can change data without changing the header counter.
		// Compare both bounded copies, not timestamps or only the SQLite header.
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			!firstCopy.equals(bytes) ||
			BigInt(bytes.length) !== after.size
		)
			return { status: "unavailable", reason: "changed" };
		if (bytes.length < 100 || new TextDecoder().decode(bytes.subarray(0, 16)) !== "SQLite format 3\0")
			return { status: "unavailable", reason: "invalid_schema" };
		// A checkpointed WAL database retains WAL header bytes. The private copy
		// has no journal; normalize its header so SQLite never looks for one.
		bytes[18] = 1;
		bytes[19] = 1;
		return { status: "available", db: Database.deserialize(bytes, { readonly: true }) };
	} catch (error) {
		signal?.throwIfAborted();
		return {
			status: "unavailable",
			reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
		};
	}
}

/** Query only provider policy, never credential tables or the full legacy settings blob. */
export async function readDisabledProvidersSnapshot(dbPath: string, signal: AbortSignal): Promise<string[]> {
	signal.throwIfAborted();
	try {
		// A symlink's target may have journals outside the inspected directory.
		if (!(await fs.lstat(dbPath)).isFile()) throw new Error("Invalid settings database");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && !(await hasJournal(dbPath))) return [];
		throw error;
	}
	const snapshot = await snapshotDatabase(dbPath, signal);
	if (snapshot.status === "unavailable") throw new Error("Legacy provider policy unavailable");
	const { db } = snapshot;
	try {
		db.run("PRAGMA trusted_schema = OFF");
		const table = db
			.query<{ type: string }, []>(
				"SELECT type FROM pragma_table_list WHERE schema='main' AND name='settings' COLLATE NOCASE",
			)
			.get();
		if (!table) return [];
		if (table.type !== "table") throw new Error("Invalid settings table");
		const columns = new Set(
			db
				.query<{ name: string }, []>("PRAGMA table_info(settings)")
				.all()
				.map(row => row.name),
		);
		const sql =
			columns.has("key") && columns.has("value")
				? "SELECT value FROM settings WHERE key = 'disabledProviders' COLLATE BINARY LIMIT 2"
				: "SELECT data -> '$.disabledProviders' AS value FROM settings WHERE id = 1 LIMIT 2";
		const rows = db.query<{ value: string | null }, []>(sql).all();
		if (!rows.length || (rows.length === 1 && rows[0]!.value === null && !columns.has("key"))) return [];
		if (rows.length !== 1 || typeof rows[0]!.value !== "string") throw new Error("Invalid settings row");
		const providers: unknown = JSON.parse(rows[0]!.value);
		if (!Array.isArray(providers) || !providers.every(provider => typeof provider === "string"))
			throw new Error("Invalid disabled providers");
		return providers;
	} finally {
		db.close();
	}
}

export async function openModelCacheSnapshot(dbPath: string, signal?: AbortSignal): Promise<ModelCacheSnapshot> {
	const snapshot = await snapshotDatabase(dbPath, signal);
	if (snapshot.status === "unavailable") return snapshot;
	let db: Database | undefined = snapshot.db;
	try {
		const integrity = db.query<{ quick_check: string }, []>("PRAGMA quick_check");
		try {
			const results = integrity.all();
			if (results.length !== 1 || results[0]?.quick_check !== "ok")
				return { status: "unavailable", reason: "invalid_schema" };
		} finally {
			integrity.finalize();
		}
		const columns = db.query<{ name: string }, []>("PRAGMA table_info(model_cache)");
		try {
			const names = new Set(columns.all().map(column => column.name));
			if (!REQUIRED_COLUMNS.every(name => names.has(name)))
				return { status: "unavailable", reason: "invalid_schema" };
		} finally {
			columns.finalize();
		}
		const versions = db.query("SELECT 1 FROM model_cache WHERE version IS NULL OR version != ? LIMIT 1");
		try {
			if (versions.get(MODEL_CACHE_SCHEMA_VERSION)) return { status: "unavailable", reason: "invalid_schema" };
		} finally {
			versions.finalize();
		}
		signal?.throwIfAborted();
		const snapshotDb = db;
		db = undefined;
		return {
			status: "available",
			read: <TApi extends Api>(
				providerId: string,
				ttlMs: number,
				now: () => number,
				_dbPath?: string,
				userAgent?: string,
			): CacheEntry<TApi> | null => readModelCacheFromDatabase<TApi>(snapshotDb, providerId, ttlMs, now, userAgent),
			close: () => snapshotDb.close(),
		};
	} catch (error) {
		signal?.throwIfAborted();
		return {
			status: "unavailable",
			reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
		};
	} finally {
		db?.close();
	}
}
