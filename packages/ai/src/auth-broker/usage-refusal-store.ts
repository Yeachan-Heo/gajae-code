/**
 * Durable usage refusals of a broker client.
 *
 * They live beside the presentation sidecar rather than in it, because releases without them drop unknown
 * fields when they rewrite that file. SQLite makes each update atomic across processes and durable before
 * the caller reports the refusal.
 */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { USAGE_REFUSAL_RETENTION_MS, type UsageRefusal } from "../auth-storage";

/** `direct`: this client was refused itself, so a broker that never saw the refusal cannot end it by omission. */
export type StoredUsageRefusal = UsageRefusal & { direct?: boolean };

const BUSY_TIMEOUT_MS = 1_000;

interface RefusalRow {
	authority: string;
	key: string;
	denied_at: number;
	token: string;
	direct: number;
	ended: number;
	/**
	 * `denied_at` of the refusal once it is over: the end was verified, or the refusal had expired or was for
	 * a replaced token. Clients without this column also set `ended` for a report that only looked newer, so
	 * `ended` alone proves nothing. Holding the time rather than a flag keeps it from applying to a later
	 * refusal such a client writes to the same row.
	 */
	proven_at?: number;
}

export class UsageRefusalStore {
	readonly #file: string;
	readonly #authority: string;
	#db?: Database;
	#unsaved?: Database;
	#failed = false;
	#closed = false;

	constructor(file: string, authority: string) {
		this.#file = file;
		this.#authority = authority;
	}

	/** The last refusal for `key`, including one that has verifiably ended. */
	get(key: string): StoredUsageRefusal | undefined {
		if (this.#closed) return undefined;
		// A lock held elsewhere must not delay a read, nor may a failed merge hide what the file has.
		this.#mergeUnsaved(0);
		const read = (db: Database) => {
			// Not cached: a cached statement can keep the old column names after another process adds `proven_at`.
			using statement = db.prepare<RefusalRow, [string, string, number]>(
				"SELECT * FROM usage_refusals WHERE authority = ? AND key = ? AND denied_at > ?",
			);
			return statement.get(this.#authority, key, Date.now() - USAGE_REFUSAL_RETENTION_MS);
		};
		const saved = this.#db || fs.existsSync(this.#file) ? this.#onDisk(read) : undefined;
		const unsaved = this.#unsaved && read(this.#unsaved);
		const row = saved && unsaved ? (unsaved.denied_at > saved.denied_at ? unsaved : saved) : (saved ?? unsaved);
		if (!row) return undefined;
		// The same refusal can be in both when the file failed in between; it has ended if either says so.
		const ended = [saved, unsaved].some(copy => copy?.proven_at === row.denied_at);
		return { deniedAt: row.denied_at, token: row.token, direct: row.direct === 1, ended };
	}

	/** Save a refusal unless a later one is known. Committed to disk on return when the file is usable. */
	record(key: string, refusal: StoredUsageRefusal): void {
		this.#save(key, { ...refusal, ended: false });
	}

	/** Mark this refusal as ended; a later one stays active. */
	end(key: string, refusal: StoredUsageRefusal): void {
		this.#save(key, { ...refusal, ended: true });
	}

	close(): void {
		this.#mergeUnsaved(BUSY_TIMEOUT_MS);
		this.#closed = true;
		this.#db?.close();
		this.#db = undefined;
		this.#unsaved?.close();
		this.#unsaved = undefined;
	}

	/**
	 * Write to the file, or to memory when the file is busy or cannot be written. Each call tries the file
	 * again, so a passing failure neither hides saved refusals nor keeps later ones off the disk.
	 */
	#save(key: string, refusal: StoredUsageRefusal): void {
		if (this.#closed) return;
		const row: RefusalRow = {
			authority: this.#authority,
			key,
			denied_at: refusal.deniedAt,
			token: refusal.token,
			direct: refusal.direct ? 1 : 0,
			ended: refusal.ended ? 1 : 0,
			proven_at: refusal.ended ? refusal.deniedAt : 0,
		};
		if (this.#onDisk(db => (upsert(db, [row]), true))) {
			this.#mergeUnsaved(BUSY_TIMEOUT_MS);
			return;
		}
		this.#unsaved ??= initialize(new Database(":memory:"));
		upsert(this.#unsaved, [row]);
	}

	/** Move refusals kept in memory to the file. They leave memory only once the file has all of them. */
	#mergeUnsaved(busyTimeoutMs: number): void {
		const unsaved = this.#unsaved;
		if (!unsaved) return;
		const merged = this.#onDisk(db => {
			db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			upsert(db, unsaved.query<RefusalRow, []>("SELECT * FROM usage_refusals").all());
			db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
			return true;
		});
		if (!merged) return;
		unsaved.close();
		this.#unsaved = undefined;
	}

	#onDisk<T>(operation: (db: Database) => T): T | undefined {
		try {
			this.#db ??= this.#open();
			return operation(this.#db);
		} catch (error) {
			if (!this.#failed) logger.warn("auth-broker usage refusal file unavailable", { error: String(error) });
			this.#failed = true;
			this.#db?.close();
			this.#db = undefined;
			return undefined;
		}
	}

	#open(): Database {
		fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
		const existing = fs.lstatSync(this.#file, { throwIfNoEntry: false });
		if (existing && !existing.isFile()) throw new Error("usage refusal path is not a regular file");
		const db = new Database(this.#file, { create: true });
		try {
			fs.chmodSync(this.#file, 0o600);
			return initialize(db);
		} catch (error) {
			db.close();
			throw error;
		}
	}
}

function initialize(db: Database): Database {
	db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
	db.run(`CREATE TABLE IF NOT EXISTS usage_refusals (
		authority TEXT NOT NULL,
		key TEXT NOT NULL,
		denied_at INTEGER NOT NULL,
		token TEXT NOT NULL,
		direct INTEGER NOT NULL,
		ended INTEGER NOT NULL,
		proven_at INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (authority, key)
	)`);
	return db;
}

/** Keep the later refusal of each account in one transaction; the same refusal stays ended once either copy says so. */
function upsert(db: Database, rows: RefusalRow[]): void {
	db.transaction(() => {
		// Added here, under the write lock, so a file that is only readable for now can still be read.
		if (!db.query("SELECT 1 FROM pragma_table_info('usage_refusals') WHERE name = 'proven_at'").get())
			db.run("ALTER TABLE usage_refusals ADD COLUMN proven_at INTEGER NOT NULL DEFAULT 0");
		db.run("DELETE FROM usage_refusals WHERE denied_at <= ?", [Date.now() - USAGE_REFUSAL_RETENTION_MS]);
		for (const row of rows)
			db.run(
				`INSERT INTO usage_refusals (authority, key, denied_at, token, direct, ended, proven_at) VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (authority, key) DO UPDATE
				 SET denied_at = excluded.denied_at, token = excluded.token, direct = excluded.direct,
				 ended = excluded.ended, proven_at = excluded.proven_at
				 WHERE excluded.denied_at > usage_refusals.denied_at
				 OR (excluded.denied_at = usage_refusals.denied_at AND excluded.proven_at > usage_refusals.proven_at)`,
				[row.authority, row.key, row.denied_at, row.token, row.direct, row.ended, row.proven_at ?? 0],
			);
	}).immediate();
}
