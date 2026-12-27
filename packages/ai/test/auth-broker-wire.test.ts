import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	AuthBrokerCredentialMetadataUnsupportedError,
	type AuthBrokerServerHandle,
	AuthBrokerStreamUnsupportedError,
	AuthStorage,
	REMOTE_REFRESH_SENTINEL,
	RemoteAuthCredentialStore,
	type SnapshotStreamEvent,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "../src";
import {
	AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER,
	AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
	AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER,
	AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
} from "../src/auth-broker/types";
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

describe("auth-broker wire surface", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore | undefined;
	let storage: AuthStorage | undefined;
	let handle: AuthBrokerServerHandle | undefined;
	let token = "";

	beforeEach(async () => {
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-broker-wire-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		store.saveOAuth("anthropic", mintOAuthCredential("a", Date.now() + 60_000));
		storage = new AuthStorage(store);
		await storage.reload();
		token = "test-bearer";
		handle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await handle?.close();
		storage?.close();
		store?.close();
		await fs.rm(tempDir, { recursive: true, force: true });
		for (const key of ANTHROPIC_ENV) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	for (const [provider, origins] of [
		["vllm", ["http://127.0.0.1:8000", "http://models.localhost:8000", "http://localhost.:8000"]],
		["sglang", ["http://127.0.0.1:30000", "http://models.localhost.:30000"]],
	] as const) {
		test(`${provider} loopback keys stay local while shared endpoints remain brokered`, async () => {
			const client = new AuthBrokerClient({ url: handle!.url, token });
			for (const origin of origins) {
				await storage!.set(provider, { type: "api_key", key: "local-fixture", origin });
				const local = await client.fetchSnapshot();
				if (local.status !== 200) throw new Error("expected snapshot");
				expect(local.snapshot.credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
				expect(storage!.get(provider)).toMatchObject({ key: "local-fixture", origin });
			}

			const shared = { type: "api_key" as const, key: "shared-fixture", origin: "https://models.example.test" };
			await storage!.set(provider, shared);
			const remote = await client.fetchSnapshot();
			if (remote.status !== 200) throw new Error("expected snapshot");
			expect(remote.snapshot.credentials.find(entry => entry.provider === provider)?.credential).toEqual(shared);
		});
	}

	test("broker rejects remote loopback-local-inference writes before committing", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		for (const [provider, origin] of [
			["vllm", "http://127.0.0.1:8000"],
			["sglang", "http://models.localhost.:30000"],
		] as const) {
			const credential = { type: "api_key" as const, key: "local-secret", origin };
			for (const write of [
				() => client.uploadCredential(provider, credential),
				() => client.uploadCredentialIfAbsent(provider, credential),
				() => client.uploadCredentialIfProviderEmpty(provider, credential),
				() => client.replaceCredentials(provider, [credential]),
			]) {
				await expect(write()).rejects.toThrow(`Loopback ${provider} API keys stay in client-local storage`);
			}
			expect(store!.listAuthCredentials(provider)).toEqual([]);
			const snapshot = await client.fetchSnapshot();
			if (snapshot.status !== 200) throw new Error("expected snapshot");
			expect(snapshot.snapshot.credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
		}
	});

	test("broker rejects unbound vllm/sglang writes and omits persisted unbound keys from snapshots", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		for (const provider of ["vllm", "sglang"] as const) {
			const credential = { type: "api_key" as const, key: "unbound-secret" };
			for (const write of [
				() => client.uploadCredential(provider, credential),
				() => client.uploadCredentialIfAbsent(provider, credential),
				() => client.uploadCredentialIfProviderEmpty(provider, credential),
				() => client.replaceCredentials(provider, [credential]),
			]) {
				await expect(write()).rejects.toThrow(
					`Unbound ${provider} API keys stay in client-local storage until bound to a non-loopback endpoint`,
				);
			}
			expect(store!.listAuthCredentials(provider)).toEqual([]);
			await storage!.set(provider, credential);
			await expect(client.bindCredentialsToOrigin(provider, "https://models.example.test/v1")).rejects.toThrow(
				`Unbound ${provider} API keys stay in client-local storage until bound to a non-loopback endpoint`,
			);
			expect(storage!.get(provider)).toMatchObject({ key: "unbound-secret" });
			const snapshot = await client.fetchSnapshot();
			if (snapshot.status !== 200) throw new Error("expected snapshot");
			expect(snapshot.snapshot.credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
		}
		const response = await fetch(`${handle!.url}/v1/snapshot`, {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.headers.get(AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_HEADER)).toBe(
			AUTH_BROKER_LOCAL_INFERENCE_ISOLATION_VERSION,
		);
	});

	test("broker binds legacy rows and requires explicit origins for later uploads", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const provider = "litellm";
		const oldOrigin = "https://old.litellm.example.test";
		const newOrigin = "https://new.litellm.example.test";
		await storage!.set(provider, { type: "api_key", key: "legacy-key" });
		expect(await client.bindCredentialsToOrigin(provider, `${oldOrigin}/v1`)).toEqual({ bound: 1 });
		await expect(client.uploadCredential(provider, { type: "api_key", key: "concurrent-key" })).rejects.toMatchObject(
			{
				status: 400,
			},
		);
		await client.uploadCredential(provider, { type: "api_key", key: "concurrent-key", origin: newOrigin });
		let rows = store!.listAuthCredentials(provider);
		expect(
			rows.find(row => row.credential.type === "api_key" && row.credential.key === "concurrent-key")?.credential
				.origin,
		).toBe(newOrigin);
		await expect(
			client.replaceCredentials(provider, [{ type: "api_key", key: "replacement-key" }]),
		).rejects.toMatchObject({ status: 400 });
		await client.replaceCredentials(provider, [{ type: "api_key", key: "replacement-key", origin: newOrigin }]);
		rows = store!.listAuthCredentials(provider);
		expect(rows.map(row => row.credential)).toEqual([{ type: "api_key", key: "replacement-key", origin: newOrigin }]);
	});

	test("broker keeps the explicit-origin requirement after restart without reusing the prior endpoint", async () => {
		const provider = "moved-restart";
		const oldBase = "https://old.moved.example.test/v1";
		const oldOrigin = "https://old.moved.example.test";
		const newBase = "https://new.moved.example.test/v1";
		const newOrigin = "https://new.moved.example.test";
		await storage!.set(provider, { type: "api_key", key: "legacy-moved" });
		const firstClient = new AuthBrokerClient({ url: handle!.url, token });
		expect(await firstClient.bindCredentialsToOrigin(provider, oldBase)).toEqual({ bound: 1 });
		await handle!.close();
		handle = undefined;
		storage!.close();
		storage = undefined;
		store!.close();
		store = undefined;

		const restartedStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const restartedStorage = new AuthStorage(restartedStore);
		try {
			await restartedStorage.reload();
			const restartedHandle = startAuthBroker({
				storage: restartedStorage,
				bind: "127.0.0.1:0",
				bearerTokens: [token],
				disableRefresher: true,
			});
			try {
				const client = new AuthBrokerClient({ url: restartedHandle.url, token });
				await expect(
					client.uploadCredential(provider, { type: "api_key", key: "post-restart-originless" }),
				).rejects.toMatchObject({ status: 400 });
				await client.uploadCredential(provider, {
					type: "api_key",
					key: "post-restart-explicit",
					origin: newOrigin,
				});
				expect(restartedStore.listAuthCredentials(provider).map(row => row.credential)).toEqual([
					{ type: "api_key", key: "legacy-moved", origin: oldOrigin },
					{ type: "api_key", key: "post-restart-explicit", origin: newOrigin },
				]);
				expect(await restartedStorage.getApiKey(provider, undefined, { baseUrl: newBase })).toBe(
					"post-restart-explicit",
				);
				expect(await restartedStorage.getApiKey(provider, undefined, { baseUrl: oldBase })).toBe("legacy-moved");
			} finally {
				await restartedHandle.close();
			}
		} finally {
			restartedStorage.close();
			restartedStore.close();
		}
	});

	test("broker origin guards and requirements canonicalize provider aliases", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const canonical = "openai-codex";
		const alias = "openai-codex-device";
		const oldOrigin = "https://old.codex.example.test";
		const newOrigin = "https://new.codex.example.test";
		await storage!.set(canonical, { type: "api_key", key: "codex-legacy" });

		const held = await client.bindCredentialsToOriginHeld(alias, `${oldOrigin}/v1`);
		expect(held.bound).toBe(1);
		expect(store!.listAuthCredentials(canonical).map(row => row.credential)).toEqual([
			{ type: "api_key", key: "codex-legacy", origin: oldOrigin },
		]);

		// The guard held for the alias blocks the canonical provider and the alias itself while active.
		await expect(
			client.replaceCredentials(canonical, [{ type: "api_key", key: "guard-bypass-canonical" }]),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			client.replaceCredentials(alias, [{ type: "api_key", key: "guard-bypass-alias" }]),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			client.uploadCredential(alias, { type: "api_key", key: "guard-bypass-upload" }),
		).rejects.toMatchObject({
			status: 409,
		});
		await expect(client.checkCredentialOriginGuard(canonical, `${oldOrigin}/v1`, held.guard)).resolves.toEqual({
			bound: 0,
		});
		await client.releaseCredentialOriginGuard(alias, held.guard);

		// After release, the durable origin requirement still applies across both names.
		for (const provider of [canonical, alias] as const) {
			await expect(
				client.replaceCredentials(provider, [{ type: "api_key", key: `originless-${provider}` }]),
			).rejects.toMatchObject({ status: 400 });
		}
		await expect(
			client.uploadCredential(alias, { type: "api_key", key: "originless-upload-alias" }),
		).rejects.toMatchObject({ status: 400 });

		await client.replaceCredentials(alias, [{ type: "api_key", key: "explicit-alias", origin: newOrigin }]);
		expect(store!.listAuthCredentials(canonical).map(row => row.credential)).toEqual([
			{ type: "api_key", key: "explicit-alias", origin: newOrigin },
		]);
		expect(store!.listAuthCredentials(alias)).toEqual([]);
	});

	test("broker origin binding never binds host-local local-inference keys even to loopback origins", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		for (const provider of ["vllm", "sglang"] as const) {
			const credential = { type: "api_key" as const, key: `${provider}-legacy-unbound` };
			await storage!.set(provider, credential);
			expect(await client.bindCredentialsToOrigin(provider, "http://127.0.0.1:8000/v1")).toEqual({ bound: 0 });
			expect(store!.listAuthCredentials(provider).map(row => row.credential)).toEqual([credential]);
		}
	});

	test("broker bind-origin rejects broker-local fallback scopes in a shared agent.db", async () => {
		const authority = "wire-authority";
		const provider = "wire-fallback-provider";
		const qualified = `${authority}:${provider}`;
		const localStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		try {
			const credential = { type: "api_key" as const, key: "local-fallback-key" };
			localStore.markBrokerLocalProvider(authority, provider);
			localStore.upsertAuthCredentialForProvider(qualified, credential);
			await storage!.reload();

			const client = new AuthBrokerClient({ url: handle!.url, token });
			const baseUrl = "https://moved.fallback.example.test/v1";
			await expect(client.bindCredentialsToOriginHeld(qualified, baseUrl)).rejects.toMatchObject({
				status: 400,
				message: expect.stringContaining("stored locally by a hybrid client"),
			});
			await expect(client.bindCredentialsToOrigin(qualified, baseUrl)).rejects.toMatchObject({ status: 400 });
			expect(localStore.listAuthCredentials(qualified).map(row => row.credential)).toEqual([credential]);
		} finally {
			localStore.close();
		}
	});

	test("credential import and upsert responses omit pre-existing legacy local-inference keys", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const legacyCases = [
			{
				provider: "vllm",
				credential: { type: "api_key" as const, key: "legacy-loopback-secret", origin: "http://127.0.0.1:8000" },
			},
			{
				provider: "sglang",
				credential: { type: "api_key" as const, key: "legacy-unbound-secret" },
			},
		];
		const routes = [
			{
				path: "/v1/credential",
				call: (provider: string, credential: { type: "api_key"; key: string; origin: string }) =>
					client.uploadCredential(provider, credential),
			},
			{
				path: "/v1/credential/if-absent",
				call: (provider: string, credential: { type: "api_key"; key: string; origin: string }) =>
					client.uploadCredentialIfAbsent(provider, credential),
			},
			{
				path: "/v1/credential/if-provider-empty",
				call: (provider: string, credential: { type: "api_key"; key: string; origin: string }) =>
					client.uploadCredentialIfProviderEmpty(provider, credential),
			},
		] as const;
		for (const { provider, credential } of legacyCases) {
			const fresh = {
				type: "api_key" as const,
				key: `remote-${provider}-secret`,
				origin: "https://models.example.test",
			};
			for (const route of routes) {
				await storage!.set(provider, credential);
				const called = await route.call(provider, fresh);
				expect(JSON.stringify(called)).not.toContain(credential.key);
				expect(
					called.entries.some(
						entry => entry.credential.type === "api_key" && entry.credential.key === credential.key,
					),
				).toBe(false);

				await storage!.set(provider, credential);
				const response = await fetch(`${handle!.url}${route.path}`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ provider, credential: fresh }),
				});
				expect(response.status).toBe(200);
				const body = await response.text();
				expect(body).not.toContain(credential.key);
			}
		}
	});

	test("head client rejects legacy broker snapshots that expose local-inference keys", async () => {
		const legacySnapshot = {
			generation: 3,
			generatedAt: 1,
			serverNowMs: 1,
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials: [
				{
					id: 1,
					provider: "vllm",
					credential: { type: "api_key", key: "local-secret", origin: "http://127.0.0.1:8000" },
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		const legacy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json(legacySnapshot),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${legacy.hostname}:${legacy.port}`, token });
			await expect(client.fetchSnapshot()).rejects.toThrow(/lacks local-inference credential isolation capability/);
		} finally {
			legacy.stop(true);
		}
	});

	test("head client rejects legacy stream snapshots that expose local-inference keys", async () => {
		const legacySnapshotEvent = {
			kind: "snapshot",
			generation: 3,
			generatedAt: 1,
			serverNowMs: 1,
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials: [
				{
					id: 1,
					provider: "sglang",
					credential: { type: "api_key", key: "local-secret", origin: "http://127.0.0.1:30000" },
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		const legacy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(`event: snapshot\ndata: ${JSON.stringify(legacySnapshotEvent)}\n\n`, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${legacy.hostname}:${legacy.port}`, token });
			const iter = client.openSnapshotStream();
			await expect(iter.next()).rejects.toThrow(/lacks local-inference credential isolation capability/);
			await iter.return(undefined).catch(() => {});
		} finally {
			legacy.stop(true);
		}
	});

	test("remote store filters legacy local-inference credentials from initial snapshots", async () => {
		const initialSnapshot = {
			generation: 1,
			generatedAt: 1,
			serverNowMs: 1,
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials: [
				{
					id: 1,
					provider: "vllm",
					credential: { type: "api_key" as const, key: "loopback", origin: "http://127.0.0.1:8000" },
					identityKey: null,
					rotatesInMs: null,
				},
				{
					id: 2,
					provider: "sglang",
					credential: { type: "api_key" as const, key: "unbound" },
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot,
			streamSnapshots: false,
			presentationPath: path.join(tempDir, "legacy-presentations.json"),
		});
		try {
			expect(remote.listAuthCredentials()).toEqual([]);
		} finally {
			remote.close();
		}
	});

	test("remote login rejects a loopback local-inference write without contacting the broker", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
			presentationPath: path.join(tempDir, "presentations.json"),
		});
		const remoteStorage = new AuthStorage(remote);
		const replace = vi.spyOn(client, "replaceCredentials");
		try {
			await remoteStorage.reload();
			await expect(
				remoteStorage.set("vllm", { type: "api_key", key: "local-secret", origin: "http://models.localhost:8000" }),
			).rejects.toThrow(/Loopback vllm API keys stay in client-local storage/);
			expect(replace).not.toHaveBeenCalled();
			expect(remoteStorage.get("vllm")).toBeUndefined();
			expect(store!.listAuthCredentials("vllm")).toEqual([]);
		} finally {
			remoteStorage.close();
			remote.close();
		}
	});

	test("SSE stream snapshots also omit *.localhost local-inference keys", async () => {
		await storage!.set("vllm", { type: "api_key", key: "vllm-local", origin: "http://models.localhost:8000" });
		await storage!.set("sglang", { type: "api_key", key: "sglang-local", origin: "http://models.localhost.:30000" });
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const controller = new AbortController();
		const iter = client.openSnapshotStream({ signal: controller.signal });
		try {
			const first = await iter.next();
			if (first.done) throw new Error("expected snapshot frame");
			expect(first.value.kind).toBe("snapshot");
			if (first.value.kind === "snapshot") {
				expect(first.value.credentials.map(entry => entry.provider)).toEqual(["anthropic"]);
			}
			const shared = { type: "api_key" as const, key: "shared-remote", origin: "https://models.example.test" };
			await storage!.set("vllm", shared);
			const next = await nextMatching(
				iter,
				event =>
					event.kind === "snapshot" &&
					event.credentials.some(
						entry =>
							entry.provider === "vllm" &&
							entry.credential.type === "api_key" &&
							entry.credential.key === shared.key,
					),
			);
			if (next.kind !== "snapshot") throw new Error("expected snapshot frame");
			expect(next.credentials.some(entry => entry.provider === "sglang")).toBe(false);
		} finally {
			controller.abort();
			await iter.return(undefined).catch(() => {});
		}
	});

	test("GET /v1/healthz returns ok without auth", async () => {
		const res = await fetch(`${handle!.url}/v1/healthz`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { ok: boolean };
		expect(body.ok).toBe(true);
	});

	test("GET /v1/credentials/metadata is authenticated, strict, redacted, and generation-aware", async () => {
		const unauthorized = await fetch(`${handle!.url}/v1/credentials/metadata`);
		expect(unauthorized.status).toBe(401);

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const metadata = await client.fetchCredentialMetadata();
		expect(metadata.generation).toBe(storage!.getGeneration());
		expect(metadata.generatedAt).toBeGreaterThan(0);
		expect(metadata.credentials).toHaveLength(1);
		expect(metadata.credentials[0]).toEqual({
			id: expect.any(Number),
			provider: "anthropic",
			type: "oauth",
			identity: "a@example.com",
			disabledCause: null,
		});
		expect(Object.keys(metadata.credentials[0] ?? {}).sort()).toEqual([
			"disabledCause",
			"id",
			"identity",
			"provider",
			"type",
		]);
		const raw = JSON.stringify(metadata);
		expect(raw).not.toContain("access-a");
		expect(raw).not.toContain("refresh-a");
		expect(raw).not.toContain("key");

		storage!.upsertCredential("kagi", { type: "api_key", key: "api-key-secret" });
		const withApiKey = await client.fetchCredentialMetadata();
		expect(withApiKey.credentials.find(record => record.provider === "kagi")).toEqual({
			id: expect.any(Number),
			provider: "kagi",
			type: "api_key",
			identity: null,
			disabledCause: null,
		});
		expect(JSON.stringify(withApiKey)).not.toContain("api-key-secret");

		storage!.disableCredentialById(metadata.credentials[0]!.id, "secret disabled reason");
		const disabled = await client.fetchCredentialMetadata();
		expect(disabled.credentials[0]).toMatchObject({
			id: metadata.credentials[0]!.id,
			disabledCause: "disabled via auth-broker",
		});
		expect(disabled.generation).toBeGreaterThan(metadata.generation);
	});

	test("metadata wire schema rejects extra secret-bearing record fields", async () => {
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({
					generation: 1,
					generatedAt: Date.now(),
					credentials: [
						{
							id: 1,
							provider: "anthropic",
							type: "oauth",
							identity: null,
							disabledCause: null,
							access: "secret",
						},
					],
				}),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			await expect(client.fetchCredentialMetadata()).rejects.toThrow(/schema validation/);
		} finally {
			dummy.stop(true);
		}
	});

	test("GET /v1/snapshot requires bearer and redacts refresh tokens", async () => {
		const unauthorized = await fetch(`${handle!.url}/v1/snapshot`);
		expect(unauthorized.status).toBe(401);

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const snapshotResult = await client.fetchSnapshot();
		if (snapshotResult.status !== 200) throw new Error("expected snapshot");
		const snapshot = snapshotResult.snapshot;
		expect(snapshot.credentials).toHaveLength(1);
		const entry = snapshot.credentials[0];
		expect(entry.provider).toBe("anthropic");
		expect(entry.credential.type).toBe("oauth");
		if (entry.credential.type === "oauth") {
			expect(entry.credential.access).toBe("access-a");
			// Refresh token is replaced with the wire sentinel — clients never see it.
			expect(entry.credential.refresh).toBe(REMOTE_REFRESH_SENTINEL);
		}
		expect(entry.revision).toBe(1);
	});

	test("snapshot client accepts omitted revisions and rejects malformed revisions", async () => {
		const snapshot = {
			generation: 1,
			generatedAt: Date.now(),
			serverNowMs: Date.now(),
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials: [
				{
					id: 1,
					provider: "anthropic",
					credential: {
						type: "oauth",
						access: "access-a",
						refresh: REMOTE_REFRESH_SENTINEL,
						expires: Date.now() + 60_000,
					},
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		let malformed = false;
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json(
					malformed ? { ...snapshot, credentials: [{ ...snapshot.credentials[0], revision: 1.5 }] } : snapshot,
				),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			const accepted = await client.fetchSnapshot();
			expect(accepted.status).toBe(200);
			if (accepted.status === 200) expect(accepted.snapshot.credentials[0]?.revision).toBeUndefined();
			malformed = true;
			await expect(client.fetchSnapshot()).rejects.toThrow(/schema validation/);
		} finally {
			dummy.stop(true);
		}
	});

	test("broker refresh posts the real secret only to the stored MCP token endpoint and preserves binding", async () => {
		let requestBody = "";
		const tokenServer = Bun.serve({
			port: 0,
			async fetch(request) {
				requestBody = await request.text();
				return Response.json({
					access_token: "rotated-access",
					refresh_token: "rotated-refresh",
					expires_in: 3600,
				});
			},
		});
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const provider = "mcp_oauth_remote";
		const mcpBinding = {
			resourceOrigin: "https://mcp.example",
			tokenEndpoint: tokenServer.url.href,
		};

		let clientStorage: AuthStorage | undefined;
		let streamIterator: AsyncIterator<SnapshotStreamEvent> | undefined;
		try {
			const uploaded = await client.uploadCredential(provider, {
				type: "oauth",
				access: "old-access",
				refresh: "broker-refresh-secret",
				expires: Date.now() - 1,
				mcpBinding,
			});
			const id = uploaded.entries[0]?.id;
			if (id === undefined) throw new Error("expected uploaded credential");
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("expected snapshot");
			const remoteStore = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot });
			clientStorage = new AuthStorage(remoteStore);
			await clientStorage.reload();
			const expected = clientStorage.get(provider);
			if (expected?.type !== "oauth") throw new Error("expected remote OAuth credential");
			streamIterator = client.openSnapshotStream()[Symbol.asyncIterator]();
			await streamIterator.next();

			const refreshed = await clientStorage.forceRefreshOAuthCredential(provider, expected, {
				clientId: "remote-client",
				clientSecret: "REMOTE_CLIENT_SECRET",
			});
			expect(requestBody).toContain("refresh_token=broker-refresh-secret");
			expect(requestBody).not.toContain(REMOTE_REFRESH_SENTINEL);
			expect(requestBody).toContain("client_id=remote-client");
			expect(requestBody).toContain("client_secret=REMOTE_CLIENT_SECRET");
			expect(refreshed).toMatchObject({
				type: "oauth",
				access: "rotated-access",
				refresh: REMOTE_REFRESH_SENTINEL,
				mcpBinding,
			});
			const delta = await streamIterator.next();
			expect(delta.done).toBe(false);
			expect(JSON.stringify(delta.value)).not.toContain("REMOTE_CLIENT_SECRET");

			const snapshot = await client.fetchSnapshot();
			if (snapshot.status !== 200) throw new Error("expected snapshot");
			expect(snapshot.snapshot.credentials.find(entry => entry.id === id)?.credential).toMatchObject({
				access: "rotated-access",
				mcpBinding,
			});
			expect(JSON.stringify(snapshot.snapshot)).not.toContain("REMOTE_CLIENT_SECRET");
			expect(store!.listAuthCredentials(provider)[0]?.credential).toMatchObject({
				access: "rotated-access",
				refresh: "rotated-refresh",
				mcpBinding,
			});
		} finally {
			await streamIterator?.return?.();
			clientStorage?.close();
			await tokenServer.stop(true);
		}
	});

	test("a persisted legacy cleartext MCP binding keeps the snapshot decodable and is refused on use", async () => {
		const legacyProvider = "mcp_oauth_legacy";
		store!.replaceAuthCredentialsForProvider(legacyProvider, [
			{
				type: "oauth",
				access: "legacy-access",
				refresh: "legacy-refresh",
				expires: Date.now() + 3_600_000,
				mcpBinding: { resourceOrigin: "https://legacy.example", tokenEndpoint: "http://192.0.0.9/token" },
			},
		]);
		const legacyId = store!.listAuthCredentials(legacyProvider)[0]?.id;
		if (legacyId === undefined) throw new Error("expected persisted legacy credential");
		await storage!.reload();

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected the mixed snapshot to decode");
		expect(snapshot.snapshot.credentials.map(entry => entry.provider).sort()).toEqual(["anthropic", legacyProvider]);

		const remoteStore = new RemoteAuthCredentialStore({ client, initialSnapshot: snapshot.snapshot });
		const remoteStorage = new AuthStorage(remoteStore);
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		try {
			await remoteStorage.reload();
			expect(remoteStorage.get("anthropic")?.type).toBe("oauth");
			const legacy = remoteStorage.get(legacyProvider);
			if (legacy?.type !== "oauth") throw new Error("expected legacy OAuth credential");

			// The client refuses to dial before it even reaches the broker.
			await expect(
				remoteStorage.forceRefreshOAuthCredential(legacyProvider, legacy, {
					clientId: "legacy-client",
					clientSecret: "LEGACY_CLIENT_SECRET",
				}),
			).rejects.toThrow(/cleartext HTTP is loopback-only/);
			expect(remoteStorage.get("anthropic")?.type).toBe("oauth");

			// The broker holding the row refuses the same refresh on its own side.
			const refused = await fetch(`${handle!.url}/v1/credential/${legacyId}/refresh`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ clientId: "legacy-client", clientSecret: "LEGACY_CLIENT_SECRET" }),
			});
			expect(refused.status).toBe(500);
			const body = await refused.text();
			expect(body).toContain("cleartext HTTP is loopback-only");
			expect(body).not.toContain("LEGACY_CLIENT_SECRET");

			// An unrelated update still lands, and the mixed snapshot still decodes afterwards.
			await remoteStorage.set("test_api_key", { type: "api_key", key: "sk-remote" });
			expect(remoteStorage.get("test_api_key")).toEqual({ type: "api_key", key: "sk-remote" });
			const afterUpdate = await client.fetchSnapshot();
			if (afterUpdate.status !== 200) throw new Error("expected the post-update snapshot to decode");
			expect(afterUpdate.snapshot.credentials.map(entry => entry.provider)).toEqual(
				expect.arrayContaining(["test_api_key", legacyProvider]),
			);

			// Neither side ever dialed the insecure token endpoint.
			const dialed = fetchSpy.mock.calls.map(([input]) =>
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			);
			expect(dialed.filter(href => href.includes("192.0.0.9"))).toEqual([]);
		} finally {
			fetchSpy.mockRestore();
			remoteStorage.close();
		}
	});

	test("GET /v1/snapshot rejects legacy conditional revalidation across restarts", async () => {
		const res = await fetch(`${handle!.url}/v1/snapshot`, {
			headers: { Authorization: `Bearer ${token}`, "X-GJC-Auth-Broker-Epoch": "1" },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			epoch?: string;
			generation: number;
			serverNowMs: number;
			refresher: { enabled: boolean };
		};
		expect(body.epoch).toBeTruthy();
		expect(res.headers.get("etag")).toBe(`"${body.epoch}:${body.generation}"`);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(body.generation).toBeGreaterThan(0);
		expect(body.serverNowMs).toBeGreaterThan(0);
		expect(body.refresher.enabled).toBe(false);
		const legacy = await fetch(`${handle!.url}/v1/snapshot`, {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(legacy.status).toBe(200);
		const legacyBody = (await legacy.json()) as { epoch?: string; generation: number };
		expect(legacyBody.epoch).toBeUndefined();
		expect(legacy.headers.get("etag")).toBe(`"${legacyBody.generation}"`);
		const legacyUnchanged = await fetch(`${handle!.url}/v1/snapshot?wait=10`, {
			headers: {
				Authorization: `Bearer ${token}`,
				"If-None-Match": `"${legacyBody.generation}"`,
			},
		});
		expect(legacyUnchanged.status).toBe(200);
		const legacyRefreshBody = (await legacyUnchanged.json()) as { generation: number };
		expect(legacyRefreshBody.generation).toBe(legacyBody.generation);

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const unchanged = await client.fetchSnapshot({
			ifEpoch: body.epoch,
			ifGenerationGt: body.generation,
			waitMs: 10,
		});
		expect(unchanged.status).toBe(304);
		if (unchanged.status !== 304) throw new Error("expected unchanged snapshot");
		expect(unchanged.generation).toBe(body.generation);
		expect(unchanged.epoch).toBe(body.epoch);

		const restarted = await client.fetchSnapshot({
			ifEpoch: "restarted-epoch",
			ifGenerationGt: body.generation,
			waitMs: 10,
		});
		expect(restarted.status).toBe(200);
	});

	test("snapshot incarnation is negotiated independently of the epoch header", async () => {
		const epochOnly = await fetch(`${handle!.url}/v1/snapshot`, {
			headers: { Authorization: `Bearer ${token}`, "X-GJC-Auth-Broker-Epoch": "1" },
		});
		expect(epochOnly.status).toBe(200);
		const epochBody = (await epochOnly.json()) as Record<string, unknown>;
		expect(epochBody.epoch).toBeTruthy();
		expect(Object.hasOwn(epochBody, "incarnation")).toBe(false);
		expect(Object.keys(epochBody).sort()).toEqual([
			"credentials",
			"epoch",
			"generatedAt",
			"generation",
			"refresher",
			"serverNowMs",
		]);

		const negotiated = await fetch(`${handle!.url}/v1/snapshot`, {
			headers: {
				Authorization: `Bearer ${token}`,
				"X-GJC-Auth-Broker-Epoch": "1",
				[AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER]: AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
			},
		});
		expect(negotiated.status).toBe(200);
		const negotiatedBody = (await negotiated.json()) as { incarnation?: string };
		expect(negotiatedBody.incarnation).toBe(storage!.getOrCreateBrokerIncarnation());

		const readFirstEvent = async (headers: Record<string, string>): Promise<Record<string, unknown>> => {
			const response = await fetch(`${handle!.url}/v1/snapshot/stream`, {
				headers: { Authorization: `Bearer ${token}`, ...headers },
			});
			expect(response.status).toBe(200);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("missing snapshot stream body");
			const decoder = new TextDecoder();
			let text = "";
			try {
				while (!text.includes("\n\n")) {
					const { done, value } = await reader.read();
					if (done) break;
					text += decoder.decode(value, { stream: true });
				}
			} finally {
				await reader.cancel();
			}
			const dataLine = text.split("\n").find(line => line.startsWith("data: "));
			if (!dataLine) throw new Error("missing snapshot stream data frame");
			return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
		};

		const epochStream = await readFirstEvent({ "X-GJC-Auth-Broker-Epoch": "1" });
		expect(epochStream.kind).toBe("snapshot");
		expect(Object.hasOwn(epochStream, "incarnation")).toBe(false);
		const negotiatedStream = await readFirstEvent({
			"X-GJC-Auth-Broker-Epoch": "1",
			[AUTH_BROKER_SNAPSHOT_INCARNATION_HEADER]: AUTH_BROKER_SNAPSHOT_INCARNATION_VERSION,
		});
		expect(negotiatedStream.kind).toBe("snapshot");
		expect(negotiatedStream.incarnation).toBe(storage!.getOrCreateBrokerIncarnation());
	});

	test("GET /v1/snapshot long-poll wakes when generation changes", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected snapshot");

		const pending = client.fetchSnapshot({
			ifEpoch: initial.snapshot.epoch,
			ifGenerationGt: initial.generation,
			waitMs: 1000,
		});
		setTimeout(() => {
			storage!.upsertCredential("anthropic", mintOAuthCredential("b", Date.now() + 120_000));
		}, 10);

		const changed = await pending;
		expect(changed.status).toBe(200);
		if (changed.status !== 200) throw new Error("expected changed snapshot");
		expect(changed.generation).toBeGreaterThan(initial.generation);
		expect(
			changed.snapshot.credentials.some(
				entry => entry.credential.type === "oauth" && entry.credential.access === "access-b",
			),
		).toBe(true);
	});

	test("POST /v1/credential/:id/refresh forces a refresh and persists the new credential", async () => {
		const refreshed = {
			access: "access-rotated",
			refresh: "refresh-rotated",
			expires: Date.now() + 120_000,
			accountId: "account-a",
			email: "a@example.com",
		};
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(refreshed);

		const initialResult = await new AuthBrokerClient({ url: handle!.url, token }).fetchSnapshot();
		if (initialResult.status !== 200) throw new Error("expected snapshot");
		const id = initialResult.snapshot.credentials[0].id;

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const result = await client.refreshCredential(id);
		expect(result.entry.id).toBe(id);
		expect(result.entry.revision).toBe(2);
		if (result.entry.credential.type === "oauth") {
			expect(result.entry.credential.access).toBe("access-rotated");
			expect(result.entry.credential.refresh).toBe(REMOTE_REFRESH_SENTINEL);
		}

		// Underlying SQLite row was updated with the *real* refresh token (no sentinel).
		const persisted = store!.getOAuth("anthropic");
		expect(persisted?.access).toBe("access-rotated");
		expect(persisted?.refresh).toBe("refresh-rotated");
	});

	test("POST /v1/credential/:id/disable soft-deletes the credential and surfaces 404 thereafter", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const initialResult = await client.fetchSnapshot();
		if (initialResult.status !== 200) throw new Error("expected snapshot");
		const id = initialResult.snapshot.credentials[0].id;

		const result = await client.disableCredential(id, "revoked by user");
		expect(result.ok).toBe(true);

		const afterResult = await client.fetchSnapshot();
		if (afterResult.status !== 200) throw new Error("expected snapshot");
		expect(afterResult.snapshot.credentials).toHaveLength(0);

		await expect(client.refreshCredential(id)).rejects.toThrow();
	});

	test("POST /v1/credential/:id/disable answers 500, not 200 or 404, when the broker store cannot write", async () => {
		const dbPath = path.join(tempDir, "read-only-broker.db");
		const db = new Database(dbPath);
		const localStore = new SqliteAuthCredentialStore(db);
		localStore.saveOAuth("anthropic", mintOAuthCredential("ro", Date.now() + 60_000));
		const localStorage = new AuthStorage(localStore);
		await localStorage.reload();
		const disabledEvents: string[] = [];
		localStorage.onCredentialDisabled(event => {
			disabledEvents.push(event.disabledCause);
		});
		const localToken = "read-only-bearer";
		const localHandle = startAuthBroker({
			storage: localStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [localToken],
			disableRefresher: true,
		});
		try {
			const [entry] = localStorage.exportSnapshot().credentials;
			if (!entry) throw new Error("expected credential");
			expect(typeof entry.revision).toBe("number");
			db.run("PRAGMA query_only = ON");
			const disable = (body: Record<string, unknown>) =>
				fetch(`${localHandle.url}/v1/credential/${entry.id}/disable`, {
					method: "POST",
					headers: { Authorization: `Bearer ${localToken}`, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});

			const plain = await disable({ cause: "revoked by user" });
			expect(plain.status).toBe(500);
			const revisioned = await disable({ cause: "revoked by user", expectedRevision: entry.revision });
			expect(revisioned.status).toBe(500);

			expect(disabledEvents).toEqual([]);
			expect(localStorage.exportSnapshot().credentials.map(row => row.id)).toEqual([entry.id]);
			expect(localStore.listAuthCredentials("anthropic").map(row => row.id)).toEqual([entry.id]);
		} finally {
			await localHandle.close();
			localStorage.close();
			localStore.close();
		}
	});

	test("Unknown route returns 404", async () => {
		const res = await fetch(`${handle!.url}/v1/nope`, {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(404);
	});

	test("GET /v1/snapshot/stream requires bearer", async () => {
		const res = await fetch(`${handle!.url}/v1/snapshot/stream`);
		expect(res.status).toBe(401);
	});

	test("SSE stream emits complete snapshots for credential updates", async () => {
		const client = new AuthBrokerClient({ url: handle!.url, token });
		const controller = new AbortController();
		const iter = client.openSnapshotStream({ signal: controller.signal });
		try {
			const first = await iter.next();
			if (first.done) throw new Error("expected snapshot frame");
			expect(first.value.kind).toBe("snapshot");
			if (first.value.kind === "snapshot") {
				expect(first.value.credentials).toHaveLength(1);
				expect(first.value.credentials[0].provider).toBe("anthropic");
			}

			storage!.upsertCredential("anthropic", mintOAuthCredential("b", Date.now() + 120_000));

			const next = await nextMatching(
				iter,
				event =>
					event.kind === "snapshot" &&
					event.credentials.some(
						entry => entry.credential.type === "oauth" && entry.credential.access === "access-b",
					),
			);
			if (next.kind !== "snapshot") throw new Error("expected snapshot frame");
			const updated = next.credentials.find(
				entry => entry.credential.type === "oauth" && entry.credential.access === "access-b",
			);
			expect(updated?.provider).toBe("anthropic");
			expect(updated?.credential.type).toBe("oauth");
			if (updated?.credential.type === "oauth") {
				expect(updated.credential.access).toBe("access-b");
				expect(updated.credential.refresh).toBe(REMOTE_REFRESH_SENTINEL);
			}
		} finally {
			controller.abort();
			await iter.return(undefined).catch(() => {});
		}
	});

	test("SSE stream pushes a complete snapshot on refresh", async () => {
		const refreshed = {
			access: "access-rotated",
			refresh: "refresh-rotated",
			expires: Date.now() + 120_000,
			accountId: "account-a",
			email: "a@example.com",
		};
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(refreshed);

		const initialSnapshot = await new AuthBrokerClient({ url: handle!.url, token }).fetchSnapshot();
		if (initialSnapshot.status !== 200) throw new Error("expected snapshot");
		const id = initialSnapshot.snapshot.credentials[0].id;

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const controller = new AbortController();
		const iter = client.openSnapshotStream({ signal: controller.signal });
		try {
			const first = await iter.next();
			if (first.done) throw new Error("expected snapshot frame");

			await storage!.refreshCredentialById(id);

			const next = await nextMatching(
				iter,
				event =>
					event.kind === "snapshot" &&
					event.credentials.some(
						entry =>
							entry.id === id &&
							entry.credential.type === "oauth" &&
							entry.credential.access === "access-rotated",
					),
			);
			if (next.kind !== "snapshot") throw new Error("expected snapshot frame");
			const updated = next.credentials.find(entry => entry.id === id);
			if (!updated) throw new Error("expected credential");
			if (updated.credential.type !== "oauth") throw new Error("expected oauth credential");
			expect(updated.credential.access).toBe("access-rotated");
			expect(updated.credential.refresh).toBe(REMOTE_REFRESH_SENTINEL);
		} finally {
			controller.abort();
			await iter.return(undefined).catch(() => {});
		}
	});

	test("SSE stream pushes a complete snapshot on disable", async () => {
		const initialSnapshot = await new AuthBrokerClient({ url: handle!.url, token }).fetchSnapshot();
		if (initialSnapshot.status !== 200) throw new Error("expected snapshot");
		const id = initialSnapshot.snapshot.credentials[0].id;

		const client = new AuthBrokerClient({ url: handle!.url, token });
		const controller = new AbortController();
		const iter = client.openSnapshotStream({ signal: controller.signal });
		try {
			const first = await iter.next();
			if (first.done) throw new Error("expected snapshot frame");

			const disabled = storage!.disableCredentialById(id, "revoked by test");
			expect(disabled).toBe(true);

			const next = await nextMatching(
				iter,
				event => event.kind === "snapshot" && !event.credentials.some(entry => entry.id === id),
			);
			if (next.kind !== "snapshot") throw new Error("expected snapshot frame");
			expect(next.credentials.some(entry => entry.id === id)).toBe(false);
		} finally {
			controller.abort();
			await iter.return(undefined).catch(() => {});
		}
	});

	test("SSE stream keepalive comment arrives on cadence", async () => {
		const localStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "keepalive.db"));
		localStore.saveOAuth("anthropic", mintOAuthCredential("k", Date.now() + 60_000));
		const localStorage = new AuthStorage(localStore);
		await localStorage.reload();
		const localToken = "keepalive-bearer";
		const localHandle = startAuthBroker({
			storage: localStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [localToken],
			disableRefresher: true,
			streamKeepaliveMs: 25,
		});
		const controller = new AbortController();
		try {
			const res = await fetch(`${localHandle.url}/v1/snapshot/stream`, {
				headers: { Authorization: `Bearer ${localToken}`, Accept: "text/event-stream" },
				signal: controller.signal,
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
			expect(res.body).not.toBeNull();
			const reader = (res.body as ReadableStream<Uint8Array>).getReader();
			const decoder = new TextDecoder();
			const deadline = Date.now() + 1_000;
			let seenKeepalive = false;
			let buffer = "";
			try {
				while (Date.now() < deadline) {
					const { value, done } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					if (buffer.includes(": keepalive\n\n")) {
						seenKeepalive = true;
						break;
					}
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
			expect(seenKeepalive).toBe(true);
		} finally {
			controller.abort();
			await localHandle.close();
			localStorage.close();
			localStore.close();
		}
	});

	test("openSnapshotStream throws AuthBrokerStreamUnsupportedError on 404", async () => {
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("Not Found", { status: 404 }),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			const iter = client.openSnapshotStream();
			await expect(iter.next()).rejects.toBeInstanceOf(AuthBrokerStreamUnsupportedError);
		} finally {
			dummy.stop(true);
		}
	});

	test("fetchCredentialMetadata preserves 404 unsupported compatibility", async () => {
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("Not Found", { status: 404 }),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			await expect(client.fetchCredentialMetadata()).rejects.toBeInstanceOf(
				AuthBrokerCredentialMetadataUnsupportedError,
			);
		} finally {
			dummy.stop(true);
		}
	});

	test("openSnapshotStream rejects 200 responses that are not SSE", async () => {
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			const iter = client.openSnapshotStream();
			await expect(iter.next()).rejects.toThrow(/non-SSE/);
		} finally {
			dummy.stop(true);
		}
	});

	test("openSnapshotStream rejects SSE responses without an initial snapshot", async () => {
		const dummy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(": keepalive\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } }),
		});
		try {
			const client = new AuthBrokerClient({ url: `http://${dummy.hostname}:${dummy.port}`, token });
			const iter = client.openSnapshotStream();
			await expect(iter.next()).rejects.toThrow(/initial snapshot/);
		} finally {
			dummy.stop(true);
		}
	});
});

async function nextMatching(
	iter: AsyncGenerator<SnapshotStreamEvent>,
	predicate: (event: SnapshotStreamEvent) => boolean,
	timeoutMs = 2_000,
): Promise<SnapshotStreamEvent> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error("nextMatching timeout");
		const timer = Promise.withResolvers<never>();
		const handle = setTimeout(() => timer.reject(new Error("nextMatching timeout")), remaining);
		try {
			const res = await Promise.race([iter.next(), timer.promise]);
			if (res.done) throw new Error("stream ended before predicate satisfied");
			if (predicate(res.value)) return res.value;
		} finally {
			clearTimeout(handle);
		}
	}
}
