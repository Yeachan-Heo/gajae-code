import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	AuthStorage,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "../src";
import type { AuthBrokerServerHandle } from "../src/auth-broker/server";

const PROVIDER = "review-local-provider";
const AUTHORITY = "review-broker-authority";
const credential = { type: "api_key" as const, key: "review-key" };

describe("PR 7930 public routing regressions", () => {
	let dir: string;
	let local: SqliteAuthCredentialStore;
	let remote: RemoteAuthCredentialStore;
	let server: AuthBrokerServerHandle;
	let brokerStorage: AuthStorage;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pr7930-"));
		local = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		server = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: server.url, token: "token" });
		const response = await client.fetchSnapshot();
		if (response.status !== 200) throw new Error("Missing snapshot");
		remote = new RemoteAuthCredentialStore({ client, initialSnapshot: response.snapshot, streamSnapshots: false });
	});

	afterEach(async () => {
		remote.close();
		local.close();
		await server.close();
		brokerStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function hybrid(): HybridAuthCredentialStore {
		return new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: AUTHORITY });
	}

	test("R9 F1 lost upload response preserves intent and blocks use, retries and logout", async () => {
		const upload = spyOn(remote, "upsertAuthCredentialRemote").mockImplementation(async (provider, value) => {
			await brokerStorage.set(provider, value);
			throw new Error("Lost response after acceptance");
		});
		try {
			const store = hybrid();
			await expect(store.upsertAuthCredentialRemote("openai", credential)).rejects.toThrow("Lost response");
			const restarted = hybrid();
			await expect(restarted.waitForReady?.()).rejects.toThrow("openai");
			expect(() => restarted.listAuthCredentials("openai")).toThrow("re-sync");
			await expect(restarted.upsertAuthCredentialRemote("openai", credential)).rejects.toThrow("re-sync");
			await expect(restarted.deleteAuthCredentialsRemote("openai", "logout")).rejects.toThrow("re-sync");
			expect(upload).toHaveBeenCalledTimes(1);
			expect(local.listFallbackIntents(AUTHORITY)[0]?.credentials).toEqual([credential]);
			expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
		} finally {
			upload.mockRestore();
		}
	});

	test("R9 F1 recovery uses a fresh configuration only after broker-side cleanup", async () => {
		local.writeFallbackIntent(AUTHORITY, "openai", "upsert", [credential]);
		await expect(hybrid().waitForReady?.()).rejects.toThrow("fresh configuration directory");
		// The user revokes uncertain credentials on the broker and relogs in using a fresh directory.
		await brokerStorage.set("openai", credential);
		await brokerStorage.remove("openai");
		const freshLocal = await SqliteAuthCredentialStore.open(path.join(dir, "fresh", "agent.db"));
		try {
			const fresh = new HybridAuthCredentialStore({ broker: remote, local: freshLocal, brokerAuthority: AUTHORITY });
			await fresh.upsertAuthCredentialRemote("openai", credential);
			expect(fresh.listAuthCredentials("openai")[0]?.credential).toEqual(credential);
			expect(local.listFallbackIntents(AUTHORITY)[0]?.credentials).toEqual([credential]);
			expect(freshLocal.listFallbackIntents(AUTHORITY)).toEqual([]);
		} finally {
			freshLocal.close();
		}
	});

	test("R9 F2 unrelated existing broker row cannot complete a pending login", async () => {
		await remote.upsertAuthCredentialRemote("openai", { type: "api_key", key: "unrelated" });
		local.writeFallbackIntent(AUTHORITY, "openai", "upsert", [credential]);
		await expect(hybrid().waitForReady?.()).rejects.toThrow("openai");
		expect(local.listFallbackIntents(AUTHORITY)[0]?.credentials).toEqual([credential]);
		expect(remote.listAuthCredentials("openai")[0]?.credential).toEqual({ type: "api_key", key: "unrelated" });
	});

	test("R9 F3 provider-empty import falls back and retains revocation for an unserved insertion", async () => {
		const snapshot = await remote.refreshSnapshot();
		const refresh = spyOn(remote, "refreshSnapshot").mockResolvedValue(snapshot);
		const disable = spyOn(remote, "disableCredentialsById").mockRejectedValue(new Error("offline"));
		try {
			const store = hybrid();
			const result = await store.insertAuthCredentialRemoteIfProviderEmpty("openai", credential);
			expect(result.inserted).toBe(true);
			expect(result.entries[0]?.credential).toEqual(credential);
			expect(result.entries[0]?.id).toBeLessThan(0);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual(["openai"]);
			expect(local.listPendingRevocations(AUTHORITY).map(row => row.brokerCredentialId)).toEqual(
				brokerStorage.listCredentialInventory("openai").map(row => row.id),
			);
			expect(local.listPendingRevocations(AUTHORITY)).toHaveLength(1);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(
				(await store.insertAuthCredentialRemoteIfProviderEmpty("openai", { type: "api_key", key: "other" }))
					.inserted,
			).toBe(false);
		} finally {
			refresh.mockRestore();
			disable.mockRestore();
		}
	});

	test("R9 F3 accepted import without row IDs remains ambiguous rather than losing revocation identity", async () => {
		const originalUpload = remote.client.uploadCredentialIfProviderEmpty.bind(remote.client);
		const upload = spyOn(remote.client, "uploadCredentialIfProviderEmpty").mockImplementation(async (...args) => {
			const response = await originalUpload(...args);
			return { ...response, entries: [] };
		});
		try {
			const store = hybrid();
			await expect(store.insertAuthCredentialRemoteIfProviderEmpty("openai", credential)).rejects.toThrow(
				"without credential IDs",
			);
			expect(local.listFallbackIntents(AUTHORITY)[0]?.credentials).toEqual([credential]);
			await expect(store.waitForReady?.()).rejects.toThrow("re-sync");
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
		} finally {
			upload.mockRestore();
		}
	});

	test("R9 F4 hard logout retains the final row and routing until revocation succeeds", async () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		local.writePendingRevocation(AUTHORITY, PROVIDER, 999);
		const store = hybrid();
		const targets = store.listCredentialRemovalTargets(PROVIDER);
		expect(() => store.removeAuthCredentialsHard(PROVIDER, targets)).toThrow("pending credential revocation");
		expect(store.listAuthCredentials(PROVIDER)).toHaveLength(1);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
		const disable = spyOn(remote, "disableCredentialsById").mockRejectedValue(new Error("offline"));
		try {
			await store.retryPendingRevocations();
			expect(() => store.removeAuthCredentialsHard(PROVIDER, targets)).toThrow("pending credential revocation");
			expect(store.listAuthCredentials(PROVIDER)).toHaveLength(1);
		} finally {
			disable.mockRestore();
		}
		await store.retryPendingRevocations();
		expect(local.listPendingRevocations(AUTHORITY)).toEqual([]);
		expect(store.removeAuthCredentialsHard(PROVIDER, targets).kind).toBe("removed");
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
	});

	test("R9 F3 occupied but unserved broker provider does not import or fall back", async () => {
		const snapshot = await remote.refreshSnapshot();
		await brokerStorage.set("openai", { type: "api_key", key: "existing" });
		const refresh = spyOn(remote, "refreshSnapshot").mockResolvedValue(snapshot);
		try {
			const result = await hybrid().insertAuthCredentialRemoteIfProviderEmpty("openai", credential);
			expect(result.inserted).toBe(false);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials()).toEqual([]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(brokerStorage.getAll().openai).toEqual({ type: "api_key", key: "existing" });
		} finally {
			refresh.mockRestore();
		}
	});

	test("R9 missing broker identity fails closed with actionable relogin guidance", () => {
		local.upsertAuthCredentialForProvider(PROVIDER, credential);
		expect(() => new HybridAuthCredentialStore({ broker: {} as RemoteAuthCredentialStore, local })).toThrow(
			"relogin",
		);
		expect(local.listAuthCredentials(PROVIDER)[0]?.credential).toEqual(credential);
		expect(local.listBrokerLocalProviders()).toEqual([]);
	});

	test("CR1 fresh AuthStorage reload and all public inventories use canonical providers", async () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		const store = hybrid();
		const storage = new AuthStorage(store);
		await storage.reload();
		expect(storage.getAll()[PROVIDER]).toEqual(credential);
		for (const filter of [undefined, PROVIDER]) {
			expect(store.listAuthCredentials(filter).map(row => row.provider)).toEqual([PROVIDER]);
			expect(storage.listCredentialInventory(filter).map(row => row.provider)).toEqual([PROVIDER]);
			expect(store.listCredentialRemovalTargets(filter).map(row => row.provider)).toEqual([PROVIDER]);
		}
	});

	test("CR2 opening a genuine v5 database migrates legacy markers with credentials present", async () => {
		local.upsertAuthCredentialForProvider(PROVIDER, credential);
		local.close();
		const db = new Database(path.join(dir, "agent.db"));
		db.exec(`DROP TABLE auth_broker_local_providers;
			CREATE TABLE auth_broker_local_providers (provider TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
			INSERT INTO auth_broker_local_providers VALUES ('${PROVIDER}', 123);
			UPDATE auth_schema_version SET version = 5;`);
		db.close();
		local = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		expect(local.listBrokerLocalProviders("legacy-default")).toEqual([PROVIDER]);
		expect(local.listAuthCredentials(PROVIDER)[0]?.credential).toEqual(credential);
	});

	test("CR3 partial hard removal retains routing and the second credential", () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, { type: "api_key", key: "second-key" });
		const store = hybrid();
		const targets = store.listCredentialRemovalTargets(PROVIDER);
		expect(targets).toHaveLength(2);
		expect(store.removeAuthCredentialsHard(PROVIDER, [targets[0]!]).kind).toBe("removed");
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
		expect(
			hybrid()
				.listAuthCredentials(PROVIDER)
				.map(row => row.credential),
		).toEqual([{ type: "api_key", key: "second-key" }]);
		const remaining = store.listCredentialRemovalTargets(PROVIDER);
		expect(store.removeAuthCredentialsHard(PROVIDER, remaining).kind).toBe("removed");
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
	});

	test("CR4 HTTP 500 with 404 in status text retains revocation and blocks logout; typed 404 clears it", async () => {
		let status = 500;
		const client = new AuthBrokerClient({
			url: server.url,
			token: "token",
			maxRetries: 0,
			fetchImpl: Object.assign(async () => new Response("failed", { status, statusText: "404 upstream failure" }), {
				preconnect: fetch.preconnect,
			}),
		});
		const snapshot = await new AuthBrokerClient({ url: server.url, token: "token" }).fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("Missing snapshot");
		const failingRemote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: snapshot.snapshot,
			streamSnapshots: false,
		});
		try {
			local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
			local.writePendingRevocation(AUTHORITY, PROVIDER, 123);
			const store = new HybridAuthCredentialStore({ broker: failingRemote, local, brokerAuthority: AUTHORITY });
			await store.retryPendingRevocations();
			expect(local.listPendingRevocations(AUTHORITY)).toHaveLength(1);
			await expect(store.deleteAuthCredentialsRemote(PROVIDER, "logout")).rejects.toThrow(
				"pending credential revocation",
			);
			expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`)).toHaveLength(1);
			status = 404;
			await store.retryPendingRevocations();
			expect(local.listPendingRevocations(AUTHORITY)).toEqual([]);
		} finally {
			failingRemote.close();
		}
	});

	for (const localRoute of [false, true]) {
		test(`CR5 provider-empty import is atomic on ${localRoute ? "local" : "broker"} route`, async () => {
			const provider = localRoute ? PROVIDER : "openai";
			if (localRoute) local.markBrokerLocalProvider(AUTHORITY, provider);
			const storage = new AuthStorage(hybrid());
			const competingStorage = new AuthStorage(hybrid());
			const results = await Promise.all([
				storage.importCredentialIfProviderEmpty(provider, credential),
				competingStorage.importCredentialIfProviderEmpty(provider, { type: "api_key", key: "second" }),
			]);
			expect(results.filter(result => result.inserted)).toHaveLength(1);
			expect(results.map(result => result.provider)).toEqual([provider, provider]);
			const rows = localRoute
				? local.listAuthCredentials(`${AUTHORITY}:${provider}`)
				: brokerStorage.listCredentialInventory(provider);
			expect(rows).toHaveLength(1);
		});
	}

	test("CR6 unknown legacy authority fails closed without rewriting credentials or markers", () => {
		local.markBrokerLocalProvider("legacy-default", PROVIDER);
		local.upsertAuthCredentialForProvider(PROVIDER, credential);
		expect(() => hybrid()).toThrow(`gjc auth-broker login "${PROVIDER}"`);
		expect(local.listBrokerLocalProviders("legacy-default")).toEqual([PROVIDER]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
		expect(local.listAuthCredentials(PROVIDER)[0]?.credential).toEqual(credential);
		expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`)).toEqual([]);
	});
});
