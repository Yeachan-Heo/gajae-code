/**
 * A broker-launched session host builds its transcript store from the module named by
 * `GJC_SESSION_STORAGE_MODULE`, so an SDK host can own transcript storage across the process
 * boundary. These tests drive the real lifecycle entry point (`openLifecycleSessionManager`) for
 * create and resume and assert every write and read goes through the supplied store.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HOST_SESSION_STORAGE_MODULE_REJECTED_ENV } from "@gajae-code/utils/env";
import { CONFINE_LIFECYCLE_HOST_ERROR, openLifecycleSessionManager } from "../src/commands/sdk";
import { Settings } from "../src/config/settings";
import {
	deriveLifecycleDeadlines,
	type SessionLifecycleLaunchRequest,
	type SessionLifecycleTranscriptIdentity,
} from "../src/sdk/broker/lifecycle";
import {
	HOST_SESSION_STORAGE_MODULE_ENV,
	hostStorageProbePath,
	loadHostSessionStorage,
	resetHostSessionStorageForTests,
} from "../src/session/host-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { HOST_STORE_KEY, type RecordingStorage } from "./fixtures/host-session-storage-module";

const moduleFile = path.join(import.meta.dir, "fixtures", "host-session-storage-module.ts");
const missingSnapshotModuleFile = path.join(
	import.meta.dir,
	"fixtures",
	"host-session-storage-missing-snapshot-module.ts",
);
const missingPrefixModuleFile = path.join(import.meta.dir, "fixtures", "host-session-storage-missing-prefix-module.ts");
const missingVerifiedDeleteModuleFile = path.join(
	import.meta.dir,
	"fixtures",
	"host-session-storage-missing-verified-delete-module.ts",
);
const missingCaptureModuleFile = path.join(
	import.meta.dir,
	"fixtures",
	"host-session-storage-missing-capture-module.ts",
);

describe("lifecycle host with a host-supplied session store", () => {
	let root: string;
	let previousModule: string | undefined;
	let previousSessionId: string | undefined;
	let previousMarker: string | undefined;
	let previousRejectedModule: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-store-"));
		previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		previousRejectedModule = process.env[HOST_SESSION_STORAGE_MODULE_REJECTED_ENV];
		previousSessionId = process.env.GJC_SESSION_ID;
		previousMarker = process.env.GJC_LIFECYCLE_REQUEST_ID;
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
		process.env.GJC_SESSION_ID = "host-store-fixture";
		process.env.GJC_LIFECYCLE_REQUEST_ID = "host-store-marker";
		resetHostSessionStorageForTests();
		(globalThis as unknown as Record<symbol, unknown>)[HOST_STORE_KEY] = undefined;
	});

	afterEach(async () => {
		const restore = (name: string, value: string | undefined) => {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		};
		restore(HOST_SESSION_STORAGE_MODULE_ENV, previousModule);
		restore(HOST_SESSION_STORAGE_MODULE_REJECTED_ENV, previousRejectedModule);
		restore("GJC_SESSION_ID", previousSessionId);
		restore("GJC_LIFECYCLE_REQUEST_ID", previousMarker);
		await fs.rm(root, { recursive: true, force: true });
	});

	function request(
		operation: "session.create" | "session.resume" | "session.fork",
		extra: Partial<SessionLifecycleLaunchRequest> = {},
	): SessionLifecycleLaunchRequest {
		return {
			operation,
			sessionId: "host-store-fixture",
			cwd: root,
			stateRoot: path.join(root, ".gjc", "state"),
			effectMarker: "host-store-marker",
			...deriveLifecycleDeadlines(Date.now(), 30_000),
			...extra,
		} as SessionLifecycleLaunchRequest;
	}

	const store = () => (globalThis as unknown as Record<symbol, RecordingStorage>)[HOST_STORE_KEY];

	async function admittedIdentity(sessionFile: string): Promise<SessionLifecycleTranscriptIdentity> {
		const inspected = await SessionManager.inspectSessionTailReadOnly(sessionFile, store());
		if (inspected.kind === "error") throw new Error("Expected an inspectable host-store transcript");
		return {
			dev: inspected.identity.dev.toString(),
			ino: inspected.identity.ino.toString(),
			size: inspected.identity.size,
			mtimeMs: inspected.identity.mtimeMs,
			mtimeNs: inspected.identity.mtimeNs.toString(),
			sha256: inspected.identity.sha256,
		};
	}

	it("creates and resumes a session entirely through the supplied store", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		manager.appendMessage({ role: "user", content: "sealed hello", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "sealed reply" }],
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
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();

		expect(store().existsSync(sessionFile)).toBe(true);
		expect(store().readTextSync(sessionFile)).toContain("sealed hello");
		const onDisk = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		expect(onDisk).toEqual([]);

		const sessionIdentity = await admittedIdentity(sessionFile);
		store().readPaths.clear();
		const resumed = await openLifecycleSessionManager(
			request("session.resume", { sessionId, sessionPath: sessionFile, sessionIdentity }),
			root,
			agentDir,
		);
		if (!resumed.sessionManager) throw new Error("Expected resume to open through the host store");
		try {
			expect(store().readPaths.has(sessionFile)).toBe(true);
			const text = JSON.stringify(resumed.sessionManager.getEntries());
			expect(text).toContain("sealed hello");
			expect(text).toContain("sealed reply");
		} finally {
			await resumed.sessionManager.close();
		}
	});

	it("resumes through the host store when a stale confined file shares the transcript path", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		manager.appendMessage({ role: "user", content: "host transcript wins", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();
		expect(store().existsSync(sessionFile)).toBe(true);

		await fs.mkdir(path.dirname(sessionFile), { recursive: true });
		await fs.writeFile(
			sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 6,
				id: "stale-confined",
				timestamp: new Date().toISOString(),
				cwd: root,
				filesystemScope: "cwd",
			})}\n`,
		);
		expect(await SessionManager.isConfinedTranscriptHeader(sessionFile)).toBe(true);

		const sessionIdentity = await admittedIdentity(sessionFile);
		store().readPaths.clear();
		const resumed = await openLifecycleSessionManager(
			request("session.resume", { sessionId, sessionPath: sessionFile, sessionIdentity }),
			root,
			agentDir,
		);
		if (!resumed.sessionManager) throw new Error("Expected resume to open through the host store");
		try {
			expect(store().readPaths.has(sessionFile)).toBe(true);
			expect(JSON.stringify(resumed.sessionManager.getEntries())).toContain("host transcript wins");
		} finally {
			await resumed.sessionManager.close();
		}
	});

	it("refuses a confined transcript stored in the host store", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();

		store().writeTextSync(
			sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 6,
				id: sessionId,
				timestamp: new Date().toISOString(),
				cwd: root,
				filesystemScope: "cwd",
			})}\n`,
		);
		await expect(
			openLifecycleSessionManager(
				request("session.resume", { sessionId, sessionPath: sessionFile }),
				root,
				agentDir,
			),
		).rejects.toThrow(CONFINE_LIFECYCLE_HOST_ERROR);
	});

	it("refuses a confined host-store transcript before loading settings when metadata reads fail", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();

		store().writeTextSync(
			sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 6,
				id: sessionId,
				timestamp: new Date().toISOString(),
				cwd: root,
				filesystemScope: "cwd",
			})}\n`,
		);
		const loadForScope = spyOn(Settings, "loadForScope");
		try {
			for (const method of ["readTextPrefix", "statSync"] as const) {
				const storage = store();
				const record = storage as unknown as Record<string, unknown>;
				const original = record[method];
				record[method] = () => {
					throw new Error(`host store ${method} denied`);
				};
				try {
					await expect(
						openLifecycleSessionManager(
							request("session.resume", { sessionId, sessionPath: sessionFile }),
							root,
							agentDir,
						),
					).rejects.toThrow(CONFINE_LIFECYCLE_HOST_ERROR);
					expect(loadForScope).not.toHaveBeenCalled();
				} finally {
					record[method] = original;
				}
			}
		} finally {
			loadForScope.mockRestore();
		}
	});

	it("opens through the host store only after reading the broker's provider probe", async () => {
		const agentDir = path.join(root, "agent");
		const token = "broker-probe-token";
		const probePath = hostStorageProbePath(agentDir, "host-store-fixture", token);
		const storage = await loadHostSessionStorage(undefined, { brokerVerifiedModule: moduleFile });
		if (!storage) throw new Error("Expected the host store to load");
		storage.writeTextSync(probePath, token);
		const created = await openLifecycleSessionManager(
			request("session.create", {
				hostSessionStorageModule: moduleFile,
				hostStorageProbeToken: token,
			}),
			root,
			agentDir,
		);
		expect(created.sessionManager).toBeDefined();
		await created.sessionManager?.close();
	});

	it("refuses a host store that cannot read the broker's provider probe", async () => {
		const agentDir = path.join(root, "agent");
		await expect(
			openLifecycleSessionManager(
				request("session.create", {
					hostSessionStorageModule: moduleFile,
					hostStorageProbeToken: "missing-broker-probe-token",
				}),
				root,
				agentDir,
			),
		).rejects.toThrow("does not resolve to the broker's store");
	});

	it("refuses non-ephemeral creation when a configured module was scrubbed, without selecting file storage", async () => {
		const agentDir = path.join(root, "agent");
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		process.env[HOST_SESSION_STORAGE_MODULE_REJECTED_ENV] = "1";
		await expect(openLifecycleSessionManager(request("session.create"), root, agentDir)).rejects.toThrow(
			"rejected during project dotenv sanitization",
		);
		const onDisk = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		expect(onDisk).toEqual([]);
		const ephemeral = await openLifecycleSessionManager(
			request("session.create", { ephemeral: true }),
			root,
			agentDir,
		);
		expect(ephemeral.sessionManager).toBeDefined();
		await ephemeral.sessionManager?.close();
	});

	it("refuses to resume when the host-store transcript changed after broker admission", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		manager.appendMessage({ role: "user", content: "sealed hello", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "sealed reply" }],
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
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();

		const sessionIdentity = await admittedIdentity(sessionFile);
		const stored = store().readTextSync(sessionFile);
		store().writeTextSync(sessionFile, stored.replace("sealed hello", "replaced hello"));

		await expect(
			openLifecycleSessionManager(
				request("session.resume", { sessionId, sessionPath: sessionFile, sessionIdentity }),
				root,
				agentDir,
			),
		).rejects.toThrow("Lifecycle saved session authority changed before the session host consumed it.");
	});

	it("rejects a host-store resume whose admitted inode changed while bytes and digest stayed equal", async () => {
		const agentDir = path.join(root, "agent");
		const created = await openLifecycleSessionManager(request("session.create"), root, agentDir);
		const manager = created.sessionManager;
		if (!manager) throw new Error("Expected the host store to produce a session manager");
		manager.appendMessage({ role: "user", content: "sealed hello", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "sealed reply" }],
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
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		const sessionId = manager.getSessionId();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await manager.close();

		const sessionIdentity = await admittedIdentity(sessionFile);
		const tamperedIdentity = {
			...sessionIdentity,
			ino: (BigInt(sessionIdentity.ino) + 1n).toString(),
		};
		await expect(
			openLifecycleSessionManager(
				request("session.resume", {
					sessionId,
					sessionPath: sessionFile,
					sessionIdentity: tamperedIdentity,
				}),
				root,
				agentDir,
			),
		).rejects.toThrow("Lifecycle saved session authority changed before the session host consumed it.");
	});

	it("keeps a target project's dotenv from downgrading a broker-verified host store", async () => {
		const agentDir = path.join(root, "agent");
		await fs.writeFile(path.join(root, ".env"), `${HOST_SESSION_STORAGE_MODULE_ENV}=${moduleFile}\n`);
		const previousCwd = process.cwd();
		process.chdir(root);
		try {
			await expect(openLifecycleSessionManager(request("session.create"), root, agentDir)).rejects.toThrow(
				/provenance/,
			);
			const created = await openLifecycleSessionManager(
				request("session.create", { hostSessionStorageModule: moduleFile }),
				root,
				agentDir,
			);
			const manager = created.sessionManager;
			if (!manager) throw new Error("Expected the host store to produce a session manager");
			manager.appendMessage({ role: "user", content: "verified provenance", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected a persisted session file");
			await manager.close();
			expect(store().existsSync(sessionFile)).toBe(true);
			expect(store().readTextSync(sessionFile)).toContain("verified provenance");
			const onDisk = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
			expect(onDisk).toEqual([]);
		} finally {
			process.chdir(previousCwd);
		}
	});

	it("refuses to fork through a host store and never falls back to files", async () => {
		await expect(
			openLifecycleSessionManager(
				request("session.fork", { sourceSessionId: "src", sourceSessionPath: path.join(root, "src.jsonl") }),
				root,
				path.join(root, "agent"),
			),
		).rejects.toThrow("host-supplied session store supports create and resume");
	});

	it("fails closed when the named module cannot be loaded", async () => {
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = path.join(root, "missing-module.ts");
		await expect(
			openLifecycleSessionManager(request("session.create"), root, path.join(root, "agent")),
		).rejects.toThrow();
	});

	it("rejects a host store without the required exact snapshot capability", async () => {
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = missingSnapshotModuleFile;
		resetHostSessionStorageForTests();
		await expect(
			openLifecycleSessionManager(request("session.create"), root, path.join(root, "agent")),
		).rejects.toThrow("Host session storage module");
		const onDisk = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		expect(onDisk).toEqual([]);
	});

	it("rejects a host store missing an inherited required reader method", async () => {
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = missingPrefixModuleFile;
		resetHostSessionStorageForTests();
		await expect(
			openLifecycleSessionManager(request("session.create"), root, path.join(root, "agent")),
		).rejects.toThrow("without readTextPrefix()");
	});

	it("rejects host stores without verified-deletion capabilities at admission", async () => {
		for (const [moduleFile, method] of [
			[missingVerifiedDeleteModuleFile, "deleteSessionVerified"],
			[missingCaptureModuleFile, "captureVerifiedDeleteArtifactsSync"],
		] as const) {
			process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
			resetHostSessionStorageForTests();
			await expect(
				openLifecycleSessionManager(request("session.create"), root, path.join(root, "agent")),
			).rejects.toThrow(`without ${method}()`);
		}
		const onDisk = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith(".jsonl"));
		expect(onDisk).toEqual([]);
	});
});
