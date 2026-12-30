import { afterEach, expect, it, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLockAcquireStatus, FileLockProbeState } from "@gajae-code/natives";
import {
	checkSessionHandover,
	handOverSession,
	type ResolvedSessionOwnership,
	resolveSessionOwnership,
	type SessionHandoverCheck,
	type SessionHandoverOutcome,
	type SessionHandoverTarget,
	type SessionHandoverWaitOptions,
	SessionHeldError,
	type SessionOwnerClaim,
	type SessionOwnershipDecision,
	sessionOwnerHolderPhrase,
	setSessionOwnershipNoticeSink,
} from "../src/sdk";
import { resetSessionOwnershipForTests, SessionOwnershipTestHooks } from "../src/session/session-ownership";

const supported = process.platform === "linux" || process.platform === "darwin";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		while (cleanups.length) await cleanups.pop()?.();
	} finally {
		delete SessionOwnershipTestHooks.lockBackend;
		delete SessionOwnershipTestHooks.mode;
		// Throws when a claim leaked, so a missed release fails the test that leaked it.
		resetSessionOwnershipForTests();
	}
});

async function tempAgentDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-ownership-api-")));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

test("resolveSessionOwnership resolves an explicit surface and mode, or exempt", () => {
	const decision: SessionOwnershipDecision = { surface: "app", mode: "observe" };
	const resolved: ResolvedSessionOwnership = resolveSessionOwnership(decision);
	expect(resolved).toEqual({ surface: "app", mode: "observe" });
	expect(resolveSessionOwnership("exempt")).toBe("exempt");
	const defaulted = resolveSessionOwnership();
	expect(defaulted).not.toBe("exempt");
	if (defaulted !== "exempt") {
		expect(defaulted.surface).toBeString();
		expect(["enforce", "observe", "off"]).toContain(defaulted.mode);
	}
});

test("sessionOwnerHolderPhrase names a holder and never echoes malformed text", () => {
	expect(sessionOwnerHolderPhrase({ surface: "app", pid: 4242 })).toBe("the Gajae Code app (pid 4242)");
	expect(sessionOwnerHolderPhrase({ surface: "terminal", pid: 7, host: "build-box" })).toBe(
		"a gjc process on build-box (pid 7)",
	);
	expect(sessionOwnerHolderPhrase({ surface: "bogus" as never, pid: 1 })).toBe("another gjc process");
	expect(sessionOwnerHolderPhrase({ surface: "app", pid: 0 })).toBe("another gjc process");
	expect(sessionOwnerHolderPhrase(undefined)).toBe("another gjc process");
});

test("checkSessionHandover offers no target for a non-host holder and stops when cancelled", async () => {
	const agentDir = await tempAgentDir();
	const options: SessionHandoverWaitOptions = { signal: AbortSignal.abort() };
	const terminalError = new SessionHeldError("sdk-ownership-check", { surface: "terminal", pid: process.pid });
	const check: SessionHandoverCheck = await checkSessionHandover(terminalError, agentDir, options);
	expect(check.error).toBe(terminalError);
	const target: SessionHandoverTarget | undefined = check.target;
	expect(target).toBeUndefined();

	const hostError = new SessionHeldError("sdk-ownership-check", { surface: "sdk-host", pid: 424242 });
	const hostCheck = await checkSessionHandover(hostError, agentDir, options);
	expect(hostCheck.error).toBe(hostError);
	expect(hostCheck.target).toBeUndefined();
});

it.if(supported)("handOverSession claims an unheld session for the resolved ownership", async () => {
	SessionOwnershipTestHooks.mode = "enforce";
	const agentDir = await tempAgentDir();
	const sessionId = `sdk-ownership-claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const ownership = resolveSessionOwnership({ surface: "app", mode: "enforce" });
	const outcome: SessionHandoverOutcome = await handOverSession(
		new SessionHeldError(sessionId, { surface: "terminal", pid: process.pid }),
		agentDir,
		ownership,
	);
	expect(outcome.kind).toBe("closed");
	if (outcome.kind !== "closed") return;
	const claim: SessionOwnerClaim | undefined = outcome.claim;
	try {
		expect(claim).toMatchObject({ sessionId, surface: "app", released: false });
	} finally {
		claim?.release();
	}
	expect(claim?.released).toBe(true);
});

test("setSessionOwnershipNoticeSink receives the once-per-process fail-open notice", async () => {
	SessionOwnershipTestHooks.mode = "enforce";
	const agentDir = await tempAgentDir();
	const shown: string[] = [];
	setSessionOwnershipNoticeSink(message => shown.push(message));
	SessionOwnershipTestHooks.lockBackend = {
		tryAcquire: async () => ({ status: FileLockAcquireStatus.Unavailable, code: "ENOLCK" }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	};
	const ownership: ResolvedSessionOwnership = resolveSessionOwnership({ surface: "app", mode: "enforce" });
	const error = new SessionHeldError("sdk-ownership-notice", { surface: "terminal", pid: process.pid });
	const first = await handOverSession(error, agentDir, ownership);
	expect(first).toEqual({ kind: "closed", claim: undefined });
	expect(shown).toHaveLength(1);
	expect(shown[0]).toContain("Sessions open as before.");
	await handOverSession(error, agentDir, ownership);
	expect(shown).toHaveLength(1);
});

test("a throwing fail-open notice sink does not refuse a claim, is called once, and leaks nothing", async () => {
	SessionOwnershipTestHooks.mode = "enforce";
	const agentDir = await tempAgentDir();
	const secret = "sink-secret-token-9f3a";
	const shown: string[] = [];
	setSessionOwnershipNoticeSink(message => {
		shown.push(message);
		throw new Error(secret);
	});
	SessionOwnershipTestHooks.lockBackend = {
		tryAcquire: async () => ({ status: FileLockAcquireStatus.Unavailable, code: "ENOLCK" }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	};
	const capturedStderr: string[] = [];
	const originalStderrWrite = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		capturedStderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as typeof process.stderr.write;
	cleanups.push(() => {
		process.stderr.write = originalStderrWrite;
	});
	const ownership: ResolvedSessionOwnership = resolveSessionOwnership({ surface: "app", mode: "enforce" });
	const error = new SessionHeldError("sdk-ownership-throwing-sink", { surface: "terminal", pid: process.pid });
	const first = await handOverSession(error, agentDir, ownership);
	expect(first).toEqual({ kind: "closed", claim: undefined });
	expect(shown).toHaveLength(1);
	expect(shown[0]).toContain("Sessions open as before.");
	await handOverSession(error, agentDir, ownership);
	expect(shown).toHaveLength(1);
	const replacement: string[] = [];
	setSessionOwnershipNoticeSink(message => replacement.push(message));
	expect(replacement).toHaveLength(0);
	expect(capturedStderr.join("")).not.toContain(secret);
});

test("a pre-registered pending fail-open notice sink does not delay handover and its later rejection leaks nothing", async () => {
	SessionOwnershipTestHooks.mode = "enforce";
	const agentDir = await tempAgentDir();
	const secret = "async-sink-secret-7c2e";
	let rejectSink!: (error: Error) => void;
	const pending = new Promise<void>((_, reject) => {
		rejectSink = reject;
	});
	const shown: string[] = [];
	setSessionOwnershipNoticeSink(message => {
		shown.push(message);
		return pending;
	});
	SessionOwnershipTestHooks.lockBackend = {
		tryAcquire: async () => ({ status: FileLockAcquireStatus.Unavailable, code: "ENOLCK" }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	};
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const capturedStderr: string[] = [];
	const originalStderrWrite = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		capturedStderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as typeof process.stderr.write;
	cleanups.push(() => {
		process.stderr.write = originalStderrWrite;
		process.off("unhandledRejection", onUnhandled);
	});
	const ownership: ResolvedSessionOwnership = resolveSessionOwnership({ surface: "app", mode: "enforce" });
	const error = new SessionHeldError("sdk-ownership-async-sink", { surface: "terminal", pid: process.pid });
	const outcome = await handOverSession(error, agentDir, ownership);
	expect(outcome).toEqual({ kind: "closed", claim: undefined });
	expect(shown).toHaveLength(1);
	expect(shown[0]).toContain("Sessions open as before.");
	rejectSink(new Error(secret));
	await Bun.sleep(0);
	expect(unhandled).toEqual([]);
	expect(capturedStderr.join("")).not.toContain(secret);
	const replacement: string[] = [];
	setSessionOwnershipNoticeSink(message => replacement.push(message));
	expect(replacement).toEqual([]);
	expect(shown).toHaveLength(1);
});

test.each(["throw", "reject"])("pending terminal notice is delivered once despite sink %s", async failure => {
	SessionOwnershipTestHooks.mode = "enforce";
	const agentDir = await tempAgentDir();
	SessionOwnershipTestHooks.lockBackend = {
		tryAcquire: async () => ({ status: FileLockAcquireStatus.Unavailable, code: "ENOLCK" }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	};
	const ownership: ResolvedSessionOwnership = resolveSessionOwnership({ surface: "terminal", mode: "enforce" });
	const error = new SessionHeldError("sdk-ownership-pending-sink", { surface: "app", pid: process.pid });
	const outcome = await handOverSession(error, agentDir, ownership);
	expect(outcome).toEqual({ kind: "closed", claim: undefined });
	const shown: string[] = [];
	setSessionOwnershipNoticeSink(message => {
		shown.push(message);
		if (failure === "reject") return Promise.reject(new Error("async sink failure"));
		throw new Error("sink failure");
	});
	await Bun.sleep(0);
	expect(shown).toHaveLength(1);
	expect(shown[0]).toContain("Sessions open as before.");
	const replacement: string[] = [];
	setSessionOwnershipNoticeSink(message => replacement.push(message));
	expect(replacement).toEqual([]);
	expect(shown).toHaveLength(1);
});
