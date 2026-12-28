import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	appendEvent,
	controlSocketPath,
	readReceiptIndex,
	readSessionState,
	sessionPaths,
	writeSessionState,
} from "../../src/harness-control-plane/storage";
import { createHarnessCliEnv, type HarnessCliEnv } from "./cli-workspace-env";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");

interface EndpointHarnessResponse {
	ok: boolean;
	state: { lifecycle: string; blockers: string[] };
	evidence: {
		handle: { sessionId: string };
		accepted: boolean;
		reason: string;
		ownerVanished?: string;
		pending: boolean;
		ownerExit: { terminal: boolean };
		restoredOwner?: unknown;
		restoreAttempt?: unknown;
		vanishReceiptId?: string;
	};
}

let root: string;
let workspace: string;
let cliEnv: HarnessCliEnv;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(tmpdir(), "harness-endpoint-root-"));
	workspace = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "harness-endpoint-ws-")));
	cliEnv = createHarnessCliEnv(repoRoot);
});

afterEach(async () => {
	await fs.chmod(path.join(tmpdir(), "unused"), 0o700).catch(() => undefined);
	cliEnv.cleanup();
	await fs.rm(root, { recursive: true, force: true });
	await fs.rm(workspace, { recursive: true, force: true });
});

function runHarness(args: string[]) {
	const proc = Bun.spawnSync(["bun", cliEntry, "harness", ...args], {
		cwd: workspace,
		env: { ...cliEnv.env, GJC_HARNESS_STATE_ROOT: root },
		stdout: "pipe",
		stderr: "pipe",
	});
	const raw = proc.stdout.toString().trim();
	let json: unknown = null;
	try {
		json = JSON.parse(raw);
	} catch {
		// assertion surfaces raw output
	}
	return { code: proc.exitCode ?? 0, json: json as EndpointHarnessResponse, raw };
}

function gitInit(dir: string): void {
	const run = (args: string[]): void => {
		const result = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
	};
	run(["init"]);
	run(["config", "user.email", "test@example.com"]);
	run(["config", "user.name", "Test"]);
	run(["commit", "--allow-empty", "-m", "init"]);
}

async function seedObservingActivity(sessionId: string): Promise<void> {
	const state = await readSessionState(root, sessionId);
	if (!state) throw new Error("missing seeded state");
	state.lifecycle = "observing";
	state.updatedAt = "2026-06-03T00:00:00.000Z";
	await writeSessionState(root, state);
	for (const [cursor, signal] of [
		[1, "prompt-accepted"],
		[2, "tool-call"],
		[3, "streaming"],
	] as const) {
		await appendEvent(root, sessionId, {
			eventId: `evt-${signal}`,
			cursor,
			createdAt: `2026-06-03T00:00:0${cursor}.000Z`,
			severity: "info",
			kind: `rpc_${signal.replaceAll("-", "_")}`,
			state: { sessionId, lifecycle: "observing", harness: "gajae-code", ownerLive: true, blockers: [] },
			evidence: { signal },
			nextAllowedActions: [],
			writer: { ownerId: "owner-live", leaseEpoch: 1 },
		});
	}
}

async function listenPermissionDeniedSocket(socketPath: string): Promise<net.Server> {
	await fs.mkdir(path.dirname(socketPath), { recursive: true });
	const server = net.createServer(() => {});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(socketPath, () => listening.resolve());
	await listening.promise;
	await fs.chmod(socketPath, 0o000);
	return server;
}

async function closeServer(server: net.Server): Promise<void> {
	const closed = Promise.withResolvers<void>();
	server.close(() => closed.resolve());
	await closed.promise;
}

async function writeLiveLease(sessionId: string, endpointPath: string): Promise<void> {
	const now = Date.now();
	const lease = {
		ownerId: "owner-live",
		sessionId,
		pid: process.pid,
		leaseTokenHash: "0".repeat(64),
		endpoint: { kind: "unix-socket" as const, path: endpointPath },
		eventsPath: sessionPaths(root, sessionId).events,
		heartbeatAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 30_000).toISOString(),
		leaseEpoch: 1,
		writer: { ownerId: "owner-live", leaseEpoch: 1 },
	};
	await fs.writeFile(sessionPaths(root, sessionId).lease, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
}

describe("endpoint-unreachable reason propagation", () => {
	it("surfaces owner-socket-permission-denied instead of generic owner-not-live", async () => {
		const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
		expect(started.code).toBe(0);
		const sessionId = started.json.evidence.handle.sessionId;
		const socketPath = controlSocketPath(root, sessionId);
		const server = await listenPermissionDeniedSocket(socketPath);
		try {
			await writeLiveLease(sessionId, socketPath);

			const res = runHarness(["submit", "--session", sessionId, "--input", JSON.stringify({ prompt: "go" })]);
			expect(res.code).toBe(1);
			expect(res.json.ok).toBe(false);
			expect(res.json.evidence.accepted).toBe(false);
			expect(res.json.evidence.reason).toBe("owner-socket-permission-denied");
		} finally {
			await fs.chmod(socketPath, 0o600).catch(() => undefined);
			await closeServer(server);
		}
	});

	it("observe suppresses vanished-owner blockers for a live lease during a socket permission failure", async () => {
		const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
		expect(started.code).toBe(0);
		const sessionId = started.json.evidence.handle.sessionId;
		await seedObservingActivity(sessionId);
		const socketPath = controlSocketPath(root, sessionId);
		const server = await listenPermissionDeniedSocket(socketPath);
		try {
			await writeLiveLease(sessionId, socketPath);

			const res = runHarness(["observe", "--session", sessionId]);
			expect(res.code).toBe(0);
			expect(res.json.state.lifecycle).toBe("observing");
			expect(res.json.state.blockers.filter(blocker => blocker.startsWith("owner-vanished:"))).toEqual([]);
			expect(res.json.evidence.reason).toBe("owner-socket-permission-denied");
			expect(res.json.evidence.ownerVanished).toBeUndefined();

			const persisted = await readSessionState(root, sessionId);
			expect(persisted?.lifecycle).toBe("observing");
			expect(persisted?.blockers.filter(blocker => blocker.startsWith("owner-vanished:"))).toEqual([]);
		} finally {
			await fs.chmod(socketPath, 0o600).catch(() => undefined);
			await closeServer(server);
		}
	});

	it("submit suppresses vanished-owner blockers for a live lease during a socket permission failure", async () => {
		const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
		expect(started.code).toBe(0);
		const sessionId = started.json.evidence.handle.sessionId;
		await seedObservingActivity(sessionId);
		const socketPath = controlSocketPath(root, sessionId);
		const server = await listenPermissionDeniedSocket(socketPath);
		try {
			await writeLiveLease(sessionId, socketPath);

			const res = runHarness(["submit", "--session", sessionId, "--input", JSON.stringify({ prompt: "go" })]);
			expect(res.code).toBe(1);
			expect(res.json.ok).toBe(false);
			expect(res.json.evidence.accepted).toBe(false);
			expect(res.json.evidence.reason).toBe("owner-socket-permission-denied");
			expect(res.json.state.lifecycle).toBe("observing");
			expect(res.json.state.blockers.filter(blocker => blocker.startsWith("owner-vanished:"))).toEqual([]);

			const persisted = await readSessionState(root, sessionId);
			expect(persisted?.lifecycle).toBe("observing");
			expect(persisted?.blockers.filter(blocker => blocker.startsWith("owner-vanished:"))).toEqual([]);
		} finally {
			await fs.chmod(socketPath, 0o600).catch(() => undefined);
			await closeServer(server);
		}
	});

	it("observe does not complete a live lease with a prior completed terminal during a socket permission failure", async () => {
		gitInit(workspace);
		const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
		expect(started.code).toBe(0);
		const sessionId = started.json.evidence.handle.sessionId;
		await seedObservingActivity(sessionId);
		await appendEvent(root, sessionId, {
			eventId: "evt-completed",
			cursor: 4,
			createdAt: "2026-06-03T00:00:04.000Z",
			severity: "info",
			kind: "rpc_agent_completed",
			state: { sessionId, lifecycle: "finalizing", harness: "gajae-code", ownerLive: true, blockers: [] },
			evidence: { signal: "completed", outcome: "completed" },
			nextAllowedActions: [],
			writer: { ownerId: "owner-live", leaseEpoch: 1 },
		});
		const socketPath = controlSocketPath(root, sessionId);
		const server = await listenPermissionDeniedSocket(socketPath);
		try {
			await writeLiveLease(sessionId, socketPath);

			const res = runHarness(["observe", "--session", sessionId]);
			expect(res.code).toBe(0);
			expect(res.json.state.lifecycle).toBe("observing");
			expect(res.json.state.blockers).toEqual([]);
			expect(res.json.evidence.reason).toBe("owner-socket-permission-denied");

			const persisted = await readSessionState(root, sessionId);
			expect(persisted?.lifecycle).toBe("observing");
			expect(persisted?.blockers).toEqual([]);
		} finally {
			await fs.chmod(socketPath, 0o600).catch(() => undefined);
			await closeServer(server);
		}
	});

	it("recover refuses a live endpoint-unreachable owner without persisting a vanish receipt", async () => {
		gitInit(workspace);
		const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
		expect(started.code).toBe(0);
		const sessionId = started.json.evidence.handle.sessionId;
		await seedObservingActivity(sessionId);
		const before = await readSessionState(root, sessionId);
		const socketPath = controlSocketPath(root, sessionId);
		const server = await listenPermissionDeniedSocket(socketPath);
		try {
			await writeLiveLease(sessionId, socketPath);

			const res = runHarness(["recover", "--session", sessionId]);
			expect(res.code).toBe(1);
			expect(res.json.ok).toBe(false);
			expect(res.json.evidence.reason).toBe("owner-socket-permission-denied");
			expect(res.json.evidence.pending).toBe(false);
			expect(res.json.evidence.ownerExit.terminal).toBe(false);
			expect(res.json.evidence.restoredOwner).toBeUndefined();
			expect(res.json.evidence.restoreAttempt).toBeUndefined();
			expect(res.json.evidence.vanishReceiptId).toBeUndefined();
			expect(res.json.state.lifecycle).toBe("observing");
			expect(res.json.state.blockers).toEqual([]);

			const persisted = await readSessionState(root, sessionId);
			expect(persisted?.lifecycle).toBe("observing");
			expect(persisted?.updatedAt).toBe(before?.updatedAt);
			expect(await readReceiptIndex(root, sessionId)).toEqual([]);
		} finally {
			await fs.chmod(socketPath, 0o600).catch(() => undefined);
			await closeServer(server);
		}
	});
});
