import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache, writeModelCache } from "../src/model-cache";
import { openModelCacheSnapshot } from "../src/model-cache-snapshot";
import { getBundledModel } from "../src/models";
import { checkpointModelCacheFixture } from "./model-cache-fixture";

let directory: string;
let dbPath: string;
beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "model-snapshot-"));
	dbPath = path.join(directory, "models.db");
});
afterEach(async () => {
	closeModelCache(dbPath);
	await fs.rm(directory, { recursive: true, force: true });
});

async function contents(): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	for (const name of (await fs.readdir(directory)).sort()) {
		result[name] = Buffer.from(await Bun.file(path.join(directory, name)).bytes()).toString("base64");
	}
	return result;
}
function fixture(): void {
	writeModelCache(
		"openai",
		1000,
		[getBundledModel("openai", "gpt-4o")],
		true,
		"fixture",
		dbPath,
		["gpt-4o"],
		"provenance",
		"ua",
	);
	expect(closeModelCache(dbPath)).toBe(true);
	checkpointModelCacheFixture(dbPath);
}

describe("offline model cache snapshots", () => {
	test("reads a checkpointed WAL cache entirely in memory without changing file contents or listing", async () => {
		fixture();
		const before = await contents();
		const snapshot = await openModelCacheSnapshot(dbPath);
		expect(snapshot.status).toBe("available");
		if (snapshot.status !== "available") throw new Error("snapshot unavailable");
		try {
			const entry = snapshot.read("openai", 2000, () => 2000, "/unused/path", "ua");
			expect(entry?.models.map(model => `${model.provider}/${model.id}`)).toEqual(["openai/gpt-4o"]);
			expect(entry?.fresh).toBe(true);
			expect(entry?.dynamicModelProvenance).toBe("provenance");
			expect(snapshot.read("openai", 2000, () => 2000, undefined, "other-agent")).toBeNull();
			expect(snapshot.read("openai", 10, () => 2000)?.fresh).toBe(false);
		} finally {
			snapshot.close();
		}
		expect(await contents()).toEqual(before);
	});

	test("does not read stale main-file state or create sidecars with a live WAL", async () => {
		fixture();
		const writer = new Database(dbPath);
		try {
			writer.run("UPDATE model_cache SET updated_at = 3000");
			const before = await contents();
			expect(Object.keys(before)).toContain("models.db-wal");
			expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "active_journal" });
			expect(await contents()).toEqual(before);
		} finally {
			writer.close();
		}
	});

	test("does not migrate an older schema", async () => {
		const db = new Database(dbPath);
		db.run("CREATE TABLE model_cache(provider_id TEXT, version INTEGER, models TEXT)");
		db.close();
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "invalid_schema" });
		expect(await contents()).toEqual(before);
	});

	test("rejects rows that would require a version migration", async () => {
		fixture();
		const db = new Database(dbPath);
		db.run("UPDATE model_cache SET version = 5");
		db.close(true);
		checkpointModelCacheFixture(dbPath);
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "invalid_schema" });
		expect(await contents()).toEqual(before);
	});

	test("missing cache remains missing", async () => {
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "missing" });
		expect(await contents()).toEqual(before);
	});

	test("invalid database is unavailable without rewriting it", async () => {
		await Bun.write(dbPath, "not sqlite");
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "invalid_schema" });
		expect(await contents()).toEqual(before);
	});

	test("cancellation is propagated and never creates the cache", async () => {
		const before = await contents();
		await expect(openModelCacheSnapshot(dbPath, AbortSignal.abort())).rejects.toThrow();
		expect(await contents()).toEqual(before);
	});

	test("an oversized cache is rejected before reading its contents", async () => {
		const file = await fs.open(dbPath, "w");
		try {
			await file.truncate(32 * 1024 * 1024 + 1);
		} finally {
			await file.close();
		}
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "too_large" });
		expect(await contents()).toEqual(before);
	});

	test("a rollback journal also refuses a potentially inconsistent main file", async () => {
		fixture();
		await Bun.write(`${dbPath}-journal`, "journal-in-progress");
		const before = await contents();
		expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "active_journal" });
		expect(await contents()).toEqual(before);
	});

	test("a checkpointed data-only write between the copies makes the snapshot unavailable", async () => {
		fixture();
		const originalFile = Bun.file;
		let reads = 0;
		const fileSpy = spyOn(Bun, "file").mockImplementation((filePath, options) => {
			if (filePath === dbPath && ++reads === 2) {
				const writer = new Database(dbPath);
				try {
					writer.run("UPDATE model_cache SET updated_at = 3000");
				} finally {
					writer.close(true);
				}
				checkpointModelCacheFixture(dbPath);
			}
			return Reflect.apply(originalFile, Bun, [filePath, options]);
		});
		try {
			expect(await openModelCacheSnapshot(dbPath)).toEqual({ status: "unavailable", reason: "changed" });
			expect(reads).toBe(2);
		} finally {
			fileSpy.mockRestore();
		}
		expect(await fs.readdir(directory)).toEqual(["models.db"]);
	});
});
