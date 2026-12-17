/**
 * A broker-launched session host builds its transcript store from the module named by
 * `GJC_SESSION_STORAGE_MODULE`, so an SDK host can own transcript storage across the process
 * boundary. These tests drive the real lifecycle entry point (`openLifecycleSessionManager`) for
 * create and resume and assert every write and read goes through the supplied store.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { openLifecycleSessionManager } from "../src/commands/sdk";
import { deriveLifecycleDeadlines, type SessionLifecycleLaunchRequest } from "../src/sdk/broker/lifecycle";
import { HOST_SESSION_STORAGE_MODULE_ENV } from "../src/session/host-session-storage";
import { HOST_STORE_KEY, type RecordingStorage } from "./fixtures/host-session-storage-module";

const moduleFile = path.join(import.meta.dir, "fixtures", "host-session-storage-module.ts");

describe("lifecycle host with a host-supplied session store", () => {
	let root: string;
	let previousModule: string | undefined;
	let previousSessionId: string | undefined;
	let previousMarker: string | undefined;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-store-"));
		previousModule = process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		previousSessionId = process.env.GJC_SESSION_ID;
		previousMarker = process.env.GJC_LIFECYCLE_REQUEST_ID;
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
		process.env.GJC_SESSION_ID = "host-store-fixture";
		process.env.GJC_LIFECYCLE_REQUEST_ID = "host-store-marker";
		(globalThis as unknown as Record<symbol, unknown>)[HOST_STORE_KEY] = undefined;
	});

	afterEach(async () => {
		const restore = (name: string, value: string | undefined) => {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		};
		restore(HOST_SESSION_STORAGE_MODULE_ENV, previousModule);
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

		store().readPaths.clear();
		const resumed = await openLifecycleSessionManager(
			request("session.resume", { sessionId, sessionPath: sessionFile }),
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
});
