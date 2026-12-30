/**
 * A real broker `session.resume` of a transcript that exists only in a host-supplied session
 * store. The broker must admit the saved session through that store (the filesystem inventory
 * cannot see it), launch a real session host that resumes from it, and refuse when the
 * configured store cannot load. No transcript exists under the managed sessions directory.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { planLaunchWorktree } from "../src/gjc-runtime/launch-worktree";
import { Broker, lifecycleTargetForTest, normalizeBrokerInput } from "../src/sdk/broker/broker";
import { canonicalJson } from "../src/sdk/broker/canonical-json";
import { readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { ensureBroker, isBrokerReusable, setBrokerLaunchEnvironment } from "../src/sdk/broker/ensure";
import { deriveIdempotencyIdentity } from "../src/sdk/broker/identity";
import {
	prepareSpawnChildHostLaunchWithHostStorageProbe,
	readSessionLifecycleLaunchRequest,
	setEnsureLaunchWorktreeForTest,
	setEnsureReusableNodeModulesForTest,
	setLifecycleCommandResolverForTest,
} from "../src/sdk/broker/lifecycle";
import { observeProcessIncarnation } from "../src/sdk/broker/process-incarnation";
import { runTail } from "../src/sdk/cli/session-cli";
import { SdkClient } from "../src/sdk/client";
import { lifecycleFingerprint, lifecycleRequestIdentity } from "../src/sdk/client/lifecycle-fingerprint";
import {
	ensureHostSessionStorageIdentity,
	HOST_SESSION_STORAGE_MODULE_ENV,
	hostStorageProbePath,
	loadHostSessionStorage,
	resetHostSessionStorageForTests,
	resolveCurrentHostSessionStorageIdentity,
} from "../src/session/host-session-storage";
import { CONFINE_LIFECYCLE_HOST_ERROR, SessionManager } from "../src/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "../src/session/session-storage";
import { createSessionStorage } from "./fixtures/host-session-vault-module";

const cleanups: Array<() => Promise<void>> = [];

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(100);
	}
	throw new Error("Timed out waiting for the prompt turn");
}
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ENV = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
const cli = path.resolve(import.meta.dir, "../src/cli.ts");
const ABSENT_ID = "00000000-0000-4000-8000-000000000000";

async function fixture(
	moduleFile: string,
	options: {
		beforeBrokerStart?: (paths: { root: string; agentDir: string; vault: string }) => void | Promise<void>;
	} = {},
) {
	const created = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-"));
	const root = await fs.realpath(created);
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	await fs.mkdir(vault, { recursive: true });
	const previous = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
	await options.beforeBrokerStart?.({ root, agentDir, vault });
	const broker = new Broker({ agentDir });
	await broker.start();
	cleanups.push(async () => {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		for (const name of ENV) {
			if (previous[name] === undefined) delete process.env[name];
			else process.env[name] = previous[name];
		}
		// Windows keeps the dir busy briefly while a stopped host process exits.
		await fs.rm(created, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
	});
	return { root, agentDir, vault, broker };
}

async function saveWithStorage(root: string, agentDir: string, text: string, storage: SessionStorage) {
	const saved = SessionManager.create(
		root,
		SessionManager.explicitDestination(path.join(agentDir, "sessions")),
		storage,
	);
	saved.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	saved.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `reply to ${text}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await saved.ensureOnDisk();
	await saved.flush();
	const sessionId = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	await saved.close();
	if (!sessionPath) throw new Error("Expected a session path");
	return { storage, sessionId, sessionPath };
}

/** Write one saved session through the vault store, as the application that owns the store does. */
async function saveThroughStore(root: string, agentDir: string, text: string) {
	return saveWithStorage(root, agentDir, text, createSessionStorage());
}

/** Write one file-backed saved session in the managed workspace scope. */
async function saveManagedFileSession(root: string, agentDir: string, text: string) {
	const storage = new FileSessionStorage();
	const saved = SessionManager.create(root, SessionManager.managedDestination(root, agentDir, storage), storage);
	saved.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	saved.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `reply to ${text}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await saved.ensureOnDisk();
	await saved.flush();
	const sessionId = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	await saved.close();
	if (!sessionPath) throw new Error("Expected a session path");
	return { storage, sessionId, sessionPath };
}

async function registerLiveHostRow(
	broker: Broker,
	input: {
		root: string;
		sessionId: string;
		hostStorageModule?: string;
		hostStorageIdentity?: string;
		heartbeatTs?: number;
	},
): Promise<void> {
	const hostStorageIdentity =
		input.hostStorageIdentity ??
		(input.hostStorageModule === undefined
			? undefined
			: await resolveCurrentHostSessionStorageIdentity(path.join(input.root, "agent")));
	const stateRoot = path.join(input.root, ".gjc", "state");
	const endpointPath = path.join(stateRoot, "sdk", `${input.sessionId}.json`);
	await fs.mkdir(path.dirname(endpointPath), { recursive: true });
	await fs.writeFile(
		endpointPath,
		JSON.stringify({
			sessionId: input.sessionId,
			pid: process.pid,
			url: "ws://127.0.0.1:1",
			token: "legacy-host-token",
		}),
	);
	const locator = { cwd: input.root, worktreeRoot: null, stateRoot };
	await broker.index.append({
		type: "host_registered",
		sessionId: input.sessionId,
		locator,
		endpointGeneration: 1,
		pid: process.pid,
		endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
		...(input.hostStorageModule === undefined ? {} : { hostStorageModule: input.hostStorageModule }),
		...(hostStorageIdentity === undefined ? {} : { hostStorageIdentity }),
	});
	await broker.index.append({
		type: "host_heartbeat",
		sessionId: input.sessionId,
		locator,
		endpointGeneration: 1,
		pid: process.pid,
		...(input.hostStorageModule === undefined ? {} : { hostStorageModule: input.hostStorageModule }),
		...(hostStorageIdentity === undefined ? {} : { hostStorageIdentity }),
		...(input.heartbeatTs === undefined ? {} : { ts: input.heartbeatTs }),
	});
}

async function registerStaleHostRow(
	broker: Broker,
	input: {
		root: string;
		sessionId: string;
		hostStorageModule?: string;
		hostStorageIdentity?: string;
		hostIncarnation?: string;
	},
): Promise<void> {
	const stateRoot = path.join(input.root, ".gjc", "state");
	const endpointPath = path.join(stateRoot, "sdk", `${input.sessionId}.json`);
	await fs.mkdir(path.dirname(endpointPath), { recursive: true });
	await fs.writeFile(
		endpointPath,
		JSON.stringify({
			sessionId: input.sessionId,
			pid: process.pid,
			url: "ws://127.0.0.1:1",
			token: "legacy-host-token",
		}),
	);
	await broker.index.append({
		type: "host_registered",
		sessionId: input.sessionId,
		locator: { cwd: input.root, worktreeRoot: null, stateRoot },
		endpointGeneration: 1,
		pid: process.pid,
		endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
		ts: 1,
		...(input.hostIncarnation === undefined ? {} : { hostIncarnation: input.hostIncarnation }),
		...(input.hostStorageModule === undefined ? {} : { hostStorageModule: input.hostStorageModule }),
		...(input.hostStorageIdentity === undefined ? {} : { hostStorageIdentity: input.hostStorageIdentity }),
	});
}

describe("host session storage identity initialization", () => {
	it("serializes concurrent marker writers to one winning identity across processes", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-store-identity-race-"));
		cleanups.push(async () => {
			await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		});
		const agentDir = path.join(root, "agent");
		const home = path.join(root, "home");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(home, { recursive: true });
		const script = path.join(root, "init-identity.ts");
		const hostStorageUrl = pathToFileURL(path.join(import.meta.dir, "../src/session/host-session-storage.ts")).href;
		const sessionStorageUrl = pathToFileURL(path.join(import.meta.dir, "../src/session/session-storage.ts")).href;
		await fs.writeFile(
			script,
			`import * as fs from "node:fs";
import * as path from "node:path";
import { ensureHostSessionStorageIdentity, hostStorageIdentityPath } from ${JSON.stringify(hostStorageUrl)};
import { FileSessionStorage } from ${JSON.stringify(sessionStorageUrl)};

const root = process.env.GJC_TEST_IDENTITY_ROOT;
const agentDir = process.env.GJC_TEST_IDENTITY_AGENT_DIR;
const role = process.env.GJC_TEST_IDENTITY_ROLE;
if (!root || !agentDir) throw new Error("missing identity race env");
if (role === "b") fs.writeFileSync(path.join(root, "b-ready"), "1");
class DelayedStorage extends FileSessionStorage {
	#delayed = false;
	override writeTextSync(filePath: string, content: string): void {
		if (role === "a" && !this.#delayed && filePath === hostStorageIdentityPath(agentDir)) {
			this.#delayed = true;
			fs.writeFileSync(path.join(root, "a-writing"), "1");
			const readyPath = path.join(root, "b-ready");
			const deadline = Date.now() + 10_000;
			while (!fs.existsSync(readyPath) && Date.now() < deadline) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
		}
		super.writeTextSync(filePath, content);
	}
}
const identity = ensureHostSessionStorageIdentity(new DelayedStorage(), agentDir);
console.log(JSON.stringify({ identity }));
`,
		);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			GJC_CODING_AGENT_DIR: agentDir,
			GJC_TEST_IDENTITY_ROOT: root,
			GJC_TEST_IDENTITY_AGENT_DIR: agentDir,
		};
		delete env[HOST_SESSION_STORAGE_MODULE_ENV];
		const first = Bun.spawn([process.execPath, script], {
			cwd: root,
			env: { ...env, GJC_TEST_IDENTITY_ROLE: "a" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const signalPath = path.join(root, "a-writing");
		const deadline = Date.now() + 10_000;
		while (
			!(await fs.stat(signalPath).then(
				() => true,
				() => false,
			))
		) {
			if (Date.now() >= deadline) {
				first.kill();
				throw new Error("first identity initializer did not reach the marker write");
			}
			await Bun.sleep(10);
		}
		const second = Bun.spawn([process.execPath, script], {
			cwd: root,
			env: { ...env, GJC_TEST_IDENTITY_ROLE: "b" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [firstStdout, firstStderr, firstCode, secondStdout, secondStderr, secondCode] = await Promise.all([
			new Response(first.stdout).text(),
			new Response(first.stderr).text(),
			first.exited,
			new Response(second.stdout).text(),
			new Response(second.stderr).text(),
			second.exited,
		]);
		if (firstCode !== 0) throw new Error(`first initializer exited ${firstCode}: ${firstStderr}`);
		if (secondCode !== 0) throw new Error(`second initializer exited ${secondCode}: ${secondStderr}`);
		const firstIdentity = (JSON.parse(firstStdout.trim()) as { identity?: string }).identity;
		const secondIdentity = (JSON.parse(secondStdout.trim()) as { identity?: string }).identity;
		expect(firstIdentity).toBeString();
		expect(secondIdentity).toBe(firstIdentity);
	}, 30_000);

	it("does not derive the same effective identity from a cloned store marker", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-store-identity-clone-"));
		cleanups.push(async () => {
			await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		});
		const agentA = path.join(root, "agent-a");
		const agentB = path.join(root, "agent-b");
		const identityA = ensureHostSessionStorageIdentity(new FileSessionStorage(), agentA);
		expect(identityA).toBeString();
		await fs.cp(path.join(agentA, "sessions"), path.join(agentB, "sessions"), { recursive: true });
		const identityB = ensureHostSessionStorageIdentity(new FileSessionStorage(), agentB);
		expect(identityB).toBeString();
		expect(identityB).not.toBe(identityA);
		expect(ensureHostSessionStorageIdentity(new FileSessionStorage(), agentA)).toBe(identityA);
	});
});

describe("broker session.resume with a host-supplied session store", () => {
	it("admits and resumes a transcript that exists only in the store", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "vaulted hello");

		// Nothing sits at the managed path or anywhere else in the workspace; the vault holds it.
		await expect(fs.stat(sessionPath)).rejects.toThrow();
		const files = (await fs.readdir(root, { recursive: true }))
			.map(file => file.replaceAll("\\", "/"))
			.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
		expect(files.every(file => file.startsWith("vault/"))).toBe(true);
		const stored = files.filter(file => file.startsWith("vault/"));
		expect(stored.length).toBe(1);
		expect(await fs.readFile(path.join(root, stored[0]!), "utf8")).toContain("vaulted hello");
		expect(vault).toBe(path.join(root, "vault"));

		// Cold discovery: session.list resolves the store-only transcript by id, with no plaintext mirror.
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		expect(listed).toMatchObject({ ok: true, result: { savedSession: { id: sessionId, path: sessionPath } } });
		const unknown = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: ABSENT_ID });
		expect(unknown).toMatchObject({ ok: true, result: { savedSessionOmission: { reason: "candidate_not_found" } } });
		const foreign = await broker.handleRequest("session.list", {
			cwd: path.join(root, "other"),
			resolveSessionId: sessionId,
		});
		expect(foreign).toMatchObject({ ok: true, result: { savedSessionOmission: { reason: "candidate_not_found" } } });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"vault-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		// The saved messages still read back through the store after a real host opened it.
		expect(storage.readTextSync(sessionPath)).toContain("vaulted hello");
		// Stop the resumed host so Windows releases its handles on the workspace before cleanup.
		expect((await broker.handleRequest("session.close", { sessionId }, "vault-resume-close")).ok).toBe(true);
	}, 90_000);

	it("refuses a host-store resume whose confined transcript metadata cannot be read", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "confined sealed");
		storage.writeTextSync(
			sessionPath,
			`${JSON.stringify({
				type: "session",
				version: 6,
				id: sessionId,
				timestamp: new Date().toISOString(),
				cwd: root,
				filesystemScope: "cwd",
			})}\n`,
		);
		const previousDeny = process.env.GJC_TEST_VAULT_DENY_METADATA_READ;
		process.env.GJC_TEST_VAULT_DENY_METADATA_READ = "1";
		const resolver = vi.fn(() => {
			throw new Error("synthetic spawn stop");
		});
		setLifecycleCommandResolverForTest(broker, resolver);
		try {
			const response = await broker.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath },
				"confined-metadata-failure-resume",
			);
			expect(response).toEqual({
				ok: false,
				error: { code: "confined_host_refused", message: CONFINE_LIFECYCLE_HOST_ERROR },
			});
			expect(resolver).not.toHaveBeenCalled();
		} finally {
			if (previousDeny === undefined) delete process.env.GJC_TEST_VAULT_DENY_METADATA_READ;
			else process.env.GJC_TEST_VAULT_DENY_METADATA_READ = previousDeny;
		}
	}, 15_000);

	it("admits a host-store resume when a stale confined file shares the transcript path", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "host transcript wins");
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(
			sessionPath,
			`${JSON.stringify({
				type: "session",
				version: 6,
				id: "stale-confined",
				timestamp: new Date().toISOString(),
				cwd: root,
				filesystemScope: "cwd",
			})}\n`,
		);
		expect(await SessionManager.isConfinedTranscriptHeader(sessionPath)).toBe(true);
		expect(await SessionManager.isConfinedTranscriptHeader(sessionPath, createSessionStorage())).toBe(false);
		const resolver = vi.fn(() => {
			throw new Error("synthetic spawn stop");
		});
		setLifecycleCommandResolverForTest(broker, resolver);
		const response = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath },
			"stale-confined-file-resume",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
		expect(resolver).toHaveBeenCalled();
	}, 15_000);

	it("keeps a broker-verified store when the target project's dotenv declares the same or dynamic module", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const incumbent = await readBrokerDiscovery(agentDir);
		if (!incumbent) throw new Error("Expected the running broker discovery");
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		for (const [index, declaration] of [
			`${HOST_SESSION_STORAGE_MODULE_ENV}=${vaultModule}`,
			`${HOST_SESSION_STORAGE_MODULE_ENV}=$GJC_TEST_VAULT_MODULE`,
		].entries()) {
			await fs.writeFile(path.join(root, ".env"), `${declaration}\n`);
			const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, `dotenv ${index}`);
			const resumed = await broker.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
				`dotenv-resume-${index}`,
			);
			expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
			// The host registration must reuse the broker that verified the module instead of
			// treating the project-dotenv rejection marker as the host's own provider.
			const after = await readBrokerDiscovery(agentDir);
			expect(after).toMatchObject({
				ownerId: incumbent.ownerId,
				pid: incumbent.pid,
				incarnation: incumbent.incarnation,
				hostSessionStorageModule: vaultModule,
			});
			expect(after?.hostSessionStorageRejected).toBeUndefined();
			expect((await broker.handleRequest("session.close", { sessionId }, `dotenv-close-${index}`)).ok).toBe(true);
		}
	}, 120_000);

	it("loads a store from the broker launch environment for host launch and offline tail", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const launchEnv = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule };
		// Bun's test runner sets NODE_ENV after launch, so it cannot be part of an
		// accounted startup snapshot; the module stays live only while it is captured.
		delete launchEnv.NODE_ENV;
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
		setBrokerLaunchEnvironment(launchEnv);
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		cleanups.push(async () => {
			setBrokerLaunchEnvironment(undefined);
		});
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "launch env only");
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"launch-env-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		expect((await broker.handleRequest("session.close", { sessionId }, "launch-env-close")).ok).toBe(true);
		const tailPrevious = process.env.GJC_TEST_VAULT_DENY_TAIL_SNAPSHOT;
		process.env.GJC_TEST_VAULT_DENY_TAIL_SNAPSHOT = "1";
		try {
			const tail = await runTail(root, agentDir, sessionId, {});
			expect(tail).toMatchObject({ ok: true, result: { source: "offline", terminal: true } });
			expect(JSON.stringify(tail)).toContain("launch env only");
		} finally {
			if (tailPrevious === undefined) delete process.env.GJC_TEST_VAULT_DENY_TAIL_SNAPSHOT;
			else process.env.GJC_TEST_VAULT_DENY_TAIL_SNAPSHOT = tailPrevious;
		}
		const noRangePrevious = process.env.GJC_TEST_VAULT_NO_RANGE_READ;
		process.env.GJC_TEST_VAULT_NO_RANGE_READ = "1";
		try {
			const fallbackTail = await runTail(root, agentDir, sessionId, {});
			expect(fallbackTail).toMatchObject({ ok: true, result: { source: "offline", terminal: true } });
			expect(JSON.stringify(fallbackTail)).toContain("launch env only");
		} finally {
			if (noRangePrevious === undefined) delete process.env.GJC_TEST_VAULT_NO_RANGE_READ;
			else process.env.GJC_TEST_VAULT_NO_RANGE_READ = noRangePrevious;
		}
	}, 120_000);

	it("replays a one-call host-store deletion after a crash before the terminal ledger transition", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "one-call delete");
		const logicalRoot = path.join(agentDir, "sessions");
		const physicalTranscript = path.join(vault, path.relative(logicalRoot, sessionPath));
		const physicalArtifacts = physicalTranscript.slice(0, -6);
		await fs.mkdir(physicalArtifacts, { recursive: true });
		await fs.writeFile(path.join(physicalArtifacts, "artifact.txt"), "one-call artifact payload");
		const previousOneCall = process.env.GJC_TEST_VAULT_ONE_CALL_DELETE;
		process.env.GJC_TEST_VAULT_ONE_CALL_DELETE = "1";
		const key = "vault-one-call-delete-crash";
		const originalTransition = broker.ledger.transition.bind(broker.ledger);
		const transition = vi.spyOn(broker.ledger, "transition").mockImplementation(async (identity, state, fields) => {
			if (state === "terminal_ok") throw new Error("simulated broker crash before terminal ledger transition");
			return originalTransition(identity, state, fields);
		});
		try {
			await expect(
				broker.handleRequest("session.delete", { sessionId, sessionPath, cwd: root, target: { path: root } }, key),
			).rejects.toThrow("simulated broker crash before terminal ledger transition");
			expect(storage.existsSync(sessionPath)).toBe(false);
			expect(await fs.stat(physicalTranscript).catch(() => null)).toBeNull();
			expect(await fs.stat(physicalArtifacts).catch(() => null)).toBeNull();
		} finally {
			transition.mockRestore();
		}
		try {
			await broker.stop();
			const fresh = new Broker({ agentDir });
			cleanups.push(async () => {
				await fresh.stop();
			});
			await fresh.start();
			const replayed = await fresh.handleRequest("session.delete", { sessionId }, key);
			expect(replayed).toMatchObject({ ok: true, result: { sessionId } });
			expect(await fresh.handleRequest("session.delete", { sessionId }, key)).toMatchObject({
				ok: true,
				result: { sessionId },
			});
		} finally {
			if (previousOneCall === undefined) delete process.env.GJC_TEST_VAULT_ONE_CALL_DELETE;
			else process.env.GJC_TEST_VAULT_ONE_CALL_DELETE = previousOneCall;
		}
	});

	it("keeps deletion pending when recreated artifacts remain after a one-call replay", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "recreated artifact replay");
		const logicalRoot = path.join(agentDir, "sessions");
		const physicalTranscript = path.join(vault, path.relative(logicalRoot, sessionPath));
		const physicalArtifacts = physicalTranscript.slice(0, -6);
		const previousOneCall = process.env.GJC_TEST_VAULT_ONE_CALL_DELETE;
		process.env.GJC_TEST_VAULT_ONE_CALL_DELETE = "1";
		const key = "vault-one-call-delete-recreated-artifacts";
		const originalTransition = broker.ledger.transition.bind(broker.ledger);
		const transition = vi.spyOn(broker.ledger, "transition").mockImplementation(async (identity, state, fields) => {
			if (state === "terminal_ok") throw new Error("simulated broker crash before terminal ledger transition");
			return originalTransition(identity, state, fields);
		});
		try {
			await expect(
				broker.handleRequest("session.delete", { sessionId, sessionPath, cwd: root, target: { path: root } }, key),
			).rejects.toThrow("simulated broker crash before terminal ledger transition");
			expect(await fs.stat(physicalTranscript).catch(() => null)).toBeNull();
		} finally {
			transition.mockRestore();
		}
		// The receipt recorded artifacts as absent at authorization; a recreated payload
		// must still be observed on replay instead of synthesizing deletion completion.
		await fs.mkdir(physicalArtifacts, { recursive: true });
		await fs.writeFile(path.join(physicalArtifacts, "recreated.txt"), "recreated artifact payload");
		try {
			await broker.stop();
			const fresh = new Broker({ agentDir });
			cleanups.push(async () => {
				await fresh.stop();
			});
			await fresh.start();
			const replayed = await fresh.handleRequest("session.delete", { sessionId }, key);
			expect(replayed).toMatchObject({ ok: false, error: { code: "cleanup_pending" } });
			expect(storage.existsSync(sessionPath)).toBe(false);
			expect(await fs.readFile(path.join(physicalArtifacts, "recreated.txt"), "utf8")).toBe(
				"recreated artifact payload",
			);
		} finally {
			if (previousOneCall === undefined) delete process.env.GJC_TEST_VAULT_ONE_CALL_DELETE;
			else process.env.GJC_TEST_VAULT_ONE_CALL_DELETE = previousOneCall;
		}
	}, 60_000);

	it("deletes a host-store transcript through session.delete with durable cleanup replay", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "delete me");
		const marker = path.join(root, "fail-delete-once");
		await fs.writeFile(marker, "1");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
		try {
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				"vault-delete-replay",
			);
			expect(pending).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
			});
			expect(storage.existsSync(sessionPath)).toBe(true);
			const completed = await broker.handleRequest("session.delete", { sessionId }, "vault-delete-replay");
			expect(completed).toMatchObject({ ok: true, result: { sessionId } });
			expect(storage.existsSync(sessionPath)).toBe(false);
			expect(await broker.handleRequest("session.delete", { sessionId }, "vault-delete-replay")).toMatchObject({
				ok: true,
				result: { sessionId },
			});
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		expect(listed).toMatchObject({ ok: true, result: { savedSessionOmission: { reason: "candidate_not_found" } } });
		const onDisk = (await fs.readdir(root, { recursive: true }))
			.map(file => file.replaceAll("\\", "/"))
			.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
		expect(onDisk).toEqual([]);
	});

	it("deletes a host-store artifact tree with its transcript", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "delete artifacts");
		const logicalRoot = path.join(agentDir, "sessions");
		const physicalTranscript = path.join(vault, path.relative(logicalRoot, sessionPath));
		const physicalArtifacts = physicalTranscript.slice(0, -6);
		await fs.mkdir(physicalArtifacts, { recursive: true });
		await fs.writeFile(path.join(physicalArtifacts, "artifact.txt"), "vault artifact payload");
		const key = "vault-delete-artifacts";
		let completed = false;
		let lastResponse: unknown;
		for (let attempt = 0; attempt < 4; attempt++) {
			const response = await broker.handleRequest(
				"session.delete",
				attempt === 0 ? { sessionId, sessionPath, cwd: root, target: { path: root } } : { sessionId },
				key,
			);
			lastResponse = response;
			if (response.ok) {
				completed = true;
				break;
			}
			expect(response).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
			});
		}
		if (!completed) throw new Error(`did not converge: ${JSON.stringify(lastResponse)}`);
		expect(storage.existsSync(sessionPath)).toBe(false);
		expect(await fs.stat(physicalTranscript).catch(() => null)).toBeNull();
		expect(await fs.stat(physicalArtifacts).catch(() => null)).toBeNull();
		expect(await fs.stat(`${physicalArtifacts}.removing`).catch(() => null)).toBeNull();
	});

	it("replays host-store artifact-tree authority after a detach-before-removal crash", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "crash detach artifacts");
		const logicalRoot = path.join(agentDir, "sessions");
		const physicalTranscript = path.join(vault, path.relative(logicalRoot, sessionPath));
		const physicalArtifacts = physicalTranscript.slice(0, -6);
		await fs.mkdir(physicalArtifacts, { recursive: true });
		await fs.writeFile(path.join(physicalArtifacts, "artifact.txt"), "vault crash payload");
		const marker = path.join(root, "fail-after-artifact-detach");
		await fs.writeFile(marker, "1");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_AFTER_ARTIFACT_DETACH_MARKER;
		process.env.GJC_TEST_VAULT_FAIL_AFTER_ARTIFACT_DETACH_MARKER = marker;
		const key = "vault-delete-artifact-detach-crash";
		try {
			const crashed = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				key,
			);
			expect(crashed).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
			});
			expect(storage.existsSync(sessionPath)).toBe(true);
			expect(await fs.stat(physicalArtifacts).catch(() => null)).toBeNull();
			let completed = false;
			for (let attempt = 0; attempt < 4; attempt++) {
				const response = await broker.handleRequest("session.delete", { sessionId }, key);
				if (response.ok) {
					completed = true;
					break;
				}
				expect(response).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
				});
			}
			expect(completed).toBe(true);
			expect(storage.existsSync(sessionPath)).toBe(false);
			expect(await fs.stat(physicalTranscript).catch(() => null)).toBeNull();
			expect(await fs.stat(`${physicalArtifacts}.removing`).catch(() => null)).toBeNull();
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_AFTER_ARTIFACT_DETACH_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_AFTER_ARTIFACT_DETACH_MARKER = previousMarker;
		}
	});

	it("replays an exchange-crash quarantine under durable host-store transcript identity", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const marker = path.join(root, "fail-delete-exchange-crash");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		const logicalRoot = path.join(agentDir, "sessions");
		const toPhysical = (value: string) => path.join(vault, path.relative(logicalRoot, value));
		try {
			for (const scrubbed of [false, true]) {
				const { storage, sessionId, sessionPath } = await saveThroughStore(
					root,
					agentDir,
					`exchange crash ${scrubbed}`,
				);
				await fs.writeFile(marker, "1");
				process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
				const key = `vault-delete-exchange-crash-${scrubbed}`;
				const pending = (await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd: root, target: { path: root } },
					key,
				)) as {
					ok: false;
					error: { code: string; cleanup?: { hostStorage?: boolean; plannedTranscriptPath?: string } };
				};
				expect(pending).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
				});
				const plannedTranscriptPath = pending.error.cleanup?.plannedTranscriptPath;
				if (!plannedTranscriptPath) throw new Error("Expected a persisted planned transcript quarantine");
				const physicalTranscript = toPhysical(sessionPath);
				const physicalPlanned = toPhysical(plannedTranscriptPath);
				await fs.rename(physicalTranscript, physicalPlanned);
				await fs.writeFile(physicalTranscript, "", { mode: 0o600 });
				if (scrubbed) await fs.truncate(physicalPlanned, 0);
				const completed = await broker.handleRequest("session.delete", { sessionId }, key);
				expect(completed).toMatchObject({ ok: true, result: { sessionId } });
				expect(storage.existsSync(sessionPath)).toBe(false);
				expect(await fs.stat(physicalTranscript).catch(() => null)).toBeNull();
				expect(await fs.stat(physicalPlanned).catch(() => null)).toBeNull();
			}
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
	});

	it("keeps a planned transcript quarantine cleanup-pending during host-store replay", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const marker = path.join(root, "fail-delete-planned-quarantine");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		const logicalRoot = path.join(agentDir, "sessions");
		const toPhysical = (value: string) => path.join(vault, path.relative(logicalRoot, value));
		try {
			for (const removingAlias of [false, true]) {
				const { storage, sessionId, sessionPath } = await saveThroughStore(
					root,
					agentDir,
					`planned quarantine ${removingAlias}`,
				);
				const original = storage.readTextSync(sessionPath);
				await fs.writeFile(marker, "1");
				process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
				const key = `vault-delete-planned-quarantine-${removingAlias}`;
				const pending = (await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd: root, target: { path: root } },
					key,
				)) as {
					ok: false;
					error: { code: string; cleanup?: { hostStorage?: boolean; plannedTranscriptPath?: string } };
				};
				expect(pending).toMatchObject({
					ok: false,
					error: { code: "cleanup_pending", cleanup: { hostStorage: true } },
				});
				const plannedTranscriptPath = pending.error.cleanup?.plannedTranscriptPath;
				if (!plannedTranscriptPath) throw new Error("Expected a persisted planned transcript quarantine");
				const physicalTranscript = toPhysical(sessionPath);
				const physicalPlanned = toPhysical(plannedTranscriptPath);
				const retainedPath = removingAlias ? `${physicalPlanned}.removing` : physicalPlanned;
				// A host store may move transcript bytes into the receipt-bound quarantine under a
				// fresh inode, then lose the canonical path before reporting a stat failure.
				await fs.writeFile(retainedPath, original, { mode: 0o600 });
				await fs.rm(physicalTranscript, { force: true });
				const replayed = await broker.handleRequest("session.delete", { sessionId }, key);
				expect(replayed).toMatchObject({
					ok: false,
					error: {
						code: "cleanup_pending",
						cleanup: { hostStorage: true, plannedTranscriptPath },
					},
				});
				expect(await fs.readFile(retainedPath, "utf8")).toBe(original);
				expect(storage.existsSync(sessionPath)).toBe(false);
			}
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
	});

	it("keeps a possible successor pending during exchange-crash host-store replay", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const marker = path.join(root, "fail-delete-exchange-successor");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		const logicalRoot = path.join(agentDir, "sessions");
		const toPhysical = (value: string) => path.join(vault, path.relative(logicalRoot, value));
		try {
			const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "exchange successor");
			await fs.writeFile(marker, "1");
			process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
			const key = "vault-delete-exchange-successor";
			const pending = (await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				key,
			)) as {
				ok: false;
				error: { code: string; cleanup?: { plannedTranscriptPath?: string } };
			};
			const plannedTranscriptPath = pending.error.cleanup?.plannedTranscriptPath;
			if (!plannedTranscriptPath) throw new Error("Expected a persisted planned transcript quarantine");
			const physicalTranscript = toPhysical(sessionPath);
			const physicalPlanned = toPhysical(plannedTranscriptPath);
			await fs.rename(physicalTranscript, physicalPlanned);
			await fs.writeFile(physicalTranscript, "live successor", { mode: 0o600 });
			const retried = await broker.handleRequest("session.delete", { sessionId }, key);
			expect(retried).toMatchObject({
				ok: false,
				error: { code: "cleanup_pending", cleanup: { retainedTranscriptSuccessorPath: sessionPath } },
			});
			expect(storage.readTextSync(sessionPath)).toBe("live successor");
			expect(await fs.stat(physicalPlanned).catch(() => null)).toBeNull();
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
	});

	it("refuses host-store deletion when the store lacks verified deletion", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "not deletable");
		const previous = process.env.GJC_TEST_VAULT_NO_VERIFIED_DELETE;
		process.env.GJC_TEST_VAULT_NO_VERIFIED_DELETE = "1";
		try {
			const response = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				"vault-delete-unsupported",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			expect(storage.existsSync(sessionPath)).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.GJC_TEST_VAULT_NO_VERIFIED_DELETE;
			else process.env.GJC_TEST_VAULT_NO_VERIFIED_DELETE = previous;
		}
	});

	it("refuses fresh explicit-path host-store deletion before effect_started when effective-store identity is unavailable", async () => {
		const identityFailureModule = path.join(
			import.meta.dir,
			"fixtures",
			"host-session-storage-identity-failure-module.ts",
		);
		const previousMarker = process.env.GJC_TEST_HOST_IDENTITY_FAIL_MARKER;
		let marker = "";
		try {
			const { root, agentDir, broker } = await fixture(identityFailureModule, {
				beforeBrokerStart: async ({ root: fixtureRoot }) => {
					marker = path.join(fixtureRoot, "fail-identity");
					await fs.writeFile(marker, "1");
					process.env.GJC_TEST_HOST_IDENTITY_FAIL_MARKER = marker;
					resetHostSessionStorageForTests();
				},
			});
			const storage = await loadHostSessionStorage(undefined, { brokerVerifiedModule: identityFailureModule });
			if (!storage) throw new Error("Expected the configured host store to load");
			const { sessionId, sessionPath } = await saveWithStorage(
				root,
				agentDir,
				"delete without proven identity",
				storage,
			);
			const transitions: string[] = [];
			const originalTransition = broker.ledger.transition.bind(broker.ledger);
			const transition = vi
				.spyOn(broker.ledger, "transition")
				.mockImplementation(async (identity, state, fields) => {
					transitions.push(state);
					return originalTransition(identity, state, fields);
				});
			const key = "vault-delete-identity-unavailable";
			try {
				const response = (await broker.handleRequest(
					"session.delete",
					{ sessionId, sessionPath, cwd: root, target: { path: root } },
					key,
				)) as { ok?: boolean; error?: { code?: string; cleanup?: unknown } };
				expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
				expect(response.error?.cleanup).toBeUndefined();
				expect(storage.existsSync(sessionPath)).toBe(true);
				expect(transitions).not.toContain("effect_started");
			} finally {
				transition.mockRestore();
			}
			await fs.rm(marker, { force: true });
			const recovered = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				"vault-delete-identity-recovered",
			);
			expect(recovered).toMatchObject({ ok: true, result: { sessionId } });
			expect(storage.existsSync(sessionPath)).toBe(false);
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_HOST_IDENTITY_FAIL_MARKER;
			else process.env.GJC_TEST_HOST_IDENTITY_FAIL_MARKER = previousMarker;
			resetHostSessionStorageForTests();
		}
	}, 60_000);

	it("rejects a replayed host-store cleanup receipt that lacks a proven effective-store identity", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "receipt without identity");
		const marker = path.join(root, "fail-delete-receipt-identity");
		await fs.writeFile(marker, "1");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
		const key = "vault-delete-receipt-missing-identity";
		let mutated = false;
		const originalTransition = broker.ledger.transition.bind(broker.ledger);
		const transition = vi.spyOn(broker.ledger, "transition").mockImplementation(async (identity, state, fields) => {
			if (state === "effect_started") {
				const response = (
					fields as {
						response?: {
							error?: {
								cleanup?: { hostStorage?: boolean; hostStorageIdentity?: string };
							};
						};
					}
				).response;
				const cleanup = response?.error?.cleanup;
				if (cleanup?.hostStorage === true) {
					delete cleanup.hostStorageIdentity;
					mutated = true;
				}
			}
			return originalTransition(identity, state, fields);
		});
		try {
			const pending = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				key,
			);
			expect(mutated).toBe(true);
			expect(pending).toMatchObject({ ok: false, error: { code: "cleanup_pending" } });
			expect(storage.existsSync(sessionPath)).toBe(true);
			await broker.stop();
			const fresh = new Broker({ agentDir });
			cleanups.push(async () => {
				await fresh.stop();
			});
			await fresh.start();
			const replayed = await fresh.handleRequest("session.delete", { sessionId }, key);
			expect(replayed).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(storage.existsSync(sessionPath)).toBe(true);
		} finally {
			transition.mockRestore();
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
	}, 60_000);

	it("refuses fresh deletion of a non-live host-backed session when its provider is unset", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "bound host transcript");
		// A valid same-id/cwd managed local transcript at the requested path must not let
		// an unconfigured provider route the deletion to file storage.
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, storage.readTextSync(sessionPath), { mode: 0o600 });
		await registerStaleHostRow(broker, { root, sessionId, hostStorageModule: vaultModule });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		try {
			const response = await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				"bound-host-delete-unset",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
			expect(storage.existsSync(sessionPath)).toBe(true);
			expect(await fs.stat(sessionPath).catch(() => null)).not.toBeNull();
			expect(broker.index.listSessions().sessions.some(row => row.sessionId === sessionId)).toBe(true);
		} finally {
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
		}
	});

	it("refuses fresh deletion of a non-live session bound to a different provider", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(
			root,
			agentDir,
			"configured provider candidate",
		);
		// The configured store contains a matching candidate, but the session is bound to another provider.
		await registerStaleHostRow(broker, {
			root,
			sessionId,
			hostStorageModule: path.join(import.meta.dir, "fixtures", "host-session-storage-module.ts"),
		});
		const response = await broker.handleRequest(
			"session.delete",
			{ sessionId, sessionPath, cwd: root, target: { path: root } },
			"bound-host-delete-other-provider",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
		expect(storage.existsSync(sessionPath)).toBe(true);
	});

	it("refuses fresh deletion when the same module resolves to another effective store", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(
			root,
			agentDir,
			"identity-bound host transcript",
		);
		const identityA = await resolveCurrentHostSessionStorageIdentity(agentDir);
		if (!identityA) throw new Error("Expected the configured store identity marker");
		// Backend B behind the same module path carries a matching transcript copy. Without
		// effective-store binding, a fresh delete would remove B and strand the A transcript.
		const sessionsRoot = path.join(agentDir, "sessions");
		const relativeTranscript = path.relative(sessionsRoot, sessionPath);
		const backendBVault = path.join(root, "vault-b");
		await fs.mkdir(path.dirname(path.join(backendBVault, relativeTranscript)), { recursive: true });
		await fs.copyFile(path.join(vault, relativeTranscript), path.join(backendBVault, relativeTranscript));
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		await broker.stop();
		const fresh = new Broker({ agentDir });
		cleanups.push(async () => {
			await fresh.stop();
		});
		try {
			process.env.GJC_TEST_VAULT_DIR = backendBVault;
			resetHostSessionStorageForTests();
			await fresh.start();
			const identityB = await resolveCurrentHostSessionStorageIdentity(agentDir);
			if (!identityB) throw new Error("Expected backend B identity marker");
			expect(identityB).not.toBe(identityA);
			await registerStaleHostRow(fresh, {
				root,
				sessionId,
				hostStorageModule: vaultModule,
				hostStorageIdentity: identityA,
			});
			const response = await fresh.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				"bound-host-delete-other-effective-store",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
			expect(storage.existsSync(sessionPath)).toBe(true);
			expect(await fs.stat(path.join(backendBVault, relativeTranscript)).catch(() => null)).not.toBeNull();
			expect(fresh.index.listSessions().sessions.some(row => row.sessionId === sessionId)).toBe(true);
		} finally {
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			resetHostSessionStorageForTests();
		}
	});

	it("keeps a host-store cleanup receipt pending when the module later resolves to another effective store", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "cleanup receipt backend switch");
		const identityA = await resolveCurrentHostSessionStorageIdentity(agentDir);
		if (!identityA) throw new Error("Expected the configured store identity marker");
		const sessionsRoot = path.join(agentDir, "sessions");
		const relativeTranscript = path.relative(sessionsRoot, sessionPath);
		const physicalTranscriptA = path.join(vault, relativeTranscript);
		const marker = path.join(root, "fail-delete-receipt");
		await fs.writeFile(marker, "1");
		const previousMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = marker;
		const key = "vault-cleanup-receipt-backend-switch";
		let pending: { ok: false; error: { code: string; cleanup?: Record<string, unknown> } };
		try {
			pending = (await broker.handleRequest(
				"session.delete",
				{ sessionId, sessionPath, cwd: root, target: { path: root } },
				key,
			)) as typeof pending;
		} finally {
			if (previousMarker === undefined) delete process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
			else process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER = previousMarker;
		}
		expect(pending).toMatchObject({
			ok: false,
			error: {
				code: "cleanup_pending",
				cleanup: { hostStorage: true, artifactsRemoved: true, hostStorageIdentity: identityA },
			},
		});
		expect(await fs.stat(physicalTranscriptA).catch(() => null)).not.toBeNull();
		// The unchanged module path now resolves to backend B, which lacks the transcript. A replay
		// that trusted the receipt's artifactsRemoved flag would report completion and strand A.
		const backendBVault = path.join(root, "vault-b");
		await fs.mkdir(backendBVault, { recursive: true });
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		await broker.stop();
		const fresh = new Broker({ agentDir });
		cleanups.push(async () => {
			await fresh.stop();
		});
		try {
			process.env.GJC_TEST_VAULT_DIR = backendBVault;
			resetHostSessionStorageForTests();
			await fresh.start();
			const identityB = await resolveCurrentHostSessionStorageIdentity(agentDir);
			if (!identityB) throw new Error("Expected backend B identity marker");
			expect(identityB).not.toBe(identityA);
			const replayed = await fresh.handleRequest("session.delete", { sessionId }, key);
			expect(replayed).toMatchObject({
				ok: false,
				error: {
					code: "cleanup_pending",
					cleanup: { hostStorage: true, hostStorageIdentity: identityA },
				},
			});
			expect(await fs.stat(physicalTranscriptA).catch(() => null)).not.toBeNull();
			expect(await fs.stat(path.join(backendBVault, relativeTranscript)).catch(() => null)).toBeNull();
		} finally {
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			resetHostSessionStorageForTests();
		}
	}, 60_000);

	it("refuses non-live resume of a host-backed session when its provider is unset", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "bound host resume");
		// A valid same-id/cwd managed local transcript copy must not let an unset provider
		// resume from file storage while the session is bound to the host store.
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await fs.writeFile(sessionPath, storage.readTextSync(sessionPath), { mode: 0o600 });
		await registerStaleHostRow(broker, {
			root,
			sessionId,
			hostStorageModule: vaultModule,
			hostIncarnation: "stale-host-incarnation",
		});
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const launch = vi.fn(() => {
			throw new Error("provider-bound resume refusal must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		try {
			const response = await broker.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
				"bound-host-resume-unset",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
			expect(launch).not.toHaveBeenCalled();
			expect(storage.readTextSync(sessionPath)).toContain("bound host resume");
			expect(await fs.stat(sessionPath).catch(() => null)).not.toBeNull();
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
		}
	});

	it("refuses non-live fork of a host-backed source when its provider is unset", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId } = await saveThroughStore(root, agentDir, "bound fork source");
		// A valid same-id/cwd managed duplicate must not substitute for the host-store source.
		const duplicate = await saveManagedFileSession(root, agentDir, "managed fork duplicate");
		const duplicateText = await fs.readFile(duplicate.sessionPath, "utf8");
		const [firstLine = "", ...rest] = duplicateText.split("\n");
		const duplicateHeader = JSON.parse(firstLine) as Record<string, unknown>;
		duplicateHeader.id = sessionId;
		await fs.writeFile(duplicate.sessionPath, `${JSON.stringify(duplicateHeader)}\n${rest.join("\n")}`, {
			mode: 0o600,
		});
		const identity = await resolveCurrentHostSessionStorageIdentity(agentDir);
		await registerStaleHostRow(broker, {
			root,
			sessionId,
			hostStorageModule: vaultModule,
			...(identity === undefined ? {} : { hostStorageIdentity: identity }),
			hostIncarnation: "stale-fork-host-incarnation",
		});
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const launch = vi.fn(() => {
			throw new Error("provider-bound fork-source refusal must not launch a host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		try {
			const response = await broker.handleRequest(
				"session.fork",
				{
					cwd: root,
					sourceSessionId: sessionId,
					sourceSessionPath: duplicate.sessionPath,
					readinessTimeoutMs: 60_000,
				},
				"bound-host-fork-unset",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "unavailable" } });
			expect(launch).not.toHaveBeenCalled();
			expect(await fs.stat(duplicate.sessionPath).catch(() => null)).not.toBeNull();
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
		}
	});

	it("rejects a broker resume identity with matching digest but changed inode", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "identity bound");
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		const identity = (listed as { result?: { savedSession?: { identity?: Record<string, unknown> } } }).result
			?.savedSession?.identity;
		if (!identity) throw new Error("Expected saved session identity");
		const tampered = { ...identity, ino: (BigInt(String(identity.ino)) + 1n).toString() };
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, sessionIdentity: tampered },
			"tampered-identity",
		);
		expect(resumed).toMatchObject({ ok: false, error: { code: "invalid_input" } });
	});

	it("admits a host-store transcript through a symlink alias of the workspace", async () => {
		if (process.platform === "win32") return;
		const { root, agentDir, broker } = await fixture(vaultModule);
		const alias = path.join(root, "workspace-alias");
		await fs.symlink(root, alias, "dir");
		const { sessionId, sessionPath } = await saveThroughStore(alias, agentDir, "alias hello");
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		expect(listed).toMatchObject({ ok: true, result: { savedSession: { id: sessionId, path: sessionPath } } });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"alias-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		expect((await broker.handleRequest("session.close", { sessionId }, "alias-close")).ok).toBe(true);
	}, 90_000);

	it("refuses to reuse a legacy live host after a startup heartbeat checkpoint when a host store is configured", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "legacy live host");
		await registerLiveHostRow(broker, { root, sessionId, heartbeatTs: 1 });
		expect(await broker.heartbeatSessions()).toBeGreaterThan(0);
		expect(broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)).toMatchObject({
			live: true,
		});
		expect(
			broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)?.hostStorageModule,
		).toBeUndefined();
		const launch = vi.fn(() => {
			throw new Error("live-host reuse refusal must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const response = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"legacy-live-provider-resume",
		);
		expect(response).toMatchObject({
			ok: false,
			error: {
				code: "live_session",
				message:
					"Live session host is bound to a different host session storage provider; close or relaunch it before resuming.",
			},
		});
		expect(JSON.stringify(response)).not.toContain("legacy-host-token");
		expect(launch).not.toHaveBeenCalled();
	}, 60_000);

	it("refuses to reuse a live host bound to a different configured store", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "other provider host");
		await registerLiveHostRow(broker, {
			root,
			sessionId,
			hostStorageModule: path.join(import.meta.dir, "fixtures", "host-session-storage-module.ts"),
		});
		const launch = vi.fn(() => {
			throw new Error("live-host reuse refusal must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const response = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"other-live-provider-resume",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "live_session" } });
		expect(JSON.stringify(response)).not.toContain("legacy-host-token");
		expect(launch).not.toHaveBeenCalled();
	}, 60_000);

	it("reuses a live host whose registered store matches the configured provider", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "matching provider host");
		await registerLiveHostRow(broker, { root, sessionId, hostStorageModule: vaultModule });
		const launch = vi.fn(() => {
			throw new Error("matching live host must be reused without launch");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const response = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"matching-live-provider-resume",
		);
		expect(response).toMatchObject({
			ok: true,
			result: { sessionId, reused: true, endpoint: { token: "legacy-host-token" } },
		});
		expect(launch).not.toHaveBeenCalled();
	}, 60_000);

	it("refuses to reuse a live host whose effective store identity differs behind the same module path", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "backend A live host");
		const identityA = await resolveCurrentHostSessionStorageIdentity(agentDir);
		if (!identityA) throw new Error("Expected the configured store identity marker");
		await registerLiveHostRow(broker, {
			root,
			sessionId,
			hostStorageModule: vaultModule,
			hostStorageIdentity: identityA,
		});
		// A restarted broker resolves the unchanged module path to backend B. B carries a
		// matching transcript copy that would pass broker-side validation, but a distinct
		// effective-store identity.
		const backendBVault = path.join(root, "vault-b");
		const sessionsRoot = path.join(agentDir, "sessions");
		const relativeTranscript = path.relative(sessionsRoot, sessionPath);
		await fs.mkdir(path.dirname(path.join(backendBVault, relativeTranscript)), { recursive: true });
		await fs.copyFile(path.join(vault, relativeTranscript), path.join(backendBVault, relativeTranscript));
		await fs.copyFile(
			path.join(vault, ".gjc-host-store-identity"),
			path.join(backendBVault, ".gjc-host-store-identity"),
		);
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		const launch = vi.fn(() => {
			throw new Error("identity-mismatched live host must not be reused or relaunched");
		});
		await broker.stop();
		const fresh = new Broker({ agentDir });
		cleanups.push(async () => {
			await fresh.stop();
		});
		try {
			process.env.GJC_TEST_VAULT_DIR = backendBVault;
			resetHostSessionStorageForTests();
			await fresh.start();
			setLifecycleCommandResolverForTest(fresh, launch);
			const backendBStorage = await loadHostSessionStorage(undefined, { failOnRejected: true });
			if (!backendBStorage) throw new Error("Expected the configured host store to load");
			const identityB = ensureHostSessionStorageIdentity(backendBStorage, agentDir);
			expect(identityB).toBeDefined();
			expect(identityB).not.toBe(identityA);
			const response = await fresh.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
				"live-provider-backend-identity",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "live_session" } });
			expect(JSON.stringify(response)).not.toContain("legacy-host-token");
			expect(launch).not.toHaveBeenCalled();
		} finally {
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			resetHostSessionStorageForTests();
		}
	}, 60_000);

	it("persists a broker-created host session through the store and resumes it by id", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const answer = "vault provider answer";
		const provider = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (request.method === "GET" && pathname === "/v1/models")
					return Response.json({ data: [{ id: "fixture-model" }] });
				if (request.method !== "POST" || pathname !== "/v1/chat/completions")
					return new Response("Not found", { status: 404 });
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		cleanups.push(async () => {
			await provider.stop(true);
		});
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: http://127.0.0.1:${provider.port}/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 32768\n        maxTokens: 4096\n`,
		);
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const created = await broker.handleRequest(
			"session.create",
			{ cwd: root, modelId: "fixture/fixture-model", readinessTimeoutMs: 60_000 },
			"vault-create",
		);
		if (!created.ok) throw new Error(created.error.message);
		const { sessionId, endpoint } = created.result as { sessionId: string; endpoint: { url: string; token: string } };
		expect(broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)).toMatchObject({
			live: true,
			hostStorageModule: vaultModule,
			hostStorageIdentity: expect.any(String),
		});
		const first = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 30_000, reconnectAttempts: 0 });
		try {
			await first.control("turn.prompt", { text: "vault write probe", clientRef: "vault-probe" });
			await waitUntil(async () => {
				const r = (await first.query("turn.result", { kind: "prompt", clientRef: "vault-probe" })) as {
					result?: { status?: string };
				};
				return r.result?.status === "terminal_ok";
			});
		} finally {
			await first.close();
		}
		expect((await broker.handleRequest("session.close", { sessionId }, "vault-close")).ok).toBe(true);

		// The host wrote through the vault; no plaintext transcript sits under the managed path.
		// Broker bookkeeping lives under agent/sdk and is not a session transcript.
		const transcripts = (await fs.readdir(root, { recursive: true }))
			.map(file => file.replaceAll("\\", "/"))
			.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
		expect(transcripts.length).toBeGreaterThan(0);
		expect(transcripts.every(file => file.startsWith("vault/"))).toBe(true);
		expect(vault).toBe(path.join(root, "vault"));

		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		const saved = (listed as { result?: { savedSession?: { path?: string; identity?: unknown } } }).result
			?.savedSession;
		const savedPath = saved?.path;
		if (!savedPath) throw new Error(`session.list did not resolve the saved session: ${JSON.stringify(listed)}`);
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath: savedPath, readinessTimeoutMs: 60_000 },
			"vault-resume-created",
		);
		if (!resumed.ok) throw new Error(resumed.error.message);
		const reattached = await broker.handleRequest(
			"session.resume",
			{
				cwd: root,
				sessionId,
				sessionPath: savedPath,
				...(saved.identity === undefined ? {} : { sessionIdentity: saved.identity }),
				readinessTimeoutMs: 60_000,
			},
			"vault-resume-reattach",
		);
		expect(reattached).toMatchObject({ ok: true, result: { sessionId, reused: true } });
		const reopenedEndpoint = (resumed.result as { endpoint: { url: string; token: string } }).endpoint;
		const second = await SdkClient.connect(reopenedEndpoint.url, reopenedEndpoint.token, {
			timeoutMs: 30_000,
			reconnectAttempts: 0,
		});
		try {
			const transcript = JSON.stringify(await second.query("transcript.list"));
			expect(transcript).toContain("vault write probe");
			expect(transcript).toContain(answer);
		} finally {
			await second.close();
			expect((await broker.handleRequest("session.close", { sessionId }, "vault-reopened-close")).ok).toBe(true);
		}
		const tail = await runTail(root, agentDir, sessionId, {});
		expect(tail).toMatchObject({ ok: true, result: { source: "offline", terminal: true } });
		const tailText = JSON.stringify(tail);
		expect(tailText).toContain("vault write probe");
		expect(tailText).toContain(answer);
	}, 180_000);

	it("refuses a path outside the store scope, a foreign session id and another workspace", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "scope");
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath: path.join(root, "x.jsonl") },
				"outside",
			),
		).toMatchObject({ ok: false, error: { code: "invalid_input" } });
		expect(
			await broker.handleRequest("session.resume", { cwd: root, sessionId: ABSENT_ID, sessionPath }, "wrong-id"),
		).toMatchObject({ ok: false });
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: path.join(root, "other"), sessionId, sessionPath },
				"other-cwd",
			),
		).toMatchObject({ ok: false });
	});

	it("refuses an oversized host-store transcript before snapshotting it", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "oversize");
		// Sparse: grows the stored file past the transcript cap without writing the bytes.
		await fs.truncate(
			path.join(vault, path.relative(path.join(agentDir, "sessions"), sessionPath)),
			128 * 1024 * 1024 + 1,
		);
		expect(await broker.handleRequest("session.resume", { cwd: root, sessionId, sessionPath }, "big")).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("refuses a host-store transcript that grows past the cap between precheck and bounded read", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "growth race");
		const previousGrow = process.env.GJC_TEST_VAULT_GROW_AFTER_STAT_SYNC;
		process.env.GJC_TEST_VAULT_GROW_AFTER_STAT_SYNC = sessionPath;
		try {
			expect(
				await broker.handleRequest(
					"session.resume",
					{ cwd: root, sessionId, sessionPath },
					"grow-between-precheck-and-read",
				),
			).toMatchObject({ ok: false, error: { code: "not_found" } });
		} finally {
			if (previousGrow === undefined) delete process.env.GJC_TEST_VAULT_GROW_AFTER_STAT_SYNC;
			else process.env.GJC_TEST_VAULT_GROW_AFTER_STAT_SYNC = previousGrow;
		}
	}, 15_000);

	it("fails closed when the configured store cannot load", async () => {
		const { root, agentDir, broker } = await fixture(path.join(import.meta.dir, "fixtures", "does-not-exist.ts"));
		// A valid transcript at the managed path would satisfy the file-backed fallback, so the
		// configured store's load failure must be reported before any fallback validation/launch.
		const { sessionId, sessionPath } = await saveWithStorage(
			root,
			agentDir,
			"file fallback transcript",
			new FileSessionStorage(),
		);
		const launch = vi.fn(() => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		setLifecycleCommandResolverForTest(broker, launch);
		const response = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath },
			"unloadable",
		);
		expect(response).toMatchObject({
			ok: false,
			error: {
				code: "invalid_input",
				message: "The configured host session storage could not be loaded.",
			},
		});
		expect(launch).not.toHaveBeenCalled();
	});
});

describe("broker lifecycle replay host-storage binding", () => {
	it("refuses same-key replay of a legacy unbound resume after restart when a host store is configured", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveManagedFileSession(root, agentDir, "legacy file host replay");
		await registerLiveHostRow(broker, { root, sessionId });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const launch = vi.fn(() => {
			throw new Error("lifecycle replay must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const key = "legacy-unbound-replay-restart";
		const input = { cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 };
		try {
			const first = await broker.handleRequest("session.resume", { ...input }, key);
			expect(first).toMatchObject({
				ok: true,
				result: { sessionId, reused: true, endpoint: { token: "legacy-host-token" } },
			});
			await broker.stop();
			process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
			const fresh = new Broker({ agentDir });
			cleanups.push(async () => {
				await fresh.stop();
			});
			setLifecycleCommandResolverForTest(fresh, launch);
			await fresh.start();
			const replayed = await fresh.handleRequest("session.resume", { ...input }, key);
			expect(replayed).toMatchObject({ ok: false, error: { code: "live_session" } });
			expect(JSON.stringify(replayed)).not.toContain("legacy-host-token");
			expect(launch).not.toHaveBeenCalled();
		} finally {
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
		}
	}, 60_000);

	it("refuses same-key replay of a provider-bound resume after restart when the provider changes", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "bound host replay");
		await registerLiveHostRow(broker, { root, sessionId, hostStorageModule: vaultModule });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const launch = vi.fn(() => {
			throw new Error("lifecycle replay must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const key = "bound-replay-restart";
		const input = { cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 };
		try {
			const first = await broker.handleRequest("session.resume", { ...input }, key);
			expect(first).toMatchObject({
				ok: true,
				result: { sessionId, reused: true, endpoint: { token: "legacy-host-token" } },
			});
			await broker.stop();
			delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			const fresh = new Broker({ agentDir });
			cleanups.push(async () => {
				await fresh.stop();
			});
			setLifecycleCommandResolverForTest(fresh, launch);
			await fresh.start();
			const replayed = await fresh.handleRequest("session.resume", { ...input }, key);
			expect(replayed).toMatchObject({ ok: false, error: { code: "live_session" } });
			expect(JSON.stringify(replayed)).not.toContain("legacy-host-token");
			expect(launch).not.toHaveBeenCalled();
		} finally {
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
		}
	}, 60_000);

	it("refuses a successful fork replay when a host session store is configured", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId: sourceSessionId, sessionPath: sourceSessionPath } = await saveThroughStore(
			root,
			agentDir,
			"fork replay source",
		);
		const forkSessionId = randomUUID();
		await registerLiveHostRow(broker, { root, sessionId: forkSessionId, hostStorageModule: vaultModule });
		const key = "fork-replay-host-store";
		const input = { cwd: root, sourceSessionId, sourceSessionPath, readinessTimeoutMs: 60_000 };
		const normalized = normalizeBrokerInput("session.fork", input);
		if (!("input" in normalized)) throw new Error("Expected normalized fork input");
		const normalizedInput = normalized.input;
		const target = createHash("sha256")
			.update(canonicalJson(lifecycleTargetForTest("session.fork", normalizedInput)))
			.digest("hex");
		const identity = await deriveIdempotencyIdentity(agentDir, "session.fork", key, target);
		const requestHash = createHash("sha256")
			.update(canonicalJson({ operation: "session.fork", input: lifecycleRequestIdentity(normalizedInput) }))
			.digest("hex");
		const response = {
			ok: true as const,
			result: {
				sessionId: forkSessionId,
				endpointGeneration: 1,
				endpointIncarnation: "a".repeat(64),
				pid: process.pid,
				endpointMtimeMs: 1,
				endpoint: { sessionId: forkSessionId, pid: process.pid, token: "legacy-host-token" },
			},
		};
		await broker.ledger.begin(identity, requestHash, {
			operationKey: `session.fork\0${key}`,
			fingerprint: lifecycleFingerprint("session.fork", normalizedInput),
		});
		await broker.ledger.transition(identity, "terminal_ok", { response });
		const launch = vi.fn(() => {
			throw new Error("fork replay refusal must not launch a replacement host");
		});
		setLifecycleCommandResolverForTest(broker, launch);
		const replayed = await broker.handleRequest("session.fork", input, key);
		expect(replayed).toMatchObject({
			ok: false,
			error: {
				code: "invalid_input",
				message: "A host-supplied session store supports create and resume, not fork.",
			},
		});
		expect(JSON.stringify(replayed)).not.toContain("legacy-host-token");
		expect(launch).not.toHaveBeenCalled();
	}, 60_000);
});

async function shutdownPublishedBroker(agentDir: string): Promise<void> {
	const discovery = await readBrokerDiscovery(agentDir);
	if (!discovery) return;
	const client = await SdkClient.connect(discovery.url, discovery.token, { timeoutMs: 2_000 });
	try {
		await client.global("broker.shutdown", {});
	} finally {
		await client.close().catch(() => undefined);
	}
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		if (discovery.pid === process.pid) {
			const current = await readBrokerDiscovery(agentDir);
			if (!current || current.ownerId !== discovery.ownerId) return;
		} else {
			const observation = observeProcessIncarnation(discovery.pid);
			if (
				observation.status === "absent" ||
				(observation.status === "present" && observation.incarnation !== discovery.incarnation)
			)
				return;
		}
		await Bun.sleep(20);
	}
	throw new Error(`Broker ${discovery.pid} did not exit after authenticated test cleanup.`);
}

describe("broker host session storage fork risk before worktree preparation", () => {
	it("allows an ordinary fork when only the target project dotenv names a host store module", async () => {
		const created = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-fork-project-dotenv-store-"));
		const root = await fs.realpath(created);
		const agentDir = path.join(root, "agent");
		const gitEnv = {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		};
		const runGit = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
				env: gitEnv,
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString();
		};
		runGit("init", "-q");
		await Bun.write(path.join(root, ".env"), `GJC_SESSION_STORAGE_MODULE=${vaultModule}\n`);
		await Bun.write(path.join(root, "README.md"), "source\n");
		runGit("add", ".env", "README.md");
		runGit("commit", "-q", "-m", "init");
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		setBrokerLaunchEnvironment(undefined);
		resetHostSessionStorageForTests();
		const broker = new Broker({ agentDir });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		try {
			await broker.start();
			const { sessionId, sessionPath } = await saveManagedFileSession(root, agentDir, "fork source");
			const resolver = vi.fn(() => {
				throw new Error("synthetic spawn stop");
			});
			setLifecycleCommandResolverForTest(broker, resolver);
			const response = await broker.handleRequest(
				"session.fork",
				{
					cwd: root,
					sourceSessionId: sessionId,
					sourceSessionPath: sessionPath,
					readinessTimeoutMs: 60_000,
				},
				"fork-project-dotenv-host-store",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(JSON.stringify(response)).not.toContain("host-supplied session store");
			expect(resolver).toHaveBeenCalled();
		} finally {
			await broker.stop().catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}, 60_000);

	it("still refuses a fork when a configured host storage provider was rejected", async () => {
		const created = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-fork-rejected-host-store-"));
		const root = await fs.realpath(created);
		const agentDir = path.join(root, "agent");
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = "1";
		setBrokerLaunchEnvironment(undefined);
		resetHostSessionStorageForTests();
		const broker = new Broker({ agentDir });
		const resolver = vi.fn(() => {
			throw new Error("synthetic spawn stop");
		});
		try {
			await broker.start();
			const { sessionId, sessionPath } = await saveManagedFileSession(root, agentDir, "fork source");
			setLifecycleCommandResolverForTest(broker, resolver);
			const response = await broker.handleRequest(
				"session.fork",
				{
					cwd: root,
					sourceSessionId: sessionId,
					sourceSessionPath: sessionPath,
					readinessTimeoutMs: 60_000,
				},
				"fork-rejected-host-store",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			expect(JSON.stringify(response)).toContain("configured host session storage could not be loaded");
			expect(resolver).not.toHaveBeenCalled();
		} finally {
			await broker.stop().catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}, 60_000);

	it("rolls back a newly created fork worktree when the child refuses before opening", async () => {
		const created = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-fork-child-refusal-worktree-"));
		const root = await fs.realpath(created);
		const agentDir = path.join(root, "agent");
		const gitEnv = {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		};
		const runGit = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
				env: gitEnv,
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString();
		};
		runGit("init", "-q");
		await Bun.write(path.join(root, "README.md"), "source\n");
		runGit("add", "README.md");
		runGit("commit", "-q", "-m", "init");
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		setBrokerLaunchEnvironment(undefined);
		resetHostSessionStorageForTests();
		const broker = new Broker({ agentDir });
		let hookPrepared = false;
		const lifecycleUrl = pathToFileURL(path.join(import.meta.dir, "../src/sdk/broker/lifecycle.ts")).href;
		const childScript = `
import { writeSessionLifecycleFailure } from ${JSON.stringify(lifecycleUrl)};
const request = JSON.parse(process.env.GJC_SDK_LIFECYCLE_REQUEST ?? "{}");
await writeSessionLifecycleFailure(
	request.stateRoot,
	request.sessionId,
	request.effectMarker,
	{
		phase: "registration",
		reason: "failed",
		message: "Host session storage module configuration was rejected during project dotenv sanitization; refusing to fall back to plaintext file storage.",
	},
	{ endpointGeneration: null, fenced: true, runtimeRemoved: true, hostStopped: true, brokerRegistrationReleased: true },
);
`;
		try {
			await broker.start();
			const { sessionId, sessionPath } = await saveManagedFileSession(root, agentDir, "fork source");
			const planned = planLaunchWorktree(root, {
				enabled: true,
				detached: false,
				name: "child-refusal-rollback",
			});
			if (!planned.enabled) throw new Error("Expected a worktree plan");
			setEnsureLaunchWorktreeForTest(undefined, async plan => {
				const args = plan.branchName
					? ["worktree", "add", "-q", "-b", plan.branchName, plan.worktreePath, plan.baseRef]
					: ["worktree", "add", "-q", "--detach", plan.worktreePath, plan.baseRef];
				const result = Bun.spawnSync(["git", ...args], {
					cwd: plan.repoRoot,
					stdout: "pipe",
					stderr: "pipe",
					env: gitEnv,
				});
				if (result.exitCode !== 0) throw new Error(`git worktree add failed: ${result.stderr.toString()}`);
				await fs.writeFile(path.join(plan.worktreePath, ".env"), `GJC_SESSION_STORAGE_MODULE=${vaultModule}\n`);
				hookPrepared = true;
				return {
					enabled: true as const,
					cwd: path.resolve(plan.worktreePath),
					created: true,
					reused: false,
					createdBranch: plan.branchName !== null,
					...(plan.branchName ? { branch: plan.branchName } : {}),
				};
			});
			setEnsureReusableNodeModulesForTest(undefined, async () => "present");
			setLifecycleCommandResolverForTest(broker, () => ({
				file: process.execPath,
				args: ["-e", childScript],
			}));
			const response = await broker.handleRequest(
				"session.fork",
				{
					cwd: root,
					sourceSessionId: sessionId,
					sourceSessionPath: sessionPath,
					worktree: { enabled: true, name: "child-refusal-rollback" },
					readinessTimeoutMs: 60_000,
				},
				"fork-child-refusal-worktree-rollback",
			);
			expect(hookPrepared).toBe(true);
			expect(response).toMatchObject({ ok: false });
			expect(JSON.stringify(response)).toContain("rejected during project dotenv sanitization");
			expect(await fs.stat(planned.worktreePath).catch(() => null)).toBeNull();
			const branches = runGit("branch", "--list", "child-refusal-rollback");
			expect(branches.trim()).toBe("");
		} finally {
			setEnsureLaunchWorktreeForTest(undefined, undefined);
			setEnsureReusableNodeModulesForTest(undefined, undefined);
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop().catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}, 60_000);
});

describe("broker host session storage configuration reuse", () => {
	it("replaces a compatible broker launched without the caller's configured module", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-reuse-"));
		const agentDir = path.join(root, "agent");
		const vault = path.join(root, "vault");
		await fs.mkdir(vault, { recursive: true });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		const previousVaultRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		process.env.GJC_TEST_VAULT_DIR = vault;
		process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
		resetHostSessionStorageForTests();
		const incumbent = new Broker({ agentDir });
		try {
			const old = await incumbent.start();
			expect(old.hostSessionStorageModule).toBeUndefined();
			expect(old.hostSessionStorageRejected).toBeUndefined();
			const env: NodeJS.ProcessEnv = {
				...process.env,
				[HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule,
			};
			delete env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			const fresh = await ensureBroker({ agentDir, env });
			expect(fresh.ownerId).not.toBe(old.ownerId);
			expect(fresh.hostSessionStorageModule).toBe(vaultModule);
			expect(fresh.hostSessionStorageIdentity).toBeString();
			expect(fresh.hostSessionStorageRejected).toBeUndefined();
			const identity = fresh.hostSessionStorageIdentity;
			const reused = await ensureBroker({ agentDir, env });
			expect(reused.ownerId).toBe(fresh.ownerId);
			expect(reused.pid).toBe(fresh.pid);
			expect(await isBrokerReusable(fresh, { specifier: vaultModule, identity, rejected: false })).toBe(true);
			// A caller whose own selection was rejected must not reuse a broker bound to a trusted provider.
			expect(await isBrokerReusable(fresh, { rejected: true })).toBe(false);
			expect(await isBrokerReusable(fresh, { specifier: `${vaultModule}.other`, identity, rejected: false })).toBe(
				false,
			);
			expect(await isBrokerReusable(old, { rejected: true })).toBe(false);
			// An unset caller has no store to read a host-stored transcript with, so it must not
			// attach to a broker launched with one; an unconfigured incumbent stays reusable.
			expect(await isBrokerReusable(fresh, { rejected: false })).toBe(false);
			expect(await isBrokerReusable(old, { rejected: false })).toBe(true);
		} finally {
			await incumbent.stop().catch(() => {});
			await shutdownPublishedBroker(agentDir).catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			if (previousVaultRoot === undefined) delete process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
			else process.env.GJC_TEST_VAULT_LOGICAL_ROOT = previousVaultRoot;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
		}
	}, 60_000);

	it("reuses a broker across equivalent file URL and absolute path host-store spellings", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-spelling-"));
		const agentDir = path.join(root, "agent");
		const vault = path.join(root, "vault");
		await fs.mkdir(vault, { recursive: true });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		const previousVaultRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		process.env.GJC_TEST_VAULT_DIR = vault;
		process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
		resetHostSessionStorageForTests();
		const incumbent = new Broker({ agentDir });
		try {
			const old = await incumbent.start();
			const fileUrl = pathToFileURL(vaultModule).href;
			const byUrl: NodeJS.ProcessEnv = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: fileUrl };
			delete byUrl.GJC_SESSION_STORAGE_MODULE_REJECTED;
			const fresh = await ensureBroker({ agentDir, env: byUrl });
			expect(fresh.ownerId).not.toBe(old.ownerId);
			expect(fresh.hostSessionStorageModule).toBe(vaultModule);
			expect(fresh.hostSessionStorageIdentity).toBeString();
			const identity = fresh.hostSessionStorageIdentity;
			const byPath: NodeJS.ProcessEnv = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule };
			delete byPath.GJC_SESSION_STORAGE_MODULE_REJECTED;
			const reused = await ensureBroker({ agentDir, env: byPath });
			expect(reused.ownerId).toBe(fresh.ownerId);
			expect(reused.pid).toBe(fresh.pid);
			expect(await isBrokerReusable(fresh, { specifier: fileUrl, identity, rejected: false })).toBe(true);
			expect(await isBrokerReusable(fresh, { specifier: vaultModule, identity, rejected: false })).toBe(true);
		} finally {
			await incumbent.stop().catch(() => {});
			await shutdownPublishedBroker(agentDir).catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			if (previousVaultRoot === undefined) delete process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
			else process.env.GJC_TEST_VAULT_LOGICAL_ROOT = previousVaultRoot;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
		}
	}, 60_000);

	it("replaces a broker whose module resolves to another effective store", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-identity-"));
		const agentDir = path.join(root, "agent");
		const vaultA = path.join(root, "vault-a");
		const vaultB = path.join(root, "vault-b");
		await fs.mkdir(vaultA, { recursive: true });
		await fs.mkdir(vaultB, { recursive: true });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		const previousVaultRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
		process.env.GJC_TEST_VAULT_DIR = vaultA;
		process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
		resetHostSessionStorageForTests();
		const incumbent = new Broker({ agentDir });
		try {
			const first = await incumbent.start();
			expect(first.hostSessionStorageModule).toBe(vaultModule);
			expect(first.hostSessionStorageIdentity).toBeString();
			const identityA = first.hostSessionStorageIdentity;
			process.env.GJC_TEST_VAULT_DIR = vaultB;
			resetHostSessionStorageForTests();
			const envB: NodeJS.ProcessEnv = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule };
			delete envB.GJC_SESSION_STORAGE_MODULE_REJECTED;
			const fresh = await ensureBroker({ agentDir, env: envB });
			expect(fresh.ownerId).not.toBe(first.ownerId);
			expect(fresh.hostSessionStorageModule).toBe(vaultModule);
			expect(fresh.hostSessionStorageIdentity).toBeString();
			expect(fresh.hostSessionStorageIdentity).not.toBe(identityA);
			expect(await isBrokerReusable(fresh, { specifier: vaultModule, identity: identityA, rejected: false })).toBe(
				false,
			);
			expect(
				await isBrokerReusable(fresh, {
					specifier: vaultModule,
					identity: fresh.hostSessionStorageIdentity,
					rejected: false,
				}),
			).toBe(true);
		} finally {
			await incumbent.stop().catch(() => {});
			await shutdownPublishedBroker(agentDir).catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			if (previousVaultRoot === undefined) delete process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
			else process.env.GJC_TEST_VAULT_LOGICAL_ROOT = previousVaultRoot;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
		}
	}, 60_000);

	it("replaces a broker whose store was cloned with its identity marker", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-clone-"));
		const agentDir = path.join(root, "agent");
		const vaultA = path.join(root, "vault-a");
		const vaultB = path.join(root, "vault-b");
		await fs.mkdir(vaultA, { recursive: true });
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		const previousVault = process.env.GJC_TEST_VAULT_DIR;
		const previousVaultRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
		process.env.GJC_TEST_VAULT_DIR = vaultA;
		process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
		resetHostSessionStorageForTests();
		const incumbent = new Broker({ agentDir });
		try {
			const first = await incumbent.start();
			expect(first.hostSessionStorageIdentity).toBeString();
			const identityA = first.hostSessionStorageIdentity;
			// A complete clone copies the marker bytes but not the marker file identity.
			await fs.cp(vaultA, vaultB, { recursive: true });
			process.env.GJC_TEST_VAULT_DIR = vaultB;
			resetHostSessionStorageForTests();
			const envB: NodeJS.ProcessEnv = { ...process.env, [HOST_SESSION_STORAGE_MODULE_ENV]: vaultModule };
			delete envB.GJC_SESSION_STORAGE_MODULE_REJECTED;
			const fresh = await ensureBroker({ agentDir, env: envB });
			expect(fresh.ownerId).not.toBe(first.ownerId);
			expect(fresh.hostSessionStorageIdentity).toBeString();
			expect(fresh.hostSessionStorageIdentity).not.toBe(identityA);
			expect(await isBrokerReusable(fresh, { specifier: vaultModule, identity: identityA, rejected: false })).toBe(
				false,
			);
		} finally {
			await incumbent.stop().catch(() => {});
			await shutdownPublishedBroker(agentDir).catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			if (previousVault === undefined) delete process.env.GJC_TEST_VAULT_DIR;
			else process.env.GJC_TEST_VAULT_DIR = previousVault;
			if (previousVaultRoot === undefined) delete process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
			else process.env.GJC_TEST_VAULT_LOGICAL_ROOT = previousVaultRoot;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
		}
	}, 60_000);

	it("does not reuse a rejected broker from an unset caller", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-rejected-"));
		const agentDir = path.join(root, "agent");
		const previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		const previousRejected = process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		setBrokerLaunchEnvironment(undefined);
		process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = "1";
		const incumbent = new Broker({ agentDir });
		try {
			const rejected = await incumbent.start();
			expect(rejected.hostSessionStorageModule).toBeUndefined();
			expect(rejected.hostSessionStorageRejected).toBe(1);
			delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			expect(await isBrokerReusable(rejected, { rejected: false })).toBe(false);
			const fresh = await ensureBroker({ agentDir });
			expect(fresh.ownerId).not.toBe(rejected.ownerId);
			expect(fresh.hostSessionStorageModule).toBeUndefined();
			expect(fresh.hostSessionStorageRejected).toBeUndefined();
		} finally {
			await incumbent.stop().catch(() => {});
			await shutdownPublishedBroker(agentDir).catch(() => {});
			if (previousModule === undefined) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
			else process.env[HOST_SESSION_STORAGE_MODULE_ENV] = previousModule;
			if (previousRejected === undefined) delete process.env.GJC_SESSION_STORAGE_MODULE_REJECTED;
			else process.env.GJC_SESSION_STORAGE_MODULE_REJECTED = previousRejected;
			resetHostSessionStorageForTests();
			await fs.rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
		}
	}, 60_000);
});

describe("broker host session storage provider configuration", () => {
	it("refuses per-session env overrides that could split host and broker stores", async () => {
		const { root, broker } = await fixture(vaultModule);
		const spawned: string[] = [];
		setLifecycleCommandResolverForTest(broker, () => {
			spawned.push("spawn");
			throw new Error("must not spawn");
		});
		const overridden = await broker.handleRequest(
			"session.create",
			{ cwd: root, env: { SESSION_STORE_ROOT: path.join(root, "other-store") } },
			"host-store-env-override",
		);
		expect(overridden).toMatchObject({ ok: false, error: { code: "invalid_input" } });
		const unset = await broker.handleRequest(
			"session.create",
			{ cwd: root, unsetEnv: ["SESSION_STORE_ROOT"] },
			"host-store-env-unset",
		);
		expect(unset).toMatchObject({ ok: false, error: { code: "invalid_input" } });
		expect(spawned).toEqual([]);
	});

	it("refuses per-session env overrides on ephemeral creates with a host store", async () => {
		const { root, broker } = await fixture(vaultModule);
		const response = await broker.handleRequest(
			"session.create",
			{
				cwd: root,
				ephemeral: true,
				env: { SESSION_STORE_ROOT: path.join(root, "other-store") },
			},
			"host-store-ephemeral-env-override",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "invalid_input" } });
	});

	it("refuses a permanent session-host command override while a host store is configured", async () => {
		const { root, broker } = await fixture(vaultModule);
		const previousCommand = process.env.GJC_SDK_SESSION_COMMAND;
		const marker = path.join(root, "override-host-spawned");
		const fixtureHost = path.join(root, "override-host.js");
		await fs.writeFile(fixtureHost, `require("fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`);
		process.env.GJC_SDK_SESSION_COMMAND = `${process.execPath} ${fixtureHost}`;
		try {
			const created = await broker.handleRequest(
				"session.create",
				{ cwd: root, readinessTimeoutMs: 10_000 },
				"host-store-command-override-create",
			);
			expect(created).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			expect(JSON.stringify(created)).toContain("session-host command override is unsupported");
			expect(await fs.stat(marker).catch(() => null)).toBeNull();
			await expect(prepareSpawnChildHostLaunchWithHostStorageProbe(broker, { cwd: root })).rejects.toThrow(
				"session-host command override is unsupported",
			);
			expect(await fs.stat(marker).catch(() => null)).toBeNull();
			const transcripts = (await fs.readdir(root, { recursive: true }))
				.map(file => file.replaceAll("\\", "/"))
				.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
			expect(transcripts).toEqual([]);
		} finally {
			if (previousCommand === undefined) delete process.env.GJC_SDK_SESSION_COMMAND;
			else process.env.GJC_SDK_SESSION_COMMAND = previousCommand;
		}
	});

	it("attaches a provider probe to broker-owned spawn launches and cleans it up", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const prepared = await prepareSpawnChildHostLaunchWithHostStorageProbe(broker, { cwd: root });
		const request = readSessionLifecycleLaunchRequest(prepared.launch.env.GJC_SDK_LIFECYCLE_REQUEST);
		expect(request.hostStorageProbeToken).toBeTruthy();
		const token = request.hostStorageProbeToken as string;
		const probePath = hostStorageProbePath(agentDir, prepared.launch.childId, token);
		const storage = await loadHostSessionStorage(undefined, { brokerVerifiedModule: vaultModule });
		expect(storage?.readTextSync(probePath)).toBe(token);
		prepared.hostStorageProbeCleanup?.();
		expect(storage?.existsSync(probePath)).toBe(false);
	});

	it("accepts empty env and unsetEnv overlays when a host store is configured", async () => {
		const { root, broker } = await fixture(vaultModule);
		const spawned: string[] = [];
		setLifecycleCommandResolverForTest(broker, () => {
			spawned.push("spawn");
			throw new Error("must not spawn");
		});
		const response = await broker.handleRequest(
			"session.create",
			{ cwd: root, env: {}, unsetEnv: [] },
			"host-store-empty-overlay",
		);
		// The empty overlays are no-ops, so validation passes and the launch reaches spawn.
		expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
		expect(spawned).toEqual(["spawn"]);
	});

	it("keeps the broker's store when the target project dotenv declares another root", async () => {
		const previousRoot = process.env.SESSION_STORE_ROOT;
		const { root, agentDir, broker } = await fixture(vaultModule, {
			async beforeBrokerStart({ root: fixtureRoot }) {
				await fs.mkdir(path.join(fixtureRoot, "broker-vault"), { recursive: true });
				process.env.SESSION_STORE_ROOT = path.join(fixtureRoot, "broker-vault");
			},
		});
		const targetVault = path.join(root, "target-vault");
		await fs.mkdir(targetVault, { recursive: true });
		cleanups.push(async () => {
			if (previousRoot === undefined) delete process.env.SESSION_STORE_ROOT;
			else process.env.SESSION_STORE_ROOT = previousRoot;
		});
		await fs.writeFile(path.join(root, ".env"), `SESSION_STORE_ROOT=${targetVault}\n`);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "broker dotenv wins");
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const listed = await broker.handleRequest(
			"session.list",
			{ cwd: root, resolveSessionId: sessionId },
			"host-store-dotenv-broker-list",
		);
		expect(listed).toMatchObject({ ok: true, result: { savedSession: { id: sessionId, path: sessionPath } } });
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"host-store-dotenv-broker-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		expect((await broker.handleRequest("session.close", { sessionId }, "host-store-dotenv-broker-close")).ok).toBe(
			true,
		);
		const targetFiles = (await fs.readdir(targetVault, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		expect(targetFiles).toEqual([]);
	}, 120_000);

	it("refuses a create whose host project dotenv points the factory at another store", async () => {
		const { root, broker } = await fixture(vaultModule);
		const otherVault = path.join(root, "project-selected-vault");
		await fs.mkdir(otherVault, { recursive: true });
		await fs.writeFile(path.join(root, ".env"), `SESSION_STORE_ROOT=${otherVault}\n`);
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		try {
			const response = await broker.handleRequest(
				"session.create",
				{ cwd: root, readinessTimeoutMs: 10_000 },
				"host-store-project-dotenv-split",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(JSON.stringify(response)).toContain("does not resolve to the broker's store");
			const otherFiles = (await fs.readdir(otherVault, { recursive: true })).filter(file => file.endsWith(".jsonl"));
			expect(otherFiles).toEqual([]);
		} finally {
			await fs.rm(path.join(root, ".env"), { force: true });
		}
	}, 120_000);
});
