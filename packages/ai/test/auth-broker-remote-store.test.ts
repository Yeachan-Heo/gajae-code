import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	AuthBrokerError,
	type AuthBrokerServerHandle,
	AuthStorage,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "../src";
import {
	AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER,
	AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION,
} from "../src/auth-broker/types";
import type { UsageReport } from "../src/usage";
import { claudeUsageProvider } from "../src/usage/claude";
import * as oauthUtils from "../src/utils/oauth";

const ANTHROPIC_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const savedEnv: Partial<Record<(typeof ANTHROPIC_ENV)[number], string | undefined>> = {};

function mintOAuthCredential(suffix: string, expires: number) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	if (!predicate()) throw new Error("waitUntil timeout");
}

describe("AuthBrokerClient rejected-token capability (offline)", () => {
	function fixture(capability?: string, failure?: "disconnect" | "strict") {
		const requests: { method: string; path: string; body: unknown }[] = [];
		const entry = {
			id: 1,
			provider: "anthropic",
			identityKey: null,
			revision: 2,
			credential: { ...mintOAuthCredential("rotated", Date.now() + 3_600_000), refresh: REMOTE_REFRESH_SENTINEL },
		};
		const state = { capability };
		const client = new AuthBrokerClient({
			url: "https://offline-broker.invalid",
			token: "fixture-bearer",
			maxRetries: 3,
			fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				const method = init?.method ?? "GET";
				const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
				requests.push({ method, path: pathname, body });
				if (method === "GET" && pathname === "/v1/healthz") {
					return Response.json(
						{ ok: true },
						{
							headers:
								state.capability === undefined
									? {}
									: { [AUTH_BROKER_REJECTED_TOKEN_REFRESH_HEADER]: state.capability },
						},
					);
				}
				if (method === "POST" && pathname === "/v1/credential/1/refresh") {
					if (failure === "disconnect") throw new TypeError("connection lost after refresh");
					// Model the old strict request schema, not a permissive fake broker.
					if (
						(state.capability === undefined || failure === "strict") &&
						typeof body === "object" &&
						body !== null &&
						"rejectedAccessToken" in body
					) {
						return Response.json({ error: "Unrecognized key: rejectedAccessToken" }, { status: 400 });
					}
					return Response.json({ entry });
				}
				throw new Error(`Unexpected fixture request: ${method} ${pathname}`);
			}) as typeof fetch,
		});
		return { client, requests, entry, state };
	}

	for (const capability of [undefined, "0", "2"]) {
		test(`requires capability v1 before either rejected refresh RPC (advertised: ${capability})`, async () => {
			const { client, requests } = fixture(capability);
			await expect(client.refreshCredential(1, undefined, 1, "rejected-secret")).rejects.toThrow(
				"Upgrade and restart the remote gjc auth-broker",
			);
			await expect(
				client.refreshMCPCredential(1, { expectedRevision: 1, rejectedAccessToken: "rejected-secret" }),
			).rejects.toThrow("No refresh was attempted");
			expect(requests).toEqual([
				{ method: "GET", path: "/v1/healthz", body: undefined },
				{ method: "GET", path: "/v1/healthz", body: undefined },
			]);
		});
	}

	test("ordinary expiry refresh still works against the old strict broker without a probe", async () => {
		const { client, requests, entry } = fixture();
		await expect(client.refreshCredential(1, undefined, 1)).resolves.toEqual({ entry });
		expect(requests).toEqual([{ method: "POST", path: "/v1/credential/1/refresh", body: { expectedRevision: 1 } }]);
	});

	test("preserves the rejected token and revision, then reprobes after a broker downgrade", async () => {
		const { client, requests, entry, state } = fixture(AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION);
		await expect(client.refreshCredential(1, undefined, 1, "rejected-secret")).resolves.toEqual({ entry });
		expect(requests[1]).toEqual({
			method: "POST",
			path: "/v1/credential/1/refresh",
			body: { expectedRevision: 1, rejectedAccessToken: "rejected-secret" },
		});
		state.capability = undefined;
		await expect(client.refreshCredential(1, undefined, 2, "access-rotated")).rejects.toThrow(
			"No refresh was attempted",
		);
		expect(requests.map(request => request.method)).toEqual(["GET", "POST", "GET"]);
	});

	for (const failure of ["disconnect", "strict"] as const) {
		test(`never retries a rejected refresh or drops its condition after ${failure}`, async () => {
			const { client, requests } = fixture(AUTH_BROKER_REJECTED_TOKEN_REFRESH_VERSION, failure);
			await expect(client.refreshCredential(1, undefined, 1, "rejected-secret")).rejects.toThrow(
				failure === "disconnect" ? "failed after 1 attempt(s)" : "400",
			);
			expect(requests.map(request => request.method)).toEqual(["GET", "POST"]);
			expect(requests[1]?.body).toEqual({ expectedRevision: 1, rejectedAccessToken: "rejected-secret" });
		});
	}
});

describe("RemoteAuthCredentialStore SSE integration", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore | undefined;
	let storage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	let remote: RemoteAuthCredentialStore | undefined;
	const token = "remote-store-bearer";

	test("refuses a transport-disallowed MCP binding before the broker refresh RPC", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		// Isolate the presentation sidecar: the default path is a single shared
		// file under the config root, and writing it here would leak into the
		// usage-attribution tests that run after this one.
		remote = new RemoteAuthCredentialStore({
			client,
			streamSnapshots: false,
			presentationPath: path.join(tempDir, "presentations.json"),
		});
		await remote.refreshSnapshot();
		const entry = remote.listAuthCredentials("anthropic")[0];
		if (entry?.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const rpc = vi.spyOn(client, "refreshMCPCredential");
		// A direct store caller must not hand the broker a client secret for a
		// binding the transport policy already refuses.
		await expect(
			remote.refreshMCPOAuthCredential(
				entry.id,
				{
					...entry.credential,
					mcpBinding: { resourceOrigin: "https://legacy.example", tokenEndpoint: "http://192.0.0.9/token" },
				},
				{ clientId: "legacy-client", clientSecret: "LEGACY_CLIENT_SECRET" },
			),
		).rejects.toThrow("cleartext HTTP is loopback-only");
		expect(rpc).not.toHaveBeenCalled();
	});

	beforeEach(async () => {
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-broker-remote-store-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		store.saveOAuth("anthropic", mintOAuthCredential("a", Date.now() + 60_000));
		storage = new AuthStorage(store);
		await storage.reload();
		handle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		remote?.close();
		try {
			await remote?.flushPresentationPersistence();
		} finally {
			await handle?.close();
			storage?.close();
			store?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
			for (const key of ANTHROPIC_ENV) {
				if (savedEnv[key] === undefined) delete process.env[key];
				else process.env[key] = savedEnv[key];
			}
		}
	});

	test("an older broker cannot lose the existing key to a replacement fallback", async () => {
		await storage!.set("custom", { type: "api_key", key: "previous" });
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const before = store!.listAuthCredentials("custom");
		vi.spyOn(client, "replaceCredentials").mockRejectedValue(new AuthBrokerError("No route", { status: 404 }));
		const disable = vi.spyOn(client, "disableCredential");
		const upload = vi.spyOn(client, "uploadCredential");
		await expect(
			remote.replaceAuthCredentialsRemote("custom", [
				{ type: "api_key", key: "replacement", origin: "https://api.example.com" },
			]),
		).rejects.toThrow("Upgrade the auth broker");
		expect(disable).not.toHaveBeenCalled();
		expect(upload).not.toHaveBeenCalled();
		expect(store!.listAuthCredentials("custom")).toEqual(before);
		expect(remote.listAuthCredentials("custom")[0]?.credential).toEqual({ type: "api_key", key: "previous" });
	});

	test("broker validates the entire replacement before committing a bound key", async () => {
		await storage!.set("custom", { type: "api_key", key: "previous" });
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const before = store!.listAuthCredentials("custom");
		const key = { type: "api_key" as const, key: "replacement", origin: "https://api.example.com" };
		await expect(
			remote.replaceAuthCredentialsRemote("custom", [key, { ...key, origin: "not-an-origin" }]),
		).rejects.toThrow("400");
		expect(store!.listAuthCredentials("custom")).toEqual(before);
		const result = await remote.replaceAuthCredentialsRemote("custom", [key]);
		expect(result.map(row => row.credential)).toEqual([key]);
		expect(store!.listAuthCredentials("custom").map(row => row.credential)).toEqual([key]);
	});

	test("consumes initial snapshot, upsert, and removal over SSE without manual refresh", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client });

		// 1. Initial snapshot frame populates the local store.
		await waitUntil(() => remote!.snapshot.credentials.length === 1);
		const initialEntry = remote!.snapshot.credentials[0];
		expect(initialEntry.provider).toBe("anthropic");
		expect(initialEntry.credential.type).toBe("oauth");
		if (initialEntry.credential.type === "oauth") {
			expect(initialEntry.credential.access).toBe("access-a");
			expect(initialEntry.credential.refresh).toBe(REMOTE_REFRESH_SENTINEL);
		}
		const initialGeneration = remote!.snapshot.generation;

		// 2. Server-side upsert is delivered as an `entry` frame.
		storage!.upsertCredential("anthropic", mintOAuthCredential("b", Date.now() + 120_000));
		await waitUntil(() => remote!.snapshot.credentials.length === 2);
		expect(remote!.snapshot.generation).toBeGreaterThan(initialGeneration);
		const accessTokens = remote!.snapshot.credentials
			.filter(entry => entry.credential.type === "oauth")
			.map(entry => (entry.credential.type === "oauth" ? entry.credential.access : ""))
			.sort();
		expect(accessTokens).toEqual(["access-a", "access-b"]);

		// 3. Server-side disable is delivered as a `removed` frame.
		const bId = remote!.snapshot.credentials.find(
			entry => entry.credential.type === "oauth" && entry.credential.access === "access-b",
		)?.id;
		expect(bId).toBeDefined();
		const disabled = storage!.disableCredentialById(bId!, "revoked by test");
		expect(disabled).toBe(true);
		await waitUntil(() => remote!.snapshot.credentials.length === 1);
		expect(remote!.snapshot.credentials[0].id).not.toBe(bId);
	});

	test("syncs metadata once and joins disabled rows without exposing payloads", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const activeId = remote.snapshot.credentials[0]!.id;
		storage!.upsertCredential("anthropic", mintOAuthCredential("disabled", Date.now() + 60_000));
		const disabledId = storage!
			.listCredentialInventory("anthropic")
			.find(row => row.identityLabel === "disabled@example.com")!.id;
		storage!.disableCredentialById(disabledId, "revoked in test");
		await remote.refreshSnapshot();
		const state = await remote.syncInventoryMetadata();
		expect(state.capability).toBe("supported");
		expect(state.generation).toBe(remote.snapshot.generation);
		expect(remote.listCredentialInventory("anthropic")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: activeId, disabled: false }),
				expect.objectContaining({ id: disabledId, disabled: true, disabledCause: "disabled via auth-broker" }),
			]),
		);
		for (const row of remote.listCredentialInventory()) expect(row).not.toHaveProperty("credential");
	});

	test("active inventory rows carry the identity fields a portable preference needs", async () => {
		for (const organizationId of ["org-kb", "org-personal"]) {
			storage!.upsertCredential("anthropic", {
				...mintOAuthCredential("team", Date.now() + 60_000),
				access: `access-${organizationId}`,
				refresh: `refresh-${organizationId}`,
				organizationId,
				organizationName: `${organizationId} name`,
				projectId: `project-${organizationId}`,
			});
		}
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();

		const team = remote.listCredentialInventory("anthropic").filter(row => row.email === "team@example.com");
		expect(
			team.map(({ accountId, organizationId, organizationName, projectId }) => ({
				accountId,
				organizationId,
				organizationName,
				projectId,
			})),
		).toEqual(
			expect.arrayContaining([
				{
					accountId: "account-team",
					organizationId: "org-kb",
					organizationName: "org-kb name",
					projectId: "project-org-kb",
				},
				{
					accountId: "account-team",
					organizationId: "org-personal",
					organizationName: "org-personal name",
					projectId: "project-org-personal",
				},
			]),
		);
		expect(team).toHaveLength(2);
		for (const row of remote.listCredentialInventory()) {
			expect(row).not.toHaveProperty("credential");
			expect(row).not.toHaveProperty("access");
			expect(row).not.toHaveProperty("refresh");
		}
	});

	test("404 metadata is cached as unsupported and list is zero-network", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/v1/snapshot")) {
				return new Response(
					JSON.stringify({
						generation: 1,
						generatedAt: Date.now(),
						serverNowMs: Date.now(),
						refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
						credentials: [],
					}),
					{ status: 200, headers: { "content-type": "application/json", etag: '"1"' } },
				);
			}
			return new Response("not found", { status: 404 });
		});
		const fetchImpl = fetchMock as unknown as typeof fetch;
		const client = new AuthBrokerClient({ url: "http://broker.test", token, fetchImpl, maxRetries: 0 });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		const state = await remote.syncInventoryMetadata();
		expect(state.capability).toBe("unsupported");
		const before = fetchMock.mock.calls.length;
		expect(remote.listCredentialInventory()).toEqual([]);
		expect(remote.getInventoryMetadataState().capability).toBe("unsupported");
		expect(fetchMock.mock.calls.length).toBe(before);
	});

	test("presentation usage peek is safe and zero-network", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const entry = remote.snapshot.credentials[0]!;
		expect(remote.peekCachedUsagePresentation(entry.provider as never, entry.id)).toBeUndefined();
	});

	test("refreshes the snapshot after a deleted-row refresh failure and preserves the broker error", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const staleEntry = remote.snapshot.credentials[0]!;
		expect(staleEntry.credential.type).toBe("oauth");
		if (staleEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const snapshotFetch = vi.spyOn(client, "fetchSnapshot");
		const directFetchesBeforeFailure = snapshotFetch.mock.calls.filter(([opts]) => opts?.waitMs === undefined).length;

		storage!.disableCredentialById(staleEntry.id, "deleted in test");
		storage!.upsertCredential("anthropic", mintOAuthCredential("replacement", Date.now() + 120_000));

		const refreshError = await remote.refreshOAuthCredential("anthropic", staleEntry.id, staleEntry.credential).then(
			() => undefined,
			error => error,
		);
		expect(refreshError).toBeInstanceOf(AuthBrokerError);
		expect((refreshError as AuthBrokerError).status).toBe(404);
		expect((refreshError as AuthBrokerError).body).toContain(`No credential with id=${staleEntry.id}`);
		const directFetchesAfterFailure = snapshotFetch.mock.calls.filter(([opts]) => opts?.waitMs === undefined).length;
		expect(directFetchesAfterFailure).toBeGreaterThan(directFetchesBeforeFailure);
		expect(remote.snapshot.credentials).toHaveLength(1);
		expect(remote.snapshot.credentials[0]!.id).not.toBe(staleEntry.id);
	});

	test("reconciles a successful broker refresh into the remote snapshot", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const initialEntry = remote.snapshot.credentials[0]!;
		expect(initialEntry.credential.type).toBe("oauth");
		if (initialEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const initialGeneration = remote.snapshot.generation;
		const rotatedExpires = Date.now() + 120_000;
		const refreshSpy = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockImplementation(async (_provider, credential) => ({
				...credential,
				access: "access-broker-rotated",
				refresh: "refresh-broker-rotated",
				expires: rotatedExpires,
			}));

		const refreshed = await remote.refreshOAuthCredential("anthropic", initialEntry.id, initialEntry.credential);

		expect(refreshSpy).toHaveBeenCalledTimes(1);
		expect(refreshed).toMatchObject({
			access: "access-broker-rotated",
			refresh: REMOTE_REFRESH_SENTINEL,
			expires: rotatedExpires,
			accountId: "account-a",
			email: "a@example.com",
		});
		expect(remote.snapshot.generation).toBeGreaterThan(initialGeneration);
		expect(remote.snapshot.credentials).toEqual([
			expect.objectContaining({
				id: initialEntry.id,
				provider: "anthropic",
				credential: expect.objectContaining({
					type: "oauth",
					access: "access-broker-rotated",
					refresh: REMOTE_REFRESH_SENTINEL,
				}),
			}),
		]);
		const authoritative = store!.listAuthCredentials("anthropic");
		expect(authoritative).toHaveLength(1);
		expect(authoritative[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-broker-rotated",
			refresh: "refresh-broker-rotated",
		});
	});

	test("does not replay a rejected-token refresh after an interrupted broker restarts", async () => {
		const row = store!.listAuthCredentials("anthropic")[0]!;
		store!.updateAuthCredential(row.id, mintOAuthCredential("a", Date.now() + 3_600_000));
		await storage!.reload();
		const connect = async () => {
			remote = new RemoteAuthCredentialStore({
				client: new AuthBrokerClient({ url: handle!.url, token }),
				streamSnapshots: false,
				presentationPath: path.join(tempDir, "presentations.json"),
			});
			await remote.refreshSnapshot();
			const local = new AuthStorage(remote);
			local.setUsageProbeMode("cache-only");
			await local.reload();
			return local;
		};
		let local = await connect();
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue({
			access: "rotated-access",
			refresh: "rotated-refresh",
			expires: Date.now() + 3_600_000,
		});
		const complete = vi.spyOn(store!, "completeOAuthRefreshLease").mockImplementation(() => {
			throw new Error("broker interrupted before commit");
		});
		const release = vi.spyOn(store!, "releaseOAuthRefreshLease").mockImplementation(() => {});
		expect(await local.refreshRejectedOAuthCredential("anthropic", "access-a")).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
		complete.mockRestore();
		release.mockRestore();
		local.close();
		await handle!.close();
		storage!.close();
		store!.close();
		const db = new Database(path.join(tempDir, "agent.db"));
		db.run("UPDATE oauth_refresh_leases SET expires_at = 0");
		db.close();
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		storage = new AuthStorage(store);
		await storage.reload();
		handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
		local = await connect();
		expect(await local.refreshRejectedOAuthCredential("anthropic", "access-a")).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
		await expect(storage.forceRefreshCredentialById(row.id)).rejects.toThrow("indeterminate");
		expect(refresh).toHaveBeenCalledTimes(1);
		local.close();
	});

	test("adopts a fresh peer rotation already present in the broker snapshot", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const initialEntry = remote.snapshot.credentials[0]!;
		expect(initialEntry.credential.type).toBe("oauth");
		if (initialEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");
		store!.updateAuthCredential(initialEntry.id, mintOAuthCredential("peer", Date.now() + 60 * 60_000));
		await storage!.reload();
		await remote.refreshSnapshot();
		const refreshRequest = vi.spyOn(client, "refreshCredential");

		const refreshed = await remote.refreshOAuthCredential("anthropic", initialEntry.id, initialEntry.credential);

		expect(refreshRequest).not.toHaveBeenCalled();
		expect(refreshed).toMatchObject({ access: "access-peer", refresh: REMOTE_REFRESH_SENTINEL });
		expect(remote.snapshot.credentials[0]?.credential).toMatchObject({ type: "oauth", access: "access-peer" });
	});

	test("adopts a peer rotation that races the broker refresh request", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const initialEntry = remote.snapshot.credentials[0]!;
		expect(initialEntry.credential.type).toBe("oauth");
		if (initialEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const expectedRevision = initialEntry.revision;
		expect(typeof expectedRevision).toBe("number");
		const refreshCredential = client.refreshCredential.bind(client);
		const refreshRequest = vi.spyOn(client, "refreshCredential").mockImplementation(async (id, signal, revision) => {
			expect(revision).toBe(expectedRevision);
			const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
			try {
				peerStore.updateAuthCredential(id, mintOAuthCredential("peer", Date.now() + 60 * 60_000));
			} finally {
				peerStore.close();
			}
			return refreshCredential(id, signal, revision);
		});
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken");

		const refreshed = await remote.refreshOAuthCredential("anthropic", initialEntry.id, initialEntry.credential);

		expect(refreshRequest).toHaveBeenCalledTimes(1);
		expect(refresh).not.toHaveBeenCalled();
		expect(refreshed).toMatchObject({ access: "access-peer", refresh: REMOTE_REFRESH_SENTINEL });
		expect(remote.snapshot.credentials[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-peer",
		});
		expect(store!.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-peer",
			refresh: "refresh-peer",
		});
	});

	test("does not adopt a revision-only broker row that still holds the rejected access token", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const initialEntry = remote.snapshot.credentials[0]!;
		expect(initialEntry.credential.type).toBe("oauth");
		if (initialEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");
		const expectedRevision = initialEntry.revision;
		expect(typeof expectedRevision).toBe("number");
		const refreshCredential = client.refreshCredential.bind(client);
		const refreshRequest = vi
			.spyOn(client, "refreshCredential")
			.mockImplementation(async (id, signal, revision, rejectedAccessToken) => {
				expect(revision).toBe(expectedRevision);
				expect(rejectedAccessToken).toBe("access-a");
				const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
				try {
					// A supported credential write bumps the revision while retaining the
					// same access token the provider just rejected.
					peerStore.updateAuthCredential(id, mintOAuthCredential("a", Date.now() + 3_600_000));
				} finally {
					peerStore.close();
				}
				return refreshCredential(id, signal, revision, rejectedAccessToken);
			});
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue({
			access: "access-refreshed",
			refresh: "refresh-refreshed",
			expires: Date.now() + 3_600_000,
		});

		const refreshed = await remote.refreshOAuthCredential(
			"anthropic",
			initialEntry.id,
			initialEntry.credential,
			undefined,
			undefined,
			"access-a",
		);

		expect(refreshRequest).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refreshed).toMatchObject({ access: "access-refreshed", refresh: REMOTE_REFRESH_SENTINEL });
		expect(store!.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-refreshed",
			refresh: "refresh-refreshed",
		});
	});

	test("preserves a broker refresh error when reconciliation reload fails, then recovers on a later reload", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const staleEntry = remote.snapshot.credentials[0]!;
		expect(staleEntry.credential.type).toBe("oauth");
		if (staleEntry.credential.type !== "oauth") throw new Error("expected OAuth credential");

		const originalAuthError = new AuthBrokerError("Auth broker request failed: 404 Not Found", {
			status: 404,
			body: `No credential with id=${staleEntry.id}`,
		});
		const reconciliationError = new Error("snapshot reload failed during recovery");
		const refreshCredentialSpy = vi.spyOn(client, "refreshCredential").mockRejectedValueOnce(originalAuthError);
		const refreshSnapshotSpy = vi.spyOn(remote, "refreshSnapshot").mockRejectedValueOnce(reconciliationError);

		const failed = await remote.refreshOAuthCredential("anthropic", staleEntry.id, staleEntry.credential).then(
			() => undefined,
			error => error,
		);
		expect(failed).toBe(originalAuthError);
		expect(refreshCredentialSpy).toHaveBeenCalledTimes(1);
		expect(refreshSnapshotSpy).toHaveBeenCalledTimes(1);

		// The failed reconciliation must not strand the remote mirror: broker
		// authority can still replace the stale row and a later reload recovers it.
		expect(storage!.disableCredentialById(staleEntry.id, "replaced in test")).toBe(true);
		storage!.upsertCredential("anthropic", mintOAuthCredential("recovered", Date.now() + 120_000));
		refreshSnapshotSpy.mockRestore();
		await remote.refreshSnapshot();
		await remote.syncInventoryMetadata();

		expect(remote.snapshot.credentials).toHaveLength(1);
		expect(remote.snapshot.credentials[0]?.id).not.toBe(staleEntry.id);
		expect(remote.snapshot.credentials[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-recovered",
			refresh: REMOTE_REFRESH_SENTINEL,
		});
		expect(remote.listCredentialInventory("anthropic")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: staleEntry.id,
					provider: "anthropic",
					disabled: true,
					disabledCause: "disabled via auth-broker",
				}),
				expect.objectContaining({
					provider: "anthropic",
					identityLabel: "recovered@example.com",
					disabled: false,
				}),
			]),
		);
	});

	test("disables a remotely-invalid OAuth row through the broker and falls back", async () => {
		// Keep the revoked row first so the initial round-robin selection attempts
		// it before the healthy sibling. The client only has a redacted refresh
		// sentinel; the broker remains the sole mutation authority.
		store!.saveOAuth("anthropic", mintOAuthCredential("fallback", Date.now() + 120_000));
		await storage!.reload();
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		remote = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false });
		const clientStorage = new AuthStorage(remote, { rankingStrategyResolver: () => undefined });
		await clientStorage.reload();
		const disableSpy = vi.spyOn(client, "disableCredential");
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			if (credential.refresh === "refresh-a") {
				throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
			}
			return {
				...credential,
				access: "access-fallback-rotated",
				refresh: "refresh-fallback-rotated",
				expires: Date.now() + 120_000,
			};
		});

		try {
			const apiKey = await clientStorage.getApiKey("anthropic");
			expect(apiKey).toBe("access-fallback");
			expect(disableSpy).toHaveBeenCalledTimes(1);
			expect(disableSpy.mock.calls[0]?.[0]).toBe(initial.snapshot.credentials[0]?.id);
			expect(disableSpy.mock.calls[0]?.[1]).toContain("invalid_grant");
			expect(refreshSpy).toHaveBeenCalledTimes(2);

			const active = store!.listAuthCredentials("anthropic");
			expect(active).toHaveLength(1);
			expect(active[0]?.credential).toMatchObject({ access: "access-fallback" });
			const inventory = store!.listCredentialInventory("anthropic");
			expect(inventory).toHaveLength(2);
			expect(inventory).toEqual([
				expect.objectContaining({
					id: initial.snapshot.credentials[0]?.id,
					provider: "anthropic",
					credentialKind: "oauth",
					disabled: true,
					disabledCause: "disabled via auth-broker",
				}),
				expect.objectContaining({
					provider: "anthropic",
					credentialKind: "oauth",
					disabled: false,
					accountId: "account-fallback",
					email: "fallback@example.com",
				}),
			]);
			expect(remote.snapshot.credentials).toHaveLength(1);
		} finally {
			clientStorage.close();
		}
	});

	test("records aggregate usage only for the current snapshot generation", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const entry = remote.snapshot.credentials[0]!;
		const now = Date.now();
		vi.spyOn(client, "fetchUsage").mockResolvedValue({
			generatedAt: now,
			reports: [{ provider: entry.provider as never, fetchedAt: now, limits: [] }],
		});
		await remote.fetchUsageReports();
		expect(remote.peekCachedUsagePresentation(entry.provider as never, entry.id)).toEqual(
			expect.objectContaining({ credentialId: entry.id, inventoryGeneration: remote.snapshot.generation }),
		);
		storage!.disableCredentialById(entry.id, "removed in test");
		await remote.refreshSnapshot();
		expect(remote.peekCachedUsagePresentation(entry.provider as never, entry.id)).toBeUndefined();
	});

	test("does not assign a lone usage report to another Anthropic organization", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		const teamCredential = {
			...mintOAuthCredential("shared", Date.now() + 60_000),
			accountId: "shared-account",
			email: "shared@example.com",
			organizationId: "org-team",
			organizationName: "Acme Team",
		};
		const personalCredential = {
			...teamCredential,
			access: "access-shared-personal",
			refresh: "refresh-shared-personal",
			organizationId: "org-personal",
			organizationName: "Personal Max",
		};
		storage!.upsertCredential("anthropic", teamCredential);
		storage!.upsertCredential("anthropic", personalCredential);
		await remote.refreshSnapshot();
		// Let startup metadata reconciliation finish any cache-invalidating snapshot refresh.
		await remote.waitForReady();

		const teamEntry = remote.snapshot.credentials.find(
			entry => entry.credential.type === "oauth" && entry.credential.organizationId === "org-team",
		);
		const personalEntry = remote.snapshot.credentials.find(
			entry => entry.credential.type === "oauth" && entry.credential.organizationId === "org-personal",
		);
		if (teamEntry?.credential.type !== "oauth" || personalEntry?.credential.type !== "oauth") {
			throw new Error("expected broker snapshot to contain both Anthropic organizations");
		}

		const now = Date.now();
		const teamReport = {
			provider: "anthropic" as const,
			fetchedAt: now,
			limits: [],
			metadata: { accountId: "shared-account", email: "shared@example.com", orgId: "org-team" },
		};
		const fetchUsage = vi.spyOn(client, "fetchUsage").mockResolvedValue({
			generatedAt: now,
			reports: [teamReport],
		});

		await expect(remote.getUsageReport("anthropic", teamEntry.credential)).resolves.toEqual(teamReport);
		await expect(remote.getUsageReport("anthropic", personalEntry.credential)).resolves.toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	describe("a credential stored without an organization", () => {
		const legacyCredential = {
			...mintOAuthCredential("shared", Date.now() + 60_000),
			accountId: "shared-account",
			email: "shared@example.com",
		};
		const teamCredential = {
			...legacyCredential,
			access: "access-shared-team",
			refresh: "refresh-shared-team",
			organizationId: "org-team",
			organizationName: "Acme Team",
		};
		const identity = { accountId: "shared-account", email: "shared@example.com" };

		async function seed(): Promise<{
			client: AuthBrokerClient;
			legacy: OAuthCredential;
			team: OAuthCredential;
			legacyId: number;
			teamId: number;
		}> {
			const client = new AuthBrokerClient({ url: handle!.url, token });
			remote = new RemoteAuthCredentialStore({
				client,
				streamSnapshots: false,
				presentationPath: path.join(tempDir, "presentations.json"),
			});
			// Two rows of one account coexist: the org-less row predates organization tracking.
			storage!.upsertCredential("anthropic", legacyCredential);
			storage!.upsertCredential("anthropic", teamCredential);
			await remote.refreshSnapshot();
			const shared = remote.snapshot.credentials.filter(
				entry => entry.credential.type === "oauth" && entry.credential.accountId === "shared-account",
			);
			const legacy = shared.find(entry => entry.credential.type === "oauth" && !entry.credential.organizationId);
			const team = shared.find(entry => entry.credential.type === "oauth" && !!entry.credential.organizationId);
			if (legacy?.credential.type !== "oauth" || team?.credential.type !== "oauth") {
				throw new Error("expected broker snapshot to hold the legacy row and the Team row");
			}
			return { client, legacy: legacy.credential, team: team.credential, legacyId: legacy.id, teamId: team.id };
		}

		test("does not take the lone report of an organization another row is scoped to", async () => {
			const { client, legacy, team, legacyId, teamId } = await seed();
			const now = Date.now();
			// The legacy row's usage fetch failed, so the broker returns only the Team row's report.
			const teamReport = {
				provider: "anthropic" as const,
				fetchedAt: now,
				limits: [],
				metadata: { ...identity, orgId: "org-team" },
			};
			vi.spyOn(client, "fetchUsage").mockResolvedValue({ generatedAt: now, reports: [teamReport] });

			await expect(remote!.getUsageReport("anthropic", legacy)).resolves.toBeNull();
			await expect(remote!.getUsageReport("anthropic", team)).resolves.toEqual(teamReport);

			await remote!.fetchUsageReports();
			await remote!.flushPresentationPersistence();
			expect(remote!.peekCachedUsagePresentation("anthropic", legacyId)).toBeUndefined();
			expect(remote!.peekCachedUsagePresentation("anthropic", teamId)).toEqual(
				expect.objectContaining({ credentialId: teamId }),
			);
		});

		test("does not take another account's report when the only unclaimed report is left after filtering", async () => {
			const { client, legacy, legacyId } = await seed();
			const now = Date.now();
			// The legacy row's fetch failed. The Team report is claimed by the Team row; the remaining report belongs
			// to the unrelated account seeded by beforeEach and carries no organization.
			const teamReport = {
				provider: "anthropic" as const,
				fetchedAt: now,
				limits: [],
				metadata: { ...identity, orgId: "org-team" },
			};
			const otherAccountReport = {
				provider: "anthropic" as const,
				fetchedAt: now,
				limits: [],
				metadata: { accountId: "account-a", email: "a@example.com" },
			};
			vi.spyOn(client, "fetchUsage").mockResolvedValue({
				generatedAt: now,
				reports: [teamReport, otherAccountReport],
			});

			await expect(remote!.getUsageReport("anthropic", legacy)).resolves.toBeNull();
			await remote!.fetchUsageReports();
			await remote!.flushPresentationPersistence();
			expect(remote!.peekCachedUsagePresentation("anthropic", legacyId)).toBeUndefined();
		});

		test("still takes its own report, including one naming an organization no row claims", async () => {
			const { client, legacy, team } = await seed();
			const now = Date.now();
			// The Team row's fetch failed; the legacy row's report names its real, still-unrecorded organization.
			const legacyReport = {
				provider: "anthropic" as const,
				fetchedAt: now,
				limits: [],
				metadata: { ...identity, orgId: "org-personal" },
			};
			vi.spyOn(client, "fetchUsage").mockResolvedValue({ generatedAt: now, reports: [legacyReport] });

			await expect(remote!.getUsageReport("anthropic", legacy)).resolves.toEqual(legacyReport);
			await expect(remote!.getUsageReport("anthropic", team)).resolves.toBeNull();
			await remote!.flushPresentationPersistence();
		});
	});

	test("does not let an obsolete scoped usage flight delete its replacement", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();

		const first = Promise.withResolvers<{ generatedAt: number; reports: [] }>();
		const second = Promise.withResolvers<{ generatedAt: number; reports: [] }>();
		const fetchUsage = vi.spyOn(client, "fetchUsage").mockImplementation((_signal, provider) => {
			if (provider !== "anthropic") throw new Error("expected scoped usage fetch");
			return (fetchUsage.mock.calls.length === 1 ? first.promise : second.promise) as never;
		});

		const firstRequest = remote.fetchUsageReportsForProvider("anthropic" as never);
		expect(fetchUsage).toHaveBeenCalledTimes(1);
		// This is the same invalidation path used when a snapshot generation
		// changes. A second request must be allowed to install its own flight.
		remote.deleteCachePrefix("usage_cache:");
		const secondRequest = remote.fetchUsageReportsForProvider("anthropic" as never);
		expect(fetchUsage).toHaveBeenCalledTimes(2);

		first.resolve({ generatedAt: Date.now(), reports: [] });
		await firstRequest;
		// The first promise has settled, but the replacement remains coalesced.
		expect(fetchUsage).toHaveBeenCalledTimes(2);
		second.resolve({ generatedAt: Date.now(), reports: [] });
		await secondRequest;
		await remote.fetchUsageReportsForProvider("anthropic" as never);
		expect(fetchUsage).toHaveBeenCalledTimes(2);
	});

	test("degrades ordinary scoped usage failures to a null report", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		await remote.refreshSnapshot();
		const fetchUsage = vi
			.spyOn(client, "fetchUsage")
			.mockRejectedValue(new Error("broker usage unavailable: secret"));

		await expect(remote.fetchUsageReportsForProvider("anthropic" as never)).resolves.toBeNull();
		await expect(remote.fetchUsageReportsForProvider("anthropic" as never)).resolves.toBeNull();
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	});

	test("hydrates metadata and durable health/usage presentations for one-shot consumers", async () => {
		const presentationPath = path.join(tempDir, "presentations.json");
		const client = new AuthBrokerClient({ url: handle!.url, token });
		remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false, presentationPath });
		await remote.waitForReady();
		const entry = remote.snapshot.credentials[0]!;
		const now = Date.now();
		remote.recordCredentialHealth(entry.provider as never, entry.id, {
			status: "failed",
			reason: "Bearer secret-token rejected",
			checkedAt: now,
			retainUntil: now + 60_000,
		});
		remote.recordCredentialUsage(entry.provider as never, entry.id, {
			provider: entry.provider as never,
			fetchedAt: now,
			limits: [],
		});
		const expiresAtSec = Math.floor((now + 60_000) / 1000);
		const sourceUsage = JSON.stringify({ report: { provider: "agy", fetchedAt: now, limits: [] }, fetchedAt: now });
		remote.setCache("account_health:v1:source:agy:runtime", JSON.stringify({ status: "ok" }), expiresAtSec);
		remote.setCache("account_usage:v1:source:agy:runtime", sourceUsage, expiresAtSec);
		remote.setCache("credential-origin-quarantine:anthropic", "1", expiresAtSec);
		remote.setCache("usage_cache:not-persisted", "{}", expiresAtSec);
		await remote.flushPresentationPersistence();
		const snapshot = remote.snapshot;
		remote.close();
		remote = new RemoteAuthCredentialStore({
			client,
			streamSnapshots: false,
			initialSnapshot: snapshot,
			presentationPath,
		});
		await remote.waitForReady();
		expect(remote.peekCachedCredentialHealth(entry.provider as never, entry.id)).toMatchObject({
			status: "failed",
			reason: "Bearer [redacted] rejected",
		});
		expect(remote.peekCachedUsagePresentation(entry.provider as never, entry.id)).toEqual(
			expect.objectContaining({ credentialId: entry.id }),
		);
		expect(JSON.parse(remote.getCache("account_health:v1:source:agy:runtime") ?? "null")).toMatchObject({
			status: "ok",
		});
		expect(remote.getCache("account_usage:v1:source:agy:runtime")).toBe(sourceUsage);
		expect(remote.getCache("credential-origin-quarantine:anthropic")).toBe("1");
		expect(remote.getCache("usage_cache:not-persisted")).toBeNull();
	});
});

describe("RemoteAuthCredentialStore usage attribution through a live broker", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore | undefined;
	let storage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	let remote: RemoteAuthCredentialStore | undefined;
	const token = "usage-attribution-bearer";
	// Anthropic usage by access token; a token missing here gets a non-retryable failure, like a revoked grant.
	const utilizationByToken: Record<string, number> = { "Bearer access-team": 80, "Bearer access-other": 30 };

	beforeEach(async () => {
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-broker-usage-attribution-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const expires = Date.now() + 3_600_000;
		const shared = { accountId: "shared-account", email: "shared@example.com" };
		// Same account: a row stored before organizations were tracked, and the Team organization's row.
		store.saveOAuth("anthropic", {
			access: "access-legacy",
			refresh: "refresh-legacy",
			expires,
			...shared,
		});
		store.saveOAuth("anthropic", {
			access: "access-team",
			refresh: "refresh-team",
			expires,
			...shared,
			organizationId: "org-team",
			organizationName: "Acme Team",
		});
		// An unrelated account whose report carries no organization.
		store.saveOAuth("anthropic", {
			access: "access-other",
			refresh: "refresh-other",
			expires,
			accountId: "other-account",
			email: "other@example.com",
		});
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
			usageFetch: (async (_input: string | URL | Request, init?: RequestInit) => {
				const utilization = utilizationByToken[new Headers(init?.headers).get("authorization") ?? ""];
				if (utilization === undefined) return new Response("forbidden", { status: 403 });
				return new Response(
					JSON.stringify({
						five_hour: { utilization, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
						seven_day: { utilization: 1, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}) as typeof fetch,
		});
		await storage.reload();
		handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
	});

	afterEach(async () => {
		remote?.close();
		try {
			await remote?.flushPresentationPersistence();
		} finally {
			await handle?.close();
			storage?.close();
			store?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
			for (const key of ANTHROPIC_ENV) {
				if (savedEnv[key] === undefined) delete process.env[key];
				else process.env[key] = savedEnv[key];
			}
		}
	});

	test("leaves a legacy row without usage when its fetch fails instead of borrowing another row's report", async () => {
		remote = new RemoteAuthCredentialStore({
			client: new AuthBrokerClient({ url: handle!.url, token }),
			streamSnapshots: false,
			presentationPath: path.join(tempDir, "presentations.json"),
		});
		await remote.refreshSnapshot();
		const byAccess = new Map(
			remote.snapshot.credentials.flatMap(entry =>
				entry.credential.type === "oauth" ? [[entry.credential.access, entry] as const] : [],
			),
		);
		const fiveHourUsed = (report: UsageReport | null) =>
			report?.limits.find(limit => limit.id === "anthropic:5h")?.amount.used;
		const usageOf = async (access: string) => {
			const entry = byAccess.get(access);
			if (entry?.credential.type !== "oauth") throw new Error(`missing broker row for ${access}`);
			return remote!.getUsageReport("anthropic", entry.credential);
		};

		// The broker returns the Team and unrelated-account reports; the legacy row's own fetch failed.
		expect(fiveHourUsed(await usageOf("access-team"))).toBe(80);
		expect(fiveHourUsed(await usageOf("access-other"))).toBe(30);
		await expect(usageOf("access-legacy")).resolves.toBeNull();

		await remote.fetchUsageReports();
		await remote.flushPresentationPersistence();
		expect(remote.peekCachedUsagePresentation("anthropic", byAccess.get("access-legacy")!.id)).toBeUndefined();
	});
});
