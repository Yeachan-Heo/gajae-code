import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as logger from "@gajae-code/utils/logger";
import { AuthBrokerError } from "../src/auth-broker/client";
import {
	type AuthCredentialStore,
	AuthStorage,
	type CredentialDisabledEvent,
	readBrokerErrorBody,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";
import * as oauthUtils from "../src/utils/oauth";
import { withEnv } from "./helpers";

const SUPPRESS_ANTHROPIC_ENV = {
	ANTHROPIC_API_KEY: undefined,
	ANTHROPIC_OAUTH_TOKEN: undefined,
} as const;

function sqliteBusyError(): Error & { code: "SQLITE_BUSY" } {
	return Object.assign(new Error("SQLITE_BUSY"), { code: "SQLITE_BUSY" as const });
}

describe("AuthStorage OAuth refresh race", () => {
	let tempDir = "";
	let store: AuthCredentialStore | null = null;
	let authStorage: AuthStorage | null = null;
	let events: CredentialDisabledEvent[] = [];

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-oauth-race-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		events = [];
		authStorage = new AuthStorage(store, {
			onCredentialDisabled: event => {
				events.push(event);
			},
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		oauthUtils.unregisterOAuthProviders("auth-storage-oauth-refresh-race-test");
		store?.close();
		store = null;
		authStorage = null;
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	test("does not disable a credential another process already rotated", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Seed the shared DB with one expired OAuth credential; this simulates the
		// state two cooperating gjc processes both load from the persisted row.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const storedBefore = store.listAuthCredentials("anthropic");
		expect(storedBefore).toHaveLength(1);
		const credentialId = storedBefore[0]!.id;

		// Simulate the peer's successful refresh: another process called the real
		// `#replaceCredentialAt` path, which rotates the row in place via
		// updateAuthCredential. The in-memory snapshot we hold is now stale.
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "fresh-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() + 60 * 60_000,
		});

		// Mock mirrors Anthropic: only the stale refresh token is rejected, because
		// real rotation invalidates the previous refresh token on use.
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (credential?.refresh === "stale-refresh") {
				throw new Error(
					'HTTP 400 invalid_grant {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
				);
			}
			return { newCredentials: credential!, apiKey: credential!.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-race");

			// We should have picked up the rotated credential instead of disabling
			// the row that the peer just updated.
			expect(apiKey).toBe("fresh-access-from-peer");
			expect(events).toHaveLength(0);
			expect(authStorage!.list()).toContain("anthropic");

			// The row must still be active in storage; before the fix it would be
			// soft-deleted with disabled_cause set to the invalid_grant error.
			const stored = store!.listAuthCredentials("anthropic");
			expect(stored).toHaveLength(1);
			expect(stored[0]?.id).toBe(credentialId);
			expect(stored[0]?.credential.type).toBe("oauth");
			if (stored[0]?.credential.type === "oauth") {
				expect(stored[0].credential.refresh).toBe("fresh-refresh-from-peer");
			}
		});
	});

	test.each([
		false,
		true,
	])("redacts rejected access and attempted refresh tokens when disabling fails (peer rotation: %s)", async peerRotation => {
		if (!authStorage || !store) throw new Error("test setup failed");
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "secret-access", refresh: "secret-refresh", expires: Date.now() + 3_600_000 },
		]);
		if (peerRotation) {
			const sharedStore = store;
			const claim = sharedStore.claimOAuthRefreshLease!.bind(sharedStore);
			vi.spyOn(sharedStore, "claimOAuthRefreshLease").mockImplementation((...args) => {
				sharedStore.updateAuthCredential(args[0], {
					type: "oauth",
					access: "secret-access",
					refresh: "adopted-secret",
					expires: 0,
				});
				return claim(...args);
			});
		}
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(
			new Error(`invalid_grant secret-access ${peerRotation ? "adopted-secret" : "secret-refresh"}`),
		);
		vi.spyOn(store, "tryDisableAuthCredentialIfMatches").mockImplementation(() => {
			throw new Error("disable unavailable");
		});
		const warn = vi.spyOn(logger, "warn");
		expect(await authStorage.refreshRejectedOAuthCredential("anthropic", "secret-access")).toBe(false);
		const diagnostic = warn.mock.calls.find(call => call[0] === "Refresh of a rejected OAuth access token failed");
		expect(diagnostic).toBeDefined();
		expect(JSON.stringify(diagnostic)).not.toContain("secret-access");
		expect(JSON.stringify(diagnostic)).not.toContain("secret-refresh");
		expect(JSON.stringify(diagnostic)).not.toContain("adopted-secret");
	});

	test("a rejected-token waiter protects an already dispatched broker refresh across restart", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "early-access", refresh: "consumed-refresh", expires: Date.now() + 3_600_000 },
		]);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		const started = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<never>();
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(() => {
			started.resolve();
			return pending.promise;
		});
		const owner = authStorage.refreshCredentialById(id);
		await started.promise;
		const waiter = authStorage.refreshCredentialById(id, undefined, {}, undefined, "early-access");
		pending.reject(new Error("response lost"));
		const results = await Promise.allSettled([owner, waiter]);
		expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
		store.close();
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		authStorage = new AuthStorage(store);
		await authStorage.reload();
		await expect(authStorage.refreshCredentialById(id, undefined, {}, undefined, "early-access")).rejects.toThrow(
			"indeterminate",
		);
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	test("refuses an indeterminate early refresh after restart until a new token is stored", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "early-access", refresh: "consumed-refresh", expires: Date.now() + 3_600_000 },
		]);
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockResolvedValue({ access: "rotated-access", refresh: "rotated-refresh", expires: Date.now() + 3_600_000 });
		// Model process interruption after the provider consumed the token but before commit.
		const complete = vi.spyOn(store, "completeOAuthRefreshLease").mockImplementation(() => {
			throw new Error("interrupted before commit");
		});
		const release = vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {});
		expect(await authStorage.refreshRejectedOAuthCredential("anthropic", "early-access")).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
		complete.mockRestore();
		release.mockRestore();
		store.close();
		const db = new Database(path.join(tempDir, "agent.db"));
		db.run("UPDATE oauth_refresh_leases SET expires_at = 0");
		db.close();
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		authStorage = new AuthStorage(store);
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.reload();
		const loginRow = authStorage.listCredentialInventory("anthropic", { includeLoginState: true })[0];
		expect(loginRow).toMatchObject({ disabled: false, requiresReauth: true });
		expect(await authStorage.refreshRejectedOAuthCredential("anthropic", "early-access")).toBe(false);
		expect(refresh).toHaveBeenCalledTimes(1);
		const rowId = store.listAuthCredentials("anthropic")[0]!.id;
		await expect(authStorage.forceRefreshCredentialById(rowId)).rejects.toThrow("indeterminate");
		expect(refresh).toHaveBeenCalledTimes(1);
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "reauth-access", refresh: "reauth-refresh", expires: Date.now() + 3_600_000 },
		]);
		expect(await authStorage.refreshRejectedOAuthCredential("anthropic", "reauth-access")).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(2);
	});

	test("a rejected-token waiter does not replay after a peer releases an uncertain refresh", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "rejected-access", refresh: "consumed-refresh", expires: Date.now() + 3_600_000 },
		]);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const peer = new AuthStorage(peerStore);
		try {
			await peer.reload();
			const started = Promise.withResolvers<void>();
			const pending = Promise.withResolvers<never>();
			let dials = 0;
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(() => {
				dials += 1;
				if (dials > 1) return Promise.reject(new Error("replayed refresh token"));
				started.resolve();
				return pending.promise;
			});
			const originalClaim = store.claimOAuthRefreshLease!.bind(store);
			const busySeen = Promise.withResolvers<void>();
			vi.spyOn(store, "claimOAuthRefreshLease").mockImplementation((...args) => {
				const claim = originalClaim(...args);
				if (claim.kind === "busy") busySeen.resolve();
				return claim;
			});

			const owner = peer.refreshCredentialById(id);
			await started.promise;
			const waiter = authStorage.refreshRejectedOAuthCredential("anthropic", "rejected-access", {
				rejectedCredentialId: { id, access: "rejected-access" },
			});
			await busySeen.promise;
			// The waiter persisted rejected intent while the peer lease was still live.
			const markerDb = new Database(path.join(tempDir, "agent.db"), { readonly: true });
			try {
				expect(markerDb.query("SELECT COUNT(*) AS count FROM oauth_rejected_refresh_attempts").get()).toEqual({
					count: 1,
				});
			} finally {
				markerDb.close();
			}

			pending.reject(new Error("response lost"));
			await expect(owner).rejects.toThrow("response lost");
			expect(await waiter).toBe(false);
			expect(dials).toBe(1);
		} finally {
			peerStore.close();
		}
	});

	test("a rejected-token waiter does not fence a replacement token while a peer lease holds the prior token", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "original-access", refresh: "original-refresh", expires: Date.now() + 3_600_000 },
		]);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const peer = new AuthStorage(peerStore);
		try {
			await peer.reload();
			const started = Promise.withResolvers<void>();
			const pending = Promise.withResolvers<never>();
			const dialedRefreshTokens: string[] = [];
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
				dialedRefreshTokens.push(credential.refresh);
				if (credential.refresh === "original-refresh") {
					started.resolve();
					return pending.promise;
				}
				return { access: "fresh-access", refresh: "fresh-refresh", expires: Date.now() + 3_600_000 };
			});
			const originalClaim = store.claimOAuthRefreshLease!.bind(store);
			const busySeen = Promise.withResolvers<void>();
			vi.spyOn(store, "claimOAuthRefreshLease").mockImplementation((...args) => {
				const claim = originalClaim(...args);
				if (claim.kind === "busy") busySeen.resolve();
				return claim;
			});

			const owner = peer.refreshCredentialById(id);
			await started.promise;
			// Same row id now holds a replacement token that the live peer lease never attempted.
			store.updateAuthCredential(id, {
				type: "oauth",
				access: "replacement-access",
				refresh: "replacement-refresh",
				expires: Date.now() + 3_600_000,
			});
			await authStorage.reload();
			const waiter = authStorage.refreshRejectedOAuthCredential("anthropic", "replacement-access", {
				rejectedCredentialId: { id, access: "replacement-access" },
			});
			await busySeen.promise;
			const markerDb = new Database(path.join(tempDir, "agent.db"), { readonly: true });
			try {
				expect(markerDb.query("SELECT COUNT(*) AS count FROM oauth_rejected_refresh_attempts").get()).toEqual({
					count: 0,
				});
			} finally {
				markerDb.close();
			}

			pending.reject(new Error("response lost"));
			await expect(owner).rejects.toThrow("response lost");
			expect(await waiter).toBe(true);
			expect(dialedRefreshTokens).toEqual(["original-refresh", "replacement-refresh"]);
			expect(store.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({
				type: "oauth",
				access: "fresh-access",
				refresh: "fresh-refresh",
			});
		} finally {
			peerStore.close();
		}
	});

	test("a rejected-token waiter adopts a peer's successful rotation after marking intent", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "rejected-access", refresh: "shared-refresh", expires: Date.now() + 3_600_000 },
		]);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const peer = new AuthStorage(peerStore);
		try {
			await peer.reload();
			const started = Promise.withResolvers<void>();
			const pending = Promise.withResolvers<{
				access: string;
				refresh: string;
				expires: number;
			}>();
			let dials = 0;
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(() => {
				dials += 1;
				if (dials > 1) return Promise.reject(new Error("replayed refresh token"));
				started.resolve();
				return pending.promise;
			});
			const originalClaim = store.claimOAuthRefreshLease!.bind(store);
			const busySeen = Promise.withResolvers<void>();
			vi.spyOn(store, "claimOAuthRefreshLease").mockImplementation((...args) => {
				const claim = originalClaim(...args);
				if (claim.kind === "busy") busySeen.resolve();
				return claim;
			});

			const owner = peer.refreshCredentialById(id);
			await started.promise;
			const waiter = authStorage.refreshRejectedOAuthCredential("anthropic", "rejected-access", {
				rejectedCredentialId: { id, access: "rejected-access" },
			});
			await busySeen.promise;
			pending.resolve({
				access: "rotated-access",
				refresh: "rotated-refresh",
				expires: Date.now() + 3_600_000,
			});
			await owner;
			expect(await waiter).toBe(true);
			expect(dials).toBe(1);
			expect(store.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({
				type: "oauth",
				access: "rotated-access",
				refresh: "rotated-refresh",
			});
		} finally {
			peerStore.close();
		}
	});

	test("does not disable when peer rotates between pre-check and CAS disable", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const storedBefore = store.listAuthCredentials("anthropic");
		expect(storedBefore).toHaveLength(1);
		const credentialId = storedBefore[0]!.id;

		// Refresh genuinely fails — the pre-check that compares the persisted
		// refresh token to our snapshot will therefore see the SAME stale token
		// and fall through to the disable. We then race a peer rotation into the
		// window between the pre-check and the CAS, which the CAS must detect.
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (credential?.refresh === "stale-refresh") {
				throw new Error(
					'HTTP 400 invalid_grant {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
				);
			}
			return { newCredentials: credential!, apiKey: credential!.access };
		});

		const sharedStore = store;
		const originalTryDisable = sharedStore.tryDisableAuthCredentialIfMatches.bind(sharedStore);
		const tryDisableSpy = vi
			.spyOn(sharedStore, "tryDisableAuthCredentialIfMatches")
			.mockImplementation((id, expectedData, disabledCause) => {
				// Simulate the peer's successful rotation landing in the window
				// between the pre-check (which saw the stale token) and the CAS
				// disable. The CAS predicate `data = expectedData` must now miss.
				sharedStore.updateAuthCredential(id, {
					type: "oauth",
					access: "fresh-access-from-peer",
					refresh: "fresh-refresh-from-peer",
					expires: Date.now() + 60 * 60_000,
				});
				return originalTryDisable(id, expectedData, disabledCause);
			});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-cas-race");

			// CAS lost → reload → pick up the peer-rotated credential.
			expect(apiKey).toBe("fresh-access-from-peer");
			expect(events).toHaveLength(0);
			expect(tryDisableSpy).toHaveBeenCalled();

			// Row must still be active, with the peer's rotated tokens.
			const stored = sharedStore.listAuthCredentials("anthropic");
			expect(stored).toHaveLength(1);
			expect(stored[0]?.id).toBe(credentialId);
			expect(stored[0]?.credential.type).toBe("oauth");
			if (stored[0]?.credential.type === "oauth") {
				expect(stored[0].credential.refresh).toBe("fresh-refresh-from-peer");
				expect(stored[0].credential.access).toBe("fresh-access-from-peer");
			}
		});
	});

	test("disables instead of looping when the CAS misses an unrotated row", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Production shape (#3054-per-3.5h log flood): the row still holds the
		// revoked refresh token we just tried, but its serialized `data` no longer
		// byte-matches our snapshot because an unrelated writer touched identity
		// metadata. The data-equality CAS can therefore never match, and the old
		// reload-and-retry path replayed the same invalid_grant refresh on every
		// request forever without ever disabling the credential.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "expired-access",
				refresh: "revoked-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

		let refreshCalls = 0;
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async () => {
			refreshCalls += 1;
			throw new Error('invalid_grant {"error":"invalid_grant"}');
		});
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			refreshCalls += 1;
			throw new Error('invalid_grant {"error":"invalid_grant"}');
		});
		// Metadata-only drift: same refresh token, different serialized bytes.
		const sharedStore = store;
		vi.spyOn(sharedStore, "tryDisableAuthCredentialIfMatches").mockImplementation(() => false);

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-cas-unrotated");

			expect(apiKey).toBeUndefined();
			// The revoked credential must be disabled by id, not retried forever.
			expect(events).toHaveLength(1);
			expect(events[0]?.disabledCause).toContain("invalid_grant");
			expect(sharedStore.listAuthCredentials("anthropic")).toHaveLength(0);
			expect(credentialId).toBeGreaterThan(0);
			// Bounded work: no unbounded reload/refresh loop.
			expect(refreshCalls).toBeLessThanOrEqual(4);
		});
	});

	test("bounds reload retries when the failing row keeps vanishing", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// An account switcher replaces the provider's rows wholesale, so the id we
		// attempted no longer exists: the pre-check finds no row (no rotation
		// evidence) and the CAS can never match. Recovery must terminate.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "expired-access",
				refresh: "revoked-refresh",
				expires: Date.now() - 60_000,
			},
		]);

		let refreshCalls = 0;
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async () => {
			refreshCalls += 1;
			throw new Error('invalid_grant {"error":"invalid_grant"}');
		});
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			refreshCalls += 1;
			throw new Error('invalid_grant {"error":"invalid_grant"}');
		});
		const sharedStore = store;
		// Row lookups never surface the attempted id, and the CAS never matches.
		vi.spyOn(sharedStore, "tryDisableAuthCredentialIfMatches").mockImplementation(() => false);
		const originalList = sharedStore.listAuthCredentials.bind(sharedStore);
		vi.spyOn(sharedStore, "listAuthCredentials").mockImplementation((provider?: string) =>
			originalList(provider).map(row => ({ ...row, id: row.id + 1000 })),
		);

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-cas-vanished");

			expect(apiKey).toBeUndefined();
			// Terminates instead of recursing forever on the same revoked token.
			expect(refreshCalls).toBeLessThanOrEqual(12);
		});
	});

	test("still disables when the failure is real (no concurrent rotation)", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Single-process scenario: refresh genuinely fails and no peer updated the
		// row. The credential should still be soft-deleted.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "expired-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);

		const refreshSpy = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValue(new Error('invalid_grant {"error":"invalid_grant"}'));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected OAuth network request"));

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-real-failure");

			expect(apiKey).toBeUndefined();
			expect(events).toHaveLength(1);
			expect(events[0]?.disabledCause).toContain("invalid_grant");
			expect(refreshSpy).toHaveBeenCalledTimes(1);
			expect(refreshSpy).toHaveBeenCalledWith("anthropic", expect.objectContaining({ refresh: "stale-refresh" }));
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(store!.listAuthCredentials("anthropic")).toHaveLength(0);
		});
	});

	test("preserves the original broker auth error when remote disable reconciliation fails, then recovers after reload", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "expired-access",
				refresh: "broker-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
		const originalAuthError = new AuthBrokerError("Auth broker refresh failed", {
			status: 500,
			body: '{"error":"invalid_grant","error_description":"provider rejected the refresh token"}',
		});
		const reconciliationError = new Error("broker reload unavailable during disable");
		store.refreshOAuthCredential = async () => {
			throw originalAuthError;
		};
		vi.spyOn(store, "tryDisableAuthCredentialIfMatches").mockReturnValue(false);
		store.disableAuthCredentialRemote = async () => {
			throw reconciliationError;
		};

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const failure = await authStorage!.getApiKey("anthropic", "session-broker-error").then(
				() => undefined,
				error => error,
			);
			expect(failure).toBe(originalAuthError);
			expect((failure as AuthBrokerError).message).toBe("Auth broker refresh failed");
			expect((failure as AuthBrokerError).body).toContain("provider rejected the refresh token");
			expect(events).toHaveLength(0);
		});

		// A later authoritative reload must still recover the active row after the
		// failed reconciliation, without disabling or replaying the old token.
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "recovered-access",
			refresh: "recovered-refresh",
			expires: Date.now() + 60 * 60_000,
		});
		await authStorage.reload();
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			expect(await authStorage!.getApiKey("anthropic", "session-broker-recovered")).toBe("recovered-access");
		});
		const active = store.listAuthCredentials("anthropic");
		expect(active).toHaveLength(1);
		expect(active[0]?.id).toBe(credentialId);
		expect(active[0]?.disabledCause).toBeNull();
		expect(active[0]?.credential).toMatchObject({
			type: "oauth",
			access: "recovered-access",
			refresh: "recovered-refresh",
		});
	});

	test("persists every credential refreshed during candidate preflight", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		const expires = Date.now() - 60_000;
		const refreshedExpires = Date.now() + 60 * 60_000;
		oauthUtils.registerOAuthProvider({
			id: "unit-oauth-preflight",
			name: "Unit OAuth Preflight",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: refreshedExpires };
			},
			async refreshToken(credentials) {
				return {
					...credentials,
					access: `${credentials.access}-rotated`,
					refresh: `${credentials.refresh}-rotated`,
					expires: refreshedExpires,
				};
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});

		await authStorage.set("unit-oauth-preflight", [
			{ type: "oauth", access: "access-a", refresh: "refresh-a", expires },
			{ type: "oauth", access: "access-b", refresh: "refresh-b", expires },
		]);

		const apiKey = await authStorage.getApiKey("unit-oauth-preflight");
		expect(apiKey).toBe("access-a-rotated");

		const stored = store.listAuthCredentials("unit-oauth-preflight");
		expect(stored).toHaveLength(2);
		const oauth = stored.map(entry => entry.credential).filter(credential => credential.type === "oauth");
		expect(oauth.map(credential => credential.refresh).sort()).toEqual(["refresh-a-rotated", "refresh-b-rotated"]);
	});

	test("coalesces concurrent refreshes for the same credential", async () => {
		if (!authStorage) throw new Error("test setup failed");

		const expires = Date.now() - 60_000;
		const refreshedExpires = Date.now() + 60 * 60_000;
		const refreshStarted = Promise.withResolvers<void>();
		const allowRefresh = Promise.withResolvers<void>();
		let refreshCalls = 0;

		oauthUtils.registerOAuthProvider({
			id: "unit-oauth-mutex",
			name: "Unit OAuth Mutex",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: refreshedExpires };
			},
			async refreshToken(credentials) {
				refreshCalls += 1;
				refreshStarted.resolve();
				await allowRefresh.promise;
				return {
					...credentials,
					access: "access-rotated",
					refresh: "refresh-rotated",
					expires: refreshedExpires,
				};
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});

		await authStorage.set("unit-oauth-mutex", [
			{ type: "oauth", access: "access-old", refresh: "refresh-old", expires },
		]);

		const first = authStorage.getApiKey("unit-oauth-mutex", "same-session");
		const second = authStorage.getApiKey("unit-oauth-mutex", "same-session");

		await refreshStarted.promise;
		allowRefresh.resolve();

		await expect(first).resolves.toBe("access-rotated");
		await expect(second).resolves.toBe("access-rotated");
		expect(refreshCalls).toBe(1);
	});
	for (const pinned of [false, true]) {
		test(`caller cancellation preserves shared OAuth refresh and credential state (${pinned ? "pinned" : "auto"})`, async () => {
			if (!authStorage || !store) throw new Error("test setup failed");
			const storage = authStorage;
			const credentialStore = store;
			const provider = "unit-oauth-cancel";
			const sessionId = "cancelled-refresh-session";
			const refreshStarted = Promise.withResolvers<void>();
			const allowRefresh = Promise.withResolvers<void>();
			const controller = new AbortController();
			let refreshCalls = 0;
			oauthUtils.registerOAuthProvider({
				id: provider,
				name: "Unit OAuth Cancellation",
				sourceId: "auth-storage-oauth-refresh-race-test",
				async login() {
					throw new Error("Unexpected login");
				},
				async refreshToken(credentials) {
					refreshCalls += 1;
					refreshStarted.resolve();
					await allowRefresh.promise;
					return {
						...credentials,
						access: "access-refreshed",
						refresh: "refresh-refreshed",
						expires: Date.now() + 60 * 60_000,
					};
				},
				getApiKey(credentials) {
					return credentials.access;
				},
			});
			await storage.set(provider, {
				type: "oauth",
				access: "access-before",
				refresh: "refresh-before",
				expires: Date.now() - 60_000,
			});
			const rowsBefore = credentialStore.listAuthCredentials(provider);
			const rowId = rowsBefore[0]!.id;
			const selector = { kind: "id" as const, value: String(rowId) };
			if (pinned) storage.setSessionCredentialSelector(sessionId, provider, selector);
			const unavailable = vi.spyOn(storage, "markSessionCredentialUnavailable");
			const caller = storage.getApiKey(provider, sessionId, { signal: controller.signal });
			// Observe rejection immediately, including when an assertion fails before cancellation.
			const outcome = caller.then(
				value => ({ value, error: undefined }),
				(error: unknown) => ({ value: undefined, error }),
			);
			let peer: Promise<string | undefined> | undefined;
			try {
				await refreshStarted.promise;
				controller.abort();
				const cancelled = await outcome;
				// Inspect state before releasing the refresh: a later success can mask all-blocked fallback.
				expect(storage.getEarliestUnblockAt(provider)).toBeUndefined();
				expect(unavailable).not.toHaveBeenCalled();
				expect(storage.resolveEffectiveCredentialSelector(provider, sessionId)).toEqual(
					pinned ? selector : undefined,
				);
				expect(credentialStore.listAuthCredentials(provider)).toEqual(rowsBefore);
				expect(events).toEqual([]);
				expect(cancelled.error).toBeInstanceOf(Error);
				expect((cancelled.error as Error).message).toBe("credential refresh aborted");
				expect(cancelled.value).toBeUndefined();
				peer = storage.getApiKey(provider, "uncancelled-refresh-peer");
				allowRefresh.resolve();
				expect(await peer).toBe("access-refreshed");
				expect(await storage.getApiKey(provider, sessionId)).toBe("access-refreshed");
				expect(refreshCalls).toBe(1);
				expect(storage.getEarliestUnblockAt(provider)).toBeUndefined();
				expect(storage.getSessionCredentialRowId(provider, sessionId)).toBe(rowId);
				expect(events).toEqual([]);
			} finally {
				controller.abort();
				allowRefresh.resolve();
				// Drain the underlying shared refresh even if the cancelled caller has already settled.
				peer ??= storage.getApiKey(provider, "cleanup-refresh-peer");
				await Promise.allSettled([outcome, peer]);
			}
		});
	}

	test("a cancelled MCP-bound refresh does not poison the failure memo or block the credential", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// The bound token endpoint hangs on the first (cancelled) attempt so the
		// caller aborts mid-refresh, then succeeds for the later request. Before the
		// fix, the aborted attempt was recorded in the replay-guard memo, which
		// re-threw on the next request and temp-blocked a healthy credential.
		const gotFirstRequest = Promise.withResolvers<void>();
		const releaseHang = Promise.withResolvers<void>();
		let firstRequest = true;
		const server = Bun.serve({
			port: 0,
			fetch: async () => {
				if (firstRequest) {
					firstRequest = false;
					gotFirstRequest.resolve();
					await releaseHang.promise; // hang until the caller aborts / cleanup
					return new Response("aborted", { status: 500 });
				}
				return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;
			const binding = { resourceOrigin: origin, tokenEndpoint: `${origin}/token` };
			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "bound-refresh",
					expires: Date.now() - 60_000,
					mcpBinding: binding,
				},
			]);
			const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
				const credential = creds[provider];
				if (!credential) return null;
				return { newCredentials: credential, apiKey: credential.access };
			});

			const controller = new AbortController();
			const cancelled = authStorage.refreshCredentialById(credentialId, controller.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await gotFirstRequest.promise;
			controller.abort();
			const outcome = await cancelled;

			// Cancellation propagates as an error, but must not disable or temp-block
			// the credential.
			expect(outcome).toBeInstanceOf(Error);
			expect(events).toHaveLength(0);
			expect(authStorage.getEarliestUnblockAt("anthropic")).toBeUndefined();

			// A later normal request must NOT be re-thrown from a poisoned memo: the
			// endpoint now succeeds, so the credential refreshes cleanly.
			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				expect(await authStorage!.getApiKey("anthropic", "after-cancel")).toBe("fresh-access");
			});
			expect(events).toHaveLength(0);
		} finally {
			releaseHang.resolve();
			server.stop(true);
		}
	});

	test("keeps a same-instance automatic refresh lease alive after a forced MCP refresh fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		const provider = "unit-oauth-same-instance-mcp";
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Same Instance MCP",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirstRequest = Promise.withResolvers<void>();
		let requestCount = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async () => {
				requestCount += 1;
				if (requestCount === 1) {
					firstRequest.resolve();
					await releaseFirstRequest.promise;
					return new Response("aborted", { status: 500 });
				}
				return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;
			await authStorage.set(provider, [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "shared-refresh",
					expires: Date.now() - 60_000,
					mcpBinding: { resourceOrigin: origin, tokenEndpoint: `${origin}/token` },
				},
			]);
			const credentialId = store.listAuthCredentials(provider)[0]?.id;
			if (credentialId === undefined) throw new Error("credential missing");

			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider];
				if (!credential) return null;
				return { newCredentials: credential, apiKey: credential.access };
			});

			const originalClaim = store.claimOAuthRefreshLease!.bind(store);
			const secondClaim = Promise.withResolvers<void>();
			let claimCalls = 0;
			vi.spyOn(store, "claimOAuthRefreshLease").mockImplementation((...args) => {
				const claim = originalClaim(...args);
				claimCalls += 1;
				if (claimCalls === 2) secondClaim.resolve();
				return claim;
			});

			const controller = new AbortController();
			const forced = authStorage.forceRefreshCredentialById(credentialId, controller.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await firstRequest.promise;

			const automatic = authStorage.getApiKey(provider, "automatic-peer");
			await secondClaim.promise;
			controller.abort();
			releaseFirstRequest.resolve();

			const forcedOutcome = await forced;
			expect(forcedOutcome).toBeInstanceOf(Error);
			await expect(automatic).resolves.toBe("fresh-access");

			const persisted = store.listAuthCredentials(provider);
			expect(persisted).toHaveLength(1);
			expect(persisted[0]?.credential).toMatchObject({
				type: "oauth",
				access: "fresh-access",
				refresh: "fresh-refresh",
			});
		} finally {
			releaseFirstRequest.resolve();
			server.stop(true);
		}
	});

	test("an internal probe timeout memoizes the local refresh failure so the next request cannot replay the token", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Companion to the caller-cancellation case above. When the abort comes
		// from an INTERNAL deadline (an `AbortSignal.timeout` used by the health /
		// usage probes) rather than the caller's ESC, the rotating refresh token
		// may already have been consumed by the timed-out dial. That failure MUST
		// be memoized: otherwise the same (credential, token) pair is immediately
		// eligible for a second refresh, which replays the token upstream and can
		// trip provider reuse-detection/revocation. This is the probe-timeout path
		// the replay guard must NOT skip.
		let dials = 0;
		const gotFirstRequest = Promise.withResolvers<void>();
		const releaseHang = Promise.withResolvers<void>();
		const server = Bun.serve({
			port: 0,
			fetch: async () => {
				dials += 1;
				if (dials === 1) {
					gotFirstRequest.resolve();
					await releaseHang.promise; // hang past the internal timeout
					return new Response("late", { status: 500 });
				}
				// A second dial would mean the memo failed to block the replay.
				return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;
			const binding = { resourceOrigin: origin, tokenEndpoint: `${origin}/token` };
			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "expired-access",
					refresh: "bound-refresh",
					expires: Date.now() - 60_000,
					mcpBinding: binding,
				},
			]);
			const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
				const credential = creds[provider];
				if (!credential) return null;
				return { newCredentials: credential, apiKey: credential.access };
			});

			// Internal deadline: an AbortSignal.timeout (reason === "TimeoutError"),
			// NOT a caller AbortController.abort() (reason === "AbortError").
			const timeoutSignal = AbortSignal.timeout(50);
			const timedOut = authStorage.refreshCredentialById(credentialId, timeoutSignal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await gotFirstRequest.promise;
			const outcome = await timedOut;
			expect(outcome).toBeInstanceOf(Error);

			// A subsequent NON-force request with the same token must be
			// short-circuited by the replay-guard memo instead of dialing the
			// endpoint a second time.
			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				const apiKey = await authStorage!.getApiKey("anthropic", "after-internal-timeout");
				expect(apiKey).toBeUndefined();
			});
			// Exactly one dial happened: the internal-timeout failure was memoized
			// and blocked the replay.
			expect(dials).toBe(1);
			expect(events).toHaveLength(0);
		} finally {
			releaseHang.resolve();
			server.stop(true);
		}
	});

	test("invalidating a session-sticky OAuth credential rotates the retry to another active credential", async () => {
		if (!authStorage) throw new Error("test setup failed");

		let sessionId = "";
		for (let index = 0; index < 32; index++) {
			const candidate = `session-auth-retry-${index}`;
			if (Bun.hash.xxHash32(candidate) % 2 === 0) {
				sessionId = candidate;
				break;
			}
		}
		if (!sessionId) throw new Error("could not find test session id");

		await authStorage.set("unit-oauth-rotation", [
			{
				type: "oauth",
				access: "access-a",
				refresh: "refresh-a",
				expires: Date.now() + 60 * 60_000,
			},
			{
				type: "oauth",
				access: "access-b",
				refresh: "refresh-b",
				expires: Date.now() + 60 * 60_000,
			},
		]);

		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		const firstKey = await authStorage.getApiKey("unit-oauth-rotation", sessionId);
		expect(firstKey).toBe("access-a");

		const invalidated = await authStorage.invalidateCredentialMatching("unit-oauth-rotation", "access-a", {
			sessionId,
		});
		expect(invalidated).toBe(true);

		const retryKey = await authStorage.getApiKey("unit-oauth-rotation", sessionId);
		expect(retryKey).toBe("access-b");
	});

	test("recovers from a non-definitive invalid-grant failure when a peer rotated the token", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Kimi-style failure: refresh-token rotation by a peer leaves our snapshot
		// token rejected with a message that does NOT match the definitive-failure
		// regex (HTTP 400 "The provided authorization grant is invalid", not the
		// literal "invalid_grant"). Before the fix this was misclassified as
		// transient and the healthy credential was temp-blocked for 5 minutes on
		// every rotation race — with Kimi's ~12-minute access tokens and several
		// gjc processes sharing the store, users saw repeated "logged out" states.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const storedBefore = store.listAuthCredentials("anthropic");
		expect(storedBefore).toHaveLength(1);
		const credentialId = storedBefore[0]!.id;

		// Peer process rotated the row first.
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "fresh-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() + 60 * 60_000,
		});

		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
			if (credentials.refresh === "stale-refresh") {
				throw new Error("Kimi token refresh failed: 400: The provided authorization grant is invalid");
			}
			return credentials;
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-kimi-race");

			// The peer-rotated credential must be picked up — not temp-blocked.
			expect(apiKey).toBe("fresh-access-from-peer");
			expect(events).toHaveLength(0);

			const stored = store!.listAuthCredentials("anthropic");
			expect(stored).toHaveLength(1);
			expect(stored[0]?.id).toBe(credentialId);
			if (stored[0]?.credential.type === "oauth") {
				expect(stored[0].credential.refresh).toBe("fresh-refresh-from-peer");
			}
		});
	});

	test("disables on a genuine Kimi-style invalid-grant failure with no peer rotation", async () => {
		if (!authStorage) throw new Error("test setup failed");

		// Same Kimi message shape, but no peer updated the row: the refresh token
		// is genuinely revoked, so the credential must be disabled (and the
		// onCredentialDisabled listener fired) instead of looping 5-minute
		// temp-blocks forever.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "expired-access",
				refresh: "revoked-refresh",
				expires: Date.now() - 60_000,
			},
		]);

		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			throw new Error("Kimi token refresh failed: 400: The provided authorization grant is invalid");
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-kimi-revoked");

			expect(apiKey).toBeUndefined();
			expect(events).toHaveLength(1);
			expect(events[0]?.disabledCause).toContain("authorization grant is invalid");
		});
	});

	test.each([
		[
			"throwing body membership probe",
			(error: Error) =>
				new Proxy(error, {
					has: () => {
						throw error;
					},
				}),
		],
		[
			"throwing body accessor",
			(error: Error) =>
				new Proxy(error, {
					has(target, property) {
						return property === "body" || Reflect.has(target, property);
					},
					get(target, property, receiver) {
						if (property === "body") throw error;
						return Reflect.get(target, property, receiver);
					},
				}),
		],
	] as const)("preserves the original refresh failure when broker-body inspection throws: %s", (_label, wrap) => {
		const original = new Error("provider refresh failed");
		const failure = wrap(original);
		expect(() => readBrokerErrorBody(failure)).toThrow(failure);
	});

	test("never replays a stale refresh token upstream when a peer already rotated the row", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// The post-failure recovery paths above only reload AFTER the stale
		// token was already replayed at the provider's token endpoint. For
		// providers with refresh-token rotation + reuse detection (Anthropic),
		// that replay revokes the whole grant family and kills the peer's
		// still-valid tokens mid-request. The pre-refresh guard must therefore
		// adopt the persisted rotation WITHOUT any upstream refresh call.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

		// Peer rotated the row and its access token is still fresh.
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "fresh-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() + 60 * 60_000,
		});

		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			throw new Error("upstream token endpoint must not be hit with a stale refresh token");
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-no-replay");

			expect(apiKey).toBe("fresh-access-from-peer");
			// Zero upstream refresh calls: the guard adopted the persisted row.
			expect(refreshSpy).not.toHaveBeenCalled();
			expect(events).toHaveLength(0);
		});
	});

	test("refreshes with the persisted refresh token when both snapshot and row are expired", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

		// Peer rotated the row, but the rotated access token has ALSO expired
		// (e.g. this process slept past the peer token's lifetime). A refresh is
		// genuinely needed — it must spend the NEWEST refresh token, never the
		// stale snapshot one.
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "expired-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() - 1_000,
		});

		const refreshedWith: string[] = [];
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
			refreshedWith.push(credentials.refresh);
			if (credentials.refresh !== "fresh-refresh-from-peer") {
				throw new Error(
					'invalid_grant {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
				);
			}
			return {
				...credentials,
				access: "rotated-access",
				refresh: "rotated-refresh",
				expires: Date.now() + 60 * 60_000,
			};
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-adopt-refresh");

			expect(apiKey).toBe("rotated-access");
			expect(refreshedWith).toEqual(["fresh-refresh-from-peer"]);
			expect(events).toHaveLength(0);

			// Rotation result persisted to the shared row.
			const stored = store!.listAuthCredentials("anthropic");
			expect(stored).toHaveLength(1);
			if (stored[0]?.credential.type === "oauth") {
				expect(stored[0].credential.refresh).toBe("rotated-refresh");
			}
		});
	});
	test("force refresh still dials upstream when a peer rotated the row fresh, spending the newest token", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Explicit force intent (broker POST /v1/credential/:id/refresh) must
		// never be satisfied by the guard's fresh-row adoption: the caller asked
		// for a NEW token. But the dial must spend the peer's rotated refresh
		// token, not the stale snapshot one.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "fresh-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() + 60 * 60_000,
		});

		const refreshedWith: string[] = [];
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
			refreshedWith.push(credentials.refresh);
			return {
				...credentials,
				access: "force-rotated-access",
				refresh: "force-rotated-refresh",
				expires: Date.now() + 60 * 60_000,
			};
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const entry = await authStorage!.refreshCredentialById(credentialId);

			expect(refreshedWith).toEqual(["fresh-refresh-from-peer"]);
			expect(entry.credential.type).toBe("oauth");
			if (entry.credential.type === "oauth") {
				expect(entry.credential.access).toBe("force-rotated-access");
			}
			const stored = store!.listAuthCredentials("anthropic");
			if (stored[0]?.credential.type === "oauth") {
				expect(stored[0].credential.refresh).toBe("force-rotated-refresh");
			}
		});
	});

	test("an ambiguous local refresh failure is not replayed within the same resolution", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// After a timeout/lost-response failure the provider may have already
		// consumed the rotating refresh token; dialing it again risks
		// reuse-detection revocation. The candidate preflight and the main
		// attempt both want a refresh — only ONE upstream dial may happen.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "ambiguous-refresh",
				expires: Date.now() - 60_000,
			},
		]);

		let refreshCalls = 0;
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			refreshCalls += 1;
			throw new Error("fetch failed: network timeout while contacting token endpoint");
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async () => {
			throw new Error("fetch failed: network timeout while contacting token endpoint");
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-ambiguous");

			expect(apiKey).toBeUndefined();
			// Exactly one dial: the memoized failure covers every later attempt
			// with the same (credential, token) pair inside the guard window.
			expect(refreshCalls).toBe(1);
			// Transient failure: temp-blocked, never disabled.
			expect(events).toHaveLength(0);
			expect(store!.listAuthCredentials("anthropic")).toHaveLength(1);
		});
	});

	test("adopts a persisted MCP binding and refreshes only against its bound token endpoint", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		const tokenRequests: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				tokenRequests.push(await request.text());
				return Response.json({
					access_token: "mcp-access",
					refresh_token: "mcp-refresh-2",
					expires_in: 3600,
				});
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;

			// Stale snapshot without a binding; the persisted row acquired one.
			// The adopted refresh token must go to the bound endpoint, never to
			// the plain per-provider refresher.
			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "stale-access",
					refresh: "stale-refresh",
					expires: Date.now() - 60_000,
				},
			]);
			const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
			store.updateAuthCredential(credentialId, {
				type: "oauth",
				access: "expired-mcp-access",
				refresh: "mcp-refresh",
				expires: Date.now() - 1_000,
				mcpBinding: { resourceOrigin: origin, tokenEndpoint: `${origin}/token` },
			});

			const plainRefreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
				throw new Error("plain provider refresh must not be used for an MCP-bound credential");
			});
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
				const credential = creds[provider];
				if (!credential) return null;
				return { newCredentials: credential, apiKey: credential.access };
			});

			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				const apiKey = await authStorage!.getApiKey("anthropic", "session-mcp-adopt");

				expect(apiKey).toBe("mcp-access");
				expect(plainRefreshSpy).not.toHaveBeenCalled();
				expect(tokenRequests).toHaveLength(1);
				expect(tokenRequests[0]).toContain("refresh_token=mcp-refresh");

				// The adopted binding must SURVIVE persistence: stripping it would
				// send the next (rotated) refresh token to the plain provider
				// endpoint instead of the bound one.
				const stored = store!.listAuthCredentials("anthropic");
				expect(stored).toHaveLength(1);
				if (stored[0]?.credential.type === "oauth") {
					expect(stored[0].credential.refresh).toBe("mcp-refresh-2");
					expect(stored[0].credential.mcpBinding?.tokenEndpoint).toBe(`${origin}/token`);
				}

				// Second, forced refresh: must dial the bound endpoint again with
				// the rotated token — proving both binding persistence and that a
				// local forced refresh of a bound row goes through the guard.
				await authStorage!.refreshCredentialById(credentialId);
				expect(plainRefreshSpy).not.toHaveBeenCalled();
				expect(tokenRequests).toHaveLength(2);
				expect(tokenRequests[1]).toContain("refresh_token=mcp-refresh-2");
			});
		} finally {
			server.stop(true);
		}
	});

	test("guard resolves the storage alias so openai-codex-device adopts a peer rotation", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// `openai-codex-device` reads canonical `openai-codex` rows in memory;
		// the pre-dial row read must canonicalize the same way or the guard
		// silently no-ops on the alias path.
		await authStorage.set("openai-codex", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "stale-refresh",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("openai-codex")[0]!.id;

		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "fresh-access-from-peer",
			refresh: "fresh-refresh-from-peer",
			expires: Date.now() + 60 * 60_000,
		});

		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			throw new Error("upstream token endpoint must not be hit with a stale refresh token");
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[oauthUtils.resolveOAuthStorageProvider(provider)] ?? creds[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		const apiKey = await authStorage.getApiKey("openai-codex-device", "session-alias");

		expect(apiKey).toBe("fresh-access-from-peer");
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(events).toHaveLength(0);
	});
	test("a forced refresh of a stale MCP-bound snapshot adopts the persisted rotation", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// The in-memory target is MCP-bound but STALE: a peer already rotated
		// the persisted row. A local forced refresh must go through the guard
		// and spend the peer's newest refresh token at the bound endpoint —
		// never replay the stale one.
		const tokenRequests: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				const body = await request.text();
				tokenRequests.push(body);
				if (body.includes("stale-mcp-refresh")) {
					return new Response("invalid_grant", { status: 400 });
				}
				return Response.json({
					access_token: "mcp-force-access",
					refresh_token: "mcp-force-refresh",
					expires_in: 3600,
				});
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;
			const binding = { resourceOrigin: origin, tokenEndpoint: `${origin}/token` };

			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "stale-mcp-access",
					refresh: "stale-mcp-refresh",
					expires: Date.now() + 60 * 60_000,
					mcpBinding: binding,
				},
			]);
			const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
			store.updateAuthCredential(credentialId, {
				type: "oauth",
				access: "peer-mcp-access",
				refresh: "peer-mcp-refresh",
				expires: Date.now() + 60 * 60_000,
				mcpBinding: binding,
			});

			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				const entry = await authStorage!.refreshCredentialById(credentialId);

				expect(tokenRequests).toHaveLength(1);
				expect(tokenRequests[0]).toContain("refresh_token=peer-mcp-refresh");
				if (entry.credential.type === "oauth") {
					expect(entry.credential.access).toBe("mcp-force-access");
				}
				const stored = store!.listAuthCredentials("anthropic");
				if (stored[0]?.credential.type === "oauth") {
					expect(stored[0].credential.refresh).toBe("mcp-force-refresh");
					expect(stored[0].credential.mcpBinding?.tokenEndpoint).toBe(`${origin}/token`);
				}
			});
		} finally {
			server.stop(true);
		}
	});

	test("an adopted token's definitive failure disables the row instead of looping, even for frozen errors", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Direct P1-b regression: snapshot token A is stale, the guard adopts
		// persisted token B, and B fails definitively. Recovery must compare the
		// row against B (the token actually sent) — comparing against A would
		// misread the adoption as a peer rotation and reload-retry forever. The
		// provider throws a FROZEN error: attempt provenance must not be
		// recorded by mutating the thrown object.
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "token-a",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
		store.updateAuthCredential(credentialId, {
			type: "oauth",
			access: "expired-access-b",
			refresh: "token-b",
			expires: Date.now() - 1_000,
		});

		const refreshedWith: string[] = [];
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
			refreshedWith.push(credentials.refresh);
			throw Object.freeze(new Error('invalid_grant {"error":"invalid_grant","error_description":"revoked"}'));
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async () => {
			throw Object.freeze(new Error('invalid_grant {"error":"invalid_grant","error_description":"revoked"}'));
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			const apiKey = await authStorage!.getApiKey("anthropic", "session-adopted-definitive");

			expect(apiKey).toBeUndefined();
			// Only token B was ever dialed, exactly once.
			expect(refreshedWith).toEqual(["token-b"]);
			// Disabled with the definitive cause — not spun through reload-retry.
			expect(events).toHaveLength(1);
			expect(events[0]?.disabledCause).toContain("invalid_grant");
			expect(store!.listAuthCredentials("anthropic")).toHaveLength(0);
		});
	});
	test("adopting a fresh unbound row REMOVES a stale snapshot's MCP binding", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		// Inverse of the binding-adoption case: the stale snapshot is bound but
		// the authoritative row dropped the binding (e.g. re-login through the
		// plain provider flow). The adopted authority must clobber the stale
		// binding — inheriting it would send the NEXT refresh token to the old
		// MCP endpoint.
		let mcpDials = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async () => {
				mcpDials += 1;
				return new Response("gone", { status: 400 });
			},
		});
		try {
			const origin = `http://localhost:${server.port}`;
			await authStorage.set("anthropic", [
				{
					type: "oauth",
					access: "stale-bound-access",
					refresh: "stale-bound-refresh",
					expires: Date.now() - 60_000,
					mcpBinding: { resourceOrigin: origin, tokenEndpoint: `${origin}/token` },
				},
			]);
			const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
			store.updateAuthCredential(credentialId, {
				type: "oauth",
				access: "fresh-unbound-access",
				refresh: "fresh-unbound-refresh",
				expires: Date.now() + 60 * 60_000,
			});

			const refreshedWith: string[] = [];
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
				refreshedWith.push(credentials.refresh);
				return {
					...credentials,
					access: "plain-rotated-access",
					refresh: "plain-rotated-refresh",
					expires: Date.now() + 60 * 60_000,
				};
			});
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
				const credential = creds[provider];
				if (!credential) return null;
				return { newCredentials: credential, apiKey: credential.access };
			});

			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				const apiKey = await authStorage!.getApiKey("anthropic", "session-unbind");
				expect(apiKey).toBe("fresh-unbound-access");

				// The persisted row must have LOST the binding.
				const stored = store!.listAuthCredentials("anthropic");
				expect(stored).toHaveLength(1);
				if (stored[0]?.credential.type === "oauth") {
					expect(stored[0].credential.mcpBinding).toBeUndefined();
				}

				// A forced refresh now dials the plain provider path with the
				// adopted token — the old MCP endpoint is never contacted.
				await authStorage!.refreshCredentialById(credentialId);
				expect(refreshedWith).toEqual(["fresh-unbound-refresh"]);
				expect(mcpDials).toBe(0);
			});
		} finally {
			server.stop(true);
		}
	});

	test("an explicit force refresh bypasses the failure memo and dials again", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "stale-access",
				refresh: "memo-token",
				expires: Date.now() - 60_000,
			},
		]);
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;

		let refreshCalls = 0;
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
			refreshCalls += 1;
			if (refreshCalls === 1) {
				throw new Error("fetch failed: network timeout while contacting token endpoint");
			}
			return {
				...credentials,
				access: "recovered-access",
				refresh: "recovered-refresh",
				expires: Date.now() + 60 * 60_000,
			};
		});
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, creds) => {
			const credential = creds[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			// Transient failure: memoized, temp-blocked, not disabled.
			const apiKey = await authStorage!.getApiKey("anthropic", "session-memo-force");
			expect(apiKey).toBeUndefined();
			expect(refreshCalls).toBe(1);

			// A deliberate force retry must reach the endpoint despite the memo.
			const entry = await authStorage!.refreshCredentialById(credentialId);
			expect(refreshCalls).toBe(2);
			if (entry.credential.type === "oauth") {
				expect(entry.credential.access).toBe("recovered-access");
			}
		});
	});

	test("keeps the selected OAuth row id stable when a live reload reorders rows", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");

		const refreshStarted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		oauthUtils.registerOAuthProvider({
			id: "unit-oauth-reorder",
			name: "Unit OAuth Reorder",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken(credentials) {
				refreshStarted.resolve();
				await releaseRefresh.promise;
				return {
					...credentials,
					access: "reordered-rotated-access",
					refresh: "reordered-rotated-refresh",
					expires: Date.now() + 60 * 60_000,
				};
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});

		await authStorage.set("unit-oauth-reorder", [
			{ type: "oauth", access: "selected-access", refresh: "selected-refresh", expires: Date.now() - 60_000 },
			{
				type: "oauth",
				access: "other-access",
				refresh: "other-refresh",
				expires: Date.now() + 60 * 60_000,
			},
		]);
		const rowsBefore = store.listAuthCredentials("unit-oauth-reorder");
		const selectedId = rowsBefore[0]?.id;
		const otherId = rowsBefore[1]?.id;
		if (selectedId === undefined || otherId === undefined) throw new Error("expected two OAuth rows");
		authStorage.setRuntimeCredentialSelector("unit-oauth-reorder", { kind: "id", value: String(selectedId) });

		const originalList = store.listAuthCredentials.bind(store);
		let reorder = false;
		vi.spyOn(store, "listAuthCredentials").mockImplementation((provider?: string) => {
			const rows = originalList(provider);
			return reorder ? [...rows].reverse() : rows;
		});

		const resolution = authStorage.getApiKey("unit-oauth-reorder", "session-reordered");
		await refreshStarted.promise;
		reorder = true;
		await authStorage.reload();
		releaseRefresh.resolve();

		expect(await resolution).toBe("reordered-rotated-access");
		const rowsAfter = store.listAuthCredentials("unit-oauth-reorder");
		expect(rowsAfter.map(row => row.id)).toEqual([otherId, selectedId]);
		expect(rowsAfter.find(row => row.id === selectedId)?.credential).toMatchObject({
			type: "oauth",
			access: "reordered-rotated-access",
			refresh: "reordered-rotated-refresh",
		});
		expect(rowsAfter.find(row => row.id === otherId)?.credential).toMatchObject({
			type: "oauth",
			access: "other-access",
			refresh: "other-refresh",
		});
	});

	test("leases one rotating token across SQLite connections and adopts the winner", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const peer = new AuthStorage(peerStore);
		try {
			await authStorage.set("anthropic", [
				{ type: "oauth", access: "expired-access", refresh: "shared-refresh", expires: Date.now() - 60_000 },
			]);
			await peer.reload();
			const firstDial = Promise.withResolvers<void>();
			const releaseFirstDial = Promise.withResolvers<void>();
			let dials = 0;
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
				dials += 1;
				expect(credential.refresh).toBe("shared-refresh");
				firstDial.resolve();
				await releaseFirstDial.promise;
				return {
					...credential,
					access: "winner-access",
					refresh: "winner-refresh",
					expires: Date.now() + 60 * 60_000,
				};
			});
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider]!;
				return { newCredentials: credential, apiKey: credential.access };
			});
			await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
				const winner = authStorage!.getApiKey("anthropic", "lease-winner");
				await firstDial.promise;
				const waiter = peer.getApiKey("anthropic", "lease-waiter");
				await Bun.sleep(100);
				expect(dials).toBe(1);
				releaseFirstDial.resolve();
				await expect(winner).resolves.toBe("winner-access");
				await expect(waiter).resolves.toBe("winner-access");
				expect(dials).toBe(1);
			});
		} finally {
			peerStore.close();
		}
	});

	test("waits for another process write before claiming and completing a lease", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const sqliteStore = store;
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "expired-access", refresh: "shared-refresh", expires: Date.now() - 60_000 },
		]);
		const [stored] = sqliteStore.listAuthCredentials("anthropic");
		if (!stored) throw new Error("credential missing");

		const holdWriteLock = async (holdMs = 50): Promise<Bun.Subprocess> => {
			const lockProcess = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "fixtures/hold-sqlite-write-lock.ts"),
					path.join(tempDir, "agent.db"),
					String(holdMs),
				],
				{
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const reader = lockProcess.stdout.getReader();
			const { value, done } = await reader.read();
			reader.releaseLock();
			if (done || !value || !new TextDecoder().decode(value).includes("LOCKED")) {
				throw new Error("SQLite lock helper did not acquire the write lock");
			}
			return lockProcess;
		};

		const claimLock = await holdWriteLock();
		const claim = sqliteStore.claimOAuthRefreshLease(
			stored.id,
			"shared-refresh",
			false,
			"owner-a",
			Date.now(),
			60_000,
		);
		await claimLock.exited;
		expect(claim.kind).toBe("claimed");
		if (claim.kind !== "claimed") return;

		const completeLock = await holdWriteLock();
		expect(() =>
			sqliteStore.completeOAuthRefreshLease(claim.lease, {
				type: "oauth",
				access: "fresh-access",
				refresh: "fresh-refresh",
				expires: Date.now() + 60 * 60_000,
			}),
		).not.toThrow();
		await completeLock.exited;
	});

	test("starts a refresh lease after waiting for the immediate reservation", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const sqliteStore = store;
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "expired-access", refresh: "shared-refresh", expires: Date.now() - 60_000 },
		]);
		const [stored] = sqliteStore.listAuthCredentials("anthropic");
		if (!stored) throw new Error("credential missing");

		const lockProcess = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "fixtures/hold-sqlite-write-lock.ts"),
				path.join(tempDir, "agent.db"),
				"1500",
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const reader = lockProcess.stdout.getReader();
		const { value, done } = await reader.read();
		reader.releaseLock();
		if (done || !value || !new TextDecoder().decode(value).includes("LOCKED")) {
			throw new Error("SQLite lock helper did not acquire the write lock");
		}

		const leaseMs = 1_000;
		const sampledNowMs = Date.now();
		const claim = sqliteStore.claimOAuthRefreshLease(
			stored.id,
			"shared-refresh",
			false,
			"owner-a",
			sampledNowMs,
			leaseMs,
		);
		const returnedAtMs = Date.now();
		await lockProcess.exited;
		expect(claim.kind).toBe("claimed");

		const db = new Database(path.join(tempDir, "agent.db"), { readonly: true });
		try {
			const row = db.prepare("SELECT expires_at FROM oauth_refresh_leases WHERE credential_id = ?").get(stored.id) as
				| { expires_at?: number }
				| undefined;
			expect(row?.expires_at).toBeGreaterThanOrEqual(returnedAtMs + leaseMs - 150);
		} finally {
			db.close();
		}
	});

	test("releases a failed refresh lease so another process can claim immediately", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const peerStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		const peer = new AuthStorage(peerStore);
		try {
			const provider = "unit-oauth-lease-release";
			let refreshCalls = 0;
			oauthUtils.registerOAuthProvider({
				id: provider,
				name: "Unit OAuth Lease Release",
				sourceId: "auth-storage-oauth-refresh-race-test",
				async login() {
					return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
				},
				async refreshToken() {
					refreshCalls += 1;
					throw new Error("temporary refresh failure");
				},
				getApiKey(credentials) {
					return credentials.access;
				},
			});

			await authStorage.set(provider, {
				type: "oauth",
				access: "expired-access",
				refresh: "shared-refresh",
				expires: Date.now() - 60_000,
			});
			await peer.reload();
			const credentialId = store.listAuthCredentials(provider)[0]?.id;
			if (credentialId === undefined) throw new Error("credential missing");
			await expect(authStorage.refreshCredentialById(credentialId)).rejects.toThrow("temporary refresh failure");
			const startedAt = Date.now();
			await expect(peer.refreshCredentialById(credentialId)).rejects.toThrow("temporary refresh failure");
			expect(Date.now() - startedAt).toBeLessThan(1_000);
			expect(refreshCalls).toBe(2);
		} finally {
			peerStore.close();
		}
	});

	test("preserves a provider rejection and replay memo when lease release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-provider-rejection";
		const originalError = new Error("provider rejected refresh");
		let refreshCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Release Provider Rejection",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken() {
				refreshCalls += 1;
				throw originalError;
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "release-access",
			refresh: "release-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		const releaseSpy = vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});
		const warnSpy = vi.spyOn(logger, "warn");

		await expect(authStorage.refreshCredentialById(credentialId)).rejects.toBe(originalError);
		await expect(authStorage.getApiKey(provider, "release-provider-rejection")).resolves.toBeUndefined();
		expect(refreshCalls).toBe(1);
		expect(releaseSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(warnSpy).toHaveBeenCalledWith(
			"OAuth refresh lease release failed",
			expect.objectContaining({
				provider,
				credentialId,
				error: "SQLITE_BUSY",
			}),
		);
		expect(warnSpy.mock.calls.flat().join(" ")).not.toContain("release-refresh-token");
	});

	test("memoizes an internal timeout when lease release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-timeout";
		const refreshStarted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		let refreshCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Release Timeout",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken() {
				refreshCalls += 1;
				refreshStarted.resolve();
				await releaseRefresh.promise;
				return {
					access: "late-access",
					refresh: "late-refresh",
					expires: Date.now() + 60 * 60_000,
				};
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "timeout-access",
			refresh: "timeout-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});

		const timeoutSignal = AbortSignal.timeout(50);
		const refresh = authStorage.refreshCredentialById(credentialId, timeoutSignal);
		await refreshStarted.promise;
		await expect(refresh).rejects.toThrow();
		releaseRefresh.reject(new Error("release refresh cancelled"));
		await expect(authStorage.getApiKey(provider, "release-timeout")).resolves.toBeUndefined();
		expect(refreshCalls).toBe(1);
	});

	test("preserves a caller abort and allows the next refresh when release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-abort";
		const refreshStarted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		let refreshCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Release Abort",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken(credentials) {
				refreshCalls += 1;
				refreshStarted.resolve();
				await releaseRefresh.promise;
				return { ...credentials, access: "aborted-late-access" };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "abort-access",
			refresh: "abort-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});
		const controller = new AbortController();
		const refresh = authStorage.refreshCredentialById(credentialId, controller.signal);
		await refreshStarted.promise;
		controller.abort();
		await expect(refresh).rejects.toThrow();
		releaseRefresh.resolve();
		await expect(authStorage.getApiKey(provider, "release-abort")).resolves.toBe("aborted-late-access");
		expect(refreshCalls).toBe(2);
	});

	test("preserves a claim failure when lease release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-claim";
		const claimError = new Error("claim failed");
		await authStorage.set(provider, {
			type: "oauth",
			access: "claim-access",
			refresh: "claim-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		const claim = store.claimOAuthRefreshLease!.bind(store);
		vi.spyOn(store, "claimOAuthRefreshLease").mockImplementation((...args) => {
			claim(...args);
			throw claimError;
		});
		vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});

		await expect(authStorage.refreshCredentialById(credentialId)).rejects.toBe(claimError);
	});

	test("preserves a synchronous provider dispatch failure when release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-sync";
		const originalError = new Error("synchronous provider failure");
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Release Sync",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			refreshToken() {
				throw originalError;
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "sync-access",
			refresh: "sync-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});

		await expect(authStorage.refreshCredentialById(credentialId)).rejects.toBe(originalError);
	});

	test("memoizes lost refresh ownership when lease release fails", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-release-ownership";
		let refreshCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Release Ownership",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken(credentials) {
				refreshCalls += 1;
				return { ...credentials, access: "ownership-access" };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "ownership-old-access",
			refresh: "ownership-refresh-token",
			expires: Date.now() - 60_000,
		});
		const credentialId = store.listAuthCredentials(provider)[0]!.id;
		vi.spyOn(store, "completeOAuthRefreshLease").mockReturnValue(false);
		vi.spyOn(store, "releaseOAuthRefreshLease").mockImplementation(() => {
			throw sqliteBusyError();
		});

		await expect(authStorage.refreshCredentialById(credentialId)).rejects.toThrow("ownership was lost");
		await expect(authStorage.getApiKey(provider, "release-ownership")).resolves.toBeUndefined();
		expect(refreshCalls).toBe(1);
	});

	test("keeps an unknown OAuth provider active until it registers", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-late-registration";
		await authStorage.set(provider, {
			type: "oauth",
			access: "late-access",
			refresh: "late-refresh",
			expires: Date.now() - 60_000,
		});

		expect(await authStorage.getApiKey(provider, "unknown-provider")).toBeUndefined();
		expect(events).toHaveLength(0);
		expect(store.listAuthCredentials(provider)).toHaveLength(1);
		expect(authStorage.list()).toContain(provider);
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Late Registration",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken(credentials) {
				return { ...credentials, access: "late-refreshed-access", refresh: "late-refreshed-refresh" };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await expect(authStorage.getApiKey(provider, "registered-provider")).resolves.toBe("late-refreshed-access");
		expect(store.listAuthCredentials(provider)).toHaveLength(1);
	});

	test("retains the dispatched row ID after a peer refresh changes its OAuth access token", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-row-id-preservation";
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Row ID Preservation",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken(credentials) {
				return credentials;
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await authStorage.set(provider, {
			type: "oauth",
			access: "dispatch-access",
			refresh: "dispatch-refresh",
			expires: Date.now() + 60 * 60_000,
		});
		const credentialRowId = store.listAuthCredentials(provider)[0]?.id;
		if (credentialRowId === undefined) throw new Error("test setup did not persist the OAuth row");

		const resolved = await authStorage.getApiKeyWithCredentialRowId(provider, "compaction-session");
		expect(resolved).toEqual({ apiKey: "dispatch-access", credentialRowId });

		store.updateAuthCredential(credentialRowId, {
			type: "oauth",
			access: "peer-refreshed-access",
			refresh: "peer-refreshed-token",
			expires: Date.now() + 60 * 60_000,
		});
		await authStorage.reload();

		expect(await authStorage.getCredentialRowIdsMatchingApiKey(provider, "dispatch-access")).toEqual([]);
		expect(resolved.credentialRowId).toBe(credentialRowId);
	});

	test("releases a lease when the replay guard rethrows a memoized refresh failure", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const provider = "unit-oauth-replay-guard-lease-release";
		let refreshCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Unit OAuth Replay Guard Lease Release",
			sourceId: "auth-storage-oauth-refresh-race-test",
			async login() {
				return { access: "unused", refresh: "unused", expires: Date.now() + 60 * 60_000 };
			},
			async refreshToken() {
				refreshCalls += 1;
				throw new Error("temporary refresh failure");
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});

		await authStorage.set(provider, {
			type: "oauth",
			access: "expired-access",
			refresh: "replay-guard-refresh",
			expires: Date.now() - 60_000,
		});
		await expect(authStorage.getApiKey(provider, "replay-first")).resolves.toBeUndefined();
		await expect(authStorage.getApiKey(provider, "replay-second")).resolves.toBeUndefined();
		expect(refreshCalls).toBe(1);

		const readonlyDb = new Database(path.join(tempDir, "agent.db"), { readonly: true });
		try {
			const row = readonlyDb.prepare("SELECT COUNT(*) AS count FROM oauth_refresh_leases").get() as
				| { count?: number }
				| undefined;
			expect(row?.count).toBe(0);
		} finally {
			readonlyDb.close();
		}
	});

	test.each([
		"reclaim",
		"renew",
	])("blocks base-version lease SQL after an indeterminate refresh (%s)", async operation => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		await authStorage.set("anthropic", {
			type: "oauth",
			access: "rejected-access",
			refresh: "consumed-refresh",
			expires: Date.now() + 3_600_000,
		});
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		// Open before the intent is recorded, like an already-running older process.
		const baseDb = new Database(path.join(tempDir, "agent.db"));
		try {
			const claim = store.claimOAuthRefreshLease(id, "consumed-refresh", true, "head-owner", Date.now(), 50);
			if (claim.kind !== "claimed") throw new Error("Expected initial lease");
			store.markRejectedOAuthRefreshAttempt(claim.lease);
			if (operation === "reclaim") baseDb.run("UPDATE oauth_refresh_leases SET expires_at = 0");
			store.close();
			store = null;
			// The base claimer has no marker lookup. Exercise its actual reclaim and
			// same-owner renewal SQL, including the transaction around delete/insert.
			const baseClaim = baseDb.transaction(() => {
				const active = baseDb
					.query("SELECT owner, expires_at FROM oauth_refresh_leases WHERE credential_id = ?")
					.get(id) as { owner: string; expires_at: number };
				if (operation === "renew") {
					baseDb
						.query("UPDATE oauth_refresh_leases SET expires_at = ? WHERE credential_id = ? AND owner = ?")
						.run(Date.now() + 60_000, id, "head-owner");
				} else {
					if (active.expires_at > Date.now()) return;
					baseDb.query("DELETE FROM oauth_refresh_leases WHERE credential_id = ?").run(id);
					baseDb
						.query(
							"INSERT INTO oauth_refresh_leases (credential_id, owner, token_fingerprint, expires_at) VALUES (?, ?, ?, ?)",
						)
						.run(id, "base-owner", claim.lease.tokenFingerprint, Date.now() + 60_000);
				}
			});
			expect(() => baseClaim.immediate()).toThrow("OAuth refresh outcome is indeterminate");
			expect(baseDb.query("SELECT owner FROM oauth_refresh_leases WHERE credential_id = ?").get(id)).toEqual({
				owner: "head-owner",
			});
		} finally {
			baseDb.close();
		}
	});

	test("blocks expired unmarked legacy leases, isolates credentials, and never steals an active lease", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		await authStorage.set("anthropic", [
			{ type: "oauth", access: "a", refresh: "first-secret", expires: Date.now() - 60_000 },
			{ type: "oauth", access: "b", refresh: "second-secret", expires: Date.now() - 60_000 },
		]);
		const [first, second] = store.listAuthCredentials("anthropic");
		if (!first || !second) throw new Error("credentials missing");
		const now = Date.now();
		const firstClaim = store.claimOAuthRefreshLease(first.id, "first-secret", false, "owner-a", now, 50);
		expect(firstClaim.kind).toBe("claimed");
		const forcedPeerClaim = store.claimOAuthRefreshLease(first.id, "first-secret", true, "owner-b", now + 1, 50);
		expect(forcedPeerClaim.kind).toBe("busy");
		const secondClaim = store.claimOAuthRefreshLease(second.id, "second-secret", false, "owner-b", now + 1, 50);
		expect(secondClaim.kind).toBe("claimed");
		// Base processes persisted only the lease before spending the token.
		store.close();
		const reopened = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		store = reopened;
		for (const force of [false, true]) {
			expect(() =>
				reopened.claimOAuthRefreshLease(first.id, "first-secret", force, "owner-b", now + 1000, 50),
			).toThrow("indeterminate");
		}
		if (firstClaim.kind === "claimed") expect(firstClaim.lease.tokenFingerprint).not.toContain("first-secret");
	});

	test("login inventory follows a peer's refresh without replaying its token", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const reader = store;
		await authStorage.set("anthropic", { type: "oauth", access: "old", refresh: "token", expires: 1 });
		const loginRow = () => reader.listCredentialInventory("anthropic", { includeLoginState: true })[0]!;
		const peer = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		try {
			const claim = peer.claimOAuthRefreshLease(loginRow().id, "token", false, "peer", Date.now(), 60_000);
			if (claim.kind !== "claimed") throw new Error("Expected peer lease");
			peer.markRejectedOAuthRefreshAttempt(claim.lease);
			expect(loginRow().requiresReauth).toBeUndefined();
			peer.releaseOAuthRefreshLease(claim.lease);
			expect(loginRow().requiresReauth).toBe(true);
			const id = claim.lease.credentialId;
			peer.updateAuthCredential(id, { type: "oauth", access: "new", refresh: "replacement", expires: 1 });
			const updated = loginRow();
			expect(updated).toMatchObject({ id, disabled: false });
			expect(updated.requiresReauth).toBeUndefined();
		} finally {
			peer.close();
		}
	});

	test("commits an indeterminate marker when rejecting an expired legacy lease and fences base claimers", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const sqliteStore = store;
		await authStorage.set("anthropic", {
			type: "oauth",
			access: "legacy-access",
			refresh: "legacy-refresh",
			expires: Date.now() - 60_000,
		});
		const id = sqliteStore.listAuthCredentials("anthropic")[0]!.id;
		const now = Date.now();
		const initial = sqliteStore.claimOAuthRefreshLease(id, "legacy-refresh", false, "legacy-owner", now, 50);
		if (initial.kind !== "claimed") throw new Error("Expected initial legacy lease");
		const baseDb = new Database(path.join(tempDir, "agent.db"));
		try {
			// Expire the lease without a marker, like an interrupted base-version owner.
			baseDb.run("UPDATE oauth_refresh_leases SET expires_at = 0");
			expect(() =>
				sqliteStore.claimOAuthRefreshLease(id, "legacy-refresh", false, "head-owner", now + 1000, 50),
			).toThrow("indeterminate");
			expect(() =>
				sqliteStore.claimOAuthRefreshLease(id, "legacy-refresh", true, "head-owner", now + 1000, 50),
			).toThrow("indeterminate");
			expect(
				baseDb
					.query("SELECT token_fingerprint FROM oauth_rejected_refresh_attempts WHERE credential_id = ?")
					.get(id),
			).toEqual({ token_fingerprint: initial.lease.tokenFingerprint });
			// A base-version claimer cannot delete the expired lease and re-insert the token.
			const baseClaim = baseDb.transaction(() => {
				baseDb.query("DELETE FROM oauth_refresh_leases WHERE credential_id = ?").run(id);
				baseDb
					.query(
						"INSERT INTO oauth_refresh_leases (credential_id, owner, token_fingerprint, expires_at) VALUES (?, ?, ?, ?)",
					)
					.run(id, "base-owner", initial.lease.tokenFingerprint, now + 60_000);
			});
			expect(() => baseClaim.immediate()).toThrow("OAuth refresh outcome is indeterminate");
			expect(baseDb.query("SELECT owner FROM oauth_refresh_leases WHERE credential_id = ?").get(id)).toEqual({
				owner: "legacy-owner",
			});
		} finally {
			baseDb.close();
		}
	});

	test("a cancelled rejected-token waiter's marker retires on base-version completion and recovers", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const sqliteStore = store;
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", {
			type: "oauth",
			access: "rejected-access",
			refresh: "shared-refresh",
			expires: Date.now() + 3_600_000,
		});
		const id = sqliteStore.listAuthCredentials("anthropic")[0]!.id;
		const fingerprint = crypto.createHash("sha256").update("shared-refresh").digest("hex");
		const baseDb = new Database(path.join(tempDir, "agent.db"));
		try {
			// A base-version owner already holds the live refresh lease.
			baseDb
				.query(
					"INSERT INTO oauth_refresh_leases (credential_id, owner, token_fingerprint, expires_at) VALUES (?, ?, ?, ?)",
				)
				.run(id, "base-owner", fingerprint, Date.now() + 60_000);

			// The head waiter marks intent and returns busy, then is cancelled without polling again.
			const waiter = sqliteStore.claimOAuthRefreshLease(
				id,
				"shared-refresh",
				false,
				"head-waiter",
				Date.now(),
				60_000,
				undefined,
				"rejected-access",
			);
			expect(waiter.kind).toBe("busy");
			expect(
				baseDb
					.query("SELECT token_fingerprint FROM oauth_rejected_refresh_attempts WHERE credential_id = ?")
					.get(id),
			).toEqual({ token_fingerprint: fingerprint });

			// The base owner completes successfully with the refresh token unchanged.
			const row = baseDb
				.query("SELECT credential_type, data, identity_key FROM auth_credentials WHERE id = ?")
				.get(id) as { credential_type: string; data: string; identity_key: string | null };
			const updatedData = JSON.stringify({
				...(JSON.parse(row.data) as Record<string, unknown>),
				access: "base-completed-access",
				expires: Date.now() + 3_600_000,
			});
			const baseComplete = baseDb.transaction(() => {
				baseDb
					.query(
						"UPDATE auth_credentials SET credential_type = ?, data = ?, identity_key = ?, revision = revision + 1, updated_at = strftime('%s','now') WHERE id = ?",
					)
					.run(row.credential_type, updatedData, row.identity_key, id);
				baseDb
					.query("DELETE FROM oauth_refresh_leases WHERE credential_id = ? AND owner = ?")
					.run(id, "base-owner");
			});
			baseComplete.immediate();
			expect(
				baseDb
					.query("SELECT COUNT(*) AS count FROM oauth_rejected_refresh_attempts WHERE credential_id = ?")
					.get(id),
			).toEqual({ count: 0 });
			expect(
				baseDb.query("SELECT COUNT(*) AS count FROM oauth_refresh_leases WHERE credential_id = ?").get(id),
			).toEqual({ count: 0 });

			// A later head refresh is no longer rejected as indeterminate.
			await authStorage.reload();
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue({
				access: "head-refreshed-access",
				refresh: "shared-refresh",
				expires: Date.now() + 3_600_000,
			});
			await authStorage.refreshCredentialById(id);
			expect(sqliteStore.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({
				type: "oauth",
				access: "head-refreshed-access",
				refresh: "shared-refresh",
			});
		} finally {
			baseDb.close();
		}
	});

	test("retains a cancelled rejected-token waiter's marker when a base-version owner releases", async () => {
		if (!authStorage || !(store instanceof SqliteAuthCredentialStore)) throw new Error("test setup failed");
		const sqliteStore = store;
		authStorage.setUsageProbeMode("cache-only");
		await authStorage.set("anthropic", {
			type: "oauth",
			access: "rejected-access",
			refresh: "shared-refresh",
			expires: Date.now() + 3_600_000,
		});
		const id = sqliteStore.listAuthCredentials("anthropic")[0]!.id;
		const fingerprint = crypto.createHash("sha256").update("shared-refresh").digest("hex");
		const baseDb = new Database(path.join(tempDir, "agent.db"));
		try {
			baseDb
				.query(
					"INSERT INTO oauth_refresh_leases (credential_id, owner, token_fingerprint, expires_at) VALUES (?, ?, ?, ?)",
				)
				.run(id, "base-owner", fingerprint, Date.now() + 60_000);

			// The head waiter marks intent and returns busy, then is cancelled without polling again.
			const waiter = sqliteStore.claimOAuthRefreshLease(
				id,
				"shared-refresh",
				false,
				"head-waiter",
				Date.now(),
				60_000,
				undefined,
				"rejected-access",
			);
			expect(waiter.kind).toBe("busy");

			// A metadata-only write during the lease window must not retire the marker.
			const row = baseDb
				.query("SELECT credential_type, data, identity_key FROM auth_credentials WHERE id = ?")
				.get(id) as { credential_type: string; data: string; identity_key: string | null };
			const metadataData = JSON.stringify({
				...(JSON.parse(row.data) as Record<string, unknown>),
				organizationName: "metadata-only-org",
			});
			baseDb
				.query(
					"UPDATE auth_credentials SET credential_type = ?, data = ?, identity_key = ?, revision = revision + 1, updated_at = strftime('%s','now') WHERE id = ?",
				)
				.run(row.credential_type, metadataData, row.identity_key, id);
			expect(
				baseDb
					.query("SELECT COUNT(*) AS count FROM oauth_rejected_refresh_attempts WHERE credential_id = ?")
					.get(id),
			).toEqual({ count: 1 });

			// An uncertain base release deletes only its lease; the marker stays fenced.
			baseDb.query("DELETE FROM oauth_refresh_leases WHERE credential_id = ? AND owner = ?").run(id, "base-owner");
			expect(
				baseDb
					.query("SELECT COUNT(*) AS count FROM oauth_rejected_refresh_attempts WHERE credential_id = ?")
					.get(id),
			).toEqual({ count: 1 });
			expect(() =>
				sqliteStore.claimOAuthRefreshLease(id, "shared-refresh", true, "head-owner", Date.now(), 50),
			).toThrow("indeterminate");
		} finally {
			baseDb.close();
		}
	});
});
