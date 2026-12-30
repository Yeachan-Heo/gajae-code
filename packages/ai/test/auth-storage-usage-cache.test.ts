/**
 * Tests for the new usage-cache contracts introduced after the broker
 * migration surfaced Anthropic per-IP rate limits:
 *
 *   1. Per-credential cache stores the last successful report; failures
 *      DON'T overwrite a stale-but-good entry with null.
 *   2. With a stale-but-good entry, a failure serves the previous value
 *      (cached for a short cool-down) instead of dropping the credential
 *      from the report.
 *   3. Without a previous value, a failure returns null and DOES NOT cache —
 *      the next poll retries on the next request.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import fc from "fast-check";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	credentialMatchesOrigin,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "../src/auth-storage";
import type { UsageProvider, UsageReport } from "../src/usage";
import * as claudeUsage from "../src/usage/claude";
import { githubCopilotUsageProvider } from "../src/usage/github-copilot";

function anthropicReports(reports: UsageReport[] | null): UsageReport[] {
	return (reports ?? []).filter(r => r.provider === "anthropic");
}

const waitFor = (predicate: () => boolean, timeoutMs = 500): Promise<void> =>
	waitForCondition(predicate, timeoutMs, { intervalMs: 10 });

/**
 * Force every cache entry to look stale to AuthStorage WITHOUT dropping the
 * value. The cache layer is two-tier: the store-level `expiresAtSec` controls
 * whether `getCache` returns anything at all, and the JSON payload's own
 * `expiresAt` is what AuthStorage compares against `Date.now()` to decide if
 * the entry is fresh. Mutating only the inner expiresAt simulates time
 * passing while keeping the last-good value reachable for the failure path.
 */
function expireCachePayloads(store: ObservableStore): void {
	for (const [key, entry] of store.cache) {
		try {
			const parsed = JSON.parse(entry.value);
			// Just past freshness, still inside the 24h last-good retention window.
			parsed.expiresAt = Date.now() - 1;
			store.cache.set(key, { value: JSON.stringify(parsed), expiresAtSec: entry.expiresAtSec });
		} catch {
			// Non-JSON entries — leave alone.
		}
	}
}

/**
 * Simulate `ageMs` passing for every per-credential report: shift the report's
 * `fetchedAt` back and expire its freshness, and drop aggregate snapshots so
 * the next poll re-evaluates each credential.
 */
function ageStoredReports(store: ObservableStore, ageMs: number): void {
	for (const [key, entry] of store.cache) {
		if (key.includes("reports:")) {
			store.cache.delete(key);
			continue;
		}
		if (!key.includes("usage_cache:report:")) continue;
		const parsed = JSON.parse(entry.value);
		parsed.expiresAt = Date.now() - 1;
		if (parsed.value && typeof parsed.value.fetchedAt === "number") parsed.value.fetchedAt -= ageMs;
		store.cache.set(key, { value: JSON.stringify(parsed), expiresAtSec: entry.expiresAtSec });
	}
}

interface CacheEntry {
	value: string;
	expiresAtSec: number;
}

interface ObservableStore extends AuthCredentialStore {
	cache: Map<string, CacheEntry>;
	leaseCalls: number[];
}

/**
 * Minimal in-memory `AuthCredentialStore` exposing the cache so we can
 * assert what AuthStorage writes to it during usage fetches.
 */
function makeStore(rows: StoredAuthCredential[]): ObservableStore {
	const cache = new Map<string, CacheEntry>();
	const leaseCalls: number[] = [];
	const leaseOwners = new Map<string, string>();
	return {
		cache,
		leaseCalls,
		close() {},
		listAuthCredentials() {
			return rows;
		},
		updateAuthCredential() {},
		deleteAuthCredential() {},
		tryDisableAuthCredentialIfMatches() {
			return false;
		},
		replaceAuthCredentialsForProvider() {
			return rows;
		},
		upsertAuthCredentialForProvider() {
			return rows;
		},
		upsertAuthCredentialForProviderIfAbsent() {
			return { inserted: false, reason: "skipped-existing", provider: "anthropic", entries: rows };
		},
		deleteAuthCredentialsForProvider() {},
		getCache(key) {
			const entry = cache.get(key);
			if (!entry) return null;
			if (entry.expiresAtSec * 1000 <= Date.now()) return null;
			return entry.value;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		tryAcquireUsageFetchLease(key, owner, _nowMs, leaseMs) {
			leaseCalls.push(leaseMs);
			if (leaseOwners.has(key)) return false;
			leaseOwners.set(key, owner);
			return true;
		},
		releaseUsageFetchLease(key, owner) {
			if (leaseOwners.get(key) === owner) leaseOwners.delete(key);
		},
		allocateMonotonicSequence() {
			return 1;
		},
		cleanExpiredCache() {},
	};
}

function oauthRow(id: number, email: string): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `oat-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 3_600_000,
		accountId: `account-${id}`,
		email,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

function makeReport(account: string): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour" },
				amount: { used: 42, limit: 100, unit: "percent" },
				status: "ok",
			},
		],
		metadata: { email: account, accountId: `account-${account}` },
	};
}

it.each([
	"broker",
	"gateway",
])("checks bound %s rows against GitHub API destinations without a model URL", async mode => {
	const rows = [
		["https://api.github.com", undefined],
		["https://api.githubcopilot.com", undefined],
		["https://api.example.org", "example.org"],
		["https://api.github.com", "example.org"],
		["https://api.githubcopilot.com.example.org", undefined],
		["https://api.githubcopilot.com", "example.org"],
	].map(([origin, enterpriseUrl], index) => {
		const row = oauthRow(index + 1, `user${index}@example.org`);
		row.provider = "github-copilot";
		if (row.credential.type !== "oauth") throw new Error("Expected OAuth fixture");
		row.credential = { ...row.credential, origin, enterpriseUrl };
		return row;
	});
	const storage = new AuthStorage(makeStore(rows));
	const probe = vi.spyOn(githubCopilotUsageProvider, "fetchUsage").mockResolvedValue(null);
	try {
		await storage.reload();
		if (mode === "broker") {
			await storage.fetchUsageReports({ provider: "github-copilot" });
		} else {
			const results = await storage.checkCredentials({ provider: "github-copilot" });
			expect(results.filter(row => row.reason?.includes("origin")).map(row => row.id)).toEqual([4, 5, 6]);
		}
		expect(probe.mock.calls.map(([request]) => [request.credential.accessToken, request.baseUrl]).sort()).toEqual([
			["oat-1", "https://api.github.com"],
			["oat-2", "https://api.github.com"],
			["oat-3", "https://api.example.org"],
		]);
		const publicOAuth = rows[1]!.credential;
		expect(credentialMatchesOrigin(publicOAuth, "https://api.githubcopilot.com")).toBe(true);
		expect(credentialMatchesOrigin(publicOAuth, "https://api.github.com")).toBe(false);
	} finally {
		probe.mockRestore();
		storage.close();
	}
});

describe("AuthStorage usage cache: last-good failure fallback", () => {
	let store: ObservableStore;
	let storage: AuthStorage;

	beforeEach(async () => {
		store = makeStore([oauthRow(1, "a@example.com")]);
		// Restrict the resolver to anthropic. Without this, AuthStorage enumerates
		// every default provider and — for any provider whose `supports()` accepts
		// the matching `*_API_KEY` env var present on the test host — fans out a
		// real network fetch per poll. 3 polls × N real fetches blows past the 5s
		// test budget intermittently.
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	it("caches a successful report and replays it on a second poll", async () => {
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return goldReport;
		});

		const first = anthropicReports(await storage.fetchUsageReports());
		expect(first).toHaveLength(1);
		expect(calls).toBe(1);

		const second = anthropicReports(await storage.fetchUsageReports());
		expect(second).toHaveLength(1);
		// Cache hit — provider was NOT called a second time.
		expect(calls).toBe(1);
	});

	it("cancels one aggregate caller without stopping its shared local usage fetch", async () => {
		const gate = Promise.withResolvers<UsageReport | null>();
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return gate.promise;
		});

		const controller = new AbortController();
		const cancelled = storage.fetchUsageReports({ signal: controller.signal });
		const cancelledOutcome = cancelled.then(
			() => "resolved" as const,
			() => "rejected" as const,
		);
		let peer: Promise<UsageReport[] | null> | undefined;
		try {
			await waitFor(() => calls === 1);
			peer = storage.fetchUsageReports();

			controller.abort();
			const outcome = await Promise.race([cancelledOutcome, Bun.sleep(100).then(() => "pending" as const)]);
			gate.resolve(goldReport);
			const peerReports = anthropicReports(await peer);

			expect(outcome).toBe("rejected");
			expect(peerReports).toHaveLength(1);
			expect(calls).toBe(1);
		} finally {
			controller.abort();
			gate.resolve(goldReport);
			await Promise.allSettled(peer ? [cancelled, peer] : [cancelled]);
		}
	});

	it("does not let an old scoped usage flight delete its replacement", async () => {
		storage.close();
		const rows = [oauthRow(1, "a@example.com")];
		store = makeStore(rows);
		const firstGate = Promise.withResolvers<UsageReport[] | null>();
		const secondGate = Promise.withResolvers<UsageReport[] | null>();
		let calls = 0;
		storage = new AuthStorage(store, {
			fetchUsageReports: async () => {
				calls += 1;
				return calls === 1 ? firstGate.promise : secondGate.promise;
			},
		});
		await storage.reload();
		store.removeAuthCredentialsHard = (_provider, targets) => {
			const ids = targets.map(target => target.id);
			for (let index = rows.length - 1; index >= 0; index -= 1) {
				if (ids.includes(rows[index]!.id)) rows.splice(index, 1);
			}
			return { kind: "removed", ids };
		};

		const first = storage.fetchUsageReports();
		await waitFor(() => calls === 1);
		const removal = storage.removeAuthCredentialsHard("anthropic", [
			{ id: 1, provider: "anthropic", expectedRevision: 1 },
		]);
		expect(removal.kind).toBe("removed");

		const second = storage.fetchUsageReports();
		await waitFor(() => calls === 2);
		const third = storage.fetchUsageReports();
		await Bun.sleep(0);
		expect(calls).toBe(2);

		firstGate.resolve([]);
		await first;
		secondGate.resolve([]);
		await Promise.all([second, third]);
		storage.close();
	});

	it("suppresses provider and account details for secret-safe callers", async () => {
		storage.close();
		const debug = vi.fn();
		const warn = vi.fn();
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			usageLogger: { debug, warn },
		});
		await storage.reload();
		const secret = "credential-sentinel@example.invalid";
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async (_params, context) => {
			expect(context.logger).toBeUndefined();
			return makeReport(secret);
		});

		const reports = await storage.fetchUsageReports({
			baseUrlResolver: () => `https://${secret}`,
			logDetails: false,
		});

		expect(anthropicReports(reports)).toHaveLength(1);
		expect(debug).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});

	it("redacts identity and endpoint details from default usage diagnostics", async () => {
		storage.close();
		const debug = vi.fn();
		const warn = vi.fn();
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			usageLogger: { debug, warn },
		});
		await storage.reload();
		const secret = "credential-sentinel@example.invalid";
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockResolvedValue(makeReport(secret));

		await storage.fetchUsageReports({ baseUrlResolver: () => `https://${secret}/v1` });

		const diagnostics = JSON.stringify(debug.mock.calls);
		expect(diagnostics).not.toContain(secret);
		expect(diagnostics).toContain('"credentials":1');
	});

	it("cools down a failure with no previous good value, then retries after the cool-down", async () => {
		let calls = 0;
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return null;
		});

		const first = anthropicReports(await storage.fetchUsageReports());
		expect(first).toHaveLength(0);
		expect(calls).toBe(1);

		// No previous value → the failure itself is cooled down (#5939), so an
		// immediate re-poll does not re-hit a rate-limited endpoint.
		const second = anthropicReports(await storage.fetchUsageReports());
		expect(calls).toBe(1);
		expect(second).toHaveLength(0);

		// Once the cool-down expires the next poll retries the provider.
		expireCachePayloads(store);
		const third = anthropicReports(await storage.fetchUsageReports());
		expect(calls).toBe(2);
		expect(third).toHaveLength(0);
	});

	it("serves last-good value through a failure cycle", async () => {
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			if (calls === 1) return goldReport;
			return null;
		});

		// First poll: real fetch → cached.
		const first = anthropicReports(await storage.fetchUsageReports());
		expect(first).toHaveLength(1);
		expect(calls).toBe(1);

		// Force every cached entry to expire so the next poll refetches.
		// Bun's `bun:test` doesn't ship setSystemTime, so we manipulate the
		// observable store cache directly — equivalent to advancing time past
		// the success TTL.
		expireCachePayloads(store);

		// Second poll: cache expired → refetch → provider returns null →
		// AuthStorage falls back to last-good and the report stays populated.
		const second = anthropicReports(await storage.fetchUsageReports());
		expect(calls).toBe(2);
		expect(second).toHaveLength(1);
		// The fallback value must be the SAME report (not a synthetic empty one).
		expect(second?.[0]?.limits[0]?.amount.used).toBe(42);
	});

	it("serves last-good at once when a 429 asks to wait past the request timeout", async () => {
		storage.close();
		let calls = 0;
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			usageRequestTimeoutMs: 3_000,
			usageFetch: (async (input: string | URL | Request) => {
				if (!String(input).endsWith("/usage")) return new Response("{}", { status: 404 });
				calls += 1;
				if (calls > 1) return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
				return Response.json({ five_hour: { utilization: 42 } });
			}) as unknown as typeof fetch,
		});
		await storage.reload();
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(1);
		expireCachePayloads(store);

		const startedAt = performance.now();
		const reports = anthropicReports(await storage.fetchUsageReports());
		expect(performance.now() - startedAt).toBeLessThan(1_500);
		expect(calls).toBe(2);
		expect(reports[0]?.limits[0]?.amount.used).toBe(42);
	});

	it.each([
		["with", true],
		["without", false],
	])("does not ask again before a 429's Retry-After (%s a last-good report)", async (_label, hasLastGood) => {
		storage.close();
		let calls = 0;
		let limited = !hasLastGood;
		const open = async () => {
			const opened = new AuthStorage(store, {
				usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
				usageRequestTimeoutMs: 3_000,
				usageFetch: (async (input: string | URL | Request) => {
					if (!String(input).endsWith("/usage")) return new Response("{}", { status: 404 });
					calls += 1;
					if (limited) return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
					return Response.json({ five_hour: { utilization: 42 } });
				}) as unknown as typeof fetch,
			});
			await opened.reload();
			return opened;
		};
		storage = await open();
		if (hasLastGood) {
			await storage.fetchUsageReports();
			expireCachePayloads(store);
			limited = true;
		}
		// The shortest cool-down: jitter must not cut into the provider's wait.
		vi.spyOn(Math, "random").mockReturnValue(0);
		const setCache = vi.spyOn(store, "setCache");
		const limitedAt = Date.now();
		await storage.fetchUsageReports();
		// The row, stored in whole seconds, must last as long as the expiry inside it.
		expect(setCache).toHaveBeenCalled();
		for (const [, payload, expiresAtSec] of setCache.mock.calls)
			expect(expiresAtSec * 1000).toBeGreaterThanOrEqual(JSON.parse(payload).expiresAt);
		const before = calls;
		limited = false;

		const clock = vi.spyOn(Date, "now").mockReturnValue(limitedAt + 58_500);
		const shown = hasLastGood ? 1 : 0;
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(shown);
		const sibling = await open();
		expect(anthropicReports(await sibling.fetchUsageReports())).toHaveLength(shown);
		expect(calls).toBe(before);

		clock.mockReturnValue(limitedAt + 80_000);
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(1);
		expect(calls).toBe(before + 1);
	});

	it("does not resurrect a last-good report older than the retention window on failure", async () => {
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return calls === 1 ? goldReport : null;
		});

		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(1);

		// Age the stored report past the 24h last-good retention while leaving the
		// row readable (expired rows are not swept and now survive startup).
		ageStoredReports(store, 25 * 60 * 60_000);

		// The probe fails; the ancient report must not come back as a fallback.
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(0);
		expect(calls).toBe(2);
	});

	it("repeated failures do not extend a last-good report past its retention", async () => {
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return calls === 1 ? goldReport : null;
		});

		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(1);

		// 23h old: a failure still serves last-good, and rewrites the cool-down.
		ageStoredReports(store, 23 * 60 * 60_000);
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(1);
		expect(calls).toBe(2);

		// Another 2h of failures: the rewrite must not have renewed its age.
		ageStoredReports(store, 2 * 60 * 60_000);
		expect(anthropicReports(await storage.fetchUsageReports())).toHaveLength(0);
		expect(calls).toBe(3);
	});

	it("re-attempts the failing credential after the cool-down expires", async () => {
		let calls = 0;
		const goldReport = makeReport("a@example.com");
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			// Succeed on attempt 1, fail on 2, succeed on 3.
			if (calls === 2) return null;
			return goldReport;
		});

		const first = anthropicReports(await storage.fetchUsageReports());
		expect(first).toHaveLength(1);
		expect(calls).toBe(1);

		// Expire success cache → poll 2 fetches and 429s → cool-down written.
		expireCachePayloads(store);
		const second = anthropicReports(await storage.fetchUsageReports());
		expect(second).toHaveLength(1); // last-good fallback
		expect(calls).toBe(2);

		// Expire the cool-down → poll 3 refetches → success.
		expireCachePayloads(store);
		const third = anthropicReports(await storage.fetchUsageReports());
		expect(third).toHaveLength(1);
		expect(calls).toBe(3);
	});
});

describe("SQLite auth storage disposal", () => {
	it("finalizes caller-created statements before releasing the database", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "pi-ai-auth-close-"));
		const database = new Database(path.join(root, "auth.db"));
		const store = new SqliteAuthCredentialStore(database);
		const outstanding = database.prepare("SELECT 1 AS value");
		try {
			store.close();
			expect(() => outstanding.get()).toThrow("Database has closed");
		} finally {
			outstanding.finalize();
			store.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("closes migrated auth storage before immediate scratch-directory removal", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "pi-ai-auth-close-"));
		const databasePath = path.join(root, "auth.db");
		let store: SqliteAuthCredentialStore | undefined;
		let storage: AuthStorage | undefined;
		try {
			const database = new Database(databasePath);
			try {
				database.run(`
					CREATE TABLE auth_schema_version (
						id INTEGER PRIMARY KEY CHECK (id = 1),
						version INTEGER NOT NULL
					);
					INSERT INTO auth_schema_version (id, version) VALUES (1, 4);
					CREATE TABLE auth_credentials (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						provider TEXT NOT NULL,
						credential_type TEXT NOT NULL,
						data TEXT NOT NULL,
						disabled_cause TEXT DEFAULT NULL,
						identity_key TEXT DEFAULT NULL,
						created_at INTEGER NOT NULL,
						updated_at INTEGER NOT NULL
					);
					INSERT INTO auth_credentials (
						provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at
					) VALUES (
						'anthropic', 'oauth',
						'{"access":"migration-access","refresh":"migration-refresh","expires":4102444800000,"accountId":"migration-account","email":"migration@example.com"}',
						NULL, NULL, 1, 1
					);
				`);
			} finally {
				database.close();
			}

			const authStore = await SqliteAuthCredentialStore.open(databasePath);
			store = authStore;
			const authStorage = new AuthStorage(authStore);
			storage = authStorage;
			await authStorage.reload();
			const migratedRows = authStore.listAuthCredentials("anthropic");
			expect(migratedRows).toHaveLength(1);
			expect(authStore.listCredentialRemovalTargets("anthropic")).toEqual([
				{ id: migratedRows[0]!.id, provider: "anthropic", expectedRevision: 1 },
			]);

			authStore.saveApiKey("openai", "scratch-api-key");
			await authStorage.reload();
			expect(await authStorage.getApiKey("openai")).toBe("scratch-api-key");
			const targets = authStore.listCredentialRemovalTargets("openai");
			expect(authStore.removeAuthCredentialsHard("openai", targets)).toEqual({
				kind: "removed",
				ids: targets.map(target => target.id),
			});

			authStorage.close();
			authStorage.close();
			await fs.rm(root, { recursive: true });
		} finally {
			try {
				storage?.close();
			} finally {
				store?.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});
});

describe("AuthStorage usage cache: jitter", () => {
	it("writes per-credential cache TTLs with ±25% jitter so refreshes decorrelate", async () => {
		const store = makeStore([oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.reload();
		try {
			const goldA = makeReport("a@example.com");
			const goldB = makeReport("b@example.com");
			vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
				return params.credential.email === "a@example.com" ? goldA : goldB;
			});

			await storage.fetchUsageReports();

			// The store-level TTL is bumped to the 24h durable-retention floor so
			// `getStale` can recover last-good values; the freshness TTL we actually
			// jitter lives in the JSON payload. Read that, not the store TTL.
			const freshExpiries: number[] = [];
			for (const [key, entry] of store.cache) {
				if (!key.includes("usage_cache:report:")) continue;
				if (entry.value.length === 0) continue;
				const parsed = JSON.parse(entry.value);
				if (typeof parsed?.expiresAt === "number") freshExpiries.push(parsed.expiresAt);
			}
			expect(freshExpiries.length).toBeGreaterThanOrEqual(2);
			const now = Date.now();
			for (const expiry of freshExpiries) {
				const delta = expiry - now;
				expect(delta).toBeGreaterThan(3.5 * 60_000);
				expect(delta).toBeLessThan(6.5 * 60_000);
			}
		} finally {
			storage.close();
			vi.restoreAllMocks();
		}
	});
});

describe("AuthStorage usage cache: cross-process coordination", () => {
	it("sizes the aggregate lease from the configured request timeout", async () => {
		const store = makeStore([oauthRow(1, "a@example.com")]);
		const storage = new AuthStorage(store, {
			usageRequestTimeoutMs: 60_000,
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.reload();
		const fetchSpy = vi
			.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage")
			.mockResolvedValue(makeReport("a@example.com"));
		try {
			await storage.fetchUsageReports();
			expect(store.leaseCalls[0]).toBeGreaterThanOrEqual(65_000);
		} finally {
			fetchSpy.mockRestore();
			storage.close();
		}
	});

	it("does not publish an aggregate result after credential mutation", async () => {
		const rows = [oauthRow(1, "a@example.com")];
		const store = makeStore(rows);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.reload();
		const gate = Promise.withResolvers<UsageReport | null>();
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(() => gate.promise);
		try {
			const poll = storage.fetchUsageReports();
			await waitFor(() => fetchSpy.mock.calls.length === 1);

			rows[0] = oauthRow(2, "b@example.com");
			await storage.reload();
			gate.resolve(makeReport("a@example.com"));
			await poll;

			const aggregateKeys = [...store.cache.keys()].filter(key => key.includes("reports:"));
			expect(aggregateKeys).toHaveLength(0);
		} finally {
			gate.resolve(null);
			fetchSpy.mockRestore();
			storage.close();
		}
	});

	it("coalesces concurrent aggregate polls across SQLite-backed processes", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "pi-ai-usage-coordination-"));
		const dbPath = path.join(root, "agent.db");
		const firstStore = await SqliteAuthCredentialStore.open(dbPath);
		firstStore.saveOAuth("anthropic", {
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 3_600_000,
			accountId: "account-a",
			email: "a@example.com",
		});
		const secondStore = await SqliteAuthCredentialStore.open(dbPath);
		const first = new AuthStorage(firstStore, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		const second = new AuthStorage(secondStore, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await Promise.all([first.reload(), second.reload()]);

		const gate = Promise.withResolvers<UsageReport | null>();
		let calls = 0;
		const report = makeReport("a@example.com");
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return gate.promise;
		});
		let firstPoll: Promise<UsageReport[] | null> | undefined;
		let secondPoll: Promise<UsageReport[] | null> | undefined;
		try {
			firstPoll = first.fetchUsageReports();
			await waitFor(() => calls === 1);
			secondPoll = second.fetchUsageReports();
			await Bun.sleep(50);
			expect(calls).toBe(1);

			gate.resolve(report);
			expect((await firstPoll)?.map(item => item.provider)).toEqual(["anthropic"]);
			expect((await secondPoll)?.map(item => item.provider)).toEqual(["anthropic"]);
		} finally {
			gate.resolve(report);
			await Promise.allSettled([firstPoll ?? Promise.resolve(), secondPoll ?? Promise.resolve()]);
			fetchSpy.mockRestore();
			first.close();
			second.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("caches an empty aggregate completion for concurrent processes", async () => {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "pi-ai-usage-empty-coordination-"));
		const dbPath = path.join(root, "agent.db");
		const firstStore = await SqliteAuthCredentialStore.open(dbPath);
		firstStore.saveOAuth("anthropic", {
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 3_600_000,
			accountId: "account-a",
			email: "a@example.com",
		});
		const secondStore = await SqliteAuthCredentialStore.open(dbPath);
		const first = new AuthStorage(firstStore, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		const second = new AuthStorage(secondStore, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await Promise.all([first.reload(), second.reload()]);

		const gate = Promise.withResolvers<UsageReport | null>();
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return gate.promise;
		});
		let firstPoll: Promise<UsageReport[] | null> | undefined;
		let secondPoll: Promise<UsageReport[] | null> | undefined;
		try {
			firstPoll = first.fetchUsageReports();
			await waitFor(() => calls === 1);
			secondPoll = second.fetchUsageReports();
			await Bun.sleep(50);
			expect(calls).toBe(1);

			gate.resolve(null);
			expect(await firstPoll).toEqual([]);
			expect(await secondPoll).toEqual([]);
			// The failed probe is cooled down in the shared store (#5939): a later
			// poll from the peer process must not re-hit the provider.
			expect(await second.fetchUsageReports()).toEqual([]);
			expect(calls).toBe(1);
		} finally {
			gate.resolve(null);
			await Promise.allSettled([firstPoll ?? Promise.resolve(), secondPoll ?? Promise.resolve()]);
			fetchSpy.mockRestore();
			first.close();
			second.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("AuthStorage usage cache: credential selection across processes (#5939)", () => {
	const anthropicOnly = (provider: string) => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined);

	async function openSharedDb(prefix: string): Promise<{ root: string; dbPath: string }> {
		const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", prefix));
		const dbPath = path.join(root, "agent.db");
		const seed = await SqliteAuthCredentialStore.open(dbPath);
		for (const id of ["a", "b"]) {
			seed.saveOAuth("anthropic", {
				access: `access-${id}`,
				refresh: `refresh-${id}`,
				expires: Date.now() + 3_600_000,
				accountId: `account-${id}`,
				email: `${id}@example.com`,
			});
		}
		seed.close();
		return { root, dbPath };
	}

	async function openProcess(dbPath: string): Promise<AuthStorage> {
		// A fresh store + AuthStorage on the same agent.db models a new `gjc -p`.
		return AuthStorage.create(dbPath, { usageProviderResolver: anthropicOnly });
	}

	it("a new process reuses a peer's rate-limited probe instead of re-fetching usage", async () => {
		const { root, dbPath } = await openSharedDb("pi-ai-usage-5939-negative-");
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return null; // e.g. the endpoint answered 429 on every attempt
		});
		const first = await openProcess(dbPath);
		let second: AuthStorage | undefined;
		try {
			expect(await first.getApiKey("anthropic", "session-1")).toBeDefined();
			expect(calls).toBe(2); // one probe per credential for ranking

			// Selecting again in the same process must not re-probe either.
			expect(await first.getApiKey("anthropic", "session-2")).toBeDefined();
			expect(calls).toBe(2);

			second = await openProcess(dbPath);
			expect(await second.getApiKey("anthropic", "session-3")).toBeDefined();
			expect(calls).toBe(2);
		} finally {
			fetchSpy.mockRestore();
			first.close();
			second?.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("a new process reuses a peer's successful report for ranking", async () => {
		const { root, dbPath } = await openSharedDb("pi-ai-usage-5939-positive-");
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
			calls += 1;
			return makeReport(params.credential.email ?? "unknown");
		});
		const first = await openProcess(dbPath);
		let second: AuthStorage | undefined;
		try {
			await first.getApiKey("anthropic", "session-1");
			expect(calls).toBe(2);

			second = await openProcess(dbPath);
			await second.getApiKey("anthropic", "session-2");
			expect(calls).toBe(2);
		} finally {
			fetchSpy.mockRestore();
			first.close();
			second?.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("concurrent processes single-flight each credential's usage probe", async () => {
		const { root, dbPath } = await openSharedDb("pi-ai-usage-5939-concurrent-");
		const gate = Promise.withResolvers<UsageReport | null>();
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return gate.promise;
		});
		const processes = await Promise.all([openProcess(dbPath), openProcess(dbPath), openProcess(dbPath)]);
		let selections: Promise<unknown>[] = [];
		try {
			selections = processes.map((storage, index) => storage.getApiKey("anthropic", `session-${index}`));
			await waitFor(() => calls === 2);
			await Bun.sleep(100);
			expect(calls).toBe(2);

			gate.resolve(null);
			for (const key of await Promise.all(selections)) expect(key).toBeDefined();
			expect(calls).toBe(2);
		} finally {
			gate.resolve(null);
			await Promise.allSettled(selections);
			fetchSpy.mockRestore();
			for (const storage of processes) storage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("cache-only probe mode ranks from a peer's cached reports without calling the provider", async () => {
		const { root, dbPath } = await openSharedDb("pi-ai-usage-5939-cache-only-");
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
			calls += 1;
			const report = makeReport(params.credential.email ?? "unknown");
			// Exhaust account a so ranking must prefer account b.
			if (params.credential.email === "a@example.com") report.limits[0]!.amount.used = 100;
			return report;
		});
		const printRun = await openProcess(dbPath);
		printRun.setUsageProbeMode("cache-only");
		let host: AuthStorage | undefined;
		try {
			// Cold cache: a print run selects a credential without any probe.
			expect(await printRun.getApiKey("anthropic", "print-1")).toMatch(/^access-/);
			expect(calls).toBe(0);

			// A long-lived host polls and caches reports in agent.db.
			host = await openProcess(dbPath);
			await host.fetchUsageReports();
			expect(calls).toBe(2);

			// A later print run ranks from those reports: exhausted a is skipped.
			const later = await openProcess(dbPath);
			later.setUsageProbeMode("cache-only");
			try {
				expect(await later.getApiKey("anthropic", "print-2")).toBe("access-b");
				expect(calls).toBe(2);
			} finally {
				later.close();
			}
		} finally {
			fetchSpy.mockRestore();
			printRun.close();
			host?.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("cache-only probe mode never calls a store's network usage hook (broker-backed runs)", async () => {
		let hookCalls = 0;
		const store: AuthCredentialStore = {
			...makeStore([oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]),
			// RemoteAuthCredentialStore implements this by fetching the broker's /v1/usage.
			getUsageReport: async () => {
				hookCalls += 1;
				return makeReport("a@example.com");
			},
		};
		const storage = new AuthStorage(store, { usageProviderResolver: anthropicOnly });
		await storage.reload();
		try {
			storage.setUsageProbeMode("cache-only");
			expect(await storage.getApiKey("anthropic", "broker-print")).toMatch(/^oat-/);
			expect(hookCalls).toBe(0);

			// Network mode still routes ranking through the store hook.
			storage.setUsageProbeMode("network");
			await storage.getApiKey("anthropic", "broker-interactive");
			expect(hookCalls).toBeGreaterThan(0);
		} finally {
			storage.close();
		}
	});

	it("cache-only probe mode ranks from a broker store's fresh presentation cache", async () => {
		let hookCalls = 0;
		let freshUntil = Date.now() + 60_000;
		const exhausted = makeReport("a@example.com");
		exhausted.limits[0]!.amount.used = 100;
		const store: AuthCredentialStore = {
			...makeStore([oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]),
			getUsageReport: async () => {
				hookCalls += 1;
				return null;
			},
			// Zero-network presentation cache, as RemoteAuthCredentialStore exposes it.
			peekCachedUsagePresentation: (provider, credentialId) =>
				provider === "anthropic" && credentialId === 1
					? {
							credentialId: 1,
							provider: "anthropic",
							inventoryGeneration: 1,
							identityDigest: "digest-a",
							usage: exhausted,
							fetchedAt: Date.now(),
							freshUntil,
							retainUntil: Date.now() + 86_400_000,
						}
					: undefined,
		};
		const storage = new AuthStorage(store, { usageProviderResolver: anthropicOnly });
		await storage.reload();
		try {
			storage.setUsageProbeMode("cache-only");
			// The broker already reported row 1 exhausted: ranking must skip it.
			expect(await storage.getApiKey("anthropic", "broker-print-1")).toBe("oat-2");
			expect(hookCalls).toBe(0);
		} finally {
			storage.close();
		}

		// A stale presentation is not ranking evidence: across fresh sessions the
		// exhausted-looking row 1 must be selectable again.
		freshUntil = Date.now() - 1;
		const staleStorage = new AuthStorage(store, { usageProviderResolver: anthropicOnly });
		await staleStorage.reload();
		try {
			staleStorage.setUsageProbeMode("cache-only");
			const selected = new Set<string | undefined>();
			for (let i = 0; i < 6; i += 1)
				selected.add(await staleStorage.getApiKey("anthropic", `broker-print-stale-${i}`));
			expect(selected.has("oat-1")).toBe(true);
			expect(hookCalls).toBe(0);
		} finally {
			staleStorage.close();
		}
	});

	it("re-probes after a credential change instead of reusing the old report", async () => {
		const { root, dbPath } = await openSharedDb("pi-ai-usage-5939-invalidate-");
		let calls = 0;
		const fetchSpy = vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			calls += 1;
			return null;
		});
		const storage = await openProcess(dbPath);
		try {
			await storage.getApiKey("anthropic", "session-1");
			expect(calls).toBe(2);

			await storage.set("anthropic", [
				{
					type: "oauth",
					access: "access-c",
					refresh: "refresh-c",
					expires: Date.now() + 3_600_000,
					email: "c@example.com",
				},
				{
					type: "oauth",
					access: "access-d",
					refresh: "refresh-d",
					expires: Date.now() + 3_600_000,
					email: "d@example.com",
				},
			]);
			await storage.getApiKey("anthropic", "session-2");
			expect(calls).toBe(4);
		} finally {
			fetchSpy.mockRestore();
			storage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("AuthStorage usage cache: API-key credential display", () => {
	const zaiProbe: UsageProvider = {
		id: "zai",
		fetchUsage: async () => null,
	};

	function apiKeyRow(id: number): StoredAuthCredential {
		return {
			id,
			provider: "zai",
			credential: { type: "api_key", key: `sk-test-zai-${id}` },
			disabledCause: null,
		};
	}

	function zaiReport(): UsageReport {
		return {
			provider: "zai",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "zai-request-quota",
					label: "ZAI Request Quota",
					scope: { provider: "zai" },
					window: { id: "month", label: "Monthly" },
					amount: { used: 60, limit: 3000, unit: "requests" },
				},
			],
		};
	}

	it("surfaces the report cached by checkCredentials for API-key rows", async () => {
		const store = makeStore([apiKeyRow(1)]);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "zai" ? zaiProbe : undefined),
		});
		await storage.reload();
		try {
			// Cache-only lookup before any probe: nothing to display yet.
			expect(storage.getCachedUsageReport("zai", 1)).toBeUndefined();

			vi.spyOn(zaiProbe, "fetchUsage").mockImplementation(async () => zaiReport());

			const results = await storage.checkCredentials({ provider: "zai" });
			expect(results[0]?.ok).toBe(true);

			const cached = storage.getCachedUsageReport("zai", 1);
			expect(cached?.freshness).toBe("fresh");
			expect(cached?.report.limits[0]?.label).toBe("ZAI Request Quota");
			expect(cached?.report.limits[0]?.amount.used).toBe(60);
			// The display observation must never leak credential bytes.
			expect(JSON.stringify(cached)).not.toContain("sk-test-zai-1");
		} finally {
			storage.close();
			vi.restoreAllMocks();
		}
	});

	it("stays undefined when the probe returns no data or the row id is unknown", async () => {
		const store = makeStore([apiKeyRow(1)]);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "zai" ? zaiProbe : undefined),
		});
		await storage.reload();
		try {
			const results = await storage.checkCredentials({ provider: "zai" });
			expect(results[0]?.ok).not.toBe(true);
			expect(storage.getCachedUsageReport("zai", 1)).toBeUndefined();
			expect(storage.getCachedUsageReport("zai", 999)).toBeUndefined();
		} finally {
			storage.close();
			vi.restoreAllMocks();
		}
	});
});

describe("AuthStorage usage cache durable payload", () => {
	const canary = "usage-raw-canary-7f3a9c";

	function usageCachePayloads(store: ObservableStore): string[] {
		return [...store.cache.entries()]
			.filter(([key]) => key.startsWith("usage_cache:"))
			.map(([, entry]) => entry.value);
	}

	function reportWithRaw(): UsageReport {
		const report = makeReport("reader@example.com");
		report.raw = { authorization: `Bearer ${canary}`, nested: { token: canary } };
		return report;
	}

	it("omits the provider raw field from the durable usage cache row", async () => {
		const store = makeStore([oauthRow(1, "reader@example.com")]);
		const provider: UsageProvider = {
			id: "anthropic",
			fetchUsage: async () => reportWithRaw(),
		};
		const storage = new AuthStorage(store, {
			usageProviderResolver: () => provider,
		});
		await storage.reload();
		try {
			const [health] = await storage.checkCredentials();
			expect(health?.ok).toBe(true);
			expect(health?.report && "raw" in health.report).toBe(false);

			const reports = await storage.fetchUsageReports();
			expect(reports?.[0]?.limits[0]?.amount.used).toBe(42);

			const rows = usageCachePayloads(store);
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				const parsed = JSON.parse(row) as { value: unknown };
				expect(row).not.toContain(canary);
				expect(JSON.stringify(parsed.value)).not.toContain('"raw"');
			}
			const shown = storage.getCachedUsageReport("anthropic", 1);
			expect(shown?.report.limits[0]?.amount.used).toBe(42);
			expect(shown?.report.metadata?.email).toBe("reader@example.com");
			expect("raw" in (shown?.report ?? {})).toBe(false);
		} finally {
			storage.close();
		}
	});

	it("keeps limits and metadata on a cached usage report", async () => {
		const store = makeStore([oauthRow(1, "reader@example.com")]);
		const plain = makeReport("reader@example.com");
		const provider: UsageProvider = {
			id: "anthropic",
			fetchUsage: async () => plain,
		};
		const storage = new AuthStorage(store, {
			usageProviderResolver: () => provider,
		});
		await storage.reload();
		try {
			const first = await storage.fetchUsageReports();
			expect(first?.[0]?.limits[0]?.amount.used).toBe(42);
			expect(first?.[0]?.metadata?.email).toBe("reader@example.com");
			const rows = usageCachePayloads(store);
			expect(rows.some(row => row.includes("reader@example.com"))).toBe(true);
			expect(rows.some(row => row.includes('"used":42'))).toBe(true);
			const second = await storage.fetchUsageReports();
			expect(second?.[0]?.limits[0]?.amount.used).toBe(42);
			expect(second?.[0]?.metadata?.email).toBe("reader@example.com");
		} finally {
			storage.close();
		}
	});

	it("allows a null cooldown row when the probe returns no report", async () => {
		const store = makeStore([oauthRow(2, "empty@example.com")]);
		let calls = 0;
		const provider: UsageProvider = {
			id: "anthropic",
			fetchUsage: async () => {
				calls += 1;
				return null;
			},
		};
		const storage = new AuthStorage(store, {
			usageProviderResolver: () => provider,
		});
		await storage.reload();
		try {
			expect(await storage.fetchUsageReports()).toEqual([]);
			const rows = usageCachePayloads(store);
			expect(rows.some(row => (JSON.parse(row) as { value: unknown }).value === null)).toBe(true);
			expect(await storage.fetchUsageReports()).toEqual([]);
			expect(calls).toBe(1);
		} finally {
			storage.close();
		}
	});

	function projectDurableUsage(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(item => projectDurableUsage(item));
		if (typeof value !== "object" || value === null) return value;
		const report = value as { provider?: unknown; fetchedAt?: unknown; limits?: unknown };
		if (
			typeof report.provider !== "string" ||
			typeof report.fetchedAt !== "number" ||
			!Array.isArray(report.limits)
		) {
			return value;
		}
		const { raw: _raw, ...safe } = report as { raw?: unknown };
		return safe;
	}

	function jsonRoundTrip(value: unknown): unknown {
		return JSON.parse(JSON.stringify(value));
	}

	it("property: durable usage cache drops generated raw and keeps the other fields", async () => {
		const jsonValue = fc.jsonValue({ maxDepth: 2 });
		const limit = fc.record({
			id: fc.string({ maxLength: 16 }),
			label: fc.string({ maxLength: 16 }),
			scope: fc.record({ provider: fc.constant("anthropic") }),
			amount: fc.record({
				used: fc.integer({ min: 0, max: 100 }),
				limit: fc.integer({ min: 0, max: 100 }),
				unit: fc.constantFrom("percent", "requests", "tokens"),
			}),
		});
		const report = fc.record({
			provider: fc.constant("anthropic" as const),
			fetchedAt: fc.integer({ min: 1, max: 2_000_000_000_000 }),
			limits: fc.array(limit, { minLength: 1, maxLength: 3 }),
			metadata: fc.option(fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), jsonValue, { maxKeys: 3 }), {
				nil: undefined,
			}),
			raw: jsonValue,
		});
		await fc.assert(
			fc.asyncProperty(fc.oneof(report, fc.constant(null)), async generated => {
				const before = generated === null ? null : structuredClone(generated);
				const store = makeStore([oauthRow(1, "reader@example.com")]);
				const provider: UsageProvider = {
					id: "anthropic",
					fetchUsage: async () => generated,
				};
				const storage = new AuthStorage(store, { usageProviderResolver: () => provider });
				await storage.reload();
				try {
					if (generated !== null) {
						const [health] = await storage.checkCredentials();
						expect(health?.ok).toBe(true);
					}
					await storage.fetchUsageReports();
					expect(generated).toEqual(before);
					const projected = projectDurableUsage(generated);
					expect(projectDurableUsage(projected)).toEqual(projected);
					const rows = usageCachePayloads(store);
					expect(rows.length).toBeGreaterThan(0);
					for (const row of rows) {
						const parsed = JSON.parse(row) as { value: unknown };
						const expected = Array.isArray(parsed.value)
							? projectDurableUsage(generated === null ? [] : [generated])
							: projected;
						expect(jsonRoundTrip(parsed.value)).toEqual(jsonRoundTrip(expected));
					}
				} finally {
					storage.close();
				}
			}),
			{ seed: 535, numRuns: 64 },
		);
	});
});

describe("store usage report backoff clearing", () => {
	const MODEL_A = "claude-sonnet-4-5";
	const MODEL_B = "claude-opus-4-1";

	it("clears usage-limit backoffs from a fresh per-credential store report for the requested row", async () => {
		const rows = [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")];
		const store: AuthCredentialStore = {
			...makeStore(rows),
			getUsageReport: async () => makeReport("a@example.com"),
		};
		const storage = new AuthStorage(store, {
			rankingStrategyResolver: () => ({
				findWindowLimits: () => ({}),
				windowDefaults: { primaryMs: 3_600_000, secondaryMs: 86_400_000 },
			}),
		});
		await storage.reload();
		try {
			for (const row of rows) {
				await storage.markUsageLimitReached("anthropic", undefined, {
					rowId: row.id,
					retryAfterMs: 3_600_000,
					modelId: MODEL_A,
				});
			}
			expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_A)).toBe(false);
			expect(storage.isCredentialAvailable("anthropic", rows[1]!.id, MODEL_A)).toBe(false);

			// Marking row 1 for another model fetches a healthy store report and clears
			// only row 1's stale model-scoped block.
			await storage.markUsageLimitReached("anthropic", undefined, {
				rowId: rows[0]!.id,
				retryAfterMs: 60_000,
				modelId: MODEL_B,
			});

			expect(storage.getCredentialBackoff("anthropic", rows[0]!.id, MODEL_A)).toBeUndefined();
			expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_A)).toBe(true);
			expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_B)).toBe(false);
			expect(storage.isCredentialAvailable("anthropic", rows[1]!.id, MODEL_A)).toBe(false);
		} finally {
			storage.close();
		}
	});

	it("does not clear a backoff from a stale per-credential store report", async () => {
		const rows = [oauthRow(1, "a@example.com")];
		const stale = makeReport("a@example.com");
		stale.fetchedAt = Date.now() - 10 * 60_000;
		const store: AuthCredentialStore = {
			...makeStore(rows),
			getUsageReport: async () => stale,
		};
		const storage = new AuthStorage(store, {
			rankingStrategyResolver: () => ({
				findWindowLimits: () => ({}),
				windowDefaults: { primaryMs: 3_600_000, secondaryMs: 86_400_000 },
			}),
		});
		await storage.reload();
		try {
			await storage.markUsageLimitReached("anthropic", undefined, {
				rowId: rows[0]!.id,
				retryAfterMs: 3_600_000,
				modelId: MODEL_A,
			});
			await storage.markUsageLimitReached("anthropic", undefined, {
				rowId: rows[0]!.id,
				retryAfterMs: 60_000,
				modelId: MODEL_B,
			});

			expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_A)).toBe(false);
		} finally {
			storage.close();
		}
	});

	for (const scoped of [true, false]) {
		it(`clears usage-limit backoffs from a fresh ${scoped ? "provider-scoped" : "aggregate"} store report`, async () => {
			const rows = [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")];
			const reports = () => [makeReport("a@example.com"), makeReport("b@example.com")];
			const store: AuthCredentialStore = scoped
				? { ...makeStore(rows), fetchUsageReportsForProvider: async () => reports() }
				: { ...makeStore(rows), fetchUsageReports: async () => reports() };
			const storage = new AuthStorage(store, { rankingStrategyResolver: () => undefined });
			await storage.reload();
			try {
				for (const row of rows) {
					await storage.markUsageLimitReached("anthropic", undefined, {
						rowId: row.id,
						retryAfterMs: 3_600_000,
					});
					expect(storage.isCredentialAvailable("anthropic", row.id, MODEL_A)).toBe(false);
				}

				const fetched = await storage.fetchUsageReports(scoped ? { provider: "anthropic" } : undefined);
				expect(fetched).toHaveLength(2);
				expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_A)).toBe(true);
				expect(storage.isCredentialAvailable("anthropic", rows[1]!.id, MODEL_A)).toBe(true);
			} finally {
				storage.close();
			}
		});
	}

	it("does not clear backoffs from stale or ambiguous aggregate store reports", async () => {
		const rows = [oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")];
		const stale = makeReport("a@example.com");
		stale.fetchedAt = Date.now() - 10 * 60_000;
		const anonymous = makeReport("b@example.com");
		delete anonymous.metadata;
		const store: AuthCredentialStore = {
			...makeStore(rows),
			fetchUsageReportsForProvider: async () => [stale, anonymous],
		};
		const storage = new AuthStorage(store, { rankingStrategyResolver: () => undefined });
		await storage.reload();
		try {
			for (const row of rows) {
				await storage.markUsageLimitReached("anthropic", undefined, {
					rowId: row.id,
					retryAfterMs: 3_600_000,
				});
			}

			await storage.fetchUsageReports({ provider: "anthropic" });

			expect(storage.isCredentialAvailable("anthropic", rows[0]!.id, MODEL_A)).toBe(false);
			expect(storage.isCredentialAvailable("anthropic", rows[1]!.id, MODEL_A)).toBe(false);
		} finally {
			storage.close();
		}
	});
});
