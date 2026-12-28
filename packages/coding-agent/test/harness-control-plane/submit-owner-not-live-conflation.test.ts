import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { appendEvent, controlSocketPath, sessionPaths } from "../../src/harness-control-plane/storage";
import { createHarnessCliEnv, type HarnessCliEnv } from "./cli-workspace-env";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const DEAD_PID = 2_147_483_646;

interface SubmitHarnessResponse {
	evidence: {
		handle: { sessionId: string };
		reason: string;
		ownerExit: { reason: string };
	};
}

let root: string;
let workspace: string;
let cliEnv: HarnessCliEnv;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(tmpdir(), "harness-submit-root-"));
	workspace = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "harness-submit-ws-")));
	cliEnv = createHarnessCliEnv(repoRoot);
});

afterEach(async () => {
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
	return { code: proc.exitCode ?? 0, json: json as SubmitHarnessResponse, raw };
}

function startSession(): string {
	const started = runHarness(["start", "--input", JSON.stringify({ harness: "gajae-code", workspace })]);
	expect(started.code).toBe(0);
	return started.json.evidence.handle.sessionId;
}

async function writeLease(
	sessionId: string,
	overrides: { pid: number; expiresAt: string; endpoint: string },
): Promise<void> {
	const now = Date.now();
	const lease = {
		ownerId: "owner-live",
		sessionId,
		pid: overrides.pid,
		leaseTokenHash: "0".repeat(64),
		endpoint: { kind: "unix-socket" as const, path: overrides.endpoint },
		eventsPath: sessionPaths(root, sessionId).events,
		heartbeatAt: new Date(now).toISOString(),
		expiresAt: overrides.expiresAt,
		leaseEpoch: 1,
		writer: { ownerId: "owner-live", leaseEpoch: 1 },
	};
	await fs.writeFile(sessionPaths(root, sessionId).lease, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
}

function submit(sessionId: string) {
	return runHarness(["submit", "--session", sessionId, "--input", JSON.stringify({ prompt: "go" })]);
}

describe("submit distinct owner failure codes", () => {
	it("reports owner-not-started when no owner exists for the session", () => {
		const sessionId = startSession();
		const res = submit(sessionId);
		expect(res.code).toBe(1);
		expect(res.json.evidence.reason).toBe("owner-not-started");
	});

	it("reports owner-startup-failed when the owner died before the first prompt", async () => {
		const sessionId = startSession();
		await appendEvent(root, sessionId, {
			eventId: "evt-owner-started",
			cursor: 1,
			createdAt: "2026-06-03T00:00:01.000Z",
			severity: "info",
			kind: "owner_started",
			state: { sessionId, lifecycle: "started", harness: "gajae-code", ownerLive: true, blockers: [] },
			evidence: { ownerId: "owner-dead", leaseEpoch: 1 },
			nextAllowedActions: [],
			writer: { ownerId: "owner-dead", leaseEpoch: 1 },
		});
		await writeLease(sessionId, {
			pid: DEAD_PID,
			expiresAt: new Date(Date.now() + 30_000).toISOString(),
			endpoint: path.join(tmpdir(), "dead-owner.sock"),
		});
		const res = submit(sessionId);
		expect(res.code).toBe(1);
		expect(res.json.evidence.reason).toBe("owner-startup-failed");
		expect(res.json.evidence.ownerExit.reason).toBe("owner-died-before-first-prompt");
	});

	it("reports owner-lease-expired for an expired live lease", async () => {
		const sessionId = startSession();
		await writeLease(sessionId, {
			pid: process.pid,
			expiresAt: new Date(Date.now() - 30_000).toISOString(),
			endpoint: controlSocketPath(root, sessionId),
		});
		const res = submit(sessionId);
		expect(res.code).toBe(1);
		expect(res.json.evidence.reason).toBe("owner-lease-expired");
	});

	it("reports owner-socket-unreachable for a live lease with no reachable endpoint", async () => {
		const sessionId = startSession();
		await writeLease(sessionId, {
			pid: process.pid,
			expiresAt: new Date(Date.now() + 30_000).toISOString(),
			endpoint: controlSocketPath(root, sessionId),
		});
		await fs.rm(controlSocketPath(root, sessionId), { force: true });
		const res = submit(sessionId);
		expect(res.code).toBe(1);
		expect(res.json.evidence.reason).toBe("owner-socket-unreachable");
	});
});
