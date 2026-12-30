import { afterEach, describe, expect, it, vi } from "bun:test";
import type {
	AuthStorage,
	CachedUsageReport,
	CredentialHealthResult,
	CredentialInventoryRecord,
} from "@gajae-code/ai/core";
import * as aiCore from "@gajae-code/ai/core";
import { buildAccountInventorySnapshot, checkAccountInventory } from "../src/session/account-inventory";

const NOW = 1_700_000_000_000;
const BASE_URL = "https://chatgpt.com/backend-api";

const inventory: CredentialInventoryRecord[] = [
	{
		id: 1,
		provider: "openai-codex",
		credentialKind: "oauth",
		identityLabel: "user@example.com",
		disabled: false,
		disabledCause: null,
	},
];

function usageReport() {
	return {
		provider: "openai-codex",
		fetchedAt: NOW,
		limits: [
			{
				id: "openai-codex:secondary",
				label: "7 days",
				scope: { provider: "openai-codex", windowId: "7d" },
				window: { id: "7d", label: "7 days", resetsAt: NOW + 86_400_000 },
				amount: { used: 24, usedFraction: 0.24, remainingFraction: 0.76, unit: "percent" as const },
				status: "ok" as const,
			},
		],
	};
}

function makeAuthStorage(overrides: Partial<AuthStorage> = {}): AuthStorage {
	return {
		listCredentialInventory: () => inventory,
		listCredentialRemovalTargets: () => [],
		getCachedCredentialHealth: () => ({ status: "unknown", reason: null }),
		getCachedUsageReport: () => undefined,
		getUsageAccessDenial: () => undefined,
		getSessionCredentialRowId: () => 1,
		hasRuntimeApiKey: () => false,
		hasConfigApiKey: () => false,
		getEffectiveCredentialType: () => "oauth",
		getGeneration: () => 1,
		checkCredentials: async () => [],
		// An exported provider key in the operator's shell makes the inventory add a
		// synthetic env row, which exercises these hooks. Stubbing them keeps the
		// test hermetic instead of passing only in a key-free environment.
		peekCachedCredentialHealthForSource: () => ({ status: "unknown", reason: null }),
		recordCredentialHealthForSource: () => undefined,
		peekApiKey: async () => undefined,
		checkApiKeyCredential: async () => ({ provider: "openai-codex", type: "api_key", ok: null }),
		...overrides,
	} as unknown as AuthStorage;
}

/** Synthetic credential constant. Never a real credential. */
const CODEX_ENV_KEY = "test-env-row-token";

/**
 * Make env-key resolution deterministic for one test: getEnvApiKey is spied at
 * the @gajae-code/ai/core boundary and restored after each test, so the suite
 * never reads the inherited credential snapshot, agent/user `.env` files, or
 * shell startup files — regardless of what the host machine carries — and never
 * mutates process.env.
 */
function stubEnvKey(provider: string, key: string | undefined): void {
	vi.spyOn(aiCore, "getEnvApiKey").mockImplementation(resolved => (resolved === provider ? key : undefined));
}

afterEach(() => {
	vi.restoreAllMocks();
});

const modelRegistry = {
	getAvailable: () => [{ provider: "openai-codex" }],
	getProviderBaseUrl: () => BASE_URL,
};

describe("account inventory usage", () => {
	it("marks an account whose provider refuses usage data", () => {
		stubEnvKey("openai-codex", undefined);
		const authStorage = makeAuthStorage({ getUsageAccessDenial: () => ({ deniedAt: NOW }) });

		const row = buildAccountInventorySnapshot({ authStorage, modelRegistry, nowMs: NOW }).rows[0];

		expect(row?.usageAccessDenied).toEqual({ deniedAt: NOW });
	});

	it("replaces cached quota with the refusal an explicit check just received, and the reverse", async () => {
		stubEnvKey("openai-codex", undefined);
		const cached: CachedUsageReport = {
			report: usageReport(),
			fetchedAt: NOW,
			freshUntil: NOW + 60_000,
			retainUntil: NOW + 120_000,
			freshness: "fresh",
		};
		let denied = false;
		const checked = { id: 1, provider: "openai-codex", type: "oauth" as const };
		const refused = await checkAccountInventory({
			authStorage: makeAuthStorage({
				getCachedUsageReport: () => cached,
				getUsageAccessDenial: () => (denied ? { deniedAt: NOW } : undefined),
				checkCredentials: async () => {
					denied = true;
					return [{ ...checked, ok: false, reason: "usage access denied (HTTP 403)" }];
				},
			}),
			modelRegistry,
		});
		expect(refused.rows[0]).toMatchObject({ health: { status: "failed" }, usageAccessDenied: { deniedAt: NOW } });
		expect(refused.rows[0]?.usage).toBeUndefined();

		const restored = await checkAccountInventory({
			authStorage: makeAuthStorage({
				getUsageAccessDenial: () => ({ deniedAt: NOW }),
				checkCredentials: async () => [{ ...checked, ok: true, report: usageReport() }],
			}),
			modelRegistry,
		});
		expect(restored.rows[0]?.usageAccessDenied).toBeUndefined();
		expect(restored.rows[0]?.usage).toBeDefined();
	});

	it("uses the provider base URL to retrieve cached usage for a stored credential", () => {
		// A resolvable provider env key must not disturb the stored credential's
		// cached usage lookup even though it adds a synthetic row.
		stubEnvKey("openai-codex", CODEX_ENV_KEY);
		let receivedBaseUrl: string | undefined;
		const cached: CachedUsageReport = {
			report: usageReport(),
			fetchedAt: NOW,
			freshUntil: NOW + 60_000,
			retainUntil: NOW + 120_000,
			freshness: "fresh",
		};
		const authStorage = makeAuthStorage({
			getCachedUsageReport: (_provider, _credentialId, baseUrl) => {
				receivedBaseUrl = baseUrl;
				return cached;
			},
		});

		const snapshot = buildAccountInventorySnapshot({ authStorage, modelRegistry, nowMs: NOW });
		const stored = snapshot.rows.find(row => row.source === "stored" && row.provider === "openai-codex");

		expect(receivedBaseUrl).toBe(BASE_URL);
		expect(stored?.usage?.report.limits[0]?.label).toBe("7 days");
	});

	it("attaches a fresh check report directly when the persistent cache cannot be read back", async () => {
		stubEnvKey("openai-codex", CODEX_ENV_KEY);
		const result: CredentialHealthResult = {
			id: 1,
			provider: "openai-codex",
			type: "oauth",
			ok: true,
			report: usageReport(),
		};
		const authStorage = makeAuthStorage({
			checkCredentials: async () => [result],
			getCachedUsageReport: () => undefined,
		});

		const snapshot = await checkAccountInventory({ authStorage, modelRegistry, nowMs: NOW });
		const stored = snapshot.rows.find(row => row.source === "stored" && row.provider === "openai-codex");

		expect(stored?.health.status).toBe("ok");
		expect(stored?.capabilities.hasCachedUsage).toBe(true);
		expect(stored?.usage?.report.limits[0]?.amount.used).toBe(24);
	});

	it("keeps the suite green on a credential-free host by stubbing the synthetic env row", () => {
		// CI runners resolve no provider credentials, so the synthetic-row path
		// would otherwise never execute there. The spy guarantees the row exists
		// (and exercises the source-health hooks) on any host.
		stubEnvKey("openai-codex", CODEX_ENV_KEY);
		const snapshot = buildAccountInventorySnapshot({
			authStorage: makeAuthStorage(),
			modelRegistry,
			nowMs: NOW,
		});
		const env = snapshot.rows.find(row => row.source === "env" && row.provider === "openai-codex");

		expect(env).toBeDefined();
		// Row payloads never carry the key bytes.
		expect(JSON.stringify(snapshot.rows).includes(CODEX_ENV_KEY)).toBe(false);
	});

	it("uses the owning registry key for same-provider config probes", async () => {
		const provider = "shared-provider";
		stubEnvKey(provider, undefined);
		const firstOwner = {};
		const secondOwner = {};
		const probes: Array<{ key: string | undefined; baseUrl: string | undefined }> = [];
		const authStorage = makeAuthStorage({
			listCredentialInventory: () => [],
			hasConfigApiKey: (_provider, owner) => owner === firstOwner || owner === secondOwner,
			getEffectiveCredentialType: (_provider, _sessionId, options) =>
				options?.owner === firstOwner || options?.owner === secondOwner ? "api_key" : undefined,
			peekApiKey: async (_provider, options) =>
				options?.owner === firstOwner ? "first-key" : options?.owner === secondOwner ? "second-key" : undefined,
			checkApiKeyCredential: async (_provider, key, options) => {
				probes.push({ key, baseUrl: options?.baseUrl });
				return { provider, type: "api_key", ok: true };
			},
		});
		const firstRegistry = {
			getAvailable: () => [{ provider }],
			getProviderBaseUrl: () => "https://first.example.com",
			getAuthStorageOwner: () => firstOwner,
		};
		const secondRegistry = {
			getAvailable: () => [{ provider }],
			getProviderBaseUrl: () => "https://second.example.com",
			getAuthStorageOwner: () => secondOwner,
		};

		await checkAccountInventory({ authStorage, modelRegistry: firstRegistry });
		await checkAccountInventory({ authStorage, modelRegistry: secondRegistry });

		expect(probes).toEqual([
			{ key: "first-key", baseUrl: "https://first.example.com" },
			{ key: "second-key", baseUrl: "https://second.example.com" },
		]);
	});

	it("surfaces agy as cache-only in snapshots and probes via external CLI on check with disabled preserved", async () => {
		let cliChecks = 0;
		const agyReport = {
			provider: "agy",
			fetchedAt: NOW,
			limits: [
				{
					id: "agy:3p-5h",
					label: "Claude and GPT models",
					scope: { provider: "agy", shared: true, windowId: "5h", tier: "Claude and GPT models" },
					window: { id: "5h", label: "5 Hour" },
					amount: { unit: "percent" as const },
					status: "unknown" as const,
					disabled: true,
				},
			],
		};

		let recordedUsage: unknown;
		const authStorage = makeAuthStorage({
			listCredentialInventory: () => [],
			peekCachedUsageForSource: () => undefined,
			recordUsageForSource: (_provider, _source, report) => {
				recordedUsage = report;
			},
			checkExternalCliProviderUsage: async provider => {
				cliChecks += 1;
				expect(provider).toBe("agy");
				return { provider: "agy", ok: true, report: agyReport };
			},
		} as Partial<AuthStorage>);

		const agyRegistry = {
			getAvailable: () => [{ provider: "agy" }],
			getProviderBaseUrl: () => undefined,
		};

		// Plain snapshot must NEVER invoke external CLI probe.
		const snap = buildAccountInventorySnapshot({ authStorage, modelRegistry: agyRegistry, nowMs: NOW });
		expect(cliChecks).toBe(0);
		const snapRow = snap.rows.find(row => row.provider === "agy");
		expect(snapRow?.sourceLabel).toBe("external CLI");
		expect(snapRow?.usage).toBeUndefined();

		// Explicit check invokes CLI usage probe and preserves disabled: true through redaction.
		const checked = await checkAccountInventory({ authStorage, modelRegistry: agyRegistry, nowMs: NOW });
		expect(cliChecks).toBe(1);
		expect(recordedUsage).toBeDefined();
		const checkedRow = checked.rows.find(row => row.provider === "agy");
		expect(checkedRow?.health.status).toBe("ok");
		expect(checkedRow?.usage?.report.limits[0]?.disabled).toBe(true);
		expect(checkedRow?.usage?.report.limits[0]?.amount.remainingFraction).toBeUndefined();
	});

	it("probes agy on an explicit agy check even when no agy model is discovered", async () => {
		let cliChecks = 0;
		const authStorage = makeAuthStorage({
			listCredentialInventory: () => [],
			peekCachedUsageForSource: () => undefined,
			recordUsageForSource: () => undefined,
			checkExternalCliProviderUsage: async () => {
				cliChecks += 1;
				return { provider: "agy", ok: true };
			},
		} as Partial<AuthStorage>);
		const emptyRegistry = { getAvailable: () => [], getProviderBaseUrl: () => undefined };

		// Without discovered models the cache-only snapshot and an unscoped check leave agy alone.
		expect(
			buildAccountInventorySnapshot({ authStorage, modelRegistry: emptyRegistry, nowMs: NOW }).rows.some(
				row => row.provider === "agy",
			),
		).toBe(false);
		const unscoped = await checkAccountInventory({ authStorage, modelRegistry: emptyRegistry, nowMs: NOW });
		expect(cliChecks).toBe(0);
		expect(unscoped.rows.some(row => row.provider === "agy")).toBe(false);

		const checked = await checkAccountInventory({
			authStorage,
			modelRegistry: emptyRegistry,
			provider: "agy",
			nowMs: NOW,
		});
		expect(cliChecks).toBe(1);
		expect(checked.rows).toHaveLength(1);
		expect(checked.rows[0]?.sourceLabel).toBe("external CLI");
		expect(checked.rows[0]?.health.status).toBe("ok");
	});
});
