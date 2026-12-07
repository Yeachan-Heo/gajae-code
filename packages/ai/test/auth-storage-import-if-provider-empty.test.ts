import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthCredentialStore,
	AuthStorage,
	CredentialImportUnsupportedError,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";

const HOUR = 3_600_000;

function codex(access: string, expires: number) {
	return { type: "oauth" as const, access, refresh: `${access}-refresh`, expires, email: "same@example.com" };
}

describe("AuthStorage.importCredentialIfProviderEmpty (local store)", () => {
	let tempDir = "";
	let dbPath = "";
	const stores: SqliteAuthCredentialStore[] = [];

	function open(): AuthStorage {
		const store = new SqliteAuthCredentialStore(new Database(dbPath));
		stores.push(store);
		return new AuthStorage(store);
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-import-if-empty-"));
		dbPath = path.join(tempDir, "agent.db");
	});

	afterEach(async () => {
		for (const store of stores.splice(0)) store.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	test("inserts into an empty provider and skips once any row exists", async () => {
		const storage = open();
		expect(
			await storage.importCredentialIfProviderEmpty("openai-codex", codex("first", Date.now() + HOUR)),
		).toMatchObject({
			inserted: true,
			reason: "inserted",
		});
		expect(
			await storage.importCredentialIfProviderEmpty("openai-codex", codex("later", Date.now() + 2 * HOUR)),
		).toMatchObject({ inserted: false, reason: "skipped-existing" });
		expect(storage.get("openai-codex")).toMatchObject({ access: "first" });
	});

	test("skips a row another writer committed after this instance last read the store", async () => {
		const clientA = open();
		const clientB = open();
		await clientA.reload();
		expect(clientA.listCredentialInventory("openai-codex")).toEqual([]);
		// B adds the same account with fresher tokens; A's in-memory view is now stale.
		await clientB.set("openai-codex", codex("b-fresh", Date.now() + 2 * HOUR));
		expect(
			await clientA.importCredentialIfProviderEmpty("openai-codex", codex("a-stale", Date.now() + HOUR)),
		).toMatchObject({ inserted: false, reason: "skipped-existing" });
		await clientB.reload();
		expect(clientB.get("openai-codex")).toMatchObject({ access: "b-fresh" });
	});

	test("counts a disabled row as existing", async () => {
		const storage = open();
		await storage.set("openai-codex", codex("old", Date.now() + HOUR));
		const [row] = storage.listCredentialInventory("openai-codex");
		if (!row) throw new Error("Expected a stored row");
		storage.disableCredentialById(row.id, "refresh failed: invalid_grant");
		expect(
			await storage.importCredentialIfProviderEmpty("openai-codex", codex("new", Date.now() + HOUR)),
		).toMatchObject({
			inserted: false,
			reason: "skipped-existing",
		});
	});

	test("refuses a remote store that cannot decide atomically, without calling the updating path", async () => {
		const store = new SqliteAuthCredentialStore(new Database(dbPath));
		stores.push(store);
		const calls: string[] = [];
		const remoteLike: AuthCredentialStore = store;
		remoteLike.upsertAuthCredentialRemoteIfAbsent = async provider => {
			calls.push(provider);
			throw new Error("must not be called");
		};
		const storage = new AuthStorage(remoteLike);
		await expect(
			storage.importCredentialIfProviderEmpty("openai-codex", codex("x", Date.now() + HOUR)),
		).rejects.toBeInstanceOf(CredentialImportUnsupportedError);
		expect(calls).toEqual([]);
	});
});
