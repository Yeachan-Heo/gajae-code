/**
 * Process-wide ownership for the desktop-only catalog and delivery files in one data directory.
 *
 * The lock is a separate SQLite database held with `BEGIN IMMEDIATE` for the lifetime of the
 * desktop Host process. SQLite releases the file lock when the process exits or is killed, so a
 * crash never leaves a stale lock behind. This guard is only for the desktop data directory; CLI
 * and SDK session ownership stay entirely outside it.
 */
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const INSTANCE_DATABASE = "catalog-instance.sqlite";

/** Static operator text: never include a filesystem path or raw SQLite/runtime error. */
export const CATALOG_INSTANCE_BUSY_MESSAGE = "Desktop app is already running for this data directory.";

export class CatalogInstanceBusyError extends Error {
	constructor() {
		super(CATALOG_INSTANCE_BUSY_MESSAGE);
		this.name = "CatalogInstanceBusyError";
	}
}

export interface CatalogInstanceLock {
	readonly dataDir: string;
	readonly databaseFile: string;
	/** Releases the SQLite transaction and closes its connection. Idempotent. */
	close(): void;
}

function isSqliteBusy(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "SQLITE_BUSY";
}

async function openLockDatabase(file: string): Promise<Database> {
	try {
		const handle = await fs.open(file, "wx", 0o600);
		await handle.close();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = await fs.lstat(file);
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Desktop instance lock path is not a private regular file");
	return new Database(file, { readwrite: true, create: false });
}

export async function acquireCatalogInstance(dataDir: string): Promise<CatalogInstanceLock> {
	const requested = path.resolve(dataDir);
	await fs.mkdir(requested, { recursive: true, mode: 0o700 });
	// Resolve the directory once so symlinked spellings of the same data directory share a lock.
	const resolved = await fs.realpath(requested);
	const databaseFile = path.join(resolved, INSTANCE_DATABASE);
	let database: Database;
	try {
		database = await openLockDatabase(databaseFile);
	} catch (error) {
		if (isSqliteBusy(error)) throw new CatalogInstanceBusyError();
		throw error;
	}
	try {
		database.exec("PRAGMA busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
	} catch (error) {
		database.close();
		if (isSqliteBusy(error)) throw new CatalogInstanceBusyError();
		throw error;
	}
	let closed = false;
	return {
		dataDir: resolved,
		databaseFile,
		close() {
			if (closed) return;
			closed = true;
			try {
				database.exec("ROLLBACK");
			} catch {
				// Closing the connection below still releases every lock.
			}
			database.close();
		},
	};
}
