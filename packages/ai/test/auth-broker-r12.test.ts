import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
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

for (const operation of ["upsert", "replace"] as const) {
	test(`F5 ${operation} with an empty accepted receipt retains its unresolved intent`, async () => {
		vi.spyOn(client, "uploadCredential").mockResolvedValue({ entries: [] });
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
