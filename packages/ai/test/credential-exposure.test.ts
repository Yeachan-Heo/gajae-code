import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	AuthStorage,
	type AuthStorageOptions,
	REMOTE_REFRESH_SENTINEL,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";
import { credentialSecrets, exposesCredential } from "../src/credential-exposure";

describe("exposesCredential", () => {
	const secrets = ["sk-access-0123456789abcdef", "rt-refresh-fedcba9876543210"];
	test("flags a value holding a whole secret or an eight-character run of one", () => {
		expect(exposesCredential("sk-access-0123456789abcdef", secrets)).toBe(true);
		expect(exposesCredential("acct-0123456789ab", secrets)).toBe(true);
		expect(exposesCredential("id:fedcba98", secrets)).toBe(true);
	});
	test("passes ordinary identities and short shared fragments", () => {
		expect(exposesCredential("person@example.com", secrets)).toBe(false);
		expect(exposesCredential("acct-0123", secrets)).toBe(false);
		expect(exposesCredential("anything", [""])).toBe(false);
	});
	test("matches a short secret only whole", () => {
		expect(exposesCredential("user-abc", ["abc"])).toBe(true);
		expect(exposesCredential("user-ab", ["abc"])).toBe(false);
	});
});

describe("credentialSecrets", () => {
	test("lists an API key, or an OAuth access and refresh token", () => {
		expect(credentialSecrets({ type: "api_key", key: "sk-key" })).toEqual(["sk-key"]);
		expect(credentialSecrets({ type: "oauth", access: "at", refresh: "rt", expires: 0 })).toEqual(["at", "rt"]);
	});
	test("skips a field a malformed stored row does not hold as a string", () => {
		const malformed = { type: "oauth", refresh: "rt", expires: 0 } as unknown as Parameters<
			typeof credentialSecrets
		>[0];
		expect(credentialSecrets(malformed)).toEqual(["rt"]);
		expect(exposesCredential("person@example.com", credentialSecrets(malformed))).toBe(false);
	});
	test("keeps the raw structured key payload alongside the unwrapped token", () => {
		const token = "synthetic-structured-token-0123456789";
		const raw = JSON.stringify({ token, projectId: "synthetic-project" });
		const secrets = credentialSecrets({ type: "api_key", key: raw });
		expect(secrets).toEqual([raw, token]);
		expect(exposesCredential(`echo ${raw}`, secrets)).toBe(true);
		expect(exposesCredential(`Bearer ${token}`, secrets)).toBe(true);
		expect(exposesCredential("person@example.com", secrets)).toBe(false);
	});
	test("keeps a JSON payload without a string token as only the raw value", () => {
		const raw = JSON.stringify({ access: "synthetic-wrong-field" });
		expect(credentialSecrets({ type: "api_key", key: raw })).toEqual([raw]);
	});
	test("lists an OAuth DPoP private key value alongside the tokens", () => {
		const secrets = credentialSecrets({
			type: "oauth",
			access: "at",
			refresh: "rt",
			expires: 0,
			dpopKey: {
				kty: "EC",
				crv: "P-256",
				x: "synthetic-x",
				y: "synthetic-y",
				d: "synthetic-dpop-private-d-0123456789",
			},
		});
		expect(secrets).toEqual(["at", "rt", "synthetic-dpop-private-d-0123456789"]);
	});
	test("skips a malformed DPoP key without a string d", () => {
		type Credential = Parameters<typeof credentialSecrets>[0];
		const numericD = {
			type: "oauth",
			access: "at",
			refresh: "rt",
			expires: 0,
			dpopKey: { d: 5 },
		} as unknown as Credential;
		const nonObject = {
			type: "oauth",
			access: "at",
			refresh: "rt",
			expires: 0,
			dpopKey: "synthetic-not-an-object",
		} as unknown as Credential;
		expect(credentialSecrets(numericD)).toEqual(["at", "rt"]);
		expect(credentialSecrets(nonObject)).toEqual(["at", "rt"]);
	});
});

function syntheticStructuredKey(label: string): { raw: string; token: string } {
	const token = `synthetic-${label}-token-0123456789`;
	return { raw: JSON.stringify({ token, projectId: `synthetic-${label}-project` }), token };
}

describe("AuthStorage.collectSecretValues", () => {
	const storages: AuthStorage[] = [];

	function openStorage(options?: AuthStorageOptions): AuthStorage {
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), options);
		storages.push(storage);
		return storage;
	}

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
	});

	test("collects stored, runtime, config, registered, and forked structured keys with raw values", async () => {
		const storage = openStorage();
		const stored = syntheticStructuredKey("stored");
		const runtime = syntheticStructuredKey("runtime");
		const configUnowned = syntheticStructuredKey("config-unowned");
		const configOwned = syntheticStructuredKey("config-owned");
		const registeredEarlier = syntheticStructuredKey("registered-earlier");
		const registeredLater = syntheticStructuredKey("registered-later");
		const forked = syntheticStructuredKey("forked");
		const owner = {};
		const otherOwner = {};
		const fork = storage.forkConfigOwner({});

		await storage.set("synthetic-stored-provider", { type: "api_key", key: stored.raw });
		storage.setRuntimeApiKey("synthetic-runtime-provider", runtime.raw);
		storage.setConfigApiKey("synthetic-config-provider", configUnowned.raw);
		storage.setConfigApiKey("synthetic-config-provider", configOwned.raw, { owner });
		storage.setConfigApiKey("synthetic-registered-provider", registeredEarlier.raw, { owner });
		storage.setConfigApiKey("synthetic-registered-provider", registeredLater.raw, { owner: otherOwner });
		storage.setConfigApiKey("synthetic-forked-provider", forked.raw, { owner: fork });

		const secrets = storage.collectSecretValues();
		expect(new Set(secrets)).toEqual(
			new Set([
				stored.raw,
				stored.token,
				runtime.raw,
				runtime.token,
				configUnowned.raw,
				configUnowned.token,
				configOwned.raw,
				configOwned.token,
				registeredEarlier.raw,
				registeredEarlier.token,
				registeredLater.raw,
				registeredLater.token,
				forked.raw,
				forked.token,
			]),
		);
		expect(exposesCredential(`raw=${stored.raw}`, secrets)).toBe(true);
		expect(exposesCredential(`token=${forked.token}`, secrets)).toBe(true);
	});

	test("redacts structured override tokens after leading JSON whitespace", () => {
		const storage = openStorage();
		const runtime = syntheticStructuredKey("runtime-whitespace");
		const config = syntheticStructuredKey("config-whitespace");
		storage.setRuntimeApiKey("synthetic-runtime", ` \t${runtime.raw}`);
		storage.setConfigApiKey("synthetic-config", `\r\n${config.raw}`);
		expect(new Set(storage.collectSecretValues())).toEqual(
			new Set([` \t${runtime.raw}`, runtime.token, `\r\n${config.raw}`, config.token]),
		);
	});

	test("omits the remote refresh sentinel from stored and structured values", async () => {
		const storage = openStorage();
		const access = "synthetic-oauth-access-0123456789";
		const storedRaw = JSON.stringify({ token: REMOTE_REFRESH_SENTINEL, projectId: "synthetic-project" });
		const runtimeRaw = JSON.stringify({ token: REMOTE_REFRESH_SENTINEL });
		const configRaw = JSON.stringify({ token: REMOTE_REFRESH_SENTINEL, projectId: "synthetic-config-project" });

		await storage.set("synthetic-oauth-provider", {
			type: "oauth",
			access,
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: Date.now() + 60_000,
		});
		await storage.set("synthetic-sentinel-provider", { type: "api_key", key: storedRaw });
		storage.setRuntimeApiKey("synthetic-sentinel-runtime", runtimeRaw);
		storage.setConfigApiKey("synthetic-sentinel-config", configRaw);
		storage.setRuntimeApiKey("direct-sentinel-runtime", REMOTE_REFRESH_SENTINEL);
		storage.setConfigApiKey("direct-sentinel-config", REMOTE_REFRESH_SENTINEL);

		const secrets = storage.collectSecretValues();
		expect(secrets).toContain(access);
		expect(secrets).toContain(storedRaw);
		expect(secrets).toContain(runtimeRaw);
		expect(secrets).toContain(configRaw);
		expect(secrets).not.toContain(REMOTE_REFRESH_SENTINEL);
	});

	test("drops stored, runtime, config, registered, and forked values after removal or release", async () => {
		const storage = openStorage();
		const stored = syntheticStructuredKey("stored-removal");
		const runtime = syntheticStructuredKey("runtime-removal");
		const config = syntheticStructuredKey("config-removal");
		const registered = syntheticStructuredKey("registered-removal");
		const forked = syntheticStructuredKey("forked-removal");
		const owner = {};
		const fork = storage.forkConfigOwner({});

		await storage.set("synthetic-stored-removal", { type: "api_key", key: stored.raw });
		storage.setRuntimeApiKey("synthetic-runtime-removal", runtime.raw);
		storage.setConfigApiKey("synthetic-config-removal", config.raw);
		storage.setConfigApiKey("synthetic-registered-removal", registered.raw, { owner });
		storage.setConfigApiKey("synthetic-forked-removal", forked.raw, { owner: fork });
		expect(storage.collectSecretValues()).toHaveLength(10);

		await storage.remove("synthetic-stored-removal");
		storage.removeRuntimeApiKey("synthetic-runtime-removal");
		storage.removeConfigApiKey("synthetic-config-removal");
		storage.removeConfigApiKey("synthetic-registered-removal", owner);
		storage.releaseConfigOwner(fork);

		expect(storage.collectSecretValues()).toEqual([]);
	});

	test("clears unowned and owner-registered config values", () => {
		const storage = openStorage();
		const config = syntheticStructuredKey("clear-config");
		const registered = syntheticStructuredKey("clear-registered");
		const owner = {};

		storage.setConfigApiKey("synthetic-clear-config", config.raw);
		storage.setConfigApiKey("synthetic-clear-registered", registered.raw, { owner });
		expect(storage.collectSecretValues()).toHaveLength(4);

		storage.clearConfigApiKeys();
		expect(storage.collectSecretValues()).toEqual([]);
	});

	test("collects an environment-name stored key after resolution without resolving again", async () => {
		const envName = "GJC_SYNTHETIC_REVIEW_8782_ENV_SECRET";
		const resolved = "synthetic-env-resolved-key-0123456789";
		const previous = process.env[envName];
		process.env[envName] = resolved;
		try {
			const storage = openStorage();
			await storage.set("synthetic-env-provider", { type: "api_key", key: envName });
			expect(storage.collectSecretValues()).toContain(envName);
			expect(storage.collectSecretValues()).not.toContain(resolved);

			expect(await storage.getApiKey("synthetic-env-provider")).toBe(resolved);
			const secrets = storage.collectSecretValues();
			expect(secrets).toContain(resolved);
			expect(exposesCredential(`Bearer ${resolved}`, secrets)).toBe(true);
		} finally {
			if (previous === undefined) delete process.env[envName];
			else process.env[envName] = previous;
		}
	});

	test("collects a command-backed structured key after resolution without running the command again", async () => {
		const structured = syntheticStructuredKey("resolved-command");
		let resolutions = 0;
		const storage = openStorage({
			configValueResolver: async config => {
				resolutions += 1;
				return config === "!synthetic-review-command" ? structured.raw : undefined;
			},
		});
		await storage.set("github-copilot", { type: "api_key", key: "!synthetic-review-command" });
		expect(storage.collectSecretValues()).not.toContain(structured.raw);
		expect(resolutions).toBe(0);

		expect(await storage.getApiKey("github-copilot")).toBe(structured.raw);
		expect(resolutions).toBe(1);
		const secrets = storage.collectSecretValues();
		expect(secrets).toEqual(expect.arrayContaining([structured.raw, structured.token]));
		expect(exposesCredential(`Bearer ${structured.token}`, secrets)).toBe(true);
		expect(resolutions).toBe(1);
	});

	test("retains resolved secrets only while the same stored reference survives sibling changes", async () => {
		const provider = "github-copilot";
		const structured = syntheticStructuredKey("preserved-command");
		const reference = { type: "api_key" as const, key: "!synthetic-preserved" };
		const sibling = { type: "api_key" as const, key: "synthetic-sibling" };
		let resolutions = 0;
		const storage = openStorage({
			configValueResolver: async config => {
				resolutions++;
				return config === reference.key ? structured.raw : undefined;
			},
		});
		await storage.set(provider, reference);
		expect(await storage.getApiKey(provider)).toBe(structured.raw);
		for (const rows of [[reference, sibling], [sibling, reference], [reference]]) {
			await storage.set(provider, rows);
			expect(storage.collectSecretValues()).toEqual(expect.arrayContaining([structured.raw, structured.token]));
		}
		await storage.set(provider, sibling);
		expect(storage.collectSecretValues()).not.toContain(structured.raw);
		expect(storage.collectSecretValues()).not.toContain(structured.token);
		expect(resolutions).toBe(1);
	});

	test("bounds retained resolved stored-key values", async () => {
		let index = 0;
		const storage = openStorage({
			configValueResolver: async config =>
				config === "!synthetic-bounded-command" ? `synthetic-bounded-key-${index++}-0123456789` : undefined,
		});
		await storage.set("github-copilot", { type: "api_key", key: "!synthetic-bounded-command" });
		const resolved: string[] = [];
		for (let attempt = 0; attempt < 80; attempt += 1) {
			const value = await storage.getApiKey("github-copilot");
			if (!value) throw new Error("synthetic bounded key did not resolve");
			resolved.push(value);
		}
		const secrets = storage.collectSecretValues();
		const retained = resolved.filter(value => secrets.includes(value));
		expect(retained.length).toBeGreaterThan(0);
		expect(retained.length).toBeLessThan(resolved.length);
		const latest = resolved.at(-1);
		if (latest !== undefined) expect(secrets).toContain(latest);
	});

	test("collects retained rotated OAuth access tokens", async () => {
		const firstAccess = "synthetic-rotated-access-a-0123456789";
		const secondAccess = "synthetic-rotated-access-b-0123456789";
		const refresh = "synthetic-rotated-refresh-0123456789";
		const storage = openStorage({
			refreshOAuthCredential: async (_provider, _id, credential) => ({
				...credential,
				access: secondAccess,
				refresh,
				expires: Date.now() + 3_600_000,
			}),
		});
		await storage.set("anthropic", {
			type: "oauth",
			access: firstAccess,
			refresh,
			expires: Date.now() + 3_600_000,
			accountId: "synthetic-account",
		});
		const current = storage.getOAuthCredential("anthropic");
		if (!current) throw new Error("synthetic OAuth setup failed");
		await storage.set("anthropic", { ...current, expires: Date.now() - 1_000 });

		expect(await storage.getApiKey("anthropic")).toBe(secondAccess);
		const secrets = storage.collectSecretValues();
		expect(secrets).toContain(firstAccess);
		expect(secrets).toContain(secondAccess);
		expect(exposesCredential(`Bearer ${firstAccess}`, secrets)).toBe(true);
	});

	test("collects the DPoP private key of a stored OAuth credential", async () => {
		const storage = openStorage();
		const privateD = "synthetic-dpop-private-key-d-0123456789";
		await storage.set("google-ai-ultra", {
			type: "oauth",
			access: "synthetic-dpop-access-0123456789",
			refresh: "synthetic-dpop-refresh-0123456789",
			expires: Date.now() + 3_600_000,
			dpopKey: {
				kty: "EC",
				crv: "P-256",
				x: "synthetic-x",
				y: "synthetic-y",
				d: privateD,
			},
		});
		const secrets = storage.collectSecretValues();
		expect(secrets).toContain(privateD);
		expect(exposesCredential(`dpop private ${privateD}`, secrets)).toBe(true);
	});
});
