import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findSessionOwnershipError, isTranscriptBusy, SessionOwnershipError } from "../src/sdk";
import { createEmbeddedAgentSession, forkEmbeddedSession } from "../src/sdk/embedding";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";
import { primaryControlSurfaceFor } from "../src/session/primary-control-surface";
import { SessionManager } from "../src/session/session-manager";
import { probeSessionOwners, type SessionOwnerProbe } from "../src/session/session-ownership";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

/** A persisted managed transcript that no process holds. */
async function transcript() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-owner-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier turn" }], timestamp: 1 });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	if (!file) throw new Error("Missing transcript");
	await manager.close();
	// `create` claims its fresh id in the background, so that claim can land just after the close
	// and is released when it does.
	for (let attempt = 0; (await probe(sessionId))?.state !== "free"; attempt++) {
		if (attempt > 200) throw new Error("The writer's claim was never released");
		await Bun.sleep(10);
	}
	return { agentDir, cwd, file, sessionId };
}

const probe = async (sessionId: string): Promise<SessionOwnerProbe | undefined> =>
	(await probeSessionOwners([sessionId])).get(sessionId);

/** Construction is stubbed: it records who holds the session the factory opened, then stops. */
const stop = new Error("stopped after the open");
function recordingCreateSession(sessionId: string, seen: Array<SessionOwnerProbe | undefined>) {
	return async (): Promise<never> => {
		seen.push(await probe(sessionId));
		throw stop;
	};
}

test("an embedding opens a session claimed under the surface it names, and lets it go when the open fails", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const seen: Array<SessionOwnerProbe | undefined> = [];
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { managed: true, file },
			owner: { surface: "app" },
			createSession: recordingCreateSession(sessionId, seen),
		}),
	).rejects.toBe(stop);
	expect(seen).toEqual([
		{ state: "held", self: true, holder: expect.objectContaining({ surface: "app", pid: process.pid }) },
	]);
	expect(await probe(sessionId)).toEqual({ state: "free" });
});

test("an embedding's primary control surface reaches the factory that builds the session's endpoint", async () => {
	const { agentDir, cwd, file } = await transcript();
	const surfaces: string[] = [];
	const capture = async (options: object): Promise<never> => {
		surfaces.push(primaryControlSurfaceFor(options));
		throw stop;
	};
	for (const primaryControlSurface of ["cli", undefined] as const)
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { managed: true, file },
				...(primaryControlSurface ? { primaryControlSurface } : {}),
				createSession: capture,
			}),
		).rejects.toBe(stop);
	// The embedding's own UI controls it first; an embedding that says nothing stays SDK-owned.
	expect(surfaces).toEqual(["cli", "sdk"]);
});

test("without an owner, an embedding claims as an application using the SDK", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const seen: Array<SessionOwnerProbe | undefined> = [];
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { managed: true, file },
			createSession: recordingCreateSession(sessionId, seen),
		}),
	).rejects.toBe(stop);
	expect(seen).toEqual([{ state: "held", self: true, holder: expect.objectContaining({ surface: "sdk" }) }]);
});

test("a fork is claimed under the embedding's surface; its source is read in place and never claimed", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, agentDir, managed: true, owner: { surface: "app" } });
	cleanups.push(() => fork.close());
	expect(fork.getSessionId()).not.toBe(sessionId);
	expect(await probe(fork.getSessionId())).toEqual({
		state: "held",
		self: true,
		holder: expect.objectContaining({ surface: "app" }),
	});
	expect(await probe(sessionId)).toEqual({ state: "free" });
});

test("isTranscriptBusy finds a busy refusal however an embedding sees it wrapped, but never under an uncertain write", () => {
	const busy = new Error("transcript_busy");
	expect(isTranscriptBusy(busy)).toBe(true);
	expect(isTranscriptBusy(new Error("Prompt failed", { cause: new Error("append failed", { cause: busy }) }))).toBe(
		true,
	);
	// A tool-output prune whose rollback also failed throws an aggregate of both.
	expect(isTranscriptBusy(new AggregateError([busy, new Error("rollback failed")]))).toBe(true);
	// A write that may have landed is not a refusal to retry, whatever it wraps or sits beside.
	expect(isTranscriptBusy(new ManagedCommittedMutationError("append", busy))).toBe(false);
	expect(isTranscriptBusy(new AggregateError([busy, new Error("rollback failed", { cause: uncertain() })]))).toBe(
		false,
	);
	expect(isTranscriptBusy(new Error("managed_append_identity_mismatch"))).toBe(false);
	// Beside errors wrapped deeper than can be read, where an uncertain write hides: not retryable.
	expect(isTranscriptBusy(new AggregateError([busy, wrappedDeep(uncertain(), 20)]))).toBe(false);
});

test("findSessionOwnershipError finds a failed ownership check however an embedding sees it wrapped", () => {
	const failed = new SessionOwnershipError("owners_directory_unsafe");
	expect(findSessionOwnershipError(failed)).toBe(failed);
	expect(
		findSessionOwnershipError(
			new AggregateError([new Error("prune failed"), new Error("rollback failed", { cause: failed })]),
		),
	).toBe(failed);
	expect(findSessionOwnershipError(new Error("Prompt failed"))).toBeUndefined();
});

test("findSessionOwnershipError finds nothing to retry when an uncertain write is involved or cannot be ruled out", () => {
	const failed = new SessionOwnershipError("owners_directory_unsafe");
	// Directly wrapping, or wrapped by, a write that may have landed.
	expect(findSessionOwnershipError(new ManagedCommittedMutationError("append", failed))).toBeUndefined();
	expect(findSessionOwnershipError(new Error("prompt failed", { cause: uncertain() }))).toBeUndefined();
	// The prune rollback shape: the refusal beside a rollback whose own write may have landed.
	expect(
		findSessionOwnershipError(new AggregateError([failed, new Error("rollback failed", { cause: uncertain() })])),
	).toBeUndefined();
	// Beside errors wrapped deeper than can be read, an uncertain write could hide there.
	expect(findSessionOwnershipError(new AggregateError([failed, wrappedDeep(uncertain(), 20)]))).toBeUndefined();
	expect(findSessionOwnershipError(new AggregateError([failed, wrappedDeep(new Error("x"), 20)]))).toBeUndefined();
	expect(findSessionOwnershipError(wrappedDeep(failed, 5))).toBe(failed);
});

/** A write whose outcome is uncertain: the store found the transcript changed after writing. */
function uncertain(): ManagedCommittedMutationError {
	return new ManagedCommittedMutationError("append", new Error("identity_changed_after_write"));
}

/** `error` wrapped `depth` times, each wrapper naming the next as its `cause`. */
function wrappedDeep(error: unknown, depth: number): unknown {
	let outer = error;
	for (let level = 0; level < depth; level++) outer = new Error(`wrapper ${level}`, { cause: outer });
	return outer;
}
