import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { snapshotCredentialSchema, writableAuthCredentialSchema } from "../src/auth-broker/wire-schemas";
import {
	AuthStorage,
	bindCredentialToOrigin,
	credentialMatchesOrigin,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";
import { registerOAuthProvider, unregisterOAuthProviders } from "../src/utils/oauth";
import { withEnv } from "./helpers";

const provider = "fixture-origin";
const origin = "https://api.example";
const baseUrl = `${origin}/v2`;
const other = "https://other.example";
const key = { type: "api_key" as const, key: "fixture-literal" };

test("explicit save binds only the canonical HTTP(S) origin", () => {
	const bound = bindCredentialToOrigin(key, "https://API.example:443/v1?version=3");
	expect(bound).toEqual({ ...key, origin });
	expect(credentialMatchesOrigin(bound, baseUrl)).toBe(true);
	expect(credentialMatchesOrigin(bindCredentialToOrigin(key, "http://[::1]:80/v1"), "http://[::1]")).toBe(true);
	for (const url of [undefined, other, "http://api.example", `${origin}:444`, `${origin}.test`, "invalid"]) {
		expect(credentialMatchesOrigin(bound, url)).toBe(false);
		expect(credentialMatchesOrigin(key, url)).toBe(true);
	}
	for (const invalid of ["file:///tmp", "https://user@api.example", "not a URL", `${origin}/#fragment`]) {
		expect(() => bindCredentialToOrigin(key, invalid)).toThrow();
	}
	for (const schema of [writableAuthCredentialSchema, snapshotCredentialSchema]) {
		expect(schema.parse(bound)).toEqual(bound);
		expect(schema.parse(key)).toEqual(key);
		for (const invalid of ["", `${origin}/`, baseUrl, `${origin}:443`, "ftp://api.example", null]) {
			expect(schema.safeParse({ ...key, origin: invalid }).success).toBe(false);
		}
	}
});

describe("stored credentials respect the saved destination", () => {
	let directory: string;
	let store: SqliteAuthCredentialStore;
	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-auth-origin-"));
		store = await SqliteAuthCredentialStore.open(path.join(directory, "agent.db"));
	});
	afterEach(async () => {
		unregisterOAuthProviders(provider);
		store.close();
		await fs.rm(directory, { recursive: true, force: true });
	});

	test("login captures the approved destination before prompting for keys or OAuth", async () => {
		const auth = new AuthStorage(store);
		const options = { baseUrl };
		const ctrl = { onAuth: vi.fn(), onPrompt: async () => key.key };
		// @ts-expect-error Exercise untyped callers that omit the required destination.
		const loginWithoutDestination = () => auth.login(provider, ctrl);
		const oauth = { access: "access", refresh: "refresh", email: "user@example.com", expires: Date.now() + 3600_000 };
		const login = vi.fn(async () => {
			options.baseUrl = other;
			return key.key;
		});
		registerOAuthProvider({ id: provider, name: provider, sourceId: provider, login });
		await expect(loginWithoutDestination()).rejects.toThrow("approved API base URL");
		await expect(auth.login(provider, ctrl, { baseUrl: "invalid" })).rejects.toThrow("base URL");
		expect(login).not.toHaveBeenCalled();
		expect(store.listAuthCredentials(provider)).toEqual([]);
		await auth.login(provider, ctrl, options);
		await expect(loginWithoutDestination()).rejects.toThrow("approved API base URL");
		expect(login).toHaveBeenCalledTimes(1);
		expect(store.getApiKey(provider, other)).toBeNull();
		expect(store.listAuthCredentials(provider)[0]?.credential).toEqual({ ...key, origin });
		await auth.logout(provider);
		unregisterOAuthProviders(provider);
		const oauthLogin = vi.fn(async () => {
			options.baseUrl = other;
			return { ...oauth, origin: other };
		});
		registerOAuthProvider({ id: provider, name: provider, sourceId: provider, login: oauthLogin });
		await expect(loginWithoutDestination()).rejects.toThrow("approved API base URL");
		expect(oauthLogin).not.toHaveBeenCalled();
		expect(store.listAuthCredentials(provider)).toEqual([]);
		await auth.set(provider, { type: "oauth", ...oauth });
		options.baseUrl = baseUrl;
		await auth.login(provider, ctrl, options);
		await expect(loginWithoutDestination()).rejects.toThrow("approved API base URL");
		expect(oauthLogin).toHaveBeenCalledTimes(1);
		expect(store.getOAuth(provider, other)).toBeNull();
		expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([
			{ type: "oauth", ...oauth, origin },
		]);
	});

	for (const previous of [undefined, origin]) {
		test(`refresh started at ${previous ?? "legacy"} cannot undo a concurrent rebind`, async () => {
			const auth = new AuthStorage(store);
			const oauth = {
				type: "oauth" as const,
				access: "initial",
				refresh: "same-refresh",
				email: "user@example.com",
				expires: Date.now() + 3600_000,
			};
			await auth.set(provider, previous ? { ...oauth, origin: previous } : oauth);
			const { id } = store.listAuthCredentials(provider)[0]!;
			const claim = store.claimOAuthRefreshLease(id, oauth.refresh, true, "fixture", Date.now(), 60_000);
			if (claim.kind !== "claimed") throw new Error("Expected a refresh lease");
			const rebound = { ...oauth, origin: other, access: "new-login" };
			await auth.set(provider, rebound);
			expect(store.listAuthCredentials(provider)[0]?.id).toBe(id);
			expect(store.completeOAuthRefreshLease(claim.lease, { ...claim.credential, access: "stale" })).toBe(false);
			expect(store.getOAuth(provider, origin)).toBeNull();
			expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([rebound]);
		});
	}

	test("duplicate imports cannot strip or redirect a saved binding", async () => {
		const auth = new AuthStorage(store);
		const bound = bindCredentialToOrigin(key, baseUrl);
		const result = await auth.importCredentialIfProviderEmpty(provider, bound);
		expect(result.entries[0]?.credential).toEqual(bound);
		for (const duplicate of [key, bindCredentialToOrigin(key, other)]) {
			const skipped = await auth.importCredentialIfAbsent(provider, duplicate);
			expect(skipped.inserted).toBe(false);
			expect(store.listAuthCredentials(provider)[0]?.credential).toEqual(bound);
		}
	});

	test("bound command rows are filtered before resolution, including discovery, pins and env overrides", async () => {
		const resolve = vi.fn(async () => "fixture-resolved");
		const auth = new AuthStorage(store, { configValueResolver: resolve });
		await auth.set(provider, bindCredentialToOrigin({ ...key, key: "!fixture-command" }, baseUrl));
		const row = store.listAuthCredentials(provider)[0]!;
		expect(row.credential.origin).toBe(origin);
		const credentialSelector = { kind: "id" as const, value: String(row.id) };
		await auth.resolveStoredApiKeys(provider);
		await auth.resolveStoredApiKeys(provider, other);
		expect(await auth.getApiKey(provider)).toBeUndefined();
		expect(await auth.getApiKey(provider, undefined, { baseUrl: other, credentialSelector })).toBeUndefined();
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBeUndefined();
		auth.setConfigApiKey(provider, "fixture-env", { envSourced: true });
		expect(await auth.getApiKey(provider, undefined, { baseUrl: other })).toBe("fixture-env");
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBe("fixture-env");
		expect(resolve).not.toHaveBeenCalled();
		expect(await auth.getApiKey(provider, undefined, { baseUrl })).toBe("fixture-resolved");
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBe("fixture-env");
	});

	test("binds only legacy unbound rows to the old origin", async () => {
		const auth = new AuthStorage(store);
		const boundOther = bindCredentialToOrigin(key, other);
		await auth.set(provider, [key, boundOther]);
		expect(await auth.bindUnboundCredentialsToOrigin(provider, baseUrl)).toBe(1);
		const rows = store.listAuthCredentials(provider).map(row => row.credential);
		expect(rows).toEqual([{ ...key, origin }, boundOther]);
		// Already-bound rows are untouched and a second pass is a no-op.
		expect(await auth.bindUnboundCredentialsToOrigin(provider, other)).toBe(0);
		expect(store.listAuthCredentials(provider).map(row => row.credential)).toEqual([{ ...key, origin }, boundOther]);
	});

	test("write-lock origin pin catches an unbound row added after the initial bind", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		expect(await auth.bindUnboundCredentialsToOrigin(provider, baseUrl)).toBe(1);
		const late = await SqliteAuthCredentialStore.open(path.join(directory, "agent.db"));
		try {
			late.upsertAuthCredentialForProvider(provider, { type: "api_key", key: "sk-late-originless" });
			let inside: string | undefined;
			auth.underCredentialWriteLockWithOriginPin(provider, baseUrl, () => {
				inside = store
					.listAuthCredentials(provider)
					.find(row => row.credential.type === "api_key" && row.credential.key === "sk-late-originless")
					?.credential.origin;
			});
			expect(inside).toBe(origin);
			expect(store.listAuthCredentials(provider).map(row => row.credential.origin)).toEqual([origin, origin]);
		} finally {
			late.close();
		}
	});

	test("late origin pin commits before the final lock so a crash after rename cannot unpin it", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		const late = await SqliteAuthCredentialStore.open(path.join(directory, "agent.db"));
		try {
			late.upsertAuthCredentialForProvider(provider, { type: "api_key", key: "sk-late-originless" });
			let observed: string | undefined;
			expect(() =>
				auth.underCredentialWriteLockWithOriginPin(provider, baseUrl, () => {
					observed = late
						.listAuthCredentials(provider)
						.find(row => row.credential.type === "api_key" && row.credential.key === "sk-late-originless")
						?.credential.origin;
					throw new Error("simulated exit after rename");
				}),
			).toThrow("simulated exit after rename");
			expect(observed).toBe(origin);
			expect(store.listAuthCredentials(provider).map(row => row.credential.origin)).toEqual([origin, origin]);
		} finally {
			late.close();
		}
	});

	test("origin pin retries when an unbound row appears before the final commit lock", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		const late = await SqliteAuthCredentialStore.open(path.join(directory, "agent.db"));
		const originalLock = store.withWriteLock.bind(store);
		let lockCalls = 0;
		vi.spyOn(store, "withWriteLock").mockImplementation(<T>(fn: () => T): T => {
			lockCalls += 1;
			if (lockCalls === 1) {
				late.upsertAuthCredentialForProvider(provider, { type: "api_key", key: "sk-raced-originless" });
			}
			return originalLock(fn);
		});
		try {
			let inside: string | undefined;
			auth.underCredentialWriteLockWithOriginPin(provider, baseUrl, () => {
				inside = store
					.listAuthCredentials(provider)
					.find(row => row.credential.type === "api_key" && row.credential.key === "sk-raced-originless")
					?.credential.origin;
			});
			expect(lockCalls).toBe(2);
			expect(inside).toBe(origin);
			expect(store.listAuthCredentials(provider).map(row => row.credential.origin)).toEqual([origin, origin]);
		} finally {
			late.close();
		}
	});

	test("legacy reads do not bind; a same-key re-save survives reopening SQLite", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		expect(await auth.peekApiKey(provider, { baseUrl })).toBe(key.key);
		expect(await auth.getApiKey(provider, undefined, { baseUrl: other })).toBe(key.key);
		expect(store.listAuthCredentials(provider)[0]?.credential.origin).toBeUndefined();
		await auth.set(provider, bindCredentialToOrigin(key, baseUrl));
		store.close();
		store = await SqliteAuthCredentialStore.open(path.join(directory, "agent.db"));
		expect(store.getApiKey(provider, other)).toBeNull();
		expect(store.getApiKey(provider, origin)).toBe(key.key);
	});

	test("public Copilot OAuth pins GitHub usage without changing inference authority", async () => {
		const copilot = "github-copilot";
		const inference = "https://api.githubcopilot.com";
		const urls: string[] = [];
		const auth = new AuthStorage(store, {
			usageFetch: (async (input: string | Request | URL) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return Response.json({ copilot_plan: "individual", quota_snapshots: {} });
			}) as typeof fetch,
		});
		const oauth = {
			type: "oauth" as const,
			access: "fixture",
			refresh: "fixture",
			accountId: "example",
			expires: Date.now() + 3600_000,
		};
		await auth.set(copilot, bindCredentialToOrigin(oauth, inference));
		for (const url of [other, `${inference}.example`, `${inference}:8443`, "http://api.githubcopilot.com"]) {
			await auth.fetchUsageReports({ provider: copilot, baseUrlResolver: () => url });
		}
		expect(urls).toEqual([]);
		await auth.fetchUsageReports({ provider: copilot, baseUrlResolver: () => `${inference}/v1` });
		expect(urls).toEqual(["https://api.github.com/copilot_internal/user"]);
		expect(store.listAuthCredentials(copilot)[0]?.credential.origin).toBe(inference);
		expect(credentialMatchesOrigin(store.listAuthCredentials(copilot)[0]!.credential, "https://api.github.com")).toBe(
			false,
		);
	});

	test("startup quarantine blocks usage and account probes for originless stored rows", async () => {
		const fetchUsage = vi.fn(async () => null);
		const auth = new AuthStorage(store, {
			usageProviderResolver: candidate =>
				candidate === provider
					? ({
							id: candidate,
							supports: () => true,
							resolveUsageBaseUrl: (request: { baseUrl?: string }) => request.baseUrl,
							fetchUsage,
						} as never)
					: undefined,
		});
		await auth.set(provider, {
			type: "oauth",
			access: "access",
			refresh: "refresh",
			expires: Date.now() + 3600_000,
		});
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		expect(await auth.fetchUsageReports({ provider: provider as never, baseUrlResolver: () => baseUrl })).toEqual([]);
		const health = await auth.checkCredentials({
			provider: provider as never,
			baseUrlResolver: () => baseUrl,
		});
		expect(health[0]?.ok).toBeNull();
		expect(health[0]?.reason).toContain("origin");
		expect(fetchUsage).not.toHaveBeenCalled();
	});

	describe("binding keys saved before origins were recorded", () => {
		const origins = () =>
			store
				.listAuthCredentials(provider)
				.map(({ credential }) => [
					credential.type === "api_key" ? credential.key : credential.type,
					credential.origin,
				]);

		test("binds the key that was used, so the provider works there and nowhere else", async () => {
			const before = new AuthStorage(store);
			await before.set(provider, key);
			const recorded = before.getProviderEvidenceGeneration(provider, key.key);
			before.reconcileAmbiguousLegacyCredentialOrigins([provider]);

			const auth = new AuthStorage(store);
			expect(auth.bindProvenLegacyApiKeys(provider, baseUrl, evidence => evidence === recorded)).toBe(true);
			auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
			expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
			expect(await auth.peekApiKey(provider, { baseUrl })).toBe(key.key);
			expect(await auth.peekApiKey(provider, { baseUrl: other })).toBeUndefined();
		});

		test("recognizes a key that was saved again during the older process", async () => {
			const before = new AuthStorage(store);
			await before.set(provider, key);
			const first = before.getProviderEvidenceGeneration(provider, key.key);
			for (const value of ["second", "third", key.key]) await before.set(provider, { ...key, key: value });
			const recorded = before.getProviderEvidenceGeneration(provider, key.key);
			expect(recorded).not.toBe(first);
			const auth = new AuthStorage(store);
			expect(auth.bindProvenLegacyApiKeys(provider, baseUrl, evidence => evidence === recorded)).toBe(true);
		});

		test("leaves the other keys and sign-ins of the provider unbound", async () => {
			const signIn = {
				type: "oauth" as const,
				access: "access",
				refresh: "refresh",
				expires: Date.now() + 3600_000,
			};
			const unused = { ...key, key: "fixture-unused" };
			const before = new AuthStorage(store);
			await before.set(provider, [unused, key, signIn]);
			const recorded = before.getProviderEvidenceGeneration(provider, key.key);
			const auth = new AuthStorage(store);
			expect(auth.bindProvenLegacyApiKeys(provider, baseUrl, evidence => evidence === recorded)).toBe(true);
			expect(Object.fromEntries(origins())).toEqual({
				[unused.key]: undefined,
				[key.key]: origin,
				oauth: undefined,
			});
		});

		test("does not bind when a runtime key was used instead of the stored one", async () => {
			const before = new AuthStorage(store);
			await before.set(provider, key);
			before.setRuntimeApiKey(provider, "fixture-runtime");
			const recorded = before.getProviderEvidenceGeneration(provider, "fixture-runtime");
			const auth = new AuthStorage(store);
			expect(auth.bindProvenLegacyApiKeys(provider, baseUrl, evidence => evidence === recorded)).toBe(false);
			expect(origins()).toEqual([[key.key, undefined]]);
		});

		test("an interrupted bind is completed by the next process", async () => {
			const before = new AuthStorage(store);
			await before.set(provider, key);
			const recorded = before.getProviderEvidenceGeneration(provider, key.key);
			const matches = (evidence: string) => evidence === recorded;
			{
				using _bind = vi.spyOn(store, "bindUnboundCredentialsToOrigin").mockImplementation(() => {
					throw new Error("database is locked");
				});
				expect(() => new AuthStorage(store).bindProvenLegacyApiKeys(provider, baseUrl, matches)).toThrow(
					"database is locked",
				);
			}
			expect(origins()).toEqual([[key.key, undefined]]);
			expect(new AuthStorage(store).bindProvenLegacyApiKeys(provider, baseUrl, matches)).toBe(true);
		});
	});

	test("originless imports after reconciliation are quarantined for configured providers", async () => {
		const auth = new AuthStorage(store);
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		await auth.importCredentialIfAbsent(provider, {
			type: "oauth",
			access: "late-access",
			refresh: "late-refresh",
			expires: Date.now() + 3600_000,
		});
		expect(await auth.getOAuthAccess(provider, undefined, { baseUrl })).toBeUndefined();
		await auth.reloadFresh();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await auth.getOAuthAccess(provider, undefined, { baseUrl })).toBeUndefined();
	});

	test("non-endpoint-owned configured providers stay unquarantined across reloads and imports", async () => {
		const importProvider = "fixture-non-store-import";
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider, importProvider], []);
		expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBe(key.key);
		await auth.reloadFresh();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBe(key.key);
		const oauth = {
			type: "oauth" as const,
			access: "late-access",
			refresh: "late-refresh",
			expires: Date.now() + 3600_000,
		};
		await auth.importCredentialIfAbsent(importProvider, oauth);
		expect(auth.getOriginBoundProviders().has(importProvider)).toBe(false);
		expect(await auth.getOAuthAccess(importProvider, undefined, { baseUrl: other })).toMatchObject({
			accessToken: "late-access",
		});
	});

	test("removing a configured endpoint retains quarantine across reloads and restarts", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		expect(auth.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await auth.peekApiKey(provider, { baseUrl })).toBeUndefined();

		// The provider stays configured but its baseUrl is removed: the prior quarantine must persist.
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider], []);
		expect(auth.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBeUndefined();
		await auth.reloadFresh();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await auth.peekApiKey(provider, { baseUrl })).toBeUndefined();

		// A restarted process sees the durable marker and keeps failing closed without a configured endpoint.
		const restarted = new AuthStorage(store);
		restarted.reconcileAmbiguousLegacyCredentialOrigins([provider], []);
		expect(restarted.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await restarted.peekApiKey(provider, { baseUrl: baseUrl })).toBeUndefined();

		// An explicit rebind clears the durable quarantine and restores resolution.
		await restarted.set(provider, bindCredentialToOrigin(key, baseUrl));
		expect(restarted.getOriginBoundProviders().has(provider)).toBe(false);
		expect(await restarted.getApiKey(provider, undefined, { baseUrl })).toBe(key.key);
	});

	test("non-endpoint-owned configured provider keeps stored apiKeyEnv precedence across broker snapshot reloads", async () => {
		const listeners = new Set<() => void>();
		const snapshotStore = new Proxy(store, {
			get(target, property) {
				if (property === "onSnapshotChanged") {
					return (listener: () => void) => {
						listeners.add(listener);
						return () => listeners.delete(listener);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const auth = new AuthStorage(snapshotStore);
		await auth.set(provider, key);
		auth.setConfigApiKey(provider, "fixture-env", { envSourced: true });
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider], []);
		await auth.reloadFresh();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
		expect(await auth.getApiKey(provider, undefined, { baseUrl: other })).toBe(key.key);
		for (const listener of listeners) listener();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
		expect(await auth.peekApiKey(provider, { baseUrl: other })).toBe(key.key);
	});

	test("post-startup broker imports are quarantined for configured providers", async () => {
		const listeners = new Set<() => void>();
		const snapshotStore = new Proxy(store, {
			get(target, property) {
				if (property === "onSnapshotChanged") {
					return (listener: () => void) => {
						listeners.add(listener);
						return () => listeners.delete(listener);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const auth = new AuthStorage(snapshotStore);
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		expect(auth.getOriginBoundProviders().has(provider)).toBe(false);
		store.upsertAuthCredentialForProvider(provider, {
			type: "oauth",
			access: "broker-access",
			refresh: "broker-refresh",
			expires: Date.now() + 3600_000,
		});
		for (const listener of listeners) listener();
		expect(auth.getOriginBoundProviders().has(provider)).toBe(true);
		expect(await auth.getOAuthAccess(provider, undefined, { baseUrl })).toBeUndefined();
	});

	test("reconciliation refreshes a stale originless cache after another process binds the row", async () => {
		const reader = new AuthStorage(store);
		await reader.set(provider, key);
		expect(await reader.peekApiKey(provider, { baseUrl: other })).toBe(key.key);
		// A concurrent process binds the persisted row to the previous origin without touching reader's cache.
		store.bindUnboundCredentialsToOrigin(provider, baseUrl);
		reader.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		expect(await reader.peekApiKey(provider, { baseUrl: other })).toBeUndefined();
		expect(await reader.getApiKey(provider, undefined, { baseUrl: other })).toBeUndefined();
		expect(await reader.getApiKey(provider, undefined, { baseUrl })).toBe(key.key);
	});

	test("Kiro OAuth accepts the official same-region CodeWhisperer and q hosts only", async () => {
		const auth = new AuthStorage(store);
		const oauth = bindCredentialToOrigin(
			{
				type: "oauth",
				access: "kiro-access",
				refresh: "kiro-refresh",
				expires: Date.now() + 3600_000,
			},
			"https://codewhisperer.us-east-1.amazonaws.com/",
		);
		await auth.set("kiro", oauth);
		expect(auth.credentialMatchesProviderOrigin("kiro", oauth, "https://q.us-east-1.amazonaws.com/")).toBe(true);
		expect(auth.credentialMatchesProviderOrigin("kiro", oauth, "https://q.eu-west-1.amazonaws.com/")).toBe(false);
		expect(auth.credentialMatchesProviderOrigin("kiro", oauth, other)).toBe(false);
		expect(
			auth.credentialMatchesProviderOrigin(
				"kiro",
				{ ...oauth, origin: "https://q.us-east-1.amazonaws.com" },
				"https://codewhisperer.us-east-1.amazonaws.com/",
			),
		).toBe(true);
		expect(
			await auth.getOAuthAccess("kiro", undefined, { baseUrl: "https://q.us-east-1.amazonaws.com/" }),
		).toMatchObject({ accessToken: "kiro-access" });
	});

	test("quarantine snapshot and restore support staged reload rollback", async () => {
		const auth = new AuthStorage(store);
		await auth.set(provider, key);
		const before = auth.getOriginBoundProviders();
		auth.reconcileAmbiguousLegacyCredentialOrigins([provider]);
		expect(await auth.peekApiKey(provider, { baseUrl })).toBeUndefined();
		auth.restoreOriginBoundProviders(before);
		expect(await auth.peekApiKey(provider, { baseUrl })).toBe(key.key);
	});

	test("OAuth mismatch cannot refresh; a matching refresh retains authority", async () => {
		await withEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
			const refresh = vi.fn(async () => ({ access: "rotated", refresh: "next", expires: Date.now() + 3600_000 }));
			const auth = new AuthStorage(store, { refreshOAuthCredential: refresh });
			const imported = await auth.importCredentialIfAbsent("anthropic", {
				type: "oauth",
				origin,
				access: "old",
				refresh: "previous",
				expires: 1,
			});
			expect(imported.entries[0]?.credential.origin).toBe(origin);
			expect(await auth.getOAuthAccess("anthropic", undefined, { baseUrl: other })).toBeUndefined();
			expect(await auth.getApiKey("anthropic")).toBeUndefined();
			expect(refresh).not.toHaveBeenCalled();
			expect(await auth.getApiKey("anthropic", undefined, { baseUrl })).toBe("rotated");
			expect(store.listAuthCredentials("anthropic")[0]?.credential).toMatchObject({ access: "rotated", origin });
			expect(await auth.peekApiKey("anthropic", { baseUrl: other })).toBeUndefined();
		});
	});
});
