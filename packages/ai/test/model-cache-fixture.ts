import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";

/** Only for disposable WAL fixtures after all other connections have closed. */
export function checkpointModelCacheFixture(dbPath: string): void {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		const result = db
			.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
			.get();
		if (result?.busy !== 0 || result.log !== 0 || result.checkpointed !== 0) {
			throw new Error("Failed to truncate model cache fixture WAL");
		}
	} finally {
		db.close(true);
	}
	// macOS SQLite can retain both sidecars even after a successful TRUNCATE and close.
	rmSync(`${dbPath}-wal`, { force: true });
	rmSync(`${dbPath}-shm`, { force: true });
}
