import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import {
	AuthBrokerClient,
	AuthBrokerError,
	type AuthBrokerServerHandle,
	AuthBrokerUnservedProviderError,
	AuthStorage,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "../src";
import { HybridAuthCredentialStore } from "../src/auth-broker/hybrid-store";

let dir: string;
let backing: AuthStorage;
let server: AuthBrokerServerHandle;
let client: AuthBrokerClient;
let remote: RemoteAuthCredentialStore;
let local: SqliteAuthCredentialStore;
let hybrid: HybridAuthCredentialStore;
const credential = { type: "api_key" as const, key: "test-key" };

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-r12-"));
	backing = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "broker.db")));
	server = startAuthBroker({ storage: backing, bind: "127.0.0.1:0", bearerTokens: ["token"], disableRefresher: true });
	client = new AuthBrokerClient({ url: server.url, token: "token" });
	remote = new RemoteAuthCredentialStore({
		client,
		streamSnapshots: false,
		presentationPath: path.join(dir, "presentation.json"),
	});
	await remote.refreshSnapshot();
	local = await SqliteAuthCredentialStore.open(path.join(dir, "local.db"));
	hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
});
afterEach(async () => {
	vi.restoreAllMocks();
	hybrid.close();
	await server.close();
	backing.close();
	await fs.rm(dir, { recursive: true, force: true });
});

test("F1 skipped if-absent remains skipped when the existing row vanishes before snapshot", async () => {
	const oauth = {
		type: "oauth" as const,
		access: "access",
		refresh: "refresh",
		expires: Date.now() + 60_000,
		email: "test@example.com",
		accountId: "test",
	};
	await remote.upsertAuthCredentialRemote("anthropic", oauth);
	const upload = client.uploadCredentialIfAbsent.bind(client);
	vi.spyOn(client, "uploadCredentialIfAbsent").mockImplementation(async (provider, value) => {
		const result = await upload(provider, value);
		expect(result.inserted).toBe(false);
		for (const row of result.entries) await client.disableCredential(row.id, "concurrent logout");
		return result;
	});
	const result = await hybrid.upsertAuthCredentialRemoteIfAbsent!("anthropic", {
		...oauth,
		email: "other@example.com",
		accountId: "other",
	});
	expect(result.inserted).toBe(false);
	expect(result.entries).toEqual([]);
	expect(local.listBrokerLocalProviders("authority")).toEqual([]);
	expect(local.listFallbackIntents("authority")).toEqual([]);
});

test("R15 unsupported atomic replacement releases its intent without changing existing rows", async () => {
	await remote.upsertAuthCredentialRemote("anthropic", credential);
	vi.spyOn(client, "replaceCredentials").mockRejectedValueOnce(new AuthBrokerError("unsupported", { status: 404 }));
	await expect(hybrid.replaceAuthCredentialsRemote("anthropic", [])).rejects.toThrow("Upgrade the auth broker");
	expect(backing.listCredentialInventory("anthropic")).toHaveLength(1);
	expect(local.listFallbackIntents("authority")).toEqual([]);
	await hybrid.waitForReady!();
});

for (const existing of [false, true]) {
	test(`R15 failed snapshot after atomic replacement retains intent (existing=${existing})`, async () => {
		if (existing) await remote.upsertAuthCredentialRemote("anthropic", credential);
		vi.spyOn(client, "fetchSnapshot").mockRejectedValueOnce(new Error("snapshot unavailable"));
		await expect(hybrid.replaceAuthCredentialsRemote!("anthropic", [credential])).rejects.toThrow(
			"snapshot unavailable",
		);
		expect(backing.listCredentialInventory("anthropic")).toHaveLength(1);
		expect(local.listFallbackIntents("authority")).toHaveLength(1);
	});
}

for (const operation of ["upsert", "replace"] as const) {
	test(`F5 ${operation} with an empty accepted receipt retains its unresolved intent`, async () => {
		vi.spyOn(client, operation === "upsert" ? "uploadCredential" : "replaceCredentials").mockResolvedValue({
			entries: [],
		});
		const mutation =
			operation === "upsert"
				? hybrid.upsertAuthCredentialRemote!("anthropic", credential)
				: hybrid.replaceAuthCredentialsRemote!("anthropic", [credential]);
		await expect(mutation).rejects.toThrow("without credential IDs");
		expect(local.listFallbackIntents("authority")).toHaveLength(1);
		expect(local.listBrokerLocalProviders("authority")).toEqual([]);
	});
}

test("F3 broker presentation hooks remain available through hybrid", async () => {
	await remote.upsertAuthCredentialRemote("anthropic", credential);
	const id = remote.listAuthCredentials("anthropic")[0]!.id;
	const health = { status: "ok" as const, reason: null, checkedAt: Date.now(), retainUntil: Date.now() + 60_000 };
	const healthWrite = vi.spyOn(remote, "recordCredentialHealth");
	hybrid.recordCredentialHealth("anthropic", id, health);
	expect(healthWrite).toHaveBeenCalledTimes(1);
	expect(hybrid.peekCachedCredentialHealth("anthropic", id)).toEqual(health);
	const usageWrite = vi.spyOn(remote, "recordCredentialUsage");
	const usage = { provider: "anthropic", fetchedAt: Date.now(), limits: [] };
	hybrid.recordCredentialUsage("anthropic", id, usage);
	expect(usageWrite).toHaveBeenCalledTimes(1);
	expect(hybrid.peekCachedUsagePresentation("anthropic", id)?.usage).toEqual(usage);
	await remote.flushPresentationPersistence();
	hybrid.close();
	remote = new RemoteAuthCredentialStore({
		client,
		streamSnapshots: false,
		presentationPath: path.join(dir, "presentation.json"),
	});
	await remote.refreshSnapshot();
	local = await SqliteAuthCredentialStore.open(path.join(dir, "local.db"));
	hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
	await hybrid.waitForReady!();
	expect(new AuthStorage(hybrid).getCachedCredentialHealth(id)).toEqual(health);
	expect(hybrid.peekCachedUsagePresentation("anthropic", id)?.usage).toEqual(usage);
});

test("F3 local presentation cache persists across store restart and remains authority scoped", async () => {
	const expires = Math.floor(Date.now() / 1000) + 60;
	for (const key of ["account_health:v1:local:row:-1", "usage_cache:test"]) hybrid.setCache(key, "saved", expires);
	hybrid.close();
	remote = new RemoteAuthCredentialStore({
		client,
		streamSnapshots: false,
		presentationPath: path.join(dir, "presentation.json"),
	});
	local = await SqliteAuthCredentialStore.open(path.join(dir, "local.db"));
	hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
	for (const key of ["account_health:v1:local:row:-1", "usage_cache:test"]) expect(hybrid.getCache(key)).toBe("saved");
	const other = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "other" });
	expect(other.getCache("usage_cache:test")).toBeNull();
	hybrid.deleteCachePrefix("usage_cache:");
	expect(hybrid.getCache("usage_cache:test")).toBeNull();
});

test("R11 F2 interrupted upload retains exclusive metadata without persisting credential payloads", async () => {
	const secret = { type: "oauth" as const, access: "private-access", refresh: "private-refresh", expires: 12345 };
	vi.spyOn(client, "uploadCredential").mockRejectedValue(new Error("unknown outcome"));
	await expect(hybrid.upsertAuthCredentialRemote("anthropic", secret)).rejects.toThrow("unknown outcome");
	const db = new Database(path.join(dir, "local.db"), { readonly: true });
	try {
		const row = db.query("SELECT * FROM auth_broker_fallback_intents").get();
		expect(row).toMatchObject({
			broker_authority: "authority",
			provider: "anthropic",
			mode: "upsert",
			credentials_json: "[]",
			owner: expect.any(String),
		});
		for (const value of [secret.access, secret.refresh, btoa(secret.access), btoa(secret.refresh)]) {
			expect(JSON.stringify(row)).not.toContain(value);
		}
	} finally {
		db.close();
	}
	expect(local.listFallbackIntents("authority")).toEqual([{ provider: "anthropic", mode: "upsert" }]);
	await expect(hybrid.waitForReady!()).rejects.toThrow("unverified outcome");
	await expect(hybrid.upsertAuthCredentialRemote("anthropic", secret)).rejects.toThrow("unverified outcome");
});

test("R11 F2 legacy payload intents remain untouched and unresolved across restart", async () => {
	const payload = JSON.stringify([credential]);
	const db = new Database(path.join(dir, "local.db"));
	try {
		db.query(
			"INSERT INTO auth_broker_fallback_intents (broker_authority, provider, mode, credentials_json, created_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
		).run("authority", "anthropic", "upsert", payload, 1, "legacy-owner");
		for (let restart = 0; restart < 2; restart++) {
			await expect(hybrid.waitForReady!()).rejects.toThrow("unverified outcome");
			expect(local.listFallbackIntents("authority")).toEqual([{ provider: "anthropic", mode: "upsert" }]);
			expect(db.query("SELECT credentials_json, owner FROM auth_broker_fallback_intents").get()).toEqual({
				credentials_json: payload,
				owner: "legacy-owner",
			});
			local.close();
			local = await SqliteAuthCredentialStore.open(path.join(dir, "local.db"));
			hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
		}
	} finally {
		db.close();
	}
});

test("R11 F4 unsupported import 404 remains unresolved and blocked, not proof of non-mutation", async () => {
	const upload = vi
		.spyOn(client, "uploadCredentialIfProviderEmpty")
		.mockRejectedValue(new AuthBrokerError("unsupported endpoint", { status: 404 }));
	await expect(hybrid.insertAuthCredentialRemoteIfProviderEmpty("anthropic", credential)).rejects.toThrow(
		"cannot import without possibly updating an existing credential",
	);
	expect(local.listFallbackIntents("authority")).toHaveLength(1);
	expect(local.listFallbackIntents("authority")[0]).toMatchObject({ provider: "anthropic", mode: "upsert" });
	await expect(hybrid.waitForReady!()).rejects.toThrow("unverified outcome");
	await expect(hybrid.insertAuthCredentialRemoteIfProviderEmpty("anthropic", credential)).rejects.toThrow(
		"unverified outcome",
	);
	expect(upload).toHaveBeenCalledTimes(1);
	expect(local.listBrokerLocalProviders("authority")).toEqual([]);
});

for (const operation of ["upsert", "replace", "ifAbsent", "import"] as const) {
	test(`R12 F2 ${operation} commits fallback and pending state without even an immediate ID-only disable`, async () => {
		const throwUnserved = async (provider: string): Promise<never> => {
			const entry = backing.exportSnapshot().credentials.find(candidate => candidate.provider === provider);
			if (!entry) throw new Error("missing broker credential entry");
			throw new AuthBrokerUnservedProviderError(provider, [entry]);
		};
		let restore: () => void;
		if (operation === "upsert") {
			const original = remote.upsertAuthCredentialRemote.bind(remote);
			const spy = vi.spyOn(remote, "upsertAuthCredentialRemote").mockImplementation(async (provider, cred) => {
				await original(provider, cred);
				return throwUnserved(provider);
			});
			restore = () => spy.mockRestore();
		} else if (operation === "replace") {
			const original = remote.replaceAuthCredentialsRemote.bind(remote);
			const spy = vi.spyOn(remote, "replaceAuthCredentialsRemote").mockImplementation(async (provider, creds) => {
				await original(provider, creds);
				return throwUnserved(provider);
			});
			restore = () => spy.mockRestore();
		} else if (operation === "ifAbsent") {
			const original = remote.upsertAuthCredentialRemoteIfAbsent!.bind(remote);
			const spy = vi
				.spyOn(remote, "upsertAuthCredentialRemoteIfAbsent")
				.mockImplementation(async (provider, cred) => {
					await original(provider, cred);
					return throwUnserved(provider);
				});
			restore = () => spy.mockRestore();
		} else {
			const original = remote.insertAuthCredentialRemoteIfProviderEmpty.bind(remote);
			const spy = vi
				.spyOn(remote, "insertAuthCredentialRemoteIfProviderEmpty")
				.mockImplementation(async (provider, cred) => {
					await original(provider, cred);
					return throwUnserved(provider);
				});
			restore = () => spy.mockRestore();
		}
		const disable = vi.spyOn(client, "disableCredential");
		const warn = vi.spyOn(logger, "warn");
		try {
			if (operation === "upsert") await hybrid.upsertAuthCredentialRemote("anthropic", credential);
			else if (operation === "replace") await hybrid.replaceAuthCredentialsRemote("anthropic", [credential]);
			else if (operation === "ifAbsent") await hybrid.upsertAuthCredentialRemoteIfAbsent!("anthropic", credential);
			else await hybrid.insertAuthCredentialRemoteIfProviderEmpty("anthropic", credential);
		} finally {
			restore();
		}
		const id = backing.listCredentialInventory("anthropic")[0]!.id;
		expect(disable).not.toHaveBeenCalled();
		expect(local.listPendingRevocations("authority")).toEqual([{ provider: "anthropic", brokerCredentialId: id }]);
		expect(local.listFallbackIntents("authority")).toEqual([]);
		expect(hybrid.listAuthCredentials("anthropic")[0]?.credential).toEqual(credential);
		await hybrid.retryPendingRevocations();
		expect(disable).not.toHaveBeenCalled();
		expect(() => hybrid.deleteAuthCredentialsForProvider("anthropic", "logout")).toThrow(
			"administrator reconciliation",
		);
		expect(JSON.stringify(warn.mock.calls)).toContain("remains unresolved");
		expect(JSON.stringify(warn.mock.calls)).not.toContain(credential.key);
	});
}

test("R12 F2 replaced broker store reusing an ID cannot revoke the new credential on retries or restart", async () => {
	await backing.set("anthropic", credential);
	const originalId = backing.listCredentialInventory("anthropic")[0]!.id;
	local.markBrokerLocalProvider("authority", "anthropic");
	local.upsertAuthCredentialForProvider("authority:anthropic", credential);
	local.writePendingRevocation("authority", "anthropic", originalId);
	const url = new URL(server.url);
	await server.close();
	backing.close();
	backing = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "replacement.db")));
	const replacement = { type: "api_key" as const, key: "different-credential" };
	await backing.set("anthropic", replacement);
	expect(backing.listCredentialInventory("anthropic")[0]!.id).toBe(originalId);
	server = startAuthBroker({
		storage: backing,
		bind: `${url.hostname}:${url.port}`,
		bearerTokens: ["token"],
		disableRefresher: true,
	});
	remote.close();
	remote = new RemoteAuthCredentialStore({
		client,
		streamSnapshots: false,
		presentationPath: path.join(dir, "replacement-presentation.json"),
	});
	hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
	const disable = vi.spyOn(client, "disableCredential");
	for (let restart = 0; restart < 2; restart++) {
		await remote.refreshSnapshot();
		await hybrid.retryPendingRevocations();
		await hybrid.retryPendingRevocations();
		expect(disable).not.toHaveBeenCalled();
		expect(backing.getAll().anthropic).toEqual(replacement);
		expect(local.listPendingRevocations("authority")).toEqual([
			{ provider: "anthropic", brokerCredentialId: originalId },
		]);
		expect(() =>
			hybrid.removeAuthCredentialsHard("anthropic", hybrid.listCredentialRemovalTargets("anthropic")),
		).toThrow("pending credential revocation");
		expect(local.listBrokerLocalProviders("authority")).toEqual(["anthropic"]);
		local.close();
		local = await SqliteAuthCredentialStore.open(path.join(dir, "local.db"));
		hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
	}
});

for (const status of [200, 404, 500]) {
	test(`R12 F2 missing provenance and unknown outcome never send mutations to transport returning ${status}`, async () => {
		const mutation = vi.fn(async () => new Response("unbound outcome", { status }));
		const transport = async (input: string | URL | Request, init?: RequestInit) =>
			init?.method === "POST" ? mutation() : fetch(input, init);
		const retryClient = new AuthBrokerClient({
			url: server.url,
			token: "token",
			maxRetries: 2,
			fetchImpl: Object.assign(transport, { preconnect: fetch.preconnect }),
		});
		const retryRemote = new RemoteAuthCredentialStore({ client: retryClient, streamSnapshots: false });
		local.markBrokerLocalProvider("authority", "anthropic");
		local.upsertAuthCredentialForProvider("authority:anthropic", credential);
		local.writePendingRevocation("authority", "anthropic", 991);
		try {
			for (const authority of ["other", "authority", "authority"]) {
				const store = new HybridAuthCredentialStore({ broker: retryRemote, local, brokerAuthority: authority });
				await store.retryPendingRevocations();
				expect(local.listPendingRevocations("authority")).toEqual([
					{ provider: "anthropic", brokerCredentialId: 991 },
				]);
				expect(local.listPendingRevocations("other")).toEqual([]);
			}
			expect(mutation).not.toHaveBeenCalled();
			await hybrid.waitForReady!(); // Pending cleanup alone is not a new global startup lock.
			expect(hybrid.listAuthCredentials("anthropic")[0]?.credential).toEqual(credential);
		} finally {
			retryRemote.close();
		}
	});
}

test("a legacy key is bound in the local fallback store but never on the broker", async () => {
	const baseUrl = "https://gateway.example.test/v1";
	await backing.set("broker-owned", credential);
	await remote.refreshSnapshot();
	local.markBrokerLocalProvider("authority", "local-fallback");
	local.replaceAuthCredentialsForProvider("authority:local-fallback", [credential]);
	hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: "authority" });
	const auth = new AuthStorage(hybrid);
	await auth.reload();

	const bind = (provider: string) => {
		const recorded = auth.getProviderEvidenceGeneration(provider, credential.key);
		return auth.bindProvenLegacyApiKeys(provider, baseUrl, evidence => evidence === recorded);
	};
	expect(bind("local-fallback")).toBe(true);
	expect(bind("broker-owned")).toBe(false);
	expect(local.listAuthCredentials("authority:local-fallback")[0]?.credential.origin).toBe(new URL(baseUrl).origin);
	expect(backing.get("broker-owned")?.origin).toBeUndefined();
});
