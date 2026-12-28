import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@gajae-code/ai";
import { hookFetch, TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";

const openStorages: AuthStorage[] = [];

function oauth(name: string, origin: string) {
	return {
		type: "oauth" as const,
		origin,
		access: `${name}-token`,
		refresh: `${name}-refresh`,
		expires: Date.now() + 60 * 60_000,
		accountId: `${name}-account`,
		email: `${name}@example.com`,
	};
}

async function createStorage(order: readonly string[]): Promise<AuthStorage> {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	for (const name of order) store.saveOAuth("pinned-discovery", oauth(name, "https://catalog.example.test"));
	const storage = new AuthStorage(store);
	await storage.reload();
	openStorages.push(storage);
	return storage;
}

afterEach(() => {
	for (const storage of openStorages.splice(0)) storage.close();
});

describe("model discovery credential scopes", () => {
	for (const mode of ["offline", "static", "profile", "staged"] as const) {
		test(`a non-commit ${mode} reload fences saved selections from queue admission through publication`, async () => {
			using tempDir = TempDir.createSync("@gjc-saved-listing-reload-");
			const modelsPath = path.join(tempDir.path(), "models.yml");
			const provider = "saved-reload";
			const writeCatalog = async (host: string, timestamp: number) => {
				await Bun.write(
					modelsPath,
					JSON.stringify({
						providers: {
							[provider]: {
								baseUrl: `https://${host}.example.test/v1`,
								api: "openai-responses",
								auth: "none",
								models: [{ id: "saved-model", name: "Saved model" }],
							},
						},
					}),
				);
				await fs.utimes(modelsPath, timestamp, timestamp);
			};
			await writeCatalog("before", 1_700_000_000);
			const registry = new ModelRegistry(await createStorage([]), modelsPath);
			try {
				const generation = registry.savedModelCommitGeneration;
				const before = await registry.waitForSavedModelListings(provider);
				expect(registry.find(provider, "saved-model")?.baseUrl).toContain("before.example.test");
				await writeCatalog("after", 1_700_000_010);
				if (mode === "staged") {
					const stage = await registry.stageModelsConfigReload({
						path: modelsPath,
						text: await Bun.file(modelsPath).text(),
						identity: "new-host",
					});
					try {
						stage.commit();
						expect(before()).toBe(false);
						expect(registry.find(provider, "saved-model")?.baseUrl).toContain("after.example.test");
						const during = registry.captureSavedModelListings(provider);
						stage.rollback();
						expect(during()).toBe(false);
						expect(registry.find(provider, "saved-model")?.baseUrl).toContain("before.example.test");
					} finally {
						stage.rollback();
					}
					return;
				}
				if (mode === "profile") {
					await registry.saveCustomModelProfile("selection", {
						display_name: "Selection",
						required_providers: [provider],
						model_mapping: { default: `${provider}/saved-model` },
					});
					expect(before()).toBe(false);
					expect(registry.find(provider, "saved-model")?.baseUrl).toContain("after.example.test");
					return;
				}
				const reload = mode === "offline" ? registry.refresh("offline") : registry.refreshStatic();
				const during = registry.captureSavedModelListings(provider);
				expect(before()).toBe(false);
				expect(during()).toBe(false);
				const settled = await registry.waitForSavedModelListings(provider);
				expect(registry.find(provider, "saved-model")?.baseUrl).toContain("after.example.test");
				await reload;
				expect(registry.savedModelCommitGeneration).toBe(generation);
				expect(before()).toBe(false);
				expect(during()).toBe(false);
				expect(settled()).toBe(true);
			} finally {
				await registry.dispose();
			}
		});
	}

	test("saved listing fences match provider casing before, during and after a scoped refresh", async () => {
		using tempDir = TempDir.createSync("@gjc-saved-listing-case-");
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  MixedCase:",
				"    baseUrl: https://catalog.example.test/v1",
				"    api: openai-responses",
				"    auth: none",
				"    discovery:",
				"      type: openai-models-list",
			].join("\n"),
		);
		const registry = new ModelRegistry(await createStorage([]), modelsPath);
		using _fetch = hookFetch(() => Response.json({ data: [{ id: "listed-model" }] }));
		try {
			const before = registry.captureSavedModelListings("mixedcase");
			const unrelated = registry.captureSavedModelListings("other");
			const refresh = registry.refreshProvider("MixedCase", "online", "scope");
			const during = registry.captureSavedModelListings("MIXEDCASE");
			const pendingFallback = registry.captureSavedModelListings();
			const settled = await registry.waitForSavedModelListings("mixedCASE");
			expect(registry.find("MixedCase", "listed-model", "scope")).toBeDefined();
			await refresh;
			expect(before()).toBe(false);
			expect(during()).toBe(false);
			expect(settled()).toBe(true);
			expect(unrelated()).toBe(true);
			expect(unrelated("mixedCase")).toBe(false);
			expect(pendingFallback("MIXEDCASE")).toBe(false);
			expect(pendingFallback("other")).toBe(true);
		} finally {
			await registry.dispose();
		}
	});

	test("a scoped pin supplies the catalog credential regardless of account order", async () => {
		for (const order of [
			["limited", "entitled"],
			["entitled", "limited"],
		] as const) {
			using tempDir = TempDir.createSync("@gjc-pinned-model-discovery-");
			const modelsPath = path.join(tempDir.path(), "models.yml");
			await fs.writeFile(
				modelsPath,
				[
					"providers:",
					"  pinned-discovery:",
					"    baseUrl: https://catalog.example.test/v1",
					"    api: openai-responses",
					"    discovery:",
					"      type: openai-models-list",
					"    models: []",
				].join("\n"),
			);
			const storage = await createStorage(order);
			storage.acquireCredentialScope("profile-session");
			storage.setSessionCredentialSelector("profile-session", "pinned-discovery", {
				kind: "email",
				value: "entitled@example.com",
			});
			let requestCount = 0;
			using _fetch = hookFetch((input, init) => {
				requestCount++;
				expect(String(input)).toBe("https://catalog.example.test/v1/models");
				const headers = new Headers(init?.headers);
				expect(headers.get("Authorization")).toBe("Bearer entitled-token");
				return new Response(JSON.stringify({ data: [{ id: "profile-required-model" }] }), {
					headers: { "Content-Type": "application/json" },
				});
			});
			const registry = new ModelRegistry(storage, modelsPath);
			try {
				await registry.refreshProvider("pinned-discovery", "online", "profile-session");
				expect(requestCount).toBe(1);
				expect(registry.find("pinned-discovery", "profile-required-model")).toBeDefined();
			} finally {
				await registry.dispose();
			}
		}
	});

	test("a revoked scoped OAuth pin fails closed without sending an alternate bearer", async () => {
		using tempDir = TempDir.createSync("@gjc-revoked-pinned-discovery-");
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await fs.writeFile(
			modelsPath,
			[
				"providers:",
				"  revoked-pinned-discovery:",
				"    baseUrl: https://revoked-catalog.example.test/v1",
				"    api: openai-responses",
				"    discovery:",
				"      type: openai-models-list",
				"    models: []",
			].join("\n"),
		);
		const store = await SqliteAuthCredentialStore.open(":memory:");
		let refreshCalls = 0;
		const storage = new AuthStorage(store, {
			refreshOAuthCredential: async () => {
				refreshCalls++;
				throw new Error("invalid_grant: refresh token revoked");
			},
		});
		const origin = "https://revoked-catalog.example.test";
		await storage.set("revoked-pinned-discovery", [
			{
				type: "oauth",
				origin,
				access: "revoked-access",
				refresh: "revoked-refresh",
				expires: Date.now() - 60_000,
				email: "revoked@example.com",
			},
			oauth("alternate", origin),
		]);
		expect(storage.listCredentialInventory("revoked-pinned-discovery").map(row => row.email)).toEqual([
			"revoked@example.com",
			"alternate@example.com",
		]);
		storage.acquireCredentialScope("revoked-discovery-session");
		storage.setSessionCredentialSelector("revoked-discovery-session", "revoked-pinned-discovery", {
			kind: "email",
			value: "revoked@example.com",
		});
		expect(
			storage.resolveEffectiveCredentialSelector("revoked-pinned-discovery", "revoked-discovery-session"),
		).toEqual({
			kind: "email",
			value: "revoked@example.com",
		});
		const requests: string[] = [];
		using _fetch = hookFetch((_input, init) => {
			const bearer = new Headers(init?.headers).get("Authorization");
			if (bearer) requests.push(bearer);
			return Response.json({ data: [{ id: "must-not-be-discovered" }] });
		});
		const registry = new ModelRegistry(storage, modelsPath);
		try {
			await registry.refreshProvider("revoked-pinned-discovery", "online-if-uncached", "revoked-discovery-session", {
				refreshOAuth: false,
			});
			expect(refreshCalls).toBe(0);
			expect(requests).toEqual([]);
			expect(storage.hasSessionCredentialUnavailable("revoked-pinned-discovery", "revoked-discovery-session")).toBe(
				false,
			);
			await registry.refreshProvider("revoked-pinned-discovery", "online", "revoked-discovery-session");
			expect(refreshCalls).toBe(2);
			expect(requests).not.toContain("Bearer alternate-token");
			expect(registry.find("revoked-pinned-discovery", "must-not-be-discovered")).toBeUndefined();
			expect(storage.hasSessionCredentialUnavailable("revoked-pinned-discovery", "revoked-discovery-session")).toBe(
				true,
			);
		} finally {
			await registry.dispose();
			storage.close();
		}
	});

	test("a failed scoped key lookup cannot reuse another scope's listing evidence", async () => {
		using tempDir = TempDir.createSync("@gjc-scoped-exclusion-evidence-");
		const modelsPath = path.join(tempDir.path(), "models.yml");
		const provider = "scoped-exclusion";
		const origin = "https://exclusion.example.test";
		await fs.writeFile(
			modelsPath,
			[
				"providers:",
				`  ${provider}:`,
				`    baseUrl: ${origin}/v1`,
				"    api: openai-responses",
				"    authHeader: true",
				"    discovery:",
				"      type: openai-models-list",
				"    models: []",
			].join("\n"),
		);
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const storage = new AuthStorage(store);
		openStorages.push(storage);
		await storage.reload();
		await storage.set(provider, [
			{ type: "api_key", key: "scope-a-key", origin },
			{ type: "api_key", key: "scope-b-key", origin: "https://other.example.test" },
		]);
		const rows = storage.listCredentialInventory(provider);
		const rowA = rows[0];
		const rowB = rows[1];
		if (!rowA || !rowB) throw new Error("Expected two stored credential rows");
		storage.acquireCredentialScope("scope-a");
		storage.acquireCredentialScope("scope-b");
		storage.setSessionCredentialSelector("scope-a", provider, { kind: "id", value: String(rowA.id) });
		// Scope B's selected row is bound to another origin, so its key lookup fails here.
		storage.setSessionCredentialSelector("scope-b", provider, { kind: "id", value: String(rowB.id) });
		let ids = ["listed-model", "saved-model"];
		using _fetch = hookFetch((input, init) => {
			expect(String(input)).toBe(`${origin}/v1/models`);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer scope-a-key");
			return Response.json({ data: ids.map(id => ({ id })) });
		});
		const registry = new ModelRegistry(storage, modelsPath);
		try {
			await registry.refreshProvider(provider, "online", "scope-a");
			const saved = registry.find(provider, "saved-model", "scope-a");
			expect(saved).toBeDefined();
			ids = ["listed-model"];
			await registry.refreshProvider(provider, "online", "scope-a");
			const listed = registry.find(provider, "listed-model", "scope-a");
			expect(listed).toBeDefined();
			const shared = registry.find(provider, "listed-model", "scope-b");
			expect(shared).toBeDefined();
			expect(shared?.headers?.Authorization).toBeUndefined();
			expect(await registry.isModelExcludedByCurrentEndpoint(saved!, "scope-a")).toBe(true);
			expect(shared?.headers?.Authorization).toBeUndefined();
			expect(await registry.hasCurrentModelEvidence(listed!, "scope-a")).toBe(true);
			expect(await registry.getApiKey(listed!, "scope-a", { applyAuthHeaders: false })).toBe("scope-a-key");
			expect(shared?.headers?.Authorization).toBeUndefined();
			expect(registry.find(provider, "listed-model", "scope-b")?.headers?.Authorization).toBeUndefined();
			// Scope B cannot resolve its own key, so scope A's listing cannot answer for it.
			expect(await registry.getApiKey(listed!, "scope-b")).toBeUndefined();
			expect(await registry.isModelExcludedByCurrentEndpoint(saved!, "scope-b")).toBe(false);
			expect(await registry.hasCurrentModelEvidence(listed!, "scope-b")).toBe(false);
			// Ordinary provider lookups still render headers for existing callers.
			expect(await registry.getApiKeyForProvider(provider, "scope-a", `${origin}/v1`)).toBe("scope-a-key");
			expect(listed?.headers?.Authorization).toBe("Bearer scope-a-key");
		} finally {
			await registry.dispose();
		}
	});
});
