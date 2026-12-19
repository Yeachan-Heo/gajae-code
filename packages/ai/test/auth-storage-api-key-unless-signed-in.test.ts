import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";

const signIn = {
	type: "oauth" as const,
	access: "peer-access",
	refresh: "peer-refresh",
	expires: Date.now() + 3_600_000,
};

describe("AuthStorage.setApiKeyUnlessSignedIn (local store)", () => {
	let tempDir = "";
	let dbPath = "";
	const stores: SqliteAuthCredentialStore[] = [];

	function open(): AuthStorage {
		const store = new SqliteAuthCredentialStore(new Database(dbPath));
		stores.push(store);
		return new AuthStorage(store);
	}

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-api-key-unless-signed-in-"));
		dbPath = path.join(tempDir, "agent.db");
	});

	afterEach(async () => {
		for (const store of stores.splice(0)) store.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	test("replaces the provider's API-key rows when it has no sign-in", async () => {
		const auth = open();
		await auth.set("custom", [
			{ type: "api_key", key: "sk-one" },
			{ type: "api_key", key: "sk-two" },
		]);
		expect(await auth.setApiKeyUnlessSignedIn("custom", "sk-new")).toBe(true);
		expect(auth.get("custom")).toEqual({ type: "api_key", key: "sk-new" });
		const fresh = open();
		await fresh.reload();
		// Replaced rows are soft-deleted, as with set(); one active key remains.
		expect(
			fresh
				.listCredentialInventory("custom")
				.filter(row => !row.disabled)
				.map(row => row.credentialKind),
		).toEqual(["api_key"]);
	});

	test("refuses, changing nothing, when another store on the database committed a sign-in", async () => {
		const auth = open();
		await auth.set("custom", { type: "api_key", key: "sk-old" });
		// A second client signs in; this store's in-memory view still shows only the old key.
		const peer = open();
		await peer.reload();
		await peer.set("custom", [{ type: "api_key", key: "sk-old" }, signIn]);
		expect(await auth.setApiKeyUnlessSignedIn("custom", "sk-new")).toBe(false);
		const fresh = open();
		await fresh.reload();
		expect(
			fresh
				.listCredentialInventory("custom")
				.map(row => row.credentialKind)
				.sort(),
		).toEqual(["api_key", "oauth"]);
		expect(fresh.listCredentialInventory("custom").every(row => !row.disabled)).toBe(true);
		// The refusing store now sees the sign-in too.
		expect(auth.listCredentialInventory("custom").some(row => row.credentialKind === "oauth")).toBe(true);
	});

	test("refuses, writing nothing, on a store without the atomic write (the broker)", async () => {
		const inner = new SqliteAuthCredentialStore(new Database(dbPath));
		stores.push(inner);
		const brokerLike = new Proxy(inner, {
			get(target, key) {
				if (key === "replaceApiKeysIfNoSignIn") return undefined;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const auth = new AuthStorage(brokerLike);
		await auth.set("custom", { type: "api_key", key: "sk-old" });
		await expect(auth.setApiKeyUnlessSignedIn("custom", "sk-new")).rejects.toThrow();
		expect(auth.get("custom")).toEqual({ type: "api_key", key: "sk-old" });
	});
});
