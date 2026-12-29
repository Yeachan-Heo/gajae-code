import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import {
	type AuthCredentialStore,
	AuthStorage,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";
import { claudeUsageProvider } from "../src/usage/claude";
import * as anthropicOAuth from "../src/utils/oauth/anthropic";

const HOUR_MS = 3_600_000;
const BASE_URL = "https://api.anthropic.com";
/** Where polls and checks store reports for an origin-bound account. */
const PINNED_URL = `${BASE_URL}/api/oauth`;

function credential(name: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${name}`,
		refresh: `refresh-${name}`,
		expires: Date.now() + 48 * HOUR_MS,
		// Sign-in binds the origin, and one person can hold an account in several organizations.
		origin: BASE_URL,
		accountId: "account",
		email: "user@example.test",
		organizationId: `org-${name}`,
	};
}

function usage(utilization: number): Response {
	const resets_at = new Date(Date.now() + HOUR_MS).toISOString();
	return Response.json({ five_hour: { utilization, resets_at }, seven_day: { utilization, resets_at } });
}

const status = (code: number) => new Response("secret-body-echo", { status: code });

describe("Claude usage access denial", () => {
	let root: string;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let respond: Record<string, () => Response>;
	let requests: string[];
	let now: number;

	const open = (backing: SqliteAuthCredentialStore) =>
		new AuthStorage(backing, {
			usageFetch: Object.assign(
				async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
					const name = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer access-", "");
					requests.push(name);
					return respond[name]!();
				},
				{ preconnect: fetch.preconnect },
			),
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
		});

	const rowId = (name: string) =>
		store
			.listAuthCredentials("anthropic")
			.find(row => row.credential.type === "oauth" && row.credential.organizationId === `org-${name}`)!.id;
	const denial = (name: string, from = storage) => from.getUsageAccessDenial("anthropic", rowId(name));
	const poll = () => storage.fetchUsageReports({ provider: "anthropic", baseUrlResolver: () => BASE_URL });

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-access-denied-"));
		store = await SqliteAuthCredentialStore.open(path.join(root, "agent.db"));
		requests = [];
		respond = { lapsed: () => status(403), healthy: () => usage(90) };
		now = Date.now();
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		vi.spyOn(Date, "now").mockImplementation(() => now);
		storage = open(store);
		await storage.set("anthropic", [credential("lapsed"), credential("healthy")]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		storage.close();
		await fs.rm(root, { recursive: true, force: true });
	});

	it("drops the last known quota and records the refusal without retrying or disabling the account", async () => {
		respond.lapsed = () => usage(7);
		await poll();
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL)).toBeDefined();
		expect(denial("lapsed")).toBeUndefined();

		now += 10 * 60_000;
		requests = [];
		respond.lapsed = () => status(403);
		const reports = await poll();
		expect(requests.filter(name => name === "lapsed")).toHaveLength(1);
		expect(reports?.map(report => report.metadata?.orgId)).toEqual(["org-healthy"]);
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL)).toBeUndefined();
		expect(denial("lapsed")).toEqual({ deniedAt: now });
		expect(denial("healthy")).toBeUndefined();
		expect(store.listAuthCredentials("anthropic")).toHaveLength(2);
	});

	it("keeps the refusal through later 429s and restarts, and clears it on the next success", async () => {
		await poll();
		const deniedAt = now;

		now += 10 * 60_000;
		respond.lapsed = () => new Response("", { status: 429, headers: { "retry-after": "0" } });
		requests = [];
		await poll();
		expect(requests.filter(name => name === "lapsed")).toHaveLength(3);
		expect(denial("lapsed")).toEqual({ deniedAt });

		const restarted = open(store);
		await restarted.reload();
		expect(denial("lapsed", restarted)).toEqual({ deniedAt });

		now += 10 * 60_000;
		respond.lapsed = () => usage(7);
		await poll();
		expect(denial("lapsed")).toBeUndefined();
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL)).toBeDefined();
	});

	it.each([401, 404, 500])("does not treat HTTP %s as a refusal", async code => {
		respond.lapsed = () => status(code);
		await poll();
		expect(denial("lapsed")).toBeUndefined();
	});

	it("tries a refused account after one with little quota left", async () => {
		expect(await storage.getApiKey("anthropic", "session-1", { baseUrl: BASE_URL })).toBe("access-healthy");
	});

	it("shares a refusal and a recovery between account selection and explicit checks", async () => {
		const select = (session: string) => storage.getApiKey("anthropic", session, { baseUrl: BASE_URL });
		const check = () => storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		respond.lapsed = () => usage(7);
		expect(await select("before")).toBe("access-lapsed");

		// Selection still holds a fresh report under its own key when the check is refused.
		now += 1_000;
		respond.lapsed = () => status(403);
		await check();
		expect(await select("refused")).toBe("access-healthy");
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), BASE_URL)).toBeUndefined();

		now += 10 * 60_000;
		respond.lapsed = () => usage(7);
		await check();
		expect(denial("lapsed")).toBeUndefined();

		now += 10 * 60_000;
		respond.lapsed = () => status(403);
		await select("refused-by-selection");
		expect(denial("lapsed")).toEqual({ deniedAt: now });

		now += 10 * 60_000;
		respond.lapsed = () => usage(7);
		await check();
		expect(await select("recovered")).toBe("access-lapsed");
	});

	it("lets a broker report replace a refusal seen by a local check only when it is newer", async () => {
		await storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		const id = rowId("lapsed");
		let fetchedAt = now - 1_000;
		const brokerView: AuthCredentialStore = store;
		brokerView.peekCachedUsagePresentation = (provider, credentialId) => ({
			provider,
			inventoryGeneration: 1,
			identityDigest: "digest",
			credentialId,
			usage: { provider, fetchedAt, limits: [] },
			fetchedAt,
			freshUntil: now + HOUR_MS,
			retainUntil: now + HOUR_MS,
		});
		expect(denial("lapsed")).toBeDefined();
		expect(storage.getCachedUsageReport("anthropic", id)).toBeUndefined();

		fetchedAt = now + 1_000;
		expect(denial("lapsed")).toBeUndefined();
		expect(storage.getCachedUsageReport("anthropic", id)?.fetchedAt).toBe(fetchedAt);
	});

	it("still uses a refused account when it is the only one", async () => {
		await storage.set("anthropic", [credential("lapsed")]);
		await poll();
		expect(denial("lapsed")).toBeDefined();
		expect(await storage.getApiKey("anthropic", "session-1", { baseUrl: BASE_URL })).toBe("access-lapsed");
	});

	it("fails an explicit check with the reason and forgets the refusal after a new login", async () => {
		const results = await storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		const refused = results.find(result => result.id === rowId("lapsed"));
		expect(refused).toMatchObject({ ok: false, reason: "anthropic usage access denied (HTTP 403)" });
		expect(denial("lapsed")).toBeDefined();

		vi.spyOn(anthropicOAuth, "loginAnthropic").mockResolvedValue(credential("lapsed"));
		await storage.login(
			"anthropic",
			{ onAuth: () => {}, onPrompt: async () => "" },
			{ baseUrl: "https://api.anthropic.com" },
		);
		expect(denial("lapsed")).toBeUndefined();
	});
});
