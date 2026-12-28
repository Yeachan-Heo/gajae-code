import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	beginModelCacheRefresh,
	type CacheEntry,
	closeModelCache,
	insertModelCacheIfAbsent,
	readModelCache,
	updateModelCacheIfUnchanged,
	writeModelCache,
	writeModelCacheIfNewer,
} from "../src/model-cache";
import { openModelCacheSnapshot } from "../src/model-cache-snapshot";
import type { Model } from "../src/types";
import { checkpointModelCacheFixture } from "./model-cache-fixture";

const TTL_MS = 24 * 60 * 60 * 1000;

function createModel(id: string, name: string): Model<"openai-completions"> {
	return {
		id,
		name,
		api: "openai-completions",
		provider: "ollama-cloud",
		baseUrl: "https://ollama.com/v1",
		reasoning: false,
		input: ["text"],
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		},
		contextWindow: 4096,
		maxTokens: 1024,
	};
}

describe("model cache migrations", () => {
	let tempDir = "";
	let dbPath = "";

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-model-cache-"));
		dbPath = path.join(tempDir, "models.db");
	});

	afterEach(() => {
		closeModelCache(dbPath);
	});
	afterEach(async () => {
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = "";
			dbPath = "";
		}
	});

	it("preserves v2 cached models and lets the next discovery overwrite them", () => {
		const legacyModel = createModel("legacy-cloud-model", "Legacy Cloud Model");
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			"INSERT INTO model_cache (provider_id, version, updated_at, authoritative, models) VALUES (?, ?, ?, ?, ?)",
			["ollama-cloud", 2, Date.now(), 1, JSON.stringify([legacyModel])],
		);
		legacyDb.close();

		const migrated = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(migrated?.models.map(model => model.id)).toEqual(["legacy-cloud-model"]);
		expect(migrated?.staticFingerprint).toBe("");

		const replacementModel = createModel("fresh-cloud-model", "Fresh Cloud Model");
		writeModelCache("ollama-cloud", Date.now(), [replacementModel], true, "static-v3", dbPath);

		const overwritten = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(overwritten?.models.map(model => model.id)).toEqual(["fresh-cloud-model"]);
		expect(overwritten?.staticFingerprint).toBe("static-v3");
	});

	it("preserves a v4 row with authoritative dynamic IDs and provenance", () => {
		const legacyModel = createModel("dynamic-cloud-model", "Dynamic Cloud Model");
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, models)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				"ollama-cloud",
				4,
				Date.now(),
				1,
				"static-v4",
				JSON.stringify([legacyModel.id]),
				"provenance-v4",
				JSON.stringify([legacyModel]),
			],
		);
		legacyDb.close();

		const migrated = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(migrated?.models.map(model => model.id)).toEqual(["dynamic-cloud-model"]);
		expect(migrated?.dynamicModelIds).toEqual(["dynamic-cloud-model"]);
		expect(migrated?.dynamicModelProvenance).toBe("provenance-v4");
	});

	it("migrates a v6 row and accepts the next ordered refresh", () => {
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, models)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			["ollama-cloud", 6, 1000, 1, "static-v6", JSON.stringify([createModel("legacy-v6", "Legacy V6")])],
		);
		legacyDb.close();

		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)?.models.map(model => model.id)).toEqual([
			"legacy-v6",
		]);
		const order = beginModelCacheRefresh(dbPath);
		expect(order).not.toBeNull();
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				order!,
				2000,
				[createModel("fresh-v7", "Fresh V7")],
				true,
				"static-v7",
				dbPath,
			),
		).toBe(true);
		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)?.models.map(model => model.id)).toEqual([
			"fresh-v7",
		]);
	});

	it("keeps a late v6 write rejected after v7 migration", () => {
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, models)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			["ollama-cloud", 6, 1000, 1, "static-v6", JSON.stringify([createModel("legacy-v6", "Legacy V6")])],
		);
		legacyDb.close();

		// First v7 startup promotes the pre-upgrade row.
		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)?.models.map(model => model.id)).toEqual([
			"legacy-v6",
		]);

		const order = beginModelCacheRefresh(dbPath);
		expect(order).not.toBeNull();
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				order!,
				2000,
				[createModel("fresh-v7", "Fresh V7")],
				true,
				"static-v7",
				dbPath,
			),
		).toBe(true);
		expect(closeModelCache(dbPath)).toBe(true);

		// A still-running v6 process replaces the v7 row with stale data and schema version 6.
		const v6Writer = new Database(dbPath);
		v6Writer.run(
			`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				"ollama-cloud",
				6,
				1500,
				1,
				"static-v6",
				null,
				null,
				null,
				JSON.stringify([createModel("withdrawn-v7", "Withdrawn V7"), createModel("legacy-v6", "Legacy V6")]),
			],
		);
		v6Writer.close();

		// A later v7 startup must not promote the late v6 row back to the current schema.
		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)).toBeNull();
		expect(closeModelCache(dbPath)).toBe(true);

		// A fresh v7 refresh recovers the cache.
		const recoveryOrder = beginModelCacheRefresh(dbPath);
		expect(recoveryOrder).not.toBeNull();
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				recoveryOrder!,
				3000,
				[createModel("recovered-v7", "Recovered V7")],
				true,
				"static-v7",
				dbPath,
			),
		).toBe(true);
		expect(readModelCache("ollama-cloud", TTL_MS, () => 3000, dbPath)?.models.map(model => model.id)).toEqual([
			"recovered-v7",
		]);
	});

	it("fences a pending v7 refresh after a late v6 replacement resets the row order", () => {
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, models)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			["ollama-cloud", 6, 1000, 1, "static-v6", JSON.stringify([createModel("legacy-v6", "Legacy V6")])],
		);
		legacyDb.close();

		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)?.models.map(model => model.id)).toEqual([
			"legacy-v6",
		]);
		const pendingOrder = beginModelCacheRefresh(dbPath);
		expect(pendingOrder).toBe(1);

		// A v6 process replaces the row while the order-1 refresh is still in flight.
		const v6Writer = new Database(dbPath);
		try {
			v6Writer.run(
				`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					"ollama-cloud",
					6,
					1500,
					1,
					"static-v6",
					null,
					null,
					null,
					JSON.stringify([createModel("late-v6", "Late V6")]),
				],
			);
		} finally {
			v6Writer.close();
		}
		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)).toBeNull();

		// The older order-1 refresh must not republish over the later v6 write.
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				pendingOrder!,
				2000,
				[createModel("pending-v7", "Pending V7")],
				true,
				"static-v7",
				dbPath,
			),
		).toBe(false);
		expect(readModelCache("ollama-cloud", TTL_MS, () => 2000, dbPath)).toBeNull();

		// A refresh started after the v6 write is still allowed to recover the cache.
		const recoveryOrder = beginModelCacheRefresh(dbPath);
		expect(recoveryOrder).toBe(2);
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				recoveryOrder!,
				3000,
				[createModel("recovered-v7", "Recovered V7")],
				true,
				"static-v7",
				dbPath,
			),
		).toBe(true);
		expect(readModelCache("ollama-cloud", TTL_MS, () => 3000, dbPath)?.models.map(model => model.id)).toEqual([
			"recovered-v7",
		]);
	});

	it("keeps v6 rows compatible across old and new writers with a nullable withdrawal column", () => {
		const legacyModel = createModel("legacy-v6-model", "Legacy V6 Model");
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
			[
				"ollama-cloud",
				Date.now(),
				"static-v6",
				JSON.stringify([legacyModel.id]),
				"provenance-v6",
				"ua-v6",
				JSON.stringify([legacyModel]),
			],
		);

		const migrated = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(migrated?.models.map(model => model.id)).toEqual(["legacy-v6-model"]);
		expect(migrated?.withheldModelIds).toBeUndefined();

		const withdrawnModel = createModel("withdrawn-model", "Withdrawn Model");
		writeModelCache(
			"ollama-cloud",
			Date.now(),
			[withdrawnModel],
			true,
			"static-v6",
			dbPath,
			[withdrawnModel.id],
			"provenance-v6",
			"ua-v6",
			["withdrawn-model"],
		);
		const written = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(written?.withheldModelIds).toEqual(["withdrawn-model"]);
		expect(
			legacyDb
				.query<{ version: number; withheld_model_ids: string | null }, []>(
					"SELECT version, withheld_model_ids FROM model_cache WHERE provider_id = 'ollama-cloud'",
				)
				.get(),
		).toEqual({ version: 7, withheld_model_ids: JSON.stringify(["withdrawn-model"]) });

		// A concurrent v6 writer using the old column list replaces the v7 row with
		// version 6 and a NULL withdrawal column; v7 must reject that late write on
		// later initializations instead of promoting it.
		const oldWriterModel = createModel("old-writer-model", "Old Writer Model");
		legacyDb.run(
			`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
			[
				"ollama-cloud",
				Date.now() + 1,
				"static-v6",
				JSON.stringify([oldWriterModel.id]),
				"provenance-v6",
				"ua-v6",
				JSON.stringify([oldWriterModel]),
			],
		);
		const overwrittenByOldWriter = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath);
		expect(overwrittenByOldWriter).toBeNull();
		expect(closeModelCache(dbPath)).toBe(true);
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, Date.now, dbPath)).toBeNull();

		legacyDb.close();
	});

	it.each([
		["JSON object", JSON.stringify({ id: "withdrawn-model" })],
		["JSON string", JSON.stringify("withdrawn-model")],
		["non-string array element", JSON.stringify(["withdrawn-model", 1])],
		["JSON null", "null"],
	])("rejects a v6 cache row with %s in withheld_model_ids", (_label, withheldJson) => {
		const updatedAt = 1_700_000_000_000;
		const model = createModel("withdrawn-model", "Withdrawn Model");
		writeModelCache(
			"ollama-cloud",
			updatedAt,
			[model],
			true,
			"static-v6",
			dbPath,
			[model.id],
			"provenance-v6",
			"ua-v6",
			["withdrawn-model"],
		);
		closeModelCache(dbPath);

		const db = new Database(dbPath);
		try {
			db.run("UPDATE model_cache SET withheld_model_ids = ? WHERE provider_id = ?", [withheldJson, "ollama-cloud"]);
		} finally {
			db.close();
		}

		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => updatedAt, dbPath)).toBeNull();
	});

	it("reads migrated v6 rows and withdrawal evidence from a snapshot without rejecting nullable columns", async () => {
		const legacyModel = createModel("legacy-snapshot-model", "Legacy Snapshot Model");
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
			[
				"legacy-provider",
				Date.now(),
				"static-v6",
				JSON.stringify([legacyModel.id]),
				"provenance-v6",
				"ua-v6",
				JSON.stringify([legacyModel]),
			],
		);
		legacyDb.close();

		// Unmigrated v6 rows are unavailable to the v7 snapshot reader.
		const pureLegacySnapshot = await openModelCacheSnapshot(dbPath);
		expect(pureLegacySnapshot).toEqual({ status: "unavailable", reason: "invalid_schema" });

		// The first v7 startup promotes the legacy row; later snapshots accept its
		// NULL withdrawal column alongside rows written with withdrawal evidence.
		expect(
			readModelCache<"openai-completions">("legacy-provider", TTL_MS, Date.now, dbPath)?.models.map(
				model => model.id,
			),
		).toEqual(["legacy-snapshot-model"]);

		const currentModel = createModel("current-model", "Current Model");
		writeModelCache(
			"current-provider",
			Date.now(),
			[currentModel],
			true,
			"static-v6",
			dbPath,
			[currentModel.id],
			"provenance-v6",
			"ua-v6",
			["withdrawn-model"],
		);
		closeModelCache(dbPath);
		checkpointModelCacheFixture(dbPath);

		const mixedSnapshot = await openModelCacheSnapshot(dbPath);
		expect(mixedSnapshot.status).toBe("available");
		if (mixedSnapshot.status !== "available") throw new Error("snapshot unavailable");
		try {
			const legacy = mixedSnapshot.read<"openai-completions">("legacy-provider", TTL_MS, Date.now);
			expect(legacy?.models.map(model => model.id)).toEqual(["legacy-snapshot-model"]);
			expect(legacy?.withheldModelIds).toBeUndefined();
			const current = mixedSnapshot.read<"openai-completions">("current-provider", TTL_MS, Date.now);
			expect(current?.models.map(model => model.id)).toEqual(["current-model"]);
			expect(current?.withheldModelIds).toEqual(["withdrawn-model"]);
		} finally {
			mixedSnapshot.close();
		}
	});

	it("does not conditionally replace a row changed after it was observed", () => {
		const observedAt = 1_700_000_000_000;
		const replacementAt = observedAt + 1;
		writeModelCache(
			"ollama-cloud",
			observedAt,
			[createModel("dynamic-a", "Dynamic A")],
			true,
			"static",
			dbPath,
			["dynamic-a"],
			"provenance-a",
		);
		writeModelCache(
			"ollama-cloud",
			replacementAt,
			[createModel("dynamic-b", "Dynamic B")],
			true,
			"static",
			dbPath,
			["dynamic-b"],
			"provenance-b",
		);

		const updated = updateModelCacheIfUnchanged(
			"ollama-cloud",
			observedAt,
			["dynamic-a"],
			"provenance-a",
			[createModel("dynamic-a", "Dynamic A")],
			undefined,
			observedAt + 2,
			[createModel("fallback-a", "Fallback A")],
			false,
			"static",
			dbPath,
		);

		expect(updated).toBe(false);
		expect(readModelCache("ollama-cloud", TTL_MS, () => replacementAt, dbPath)).toMatchObject({
			authoritative: true,
			updatedAt: replacementAt,
			dynamicModelIds: ["dynamic-b"],
			dynamicModelProvenance: "provenance-b",
		});
	});

	it("does not conditionally replace same-tuple content changed after observation", () => {
		const observedAt = 1_700_000_000_000;
		const ids = ["dynamic-a"];
		writeModelCache(
			"ollama-cloud",
			observedAt,
			[createModel("dynamic-a", "Observed A")],
			true,
			"static",
			dbPath,
			ids,
			"provenance-a",
		);
		const observed = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => observedAt, dbPath);
		writeModelCache(
			"ollama-cloud",
			observedAt,
			[createModel("dynamic-a", "Concurrent B")],
			true,
			"static",
			dbPath,
			ids,
			"provenance-a",
		);

		const updated = updateModelCacheIfUnchanged(
			"ollama-cloud",
			observedAt,
			ids,
			"provenance-a",
			observed?.models ?? [],
			undefined,
			observedAt + 1,
			[createModel("dynamic-a", "Failed Fetch")],
			false,
			"static",
			dbPath,
		);

		expect(updated).toBe(false);
		expect(
			readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => observedAt, dbPath)?.models[0]?.name,
		).toBe("Concurrent B");
	});

	it("does not conditionally replace a row whose discovery User-Agent changed after observation", () => {
		const observedAt = 1_700_000_000_000;
		const observedModels = [createModel("dynamic-a", "Dynamic A")];
		writeModelCache(
			"ollama-cloud",
			observedAt,
			observedModels,
			true,
			"static",
			dbPath,
			["dynamic-a"],
			"provenance-a",
			"antigravity-ide",
		);
		const observed = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => observedAt, dbPath);
		writeModelCache(
			"ollama-cloud",
			observedAt,
			observedModels,
			true,
			"static",
			dbPath,
			["dynamic-a"],
			"provenance-a",
			"antigravity/cli/1.3.4",
		);

		const updated = updateModelCacheIfUnchanged(
			"ollama-cloud",
			observedAt,
			["dynamic-a"],
			"provenance-a",
			observed?.models ?? [],
			observed?.discoveryUserAgent,
			observedAt + 1,
			[createModel("fallback-a", "Fallback A")],
			false,
			"static",
			dbPath,
			[],
			"provenance-a",
			"antigravity/cli/1.3.4",
		);

		expect(updated).toBe(false);
		expect(readModelCache("ollama-cloud", TTL_MS, () => observedAt, dbPath)?.discoveryUserAgent).toBe(
			"antigravity/cli/1.3.4",
		);
	});

	it("persists monotonic refresh order across database connections", () => {
		const first = beginModelCacheRefresh(dbPath);
		expect(first).not.toBeNull();
		expect(closeModelCache(dbPath)).toBe(true);
		const second = beginModelCacheRefresh(dbPath);
		expect(second).not.toBeNull();
		expect(second!).toBeGreaterThan(first!);
	});

	it("keeps an out-of-order unconditional cache write from replacing a newer row", () => {
		const now = 1_700_000_000_000;
		// Open and migrate the shared cache before intercepting publication.
		expect(readModelCache("ollama-cloud", TTL_MS, () => now, dbPath)).toBeNull();

		let interleaved = false;
		const originalRun = Database.prototype.run;
		const runSpy = vi.spyOn(Database.prototype, "run").mockImplementation(function (
			this: Database,
			query: string,
			...bindings: SQLQueryBindings[][]
		) {
			if (!interleaved && query.includes("INSERT INTO model_cache")) {
				interleaved = true;
				// Caller B allocates a higher order and publishes before caller A's interrupted write.
				writeModelCache(
					"ollama-cloud",
					now,
					[createModel("interleaved-winner", "Interleaved Winner")],
					true,
					"static-winner",
					dbPath,
				);
			}
			return originalRun.call(this, query, ...bindings);
		});
		try {
			writeModelCache(
				"ollama-cloud",
				now,
				[createModel("interleaved-stale", "Interleaved Stale")],
				true,
				"static-stale",
				dbPath,
			);
		} finally {
			runSpy.mockRestore();
		}

		expect(interleaved).toBe(true);
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => now, dbPath)).toMatchObject({
			authoritative: true,
			staticFingerprint: "static-winner",
			models: [expect.objectContaining({ id: "interleaved-winner" })],
		});
	});

	it("rejects an older refresh after a newer refresh has written", () => {
		const olderOrder = beginModelCacheRefresh(dbPath);
		const newerOrder = beginModelCacheRefresh(dbPath);
		expect(olderOrder).not.toBeNull();
		expect(newerOrder).not.toBeNull();
		expect(newerOrder!).toBeGreaterThan(olderOrder!);

		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				newerOrder!,
				2000,
				[createModel("newer", "Newer")],
				true,
				"static",
				dbPath,
				["newer"],
				"provenance",
			),
		).toBe(true);
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				olderOrder!,
				3000,
				[createModel("older", "Older")],
				true,
				"static",
				dbPath,
				["older"],
				"provenance",
			),
		).toBe(false);

		const cached = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => 3000, dbPath);
		expect(cached?.updatedAt).toBe(2000);
		expect(cached?.models.map(model => model.id)).toEqual(["newer"]);
		expect(cached?.dynamicModelIds).toEqual(["newer"]);
	});

	it("allows a newer refresh to replace an older refresh that finished first", () => {
		const olderOrder = beginModelCacheRefresh(dbPath);
		const newerOrder = beginModelCacheRefresh(dbPath);
		expect(olderOrder).not.toBeNull();
		expect(newerOrder).not.toBeNull();
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				olderOrder!,
				2000,
				[createModel("older", "Older")],
				true,
				"static",
				dbPath,
			),
		).toBe(true);
		expect(
			writeModelCacheIfNewer(
				"ollama-cloud",
				newerOrder!,
				3000,
				[createModel("newer", "Newer")],
				true,
				"static",
				dbPath,
			),
		).toBe(true);

		const cached = readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => 3000, dbPath);
		expect(cached?.updatedAt).toBe(3000);
		expect(cached?.models.map(model => model.id)).toEqual(["newer"]);
	});

	it("inserts a cache row only when the provider is absent", () => {
		const insertedAt = 1_700_000_000_000;
		const tombstone = createModel("tombstone", "Tombstone");
		const writer = createModel("writer", "Writer");

		expect(insertModelCacheIfAbsent("ollama-cloud", insertedAt, [tombstone], false, "static-tombstone", dbPath)).toBe(
			true,
		);
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => insertedAt, dbPath)).toMatchObject({
			authoritative: false,
			updatedAt: insertedAt,
			staticFingerprint: "static-tombstone",
			models: [expect.objectContaining({ id: "tombstone" })],
		});

		writeModelCache(
			"ollama-cloud",
			insertedAt + 1,
			[writer],
			true,
			"static-writer",
			dbPath,
			["writer"],
			"provenance-w",
		);
		expect(
			insertModelCacheIfAbsent("ollama-cloud", insertedAt + 2, [tombstone], false, "static-tombstone", dbPath),
		).toBe(false);
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => insertedAt + 1, dbPath)).toMatchObject({
			authoritative: true,
			updatedAt: insertedAt + 1,
			staticFingerprint: "static-writer",
			dynamicModelIds: ["writer"],
			dynamicModelProvenance: "provenance-w",
			models: [expect.objectContaining({ id: "writer" })],
		});
	});

	it("replaces an unreadable older-version row when inserting a fallback", () => {
		const insertedAt = 1_700_000_000_000;
		const tombstone = createModel("tombstone", "Tombstone");
		writeModelCache(
			"ollama-cloud",
			insertedAt - 1000,
			[createModel("fresh-v7", "Fresh V7")],
			true,
			"static-writer",
			dbPath,
		);
		closeModelCache(dbPath);

		const v6Writer = new Database(dbPath);
		try {
			v6Writer.run(
				`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, models)
				 VALUES (?, 6, ?, 1, ?, ?)`,
				["ollama-cloud", insertedAt - 500, "static-v6", JSON.stringify([createModel("legacy-v6", "Legacy V6")])],
			);
		} finally {
			v6Writer.close();
		}
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => insertedAt, dbPath)).toBeNull();

		expect(
			insertModelCacheIfAbsent(
				"ollama-cloud",
				insertedAt,
				[tombstone],
				false,
				"static-tombstone",
				dbPath,
				undefined,
				undefined,
				undefined,
				undefined,
				5,
			),
		).toBe(true);
		expect(readModelCache<"openai-completions">("ollama-cloud", TTL_MS, () => insertedAt, dbPath)).toMatchObject({
			authoritative: false,
			updatedAt: insertedAt,
			staticFingerprint: "static-tombstone",
			models: [expect.objectContaining({ id: "tombstone" })],
		});

		expect(
			insertModelCacheIfAbsent(
				"ollama-cloud",
				insertedAt + 1,
				[tombstone],
				false,
				"static-tombstone",
				dbPath,
				undefined,
				undefined,
				undefined,
				undefined,
				6,
			),
		).toBe(false);
	});

	it("closes only the exact shared database owner before root removal", async () => {
		writeModelCache("ollama-cloud", Date.now(), [createModel("owned", "Owned")], true, "static", dbPath);
		expect(closeModelCache(path.join(tempDir, "other.db"))).toBe(false);
		expect(closeModelCache(dbPath)).toBe(true);
		expect(closeModelCache(dbPath)).toBe(false);
		await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = "";
		dbPath = "";
	});

	it("finalizes cached read statements before releasing the database file", async () => {
		writeModelCache("ollama-cloud", Date.now(), [createModel("cached", "Cached")], true, "static", dbPath);
		expect(readModelCache("ollama-cloud", TTL_MS, Date.now, dbPath)).not.toBeNull();
		expect(closeModelCache(dbPath)).toBe(true);
		await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = "";
		dbPath = "";
	});

	it("removes the owned directory immediately after migrating and reading through the public API", async () => {
		const legacyModel = createModel("legacy", "Legacy");
		const legacyDb = new Database(dbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			"INSERT INTO model_cache (provider_id, version, updated_at, authoritative, models) VALUES (?, ?, ?, ?, ?)",
			["ollama-cloud", 2, Date.now(), 1, JSON.stringify([legacyModel])],
		);
		legacyDb.close();

		expect(readModelCache("ollama-cloud", TTL_MS, Date.now, dbPath)?.models.map(model => model.id)).toEqual([
			"legacy",
		]);
		expect(closeModelCache(dbPath)).toBe(true);
		expect(closeModelCache(dbPath)).toBe(false);
		await fs.rm(tempDir, { recursive: true });
		tempDir = "";
		dbPath = "";
	});

	it("accepts base-shaped cache readers that omit withdrawal evidence", () => {
		// Base CacheEntry consumers return entries without withheldModelIds; the
		// public field must remain optional so those readers stay assignable.
		const legacyReader = (): CacheEntry<"openai-completions"> | null => ({
			models: [],
			fresh: true,
			authoritative: true,
			updatedAt: 0,
			staticFingerprint: "",
			dynamicModelIds: undefined,
			dynamicModelProvenance: undefined,
			discoveryUserAgent: undefined,
		});
		expect(legacyReader()?.withheldModelIds).toBeUndefined();
	});

	it("fully releases a database it switches away from", async () => {
		const otherPath = path.join(tempDir, "other-models.db");
		readModelCache("ollama-cloud", TTL_MS, Date.now, dbPath);
		readModelCache("ollama-cloud", TTL_MS, Date.now, otherPath);
		try {
			// Leaving WAL mode needs exclusive access; a zombie connection to dbPath keeps it locked
			// (and keeps the files open, which blocks temp-dir removal on Windows).
			const probe = new Database(dbPath);
			try {
				expect(probe.query("PRAGMA journal_mode=DELETE").get()).toEqual({ journal_mode: "delete" });
			} finally {
				probe.close();
			}
		} finally {
			closeModelCache(otherPath);
		}
	});
});
