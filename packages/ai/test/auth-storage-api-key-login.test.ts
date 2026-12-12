import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import * as commandcodeModule from "../src/utils/oauth/commandcode";
import * as deepseekModule from "../src/utils/oauth/deepseek";
import * as kagiModule from "../src/utils/oauth/kagi";
import * as ollamaCloudModule from "../src/utils/oauth/ollama-cloud";
import * as openrouterModule from "../src/utils/oauth/openrouter";

const origin = "https://api.example.test";
const baseUrl = `${origin}/v1`;

function countCredentialRows(dbPath: string, provider: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.prepare("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?").get(provider) as
			| { count?: number }
			| undefined;
		return row?.count ?? 0;
	} finally {
		db.close();
	}
}

describe("AuthStorage api-key login replacement", () => {
	let tempDir = "";
	let dbPath = "";
	let store: SqliteAuthCredentialStore | null = null;
	let authStorage: AuthStorage | null = null;
	let loginCommandCodeSpy: Mock<typeof commandcodeModule.loginCommandCode>;
	let loginDeepSeekSpy: Mock<typeof deepseekModule.loginDeepSeek>;
	let loginKagiSpy: Mock<typeof kagiModule.loginKagi>;
	let loginOllamaCloudSpy: Mock<typeof ollamaCloudModule.loginOllamaCloud>;
	let loginOpenRouterSpy: Mock<typeof openrouterModule.loginOpenRouter>;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-api-key-login-"));
		dbPath = path.join(tempDir, "agent.db");
		store = await SqliteAuthCredentialStore.open(dbPath);
		authStorage = new AuthStorage(store);
		loginCommandCodeSpy = vi.spyOn(commandcodeModule, "loginCommandCode");
		loginDeepSeekSpy = vi.spyOn(deepseekModule, "loginDeepSeek");
		loginKagiSpy = vi.spyOn(kagiModule, "loginKagi");
		loginOllamaCloudSpy = vi.spyOn(ollamaCloudModule, "loginOllamaCloud");
		loginOpenRouterSpy = vi.spyOn(openrouterModule, "loginOpenRouter");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store?.close();
		store = null;
		authStorage = null;
		dbPath = "";
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("reuses the stored api-key row when re-login returns the same key", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");

		loginKagiSpy.mockResolvedValueOnce("same-kagi-key").mockResolvedValueOnce("same-kagi-key");

		const controller = {
			onAuth: () => {},
			onPrompt: async () => "",
		};

		await authStorage.login("kagi", controller, { baseUrl });
		await authStorage.login("kagi", controller, { baseUrl });

		expect(countCredentialRows(dbPath, "kagi")).toBe(1);
		const credentials = store.listAuthCredentials("kagi");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-kagi-key");
		expect(stored.credential.origin).toBe(origin);
		expect(store.getApiKey("kagi", baseUrl)).toBe("same-kagi-key");
		expect(await authStorage.getApiKey("kagi", "session-kagi-relogin", { baseUrl })).toBe("same-kagi-key");
	});

	it("reuses the stored api-key row when ollama-cloud re-login returns the same key", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");

		loginOllamaCloudSpy.mockResolvedValueOnce("same-ollama-cloud-key").mockResolvedValueOnce("same-ollama-cloud-key");

		const controller = {
			onAuth: () => {},
			onPrompt: async () => "",
		};

		await authStorage.login("ollama-cloud", controller, { baseUrl });
		await authStorage.login("ollama-cloud", controller, { baseUrl });

		expect(countCredentialRows(dbPath, "ollama-cloud")).toBe(1);
		const credentials = store.listAuthCredentials("ollama-cloud");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-ollama-cloud-key");
		expect(stored.credential.origin).toBe(origin);
		expect(store.getApiKey("ollama-cloud", baseUrl)).toBe("same-ollama-cloud-key");
		const key = await authStorage.getApiKey("ollama-cloud", "session-ollama-cloud-relogin", { baseUrl });
		expect(key).toBe("same-ollama-cloud-key");
	});

	it("stores Command Code login credentials under the canonical provider id", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");
		loginCommandCodeSpy.mockResolvedValueOnce("cmd-test-key").mockResolvedValueOnce("cmd-test-key-2");
		const controller = { onAuth: () => {}, onPrompt: async () => "" };
		await authStorage.login("commandcode-goat", controller, { baseUrl });
		await authStorage.login("commandcode-goat", controller, { baseUrl });
		expect(countCredentialRows(dbPath, "commandcode-goat")).toBe(2);
		expect(store.listAuthCredentials("commandcode-goat")[0]?.credential.origin).toBe(origin);
		expect(store.getApiKey("commandcode-goat", baseUrl)).toBe("cmd-test-key-2");
		expect(await authStorage.getApiKey("commandcode-goat", "session-commandcode", { baseUrl })).toBe(
			"cmd-test-key-2",
		);
	});

	it("stores DeepSeek login credentials as a reusable api-key credential", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");

		loginDeepSeekSpy.mockResolvedValueOnce("same-deepseek-key").mockResolvedValueOnce("same-deepseek-key");

		const controller = {
			onAuth: () => {},
			onPrompt: async () => "",
		};

		await authStorage.login("deepseek", controller, { baseUrl });
		await authStorage.login("deepseek", controller, { baseUrl });

		expect(countCredentialRows(dbPath, "deepseek")).toBe(1);
		const credentials = store.listAuthCredentials("deepseek");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-deepseek-key");
		expect(stored.credential.origin).toBe(origin);
		expect(store.getApiKey("deepseek", baseUrl)).toBe("same-deepseek-key");
		expect(await authStorage.getApiKey("deepseek", "session-deepseek-relogin", { baseUrl })).toBe(
			"same-deepseek-key",
		);
	});

	it("stores OpenRouter login credentials as a reusable api-key credential", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");

		loginOpenRouterSpy.mockResolvedValueOnce("or-test-key");

		await authStorage.login("openrouter", { onAuth: () => {}, onPrompt: async () => "" }, { baseUrl });

		expect(countCredentialRows(dbPath, "openrouter")).toBe(1);
		const credentials = store.listAuthCredentials("openrouter");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("or-test-key");
		expect(stored.credential.origin).toBe(origin);
		expect(await authStorage.getApiKey("openrouter", "session-openrouter", { baseUrl })).toBe("or-test-key");
	});

	it("lists api-key credentials as removal targets and hard-removes them (logout)", async () => {
		if (!store || !authStorage || !dbPath) throw new Error("test setup failed");

		loginOpenRouterSpy.mockResolvedValueOnce("or-test-key");
		await authStorage.login("openrouter", { onAuth: () => {}, onPrompt: async () => "" }, { baseUrl });
		expect(countCredentialRows(dbPath, "openrouter")).toBe(1);
		expect(store.getApiKey("openrouter", baseUrl)).toBe("or-test-key");

		const targets = store.listCredentialRemovalTargets("openrouter");
		expect(targets).toHaveLength(1);
		expect(targets[0]?.provider).toBe("openrouter");

		const result = store.removeAuthCredentialsHard(
			"openrouter",
			targets.map(target => ({ id: target.id, provider: "openrouter", expectedRevision: target.expectedRevision })),
		);
		expect(result.kind).toBe("removed");
		expect(countCredentialRows(dbPath, "openrouter")).toBe(0);
		expect(store.getApiKey("openrouter", baseUrl)).toBeNull();
	});
});
