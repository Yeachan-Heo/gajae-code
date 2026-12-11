import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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

const AUTHORITY = "r11-authority";
const PROVIDER = "anthropic";
const qualified = `${AUTHORITY}:${PROVIDER}`;
const oauth = (accountId: string, organizationId = "org-a") => ({
	type: "oauth" as const,
	accountId,
	organizationId,
	email: "person@example.com",
	access: `access-${accountId}`,
	refresh: `refresh-${accountId}`,
	expires: Date.now() + 3_600_000,
});

describe("R11 hybrid identity, inventory and disable contracts", () => {
	let dir: string;
	let local: SqliteAuthCredentialStore;
	let peer: SqliteAuthCredentialStore;
	let brokerStorage: AuthStorage;
	let remote: RemoteAuthCredentialStore;
	let server: AuthBrokerServerHandle;
	let hybrid: HybridAuthCredentialStore;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "r11-hybrid-"));
		local = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
		peer = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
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
		hybrid = new HybridAuthCredentialStore({ broker: remote, local, brokerAuthority: AUTHORITY });
	});

	afterEach(async () => {
		remote.close();
		local.close();
		peer.close();
		await server.close();
		brokerStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	for (const provider of ["anthropic", "openai-codex"]) {
		for (const operation of ["upsert", "replace", "ifAbsent"] as const) {
			test(`F3 ${provider} ${operation} preserves email identity under authority scoping`, async () => {
				const scoped = `${AUTHORITY}:${provider}`;
				// Seed the old account-first identity before adding its routing marker.
				const [original] = local.upsertAuthCredentialForProvider(scoped, oauth("old-account"));
				local.markBrokerLocalProvider(AUTHORITY, provider);
				local.markBrokerLocalProvider("other-authority", provider);
				local.upsertAuthCredentialForProvider(`other-authority:${provider}`, oauth("other-account"));
				const updated = oauth("new-account");
				const rows =
					operation === "upsert"
						? await hybrid.upsertAuthCredentialRemote(provider, updated)
						: operation === "replace"
							? await hybrid.replaceAuthCredentialsRemote(provider, [updated])
							: (await hybrid.upsertAuthCredentialRemoteIfAbsent!(provider, updated)).entries;
				expect(rows).toHaveLength(1);
				expect(rows[0]?.id).toBe(-original!.id);
				expect(rows[0]?.credential).toEqual(updated);
				expect(local.listAuthCredentials(`other-authority:${provider}`)[0]?.credential).toMatchObject({
					accountId: "other-account",
				});
				await hybrid.upsertAuthCredentialRemote(provider, oauth("new-account", "org-b"));
				expect(hybrid.listAuthCredentials(provider)).toHaveLength(2);
			});
		}
	}

	for (const read of ["inventory", "targets"] as const) {
		for (const scoped of [true, false]) {
			test(`F5 ${read} scoped=${scoped} observes peer routing additions and removals`, () => {
				const list = () =>
					read === "inventory"
						? hybrid.listCredentialInventory(scoped ? PROVIDER : undefined)
						: hybrid.listCredentialRemovalTargets(scoped ? PROVIDER : undefined);
				expect(list()).toEqual([]);
				peer.markBrokerLocalProvider(AUTHORITY, PROVIDER);
				const [row] = peer.upsertAuthCredentialForProvider(qualified, oauth("first"));
				expect(list().map(row => row.id)).toEqual([-row!.id]);
				// Keep the physical row to prove reads obey the durable routing decision, not cached state.
				peer.unmarkBrokerLocalProvider(AUTHORITY, PROVIDER);
				expect(list()).toEqual([]);
			});
		}
	}

	for (const method of ["matches", "revision", "remote", "remoteRevision"] as const) {
		const disable = (id: number, revision: number, data: string) =>
			method === "matches"
				? hybrid.tryDisableAuthCredentialIfMatches(id, data, "invalid_grant")
				: method === "revision"
					? hybrid.tryDisableAuthCredentialIfRevision!(id, revision, "invalid_grant")
					: hybrid.disableAuthCredentialRemote!(
							id,
							"invalid_grant",
							undefined,
							method === "remoteRevision" ? revision : undefined,
						);

		test(`F7 ${method} disables the last local row and sends the next login to the broker`, async () => {
			peer.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			const value = oauth("first");
			const [row] = peer.upsertAuthCredentialForProvider(qualified, value);
			const { type: _type, ...data } = value;
			expect(await disable(-row!.id, row!.revision!, JSON.stringify(data))).toBe(true);
			expect(peer.listBrokerLocalProviders(AUTHORITY)).toEqual([]);
			expect(peer.listCredentialInventory(qualified)[0]?.disabled).toBe(true);
			const next = await hybrid.upsertAuthCredentialRemote(PROVIDER, oauth("second"));
			expect(next[0]?.id).toBeGreaterThan(0);
		});

		test(`F7 ${method} keeps routing with a sibling and refuses pending revocations`, async () => {
			peer.markBrokerLocalProvider(AUTHORITY, PROVIDER);
			const first = oauth("first");
			const [row] = peer.upsertAuthCredentialForProvider(qualified, first);
			peer.upsertAuthCredentialForProvider(qualified, oauth("sibling", "org-b"));
			const { type: _type, ...data } = first;
			peer.writePendingRevocation(AUTHORITY, PROVIDER, 99);
			await expect(
				Promise.resolve().then(() => disable(-row!.id, row!.revision!, JSON.stringify(data))),
			).rejects.toThrow("pending credential revocation");
			expect(peer.listAuthCredentials(qualified)).toHaveLength(2);
			peer.deletePendingRevocation(AUTHORITY, PROVIDER, 99);
			expect(await disable(-row!.id, row!.revision!, JSON.stringify(data))).toBe(true);
			expect(peer.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
		});

		if (method !== "remote")
			test(`F7 ${method} stale disable preserves a concurrent replacement`, async () => {
				peer.markBrokerLocalProvider(AUTHORITY, PROVIDER);
				const first = oauth("first");
				const [row] = peer.upsertAuthCredentialForProvider(qualified, first);
				const replacement = oauth("second");
				peer.updateAuthCredential(row!.id, replacement);
				const { type: _type, ...data } = first;
				expect(await disable(-row!.id, row!.revision!, JSON.stringify(data))).toBe(false);
				expect(peer.listBrokerLocalProviders(AUTHORITY)).toEqual([PROVIDER]);
				expect(peer.listAuthCredentials(qualified)[0]?.credential).toEqual(replacement);
			});
	}
});
