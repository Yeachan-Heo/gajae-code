import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthStorage,
	closeModelCache,
	type Model,
	readModelCache,
	readModelCacheFromDatabase,
	SqliteAuthCredentialStore,
	writeModelCache,
} from "@gajae-code/ai";
import {
	loadAcceptedModelPresetRegistry,
	loadAcceptedModelPresetRegistryAsync,
	refreshModelPresetRegistryInBackground,
} from "../src/config/model-preset-registry";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";

function makeTestModel(provider: string, id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

describe("Wave 2 Slice 1: memory leaks and registry/cache/sqlite hot paths", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-wave2-slice1-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	describe("model-preset-registry control.disabled short-circuit", () => {
		test("control.json disabled:true skips reading/hashing state.json and state.backup.json and avoids background re-hash", async () => {
			const presetsDir = path.join(tempDir, "model-presets");
			const controlPath = path.join(presetsDir, "control.json");
			const statePath = path.join(presetsDir, "state.json");
			const backupPath = path.join(presetsDir, "state.backup.json");

			await Bun.write(controlPath, JSON.stringify({ version: 1, disabled: true }));
			// Large dummy state/backup payloads that should never be opened or hashed when disabled.
			const largePayload = JSON.stringify({ version: 1, history: [], padding: "x".repeat(256 * 1024) });
			await Bun.write(statePath, largePayload);
			await Bun.write(backupPath, largePayload);

			const openSyncSpy = spyOn(fsSync, "openSync");
			const lstatSyncSpy = spyOn(fsSync, "lstatSync");
			const readdirSyncSpy = spyOn(fsSync, "readdirSync");
			const openAsyncSpy = spyOn(fs, "open");
			const lstatAsyncSpy = spyOn(fs, "lstat");
			const hashUpdateSpy = spyOn(crypto.Hash.prototype, "update");
			let disposeBackground: (() => Promise<void>) | undefined;
			try {
				const syncAccepted = loadAcceptedModelPresetRegistry(tempDir);
				expect(syncAccepted.disabled).toBe(true);
				expect(syncAccepted.error).toBeUndefined();
				expect(syncAccepted.profiles.size).toBe(0);
				expect(syncAccepted.presets).toEqual([]);
				expect(readdirSyncSpy).not.toHaveBeenCalled();

				const openedSyncPaths = openSyncSpy.mock.calls.map(([p]) => String(p));
				expect(openedSyncPaths).not.toContain(statePath);
				expect(openedSyncPaths).not.toContain(backupPath);
				const lstatSyncPaths = lstatSyncSpy.mock.calls.map(([p]) => String(p));
				expect(lstatSyncPaths).not.toContain(statePath);
				expect(lstatSyncPaths).not.toContain(backupPath);

				// Passing initialAcceptedRegistry must hit acceptedRegistryStatusSnapshot and NOT re-read/re-hash state/backup.
				openSyncSpy.mockClear();
				lstatSyncSpy.mockClear();
				hashUpdateSpy.mockClear();
				disposeBackground = refreshModelPresetRegistryInBackground({
					agentDir: tempDir,
					initialAcceptedRegistry: syncAccepted,
					refreshIntervalMs: 6 * 60 * 60 * 1000,
				});
				expect(openSyncSpy).not.toHaveBeenCalled();
				expect(lstatSyncSpy).not.toHaveBeenCalled();
				expect(hashUpdateSpy).not.toHaveBeenCalled();

				// Async load must also skip state.json and state.backup.json and populate the status snapshot.
				openAsyncSpy.mockClear();
				lstatAsyncSpy.mockClear();
				const asyncAccepted = await loadAcceptedModelPresetRegistryAsync(tempDir);
				expect(asyncAccepted.disabled).toBe(true);
				expect(asyncAccepted.error).toBeUndefined();
				const openedAsyncPaths = openAsyncSpy.mock.calls.map(([p]) => String(p));
				expect(openedAsyncPaths).not.toContain(statePath);
				expect(openedAsyncPaths).not.toContain(backupPath);
				const lstatAsyncPaths = lstatAsyncSpy.mock.calls.map(([p]) => String(p));
				expect(lstatAsyncPaths).not.toContain(statePath);
				expect(lstatAsyncPaths).not.toContain(backupPath);
			} finally {
				await disposeBackground?.();
				openSyncSpy.mockRestore();
				lstatSyncSpy.mockRestore();
				readdirSyncSpy.mockRestore();
				openAsyncSpy.mockRestore();
				lstatAsyncSpy.mockRestore();
				hashUpdateSpy.mockRestore();
			}
		});

		test("refreshModelPresetRegistryInBackground unrefs its periodic timer and supports explicit dispose", async () => {
			let unrefCalled = false;
			let clearCalled = false;
			const realSetTimeout = globalThis.setTimeout;
			const realClearTimeout = globalThis.clearTimeout;
			let capturedTimer: Timer | undefined;
			const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
				fn: (...args: unknown[]) => void,
				delay?: number,
			) => {
				const timer = realSetTimeout(fn, delay);
				capturedTimer = timer;
				const origUnref = timer.unref?.bind(timer);
				timer.unref = () => {
					unrefCalled = true;
					return origUnref ? origUnref() : timer;
				};
				return timer;
			}) as typeof setTimeout);
			const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: Timer) => {
				if (timer === capturedTimer) clearCalled = true;
				realClearTimeout(timer);
			}) as typeof clearTimeout);

			const owner = {};
			try {
				const dispose = refreshModelPresetRegistryInBackground({
					agentDir: tempDir,
					owner,
					startupDelayMs: 60_000,
					refreshIntervalMs: 6 * 60 * 60 * 1000,
				});
				expect(unrefCalled).toBe(true);
				await dispose();
				expect(clearCalled).toBe(true);
			} finally {
				setTimeoutSpy.mockRestore();
				clearTimeoutSpy.mockRestore();
			}
		});
	});

	describe("ModelRegistry.getAvailable() and bundled model sharing", () => {
		test("getAvailable checks authStorage.hasAuth once per unique provider instead of once per model", async () => {
			const authDbPath = path.join(tempDir, "auth.db");
			const modelsPath = path.join(tempDir, "models.yml");
			const authStorage = await AuthStorage.create(authDbPath);
			authStorage.setRuntimeApiKey("openai", "sk-test-openai-key");
			authStorage.setRuntimeApiKey("anthropic", "sk-test-anthropic-key");
			const settings = Settings.isolated({});
			const registry = new ModelRegistry(authStorage, modelsPath, settings, {
				agentDir: tempDir,
				automaticRefresh: false,
			});
			const hasAuthSpy = spyOn(authStorage, "hasAuth");
			try {
				const allModels = registry.getAll();
				const uniqueProviders = new Set(allModels.map(model => model.provider));
				expect(allModels.length).toBeGreaterThan(uniqueProviders.size * 5);

				const available = registry.getAvailable(undefined, { passive: true });
				expect(available.some(model => model.provider === "openai")).toBe(true);
				expect(available.some(model => model.provider === "anthropic")).toBe(true);

				// Each unique provider should be queried at most once during getAvailable().
				const callsByProvider = new Map<string, number>();
				for (const [provider] of hasAuthSpy.mock.calls) {
					const key = String(provider);
					callsByProvider.set(key, (callsByProvider.get(key) ?? 0) + 1);
				}
				expect(hasAuthSpy.mock.calls.length).toBeLessThanOrEqual(uniqueProviders.size);
				for (const [, count] of callsByProvider) {
					expect(count).toBe(1);
				}
			} finally {
				hasAuthSpy.mockRestore();
				registry.dispose();
				authStorage.close();
			}
		});

		test("multiple ModelRegistry instances share unmodified finalized bundled model objects", async () => {
			const authDbPath = path.join(tempDir, "auth-share.db");
			const modelsPath = path.join(tempDir, "models-share.yml");
			const authStorage = await AuthStorage.create(authDbPath);
			const settings = Settings.isolated({});
			const registryA = new ModelRegistry(authStorage, modelsPath, settings, {
				agentDir: tempDir,
				automaticRefresh: false,
			});
			const registryB = new ModelRegistry(authStorage, modelsPath, settings, {
				agentDir: tempDir,
				automaticRefresh: false,
			});
			try {
				const modelsA = registryA.getAll();
				const modelsB = registryB.getAll();
				expect(modelsA.length).toBeGreaterThan(100);
				expect(modelsA.length).toBe(modelsB.length);
				let sharedCount = 0;
				for (let i = 0; i < modelsA.length; i++) {
					if (modelsA[i] === modelsB[i]) sharedCount++;
				}
				// Virtually every unmodified bundled model is shared by reference across registries.
				expect(sharedCount).toBeGreaterThan(modelsA.length * 0.95);
			} finally {
				registryA.dispose();
				registryB.dispose();
				authStorage.close();
			}
		});
	});

	describe("readModelCacheFromDatabase provenance pre-filter", () => {
		let cacheDbPath: string;

		beforeEach(() => {
			cacheDbPath = path.join(tempDir, "models.db");
		});

		afterEach(() => {
			closeModelCache(cacheDbPath);
		});

		test("rejects mismatched or null dynamic_model_provenance BEFORE calling JSON.parse", () => {
			const now = 1_700_000_000_000;
			const model = makeTestModel("openrouter", "openai/gpt-5");
			writeModelCache("openrouter", now, [model], true, "static-fp", cacheDbPath, ["openai/gpt-5"], "prov-expected");
			writeModelCache(
				"no-dynamic-ids",
				now,
				[makeTestModel("no-dynamic-ids", "m1")],
				true,
				"static-fp",
				cacheDbPath,
			);
			closeModelCache(cacheDbPath);

			const db = new Database(cacheDbPath, { readonly: true });
			const parseSpy = spyOn(JSON, "parse");
			try {
				// Mismatched provenance must return null without calling JSON.parse.
				const mismatched = readModelCacheFromDatabase(
					db,
					"openrouter",
					60_000,
					() => now + 1_000,
					undefined,
					"prov-different",
				);
				expect(mismatched).toBeNull();
				expect(parseSpy).not.toHaveBeenCalled();

				// Null dynamic_model_ids must also return null without calling JSON.parse.
				const missingDynamic = readModelCacheFromDatabase(
					db,
					"no-dynamic-ids",
					60_000,
					() => now + 1_000,
					undefined,
					"prov-expected",
				);
				expect(missingDynamic).toBeNull();
				expect(parseSpy).not.toHaveBeenCalled();

				// Matching provenance parses and returns the cached entry.
				const matched = readModelCacheFromDatabase(
					db,
					"openrouter",
					60_000,
					() => now + 1_000,
					undefined,
					"prov-expected",
				);
				expect(matched?.models.map(m => m.id)).toEqual(["openai/gpt-5"]);
				expect(matched?.dynamicModelProvenance).toBe("prov-expected");
				expect(parseSpy).toHaveBeenCalled();

				// Second identical read hits the in-process parsed row cache without re-running JSON.parse,
				// and returns cloned objects so caller mutations cannot poison cached state.
				parseSpy.mockClear();
				const secondRead = readModelCacheFromDatabase(
					db,
					"openrouter",
					60_000,
					() => now + 1_000,
					undefined,
					"prov-expected",
				);
				expect(secondRead?.models.map(m => m.id)).toEqual(["openai/gpt-5"]);
				expect(parseSpy).not.toHaveBeenCalled();
				secondRead!.models[0]!.name = "mutated-by-caller";
				const thirdRead = readModelCacheFromDatabase(
					db,
					"openrouter",
					60_000,
					() => now + 1_000,
					undefined,
					"prov-expected",
				);
				expect(thirdRead?.models[0]?.name).toBe("openai/gpt-5");
			} finally {
				parseSpy.mockRestore();
				db.close();
			}
		});

		test("invalidates in-process parsed cache on writeModelCache", () => {
			const now = 1_700_000_000_000;
			writeModelCache(
				"openrouter",
				now,
				[makeTestModel("openrouter", "model-v1")],
				true,
				"fp1",
				cacheDbPath,
				["model-v1"],
				"prov-1",
			);
			const first = readModelCache("openrouter", 60_000, () => now + 10, cacheDbPath, undefined, "prov-1");
			expect(first?.models.map(m => m.id)).toEqual(["model-v1"]);

			writeModelCache(
				"openrouter",
				now + 20,
				[makeTestModel("openrouter", "model-v2")],
				true,
				"fp2",
				cacheDbPath,
				["model-v2"],
				"prov-1",
			);
			const second = readModelCache("openrouter", 60_000, () => now + 30, cacheDbPath, undefined, "prov-1");
			expect(second?.models.map(m => m.id)).toEqual(["model-v2"]);
		});
	});

	describe("SqliteAuthCredentialStore schema initialization", () => {
		test("creates all tables, indexes, and triggers in one transaction and skips redundant DDL on reopen", async () => {
			const dbPath = path.join(tempDir, "agent-auth.db");
			const firstStore = await SqliteAuthCredentialStore.open(dbPath);
			firstStore.close();

			const inspectDb = new Database(dbPath, { readonly: true });
			const snapshotObjects = (db: Database): string[] =>
				(
					db
						.query<{ type: string; name: string }, []>(
							"SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
						)
						.all() ?? []
				).map(row => `${row.type}:${row.name}`);
			const initialObjects = snapshotObjects(inspectDb);
			const initialVersion = (
				inspectDb.query<{ version: number }, []>("SELECT version FROM auth_schema_version WHERE id = 1").get() ?? {
					version: -1,
				}
			).version;
			inspectDb.close();

			expect(initialVersion).toBe(10);
			expect(initialObjects).toContain("table:auth_credentials");
			expect(initialObjects).toContain("table:auth_schema_version");
			expect(initialObjects).toContain("index:idx_auth_provider");
			expect(initialObjects).toContain("index:idx_auth_provider_identity");
			expect(initialObjects).toContain("trigger:reject_indeterminate_oauth_lease_insert");
			expect(initialObjects).toContain("trigger:retire_oauth_rejected_refresh_attempt_on_complete");
			expect(initialObjects).toContain("trigger:retire_oauth_rejected_refresh_attempt_on_complete_local");

			// Reopening an already-initialized DB must skip CREATE TABLE/INDEX/TRIGGER DDL.
			const reopenDb = new Database(dbPath);
			const runSpy = spyOn(reopenDb, "run");
			const reopenedStore = new SqliteAuthCredentialStore(reopenDb);
			try {
				const ddlCalls = runSpy.mock.calls.filter(([sql]) => /CREATE\s+(TABLE|INDEX|TRIGGER)/i.test(String(sql)));
				expect(ddlCalls).toHaveLength(0);
			} finally {
				runSpy.mockRestore();
				reopenedStore.close();
			}

			// Schema objects remain identical after idempotent reopen.
			const afterDb = new Database(dbPath, { readonly: true });
			try {
				expect(snapshotObjects(afterDb)).toEqual(initialObjects);
			} finally {
				afterDb.close();
			}
		});
	});
});
