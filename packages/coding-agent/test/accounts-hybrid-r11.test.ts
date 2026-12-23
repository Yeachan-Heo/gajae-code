import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	AuthStorage,
	getBundledModel,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "@gajae-code/ai";
import { getAgentDbPath, hookFetch, logger, resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { runAccountsCommand } from "../src/cli/accounts-cli";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { listAccounts, removeAccount } from "../src/sdk/authorization-accounts";
import { createAgentSession, discoverAuthStorage } from "../src/sdk/session";
import { reconcileFallbackCredentialPins } from "../src/session/account-inventory";
import { SessionManager } from "../src/session/session-manager";
import { brokerCredentialStoreIdentity, resolveStartupAuthConfig } from "../src/session/startup-auth-config";

const oauth = (email = "fallback@example.com", organizationId = "org-a") => ({
	type: "oauth" as const,
	access: "access-local",
	refresh: "refresh-local",
	expires: Date.now() + 3_600_000,
	email,
	accountId: "fallback-account",
	organizationId,
});

describe("R11 persistent pins and SDK hybrid account IDs", () => {
	let dir: string;
	let local: SqliteAuthCredentialStore;
	let brokerStorage: AuthStorage;
	let server: AuthBrokerServerHandle;
	let authority: string;
	let saved: Record<string, string | undefined>;

	beforeEach(async () => {
		saved = Object.fromEntries(
			["GJC_CODING_AGENT_DIR", "GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN"].map(key => [key, process.env[key]]),
		);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "r11-accounts-"));
		setAgentDir(dir);
		resetSettingsForTest();
		brokerStorage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "broker.db")));
		server = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		process.env.GJC_AUTH_BROKER_URL = server.url;
		process.env.GJC_AUTH_BROKER_TOKEN = "token";
		authority = createHash("sha256").update(server.url).digest("hex");
		local = await SqliteAuthCredentialStore.open(getAgentDbPath());
		local.markBrokerLocalProvider(authority, "anthropic");
		local.upsertAuthCredentialForProvider(`${authority}:anthropic`, oauth());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		local.close();
		await server.close();
		brokerStorage.close();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetAgentDirFromEnvironment();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function pin(
		selector: string,
		logout = false,
		provider = "anthropic",
	): Promise<{ ok: boolean; provider?: string; selector?: string; error?: { message: string } }> {
		const chunks: string[] = [];
		const original = process.stdout.write;
		const exitCode = process.exitCode;
		process.stdout.write = ((chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await runAccountsCommand({
				action: logout ? "logout" : "pin",
				provider,
				selectors: [selector],
				flags: logout ? { account: selector, json: true } : { persistent: true, json: true },
			});
		} finally {
			process.stdout.write = original;
			process.exitCode = exitCode ?? 0;
		}
		return JSON.parse(chunks.join(""));
	}

	function legacyBrokerWithoutIncarnation(): Disposable {
		return hookFetch(async (input, init, next) => {
			const url = String(input);
			if (url.startsWith(`${server.url}/v1/snapshot/stream`)) return new Response(null, { status: 404 });
			if (url.startsWith(`${server.url}/v1/snapshot`)) {
				const response = await next(input, init);
				if (!response.ok) return response;
				const body = (await response.json()) as Record<string, unknown>;
				delete body.incarnation;
				return Response.json(body, { status: response.status });
			}
			return next(input, init);
		});
	}

	for (const prefix of ["", "id:"]) {
		test(`R15 logout selects a fallback by ${prefix || "bare "}negative ID`, async () => {
			local.replaceAuthCredentialsForProvider(`${authority}:anthropic`, [{ type: "api_key", key: "local-key" }]);
			const auth = await discoverAuthStorage(dir);
			const row = auth.listCredentialInventory("anthropic").find(candidate => !candidate.email);
			auth.close();
			expect(row!.id).toBeLessThan(0);
			expect(await pin(`${prefix}${row!.id}`, true)).toMatchObject({ ok: true });
			expect(local.listAuthCredentials(`${authority}:anthropic`)).toEqual([]);
		});
	}

	test("R15 settings failure prevents deleting a pinned fallback", async () => {
		expect(await pin("fallback@example.com")).toMatchObject({ ok: true });
		vi.spyOn(Settings.prototype, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(
			new Error("settings unavailable"),
		);
		expect(await pin("fallback@example.com", true)).toMatchObject({ ok: false });
		expect(local.listAuthCredentials(`${authority}:anthropic`)).toHaveLength(1);
	});

	test("R15 repeated discovery with legacy markers closes both stores", async () => {
		local.markBrokerLocalProvider("legacy-default", "anthropic");
		const remoteClose = vi.spyOn(RemoteAuthCredentialStore.prototype, "close");
		const localClose = vi.spyOn(SqliteAuthCredentialStore.prototype, "close");
		for (let i = 0; i < 2; i++) await expect(discoverAuthStorage(dir)).rejects.toThrow("Legacy local credentials");
		expect(remoteClose).toHaveBeenCalledTimes(2);
		expect(localClose).toHaveBeenCalledTimes(2);
	});

	test("R12 F4 CLI logout removes fallback rows but refuses broker-owned rows", async () => {
		expect(await pin("fallback@example.com", true)).toMatchObject({ ok: true });
		expect(local.listAuthCredentials(`${authority}:anthropic`)).toEqual([]);
		expect(local.listBrokerLocalProviders(authority)).toEqual([]);
		await brokerStorage.set("anthropic", oauth("broker@example.com"));
		expect(await pin("broker@example.com", true)).toMatchObject({ ok: false });
		expect(brokerStorage.listCredentialInventory("anthropic")).toHaveLength(1);
	});

	test("R12 F4 CLI logout retains fallback rows while revocation is pending", async () => {
		expect(await pin("fallback@example.com")).toMatchObject({ ok: true });
		vi.spyOn(RemoteAuthCredentialStore.prototype, "disableCredentialsById").mockRejectedValue(
			new Error("broker unavailable"),
		);
		local.writePendingRevocation(authority, "anthropic", 12345);
		expect(await pin("fallback@example.com", true)).toMatchObject({ ok: false });
		expect(local.listAuthCredentials(`${authority}:anthropic`)).toHaveLength(1);
		const settings = await Settings.init();
		try {
			expect(settings.get("auth.credentialPins")).toMatchObject({ anthropic: "email:fallback@example.com" });
		} finally {
			await settings.close();
		}
	});

	test("R23 pin refuses a fallback organization identity with terminal controls", async () => {
		const {
			email: _email,
			accountId: _accountId,
			...controlledOauth
		} = oauth("fallback@example.com", "org-\u001b[31mred");
		local.replaceAuthCredentialsForProvider(`${authority}:anthropic`, [controlledOauth]);
		const result = await pin("org:org-\u001b[31mred");
		expect(result).toMatchObject({ ok: false });
		expect(result.error?.message).toContain("no unique portable identity");
		const settings = await Settings.init();
		try {
			expect(settings.get("auth.credentialPins")).toEqual({});
		} finally {
			await settings.close();
		}
	});

	test("R12 F4 CLI logout retains fallback rows with an unresolved intent", async () => {
		local.writeFallbackIntent(authority, "anthropic", "upsert");
		expect(await pin("fallback@example.com", true)).toMatchObject({ ok: false });
		expect(local.listAuthCredentials(`${authority}:anthropic`)).toHaveLength(1);
		expect(local.listFallbackIntents(authority)).toHaveLength(1);
	});

	test("F1 global fallback pin survives startup and SDK removal clears its portable identity", async () => {
		expect(await pin("fallback@example.com")).toEqual({
			ok: true,
			provider: "anthropic",
			selector: "email:fallback@example.com",
		});
		const startup = await resolveStartupAuthConfig(dir);
		const auth = await discoverAuthStorage(dir, startup);
		const settings = Settings.isolated({ "auth.credentialPins": { anthropic: "email:fallback@example.com" } });
		try {
			const [account] = listAccounts(auth, "anthropic", new Set<number>());
			expect(Number(account!.id)).toBeLessThan(0);
			expect(
				auth.resolveOAuthPinTarget("anthropic", { kind: "email", value: "fallback@example.com" }).credentialId,
			).toBe(Number(account!.id));
			await removeAccount(auth, settings, "anthropic", account!.id, startup.credentialStoreIdentity);
			expect(settings.get("auth.credentialPins")).toEqual({});
			expect(listAccounts(auth, "anthropic", new Set<number>())).toEqual([]);
		} finally {
			auth.close();
			await settings.close();
		}
	});

	test("F1 refuses a fallback pin without a unique persistable identity and leaves startup usable", async () => {
		local.replaceAuthCredentialsForProvider(`${authority}:anthropic`, [
			{
				type: "oauth",
				access: "access-local",
				refresh: "refresh-local",
				expires: Date.now() + 3_600_000,
				organizationName: "Acme Workspace",
			},
		]);
		expect(await pin("org:Acme Workspace")).toMatchObject({
			ok: false,
			error: { message: "This fallback account has no unique portable identity; no pin was written." },
		});
		const auth = await discoverAuthStorage(dir, await resolveStartupAuthConfig(dir));
		try {
			expect(
				auth.resolveOAuthPinTarget("anthropic", { kind: "org", value: "Acme Workspace" }).credentialId,
			).toBeLessThan(0);
		} finally {
			auth.close();
		}
	});

	test("F6 listed fallback IDs round-trip and malformed or unsafe IDs cannot remove accounts", async () => {
		const startup = await resolveStartupAuthConfig(dir);
		const auth = await discoverAuthStorage(dir, startup);
		const settings = Settings.isolated();
		try {
			const [account] = listAccounts(auth, "anthropic", new Set<number>());
			expect(Number(account!.id)).toBeLessThan(0);
			await removeAccount(auth, settings, "anthropic", account!.id, startup.credentialStoreIdentity);
			expect(listAccounts(auth, "anthropic", new Set<number>())).toEqual([]);
			expect(local.listBrokerLocalProviders(authority)).toEqual([]);
			for (const id of ["0", "-0", "+1", "-01", "1.0", "1e0", "-9007199254740992", "999999999999999999999"])
				await expect(
					removeAccount(auth, settings, "anthropic", id, startup.credentialStoreIdentity),
				).rejects.toThrow("Invalid account id");
		} finally {
			auth.close();
			await settings.close();
		}
	});

	test("R18 startup reconciles a numeric broker pin after proven fallback", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const activeStoreIdentity = brokerCredentialStoreIdentity(server.url, incarnation);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:42" } },
				{
					path: "auth.credentialPinStoreIdentity",
					op: "set",
					value: activeStoreIdentity,
				},
			]);
			local.writeFallbackPinReconciliation(
				authority,
				"anthropic",
				42,
				{
					kind: "email",
					value: "fallback@example.com",
				},
				incarnation,
			);
			const startup = await resolveStartupAuthConfig(dir);
			expect(startup.credentialPins).toEqual({ anthropic: "id:42" });
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				startupAuthConfig: startup,
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				const reconciled = await resolveStartupAuthConfig(dir);
				expect(reconciled.credentialPins).toEqual({ anthropic: "email:fallback@example.com" });
				expect(reconciled.credentialPinStoreIdentity).toBeUndefined();
				const sessionStorage = session.modelRegistry.authStorage;
				expect(sessionStorage.hasSessionCredentialUnavailable("anthropic", session.credentialSessionId)).toBe(
					false,
				);
			} finally {
				await session.dispose();
			}
		} finally {
			await settings.close();
		}
	});

	test("R19 legacy URL-only numeric pin is never reconciled from a fallback mapping", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const legacyIdentity = `broker:${server.url}`;
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:42" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: legacyIdentity },
			]);
			local.writeFallbackPinReconciliation(
				authority,
				"anthropic",
				42,
				{ kind: "email", value: "other@example.com" },
				incarnation,
			);
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				startupAuthConfig: await resolveStartupAuthConfig(dir),
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				const reconciled = await resolveStartupAuthConfig(dir);
				expect(reconciled.credentialPins).toEqual({ anthropic: "id:42" });
				expect(reconciled.credentialPinStoreIdentity).toBe(legacyIdentity);
				const sessionStorage = session.modelRegistry.authStorage;
				expect(sessionStorage.hasSessionCredentialUnavailable("anthropic", session.credentialSessionId)).toBe(true);
				await expect(
					session.modelRegistry.getApiKeyForProvider("anthropic", session.credentialSessionId),
				).rejects.toThrow(/unavailable/);
			} finally {
				await session.dispose();
			}
		} finally {
			await settings.close();
		}
	});

	test("R20 delayed snapshot cannot reconcile a legacy URL-only pin against a replacement incarnation", async () => {
		const url = new URL(server.url);
		await server.close();
		brokerStorage.close();
		brokerStorage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "delayed-replacement.db")));
		server = startAuthBroker({
			storage: brokerStorage,
			bind: `${url.hostname}:${url.port}`,
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const replacementIncarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const legacyIdentity = `broker:${server.url}`;
		local.replaceAuthCredentialsForProvider(`${authority}:anthropic`, [oauth("replacement@example.com", "org-b")]);
		local.writeFallbackPinReconciliation(
			authority,
			"anthropic",
			42,
			{ kind: "email", value: "replacement@example.com" },
			replacementIncarnation,
		);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		const client = new AuthBrokerClient({ url: server.url, token: "token" });
		const brokerStore = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
		const hybridStore = new HybridAuthCredentialStore({
			broker: brokerStore,
			local,
			brokerAuthority: authority,
		});
		const authStorage = new AuthStorage(hybridStore, {
			sourceLabel: `broker ${server.url}`,
			credentialStoreIdentity: legacyIdentity,
		});
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:42" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: legacyIdentity },
			]);
			await brokerStore.refreshSnapshot();
			expect(brokerStore.brokerIncarnation).toBe(replacementIncarnation);
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				authStorage,
				modelRegistryStartupMutation: { owner: "cli-root", onAttempt() {} },
				startupAuthConfig: await resolveStartupAuthConfig(dir),
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				const reconciled = await resolveStartupAuthConfig(dir);
				expect(reconciled.credentialPins).toEqual({ anthropic: "id:42" });
				expect(reconciled.credentialPinStoreIdentity).toBe(legacyIdentity);
				const sessionStorage = session.modelRegistry.authStorage;
				expect(sessionStorage.hasSessionCredentialUnavailable("anthropic", session.credentialSessionId)).toBe(true);
				await expect(
					session.modelRegistry.getApiKeyForProvider("anthropic", session.credentialSessionId),
				).rejects.toThrow(/unavailable/);
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
			await settings.close();
		}
	});

	test("R19 replaced broker database cannot retarget a numeric pin through a reused fallback ID", async () => {
		const oldIncarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const oldIdentity = brokerCredentialStoreIdentity(server.url, oldIncarnation);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:42" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: oldIdentity },
			]);
			const url = new URL(server.url);
			await server.close();
			brokerStorage.close();
			brokerStorage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "replacement-broker.db")));
			server = startAuthBroker({
				storage: brokerStorage,
				bind: `${url.hostname}:${url.port}`,
				bearerTokens: ["token"],
				disableRefresher: true,
			});
			const newIncarnation = brokerStorage.getOrCreateBrokerIncarnation();
			expect(newIncarnation).not.toBe(oldIncarnation);
			local.upsertAuthCredentialForProvider(`${authority}:anthropic`, oauth("replacement@example.com", "org-b"));
			local.writeFallbackPinReconciliation(
				authority,
				"anthropic",
				42,
				{ kind: "email", value: "replacement@example.com" },
				newIncarnation,
			);
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				startupAuthConfig: await resolveStartupAuthConfig(dir),
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				const reconciled = await resolveStartupAuthConfig(dir);
				expect(reconciled.credentialPins).toEqual({ anthropic: "id:42" });
				expect(reconciled.credentialPinStoreIdentity).toBe(oldIdentity);
			} finally {
				await session.dispose();
			}
		} finally {
			await settings.close();
		}
	});

	test("R19 org fallback pin survives adding a second workspace with the same email", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const activeIdentity = brokerCredentialStoreIdentity(server.url, incarnation);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:42" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: activeIdentity },
			]);
			local.upsertAuthCredentialForProvider(`${authority}:anthropic`, oauth("fallback@example.com", "org-b"));
			local.writeFallbackPinReconciliation(authority, "anthropic", 42, { kind: "org", value: "org-a" }, incarnation);
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				startupAuthConfig: await resolveStartupAuthConfig(dir),
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				const reconciled = await resolveStartupAuthConfig(dir);
				expect(reconciled.credentialPins).toEqual({ anthropic: "org:org-a" });
				expect(reconciled.credentialPinStoreIdentity).toBeUndefined();
				const sessionStorage = session.modelRegistry.authStorage;
				expect(sessionStorage.hasSessionCredentialUnavailable("anthropic", session.credentialSessionId)).toBe(
					false,
				);
			} finally {
				await session.dispose();
			}
		} finally {
			await settings.close();
		}
	});

	test("R21 broker without incarnation stores a verified portable selector instead of a numeric pin", async () => {
		await brokerStorage.set("openai", oauth("broker-unique@example.com", "org-broker"));
		const id = brokerStorage.listCredentialInventory("openai")[0]!.id;
		using _legacyBroker = legacyBrokerWithoutIncarnation();
		expect(await pin(`id:${id}`, false, "openai")).toEqual({
			ok: true,
			provider: "openai",
			selector: "email:broker-unique@example.com",
		});
		const startup = await resolveStartupAuthConfig(dir);
		expect(startup.credentialPins).toEqual({ openai: "email:broker-unique@example.com" });
		expect(startup.credentialPinStoreIdentity).toBeUndefined();
	});

	test("R21 broker without incarnation rejects a nonportable numeric pin without changing settings", async () => {
		await brokerStorage.set("openai", {
			type: "oauth",
			access: "broker-access",
			refresh: "broker-refresh",
			expires: Date.now() + 3_600_000,
			organizationName: "Display Only",
		});
		const id = brokerStorage.listCredentialInventory("openai")[0]!.id;
		using _legacyBroker = legacyBrokerWithoutIncarnation();
		const result = await pin(`id:${id}`, false, "openai");
		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain("durable incarnation");
		expect(result.error?.message).toContain("no pin was written");
		const startup = await resolveStartupAuthConfig(dir);
		expect(startup.credentialPins).toEqual({});
		expect(startup.credentialPinStoreIdentity).toBeUndefined();
	});

	test("R18 unproved numeric fallback pin fails closed with repin guidance", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const activeStoreIdentity = brokerCredentialStoreIdentity(server.url, incarnation);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:999" } },
				{
					path: "auth.credentialPinStoreIdentity",
					op: "set",
					value: activeStoreIdentity,
				},
			]);
			const startup = await resolveStartupAuthConfig(dir);
			const warn = vi.spyOn(logger, "warn");
			using _offline = hookFetch((input, init, next) =>
				String(input).startsWith(server.url) ? next(input, init) : Response.json({ data: [] }),
			);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				startupAuthConfig: startup,
				settings,
				sessionManager: SessionManager.inMemory(dir),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				deferOptionalModelRefresh: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
			});
			try {
				expect((await resolveStartupAuthConfig(dir)).credentialPins).toEqual({ anthropic: "id:999" });
				const sessionStorage = session.modelRegistry.authStorage;
				expect(sessionStorage.hasSessionCredentialUnavailable("anthropic", session.credentialSessionId)).toBe(true);
				expect(
					warn.mock.calls.some(args =>
						args.some(
							arg =>
								typeof arg === "string" && arg.includes("gjc accounts pin <provider> <selector> --persistent"),
						),
					),
				).toBe(true);
			} finally {
				await session.dispose();
			}
		} finally {
			await settings.close();
		}
	});

	test("R22 stale fallback pin reconciliation cannot overwrite another broker's pin or identity", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const activeStoreIdentity = brokerCredentialStoreIdentity(server.url, incarnation);
		const otherStoreIdentity = brokerCredentialStoreIdentity("https://broker-b.example", "other-incarnation");
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:7" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: activeStoreIdentity },
			]);
			const originalCommit = settings.commitAtomicBatchWithCurrent.bind(settings);
			vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockImplementation(async build => {
				// Another broker's `accounts pin` commits after startup read its pin snapshot.
				await originalCommit(() => [
					{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:7" } },
					{ path: "auth.credentialPinStoreIdentity", op: "set", value: otherStoreIdentity },
				]);
				return originalCommit(build);
			});
			const effective = await reconcileFallbackCredentialPins(
				settings,
				{ anthropic: "id:7" },
				() => ({ kind: "email", value: "broker-a@example.com" }),
				activeStoreIdentity,
			);
			expect(effective).toEqual({ anthropic: "id:7" });
			const persisted = await resolveStartupAuthConfig(dir);
			expect(persisted.credentialPins).toEqual({ anthropic: "id:7" });
			expect(persisted.credentialPinStoreIdentity).toBe(otherStoreIdentity);
		} finally {
			await settings.close();
		}
	});

	test("R22 stale fallback pin reconciliation leaves a concurrently changed provider pin unchanged", async () => {
		const incarnation = brokerStorage.getOrCreateBrokerIncarnation();
		const activeStoreIdentity = brokerCredentialStoreIdentity(server.url, incarnation);
		const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "id:7" } },
				{ path: "auth.credentialPinStoreIdentity", op: "set", value: activeStoreIdentity },
			]);
			const originalCommit = settings.commitAtomicBatchWithCurrent.bind(settings);
			vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockImplementation(async build => {
				await originalCommit(() => [
					{
						path: "auth.credentialPins",
						op: "set",
						value: { anthropic: "id:8", openai: "id:9" },
					},
				]);
				return originalCommit(build);
			});
			const effective = await reconcileFallbackCredentialPins(
				settings,
				{ anthropic: "id:7" },
				(_provider, id) => ({ kind: "email", value: `broker-${id}@example.com` }),
				activeStoreIdentity,
			);
			expect(effective).toEqual({ anthropic: "id:7" });
			const persisted = await resolveStartupAuthConfig(dir);
			expect(persisted.credentialPins).toEqual({ anthropic: "id:8", openai: "id:9" });
			expect(persisted.credentialPinStoreIdentity).toBe(activeStoreIdentity);
		} finally {
			await settings.close();
		}
	});
});
