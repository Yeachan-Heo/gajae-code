import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { CredentialImportUnsupportedError, SqliteAuthCredentialStore } from "@gajae-code/ai/core";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	type AuthorizationAccount,
	type AuthorizationControlResult,
	AuthorizationControls,
	type AuthorizationImportCandidate,
} from "@gajae-code/coding-agent/sdk/authorization-controls";
import { clearPersistentPinForRemovedRows } from "@gajae-code/coding-agent/session/account-inventory";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	type CredentialDiscoveryResult,
	discoverExternalCredentials,
} from "@gajae-code/coding-agent/setup/credential-import";
import { logger, Snowflake } from "@gajae-code/utils";
import { type ControlSurface, dispatchControl } from "../src/sdk/host/control";
import { SECURE_LOCAL_OPERATIONS } from "../src/sdk/protocol/client-control-contracts";
import { findOperation } from "../src/sdk/protocol/operation-registry";
import { getSdkClientControlOperations } from "../src/sdk/session-client-controls";

const FUTURE = Date.now() + 3_600_000;

function accounts(result: AuthorizationControlResult): AuthorizationAccount[] {
	if (!Array.isArray(result)) throw new Error("Expected an account list");
	return result as AuthorizationAccount[];
}

function oauth(email: string, access: string) {
	return { type: "oauth" as const, access, refresh: `${access}-refresh`, expires: FUTURE, email };
}

describe("SDK secure-local account and import controls", () => {
	let dir: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let controls: AuthorizationControls;
	let discovered: CredentialDiscoveryResult;
	const restore: (() => void)[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-accounts-"));
		auth = await AuthStorage.create(path.join(dir, "auth.db"));
		const registry = new ModelRegistry(auth, path.join(dir, "models.json"), Settings.isolated());
		session = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: registry,
		});
		const refresh = spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		restore.push(() => refresh.mockRestore());
		discovered = { importable: [], skipped: [], environment: [] };
		controls = new AuthorizationControls(session, { discoverCredentials: async () => discovered });
	});

	afterEach(async () => {
		await controls.close();
		await session.dispose();
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		auth.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("lists accounts by label without credentials and removes exactly one", async () => {
		const key = "sk-ant-private-key-0001-tail";
		await auth.set("anthropic", [oauth("person@example.com", "secret-anthropic-access"), { type: "api_key", key }]);
		const listed = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(listed.map(({ kind, label, active }) => ({ kind, label, active }))).toEqual([
			{ kind: "oauth", label: "person@example.com", active: false },
			{ kind: "api_key", label: "API key …tail", active: true },
		]);
		expect(JSON.stringify(listed)).not.toContain("secret-");
		expect(JSON.stringify(listed)).not.toContain(key);

		const keyAccount = listed.find(account => account.kind === "api_key");
		if (!keyAccount) throw new Error("Expected the key account");
		expect(
			await controls.execute("auth.accounts.remove", { provider: "anthropic", accountId: keyAccount.id }),
		).toEqual({
			provider: "anthropic",
			accountId: keyAccount.id,
			removed: true,
			catalogRefreshed: true,
		});
		expect(auth.get("anthropic")).toMatchObject({ type: "oauth", email: "person@example.com" });
		expect(accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }))).toHaveLength(1);

		for (const accountId of [keyAccount.id, "not-a-number", "99999"])
			await expect(controls.execute("auth.accounts.remove", { provider: "anthropic", accountId })).rejects.toThrow(
				"Authorization operation failed",
			);
	});

	it("marks a key bound to another address inactive while auth.status reports stored but not configured", async () => {
		await auth.set("anthropic", {
			type: "api_key",
			key: "sk-ant-origin-key-1234",
			origin: "https://saved.example",
		});
		const baseUrl = spyOn(session.modelRegistry, "getCredentialBaseUrl").mockReturnValue("https://other.example/v1");
		restore.push(() => baseUrl.mockRestore());
		const listed = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ kind: "api_key", active: false });
		expect(await controls.execute("auth.status", { provider: "anthropic" })).toMatchObject({
			stored: true,
			configured: false,
		});

		baseUrl.mockReturnValue("https://saved.example/v2");
		const matching = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(matching).toHaveLength(1);
		expect(matching[0]).toMatchObject({ id: listed[0]!.id, active: true });
		expect(await controls.execute("auth.status", { provider: "anthropic" })).toMatchObject({
			stored: true,
			configured: true,
		});
	});

	it("marks only the selected one of several stored credentials active and honors session pins", async () => {
		await auth.set("anthropic", [
			{ type: "api_key", key: "sk-ant-first-key-1234" },
			{ type: "api_key", key: "sk-ant-second-key-5678" },
		]);
		const listed = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(listed).toHaveLength(2);
		expect(listed.map(account => account.active).sort()).toEqual([false, true]);
		const other = listed.find(account => !account.active)!;
		auth.setSessionCredentialSelector(session.credentialSessionId, "anthropic", {
			kind: "id",
			value: other.id,
		});
		const pinned = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(pinned.map(({ id, active }) => ({ id, active }))).toEqual(
			listed.map(({ id }) => ({ id, active: id === other.id })),
		);
	});

	it("marks no stored account active beneath a runtime API-key override", async () => {
		await auth.set("anthropic", [
			oauth("person@example.com", "secret-override-access"),
			{ type: "api_key", key: "sk-ant-stored-key-1234" },
		]);
		auth.setRuntimeApiKey("anthropic", "sk-ant-runtime-key-5678");
		const listed = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		expect(listed.map(({ kind, active }) => ({ kind, active }))).toEqual([
			{ kind: "oauth", active: false },
			{ kind: "api_key", active: false },
		]);
	});

	it("follows apiKeyEnv appearance and removal when marking stored accounts active", async () => {
		const provider = "sdk-env-account-provider";
		const keyEnv = `GJC_TEST_SDK_ACCOUNT_KEY_${Snowflake.next()}`;
		delete process.env[keyEnv];
		restore.push(() => {
			delete process.env[keyEnv];
		});
		await fs.writeFile(
			path.join(dir, "models.json"),
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: "https://sdk-env-account.example/v1",
						api: "openai-responses",
						apiKeyEnv: keyEnv,
						models: [{ id: "sdk-env-account-model" }],
					},
				},
			}),
		);
		await session.modelRegistry.refresh("offline");
		await auth.set(provider, oauth("env-person@example.com", "secret-env-access"));

		const initial = accounts(await controls.execute("auth.accounts.list", { provider }));
		expect(initial).toHaveLength(1);
		expect(initial[0]).toMatchObject({ kind: "oauth", active: true });

		process.env[keyEnv] = "env-override-key";
		const withEnv = accounts(await controls.execute("auth.accounts.list", { provider }));
		expect(withEnv).toHaveLength(1);
		expect(withEnv[0]).toMatchObject({ kind: "oauth", active: false });

		delete process.env[keyEnv];
		const afterRemoval = accounts(await controls.execute("auth.accounts.list", { provider }));
		expect(afterRemoval).toHaveLength(1);
		expect(afterRemoval[0]).toMatchObject({ kind: "oauth", active: true });
	});

	async function setPins(settings: Settings, pins: Record<string, string>, storeIdentity?: string): Promise<void> {
		await settings.commitAtomicBatchWithCurrent(() => [
			{ path: "auth.credentialPins", op: "set", value: pins },
			storeIdentity
				? { path: "auth.credentialPinStoreIdentity", op: "set", value: storeIdentity }
				: { path: "auth.credentialPinStoreIdentity", op: "unset" },
		]);
	}

	it("refuses to remove a broker-managed account and leaves its row and pin untouched", async () => {
		await auth.set("anthropic", oauth("remote@example.com", "secret-remote-access"));
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		if (!account) throw new Error("Expected an account");
		await setPins(session.settings, { anthropic: `id:${account.id}` }, "broker:https://broker.example");
		// Listed but not locally removable is how a broker-backed store presents its rows.
		const targets = spyOn(auth, "listCredentialRemovalTargets").mockReturnValue([]);
		const remove = spyOn(auth, "removeAuthCredentialsHard");
		const commit = spyOn(session.settings, "commitAtomicBatchWithCurrent");
		restore.push(
			() => targets.mockRestore(),
			() => remove.mockRestore(),
			() => commit.mockRestore(),
		);
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		const response = await dispatchControl(surface, findOperation("control", "auth.accounts.remove"), {
			id: "broker-remove",
			operation: "auth.accounts.remove",
			input: { provider: "anthropic", accountId: account.id },
		});
		expect(response.error).toEqual({
			code: "broker_managed",
			message: "This account is managed by the credential broker; remove it on the broker host.",
		});
		expect(remove).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(session.settings.get("auth.credentialPins")).toEqual({ anthropic: `id:${account.id}` });
		expect(auth.get("anthropic")).toMatchObject({ access: "secret-remote-access" });
	});

	it("reports whether logout cleared a pin for the supplied store", async () => {
		await auth.set("anthropic", oauth("pinned@example.com", "test-access"));
		const inventory = auth.listCredentialInventory("anthropic");
		const ids = inventory.map(row => row.id);
		const pins = { anthropic: `id:${ids[0]}` };
		await setPins(session.settings, pins, "local:active");
		expect(await clearPersistentPinForRemovedRows(session.settings, "anthropic", inventory, ids)).toBe(false);
		expect(session.settings.get("auth.credentialPins")).toEqual(pins);
		expect(
			await clearPersistentPinForRemovedRows(session.settings, "anthropic", inventory, ids, {
				activeStoreIdentity: "local:active",
			}),
		).toBe(true);
		expect(session.settings.get("auth.credentialPins")).toEqual({});
	});

	it("clears a numeric pin only when it was persisted for the active credential store", async () => {
		const settings = Settings.isolated();
		const pinned = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: session.modelRegistry,
			credentialStoreIdentity: "local:active-store",
		});
		const pinnedControls = new AuthorizationControls(pinned);
		try {
			for (const [storeIdentity, cleared] of [
				["local:other-store", false],
				["local:active-store", true],
			] as const) {
				await auth.set("anthropic", { type: "api_key", key: `sk-ant-${storeIdentity}-0001` });
				const [account] = accounts(await pinnedControls.execute("auth.accounts.list", { provider: "anthropic" }));
				if (!account) throw new Error("Expected an account");
				await setPins(settings, { anthropic: `id:${account.id}`, xai: "id:9999" }, storeIdentity);
				await pinnedControls.execute("auth.accounts.remove", { provider: "anthropic", accountId: account.id });
				expect(auth.get("anthropic")).toBeUndefined();
				expect(settings.get("auth.credentialPins")).toEqual(
					cleared ? { xai: "id:9999" } : { anthropic: `id:${account.id}`, xai: "id:9999" },
				);
			}
		} finally {
			await pinnedControls.close();
			await pinned.dispose();
			await settings.close();
		}
	});

	it("keeps an org-ID pin when a removed row only matches its display name", async () => {
		const settings = Settings.isolated();
		try {
			await settings.commitAtomicBatchWithCurrent(() => [
				{ path: "auth.credentialPins", op: "set", value: { anthropic: "org:acme" } },
			]);
			const inventory = [
				{
					id: 1,
					provider: "anthropic",
					credentialKind: "oauth" as const,
					identityLabel: "alpha@example.com",
					organizationId: "acme",
					organizationName: "Alpha Workspace",
					disabled: false,
					disabledCause: null,
				},
				{
					id: 2,
					provider: "anthropic",
					credentialKind: "oauth" as const,
					identityLabel: "other@example.com",
					organizationId: "other",
					organizationName: "acme",
					disabled: false,
					disabledCause: null,
				},
			];
			expect(await clearPersistentPinForRemovedRows(settings, "anthropic", inventory, [2])).toBe(false);
			expect(settings.get("auth.credentialPins")).toEqual({ anthropic: "org:acme" });
			expect(await clearPersistentPinForRemovedRows(settings, "anthropic", inventory, [1])).toBe(true);
			expect(settings.get("auth.credentialPins")).toEqual({});
		} finally {
			await settings.close();
		}
	});

	it("clears the pin before removing, so a failed settings write leaves the account intact", async () => {
		const key = "sk-ant-pinned-key-0001-tail";
		await auth.set("anthropic", { type: "api_key", key });
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		if (!account) throw new Error("Expected an account");
		const order: string[] = [];
		const commit = spyOn(session.settings, "commitAtomicBatchWithCurrent").mockImplementation(async () => {
			order.push("pin");
			throw new Error("settings write failed");
		});
		const remove = spyOn(auth, "removeAuthCredentialsHard");
		restore.push(
			() => commit.mockRestore(),
			() => remove.mockRestore(),
		);
		await expect(
			controls.execute("auth.accounts.remove", { provider: "anthropic", accountId: account.id }),
		).rejects.toThrow("Authorization operation failed");
		expect(order).toEqual(["pin"]);
		expect(remove).not.toHaveBeenCalled();
		expect(auth.get("anthropic")).toEqual({ type: "api_key", key });

		// Once the settings write succeeds the same request removes the account.
		commit.mockRestore();
		expect(
			await controls.execute("auth.accounts.remove", { provider: "anthropic", accountId: account.id }),
		).toMatchObject({ removed: true });
		expect(auth.get("anthropic")).toBeUndefined();
	});

	it("reports a committed removal and warns if settings cleanup then fails", async () => {
		await auth.set("anthropic", oauth("removed@example.com", "test-access"));
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		const commit = session.settings.commitAtomicBatchWithCurrent.bind(session.settings);
		using _release = spyOn(session.settings, "commitAtomicBatchWithCurrent").mockImplementationOnce(async build => {
			await commit(build);
			throw new Error("Failed to release file lock: missing.");
		});
		using warning = spyOn(logger, "warn").mockImplementation(() => {});

		expect(
			await controls.execute("auth.accounts.remove", { provider: "anthropic", accountId: account.id }),
		).toMatchObject({
			removed: true,
			catalogRefreshed: true,
		});
		expect(auth.listCredentialInventory("anthropic")).toEqual([]);
		expect(warning).toHaveBeenCalledWith("SDK account removed but settings cleanup failed");
	});

	it("reports a deletion conflict, preserves the pin, and allows a fresh attempt", async () => {
		const email = "concurrent@example.com";
		await auth.set("anthropic", oauth(email, "initial-access"));
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		const input = { provider: "anthropic", accountId: account.id };
		await setPins(session.settings, { anthropic: `email:${email}` });

		const other = await SqliteAuthCredentialStore.open(path.join(dir, "auth.db"));
		try {
			const remove = auth.removeAuthCredentialsHard.bind(auth);
			using _change = spyOn(auth, "removeAuthCredentialsHard").mockImplementationOnce((provider, targets) => {
				other.upsertAuthCredentialForProvider(provider, oauth(email, "updated-access"));
				return remove(provider, targets);
			});
			await expect(controls.execute("auth.accounts.remove", input)).rejects.toThrow(
				"Authorization operation failed",
			);
			expect(session.settings.get("auth.credentialPins")).toEqual({ anthropic: `email:${email}` });
			expect(other.listAuthCredentials("anthropic")).toMatchObject([
				{ id: Number(account.id), credential: { access: "updated-access" } },
			]);

			expect(await controls.execute("auth.accounts.remove", input)).toMatchObject({ removed: true });
			expect(other.listCredentialInventory("anthropic")).toEqual([]);
		} finally {
			other.close();
		}
	});

	it("reports import as unsupported where the store cannot refuse an update atomically", async () => {
		discovered = {
			importable: [
				{
					provider: "kiro",
					origin: "kiro-cli-social",
					source: "Kiro CLI",
					kind: "oauth",
					identity: { email: "kiro@example.com" },
					expiresAt: FUTURE,
					redactedToken: "aoa…kiro",
					credential: oauth("kiro@example.com", "secret-kiro-access"),
				},
			],
			skipped: [],
			environment: [],
		};
		const importer = spyOn(auth, "importCredentialIfProviderEmpty").mockRejectedValue(
			new CredentialImportUnsupportedError(),
		);
		restore.push(() => importer.mockRestore());
		const [candidate] = (await controls.execute("auth.import.discover", {})) as AuthorizationImportCandidate[];
		expect(await controls.execute("auth.import.apply", { ids: [candidate?.id] })).toEqual({
			results: [{ id: candidate?.id, provider: "kiro", outcome: "unsupported" }],
			catalogRefreshed: false,
		});
		expect(auth.get("kiro")).toBeUndefined();
	});

	/**
	 * A keychain reader standing in for `security`: the first read waits (a pending access
	 * dialog) until aborted, then takes a moment to exit; later reads find nothing.
	 */
	function slowKeychain() {
		const state = { reads: 0, aborted: false, exited: false };
		const reader = (signal?: AbortSignal): Promise<string | null> => {
			state.reads += 1;
			if (state.reads > 1) return Promise.resolve(null);
			const { promise, reject } = Promise.withResolvers<string | null>();
			signal?.addEventListener(
				"abort",
				() => {
					state.aborted = true;
					setTimeout(() => {
						state.exited = true;
						reject(signal.reason);
					}, 30);
				},
				{ once: true },
			);
			return promise;
		};
		return { state, reader };
	}

	async function realDiscovery(reader: (signal?: AbortSignal) => Promise<string | null>, discoverMs?: number) {
		const homeDir = await fs.mkdtemp(path.join(dir, "home-"));
		await controls.close();
		controls = new AuthorizationControls(session, {
			...(discoverMs ? { discoverMs } : {}),
			discoverCredentials: signal =>
				discoverExternalCredentials({
					homeDir,
					env: {},
					platform: "darwin",
					readClaudeKeychain: reader,
					kiroCliDatabasePath: path.join(homeDir, "absent.sqlite3"),
					signal,
				}),
		});
	}

	it("aborts a timed-out keychain read and holds discovery until the reader has exited", async () => {
		const { state, reader } = slowKeychain();
		await realDiscovery(reader, 50);
		const first = controls.execute("auth.import.discover", {});
		// A keychain dialog holding discovery does not hold key storage busy.
		expect(
			await controls.execute("auth.apiKey.store", { provider: "anthropic", key: "sk-ant-during-discovery" }),
		).toMatchObject({ saved: true });
		await expect(controls.execute("auth.import.discover", {})).rejects.toThrow("Authorization is busy");
		await expect(first).rejects.toThrow("Authorization operation failed");
		// The timed-out call returned only after the aborted reader exited, and then released the slot.
		expect(state).toEqual({ reads: 1, aborted: true, exited: true });
		expect(await controls.execute("auth.import.discover", {})).toEqual([]);
		expect(state.reads).toBe(2);
	});

	it("aborts and joins a pending discovery on close", async () => {
		const { state, reader } = slowKeychain();
		await realDiscovery(reader);
		const pending = controls.execute("auth.import.discover", {});
		void pending.catch(() => {});
		await Bun.sleep(5);
		expect(state.reads).toBe(1);
		await controls.close();
		expect(state).toMatchObject({ aborted: true, exited: true });
		await expect(pending).rejects.toThrow();
	});

	it("discovers import candidates without payloads and never replaces an existing credential", async () => {
		await auth.set("anthropic", { type: "api_key", key: "sk-ant-existing-key-1234" });
		discovered = {
			importable: [
				{
					provider: "anthropic",
					origin: "claude-code-file",
					source: "~/.claude/.credentials.json",
					kind: "oauth",
					identity: { email: "claude@example.com" },
					expiresAt: FUTURE,
					redactedToken: "sk-a…wxyz",
					credential: oauth("claude@example.com", "secret-claude-access"),
				},
				{
					provider: "openai-codex",
					origin: "codex-file",
					source: "~/.codex/auth.json",
					kind: "oauth",
					identity: { accountId: "acct-123" },
					expiresAt: Date.now() - 1000,
					redactedToken: "eyJh…abcd",
					credential: oauth("codex@example.com", "secret-codex-access"),
				},
				{
					// openai-codex never reads a stored key: importing this would replace its sign-ins.
					provider: "openai-codex",
					origin: "codex-file",
					source: "~/.codex/auth.json",
					kind: "api_key",
					redactedToken: "sk-p…wxyz",
					credential: { type: "api_key", key: "secret-codex-openai-api-key" },
				},
			],
			skipped: [],
			environment: [],
		};
		const candidates = (await controls.execute("auth.import.discover", {})) as AuthorizationImportCandidate[];
		expect(
			candidates.map(({ provider, origin, label, kind, expired }) => ({ provider, origin, label, kind, expired })),
		).toEqual([
			{
				provider: "anthropic",
				origin: "claude-code-file",
				label: "Claude (Anthropic) · claude@example.com",
				kind: "oauth",
				expired: undefined,
			},
			{
				provider: "openai-codex",
				origin: "codex-file",
				label: "Codex (ChatGPT) · acct-123",
				kind: "oauth",
				expired: true,
			},
		]);
		expect(JSON.stringify(candidates)).not.toContain("secret-");

		const applied = await controls.execute("auth.import.apply", { ids: candidates.map(candidate => candidate.id) });
		expect(applied).toEqual({
			results: [
				{ id: candidates[0]?.id, provider: "anthropic", outcome: "skipped-existing" },
				{ id: candidates[1]?.id, provider: "openai-codex", outcome: "imported" },
			],
			catalogRefreshed: true,
		});
		expect(auth.get("anthropic")).toEqual({ type: "api_key", key: "sk-ant-existing-key-1234" });
		expect(auth.get("openai-codex")).toMatchObject({ type: "oauth", access: "secret-codex-access" });
		// Applied and unknown ids are spent; a new discovery issues new ids.
		for (const ids of [[candidates[1]?.id], ["unknown"], [], "not-a-list"])
			await expect(controls.execute("auth.import.apply", { ids })).rejects.toThrow("Authorization operation failed");
	});

	it("never updates an existing sign-in, even for the same account with later tokens", async () => {
		await auth.set("openai-codex", { ...oauth("same@example.com", "secret-current-access"), accountId: "acct-same" });
		const candidate = (access: string, expires: number) => ({
			provider: "openai-codex" as const,
			origin: "codex-file" as const,
			source: "~/.codex/auth.json",
			kind: "oauth" as const,
			identity: { email: "same@example.com", accountId: "acct-same" },
			expiresAt: expires,
			redactedToken: "eyJh…same",
			credential: { ...oauth("same@example.com", access), accountId: "acct-same", expires },
		});
		const importOne = async (access: string, expires: number) => {
			discovered = { importable: [candidate(access, expires)], skipped: [], environment: [] };
			const [found] = (await controls.execute("auth.import.discover", {})) as AuthorizationImportCandidate[];
			return controls.execute("auth.import.apply", { ids: [found?.id] });
		};
		for (const [access, expires] of [
			["secret-stale-access", FUTURE - 60_000],
			["secret-newer-access", FUTURE + 60_000],
		] as const) {
			expect(await importOne(access, expires)).toEqual({
				results: [expect.objectContaining({ outcome: "skipped-existing" })],
				catalogRefreshed: false,
			});
			expect(auth.get("openai-codex")).toMatchObject({ access: "secret-current-access" });
		}
	});

	it("labels a sign-in without an email or organization generically, not by an internal id", async () => {
		await auth.set("google", {
			type: "oauth",
			access: "secret-gemini-access",
			refresh: "secret-gemini-refresh",
			expires: FUTURE,
			projectId: "internal-project-1234",
		});
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "google" }));
		expect(account?.label).toBe("Signed-in account");
	});

	it("never labels an account or import candidate with that credential's own token", async () => {
		// Access tokens are upper case and refresh tokens lower case, so no 8-character run is shared and
		// each row's label is caught by the token it actually carries.
		const access = "ACCESS.JWT.CODEX.0123456789";
		const refresh = "rt_refresh_codex_9876543210";
		// Identity metadata is copied from another tool's file, so it can hold the token itself.
		await auth.set("openai-codex", [
			{ type: "oauth", access, refresh, expires: FUTURE, email: access },
			// The refresh token alone: the account snapshot redacts it, so this needs the stored row.
			{
				type: "oauth",
				access: `${access}.TWO`,
				refresh: `${refresh}_two`,
				expires: FUTURE,
				email: `id-${refresh}_two`,
			},
			{
				type: "oauth",
				access: `${access}.THREE`,
				refresh: `${refresh}_three`,
				expires: FUTURE,
				email: "person@example.com",
			},
			// No email, and an organization carrying part of the row's refresh token.
			{
				type: "oauth",
				access: `${access}.FOUR`,
				refresh: `${refresh}_four`,
				expires: FUTURE,
				organizationName: `org ${refresh.slice(3, 15)}`,
			},
		]);
		const listed = accounts(await controls.execute("auth.accounts.list", { provider: "openai-codex" }));
		expect(listed.map(account => account.label)).toEqual([
			"Signed-in account",
			"Signed-in account",
			"person@example.com",
			"Signed-in account",
		]);

		const codexHome = path.join(dir, "codex-home");
		await fs.mkdir(codexHome);
		await Bun.write(
			path.join(codexHome, "auth.json"),
			JSON.stringify({ tokens: { access_token: access, refresh_token: refresh, account_id: access } }),
		);
		await controls.close();
		controls = new AuthorizationControls(session, {
			discoverCredentials: signal =>
				discoverExternalCredentials({ homeDir: dir, codexHome, env: {}, platform: "linux", signal }),
		});
		const [candidate] = (await controls.execute("auth.import.discover", {})) as AuthorizationImportCandidate[];
		expect(candidate?.provider).toBe("openai-codex");
		expect(candidate?.label).not.toContain(access.slice(0, 12));
		expect(JSON.stringify(candidate)).not.toContain("JWT.CODEX");
	});

	it.skipIf(process.platform === "win32")(
		"skips a FIFO credential source without holding discovery busy",
		async () => {
			const codexHome = path.join(dir, "codex-fifo");
			await fs.mkdir(codexHome);
			expect(Bun.spawnSync(["mkfifo", path.join(codexHome, "auth.json")]).exitCode).toBe(0);
			await controls.close();
			controls = new AuthorizationControls(session, {
				discoverMs: 2_000,
				discoverCredentials: signal =>
					discoverExternalCredentials({
						homeDir: dir,
						codexHome,
						env: {},
						platform: "linux",
						kiroCliDatabasePath: path.join(dir, "absent.sqlite3"),
						signal,
					}),
			});
			// Opening a FIFO for reading waits for a writer; discovery must not.
			expect(await controls.execute("auth.import.discover", {})).toEqual([]);
			expect(await controls.execute("auth.import.discover", {})).toEqual([]);
			const result = await discoverExternalCredentials({
				homeDir: dir,
				codexHome,
				env: {},
				platform: "linux",
				kiroCliDatabasePath: path.join(dir, "absent.sqlite3"),
			});
			expect(result.skipped).toContainEqual({
				origin: "codex-file",
				source: "Codex CLI ($CODEX_HOME/auth.json)",
				reason: "credential file is not a regular file",
			});
		},
		10_000,
	);

	it("refuses account and import mutations beside an active flow", async () => {
		await auth.set("anthropic", { type: "api_key", key: "sk-ant-busy-key-123456" });
		const [account] = accounts(await controls.execute("auth.accounts.list", { provider: "anthropic" }));
		const release = Promise.withResolvers<void>();
		const login = spyOn(auth, "login").mockImplementation(async () => {
			await release.promise;
		});
		restore.push(() => login.mockRestore());
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		try {
			await controls.execute("auth.start", { provider: "anthropic" });
			for (const [operation, input] of [
				["auth.accounts.remove", { provider: "anthropic", accountId: account?.id }],
			] as const) {
				const response = await dispatchControl(surface, findOperation("control", operation), {
					id: operation,
					operation,
					input,
				});
				expect(response.error).toEqual({ code: "busy", message: "Authorization is busy" });
			}
			expect(auth.get("anthropic")).toEqual({ type: "api_key", key: "sk-ant-busy-key-123456" });
		} finally {
			release.resolve();
		}
	});

	it("registers the operations as secure-local, advertised, and prohibited for remote adapters", () => {
		const advertised = getSdkClientControlOperations(session);
		for (const [kind, sdkId] of [
			["query", "auth.accounts.list"],
			["control", "auth.accounts.remove"],
			["control", "auth.import.discover"],
			["control", "auth.import.apply"],
		] as const) {
			expect(Object.values(findOperation(kind, sdkId)?.adapterDispositions ?? {})).toEqual(
				Array(6).fill("prohibited"),
			);
			expect(SECURE_LOCAL_OPERATIONS).toContain(sdkId);
			expect(advertised).toContain(sdkId);
		}
	});
});
