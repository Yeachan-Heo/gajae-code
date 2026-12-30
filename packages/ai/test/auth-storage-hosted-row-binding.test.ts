import { afterEach, describe, expect, test } from "bun:test";
import { AuthStorage, type AuthStorageOptions, SqliteAuthCredentialStore } from "../src/auth-storage";
import { withEnv } from "./helpers";

const openStores: SqliteAuthCredentialStore[] = [];

afterEach(() => {
	for (const store of openStores.splice(0)) store.close();
});

async function createStorage(options?: AuthStorageOptions): Promise<AuthStorage> {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	openStores.push(store);
	const storage = new AuthStorage(store, options);
	storage.setUsageProbeMode("cache-only");
	return storage;
}

describe("AuthStorage effective hosted credential row", () => {
	test("refuses a persisted row when the parent resolved through an environment fallback", async () => {
		await withEnv({ ANTHROPIC_API_KEY: "env-parent-key", ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
			const storage = await createStorage({
				refreshOAuthCredential: async () => {
					throw new Error("transient refresh outage");
				},
			});
			await storage.set("anthropic", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "refresh-token",
					expires: Date.now() - 60_000,
				},
			]);
			expect(storage.getProspectiveCredentialRowId("anthropic", "parent-session")).toBeDefined();

			const resolved = await storage.getApiKeyWithCredentialRowId("anthropic", "parent-session");
			expect(resolved.apiKey).toBe("env-parent-key");
			expect(resolved.credentialRowId).toBeUndefined();
			expect(storage.getEffectivePersistedCredentialRowId("anthropic", "parent-session")).toBeUndefined();
			expect(() => storage.assertPersistedCredentialContext("anthropic", "parent-session")).toThrow(
				"persisted auth login",
			);
		});
	});

	test("binds the stored row that actually resolved the parent key", async () => {
		await withEnv({ ANTHROPIC_API_KEY: "env-parent-key", ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
			const storage = await createStorage();
			await storage.set("anthropic", [{ type: "api_key", key: "stored-parent-key" }]);
			const resolved = await storage.getApiKeyWithCredentialRowId("anthropic", "parent-session");
			expect(resolved.apiKey).toBe("stored-parent-key");
			expect(resolved.credentialRowId).toBeDefined();
			expect(storage.getEffectivePersistedCredentialRowId("anthropic", "parent-session")).toBe(
				resolved.credentialRowId,
			);
		});
	});

	test("drops a cached resolution after the session switches credentials", async () => {
		const storage = await createStorage();
		const oauth = (suffix: string) => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			email: `${suffix}@example.test`,
		});
		await storage.set("anthropic", [oauth("first"), oauth("second")]);
		storage.switchSessionCredential("anthropic", "parent-session", {
			kind: "email",
			value: "first@example.test",
		});
		const resolved = await storage.getApiKeyWithCredentialRowId("anthropic", "parent-session");
		expect(resolved.apiKey).toBe("access-first");
		const firstRow = storage.getEffectivePersistedCredentialRowId("anthropic", "parent-session");
		expect(firstRow).toBe(resolved.credentialRowId);

		storage.switchSessionCredential("anthropic", "parent-session", {
			kind: "email",
			value: "second@example.test",
		});
		const secondRow = storage.getEffectivePersistedCredentialRowId("anthropic", "parent-session");
		expect(secondRow).toBeDefined();
		expect(secondRow).not.toBe(firstRow);
		expect(secondRow).toBe(storage.getSessionCredentialRowId("anthropic", "parent-session"));
	});
});
