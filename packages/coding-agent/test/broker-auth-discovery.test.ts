import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthBrokerServerHandle,
	AuthStorage,
	getBundledModel,
	SqliteAuthCredentialStore,
	startAuthBroker,
} from "@gajae-code/ai";
import { getAgentDbPath, resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { credentialStoreFingerprint, InheritedContextGate, inheritedContextFrame } from "../src/sdk/inherited-context";
import { createLifecycleAgentSession } from "../src/sdk/lifecycle-session";
import { discoverAuthStorage } from "../src/sdk/session";
import { SessionManager } from "../src/session/session-manager";
import { brokerCredentialStoreIdentity } from "../src/session/startup-auth-config";

describe("Broker-mode discovery local state safety", () => {
	let dir: string;
	let server: AuthBrokerServerHandle | undefined;
	let brokerStorage: AuthStorage | undefined;
	let saved: Record<string, string | undefined>;

	beforeEach(async () => {
		saved = Object.fromEntries(
			["GJC_CODING_AGENT_DIR", "GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN"].map(key => [key, process.env[key]]),
		);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-discovery-"));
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
	});

	afterEach(async () => {
		server?.close();
		brokerStorage?.close();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetAgentDirFromEnvironment();
		resetSettingsForTest();
		await fs.chmod(dir, 0o700).catch(() => {});
		await fs.rm(dir, { recursive: true, force: true });
	});

	function authorityForCurrentBroker(): string {
		return createHash("sha256").update(server!.url).digest("hex");
	}

	async function fileExists(filePath: string): Promise<boolean> {
		return fs.stat(filePath).then(
			() => true,
			() => false,
		);
	}

	test("broker-only discovery leaves no local SQLite state and works with a read-only agent dir", async () => {
		const dbPath = getAgentDbPath(dir);
		await fs.chmod(dir, 0o500);
		try {
			const auth = await discoverAuthStorage(dir);
			try {
				expect(auth.listCredentialInventory()).toEqual([]);
			} finally {
				auth.close();
			}
		} finally {
			await fs.chmod(dir, 0o700);
		}
		expect(await fileExists(dbPath)).toBe(false);
	});

	test("broker-only discovery inspects an existing read-only database without mutating it", async () => {
		const dbPath = getAgentDbPath(dir);
		const dataDir = path.dirname(dbPath);
		const local = await SqliteAuthCredentialStore.open(dbPath);
		local.upsertAuthCredentialForProvider("anthropic", { type: "api_key", key: "local-only" });
		local.close();
		const before = await fs.readFile(dbPath);
		await fs.chmod(dataDir, 0o500);
		await fs.chmod(dbPath, 0o400);
		try {
			const auth = await discoverAuthStorage(dir);
			try {
				expect(auth.listCredentialInventory()).toEqual([]);
			} finally {
				auth.close();
			}
		} finally {
			await fs.chmod(dataDir, 0o700);
			await fs.chmod(dbPath, 0o600);
		}
		expect(await fs.readFile(dbPath)).toEqual(before);
		expect(await fs.readdir(dataDir)).not.toContain("agent.db-wal");
		expect(await fs.readdir(dataDir)).not.toContain("agent.db-shm");
	});

	test("existing local recovery state still requires a writable store and fails closed when read-only", async () => {
		const authority = authorityForCurrentBroker();
		const dbPath = getAgentDbPath(dir);
		const dataDir = path.dirname(dbPath);
		const local = await SqliteAuthCredentialStore.open(dbPath);
		local.markBrokerLocalProvider(authority, "anthropic");
		local.upsertAuthCredentialForProvider(`${authority}:anthropic`, { type: "api_key", key: "local-fallback" });
		local.close();
		await fs.chmod(dataDir, 0o500);
		await fs.chmod(dbPath, 0o400);
		try {
			await expect(discoverAuthStorage(dir)).rejects.toThrow();
		} finally {
			await fs.chmod(dataDir, 0o700);
			await fs.chmod(dbPath, 0o600);
		}
	});

	test("unreadable local state fails closed instead of being treated as absent", async () => {
		const dbPath = getAgentDbPath(dir);
		await fs.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o700 });
		await fs.writeFile(dbPath, Buffer.from("not a sqlite database"));
		await expect(discoverAuthStorage(dir)).rejects.toThrow("not a valid SQLite database");
	});

	test("offline restart loads persisted local fallback credentials while broker operations fail closed", async () => {
		const authority = authorityForCurrentBroker();
		const dbPath = getAgentDbPath(dir);
		const local = await SqliteAuthCredentialStore.open(dbPath);
		local.markBrokerLocalProvider(authority, "anthropic");
		local.upsertAuthCredentialForProvider(`${authority}:anthropic`, { type: "api_key", key: "local-fallback" });
		local.close();
		await server!.close();
		server = undefined;
		brokerStorage!.close();
		brokerStorage = undefined;

		const auth = await discoverAuthStorage(dir);
		try {
			const inventory = auth.listCredentialInventory("anthropic");
			expect(inventory).toHaveLength(1);
			expect(inventory[0]!.id).toBeLessThan(0);
			await expect(
				auth.set("openai", {
					type: "api_key",
					key: "must-not-fallback",
				}),
			).rejects.toThrow();
			const localCheck = await SqliteAuthCredentialStore.open(dbPath);
			try {
				expect(localCheck.listBrokerLocalProviders(authority)).toEqual(["anthropic"]);
				expect(localCheck.listAuthCredentials(`${authority}:openai`)).toEqual([]);
			} finally {
				localCheck.close();
			}
		} finally {
			auth.close();
		}
	});

	test("hosted child gate binds the incarnation-aware broker credential-store identity", async () => {
		await brokerStorage!.set("anthropic", { type: "api_key", key: "fixture-key" });
		const rowId = brokerStorage!.listCredentialInventory("anthropic")[0]?.id;
		if (rowId === undefined) throw new Error("Expected broker credential row");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model");
		const modelId = `${model.provider}/${model.id}`;
		const key = "11".repeat(32);
		const binding = {
			childId: "child-broker-identity",
			leaseId: "lease-broker-identity",
			grantEpoch: "epoch-broker-identity",
		};
		const gate = new InheritedContextGate(
			key,
			{ ...binding, credentialRowId: rowId, enableMcpAutoload: false },
			dir,
			modelId,
		);
		const sessionManager = SessionManager.inMemory(dir);
		const originalRegister = ModelRegistry.prototype.registerProvider;
		const registerProvider = spyOn(ModelRegistry.prototype, "registerProvider").mockImplementation(function (
			this: ModelRegistry,
			name: string,
			...args: Parameters<ModelRegistry["registerProvider"]> extends [string, ...infer Rest] ? Rest : never
		) {
			if (name === "grok-build") return;
			return originalRegister.call(this, name, ...args);
		});
		let created: Awaited<ReturnType<typeof createLifecycleAgentSession>> | undefined;
		try {
			created = await createLifecycleAgentSession({
				cwd: dir,
				agentDir: dir,
				sessionManager,
				settings: Settings.isolated({}),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				enableMcpAutoload: false,
				toolNames: ["read"],
				modelId,
				inheritedContext: gate,
			});
			if (!("session" in created))
				throw new Error(`Session construction failed: ${JSON.stringify(created.failure)}`);
			const incarnation = brokerStorage!.getOrCreateBrokerIncarnation();
			const activeIdentity = brokerCredentialStoreIdentity(server!.url, incarnation);
			expect(activeIdentity).toBe(`broker:${server!.url}#${incarnation}`);
			expect(
				gate.install(
					inheritedContextFrame(key, binding, {
						version: 2,
						agentDir: dir,
						auth: "persisted",
						authStore: credentialStoreFingerprint(activeIdentity),
						credentialRowId: rowId,
						enableMcpAutoload: false,
						modelId,
						tools: ["read"],
						mcpTools: {},
						readOnly: false,
						plan: false,
						processExecution: true,
					}),
				),
			).toBe(true);
		} finally {
			if (created && "session" in created) await created.session.dispose();
			await sessionManager.close();
			registerProvider.mockRestore();
		}
	});

	test("fallback and recovery writes require opening a writable local store before broker mutation", async () => {
		const auth = await discoverAuthStorage(dir);
		const dbPath = getAgentDbPath(dir);
		const dataDir = path.dirname(dbPath);
		try {
			await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
			await fs.chmod(dataDir, 0o500);
			try {
				await expect(
					auth.set("openai", {
						type: "api_key",
						key: "blocked-by-readonly",
					}),
				).rejects.toThrow();
			} finally {
				await fs.chmod(dataDir, 0o700);
			}
			expect(brokerStorage!.listCredentialInventory("openai")).toEqual([]);
			expect(await fileExists(dbPath)).toBe(false);
		} finally {
			auth.close();
		}
	});
});
