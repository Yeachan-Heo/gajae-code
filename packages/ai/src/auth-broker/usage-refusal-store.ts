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
		const read = (db: Database) =>
			db
				.query<RefusalRow, [string, string, number]>(
					"SELECT denied_at, token, direct, ended FROM usage_refusals WHERE authority = ? AND key = ? AND denied_at > ?",
				)
				.get(this.#authority, key, Date.now() - USAGE_REFUSAL_RETENTION_MS);
		const saved = this.#db || fs.existsSync(this.#file) ? this.#onDisk(read) : undefined;
		const unsaved = this.#unsaved && read(this.#unsaved);
		const row = saved && unsaved ? (unsaved.denied_at > saved.denied_at ? unsaved : saved) : (saved ?? unsaved);
		if (!row) return undefined;
		// The same refusal can be in both when the file failed in between; it has ended if either says so.
		const ended = [saved, unsaved].some(copy => copy?.denied_at === row.denied_at && copy.ended === 1);
		return { deniedAt: row.denied_at, token: row.token, direct: row.direct === 1, ended };
	}

	/** Save a refusal unless a later one is known. Committed to disk on return when the file is usable. */
	record(key: string, refusal: StoredUsageRefusal): void {
		if (this.#closed) return;
		this.#write(db => {
			db.run("DELETE FROM usage_refusals WHERE denied_at <= ?", [Date.now() - USAGE_REFUSAL_RETENTION_MS]);
			db.run(
				`INSERT INTO usage_refusals (authority, key, denied_at, token, direct, ended) VALUES (?, ?, ?, ?, ?, 0)
				 ON CONFLICT (authority, key) DO UPDATE
				 SET denied_at = excluded.denied_at, token = excluded.token, direct = excluded.direct, ended = 0
				 WHERE excluded.denied_at > usage_refusals.denied_at`,
				[this.#authority, key, refusal.deniedAt, refusal.token, refusal.direct ? 1 : 0],
			);
		});
	}

	/** Mark the refusal from `deniedAt` as ended; a later one stays active. */
	end(key: string, deniedAt: number): void {
		if (this.#closed) return;
		const mark = (db: Database) => {
			db.run("UPDATE usage_refusals SET ended = 1 WHERE authority = ? AND key = ? AND denied_at = ?", [
				this.#authority,
				key,
				deniedAt,
			]);
		};
		this.#write(mark);
		if (this.#unsaved) mark(this.#unsaved);
	}

	close(): void {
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
	#write(operation: (db: Database) => void): void {
		if (this.#onDisk(db => (operation(db), true))) return;
		this.#unsaved ??= initialize(new Database(":memory:"));
		operation(this.#unsaved);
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
