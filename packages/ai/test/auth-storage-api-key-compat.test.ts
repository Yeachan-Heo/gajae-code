import { afterEach, describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import { withEnv } from "./helpers";

const openStores: SqliteAuthCredentialStore[] = [];

async function createStorage(): Promise<AuthStorage> {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	openStores.push(store);
	const storage = new AuthStorage(store);
	storage.setUsageProbeMode("cache-only");
	return storage;
}

afterEach(() => {
	for (const store of openStores.splice(0)) store.close();
});

describe("AuthStorage stored API-key header compatibility", () => {
	test("rejects a structured-token wrapper for a generic provider", async () => {
		const storage = await createStorage();
		const provider = "custom-provider";
		const baseUrl = "https://custom.example.com/v1";
		const wrapper = JSON.stringify({ token: "safe", tenant: "한글" });
		await storage.set(provider, [{ type: "api_key", key: wrapper, origin: "https://custom.example.com" }]);

		expect(await storage.peekApiKey(provider, { baseUrl })).toBeUndefined();
		expect(await storage.getApiKey(provider, undefined, { baseUrl })).toBeUndefined();

		storage.setConfigApiKey(provider, "sk-env-fallback", { envSourced: true });
		expect(await storage.peekApiKey(provider, { baseUrl })).toBe("sk-env-fallback");
		expect(await storage.getApiKey(provider, undefined, { baseUrl })).toBe("sk-env-fallback");
	});

	test("accepts a structured-token wrapper only for providers that unwrap its token", async () => {
		const storage = await createStorage();
		const formatted = JSON.stringify(
			{ token: "kiro-access-token", profileArn: "arn:aws:codewhisperer:profile/x" },
			null,
			2,
		);
		await storage.set("kiro", [{ type: "api_key", key: formatted, origin: "https://kiro.example.com" }]);

		expect(await storage.peekApiKey("kiro", { baseUrl: "https://kiro.example.com/v1" })).toBe(formatted);
		expect(await storage.getApiKey("kiro", undefined, { baseUrl: "https://kiro.example.com/v1" })).toBe(formatted);
	});

	test("classifies an incompatible stored key behind OAuth as OAuth before resolution", async () => {
		await withEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
			const storage = await createStorage();
			const key = JSON.stringify({ token: "safe", tenant: "한글" });
			await storage.set("anthropic", [
				{ type: "api_key", key },
				{
					type: "oauth",
					access: "oauth-access",
					refresh: "oauth-refresh",
					expires: Date.now() + 60 * 60_000,
				},
			]);

			expect(storage.getEffectiveCredentialType("anthropic")).toBe("oauth");
			expect(await storage.getApiKey("anthropic")).toBe("oauth-access");
			expect(storage.hasUsableAuth("anthropic")).toBe(true);
		});
	});

	test("tracks an environment-name stored key reference by its current header compatibility", async () => {
		await withEnv(
			{
				GJC_AUTH_STORAGE_KEY_REF: "sk-env-invalid-\u200b",
				ANTHROPIC_API_KEY: undefined,
				ANTHROPIC_OAUTH_TOKEN: undefined,
			},
			async () => {
				const storage = await createStorage();
				await storage.set("anthropic", [
					{ type: "api_key", key: "GJC_AUTH_STORAGE_KEY_REF" },
					{
						type: "oauth",
						access: "oauth-access",
						refresh: "oauth-refresh",
						expires: Date.now() + 60 * 60_000,
					},
				]);

				expect(storage.getEffectiveCredentialType("anthropic")).toBe("oauth");
				expect(await storage.getApiKey("anthropic")).toBe("oauth-access");

				Bun.env.GJC_AUTH_STORAGE_KEY_REF = "sk-env-valid";
				expect(storage.getEffectiveCredentialType("anthropic")).toBe("api_key");
				expect(await storage.getApiKey("anthropic")).toBe("sk-env-valid");
			},
		);
	});
});
