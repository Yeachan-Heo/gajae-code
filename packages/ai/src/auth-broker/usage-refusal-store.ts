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

interface RefusalRow {
	authority: string;
	key: string;
	denied_at: number;
	token: string;
	direct: number;
	ended: number;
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

	/** The last refusal for `key`, including one that has ended. */
	get(key: string): StoredUsageRefusal | undefined {
		if (this.#closed) return undefined;
		const read = (db: Database) => ({
			row: db
				.query<RefusalRow, [string, string, number]>(
					"SELECT denied_at, token, direct, ended FROM usage_refusals WHERE authority = ? AND key = ? AND denied_at > ?",
				)
				.get(this.#authority, key, Date.now() - USAGE_REFUSAL_RETENTION_MS),
		});
		const saved = this.#db || this.#unsaved || fs.existsSync(this.#file) ? this.#onDisk(read) : undefined;
		const row = (saved ?? (this.#unsaved && read(this.#unsaved)))?.row;
		return row
			? { deniedAt: row.denied_at, token: row.token, direct: row.direct === 1, ended: row.ended === 1 }
			: undefined;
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
		if (this.#unsaved) this.#onDisk(() => undefined);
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
		};
		const saved = this.#onDisk(db => {
			upsert(db, [row]);
			return true;
		});
		if (saved) return;
		this.#unsaved ??= initialize(new Database(":memory:"));
		upsert(this.#unsaved, [row]);
	}

	#onDisk<T>(operation: (db: Database) => T): T | undefined {
		try {
			this.#db ??= this.#open();
			if (this.#unsaved) {
				// Dropped from memory only once the file has all of it.
				upsert(this.#db, this.#unsaved.query<RefusalRow, []>("SELECT * FROM usage_refusals").all());
				this.#unsaved.close();
				this.#unsaved = undefined;
			}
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
	db.run("PRAGMA busy_timeout = 1000");
	db.run(`CREATE TABLE IF NOT EXISTS usage_refusals (
		authority TEXT NOT NULL,
		key TEXT NOT NULL,
		denied_at INTEGER NOT NULL,
		token TEXT NOT NULL,
		direct INTEGER NOT NULL,
		ended INTEGER NOT NULL,
		PRIMARY KEY (authority, key)
	)`);
	return db;
}

/** Keep the later refusal of each account in one transaction; the same refusal stays ended once either copy says so. */
function upsert(db: Database, rows: RefusalRow[]): void {
	db.transaction(() => {
		db.run("DELETE FROM usage_refusals WHERE denied_at <= ?", [Date.now() - USAGE_REFUSAL_RETENTION_MS]);
		for (const row of rows)
			db.run(
				`INSERT INTO usage_refusals (authority, key, denied_at, token, direct, ended) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (authority, key) DO UPDATE
				 SET denied_at = excluded.denied_at, token = excluded.token, direct = excluded.direct, ended = excluded.ended
				 WHERE excluded.denied_at > usage_refusals.denied_at
				 OR (excluded.denied_at = usage_refusals.denied_at AND excluded.ended > usage_refusals.ended)`,
				[row.authority, row.key, row.denied_at, row.token, row.direct, row.ended],
			);
	}).immediate();
}
