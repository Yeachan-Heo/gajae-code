import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "../src";
import { UsageRefusalStore } from "../src/auth-broker/usage-refusal-store";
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
	let respond: Record<string, () => Response | Promise<Response>>;
	let requests: string[];
	let profile: () => Promise<Response>;
	let now: number;

	const open = (backing: AuthCredentialStore) =>
		new AuthStorage(backing, {
			usageFetch: Object.assign(
				async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
					if (String(url).endsWith("/profile")) return profile();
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
		profile = async () => status(404);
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

	it.each(["poll", "check"] as const)("ignores a %s answered before a refusal but finished after it", async stale => {
		const { email: _email, ...unidentified } = credential("lapsed");
		await storage.set("anthropic", [unidentified, credential("healthy")]);
		const check = () => storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		const profileRequested = Promise.withResolvers<void>();
		const profileAnswer = Promise.withResolvers<Response>();
		profile = () => {
			profileRequested.resolve();
			return profileAnswer.promise;
		};
		respond.lapsed = () => usage(7);
		const early = stale === "poll" ? poll() : check();
		await profileRequested.promise;

		now += 1_000;
		const deniedAt = now;
		respond.lapsed = () => status(403);
		await check();
		expect(denial("lapsed")).toEqual({ deniedAt });

		now += 1_000;
		profileAnswer.resolve(Response.json({ email: "user@example.test" }));
		const id = rowId("lapsed");
		const outcome = await early;
		if (stale === "check") {
			expect(outcome?.find(result => "id" in result && result.id === id)).toMatchObject({ ok: false });
			expect(storage.getCachedCredentialHealth(id)).toMatchObject({ status: "failed" });
		}
		expect(denial("lapsed")).toEqual({ deniedAt });
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL)).toBeUndefined();
		expect(await storage.getApiKey("anthropic", "after", { baseUrl: BASE_URL })).toBe("access-healthy");
	});

	it.each([
		["poll", "this process"],
		["check", "this process"],
		["check", "another process"],
	] as const)("ignores a %s refused after a login in %s replaced its token", async (pending, where) => {
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		respond.lapsed = () => {
			requested.resolve();
			return answer.promise;
		};
		const early =
			pending === "poll"
				? poll()
				: storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		await requested.promise;

		const other = where === "this process" ? storage : open(store);
		await other.reload();
		vi.spyOn(anthropicOAuth, "loginAnthropic").mockResolvedValue({
			...credential("lapsed"),
			access: "access-renewed",
			refresh: "refresh-renewed",
		});
		await other.login("anthropic", { onAuth: () => {}, onPrompt: async () => "" }, { baseUrl: BASE_URL });
		answer.resolve(status(403));
		const outcome = await early;
		expect(denial("lapsed", other)).toBeUndefined();
		expect(denial("lapsed")).toBeUndefined();
		if (pending === "check") {
			expect(outcome?.find(result => "id" in result && result.id === rowId("lapsed"))).toMatchObject({ ok: null });
		}

		// The new token's own refusal still counts.
		now += 10 * 60_000;
		respond.renewed = () => status(403);
		await other.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		expect(denial("lapsed", other)).toEqual({ deniedAt: now });
	});

	it.each(["poll", "check"] as const)("records a refusal of a token the %s itself refreshed", async via => {
		await storage.set("anthropic", [{ ...credential("lapsed"), expires: now - 1 }, credential("healthy")]);
		vi.spyOn(anthropicOAuth, "refreshAnthropicToken").mockResolvedValue({
			access: "access-renewed",
			refresh: "refresh-renewed",
			expires: now + 48 * HOUR_MS,
		});
		respond.renewed = () => status(403);
		if (via === "poll") await poll();
		else await storage.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
		expect(requests).toEqual(expect.arrayContaining(["renewed"]));
		expect(denial("lapsed")).toEqual({ deniedAt: now });
	});

	const sidecar = () => path.join(root, "presentations.json");
	async function withBroker(
		run: (
			connect: () => Promise<{ client: AuthBrokerClient; remote: RemoteAuthCredentialStore; local: AuthStorage }>,
			request: () => Promise<Response>,
		) => Promise<void>,
	): Promise<void> {
		const token = "usage-denied-bearer";
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
		const opened: AuthStorage[] = [];
		try {
			await run(
				async () => {
					const client = new AuthBrokerClient({ url: broker.url, token });
					const remote = new RemoteAuthCredentialStore({
						client,
						streamSnapshots: false,
						presentationPath: sidecar(),
					});
					await remote.refreshSnapshot();
					await remote.waitForReady();
					const local = open(remote);
					await local.reload();
					opened.push(local);
					return { client, remote, local };
				},
				() => fetch(`${broker.url}/v1/usage`, { headers: { authorization: `Bearer ${token}` } }),
			);
		} finally {
			for (const local of opened) local.close();
			await broker.close();
		}
	}
	const checkAll = (from: AuthStorage) =>
		from.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
	const renew = () =>
		storage.set("anthropic", [
			{ ...credential("lapsed"), access: "access-renewed", refresh: "refresh-renewed" },
			credential("healthy"),
		]);

	it("does not bring back quota from before a refusal at another base URL after a recovery", async () => {
		// Selection caches under the model URL, an explicit check under the pinned one.
		const select = (session: string) => storage.getApiKey("anthropic", session, { baseUrl: BASE_URL });
		respond.lapsed = () => usage(7);
		expect(await select("before")).toBe("access-lapsed");

		now += 1_000;
		respond.lapsed = () => status(403);
		await checkAll(storage);
		now += 1_000;
		respond.lapsed = () => usage(95);
		await checkAll(storage);
		expect(denial("lapsed")).toBeUndefined();
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL)).toBeDefined();
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), BASE_URL)).toBeUndefined();
		expect(await select("after")).toBe("access-healthy");
	});

	it("ends a broker client's refusal when the account signs in again", async () => {
		await withBroker(async connect => {
			const { remote, local } = await connect();
			await local.fetchUsageReports({ provider: "anthropic" });
			expect(denial("lapsed", local)).toBeDefined();

			await renew();
			await remote.refreshSnapshot();
			await local.reload();
			expect(denial("lapsed", local)).toBeUndefined();
		});
	});

	it("ignores a refusal received while a broker client still holds the replaced token", async () => {
		await withBroker(async connect => {
			const { remote, local } = await connect();
			await renew();
			await checkAll(local);
			expect(requests).toContain("lapsed");

			await remote.refreshSnapshot();
			await local.reload();
			expect(denial("lapsed", local)).toBeUndefined();
			expect(local.getCachedCredentialHealth(rowId("lapsed")).status).toBe("unknown");
		});
	});

	it("keeps a refusal the client received itself across restarts and older releases", async () => {
		await withBroker(async connect => {
			respond.lapsed = () => usage(7);
			const first = await connect();
			await first.local.fetchUsageReports({ provider: "anthropic" });
			await first.remote.flushPresentationPersistence();
			const beforeRefusal = await fs.readFile(sidecar(), "utf8");

			now += 60_000;
			const deniedAt = now;
			respond.lapsed = () => status(403);
			await checkAll(first.local);
			await first.remote.flushPresentationPersistence();
			const second = await connect();
			expect(denial("lapsed", second.local)).toEqual({ deniedAt });
			expect(second.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();

			// A broker that never saw the refusal does not end it by leaving the account out.
			now += 1_000;
			vi.spyOn(second.client, "fetchUsage").mockResolvedValueOnce({ generatedAt: now, reports: [], denied: [] });
			await second.local.fetchUsageReports({ provider: "anthropic" });
			expect(denial("lapsed", second.local)).toEqual({ deniedAt });
			await second.remote.flushPresentationPersistence();

			// A release without refusals rewrites the sidecar with the quota it still holds.
			await fs.writeFile(sidecar(), beforeRefusal);
			const third = await connect();
			expect(denial("lapsed", third.local)).toEqual({ deniedAt });
			expect(third.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();
			expect(third.local.getCachedUsageReport("anthropic", rowId("healthy"))).toBeDefined();
		});
	});

	it("hides older quota held in memory once another client's refusal is merged", async () => {
		await withBroker(async connect => {
			respond.lapsed = () => usage(7);
			const first = await connect();
			await first.local.fetchUsageReports({ provider: "anthropic" });
			const second = await connect();
			now += 1_000;
			respond.lapsed = () => status(403);
			await checkAll(second.local);
			await second.remote.flushPresentationPersistence();

			first.remote.recordCredentialUsageRefusal("anthropic", rowId("healthy"), { deniedAt: now, token: "other" });
			await first.remote.flushPresentationPersistence();
			await renew();
			await first.remote.refreshSnapshot();
			await first.local.reload();
			expect(denial("lapsed", first.local)).toBeUndefined();
			expect(first.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();
		});
	});

	it("stops reporting a refusal after 24 hours without showing the quota from before it", async () => {
		respond.lapsed = () => usage(7);
		await storage.getApiKey("anthropic", "before", { baseUrl: BASE_URL });
		now += 1_000;
		respond.lapsed = () => status(403);
		await checkAll(storage);
		now += 24 * HOUR_MS + 1_000;
		expect(denial("lapsed")).toBeUndefined();
		expect(storage.getCachedUsageReport("anthropic", rowId("lapsed"), BASE_URL)).toBeUndefined();
	});

	it("keeps a refusal when another account of the provider signs in", async () => {
		await poll();
		const deniedAt = now;
		vi.spyOn(anthropicOAuth, "loginAnthropic").mockResolvedValue(credential("added"));
		await storage.login("anthropic", { onAuth: () => {}, onPrompt: async () => "" }, { baseUrl: BASE_URL });
		expect(store.listAuthCredentials("anthropic")).toHaveLength(3);
		expect(denial("lapsed")).toEqual({ deniedAt });
	});

	it.each([
		["another organization", { email: "peer@example.test" }],
		["the same organization", { email: "peer@example.test", organizationId: "org-lapsed" }],
		["the same organization without an email", { email: undefined, organizationId: "org-lapsed" }],
	])("leaves a refused account out of a shared older poll (peer in %s)", async (_label, identity) => {
		const member = { ...credential("healthy"), ...identity, accountId: "peer" };
		await storage.set("anthropic", [credential("lapsed"), member]);
		const collecting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		respond.lapsed = () => usage(7);
		respond.healthy = () => {
			collecting.resolve();
			return release.promise.then(() => usage(90));
		};
		const [peer, checker] = [open(store), open(store)];
		await Promise.all([peer.reload(), checker.reload()]);
		const owner = poll();
		await collecting.promise;
		await Bun.sleep(20);
		const waiting = peer.fetchUsageReports({ provider: "anthropic", baseUrlResolver: () => BASE_URL });

		now += 1_000;
		respond.lapsed = () => status(403);
		const checked = checkAll(checker);
		while (!denial("lapsed")) await Bun.sleep(1);
		release.resolve();
		await checked;
		const emails = (reports: Awaited<typeof owner>) => reports?.map(report => report.metadata?.email);
		expect(emails(await owner)).toEqual([identity.email]);
		expect(emails(await waiting)).toEqual([identity.email]);
		expect(requests.filter(name => name === "healthy")).toHaveLength(2);
	});

	it("moves refusals kept in memory to the file once it is usable again", async () => {
		const file = path.join(root, "refusals.db");
		const first = { deniedAt: now, token: "a", direct: true };
		const reopened = <T>(read: (refusals: UsageRefusalStore) => T): T => {
			const refusals = new UsageRefusalStore(file, "broker");
			try {
				return read(refusals);
			} finally {
				refusals.close();
			}
		};
		// Ended and replaced while the file is away, so the file must not win with its older copy.
		reopened(refusals => {
			refusals.record("ended", first);
			refusals.record("replaced", first);
		});
		await fs.rename(file, `${file}.away`);
		await fs.mkdir(file);
		const refusals = new UsageRefusalStore(file, "broker");
		try {
			refusals.record("first", first);
			refusals.record("closing", first);
			refusals.end("ended", first);
			refusals.record("replaced", { deniedAt: now + 1, token: "b" });
			expect(refusals.get("first")).toMatchObject({ ...first, ended: false });

			await fs.rmdir(file);
			await fs.rename(`${file}.away`, file);
			// A sibling learned of a later refusal meanwhile; the copy in memory must not replace it.
			reopened(sibling => sibling.record("first", { deniedAt: now + 5, token: "c" }));
			refusals.record("unrelated", first);
			expect(refusals.get("closing")).toMatchObject(first);
			reopened(other => {
				expect(other.get("closing")).toMatchObject({ ...first, ended: false });
				expect(other.get("ended")).toMatchObject({ ...first, ended: true });
				expect(other.get("replaced")).toMatchObject({ deniedAt: now + 1, token: "b", ended: false });
				expect(other.get("first")).toMatchObject({ deniedAt: now + 5, token: "c" });
			});
		} finally {
			refusals.close();
		}
	});

	it("still reads saved refusals while another process keeps the file locked for writing", async () => {
		const file = path.join(root, "refusals.db");
		const refusals = new UsageRefusalStore(file, "broker");
		const other = new UsageRefusalStore(file, "broker");
		refusals.record("saved", { deniedAt: now, token: "a" });
		const writer = new Database(file);
		try {
			writer.run("BEGIN IMMEDIATE");
			refusals.record("locked", { deniedAt: now, token: "b" });
			const startedAt = performance.now();
			expect(refusals.get("saved")).toMatchObject({ deniedAt: now, token: "a" });
			expect(refusals.get("locked")).toMatchObject({ deniedAt: now, token: "b" });
			expect(performance.now() - startedAt).toBeLessThan(500);
			expect(other.get("locked")).toBeUndefined();

			writer.run("ROLLBACK");
			// Reading alone moves it to the file.
			refusals.get("saved");
			expect(other.get("locked")).toMatchObject({ deniedAt: now, token: "b" });
		} finally {
			writer.close();
			other.close();
			refusals.close();
		}
	});

	it("saves refusals kept in memory when it closes after the file came back", async () => {
		const file = path.join(root, "refusals.db");
		await fs.mkdir(file);
		const refusals = new UsageRefusalStore(file, "broker");
		refusals.record("only", { deniedAt: now, token: "a" });
		await fs.rmdir(file);
		refusals.close();
		const saved = new UsageRefusalStore(file, "broker");
		expect(saved.get("only")).toMatchObject({ deniedAt: now, token: "a" });
		saved.close();
	});

	it.each([
		"scoped",
		"aggregate",
	] as const)("keeps a refusal when a broker without refusals sends a later %s report", async kind => {
		await withBroker(async connect => {
			const { client, remote, local } = await connect();
			await checkAll(local);
			const deniedAt = now;
			expect(denial("lapsed", local)).toEqual({ deniedAt });

			// Answered before the refusal, but dated by a profile lookup that finished after it.
			const fetchedAt = now + 1_000;
			now += 20_000;
			const report = (name: string) => ({
				provider: "anthropic" as const,
				fetchedAt,
				limits: [
					{
						id: "anthropic:5h",
						label: "Claude 5 Hour",
						scope: { provider: "anthropic" as const, windowId: "5h" },
						amount: { usedFraction: 0.07, unit: "percent" as const },
					},
				],
				metadata: { email: credential(name).email, orgId: `org-${name}` },
			});
			const reports = [report("lapsed"), report("healthy")];
			// Claude can omit every identity field, and another provider's report is not affected.
			const unowned = { ...report("lapsed"), metadata: {} };
			const other = { ...unowned, provider: "openai-codex" as const };
			const answer = vi
				.spyOn(client, "fetchUsage")
				.mockResolvedValue({ generatedAt: now, reports: [...reports, unowned, other] });
			const read = () => local.fetchUsageReports(kind === "scoped" ? { provider: "anthropic" } : undefined);
			expect((await read())?.map(entry => entry.metadata?.orgId ?? entry.provider)).toEqual([
				"org-healthy",
				"openai-codex",
			]);
			expect(await remote.getUsageReport("anthropic", credential("lapsed"))).toBeNull();
			expect(await remote.getUsageReport("anthropic", credential("healthy"))).not.toBeNull();
			expect(denial("lapsed", local)).toEqual({ deniedAt });
			expect(local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();
			expect(local.getCachedUsageReport("anthropic", rowId("healthy"))).toBeDefined();

			// The same report from a broker that sends refusals does prove the recovery.
			now += 20_000;
			answer.mockResolvedValue({ generatedAt: now, reports, denied: [] });
			expect(await read()).toHaveLength(2);
			expect(denial("lapsed", local)).toBeUndefined();
		});
	});

	it("does not trust an earlier release that ended a refusal by a later-dated report", async () => {
		await withBroker(async connect => {
			const { client, remote, local } = await connect();
			await checkAll(local);
			const deniedAt = now;
			now += 1_000;
			respond.lapsed = () => usage(7);
			await checkAll(local);
			await remote.flushPresentationPersistence();
			// What that release leaves behind: the later-dated report, and an ended row in a table without `proven_at`.
			const file = path.join(root, "presentations-usage-refusals.db");
			const earlier = new Database(file);
			earlier.run("ALTER TABLE usage_refusals DROP COLUMN proven_at");
			expect(earlier.query("SELECT denied_at, ended FROM usage_refusals").all()).toEqual([
				{ denied_at: deniedAt, ended: 1 },
			]);
			expect(await fs.readFile(sidecar(), "utf8")).toContain(`"fetchedAt":${now}`);

			const legacy = await client.fetchUsage(undefined, "anthropic");
			const { denied: _denied, ...withoutDenied } = legacy;
			const second = await connect();
			const answer = vi.spyOn(second.client, "fetchUsage").mockResolvedValue(withoutDenied);
			expect(denial("lapsed", second.local)).toEqual({ deniedAt });
			expect(second.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();
			const seen = await second.local.fetchUsageReports({ provider: "anthropic" });
			expect(seen?.map(report => report.metadata?.orgId)).toEqual(["org-healthy"]);
			expect(denial("lapsed", second.local)).toEqual({ deniedAt });

			// A broker that sends refusals verifies the recovery, and that survives a restart.
			now += 20_000;
			answer.mockResolvedValue({ ...legacy, denied: [] });
			expect(await second.local.fetchUsageReports({ provider: "anthropic" })).toHaveLength(2);
			await second.remote.flushPresentationPersistence();
			const third = await connect();
			expect(denial("lapsed", third.local)).toBeUndefined();
			expect(third.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeDefined();

			// The earlier release writes a new refusal to the same row and ends it: the old proof does not carry over.
			const store = new UsageRefusalStore(file, "probe");
			store.end("row", { deniedAt, token: "a" });
			expect(store.get("row")).toMatchObject({ ended: true });
			earlier.run("UPDATE usage_refusals SET denied_at = ?, ended = 1 WHERE key = 'row'", [deniedAt + 1]);
			expect(store.get("row")).toMatchObject({ deniedAt: deniedAt + 1, ended: false });
			store.close();
			earlier.close();
		});
	});

	it.each([
		"scoped",
		"aggregate",
	])("filters a cached %s response from an older broker after a refusal", async route => {
		await withBroker(async connect => {
			const { client, remote, local } = await connect();
			respond.lapsed = () => usage(7);
			const { reports } = await client.fetchUsage(undefined, "anthropic");
			const unowned = { ...reports[0]!, metadata: {} };
			const answer = vi
				.spyOn(client, "fetchUsage")
				.mockResolvedValue({ generatedAt: now, reports: [...reports, unowned] });
			const read = () =>
				route === "scoped" ? remote.fetchUsageReportsForProvider("anthropic") : remote.fetchUsageReports();
			expect(await read()).toHaveLength(3);

			now += 1_000;
			respond.lapsed = () => status(403);
			await checkAll(local);
			expect(denial("lapsed", local)).toEqual({ deniedAt: now });
			expect((await read())?.map(entry => entry.metadata?.orgId)).toEqual(["org-healthy"]);
			expect(answer).toHaveBeenCalledTimes(1);
		});
	});

	it.each([
		["without its report", false],
		["with its report", true],
	])("does not restore an earlier release's report after a crash between a recovery %s and its save", async (_label, reported) => {
		await withBroker(async connect => {
			const { client, remote, local } = await connect();
			// Only a refusal the broker reported can end without a report.
			if (reported) await checkAll(local);
			else {
				await checkAll(storage);
				await local.fetchUsageReports({ provider: "anthropic" });
			}
			const deniedAt = now;
			expect(denial("lapsed", local)).toEqual({ deniedAt });
			now += 1_000;
			respond.lapsed = () => usage(7);
			await checkAll(local);
			await remote.flushPresentationPersistence();
			const earlier = new Database(path.join(root, "presentations-usage-refusals.db"));
			earlier.run("ALTER TABLE usage_refusals DROP COLUMN proven_at");
			earlier.close();
			const saved = JSON.parse(await fs.readFile(sidecar(), "utf8"));
			for (const records of Object.values<Record<string, { usage?: { acceptedAfterRefusal?: number } }>>(
				saved.authorities,
			))
				for (const record of Object.values(records)) delete record.usage?.acceptedAfterRefusal;
			const stale = JSON.stringify(saved);
			await fs.writeFile(sidecar(), stale);

			const second = await connect();
			expect(denial("lapsed", second.local)).toEqual({ deniedAt });
			now += 20_000;
			const answer = await client.fetchUsage(undefined, "anthropic");
			vi.spyOn(second.client, "fetchUsage").mockResolvedValue({
				generatedAt: now,
				reports: reported ? answer.reports : [],
				denied: [],
			});
			await second.local.fetchUsageReports({ provider: "anthropic" });
			expect(denial("lapsed", second.local)).toBeUndefined();
			await second.remote.flushPresentationPersistence();

			// The process died after the end was committed and before the sidecar was replaced.
			await fs.writeFile(sidecar(), stale);
			const third = await connect();
			expect(denial("lapsed", third.local)).toBeUndefined();
			expect(third.local.getCachedUsageReport("anthropic", rowId("lapsed"))).toBeUndefined();
			expect(third.local.getCachedUsageReport("anthropic", rowId("healthy"))).toBeDefined();
		});
	});

	it("sees an end written by a client that had to add the column first", () => {
		const file = path.join(root, "refusals.db");
		const refusal = { deniedAt: now, token: "a", direct: true };
		const first = new UsageRefusalStore(file, "broker");
		first.record("k", refusal);
		first.close();
		const earlier = new Database(file);
		earlier.run("ALTER TABLE usage_refusals DROP COLUMN proven_at");
		earlier.close();
		const reader = new UsageRefusalStore(file, "broker");
		const writer = new UsageRefusalStore(file, "broker");
		try {
			expect(reader.get("k")).toMatchObject({ ended: false });
			writer.end("k", refusal);
			expect(reader.get("k")).toMatchObject({ ended: true });
			reader.record("k", { ...refusal, deniedAt: now + 1 });
			expect(writer.get("k")).toMatchObject({ deniedAt: now + 1, ended: false });
		} finally {
			reader.close();
			writer.close();
		}
	});

	it("ends a refusal by a successful check while the broker sends no refusals", async () => {
		await withBroker(async connect => {
			const { local } = await connect();
			await checkAll(local);
			expect(denial("lapsed", local)).toBeDefined();
			now += 1_000;
			respond.lapsed = () => usage(7);
			await checkAll(local);
			expect(denial("lapsed", local)).toBeUndefined();
		});
	});

	it("remembers a broker's refusal for as long as an older local report can be shown", async () => {
		await withBroker(async connect => {
			const { remote, local } = await connect();
			await local.fetchUsageReports({ provider: "anthropic" });
			const deniedAt = now;
			now += 24 * HOUR_MS + 6 * 60_000;
			expect(denial("lapsed", local)).toBeUndefined();
			expect(remote.peekCachedUsageRefusal("anthropic", rowId("lapsed"))).toMatchObject({ deniedAt });
		});
	});

	it("keeps every refusal when processes save at once and die right after", async () => {
		const file = path.join(root, "refusals.db");
		const script = path.join(root, "writer.ts");
		await fs.writeFile(
			script,
			`import { UsageRefusalStore } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/auth-broker/usage-refusal-store.ts"))};
			const [file, index] = process.argv.slice(2);
			const store = new UsageRefusalStore(file, "broker");
			const deniedAt = ${now} + Number(index);
			store.record("own-" + index, { deniedAt, token: index });
			store.record("shared", { deniedAt, token: index });
			process.kill(process.pid, "SIGKILL");`,
		);
		const writers = Array.from({ length: 6 }, (_, index) =>
			Bun.spawn([process.execPath, script, file, String(index)], { stdout: "ignore", stderr: "ignore" }),
		);
		await Promise.all(writers.map(writer => writer.exited));
		const saved = new UsageRefusalStore(file, "broker");
		try {
			for (let index = 0; index < writers.length; index += 1)
				expect(saved.get(`own-${index}`)).toMatchObject({ deniedAt: now + index, token: String(index) });
			expect(saved.get("shared")).toMatchObject({ deniedAt: now + 5, token: "5" });
		} finally {
			saved.close();
		}
	}, 30_000);

	it("passes a refusal and its end on to broker clients", async () => {
		const quota = (from: AuthStorage, name: string) => from.getCachedUsageReport("anthropic", rowId(name));
		await withBroker(async (connect, request) => {
			respond.lapsed = () => usage(7);
			const { client, remote, local } = await connect();
			await local.fetchUsageReports({ provider: "anthropic" });
			expect(quota(local, "lapsed")).toBeDefined();

			// A response that only omits the account, as from an older broker, is not a refusal.
			now += 60_000;
			vi.spyOn(client, "fetchUsage").mockResolvedValueOnce({ generatedAt: now, reports: [] });
			await local.fetchUsageReports({ provider: "anthropic" });
			expect(quota(local, "lapsed")).toBeDefined();
			expect(denial("lapsed", local)).toBeUndefined();

			// An explicit check on the client also keeps a report in the client's own cache.
			await local.checkCredentials({ provider: "anthropic", baseUrlResolver: () => BASE_URL });
			const pinned = () => local.getCachedUsageReport("anthropic", rowId("lapsed"), PINNED_URL);
			expect(pinned()).toBeDefined();

			now += 10 * 60_000;
			const deniedAt = now;
			respond.lapsed = () => status(403);
			await local.fetchUsageReports({ provider: "anthropic" });
			expect(quota(local, "lapsed")).toBeUndefined();
			expect(pinned()).toBeUndefined();
			expect(denial("lapsed", local)).toEqual({ deniedAt });
			expect(quota(local, "healthy")).toBeDefined();
			expect(denial("healthy", local)).toBeUndefined();
			expect(await local.getApiKey("anthropic", "session-1", { baseUrl: BASE_URL })).toBe("access-healthy");

			// An aggregate response built before the refusal arrives last.
			vi.spyOn(client, "fetchUsage").mockResolvedValueOnce({
				generatedAt: deniedAt - 1,
				denied: [],
				reports: [
					{
						provider: "anthropic",
						fetchedAt: deniedAt - 2,
						limits: [],
						metadata: { orgId: "org-lapsed", accountId: "account" },
					},
				],
			});
			await local.fetchUsageReports();
			expect(denial("lapsed", local)).toEqual({ deniedAt });
			expect(quota(local, "lapsed")).toBeUndefined();

			await remote.flushPresentationPersistence();
			const restarted = await connect();
			expect(denial("lapsed", restarted.local)).toEqual({ deniedAt });
			expect(quota(restarted.local, "lapsed")).toBeUndefined();

			// Older clients reject unknown response fields, so they must not receive the list.
			const legacy = await request();
			expect(Object.keys((await legacy.json()) as object).sort()).toEqual(["generatedAt", "reports"]);

			now += 10 * 60_000;
			respond.lapsed = () => usage(7);
			await local.fetchUsageReports({ provider: "anthropic" });
			expect(denial("lapsed", local)).toBeUndefined();
			expect(quota(local, "lapsed")).toBeDefined();
		});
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

		vi.spyOn(anthropicOAuth, "loginAnthropic").mockResolvedValue({
			...credential("lapsed"),
			access: "access-renewed",
			refresh: "refresh-renewed",
		});
		await storage.login(
			"anthropic",
			{ onAuth: () => {}, onPrompt: async () => "" },
			{ baseUrl: "https://api.anthropic.com" },
		);
		expect(denial("lapsed")).toBeUndefined();
	});
});
