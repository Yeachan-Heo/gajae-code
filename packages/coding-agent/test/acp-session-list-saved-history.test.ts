/**
 * Issue #7565: ACP `session/list` is the saved-conversation-history surface. Saved
 * transcripts older than the broker index retention window must be listed, every
 * listed row must open through the real ACP `session/load` / `session/resume` path,
 * and pagination must stay consistent across index and transcript rows.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import packageJson from "../package.json" with { type: "json" };
import { registerDirectSession } from "../src/main";
import { AcpAgent } from "../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../src/modes/acp/acp-connection";
import { listAcpSavedTranscripts } from "../src/modes/acp/session-history";
import { brokerDiscoveryPath, writeBrokerDiscovery } from "../src/sdk/broker/discovery";
import { brokerOwnerForTest, setBrokerLaunchEnvironment } from "../src/sdk/broker/ensure";
import {
	canonicalSessionCwd,
	DEFAULT_SESSION_RETENTION_MAX_AGE_MS,
	SessionIndex,
} from "../src/sdk/broker/session-index";
import { SESSION_INDEX_EVENT_VERSION } from "../src/sdk/broker/state-version";
import {
	ensureHostSessionStorageIdentity,
	HOST_SESSION_STORAGE_MODULE_ENV,
	loadHostSessionStorage,
	resetHostSessionStorageForTests,
} from "../src/session/host-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { createSessionStorage as createHostStorage } from "./fixtures/host-session-storage-module";
import { createSessionStorage } from "./fixtures/host-session-vault-module";

const DAY_MS = 24 * 60 * 60 * 1_000;
const directories: string[] = [];
const brokerDirs: string[] = [];
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const restoreEnv: Array<() => void> = [];

afterEach(async () => {
	for (const restore of restoreEnv.splice(0)) restore();
	for (const agentDir of brokerDirs.splice(0)) await brokerOwnerForTest(agentDir)?.stop();
	for (const server of servers.splice(0)) server.stop(true);
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

async function tempRoot(prefix: string): Promise<{ root: string; agentDir: string; cwd: string }> {
	const root = await fs.mkdtemp(path.join(tmpdir(), prefix));
	directories.push(root);
	const cwd = path.join(root, "repo");
	await fs.mkdir(cwd, { recursive: true });
	return { root, agentDir: path.join(root, "agent"), cwd };
}

/** Write a real managed transcript for `cwd` and backdate its last activity. */
async function saveTranscript(
	cwd: string,
	agentDir: string,
	options: { prompt: string; mtimeMs: number; title?: string; confined?: boolean },
): Promise<{ sessionId: string; file: string }> {
	const manager = options.confined
		? SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir), undefined, "exempt", true)
		: SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	manager.appendMessage({ role: "user", content: options.prompt, timestamp: options.mtimeMs });
	await manager.ensureOnDisk();
	if (options.title) await manager.setSessionName(options.title, "user");
	await manager.flush();
	await manager.close();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted transcript");
	const when = new Date(options.mtimeMs);
	await fs.utimes(file, when, when);
	return { sessionId: manager.getSessionId(), file };
}

function connection(updates: SessionNotification[]): AcpClientPeer {
	return {
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AcpClientPeer;
}

test("session/list lists a transcript older than index retention and session/load + session/resume open it", async () => {
	const { agentDir, cwd } = await tempRoot("gjc-acp-history-load-");
	brokerDirs.push(agentDir);
	// The real ACP path starts its own broker for this agent dir; an inherited
	// attach-only setting from an enclosing gjc session must not forbid that.
	const previousAutostart = process.env.GJC_SDK_BROKER_AUTOSTART;
	delete process.env.GJC_SDK_BROKER_AUTOSTART;
	restoreEnv.push(() => {
		if (previousAutostart === undefined) delete process.env.GJC_SDK_BROKER_AUTOSTART;
		else process.env.GJC_SDK_BROKER_AUTOSTART = previousAutostart;
	});
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const now = Date.now();
	const titled = await saveTranscript(cwd, agentDir, {
		prompt: "first saved prompt",
		title: "Old titled conversation",
		mtimeMs: now - DEFAULT_SESSION_RETENTION_MAX_AGE_MS - 5 * DAY_MS,
	});
	const untitled = await saveTranscript(cwd, agentDir, {
		prompt: "untitled   saved\nprompt",
		mtimeMs: now - DEFAULT_SESSION_RETENTION_MAX_AGE_MS - 40 * DAY_MS,
	});

	const updates: SessionNotification[] = [];
	const acp = new AcpAgent(connection(updates), { agentDir });
	const live = await acp.newSession({ cwd, mcpServers: [] });

	const listed = await acp.listSessions({ cwd });
	expect(listed.nextCursor).toBeUndefined();
	// Live index row first, then the saved transcripts by last activity (newest first).
	expect(listed.sessions.map(session => session.sessionId)).toEqual([
		live.sessionId,
		titled.sessionId,
		untitled.sessionId,
	]);
	expect(listed.sessions.slice(1)).toEqual([
		{
			sessionId: titled.sessionId,
			cwd: canonicalCwd,
			title: "Old titled conversation",
			updatedAt: new Date((await fs.stat(titled.file)).mtimeMs).toISOString(),
		},
		{
			sessionId: untitled.sessionId,
			cwd: canonicalCwd,
			title: "untitled saved prompt",
			updatedAt: new Date((await fs.stat(untitled.file)).mtimeMs).toISOString(),
		},
	]);
	// Without a cwd, every workspace's saved transcripts are part of the history.
	const global = await acp.listSessions({});
	expect(global.sessions.filter(session => session.sessionId !== live.sessionId)).toEqual(listed.sessions.slice(1));

	// The listed rows open through the real ACP load/resume path on the real broker.
	const row = listed.sessions[1]!;
	await acp.loadSession({ sessionId: row.sessionId, cwd: row.cwd, mcpServers: [] });
	const replayed = updates
		.filter(update => update.sessionId === titled.sessionId)
		.map(update => update.update as { sessionUpdate?: string; content?: { type?: string; text?: string } });
	expect(replayed).toContainEqual(
		expect.objectContaining({
			sessionUpdate: "user_message_chunk",
			content: expect.objectContaining({ type: "text", text: "first saved prompt" }),
		}),
	);
	const resumed = await acp.resumeSession({ sessionId: untitled.sessionId, cwd: canonicalCwd, mcpServers: [] });
	expect(resumed.modes?.currentModeId).toBeString();

	// Once opened, each session is indexed and still listed exactly once.
	const relisted = await acp.listSessions({ cwd });
	const ids = relisted.sessions.map(session => session.sessionId);
	expect(new Set(ids).size).toBe(ids.length);
	expect(ids).toEqual(expect.arrayContaining([live.sessionId, titled.sessionId, untitled.sessionId]));
	expect(ids).toHaveLength(3);

	for (const sessionId of [titled.sessionId, untitled.sessionId, live.sessionId])
		await acp.closeSession({ sessionId });
}, 90_000);

type FakeBroker = { agentDir: string; requests: Array<Record<string, unknown>>; sessions: unknown[] };

/** A broker that serves a fixed index; transcripts stay real files under `agentDir`. */
async function fakeIndexBroker(
	agentDir: string,
	sessions: unknown[],
	options: { hostSessionStorageModule?: string; hostSessionStorageIdentity?: string } = {},
): Promise<FakeBroker> {
	let hostSessionStorageIdentity = options.hostSessionStorageIdentity;
	if (options.hostSessionStorageModule !== undefined && hostSessionStorageIdentity === undefined) {
		const loading = loadHostSessionStorage(undefined, { brokerVerifiedModule: options.hostSessionStorageModule });
		if (loading) hostSessionStorageIdentity = ensureHostSessionStorageIdentity(await loading, agentDir);
	}
	const token = "acp-history-token";
	const fixture: FakeBroker = { agentDir, requests: [], sessions };
	let server!: { port: number | undefined; upgrade(request: Request): boolean; stop(closeActive?: boolean): void };
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (new URL(request.url).searchParams.get("token") !== token)
				return new Response("Unauthorized", { status: 401 });
			if (!server.upgrade(request)) return new Response("Upgrade failed", { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "broker_hello", protocolVersion: 3, connectionId: "history" }));
			},
			message(socket, raw) {
				const frame = JSON.parse(String(raw)) as Record<string, unknown>;
				fixture.requests.push(frame);
				socket.send(
					JSON.stringify({
						type: "broker_response",
						id: frame.id,
						ok: true,
						result: { sessions: [...fixture.sessions] },
					}),
				);
			},
		},
	});
	servers.push(server);
	await writeBrokerDiscovery(agentDir, {
		version: 1,
		protocolVersion: 3,
		packageGeneration: packageJson.version,
		sessionIndexVersion: SESSION_INDEX_EVENT_VERSION,
		filtersSessionEnv: 1,
		filtersEmbeddedLaunchEnv: 1,
		...(options.hostSessionStorageModule ? { hostSessionStorageModule: options.hostSessionStorageModule } : {}),
		...(hostSessionStorageIdentity ? { hostSessionStorageIdentity } : {}),
		exitReceipts: 1,
		acpParentEnrollment: 1,
		subsessions: 1,
		ownerId: "test-owner",
		pid: process.pid,
		host: "127.0.0.1",
		port: server.port!,
		url: `ws://127.0.0.1:${server.port!}`,
		token,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
	});
	return fixture;
}

test("session/list includes validated host-store transcripts for their workspace", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-host-store-");
	const other = path.join(root, "other");
	await fs.mkdir(other, { recursive: true });
	const vault = path.join(root, "vault");
	const logicalRoot = path.join(agentDir, "sessions");
	const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
	const envNames = [
		HOST_SESSION_STORAGE_MODULE_ENV,
		"GJC_TEST_VAULT_DIR",
		"GJC_TEST_VAULT_LOGICAL_ROOT",
		"GJC_TEST_VAULT_DENY_READ_SNAPSHOT",
	] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = logicalRoot;
	restoreEnv.push(() => {
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	const storage = createSessionStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
	manager.appendMessage({ role: "user", content: "vaulted saved history", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionId = manager.getSessionId();
	const sessionPath = manager.getSessionFile();
	await manager.close();
	if (!sessionPath) throw new Error("Expected a host-store transcript path");
	await expect(fs.stat(sessionPath)).rejects.toThrow();
	const managed = await saveTranscript(cwd, agentDir, { prompt: "managed plaintext", mtimeMs: Date.now() });
	const oversizedId = "oversized-host-header";
	await storage.writeTextSync(
		path.join(logicalRoot, `${oversizedId}.jsonl`),
		`${JSON.stringify({ type: "session", id: oversizedId, cwd, padding: "x".repeat(70 * 1024) })}\n`,
	);
	process.env.GJC_TEST_VAULT_DENY_READ_SNAPSHOT = "1";
	await fakeIndexBroker(agentDir, [], { hostSessionStorageModule: vaultModule });
	const acp = new AcpAgent(connection([]), { agentDir });
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const listed = await acp.listSessions({ cwd });
	expect(listed.sessions.map(session => session.sessionId)).toEqual([sessionId]);
	expect(listed.sessions.some(session => session.sessionId === managed.sessionId)).toBe(false);
	expect(listed.sessions[0]?.cwd).toBe(canonicalCwd);
	const foreign = await acp.listSessions({ cwd: other });
	expect(foreign.sessions.some(session => session.sessionId === sessionId)).toBe(false);
	const global = await acp.listSessions({});
	expect(global.sessions.some(session => session.sessionId === sessionId)).toBe(true);
	expect(global.sessions.some(session => session.sessionId === oversizedId)).toBe(false);
});

test("session/list refuses a broker-verified module that resolves to another effective store", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-host-identity-");
	const vaultA = path.join(root, "vault-a");
	const vaultB = path.join(root, "vault-b");
	await fs.mkdir(vaultA, { recursive: true });
	await fs.mkdir(vaultB, { recursive: true });
	const logicalRoot = path.join(agentDir, "sessions");
	const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
	const envNames = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
	process.env.GJC_TEST_VAULT_DIR = vaultA;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = logicalRoot;
	restoreEnv.push(() => {
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	const storage = createSessionStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
	manager.appendMessage({ role: "user", content: "other backend history", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	await manager.close();
	const loadingA = loadHostSessionStorage(undefined, { brokerVerifiedModule: vaultModule });
	if (!loadingA) throw new Error("Expected the vault module to load");
	const brokerIdentityA = ensureHostSessionStorageIdentity(await loadingA, agentDir);
	if (!brokerIdentityA) throw new Error("Expected the broker store identity marker");
	// This process now resolves the same verified module to backend B.
	process.env.GJC_TEST_VAULT_DIR = vaultB;
	resetHostSessionStorageForTests();
	await expect(
		listAcpSavedTranscripts({
			agentDir,
			cwd,
			brokerVerifiedModule: vaultModule,
			brokerVerifiedIdentity: brokerIdentityA,
		}),
	).rejects.toThrow("broker's effective host session store");
});

test("session/list loads a host store configured only in the broker launch environment", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-launch-env-");
	const vault = path.join(root, "vault");
	const logicalRoot = path.join(agentDir, "sessions");
	const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
	const envNames = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = logicalRoot;
	restoreEnv.push(() => {
		setBrokerLaunchEnvironment(undefined);
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	// The launch snapshot must be accounted for as an operator export. Keep the
	// module live while it is captured, then leave it only in the launch environment.
	const launchEnvironment = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule };
	delete launchEnvironment.NODE_ENV;
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
	setBrokerLaunchEnvironment(launchEnvironment);
	delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
	const storage = createSessionStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
	manager.appendMessage({ role: "user", content: "launch env saved history", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionId = manager.getSessionId();
	await manager.close();
	await fakeIndexBroker(agentDir, [], { hostSessionStorageModule: vaultModule });
	const acp = new AcpAgent(connection([]), { agentDir });
	const listed = await acp.listSessions({ cwd });
	expect(listed.sessions.map(session => session.sessionId)).toEqual([sessionId]);
});

test("session/list fails closed when local configuration is rejected and the broker is bound to another provider", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-broker-verified-");
	const vault = path.join(root, "vault");
	const logicalRoot = path.join(agentDir, "sessions");
	const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
	const envNames = [
		HOST_SESSION_STORAGE_MODULE_ENV,
		"GJC_SESSION_STORAGE_MODULE_REJECTED",
		"GJC_TEST_VAULT_DIR",
		"GJC_TEST_VAULT_LOGICAL_ROOT",
		"GJC_SDK_BROKER_AUTOSTART",
	] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
	process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = "1";
	process.env.GJC_SDK_BROKER_AUTOSTART = "0";
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = logicalRoot;
	restoreEnv.push(() => {
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	const storage = createSessionStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
	manager.appendMessage({ role: "user", content: "broker verified saved history", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	await manager.close();
	await fakeIndexBroker(agentDir, [], { hostSessionStorageModule: vaultModule });
	const acp = new AcpAgent(connection([]), { agentDir });
	await expect(acp.listSessions({ cwd })).rejects.toThrow("SDK broker is not running");
});

test("session/list omits terminal broker-index rows the configured host store cannot resolve", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-host-terminal-");
	const vault = path.join(root, "vault");
	const logicalRoot = path.join(agentDir, "sessions");
	const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
	const envNames = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = logicalRoot;
	restoreEnv.push(() => {
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	const storage = createSessionStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
	manager.appendMessage({ role: "user", content: "host stored terminal history", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionId = manager.getSessionId();
	await manager.close();
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const locator = (at: string) => ({ cwd: at, worktreeRoot: null, stateRoot: path.join(at, ".gjc", "state") });
	const now = Date.now();
	await fakeIndexBroker(
		agentDir,
		[
			{
				sessionId: "terminal-unresolved",
				locator: locator(canonicalCwd),
				live: false,
				terminal: true,
				endpointMtimeMs: now + 2_000,
			},
			{
				sessionId: "live-unresolved",
				locator: locator(canonicalCwd),
				live: true,
				terminal: false,
				endpointMtimeMs: now + 1_000,
			},
			{
				sessionId,
				locator: locator(canonicalCwd),
				live: false,
				terminal: true,
				endpointMtimeMs: now - 1_000,
			},
		],
		{ hostSessionStorageModule: vaultModule },
	);
	const acp = new AcpAgent(connection([]), { agentDir });
	const listed = await acp.listSessions({ cwd });
	expect(listed.sessions.map(session => session.sessionId)).toEqual(["live-unresolved", sessionId]);
	const global = await acp.listSessions({});
	expect(global.sessions.map(session => session.sessionId)).toEqual(["live-unresolved", sessionId]);
});

test("session/list cursor continuation survives broker loss and keeps the verified host store", async () => {
	const { agentDir, cwd } = await tempRoot("gjc-acp-history-cursor-offline-");
	const logicalRoot = path.join(agentDir, "sessions");
	const hostModule = path.join(import.meta.dir, "fixtures", "host-session-storage-module.ts");
	const envNames = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_SESSION_STORAGE_MODULE_REJECTED"] as const;
	const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
	const previousAutostart = process.env.GJC_SDK_BROKER_AUTOSTART;
	delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = hostModule;
	restoreEnv.push(() => {
		for (const name of envNames) {
			const value = previous[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		if (previousAutostart === undefined) delete process.env.GJC_SDK_BROKER_AUTOSTART;
		else process.env.GJC_SDK_BROKER_AUTOSTART = previousAutostart;
		resetHostSessionStorageForTests();
	});
	resetHostSessionStorageForTests();
	const storage = createHostStorage();
	const transcripts: Array<{ sessionId: string; title: string }> = [];
	for (let index = 0; index < 9; index++) {
		const manager = SessionManager.create(cwd, SessionManager.explicitDestination(logicalRoot), storage);
		const title = `host page title ${index}`;
		manager.appendMessage({ role: "user", content: title, timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const sessionId = manager.getSessionId();
		await manager.close();
		transcripts.push({ sessionId, title });
	}
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const locator = (at: string) => ({ cwd: at, worktreeRoot: null, stateRoot: path.join(at, ".gjc", "state") });
	const base = Date.now() + 60 * 60 * 1_000;
	const indexRows = Array.from({ length: 51 }, (_, index) => ({
		sessionId: `indexed-${String(index).padStart(2, "0")}`,
		locator: locator(canonicalCwd),
		live: true,
		terminal: false,
		endpointMtimeMs: base + index * 1_000,
	}));
	const broker = await fakeIndexBroker(agentDir, indexRows, { hostSessionStorageModule: hostModule });
	const acp = new AcpAgent(connection([]), { agentDir });
	const first = await acp.listSessions({ cwd });
	expect(first.sessions).toHaveLength(50);
	expect(first.nextCursor).toBeString();
	const brokerReadsAfterFirstPage = broker.requests.length;

	// The broker disappears after the first page; attach-only mode forbids starting another.
	await fs.rm(brokerDiscoveryPath(agentDir));
	process.env.GJC_SDK_BROKER_AUTOSTART = "0";
	const second = await acp.listSessions({ cwd, cursor: first.nextCursor });
	expect(second.nextCursor).toBeUndefined();
	expect(second.sessions.some(session => session.sessionId === "indexed-00")).toBe(true);
	for (const transcript of transcripts) {
		const row = second.sessions.find(session => session.sessionId === transcript.sessionId);
		expect(row?.title).toBe(transcript.title);
	}
	expect(broker.requests.length).toBe(brokerReadsAfterFirstPage);
});

test("session/list pages one consistent snapshot of mixed index and transcript rows", async () => {
	const { agentDir, cwd } = await tempRoot("gjc-acp-history-pages-");
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const base = Date.now() - DEFAULT_SESSION_RETENTION_MAX_AGE_MS - DAY_MS;
	const minute = 60_000;

	// 30 saved transcripts at even minutes, all outside the index retention window.
	const transcripts: Array<{ sessionId: string; file: string; mtimeMs: number }> = [];
	for (let index = 0; index < 30; index++) {
		const mtimeMs = base - index * 2 * minute;
		transcripts.push({ ...(await saveTranscript(cwd, agentDir, { prompt: `saved ${index}`, mtimeMs })), mtimeMs });
	}
	const locator = (at: string) => ({ cwd: at, worktreeRoot: null, stateRoot: path.join(at, ".gjc", "state") });
	// 30 index rows at odd minutes, so index and transcript rows interleave across pages.
	const indexRows: Array<{ sessionId: string; locator: unknown; live: boolean; endpointMtimeMs: number }> = [];
	for (let index = 0; index < 30; index++)
		indexRows.push({
			sessionId: `indexed-${String(index).padStart(2, "0")}`,
			locator: locator(canonicalCwd),
			live: false,
			endpointMtimeMs: base - (index * 2 + 1) * minute,
		});
	// The index also holds transcript #5 (older endpoint): one row, transcript activity wins.
	const shared = transcripts[5]!;
	indexRows.push({
		sessionId: shared.sessionId,
		locator: locator(canonicalCwd),
		live: false,
		endpointMtimeMs: shared.mtimeMs - 90 * DAY_MS,
	});
	// Transcript #7 is indexed under another workspace: the index owns its cwd.
	const elsewhere = transcripts[7]!;
	const foreign = [
		{ sessionId: elsewhere.sessionId, locator: locator("/elsewhere"), live: false, endpointMtimeMs: base },
		{ sessionId: "foreign-0", locator: locator("/elsewhere"), live: true, endpointMtimeMs: base + minute },
	];
	const broker = await fakeIndexBroker(agentDir, [...foreign, ...indexRows]);
	const acp = new AcpAgent(connection([]), { agentDir });
	const first = await acp.listSessions({ cwd });
	expect(first.sessions).toHaveLength(50);
	expect(first.nextCursor).toBeString();
	const brokerReadsAfterFirstPage = broker.requests.length;

	// Rows written after the traversal started never shift the remaining pages.
	const late = await saveTranscript(cwd, agentDir, { prompt: "late", mtimeMs: Date.now() });
	broker.sessions.push({
		sessionId: "late-indexed",
		locator: locator(canonicalCwd),
		live: true,
		endpointMtimeMs: Date.now(),
	});

	const second = await acp.listSessions({ cwd, cursor: first.nextCursor });
	expect(second.nextCursor).toBeUndefined();
	// Continuation pages are served from the snapshot: no broker or transcript rescan.
	expect(broker.requests.length).toBe(brokerReadsAfterFirstPage);
	// Retrying a page cursor returns the same page.
	expect(await acp.listSessions({ cwd, cursor: first.nextCursor })).toEqual(second);

	const rows = [...first.sessions, ...second.sessions];
	const expected = [
		...indexRows
			.filter(row => row.sessionId !== shared.sessionId)
			.map(row => ({ sessionId: row.sessionId, at: row.endpointMtimeMs })),
		...transcripts
			.filter(row => row.sessionId !== elsewhere.sessionId)
			.map(row => ({ sessionId: row.sessionId, at: row.mtimeMs })),
	].sort((left, right) => right.at - left.at);
	// 30 index rows + 30 transcripts, minus the shared id (deduped) and the one indexed elsewhere.
	expect(second.sessions).toHaveLength(9);
	expect(new Set(rows.map(row => row.sessionId)).size).toBe(59);
	expect(rows.map(row => row.sessionId)).toEqual(expected.map(row => row.sessionId));
	expect(rows.map(row => row.updatedAt)).toEqual(expected.map(row => new Date(row.at).toISOString()));
	expect(rows.every(row => row.cwd === canonicalCwd)).toBe(true);
	expect(rows.find(row => row.sessionId === transcripts[3]!.sessionId)?.title).toBe("saved 3");
	expect(rows.find(row => row.sessionId === "indexed-03")?.title).toBe("indexed-03");

	// A new traversal sees the late rows first.
	const fresh = await acp.listSessions({ cwd });
	expect(fresh.sessions.slice(0, 2).map(row => row.sessionId)).toEqual(
		expect.arrayContaining(["late-indexed", late.sessionId]),
	);

	await expect(acp.listSessions({ cursor: first.nextCursor })).rejects.toMatchObject({ code: "invalid_input" });
	await expect(acp.listSessions({ cwd, cursor: "50" })).rejects.toMatchObject({ code: "invalid_input" });
});

test("session/list hides a confined indexed session stored outside managed storage", async () => {
	const { root, agentDir, cwd } = await tempRoot("gjc-acp-history-confined-explicit-");
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(path.join(root, "explicit-sessions")));
	manager.confineToCwd();
	manager.appendMessage({ role: "user", content: "confined explicit", timestamp: Date.now() - DAY_MS });
	await manager.ensureOnDisk();
	await manager.flush();
	const header = JSON.parse((await fs.readFile(manager.getSessionFile()!, "utf8")).split(/\r?\n/, 1)[0]!) as Record<
		string,
		unknown
	>;
	expect(header).toMatchObject({ filesystemScope: "cwd" });
	expect(header.version as number).toBeGreaterThan(5);
	await registerDirectSession(manager, agentDir, undefined, {
		processIncarnation: () => undefined,
		registerPostmortem: () => () => {},
	});
	await manager.close();
	const indexed = (await new SessionIndex(agentDir).open()).listSessions().sessions;
	expect(indexed.find(row => row.sessionId === manager.getSessionId())?.filesystemScope).toBe("cwd");
	await fakeIndexBroker(agentDir, indexed);

	const acp = new AcpAgent(connection([]), { agentDir });
	const listed = await acp.listSessions({ cwd });
	expect(listed.sessions.map(row => row.sessionId)).not.toContain(manager.getSessionId());
	const global = await acp.listSessions({});
	expect(global.sessions.map(row => row.sessionId)).not.toContain(manager.getSessionId());
});

test("session/list hides confined transcripts and their indexed rows", async () => {
	const { agentDir, cwd } = await tempRoot("gjc-acp-history-confined-");
	const canonicalCwd = await canonicalSessionCwd(cwd);
	const now = Date.now();
	const open = await saveTranscript(cwd, agentDir, {
		prompt: "ordinary saved conversation",
		mtimeMs: now - 2 * DAY_MS,
	});
	const confined = await saveTranscript(cwd, agentDir, {
		prompt: "confined saved conversation",
		mtimeMs: now - DAY_MS,
		confined: true,
	});
	const locator = (at: string) => ({ cwd: at, worktreeRoot: null, stateRoot: path.join(at, ".gjc", "state") });
	await fakeIndexBroker(agentDir, [
		{ sessionId: open.sessionId, locator: locator(canonicalCwd), live: false, endpointMtimeMs: now - 3 * DAY_MS },
		{ sessionId: confined.sessionId, locator: locator(canonicalCwd), live: false, endpointMtimeMs: now },
	]);
	const acp = new AcpAgent(connection([]), { agentDir });
	const listed = await acp.listSessions({ cwd });
	expect(listed.sessions.map(row => row.sessionId)).toEqual([open.sessionId]);
	const global = await acp.listSessions({});
	expect(global.sessions.map(row => row.sessionId)).toEqual([open.sessionId]);
});
