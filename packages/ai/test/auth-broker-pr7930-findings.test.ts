import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AUTH_BROKER_EPOCH_HEADER,
	AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER,
	AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
	AuthBrokerClient,
	AuthBrokerError,
	AuthBrokerReceiptAuthorityError,
	AuthBrokerUnservedProviderError,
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

	for (const method of ["upsert", "replace", "ifAbsent", "import"] as const) {
		test(`R10 F1 ${method} authorization rejection releases only its intent`, async () => {
			const client = new AuthBrokerClient({ url: server.url, token: "rotated-token" });
			const rejectedRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
			const store = new HybridAuthCredentialStore({ broker: rejectedRemote, local, brokerAuthority: AUTHORITY });
			try {
				const upload =
					method === "replace"
						? store.replaceAuthCredentialsRemote("openai", [credential])
						: method === "ifAbsent"
							? store.upsertAuthCredentialRemoteIfAbsent!("openai", credential)
							: method === "import"
								? store.insertAuthCredentialRemoteIfProviderEmpty("openai", credential)
								: store.upsertAuthCredentialRemote("openai", credential);
				await expect(upload).rejects.toThrow();
				expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
				await hybrid().waitForReady?.();
				expect(brokerStorage.listCredentialInventory("openai")).toEqual([]);
			} finally {
				rejectedRemote.close();
			}
		});

		test(`R10 F2 ${method} stale local route cannot orphan a later login`, async () => {
			local.markBrokerLocalProvider(AUTHORITY, "openai");
			local.upsertAuthCredentialForProvider(`${AUTHORITY}:openai`, credential);
			const stale = hybrid();
			const peerLocal = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
			try {
				const peer = new HybridAuthCredentialStore({
					broker: remote,
					local: peerLocal,
					brokerAuthority: AUTHORITY,
				});
				peer.deleteAuthCredentialsForProvider("openai", "logout");
				expect(peerLocal.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
				if (method === "replace") await stale.replaceAuthCredentialsRemote("openai", [credential]);
				else if (method === "ifAbsent") await stale.upsertAuthCredentialRemoteIfAbsent!("openai", credential);
				else if (method === "import") await stale.insertAuthCredentialRemoteIfProviderEmpty("openai", credential);
				else await stale.upsertAuthCredentialRemote("openai", credential);
				expect(
					hybrid()
						.listAuthCredentials("openai")
						.map(row => row.credential),
				).toEqual([credential]);
				expect(peer.listAuthCredentials("openai").map(row => row.credential)).toEqual([credential]);
				expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
			} finally {
				peerLocal.close();
			}
		});
	}

	test("R10 F2 active broker route observes a peer's local transition", () => {
		const active = hybrid();
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		expect(active.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([credential]);
	});

	test("R10 F1 post-upload snapshot 401 retains ambiguous intent", async () => {
		const refresh = spyOn(remote, "refreshSnapshot").mockRejectedValue(
			new AuthBrokerError("snapshot unauthorized", { status: 401, rejectedBeforeMutation: true }),
		);
		try {
			await expect(hybrid().upsertAuthCredentialRemote("openai", credential)).rejects.toThrow(
				"snapshot unauthorized",
			);
			expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
		} finally {
			refresh.mockRestore();
		}
	});

	test("R10 F1 replacement 401 after a successful mutation retains intent", async () => {
		await remote.upsertAuthCredentialRemote("openai", credential);
		const refresh = spyOn(remote, "refreshSnapshot").mockRejectedValue(
			new AuthBrokerError("snapshot unauthorized", { status: 401, rejectedBeforeMutation: true }),
		);
		try {
			await expect(hybrid().replaceAuthCredentialsRemote("openai", [credential])).rejects.toThrow(
				"snapshot unauthorized",
			);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "replace" }]);
		} finally {
			refresh.mockRestore();
		}
	});

	test("R10 F1 retry 401 after a lost accepted response retains intent", async () => {
		let requests = 0;
		const fetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				if (init?.method !== "POST") return fetch(input, init);
				requests++;
				if (requests > 1) return new Response("unauthorized", { status: 401 });
				await fetch(input, init);
				throw new Error("lost accepted response");
			},
			{ preconnect: fetch.preconnect },
		);
		const client = new AuthBrokerClient({ url: server.url, token: "token", fetchImpl, maxRetries: 1 });
		const retryRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		try {
			const store = new HybridAuthCredentialStore({ broker: retryRemote, local, brokerAuthority: AUTHORITY });
			await expect(store.upsertAuthCredentialRemote("openai", credential)).rejects.toThrow("401");
			expect(requests).toBe(2);
			expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
		} finally {
			retryRemote.close();
		}
	});

	test("R10 F2 marker removal cannot interleave with a local write", async () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		const peer = new Database(path.join(dir, "agent.db"));
		peer.exec("PRAGMA busy_timeout = 0");
		const original = local.upsertAuthCredentialForProvider.bind(local);
		const write = spyOn(local, "upsertAuthCredentialForProvider").mockImplementation((provider, value) => {
			expect(() => peer.query("DELETE FROM auth_broker_local_providers WHERE provider = ?").run(PROVIDER)).toThrow(
				"locked",
			);
			return original(provider, value);
		});
		try {
			await hybrid().upsertAuthCredentialRemote(PROVIDER, credential);
			expect(
				hybrid()
					.listAuthCredentials(PROVIDER)
					.map(row => row.credential),
			).toEqual([credential]);
		} finally {
			write.mockRestore();
			peer.close();
		}
	});

	test("R10 F3 v7 ownerless intents survive schema upgrade and cannot be claimed", async () => {
		local.writeFallbackIntent(AUTHORITY, PROVIDER, "upsert");
		local.close();
		const db = new Database(path.join(dir, "agent.db"));
		db.query("UPDATE auth_broker_fallback_intents SET credentials_json = ?").run(JSON.stringify([credential]));
		db.exec("ALTER TABLE auth_broker_fallback_intents DROP COLUMN owner; UPDATE auth_schema_version SET version = 7");
		db.close();
		local = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		local.deleteFallbackIntent(AUTHORITY, PROVIDER, "new-owner");
		expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: PROVIDER, mode: "upsert" }]);
		expect(() => local.writeFallbackIntent(AUTHORITY, PROVIDER, "upsert")).toThrow();
		await expect(hybrid().waitForReady?.()).rejects.toThrow("re-sync");
	});

	test("R10 F3 concurrent connections cannot overwrite or clear an accepted lost-response intent", async () => {
		const peerLocal = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		const peer = new HybridAuthCredentialStore({ broker: remote, local: peerLocal, brokerAuthority: AUTHORITY });
		const accepted = Promise.withResolvers<void>();
		const loseResponse = Promise.withResolvers<void>();
		const upload = spyOn(remote, "upsertAuthCredentialRemote").mockImplementation(async (provider, value) => {
			if (value.type === "api_key" && value.key === "other") return [];
			await brokerStorage.set(provider, value);
			accepted.resolve();
			await loseResponse.promise;
			throw new Error("Lost response after acceptance");
		});
		// Model both processes having observed no intent before either acquired it.
		const staleRead = spyOn(peerLocal, "listFallbackIntents").mockReturnValue([]);
		try {
			const first = hybrid()
				.upsertAuthCredentialRemote("openai", credential)
				.catch(error => error as Error);
			await accepted.promise;
			await expect(peer.upsertAuthCredentialRemote("openai", { type: "api_key", key: "other" })).rejects.toThrow();
			loseResponse.resolve();
			expect(String(await first)).toContain("Lost response");
			staleRead.mockRestore();
			expect(upload).toHaveBeenCalledTimes(1);
			expect(peerLocal.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			await expect(peer.waitForReady?.()).rejects.toThrow("re-sync");
		} finally {
			loseResponse.resolve();
			staleRead.mockRestore();
			upload.mockRestore();
			peerLocal.close();
		}
	});

	test("R10 F3 completion is owner-scoped across connections and successive operations", async () => {
		const peer = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		try {
			const first = local.writeFallbackIntent(AUTHORITY, PROVIDER, "upsert");
			peer.deleteFallbackIntent(AUTHORITY, PROVIDER, "not-the-owner");
			expect(local.listFallbackIntents(AUTHORITY)).toHaveLength(1);
			local.deleteFallbackIntent(AUTHORITY, PROVIDER, first);
			const second = peer.writeFallbackIntent(AUTHORITY, PROVIDER, "upsert");
			local.deleteFallbackIntent(AUTHORITY, PROVIDER, first);
			expect(peer.listFallbackIntents(AUTHORITY)).toHaveLength(1);
			peer.deleteFallbackIntent(AUTHORITY, PROVIDER, second);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
		} finally {
			peer.close();
		}
	});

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
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
		} finally {
			upload.mockRestore();
		}
	});

	test("R9 F1 recovery uses a fresh configuration only after broker-side cleanup", async () => {
		local.writeFallbackIntent(AUTHORITY, "openai", "upsert");
		await expect(hybrid().waitForReady?.()).rejects.toThrow("fresh configuration directory");
		// The user revokes uncertain credentials on the broker and relogs in using a fresh directory.
		await brokerStorage.set("openai", credential);
		await brokerStorage.remove("openai");
		const freshLocal = await SqliteAuthCredentialStore.open(path.join(dir, "fresh", "agent.db"));
		try {
			const fresh = new HybridAuthCredentialStore({ broker: remote, local: freshLocal, brokerAuthority: AUTHORITY });
			await fresh.upsertAuthCredentialRemote("openai", credential);
			expect(fresh.listAuthCredentials("openai")[0]?.credential).toEqual(credential);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(freshLocal.listFallbackIntents(AUTHORITY)).toEqual([]);
		} finally {
			freshLocal.close();
		}
	});

	test("R9 F2 unrelated existing broker row cannot complete a pending login", async () => {
		await remote.upsertAuthCredentialRemote("openai", { type: "api_key", key: "unrelated" });
		local.writeFallbackIntent(AUTHORITY, "openai", "upsert");
		await expect(hybrid().waitForReady?.()).rejects.toThrow("openai");
		expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
		expect(remote.listAuthCredentials("openai")[0]?.credential).toEqual({ type: "api_key", key: "unrelated" });
	});

	test("R9 F3 provider-empty import falls back and retains revocation for an explicitly unserved insertion", async () => {
		const originalImport = remote.insertAuthCredentialRemoteIfProviderEmpty.bind(remote);
		const upload = spyOn(remote, "insertAuthCredentialRemoteIfProviderEmpty").mockImplementation(
			async (provider, credential) => {
				await originalImport(provider, credential);
				const entry = brokerStorage.exportSnapshot().credentials.find(candidate => candidate.provider === provider);
				if (!entry) throw new Error("missing broker credential entry");
				throw new AuthBrokerUnservedProviderError(provider, [entry]);
			},
		);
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
			upload.mockRestore();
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
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			await expect(store.waitForReady?.()).rejects.toThrow("re-sync");
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
		} finally {
			upload.mockRestore();
		}
	});

	test("R9 F4 hard logout retains the final row and routing when original-row cleanup is unverifiable", async () => {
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
		expect(local.listPendingRevocations(AUTHORITY)).toEqual([{ provider: PROVIDER, brokerCredentialId: 999 }]);
		expect(() => store.removeAuthCredentialsHard(PROVIDER, targets)).toThrow("administrator reconciliation");
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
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

	test("CR4 neither HTTP 500 nor unbound 404 permits ID-only revocation or clears the logout guard", async () => {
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
			expect(local.listPendingRevocations(AUTHORITY)).toEqual([{ provider: PROVIDER, brokerCredentialId: 123 }]);
			await expect(store.deleteAuthCredentialsRemote(PROVIDER, "logout")).rejects.toThrow(
				"administrator reconciliation",
			);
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

	test("R16 replacement route keeps the legacy acknowledgment for clients without the receipt header", async () => {
		const response = await fetch(`${server.url}/v1/credential/replace`, {
			method: "POST",
			headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
			body: JSON.stringify({ provider: "openai", credentials: [credential] }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
	});

	test("R16 head client accepts a base broker's legacy replacement acknowledgment", async () => {
		const legacyFetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const response = await fetch(input, init);
				if (init?.method === "POST" && String(input).endsWith("/v1/credential/replace")) {
					await response.text();
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return response;
			},
			{ preconnect: fetch.preconnect },
		);
		const legacyClient = new AuthBrokerClient({ url: server.url, token: "token", fetchImpl: legacyFetch });
		const legacyRemote = new RemoteAuthCredentialStore({ client: legacyClient, streamSnapshots: false });
		try {
			await legacyRemote.refreshSnapshot();
			const store = new HybridAuthCredentialStore({
				broker: legacyRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			const rows = await store.replaceAuthCredentialsRemote("openai", [credential]);
			expect(rows.map(row => row.credential)).toEqual([credential]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			await store.waitForReady?.();
			expect(brokerStorage.listCredentialInventory("openai")).toHaveLength(1);
		} finally {
			legacyRemote.close();
		}
	});

	test("R16 route check and broker upload intent reserve in one write transaction", async () => {
		const originalWithWriteLock = local.withWriteLock.bind(local);
		let inWriteLock = false;
		spyOn(local, "withWriteLock").mockImplementation(fn => {
			inWriteLock = true;
			try {
				return originalWithWriteLock(fn);
			} finally {
				inWriteLock = false;
			}
		});
		const originalWriteIntent = local.writeFallbackIntent.bind(local);
		let intentReservedInWriteLock = false;
		spyOn(local, "writeFallbackIntent").mockImplementation((authority, provider, mode) => {
			intentReservedInWriteLock = inWriteLock;
			return originalWriteIntent(authority, provider, mode);
		});
		await hybrid().upsertAuthCredentialRemote("openai", credential);
		expect(intentReservedInWriteLock).toBe(true);
		expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
	});

	test("R16 concurrent fallback cannot hide a served replacement upload", async () => {
		const originalWithWriteLock = local.withWriteLock.bind(local);
		let injected = false;
		spyOn(local, "withWriteLock").mockImplementation(fn => {
			const result = originalWithWriteLock(fn);
			if (
				!injected &&
				!local.listBrokerLocalProviders(AUTHORITY).includes("openai") &&
				local.listFallbackIntents(AUTHORITY).length === 0
			) {
				injected = true;
				local.markBrokerLocalProvider(AUTHORITY, "openai");
				local.upsertAuthCredentialForProvider(`${AUTHORITY}:openai`, { type: "api_key", key: "peer-fallback" });
			}
			return result;
		});
		await hybrid().replaceAuthCredentialsRemote("openai", [credential]);
		expect(
			hybrid()
				.listAuthCredentials("openai")
				.map(row => row.credential),
		).toEqual([credential]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
	});

	test("R13 higher-epoch replacement broker reusing an uploaded ID cannot confirm the receipt", async () => {
		const client = new AuthBrokerClient({ url: server.url, token: "token" });
		const testRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await testRemote.refreshSnapshot();
		const originalReplace = client.replaceCredentials.bind(client);
		let uploadedId: number | undefined;
		let replacementAttached = false;
		spyOn(client, "replaceCredentials").mockImplementation(async (provider, credentials, signal) => {
			const receipt = await originalReplace(provider, credentials, signal);
			if (!("entries" in receipt)) throw new Error("missing replacement receipt");
			uploadedId = receipt.entries[0]?.id;
			const url = new URL(server.url);
			await server.close();
			brokerStorage.close();
			brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
			await brokerStorage.set("anthropic", { type: "api_key", key: "unrelated-replacement" });
			const expiresAtSec = Math.floor(Date.now() / 1000) + 3_600;
			for (let i = 0; i < 5; i++)
				brokerStorage.allocateMonotonicSequence("auth-broker:epoch-sequence", expiresAtSec);
			server = startAuthBroker({
				storage: brokerStorage,
				bind: `${url.hostname}:${url.port}`,
				bearerTokens: ["token"],
				disableRefresher: true,
			});
			replacementAttached = true;
			return receipt;
		});
		try {
			const store = new HybridAuthCredentialStore({
				broker: testRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			await expect(store.replaceAuthCredentialsRemote("openai", [credential])).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			expect(replacementAttached).toBe(true);
			if (uploadedId === undefined) throw new Error("missing uploaded credential id");
			expect(brokerStorage.listCredentialInventory("anthropic")[0]?.id).toBe(uploadedId);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "replace" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
		} finally {
			testRemote.close();
		}
	});

	test("R13 same-epoch receipt cannot confirm a different row reusing the uploaded ID", async () => {
		const client = new AuthBrokerClient({ url: server.url, token: "token" });
		const testRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await testRemote.refreshSnapshot();
		const originalReplace = client.replaceCredentials.bind(client);
		const originalFetchSnapshot = client.fetchSnapshot.bind(client);
		spyOn(client, "replaceCredentials").mockImplementation(async (provider, credentials, signal) => {
			const receipt = await originalReplace(provider, credentials, signal);
			if (!("entries" in receipt)) throw new Error("missing replacement receipt");
			const snapshotResult = await originalFetchSnapshot();
			if (snapshotResult.status !== 200) throw new Error("missing replacement snapshot");
			const uploadedId = receipt.entries[0]?.id;
			const tampered = {
				...snapshotResult.snapshot,
				generation: snapshotResult.snapshot.generation + 1,
				serverNowMs: Math.max(Date.now(), snapshotResult.snapshot.serverNowMs + 1),
				credentials: snapshotResult.snapshot.credentials.map(entry =>
					entry.id === uploadedId
						? {
								...entry,
								provider: "anthropic",
								identityKey: "unrelated-identity",
								credential: { type: "api_key" as const, key: "unrelated-row" },
							}
						: entry,
				),
			};
			spyOn(client, "fetchSnapshot").mockResolvedValue({
				status: 200,
				snapshot: tampered,
				generation: snapshotResult.generation + 1,
			});
			return receipt;
		});
		try {
			const store = new HybridAuthCredentialStore({
				broker: testRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			await expect(store.replaceAuthCredentialsRemote("openai", [credential])).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "replace" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
		} finally {
			testRemote.close();
		}
	});

	test("R13 legacy replacement acknowledgment without readback retains unresolved intent", async () => {
		const legacyFetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				if (init?.method === "POST" && String(input).endsWith("/v1/credential/replace")) {
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return fetch(input, init);
			},
			{ preconnect: fetch.preconnect },
		);
		const client = new AuthBrokerClient({ url: server.url, token: "token", fetchImpl: legacyFetch });
		const testRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await testRemote.refreshSnapshot();
		try {
			const store = new HybridAuthCredentialStore({
				broker: testRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			await expect(store.replaceAuthCredentialsRemote("openai", [credential])).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			expect(brokerStorage.listCredentialInventory("openai")).toEqual([]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "replace" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
		} finally {
			testRemote.close();
		}
	});

	test("R22 accepted upload disabled before readback stays unresolved instead of resurrecting locally", async () => {
		const existing = { type: "api_key" as const, key: "existing-key" };
		const incoming = { type: "api_key" as const, key: "incoming-key" };
		await brokerStorage.set("openai", existing);
		const originalUpload = remote.client.uploadCredential.bind(remote.client);
		let disabledId: number | undefined;
		const upload = spyOn(remote.client, "uploadCredential").mockImplementation(async (...args) => {
			const receipt = await originalUpload(...args);
			const target = receipt.entries.find(
				entry => entry.credential.type === "api_key" && entry.credential.key === incoming.key,
			);
			if (!target) throw new Error("missing upload target in receipt");
			disabledId = target.id;
			// Simulate another client logging out the accepted row before readback.
			brokerStorage.disableCredentialById(target.id, "logout before readback");
			return receipt;
		});
		try {
			const store = hybrid();
			await expect(store.upsertAuthCredentialRemote("openai", incoming)).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			if (disabledId === undefined) throw new Error("missing disabled upload target");
			expect(brokerStorage.listCredentialInventory("openai").find(row => row.id === disabledId)?.disabled).toBe(
				true,
			);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listPendingRevocations(AUTHORITY)).toEqual([]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
			await expect(hybrid().waitForReady?.()).rejects.toThrow("re-sync");
			expect(brokerStorage.getAll().openai).toEqual(existing);
		} finally {
			upload.mockRestore();
		}
	});

	test("R17 receipt without the intended target preserves the upload intent", async () => {
		const existing = { type: "api_key" as const, key: "existing-key" };
		const incoming = { type: "api_key" as const, key: "incoming-key" };
		await brokerStorage.set("openai", existing);
		const originalUpload = remote.client.uploadCredential.bind(remote.client);
		const upload = spyOn(remote.client, "uploadCredential").mockImplementation(async (...args) => {
			const receipt = await originalUpload(...args);
			return {
				...receipt,
				entries: receipt.entries.filter(
					entry => !(entry.credential.type === "api_key" && entry.credential.key === incoming.key),
				),
			};
		});
		try {
			const store = hybrid();
			await expect(store.upsertAuthCredentialRemote("openai", incoming)).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
		} finally {
			upload.mockRestore();
		}
	});

	test("R17 upsert broker restart before readback preserves the upload intent", async () => {
		const originalUpload = remote.client.uploadCredential.bind(remote.client);
		let uploadedId: number | undefined;
		const upload = spyOn(remote.client, "uploadCredential").mockImplementation(async (...args) => {
			const receipt = await originalUpload(...args);
			uploadedId = receipt.entries[0]?.id;
			const url = new URL(server.url);
			await server.close();
			brokerStorage.close();
			brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
			await brokerStorage.set("openai", { type: "api_key", key: "unrelated-restart" });
			const expiresAtSec = Math.floor(Date.now() / 1000) + 3_600;
			for (let i = 0; i < 5; i++)
				brokerStorage.allocateMonotonicSequence("auth-broker:epoch-sequence", expiresAtSec);
			server = startAuthBroker({
				storage: brokerStorage,
				bind: `${url.hostname}:${url.port}`,
				bearerTokens: ["token"],
				disableRefresher: true,
			});
			return receipt;
		});
		try {
			const store = hybrid();
			await expect(
				store.upsertAuthCredentialRemote("openai", { type: "api_key", key: "gone" }),
			).rejects.toBeInstanceOf(AuthBrokerReceiptAuthorityError);
			if (uploadedId === undefined) throw new Error("missing uploaded credential id");
			expect(brokerStorage.listCredentialInventory("openai")[0]?.id).toBe(uploadedId);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`)).toEqual([]);
		} finally {
			upload.mockRestore();
		}
	});

	test("R17 lazy broker-only store observes fallback committed by another process", async () => {
		const dbPath = path.join(dir, "agent.db");
		const lazy = new HybridAuthCredentialStore({
			broker: remote,
			localPath: dbPath,
			brokerAuthority: AUTHORITY,
		});
		try {
			expect(lazy.listAuthCredentials("openai")).toEqual([]);
			expect(lazy.listCredentialInventory()).toEqual([]);
			local.markBrokerLocalProvider(AUTHORITY, "openai");
			local.upsertAuthCredentialForProvider(`${AUTHORITY}:openai`, credential);
			const rows = lazy.listAuthCredentials("openai");
			expect(rows.map(row => row.credential)).toEqual([credential]);
			expect(rows[0]?.id).toBeLessThan(0);
			expect(lazy.listCredentialInventory("openai").map(row => row.provider)).toEqual(["openai"]);
			const storage = new AuthStorage(lazy);
			await storage.reload();
			expect(storage.getAll().openai).toEqual(credential);
			const updated = { type: "api_key" as const, key: "updated-local-key" };
			await lazy.upsertAuthCredentialRemote("openai", updated);
			expect(brokerStorage.listCredentialInventory("openai")).toEqual([]);
			expect(local.listAuthCredentials(`${AUTHORITY}:openai`).map(row => row.credential)).toEqual([
				credential,
				updated,
			]);
		} finally {
			lazy.close();
		}
	});

	test("R18 provider-empty import does not retry after a lost accepted response", async () => {
		const incoming = { type: "api_key" as const, key: "import-lost-response" };
		let requests = 0;
		let acceptedId: number | undefined;
		const fetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				if (init?.method === "POST" && String(input).endsWith("/v1/credential/if-provider-empty")) {
					requests++;
					const response = await fetch(input, init);
					await response.text();
					acceptedId = brokerStorage.listCredentialInventory("openai")[0]?.id;
					if (acceptedId !== undefined) brokerStorage.disableCredentialById(acceptedId, "disabled before retry");
					throw new Error("lost accepted response");
				}
				return fetch(input, init);
			},
			{ preconnect: fetch.preconnect },
		);
		const client = new AuthBrokerClient({ url: server.url, token: "token", fetchImpl, maxRetries: 1 });
		const retryRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		try {
			await retryRemote.refreshSnapshot();
			const store = new HybridAuthCredentialStore({ broker: retryRemote, local, brokerAuthority: AUTHORITY });
			await expect(store.insertAuthCredentialRemoteIfProviderEmpty("openai", incoming)).rejects.toThrow(
				"Auth broker request failed after 1 attempt",
			);
			expect(requests).toBe(1);
			if (acceptedId === undefined) throw new Error("missing accepted credential id");
			expect(brokerStorage.listCredentialInventory("openai")[0]?.disabled).toBe(true);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider: "openai", mode: "upsert" }]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			await expect(store.waitForReady?.()).rejects.toThrow("re-sync");
		} finally {
			retryRemote.close();
		}
	});

	test("R18 empty local replacement honors pending revocations and clears routing", async () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		local.writePendingRevocation(AUTHORITY, PROVIDER, 777);
		const storage = new AuthStorage(hybrid());
		await expect(storage.set(PROVIDER, [])).rejects.toThrow("pending credential revocation");
		expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`).map(row => row.credential)).toEqual([credential]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
		local.deletePendingRevocation(AUTHORITY, PROVIDER, 777);
		await storage.set(PROVIDER, []);
		expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`)).toEqual([]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
	});

	test("R18 synchronous empty local replacement clears routing when no active rows remain", () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		const store = hybrid();
		expect(store.replaceAuthCredentialsForProvider(PROVIDER, [])).toEqual([]);
		expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`)).toEqual([]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
	});

	test("R18 fallback translates a broker pin only when the receipt proves the same account", async () => {
		const oauth = {
			type: "oauth" as const,
			access: "fallback-access",
			refresh: "fallback-refresh",
			expires: Date.now() + 3_600_000,
			email: "fallback@example.com",
			accountId: "fallback-account",
		};
		const originalReplace = remote.replaceAuthCredentialsRemote.bind(remote);
		const replace = spyOn(remote, "replaceAuthCredentialsRemote").mockImplementation(
			async (provider, credentials) => {
				await originalReplace(provider, credentials);
				const brokerId = brokerStorage.listCredentialInventory(provider)[0]?.id;
				if (brokerId === undefined) throw new Error("missing broker row id");
				throw new AuthBrokerUnservedProviderError(provider, [
					{
						id: brokerId,
						provider,
						identityKey: null,
						credential: { ...oauth, refresh: "__remote__" as const },
					},
				]);
			},
		);
		try {
			const store = hybrid();
			await store.replaceAuthCredentialsRemote("openai", [oauth]);
			const brokerId = brokerStorage.listCredentialInventory("openai")[0]?.id;
			if (brokerId === undefined) throw new Error("missing broker row id");
			expect(store.resolveFallbackCredentialPin("openai", brokerId)).toEqual({
				kind: "email",
				value: "fallback@example.com",
			});
		} finally {
			replace.mockRestore();
		}

		const mismatch = spyOn(remote, "upsertAuthCredentialRemote").mockImplementation(async provider => {
			throw new AuthBrokerUnservedProviderError(provider, [
				{
					id: 999,
					provider,
					identityKey: null,
					credential: {
						type: "oauth",
						access: "other-access",
						refresh: "__remote__" as const,
						expires: Date.now() + 3_600_000,
						email: "other@example.com",
						accountId: "other-account",
					},
				},
			]);
		});
		try {
			const store = hybrid();
			await store.upsertAuthCredentialRemote("anthropic", {
				type: "oauth",
				access: "mismatch-access",
				refresh: "mismatch-refresh",
				expires: Date.now() + 3_600_000,
				email: "fallback@example.com",
				accountId: "fallback-account",
			});
			expect(store.resolveFallbackCredentialPin("anthropic", 999)).toBeUndefined();
		} finally {
			mismatch.mockRestore();
		}
	});

	test("R19 broker snapshot and metadata exclude fallback rows in a shared agent.db", async () => {
		const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr7930-shared-"));
		const sharedPath = path.join(sharedDir, "agent.db");
		const sharedBrokerStorage = new AuthStorage(await SqliteAuthCredentialStore.open(sharedPath));
		const sharedServer = startAuthBroker({
			storage: sharedBrokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: sharedServer.url, token: "token" });
		const sharedLocal = await SqliteAuthCredentialStore.open(sharedPath);
		let sharedRemote: RemoteAuthCredentialStore | undefined;
		try {
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("Missing shared snapshot");
			sharedRemote = new RemoteAuthCredentialStore({
				client,
				initialSnapshot: initial.snapshot,
				streamSnapshots: false,
			});
			sharedLocal.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			sharedLocal.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
			await sharedBrokerStorage.reload();
			expect(sharedBrokerStorage.listCredentialInventory()).toEqual([]);
			// A base-version broker exports auth_credentials directly without marker filtering.
			expect(sharedBrokerStorage.exportSnapshot().credentials).toEqual([]);
			const raw = new Database(sharedPath, { readonly: true });
			try {
				const authRows = raw
					.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?")
					.get(`${AUTHORITY}:${PROVIDER}`);
				expect(authRows?.count).toBe(0);
				const localRows = raw
					.query<{ count: number }, [string]>(
						"SELECT COUNT(*) AS count FROM auth_broker_local_credentials WHERE provider = ?",
					)
					.get(`${AUTHORITY}:${PROVIDER}`);
				expect(localRows?.count).toBe(1);
			} finally {
				raw.close();
			}
			const pulled = await client.fetchSnapshot();
			if (pulled.status !== 200) throw new Error("Missing refreshed snapshot");
			expect(pulled.snapshot.credentials).toEqual([]);
			const metadata = await client.fetchCredentialMetadata();
			expect(metadata.credentials).toEqual([]);
			const hybridStore = new HybridAuthCredentialStore({
				broker: sharedRemote,
				local: sharedLocal,
				brokerAuthority: AUTHORITY,
			});
			expect(hybridStore.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([credential]);
			const write = await fetch(`${sharedServer.url}/v1/credential`, {
				method: "POST",
				headers: { authorization: "Bearer token", "content-type": "application/json" },
				body: JSON.stringify({ provider: `${AUTHORITY}:${PROVIDER}`, credential }),
			});
			expect(write.status).toBe(400);
		} finally {
			sharedRemote?.close();
			sharedLocal.close();
			await sharedServer.close();
			sharedBrokerStorage.close();
			await fs.rm(sharedDir, { recursive: true, force: true });
		}
	});

	test("R19 fallback preserves workspace selector across a second workspace with the same email", async () => {
		const sharedEmailOauth = {
			type: "oauth" as const,
			access: "workspace-a-access",
			refresh: "workspace-a-refresh",
			expires: Date.now() + 3_600_000,
			email: "shared@example.com",
			accountId: "shared-account",
			organizationId: "org-a",
		};
		const unserved = spyOn(remote, "replaceAuthCredentialsRemote").mockRejectedValue(
			new AuthBrokerUnservedProviderError("openai", [
				{
					id: 42,
					provider: "openai",
					identityKey: null,
					credential: { ...sharedEmailOauth, refresh: "__remote__" as const },
				},
			]),
		);
		try {
			const store = hybrid();
			await store.replaceAuthCredentialsRemote("openai", [sharedEmailOauth]);
			expect(store.resolveFallbackCredentialPin("openai", 42)).toEqual({
				kind: "org",
				value: "org-a",
			});
			local.upsertAuthCredentialForProvider(`${AUTHORITY}:openai`, {
				...sharedEmailOauth,
				access: "workspace-b-access",
				refresh: "workspace-b-refresh",
				organizationId: "org-b",
			});
			expect(store.resolveFallbackCredentialPin("openai", 42)).toEqual({
				kind: "org",
				value: "org-a",
			});
			const storage = new AuthStorage(store);
			await storage.reload();
			const inventory = storage.listCredentialInventory("openai");
			const orgA = inventory.find(row => row.organizationId === "org-a");
			const orgB = inventory.find(row => row.organizationId === "org-b");
			if (!orgA || !orgB) throw new Error("missing workspace inventory rows");
			expect(orgA.id).not.toBe(orgB.id);
			expect(storage.resolveOAuthPinTarget("openai", { kind: "org", value: "org-a" }).credentialId).toBe(orgA.id);
			expect(() => storage.resolveOAuthPinTarget("openai", { kind: "email", value: "shared@example.com" })).toThrow(
				/multiple/,
			);
			storage.close();
		} finally {
			unserved.mockRestore();
		}
	});

	test("R19 fallback mapping resolution requires the same durable broker incarnation", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		expect(brokerStorage.getOrCreateBrokerIncarnation()).toBe(incarnation);
		await remote.refreshSnapshot();
		expect(remote.snapshot.incarnation).toBe(incarnation);
		local.writeFallbackPinReconciliation(
			AUTHORITY,
			PROVIDER,
			42,
			{ kind: "email", value: "fallback@example.com" },
			incarnation,
		);
		expect(local.resolveFallbackPinReconciliation(AUTHORITY, PROVIDER, 42, incarnation)).toEqual({
			kind: "email",
			value: "fallback@example.com",
		});
		expect(
			local.resolveFallbackPinReconciliation(AUTHORITY, PROVIDER, 42, "replacement-incarnation"),
		).toBeUndefined();
	});

	test("R20 snapshot incarnation is version-negotiated independently of the epoch header", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const legacy = await fetch(`${server.url}/v1/snapshot`, {
			headers: { authorization: "Bearer token", [AUTH_BROKER_EPOCH_HEADER]: "1" },
		});
		expect(legacy.status).toBe(200);
		const legacyBody = (await legacy.json()) as Record<string, unknown>;
		expect(typeof legacyBody.epoch).toBe("string");
		expect("incarnation" in legacyBody).toBe(false);

		const negotiated = await fetch(`${server.url}/v1/snapshot`, {
			headers: {
				authorization: "Bearer token",
				[AUTH_BROKER_EPOCH_HEADER]: "1",
				[AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER]: AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
			},
		});
		expect(negotiated.status).toBe(200);
		const negotiatedBody = (await negotiated.json()) as Record<string, unknown>;
		expect(negotiatedBody.incarnation).toBe(incarnation);
	});

	test("R20 stream snapshots keep the legacy shape for base clients without the incarnation header", async () => {
		const controller = new AbortController();
		try {
			const response = await fetch(`${server.url}/v1/snapshot/stream`, {
				headers: { authorization: "Bearer token", [AUTH_BROKER_EPOCH_HEADER]: "1" },
				signal: controller.signal,
			});
			expect(response.status).toBe(200);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("missing stream body");
			const { value } = await reader.read();
			controller.abort();
			const text = new TextDecoder().decode(value);
			const dataLine = text.split("\n").find(line => line.startsWith("data: "));
			if (!dataLine) throw new Error("missing snapshot event");
			const event = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
			expect(typeof event.epoch).toBe("string");
			expect("incarnation" in event).toBe(false);
		} finally {
			controller.abort();
		}
	});

	test("R20 delayed snapshot cannot reconcile a legacy pin through an unbound incarnation", async () => {
		const client = new AuthBrokerClient({ url: server.url, token: "token" });
		const offlineRemote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		const offlineStore = new HybridAuthCredentialStore({
			broker: offlineRemote,
			local,
			brokerAuthority: AUTHORITY,
		});
		try {
			local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, {
				type: "oauth",
				access: "fallback-access",
				refresh: "fallback-refresh",
				expires: Date.now() + 3_600_000,
				email: "fallback@example.com",
			});
			const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
			await offlineRemote.refreshSnapshot();
			expect(offlineRemote.brokerIncarnation).toBe(incarnation);
			local.writeFallbackPinReconciliation(
				AUTHORITY,
				PROVIDER,
				42,
				{ kind: "email", value: "fallback@example.com" },
				incarnation,
			);
			expect(offlineStore.resolveFallbackCredentialPin(PROVIDER, 42)).toBeUndefined();
		} finally {
			offlineRemote.close();
		}
	});

	test("R21 colon-bearing custom provider credentials survive restart and replacement in ordinary storage", async () => {
		const customDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr7930-colon-provider-"));
		const dbPath = path.join(customDir, "agent.db");
		const customProvider = "custom-vendor:provider";
		try {
			let storage = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
			try {
				await storage.reload();
				await storage.set(customProvider, { type: "api_key", key: "custom-old" });
			} finally {
				storage.close();
			}

			storage = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
			try {
				await storage.reload();
				expect(storage.listCredentialInventory()).toContainEqual(
					expect.objectContaining({ provider: customProvider, credentialKind: "api_key", disabled: false }),
				);
				expect(await storage.getApiKey(customProvider)).toBe("custom-old");
				await storage.set(customProvider, { type: "api_key", key: "custom-new" });
			} finally {
				storage.close();
			}

			const raw = new Database(dbPath, { readonly: true });
			try {
				expect(
					raw.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM auth_broker_local_credentials").get()
						?.count,
				).toBe(0);
				const active = raw
					.query<{ data: string }, [string]>(
						"SELECT data FROM auth_credentials WHERE provider = ? AND disabled_cause IS NULL",
					)
					.all(customProvider);
				expect(active).toHaveLength(1);
				expect(active[0]?.data).toContain("custom-new");
			} finally {
				raw.close();
			}

			storage = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
			try {
				await storage.reload();
				expect(
					storage.listCredentialInventory().filter(row => row.provider === customProvider && !row.disabled),
				).toHaveLength(1);
				expect(await storage.getApiKey(customProvider)).toBe("custom-new");
			} finally {
				storage.close();
			}
		} finally {
			await fs.rm(customDir, { recursive: true, force: true });
		}
	});

	test("R20 schema v10 migration moves pre-existing fallback rows out of auth_credentials", async () => {
		const migrationDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr7930-migration-"));
		const dbPath = path.join(migrationDir, "agent.db");
		try {
			const opened = await SqliteAuthCredentialStore.open(dbPath);
			opened.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			opened.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
			opened.close();
			const raw = new Database(dbPath);
			try {
				raw.run("UPDATE auth_schema_version SET version = 9");
				raw.run(
					"INSERT INTO auth_credentials (id, provider, credential_type, data, identity_key, revision, created_at, updated_at) SELECT id, provider, credential_type, data, identity_key, revision, created_at, updated_at FROM auth_broker_local_credentials",
				);
				raw.run("DELETE FROM auth_broker_local_credentials");
			} finally {
				raw.close();
			}
			const migrated = await SqliteAuthCredentialStore.open(dbPath);
			try {
				expect(migrated.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`)).toHaveLength(1);
			} finally {
				migrated.close();
			}
			const verify = new Database(dbPath, { readonly: true });
			try {
				const authRows = verify
					.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?")
					.get(`${AUTHORITY}:${PROVIDER}`);
				expect(authRows?.count).toBe(0);
				const localRows = verify
					.query<{ count: number }, [string]>(
						"SELECT COUNT(*) AS count FROM auth_broker_local_credentials WHERE provider = ?",
					)
					.get(`${AUTHORITY}:${PROVIDER}`);
				expect(localRows?.count).toBe(1);
			} finally {
				verify.close();
			}
		} finally {
			await fs.rm(migrationDir, { recursive: true, force: true });
		}
	});

	test("CR6 local provider logout commits the credential disable and marker removal atomically", async () => {
		local.markBrokerLocalProvider(AUTHORITY, PROVIDER);
		local.upsertAuthCredentialForProvider(`${AUTHORITY}:${PROVIDER}`, credential);
		const store = hybrid();
		const unmark = spyOn(local, "unmarkBrokerLocalProviderIfEmpty").mockImplementation(() => {
			throw new Error("crash before marker cleanup");
		});
		try {
			await expect(store.deleteAuthCredentialsRemote(PROVIDER, "logout")).rejects.toThrow(
				"crash before marker cleanup",
			);
		} finally {
			unmark.mockRestore();
		}
		// The disable rolled back with the failed marker cleanup: no empty routing marker survives.
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
		expect(local.listAuthCredentials(`${AUTHORITY}:${PROVIDER}`).map(row => row.credential)).toEqual([credential]);
		await store.deleteAuthCredentialsRemote(PROVIDER, "logout");
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
		expect(hybrid().listAuthCredentials(PROVIDER)).toEqual([]);
	});

	test("CR7 sequence-only custom stores stay valid broker databases", async () => {
		const dbPath = path.join(dir, "sequence-only.db");
		const openSequenceOnly = (persistentCache: boolean) => {
			const store = new SqliteAuthCredentialStore(new Database(dbPath));
			Object.defineProperty(store, "getOrCreateBrokerIncarnation", { value: undefined });
			if (!persistentCache) Object.defineProperty(store, "getCache", { value: () => null });
			return store;
		};
		const firstStorage = new AuthStorage(openSequenceOnly(true));
		const incarnation = firstStorage.getOrCreateBrokerIncarnation();
		firstStorage.close();
		const restartedStorage = new AuthStorage(openSequenceOnly(true));
		expect(restartedStorage.getOrCreateBrokerIncarnation()).toBe(incarnation);
		const handle = startAuthBroker({
			storage: restartedStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		try {
			expect(handle.port).toBeGreaterThan(0);
		} finally {
			await handle.close();
			restartedStorage.close();
		}
		const nonPersistent = new AuthStorage(openSequenceOnly(false));
		try {
			expect(() => nonPersistent.getOrCreateBrokerIncarnation()).toThrow("persist a durable broker incarnation");
		} finally {
			nonPersistent.close();
		}
	});

	test("R23 proven-unserved broker response stores the login locally without an unresolved intent", async () => {
		const pausedStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		const pausedStorage = new AuthStorage(pausedStore);
		const pausedServer = startAuthBroker({
			storage: pausedStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const pausedClient = new AuthBrokerClient({ url: pausedServer.url, token: "token" });
		const pausedRemote = new RemoteAuthCredentialStore({ client: pausedClient, streamSnapshots: false });
		try {
			await pausedRemote.refreshSnapshot();
			pausedStore.markBrokerLocalProvider("tenant", "paused-provider");
			const provider = "tenant:paused-provider";
			const store = new HybridAuthCredentialStore({
				broker: pausedRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			const rows = await store.upsertAuthCredentialRemote(provider, credential);
			expect(rows.map(row => row.credential)).toEqual([credential]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([provider]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([credential]);
		} finally {
			pausedRemote.close();
			await pausedServer.close();
			pausedStorage.close();
		}
	});

	test("R23 deterministic local-inference denial releases its upload intent", async () => {
		const loopbackKey = { type: "api_key" as const, key: "local-inference", origin: "http://127.0.0.1:8000" };
		await expect(hybrid().upsertAuthCredentialRemote("vllm", loopbackKey)).rejects.toThrow(
			"Loopback vllm API keys stay in client-local storage",
		);
		expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
		expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
		await hybrid().waitForReady?.();
	});

	test("R24 authoritative unserved readback commits an accepted upload to local fallback", async () => {
		const pausedStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		const pausedStorage = new AuthStorage(pausedStore);
		const pausedServer = startAuthBroker({
			storage: pausedStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const pausedClient = new AuthBrokerClient({ url: pausedServer.url, token: "token" });
		const pausedRemote = new RemoteAuthCredentialStore({ client: pausedClient, streamSnapshots: false });
		const provider = "tenant:paused-provider";
		let acceptedId: number | undefined;
		let upload: ReturnType<typeof spyOn> | undefined;
		try {
			await pausedRemote.refreshSnapshot();
			const originalUpload = pausedClient.uploadCredential.bind(pausedClient);
			upload = spyOn(pausedClient, "uploadCredential").mockImplementation(async (...args) => {
				const receipt = await originalUpload(...args);
				acceptedId = receipt.entries.find(
					entry => entry.credential.type === "api_key" && entry.credential.key === credential.key,
				)?.id;
				// The broker accepted the row, then an operator paused the provider before readback.
				pausedStore.markBrokerLocalProvider("tenant", "paused-provider");
				return receipt;
			});
			const store = new HybridAuthCredentialStore({
				broker: pausedRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			const rows = await store.upsertAuthCredentialRemote(provider, credential);
			expect(rows.map(row => row.credential)).toEqual([credential]);
			if (acceptedId === undefined) throw new Error("missing accepted credential id");
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([provider]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(local.listPendingRevocations(AUTHORITY)).toEqual([{ provider, brokerCredentialId: acceptedId }]);
			expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([credential]);
		} finally {
			upload?.mockRestore();
			pausedRemote.close();
			await pausedServer.close();
			pausedStorage.close();
		}
	});

	test("R24 unserved readback with a mismatched epoch stays unresolved", async () => {
		const pausedStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		const pausedStorage = new AuthStorage(pausedStore);
		const pausedServer = startAuthBroker({
			storage: pausedStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const pausedClient = new AuthBrokerClient({ url: pausedServer.url, token: "token" });
		const pausedRemote = new RemoteAuthCredentialStore({ client: pausedClient, streamSnapshots: false });
		const provider = "tenant:paused-provider";
		let upload: ReturnType<typeof spyOn> | undefined;
		let readback: ReturnType<typeof spyOn> | undefined;
		try {
			await pausedRemote.refreshSnapshot();
			const originalUpload = pausedClient.uploadCredential.bind(pausedClient);
			upload = spyOn(pausedClient, "uploadCredential").mockImplementation(async (...args) => {
				const receipt = await originalUpload(...args);
				pausedStore.markBrokerLocalProvider("tenant", "paused-provider");
				return receipt;
			});
			const originalReadback = pausedClient.readbackCredentialStatus.bind(pausedClient);
			readback = spyOn(pausedClient, "readbackCredentialStatus").mockImplementation(async (...args) => ({
				...(await originalReadback(...args)),
				epoch: "mismatched-epoch",
			}));
			const store = new HybridAuthCredentialStore({
				broker: pausedRemote,
				local,
				brokerAuthority: AUTHORITY,
			});
			await expect(store.upsertAuthCredentialRemote(provider, credential)).rejects.toBeInstanceOf(
				AuthBrokerReceiptAuthorityError,
			);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([{ provider, mode: "upsert" }]);
			expect(local.listAuthCredentials(`${AUTHORITY}:${provider}`)).toEqual([]);
		} finally {
			readback?.mockRestore();
			upload?.mockRestore();
			pausedRemote.close();
			await pausedServer.close();
			pausedStorage.close();
		}
	});

	for (const method of ["upsert", "replace", "ifAbsent", "import"] as const) {
		test(`R24 deterministic local-inference rejection releases its intent and allows retry (${method})`, async () => {
			const loopbackKey = { type: "api_key" as const, key: "local-inference", origin: "http://127.0.0.1:8000" };
			const safeKey = { type: "api_key" as const, key: "safe-inference", origin: "https://inference.example.com" };
			const attempt = (credential: typeof loopbackKey | typeof safeKey) => {
				const store = hybrid();
				if (method === "replace") return store.replaceAuthCredentialsRemote("vllm", [credential]);
				if (method === "ifAbsent") return store.upsertAuthCredentialRemoteIfAbsent!("vllm", credential);
				if (method === "import") return store.insertAuthCredentialRemoteIfProviderEmpty("vllm", credential);
				return store.upsertAuthCredentialRemote("vllm", credential);
			};
			await expect(attempt(loopbackKey)).rejects.toThrow("Loopback vllm API keys stay in client-local storage");
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(local.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(local.listPendingRevocations(AUTHORITY)).toEqual([]);
			await hybrid().waitForReady?.();
			await attempt(safeKey);
			expect(local.listFallbackIntents(AUTHORITY)).toEqual([]);
			expect(brokerStorage.listCredentialInventory("vllm")).toHaveLength(1);
		});
	}
});
